/**
 * Regravação dos assentos das equipes (saveActiveOnlineGamePlayers) contra um MySQL/MariaDB
 * real e descartável, chamando a função de verdade.
 *
 *   TT_E2E_AUTORIZO=apagar-dados-de-teste DATABASE_URL=mysql://...127.0.0.1.../truco_teste \
 *     npx tsx scripts/smoke-assentos-atomicos.mts
 *
 * O usuário do banco de teste precisa do privilégio PROCESS (leitura de
 * information_schema.INNODB_TRX, para ver a espera de trava).
 *
 * Confere:
 *  - INSERT falhando: os assentos antigos continuam (antes, o DELETE já tinha valido);
 *  - concorrência determinística entre PROCESSOS separados (cada um com o seu pool, como
 *    duas instâncias do servidor): o 1º para logo depois do DELETE, com a transação aberta
 *    (barreira scripts/lib/barreira-banco.mjs só nele); o 2º, com outro conjunto de assentos,
 *    tem de ficar em espera de trava até o 1º terminar, e o fim tem de ser inteiro o
 *    conjunto do último, sem mistura, perda ou duplicação;
 *  - salas diferentes e salas vizinhas no índice: no MySQL/MariaDB uma pode esperar a outra
 *    (travas de intervalo, plano que varre a tabela); se esperar, é só pela transação do
 *    processo 1, termina sem erro logo depois (o deadlock é refeito pelo servidor) e as duas
 *    salas ficam inteiras;
 *  - o processo filho recusa antes de gravar (sem autorização, banco fora da máquina, URL com
 *    parâmetros, sem a tabela-marca, marca errada), e o controle dos filhos (erro ao abrir,
 *    prazos, RESULT inválido, parar);
 *  - 90 regravações disparadas juntas no MESMO processo (mesmo pool): sem erro.
 * O meio da regravação com leitores de fora e a reconexão são cobertos em
 * scripts/smoke-patrocinio-online.mjs (seção 4h). Só apaga o que criou.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mysql from "mysql2/promise";
import { checkMarker, MARKER_TABLE, MARKER_TEXT } from "./lib/banco-descartavel.mjs";
import { createActiveOnlineGame, saveActiveOnlineGamePlayers } from "../server/db";

const dbUrl = process.env.DATABASE_URL ?? "";
const problems: string[] = [];
if (process.env.TT_E2E_AUTORIZO !== "apagar-dados-de-teste") problems.push("falta TT_E2E_AUTORIZO=apagar-dados-de-teste");
let parsed: URL | null = null;
try { parsed = new URL(dbUrl); } catch { /* inválida */ }
// Só um formato inequívoco: mysql://usuario:senha@host[:porta]/banco, sem parâmetros nem #.
// Parâmetros na URL (?host=..., ?database=...) podem mudar o destino num leitor de URL e não
// no outro; aqui são recusados antes de qualquer conexão.
if (!parsed || parsed.protocol !== "mysql:") problems.push("DATABASE_URL precisa ser mysql://");
if (parsed && (parsed.search || parsed.hash || dbUrl.includes("?") || dbUrl.includes("#"))) problems.push("DATABASE_URL não pode ter parâmetros (?) nem #");
if (parsed && parsed.port && !/^\d+$/.test(parsed.port)) problems.push("porta inválida em DATABASE_URL");
if (!parsed || !["127.0.0.1", "localhost"].includes(parsed.hostname)) problems.push("DATABASE_URL precisa ser local");
if (!/^\/[A-Za-z0-9_]+$/.test(parsed?.pathname ?? "")) problems.push("o nome do banco em DATABASE_URL precisa ser um nome simples");
if (!/(^|_)(teste|test|e2e|descartavel)(_|$)/i.test(parsed?.pathname.replace(/^\//, "") ?? "")) problems.push("o nome do banco precisa dizer que é de teste");
if (problems.length) { console.error("Recusado:", problems); process.exit(2); }
/**
 * O destino exatamente como server/db.ts (createPool) o tira da URL: host, porta (3306 se
 * faltar), usuário, senha e banco, campo a campo, com SSL. A conferência da marca e o pai usam
 * este mesmo destino; assim o banco conferido é o banco em que saveActiveOnlineGamePlayers grava.
 */
const target = {
  host: parsed!.hostname,
  port: parsed!.port ? parseInt(parsed!.port) : 3306,
  user: parsed!.username,
  password: parsed!.password,
  database: parsed!.pathname.replace(/^\//, ""),
  ssl: {},
};

type Seat = { userId: number; userName: string; seat: number; team: "A" | "B" };
const self = fileURLToPath(import.meta.url);
const barrierLib = path.join(path.dirname(self), "lib", "barreira-banco.mjs");

// A marca do banco descartável é conferida antes de qualquer gravação, também no processo
// filho (que roda este mesmo arquivo): sem ela, nada é gravado e o processo sai com 2.
{
  const guard = await mysql.createConnection(target);
  let marker: string[];
  try { marker = await checkMarker(guard); } finally { await guard.end(); }
  if (marker.length) { console.error("Recusado:", marker); process.exit(2); }
}

// Modos de teste do próprio controle dos processos filhos (não gravam nada no banco).
if (process.argv[2] === "dormir") { await new Promise(r => setTimeout(r, 120_000)); process.exit(0); }
if (process.argv[2] === "sair-sem-resultado") { console.log("INICIO " + Date.now()); process.exit(3); }
if (process.argv[2] === "resultado-invalido") { console.log("INICIO " + Date.now()); console.log("RESULT {nao-e-json"); process.exit(0); }
if (process.argv[2] === "resultado-errado") { console.log("INICIO " + Date.now()); console.log('RESULT {"ok":"sim"}'); process.exit(0); }
if (process.argv[2] === "resultado-no-stderr") { console.log("INICIO " + Date.now()); console.error('RESULT {"ok":true,"fim":1}'); process.exit(0); }
if (process.argv[2] === "dormir-depois-de-comecar") { console.log("INICIO " + Date.now()); await new Promise(r => setTimeout(r, 120_000)); process.exit(0); }

// Processo filho: grava os assentos de uma sala e responde numa linha RESULT. Diz numa linha
// CONEXAO o id (no banco) da conexão que abre a transação (a que manda o BEGIN; o pool também
// entrega uma conexão ao teste de saúde, que não conta): o pai usa isso para achar ESTA
// transação em information_schema.INNODB_TRX.
if (process.argv[2] === "gravar") {
  const [, , , room, json] = process.argv;
  // E2E_FALHA_COMMIT=<errno>:<vezes>: os próximos <vezes> COMMITs falham com <errno>.
  const [faultErrno, faultTimes] = (process.env.E2E_FALHA_COMMIT ?? "").split(":").map(Number);
  const commitFaults = { errno: faultErrno || 0, times: faultErrno ? faultTimes || 0 : 0, fired: 0 };
  const m = mysql as any;
  const createPool = m.createPool.bind(m);
  m.createPool = (...args: any[]) => {
    const pool = createPool(...args);
    const getConnection = pool.getConnection.bind(pool);
    pool.getConnection = async (...a: any[]) => {
      const c = await getConnection(...a);
      for (const method of ["query", "execute"]) {
        const original = c[method].bind(c);
        c[method] = async (...q: any[]) => {
          const text = String(typeof q[0] === "string" ? q[0] : q[0]?.sql ?? "").trim().toLowerCase();
          if (text.startsWith("begin") || text.startsWith("start transaction")) console.log("CONEXAO " + (c.threadId ?? c.connection?.threadId));
          // Só nos testes do refazer: o COMMIT falha como um conflito de escrita do TiDB (o
          // banco desfaz a transação): manda ROLLBACK de verdade e devolve o erro com o errno.
          if (text.startsWith("commit") && commitFaults.times > 0) {
            commitFaults.times--;
            commitFaults.fired++;
            await original("ROLLBACK");
            console.log("COMMIT_FALHOU " + commitFaults.errno);
            throw Object.assign(new Error(`falha simulada no COMMIT (${commitFaults.errno}) disparo ${commitFaults.fired}`), { errno: commitFaults.errno, code: "E2E_COMMIT_FALHOU" });
          }
          return original(...q);
        };
      }
      return c;
    };
    return pool;
  };
  console.log("INICIO " + Date.now());
  let out: { ok: boolean; erro?: string; causa?: string; fim: number };
  try {
    await saveActiveOnlineGamePlayers(room, JSON.parse(json) as Seat[]);
    out = { ok: true, fim: Date.now() };
  } catch (error) {
    out = { ok: false, erro: String((error as any)?.cause?.code ?? (error as any)?.code ?? (error as Error)?.message).slice(0, 120), causa: String((error as any)?.cause?.message ?? (error as Error)?.message ?? "").slice(0, 120), fim: Date.now() };
  }
  console.log("RESULT " + JSON.stringify(out));
  process.exit(0);
}

type Result = { ok: boolean; erro?: string; causa?: string; fim: number };
type Child = {
  started: Promise<number>;
  done: Promise<Result>;
  closed: Promise<{ code: number | null; signal: string | null; out: string }>;
  threads: () => number[];
  readonly exited: boolean;
  stop: () => Promise<void>;
};
const children: Child[] = [];
const START_MS = 20_000;
const DONE_MS = 60_000;
/**
 * Abre um processo separado (pool próprio). `started` resolve na linha INICIO (prazo de 20s),
 * `done` na linha RESULT, lida depois de o processo fechar a saída (prazo de 60s); erro ao
 * abrir, prazo vencido ou saída sem RESULT rejeitam. No prazo vencido o processo é morto.
 * As duas promessas já nascem com um catch vazio: uma rejeição que ninguém esperou não
 * derruba o teste; quem espera recebe o erro normalmente.
 */
function spawnChild(args: string[], opts: { barrierDir?: string; env?: NodeJS.ProcessEnv; execPath?: string; startMs?: number; doneMs?: number } = {}): Child {
  const execArgv = opts.barrierDir ? [...process.execArgv, "--import", barrierLib] : process.execArgv;
  const env = opts.env ?? { ...process.env, E2E_BARREIRA_DIR: opts.barrierDir ?? "" };
  let out = "";
  let err = "";
  let exited = false;
  let startResolve!: (at: number) => void;
  let startReject!: (e: Error) => void;
  const started = new Promise<number>((resolve, reject) => { startResolve = resolve; startReject = reject; });
  let closeResolve!: (v: { code: number | null; signal: string | null; out: string }) => void;
  const closed = new Promise<{ code: number | null; signal: string | null; out: string }>(resolve => { closeResolve = resolve; });
  let doneResolve!: (r: Result) => void;
  let doneReject!: (e: Error) => void;
  const done = new Promise<Result>((resolve, reject) => { doneResolve = resolve; doneReject = reject; });
  started.catch(() => {});
  done.catch(() => {});
  const child: ChildProcess = spawn(opts.execPath ?? process.execPath, [...execArgv, self, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
  const fail = (e: Error) => { startReject(e); doneReject(e); };
  const startTimer = setTimeout(() => { fail(new Error(`processo não começou em ${opts.startMs ?? START_MS}ms`)); child.kill("SIGKILL"); }, opts.startMs ?? START_MS);
  const doneTimer = setTimeout(() => { fail(new Error(`processo não terminou em ${opts.doneMs ?? DONE_MS}ms`)); child.kill("SIGKILL"); }, opts.doneMs ?? DONE_MS);
  child.stdout?.on("data", chunk => {
    out += chunk;
    const m = out.match(/^INICIO (\d+)$/m);
    if (m) { clearTimeout(startTimer); startResolve(Number(m[1])); }
  });
  child.stderr?.on("data", chunk => { err += chunk; });
  // Erro do processo (não abriu, sinal não entregue...): rejeita início e resultado, mas NÃO
  // conta como fechado; o fechamento só vale no "close" (que o Node emite também depois de um
  // erro ao abrir).
  child.on("error", error => fail(new Error(`erro ao abrir o processo: ${error.message}`)));
  child.on("close", (code, signal) => {
    clearTimeout(startTimer);
    clearTimeout(doneTimer);
    exited = true;
    try {
      startReject(new Error(`processo saiu (${code ?? signal}) sem começar`));
      // O protocolo é só a saída padrão; a de erro nunca conta como RESULT.
      const line = out.split("\n").find(l => l.startsWith("RESULT "));
      if (!line) {
        doneReject(new Error(`processo saiu com ${code ?? signal} sem resultado`));
      } else {
        let result: unknown;
        try { result = JSON.parse(line.slice(7)); } catch { result = null; }
        const r = result as Partial<Result> | null;
        const valid = !!r && typeof r === "object" && typeof r.ok === "boolean" && typeof r.fim === "number" && Number.isFinite(r.fim) && (r.erro === undefined || typeof r.erro === "string") && (r.causa === undefined || typeof r.causa === "string");
        if (valid) doneResolve(r as Result);
        else doneReject(new Error(`resultado inválido do processo: ${line.slice(0, 80)}`));
      }
    } finally {
      closeResolve({ code, signal, out: out + err });
    }
  });
  const handle: Child = {
    started,
    done,
    closed,
    threads: () => [...out.matchAll(/^CONEXAO (\d+)$/gm)].map(m => Number(m[1])),
    get exited() { return exited; },
    // Mata e espera o processo fechar de verdade (SIGKILL se o SIGTERM não bastar em 5s).
    stop: async () => {
      if (exited) return;
      child.kill();
      const t = setTimeout(() => child.kill("SIGKILL"), 5_000);
      await closed;
      clearTimeout(t);
    },
  };
  children.push(handle);
  return handle;
}
/** Processo separado que grava `seats` em `room`. */
const writer = (room: string, seats: Seat[], barrierDir?: string) => spawnChild(["gravar", room, JSON.stringify(seats)], { barrierDir });
/** Depois de uma etapa (mesmo com falha): solta a barreira e espera os processos fecharem. */
async function settleChildren(dir: string) {
  fs.rmSync(path.join(dir, "ativa"), { force: true });
  if (fs.existsSync(path.join(dir, "parado"))) fs.writeFileSync(path.join(dir, "liberar"), "1");
  for (const c of children.splice(0)) {
    if (!c.exited) await Promise.race([c.closed, new Promise(r => setTimeout(r, 15_000))]);
    await c.stop();
  }
  fs.rmSync(path.join(dir, "liberar"), { force: true });
}

const conn = await mysql.createConnection(target);

const run = Date.now().toString(36);
const code = `S${run.slice(-5).toUpperCase()}`;
const code2 = `T${run.slice(-5).toUpperCase()}`;
// Na ordem do índice: code < code3 (vizinha de code) < fence < code2.
const code3 = `${code}0`;
const fence = `${code}Z`;
const trigger = `tt_e2e_assentos_${run}`;
const userIds: number[] = [];
const results: Array<{ etapa: string; ok: boolean; erro?: string }> = [];
const seatsOf = async (room = code) => (await conn.query("SELECT `userId`, `seat`, `team` FROM `activeOnlineGamePlayers` WHERE `roomCode` = ? ORDER BY `seat`", [room]))[0] as Array<{ userId: number; seat: number; team: string }>;
const plain = (rows: Array<{ userId: number; seat: number; team: string }>) => rows.map(r => [Number(r.userId), Number(r.seat), r.team]);
const plainSeats = (seats: Seat[]) => seats.map(s => [s.userId, s.seat, s.team]);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const barrierDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-assentos-"));
/**
 * A transação aberta na conexão `thread` (id da conexão no banco), em INNODB_TRX, e a conexão
 * da transação que a trava (INNODB_LOCK_WAITS). Só olha essa conexão: espera de trava de
 * outra conexão qualquer não conta.
 */
// Precisa do privilégio PROCESS no usuário do banco de teste (sem ele a etapa falha e diz isso).
const trxOf = async (thread: number) => {
  try {
    const [rows] = await conn.query(
      "SELECT t.`trx_state` AS estado, b.`trx_mysql_thread_id` AS travadaPor, l.`lock_mode` AS modo, l.`lock_table` AS tabela, l.`lock_index` AS indice, l.`lock_data` AS chave " +
      "FROM information_schema.INNODB_TRX t " +
      "LEFT JOIN information_schema.INNODB_LOCK_WAITS w ON w.`requesting_trx_id` = t.`trx_id` " +
      "LEFT JOIN information_schema.INNODB_LOCKS l ON l.`lock_id` = w.`blocking_lock_id` " +
      "LEFT JOIN information_schema.INNODB_TRX b ON b.`trx_id` = w.`blocking_trx_id` WHERE t.`trx_mysql_thread_id` = ?", [thread]);
    // travadaPor: conexão da transação que trava; trava: a trava que ela segura (para o relatório).
    return (rows as any[]).map(r => ({ estado: String(r.estado), travadaPor: r.travadaPor === null ? null : Number(r.travadaPor), trava: r.modo ? `${r.modo} ${r.tabela} ${r.indice} ${r.chave}` : null }));
  } catch (error) {
    throw new Error(`não deu para ler information_schema.INNODB_TRX (o usuário do banco de teste precisa de PROCESS): ${(error as Error)?.message}`);
  }
};

try {
  for (let i = 1; i <= 8; i++) {
    const [res] = await conn.query("INSERT INTO `users` (`openId`, `name`, `email`, `loginMethod`) VALUES (?, ?, ?, 'local')",
      [`local:assentos-${run}-${i}@e2e.invalid`, `Assentos ${run} ${i}`, `assentos-${run}-${i}@e2e.invalid`]) as any;
    userIds.push(res.insertId);
  }
  const names = userIds.map((_, i) => `Assentos ${run} ${i + 1}`);
  await createActiveOnlineGame({
    roomCode: code, player1Id: userIds[0], player1Name: names[0], player2Id: userIds[1], player2Name: names[1],
    stateJson: "{}", version: 1, status: "active", turnDeadline: null, lastEventId: "e2e_assentos",
  } as any);
  const first: Seat[] = userIds.slice(0, 4).map((userId, i) => ({ userId, userName: names[i], seat: i + 1, team: (i % 2 === 0 ? "A" : "B") as "A" | "B" }));
  await createActiveOnlineGame({
    roomCode: code2, player1Id: userIds[4], player1Name: names[4], player2Id: userIds[5], player2Name: names[5],
    stateJson: "{}", version: 1, status: "active", turnDeadline: null, lastEventId: "e2e_assentos",
  } as any);
  const second: Seat[] = userIds.slice(4, 8).map((userId, i) => ({ userId, userName: names[i + 4], seat: i + 1, team: (i % 2 === 0 ? "A" : "B") as "A" | "B" }));
  await saveActiveOnlineGamePlayers(code2, second);
  // Sala-cerca entre a sala 1 e a sala 2 no índice (roomCode, seat). No MariaDB/MySQL em
  // REPEATABLE READ, o DELETE da sala 1 trava também o intervalo até o próximo registro do
  // índice. A cerca deixa a etapa "salas diferentes" sobre salas que NÃO são vizinhas; as
  // vizinhas (code3, logo depois de code) têm etapa própria.
  for (const room of [fence, code3]) {
    await createActiveOnlineGame({
      roomCode: room, player1Id: userIds[4], player1Name: names[4], player2Id: userIds[5], player2Name: names[5],
      stateJson: "{}", version: 1, status: "active", turnDeadline: null, lastEventId: "e2e_assentos",
    } as any);
  }
  await saveActiveOnlineGamePlayers(fence, second.slice(0, 1));
  await saveActiveOnlineGamePlayers(code3, second);
  await saveActiveOnlineGamePlayers(code, first);
  const original = await seatsOf();
  const check = async (etapa: string, fn: () => Promise<void>) => {
    try {
      await fn();
      results.push({ etapa, ok: true });
    } catch (e) {
      results.push({ etapa, ok: false, erro: String((e as Error)?.message ?? e).split("\n")[0] });
    } finally {
      await settleChildren(barrierDir);
    }
  };

  // O processo filho tem de recusar ANTES de gravar qualquer coisa: sai com 2, não chega a
  // começar a gravação (sem linha INICIO) e a sala fica com os assentos de antes.
  const otherSeats: Seat[] = first.map(p => ({ ...p, team: (p.team === "A" ? "B" : "A") as "A" | "B" }));
  const refuses = async (label: string, env: NodeJS.ProcessEnv) => {
    const child = spawnChild(["gravar", code, JSON.stringify(otherSeats)], { env });
    const c = await child.closed;
    const after = await seatsOf();
    console.log(JSON.stringify({ filhoRecusa: { caso: label, saida: c.code, recusou: /Recusado/.test(c.out), comecou: /^INICIO /m.test(c.out), assentosIguais: JSON.stringify(after) === JSON.stringify(original) } }));
    assert.equal(c.code, 2, `${label}: o filho saiu com ${c.code}`);
    assert.match(c.out, /Recusado/, `${label}: o filho disse que recusou`);
    assert.doesNotMatch(c.out, /^INICIO /m, `${label}: o filho não começou a gravar`);
    assert.deepEqual(after, original, `${label}: a sala ficou com os assentos de antes`);
  };
  const childEnv = { ...process.env, E2E_BARREIRA_DIR: "" };
  await check("filho sem TT_E2E_AUTORIZO: recusa e não grava", () => refuses("sem autorização", { ...childEnv, TT_E2E_AUTORIZO: "" }));
  await check("filho com banco fora desta máquina: recusa e não grava", async () => {
    const remote = new URL(dbUrl);
    remote.hostname = "10.255.255.1";
    await refuses("banco fora da máquina", { ...childEnv, DATABASE_URL: remote.toString() });
  });
  await check("filho com parâmetros na URL do banco: recusa e não grava", async () => {
    // Um leitor de URL podia ir para o destino do parâmetro e outro não; recusado antes de conectar.
    await refuses("?database= na URL", { ...childEnv, DATABASE_URL: `${dbUrl}?database=outro_banco` });
    await refuses("?host= na URL", { ...childEnv, DATABASE_URL: `${dbUrl}?host=10.255.255.1` });
    await refuses("# na URL", { ...childEnv, DATABASE_URL: `${dbUrl}#x` });
  });
  await check("filho sem a tabela-marca: recusa e não grava", async () => {
    const aside = `${MARKER_TABLE}_e2e_${run}`;
    await conn.query(`RENAME TABLE \`${MARKER_TABLE}\` TO \`${aside}\``);
    try {
      await refuses("sem a tabela-marca", childEnv);
    } finally {
      await conn.query(`RENAME TABLE \`${aside}\` TO \`${MARKER_TABLE}\``);
    }
    assert.deepEqual(await checkMarker(conn), [], "tabela-marca de volta");
  });
  await check("filho com o texto da marca errado: recusa e não grava", async () => {
    await conn.query(`UPDATE \`${MARKER_TABLE}\` SET \`texto\` = CONCAT(\`texto\`, ' (alterado pelo teste)')`);
    try {
      await refuses("texto da marca errado", childEnv);
    } finally {
      await conn.query(`UPDATE \`${MARKER_TABLE}\` SET \`texto\` = ?`, [MARKER_TEXT]);
    }
    assert.deepEqual(await checkMarker(conn), [], "texto da marca de volta");
  });

  // O controle dos processos filhos relata erro e prazo vencido, mata e espera o fechamento.
  await check("controle dos filhos: erro ao abrir o processo é relatado", async () => {
    const t0 = Date.now();
    const child = spawnChild(["dormir"], { execPath: "/caminho/que/nao/existe/node" });
    await assert.rejects(child.done, /erro ao abrir o processo/);
    await assert.rejects(child.started, /erro ao abrir o processo/);
    await child.closed;
    assert.ok(child.exited && Date.now() - t0 < 5_000, "relatado logo");
  });
  await check("controle dos filhos: prazo de início vence, o processo é morto e fecha", async () => {
    const t0 = Date.now();
    const child = spawnChild(["dormir"], { startMs: 1_500, doneMs: 30_000 });
    await assert.rejects(child.started, /não começou em 1500ms/);
    await assert.rejects(child.done, /não começou em 1500ms/);
    const c = await child.closed;
    const ms = Date.now() - t0;
    console.log(JSON.stringify({ prazoDeInicio: { sinal: c.signal, fechouEmMs: ms } }));
    assert.equal(c.signal, "SIGKILL", "processo morto");
    assert.ok(ms < 5_000, `fechou em ${ms}ms`);
  });
  await check("controle dos filhos: prazo de término vence, o processo é morto e fecha", async () => {
    const t0 = Date.now();
    const child = spawnChild(["dormir-depois-de-comecar"], { doneMs: 4_000 });
    await child.started;
    await assert.rejects(child.done, /não terminou em 4000ms/);
    const c = await child.closed;
    const ms = Date.now() - t0;
    console.log(JSON.stringify({ prazoDeTermino: { sinal: c.signal, fechouEmMs: ms } }));
    assert.equal(c.signal, "SIGKILL", "processo morto");
    assert.ok(ms < 8_000, `fechou em ${ms}ms`);
  });
  await check("controle dos filhos: saída sem resultado é relatada", async () => {
    const child = spawnChild(["sair-sem-resultado"]);
    await child.started;
    await assert.rejects(child.done, /saiu com 3 sem resultado/);
    assert.equal((await child.closed).code, 3);
  });
  await check("controle dos filhos: RESULT inválido é recusado", async () => {
    for (const [mode, label] of [["resultado-invalido", "JSON quebrado"], ["resultado-errado", "campos errados"]]) {
      const child = spawnChild([mode]);
      await child.started;
      await assert.rejects(child.done, /resultado inválido/, label);
      assert.equal((await child.closed).code, 0, `${label}: fechou`);
    }
    // RESULT na saída de erro não vale.
    const child = spawnChild(["resultado-no-stderr"]);
    await assert.rejects(child.done, /sem resultado/);
    assert.match((await child.closed).out, /RESULT/, "a linha estava só na saída de erro");
  });
  await check("controle dos filhos: parar espera o processo fechar", async () => {
    const child = spawnChild(["dormir-depois-de-comecar"]);
    await child.started;
    await child.stop();
    assert.equal(child.exited, true, "fechado quando parar() termina");
    await assert.rejects(child.done, /sem resultado/);
  });

  // Refazer a gravação (saveActiveOnlineGamePlayers), processo separado com pool próprio, como
  // o servidor. Erros no INSERT vêm do banco de verdade: um gatilho da sala dá SIGNAL com o
  // errno escolhido nas N primeiras vezes (contador numa tabela Aria, que não volta no
  // rollback). Erro no COMMIT é simulado no filho (ROLLBACK de verdade + errno). Cada BEGIN do
  // filho sai numa linha CONEXAO: o número de linhas é o número de transações.
  const retryTrigger = `tt_e2e_refazer_${run}`;
  const retryCounter = `tt_e2e_refazer_${run}`;
  const retrySeats: Seat[] = first.map(p => ({ ...p, team: (p.team === "A" ? "B" : "A") as "A" | "B" }));
  const armInsertFaults = async (errno: number, times: number) => {
    // Assentos de partida gravados ANTES de armar o gatilho (senão o próprio teste dispara).
    await saveActiveOnlineGamePlayers(code, first);
    await conn.query(`DROP TRIGGER IF EXISTS \`${retryTrigger}\``);
    await conn.query(`DROP TABLE IF EXISTS \`${retryCounter}\``);
    await conn.query(`CREATE TABLE \`${retryCounter}\` (\`n\` INT NOT NULL, \`disparos\` INT NOT NULL DEFAULT 0) ENGINE=Aria`);
    await conn.query(`INSERT INTO \`${retryCounter}\` (\`n\`) VALUES (?)`, [times]);
    const signal = errno === 1644
      ? "SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'falha simulada nao elegivel'"
      : `SIGNAL SQLSTATE '40001' SET MYSQL_ERRNO = ${Number(errno)}, MESSAGE_TEXT = @tt_e2e_msg`;
    // A mensagem leva o número do disparo, para saber QUAL erro chegou a quem chamou.
    await conn.query(`CREATE TRIGGER \`${retryTrigger}\` BEFORE INSERT ON \`activeOnlineGamePlayers\` FOR EACH ROW BEGIN IF NEW.roomCode = '${code}' AND (SELECT \`n\` FROM \`${retryCounter}\` LIMIT 1) > 0 THEN UPDATE \`${retryCounter}\` SET \`n\` = \`n\` - 1, \`disparos\` = \`disparos\` + 1; SET @tt_e2e_msg = CONCAT('falha simulada ${Number(errno)} disparo ', (SELECT \`disparos\` FROM \`${retryCounter}\` LIMIT 1)); ${signal}; END IF; END`);
  };
  const disarmFaults = async () => {
    await conn.query(`DROP TRIGGER IF EXISTS \`${retryTrigger}\``);
    await conn.query(`DROP TABLE IF EXISTS \`${retryCounter}\``);
  };
  const triggerFired = async () => Number(((await conn.query(`SELECT \`disparos\` FROM \`${retryCounter}\``))[0] as any)[0].disparos);
  /** Grava retrySeats em `code` num processo separado; devolve resultado, transações e avisos. */
  const saveInChild = async (env: NodeJS.ProcessEnv = {}) => {
    const before = plain(await seatsOf());
    const child = spawnChild(["gravar", code, JSON.stringify(retrySeats)], { env: { ...process.env, E2E_BARREIRA_DIR: "", ...env } });
    const result = await child.done;
    const closed = await child.closed;
    const after = plain(await seatsOf());
    return {
      result,
      before,
      after,
      transactions: (closed.out.match(/^CONEXAO \d+$/gm) ?? []).length,
      commitFaults: (closed.out.match(/^COMMIT_FALHOU \d+$/gm) ?? []).length,
      retries: closed.out.match(/transação desfeita pelo banco \(\d+\), tentativa \d+ de \d+/g) ?? [],
    };
  };
  const retryLog = (label: string, r: Awaited<ReturnType<typeof saveInChild>>, extra: object = {}) =>
    console.log(JSON.stringify({ refazer: { caso: label, resultado: r.result, transacoes: r.transactions, commitsQueFalharam: r.commitFaults, avisos: r.retries, assentosDepoisIguaisAosNovos: JSON.stringify(r.after) === JSON.stringify(plainSeats(retrySeats)), assentosDepoisIguaisAosDeAntes: JSON.stringify(r.after) === JSON.stringify(r.before), ...extra } }));

  await check("refazer: 2 deadlocks no INSERT e depois sucesso = exatamente 3 transações", async () => {
    await armInsertFaults(1213, 2);
    try {
      const r = await saveInChild();
      const fired = await triggerFired();
      retryLog("2 deadlocks + sucesso", r, { disparosDoGatilho: fired });
      assert.equal(r.result.ok, true, `gravação: ${r.result.erro}`);
      assert.equal(r.transactions, 3, "três transações (BEGIN)");
      assert.equal(fired, 2, "o gatilho falhou o INSERT duas vezes");
      assert.deepEqual(r.retries, ["transação desfeita pelo banco (1213), tentativa 2 de 3", "transação desfeita pelo banco (1213), tentativa 3 de 3"]);
      assert.deepEqual(r.after, plainSeats(retrySeats), "no fim, os assentos novos");
    } finally {
      await disarmFaults();
    }
  });
  await check("refazer: 3 deadlocks seguidos = erro propagado, sem 4ª tentativa, assentos de antes", async () => {
    await armInsertFaults(1213, 99);
    try {
      const r = await saveInChild();
      const fired = await triggerFired();
      retryLog("3 deadlocks", r, { disparosDoGatilho: fired });
      assert.equal(r.result.ok, false, "a 3ª falha chega a quem chamou");
      assert.equal(r.result.erro, "ER_LOCK_DEADLOCK", "o erro propagado é o deadlock");
      assert.equal(r.result.causa, "falha simulada 1213 disparo 3", "o erro propagado é o da 3ª tentativa");
      assert.equal(r.transactions, 3, "exatamente três transações, sem uma quarta");
      assert.equal(fired, 3, "o gatilho disparou três vezes");
      assert.equal(r.retries.length, 2, "dois avisos de refazer (tentativas 2 e 3)");
      assert.deepEqual(r.after, r.before, "os assentos confirmados antes continuam");
    } finally {
      await disarmFaults();
    }
  });
  await check("refazer: erro não elegível no INSERT = uma transação só, assentos de antes", async () => {
    await armInsertFaults(1644, 99);
    try {
      const r = await saveInChild();
      const fired = await triggerFired();
      retryLog("erro não elegível (1644)", r, { disparosDoGatilho: fired });
      assert.equal(r.result.ok, false, "o erro chega a quem chamou");
      assert.equal(r.transactions, 1, "uma transação só");
      assert.equal(fired, 1, "o gatilho disparou uma vez");
      assert.deepEqual(r.retries, [], "nenhum aviso de refazer");
      assert.deepEqual(r.after, r.before, "os assentos confirmados antes continuam");
    } finally {
      await disarmFaults();
    }
  });
  await check("refazer: conflito 9007 no COMMIT = nova transação completa", async () => {
    await saveActiveOnlineGamePlayers(code, first);
    const r = await saveInChild({ E2E_FALHA_COMMIT: "9007:1" });
    retryLog("9007 no COMMIT, 1 vez", r);
    assert.equal(r.result.ok, true, `gravação: ${r.result.erro}`);
    assert.equal(r.commitFaults, 1, "um COMMIT falhou");
    assert.equal(r.transactions, 2, "duas transações (a do COMMIT que falhou e a nova)");
    assert.deepEqual(r.retries, ["transação desfeita pelo banco (9007), tentativa 2 de 3"]);
    assert.deepEqual(r.after, plainSeats(retrySeats), "no fim, os assentos novos");
  });
  await check("refazer: 9007 em todos os COMMITs = erro propagado, 3 transações, assentos de antes", async () => {
    await saveActiveOnlineGamePlayers(code, first);
    const r = await saveInChild({ E2E_FALHA_COMMIT: "9007:99" });
    retryLog("9007 no COMMIT, sempre", r);
    assert.equal(r.result.ok, false, "a 3ª falha chega a quem chamou");
    assert.equal(r.commitFaults, 3, "três COMMITs falharam");
    assert.equal(r.result.causa, "falha simulada no COMMIT (9007) disparo 3", "o erro propagado é o da 3ª tentativa");
    assert.equal(r.transactions, 3, "exatamente três transações, sem uma quarta");
    assert.deepEqual(r.after, r.before, "os assentos confirmados antes continuam");
  });

  try {
    // O INSERT dos assentos novos falha (gatilho só nesta sala).
    await conn.query(`CREATE TRIGGER \`${trigger}\` BEFORE INSERT ON \`activeOnlineGamePlayers\` FOR EACH ROW BEGIN IF NEW.roomCode = '${code}' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'falha simulada ao gravar os assentos'; END IF; END`);
    const swapped = first.map(p => ({ ...p, team: (p.team === "A" ? "B" : "A") as "A" | "B" }));
    let failed = false;
    try { await saveActiveOnlineGamePlayers(code, swapped); } catch { failed = true; }
    const after = await seatsOf();
    console.log(JSON.stringify({ falhaNoInsert: { lancou: failed, assentosDepois: after.length } }));
    assert.equal(failed, true, "a falha do INSERT chega a quem chamou");
    assert.equal(after.length, 4, `com o INSERT falhando, a sala ficou com ${after.length} assento(s)`);
    assert.deepEqual(after, original, "ficam os assentos antigos");
    results.push({ etapa: "INSERT falha: os assentos antigos continuam", ok: true });
  } catch (e) {
    results.push({ etapa: "INSERT falha: os assentos antigos continuam", ok: false, erro: String((e as Error)?.message ?? e) });
  } finally {
    await conn.query(`DROP TRIGGER IF EXISTS \`${trigger}\``);
  }

  try {
    const swapped = first.map(p => ({ ...p, team: (p.team === "A" ? "B" : "A") as "A" | "B" }));
    await saveActiveOnlineGamePlayers(code, swapped);
    await saveActiveOnlineGamePlayers(code, swapped);
    const after = await seatsOf();
    assert.deepEqual(after.map(r => [Number(r.userId), r.seat, r.team]), swapped.map(p => [p.userId, p.seat, p.team]), "assentos novos gravados, sem duplicar ao repetir");
    results.push({ etapa: "regravação normal troca os assentos e repetir não duplica", ok: true });
  } catch (e) {
    results.push({ etapa: "regravação normal troca os assentos e repetir não duplica", ok: false, erro: String((e as Error)?.message ?? e) });
  }

  try {
    // Processo 1 (barreira): grava X e para logo depois do DELETE, com a transação aberta.
    // Processo 2: grava Y (outros assentos) na mesma sala. Tem de esperar a trava; no fim, Y inteiro.
    const X: Seat[] = first.map(p => ({ ...p, team: (p.team === "A" ? "B" : "A") as "A" | "B" }));
    const Y: Seat[] = first.map((p, i) => ({ ...first[first.length - 1 - i], seat: p.seat, team: p.team }));
    await saveActiveOnlineGamePlayers(code, first);
    fs.writeFileSync(path.join(barrierDir, "ativa"), "delete:activeOnlineGamePlayers");
    const one = writer(code, X, barrierDir);
    const parkedUntil = Date.now() + 30_000;
    while (!fs.existsSync(path.join(barrierDir, "parado"))) {
      if (one.exited || Date.now() > parkedUntil) throw new Error("o processo 1 não parou depois do DELETE");
      await sleep(20);
    }
    const duringOne = plain(await seatsOf());
    const [threadOne] = one.threads();
    assert.ok(threadOne, "o processo 1 disse a conexão da sua transação");
    const two = writer(code, Y);
    await two.started;
    // Conexão da transação do processo 2 (a linha CONEXAO sai no BEGIN).
    const threadUntil = Date.now() + 10_000;
    while (!two.threads().length && !two.exited && Date.now() < threadUntil) await sleep(20);
    const [threadTwo] = two.threads();
    assert.ok(threadTwo, "o processo 2 disse a conexão da sua transação");
    assert.notEqual(threadTwo, threadOne, "processos com conexões diferentes");
    // Espera a transação DESSA conexão entrar em espera de trava (ou o processo 2 terminar,
    // que seria a falha). INNODB_TRX é um cache que o servidor só refaz se ninguém o leu nos
    // últimos 100ms, por isso a leitura a cada 250ms.
    let twoTrx: Array<{ estado: string; travadaPor: number | null; trava: string | null }> = [];
    const waitUntil = Date.now() + 10_000;
    while (!two.exited && Date.now() < waitUntil) {
      twoTrx = await trxOf(threadTwo);
      if (twoTrx.some(t => t.estado === "LOCK WAIT")) break;
      await sleep(250);
    }
    const waits = twoTrx.filter(t => t.estado === "LOCK WAIT").length;
    const blockedBy = [...new Set(twoTrx.map(t => t.travadaPor).filter(v => v !== null))];
    await sleep(1000);
    const busy = ((await conn.query("SELECT `STATE` AS estado, LEFT(`INFO`, 90) AS consulta FROM information_schema.PROCESSLIST WHERE `COMMAND` <> 'Sleep' AND `ID` <> CONNECTION_ID()"))[0] as any[]);
    const twoDoneBeforeRelease = two.exited;
    const duringTwo = plain(await seatsOf());
    const releasedAt = Date.now();
    fs.writeFileSync(path.join(barrierDir, "liberar"), "1");
    const [r1, r2] = await Promise.all([one.done, two.done]);
    const final = plain(await seatsOf());
    console.log(JSON.stringify({ deterministica: { assentosComProcesso1Parado: duringOne.length, conexaoProcesso1: threadOne, conexaoProcesso2: threadTwo, transacaoDoProcesso2: twoTrx, conexoesOcupadas: busy, processo2TerminouAntesDeLiberar: twoDoneBeforeRelease, processo1: r1, processo2: { ...r2, depoisDeLiberarMs: r2.fim - releasedAt }, final } }));
    assert.deepEqual(duringOne, plainSeats(first), "com o processo 1 parado depois do DELETE, de fora ainda se veem os assentos antigos");
    assert.equal(waits, 1, "a transação da conexão do processo 2 entrou em espera de trava");
    assert.deepEqual(blockedBy, [threadOne], `quem trava o processo 2 é a transação do processo 1 (conexão ${threadOne}): ${JSON.stringify(blockedBy)}`);
    assert.equal(twoDoneBeforeRelease, false, "o processo 2 não terminou antes de o processo 1 liberar");
    assert.deepEqual(duringTwo, plainSeats(first), "enquanto os dois esperam, de fora ainda se veem os assentos antigos");
    assert.equal(r1.ok, true, `processo 1: ${r1.erro}`);
    assert.equal(r2.ok, true, `processo 2: ${r2.erro}`);
    assert.ok(r2.fim >= releasedAt, "o processo 2 só terminou depois da liberação");
    assert.deepEqual(final, plainSeats(Y), "no fim, exatamente os assentos do processo 2 (sem mistura, perda ou duplicação)");
    results.push({ etapa: "dois processos, mesma sala: o 2º espera a trava e o fim é inteiro o do 2º", ok: true });
  } catch (e) {
    results.push({ etapa: "dois processos, mesma sala: o 2º espera a trava e o fim é inteiro o do 2º", ok: false, erro: String((e as Error)?.message ?? e).split("\n")[0] });
  } finally {
    await settleChildren(barrierDir);
  }

  try {
    // Salas diferentes (não vizinhas: a sala-cerca fica entre elas no índice), com o processo
    // 1 parado na sala 1. O MySQL/MariaDB NÃO garante que o processo 2 não espere: conforme o
    // plano que o otimizador escolher, o DELETE da sala 2 pode varrer a tabela e esbarrar nas
    // linhas que o processo 1 está apagando (visto: trava X na PRIMARY de uma linha da sala 1,
    // 1 vez em 6). O que se exige: se esperar, é só pela transação do processo 1, termina sem
    // erro logo depois da liberação e as duas salas ficam inteiras.
    await saveActiveOnlineGamePlayers(code, first);
    fs.writeFileSync(path.join(barrierDir, "ativa"), "delete:activeOnlineGamePlayers");
    const X: Seat[] = first.map(p => ({ ...p, team: (p.team === "A" ? "B" : "A") as "A" | "B" }));
    const one = writer(code, X, barrierDir);
    const parkedUntil = Date.now() + 30_000;
    while (!fs.existsSync(path.join(barrierDir, "parado"))) {
      if (one.exited || Date.now() > parkedUntil) throw new Error("o processo 1 não parou depois do DELETE");
      await sleep(20);
    }
    const [threadOne] = one.threads();
    const Z: Seat[] = second.map(p => ({ ...p, team: (p.team === "A" ? "B" : "A") as "A" | "B" }));
    const two = writer(code2, Z);
    const startedAt = await two.started;
    const early = await Promise.race([two.done, sleep(3_000).then(() => null)]);
    // Se o processo 2 ainda não terminou, registra em que trava ele está, antes de liberar.
    const twoTrx = early ? [] : await Promise.all(two.threads().map(trxOf)).then(x => x.flat());
    const stillParked = fs.existsSync(path.join(barrierDir, "parado"));
    const releasedAt = Date.now();
    fs.writeFileSync(path.join(barrierDir, "liberar"), "1");
    const [r1, r2] = await Promise.all([one.done, two.done]);
    const retries = ((await two.closed).out.match(/transação desfeita pelo banco \(\d+\), tentativa \d+/g) ?? []);
    console.log(JSON.stringify({ salasDiferentes: { ordemNoIndice: [code, fence, code2], esperou: !early, refeitas: retries, transacaoDoProcesso2SeEsperou: twoTrx, conexaoProcesso1: threadOne, processo2: { ...r2, duracaoMs: r2.fim - startedAt, depoisDeLiberarMs: r2.fim - releasedAt }, processo1AindaParadoEm3s: stillParked, processo1: r1 } }));
    assert.equal(stillParked, true, "o processo 1 seguia parado durante a observação");
    assert.equal(r1.ok, true, `processo 1: ${r1.erro}`);
    assert.equal(r2.ok, true, `processo 2: ${r2.erro}`);
    if (!early) {
      assert.deepEqual([...new Set(twoTrx.map(t => t.travadaPor))], [threadOne], `quem trava o processo 2 é a transação do processo 1: ${JSON.stringify(twoTrx)}`);
      assert.ok(r2.fim - releasedAt < 2_000, `o processo 2 terminou ${r2.fim - releasedAt}ms depois da liberação`);
    }
    assert.deepEqual(plain(await seatsOf(code2)), plainSeats(Z), "sala 2 com os assentos do processo 2");
    assert.deepEqual(plain(await seatsOf(code)), plainSeats(X), "sala 1 com os assentos do processo 1");
    results.push({ etapa: "dois processos, salas diferentes: se esperar, é só pelo 1º e termina sem erro", ok: true });
  } catch (e) {
    results.push({ etapa: "dois processos, salas diferentes: se esperar, é só pelo 1º e termina sem erro", ok: false, erro: String((e as Error)?.message ?? e).split("\n")[0] });
  } finally {
    await settleChildren(barrierDir);
  }

  try {
    // Salas VIZINHAS no índice (code3 vem logo depois de code, sem registro no meio), a 2ª
    // ainda sem assentos. No
    // MariaDB/MySQL em REPEATABLE READ o processo 2 pode esperar a trava de intervalo do
    // processo 1; o que se exige é: se esperar, é a transação do processo 1 que o trava, ele
    // termina sem erro logo depois da liberação e as duas salas ficam inteiras.
    await saveActiveOnlineGamePlayers(code, first);
    fs.writeFileSync(path.join(barrierDir, "ativa"), "delete:activeOnlineGamePlayers");
    const X: Seat[] = first.map(p => ({ ...p, team: (p.team === "A" ? "B" : "A") as "A" | "B" }));
    const one = writer(code, X, barrierDir);
    const parkedUntil = Date.now() + 30_000;
    while (!fs.existsSync(path.join(barrierDir, "parado"))) {
      if (one.exited || Date.now() > parkedUntil) throw new Error("o processo 1 não parou depois do DELETE");
      await sleep(20);
    }
    const [threadOne] = one.threads();
    const W: Seat[] = second.map(p => ({ ...p, team: (p.team === "A" ? "B" : "A") as "A" | "B" }));
    // Sala vizinha ainda sem assentos (1ª gravação de uma partida nova): os assentos dela
    // entram justo no intervalo que o DELETE do processo 1 travou.
    await conn.query("DELETE FROM `activeOnlineGamePlayers` WHERE `roomCode` = ?", [code3]);
    const two = writer(code3, W);
    await two.started;
    const early = await Promise.race([two.done, sleep(3_000).then(() => null)]);
    const twoTrx = early ? [] : await Promise.all(two.threads().map(trxOf)).then(x => x.flat());
    const releasedAt = Date.now();
    fs.writeFileSync(path.join(barrierDir, "liberar"), "1");
    const [r1, r2] = await Promise.all([one.done, two.done]);
    // Avisos do servidor (saída de erro do filho) quando o banco desfez a transação e ela foi refeita.
    const retries = ((await two.closed).out.match(/transação desfeita pelo banco \(\d+\), tentativa \d+/g) ?? []);
    console.log(JSON.stringify({ salasVizinhas: { ordemNoIndice: [code, code3], esperou: !early, refeitas: retries, transacaoDoProcesso2: twoTrx, conexaoProcesso1: threadOne, processo1: r1, processo2: { ...r2, depoisDeLiberarMs: r2.fim - releasedAt } } }));
    assert.equal(r1.ok, true, `processo 1: ${r1.erro}`);
    assert.equal(r2.ok, true, `processo 2: ${r2.erro}`);
    if (!early) {
      assert.deepEqual([...new Set(twoTrx.map(t => t.travadaPor))], [threadOne], `quem trava o processo 2 é a transação do processo 1: ${JSON.stringify(twoTrx)}`);
      assert.ok(r2.fim - releasedAt < 2_000, `o processo 2 terminou ${r2.fim - releasedAt}ms depois da liberação`);
    }
    assert.deepEqual(plain(await seatsOf(code)), plainSeats(X), "sala 1 com os assentos do processo 1");
    assert.deepEqual(plain(await seatsOf(code3)), plainSeats(W), "sala vizinha com os assentos do processo 2");
    results.push({ etapa: "dois processos, salas vizinhas no índice: se esperar, é só pelo 1º e termina sem erro", ok: true });
  } catch (e) {
    results.push({ etapa: "dois processos, salas vizinhas no índice: se esperar, é só pelo 1º e termina sem erro", ok: false, erro: String((e as Error)?.message ?? e).split("\n")[0] });
  } finally {
    await settleChildren(barrierDir);
  }

  try {
    await saveActiveOnlineGamePlayers(code, first);
    // Três regravações da mesma sala disparadas juntas, 30 vezes, NO MESMO PROCESSO (mesmo
    // pool, conexões diferentes): todas terminam, sem chave duplicada nem deadlock. Não
    // garante a sobreposição; a etapa determinística acima é que garante.
    const errors: string[] = [];
    for (let round = 0; round < 30; round++) {
      const settled = await Promise.allSettled([1, 2, 3].map(() => saveActiveOnlineGamePlayers(code, first)));
      settled.forEach(s => { if (s.status === "rejected") errors.push(String((s.reason as any)?.cause?.code ?? (s.reason as any)?.code ?? (s.reason as Error)?.message).slice(0, 80)); });
    }
    const after = await seatsOf();
    console.log(JSON.stringify({ simultaneas: { chamadas: 90, erros: errors.length, tipos: [...new Set(errors)], assentosNoFim: after.length } }));
    assert.equal(errors.length, 0, `regravações simultâneas com erro: ${errors.length} (${[...new Set(errors)].join(", ")})`);
    assert.deepEqual(after.map(r => [Number(r.userId), r.seat, r.team]), first.map(p => [p.userId, p.seat, p.team]), "depois das regravações simultâneas, os assentos gravados");
    results.push({ etapa: "regravações simultâneas da mesma sala terminam sem erro", ok: true });
  } catch (e) {
    results.push({ etapa: "regravações simultâneas da mesma sala terminam sem erro", ok: false, erro: String((e as Error)?.message ?? e).split("\n")[0] });
  }
} finally {
  await conn.query(`DROP TRIGGER IF EXISTS \`${trigger}\``);
  await conn.query(`DROP TRIGGER IF EXISTS \`tt_e2e_refazer_${run}\``);
  await conn.query(`DROP TABLE IF EXISTS \`tt_e2e_refazer_${run}\``);
  await conn.query("DELETE FROM `activeOnlineGamePlayers` WHERE `roomCode` IN (?)", [[code, code2, code3, fence]]);
  await conn.query("DELETE FROM `activeOnlineGames` WHERE `roomCode` IN (?)", [[code, code2, code3, fence]]);
  fs.rmSync(barrierDir, { recursive: true, force: true });
  if (userIds.length) await conn.query("DELETE FROM `users` WHERE `id` IN (?)", [userIds]);
  await conn.end();
}
const ok = results.every(r => r.ok);
console.log(JSON.stringify({ ok, etapas: results }, null, 2));
process.exit(ok ? 0 : 1);
