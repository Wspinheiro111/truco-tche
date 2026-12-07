/**
 * P1-003 (auditoria geral de 2026-12-07, main 9a209da): o cadastro de notificação aceitava qualquer URL
 * (`z.string().url()`) como endpoint, e o lembrete de campeonato faz o servidor mandar um POST para esse
 * endereço. Um jogador logado podia apontar o servidor para destinos internos (metadados da nuvem,
 * localhost, rede privada) ou para qualquer site.
 *
 * Agora o endpoint precisa ser https, sem usuário/senha nem porta diferente de 443, num serviço de Web Push
 * conhecido (Google FCM, Mozilla, Apple, Microsoft WNS). A mesma regra vale na hora do envio, para as
 * inscrições que já estavam gravadas antes.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({
  listTournamentPushTargets: vi.fn(),
  claimTournamentPushDelivery: vi.fn(),
  createUserNotification: vi.fn(),
  removePushSubscriptionById: vi.fn(),
  isScheduledJobTask: vi.fn(),
  upsertPushSubscription: vi.fn(),
  listPushSubscriptionsForUser: vi.fn(),
  removePushSubscription: vi.fn(),
}));
const webPushMocks = vi.hoisted(() => ({ setVapidDetails: vi.fn(), sendNotification: vi.fn() }));
vi.mock("./db", () => dbMocks);
vi.mock("web-push", () => ({ default: webPushMocks }));

import { pushRouter, pushSubscriptionSchema } from "./pushRouter";
import { sendTournamentReminders } from "./tournamentReminders";

const keys = { p256dh: "BK8qL4qA0c9gPjM-random-public-key-value-1234567890", auth: "web-push-authentication-secret-12345" };

const HOSTILE = [
  "http://169.254.169.254/latest/meta-data/iam/security-credentials/",
  "https://169.254.169.254/latest/meta-data/",
  "http://metadata.google.internal/computeMetadata/v1/",
  "https://127.0.0.1/admin",
  "https://localhost:3000/api/trpc/admin.listUsers",
  "https://10.0.0.5/",
  "https://[::1]/",
  "https://evil.example.com/collect",
  "https://fcm.googleapis.com.evil.example/fcm/send/abc",
  "https://user:pass@fcm.googleapis.com/fcm/send/abc",
  "https://fcm.googleapis.com:8443/fcm/send/abc",
  "http://fcm.googleapis.com/fcm/send/abc",
  "ftp://fcm.googleapis.com/fcm/send/abc",
];

const REAL = [
  "https://fcm.googleapis.com/fcm/send/dGVzdA:APA91bH-abc",
  "https://updates.push.services.mozilla.com/wpush/v2/gAAAAABk-abc",
  "https://web.push.apple.com/QGxP2y-abc",
  "https://wns2-par02p.notify.windows.com/w/?token=BQYAAA-abc",
  "https://FCM.googleapis.com/fcm/send/upper-case-host",
];

describe("P1-003: endpoint de Web Push só em serviços de push conhecidos", () => {
  for (const endpoint of HOSTILE) {
    it(`o cadastro recusa ${endpoint}`, () => {
      expect(pushSubscriptionSchema.safeParse({ endpoint, ...keys }).success).toBe(false);
    });
  }
  for (const endpoint of REAL) {
    it(`o cadastro aceita ${endpoint}`, () => {
      expect(pushSubscriptionSchema.safeParse({ endpoint, ...keys }).success).toBe(true);
    });
  }

  it("a chamada push.subscribe recusa o endereço interno e não grava nada", async () => {
    const caller = pushRouter.createCaller({ user: { id: 5 } } as never);
    await expect(caller.subscribe({ endpoint: "http://169.254.169.254/latest/meta-data/", ...keys })).rejects.toThrow();
    expect(dbMocks.upsertPushSubscription).not.toHaveBeenCalled();
  });

  describe("no envio, inscrições antigas com endereço fora da regra não recebem POST", () => {
    beforeEach(() => {
      process.env.VAPID_PUBLIC_KEY = "public-key-for-test";
      process.env.VAPID_PRIVATE_KEY = "private-key-for-test";
      process.env.VAPID_SUBJECT = "https://example.test";
      vi.clearAllMocks();
      dbMocks.claimTournamentPushDelivery.mockResolvedValue(true);
      webPushMocks.sendNotification.mockResolvedValue({});
      vi.spyOn(console, "warn").mockImplementation(() => {});
    });

    it("pula o endereço interno e manda só para o serviço de push", async () => {
      const base = { tournamentId: 9, tournamentName: "Taça", scheduledStartAt: new Date("2026-08-17T13:00:00.000Z"), userId: 7, ...keys };
      dbMocks.listTournamentPushTargets.mockResolvedValue([
        { ...base, subscriptionId: 1, endpoint: "http://169.254.169.254/latest/meta-data/" },
        { ...base, subscriptionId: 2, endpoint: "https://fcm.googleapis.com/fcm/send/ok" },
      ]);
      const result = await sendTournamentReminders(new Date("2026-08-17T12:00:00.000Z"));
      expect(webPushMocks.sendNotification).toHaveBeenCalledTimes(1);
      expect(webPushMocks.sendNotification.mock.calls[0][0].endpoint).toBe("https://fcm.googleapis.com/fcm/send/ok");
      // A inscrição fora da regra nem é reservada: nada de entrega gravada para ela.
      expect(dbMocks.claimTournamentPushDelivery).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ sent: 1 });
    });
  });
});

describe("rodada 2 (P3-037-01): inscrição antiga inválida fica em quarentena, sem repetir o aviso", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    process.env.VAPID_PUBLIC_KEY = "BPublicKey-for-tests-1234567890-abcdefghijklmnopqrstuvwxyz";
    process.env.VAPID_PRIVATE_KEY = "private-key-for-tests";
    process.env.VAPID_SUBJECT = "mailto:teste@example.com";
    dbMocks.claimTournamentPushDelivery.mockResolvedValue(true);
    webPushMocks.sendNotification.mockResolvedValue({});
    (await import("./tournamentReminders") as { __resetPushQuarantineForTests?: () => void }).__resetPushQuarantineForTests?.();
  });

  it("três rodadas do lembrete: nenhum envio para ela, nada apagado, e o aviso sai uma vez só", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const base = { tournamentId: 9, tournamentName: "Taça", scheduledStartAt: new Date("2026-08-17T13:00:00.000Z"), userId: 7, ...keys };
    dbMocks.listTournamentPushTargets.mockResolvedValue([{ ...base, subscriptionId: 31, endpoint: "https://10.0.0.5/push" }]);
    for (let i = 0; i < 3; i++) {
      const result = await sendTournamentReminders(new Date("2026-08-17T12:00:00.000Z"));
      expect(result).toMatchObject({ quarantined: 1, sent: 0, reserved: 0 });
    }
    expect(webPushMocks.sendNotification).not.toHaveBeenCalled();
    expect(dbMocks.removePushSubscriptionById).not.toHaveBeenCalled();
    expect(warn.mock.calls.filter(call => String(call[0]).includes("Endpoint fora"))).toHaveLength(1);
  });
});

describe("rodada 2: a lista cobre os serviços de push conhecidos em uso", () => {
  // Lista pública de serviços de push (github.com/pushpad/known-push-services, arquivo whitelist), lida em
  // 2026-12-07: fcm.googleapis.com, updates.push.services.mozilla.com, *.notify.windows.com, *.push.apple.com.
  // Ficam de fora android.googleapis.com (GCM, desligado pelo Google), jmt17.google.com e os de teste da Mozilla.
  it.each([
    "https://fcm.googleapis.com/fcm/send/x",
    "https://updates.push.services.mozilla.com/wpush/v2/x",
    "https://wns2-bl2p.notify.windows.com/w/?token=x",
    "https://db5p.notify.windows.com/w/?token=x",
    "https://web.push.apple.com/x",
    "https://api.push.apple.com/3/device/x",
  ])("aceita %s", endpoint => {
    expect(pushSubscriptionSchema.safeParse({ endpoint, ...keys }).success).toBe(true);
  });
});
