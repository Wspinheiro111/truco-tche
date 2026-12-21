import { listLinkedAvatarKeys } from './db';
import { storageDelete } from './storage';
import { localStorageEnabled, localStorageList } from './storageLocal';

/**
 * Ciclo de vida das fotos de perfil. A rota pública só entrega a foto que está vinculada a uma conta, então uma foto
 * trocada ou removida deixa de ser servida na hora. Aqui o arquivo também é apagado do armazenamento:
 *  - na hora, depois da troca ou da remoção (`deleteAvatarFile`);
 *  - e, para o que escapou (falha do armazenamento, queda do servidor entre a gravação e o banco), por uma varredura
 *    que apaga toda foto da pasta `avatars/` que não está vinculada a nenhuma conta e tem mais de `ORPHAN_MIN_AGE_MS`
 *    (a folga evita apagar a foto que acabou de ser gravada e ainda não foi vinculada).
 * Só o disco da VPS pode ser listado e apagado por este servidor; no armazenamento da Manus a garantia é a da rota.
 */
export const ORPHAN_MIN_AGE_MS = 15 * 60 * 1000;
const SWEEP_EVERY_MS = 10 * 60 * 1000;
let lastSweep = 0;
let sweeping: Promise<number> | null = null;

/** Apaga o arquivo de uma foto; falha de armazenamento não derruba a operação (a varredura recolhe depois). */
export async function deleteAvatarFile(key: string | null | undefined): Promise<void> {
  if (!key) return;
  try {
    await storageDelete(key);
  } catch (error) {
    console.error('[Avatar] Falha ao apagar foto antiga (a varredura tenta de novo):', error instanceof Error ? error.message : error);
  }
}

/** Apaga as fotos órfãs. Devolve quantas apagou. Uma varredura por vez. */
export function sweepOrphanAvatars(now: number = Date.now(), minAgeMs: number = ORPHAN_MIN_AGE_MS): Promise<number> {
  if (!localStorageEnabled()) return Promise.resolve(0);
  if (sweeping) return sweeping;
  sweeping = (async () => {
    // As chaves vinculadas são lidas DEPOIS da listagem: uma foto vinculada entre as duas leituras não é apagada.
    const files = await localStorageList('avatars');
    const linked = await listLinkedAvatarKeys();
    let removed = 0;
    for (const file of files) {
      if (linked.has(file.key) || now - file.mtimeMs < minAgeMs) continue;
      try {
        if ((await storageDelete(file.key)) === 'deleted') removed++;
      } catch (error) {
        console.error('[Avatar] Falha ao apagar foto órfã:', error instanceof Error ? error.message : error);
      }
    }
    return removed;
  })().finally(() => { sweeping = null; });
  return sweeping;
}

/** Dispara a varredura no máximo uma vez a cada 10 minutos por processo, sem atrasar quem a chamou. */
export function maybeSweepOrphanAvatars(now: number = Date.now()): void {
  if (now - lastSweep < SWEEP_EVERY_MS) return;
  lastSweep = now;
  void sweepOrphanAvatars(now).catch(error => console.error('[Avatar] Varredura falhou:', error instanceof Error ? error.message : error));
}

/** Só para testes. */
export function resetAvatarSweepClock(): void {
  lastSweep = 0;
}
