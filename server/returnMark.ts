/**
 * P2-23-30 (rodada 6). A IDENTIDADE da volta: uma geração por assento, gravada DENTRO do snapshot.
 *
 * A regra da rodada 5 comparava instantes (a marca em segundos do banco contra os milissegundos da própria
 * instância) e confundia a volta legítima de outra instância, no mesmo segundo, com uma volta anterior da
 * própria instância. Instantes não distinguem duas voltas que caem a menos de 1 s uma da outra; a identidade sim.
 *
 *  - Cada volta gravada soma 1 à geração do assento (`onlinePresence.p1` / `.p2`, dentro do `stateJson`;
 *    sem coluna nova). A gravação é por versão otimista: duas voltas nunca gravam a mesma geração, e a
 *    sequência das gerações é a ordem das voltas gravadas, sem relógio.
 *  - Quem guarda o prazo de uma queda anota a geração que conhecia ao cair. No vencimento, uma geração
 *    gravada que ele não conhece e que ele mesmo não gravou é uma volta de OUTRA instância depois da queda.
 *  - As gerações que a própria instância gravou depois da queda (a volta que estava pendente quando a
 *    conexão caiu e só chegou ao banco depois) não são voltas depois da queda.
 *  - Sem identidade no snapshot (partida gravada por uma versão anterior), vale a regra do tempo abaixo.
 */
export const PRESENCE_KEY = "onlinePresence";

type Seat = "p1" | "p2";

