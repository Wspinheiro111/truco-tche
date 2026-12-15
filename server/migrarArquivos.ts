import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { classifyStorageKey } from "./_core/storageProxy";
import { localStorageOpen, localStoragePut } from "./storageLocal";

/**
 * P2-073-05: migração dos arquivos que estão no armazenamento da Manus para o disco da VPS.
 * SOMENTE LEITURA do lado da Manus (GET em /manus-storage/<chave> ou na assinatura do armazenamento);
 * a gravação vai para STORAGE_DIR pelo mesmo módulo seguro do servidor (sem link simbólico, arquivo temporário).
 * As chaves preservam o nome, então os endereços /manus-storage/<chave> já gravados no banco e no cliente seguem valendo.
 */
const CLIENT_KEY = /\/manus-storage\/([A-Za-z0-9][A-Za-z0-9._\/-]*\.(?:png|jpe?g|webp|gif|mp4|webm|pdf))/g;

/** Chaves `/manus-storage/<chave>` escritas em arquivos do cliente (imagens de personagens, ícones etc.). */
export function extractClientKeys(text: string): string[] {
  const keys = new Set<string>();
  const pattern = new RegExp(CLIENT_KEY.source, "g");
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) keys.add(match[1]);
  return Array.from(keys).sort();
}

/** Chave `sponsors/<id>.<ext>` de um endereço de mídia de patrocinador (CDN antigo ou /manus-storage/), ou null. */
export function keyFromSponsorUrl(raw: string): string | null {
  let pathname: string;
  try {
    pathname = new URL(raw, "https://x.invalid").pathname;
  } catch {
    return null;
  }
  const match = /(?:^|\/)(sponsors\/[A-Za-z0-9_-]{6,32}\.[A-Za-z0-9]{2,5})$/.exec(decodeURIComponent(pathname));
  return match ? match[1] : null;
}

export type MigrationItem = { key: string; status: "copiado" | "ja_existe" | "simulado" | "falhou" | "pulado"; bytes?: number; sha256?: string; motivo?: string };
export type MigrationReport = { total: number; copiados: number; jaExistem: number; simulados: number; falhas: number; puladas: number; itens: MigrationItem[] };

export type MigrationOptions = {
  keys: string[];
  /** Origem pública da Manus, ex.: https://novotrucotche.manus.space (só leitura). */
  origin: string;
  dryRun?: boolean;
  /** Credencial do armazenamento da Manus, só para certificados (privados). Sem ela, certificado é "pulado". */
  forge?: { url: string; apiKey: string };
  fetchFn?: typeof fetch;
};

async function download(url: string, fetchFn: typeof fetch, headers?: Record<string, string>): Promise<Buffer> {
  const response = await fetchFn(url, { redirect: "follow", headers });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const type = response.headers.get("content-type") ?? "";
  if (type.startsWith("text/html")) throw new Error("resposta é HTML, não um arquivo");
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0) throw new Error("arquivo vazio");
  return bytes;
}

async function fetchObject(key: string, options: MigrationOptions, fetchFn: typeof fetch): Promise<Buffer> {
  if (classifyStorageKey(key) === "champion_certificate") {
    if (!options.forge) throw new Error("certificado privado: precisa da credencial do armazenamento da Manus (BUILT_IN_FORGE_API_URL/KEY)");
    const sign = new URL("v1/storage/presign/get", options.forge.url.replace(/\/+$/, "") + "/");
    sign.searchParams.set("path", key);
    const response = await fetchFn(sign, { headers: { Authorization: `Bearer ${options.forge.apiKey}` } });
    if (!response.ok) throw new Error(`assinatura HTTP ${response.status}`);
    const { url } = (await response.json()) as { url?: string };
    if (!url) throw new Error("assinatura sem URL");
    return download(url, fetchFn);
  }
  return download(`${options.origin.replace(/\/+$/, "")}/manus-storage/${key}`, fetchFn);
}

export async function migrateFiles(options: MigrationOptions): Promise<MigrationReport> {
  const fetchFn = options.fetchFn ?? fetch;
  const itens: MigrationItem[] = [];
  for (const key of Array.from(new Set(options.keys)).sort()) {
    if (classifyStorageKey(key) === "denied") {
      itens.push({ key, status: "pulado", motivo: "chave fora das regras do armazenamento" });
      continue;
    }
    try {
      const existing = await localStorageOpen(key);
      if (existing) {
        await existing.handle.close();
        itens.push({ key, status: "ja_existe", bytes: existing.size });
        continue;
      }
      if (options.dryRun) {
        itens.push({ key, status: "simulado" });
        continue;
      }
      const bytes = await fetchObject(key, options, fetchFn);
      await localStoragePut(key, bytes);
      const gravado = await localStorageOpen(key);
      if (!gravado) throw new Error("não conseguiu reabrir o arquivo gravado");
      const lido = await gravado.handle.readFile();
      await gravado.handle.close();
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      if (lido.length !== bytes.length || createHash("sha256").update(lido).digest("hex") !== sha256) {
        throw new Error("verificação de integridade falhou depois de gravar");
      }
      itens.push({ key, status: "copiado", bytes: bytes.length, sha256 });
    } catch (err) {
      const motivo = err instanceof Error ? err.message : String(err);
      itens.push({ key, status: motivo.startsWith("certificado privado") ? "pulado" : "falhou", motivo });
    }
  }
  const count = (status: MigrationItem["status"]) => itens.filter(i => i.status === status).length;
  return { total: itens.length, copiados: count("copiado"), jaExistem: count("ja_existe"), simulados: count("simulado"), falhas: count("falhou"), puladas: count("pulado"), itens };
}

/** Todas as chaves citadas em arquivos de texto do cliente (código-fonte em client/ ou o site já construído em dist/public). */
export async function collectClientKeys(repoRoot: string): Promise<string[]> {
  const keys = new Set<string>();
  async function walk(dir: string): Promise<void> {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (/\.(?:js|mjs|ts|tsx|css|html|json|webmanifest)$/.test(entry.name)) {
        for (const key of extractClientKeys(await fs.readFile(full, "utf8"))) keys.add(key);
      }
    }
  }
  for (const sub of ["client/public", "client/src", "dist/public"]) await walk(path.join(repoRoot, sub)).catch(() => {});
  return Array.from(keys).sort();
}
