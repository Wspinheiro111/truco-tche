/**
 * Candidato 23 da revisão interna (P3-23-09): a admissão limitada da fila da sala vale só para o que
 * um jogador pede (as ações, a reconexão e a sincronização). O que o servidor faz por conta própria
 * (tempo esgotado, fim por W.O., próxima mão, fim da partida, recuperação) é essencial e nunca é
 * recusado por fila cheia. Este teste fixa a lista: se alguém marcar `essential: false` numa tarefa
 * interna, ou deixar de marcar numa ação de jogador, ele falha. O comportamento em si (a operação
 * interna entra com a fila cheia, a do jogador volta com room_busy) está em roomLock.test.ts.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const server = readFileSync(resolve(process.cwd(), "server/socketServer.ts"), "utf8");

describe("admissão da fila da sala: só o que o jogador pede pode ser recusado", () => {
  it("exatamente três pontos usam essential: false (ações da sala, reconexão e sincronização); as tarefas internas não", () => {
    const marked = Array.from(server.matchAll(/\{[^{}]*essential: false[^{}]*\}/g)).map(match => match[0].replace(/\s+/g, " "));
    expect(marked).toEqual([
      "{ label, essential: false }",
      '{ label: "reconnect_game", essential: false }',
      '{ label: "sync_game_state", essential: false }',
    ]);
  });
});