/** A geração de retorno gravada no estado para o assento, ou undefined se o estado não traz identidade. */
export function returnGenerationOf(state: unknown, seat: Seat): number | undefined {
  const meta = state && typeof state === "object" ? (state as Record<string, unknown>)[PRESENCE_KEY] : undefined;
  const value = meta && typeof meta === "object" ? (meta as Record<string, unknown>)[seat] : undefined;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Uma cópia do estado com a geração do assento trocada (as gerações do outro assento ficam).
 *
 * `operation` (rodada 7): a identidade ÚNICA desta gravação de volta, gravada junto (`op.p1` / `op.p2`). Duas
 * instâncias que gravam a volta do mesmo assento sobre a mesma versão produzem o mesmo estado e a mesma geração;
 * sem a identidade, quem perdeu a resposta da gravação e relê o banco tomaria a linha da OUTRA instância como sua
 * (a confirmação de uma resposta perdida compara o snapshot inteiro). Com ela, os dois snapshots nunca são iguais.
 */
export function withReturnGeneration<S extends object>(state: S, seat: Seat, generation: number, operation?: string): S {
  const meta = (state as Record<string, unknown>)[PRESENCE_KEY];
  const current = meta && typeof meta === "object" ? meta as Record<string, unknown> : {};
  if (operation === undefined) return { ...state, [PRESENCE_KEY]: { ...current, [seat]: generation } };
  const ops = current.op && typeof current.op === "object" ? current.op as Record<string, unknown> : {};
  return { ...state, [PRESENCE_KEY]: { ...current, [seat]: generation, op: { ...ops, [seat]: operation } } };
}

/**
 * P2-23-30, resíduo (rodada 7). Uma volta ainda pendente acha no banco uma geração maior do que a que ela
 * conhecia ao começar (`base`): outra instância gravou uma volta depois. Ela deixa de gravar a própria?
 *
 * A ordem de GRAVAÇÃO não é a ordem da presença: uma volta mais velha pode chegar ao banco depois de uma mais
 * nova, e vice-versa. O que diz qual é a mais velha é a conexão: se a conexão desta volta já CAIU nesta
 * instância (`dropped`), a presença que ela provaria acabou antes da volta gravada pela outra instância, e essa
 * volta mais nova já cancela todo prazo que a antiga cancelaria. Só então a antiga cede.
 *
 * Uma volta VIVA (a conexão segue no assento) nunca cede: a geração que a outra instância gravou pode ser
 * justamente a volta antiga dela, anterior a uma queda que ela guarda, e só a gravação PRÓPRIA desta volta
 * prova a presença para quem guarda o prazo.
 */
export function returnSupersededBy(input: { dropped: boolean; base: number; stored: number }): boolean {
  return input.dropped && input.stored > input.base;
}

/**
 * Houve uma volta, de OUTRA instância, depois do que quem guarda o prazo conhecia? As gerações de
 * `known + 1` até `stored` são as voltas gravadas desde então; as que a própria instância gravou (`own`)
 * não contam. Sobrando alguma, é uma volta de outra instância.
 */
export function otherReturnAfter(known: number, stored: number, own: Iterable<number> = []): boolean {
  const mine = new Set(own);
  for (let generation = known + 1; generation <= stored; generation++) if (!mine.has(generation)) return true;
  return false;
}

/**
 * P2-23-24 (rodada 5). A decisão do W.O. a partir da marca de retorno, sem nada de servidor.
 *
 * A instância que guarda o prazo de reconexão de um jogador lê a marca gravada no banco
 * (`player1ReconnectedAt` / `player2ReconnectedAt`) e decide se ela prova que o jogador voltou
 * DEPOIS de cair. A coluna guarda SEGUNDOS, e o MySQL ARREDONDA o que recebe em milissegundos
 * (09,7 s vira 10 s; 09,4 s vira 09 s), então a comparação trabalha com essa tolerância:
 *
 *  - a marca vale como "voltou depois de cair" se o seu segundo é igual ou posterior ao segundo da
 *    queda (o erro favorece quem volta, nunca o contrário);
 *  - exceção: a marca que ESTA instância gravou para uma volta ANTERIOR à queda atual, ou no mesmo
 *    milissegundo dela, não prova uma volta depois da queda nova. A instância sabe a ordem em
 *    milissegundos (`room.returnMarkedAt`); a marca do banco é a dela se está a menos de 1 s do
 *    valor que ela gravou, para cima (arredondou) ou para baixo (truncou).
 *
 * "No mesmo milissegundo" conta como anterior: a queda de um socket vem sempre DEPOIS da volta desse
 * mesmo socket, e o relógio só tem milissegundos (com a máquina disputada, a volta e a queda caem no
 * mesmo). A repetição 30× da rodada 5 achou isso: com `<` no lugar de `<=`, o prazo da queda nova
 * tratava a própria volta como uma volta posterior e a partida nunca acabava (logs 87 e 89).
 */
export const RETURN_MARK_TOLERANCE_MS = 1_000;

/** A marca do banco é a que esta instância gravou para uma volta anterior (ou simultânea) à queda atual? */
export function isOwnEarlierReturn(ownMark: number | undefined, markMs: number, disconnectedAt: number): boolean {
  return ownMark !== undefined && ownMark <= disconnectedAt && Math.abs(markMs - ownMark) < RETURN_MARK_TOLERANCE_MS;
}

/**
 * A volta gravada prova que o jogador voltou depois desta queda (por outra instância), então o W.O. não vale?
 * `active` é a partida ainda ativa no banco.
 *
 * Com identidade (`stored` é a geração gravada no snapshot), a decisão é pela identidade: `known` é a geração
 * que a instância conhecia ao cair (0 se nenhuma) e `own` as que ela mesma gravou depois; o tempo não entra.
 * Sem identidade no snapshot, vale a regra da marca em segundos (`markMs` é 0 quando não há marca).
 */
export function returnCancelsWalkover(input: {
  active: boolean; markMs: number; disconnectedAt: number; ownMark?: number;
  known?: number; stored?: number; own?: Iterable<number>;
}): boolean {
  const { active, markMs, disconnectedAt, ownMark, known, stored, own } = input;
  if (!active) return false;
  if (stored !== undefined) return otherReturnAfter(known ?? 0, stored, own);
  return markMs > 0
    && markMs >= Math.floor(disconnectedAt / 1_000) * 1_000
    && !isOwnEarlierReturn(ownMark, markMs, disconnectedAt);
}
