/*
 * Regressão no navegador da rodada 2 do PR nº 12 (Torneio dos Piquetes, Ranking,
 * Flor e históricos). Roda contra um servidor local de desenvolvimento ligado a um
 * MySQL descartável: cria uma conta nova e torneios de teste.
 *
 *   BASE_URL=http://localhost:3001 node scripts/e2e-pr12-rodada2.cjs
 *
 * O que é real e o que é forçado:
 * - Login, criação de torneio, gravação de resultado e prêmio passam pelo servidor e
 *   pelo banco de verdade.
 * - Para não jogar 12 pontos em cada rodada, o placar é posto em 11 e a mão é
 *   jogada até o fim pelo próprio jogo (cliques nas cartas), ou o jogo chama endGame()
 *   direto quando só importa o fim da partida (marcado como "atalho").
 * - Respostas lentas, fora de ordem e de erro são simuladas interceptando a rede
 *   (page.route); isso está marcado em cada caso.
 * - Na Flor, as cartas são escolhidas (baralho determinístico); daí em diante quem
 *   joga é o próprio jogo e a IA.
 */
const { chromium } = require("playwright");
const BASE = process.env.BASE_URL || "http://localhost:3001";
// Senha descartável das contas de teste criadas nesta execução (nada fixo no repositório).
const TEST_PASSWORD =
  process.env.E2E_TEST_PASSWORD ||
  "E2e-" + require("crypto").randomBytes(9).toString("base64url");

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log(
    `${ok ? "PASS" : "FAIL"} ${name}${detail !== undefined ? " :: " + JSON.stringify(detail).slice(0, 400) : ""}`
  );
}

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({
    viewport: { width: 412, height: 915 },
  });
  await ctx.addInitScript(() => {
    try {
      localStorage.setItem("truco_ob_done", "1");
    } catch (e) {}
    // Baralho determinístico opcional: quando window.__forceHands existir, as 6 primeiras
    // cartas do próximo deal() são as pedidas (3 do jogador, 3 da IA).
    let real;
    Object.defineProperty(window, "__TRUCO_OFFLINE_GAME", {
      configurable: true,
      get() {
        return real;
      },
      set(v) {
        const orig = v.makeDeck;
        v.makeDeck = function () {
          const d = orig.apply(this, arguments);
          const want = window.__forceHands;
          if (!want) return d;
          window.__forceHands = null;
          const pick = id => {
            const i = d.findIndex(c => c.id === id);
            return d.splice(i, 1)[0];
          };
          const head = want.map(pick);
          return head.concat(d);
        };
        real = v;
      },
    });
  });
  const p = await ctx.newPage();
  let errs = [];
  p.on("pageerror", e => errs.push("PAGEERROR " + e.message.slice(0, 200)));
  p.on("dialog", async d => {
    errs.push("DIALOG " + d.message().slice(0, 80));
    try {
      await d.accept();
    } catch (e) {}
  });
  const takeErrs = () => {
    const x = [...new Set(errs)];
    errs = [];
    return x;
  };

  // Registro de chamadas de torneio que saem do navegador
  const sent = [];
  p.on("request", r => {
    const u = r.url();
    if (/tournament\.(startAI|recordMatchResult|startBracket)/.test(u)) {
      let body = null;
      try {
        body = JSON.parse(r.postData() || "null");
      } catch (e) {}
      sent.push({
        path: u.split("/api/trpc/")[1].split("?")[0],
        input: body && (body.json ?? body),
      });
    }
  });
  const responses = [];
  p.on("response", async r => {
    if (/tournament\.recordMatchResult/.test(r.url())) {
      try {
        const j = await r.json();
        responses.push(j);
      } catch (e) {}
    }
  });

  const load = async () => {
    await p.goto(BASE, { waitUntil: "load" });
    await p.waitForFunction(
      () =>
        typeof window.show === "function" &&
        typeof window.trpcQuery === "function"
    );
    await p.waitForTimeout(1000);
  };
  await load();
  const stamp = Date.now().toString(36);
  await p.click("#home-auth-cta button:first-child");
  await p.fill("#rg-name", "Rodada" + stamp.slice(-4));
  await p.fill("#rg-email", `pr12.r2.${stamp}@example.com`);
  await p.fill("#rg-password", TEST_PASSWORD);
  await p.fill("#rg-password-confirm", TEST_PASSWORD);
  await p.click("#rg-submit");
  await p.waitForTimeout(1500);
  await load();
  takeErrs();

  const T = () =>
    p.evaluate(() => ({
      uid: TOURNEY.uid,
      active: TOURNEY.active,
      finished: !!TOURNEY.finished,
      round: TOURNEY.round,
      total: TOURNEY.opponents.length,
      dbId: TOURNEY.dbId,
      results: TOURNEY.results,
      wins: TOURNEY.wins,
    }));
  const vis = id =>
    p.evaluate(id => {
      const m = document.getElementById(id);
      return (
        !!m && !m.classList.contains("hidden") && m.getClientRects().length > 0
      );
    }, id);
  const homeCard = () =>
    p.evaluate(() => {
      show("home");
      startTournament();
    });
  // Fecha a tela de fim de partida pelo botão de voltar ao lobby do próprio jogo.
  const closeGo = async () => {
    await p
      .waitForFunction(
        () => {
          const m = document.getElementById("m-go");
          return m && !m.classList.contains("hidden");
        },
        null,
        { timeout: 8000 }
      )
      .catch(() => {});
    await p.evaluate(() => goToLobby());
    await p.waitForTimeout(300);
  };
  // Termina a partida atual: placar em 11 e a mão é jogada pelo jogo até o fim.
  const finishByPlaying = async huWins => {
    await p.evaluate(w => {
      TT_G.score.hu = w ? 11 : 0;
      TT_G.score.ai = w ? 0 : 11;
      renderScores();
    }, huWins);
    const t0 = Date.now();
    while (Date.now() - t0 < 120000) {
      const s = await p.evaluate(() => {
        const v = id => {
          const m = document.getElementById(id);
          return (
            m &&
            !m.classList.contains("hidden") &&
            m.getClientRects().length > 0
          );
        };
        if (v("m-go")) return "GO";
        for (const id of ["m-truco", "m-envido", "m-flor", "m-env-pick"])
          if (v(id)) {
            const b =
              document.querySelector("#" + id + " .mb-yes") ||
              document.querySelector("#" + id + " button");
            if (b) {
              b.click();
              return "m";
            }
          }
        const c = document.querySelector("#p-hand .hc:not(.dis)");
        if (c && TT_G.turn === "hu" && TT_G.phase === "playing") {
          c.click();
          return "c";
        }
        return "w";
      });
      if (s === "GO") return true;
      await p.waitForTimeout(500);
    }
    return false;
  };
  // Atalho: chama o fim de partida real do jogo (endGame) com o placar final.
  const finishShortcut = async huWins => {
    await p.evaluate(w => {
      TT_G.score.hu = w ? 12 : 3;
      TT_G.score.ai = w ? 3 : 12;
      endGame(w ? "hu" : "ai");
    }, huWins);
    await p.waitForTimeout(400);
  };
  const settle = async () => {
    await p.evaluate(async () => {
      await TOURNEY.dbReady;
      await TOURNEY.queue;
    });
    await p.waitForTimeout(300);
  };

  // Registra os avisos de prêmio de torneio que o jogo mostra
  await p.evaluate(() => {
    window.__prizeToasts = [];
    const t = window.toast;
    window.toast = function (m) {
      if (/Torneio finalizado/.test(String(m)))
        window.__prizeToasts.push(String(m));
      return t.apply(this, arguments);
    };
  });
  const prizeToasts = () => p.evaluate(() => window.__prizeToasts.slice());
  const coins = () => p.evaluate(() => TT_P.coins || 0);

  // ── 1. Retomar antes da rodada 1 (rodada 0) ──
  await p.evaluate(() => {
    TT_P.unlocked = CHARS.slice(0, 3).map(c => c.id);
    saveP();
  });
  await homeCard();
  await settle();
  const t0 = await T();
  check(
    "torneio criado na rodada 0 com ID do servidor",
    t0.active && t0.round === 0 && t0.dbId,
    t0
  );
  await homeCard();
  const t0b = await T();
  check(
    "1. cartão da Home na rodada 0 reabre o mesmo torneio",
    t0b.uid === t0.uid &&
      t0b.dbId === t0.dbId &&
      sent.filter(s => s.path === "tournament.startAI").length === 1,
    { t0b, startAI: sent.filter(s => s.path === "tournament.startAI").length }
  );

  // ── 3. Partida avulsa durante o torneio não conta ──
  const cAv0 = await coins();
  await p.evaluate(() => {
    startGame(CHARS[1]);
    show("game");
  });
  await finishShortcut(true);
  await closeGo();
  const winReward = (await coins()) - cAv0; // moedas normais de uma vitória fora do torneio
  const tAv = await T();
  check(
    "3a. partida avulsa durante o torneio não muda rodada nem resultados",
    tAv.round === 0 &&
      tAv.results.length === 0 &&
      sent.filter(s => s.path === "tournament.recordMatchResult").length === 0,
    tAv
  );
  // revanche (restartGame) depois de uma rodada também não pode contar
  // ── rodada 1 jogada de verdade (a mão é jogada até o fim) ──
  await p.evaluate(() => {
    show("tournament-scr");
    playTourneyRound();
  });
  const played = await finishByPlaying(true);
  await settle();
  const t1 = await T();
  check(
    "rodada 1 jogada até o fim conta uma vez",
    played && t1.round === 1 && t1.results[0] === "win",
    t1
  );
  // revanche depois da rodada: nasce sem vínculo
  await p
    .waitForFunction(
      () => {
        const m = document.getElementById("m-go");
        return m && !m.classList.contains("hidden");
      },
      null,
      { timeout: 8000 }
    )
    .catch(() => {});
  await p.evaluate(() => {
    restartGame();
    show("game");
  });
  await finishShortcut(false);
  await closeGo();
  const tRe = await T();
  check(
    "3b. revanche depois da rodada não conta para o torneio",
    tRe.round === 1 && tRe.results.length === 1,
    tRe
  );

  // ── 2. Retomar entre rodadas ──
  await homeCard();
  const t1b = await T();
  check(
    "2. cartão da Home entre rodadas reabre o mesmo torneio na rodada 1",
    t1b.uid === t0.uid && t1b.round === 1,
    t1b
  );

  // ── 4/5. Terminar o torneio, um prêmio e um registro ──
  const coinsBefore = await p.evaluate(() => TT_P.coins || 0);
  while ((await T()).round < (await T()).total) {
    await p.evaluate(() => {
      playTourneyRound();
    });
    await finishShortcut(true);
    await settle();
    await closeGo();
  }
  await settle();
  await p.waitForTimeout(800);
  const tEnd = await T();
  const coinsAfter = await p.evaluate(() => TT_P.coins || 0);
  const recs = sent.filter(s => s.path === "tournament.recordMatchResult");
  const awarded = responses
    .map(r => r?.result?.data?.json?.coinsAwarded)
    .filter(x => x !== undefined && x !== null);
  check(
    "4a. fim do torneio: inativo, encerrado e com todos os resultados",
    !tEnd.active && tEnd.finished && tEnd.results.length === tEnd.total,
    tEnd
  );
  check(
    "5a. um registro por rodada, todos com o ID deste torneio e rodadas 0..n-1",
    recs.length === tEnd.total &&
      recs.every(
        (r, i) => r.input.tournamentId === t0.dbId && r.input.roundIndex === i
      ),
    recs.map(r => [r.input.tournamentId, r.input.roundIndex])
  );
  const pt = await prizeToasts();
  const roundsLeft = tEnd.total - 1; // rodadas vencidas neste trecho (cada uma rende a moeda normal de vitória)
  check(
    "5b. prêmio do torneio pago uma vez, igual ao do servidor",
    awarded.length === 1 &&
      pt.length === 1 &&
      pt[0].includes("+" + awarded[0]) &&
      coinsAfter - coinsBefore === awarded[0] + roundsLeft * winReward,
    { awarded, pt, delta: coinsAfter - coinsBefore, winReward, roundsLeft }
  );

  // Partida avulsa depois do torneio
  const recsBefore = recs.length;
  await p.evaluate(() => {
    startGame(CHARS[0]);
    show("game");
  });
  await finishShortcut(true);
  await closeGo();
  await p.waitForTimeout(500);
  const tAfter = await T();
  const coinsAfter2 = await p.evaluate(() => TT_P.coins || 0);
  check(
    "3c/4b. partida avulsa após o fim não registra nem paga de novo",
    sent.filter(s => s.path === "tournament.recordMatchResult").length ===
      recsBefore &&
      coinsAfter2 - coinsAfter === winReward &&
      (await prizeToasts()).length === 1 &&
      tAfter.round === tEnd.total,
    { coinsAfter, coinsAfter2, tAfter }
  );
  // Home depois do fim mostra o resultado e não cria outro
  await homeCard();
  const tAfter2 = await T();
  const scrTxt = await p.evaluate(
    () => document.getElementById("tourney-body").innerText
  );
  check(
    "4c. cartão da Home após o fim mostra o resultado, sem novo torneio",
    tAfter2.uid === t0.uid &&
      /Novo Torneio/.test(scrTxt) &&
      sent.filter(s => s.path === "tournament.startAI").length === 1,
    { uid: tAfter2.uid, txt: scrTxt.slice(0, 120) }
  );
  // Servidor recusa a rodada 0 com outro resultado (a rodada 0 foi vitória; aqui vai
  // derrota, que nunca coincide com o gravado)
  const dup = await p.evaluate(async id => {
    try {
      await trpcMutation("tournament.recordMatchResult", {
        tournamentId: id,
        result: "lose",
        score: "0×12",
        roundIndex: 0,
        matchIndex: 0,
      });
      return "aceito";
    } catch (e) {
      return String(e.message || e);
    }
  }, t0.dbId);
  check(
    "5c. servidor recusa rodada já gravada com outro placar (torneio encerrado)",
    /outro resultado/.test(dup),
    dup
  );

  // ── 6. Criações concorrentes e resposta atrasada (rede simulada) ──
  let delayFirst = true;
  await p.route("**/api/trpc/tournament.startAI**", async route => {
    if (delayFirst) {
      delayFirst = false;
      await new Promise(r => setTimeout(r, 2500));
    }
    await route.continue();
  });
  const nRec0 = sent.filter(
    s => s.path === "tournament.recordMatchResult"
  ).length;
  await p.evaluate(() => {
    startTournament(true);
    window.__A = TOURNEY;
    playTourneyRound();
  });
  await finishShortcut(true); // rodada 0 de A termina antes do servidor criar A
  await closeGo();
  await p.evaluate(() => {
    startTournament(true);
    window.__B = TOURNEY;
  });
  await p.evaluate(async () => {
    await __A.dbReady;
    await __A.queue;
    await __B.dbReady;
  });
  await p.waitForTimeout(500);
  const AB = await p.evaluate(() => ({
    A: { uid: __A.uid, dbId: __A.dbId },
    B: { uid: __B.uid, dbId: __B.dbId },
    cur: TOURNEY.uid,
    curDb: TOURNEY.dbId,
  }));
  const newRecs = sent
    .filter(s => s.path === "tournament.recordMatchResult")
    .slice(nRec0);
  check(
    "6a. cada torneio fica com o seu ID, mesmo com a resposta de A chegando depois",
    AB.A.dbId &&
      AB.B.dbId &&
      AB.A.dbId !== AB.B.dbId &&
      AB.cur === AB.B.uid &&
      AB.curDb === AB.B.dbId,
    AB
  );
  check(
    "6b. o resultado de A espera a criação e vai para o ID de A",
    newRecs.length === 1 && newRecs[0].input.tournamentId === AB.A.dbId,
    newRecs.map(r => r.input.tournamentId)
  );
  const lastResp = responses[responses.length - 1];
  check(
    "6c. o servidor aceitou o resultado de A (A ainda era o ativo quando ele chegou)",
    lastResp && !lastResp.error && lastResp.result,
    lastResp
  );
  check(
    "6d. a criação de B só saiu depois da de A (B recebe o ID mais novo)",
    AB.B.dbId > AB.A.dbId,
    AB
  );
  if (process.env.E2E_DATABASE_URL) {
    const mysql = require("mysql2/promise");
    const c = await mysql.createConnection(process.env.E2E_DATABASE_URL);
    const [rows] = await c.execute(
      "SELECT id, status FROM tournaments WHERE id IN (?, ?) ORDER BY id",
      [AB.A.dbId, AB.B.dbId]
    );
    const [m] = await c.execute(
      "SELECT tournamentId, roundIndex FROM tournamentMatches WHERE tournamentId IN (?, ?, ?)",
      [t0.dbId, AB.A.dbId, AB.B.dbId]
    );
    await c.end();
    const st = Object.fromEntries(rows.map(r => [r.id, r.status]));
    check(
      "6e. no banco: A abandonado pelo novo, B ativo",
      st[AB.A.dbId] === "abandoned" && st[AB.B.dbId] === "active",
      st
    );
    const per = {};
    m.forEach(r => {
      per[r.tournamentId] = (per[r.tournamentId] || 0) + 1;
    });
    check(
      "5d. no banco: um registro por rodada no torneio terminado e um na rodada 0 de A",
      per[t0.dbId] === 3 && per[AB.A.dbId] === 1 && !per[AB.B.dbId],
      per
    );
  }
  // Servidor: resultado de outra rodada que não a atual é recusado e não grava nada
  const wrongRound = await p.evaluate(async id => {
    try {
      await trpcMutation("tournament.recordMatchResult", {
        tournamentId: id,
        result: "win",
        score: "12×0",
        roundIndex: 3,
        matchIndex: 0,
      });
      return "aceito";
    } catch (e) {
      return String(e.message || e);
    }
  }, AB.B.dbId);
  check(
    "5e. servidor recusa resultado de rodada diferente da atual",
    /fora de ordem/.test(wrongRound),
    wrongRound
  );
  await p.unroute("**/api/trpc/tournament.startAI**");

  // Criar uma chave (bracket) abandona o Piquetes no servidor: o Piquetes local não pode
  // mais ser retomado, e o cartão da Home cria um novo.
  const startsBefore = sent.filter(s => s.path === "tournament.startAI").length;
  await p.evaluate(async () => {
    show("tournament-scr");
    switchTourneyTab("bracket");
    await createBracketTournament();
  });
  await p.waitForTimeout(500);
  const afterBracket = await T();
  check(
    "6f. ao criar uma chave, o Piquetes ativo deixa de ser retomável",
    afterBracket.uid === AB.B.uid &&
      !afterBracket.active &&
      !afterBracket.finished,
    afterBracket
  );
  await homeCard();
  await settle();
  const afterBracket2 = await T();
  const startsAfterHome = sent.filter(
    s => s.path === "tournament.startAI"
  ).length;
  // Piquetes terminado com o resultado final ainda na fila (rede lenta simulada) e chave
  // criada logo em seguida: o resultado final tem de chegar antes e o prêmio tem de sair.
  await p.evaluate(() => {
    TT_P.unlocked = CHARS.slice(0, 2).map(c => c.id);
    saveP();
    startTournament(true);
  });
  await settle();
  await p.evaluate(() => playTourneyRound());
  await finishShortcut(true);
  await settle();
  await closeGo();
  await p.route("**/api/trpc/tournament.recordMatchResult**", async route => {
    await new Promise(r => setTimeout(r, 2000));
    await route.continue();
  });
  const prizeBefore = (await prizeToasts()).length;
  const respBefore = responses.length;
  await p.evaluate(() => playTourneyRound());
  await finishShortcut(true);
  await closeGo();
  const bracketOrder = await p.evaluate(async () => {
    const fin = TOURNEY.finished;
    await createBracketTournament();
    return fin;
  });
  await p.unroute("**/api/trpc/tournament.recordMatchResult**");
  await p.waitForTimeout(1200);
  const finalResp = responses.slice(respBefore).pop();
  check(
    "6h. chave criada com o resultado final do Piquetes na fila: o resultado chega antes e o prêmio sai",
    bracketOrder &&
      finalResp &&
      finalResp.result?.data?.json?.status === "completed" &&
      (await prizeToasts()).length === prizeBefore + 1,
    { bracketOrder, finalResp }
  );
  await p.evaluate(() => {
    TT_P.unlocked = CHARS.slice(0, 3).map(c => c.id);
    saveP();
  });
  // Troca de conta sem recarregar: o torneio da conta anterior não aparece nem joga.
  const other = await p.evaluate(() => {
    const me = localStorage.getItem("truco_local_user");
    const u = JSON.parse(me);
    localStorage.setItem(
      "truco_local_user",
      JSON.stringify({ ...u, id: (u.id || 0) + 100000, name: "Outra Conta" })
    );
    show("tournament-scr");
    renderTournament();
    const txt = document.getElementById("tourney-body").innerText;
    const g = TT_G;
    playTourneyRound();
    const started = TT_G !== g;
    localStorage.setItem("truco_local_user", me);
    return { txt: txt.slice(0, 60), started };
  });
  check(
    "6i. outra conta na mesma página não vê nem joga o torneio da anterior",
    /Nenhum torneio ativo/.test(other.txt) && !other.started,
    other
  );
  // Criação adiada (esperando a anterior, rede lenta simulada) e troca de conta no meio:
  // a criação adiada não sai na sessão da conta nova.
  let slowOnce = true;
  await p.route("**/api/trpc/tournament.startAI**", async route => {
    if (slowOnce) {
      slowOnce = false;
      await new Promise(r => setTimeout(r, 2000));
    }
    await route.continue();
  });
  const nStart = sent.filter(s => s.path === "tournament.startAI").length;
  const deferred = await p.evaluate(async () => {
    startTournament(true);
    const A = TOURNEY; // sai logo, resposta lenta
    await new Promise(r => setTimeout(r, 400)); // pedido de A já em andamento
    startTournament(true);
    const B = TOURNEY; // espera A
    const me = localStorage.getItem("truco_local_user");
    const u = JSON.parse(me);
    localStorage.setItem(
      "truco_local_user",
      JSON.stringify({ ...u, id: (u.id || 0) + 100000 })
    );
    await A.dbReady;
    await B.dbReady;
    window.saveLocalUser(JSON.parse(me)); // a dona volta
    window.__Bdef = B;
    return {
      A: A.dbId,
      B: B.dbId,
      bCancelled: !!B.cancelled,
      bActive: B.active,
    };
  });
  await p.unroute("**/api/trpc/tournament.startAI**");
  const nStart2 = sent.filter(s => s.path === "tournament.startAI").length;
  check(
    "6j. criação adiada não sai depois que a conta muda, e o torneio sem registro é cancelado",
    deferred.A &&
      deferred.B === null &&
      deferred.bCancelled &&
      !deferred.bActive &&
      nStart2 === nStart + 1,
    { deferred, enviados: nStart2 - nStart }
  );
  // Quando a dona volta, o cartão da Home não retoma o torneio cancelado: cria um novo,
  // registrado no servidor.
  await homeCard();
  await settle();
  const afterDef = await p.evaluate(() => ({
    isOld: TOURNEY === __Bdef,
    dbId: TOURNEY.dbId,
    active: TOURNEY.active,
  }));
  check(
    "6j2. depois da volta, o cartão da Home cria um torneio novo com ID do servidor",
    !afterDef.isOld &&
      afterDef.dbId &&
      afterDef.active &&
      sent.filter(s => s.path === "tournament.startAI").length === nStart2 + 1,
    afterDef
  );
  // Falha de rede no envio da rodada 0 (rede cortada uma vez, simulada): o resultado fica
  // pendente, é reenviado antes da rodada 1 e o torneio termina com prêmio no servidor.
  await p.evaluate(() => {
    TT_P.unlocked = CHARS.slice(0, 2).map(c => c.id);
    saveP();
    startTournament(true);
  });
  await settle();
  let cutOnce = true;
  await p.route("**/api/trpc/tournament.recordMatchResult**", async route => {
    if (cutOnce) {
      cutOnce = false;
      return route.abort("failed");
    }
    return route.continue();
  });
  const prizeBefore2 = (await prizeToasts()).length;
  const respBefore2 = responses.length;
  await p.evaluate(() => playTourneyRound());
  await finishShortcut(true);
  await closeGo();
  await p.evaluate(() => playTourneyRound());
  await finishShortcut(true);
  await closeGo();
  await p
    .waitForFunction(() => (TOURNEY.pending || []).length === 0, null, {
      timeout: 15000,
    })
    .catch(() => {});
  await settle();
  await p.waitForTimeout(1000);
  await p.unroute("**/api/trpc/tournament.recordMatchResult**");
  const netResp = responses
    .slice(respBefore2)
    .map(r => r?.result?.data?.json?.status || r?.error?.json?.message);
  check(
    "6k. rodada que falhou por rede é reenviada em ordem e o torneio fecha com prêmio",
    netResp.join(",") === "active,completed" &&
      (await prizeToasts()).length === prizeBefore2 + 1,
    { netResp, pending: await p.evaluate(() => TOURNEY.pending) }
  );

  // Resultado final cai por rede antes de chegar ao servidor (simulado) e o jogador pede
  // outro torneio na hora: o pedido é segurado, a tela avisa "aguardando sincronização",
  // e o torneio anterior fecha com prêmio quando o reenvio passa.
  // (As vitórias desbloqueiam personagens; cada torneio daqui tem 2 rodadas e prêmio 200.)
  const two = () =>
    p.evaluate(() => {
      TT_P.unlocked = CHARS.slice(0, 2).map(c => c.id);
      saveP();
      startTournament(true);
    });
  await two();
  await settle();
  await p.evaluate(() => playTourneyRound());
  await finishShortcut(true);
  await settle();
  await closeGo();
  await p.waitForTimeout(300);
  let cut2 = true;
  await p.route("**/api/trpc/tournament.recordMatchResult**", async route => {
    if (cut2) {
      cut2 = false;
      return route.abort("failed");
    }
    return route.continue();
  });
  const prizeBefore3 = (await prizeToasts()).length;
  const respBefore3 = responses.length;
  const nStart3 = sent.filter(s => s.path === "tournament.startAI").length;
  await p.evaluate(() => playTourneyRound());
  await finishShortcut(true);
  await closeGo();
  await p
    .waitForFunction(() => TOURNEY.syncWaiting === true, null, {
      timeout: 5000,
    })
    .catch(() => {});
  const held = await p.evaluate(() => {
    const uid = TOURNEY.uid;
    startTournament(true);
    return {
      same: TOURNEY.uid === uid,
      notice: !!document.getElementById("tourney-sync-wait"),
      pending: TOURNEY.pending.length,
    };
  });
  await p
    .waitForFunction(
      () => TOURNEY.pending.length === 0 && !TOURNEY.syncWaiting,
      null,
      { timeout: 15000 }
    )
    .catch(() => {});
  await p.waitForTimeout(800);
  await p.unroute("**/api/trpc/tournament.recordMatchResult**");
  const lastStatus = responses
    .slice(respBefore3)
    .map(r => r?.result?.data?.json?.status || r?.error?.json?.message);
  const noticeGone = await p.evaluate(
    () => !document.getElementById("tourney-sync-wait")
  );
  check(
    "6m. pedido de torneio novo com o resultado final aguardando: segurado, com aviso, e o anterior fecha com um prêmio",
    held.same &&
      held.notice &&
      held.pending === 1 &&
      sent.filter(s => s.path === "tournament.startAI").length === nStart3 &&
      lastStatus.join(",") === "completed" &&
      (await prizeToasts()).length === prizeBefore3 + 1 &&
      noticeGone,
    { held, lastStatus, noticeGone }
  );

  // Resposta perdida depois da gravação (simulado: o pedido chega ao servidor e a
  // resposta é cortada), na rodada 0 e na final. O reenvio é reconhecido pelo servidor:
  // duas partidas no banco (rodadas 0 e 1), placar final certo e um prêmio só.
  await two();
  await settle();
  const lostId = await p.evaluate(() => TOURNEY.dbId);
  // Corta a resposta só na primeira tentativa de cada rodada; o reenvio passa.
  const lostSeen = new Set();
  await p.route("**/api/trpc/tournament.recordMatchResult**", async route => {
    let ri = null;
    try {
      ri = JSON.parse(route.request().postData()).json.roundIndex;
    } catch (e) {}
    if (!lostSeen.has(ri)) {
      lostSeen.add(ri);
      await route.fetch();
      return route.abort("failed");
    }
    return route.continue();
  });
  const prizeBefore4 = (await prizeToasts()).length;
  const respBefore4 = responses.length;
  const coins4 = await coins();
  await p.evaluate(() => playTourneyRound());
  await finishShortcut(true);
  await closeGo();
  await p
    .waitForFunction(() => TOURNEY.pending.length === 0, null, {
      timeout: 15000,
    })
    .catch(() => {});
  await p.evaluate(() => playTourneyRound());
  await finishShortcut(true);
  await closeGo();
  await p
    .waitForFunction(
      () => TOURNEY.pending.length === 0 && TOURNEY.finished,
      null,
      { timeout: 15000 }
    )
    .catch(() => {});
  await p.waitForTimeout(1200);
  await p.unroute("**/api/trpc/tournament.recordMatchResult**");
  const lostResp = responses
    .slice(respBefore4)
    .map(r => r?.result?.data?.json)
    .map(j => j && [j.status, j.duplicate, j.coinsAwarded]);
  const lostT = await T();
  const lostPrize = (await prizeToasts()).slice(prizeBefore4);
  const coinsDelta4 = (await coins()) - coins4;
  let lostDb = null;
  if (process.env.E2E_DATABASE_URL) {
    const mysql = require("mysql2/promise");
    const c = await mysql.createConnection(process.env.E2E_DATABASE_URL);
    const [[t]] = await c.execute(
      "SELECT status, currentRound, wins, coinsAwarded FROM tournaments WHERE id = ?",
      [lostId]
    );
    const [m] = await c.execute(
      "SELECT roundIndex, score FROM tournamentMatches WHERE tournamentId = ? ORDER BY roundIndex",
      [lostId]
    );
    await c.end();
    lostDb = { t, rounds: m.map(r => r.roundIndex) };
  }
  check(
    "6o. resposta perdida depois da gravação (rodada 0 e final): reenvio reconhecido e um prêmio só",
    JSON.stringify(lostResp) ===
      JSON.stringify([
        ["active", true, null],
        ["completed", true, 200],
      ]) &&
      lostT.wins === 2 &&
      lostPrize.length === 1 &&
      lostPrize[0].includes("+200") &&
      coinsDelta4 === 200 + 2 * winReward,
    { lostResp, lostPrize, coinsDelta4, winReward }
  );
  if (lostDb)
    check(
      "6p. no banco: exatamente duas partidas (rodadas 0 e 1), placar 2 vitórias e prêmio 200",
      JSON.stringify(lostDb.rounds) === "[0,1]" &&
        lostDb.t.status === "completed" &&
        lostDb.t.currentRound === 2 &&
        lostDb.t.wins === 2 &&
        lostDb.t.coinsAwarded === 200,
      lostDb
    );

  // Prêmio de A volta depois que B entrou (resposta lenta simulada): não entra no saldo
  // nem aparece para B; entra uma vez quando A volta.
  await two();
  await settle();
  await p.evaluate(() => playTourneyRound());
  await finishShortcut(true);
  await settle();
  await closeGo();
  await p.route("**/api/trpc/tournament.recordMatchResult**", async route => {
    await new Promise(r => setTimeout(r, 1500));
    await route.continue();
  });
  const swap = await p.evaluate(async () => {
    const me = JSON.parse(localStorage.getItem("truco_local_user"));
    const t = TOURNEY;
    playTourneyRound();
    TT_G.score.hu = 12;
    TT_G.score.ai = 3;
    endGame("hu");
    const coinsAtEnd = TT_P.coins;
    const toastsAtEnd = window.__prizeToasts.length;
    await new Promise(r => setTimeout(r, 300)); // envio da final em andamento
    window.saveLocalUser({
      ...me,
      id: (me.id || 0) + 100000,
      name: "Outra Conta",
    });
    await t.queue;
    await new Promise(r => setTimeout(r, 900));
    const asB = {
      coins: TT_P.coins - coinsAtEnd,
      toasts: window.__prizeToasts.length - toastsAtEnd,
    };
    window.saveLocalUser(me);
    await new Promise(r => setTimeout(r, 900));
    const backA = {
      coins: TT_P.coins - coinsAtEnd,
      toasts: window.__prizeToasts.length - toastsAtEnd,
    };
    onTourneyAccountChanged();
    window.saveLocalUser(me); // voltar de novo não paga outra vez
    await new Promise(r => setTimeout(r, 900));
    const again = {
      coins: TT_P.coins - coinsAtEnd,
      toasts: window.__prizeToasts.length - toastsAtEnd,
    };
    return { asB, backA, again, finished: t.finished };
  });
  await p.unroute("**/api/trpc/tournament.recordMatchResult**");
  await closeGo();
  check(
    "6q. prêmio de A com B logada: saldo e aviso de B intactos; entra uma vez quando A volta",
    swap.finished &&
      swap.asB.coins === 0 &&
      swap.asB.toasts === 0 &&
      swap.backA.coins === 200 &&
      swap.backA.toasts === 1 &&
      swap.again.coins === 200 &&
      swap.again.toasts === 1,
    swap
  );

  // A sai com o resultado final sem enviar (rede fora, simulado), B entra e cria um
  // Piquetes na mesma página (resposta do servidor simulada, para não mexer na sessão de
  // A). Quando A volta e a rede volta, o torneio de A reaparece e o resultado sai.
  await two();
  await settle();
  await p.evaluate(() => playTourneyRound());
  await finishShortcut(true);
  await settle();
  await closeGo();
  await p.route("**/api/trpc/tournament.recordMatchResult**", route =>
    route.abort("failed")
  );
  const prizeBefore5 = (await prizeToasts()).length;
  const respBefore5 = responses.length;
  await p.evaluate(() => {
    window.__A2 = TOURNEY;
    playTourneyRound();
  });
  await finishShortcut(true);
  await closeGo();
  await p
    .waitForFunction(() => __A2.syncWaiting === true, null, { timeout: 5000 })
    .catch(() => {});
  await p.route("**/api/trpc/tournament.startAI**", route =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        result: { data: { json: { tournamentId: 987654321 } } },
      }),
    })
  );
  const crossB = await p.evaluate(async () => {
    window.__meA = JSON.parse(localStorage.getItem("truco_local_user"));
    window.saveLocalUser({
      ...__meA,
      id: (__meA.id || 0) + 100000,
      name: "Outra Conta",
    });
    await __A2.queue; // a fila de A para: a conta mudou
    startTournament(true);
    await TOURNEY.dbReady;
    return {
      bIsNew: TOURNEY !== __A2,
      bDb: TOURNEY.dbId,
      aPending: __A2.pending.length,
    };
  });
  await p.unroute("**/api/trpc/tournament.startAI**");
  await p.unroute("**/api/trpc/tournament.recordMatchResult**");
  const crossA = await p.evaluate(async () => {
    window.saveLocalUser(__meA);
    await new Promise(r => setTimeout(r, 50));
    await __A2.queue;
    return { back: TOURNEY === __A2, aPending: __A2.pending.length };
  });
  await p.waitForTimeout(800);
  const crossResp = responses
    .slice(respBefore5)
    .map(r => r?.result?.data?.json?.status);
  check(
    "6u. resultado de A guardado enquanto B cria um torneio: quando A volta, o torneio dela reaparece e o resultado sai com prêmio",
    crossB.bIsNew &&
      crossB.bDb === 987654321 &&
      crossB.aPending === 1 &&
      crossA.back &&
      crossA.aPending === 0 &&
      crossResp.join(",") === "completed" &&
      (await prizeToasts()).length === prizeBefore5 + 1,
    { crossB, crossA, crossResp }
  );

  // ── Rodada 4 ──
  const recIdx = from =>
    sent
      .slice(from)
      .filter(s => s.path === "tournament.recordMatchResult")
      .map(s => s.input.roundIndex);
  const trpcErr = (status, code, message) => ({
    status,
    contentType: "application/json",
    body: JSON.stringify({
      error: {
        json: { message, code: -32603, data: { code, httpStatus: status } },
      },
    }),
  });

  // R3-02a. Rodada 0 recebe um erro tRPC em JSON de indisponibilidade (simulado, uma
  // vez): ela fica na frente da fila, o servidor confirma 0 antes de receber 1.
  await two();
  await settle();
  let unavailOnce = true;
  await p.route("**/api/trpc/tournament.recordMatchResult**", route => {
    if (unavailOnce) {
      unavailOnce = false;
      return route.fulfill(
        trpcErr(500, "INTERNAL_SERVER_ERROR", "Database not available")
      );
    }
    return route.continue();
  });
  const s6 = sent.length;
  const r6 = responses.length;
  const pz6 = (await prizeToasts()).length;
  await p.evaluate(() => playTourneyRound());
  await finishShortcut(true);
  await closeGo();
  const midUnavail = await p.evaluate(() => ({
    pending: TOURNEY.pending.length,
    waiting: !!TOURNEY.syncWaiting,
  }));
  await p.evaluate(() => playTourneyRound());
  await finishShortcut(true);
  await closeGo();
  await p
    .waitForFunction(
      () => TOURNEY.pending.length === 0 && TOURNEY.finished,
      null,
      { timeout: 15000 }
    )
    .catch(() => {});
  await p.waitForTimeout(800);
  await p.unroute("**/api/trpc/tournament.recordMatchResult**");
  const unavailOrder = recIdx(s6);
  const unavailResp = responses
    .slice(r6)
    .map(r => r?.result?.data?.json?.status || r?.error?.json?.data?.code);
  check(
    "6v. erro tRPC de indisponibilidade na rodada 0: fica na fila, servidor confirma 0 antes de 1, um prêmio",
    midUnavail.pending >= 1 &&
      JSON.stringify(unavailOrder) === "[0,0,1]" &&
      unavailResp.join(",") === "INTERNAL_SERVER_ERROR,active,completed" &&
      (await prizeToasts()).length === pz6 + 1,
    { midUnavail, unavailOrder, unavailResp }
  );

  // R3-02b. Conflito definitivo (simulado, sempre): a sequência para, o resultado fica
  // guardado, a tela avisa e não há reenvio infinito nem descarte.
  await two();
  await settle();
  await p.route("**/api/trpc/tournament.recordMatchResult**", route =>
    route.fulfill(
      trpcErr(
        409,
        "CONFLICT",
        "Esta rodada do torneio já foi registrada com outro resultado."
      )
    )
  );
  const s7 = sent.length;
  await p.evaluate(() => {
    window.__C = TOURNEY;
    playTourneyRound();
  });
  await finishShortcut(true);
  await closeGo();
  await p.evaluate(() => playTourneyRound());
  await finishShortcut(true);
  await closeGo();
  await p.waitForTimeout(4000);
  const conflict = await p.evaluate(() => {
    show("tournament-scr");
    renderTournament();
    return {
      pending: __C.pending.map(x => x.roundIndex),
      conflict: __C.syncConflict && __C.syncConflict.code,
      notice: !!document.getElementById("tourney-sync-conflict"),
    };
  });
  const conflictSent = recIdx(s7);
  await p.unroute("**/api/trpc/tournament.recordMatchResult**");
  const afterConflict = await p.evaluate(async () => {
    startTournament(true);
    await TOURNEY.dbReady;
    return { isNew: TOURNEY !== __C, dbId: !!TOURNEY.dbId };
  });
  check(
    "6w. conflito definitivo na rodada 0: para, guarda 0 e 1, avisa, um único envio; torneio novo continua possível",
    JSON.stringify(conflict.pending) === "[0,1]" &&
      conflict.conflict === "CONFLICT" &&
      conflict.notice &&
      JSON.stringify(conflictSent) === "[0]" &&
      afterConflict.isNew &&
      afterConflict.dbId,
    { conflict, conflictSent, afterConflict }
  );

  // R3-01 com duas contas reais na mesma página: A fica com a final pendente (rede fora,
  // simulado), B entra de verdade, joga o próprio Piquetes, A entra de novo. No banco, a
  // rodada de A foi gravada uma vez no ID de A, o torneio de B continua, e o prêmio de A
  // só aparece depois que A volta.
  const emailA = `pr12.r2.${stamp}@example.com`;
  const emailB = `pr12.r4b.${stamp}@example.com`;
  {
    const ctxR = await browser.newContext();
    await ctxR.addInitScript(() => {
      try {
        localStorage.setItem("truco_ob_done", "1");
      } catch (e) {}
    });
    const pr = await ctxR.newPage();
    await pr.goto(BASE, { waitUntil: "load" });
    await pr.waitForFunction(() => typeof window.trpcMutation === "function");
    await pr.evaluate(
      ([email, password, name]) =>
        trpcMutation("localAuth.register", { name, email, password }).catch(e =>
          String(e)
        ),
      [emailB, TEST_PASSWORD, "Bconta" + stamp.slice(-4)]
    );
    await ctxR.close();
  }
  await two();
  await settle();
  await p.evaluate(() => playTourneyRound());
  await finishShortcut(true);
  await settle();
  await closeGo();
  await p.route("**/api/trpc/tournament.recordMatchResult**", route =>
    route.abort("failed")
  );
  const pz8 = (await prizeToasts()).length;
  await p.evaluate(() => {
    window.__A3 = TOURNEY;
    playTourneyRound();
  });
  await finishShortcut(true);
  await closeGo();
  await p
    .waitForFunction(() => __A3.syncWaiting === true, null, { timeout: 5000 })
    .catch(() => {});
  const asB = await p.evaluate(
    async ([email, password]) => {
      const d = await trpcMutation("localAuth.login", { email, password });
      window.saveLocalUser(d.user);
      return { id: d.user.id };
    },
    [emailB, TEST_PASSWORD]
  );
  await p.evaluate(() => __A3.queue);
  await p.unroute("**/api/trpc/tournament.recordMatchResult**");
  const bRun = await p.evaluate(async () => {
    TT_P.unlocked = CHARS.slice(0, 2).map(c => c.id);
    saveP();
    startTournament(true);
    const B = TOURNEY;
    await B.dbReady;
    playTourneyRound();
    TT_G.score.hu = 12;
    TT_G.score.ai = 3;
    endGame("hu");
    await B.queue;
    try {
      closeModal("m-go");
    } catch (e) {}
    return {
      bDb: B.dbId,
      bRound: B.round,
      aPendingWhileB: __A3.pending.length,
      toasts: window.__prizeToasts.length,
    };
  });
  await closeGo();
  const backToA = await p.evaluate(
    async ([email, password]) => {
      const d = await trpcMutation("localAuth.login", { email, password });
      window.saveLocalUser(d.user);
      await new Promise(r => setTimeout(r, 50));
      await __A3.queue;
      await new Promise(r => setTimeout(r, 800));
      return {
        aPending: __A3.pending.length,
        back: TOURNEY === __A3,
        aDb: __A3.dbId,
      };
    },
    [emailA, TEST_PASSWORD]
  );
  let cross = null;
  if (process.env.E2E_DATABASE_URL) {
    const mysql = require("mysql2/promise");
    const c = await mysql.createConnection(process.env.E2E_DATABASE_URL);
    const [[ta]] = await c.execute(
      "SELECT userId, status, coinsAwarded FROM tournaments WHERE id = ?",
      [backToA.aDb]
    );
    const [ma] = await c.execute(
      "SELECT roundIndex FROM tournamentMatches WHERE tournamentId = ? ORDER BY roundIndex",
      [backToA.aDb]
    );
    const [[tb]] = await c.execute(
      "SELECT userId, status, currentRound FROM tournaments WHERE id = ?",
      [bRun.bDb]
    );
    await c.end();
    cross = { ta, aRounds: ma.map(r => r.roundIndex), tb };
  }
  check(
    "6x. A pendente, B joga o próprio Piquetes de verdade, A volta: o resultado de A sai e o prêmio aparece só para A",
    bRun.bDb &&
      bRun.bRound === 1 &&
      bRun.aPendingWhileB === 1 &&
      bRun.toasts === pz8 &&
      backToA.aPending === 0 &&
      backToA.back &&
      (await prizeToasts()).length === pz8 + 1,
    { asB, bRun, backToA }
  );
  if (cross)
    check(
      "6y. no banco: rodadas de A gravadas uma vez no ID de A (completed, 200), torneio de B preservado (ativo, rodada 1, dono B)",
      JSON.stringify(cross.aRounds) === "[0,1]" &&
        cross.ta.status === "completed" &&
        cross.ta.coinsAwarded === 200 &&
        cross.tb.status === "active" &&
        cross.tb.currentRound === 1 &&
        cross.tb.userId === asB.id &&
        cross.ta.userId !== asB.id,
      cross
    );

  // R3-03. Duas chaves com o mesmo nome e jogadores diferentes. A segunda falha antes de
  // gravar (simulado): não adota o ID da primeira. Depois a segunda é gravada e só a
  // resposta se perde (simulado): recupera exatamente o ID novo.
  const mkBracket = names =>
    p.evaluate(async names => {
      document.getElementById("bracket-name-input").value = "Torneio Gaúcho";
      names.forEach((n, i) => {
        const el = document.getElementById("bp-name-" + i);
        if (el) el.value = n;
      });
      await createBracketTournament();
      return {
        dbId: BRACKET.dbId,
        players: (BRACKET.players || []).map(x => x.name),
      };
    }, names);
  await p.evaluate(() => {
    show("tournament-scr");
    switchTourneyTab("bracket");
    if (typeof renderBracketPlayerSlots === "function")
      renderBracketPlayerSlots();
  });
  const firstB = await mkBracket(["Ana", "Beto"]);
  await p.route("**/api/trpc/tournament.startBracket**", route =>
    route.abort("failed")
  );
  const failedB = await mkBracket(["Caio", "Duda"]);
  await p.unroute("**/api/trpc/tournament.startBracket**");
  // Só a primeira resposta se perde; a confirmação (o mesmo pedido idempotente) passa.
  let lostOnce = 0;
  await p.route("**/api/trpc/tournament.startBracket**", async route => {
    const resp = await route.fetch();
    if (lostOnce++ === 0) return route.abort("failed");
    return route.fulfill({ response: resp });
  });
  const lostB = await mkBracket(["Caio", "Duda"]);
  await p.unroute("**/api/trpc/tournament.startBracket**");
  check(
    "6z. mesma chave por nome: falha antes de gravar não adota o ID antigo; resposta perdida recupera o ID novo",
    firstB.dbId &&
      failedB.dbId === firstB.dbId &&
      JSON.stringify(failedB.players.slice(0, 2)) ===
        JSON.stringify(firstB.players.slice(0, 2)) &&
      lostB.dbId &&
      lostB.dbId !== firstB.dbId &&
      lostB.players[1] === "Duda",
    { firstB, failedB, lostB }
  );

  // R4-02 no navegador: a criação é gravada, a resposta se perde e a confirmação também
  // (simulado). Desde a rodada 8 a confirmação é o reenvio idempotente do mesmo pedido, que
  // também perde a resposta aqui; a rota do getActive fica só por garantia. "Tente de novo" com a mesma chave reutiliza a identidade
  // e recupera o primeiro ID, sem criar uma segunda chave.
  const nSB = sent.filter(s => s.path === "tournament.startBracket").length;
  let gaAborts = 0;
  await p.route("**/api/trpc/tournament.startBracket**", async route => {
    await route.fetch();
    return route.abort("failed");
  });
  await p.route("**/api/trpc/tournament.getActive**", route => {
    if (gaAborts++ === 0) return route.abort("failed");
    return route.continue();
  });
  const lost2 = await mkBracket(["Eva", "Fábio"]);
  await p.unroute("**/api/trpc/tournament.startBracket**");
  await p.unroute("**/api/trpc/tournament.getActive**");
  // R5-01: antes de A tentar de novo, B entra no mesmo aparelho e cria a própria chave.
  const loginAs = email =>
    p.evaluate(
      async ([email, password]) => {
        const d = await trpcMutation("localAuth.login", { email, password });
        window.saveLocalUser(d.user);
        await new Promise(r => setTimeout(r, 300));
        return d.user.id;
      },
      [email, TEST_PASSWORD]
    );
  const openBracketSetup = () =>
    p.evaluate(() => {
      show("tournament-scr");
      switchTourneyTab("bracket");
      renderBracketPlayerSlots();
    });
  const idB = await loginAs(emailB);
  await openBracketSetup();
  const bBracket = await mkBracket(["Bia", "Caco"]);
  const idA = await loginAs(emailA);
  await openBracketSetup();
  const retry2 = await mkBracket(["Eva", "Fábio"]);
  const sbIds = sent
    .filter(s => s.path === "tournament.startBracket")
    .slice(nSB)
    .map(s => s.input && s.input.requestId);
  let sameIdRows = null;
  let bRow = null;
  if (process.env.E2E_DATABASE_URL && sbIds[0]) {
    const mysql = require("mysql2/promise");
    const c = await mysql.createConnection(process.env.E2E_DATABASE_URL);
    const [rows] = await c.execute(
      "SELECT id, status, userId FROM tournaments WHERE type = 'bracket' AND bracketData LIKE ?",
      ['%"requestId":"' + sbIds[0] + '"%']
    );
    const [[b]] = await c.execute(
      "SELECT userId, status FROM tournaments WHERE id = ?",
      [bBracket.dbId || 0]
    );
    await c.end();
    sameIdRows = rows;
    bRow = b;
  }
  check(
    "6ab. resposta da criação e primeira confirmação perdidas; B cria a própria chave no mesmo aparelho; A tenta de novo com a mesma identidade e recupera o primeiro ID (uma chave só); a de B continua",
    lost2.dbId === lostB.dbId &&
      // envio de A, confirmação de A (mesma identidade), envio de B, "Tente de novo" de A
      sbIds.length === 4 &&
      sbIds[0] &&
      sbIds[0] === sbIds[1] &&
      sbIds[0] === sbIds[3] &&
      sbIds[2] !== sbIds[0] &&
      bBracket.dbId &&
      bBracket.players[0] === "Bia" &&
      retry2.dbId &&
      retry2.dbId !== lostB.dbId &&
      retry2.dbId !== bBracket.dbId &&
      retry2.players[0] === "Eva" &&
      (!sameIdRows ||
        (sameIdRows.length === 1 &&
          sameIdRows[0].id === retry2.dbId &&
          sameIdRows[0].userId === idA &&
          sameIdRows[0].status === "active" &&
          bRow.userId === idB &&
          bRow.status === "active")),
    { lost2, bBracket, retry2, sbIds, sameIdRows, bRow }
  );

  // R5-02 e achado do Codex: duas criações da mesma conta, X e depois Y, com a resposta de X
  // atrasada (simulado, depois de o servidor gravar X). Y espera a resposta de X para sair,
  // então o servidor recebe X e depois Y, e a tela e o banco terminam com Y.
  let releaseX;
  const xGate = new Promise(r => (releaseX = r));
  let xServerDone;
  const xDone = new Promise(r => (xServerDone = r));
  await p.route("**/api/trpc/tournament.startBracket**", async route => {
    const isX = (route.request().postData() || "").includes("Xavi");
    const resp = await route.fetch();
    if (isX) {
      xServerDone();
      await xGate;
    }
    return route.fulfill({ response: resp });
  });
  const setForm = names =>
    p.evaluate(names => {
      document.getElementById("bracket-name-input").value = "Torneio Gaúcho";
      names.forEach((n, i) => {
        const el = document.getElementById("bp-name-" + i);
        if (el) el.value = n;
      });
    }, names);
  await openBracketSetup();
  await setForm(["Xavi", "Ximena"]);
  await p.evaluate(() => {
    window.__px = createBracketTournament();
  });
  await xDone;
  await setForm(["Yago", "Yara"]);
  const sbBeforeY = sent.filter(s => s.path === "tournament.startBracket").length;
  await p.evaluate(() => {
    window.__py = createBracketTournament();
  });
  // Y não sai enquanto X não tiver resposta: as criações da conta vão em ordem.
  await p.waitForTimeout(1500);
  const sbWhileXHeld = sent.filter(s => s.path === "tournament.startBracket").length - sbBeforeY;
  releaseX();
  const finalShown = await p.evaluate(async () => {
    await window.__px;
    await window.__py;
    return {
      dbId: BRACKET.dbId,
      players: BRACKET.players.map(x => x.name),
      round0: (BRACKET.rounds[0] && BRACKET.rounds[0].matches || []).map(m => m.p1.name + "-" + m.p2.name),
      pendingLeft: BRACKET_PENDING_CREATES.size,
    };
  });
  const sbOrder = sent
    .filter(s => s.path === "tournament.startBracket")
    .slice(sbBeforeY - 1)
    .map(s => s.input && s.input.players && s.input.players[0].name);
  const yShown = { dbId: finalShown.dbId };
  await p.unroute("**/api/trpc/tournament.startBracket**");
  let xyRows = null;
  if (process.env.E2E_DATABASE_URL) {
    const mysql = require("mysql2/promise");
    const c = await mysql.createConnection(process.env.E2E_DATABASE_URL);
    const [rows] = await c.execute(
      "SELECT id, status FROM tournaments WHERE userId = ? AND status = 'active'",
      [idA]
    );
    await c.end();
    xyRows = rows;
  }
  check(
    "6ad. X e depois Y da mesma conta, com a resposta de X atrasada: Y só é enviada depois da resposta de X; a tela fica com ID, jogadores e rodadas de Y; Y é a única chave ativa no banco",
    finalShown.dbId &&
      sbWhileXHeld === 0 &&
      JSON.stringify(sbOrder) === '["Xavi","Yago"]' &&
      finalShown.players[0] === "Yago" &&
      finalShown.players[1] === "Yara" &&
      finalShown.round0.some(m => m.includes("Yago")) &&
      !finalShown.round0.some(m => m.includes("Xavi")) &&
      finalShown.pendingLeft === 0 &&
      (!xyRows || (xyRows.length === 1 && xyRows[0].id === yShown.dbId)),
    { sbWhileXHeld, sbOrder, finalShown, xyRows }
  );

  // R6-01: falha de comunicação antes de o servidor concluir a criação. O envio de X
  // (Zeca, Zilda) não chega ao servidor e a resposta falha; a conferência com getActive
  // também falha (resultado indeterminado). A fila segue, e Y (Wagner, Wanda) é criada e
  // aparece. Depois, o pedido de X que estava "no caminho" chega ao servidor (reenviado
  // aqui com o mesmo corpo e a mesma sessão). Ele não pode substituir Y.
  let heldX = null;
  let gaFail6ae = 0;
  await openBracketSetup();
  await p.route("**/api/trpc/tournament.startBracket**", async route => {
    const req = route.request();
    if ((req.postData() || "").includes("Zeca")) {
      heldX = { url: req.url(), body: req.postData() };
      return route.abort("failed");
    }
    return route.continue();
  });
  await p.route("**/api/trpc/tournament.getActive**", route =>
    gaFail6ae++ === 0 ? route.abort("failed") : route.continue()
  );
  const xTry6ae = await mkBracket(["Zeca", "Zilda"]);
  await p.unroute("**/api/trpc/tournament.getActive**");
  const yNew6ae = await mkBracket(["Wagner", "Wanda"]);
  await p.unroute("**/api/trpc/tournament.startBracket**");
  let replay6ae = null;
  if (heldX) {
    const r = await p.context().request.post(heldX.url, {
      data: heldX.body,
      headers: { "content-type": "application/json" },
    });
    replay6ae = { status: r.status(), body: (await r.text()).slice(0, 300) };
  }
  const screen6ae = await p.evaluate(() => ({
    dbId: BRACKET.dbId,
    players: BRACKET.players.map(x => x.name),
  }));
  let db6ae = null;
  if (process.env.E2E_DATABASE_URL) {
    const mysql = require("mysql2/promise");
    const c = await mysql.createConnection(process.env.E2E_DATABASE_URL);
    const [act] = await c.execute(
      "SELECT id FROM tournaments WHERE userId = ? AND status = 'active'",
      [idA]
    );
    const [zeca] = await c.execute(
      "SELECT id, status FROM tournaments WHERE userId = ? AND type = 'bracket' AND bracketData LIKE ?",
      [idA, "%Zeca%"]
    );
    await c.end();
    db6ae = { active: act.map(r => r.id), zeca };
  }
  check(
    "6ae. criação antiga que chega ao servidor depois da mais nova (falha de comunicação antes de concluir) é recusada; Y continua ativa e na tela",
    !!heldX &&
      xTry6ae.dbId !== undefined &&
      yNew6ae.dbId &&
      yNew6ae.players[0] === "Wagner" &&
      replay6ae &&
      replay6ae.status === 409 &&
      screen6ae.dbId === yNew6ae.dbId &&
      (!db6ae ||
        (db6ae.active.length === 1 &&
          db6ae.active[0] === yNew6ae.dbId &&
          db6ae.zeca.length === 0)),
    { xTry6ae, yNew6ae, replay6ae, screen6ae, db6ae }
  );

  // R7-01: X é gravada e as respostas se perdem (inclusive a da confirmação). Y é pedida e
  // não chega ao servidor (fica "no caminho"). O jogador toca em "Tente de novo" em X: o
  // servidor devolve X (duplicate) e registra nela a sequência nova. Quando o pedido de Y
  // finalmente chega, ele é mais antigo que essa sequência e é recusado: X continua ativa
  // e na tela.
  let heldY7 = null;
  await openBracketSetup();
  await p.route("**/api/trpc/tournament.getActive**", route => route.abort("failed"));
  await p.route("**/api/trpc/tournament.startBracket**", async route => {
    const body = route.request().postData() || "";
    if (body.includes("Quim")) {
      await route.fetch();
      return route.abort("failed");
    }
    if (body.includes("Rui")) {
      if (!heldY7) heldY7 = { url: route.request().url(), body };
      return route.abort("failed");
    }
    return route.continue();
  });
  const x7 = await mkBracket(["Quim", "Quela"]);
  const y7 = await mkBracket(["Rui", "Rita"]);
  await p.unroute("**/api/trpc/tournament.startBracket**");
  await p.unroute("**/api/trpc/tournament.getActive**");
  const xRetry7 = await mkBracket(["Quim", "Quela"]);
  let replay7 = null;
  if (heldY7) {
    const r = await p.context().request.post(heldY7.url, {
      data: heldY7.body,
      headers: { "content-type": "application/json" },
    });
    replay7 = { status: r.status(), body: (await r.text()).slice(0, 200) };
  }
  const screen7 = await p.evaluate(() => ({
    dbId: BRACKET.dbId,
    players: BRACKET.players.map(x => x.name),
  }));
  let db7 = null;
  if (process.env.E2E_DATABASE_URL) {
    const mysql = require("mysql2/promise");
    const c = await mysql.createConnection(process.env.E2E_DATABASE_URL);
    const [act] = await c.execute(
      "SELECT id, JSON_UNQUOTE(JSON_EXTRACT(bracketData, '$.players[0].name')) AS p0 FROM tournaments WHERE userId = ? AND status = 'active'",
      [idA]
    );
    const [quim] = await c.execute(
      "SELECT id, status FROM tournaments WHERE userId = ? AND type = 'bracket' AND bracketData LIKE ?",
      [idA, "%Quim%"]
    );
    const [rui] = await c.execute(
      "SELECT id FROM tournaments WHERE userId = ? AND type = 'bracket' AND bracketData LIKE ?",
      [idA, "%Rui%"]
    );
    await c.end();
    db7 = { active: act, quim, rui: rui.length };
  }
  check(
    "6af. Tente de novo de X registra a sequência nova; o pedido atrasado de Y chega depois e é recusado; X continua ativa e na tela",
    !!heldY7 &&
      xRetry7.dbId &&
      xRetry7.players[0] === "Quim" &&
      replay7 &&
      replay7.status === 409 &&
      screen7.dbId === xRetry7.dbId &&
      (!db7 ||
        (db7.active.length === 1 &&
          db7.active[0].id === xRetry7.dbId &&
          db7.quim.length === 1 &&
          db7.rui === 0)),
    { x7, y7, xRetry7, replay7, screen7, db7 }
  );

  // Achado do Codex sobre 98a7ec3: o jogador pede uma chave e, antes de ela ser gravada,
  // começa um Torneio dos Piquetes. O pedido da chave fica 1,5 s parado antes de chegar ao
  // servidor (simulado). O Piquetes tem de sair depois da chave, para que ela não o abandone.
  const activeOf = async userId => {
    if (!process.env.E2E_DATABASE_URL) return null;
    const mysql = require("mysql2/promise");
    const c = await mysql.createConnection(process.env.E2E_DATABASE_URL);
    const [act] = await c.execute(
      "SELECT id, type FROM tournaments WHERE userId = ? AND status = 'active'",
      [userId]
    );
    await c.end();
    return act;
  };
  const rowsLike = async (userId, needle) => {
    if (!process.env.E2E_DATABASE_URL) return null;
    const mysql = require("mysql2/promise");
    const c = await mysql.createConnection(process.env.E2E_DATABASE_URL);
    const [r] = await c.execute(
      "SELECT id, status FROM tournaments WHERE userId = ? AND type = 'bracket' AND bracketData LIKE ?",
      [userId, "%" + needle + "%"]
    );
    await c.end();
    return r;
  };
  const aiDuringBracket = (names, waitMs) =>
    p.evaluate(
      async ([names, waitMs]) => {
        document.getElementById("bracket-name-input").value = "Torneio Gaúcho";
        names.forEach((n, i) => {
          const el = document.getElementById("bp-name-" + i);
          if (el) el.value = n;
        });
        const pr = createBracketTournament();
        await new Promise(r => setTimeout(r, waitMs));
        const before = TOURNEY;
        startTournament(true);
        const ai = TOURNEY;
        await pr;
        await ai.dbReady;
        await new Promise(r => setTimeout(r, 300));
        return {
          newAi: ai !== before,
          aiActive: !!ai.active,
          aiDbId: ai.dbId,
          current: TOURNEY === ai,
        };
      },
      [names, waitMs]
    );
  await openBracketSetup();
  const order8 = [];
  await p.route("**/api/trpc/tournament.startBracket**", async route => {
    await new Promise(r => setTimeout(r, 1500));
    order8.push("chave");
    return route.continue();
  });
  await p.route("**/api/trpc/tournament.startAI**", route => {
    order8.push("piquetes");
    return route.continue();
  });
  const ai8 = await aiDuringBracket(["Lia", "Lauro"], 300);
  await p.unroute("**/api/trpc/tournament.startBracket**");
  await p.unroute("**/api/trpc/tournament.startAI**");
  const db8 = { active: await activeOf(idA), lia: await rowsLike(idA, "Lia") };
  check(
    "6ag. Piquetes começado enquanto a criação da chave ainda não chegou ao servidor sai depois dela; o Piquetes fica ativo no servidor e aqui",
    ai8.newAi &&
      ai8.aiActive &&
      ai8.current &&
      ai8.aiDbId &&
      JSON.stringify(order8) === JSON.stringify(["chave", "piquetes"]) &&
      (!db8.active ||
        (db8.active.length === 1 &&
          db8.active[0].id === ai8.aiDbId &&
          db8.active[0].type === "ai" &&
          db8.lia.length === 1 &&
          db8.lia[0].status === "abandoned")),
    { ai8, order8, db8 }
  );

  // Mesma situação, com resultado indeterminado: o pedido da chave é cortado antes do
  // servidor e a confirmação também (simulado). A fila segue e o Piquetes é criado. Depois,
  // o pedido guardado da chave chega ao servidor: ele é mais antigo que o Piquetes, deste
  // mesmo aparelho, e é recusado sem abandonar o Piquetes.
  await openBracketSetup();
  let heldNina = null;
  await p.route("**/api/trpc/tournament.startBracket**", route => {
    if (!heldNina) heldNina = { url: route.request().url(), body: route.request().postData() || "" };
    return route.abort("failed");
  });
  const ai8b = await aiDuringBracket(["Nina", "Nico"], 300);
  await p.unroute("**/api/trpc/tournament.startBracket**");
  let replay8 = null;
  if (heldNina) {
    const r = await p.context().request.post(heldNina.url, {
      data: heldNina.body,
      headers: { "content-type": "application/json" },
    });
    replay8 = { status: r.status(), body: (await r.text()).slice(0, 200) };
  }
  const local8b = await p.evaluate(() => ({ active: !!TOURNEY.active, dbId: TOURNEY.dbId }));
  const db8b = { active: await activeOf(idA), nina: await rowsLike(idA, "Nina") };
  check(
    "6ah. pedido de chave cortado antes do servidor chega depois do Piquetes criado em seguida; é recusado e o Piquetes continua ativo no servidor e aqui",
    ai8b.newAi &&
      ai8b.aiDbId &&
      !!heldNina &&
      replay8 &&
      replay8.status === 409 &&
      local8b.active &&
      local8b.dbId === ai8b.aiDbId &&
      (!db8b.active ||
        (db8b.active.length === 1 &&
          db8b.active[0].id === ai8b.aiDbId &&
          db8b.nina.length === 0)),
    { ai8b, replay8, local8b, db8b }
  );

  // P2-12-R8-01 (rodada 9): a ordem das criações é a ordem das intenções do jogador, mesmo
  // quando uma delas fica esperando a sincronização do Piquetes anterior. A criação do
  // Piquetes P0 fica 1,5 s sem chegar ao servidor (simulado, page.route): enquanto isso, o
  // jogador pede a chave X e depois o Piquetes Y. A espera de X termina depois do pedido de Y.
  const intentRace = (kind, names) =>
    p.evaluate(
      async ([kind, names]) => {
        const setNames = names => {
          document.getElementById("bracket-name-input").value = "Torneio Gaúcho";
          names.forEach((n, i) => {
            const el = document.getElementById("bp-name-" + i);
            if (el) el.value = n;
          });
        };
        const sleep = ms => new Promise(r => setTimeout(r, ms));
        const unsyncedBefore = TOURNEY_UNSYNCED.size;
        startTournament(true); // P0: a criação fica retida, é a "sincronização em andamento"
        let pBracket = null;
        if (kind === "bracket-then-ai") {
          setNames(names);
          pBracket = createBracketTournament(); // X, pedida primeiro
          await sleep(200);
          startTournament(true); // Y, pedido depois
        } else {
          await sleep(100);
          startTournament(true); // Y, pedido primeiro
          await sleep(100);
          setNames(names);
          pBracket = createBracketTournament(); // X, pedida depois
        }
        const y = TOURNEY;
        await pBracket;
        await y.dbReady;
        await sleep(400);
        return {
          yActive: !!y.active,
          yAbandoned: !!y.abandoned,
          yDbId: y.dbId,
          yIsCurrent: TOURNEY === y,
          bracketDbId: BRACKET.dbId,
          bracketPlayers: (BRACKET.players || []).map(x => x.name),
          unsyncedDelta: TOURNEY_UNSYNCED.size - unsyncedBefore,
        };
      },
      [kind, names]
    );
  const holdFirstAI = async (log) => {
    let n = 0;
    await p.route("**/api/trpc/tournament.startAI**", async route => {
      log.push("piquetes");
      if (n++ === 0) await new Promise(r => setTimeout(r, 1500));
      return route.continue();
    });
    await p.route("**/api/trpc/tournament.startBracket**", route => {
      log.push("chave");
      return route.continue();
    });
  };
  const releaseRoutes = async () => {
    await p.unroute("**/api/trpc/tournament.startAI**");
    await p.unroute("**/api/trpc/tournament.startBracket**");
  };

  // (a) chave X pedida primeiro, Piquetes Y depois: Y é a ação mais recente e fica ativo.
  await openBracketSetup();
  const log9a = [];
  await holdFirstAI(log9a);
  const r9a = await intentRace("bracket-then-ai", ["Raul", "Rosa"]);
  await releaseRoutes();
  const db9a = { active: await activeOf(idA), raul: await rowsLike(idA, "Raul") };
  check(
    "6ai. chave pedida antes de um novo Piquetes, ainda esperando a sincronização do anterior: o Piquetes mais recente fica como único ativo e a chave mais antiga não o abandona",
    r9a.yActive &&
      !r9a.yAbandoned &&
      r9a.yIsCurrent &&
      r9a.yDbId &&
      r9a.unsyncedDelta === 0 &&
      (!db9a.active ||
        (db9a.active.length === 1 &&
          db9a.active[0].id === r9a.yDbId &&
          db9a.active[0].type === "ai")),
    { r9a, log9a, db9a }
  );

  // (b) ordem inversa: Piquetes Y pedido primeiro, chave X depois: X é a mais recente, fica
  // ativa e na tela, e o Y é abandonado também aqui. Depois, uma terceira chave Z mostra que
  // a fila não ficou travada.
  await openBracketSetup();
  const log9b = [];
  await holdFirstAI(log9b);
  const r9b = await intentRace("ai-then-bracket", ["Saul", "Sara"]);
  await releaseRoutes();
  const db9b = { active: await activeOf(idA), saul: await rowsLike(idA, "Saul") };
  await openBracketSetup();
  const z9 = await mkBracket(["Tato", "Tina"]);
  const db9z = { active: await activeOf(idA) };
  check(
    "6aj. ordem inversa: Piquetes pedido antes da chave; a chave mais recente fica ativa e na tela, o Piquetes é abandonado aqui e no servidor, e a fila não trava (uma terceira chave é criada)",
    r9b.bracketDbId &&
      r9b.bracketPlayers[0] === "Saul" &&
      !r9b.yActive &&
      r9b.yAbandoned &&
      r9b.unsyncedDelta === 0 &&
      z9.dbId &&
      z9.dbId !== r9b.bracketDbId &&
      z9.players[0] === "Tato" &&
      (!db9b.active ||
        (db9b.active.length === 1 &&
          db9b.active[0].id === r9b.bracketDbId &&
          db9b.active[0].type === "bracket" &&
          db9b.saul.length === 1 &&
          db9z.active.length === 1 &&
          db9z.active[0].id === z9.dbId)),
    { r9b, log9b, db9b, z9, db9z }
  );

  // Prêmio: a gravação do saldo falha (simulado) entre o marcador e o saldo. Nada é dado
  // como pago; quando o armazenamento volta, o prêmio entra uma vez. O aviso confere a
  // conta na hora de aparecer.
  const prizeSafe = await p.evaluate(async () => {
    const me = JSON.parse(localStorage.getItem("truco_local_user"));
    const fake = { ownerId: me.id ?? null };
    const c0 = TT_P.coins;
    const t0 = window.__prizeToasts.length;
    const orig = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) {
      if (k === "truco_P5") throw new Error("QuotaExceededError simulado");
      return orig.call(this, k, v);
    };
    awardTourneyPrize(fake, "teste-falha-" + Date.now(), 77);
    Storage.prototype.setItem = orig;
    await new Promise(r => setTimeout(r, 800));
    const during = {
      coins: TT_P.coins - c0,
      toasts: window.__prizeToasts.length - t0,
    };
    onTourneyAccountChanged();
    await new Promise(r => setTimeout(r, 800));
    const after = {
      coins: TT_P.coins - c0,
      toasts: window.__prizeToasts.length - t0,
    };
    onTourneyAccountChanged();
    loadP();
    await new Promise(r => setTimeout(r, 800));
    const again = {
      coins: TT_P.coins - c0,
      toasts: window.__prizeToasts.length - t0,
    };
    // Aviso: prêmio aplicado e conta trocada antes dos 600 ms do aviso.
    awardTourneyPrize(fake, "teste-aviso-" + Date.now(), 5);
    localStorage.setItem(
      "truco_local_user",
      JSON.stringify({ ...me, id: (me.id || 0) + 100000 })
    );
    await new Promise(r => setTimeout(r, 900));
    localStorage.setItem("truco_local_user", JSON.stringify(me));
    const toastOther = window.__prizeToasts.length - t0;
    return { during, after, again, toastOther };
  });
  check(
    "6aa. saldo que não grava: prêmio não é marcado como pago e entra uma vez depois; aviso não aparece para outra conta",
    prizeSafe.during.coins === 0 &&
      prizeSafe.during.toasts === 0 &&
      prizeSafe.after.coins === 77 &&
      prizeSafe.after.toasts === 1 &&
      prizeSafe.again.coins === 77 &&
      prizeSafe.toastOther === 1,
    prizeSafe
  );

  // R4-01: a final é confirmada pelo servidor (200 moedas) e só a primeira anotação em
  // truco_tourney_prizes falha (simulado). O torneio guarda a entrega pendente; com o
  // armazenamento de volta, a recuperação normal (evento online) entrega 200 uma vez,
  // inclusive com uma confirmação duplicada da final chegando depois. (O saldo também
  // recebe as moedas da vitória da partida; o prêmio é medido a partir de depois dela.)
  await two();
  await settle();
  await p.evaluate(() => playTourneyRound());
  await finishShortcut(true);
  await settle();
  await closeGo();
  const c41 = await coins();
  const t41 = (await prizeToasts()).length;
  await p.evaluate(() => {
    window.__P41 = TOURNEY;
    window.__origSet41 = Storage.prototype.setItem;
    window.__failPrizeWrites = 0;
    Storage.prototype.setItem = function (k, v) {
      if (k === "truco_tourney_prizes" && window.__failPrizeWrites++ === 0)
        throw new Error("QuotaExceededError simulado");
      return window.__origSet41.call(this, k, v);
    };
    playTourneyRound();
  });
  await finishShortcut(true);
  await p.evaluate(async () => {
    await __P41.queue;
  });
  await closeGo();
  const during41 = await p.evaluate(() => ({
    pending: __P41.pending.length,
    undelivered: !!__P41.prizeUndelivered,
    inUnsynced: TOURNEY_UNSYNCED.has(__P41),
    stored: Object.keys(readTourneyPrizes()).some(k => k.endsWith(":db-" + __P41.dbId)),
    applied: (TT_P.tourneyPrizesPaid || []).some(k => k.endsWith(":db-" + __P41.dbId)),
  }));
  const coinsDuring41 = (await coins()) - c41;
  const final41 = sent
    .filter(s => s.path === "tournament.recordMatchResult")
    .slice(-1)[0].input;
  const after41 = await p.evaluate(async final => {
    Storage.prototype.setItem = window.__origSet41;
    window.dispatchEvent(new Event("online"));
    await new Promise(r => setTimeout(r, 50));
    await __P41.queue;
    await new Promise(r => setTimeout(r, 800));
    const first = {
      undelivered: !!__P41.prizeUndelivered,
      inUnsynced: TOURNEY_UNSYNCED.has(__P41),
    };
    // Confirmação duplicada da final: o mesmo resultado é reenviado, o servidor responde
    // duplicate com o prêmio, e a entrega não se repete.
    const { tournamentId, ...round } = final;
    __P41.pending.push(round);
    TOURNEY_UNSYNCED.add(__P41);
    await enqueueTourneyFlush(__P41);
    await new Promise(r => setTimeout(r, 800));
    return { ...first, pendingEnd: __P41.pending.length };
  }, final41);
  const lastResp41 = responses.slice(-1)[0];
  const coinsAfter41 = (await coins()) - c41;
  const toasts41 = (await prizeToasts()).length - t41;
  check(
    "6ac. primeira anotação do prêmio falha: entrega fica pendente; com o armazenamento de volta, saldo vai de 0 a 200 uma vez, mesmo com confirmação duplicada",
    during41.pending === 0 &&
      during41.undelivered &&
      during41.inUnsynced &&
      !during41.stored &&
      !during41.applied &&
      !after41.undelivered &&
      !after41.inUnsynced &&
      after41.pendingEnd === 0 &&
      JSON.stringify(lastResp41 || {}).includes('"duplicate":true') &&
      coinsAfter41 - coinsDuring41 === 200 &&
      toasts41 === 1,
    { during41, coinsDuring41, after41, coinsAfter41, toasts41 }
  );

  // Dois resultados na fila e troca de conta durante o primeiro envio: o segundo não sai
  // na sessão da conta nova e continua guardado.
  await p.evaluate(() => {
    TT_P.unlocked = CHARS.slice(0, 3).map(c => c.id);
    saveP();
    startTournament(true);
  });
  await settle();
  await p.route("**/api/trpc/tournament.recordMatchResult**", async route => {
    await new Promise(r => setTimeout(r, 1500));
    await route.continue();
  });
  const nRec3 = sent.filter(
    s => s.path === "tournament.recordMatchResult"
  ).length;
  const mid2 = await p.evaluate(async () => {
    const me = localStorage.getItem("truco_local_user");
    const t = TOURNEY;
    playTourneyRound();
    TT_G.score.hu = 12;
    TT_G.score.ai = 3;
    endGame("hu");
    try {
      closeModal("m-go");
    } catch (e) {}
    playTourneyRound();
    TT_G.score.hu = 12;
    TT_G.score.ai = 3;
    endGame("hu");
    await new Promise(r => setTimeout(r, 300)); // primeiro envio em andamento
    const u = JSON.parse(me);
    localStorage.setItem(
      "truco_local_user",
      JSON.stringify({ ...u, id: (u.id || 0) + 100000 })
    );
    await t.queue;
    const left = t.pending.length;
    window.saveLocalUser(JSON.parse(me)); // a dona volta: o guardado sai
    await new Promise(r => setTimeout(r, 50));
    await t.queue;
    return { left, leftAfterBack: t.pending.length, round: t.round };
  });
  await p.unroute("**/api/trpc/tournament.recordMatchResult**");
  await closeGo();
  const sentRecs = sent
    .filter(s => s.path === "tournament.recordMatchResult")
    .slice(nRec3)
    .map(s => s.input.roundIndex);
  check(
    "6n. troca de conta durante um envio: o próximo resultado fica guardado e sai quando a dona volta",
    mid2.left === 1 &&
      mid2.leftAfterBack === 0 &&
      JSON.stringify(sentRecs) === "[0,1]",
    { sentRecs, ...mid2 }
  );

  // Chave esperando um envio do Piquetes e troca de conta no meio: a chave não é criada.
  await p.evaluate(() => {
    startTournament(true);
  });
  await settle();
  await p.route("**/api/trpc/tournament.recordMatchResult**", async route => {
    await new Promise(r => setTimeout(r, 1500));
    await route.continue();
  });
  await p.evaluate(() => playTourneyRound());
  await finishShortcut(true);
  await closeGo();
  const nBracket = await p.evaluate(() => 0);
  let bracketSent = 0;
  const onReq = r => {
    if (/tournament\.startBracket/.test(r.url())) bracketSent++;
  };
  p.on("request", onReq);
  await p.evaluate(async () => {
    const me = localStorage.getItem("truco_local_user");
    const pr = createBracketTournament();
    await new Promise(r => setTimeout(r, 300));
    const u = JSON.parse(me);
    localStorage.setItem(
      "truco_local_user",
      JSON.stringify({ ...u, id: (u.id || 0) + 100000 })
    );
    await pr;
    localStorage.setItem("truco_local_user", me);
  });
  p.off("request", onReq);
  await p.unroute("**/api/trpc/tournament.recordMatchResult**");
  check(
    "6l. chave que esperava o Piquetes não é criada depois que a conta muda",
    bracketSent === nBracket,
    { bracketSent }
  );

  // Chave recusada pelo servidor (erro simulado): o Piquetes continua ativo e retomável.
  await p.evaluate(() => {
    startTournament(true);
  });
  await settle();
  const pq = await T();
  await p.route("**/api/trpc/tournament.startBracket**", route =>
    route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({
        error: { json: { message: "falha simulada", code: -32603 } },
      }),
    })
  );
  await p.evaluate(async () => {
    document.getElementById("bracket-name-input").value = "Chave Recusada";
    await createBracketTournament();
  });
  await p.unroute("**/api/trpc/tournament.startBracket**");
  const pqAfter = await T();
  await homeCard();
  const pqHome = await T();
  check(
    "6r. chave que falha no servidor não derruba o Piquetes: segue ativo e o cartão da Home reabre o mesmo",
    pqAfter.uid === pq.uid &&
      pqAfter.active &&
      pqHome.uid === pq.uid &&
      pqHome.dbId === pq.dbId,
    { pq, pqAfter, pqHome }
  );

  // Resposta da chave perdida depois de o servidor criar (simulado): a página confere o
  // torneio ativo, reconhece a chave criada e só então tira o Piquetes de cena.
  // Desde a rodada 8 a confirmação é o reenvio idempotente: só a primeira resposta se perde.
  let lostFirst6s = 0;
  await p.route("**/api/trpc/tournament.startBracket**", async route => {
    const resp = await route.fetch();
    if (lostFirst6s++ === 0) return route.abort("failed");
    return route.fulfill({ response: resp });
  });
  const lostBracket = await p.evaluate(async () => {
    document.getElementById("bracket-name-input").value =
      "Chave Resposta Perdida";
    await createBracketTournament();
    return {
      dbId: BRACKET.dbId,
      name: BRACKET.name,
      piquetesActive: TOURNEY.active,
      abandoned: !!TOURNEY.abandoned,
    };
  });
  await p.unroute("**/api/trpc/tournament.startBracket**");
  check(
    "6s. resposta da chave perdida: a chave criada é reconhecida e o Piquetes deixa de ser retomável",
    lostBracket.dbId &&
      lostBracket.name === "Chave Resposta Perdida" &&
      !lostBracket.piquetesActive &&
      lostBracket.abandoned,
    lostBracket
  );

  // Chave pedida por A e troca para B enquanto o servidor responde (resposta lenta
  // simulada): a resposta não entra na tela de B.
  await p.evaluate(() => {
    startTournament(true);
  });
  await settle();
  await p.route("**/api/trpc/tournament.startBracket**", async route => {
    await new Promise(r => setTimeout(r, 1500));
    await route.continue();
  });
  const swapBracket = await p.evaluate(async () => {
    const me = localStorage.getItem("truco_local_user");
    const before = BRACKET.dbId;
    document.getElementById("bracket-name-input").value = "Chave Da Conta A";
    const pr = createBracketTournament();
    await new Promise(r => setTimeout(r, 400));
    const u = JSON.parse(me);
    localStorage.setItem(
      "truco_local_user",
      JSON.stringify({ ...u, id: (u.id || 0) + 100000 })
    );
    await pr;
    const out = { kept: BRACKET.dbId === before, name: BRACKET.name };
    localStorage.setItem("truco_local_user", me);
    return out;
  });
  await p.unroute("**/api/trpc/tournament.startBracket**");
  check(
    "6t. chave de A respondida depois que B entrou: a resposta não aparece na sessão de B",
    swapBracket.kept && swapBracket.name !== "Chave Da Conta A",
    swapBracket
  );
  await p.evaluate(() => {
    TT_P.unlocked = CHARS.slice(0, 3).map(c => c.id);
    saveP();
  });
  check(
    "6g. depois da chave, o cartão da Home cria um Piquetes novo no servidor",
    afterBracket2.uid !== AB.B.uid &&
      afterBracket2.active &&
      afterBracket2.dbId &&
      afterBracket2.dbId !== AB.B.dbId &&
      startsAfterHome === startsBefore + 1,
    afterBracket2
  );
  takeErrs();

  // ── 9. Ranking ──
  const rk = () =>
    p.evaluate(() => ({
      loading: /Carregando/.test(
        document.getElementById("ranking-body").innerText
      ),
      rows: [...document.querySelectorAll("#rank-results tbody tr")].map(
        tr => tr.children[1].textContent
      ),
      info: document.getElementById("rank-filter-info")?.textContent,
      panels: document.querySelectorAll("#rank-results").length,
      msg: document.getElementById("rank-results")?.innerText,
      retry: !!document.querySelector("#rank-results button"),
      city: document.getElementById("rank-filter-city")?.value,
      imgs: document.querySelectorAll("#ranking-body img").length,
    }));
  await p.evaluate(() => {
    window._rankingFilterState = "";
    window._rankingFilterCity = "";
    show("ranking-scr");
  });
  await p.evaluate(() => renderRanking());
  await p.waitForTimeout(1200);
  const r0 = await rk();
  check(
    '9a. ranking real carrega lista e some o "Carregando"',
    !r0.loading && r0.panels === 1 && r0.rows.length > 0,
    r0
  );

  // vazio (banco real, estado sem jogadores)
  await p.evaluate(() => {
    document.getElementById("rank-filter-state").value = "AP";
    document.getElementById("rank-filter-city").value = "Cidade Que Não Existe";
    applyRankingFilter();
  });
  await p.waitForTimeout(1200);
  const rEmpty = await rk();
  check(
    '9b. filtro sem resultado mostra mensagem e não fica "Carregando"',
    !rEmpty.loading &&
      rEmpty.rows.length === 0 &&
      /Nenhum jogador/.test(rEmpty.msg) &&
      rEmpty.panels === 1,
    rEmpty
  );

  // cidade com aspas, & e tentativa de HTML (banco real)
  for (const city of ['Vila "A" & Centro', '"><img src=x onerror=alert(1)>']) {
    await p.evaluate(c => {
      document.getElementById("rank-filter-state").value = "";
      document.getElementById("rank-filter-city").value = c;
      applyRankingFilter();
    }, city);
    await p.waitForTimeout(1200);
    const rc = await rk();
    check(
      `9c. cidade ${JSON.stringify(city)} volta igual no campo e não vira HTML`,
      rc.city === city &&
        rc.imgs === 0 &&
        rc.info.endsWith(city) &&
        rc.panels === 1,
      rc
    );
  }
  check(
    "9c. nenhum alerta disparado pela cidade",
    !takeErrs().some(e => e.startsWith("DIALOG"))
  );

  // fora de ordem (rede simulada): AC lento com "LENTO", RS rápido com "RAPIDO"
  await p.route("**/api/trpc/localAuth.ranking**", async route => {
    const u = decodeURIComponent(route.request().url());
    const row = n => ({
      id: 1,
      name: n,
      state: "XX",
      city: "",
      wins: 1,
      losses: 0,
      total: 1,
      winRate: 100,
    });
    if (u.includes('"AC"')) {
      await new Promise(r => setTimeout(r, 2000));
      return route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ result: { data: { json: [row("LENTO")] } } }),
      });
    }
    if (u.includes('"RS"'))
      return route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ result: { data: { json: [row("RAPIDO")] } } }),
      });
    if (u.includes('"SC"'))
      return route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({
          error: { json: { message: "falha simulada" } },
        }),
      });
    return route.continue();
  });
  await p.evaluate(() => {
    document.getElementById("rank-filter-city").value = "";
    document.getElementById("rank-filter-state").value = "AC";
    applyRankingFilter();
    document.getElementById("rank-filter-state").value = "RS";
    applyRankingFilter();
  });
  await p.waitForTimeout(2800);
  const rOrder = await rk();
  check(
    "9d. resposta lenta de um filtro antigo não sobrescreve a do filtro atual",
    JSON.stringify(rOrder.rows) === '["RAPIDO"]' &&
      /Rio Grande do Sul/.test(rOrder.info),
    rOrder
  );

  // erro (rede simulada) com tentar de novo
  await p.evaluate(() => {
    document.getElementById("rank-filter-state").value = "SC";
    applyRankingFilter();
  });
  await p.waitForTimeout(1000);
  const rErr = await rk();
  check(
    '9e. erro mostra mensagem e botão "Tentar de novo", sem "Carregando"',
    !rErr.loading &&
      /Erro ao carregar/.test(rErr.msg) &&
      rErr.retry &&
      rErr.panels === 1,
    rErr
  );
  await p.unroute("**/api/trpc/localAuth.ranking**");
  await p.click("#rank-results button");
  await p.waitForTimeout(1200);
  const rRetry = await rk();
  check(
    '9f. "Tentar de novo" refaz a consulta e sai do erro',
    !rRetry.loading && !/Erro ao carregar/.test(rRetry.msg),
    rRetry
  );
  takeErrs();

  // ── 7. Flor (cartas forçadas, partida jogada pelo jogo) ──
  const ids = await p.evaluate(() => {
    const d = window.__TRUCO_OFFLINE_GAME.makeDeck();
    const bySuit = {};
    d.forEach(c => {
      (bySuit[c.suit] = bySuit[c.suit] || []).push(c);
    });
    const suits = Object.keys(bySuit);
    // IA: três do mesmo naipe (Flor); jogador: naipes diferentes, cartas baixas
    const ai = bySuit[suits[0]]
      .sort((a, b) => b.ev - a.ev)
      .slice(0, 3)
      .map(c => c.id);
    const low = s => bySuit[s].sort((a, b) => a.tv - b.tv)[0].id;
    const hu = [low(suits[1]), low(suits[2]), low(suits[3])];
    const huFlor = bySuit[suits[1]]
      .sort((a, b) => b.ev - a.ev)
      .slice(0, 3)
      .map(c => c.id);
    const aiLow = [
      bySuit[suits[0]].sort((a, b) => a.tv - b.tv)[0].id,
      bySuit[suits[2]].sort((a, b) => a.tv - b.tv)[1].id,
      bySuit[suits[3]].sort((a, b) => a.tv - b.tv)[1].id,
    ];
    return { ai, hu, huFlor, aiLow };
  });
  const florState = () =>
    p.evaluate(() => ({
      phase: TT_G.phase,
      turn: TT_G.turn,
      score: TT_G.score,
      mFlor: !document.getElementById("m-flor").classList.contains("hidden"),
      mTruco: !document.getElementById("m-truco").classList.contains("hidden"),
      envRes: TT_G.envRes,
    }));
  // IA mão, com Flor: canta sozinha. Jogador aceita e depois recusa.
  for (const accept of [true, false]) {
    await p.evaluate(
      h => {
        ["m-truco", "m-envido", "m-flor"].forEach(id => {
          try {
            closeModal(id);
          } catch (e) {}
        });
        startGame(CHARS[0]);
        show("game");
        TT_G.mano = "ai";
        window.__forceHands = h;
        deal();
      },
      [...ids.hu, ...ids.ai]
    );
    await p
      .waitForFunction(
        () => !document.getElementById("m-flor").classList.contains("hidden"),
        null,
        { timeout: 15000 }
      )
      .catch(() => {});
    const before = await florState();
    await p.evaluate(a => {
      const b = document.querySelector(
        a ? "#mf-btns .mb-yes" : "#mf-btns .mb-no"
      );
      b.click();
    }, accept);
    await p.waitForTimeout(3500);
    const after = await florState();
    check(
      `7${accept ? "a" : "b"}. Flor natural da IA ${accept ? "aceita" : "recusada"}: pontos para a IA e o jogo segue (na vez do jogador ou com um Truco novo da IA para responder)`,
      before.mFlor &&
        after.envRes &&
        after.score.ai >= 3 &&
        !after.mFlor &&
        (after.phase === "playing" ||
          (after.phase === "truco_neg" && after.turn === "hu" && after.mTruco)),
      { before, after, errs: takeErrs() }
    );
  }
  // Jogador com Flor responde a um Truco da IA (Truco pendente)
  await p.evaluate(
    h => {
      startGame(CHARS[0]);
      show("game");
      TT_G.mano = "ai";
      window.__forceHands = h;
      deal();
      window.__rnd = Math.random;
      Math.random = () => 0;
    },
    [...ids.huFlor, ...ids.aiLow]
  );
  await p
    .waitForFunction(
      () =>
        !document.getElementById("m-truco").classList.contains("hidden") &&
        TT_G.phase === "truco_neg",
      null,
      { timeout: 15000 }
    )
    .catch(() => {});
  await p.evaluate(() => {
    Math.random = window.__rnd;
  });
  const trucoBefore = await florState();
  const hasFlorBtn = await p.evaluate(
    () => !!document.querySelector('.sb-flor, #m-truco [onclick*="humanFlor"]')
  );
  await p.evaluate(() => {
    closeModal("m-truco");
    humanFlor("flor");
  });
  await p.waitForTimeout(4000);
  const trucoAfter = await florState();
  check(
    "7c. Flor em resposta a Truco: Flor resolvida e o Truco volta para o jogador responder",
    trucoBefore.phase === "truco_neg" &&
      trucoAfter.envRes &&
      trucoAfter.score.hu >= 3 &&
      trucoAfter.phase === "truco_neg" &&
      trucoAfter.turn === "hu" &&
      trucoAfter.mTruco,
    { trucoBefore, hasFlorBtn, trucoAfter, errs: takeErrs() }
  );
  await p.evaluate(() => {
    const b = document.querySelector("#m-truco .mb-yes");
    if (b) b.click();
  });
  await p.waitForTimeout(1500);
  const trucoAcc = await florState();
  check(
    "7d. depois de aceitar o Truco a mão continua",
    trucoAcc.phase === "playing" && !trucoAcc.mTruco,
    trucoAcc
  );
  // IA já jogou: jogador mão, joga uma carta; IA (com Flor) responde jogando, depois
  // o jogador canta Flor na sua vez. A vez não pode voltar para a IA que já jogou.
  await p.evaluate(
    h => {
      startGame(CHARS[0]);
      show("game");
      TT_G.mano = "hu";
      window.__forceHands = h;
      deal();
    },
    [...ids.huFlor, ...ids.aiLow]
  );
  await p.waitForTimeout(800);
  await p.evaluate(() => {
    TT_G.mano = "hu";
  });
  const ai1 = await p.evaluate(() => {
    TT_G.turn = "ai";
    TT_G.handMano = "ai";
    aiTurn();
    return true;
  });
  await p
    .waitForFunction(
      () => TT_G.table.some(t => t.player === "ai") || TT_G.phase !== "playing",
      null,
      { timeout: 15000 }
    )
    .catch(() => {});
  const mid = await florState();
  if (mid.phase === "playing" && mid.turn === "hu") {
    await p.evaluate(() => humanFlor("flor"));
    await p.waitForTimeout(4000);
  }
  const aiPlayed = await florState();
  const aiOnTable = await p.evaluate(
    () => TT_G.table.filter(t => t.player === "ai").length
  );
  check(
    "7e. Flor depois que a IA já jogou: a vez fica com o jogador (sem travar)",
    mid.phase === "playing" &&
      aiOnTable === 1 &&
      aiPlayed.envRes &&
      aiPlayed.phase === "playing" &&
      aiPlayed.turn === "hu",
    { ai1, mid, aiPlayed, aiOnTable, errs: takeErrs() }
  );

  // ── 10. Histórico local, replay e histórico on-line ──
  await p.evaluate(() => {
    try {
      closeModal("m-go");
    } catch (e) {}
    stopTimer && stopTimer();
    show("home");
  });
  const hist = await p.evaluate(() => {
    const card = window.__TRUCO_OFFLINE_GAME.makeDeck()[0];
    const replay = {
      char: { name: "Gaudério Replay", av: "🧉" },
      finalScore: { hu: 12, ai: 3 },
      events: [
        {
          type: "truco",
          data: { huCards: [], aiCards: [] },
          score: { hu: 4, ai: 2 },
        },
        {
          type: "card_played",
          data: { player: "hu", huCards: [card], aiCards: [] },
          score: { hu: 5, ai: 2 },
        },
      ],
    };
    // Mesmo formato que o fim de partida grava (saveMatchHistory).
    const good = {
      ts: Date.now(),
      charName: "Gaudério Replay",
      charAv: "🧉",
      score: "12×3",
      result: "win",
      duration: "60s",
      replay,
    };
    localStorage.setItem(
      "truco_hist",
      JSON.stringify([null, 5, "x", [1], good])
    );
    const list = loadLocalHistory();
    let renderOk = true,
      replayOk = true,
      listTxt = "",
      ev1 = "",
      ev2 = "",
      marks = 0,
      imgs = 0;
    try {
      show("history");
      renderHistory();
      listTxt = document.getElementById("history-body").innerText;
    } catch (e) {
      renderOk = String(e);
    }
    try {
      openReplayFromHistory(0);
      marks = document.querySelectorAll(
        "#replay-timeline .replay-event"
      ).length;
      ev1 = document.querySelector(".replay-info").innerText;
      replayStep(1);
      ev2 = document.querySelector(".replay-info").innerText;
      imgs = document.querySelectorAll("#rp-hu-cards img").length;
    } catch (e) {
      replayOk = String(e);
    }
    try {
      closeModal("m-replay");
    } catch (e) {}
    return {
      n: list.length,
      renderOk,
      replayOk,
      listHas: /Gaudério Replay/.test(listTxt) && /12×3/.test(listTxt),
      marks,
      ev1,
      ev2,
      imgs,
    };
  });
  check(
    "10a. histórico local descarta null, número, texto e array e mostra a partida válida",
    hist.n === 1 && hist.renderOk === true && hist.listHas,
    hist
  );
  check(
    '10d. replay abre com os eventos gravados: 2 marcas, "Truco cantado 4×2", depois "Você jogou 5×2" com a carta',
    hist.replayOk === true &&
      hist.marks === 2 &&
      /1\/2: Truco cantado · Placar: 4×2/.test(hist.ev1) &&
      /2\/2: Você jogou · Placar: 5×2/.test(hist.ev2) &&
      hist.imgs === 1,
    hist
  );
  const corrupt = await p.evaluate(() => {
    localStorage.setItem("truco_hist", "{quebrado");
    return loadLocalHistory().length;
  });
  check("10b. histórico local corrompido vira lista vazia", corrupt === 0);
  // Histórico on-line com uma partida conhecida entre duas contas reais: a partida é
  // gravada direto no banco de teste (A venceu 12×7) e cada conta vê o adversário, o
  // próprio placar e o próprio resultado.
  if (process.env.E2E_DATABASE_URL) {
    const ctxB = await browser.newContext({
      viewport: { width: 412, height: 915 },
    });
    await ctxB.addInitScript(() => {
      try {
        localStorage.setItem("truco_ob_done", "1");
      } catch (e) {}
    });
    const pB = await ctxB.newPage();
    await pB.goto(BASE, { waitUntil: "load" });
    await pB.waitForFunction(
      () =>
        typeof window.show === "function" &&
        typeof window.trpcQuery === "function"
    );
    await pB.waitForTimeout(1000);
    await pB.click("#home-auth-cta button:first-child");
    await pB.fill("#rg-name", "Rival" + stamp.slice(-4));
    await pB.fill("#rg-email", `pr12.r3b.${stamp}@example.com`);
    await pB.fill("#rg-password", TEST_PASSWORD);
    await pB.fill("#rg-password-confirm", TEST_PASSWORD);
    await pB.click("#rg-submit");
    await pB.waitForTimeout(1500);
    await pB.reload({ waitUntil: "load" });
    await pB.waitForFunction(() => typeof window.trpcQuery === "function");
    await pB.waitForTimeout(1000);
    const uA = await p.evaluate(() =>
      JSON.parse(localStorage.getItem("truco_local_user"))
    );
    const uB = await pB.evaluate(() =>
      JSON.parse(localStorage.getItem("truco_local_user"))
    );
    const mysql = require("mysql2/promise");
    const c = await mysql.createConnection(process.env.E2E_DATABASE_URL);
    await c.execute(
      "INSERT INTO onlineMatches (roomCode, player1Id, player1Name, player2Id, player2Name, winnerId, scoreP1, scoreP2, mode, durationSeconds) VALUES (?, ?, ?, ?, ?, ?, 12, 7, ?, 300)",
      ["E2E" + stamp.slice(-4), uA.id, uA.name, uB.id, uB.name, uA.id, "1v1"]
    );
    await c.end();
    const readOnline = pg =>
      pg.evaluate(async () => {
        await renderOnlineHistory();
        return document.getElementById("online-history-body").innerText;
      });
    const hA = await readOnline(p);
    const hB = await readOnline(pB);
    check(
      "10c. histórico on-line de A: adversário B, 12×7 e Vitória",
      hA.includes(uB.name) &&
        /12×7/.test(hA) &&
        /Vitória/.test(hA) &&
        !/Erro ao carregar/.test(hA),
      { hA: hA.slice(0, 200) }
    );
    check(
      "10e. histórico on-line de B: adversário A, 7×12 e Derrota",
      hB.includes(uA.name) &&
        /7×12/.test(hB) &&
        /Derrota/.test(hB) &&
        !/Erro ao carregar/.test(hB),
      { hB: hB.slice(0, 200) }
    );
    await ctxB.close();
  } else {
    const online = await p.evaluate(async () => {
      try {
        await renderOnlineHistory();
        return "ok";
      } catch (e) {
        return String(e);
      }
    });
    check(
      "10c. histórico on-line abre sem erro (sem E2E_DATABASE_URL, sem partida conhecida)",
      online === "ok",
      { online, errs: takeErrs() }
    );
  }

  const pageErrors = takeErrs().filter(e => e.startsWith("PAGEERROR"));
  check("sem erros de página no fim", pageErrors.length === 0, pageErrors);

  const failed = results.filter(r => !r.ok);
  console.log(
    `\n${results.length - failed.length}/${results.length} verificações passaram`
  );
  await browser.close();
  process.exit(failed.length ? 1 : 0);
})().catch(e => {
  console.error(e);
  process.exit(2);
});
