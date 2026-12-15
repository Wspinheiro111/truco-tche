import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { ENV } from "./_core/env";

/**
 * Armazenamento no disco do servidor (VPS), usado quando `STORAGE_DIR` está definida.
 * Os arquivos continuam sendo servidos pelo mesmo endereço `/manus-storage/<chave>`, que confere sessão e campeão
 * (ver `_core/storageProxy.ts`), então links já gravados no banco seguem valendo.
 *
 * P2-073-02: além da conferência textual da chave, nenhum componente do caminho (pasta ou arquivo) pode ser link
 * simbólico, a leitura abre o arquivo com O_NOFOLLOW e confere o caminho real dentro da raiz real, e a escrita usa
 * arquivo temporário aleatório de criação exclusiva (P3-073-02) seguido de rename.
 */
export function localStorageEnabled(): boolean {
  return Boolean(ENV.storageDir);
}

/** Caminho absoluto da chave dentro da pasta de arquivos, ou null se a chave tentar sair dela (conferência textual). */
export function localStorageFilePath(key: string): string | null {
  if (!ENV.storageDir || !key) return null;
  if (key.includes("\0") || key.includes("\\")) return null;
  const root = path.resolve(ENV.storageDir);
  const target = path.resolve(root, key);
  if (target === root || !target.startsWith(root + path.sep)) return null;
  if (key.split("/").some(part => part === "" || part === "." || part === "..")) return null;
  return target;
}

function isInside(root: string, target: string): boolean {
  return target === root || target.startsWith(root + path.sep);
}

/**
 * Confere, componente a componente, que o que EXISTE entre a raiz e o alvo não é link simbólico.
 * Devolve a raiz real. Componentes que ainda não existem são aceitos (serão criados por nós).
 */
async function assertNoSymlinks(root: string, target: string): Promise<string> {
  const realRoot = await fs.realpath(root);
  const relative = path.relative(root, target).split(path.sep);
  let current = root;
  for (const part of relative) {
    current = path.join(current, part);
    let stat;
    try {
      stat = await fs.lstat(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return realRoot;
      throw err;
    }
    if (stat.isSymbolicLink()) throw new Error("Armazenamento: link simbólico no caminho");
  }
  return realRoot;
}

export type LocalFile = { handle: FileHandle; size: number };

/**
 * Abre a chave para leitura, ou devolve null (inexistente, não é arquivo comum, link simbólico ou fora da raiz).
 * Quem chama deve fechar o `handle` (ou entregá-lo a um stream que o fecha).
 */
export async function localStorageOpen(key: string): Promise<LocalFile | null> {
  const target = localStorageFilePath(key);
  if (!target) return null;
  const root = path.resolve(ENV.storageDir);
  let handle: FileHandle | null = null;
  try {
    const realRoot = await assertNoSymlinks(root, target);
    handle = await fs.open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("não é arquivo comum");
    const real = await fs.realpath(target);
    if (!isInside(realRoot, real)) throw new Error("fora da raiz");
    return { handle, size: stat.size };
  } catch {
    await handle?.close().catch(() => {});
    return null;
  }
}

export async function localStoragePut(
  key: string,
  data: Buffer | Uint8Array | string,
): Promise<{ key: string; url: string }> {
  const target = localStorageFilePath(key);
  if (!target) throw new Error(`Chave de armazenamento inválida: ${key}`);
  const root = path.resolve(ENV.storageDir);
  await fs.mkdir(root, { recursive: true });
  const dir = path.dirname(target);
  await assertNoSymlinks(root, dir);
  await fs.mkdir(dir, { recursive: true });
  // Depois de criar as pastas que faltavam, confere de novo (uma pasta criada entre as duas conferências por
  // outro processo não pode ser um link para fora).
  const realRoot = await assertNoSymlinks(root, dir);
  if (!isInside(realRoot, await fs.realpath(dir))) throw new Error("Armazenamento: pasta fora da raiz");
  const temp = `${target}.${randomBytes(12).toString("hex")}.tmp`;
  let handle: FileHandle | null = null;
  try {
    handle = await fs.open(temp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o640);
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(temp, target);
  } catch (err) {
    await handle?.close().catch(() => {});
    await fs.rm(temp, { force: true }).catch(() => {});
    throw err;
  }
  return { key, url: `/manus-storage/${key}` };
}
