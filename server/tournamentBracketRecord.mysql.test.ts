/**
 * Auditoria geral (2026-12-07), P1-004 e P2-004: gravação de resultado na chave local
 * (tournament.recordMatchResult com type = "bracket") contra um MySQL de verdade.
 *
 * Roda só com MYSQL_IT_DATABASE_URL apontando para um MySQL local (127.0.0.1 ou
 * localhost); sem isso a suíte é pulada. Grava e apaga dados de teste.
 *
 *   NODE_EXTRA_CA_CERTS=/tmp/ca.pem MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run server/tournamentBracketRecord.mysql.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import mysql from "mysql2/promise";
import { appRouter } from "./routers";
import type { TrpcContext } from "./_core/context";

const rawUrl = process.env.MYSQL_IT_DATABASE_URL;
const url =
  rawUrl && ["127.0.0.1", "localhost"].includes(new URL(rawUrl).hostname)
    ? rawUrl
    : undefined;
const TAG = `br-test-${Date.now()}`;

type P = { id: number; name: string; avatar: string; seed: number };
const four = (): P[] => [
  { id: 0, name: "Eu", avatar: "🤠", seed: 0 },
  { id: 1, name: "Bento", avatar: "🌄", seed: 1 },
  { id: 2, name: "Cida", avatar: "🌄", seed: 2 },
  { id: 3, name: "Duda", avatar: "🌄", seed: 3 },
];
// Primeira rodada (servidor): 0×3 e 1×2. Lado "humano" de cada partida: id 0, senão p2.

describe.skipIf(!url)("recordMatchResult na chave local (MySQL real)", () => {
  let conn: mysql.Connection;
  let userId = 0;
  let otherUserId = 0;
  const savedEnv = {
    VITEST: process.env.VITEST,
    NODE_ENV: process.env.NODE_ENV,
    DATABASE_URL: process.env.DATABASE_URL,
  };

  const caller = (as = userId) =>
    appRouter.createCaller({
      user: {
        id: as, openId: TAG, name: "Chave Teste", role: "user", loginMethod: "local",
        createdAt: new Date(), updatedAt: new Date(), lastSignedIn: new Date(),
      },
      req: { protocol: "https", headers: {} },
      res: { clearCookie: () => {} },
    } as unknown as TrpcContext);

  async function newBracket(players: P[] = four()) {
    const r = await caller().tournament.startBracket({ name: "Chave", players });
    return r.tournamentId;
  }
  async function state(tid: number) {
    const [[t]] = (await conn.query(
      "SELECT status, wins, losses, currentRound, coinsAwarded, bracketData FROM tournaments WHERE id = ?",
      [tid]
    )) as any;
    const [m] = (await conn.query(
      "SELECT roundIndex, matchIndex, result, score FROM tournamentMatches WHERE tournamentId = ? ORDER BY id",
      [tid]
    )) as any;
    return { t, bd: JSON.parse(t.bracketData), matches: m as any[] };
  }
  const send = (tid: number, extra: Record<string, unknown>) =>
    caller().tournament.recordMatchResult({ tournamentId: tid, ...extra } as any);
  // Vitória do lado humano (id 0) na partida 0 da rodada 0, contra Duda (id 3).
  const winM0 = (tid: number) => send(tid, {
    result: "win", score: "12×3", scorePlayer: 12, scoreOpponent: 3,
    roundIndex: 0, matchIndex: 0, winnerPlayer: { id: 0, name: "Eu", avatar: "🤠", seed: 0 },
  });
  // Partida 1 da rodada 0: Bento (1) × Cida (2); o lado "humano" é Cida (p2).
  const m1 = (tid: number, winnerId: 1 | 2) => send(tid, {
    result: winnerId === 2 ? "win" : "lose",
    score: winnerId === 2 ? "12×5" : "5×12",
    scorePlayer: winnerId === 2 ? 12 : 5, scoreOpponent: winnerId === 2 ? 5 : 12,
    roundIndex: 0, matchIndex: 1,
    winnerPlayer: winnerId === 2 ? { id: 2, name: "Cida", avatar: "🌄", seed: 2 } : { id: 1, name: "Bento", avatar: "🌄", seed: 1 },
  });

  beforeAll(async () => {
    delete process.env.VITEST;
    process.env.NODE_ENV = "development";
    process.env.DATABASE_URL = url!;
    conn = await mysql.createConnection(url!);
    const [res] = await conn.execute("INSERT INTO users (openId, name) VALUES (?, 'Chave Teste')", [TAG]);
    userId = (res as mysql.ResultSetHeader).insertId;
    const [res2] = await conn.execute("INSERT INTO users (openId, name) VALUES (?, 'Outro Dono')", [`${TAG}-outro`]);
    otherUserId = (res2 as mysql.ResultSetHeader).insertId;
  });

  afterAll(async () => {
    if (userId) {
      await conn.execute("DELETE FROM tournamentMatches WHERE userId = ?", [userId]);
      await conn.execute("DELETE FROM tournaments WHERE userId = ?", [userId]);
      await conn.execute("DELETE FROM users WHERE id IN (?, ?)", [userId, otherUserId]);
    }
    await conn.query("DROP TRIGGER IF EXISTS br_test_fail_update");
    await conn.end();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("P1-004: vencedor que não joga a partida é recusado e nada é gravado", async () => {
    const tid = await newBracket();
    await expect(send(tid, {
      result: "win", score: "12×3", scorePlayer: 12, scoreOpponent: 3, roundIndex: 0, matchIndex: 0,
      winnerPlayer: { id: 2, name: "Cida", avatar: "🌄", seed: 2 }, // Cida joga a partida 1, não a 0
    })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const s = await state(tid);
    expect(s.matches).toHaveLength(0);
    expect(s.bd.rounds[0].matches[0].winner).toBeNull();
    expect(s.t).toMatchObject({ wins: 0, losses: 0 });
  });

  it("P1-004: vencedor inventado (id fora da chave) é recusado e nada é gravado", async () => {
    const tid = await newBracket();
    await expect(send(tid, {
      result: "win", score: "12×3", scorePlayer: 12, scoreOpponent: 3, roundIndex: 0, matchIndex: 0,
      winnerPlayer: { id: 99, name: "Intruso", avatar: "😈", seed: 99 },
    })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect((await state(tid)).matches).toHaveLength(0);
  });

  it("P1-004: grava o jogador como está na chave, não o nome e o avatar enviados pelo cliente", async () => {
    const tid = await newBracket();
    await send(tid, {
      result: "win", score: "12×3", scorePlayer: 12, scoreOpponent: 3, roundIndex: 0, matchIndex: 0,
      winnerPlayer: { id: 0, name: "Campeão Falso", avatar: "👑", seed: 7 },
    });
    expect((await state(tid)).bd.rounds[0].matches[0].winner).toEqual({ id: 0, name: "Eu", avatar: "🤠", seed: 0 });
  });

  it("P1-004: resultado que contradiz o vencedor é recusado", async () => {
    const tid = await newBracket();
    // "win" para o lado humano, mas o vencedor informado é o adversário (Duda).
    await expect(send(tid, {
      result: "win", score: "12×3", scorePlayer: 12, scoreOpponent: 3, roundIndex: 0, matchIndex: 0,
      winnerPlayer: { id: 3, name: "Duda", avatar: "🌄", seed: 3 },
    })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect((await state(tid)).matches).toHaveLength(0);
  });

  it("P1-004: placar numérico que contradiz o resultado é recusado", async () => {
    const tid = await newBracket();
    await expect(send(tid, {
      result: "win", score: "3×12", scorePlayer: 3, scoreOpponent: 12, roundIndex: 0, matchIndex: 0,
      winnerPlayer: { id: 0, name: "Eu", avatar: "🤠", seed: 0 },
    })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect((await state(tid)).matches).toHaveLength(0);
  });

  it("P1-004: placar em texto que contradiz os números é recusado", async () => {
    const tid = await newBracket();
    await expect(send(tid, {
      result: "win", score: "30×0", scorePlayer: 12, scoreOpponent: 3, roundIndex: 0, matchIndex: 0,
      winnerPlayer: { id: 0, name: "Eu", avatar: "🤠", seed: 0 },
    })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect((await state(tid)).matches).toHaveLength(0);
  });

  it("P1-004: rodada ou partida inexistente é recusada ANTES de gravar a partida", async () => {
    const tid = await newBracket();
    await expect(send(tid, {
      result: "win", score: "12×3", scorePlayer: 12, scoreOpponent: 3, roundIndex: 5, matchIndex: 0,
      winnerPlayer: { id: 0, name: "Eu", avatar: "🤠", seed: 0 },
    })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(send(tid, {
      result: "win", score: "12×3", scorePlayer: 12, scoreOpponent: 3, roundIndex: 0, matchIndex: 9,
      winnerPlayer: { id: 0, name: "Eu", avatar: "🤠", seed: 0 },
    })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const s = await state(tid);
    expect(s.matches).toHaveLength(0);
    expect(s.t).toMatchObject({ wins: 0, losses: 0 });
  });

  it("P1-004: chave sem vencedor informado é recusada (antes gravava a partida e contava a vitória sem mexer na chave)", async () => {
    const tid = await newBracket();
    await expect(send(tid, {
      result: "win", score: "12×3", scorePlayer: 12, scoreOpponent: 3, roundIndex: 0, matchIndex: 0,
    })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const s = await state(tid);
    expect(s.matches).toHaveLength(0);
    expect(s.t).toMatchObject({ wins: 0 });
  });

  it("P1-004: partida já decidida não é sobrescrita por outro vencedor", async () => {
    const tid = await newBracket();
    await winM0(tid);
    await expect(send(tid, {
      result: "lose", score: "3×12", scorePlayer: 3, scoreOpponent: 12, roundIndex: 0, matchIndex: 0,
      winnerPlayer: { id: 3, name: "Duda", avatar: "🌄", seed: 3 },
    })).rejects.toMatchObject({ code: "CONFLICT" });
    const s = await state(tid);
    expect(s.bd.rounds[0].matches[0].winner.id).toBe(0);
    expect(s.matches).toHaveLength(1);
    expect(s.t).toMatchObject({ wins: 1, losses: 0 });
  });

  it("P1-004: reenvio idêntico (resposta perdida) não grava de novo nem conta a vitória duas vezes", async () => {
    const tid = await newBracket();
    await winM0(tid);
    const again = await winM0(tid);
    expect(again).toMatchObject({ duplicate: true, wins: 1, losses: 0 });
    const s = await state(tid);
    expect(s.matches).toHaveLength(1);
    expect(s.t).toMatchObject({ wins: 1, losses: 0 });
  });

  it("P1-004: torneio encerrado não aceita resultado novo", async () => {
    const tid = await newBracket([
      { id: 0, name: "Eu", avatar: "🤠", seed: 0 },
      { id: 1, name: "Bento", avatar: "🌄", seed: 1 },
    ]);
    const fin = await send(tid, {
      result: "win", score: "12×3", scorePlayer: 12, scoreOpponent: 3, roundIndex: 0, matchIndex: 0,
      winnerPlayer: { id: 0, name: "Eu", avatar: "🤠", seed: 0 },
    });
    expect(fin).toMatchObject({ status: "completed", champion: { id: 0 } });
    await conn.execute("UPDATE tournaments SET status = 'abandoned' WHERE id = ?", [tid]);
    await expect(send(tid, {
      result: "win", score: "12×3", scorePlayer: 12, scoreOpponent: 3, roundIndex: 0, matchIndex: 0,
      winnerPlayer: { id: 0, name: "Eu", avatar: "🤠", seed: 0 },
    })).resolves.toMatchObject({ duplicate: true }); // reenvio idêntico é reconhecido
    await expect(send(tid, {
      result: "lose", score: "3×12", scorePlayer: 3, scoreOpponent: 12, roundIndex: 0, matchIndex: 0,
      winnerPlayer: { id: 1, name: "Bento", avatar: "🌄", seed: 1 },
    })).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await state(tid)).matches).toHaveLength(1);
  });

  it("caminho feliz: chave de 4 até o campeão, com o prêmio anunciado (decisão do Will, 07/12)", async () => {
    const tid = await newBracket();
    await winM0(tid);
    const r1 = await m1(tid, 2);
    expect(r1.status).toBe("active");
    const s1 = await state(tid);
    expect(s1.bd.currentRoundIdx).toBe(1);
    expect(s1.bd.rounds[1].matches[0].p1.id).toBe(0);
    expect(s1.bd.rounds[1].matches[0].p2.id).toBe(2);
    const fin = await send(tid, {
      result: "win", score: "12×8", scorePlayer: 12, scoreOpponent: 8, roundIndex: 1, matchIndex: 0,
      winnerPlayer: { id: 0, name: "Eu", avatar: "🤠", seed: 0 },
    });
    // prizeCoins = 4 jogadores × 50 = 200. Só contam as vitórias do jogador (id 0): 2 de
    // totalRounds 2 → 200. Antes contava também a vitória da Cida sobre o Bento (3 → 300).
    expect(fin).toMatchObject({ status: "completed", champion: { id: 0 }, wins: 2, losses: 0, coinsAwarded: 200 });
    const s = await state(tid);
    expect(s.t).toMatchObject({ status: "completed", wins: 2, coinsAwarded: 200 });
    expect(s.matches).toHaveLength(3);
  });

  it("P2-004: duas partidas da mesma rodada enviadas ao mesmo tempo: as duas ficam na chave e a rodada seguinte é gerada (10 repetições)", async () => {
    for (let i = 0; i < 10; i++) {
      const tid = await newBracket();
      await Promise.all([winM0(tid), m1(tid, 2)]);
      const s = await state(tid);
      expect(s.matches, `repetição ${i}`).toHaveLength(2);
      expect(s.bd.rounds[0].matches.map((m: any) => m.winner?.id), `repetição ${i}`).toEqual([0, 2]);
      expect(s.bd.rounds, `repetição ${i}`).toHaveLength(2);
      // Vitória do jogador na partida 0; a da Cida (partida 1, sem o jogador) não soma (decisão do Will).
      expect(s.t, `repetição ${i}`).toMatchObject({ wins: 1, losses: 0, currentRound: 1 });
    }
  });

  it("P2-004: dois envios simultâneos da mesma partida: uma gravação, uma vitória (10 repetições)", async () => {
    for (let i = 0; i < 10; i++) {
      const tid = await newBracket();
      const [a, b] = await Promise.all([winM0(tid), winM0(tid)]);
      expect([!!(a as any).duplicate, !!(b as any).duplicate].sort(), `repetição ${i}`).toEqual([false, true]);
      const s = await state(tid);
      expect(s.matches, `repetição ${i}`).toHaveLength(1);
      expect(s.t, `repetição ${i}`).toMatchObject({ wins: 1 });
    }
  });

  it("startBracket recusa jogadores com o mesmo id (o vencedor seria ambíguo)", async () => {
    await expect(caller().tournament.startBracket({
      name: "Chave", players: [
        { id: 0, name: "Eu", avatar: "🤠", seed: 0 },
        { id: 0, name: "Clone", avatar: "🌄", seed: 1 },
      ],
    })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  // ── Parecer do GPT (07/12): P2-032-01, testes adicionais e o prêmio (decisão do Will) ──

  it("P2-032-01: sem rodada ou sem partida, o envio é recusado e nada é gravado", async () => {
    const tid = await newBracket();
    await expect(send(tid, {
      result: "win", score: "12×3", scorePlayer: 12, scoreOpponent: 3, matchIndex: 0,
      winnerPlayer: { id: 0, name: "Eu", avatar: "🤠", seed: 0 },
    })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(send(tid, {
      result: "win", score: "12×3", scorePlayer: 12, scoreOpponent: 3, roundIndex: 0,
      winnerPlayer: { id: 0, name: "Eu", avatar: "🤠", seed: 0 },
    })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const s = await state(tid);
    expect(s.matches).toHaveLength(0);
    expect(s.t).toMatchObject({ wins: 0, losses: 0 });
  });

  it("P2-032-01: reenvio sem índices depois de a rodada avançar não cai na partida seguinte", async () => {
    const tid = await newBracket();
    await winM0(tid);
    await m1(tid, 2); // rodada 0 completa: a final (0 × 2) já existe
    // O mesmo resultado da partida 0, reenviado sem índices. Antes: o servidor usava a rodada
    // atual (a final) e gravava a final como vitória do jogador.
    await expect(send(tid, {
      result: "win", score: "12×3", scorePlayer: 12, scoreOpponent: 3,
      winnerPlayer: { id: 0, name: "Eu", avatar: "🤠", seed: 0 },
    })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const s = await state(tid);
    expect(s.matches).toHaveLength(2);
    expect(s.bd.rounds[1].matches[0].winner).toBeNull();
    expect(s.t).toMatchObject({ status: "active", currentRound: 1 });
  });

  it("dois vencedores diferentes enviados ao mesmo tempo para a mesma partida: um grava, o outro é CONFLICT (10 repetições)", async () => {
    for (let i = 0; i < 10; i++) {
      const tid = await newBracket();
      const lose = send(tid, {
        result: "lose", score: "3×12", scorePlayer: 3, scoreOpponent: 12, roundIndex: 0, matchIndex: 0,
        winnerPlayer: { id: 3, name: "Duda", avatar: "🌄", seed: 3 },
      });
      const out = await Promise.allSettled([winM0(tid), lose]);
      const ok = out.filter(o => o.status === "fulfilled");
      const bad = out.filter(o => o.status === "rejected") as PromiseRejectedResult[];
      expect(ok, `repetição ${i}`).toHaveLength(1);
      expect(bad.map(b => b.reason?.code), `repetição ${i}`).toEqual(["CONFLICT"]);
      const s = await state(tid);
      expect(s.matches, `repetição ${i}`).toHaveLength(1);
      const winnerId = s.bd.rounds[0].matches[0].winner.id;
      expect(s.t, `repetição ${i}`).toMatchObject(winnerId === 0 ? { wins: 1, losses: 0 } : { wins: 0, losses: 1 });
    }
  });

  it("reenvio idêntico da final depois do torneio concluído: nada muda e o prêmio é o mesmo", async () => {
    const tid = await newBracket();
    await winM0(tid);
    await m1(tid, 2);
    const final = {
      result: "win", score: "12×8", scorePlayer: 12, scoreOpponent: 8, roundIndex: 1, matchIndex: 0,
      winnerPlayer: { id: 0, name: "Eu", avatar: "🤠", seed: 0 },
    };
    const fin = await send(tid, final);
    const again = await send(tid, final);
    expect(again).toMatchObject({ duplicate: true, status: "completed", coinsAwarded: (fin as any).coinsAwarded, wins: 2 });
    const s = await state(tid);
    expect(s.matches).toHaveLength(3);
    expect(s.t).toMatchObject({ status: "completed", wins: 2, coinsAwarded: 200 });
  });

  it("falha do banco entre gravar a partida e atualizar a chave: nada fica gravado (rollback real)", async () => {
    const tid = await newBracket();
    const mark = `FALHA-${TAG}`.slice(0, 60);
    await conn.execute("UPDATE tournaments SET name = ? WHERE id = ?", [mark, tid]);
    // Gatilho no MySQL: qualquer UPDATE desta chave falha, depois do INSERT da partida.
    await conn.query("DROP TRIGGER IF EXISTS br_test_fail_update");
    await conn.query(`CREATE TRIGGER br_test_fail_update BEFORE UPDATE ON tournaments FOR EACH ROW
      BEGIN IF OLD.name = '${mark}' AND NEW.bracketData <> OLD.bracketData THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'falha simulada'; END IF; END`);
    try {
      await expect(winM0(tid)).rejects.toBeTruthy();
    } finally {
      await conn.query("DROP TRIGGER IF EXISTS br_test_fail_update");
    }
    const s = await state(tid);
    expect(s.matches).toHaveLength(0);
    expect(s.bd.rounds[0].matches[0].winner).toBeNull();
    expect(s.t).toMatchObject({ wins: 0, losses: 0, status: "active" });
    // Sem o gatilho, o mesmo envio grava normalmente.
    await winM0(tid);
    expect((await state(tid)).matches).toHaveLength(1);
  });

  it("outro usuário não grava na chave de quem a criou", async () => {
    const tid = await newBracket();
    await expect(caller(otherUserId).tournament.recordMatchResult({
      tournamentId: tid, result: "win", score: "12×3", scorePlayer: 12, scoreOpponent: 3, roundIndex: 0, matchIndex: 0,
      winnerPlayer: { id: 0, name: "Eu", avatar: "🤠", seed: 0 },
    } as any)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const s = await state(tid);
    expect(s.matches).toHaveLength(0);
    expect(s.t).toMatchObject({ wins: 0, losses: 0 });
  });

  // Joga a chave inteira pelo servidor. O jogador (id 0) vence até `humanWinsUntil` rodadas
  // (Infinity = campeão) e perde a seguinte; nas partidas sem ele vence o p2, o lado que o
  // aparelho joga ("win" no envio): era o caso que inflava o prêmio.
  async function playOut(tid: number, humanWinsUntil: number) {
    for (let guard = 0; guard < 40; guard++) {
      const s = await state(tid);
      if (s.t.status === "completed") return s;
      const ri = s.bd.currentRoundIdx;
      const round = s.bd.rounds[ri];
      for (let mi = 0; mi < round.matches.length; mi++) {
        const m = round.matches[mi];
        if (m.winner) continue;
        const humanIn = m.p1.id === 0 || m.p2.id === 0;
        const winner = humanIn ? (ri < humanWinsUntil ? (m.p1.id === 0 ? m.p1 : m.p2) : (m.p1.id === 0 ? m.p2 : m.p1)) : m.p2;
        const side = m.p1.id === 0 ? m.p1 : m.p2; // lado "humano" do aparelho
        const win = winner.id === side.id;
        await send(tid, {
          result: win ? "win" : "lose", score: win ? "12×4" : "4×12",
          scorePlayer: win ? 12 : 4, scoreOpponent: win ? 4 : 12,
          roundIndex: ri, matchIndex: mi, winnerPlayer: { id: winner.id, name: winner.name, avatar: winner.avatar, seed: winner.seed },
        });
      }
    }
    throw new Error("a chave não terminou");
  }
  const players = (n: number): P[] => Array.from({ length: n }, (_, i) => ({ id: i, name: i === 0 ? "Eu" : `J${i}`, avatar: "🌄", seed: i }));

  for (const n of [2, 4, 8, 16]) {
    it(`chave de ${n}: campeão leva exatamente o prêmio anunciado (${n * 50}) e vitórias = rodadas`, async () => {
      const tid = await newBracket(players(n));
      const s = await playOut(tid, Infinity);
      const rounds = Math.log2(n);
      expect(s.t).toMatchObject({ status: "completed", wins: rounds, coinsAwarded: n * 50 });
      expect(s.matches).toHaveLength(n - 1);
    });
  }

  it("chave de 8: quem cai na 2ª rodada leva a fração das rodadas vencidas (1 de 3)", async () => {
    const tid = await newBracket(players(8));
    const s = await playOut(tid, 1);
    expect(s.t).toMatchObject({ status: "completed", wins: 1, coinsAwarded: Math.floor(400 * 1 / 3) });
  });

  // ── Rodada 3 do parecer do GPT (07/12) ──

  it("P2-032-02: chave ativa de antes da correção, com o contador inflado: o campeão leva exatamente prizeCoins", async () => {
    const tid = await newBracket();
    await winM0(tid);
    await m1(tid, 2);
    // Como a versão anterior teria gravado: a vitória da Cida (partida sem o jogador) somada.
    await conn.execute("UPDATE tournaments SET wins = 2 WHERE id = ?", [tid]);
    const fin = await send(tid, {
      result: "win", score: "12×8", scorePlayer: 12, scoreOpponent: 8, roundIndex: 1, matchIndex: 0,
      winnerPlayer: { id: 0, name: "Eu", avatar: "🤠", seed: 0 },
    });
    expect(fin).toMatchObject({ status: "completed", wins: 2, coinsAwarded: 200 });
    expect((await state(tid)).t).toMatchObject({ status: "completed", wins: 2, coinsAwarded: 200 });
  });

  it("P2-032-02: torneio já concluído com o prêmio antigo não é alterado (nem num reenvio)", async () => {
    const tid = await newBracket();
    await winM0(tid);
    await m1(tid, 2);
    const final = {
      result: "win", score: "12×8", scorePlayer: 12, scoreOpponent: 8, roundIndex: 1, matchIndex: 0,
      winnerPlayer: { id: 0, name: "Eu", avatar: "🤠", seed: 0 },
    };
    await send(tid, final);
    // Como ficaria um histórico concluído na versão anterior.
    await conn.execute("UPDATE tournaments SET wins = 3, coinsAwarded = 300 WHERE id = ?", [tid]);
    const again = await send(tid, final);
    expect(again).toMatchObject({ duplicate: true, wins: 3, coinsAwarded: 300 });
    expect((await state(tid)).t).toMatchObject({ status: "completed", wins: 3, coinsAwarded: 300 });
  });

  it("P3-032-03: chave com número de jogadores fora de 2, 4, 8 ou 16 é recusada (antes deixava jogadores de fora)", async () => {
    for (const n of [3, 5, 6, 7, 9, 12, 15]) {
      await expect(caller().tournament.startBracket({ name: "Chave", players: players(n) }), `n=${n}`)
        .rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
  });
});
