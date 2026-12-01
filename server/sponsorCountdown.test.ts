import { beforeEach, describe, expect, it, vi } from "vitest";

const listActiveSponsors = vi.fn();
vi.mock("./db", () => ({ listActiveSponsors: () => listActiveSponsors() }));

import { guardSocketHandlers } from "./socketGuard";
import {
  BEFORE_RELEASE_MESSAGE,
  GAME_ACTION_EVENTS,
  SPONSOR_COUNTDOWN_MS,
  gateUntilRelease,
  holdUntil,
  isBeforeRelease,
  persistReleaseRestamp,
  pickOpeningSponsor,
  registerTimeSync,
  releaseInfo,
  resetSponsorCountdownCache,
  restampAfterPersist,
} from "./sponsorCountdown";

/** Socket de mentira: guarda os handlers e deixa disparar eventos como o cliente. */
function fakeSocket() {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const emitted: Array<[string, unknown]> = [];
  const socket = {
    on(event: string, handler: (...args: any[]) => unknown) {
      handlers.set(event, handler);
      return socket;
    },
    emit(event: string, payload: unknown) {
      emitted.push([event, payload]);
      return true;
    },
  };
  const fire = (event: string, ...args: unknown[]) =>
    new Promise<unknown>(resolve => {
      handlers.get(event)!(...args, resolve);
      setTimeout(() => resolve("sem resposta"), 20);
    });
  return { socket, fire, emitted };
}

const sponsor = { id: 7, name: "Erva-Mate Pampa", mediaUrl: "https://cdn/a.png", mediaType: "image" as const, linkUrl: null, plan: "ouro" as const };

