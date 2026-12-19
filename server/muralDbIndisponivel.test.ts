// Mural de recados, camada de banco: sem conexão com o banco é FALHA, nunca "lista vazia" (P2-086-R2-01).
// Dentro do vitest getDb() devolve null (proteção do banco gerenciado), que é exatamente o caso "sem conexão".
import { describe, expect, it } from "vitest";
import * as db from "./db";

describe("mural: sem conexão com o banco as funções lançam em vez de devolver vazio", () => {
  it("getDb() está sem conexão neste ambiente (premissa do teste)", async () => {
    expect(await db.getDb()).toBeNull();
  });

  it("listAllMuralNotices, listPublicMuralNotices, createMuralNotice, updateMuralNoticeAtomic e deleteMuralNotice rejeitam", async () => {
    await expect(db.listAllMuralNotices()).rejects.toThrow(/Database not available/);
    await expect(db.listPublicMuralNotices("2027-01-10", 5)).rejects.toThrow(/Database not available/);
    await expect(db.createMuralNotice({ title: "t", body: "b", active: true })).rejects.toThrow(/Database not available/);
    await expect(db.updateMuralNoticeAtomic(1, () => ({}))).rejects.toThrow(/Database not available/);
    await expect(db.deleteMuralNotice(1)).rejects.toThrow(/Database not available/);
  });
});
