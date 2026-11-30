/**
 * Controle único das tarefas de fundo de uma sala (próxima mão, tempo de jogada
 * esgotado, fim da tolerância de reconexão, início e fim da partida).
 *
 * Cada sala tem um controlador só, e todas as tarefas dela dividem o mesmo orçamento
 * de falhas. O orçamento só volta a zero quando uma tarefa que falhou termina bem; um
 * cronômetro rearmado não o renova. Ao esgotar o orçamento, a sala entra em
 * indisponibilidade temporária: os cronômetros param, os jogadores são avisados e uma
 * sondagem lenta tenta retomar a partida a partir do último estado gravado. Depois de
 * um número fixo de sondagens sem sucesso, o controlador desiste e a partida fica no
 * banco para ser retomada na reconexão.
 */

export const ROOM_TASK_RETRY_MS = 3_000;
export const ROOM_TASK_MAX_FAILURES = 3;
export const ROOM_HEALTH_PROBE_MS = 15_000;
export const ROOM_HEALTH_PROBES = 40;

export type RoomTaskHooks = {
  /** Volta a sala ao último estado gravado e reenvia o estado. Não arma cronômetros. */
  recover: () => Promise<unknown>;
  /** Rearma os cronômetros depois que a sala se recuperou. */
  resume?: () => void;
  /**
   * Marca do estado gravado da sala (por exemplo, a versão do snapshot). Uma tentativa,
   * ou uma tarefa refeita na sondagem, é descartada se a marca mudou desde a falha.
   * Precisa ser algo que só muda quando uma gravação dá certo.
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
};

type Task = () => Promise<unknown>;

export class RoomTaskController {
  failures = 0;
  unavailable = false;
  gaveUp = false;
  probes = 0;
  private readonly running = new Set<string>();
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly failing = new Map<string, { task: Task; options: RoomTaskOptions; mark: unknown }>();
  private probeTimer: ReturnType<typeof setTimeout> | null = null;
  private needsResume = false;

  constructor(private readonly name: string, private readonly hooks: RoomTaskHooks) {}

  /** Tarefas com nova tentativa ou sondagem pendente. */
  pending() {
    return { retries: Array.from(this.retries.keys()), failing: Array.from(this.failing.keys()), running: Array.from(this.running) };
  }

  run(label: string, task: Task, options: RoomTaskOptions = {}): void {
    if (this.gaveUp) return;
    // A mesma tarefa já está rodando, ou tem uma nova tentativa marcada: não duplica.
    if (this.running.has(label) || this.retries.has(label)) return;
    // Em indisponibilidade, quem retoma é a sondagem.
    if (this.unavailable) return;
    void this.execute(label, task, options);
  }

  /** Cancela tudo o que estava marcado para esta sala (desistência ou sala apagada). */
  dispose() {
    for (const timer of Array.from(this.retries.values())) clearTimeout(timer);
    this.retries.clear();
    this.failing.clear();
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.probeTimer = null;
    this.gaveUp = true;
  }

  private async execute(label: string, task: Task, options: RoomTaskOptions): Promise<boolean> {
    this.running.add(label);
    try {
      await task();
      this.running.delete(label);
      this.succeeded(label);
      return true;
    } catch (error) {
      this.running.delete(label);
      await this.failed(label, task, options, error);
      return false;
    }
  }

  private succeeded(label: string) {
    if (!this.failing.delete(label)) return;
    if (this.failing.size === 0) this.failures = 0;
    if (this.needsResume && this.failing.size === 0) {
      this.needsResume = false;
      this.safe("resume", () => this.hooks.resume?.());
    }
  }

  private async failed(label: string, task: Task, options: RoomTaskOptions, error: unknown) {
    this.failures += 1;
    const exhausted = this.failures >= ROOM_TASK_MAX_FAILURES;
    console.error(`[RoomTask] ${this.name}: ${label} falhou (${this.failures}/${ROOM_TASK_MAX_FAILURES}):`, error);
    if (this.unavailable) {
      this.failing.set(label, { task, options, mark: this.failing.get(label)?.mark ?? this.hooks.version?.() });
      return;
    }

    if (exhausted && options.onExhausted) {
      this.failing.delete(label);
      if (this.failing.size === 0) this.failures = 0;
      this.safe("onExhausted", options.onExhausted);
      return;
    }
    const recovered = await this.restore(options);
    this.failing.set(label, { task, options, mark: this.hooks.version?.() });
    if (exhausted) {
      this.enterUnavailable();
      return;
    }
    this.retries.set(label, setTimeout(() => { void this.retry(label, task, options, recovered); }, ROOM_TASK_RETRY_MS));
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

  private async retry(label: string, task: Task, options: RoomTaskOptions, recovered: boolean) {
    this.retries.delete(label);
    if (this.gaveUp || this.unavailable) return;
    const entry = this.failing.get(label);
    if (this.hooks.version && entry && this.hooks.version() !== entry.mark) {
      // A sala andou (outra jogada, outra instância): a tentativa ficou obsoleta.
      this.dropObsolete(label);
      return;
    }
    // A memória pode ter ficado com o que a tarefa mudou antes de falhar. Sem voltar ao
    // estado gravado, a tarefa não é refeita: ela acharia que já terminou.
    if (!recovered && !await this.restore(options)) {
      await this.failed(label, task, options, new Error("estado gravado indisponível"));
      return;
    }
    if (!recovered && this.hooks.version && entry && this.hooks.version() !== entry.mark) {
      this.dropObsolete(label);
      return;
    }
    void this.execute(label, task, options);
  }

  private dropObsolete(label: string) {
    console.log(`[RoomTask] ${this.name}: ${label} descartada, a sala mudou desde a falha.`);
    this.failing.delete(label);
    if (this.failing.size === 0) {
      this.failures = 0;
      if (this.needsResume) { this.needsResume = false; this.safe("resume", () => this.hooks.resume?.()); }
    }
  }

  private enterUnavailable() {
    for (const timer of Array.from(this.retries.values())) clearTimeout(timer);
    this.retries.clear();
    this.unavailable = true;
    this.probes = 0;
    console.error(`[RoomTask] ${this.name}: indisponível; sondando a cada ${ROOM_HEALTH_PROBE_MS} ms.`);
    this.safe("onUnavailable", () => this.hooks.onUnavailable?.());
    this.scheduleProbe();
  }

  private scheduleProbe() {
    this.probeTimer = setTimeout(() => { void this.probe(); }, ROOM_HEALTH_PROBE_MS);
  }

  private async probe() {
    this.probeTimer = null;
    if (this.gaveUp) return;
    this.probes += 1;
    let healthy = false;
    try {
      await this.hooks.recover();
      healthy = true;
    } catch (error) {
      console.error(`[RoomTask] ${this.name}: sondagem ${this.probes}/${ROOM_HEALTH_PROBES} falhou:`, error);
    }
    if (healthy) {
      // A sala volta a aceitar tarefas já durante a sondagem: uma tarefa refeita aqui
      // pode marcar outra (por exemplo, o registro do resultado depois do fim).
      this.unavailable = false;
      for (const [label, { task, mark }] of Array.from(this.failing.entries())) {
        if (this.running.has(label)) continue;
        if (this.hooks.version && this.hooks.version() !== mark) {
          // O estado gravado mudou enquanto a sala estava indisponível (outra instância
          // seguiu a partida): a tarefa antiga não vale mais.
          console.log(`[RoomTask] ${this.name}: ${label} descartada na sondagem, a sala mudou desde a falha.`);
          this.failing.delete(label);
          continue;
        }
        this.running.add(label);
        try {
          await task();
          this.running.delete(label);
          this.failing.delete(label);
        } catch (error) {
          this.running.delete(label);
          console.error(`[RoomTask] ${this.name}: ${label} falhou de novo na sondagem ${this.probes}:`, error);
          healthy = false;
          break;
        }
      }
    }
    if (healthy) {
      this.failures = 0;
      this.needsResume = false;
      console.log(`[RoomTask] ${this.name}: retomada depois de ${this.probes} sondagem(ns).`);
      this.safe("onAvailable", () => this.hooks.onAvailable?.());
      this.safe("resume", () => this.hooks.resume?.());
      return;
    }
    this.unavailable = true;
    for (const timer of Array.from(this.retries.values())) clearTimeout(timer);
    this.retries.clear();
    if (this.probes >= ROOM_HEALTH_PROBES) {
      console.error(`[RoomTask] ${this.name}: sem recuperação depois de ${this.probes} sondagens; a partida fica no banco para a reconexão.`);
      this.dispose();
      this.safe("onGiveUp", () => this.hooks.onGiveUp?.());
      return;
    }
    this.scheduleProbe();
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
