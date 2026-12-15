import { describe, expect, it } from "vitest";
import { resolveDatabaseConnection } from "./dbSsl";

const u = (s: string) => new URL(s);

describe("resolveDatabaseConnection", () => {
  it("sem DATABASE_SSL mantém TLS e as credenciais como estão (Manus)", () => {
    expect(resolveDatabaseConnection(u("mysql://a:b%2540c@gateway.tidbcloud.com:4000/x"), {})).toEqual({ ssl: {}, user: "a", password: "b%2540c" });
    expect(resolveDatabaseConnection(u("mysql://a:b@127.0.0.1:3306/x"), { DATABASE_SSL: "on" }).ssl).toEqual({});
  });
  it("off em loopback desliga o TLS e decodifica a senha", () => {
    for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
      const r = resolveDatabaseConnection(u(`mysql://truco:p%40ss%2Fw%3Ard@${host}:38502/truco`), { DATABASE_SSL: "off" });
      expect(r).toEqual({ ssl: undefined, user: "truco", password: "p@ss/w:rd" });
    }
  });
  it("off com destino remoto é recusado", () => {
    for (const host of ["db.exemplo.com", "10.0.0.5", "127.0.0.1.evil.com", "0.0.0.0"]) {
      expect(() => resolveDatabaseConnection(u(`mysql://a:b@${host}:3306/x`), { DATABASE_SSL: "off" })).toThrow(/loopback/);
    }
  });
});
