import { describe, expect, it } from "vitest";
import {
  COUNTDOWN_SECONDS,
  countdownSecondsFrom,
  daysUntil,
  expiringSoon,
  formatCentsBrl,
  formatDocument,
  readPanelFields,
  weightedOrder,
  parseBrlToCents,
  SIDE_CAROUSEL_MS,
  nextIndex,
  runCountdown,
  safeHttpsUrl,
  sideHasRoom,
  usableSponsors,
} from "./sponsorSlots";

describe("espaços de patrocinador", () => {
  it("carrossel troca a cada 25 segundos e a contagem é de 5", () => {
    expect(SIDE_CAROUSEL_MS).toBe(25_000);
    expect(COUNTDOWN_SECONDS).toBe(5);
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

  it("rodízio volta ao primeiro depois do último", () => {
    expect(nextIndex(3, null)).toBe(0);
    expect(nextIndex(3, 0)).toBe(1);
    expect(nextIndex(3, 2)).toBe(0);
    expect(nextIndex(0, null)).toBe(-1);
  });

  it("conta 5, 4, 3, 2, 1 e só depois começa a partida", () => {
    const queue: Array<() => void> = [];
    const ticks: number[] = [];
    let started = 0;
    runCountdown(5, n => ticks.push(n), () => started++, {
      setTimeout: fn => queue.push(fn),
      clearTimeout: () => {},
    });
    expect(ticks).toEqual([5]);
    while (queue.length) queue.shift()!();
    expect(ticks).toEqual([5, 4, 3, 2, 1]);
    expect(started).toBe(1);
  });

  it("cancelar a contagem começa a partida uma vez só", () => {
    let started = 0;
    const cancel = runCountdown(5, () => {}, () => started++, {
      setTimeout: () => 1,
      clearTimeout: () => {},
    });
    cancel();
    cancel();
    expect(started).toBe(1);
  });

  it("carrossel lateral não cobre carta nem botão", () => {
    const panel = { left: 1220, top: 300, right: 1420, bottom: 560 };
    const box = (left: number, top: number, w: number, h: number) => ({ left, top, right: left + w, bottom: top + h, width: w, height: h });
    expect(sideHasRoom(panel, [box(260, 90, 930, 460)])).toBe(true);
    expect(sideHasRoom(panel, [box(1110, 380, 120, 130)])).toBe(false);
    expect(sideHasRoom(panel, [box(1300, 400, 0, 0)])).toBe(true);
  });

  it("online só mostra a contagem quando o servidor segura o início", () => {
    expect(countdownSecondsFrom({ sponsorCountdownMs: 5000 })).toBe(5);
    expect(countdownSecondsFrom({ sponsorCountdownMs: 0 })).toBe(0);
    expect(countdownSecondsFrom({ names: {} })).toBe(0);
    expect(countdownSecondsFrom(null)).toBe(0);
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
    expect(formatDocument(null)).toBe("");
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
    expect(readPanelFields(form({ "sf-contact-email": "ana@" })).error).toMatch(/E-mail/);
  });
});
