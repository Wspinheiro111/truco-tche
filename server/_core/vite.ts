import express, { type Express } from "express";
import fs from "fs";
import { type Server } from "http";
import { nanoid } from "nanoid";
import path from "path";
import { createServer as createViteServer } from "vite";
import viteConfig from "../../vite.config";

/**
 * P2-012: um caminho /api/... que nenhuma rota atendeu responde 404 em JSON, em vez de cair na volta para
 * o index.html com 200. O caminho do Socket.IO segue para ele (o socket.io atende antes do Express).
 */
export function registerApiNotFound(app: Express) {
  // P3-042-01 (rodada 2): sem exceção para /api/socketio. O Socket.IO atende o próprio caminho
  // (/api/socketio/...) no servidor HTTP antes do Express; o que chega aqui não é dele (ex.: /api/socketio-x,
  // /api/socketio sem barra) e recebe o mesmo 404 em JSON.
  app.use("/api", (req, res) => {
    res.status(404).json({ error: "not_found", path: req.originalUrl.split("?")[0] });
  });
}

export async function setupVite(app: Express, server: Server) {
  const serverOptions = {
    middlewareMode: true,
    hmr: { server },
    allowedHosts: true as const,
  };

  const vite = await createViteServer({
    ...viteConfig,
    configFile: false,
    server: serverOptions,
    appType: "custom",
  });

  app.use(vite.middlewares);
  registerApiNotFound(app);
  app.use("*", async (req, res, next) => {
    const url = req.originalUrl;

    try {
      const clientTemplate = path.resolve(
        import.meta.dirname,
        "../..",
        "client",
        "index.html"
      );

      // always reload the index.html file from disk incase it changes
      let template = await fs.promises.readFile(clientTemplate, "utf-8");
      template = template.replace(
        `src="/src/main.tsx"`,
        `src="/src/main.tsx?v=${nanoid()}"`
      );
      const page = await vite.transformIndexHtml(url, template);
      res.status(200).set({ "Content-Type": "text/html" }).end(page);
    } catch (e) {
      vite.ssrFixStacktrace(e as Error);
      next(e);
    }
  });
}

export function serveStatic(
  app: Express,
  distPath = process.env.NODE_ENV === "development"
    ? path.resolve(import.meta.dirname, "../..", "dist", "public")
    : path.resolve(import.meta.dirname, "public"),
) {
  if (!fs.existsSync(distPath)) {
    console.error(
      `Could not find the build directory: ${distPath}, make sure to build the client first`
    );
  }

  // Cartas: o aparelho guarda a imagem por 7 dias em vez de perguntar ao servidor a cada carta desenhada. Se a arte de
  // uma carta mudar, troque também o nome do arquivo (ou da pasta), senão quem já jogou vê a antiga até o prazo acabar.
  for (const deck of ["cartas", "cartas2"]) {
    app.use(`/${deck}`, express.static(path.join(distPath, deck), { maxAge: "7d", index: false, redirect: false }));
  }
  app.use(express.static(distPath));
  registerApiNotFound(app);

  // fall through to index.html if the file doesn't exist
  // Exclude /api/socketio so Socket.IO handles its own path
  app.use("*", (req, res, next) => {
    if (req.originalUrl.startsWith("/api/socketio")) return next();
    res.sendFile(path.resolve(distPath, "index.html"));
  });
}