describe("liberação da partida patrocinada (servidor)", () => {
  beforeEach(() => {
    resetSponsorCountdownCache();
    listActiveSponsors.mockReset();
  });

  it("marca a liberação no estado e empurra o relógio da primeira vez", () => {
    const state = { turnStartedAt: 1_000, phase: "playing" };
    const held = holdUntil(state, { releaseAt: 6_000, sponsor });
    expect(held).toMatchObject({ turnStartedAt: 6_000, sponsorReleaseAt: 6_000, sponsorId: 7, phase: "playing" });
    // A peça escolhida fica na partida, só com os campos públicos.
    expect(held.sponsorAd).toEqual(sponsor);
    const leaky = holdUntil(state, { releaseAt: 6_000, sponsor: { ...sponsor, notes: "x", document: "1" } as never });
    expect(Object.keys(leaky.sponsorAd!).sort()).toEqual(["id", "linkUrl", "mediaType", "mediaUrl", "name", "plan"]);
    expect(holdUntil(state, null)).toBe(state);
    expect(isBeforeRelease(held, 5_999)).toBe(true);
    expect(isBeforeRelease(held, 6_000)).toBe(false);
    expect(isBeforeRelease(state, 0)).toBe(false);
  });

  it("recusa toda jogada antes da liberação, em 1x1 e duplas, e libera depois", async () => {
    let now = 1_000;
    const state = holdUntil({ turnStartedAt: 1_000 }, { releaseAt: 6_000, sponsor });
    const { socket, fire } = fakeSocket();
    guardSocketHandlers(socket as never);
    gateUntilRelease(socket, () => state, () => now);
    const ran: string[] = [];
    for (const event of GAME_ACTION_EVENTS) socket.on(event, async (_data: unknown, cb: (v: unknown) => void) => { ran.push(event); cb({ ok: true }); });
    socket.on("leave_match", async (_data: unknown, cb: (v: unknown) => void) => { ran.push("leave_match"); cb({ ok: true }); });
    socket.on("chat_msg", async (_data: unknown, cb: (v: unknown) => void) => { ran.push("chat_msg"); cb({ ok: true }); });

    for (const event of GAME_ACTION_EVENTS) {
      const data = event.includes("card") ? { cardId: "1-espadas" } : event === "team_action" ? { type: "call_truco" } : { action: "envido" };
      expect(await fire(event, data)).toEqual({ error: BEFORE_RELEASE_MESSAGE, code: "match_not_started" });
    }
    expect(ran).toEqual([]);
    // Sair e conversar continuam livres durante a contagem.
    expect(await fire("leave_match", {})).toEqual({ ok: true });
    expect(await fire("chat_msg", { msg: "bah" })).toEqual({ ok: true });

    now = 6_000;
    expect(await fire("play_card", { cardId: "1-espadas" })).toEqual({ ok: true });
    expect(await fire("team_action", { type: "call_truco" })).toEqual({ ok: true });
    expect(ran).toEqual(["leave_match", "chat_msg", "play_card", "team_action"]);
  });

  it("game_started e game_state levam a hora de liberação só durante a contagem", () => {
    const state = holdUntil({ turnStartedAt: 1_000 }, { releaseAt: 6_000, sponsor });
    expect(releaseInfo(state, 2_000)).toEqual({ sponsorReleaseAt: 6_000, sponsorId: 7, sponsor, serverNow: 2_000 });
    expect(releaseInfo(state, 6_000)).toEqual({ serverNow: 6_000 });
  });

  it("sem patrocinador valendo, nada de contagem nem espera", async () => {
    listActiveSponsors.mockResolvedValue([{ ...sponsor, startDate: "2099-01-01", endDate: null }]);
    expect(await pickOpeningSponsor(() => Date.parse("2026-12-01T15:00:00Z"))).toBeNull();
    resetSponsorCountdownCache();
    listActiveSponsors.mockRejectedValue(new Error("Database not available"));
    expect(await pickOpeningSponsor()).toBeNull();
  });

  it("escolhe quem aparece no servidor, com peso 3/2/1 e sem vantagem para o primeiro da lista", async () => {
    listActiveSponsors.mockResolvedValue([
      { id: 3, name: "C", mediaUrl: "https://cdn/c.png", plan: "bronze", startDate: null, endDate: null },
      { id: 2, name: "B", mediaUrl: "https://cdn/b.png", plan: "prata", startDate: null, endDate: null },
      { id: 1, name: "A", mediaUrl: "https://cdn/a.png", plan: "ouro", startDate: null, endDate: null },
    ]);
    const now = Date.parse("2026-12-01T15:00:00Z");
    const picks: number[] = [];
    for (let i = 0; i < 600; i++) {
      const opening = await pickOpeningSponsor(() => now);
      expect(opening!.releaseAt).toBe(now + SPONSOR_COUNTDOWN_MS);
      expect(Object.keys(opening!.sponsor).sort()).toEqual(["id", "linkUrl", "mediaType", "mediaUrl", "name", "plan"]);
      picks.push(opening!.sponsor.id);
    }
    const count = (id: number) => picks.filter(p => p === id).length;
    expect([count(1), count(2), count(3)]).toEqual([300, 200, 100]);
    // Em toda janela deslizante de 6 partidas seguidas (não só blocos): 3 ouro, 2 prata, 1 bronze.
    for (let i = 0; i + 6 <= 600; i++) {
      const w = picks.slice(i, i + 6);
      expect([w.filter(p => p === 1).length, w.filter(p => p === 2).length, w.filter(p => p === 3).length]).toEqual([3, 2, 1]);
    }
  });

  it("campanha que termina hoje no horário de Brasília ainda vale à noite (UTC já virou o dia)", async () => {
    listActiveSponsors.mockResolvedValue([{ ...sponsor, startDate: null, endDate: "2026-12-01" }]);
    // 01/12 às 22h em Brasília = 02/12 01h em UTC.
    expect(await pickOpeningSponsor(() => Date.parse("2026-12-02T01:00:00Z"))).not.toBeNull();
  });

  it("marca a liberação depois da consulta ao banco: consulta lenta não come os 5s", async () => {
    let now = 10_000;
    listActiveSponsors.mockImplementation(async () => {
      now += 1_800; // banco demorou 1,8s
      return [{ ...sponsor, startDate: null, endDate: null }];
    });
    const opening = await pickOpeningSponsor(() => now);
    expect(opening!.releaseAt).toBe(11_800 + SPONSOR_COUNTDOWN_MS);
  });

  it("gravação lenta empurra a liberação para frente, nunca para trás", () => {
    const held = holdUntil({ turnStartedAt: 1_000 }, { releaseAt: 6_000, sponsor });
    // Gravou em 50ms: nada muda.
    expect(restampAfterPersist(held, 1_050)).toBe(held);
    // Gravou em 1,2s: sobrariam 3,8s; passa a liberar 5s depois de agora, e a vez também.
    expect(restampAfterPersist(held, 2_200)).toMatchObject({ sponsorReleaseAt: 7_200, turnStartedAt: 7_200, sponsorAd: sponsor });
    // Sem patrocinador, nada.
    const plain = { turnStartedAt: 1_000 };
    expect(restampAfterPersist(plain, 9_000)).toBe(plain);
  });

  describe("liberação empurrada é gravada antes do anúncio (memória = banco)", () => {
    type St = { turnStartedAt: number; sponsorReleaseAt?: number; sponsorId?: number };
    const held = () => holdUntil({ turnStartedAt: 1_000 }, { releaseAt: 6_000, sponsor }) as St;
    /** Banco de mentira com versão, como updateActiveOnlineGame. */
    function fakeStore(initial: St, opts: { failUpdate?: boolean; failLatest?: boolean; bumpBefore?: St } = {}) {
      const db = { state: JSON.parse(JSON.stringify(initial)) as St, version: 1, writes: 0 };
      const store = {
        update: vi.fn(async (_code: string, expected: number, state: St) => {
          db.writes++;
          if (opts.failUpdate) throw new Error("banco caiu");
          if (opts.bumpBefore) { db.state = opts.bumpBefore; db.version = 2; }
          if (db.version !== expected) return false;
          db.state = JSON.parse(JSON.stringify(state)); db.version++;
          return true;
        }),
        latest: vi.fn(async () => {
          if (opts.failLatest) throw new Error("leitura falhou");
          return { state: db.state, version: db.version };
        }),
      };
      return { db, store };
    }

    it("gravação rápida: não regrava nada", async () => {
      const room = { code: "R1", state: held(), snapshotVersion: 1 };
      const { db, store } = fakeStore(room.state);
      expect(await persistReleaseRestamp(room, store, 1_050)).toBe("unchanged");
      expect(db.writes).toBe(0);
      expect(room.state).toEqual(db.state);
    });

    it("gravação lenta: grava a liberação nova (uma vez só) e a memória fica igual ao banco", async () => {
      const room = { code: "R1", state: held(), snapshotVersion: 1 };
      const { db, store } = fakeStore(room.state);
      expect(await persistReleaseRestamp(room, store, 2_200)).toBe("saved");
      expect(db.writes).toBe(1);
      expect(db.state).toMatchObject({ sponsorReleaseAt: 7_200, turnStartedAt: 7_200 });
      expect(room.state).toEqual(db.state);
      expect(room.snapshotVersion).toBe(db.version);
    });

    it("outra gravação passou na frente: adota o banco, sem nova tentativa", async () => {
      const other = { ...held(), sponsorReleaseAt: 6_000 };
      const room = { code: "R1", state: held(), snapshotVersion: 1 };
      const { db, store } = fakeStore(room.state, { bumpBefore: other });
      expect(await persistReleaseRestamp(room, store, 2_200)).toBe("adopted");
      expect(db.writes).toBe(1);
      expect(room.state).toEqual(db.state);
      expect(room.snapshotVersion).toBe(2);
    });

    it("falha ao gravar ou ao reler: zera a sala e o erro sobe (nada é anunciado)", async () => {
      for (const opts of [{ failUpdate: true }, { failLatest: true, bumpBefore: held() }]) {
        const room = { code: "R1", state: held() as St | null, snapshotVersion: 1 as number | null };
        const { store } = fakeStore(room.state!, opts);
        await expect(persistReleaseRestamp(room as { code: string; state: St | null; snapshotVersion: number | null }, store, 2_200)).rejects.toThrow();
        expect(room.state).toBeNull();
        expect(room.snapshotVersion).toBeNull();
      }
    });
  });

  it("responde a hora do servidor para o navegador acertar o relógio", () => {
    const { socket, fire } = fakeSocket();
    registerTimeSync(socket);
    return fire("time_sync", {}).then(r => expect(Math.abs((r as { serverNow: number }).serverNow - Date.now())).toBeLessThan(1000));
  });
});
