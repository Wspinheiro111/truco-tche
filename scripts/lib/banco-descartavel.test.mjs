// node --test scripts/lib/banco-descartavel.test.mjs
import bcrypt from "bcryptjs";
import test from "node:test";
import assert from "node:assert/strict";
import { AUTH_VALUE, MARKER_TEXT, NOT_SAME_DATABASE, checkMarker, checkTargets, probeSameDatabase } from "./banco-descartavel.mjs";

const ok = { baseUrl: "http://127.0.0.1:3130", dbUrl: "mysql://tt:tt@127.0.0.1:33306/truco_teste", auth: AUTH_VALUE };

test("ambiente local, banco de teste e autorização: pode", () => {
  assert.deepEqual(checkTargets(ok), []);
});

test("recusa sem autorização, servidor fora, banco fora ou nome de banco sem marca de teste", () => {
  assert.equal(checkTargets({ ...ok, auth: undefined }).length, 1);
  assert.equal(checkTargets({ ...ok, auth: "sim" }).length, 1);
  assert.equal(checkTargets({ ...ok, baseUrl: "https://novotrucotche.manus.space" }).length, 1);
  assert.equal(checkTargets({ ...ok, baseUrl: "http://10.0.0.5:3000" }).length, 1);
  assert.equal(checkTargets({ ...ok, dbUrl: "mysql://u:p@gateway01.tidbcloud.com:4000/truco" }).length, 2);
  assert.equal(checkTargets({ ...ok, dbUrl: "mysql://tt:tt@127.0.0.1:4000/truco" }).length, 1, "túnel local para banco 'truco'");
  assert.equal(checkTargets({ ...ok, dbUrl: "mysql://tt:tt@127.0.0.1:33306/contestado" }).length, 1, "'test' no meio de palavra não vale");
  assert.equal(checkTargets({ baseUrl: "", dbUrl: "", auth: "" }).length, 4);
});

const fakeConn = rows => ({ query: async () => (rows instanceof Error ? Promise.reject(rows) : [rows]) });

test("tabela-marca: precisa existir com o texto exato", async () => {
  assert.deepEqual(await checkMarker(fakeConn([{ texto: MARKER_TEXT }])), []);
  assert.equal((await checkMarker(fakeConn([{ texto: "outro" }]))).length, 1);
  assert.equal((await checkMarker(fakeConn([]))).length, 1);
  assert.equal((await checkMarker(fakeConn(new Error("no such table")))).length, 1);
});

test("sonda: grava só no banco conferido e o servidor só faz login (nenhuma gravação antes)", async () => {
  for (const [serverFinds, expected] of [[true, []], [false, [NOT_SAME_DATABASE]]]) {
    const inserts = [];
    const conn = { query: async (sql, values) => { inserts.push({ sql, values }); return [{ insertId: 77 }]; } };
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return { json: async () => (serverFinds ? { result: { data: { json: { user: { id: 77 } } } } } : { error: { json: { message: "E-mail, senha ou PIN incorretos." } } }) };
    };
    const r = await probeSameDatabase(conn, { baseUrl: "http://127.0.0.1:3130", runId: 1, runDomain: "e2e-1.test", fetchImpl });
    assert.deepEqual(r.problems, expected);
    assert.equal(r.userId, 77);
    assert.equal(inserts.length, 1);
    assert.match(inserts[0].sql, /^INSERT INTO `users`/);
    assert.equal(inserts[0].values[2], "sonda-banco@e2e-1.test");
    // O servidor só recebe o login da sonda (sem cadastro, sem nenhuma outra chamada).
    assert.deepEqual(calls.map(c => c.url), ["http://127.0.0.1:3130/api/trpc/localAuth.login"]);
    assert.equal(calls[0].body.json.email, "sonda-banco@e2e-1.test");
    // O login leva `password` (nunca `pin`) e uma senha que não é um número de 6 dígitos, que
    // o servidor trataria como o PIN antigo; o hash gravado confere com ela.
    assert.deepEqual(Object.keys(calls[0].body.json).sort(), ["email", "password"]);
    const password = calls[0].body.json.password;
    assert.ok(password.length >= 8 && !/^\d{6}$/.test(password), `senha inadequada: ${password}`);
    assert.ok(await bcrypt.compare(password, inserts[0].values[3]), "o hash gravado é o da senha enviada");
  }
});

test("sonda da segunda instância: e-mail próprio e login só nela", async () => {
  const inserts = [];
  const conn = { query: async (sql, values) => { inserts.push({ sql, values }); return [{ insertId: 78 }]; } };
  const calls = [];
  const fetchImpl = async url => { calls.push(url); return { json: async () => ({ error: { json: { message: "E-mail, senha ou PIN incorretos." } } }) }; };
  const r = await probeSameDatabase(conn, { baseUrl: "http://127.0.0.1:3131", runId: 1, runDomain: "e2e-1.test", label: "-2", fetchImpl });
  assert.deepEqual(r.problems, [NOT_SAME_DATABASE], "servidor em outro banco: recusa");
  assert.equal(inserts[0].values[2], "sonda-banco-2@e2e-1.test");
  assert.deepEqual(calls, ["http://127.0.0.1:3131/api/trpc/localAuth.login"]);
});
