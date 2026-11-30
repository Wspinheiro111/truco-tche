/**
 * Controle único das tarefas de fundo de uma sala (próxima mão, tempo de jogada
 * esgotado, fim da tolerância de reconexão, início e fim da partida, registro do
 * resultado).
 *
 * Cada sala tem um controlador só, e todas as tarefas dela dividem o mesmo orçamento
 * de falhas. O orçamento só volta a zero quando uma tarefa que falhou termina bem; um
 * cronômetro rearmado não o renova. Ao esgotar o orçamento, a sala entra em
 * indisponibilidade temporária: os cronômetros param, os jogadores são avisados e uma
 * sondagem lenta tenta retomar a partida a partir do último estado gravado. Depois de
 * um número fixo de sondagens sem sucesso, o controlador desiste e a partida fica no
 * banco para ser retomada na reconexão.
 *
 * Garantias:
 * - Uma tarefa fica ocupada desde que começa até terminar bem, ser descartada ou ser
 *   abandonada: durante a execução, a volta ao estado gravado, a espera da nova
 *   tentativa e a sondagem. Nesse tempo, outra chamada com o mesmo nome não faz nada.
 * - Há no máximo um cronômetro de sondagem e uma sondagem rodando por controlador, e no
 *   máximo `ROOM_HEALTH_PROBES` sondagens por indisponibilidade.
 * - Tarefas que dependem do estado da mão (próxima mão, tempo esgotado) são descartadas
 *   quando o estado gravado muda. Tarefas duráveis (`durable`, por exemplo o registro do
 *   resultado) nunca são descartadas por isso: elas são idempotentes e conferem no
 *   banco o que já foi feito. Uma tarefa durável precisa ter a obrigação gravada no
 *   banco antes de entrar aqui: depois da desistência, quem a conclui é a varredura
 *   persistente (`onlineResults.ts`), em qualquer instância, e não a memória.
 * - Cada tarefa com falha tem um dono por vez: a nova tentativa ou a sondagem. Quem
 *   assume troca a ficha da tarefa; quem perdeu a ficha para depois de cada espera e não
 *   refaz nem desfaz o que o novo dono fez.
 * - `dispose()` cancela todos os cronômetros, e o que ainda estiver em andamento é
 *   ignorado quando terminar.
 */

export const ROOM_TASK_RETRY_MS = 3_000;
export const ROOM_TASK_MAX_FAILURES = 3;
export const ROOM_HEALTH_PROBE_MS = 15_000;
export const ROOM_HEALTH_PROBES = 40;

export type RoomTaskHooks = {
  /** Volta a sala ao último estado gravado e reenvia o estado. Não arma cronômetros. */
  recover: () => Promise<unknown>;
  /** Retoma o que o estado gravado pede (cronômetro da vez, próxima mão, fim da partida). */
  resume?: () => void;
  /**
   * Marca do estado gravado da sala (por exemplo, a versão do snapshot). Uma tarefa que
   * depende do estado é descartada se a marca mudou desde a falha. Precisa ser algo que
   * só muda quando uma gravação dá certo.
   */
  version?: () => unknown;
  onUnavailable?: () => void;
  onAvailable?: () => void;
  /** A sala não se recuperou depois de todas as sondagens. */
  onGiveUp?: () => void;
};

export type RoomTaskOptions = {
  /** Sem sondagem: ao esgotar o orçamento, desiste na hora (por exemplo, o início da partida). */
  onExhausted?: () => void;
  /** Recuperação própria da tarefa, no lugar da volta ao snapshot (por exemplo, no início). */
  recover?: () => Promise<unknown>;
  /**
   * Tarefa durável: idempotente, não depende do estado em memória da mão, e nunca é
   * descartada porque a versão mudou (por exemplo, gravar o resultado da partida).
   */
  durable?: boolean;
};

type Task = () => Promise<unknown>;
/**
 * `token` identifica o dono atual da tarefa com falha. `running` indica que uma nova
 * tentativa já está executando a tarefa: a sondagem não a executa ao mesmo tempo.
 */
type Entry = { task: Task; options: RoomTaskOptions; mark: unknown; token: number; running: boolean };

