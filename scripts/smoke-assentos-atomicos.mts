/**
 * Regravação dos assentos das equipes (saveActiveOnlineGamePlayers) contra um MySQL/MariaDB
 * real e descartável, chamando a função de verdade.
 *
 *   TT_E2E_AUTORIZO=apagar-dados-de-teste DATABASE_URL=mysql://...127.0.0.1.../truco_teste \
 *     npx tsx scripts/smoke-assentos-atomicos.mts
 *
 * Confere que, se o INSERT dos assentos novos falhar, os assentos antigos continuam lá
 * (antes, o DELETE já tinha valido e a sala ficava sem assentos), e que regravações
 * simultâneas da mesma sala (duas instâncias) terminam sem erro. O meio da regravação
 * com leitores de fora é coberto em scripts/smoke-patrocinio-online.mjs (seção 4h).
 * Só apaga o que criou.
 */
import assert from "node:assert/strict";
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

const conn = await mysql.createConnection({ uri: dbUrl, ssl: {} });
const marker = await checkMarker(conn);
if (marker.length) { console.error("Recusado:", marker); await conn.end(); process.exit(2); }

const run = Date.now().toString(36);
const code = `S${run.slice(-5).toUpperCase()}`;
const trigger = `tt_e2e_assentos_${run}`;
const userIds: number[] = [];
const results: Array<{ etapa: string; ok: boolean; erro?: string }> = [];
const seatsOf = async () => (await conn.query("SELECT `userId`, `seat`, `team` FROM `activeOnlineGamePlayers` WHERE `roomCode` = ? ORDER BY `seat`", [code]))[0] as Array<{ userId: number; seat: number; team: string }>;

try {
  for (let i = 1; i <= 4; i++) {
    const [res] = await conn.query("INSERT INTO `users` (`openId`, `name`, `email`, `loginMethod`) VALUES (?, ?, ?, 'local')",
      [`local:assentos-${run}-${i}@e2e.invalid`, `Assentos ${run} ${i}`, `assentos-${run}-${i}@e2e.invalid`]) as any;
    userIds.push(res.insertId);
  }
  const names = userIds.map((_, i) => `Assentos ${run} ${i + 1}`);
  await createActiveOnlineGame({
    roomCode: code, player1Id: userIds[0], player1Name: names[0], player2Id: userIds[1], player2Name: names[1],
    stateJson: "{}", version: 1, status: "active", turnDeadline: null, lastEventId: "e2e_assentos",
  } as any);
  const first = userIds.map((userId, i) => ({ userId, userName: names[i], seat: i + 1, team: (i % 2 === 0 ? "A" : "B") as "A" | "B" }));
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
    // Duas ou três regravações da mesma sala ao mesmo tempo (instâncias diferentes): todas
    // terminam, sem erro de chave duplicada nem deadlock, e a sala fica com os assentos.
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
  await conn.query("DELETE FROM `activeOnlineGamePlayers` WHERE `roomCode` = ?", [code]);
  await conn.query("DELETE FROM `activeOnlineGames` WHERE `roomCode` = ?", [code]);
  if (userIds.length) await conn.query("DELETE FROM `users` WHERE `id` IN (?)", [userIds]);
  await conn.end();
}
const ok = results.every(r => r.ok);
console.log(JSON.stringify({ ok, etapas: results }, null, 2));
process.exit(ok ? 0 : 1);
