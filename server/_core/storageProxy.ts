import type { Express, Request } from "express";
import { eq } from "drizzle-orm";
import { ENV } from "./env";

/**
 * P1-002 (auditoria geral de 2026-12-07): a rota pede ao armazenamento uma URL assinada com a credencial do
 * servidor. Ela só atende chaves conhecidas:
 *   - imagens do jogo na raiz (avatares, ícone do PWA): públicas;
 *   - mídias de patrocinador (`sponsors/<id>.<ext>`, enviadas pelo administrador): públicas;
 *   - certificado do campeão (`certificates/tournament-<id>-champion.pdf`): só o campeão daquele torneio ou um
 *     administrador, com sessão válida;
 *   - qualquer outra chave: 404, sem consultar o armazenamento.
 */
const PUBLIC_ROOT_MEDIA = /^[A-Za-z0-9][A-Za-z0-9_-]*\.(png|jpe?g|webp|gif|svg|ico)$/i;
const SPONSOR_MEDIA = /^sponsors\/[A-Za-z0-9_-]+\.[A-Za-z0-9]{1,10}$/;
const CHAMPION_CERTIFICATE = /^certificates\/tournament-\d+-champion\.pdf$/;

export type StorageKeyAccess = "public" | "champion_certificate" | "denied";

export function classifyStorageKey(key: string): StorageKeyAccess {
  if (PUBLIC_ROOT_MEDIA.test(key) || SPONSOR_MEDIA.test(key)) return "public";
  if (CHAMPION_CERTIFICATE.test(key)) return "champion_certificate";
  return "denied";
}

export type StorageProxyDeps = {
  /** Usuário da sessão do pedido, ou null sem sessão válida. */
  authenticate: (req: Request) => Promise<{ id: number; role: string } | null>;
  /** Id do campeão do torneio cujo certificado tem esta chave, ou null. */
  certificateOwnerId: (key: string) => Promise<number | null>;
};

const defaultDeps: StorageProxyDeps = {
  authenticate: async req => {
    const { sdk } = await import("./sdk");
    try {
      const user = await sdk.authenticateRequest(req);
      return { id: user.id, role: user.role };
    } catch {
      return null;
    }
  },
  certificateOwnerId: async key => {
    const { getDb } = await import("../db");
    const { onlineTournaments } = await import("../../drizzle/schema");
    const database = await getDb();
    if (!database) return null;
    const [tournament] = await database.select({
      status: onlineTournaments.status,
      bracketData: onlineTournaments.bracketData,
    }).from(onlineTournaments).where(eq(onlineTournaments.championCertificateKey, key)).limit(1);
    if (!tournament || tournament.status !== "completed" || !tournament.bracketData) return null;
    try {
      const bracket = JSON.parse(tournament.bracketData) as { rounds?: Array<Array<{ winnerId?: number | null }>> };
      const winnerId = bracket.rounds?.at(-1)?.[0]?.winnerId;
      return typeof winnerId === "number" ? winnerId : null;
    } catch {
      return null;
    }
  },
};

export function registerStorageProxy(app: Express, deps: StorageProxyDeps = defaultDeps) {
  app.get("/manus-storage/*", async (req, res) => {
    const key = (req.params as Record<string, string>)[0];
    if (!key) {
      res.status(400).send("Missing storage key");
      return;
    }

    const access = classifyStorageKey(key);
    if (access === "denied") {
      res.status(404).send("Not found");
      return;
    }
    if (access === "champion_certificate") {
      const user = await deps.authenticate(req).catch(() => null);
      if (!user) {
        res.status(401).send("Login required");
        return;
      }
      if (user.role !== "admin") {
        const ownerId = await deps.certificateOwnerId(key).catch(() => null);
        if (ownerId === null || ownerId !== user.id) {
          res.status(403).send("Forbidden");
          return;
        }
      }
    }

    if (!ENV.forgeApiUrl || !ENV.forgeApiKey) {
      res.status(500).send("Storage proxy not configured");
      return;
    }

    try {
      const forgeUrl = new URL(
        "v1/storage/presign/get",
        ENV.forgeApiUrl.replace(/\/+$/, "") + "/",
      );
      forgeUrl.searchParams.set("path", key);

      const forgeResp = await fetch(forgeUrl, {
        headers: { Authorization: `Bearer ${ENV.forgeApiKey}` },
      });

      if (!forgeResp.ok) {
        const body = await forgeResp.text().catch(() => "");
        console.error(`[StorageProxy] forge error: ${forgeResp.status} ${body}`);
        res.status(502).send("Storage backend error");
        return;
      }

      const { url } = (await forgeResp.json()) as { url: string };
      if (!url) {
        res.status(502).send("Empty signed URL from backend");
        return;
      }

      res.set("Cache-Control", "no-store");
      res.redirect(307, url);
    } catch (err) {
      console.error("[StorageProxy] failed:", err);
      res.status(502).send("Storage proxy error");
    }
  });
}