export class RoomTaskController {
  failures = 0;
  unavailable = false;
  gaveUp = false;
  probes = 0;
  /** Nomes ocupados: em execução, recuperando, com nova tentativa marcada ou à espera da sondagem. */
  private readonly busy = new Set<string>();
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly failing = new Map<string, Entry>();
  private probeTimer: ReturnType<typeof setTimeout> | null = null;
  private probing = false;
  private needsResume = false;
  private nextToken = 0;
  /** Muda no `dispose()`: o que estava em andamento antes é ignorado ao terminar. */
  private epoch = 0;

  constructor(private readonly name: string, private readonly hooks: RoomTaskHooks) {}

  /** Tarefas ocupadas, com nova tentativa ou à espera da sondagem. */
  pending() {
    return {
      busy: Array.from(this.busy),
      retries: Array.from(this.retries.keys()),
      failing: Array.from(this.failing.keys()),
      probeScheduled: this.probeTimer !== null,
      probing: this.probing,
    };
  }

  run(label: string, task: Task, options: RoomTaskOptions = {}): void {
    if (this.gaveUp) return;
    // A mesma tarefa já está em algum ponto do ciclo: não duplica.
    if (this.busy.has(label)) return;
    this.busy.add(label);
    if (this.unavailable) {
      // Em indisponibilidade, quem roda é a sondagem, depois de voltar ao estado gravado.
      this.setFailing(label, task, options, this.hooks.version?.());
      return;
    }
    void this.execute(label, task, options);
  }

  /** Grava a tarefa com falha com uma ficha nova: quem tinha a anterior perde a vez. */
  private setFailing(label: string, task: Task, options: RoomTaskOptions, mark: unknown): number {
    const token = ++this.nextToken;
    this.failing.set(label, { task, options, mark, token, running: false });
    return token;
  }

  /** A nova tentativa ainda é dona da tarefa? */
  private owns(label: string, token: number) {
    return this.failing.get(label)?.token === token;
  }

  /** Cancela tudo o que estava marcado para esta sala (sala apagada). */
  dispose() {
    this.epoch += 1;
    this.clearRetries();
    this.failing.clear();
    this.busy.clear();
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.probeTimer = null;
    this.gaveUp = true;
  }

  /**
   * Executa a tarefa. `token` é a ficha da nova tentativa que a executa: se a ficha
   * mudou quando a tarefa termina (a sondagem assumiu ou a tarefa foi refeita), o
   * resultado desta execução não mexe mais no ciclo.
   */
  private async execute(label: string, task: Task, options: RoomTaskOptions, token?: number): Promise<void> {
    const epoch = this.epoch;
    try {
      await task();
    } catch (error) {
      if (epoch !== this.epoch) return;
      if (token !== undefined && !this.owns(label, token)) return;
      await this.failed(label, task, options, error);
      return;
    }
    if (epoch !== this.epoch) return;
    if (token !== undefined && !this.owns(label, token)) return;
    this.succeeded(label);
  }

  private succeeded(label: string) {
    this.busy.delete(label);
    if (!this.failing.delete(label)) return;
    this.afterFailingCleared();
  }

  /** Volta o orçamento a zero e retoma a sala quando a última tarefa com falha saiu. */
  private afterFailingCleared() {
    if (this.failing.size > 0) return;
    this.failures = 0;
    if (this.needsResume) {
      this.needsResume = false;
      this.safe("resume", () => this.hooks.resume?.());
    }
  }

