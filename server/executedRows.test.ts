import { describe, expect, it } from "vitest";
import { executedRows } from "./db";

describe("executedRows", () => {
  it("entrega as linhas quando o driver devolve [linhas, campos] (mysql2)", () => {
    const rows = [{ id: 1, name: "Peão" }, { id: 2, name: "Prenda" }];
    const fields = [{ name: "id" }, { name: "name" }];
    expect(executedRows([rows, fields])).toEqual(rows);
  });

  it("não confunde uma consulta sem resultado com duas linhas", () => {
    expect(executedRows([[], [{ name: "id" }]])).toEqual([]);
  });

  it("aceita drivers que devolvem as linhas direto ou em .rows", () => {
    const rows = [{ id: 1 }];
    expect(executedRows(rows)).toEqual(rows);
    expect(executedRows({ rows })).toEqual(rows);
    expect(executedRows(undefined)).toEqual([]);
  });
});
