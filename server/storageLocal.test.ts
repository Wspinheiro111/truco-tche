import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ENV } from "./_core/env";
import { localStorageFilePath, localStoragePut } from "./storageLocal";
import { storageGet, storagePut } from "./storage";

let dir = "";
const previous = ENV.storageDir;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "truco-storage-"));
  ENV.storageDir = dir;
});
afterAll(async () => {
  ENV.storageDir = previous;
  await fs.rm(dir, { recursive: true, force: true });
});

describe("armazenamento local (VPS)", () => {
  it("grava e devolve o endereço protegido /manus-storage/", async () => {
    const out = await storagePut("certificates/tournament-7-champion.pdf", Buffer.from("pdf"), "application/pdf");
    expect(out).toEqual({ key: "certificates/tournament-7-champion.pdf", url: "/manus-storage/certificates/tournament-7-champion.pdf" });
    expect(await fs.readFile(path.join(dir, "certificates/tournament-7-champion.pdf"), "utf8")).toBe("pdf");
    expect((await storageGet("/sponsors/abc123.png")).url).toBe("/manus-storage/sponsors/abc123.png");
  });
  it("recusa chaves que saem da pasta", async () => {
    for (const key of ["../fora.txt", "a/../../fora.txt", "/etc/passwd", "a//b", ""]) {
      expect(localStorageFilePath(key)).toBeNull();
    }
    await expect(localStoragePut("../fora.txt", "x")).rejects.toThrow();
  });
});