  private async failed(label: string, task: Task, options: RoomTaskOptions, error: unknown) {
    const epoch = this.epoch;
    this.failures += 1;
    console.error(`[RoomTask] ${this.name}: ${label} falhou (${this.failures}/${ROOM_TASK_MAX_FAILURES}):`, error);
    if (this.unavailable) {
      // Outra tarefa já esgotou o orçamento: a sondagem refaz esta.
      this.setFailing(label, task, options, this.failing.get(label)?.mark ?? this.hooks.version?.());
      if (!this.probing) this.scheduleProbe();
      return;
    }
    if (this.failures >= ROOM_TASK_MAX_FAILURES && options.onExhausted) {
      this.busy.delete(label);
      this.failing.delete(label);
      if (this.failing.size === 0) this.failures = 0;
      this.safe("onExhausted", options.onExhausted);
      return;
    }
    // Tarefa durável não depende da memória da mão: não precisa voltar ao snapshot.
    const recovered = options.durable ? true : await this.restore(options);
    if (epoch !== this.epoch) return;
    const mark = options.durable ? undefined : this.hooks.version?.();
    const token = this.setFailing(label, task, options, mark);
    // Recalculado depois da espera: outra tarefa pode ter falhado nesse meio tempo.
    if (this.unavailable) return;
    if (this.failures >= ROOM_TASK_MAX_FAILURES) {
      this.enterUnavailable();
      return;
    }
    this.retries.set(label, setTimeout(() => { void this.retry(label, token, recovered); }, ROOM_TASK_RETRY_MS));
  }

  /** Volta ao estado gravado. Devolve false se o banco não respondeu. */
  private async restore(options: RoomTaskOptions): Promise<boolean> {
    try {
      await (options.recover ?? this.hooks.recover)();
      if (!options.recover) this.needsResume = true;
      return true;
    } catch (recoverError) {
      console.error(`[RoomTask] ${this.name}: não foi possível restaurar o último estado gravado:`, recoverError);
      return false;
    }
  }

  private obsolete(entry: Entry | undefined) {
    return Boolean(entry && !entry.options.durable && this.hooks.version && this.hooks.version() !== entry.mark);
  }

  /**
   * Nova tentativa, dona da tarefa enquanto tiver a ficha `token`. Depois de cada
   * espera, confere a ficha de novo: se a sondagem assumiu (e talvez já concluiu e
   * removeu a tarefa), esta tentativa para sem refazer nada.
   */
  private async retry(label: string, token: number, recovered: boolean) {
    const epoch = this.epoch;
    if (this.retries.has(label)) this.retries.delete(label);
    // Em indisponibilidade, a tarefa continua ocupada em `failing` e a sondagem a refaz.
    if (this.gaveUp || this.unavailable || !this.owns(label, token)) return;
    const entry = this.failing.get(label)!;
    if (this.obsolete(entry)) {
      // A sala andou (outra jogada, outra instância): a tentativa ficou obsoleta.
      this.dropObsolete(label);
      return;
    }
    // A memória pode ter ficado com o que a tarefa mudou antes de falhar. Sem voltar ao
    // estado gravado, a tarefa não é refeita: ela acharia que já terminou.
    if (!recovered) {
      const restored = await this.restore(entry.options);
      if (epoch !== this.epoch) return;
      // A sondagem pode ter assumido durante a espera.
      if (this.gaveUp || this.unavailable || !this.owns(label, token)) return;
      if (!restored) {
        await this.failed(label, entry.task, entry.options, new Error("estado gravado indisponível"));
        return;
      }
      if (this.obsolete(this.failing.get(label))) {
        this.dropObsolete(label);
        return;
      }
    }
    entry.running = true;
    void this.execute(label, entry.task, entry.options, token);
  }

  private dropObsolete(label: string) {
    console.log(`[RoomTask] ${this.name}: ${label} descartada, a sala mudou desde a falha.`);
    this.failing.delete(label);
    this.busy.delete(label);
    this.afterFailingCleared();
  }

  private clearRetries() {
    for (const timer of Array.from(this.retries.values())) clearTimeout(timer);
    this.retries.clear();
  }

  /** Idempotente: uma indisponibilidade por vez, com um cronômetro de sondagem só. */
  private enterUnavailable() {
    if (this.unavailable || this.gaveUp) return;
    this.clearRetries();
    this.unavailable = true;
    this.probes = 0;
    console.error(`[RoomTask] ${this.name}: indisponível; sondando a cada ${ROOM_HEALTH_PROBE_MS} ms.`);
    this.safe("onUnavailable", () => this.hooks.onUnavailable?.());
    this.scheduleProbe();
  }

  private scheduleProbe() {
    if (this.probeTimer || this.probing || this.gaveUp) return;
    this.probeTimer = setTimeout(() => { void this.probe(); }, ROOM_HEALTH_PROBE_MS);
  }

