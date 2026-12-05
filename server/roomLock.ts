/**
 * Uma operação por vez em cada sala.
 *
 * Cada ação de uma sala online (jogada, Truco, Envido, Flor, desistência, tempo esgotado,
 * próxima mão, reconexão, sincronização) lê o estado da sala em memória, valida, aplica a
 * transição, grava o snapshot com controle de versão e só então avisa os jogadores. Se duas
 * ações da mesma sala se intercalam nesse caminho, a segunda parte da mesma versão que a
 * primeira ainda está gravando: perde a gravação, a sala volta ao estado gravado e a jogada
 * legítima é recusada ("Estado atualizado por outra instância").
 *
 * `withRoomLock` executa as operações da mesma sala uma depois da outra, na ordem de chegada,
 * do começo ao fim (inclusive a gravação e a emissão). Salas diferentes não se esperam.
 *
 * O que isto NÃO substitui: a gravação otimista por versão no banco (`updateActiveOnlineGame`)
 * continua sendo a proteção entre instâncias do servidor; esta fila só existe na memória de
 * uma instância e serve para a instância não competir consigo mesma.
 *
 * Regras de uso:
 *  - a trava é tomada só na ENTRADA (o manipulador do socket, o temporizador, a tarefa); as
 *    funções internas que a operação chama não a tomam de novo, ou esperariam por si mesmas;
 *  - uma operação com a trava nunca espera por outra sala;
 *  - uma operação que falha (lança) libera a sala para a seguinte.
 *
 * Observação e admissão (P3-23-09):
 *  - cada sala tem a profundidade da fila (esperando + em andamento), a operação em andamento
 *    (rótulo e desde quando) e os totais de espera e duração; `roomLockStats` e
 *    `roomLockMetrics` mostram isso, e uma operação lenta é avisada no log (uma vez, com o
 *    rótulo e a sala), SEM soltar a trava: a sala só passa para a seguinte quando ela termina;
 *  - uma ação de jogador (`essential: false`) não entra numa fila já com
 *    `ROOM_LOCK_MAX_QUEUE` operações: é recusada na hora (`RoomBusyError`) e nunca roda.
 *    Operações internas (tempo esgotado, próxima mão, fim da partida, recuperação) são
 *    essenciais por padrão e sempre entram;
 *  - quando a fila esvazia, tudo o que era da sala sai da memória.
 */

export const ROOM_LOCK_MAX_QUEUE = 32;
export const ROOM_LOCK_SLOW_MS = 5_000;

/** A fila da sala já está cheia: a ação do jogador foi recusada sem rodar. */
export class RoomBusyError extends Error {
  constructor(readonly code: string, readonly depth: number, readonly label: string) {
    super(`sala ${code}: fila cheia (${depth} operações); "${label}" recusada`);
    this.name = "RoomBusyError";
  }
}

export type RoomLockOptions = {
  /** Nome da operação no log e nas métricas (por exemplo, o evento do socket). */
  label?: string;
  /** false: ação de jogador, recusada se a fila estiver cheia. Padrão: true (operação interna). */
  essential?: boolean;
};

type RoomQueue = {
  tail: Promise<void>;
  depth: number;
  running: { label: string; since: number } | null;
  completed: number;
  failed: number;
  rejected: number;
  maxWaitMs: number;
  maxDurationMs: number;
  slowReported: number;
};

const queues = new Map<string, RoomQueue>();
const totals = { completed: 0, failed: 0, rejected: 0, slow: 0, maxWaitMs: 0, maxDurationMs: 0 };
let limits = { maxQueue: ROOM_LOCK_MAX_QUEUE, slowMs: ROOM_LOCK_SLOW_MS };
let warn: (message: string) => void = message => console.warn(message);

/** Para os testes: troca os limites e o destino dos avisos (devolve a função que desfaz). */
export function configureRoomLockForTests(options: { maxQueue?: number; slowMs?: number; warn?: (message: string) => void }) {
  const previous = { limits, warn };
  limits = { maxQueue: options.maxQueue ?? limits.maxQueue, slowMs: options.slowMs ?? limits.slowMs };
  if (options.warn) warn = options.warn;
  return () => { limits = previous.limits; warn = previous.warn; };
}

