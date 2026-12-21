import "dotenv/config";
import express from "express";
import { createServer } from "http";
import net from "net";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { registerOAuthRoutes } from "./oauth";
import { startPasswordResetWorker } from "../passwordResetJobs";
import { startAvatarSweeper } from "../avatarStorage";
import { appRouter } from "../routers";
import { createContext } from "./context";
import { serveStatic, setupVite } from "./vite";
import { initSocketServer } from "../socketServer";
import { createMercadoPagoWebhookHandler } from "../pixWebhook";
import { registerStorageProxy } from "./storageProxy";
import { registerPublicTournamentRoutes } from "../publicTournament";
import { pushConfigHandler } from "../pushConfig";
import { tournamentRemindersHandler } from "../tournamentReminders";
import { logEmailConfigStatus } from "../email";
import { registerHealthRoutes } from "../healthCheck";
import { listenOptions } from "../listenOptions";

function isPortAvailable(port: number, host?: string): Promise<boolean> {
  return new Promise(resolve => {
    const server = net.createServer();
    const onListening = () => {
      server.close(() => resolve(true));
    };
    if (host) server.listen(port, host, onListening);
    else server.listen(port, onListening);
    server.on("error", () => resolve(false));
  });
}

async function findAvailablePort(startPort: number = 3000, host?: string): Promise<number> {
  for (let port = startPort; port < startPort + 20; port++) {
    if (await isPortAvailable(port, host)) {
      return port;
    }
  }
  throw new Error(`No available port found starting from ${startPort}`);
}

async function startServer() {
  const app = express();
  const server = createServer(app);
  // Configure body parser with larger size limit for file uploads
  app.use(express.json({ limit: "50mb" }));
  app.use(express.urlencoded({ limit: "50mb", extended: true }));
  registerStorageProxy(app);
  registerPublicTournamentRoutes(app);
  app.get("/api/push/config", pushConfigHandler);
  app.post("/api/scheduled/tournament-reminders", tournamentRemindersHandler);
  // OAuth callback under /api/oauth/callback
  registerOAuthRoutes(app);
  // tRPC API
  app.use(
    "/api/trpc",
    createExpressMiddleware({
      router: appRouter,
      createContext,
    })
  );
  // Mercado Pago Pix webhook for payment notifications
  app.post('/api/webhooks/mercadopago', createMercadoPagoWebhookHandler());

  // Health check: vivacidade em /api/health, prontidão em /api/health/ready (é a que o monitor de "fora do ar"
  // deve usar) e métricas só para administrador em /api/health/details. Ver MONITORAMENTO.md.
  registerHealthRoutes(app);

  // Initialize Socket.io for multiplayer
  initSocketServer(server);
  logEmailConfigStatus();
  // Pedidos de nova senha gravados e ainda não enviados (inclusive os largados por uma
  // instância que caiu) são retomados ao subir e depois a cada 30 s.
  startPasswordResetWorker();
  // Fotos de perfil órfãs no disco local: recolhidas ao subir e a cada 6 h, mesmo sem novos envios.
  startAvatarSweeper();

  // Development uses Vite's history fallback; production serves dist/public and
  // falls back to client/index.html only for non-API routes. Socket.IO remains
  // isolated under /api/socketio and is never handled by the SPA fallback.
  if (process.env.NODE_ENV === "development") {
    await setupVite(app, server);
  } else {
    serveStatic(app);
  }

  const preferredPort = parseInt(process.env.PORT || "3000");
  const { host, strictPort } = listenOptions();
  let port = preferredPort;
  if (strictPort) {
    if (!(await isPortAvailable(preferredPort, host))) {
      console.error(`[Server] STRICT_PORT: a porta ${host ?? "*"}:${preferredPort} está ocupada; encerrando.`);
      process.exit(1);
    }
  } else {
    port = await findAvailablePort(preferredPort, host);
    if (port !== preferredPort) {
      console.log(`Port ${preferredPort} is busy, using port ${port} instead`);
    }
  }

  server.on("error", err => {
    console.error("[Server] Falha ao escutar:", err);
    process.exit(1);
  });
  const onListening = () => {
    console.log(`Server running on http://${host ?? "localhost"}:${port}/`);
  };
  if (host) server.listen(port, host, onListening);
  else server.listen(port, onListening);
}

// Uma promessa rejeitada sem tratamento (por exemplo uma falha do banco num timer
// de partida) é registrada em vez de encerrar o servidor de todos os jogadores.
process.on("unhandledRejection", reason => {
  console.error("[Server] Promessa rejeitada sem tratamento:", reason);
});

startServer().catch(console.error);
