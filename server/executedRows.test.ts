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

  it("mysql2 com uma única linha devolve essa linha", () => {
    expect(executedRows([[{ id: 7 }], [{ name: "id" }]])).toEqual([{ id: 7 }]);
  });

  it("aceita drivers que devolvem as linhas direto ou em .rows", () => {
    const rows = [{ id: 1 }];
    expect(executedRows(rows)).toEqual(rows);
    expect(executedRows({ rows })).toEqual(rows);
    expect(executedRows({ rows: [] })).toEqual([]);
    expect(executedRows([])).toEqual([]);
  });

  it("formatos inesperados viram lista vazia, sem lançar erro", () => {
    expect(executedRows(undefined)).toEqual([]);
    expect(executedRows(null)).toEqual([]);
    expect(executedRows(42)).toEqual([]);
    expect(executedRows("linhas")).toEqual([]);
    expect(executedRows({})).toEqual([]);
    expect(executedRows({ rows: "x" })).toEqual([]);
    // ResultSetHeader de um comando que não é SELECT
    expect(executedRows({ affectedRows: 1, insertId: 3 })).toEqual([]);
  });

  it("descarta itens que não são objetos de linha", () => {
    expect(executedRows([null, { id: 1 }, 5, "x", [1, 2]])).toEqual([{ id: 1 }]);
    expect(executedRows([[null, { id: 2 }], []])).toEqual([{ id: 2 }]);
  });

  it("um array de 3 posições não é lido como [linhas, campos]", () => {
    // Só o par de 2 posições do mysql2 é desembrulhado; listas soltas de arrays
    // não são linhas válidas e são descartadas.
    expect(executedRows([[{ id: 1 }], [], []])).toEqual([]);
  });
});
