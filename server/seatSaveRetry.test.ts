import { describe, expect, it } from "vitest";
import { isRetryableTransactionError } from "./db";

describe("isRetryableTransactionError (regravação dos assentos)", () => {
  it("deadlock (1213) embrulhado pelo drizzle em cause é refeito", () => {
    expect(isRetryableTransactionError(Object.assign(new Error("Failed query"), { cause: { errno: 1213, code: "ER_LOCK_DEADLOCK" } }))).toBe(true);
  });

  it("deadlock (1213) e conflito de escrita do TiDB (9007) direto do driver são refeitos", () => {
    expect(isRetryableTransactionError({ errno: 1213 })).toBe(true);
    expect(isRetryableTransactionError({ errno: 9007 })).toBe(true);
  });

  it("espera de trava esgotada, chave duplicada, gatilho e erros sem código não são refeitos", () => {
    expect(isRetryableTransactionError({ cause: { errno: 1205 } })).toBe(false);
    expect(isRetryableTransactionError({ cause: { errno: 1062 } })).toBe(false);
    expect(isRetryableTransactionError({ cause: { errno: 1644 } })).toBe(false);
    expect(isRetryableTransactionError(new Error("Database not available"))).toBe(false);
    expect(isRetryableTransactionError(undefined)).toBe(false);
    expect(isRetryableTransactionError({ cause: { errno: "1213" } })).toBe(false);
  });
});
