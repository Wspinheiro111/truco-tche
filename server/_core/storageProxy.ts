import type { Express, Request } from "express";
import { eq } from "drizzle-orm";
import { ENV } from "./env";
import { localStorageEnabled, localStorageOpen } from "../storageLocal";

/**
 * P1-002 (auditoria geral de 2026-12-07): a rota pede ao armazenamento uma URL assinada com a credencial do
 * servidor. Ela só atende chaves conhecidas, cada uma pela sua finalidade (rodada 2, P2-036-02):
 *   - imagens do jogo na raiz, com o nome que o envio da Manus dá (`<nome>_<8 hex>.<png|jpg|webp>`: avatares,
 *     ícone do PWA): públicas;
 *   - mídias de patrocinador (`sponsors/<id>.<imagem ou vídeo>`, enviadas pelo administrador): públicas;
 *   - foto de perfil (`avatars/<id>-<16 hex>.jpg`, gerada pelo servidor): só enquanto estiver vinculada à conta de
 *     alguém (a que foi trocada ou removida responde 404, mesmo que o arquivo ainda exista no armazenamento). No
 *     armazenamento da Manus os bytes passam pelo servidor em vez de um redirecionamento para URL assinada, que
 *     continuaria valendo depois da troca. Revogar o acesso não é apagar: a Manus não oferece exclusão, e o objeto
 *     antigo continua guardado lá;
 *   - certificado do campeão (`certificates/tournament-<id>-champion[-<aleatório>].pdf`): só o campeão daquele
 *     torneio ou um administrador, com sessão válida;
 *   - qualquer outra chave (outras pastas, `generated/`, outras extensões): 404, sem consultar o armazenamento.
 */
const PUBLIC_ROOT_MEDIA = /^[a-z0-9]+(?:-[a-z0-9]+)*_[0-9a-f]{8}\.(?:png|jpe?g|webp)$/;
/** Formatos aceitos para mídia de patrocinador (o envio do administrador recusa os demais). */
export const SPONSOR_MEDIA_EXTENSIONS = ["png", "jpg", "jpeg", "webp", "gif", "mp4", "webm"] as const;
const SPONSOR_MEDIA = new RegExp(`^sponsors/[A-Za-z0-9_-]{6,32}\\.(?:${SPONSOR_MEDIA_EXTENSIONS.join("|")})$`);
const STORAGE_ROUTE = "/manus-storage/";
/** Endereço, no próprio site, de uma mídia de patrocinador que a rota pública serve. */
export function isSponsorMediaPath(value: string): boolean {
  return value.startsWith(STORAGE_ROUTE) && SPONSOR_MEDIA.test(value.slice(STORAGE_ROUTE.length));
}
/** Foto de perfil enviada pelo próprio jogador (sempre JPEG reduzido pelo servidor). */
const PROFILE_AVATAR = /^avatars\/\d+-[0-9a-f]{16}\.jpg$/;
const CHAMPION_CERTIFICATE = /^certificates\/tournament-(\d+)-champion(?:-[0-9a-f]{32})?\.pdf$/;

export type StorageKeyAccess = "public" | "profile_avatar" | "champion_certificate" | "denied";

export function classifyStorageKey(key: string): StorageKeyAccess {
  if (PUBLIC_ROOT_MEDIA.test(key) || SPONSOR_MEDIA.test(key)) return "public";
  if (PROFILE_AVATAR.test(key)) return "profile_avatar";
  if (CHAMPION_CERTIFICATE.test(key)) return "champion_certificate";
  return "denied";
}

/** Id do torneio escrito na chave do certificado, ou null se a chave não é de certificado. */
export function tournamentIdFromCertificateKey(key: string): number | null {
  const match = CHAMPION_CERTIFICATE.exec(key);
  return match ? Number(match[1]) : null;
}

/**
 * P1-036-01: o único endereço do certificado que sai para o cliente ou fica gravado é o da rota protegida
 * (`/manus-storage/<chave>`), que confere a sessão e o campeão. O endereço direto devolvido pelo envio ao
 * armazenamento nunca é entregue.
 */
export function championCertificateLink(key: string | null | undefined): string | null {
  if (!key || classifyStorageKey(key) !== "champion_certificate") return null;
  return `/manus-storage/${key}`;
}

/** Maior foto de perfil que a rota entrega: o servidor grava no máximo 200 KiB; a folga cobre só o que não é a foto. */
export const AVATAR_PROXY_MAX_BYTES = 256 * 1024;
/** Prazo de cada pedido ao armazenamento remoto para a foto de perfil (URL assinada e bytes). Mutável só por testes. */
export const avatarProxyLimits = { timeoutMs: 10_000 };

