import { describe, expect, it } from "vitest";
import {
  COUNTDOWN_SECONDS,
  countdownSecondsFrom,
  formatCentsBrl,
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
});
