import fs from "node:fs/promises";
import path from "node:path";
import { ENV } from "./_core/env";

/**
 * Armazenamento no disco do servidor (VPS), usado quando `STORAGE_DIR` está definida.
 * Os arquivos continuam sendo servidos pelo mesmo endereço `/manus-storage/<chave>`, que confere sessão e campeão
 * (ver `_core/storageProxy.ts`), então links já gravados no banco seguem valendo.
 */
export function localStorageEnabled(): boolean {
  return Boolean(ENV.storageDir);
}

/** Caminho absoluto da chave dentro da pasta de arquivos, ou null se a chave tentar sair dela. */
export function localStorageFilePath(key: string): string | null {
  if (!ENV.storageDir || !key) return null;
  const root = path.resolve(ENV.storageDir);
  const target = path.resolve(root, key);
  if (target === root || !target.startsWith(root + path.sep)) return null;
  if (key.split("/").some(part => part === "" || part === "." || part === "..")) return null;
  return target;
}

export async function localStoragePut(
  key: string,
  data: Buffer | Uint8Array | string,
): Promise<{ key: string; url: string }> {
  const target = localStorageFilePath(key);
  if (!target) throw new Error(`Chave de armazenamento inválida: ${key}`);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temp, data);
  await fs.rename(temp, target);
  return { key, url: `/manus-storage/${key}` };
}
