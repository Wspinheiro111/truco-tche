// node --test scripts/lib/banco-descartavel.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { AUTH_VALUE, MARKER_TEXT, checkMarker, checkSameDatabase, checkTargets } from "./banco-descartavel.mjs";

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

test("servidor e banco precisam ser o mesmo", async () => {
  assert.deepEqual(await checkSameDatabase(fakeConn([{ id: 1 }]), "x@e2e.test"), []);
  assert.equal((await checkSameDatabase(fakeConn([]), "x@e2e.test")).length, 1);
});
