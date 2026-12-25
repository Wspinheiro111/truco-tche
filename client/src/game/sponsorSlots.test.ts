import { describe, expect, it } from "vitest";
import {
  COUNTDOWN_SECONDS,
  brToday,
  clockSample,
  currentClockOffset,
  syncClock,
  CLOCK_SAMPLE_TIMEOUT_MS,
  scheduleReleaseRedraw,
  clicksFromMetrics,
  daysUntil,
  expiringSoon,
  formatCentsBrl,
  formatDocument,
  readPanelFields,
  weightedOrder,
  parseBrlToCents,
  SIDE_CAROUSEL_MS,
  LIST_WAIT_MS,
  SPONSOR_CACHE_MS,
  remainingUntilRelease,
  sponsorSignature,
  sponsorsWithin,
  SPONSOR_FETCH_TIMEOUT_MS,
  withTimeout,
  turnLeftAt,
  runCountdown,
  safeHttpsUrl,
  safeMediaUrl,
  sideHasRoom,
  usableSponsors,
  weightedPick,
} from "./sponsorSlots";
import { trackSocket, trackedSocketCount } from "./socket";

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

  it("mostra a mídia guardada no próprio site (VPS) e recusa outros caminhos", () => {
    const own = "/manus-storage/sponsors/kPCPzCPBgVQ3.jpeg";
    expect(safeMediaUrl(own)).toBe(own);
    expect(safeMediaUrl("https://cdn/a.png")).toBe("https://cdn/a.png");
    for (const bad of ["/manus-storage/avatars/1-0123456789abcdef.jpg", "/manus-storage/sponsors/../x.png", "/manus-storage/sponsors/abc123XY.svg",
      "//cdn/sponsors/abc123XY.png", "http://cdn/a.png", "javascript:alert(1)", "", null]) expect(safeMediaUrl(bad), String(bad)).toBe("");
    expect(usableSponsors([{ id: 1, name: "Tchê Vendas", mediaUrl: own }]).map(s => s.id)).toEqual([1]);
    // O link do clique não aceita caminho do próprio site.
    expect(safeHttpsUrl(own)).toBe("");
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

  it("relógio do servidor: mede ida e volta e desconta metade", () => {
    // Saiu às 1000, servidor respondeu 50.400 (relógio dele 49.200 adiantado), voltou às 1400.
    expect(clockSample(1000, 50_400, 1400)).toEqual({ rtt: 400, offset: 49_200 });
  });

  it("evento atrasado na rede conta só o que sobra, pelo relógio acertado", () => {
    // Servidor enviou às 102.000 (libera às 106.000). Aparelho com relógio 1.000.000 atrás
    // recebeu 2s depois: agora no servidor = 104.000, faltam 2s, não 4s.
    const offset = 1_000_000;
    const event = { sponsorReleaseAt: 106_000, serverNow: 102_000 };
    expect(remainingUntilRelease(event, 104_000 - offset, offset)).toBe(2000);
    // Sem medida ainda: usa a hora de envio.
    expect(remainingUntilRelease(event, 0, null)).toBe(4000);
    // Medida ruim que "voltaria no tempo" não passa da hora de envio.
    expect(remainingUntilRelease(event, 0, 0)).toBe(4000);
  });

  it("barra de tempo na liberação mostra o prazo real do servidor, não 30s inventados", () => {
    // Enviado às 102.000 com 34s de vez (libera às 106.000, vez até 136.000).
    const st = { turnTimeoutMs: 30_000, turnTimeLeftMs: 34_000, serverNow: 102_000 };
    // Liberou no aparelho com 2s de atraso: restam 28s, não 30s.
    expect(turnLeftAt(st, 108_000, 0, 102_000)).toBe(28_000);
    // Sem relógio medido: desconta desde que chegou (chegou às 102.500, agora 106.500).
    expect(turnLeftAt(st, 106_500, null, 102_500)).toBe(30_000);
    expect(turnLeftAt({ turnTimeoutMs: 30_000 }, 0, null, 0)).toBe(30_000);
  });

  it("primeira mão espera a lista até o limite; falha ou demora começa sem anúncio", async () => {
    const clock = fakeClock();
    const later = <T,>(v: T, ms: number) => () => new Promise<T>(r => clock.timers.setTimeout(() => r(v), ms));
    const results: unknown[] = [];
    void sponsorsWithin(later([{ id: 1 }], 800), LIST_WAIT_MS, clock.timers).then(v => results.push(["lenta", v]));
    void sponsorsWithin(later([], 100), LIST_WAIT_MS, clock.timers).then(v => results.push(["vazia", v]));
    void sponsorsWithin(later(null, 200), LIST_WAIT_MS, clock.timers).then(v => results.push(["falhou", v]));
    void sponsorsWithin(later([{ id: 2 }], 5000), LIST_WAIT_MS, clock.timers).then(v => results.push(["demorou", v]));
    for (let t = 0; t < 6000; t += 50) {
      clock.advance(50);
      await Promise.resolve();
      await Promise.resolve();
    }
    expect(results).toEqual([["vazia", []], ["falhou", null], ["lenta", [{ id: 1 }]], ["demorou", null]]);
  });

  it("carrossel percebe mudança em qualquer campo público", () => {
    const a = { id: 1, name: "A", mediaUrl: "https://cdn/a.png", mediaType: "image" as const, linkUrl: "https://a", plan: "ouro" as const };
    const base = sponsorSignature([a]);
    for (const change of [{ name: "B" }, { mediaUrl: "https://cdn/b.png" }, { mediaType: "video" as const }, { linkUrl: "https://b" }, { plan: "prata" as const }]) {
      expect(sponsorSignature([{ ...a, ...change }])).not.toBe(base);
    }
    expect(sponsorSignature([{ ...a }])).toBe(base);
  });

  it("busca da lista pendurada falha no prazo; a que responde passa", async () => {
    const clock = fakeClock();
    expect(SPONSOR_FETCH_TIMEOUT_MS).toBeLessThan(SPONSOR_CACHE_MS);
    const hung = withTimeout(new Promise<never>(() => {}), SPONSOR_FETCH_TIMEOUT_MS, clock.timers);
    const outcome = hung.then(() => "ok", () => "falhou");
    clock.advance(SPONSOR_FETCH_TIMEOUT_MS - 1);
    await Promise.resolve();
    clock.advance(1);
    expect(await outcome).toBe("falhou");
    expect(await withTimeout(Promise.resolve([1]), 10, clock.timers)).toEqual([1]);
    expect(clock.pendingCount()).toBe(0);
  });

  /** Socket que guarda os acks de time_sync para responder quando o teste quiser. */
  const ackSocket = () => {
    const acks: Array<(r: unknown) => void> = [];
    return { acks, emit: (_e: string, _d: unknown, ack: (r: unknown) => void) => { acks.push(ack); } };
  };

  it("relógio: resposta de conexão anterior é descartada e a conexão nova começa do zero", () => {
    const clock = fakeClock();
    let updates = 0;
    const onUpdate = () => { updates++; };
    const oldSock = ackSocket();
    syncClock(oldSock, 3, onUpdate, clock.timers);
    clock.advance(100);
    oldSock.acks[0]({ serverNow: 50 + 600_000 }); // aparelho 10 min atrasado
    expect(currentClockOffset()).toBe(600_000);
    // Reconectou: a medida da conexão antiga deixa de valer até a primeira desta.
    const newSock = ackSocket();
    syncClock(newSock, 3, onUpdate, clock.timers);
    expect(currentClockOffset()).toBeNull();
    clock.advance(250);
    expect(oldSock.acks.length).toBe(1); // a rodada antiga não pergunta de novo
    oldSock.acks[0]({ serverNow: 999_999_999 }); // resposta atrasada da conexão velha
    expect(currentClockOffset()).toBeNull();
    // Primeira medida da conexão nova (aparelho 10 min adiantado agora): vale e avisa.
    clock.advance(40);
    newSock.acks[0]({ serverNow: (100 + 390) / 2 - 600_000 }); // pergunta às 100, resposta às 390
    expect(currentClockOffset()).toBe(-600_000);
    expect(updates).toBe(2);
  });

  it("partida aberta antes da primeira medida: a contagem é acertada quando a medida chega", () => {
    const clock = fakeClock();
    let done = 0;
    // O evento saiu do servidor às 1000 com liberação às 6000 e chegou 1s atrasado.
    const control = runCountdown(5000, () => {}, () => done++, clock.timers);
    clock.advance(1000);
    // Relógio medido: faltam 4000 no servidor (não 5000).
    control.retime(remainingUntilRelease({ sponsorReleaseAt: 6000, serverNow: 1000 }, 1000, 1000));
    clock.advance(3990);
    expect(done).toBe(0);
    clock.advance(20);
    expect(done).toBe(1);
    // Contagem cancelada não volta a correr com retime.
    const c2 = runCountdown(5000, () => {}, () => done++, clock.timers);
    c2();
    c2.retime(10);
    clock.advance(100);
    expect(done).toBe(1);
  });

  it("relógios locais diferentes: com a diferença medida, sobra o mesmo tempo para todos", () => {
    const release = { sponsorReleaseAt: 1_000_000 + 5000, serverNow: 1_000_000 };
    for (const skew of [-600_000, -1500, 0, 1500, 3_600_000]) {
      // Aparelho com o relógio deslocado; a medida dá a diferença de volta.
      const deviceNow = 1_000_000 + 1200 + skew; // 1,2s depois do envio, no relógio do aparelho
      const offset = clockSample(deviceNow - 40, 1_000_000 + 1200, deviceNow + 40).offset;
      expect(remainingUntilRelease(release, deviceNow, offset)).toBe(3800);
    }
  });

  it("sem medida do relógio, o que falta diminui desde a chegada do evento", () => {
    const release = { sponsorReleaseAt: 6000, serverNow: 1000 };
    // Chegou às 50_000 no relógio do aparelho (qualquer relógio): conta o tempo daqui.
    expect(remainingUntilRelease(release, 50_000, null, 50_000)).toBe(5000);
    expect(remainingUntilRelease(release, 52_000, null, 50_000)).toBe(3000);
    expect(remainingUntilRelease(release, 56_000, null, 50_000)).toBe(0);
    // Relógio do aparelho voltando para trás não faz a conta subir.
    expect(remainingUntilRelease(release, 49_000, null, 50_000)).toBe(5000);
  });

  it("relógio sem resposta nenhuma: 3 tentativas com prazo e nada fica esperando", () => {
    const clock = fakeClock();
    let updates = 0;
    const sock = ackSocket();
    syncClock(sock, 3, () => updates++, clock.timers);
    clock.advance(60_000);
    expect(sock.acks.length).toBe(3);
    expect(clock.pendingCount()).toBe(0);
    expect(currentClockOffset()).toBeNull();
    expect(updates).toBe(0);
  });

  it("relógio: tentativa sem resposta no prazo não trava as outras; resposta atrasada ainda conta se for a melhor", () => {
    const clock = fakeClock();
    let updates = 0;
    const sock = ackSocket();
    syncClock(sock, 3, () => updates++, clock.timers);
    clock.advance(CLOCK_SAMPLE_TIMEOUT_MS); // 1ª tentativa venceu: a 2ª sai 250ms depois
    clock.advance(250);
    expect(sock.acks.length).toBe(2);
    // A resposta da 1ª chega agora (ida e volta 2250ms, servidor 1s à frente): é a única, vale.
    sock.acks[0]({ serverNow: 2250 / 2 + 1000 });
    expect(currentClockOffset()).toBe(1000);
    expect(updates).toBe(1);
    expect(sock.acks.length).toBe(2); // não saiu tentativa extra
    // A 2ª responde em 100ms: medida melhor, passa a valer.
    clock.advance(100);
    sock.acks[1]({ serverNow: (2250 + 2350) / 2 + 1010 });
    expect(currentClockOffset()).toBe(1010);
    expect(updates).toBe(2);
    clock.advance(60_000);
    expect(sock.acks.length).toBe(3);
    expect(clock.pendingCount()).toBe(0);
  });

  it("relógio: conexão nova no meio de uma tentativa pendente não deixa a antiga seguir", () => {
    const clock = fakeClock();
    const oldSock = ackSocket();
    syncClock(oldSock, 3, () => {}, clock.timers);
    const newSock = ackSocket();
    clock.advance(500);
    syncClock(newSock, 3, () => {}, clock.timers);
    clock.advance(60_000);
    expect(oldSock.acks.length).toBe(1);
    expect(newSock.acks.length).toBe(3);
    expect(clock.pendingCount()).toBe(0);
  });

  it("barra da liberação sem medida do relógio: redesenha uma vez, na hora, e não se remarca para sempre", () => {
    const clock = fakeClock();
    const release = { sponsorReleaseAt: 6000, serverNow: 1000 };
    const receivedAt = clock.timers.now();
    const fired: number[] = [];
    scheduleReleaseRedraw(() => remainingUntilRelease(release, clock.timers.now(), null, receivedAt), () => fired.push(clock.timers.now()), clock.timers);
    clock.advance(4990);
    expect(fired).toEqual([]);
    clock.advance(20);
    expect(fired).toEqual([5000]);
    clock.advance(60_000);
    expect(fired.length).toBe(1);
    expect(clock.pendingCount()).toBe(0);
  });

  it("barra da liberação: medida do relógio no meio acerta a hora; cancelada não redesenha", () => {
    const clock = fakeClock();
    let offset: number | null = null;
    const release = { sponsorReleaseAt: 6000, serverNow: 1000 };
    const fired: number[] = [];
    const r = scheduleReleaseRedraw(() => remainingUntilRelease(release, clock.timers.now(), offset, 0), () => fired.push(clock.timers.now()), clock.timers);
    clock.advance(1000);
    offset = 2000; // medida: servidor 2s à frente do que o aparelho supôs
    r.reschedule(); // servidor agora em 3000: libera às 4000 do aparelho (não 6000)
    clock.advance(2990);
    expect(fired).toEqual([]);
    clock.advance(20);
    expect(fired).toEqual([4000]);
    const c = scheduleReleaseRedraw(() => 1000, () => fired.push(-1), clock.timers);
    c.cancel();
    clock.advance(5000);
    expect(fired).toEqual([4000]);
    expect(clock.pendingCount()).toBe(0);
  });

  /** Socket como o do socket.io: off() sem argumento apaga todos os ouvintes. */
  const makeSocket = () => {
    let handlers: Record<string, Array<(r: unknown) => void>> = {};
    return {
      on(e: string, cb: (r: unknown) => void) { (handlers[e] ??= []).push(cb); },
      off() { handlers = {}; },
      fire(e: string, r: unknown) { for (const cb of handlers[e] ?? []) cb(r); },
      disconnect() { this.fire("disconnect", "io client disconnect"); return this; },
      connect() { return this; },
    };
  };

  it("socket encerrado de vez sai do registro; queda com reconexão fica", () => {
    const before = trackedSocketCount();
    const a = makeSocket(), b = makeSocket(), c = makeSocket();
    trackSocket(a); trackSocket(b); trackSocket(c);
    expect(trackedSocketCount()).toBe(before + 3);
    a.disconnect();
    b.fire("disconnect", "io server disconnect");
    c.fire("disconnect", "transport close"); // reconecta sozinho: continua
    expect(trackedSocketCount()).toBe(before + 1);
    c.disconnect();
    expect(trackedSocketCount()).toBe(before);
  });

  it("aposentadoria do runtime (old.off() e depois old.disconnect()) solta o socket, mesa após mesa", () => {
    const before = trackedSocketCount();
    let current = makeSocket();
    trackSocket(current);
    for (let mesa = 0; mesa < 5; mesa++) {
      // Como retireSocketForLeftTable + dropRetiredSocket: off() apaga os ouvintes, depois encerra.
      const old = current;
      old.off();
      old.on("game_over", () => {});
      current = makeSocket();
      trackSocket(current);
      old.off();
      old.disconnect();
    }
    expect(trackedSocketCount()).toBe(before + 1);
    // Reaberto (sio.connect() no mesmo objeto): volta ao registro.
    current.disconnect();
    expect(trackedSocketCount()).toBe(before);
    current.connect();
    expect(trackedSocketCount()).toBe(before + 1);
    current.disconnect();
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
