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

/**
 * Status de cada chave. Só `copiado` e `ja_existe` são "verificados contra a origem" (tamanho e SHA-256 iguais).
 * `nao_verificado` = existe na VPS e parece válido, mas NÃO foi comparado com a origem (ex.: certificado sem a credencial
 * do armazenamento da Manus): por padrão impede o sucesso (R3-02).
 */
export type MigrationItem = { key: string; status: "copiado" | "ja_existe" | "nao_verificado" | "simulado" | "falhou" | "pulado"; bytes?: number; sha256?: string; motivo?: string };
export type MigrationReport = { total: number; copiados: number; jaExistem: number; naoVerificados: number; simulados: number; falhas: number; puladas: number; itens: MigrationItem[] };

/** R2-04: confere que o conteúdo parece mesmo ser do tipo que a extensão da chave promete (não é HTML, texto de erro, arquivo truncado vazio). */
export function looksLikeFile(key: string, bytes: Buffer): boolean {
  if (bytes.length === 0) return false;
  const ext = key.split(".").pop()?.toLowerCase();
  const starts = (sig: number[], offset = 0) => sig.every((b, i) => bytes[offset + i] === b);
  switch (ext) {
    case "png": return starts([0x89, 0x50, 0x4e, 0x47]);
    case "jpg": case "jpeg": return starts([0xff, 0xd8]);
    case "gif": return starts([0x47, 0x49, 0x46, 0x38]);
    case "webp": return starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8);
    case "pdf": return starts([0x25, 0x50, 0x44, 0x46]);
    case "mp4": return starts([0x66, 0x74, 0x79, 0x70], 4);
    case "webm": return starts([0x1a, 0x45, 0xdf, 0xa3]);
    default: return true;
  }
}

export type MigrationOptions = {
  keys: string[];
  /** Origem pública da Manus, ex.: https://novotrucotche.manus.space (só leitura). */
  origin: string;
  dryRun?: boolean;
  /** Credencial do armazenamento da Manus, só para certificados (privados). Sem ela, certificado é "pulado". */
  forge?: { url: string; apiKey: string };
  fetchFn?: typeof fetch;
  /** Troca por uma cópia nova da origem o arquivo local que já existe mas está vazio, truncado ou diferente da origem. Padrão: não troca (vira falha). */
  replaceInvalid?: boolean;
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
        const local = await existing.handle.readFile();
        await existing.handle.close();
        const sha = createHash("sha256").update(local).digest("hex");
        if (!looksLikeFile(key, local)) {
          // R2-04: arquivo local vazio/truncado/que não é do tipo da extensão NÃO conta como "já existe"
          if (!options.replaceInvalid || options.dryRun) throw new Error(`arquivo local inválido (${local.length} bytes, conteúdo não é ${key.split(".").pop()}); use --substituir-invalidos`);
        } else if (options.dryRun) {
          // simulação não baixa nada: o arquivo local só será comparado com a origem na execução real
          itens.push({ key, status: "simulado", bytes: local.length, sha256: sha, motivo: "existe na VPS (tipo ok); será comparado com a origem na execução real" });
          continue;
        } else {
          // fora da simulação, confere com a origem: tamanho e SHA-256 iguais
          let remote: Buffer;
          try { remote = await fetchObject(key, options, fetchFn); }
          catch (err) {
            const m = err instanceof Error ? err.message : String(err);
            if (m.startsWith("certificado privado")) {
              // R3-02 (B): sem a credencial não há comparação com a origem; NÃO conta como verificado
              itens.push({ key, status: "nao_verificado", bytes: local.length, sha256: sha, motivo: "existe na VPS, mas não foi comparado com a origem (falta BUILT_IN_FORGE_API_URL/KEY)" });
              continue;
            }
            throw new Error(`não foi possível conferir o arquivo existente com a origem: ${m}`);
          }
          if (remote.length === local.length && createHash("sha256").update(remote).digest("hex") === sha) {
            itens.push({ key, status: "ja_existe", bytes: local.length, sha256: sha });
            continue;
          }
          if (!options.replaceInvalid) throw new Error("arquivo local diferente da origem (tamanho ou SHA-256); use --substituir-invalidos para trocar");
        }
      }
      if (options.dryRun) {
        itens.push({ key, status: "simulado" });
        continue;
      }
      const bytes = await fetchObject(key, options, fetchFn);
      if (!looksLikeFile(key, bytes)) throw new Error(`conteúdo baixado não é ${key.split(".").pop()} (arquivo vazio, truncado ou página de erro)`);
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
  return { total: itens.length, copiados: count("copiado"), jaExistem: count("ja_existe"), naoVerificados: count("nao_verificado"), simulados: count("simulado"), falhas: count("falhou"), puladas: count("pulado"), itens };
}

export type MigrationVerdict = {
  /** true = o comando deve sair com código 1 (migração não está completa). */
  incompleto: boolean;
  /** true só com TUDO resolvido e verificado: zero falhas, pulados, não verificados e patrocinadores sem chave. */
  podeReescrever: boolean;
  motivos: string[];
};

/**
 * R3-02: decisão única de sucesso. `aceitarPulados` só flexibiliza o CÓDIGO DE SAÍDA para pulados e não verificados
 * (falhas e patrocinadores sem chave nunca); a reescrita dos patrocinadores exige tudo resolvido, com ou sem a opção.
 */
export function avaliarMigracao(report: MigrationReport, extra: { patrocinadoresSemChave: number[]; aceitarPulados?: boolean }): MigrationVerdict {
  const motivos: string[] = [];
  if (report.falhas > 0) motivos.push(`${report.falhas} arquivo(s) com falha`);
  if (extra.patrocinadoresSemChave.length > 0) motivos.push(`${extra.patrocinadoresSemChave.length} patrocinador(es) sem chave de arquivo reconhecida (ids ${extra.patrocinadoresSemChave.join(", ")})`);
  const flexiveis: string[] = [];
  if (report.puladas > 0) flexiveis.push(`${report.puladas} pulado(s)`);
  if (report.naoVerificados > 0) flexiveis.push(`${report.naoVerificados} não comparado(s) com a origem`);
  const bloqueantes = motivos.length > 0;
  const incompleto = bloqueantes || (flexiveis.length > 0 && !extra.aceitarPulados);
  return {
    incompleto,
    podeReescrever: !bloqueantes && flexiveis.length === 0 && report.simulados === 0,
    motivos: [...motivos, ...flexiveis.map(m => (extra.aceitarPulados ? `${m} (aceito por --aceitar-pulados)` : m))],
  };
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
