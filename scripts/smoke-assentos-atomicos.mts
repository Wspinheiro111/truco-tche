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
 *    conjunto do último, sem mistura, perda ou duplicação; numa sala diferente o 2º não espera;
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
import { checkMarker } from "./lib/banco-descartavel.mjs";
import { createActiveOnlineGame, saveActiveOnlineGamePlayers } from "../server/db";

const dbUrl = process.env.DATABASE_URL ?? "";
const problems: string[] = [];
if (process.env.TT_E2E_AUTORIZO !== "apagar-dados-de-teste") problems.push("falta TT_E2E_AUTORIZO=apagar-dados-de-teste");
let parsed: URL | null = null;
try { parsed = new URL(dbUrl); } catch { /* inválida */ }
if (!parsed || !["127.0.0.1", "localhost"].includes(parsed.hostname)) problems.push("DATABASE_URL precisa ser local");
if (!/(^|_)(teste|test|e2e|descartavel)(_|$)/i.test(parsed?.pathname.replace(/^\//, "") ?? "")) problems.push("o nome do banco precisa dizer que é de teste");
if (problems.length) { console.error("Recusado:", problems); process.exit(2); }

type Seat = { userId: number; userName: string; seat: number; team: "A" | "B" };
const self = fileURLToPath(import.meta.url);
const barrierLib = path.join(path.dirname(self), "lib", "barreira-banco.mjs");

// Processo filho: grava os assentos de uma sala e responde numa linha RESULT.
if (process.argv[2] === "gravar") {
  const [, , , room, json] = process.argv;
  console.log("INICIO " + Date.now());
  let out: { ok: boolean; erro?: string; fim: number };
  try {
    await saveActiveOnlineGamePlayers(room, JSON.parse(json) as Seat[]);
    out = { ok: true, fim: Date.now() };
  } catch (error) {
    out = { ok: false, erro: String((error as any)?.cause?.code ?? (error as any)?.code ?? (error as Error)?.message).slice(0, 120), fim: Date.now() };
  }
  console.log("RESULT " + JSON.stringify(out));
  process.exit(0);
}

const children: Array<{ done: Promise<unknown>; kill: () => void; readonly exited: boolean }> = [];
/** Abre um processo separado (pool próprio) que grava `seats` em `room`. */
function writer(room: string, seats: Seat[], barrierDir?: string) {
  const execArgv = barrierDir ? [...process.execArgv, "--import", barrierLib] : process.execArgv;
  const env = barrierDir ? { ...process.env, E2E_BARREIRA_DIR: barrierDir } : { ...process.env, E2E_BARREIRA_DIR: "" };
  const child: ChildProcess = spawn(process.execPath, [...execArgv, self, "gravar", room, JSON.stringify(seats)], { env, stdio: ["ignore", "pipe", "inherit"] });
  let buf = "";
  let exited = false;
  let startResolve!: (at: number) => void;
  const started = new Promise<number>(resolve => { startResolve = resolve; });
  child.stdout!.on("data", chunk => {
    buf += chunk;
    const m = buf.match(/^INICIO (\d+)$/m);
    if (m) startResolve(Number(m[1]));
  });
  const done = new Promise<{ ok: boolean; erro?: string; fim: number }>((resolve, reject) => {
    child.on("exit", code => {
      exited = true;
      const line = buf.split("\n").find(l => l.startsWith("RESULT "));
      if (line) resolve(JSON.parse(line.slice(7)));
      else reject(new Error(`processo saiu com ${code} sem resultado`));
    });
  });
  const handle = { started, done, get exited() { return exited; }, kill: () => child.kill() };
  children.push(handle);
  return handle;
}
/** Depois de uma etapa (mesmo com falha): solta a barreira e espera os processos saírem. */
async function settleChildren(dir: string) {
  fs.rmSync(path.join(dir, "ativa"), { force: true });
  if (fs.existsSync(path.join(dir, "parado"))) fs.writeFileSync(path.join(dir, "liberar"), "1");
  for (const c of children.splice(0)) {
    if (!c.exited) await Promise.race([c.done.catch(() => null), new Promise(r => setTimeout(r, 15_000))]);
    if (!c.exited) c.kill();
  }
  fs.rmSync(path.join(dir, "liberar"), { force: true });
}

const conn = await mysql.createConnection({ uri: dbUrl, ssl: {} });
const marker = await checkMarker(conn);
if (marker.length) { console.error("Recusado:", marker); await conn.end(); process.exit(2); }

const run = Date.now().toString(36);
const code = `S${run.slice(-5).toUpperCase()}`;
const code2 = `T${run.slice(-5).toUpperCase()}`;
const trigger = `tt_e2e_assentos_${run}`;
const userIds: number[] = [];
const results: Array<{ etapa: string; ok: boolean; erro?: string }> = [];
const seatsOf = async (room = code) => (await conn.query("SELECT `userId`, `seat`, `team` FROM `activeOnlineGamePlayers` WHERE `roomCode` = ? ORDER BY `seat`", [room]))[0] as Array<{ userId: number; seat: number; team: string }>;
const plain = (rows: Array<{ userId: number; seat: number; team: string }>) => rows.map(r => [Number(r.userId), Number(r.seat), r.team]);
const plainSeats = (seats: Seat[]) => seats.map(s => [s.userId, s.seat, s.team]);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const barrierDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-assentos-"));
/** Transações em espera de trava no banco agora. */
// Precisa do privilégio PROCESS no usuário do banco de teste (sem ele a etapa falha e diz isso).
const lockWaits = async () => {
  try {
    return Number(((await conn.query("SELECT COUNT(*) AS n FROM information_schema.INNODB_TRX WHERE trx_state = 'LOCK WAIT'"))[0] as any)[0].n);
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
  await saveActiveOnlineGamePlayers(code, first);
  const original = await seatsOf();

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
    const two = writer(code, Y);
    await two.started;
    // Espera o processo 2 entrar em espera de trava (ou terminar, que seria a falha).
    let waits = 0;
    const waitUntil = Date.now() + 10_000;
    while (!two.exited && Date.now() < waitUntil) {
      waits = await lockWaits();
      if (waits > 0) break;
      // INNODB_TRX é um cache que o servidor só refaz se ninguém o leu nos últimos 100ms.
      await sleep(250);
    }
    await sleep(1000);
    const busy = ((await conn.query("SELECT `STATE` AS estado, LEFT(`INFO`, 90) AS consulta FROM information_schema.PROCESSLIST WHERE `COMMAND` <> 'Sleep' AND `ID` <> CONNECTION_ID()"))[0] as any[]);
    const twoDoneBeforeRelease = two.exited;
    const duringTwo = plain(await seatsOf());
    const releasedAt = Date.now();
    fs.writeFileSync(path.join(barrierDir, "liberar"), "1");
    const [r1, r2] = await Promise.all([one.done, two.done]);
    const final = plain(await seatsOf());
    console.log(JSON.stringify({ deterministica: { assentosComProcesso1Parado: duringOne.length, processo2EmEsperaDeTrava: waits, conexoesOcupadas: busy, processo2TerminouAntesDeLiberar: twoDoneBeforeRelease, processo1: r1, processo2: { ...r2, depoisDeLiberarMs: r2.fim - releasedAt }, final } }));
    assert.deepEqual(duringOne, plainSeats(first), "com o processo 1 parado depois do DELETE, de fora ainda se veem os assentos antigos");
    assert.ok(waits >= 1, "o processo 2 entrou em espera de trava");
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
    // Salas diferentes: com o processo 1 parado na sala 1, o processo 2 grava a sala 2 sem esperar.
    await saveActiveOnlineGamePlayers(code, first);
    fs.writeFileSync(path.join(barrierDir, "ativa"), "delete:activeOnlineGamePlayers");
    const X: Seat[] = first.map(p => ({ ...p, team: (p.team === "A" ? "B" : "A") as "A" | "B" }));
    const one = writer(code, X, barrierDir);
    const parkedUntil = Date.now() + 30_000;
    while (!fs.existsSync(path.join(barrierDir, "parado"))) {
      if (one.exited || Date.now() > parkedUntil) throw new Error("o processo 1 não parou depois do DELETE");
      await sleep(20);
    }
    const Z: Seat[] = second.map(p => ({ ...p, team: (p.team === "A" ? "B" : "A") as "A" | "B" }));
    const two = writer(code2, Z);
    const startedAt = await two.started;
    const r2 = await Promise.race([two.done, sleep(10_000).then(() => null)]);
    const stillParked = fs.existsSync(path.join(barrierDir, "parado"));
    fs.writeFileSync(path.join(barrierDir, "liberar"), "1");
    const r1 = await one.done;
    if (!r2) two.kill();
    console.log(JSON.stringify({ salasDiferentes: { processo2: r2 && { ...r2, duracaoMs: r2.fim - startedAt }, processo1AindaParado: stillParked, processo1: r1 } }));
    assert.ok(r2, "o processo 2 (outra sala) não terminou em 10s");
    assert.equal(r2.ok, true, `processo 2: ${r2.erro}`);
    assert.equal(stillParked, true, "o processo 2 terminou com o processo 1 ainda parado");
    assert.equal(r1.ok, true, `processo 1: ${r1.erro}`);
    assert.deepEqual(plain(await seatsOf(code2)), plainSeats(Z), "sala 2 com os assentos do processo 2");
    assert.deepEqual(plain(await seatsOf(code)), plainSeats(X), "sala 1 com os assentos do processo 1");
    results.push({ etapa: "dois processos, salas diferentes: um não espera o outro", ok: true });
  } catch (e) {
    results.push({ etapa: "dois processos, salas diferentes: um não espera o outro", ok: false, erro: String((e as Error)?.message ?? e).split("\n")[0] });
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
  await conn.query("DELETE FROM `activeOnlineGamePlayers` WHERE `roomCode` IN (?, ?)", [code, code2]);
  await conn.query("DELETE FROM `activeOnlineGames` WHERE `roomCode` IN (?, ?)", [code, code2]);
  fs.rmSync(barrierDir, { recursive: true, force: true });
  if (userIds.length) await conn.query("DELETE FROM `users` WHERE `id` IN (?)", [userIds]);
  await conn.end();
}
const ok = results.every(r => r.ok);
console.log(JSON.stringify({ ok, etapas: results }, null, 2));
process.exit(ok ? 0 : 1);