  private async probe() {
    const epoch = this.epoch;
    this.probeTimer = null;
    if (this.gaveUp || this.probing || !this.unavailable) return;
    this.probing = true;
    this.probes += 1;
    let healthy = false;
    try {
      await this.hooks.recover();
      healthy = true;
    } catch (error) {
      console.error(`[RoomTask] ${this.name}: sondagem ${this.probes}/${ROOM_HEALTH_PROBES} falhou:`, error);
    }
    if (epoch !== this.epoch) return;
    // A sala continua indisponível até a sondagem terminar: uma tarefa marcada no meio
    // dela (por exemplo, o registro do resultado depois do fim) entra na fila e é
    // refeita aqui mesmo.
    while (healthy) {
      // Tarefas em execução por uma nova tentativa seguem com ela; a sondagem pega as outras.
      const next = Array.from(this.failing.entries()).find(([, item]) => !item.running);
      if (!next) break;
      const [label, entry] = next;
      // A sondagem assume a tarefa: cancela a nova tentativa marcada e troca a ficha, e
      // uma nova tentativa que esteja no meio de uma espera para quando acordar.
      const timer = this.retries.get(label);
      if (timer) { clearTimeout(timer); this.retries.delete(label); }
      const token = ++this.nextToken;
      entry.token = token;
      entry.running = true;
      if (this.obsolete(entry)) {
        // O estado gravado mudou enquanto a sala estava indisponível (outra instância
        // seguiu a partida): a tarefa antiga não vale mais.
        console.log(`[RoomTask] ${this.name}: ${label} descartada na sondagem, a sala mudou desde a falha.`);
        this.failing.delete(label);
        this.busy.delete(label);
        continue;
      }
      try {
        await entry.task();
      } catch (error) {
        if (epoch !== this.epoch) return;
        console.error(`[RoomTask] ${this.name}: ${label} falhou de novo na sondagem ${this.probes}:`, error);
        if (this.owns(label, token)) entry.running = false;
        healthy = false;
        break;
      }
      if (epoch !== this.epoch) return;
      if (this.owns(label, token)) {
        this.failing.delete(label);
        this.busy.delete(label);
      }
    }
    this.probing = false;
    if (healthy) {
      this.unavailable = false;
      this.failures = 0;
      this.needsResume = false;
      console.log(`[RoomTask] ${this.name}: retomada depois de ${this.probes} sondagem(ns).`);
      this.safe("onAvailable", () => this.hooks.onAvailable?.());
      this.safe("resume", () => this.hooks.resume?.());
      return;
    }
    if (this.probes >= ROOM_HEALTH_PROBES) {
      this.giveUp();
      return;
    }
    this.scheduleProbe();
  }

  private giveUp() {
    console.error(`[RoomTask] ${this.name}: sem recuperação depois de ${this.probes} sondagens; a partida fica no banco para a reconexão.`);
    const durable = Array.from(this.failing.keys()).filter(label => this.failing.get(label)?.options.durable);
    this.epoch += 1;
    this.clearRetries();
    this.failing.clear();
    this.busy.clear();
    this.gaveUp = true;
    this.safe("onGiveUp", () => this.hooks.onGiveUp?.());
    // A obrigação das tarefas duráveis está gravada no banco: a varredura persistente
    // conclui, nesta ou em outra instância, sem limite de tentativas.
    if (durable.length) console.error(`[RoomTask] ${this.name}: ${durable.join(", ")} ficam com a varredura persistente.`);
  }

  private safe(hook: string, fn: () => unknown) {
    try { fn(); } catch (error) { console.error(`[RoomTask] ${this.name}: ${hook} falhou:`, error); }
  }
}

const controllers = new WeakMap<object, RoomTaskController>();

/**
 * O controlador da sala, criado na primeira tarefa. Depois de uma desistência, a
 * próxima tarefa (por exemplo, a de um jogador que voltou) começa um controlador novo.
 */
export function roomTasks(room: object, name: string, hooks: () => RoomTaskHooks): RoomTaskController {
  let controller = controllers.get(room);
  if (!controller || controller.gaveUp) {
    controller = new RoomTaskController(name, hooks());
    controllers.set(room, controller);
  }
  return controller;
}
