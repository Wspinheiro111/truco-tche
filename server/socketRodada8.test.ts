/**
 * Rodada 8 (P2-17-18, residual): contratos da entrega do fim gravado que a reprodução com
 * duas instâncias (scripts/repro-1v1-duas-instancias.mjs, cenário mesa-anterior-com-final-ativa)
 * e o teste com banco (socketRodada8.mysql.test.ts) não olham de fora.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const server = readFileSync(resolve(process.cwd(), "server/socketServer.ts"), "utf8");

function between(source: string, from: string, to: string) {
  const start = source.indexOf(from);
  expect(start, `início não encontrado: ${from}`).toBeGreaterThan(-1);
  const end = source.indexOf(to, start + from.length);
  expect(end, `fim não encontrado: ${to}`).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe("sincronização da mesa pedida pelo cliente", () => {
  const sync = between(server, 'socket.on("sync_game_state"', "// ── Disconnect ──");

  it("a mesa pedida é atendida mesmo quando o jogador já tem outra partida ativa", () => {
    const asked = sync.indexOf("asked && asked !== snapshot.roomCode");
    expect(asked).toBeGreaterThan(-1);
    // Dentro do ramo da partida ativa, antes de a sincronização seguir com ela.
    expect(sync.slice(asked, asked + 600)).toContain("deliverTableFinishToSocket(io, socket, user.userId, asked)");
    expect(asked).toBeLessThan(sync.indexOf("voiceCue(snapshot.roomCode"));
    // A consulta da mesa pedida não fica mais só dentro do ramo "sem partida ativa".
    expect(sync.indexOf("snapshot.status === \"active\" && asked")).toBeLessThan(sync.indexOf("if (!snapshot || snapshot.status !== \"active\")"));
  });

  it("sem partida ativa segue pedindo a mesa informada ou, na falta dela, a que o socket ocupa", () => {
    expect(sync).toContain("const tableCode = asked ?? code;");
    expect(sync).toContain("deliverTableFinishToSocket(io, socket, user.userId, tableCode, finished || null)");
  });
});

describe("entrega do fim a uma conexão", () => {
  const toSocket = between(server, "export async function deliverTableFinishToSocket(", "/** O game_over de uma partida 1×1 encerrada");

  it("só quem jogou a partida recebe, e só se ela estiver encerrada", () => {
    expect(toSocket).toContain('table.status !== "finished"');
    expect(toSocket).toContain("table.player1Id !== userId && table.player2Id !== userId");
    expect(toSocket).not.toContain("recordOnlineResult");
    expect(toSocket).not.toContain("settleOnlineResult");
  });

  it("a reserva por conexão vem antes de qualquer await e uma conexão nova recebe de novo", () => {
    const reserve = toSocket.indexOf("reserveFinishFor(socket.id, table.roomCode)");
    expect(reserve).toBeGreaterThan(-1);
    expect(reserve).toBeLessThan(toSocket.indexOf("await socket.leave"));
    expect(toSocket).toContain("if (firstDelivery) socket.emit(\"game_over\", finish);");
    expect(server).toContain("finishSentToSocket.delete(socket.id);");
  });
});

describe("entrega do fim à sala", () => {
  const deliver = between(server, "async function deliverPersistedFinish(", "/**\n * Entrega a esta conexão o fim gravado");

  it("a reserva vem antes do await e é solta no fim, achando ou não o fim gravado", () => {
    const reserve = deliver.indexOf("room.finishDelivering = true;");
    expect(reserve).toBeGreaterThan(-1);
    expect(reserve).toBeLessThan(deliver.indexOf("await getActiveOnlineGameByRoom"));
    expect(deliver).toContain("} finally {\n    room.finishDelivering = false;");
    expect(deliver).not.toContain("recordOnlineResult");
  });
});
