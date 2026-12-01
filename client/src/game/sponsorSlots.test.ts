import { describe, expect, it } from "vitest";
import {
  COUNTDOWN_SECONDS,
  brToday,
  clicksFromMetrics,
  daysUntil,
  expiringSoon,
  formatCentsBrl,
  formatDocument,
  readPanelFields,
  weightedOrder,
  parseBrlToCents,
  SIDE_CAROUSEL_MS,
  SPONSOR_CACHE_MS,
  remainingUntilRelease,
  runCountdown,
  safeHttpsUrl,
  sideHasRoom,
  usableSponsors,
  weightedPick,
} from "./sponsorSlots";

/** Relógio de mentira: avança o tempo e dispara o que venceu. */
function fakeClock() {
  let now = 0;
  let seq = 0;
  const pending = new Map<number, { at: number; fn: () => void }>();
  return {
    timers: {
      now: () => now,
      setTimeout: (fn: () => void, ms: number) => { pending.set(++seq, { at: now + ms, fn }); return seq; },
      clearTimeout: (id: number) => { pending.delete(id); },
    },
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = [...pending.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > end) break;
        pending.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = end;
    },
    pendingCount: () => pending.size,
  };
}

describe("espaços de patrocinador", () => {
  it("carrossel troca a cada 25 segundos, a contagem é de 5 e a lista vale 30s", () => {
    expect(SIDE_CAROUSEL_MS).toBe(25_000);
    expect(COUNTDOWN_SECONDS).toBe(5);
    expect(SPONSOR_CACHE_MS).toBe(30_000);
  });

  it("só aceita link e mídia https", () => {
    expect(safeHttpsUrl("https://exemplo.com.br/x")).toBe("https://exemplo.com.br/x");
    expect(safeHttpsUrl("http://exemplo.com.br")).toBe("");
    expect(safeHttpsUrl("javascript:alert(1)")).toBe("");
    expect(safeHttpsUrl(null)).toBe("");
  });

  it("descarta patrocinador sem imagem válida", () => {
    const list = usableSponsors([
      { id: 1, name: "A", mediaUrl: "https://cdn/a.png" },
      { id: 2, name: "B", mediaUrl: "http://cdn/b.png" },
      { id: 3, name: "C", mediaUrl: "" },
      null,
    ]);
    expect(list.map(s => s.id)).toEqual([1]);
    expect(usableSponsors(undefined)).toEqual([]);
  });

  it("conta 5, 4, 3, 2, 1 pelo relógio e só depois começa a partida", () => {
    const clock = fakeClock();
    const ticks: number[] = [];
    let started = 0;
    runCountdown(5000, n => ticks.push(n), () => started++, clock.timers);
    expect(ticks).toEqual([5]);
    clock.advance(4999);
    expect(ticks).toEqual([5, 4, 3, 2, 1]);
    expect(started).toBe(0);
    clock.advance(1);
    expect(started).toBe(1);
    clock.advance(10_000);
    expect(started).toBe(1);
  });

  it("reconexão no meio mostra só o que falta", () => {
    const clock = fakeClock();
    const ticks: number[] = [];
    let started = 0;
    runCountdown(2300, n => ticks.push(n), () => started++, clock.timers);
    clock.advance(2300);
    expect(ticks).toEqual([3, 2, 1]);
    expect(started).toBe(1);
  });

  it("cancelar a contagem não começa a partida", () => {
    const clock = fakeClock();
    let started = 0;
    const cancel = runCountdown(5000, () => {}, () => started++, clock.timers);
    clock.advance(2000);
    cancel();
    cancel();
    clock.advance(10_000);
    expect(started).toBe(0);
    expect(clock.pendingCount()).toBe(0);
  });

  it("online conta pelo horário do servidor, mesmo com relógio do aparelho errado", () => {
    // Servidor mandou: libera às 106.000, hora dele 102.000. Faltam 4s, seja qual for o relógio local.
    expect(remainingUntilRelease({ sponsorReleaseAt: 106_000, serverNow: 102_000 }, 9_999_999)).toBe(4000);
    expect(remainingUntilRelease({ sponsorReleaseAt: 106_000, serverNow: 106_500 }, 0)).toBe(0);
    expect(remainingUntilRelease({ sponsorReleaseAt: 999_000, serverNow: 0 }, 0)).toBe(5000);
    expect(remainingUntilRelease({ names: {} }, 0)).toBe(0);
    expect(remainingUntilRelease(null, 0)).toBe(0);
  });

  it("sorteio da partida contra a máquina respeita o peso, sem vantagem pro primeiro da lista", () => {
    const list = [{ id: 3, plan: "bronze" }, { id: 2, plan: "prata" }, { id: 1, plan: "ouro" }];
    const counts = new Map<number, number>();
    for (let i = 0; i < 600; i++) {
      const s = weightedPick(list, () => (i + 0.5) / 600)!;
      counts.set(s.id, (counts.get(s.id) ?? 0) + 1);
    }
    expect([counts.get(1), counts.get(2), counts.get(3)]).toEqual([300, 200, 100]);
    expect(weightedPick([], Math.random)).toBeNull();
  });

  it("carrossel lateral não cobre carta nem botão", () => {
    const panel = { left: 1220, top: 300, right: 1420, bottom: 560 };
    const box = (left: number, top: number, w: number, h: number) => ({ left, top, right: left + w, bottom: top + h, width: w, height: h });
    expect(sideHasRoom(panel, [box(260, 90, 930, 460)])).toBe(true);
    expect(sideHasRoom(panel, [box(1110, 380, 120, 130)])).toBe(false);
    expect(sideHasRoom(panel, [box(1300, 400, 0, 0)])).toBe(true);
  });

  it("valor do patrocínio em reais vira centavos", () => {
    expect(parseBrlToCents("1.500,00")).toBe(150000);
    expect(parseBrlToCents("R$ 1.500,5")).toBe(150050);
    expect(parseBrlToCents("1500")).toBe(150000);
    expect(parseBrlToCents("250,90")).toBe(25090);
    expect(parseBrlToCents("")).toBeNull();
    expect(Number.isNaN(parseBrlToCents("mil reais"))).toBe(true);
    expect(formatCentsBrl(150000)).toBe("1.500,00");
    expect(formatCentsBrl(null)).toBe("");
  });

  it("plano ouro aparece 3x, prata 2x e bronze 1x, intercalados", () => {
    const order = weightedOrder([
      { id: 1, plan: "ouro" },
      { id: 2, plan: "prata" },
      { id: 3, plan: "bronze" },
      { id: 4, plan: null },
    ]).map(s => s.id);
    expect(order).toEqual([1, 2, 3, 4, 1, 2, 1]);
  });

  it("CNPJ e CPF aparecem formatados", () => {
    expect(formatDocument("11222333000181")).toBe("11.222.333/0001-81");
    expect(formatDocument("52998224725")).toBe("529.982.247-25");
    expect(formatDocument("12abc34501de35")).toBe("12.ABC.345/01DE-35");
    expect(formatDocument(null)).toBe("");
  });

  it("data do aviso de vencimento é a de Brasília", () => {
    // 30/11 às 22h em Brasília = 01/12 01h em UTC.
    expect(brToday(Date.parse("2026-12-01T01:00:00Z"))).toBe("2026-11-30");
  });

  it("métrica que falhou não vira zero clique", () => {
    expect(clicksFromMetrics(undefined)).toBeNull();
    expect(clicksFromMetrics({ error: "x" })).toBeNull();
    expect(clicksFromMetrics([{ sponsorId: 1, eventType: "click", total: 6 }, { sponsorId: 1, eventType: "impression", total: 90 }])?.get(1)).toBe(6);
    expect(clicksFromMetrics([])?.get(1)).toBeUndefined();
  });

  it("avisa patrocínio ativo que vence em até 7 dias", () => {
    const today = "2026-12-01";
    expect(daysUntil("2026-12-08", today)).toBe(7);
    const list = [
      { name: "A", active: 1, endDate: "2026-12-01" },
      { name: "B", active: 1, endDate: "2026-12-08" },
      { name: "C", active: 1, endDate: "2026-12-09" },
      { name: "D", active: 1, endDate: "2026-11-30" },
      { name: "E", active: 0, endDate: "2026-12-03" },
      { name: "F", active: 1, endDate: null },
    ];
    expect(expiringSoon(list, today).map(s => s.name)).toEqual(["A", "B"]);
  });

  it("lê os dados do patrocinador e recusa formato errado", () => {
    const form = (values: Record<string, string>) => (id: string) => values[id] ?? "";
    const ok = readPanelFields(form({
      "sf-value": "1.500,00", "sf-plan": "ouro", "sf-document": "11.222.333/0001-81", "sf-payment": "pago",
      "sf-contact-name": "Ana", "sf-contact-phone": "(55) 99999-9999", "sf-contact-email": "ana@exemplo.com.br", "sf-notes": "Renova em março",
    }));
    expect(ok.data).toEqual({
      sponsorshipValueCents: 150000, document: "11222333000181", plan: "ouro", paymentStatus: "pago",
      contactName: "Ana", contactPhone: "(55) 99999-9999", contactEmail: "ana@exemplo.com.br", notes: "Renova em março",
    });
    expect(readPanelFields(form({})).data).toMatchObject({ sponsorshipValueCents: null, plan: "bronze", paymentStatus: "pendente", document: null });
    expect(readPanelFields(form({ "sf-value": "mil" })).error).toMatch(/Valor/);
    expect(readPanelFields(form({ "sf-document": "123" })).error).toMatch(/CNPJ/);
    expect(readPanelFields(form({ "sf-document": "12.abc.345/01de-35" })).data).toMatchObject({ document: "12ABC34501DE35" });
    expect(readPanelFields(form({ "sf-contact-email": "ana@" })).error).toMatch(/E-mail/);
  });
});
