import { deleteAvatarIfUnlinked, listLinkedAvatarKeys } from './db';
import { storageDelete } from './storage';
import { localStorageEnabled, localStorageList, localStorageOpen } from './storageLocal';

/**
 * Ciclo de vida das fotos de perfil. A rota pública só entrega a foto que está vinculada a uma conta, então uma foto
 * trocada ou removida deixa de ser servida na hora. Aqui o arquivo também é apagado do armazenamento:
 *  - na hora, depois da troca ou da remoção (`deleteAvatarFile`);
 *  - e, para o que escapou (falha do armazenamento, queda do servidor entre a gravação e o banco, resultado incerto
 *    da transação), por uma varredura que apaga as fotos da pasta `avatars/` que não estão vinculadas.
 *
 * Coordenação com a vinculação (rodada 3, P2-89-R2-02): cada exclusão da varredura confere o vínculo e apaga com a
 * linha do dono travada no banco (`deleteAvatarIfUnlinked`), e `replaceUserAvatar` confere, com a mesma trava, que o
 * arquivo ainda existe antes de vincular. A trava é do banco, então vale entre instâncias. Os dois casos possíveis:
 *  - a varredura trava primeiro: apaga, e a vinculação, ao travar, não encontra o arquivo e recusa (nada é gravado);
 *  - a vinculação trava primeiro: grava, e a varredura, ao travar, vê a foto vinculada e não apaga.
 * A folga de `ORPHAN_MIN_AGE_MS` não é o que garante a integridade; só evita recusar um envio que ainda está em curso.
 *
 * Só o disco da VPS pode ser listado e apagado por este servidor. No armazenamento da Manus não há API de exclusão:
 * a foto antiga deixa de ser servida (a rota confere o vínculo), mas o objeto continua lá.
 */
export const ORPHAN_MIN_AGE_MS = 15 * 60 * 1000;
const SWEEP_EVERY_MS = 10 * 60 * 1000;
/** Varredura periódica, independente de novos envios (P3-89-R2-03). */
const PERIODIC_SWEEP_MS = 6 * 60 * 60 * 1000;
const STARTUP_SWEEP_DELAY_MS = 60 * 1000;
let lastSweep = 0;
let sweeping: Promise<number> | null = null;
let periodic: NodeJS.Timeout | null = null;

/** Apaga o arquivo de uma foto que já foi desvinculada; falha de armazenamento não derruba a operação. */
export async function deleteAvatarFile(key: string | null | undefined): Promise<void> {
  if (!key) return;
  try {
    await storageDelete(key);
  } catch (error) {
    console.error('[Avatar] Falha ao apagar foto antiga (a varredura tenta de novo):', error instanceof Error ? error.message : error);
  }
}

/**
 * O arquivo da foto ainda existe? Só o disco local pode sumir com ele (a varredura só roda lá); no armazenamento
 * da Manus nada apaga, então a resposta é sim.
 */
export async function avatarFileExists(key: string): Promise<boolean> {
  if (!localStorageEnabled()) return true;
  const file = await localStorageOpen(key);
  if (!file) return false;
  await file.handle.close().catch(() => {});
  return true;
}

export type SweepHooks = {
  /** Só para testes: chamado depois de listar os arquivos e ler os vínculos, antes de apagar. */
  afterSnapshot?: () => Promise<void>;
};

/** Apaga as fotos órfãs. Devolve quantas apagou. Uma varredura por vez neste processo. */
export function sweepOrphanAvatars(now: number = Date.now(), minAgeMs: number = ORPHAN_MIN_AGE_MS, hooks: SweepHooks = {}): Promise<number> {
  if (!localStorageEnabled()) return Promise.resolve(0);
  if (sweeping) return sweeping;
  sweeping = (async () => {
    const files = await localStorageList('avatars');
    // Foto: só para não travar à toa as contas com a foto em dia. A decisão de apagar é tomada de novo, com trava.
    const linked = await listLinkedAvatarKeys();
    await hooks.afterSnapshot?.();
    let removed = 0;
    for (const file of files) {
      if (linked.has(file.key) || now - file.mtimeMs < minAgeMs) continue;
      try {
        const result = { deleted: false };
        const outcome = await deleteAvatarIfUnlinked(file.key, async key => {
          result.deleted = (await storageDelete(key)) === 'deleted';
        });
        if (outcome === 'unlinked' && result.deleted) removed++;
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

/**
 * Recolhe as órfãs mesmo sem novos envios ou remoções (P3-89-R2-03): uma varredura um minuto depois de subir e
 * outra a cada 6 horas. Só com o disco local; o timer não segura o processo aberto.
 */
export function startAvatarSweeper(): void {
  if (periodic || !localStorageEnabled()) return;
  const run = () => maybeSweepOrphanAvatars();
  setTimeout(run, STARTUP_SWEEP_DELAY_MS).unref();
  periodic = setInterval(run, PERIODIC_SWEEP_MS);
  periodic.unref();
}

/** Só para testes. */
export function stopAvatarSweeper(): void {
  if (periodic) clearInterval(periodic);
  periodic = null;
}

/** Só para testes. */
export function resetAvatarSweepClock(): void {
  lastSweep = 0;
}
