/** P1-005: regra de quem vê uma partida de fora (sem banco; o teste com MySQL e sockets está em espectadorSalaPrivada.mysql.test.ts). */
import { describe, expect, it } from "vitest";
import { canWatchRoom } from "./socketServer";

const privateRoom = { isPrivate: true, hostUserId: 1, guestUserId: 2 as number | null, privateInviteeId: 2 as number | null };

describe("P1-005: canWatchRoom", () => {
  it("sala pública: qualquer um, até sem login", () => {
    expect(canWatchRoom({ ...privateRoom, isPrivate: false }, undefined)).toBe(true);
    expect(canWatchRoom({ ...privateRoom, isPrivate: false }, 99)).toBe(true);
  });
  it("sala particular: anfitrião, convidado e quem ocupa o lugar", () => {
    expect(canWatchRoom(privateRoom, 1)).toBe(true);
    expect(canWatchRoom(privateRoom, 2)).toBe(true);
    expect(canWatchRoom({ ...privateRoom, privateInviteeId: null, guestUserId: 5 }, 5)).toBe(true);
  });
  it("sala particular: estranho e sem login, não", () => {
    expect(canWatchRoom(privateRoom, 3)).toBe(false);
    expect(canWatchRoom(privateRoom, undefined)).toBe(false);
    expect(canWatchRoom(privateRoom, null)).toBe(false);
    expect(canWatchRoom({ ...privateRoom, privateInviteeId: null, guestUserId: null }, 0)).toBe(false);
  });
});