/** Operações da sala `code` esperando ou em andamento (para os testes e o monitoramento). */
export function roomLockPending(code: string): boolean {
  return queues.has(code);
}

/** A fila de uma sala agora: profundidade, operação em andamento (há quanto tempo) e totais. */
export function roomLockStats(code: string) {
  const queue = queues.get(code);
  if (!queue) return null;
  const now = Date.now();
  return {
    depth: queue.depth,
    waiting: Math.max(0, queue.depth - (queue.running ? 1 : 0)),
    running: queue.running ? { label: queue.running.label, forMs: now - queue.running.since } : null,
    completed: queue.completed,
    failed: queue.failed,
    rejected: queue.rejected,
    maxWaitMs: queue.maxWaitMs,
    maxDurationMs: queue.maxDurationMs,
  };
}

/** Todas as salas com fila agora e os totais desde o início do processo. */
export function roomLockMetrics() {
  return {
    rooms: Array.from(queues.keys()).map(code => ({ code, ...roomLockStats(code)! })),
    totals: { ...totals },
  };
}

/**
 * Resumo sem códigos de sala (pode ir para o /api/health): quantas salas têm fila, a fila
 * mais funda, a operação em andamento mais antiga e os totais.
 */
export function roomLockSummary() {
  const now = Date.now();
  let deepest = 0;
  let longestRunningMs = 0;
  for (const queue of Array.from(queues.values())) {
    deepest = Math.max(deepest, queue.depth);
    if (queue.running) longestRunningMs = Math.max(longestRunningMs, now - queue.running.since);
  }
  return { rooms: queues.size, deepest, longestRunningMs, totals: { ...totals } };
}

export function withRoomLock<T>(code: string | null | undefined, operation: () => Promise<T> | T, options: RoomLockOptions = {}): Promise<T> {
  // Sem sala (o socket ainda não entrou em nenhuma): nada a serializar.
  if (!code) return Promise.resolve().then(operation);
  const label = options.label ?? "operação";
  const existing = queues.get(code);
  if (existing && options.essential === false && existing.depth >= limits.maxQueue) {
    existing.rejected += 1;
    totals.rejected += 1;
    warn(`[RoomLock] sala ${code}: fila cheia (${existing.depth}); "${label}" recusada`);
    return Promise.reject(new RoomBusyError(code, existing.depth, label));
  }
  const queue: RoomQueue = existing ?? {
    tail: Promise.resolve(), depth: 0, running: null, completed: 0, failed: 0, rejected: 0, maxWaitMs: 0, maxDurationMs: 0, slowReported: 0,
  };
  if (!existing) queues.set(code, queue);
  queue.depth += 1;
  const enqueuedAt = Date.now();
  const previous = queue.tail;
  // A anterior terminando bem ou mal libera a seguinte.
  const run = previous.then(async () => {
    const startedAt = Date.now();
    const waitMs = startedAt - enqueuedAt;
    queue.maxWaitMs = Math.max(queue.maxWaitMs, waitMs);
    totals.maxWaitMs = Math.max(totals.maxWaitMs, waitMs);
    queue.running = { label, since: startedAt };
    // Aviso de operação lenta: só observa. A trava continua com ela até terminar.
    const slow = setTimeout(() => {
      queue.slowReported += 1;
      totals.slow += 1;
      warn(`[RoomLock] sala ${code}: "${label}" segura a sala há mais de ${limits.slowMs} ms (${queue.depth - 1} esperando)`);
    }, limits.slowMs);
    slow.unref?.();
    try {
      const value = await operation();
      queue.completed += 1;
      totals.completed += 1;
      return value;
    } catch (error) {
      queue.failed += 1;
      totals.failed += 1;
      throw error;
    } finally {
      clearTimeout(slow);
      const durationMs = Date.now() - startedAt;
      queue.maxDurationMs = Math.max(queue.maxDurationMs, durationMs);
      totals.maxDurationMs = Math.max(totals.maxDurationMs, durationMs);
      queue.running = null;
    }
  });
  const tail = run.then(() => undefined, () => undefined);
  queue.tail = tail;
  void tail.then(() => {
    queue.depth -= 1;
    if (queue.depth === 0 && queues.get(code) === queue) queues.delete(code);
  });
  return run;
}
