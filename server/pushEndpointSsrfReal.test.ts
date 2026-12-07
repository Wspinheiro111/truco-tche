/**
 * P1-003, prova com o web-push de verdade (sem dublê): uma inscrição gravada com endpoint num endereço
 * interno faz o servidor mandar um POST para lá? Um servidor HTTP local (127.0.0.1) faz o papel do destino
 * interno e conta as conexões que recebe. Na main 9a209da a conexão chega (o web-push abre TLS no host e na
 * porta do endpoint, mesmo quando a URL diz http://); com a correção, nenhuma conexão.
 */
import { createServer, type Server } from "node:net";
import type { AddressInfo } from "node:net";
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import webpush from "web-push";

const dbMocks = vi.hoisted(() => ({
  listTournamentPushTargets: vi.fn(),
  claimTournamentPushDelivery: vi.fn(async () => true),
  createUserNotification: vi.fn(),
  removePushSubscriptionById: vi.fn(),
  isScheduledJobTask: vi.fn(),
}));
vi.mock("./db", () => dbMocks);

import { sendTournamentReminders } from "./tournamentReminders";

describe("P1-003: o servidor não abre conexão com um endereço interno cadastrado como endpoint", () => {
  let internal: Server;
  const hits: string[] = [];
  let url = "";

  beforeAll(async () => {
    // O web-push sempre abre TLS (https.request) no host e na porta do endpoint, mesmo com "http://". Um servidor
    // TCP cru conta as conexões que chegam: cada uma é o servidor do jogo alcançando o destino interno.
    internal = createServer(socket => { hits.push(`conexão de ${socket.remoteAddress}`); socket.destroy(); });
    await new Promise<void>(resolve => internal.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(internal.address() as AddressInfo).port}/interno/segredo`;
    const vapid = webpush.generateVAPIDKeys();
    process.env.VAPID_PUBLIC_KEY = vapid.publicKey;
    process.env.VAPID_PRIVATE_KEY = vapid.privateKey;
    process.env.VAPID_SUBJECT = "mailto:teste@example.test";
  });
  afterAll(() => new Promise<void>(resolve => internal.close(() => resolve())));

  it("inscrição gravada apontando para 127.0.0.1: nenhuma conexão chega ao destino interno", async () => {
    const client = webpush.generateVAPIDKeys(); // um par P-256 válido, como o de um navegador
    vi.spyOn(console, "warn").mockImplementation(() => {});
    dbMocks.listTournamentPushTargets.mockResolvedValue([{
      tournamentId: 1, tournamentName: "Taça", scheduledStartAt: new Date("2026-08-17T13:00:00.000Z"),
      userId: 7, subscriptionId: 3, endpoint: url,
      p256dh: client.publicKey, auth: crypto.randomBytes(16).toString("base64url"),
    }]);
    await sendTournamentReminders(new Date("2026-08-17T12:00:00.000Z"));
    expect(hits).toEqual([]);
  });
});