async function sendRemoteAvatar(res: import("express").Response, signedUrl: string): Promise<void> {
  let upstream: globalThis.Response;
  try {
    upstream = await fetch(signedUrl, { signal: AbortSignal.timeout(avatarProxyLimits.timeoutMs) });
  } catch (err) {
    console.error("[StorageProxy] avatar fetch failed:", err instanceof Error ? err.message : err);
    res.status(502).send("Storage backend error");
    return;
  }
  if (upstream.status === 404) {
    res.status(404).send("Not found");
    return;
  }
  if (!upstream.ok) {
    console.error(`[StorageProxy] avatar fetch error: ${upstream.status}`);
    res.status(502).send("Storage backend error");
    return;
  }
  const declared = Number(upstream.headers.get("content-length") ?? "0");
  if (declared > AVATAR_PROXY_MAX_BYTES) {
    await upstream.body?.cancel().catch(() => {});
    res.status(502).send("Storage backend error");
    return;
  }
  // P3-89-R3-01: lê aos pedaços e para assim que passa do limite (sem confiar no Content-Length).
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    const reader = upstream.body?.getReader();
    if (!reader) throw new Error("resposta sem corpo");
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > AVATAR_PROXY_MAX_BYTES) {
        await reader.cancel().catch(() => {});
        res.status(502).send("Storage backend error");
        return;
      }
      chunks.push(value);
    }
  } catch (err) {
    console.error("[StorageProxy] avatar read failed:", err instanceof Error ? err.message : err);
    res.status(502).send("Storage backend error");
    return;
  }
  const bytes = Buffer.concat(chunks);
  res.set("Cache-Control", "no-store");
  res.set("X-Content-Type-Options", "nosniff");
  res.type("image/jpeg");
  res.send(bytes);
}

export type StorageProxyDeps = {
  /** Usuário da sessão do pedido, ou null sem sessão válida. */
  authenticate: (req: Request) => Promise<{ id: number; role: string } | null>;
  /** Id do campeão do torneio cujo certificado tem esta chave, ou null. */
  certificateOwnerId: (key: string) => Promise<number | null>;
  /** A chave é a foto de perfil atual de alguma conta? Foto trocada ou removida deixa de ser servida. */
  avatarLinked: (key: string) => Promise<boolean>;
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
  avatarLinked: async key => (await import("../db")).isAvatarKeyLinked(key),
  certificateOwnerId: async key => {
    const { getDb } = await import("../db");
    const { onlineTournaments } = await import("../../drizzle/schema");
    const database = await getDb();
    if (!database) return null;
    // P3-036-03: a chave tem de ser a gravada no torneio cujo id ela traz; duas linhas com a mesma chave não
    // são resolvidas pela primeira que vier.
    const tournamentId = tournamentIdFromCertificateKey(key);
    if (tournamentId === null) return null;
    const rows = await database.select({
      id: onlineTournaments.id,
      status: onlineTournaments.status,
      bracketData: onlineTournaments.bracketData,
    }).from(onlineTournaments).where(eq(onlineTournaments.championCertificateKey, key)).limit(2);
    if (rows.length !== 1) return null;
    const [tournament] = rows;
    if (tournament.id !== tournamentId || tournament.status !== "completed" || !tournament.bracketData) return null;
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
    if (access === "profile_avatar") {
      // Foto de perfil: só a que ainda está vinculada a uma conta. Trocada ou removida, some (404), mesmo que o
      // arquivo ainda exista no armazenamento.
      const linked = await deps.avatarLinked(key).catch(() => false);
      if (!linked) {
        res.status(404).send("Not found");
        return;
      }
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

    if (localStorageEnabled()) {
      const file = await localStorageOpen(key).catch(() => null);
      if (!file) {
        res.status(404).send("Not found");
        return;
      }
      res.set("Cache-Control", "no-store");
      res.type(key.slice(key.lastIndexOf(".")));
      res.set("Content-Length", String(file.size));
      const stream = file.handle.createReadStream();
      stream.on("error", () => {
        if (!res.headersSent) res.status(404).send("Not found");
        else res.destroy();
      });
      stream.pipe(res);
      return;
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
        // P3-89-R3-01: para a foto de perfil, o pedido da URL assinada também tem prazo (as demais rotas ficam como estão).
        ...(access === "profile_avatar" ? { signal: AbortSignal.timeout(avatarProxyLimits.timeoutMs) } : {}),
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

      if (access === "profile_avatar") {
        // P2-89-R2-01: a foto de perfil nunca sai como URL assinada (ela continuaria valendo depois de a foto ser
        // trocada ou removida, até expirar). O servidor busca os bytes e os entrega; cada pedido passa pela
        // conferência do vínculo acima.
        await sendRemoteAvatar(res, url);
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
