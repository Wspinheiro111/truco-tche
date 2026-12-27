import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const legacyMarkupModule = readFileSync(resolve(process.cwd(), "client/src/game/legacyMarkup.ts"), "utf8");
const legacyMarkup = JSON.parse(legacyMarkupModule.replace(/^export const legacyMarkup = /, "").trim().replace(/;$/, "")) as string;
const clientSource = [legacyMarkup, readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8")].join("\n");

describe("online tournament 1×1 client contract", () => {
  it("exposes an online 1×1 creation panel with an even capacity input", () => {
    expect(clientSource).toContain('id="tourney-panel-online"');
    expect(clientSource).toContain('id="ot-capacity"');
    expect(clientSource).toContain('min="2" max="64" step="2"');
    expect(clientSource).toContain("createOnlineOneVsOneTournament");
  });

  it("validates a fair 1×1 capacity before creating a tournament", () => {
    expect(clientSource).toContain("maxPlayers % 2 !== 0");
    expect(clientSource).toContain("número par de 2 a 64 vagas");
  });

  it("uses event delivery and persistent recovery for the drawn private match", () => {
    expect(clientSource).toContain("tournament_match_ready");
    expect(clientSource).toContain("get_tournament_match");
    expect(clientSource).toContain("recover_waiting_room");
    expect(clientSource).toContain("reconnect_game");
  });

  it("downloads the champion certificate locally after a persisted lookup", () => {
    expect(clientSource).toContain("downloadTournamentCertificate(result)");
    expect(clientSource).not.toContain("sio.emit('tournament_certificate_ready', result)");
  });

  it("shows prize and reference time while reserving the draw for manual creator confirmation", () => {
    expect(clientSource).toContain('id="ot-prize"');
    expect(clientSource).toContain('id="ot-start-at"');
    expect(clientSource).toContain("scheduledStartAt");
    expect(clientSource).toContain("startOnlineTournamentManually");
    expect(clientSource).toContain("start_tournament");
  });

  it("renders a no-login public bracket with periodic updates", () => {
    expect(clientSource).toContain('id="public-tournament-scr"');
    expect(clientSource).toContain("/api/public/tournaments/");
    expect(clientSource).toContain("openPublicTournamentFromUrl");
    expect(clientSource).toContain("publicTournamentPoll");
  });

  it("shows champion titles and protected certificate links in the profile", () => {
    expect(clientSource).toContain("championTournaments");
    expect(clientSource).toContain("Títulos na cancha");
    expect(clientSource).toContain("📜 Certificado");
  });

  it("uses an explicit accessible confirmation modal before cancellation", () => {
    expect(clientSource).toContain('id = \'tournament-cancel-dialog\'');
    expect(clientSource).toContain("setAttribute('aria-modal', 'true')");
    expect(clientSource).toContain("CANCELAR");
    expect(clientSource).not.toContain("if (!confirm('Cancelar este campeonato?");
  });

  it("offers a new edition only for the organizer of a completed tournament", () => {
    expect(clientSource).toContain("t.status === 'completed'");
    expect(clientSource).toContain("duplicateOnlineTournament");
    expect(clientSource).toContain("duplicate_tournament");
  });

  it("opens an editable preview before confirming the duplicated edition", () => {
    expect(clientSource).toContain('id = \'tournament-duplicate-dialog\'');
    expect(clientSource).toContain("Pré-visualizar nova edição");
    expect(clientSource).toContain('id="td-name"');
    expect(clientSource).toContain('id="td-prize"');
    expect(clientSource).toContain('id="td-capacity"');
    expect(clientSource).toContain('id="td-schedule"');
    expect(clientSource).toContain("Confirmar nova edição");
  });

  it("offers device-level consent and revocation for tournament reminders", () => {
    expect(clientSource).toContain('id="ot-push-reminders"');
    expect(clientSource).toContain("toggleTournamentReminders");
    expect(clientSource).toContain("Notification.requestPermission()");
    expect(clientSource).toContain("push.subscribe");
    expect(clientSource).toContain("push.unsubscribe");
    expect(clientSource).toContain("A permissão foi recusada");
  });

  it("offers a notification center and a QR-based Mesa Presencial flow", () => {
    expect(clientSource).toContain("Central de Avisos");
    expect(clientSource).toContain("notifications.markAllRead");
    expect(clientSource).toContain("Mesa Presencial");
    expect(clientSource).toContain("create_in_person_table");
    expect(clientSource).toContain("Html5Qrcode");
    expect(clientSource).toContain("inPersonToken");
  });

  it("allows host selection and QR entry for mano a mano, duplas and trios", () => {
    expect(clientSource).toContain("in-person-mode");
    expect(clientSource).toContain("1v1");
    expect(clientSource).toContain("2v2");
    expect(clientSource).toContain("3v3");
    expect(clientSource).toContain("team_play_card");
    expect(clientSource).toContain("team_action");
    expect(clientSource).toContain("in_person_players_updated");
  });
});

describe("botão da Home para o torneio de mano", () => {
  it("a Home tem o botão e ele chama a inscrição direta", () => {
    expect(legacyMarkup).toContain('id="hm-torneio-mano"');
    expect(legacyMarkup).toContain("openFeaturedTournament()");
    expect(legacyMarkup).toContain("Torneio de Mano de Ano Novo");
    expect(legacyMarkup).not.toContain("Torneio de Mano Natalino"); // encerrado em 25/12: a Home não convida mais para ele
  });
  it("escolhe o torneio aberto de início mais próximo e exige conta", () => {
    expect(clientSource).toContain("function pickFeaturedTournament");
    expect(clientSource).toMatch(/function openFeaturedTournament[\s\S]{0,500}la-register/);
    expect(clientSource).toMatch(/function openFeaturedTournament[\s\S]{0,2600}joinOnlineTournament\(featured\.id\)/);
    expect(clientSource).toContain("t.official === true");
    expect(clientSource).toMatch(/function openFeaturedTournament[\s\S]{0,2300}window\.confirm/);
  });
});

describe("sorteio automático para os próximos campeonatos", () => {
  it("o painel de criação tem a opção e envia autoStart", () => {
    expect(legacyMarkup).toContain('id="ot-auto-start"');
    expect(clientSource).toMatch(/ot-auto-start[\s\S]{0,400}autoStart/);
    expect(clientSource).toContain("create_tournament', { name, maxPlayers, prize, scheduledStartAt, autoStart }");
  });
  it("a lista marca o torneio com sorteio automático e o organizador tem o W.O. manual", () => {
    expect(clientSource).toContain("Sorteio automático'");
    expect(clientSource).toContain("declare_tournament_walkover");
  });
  it("o W.O. manual leva a sala do confronto que o organizador viu, e sem ela o cliente nem envia", () => {
    expect(clientSource).toContain("data-room=");
    expect(clientSource).toMatch(/declareTournamentWalkover\(\$\{Number\(data\.id\)\},\$\{Number\(userId\)\},this\.dataset\.name,this\.dataset\.room\)/);
    expect(clientSource).toContain("sio.emit('declare_tournament_walkover', { tournamentId, winnerUserId, expectedRoomCode }");
    expect(clientSource).toMatch(/function declareTournamentWalkover\(tournamentId, winnerUserId, winnerName, expectedRoomCode\) \{\s*if \(!expectedRoomCode\)/);
  });
});

describe("troféus do campeão e do vice", () => {
  it("o quadro final mostra o troféu de ouro e o de prata com os arquivos publicados", () => {
    expect(legacyMarkup).toContain("/arte/torneio/trofeu-natalino-ouro.webp");
    expect(legacyMarkup).toContain("/arte/torneio/trofeu-natalino-prata.webp");
    expect(clientSource).toContain("tb-vice-name");
  });
});


/** Extrai o texto de uma função de topo do código do jogo (casamento de chaves). */
function extractFunction(source: string, name: string): string {
  const start = source.indexOf(`function ${name}(`);
  expect(start, `função ${name} não encontrada`).toBeGreaterThanOrEqual(0);
  let depth = 0;
  let seen = false;
  for (let i = source.indexOf("{", start); i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "{") { depth += 1; seen = true; }
    else if (ch === "}") { depth -= 1; }
    if (seen && depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`função ${name} sem fechamento`);
}
const runtimeSource = readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8");

/** As funções reais da lista de campeonatos, com o estado que elas dividem no jogo. */
function listSource(...except: string[]): string {
  const names = ["tournamentsKnowMe", "onlineTourneyTabOpen", "forgetTournamentsOfAccount", "retryOnlineTournaments",
    "showTournamentsUnavailable", "loadOnlineTournaments", "tournamentIsClosed", "watchTournamentsClock", "renderTournamentsList"];
  return `let _tournamentsAs = null, _tournamentsWaitOver = false, _tournamentsWaitTimer = null, _tournamentsClockTimer = null;
    ${names.filter(name => !except.includes(name)).map(name => extractFunction(runtimeSource, name)).join("\n")}`;
}

describe("listagem de campeonatos: respostas fora de ordem (comportamento, não texto)", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  function harness() {
    const callbacks: Array<(res: any) => void> = [];
    const rendered: any[][] = [];
    const body = `${listSource("renderTournamentsList")}
      const sioAuthenticated = false, sioAuthUserId = null, currentSocketUserId = () => null;
      return {
        run: loadOnlineTournaments,
        get data() { return _tournamentsData; },
      };`;
    const factory = new Function("sio", "sioConnected", "document", "window", "renderTournamentsList", "refreshTournamentReminderControl", "_tournamentsData", body);
    const api = factory(
      { emit: (_ev: string, _payload: unknown, cb: (res: any) => void) => callbacks.push(cb) },
      true,
      { getElementById: () => ({ innerHTML: "" }) },
      {},
      (list: any[]) => rendered.push(list),
      () => {},
      [],
    );
    return { api, callbacks, rendered };
  }

  it("a resposta mais nova vale mesmo que a antiga chegue depois", () => {
    const { api, callbacks, rendered } = harness();
    api.run(); // consulta 1
    api.run(); // consulta 2 (mais nova)
    expect(callbacks).toHaveLength(2);
    callbacks[1]({ tournaments: [{ id: 2, name: "nova" }] }); // a nova chega primeiro
    callbacks[0]({ tournaments: [{ id: 1, name: "antiga" }] }); // a antiga chega depois e é descartada
    expect(api.data).toEqual([{ id: 2, name: "nova" }]);
    expect(rendered).toEqual([[{ id: 2, name: "nova" }]]);
  });

  it("na ordem normal, a última resposta continua valendo", () => {
    const { api, callbacks, rendered } = harness();
    api.run();
    callbacks[0]({ tournaments: [{ id: 1 }] });
    api.run();
    callbacks[1]({ tournaments: [{ id: 2 }] });
    expect(api.data).toEqual([{ id: 2 }]);
    expect(rendered).toHaveLength(2);
  });

  it("resposta com erro não apaga a lista já carregada", () => {
    const { api, callbacks } = harness();
    api.run();
    callbacks[0]({ tournaments: [{ id: 1 }] });
    api.run();
    callbacks[1]({ error: "falhou" });
    expect(api.data).toEqual([{ id: 1 }]);
  });
});

describe("botão da Home: o que aparece em cada situação (executa a função real)", () => {
  type Reply = any;
  function run(reply: Reply, opts: { confirm?: boolean; loggedIn?: boolean } = {}) {
    const toasts: Array<[string, string]> = [];
    const joined: number[] = [];
    const calls: string[] = [];
    const body = `${extractFunction(runtimeSource, "pickFeaturedTournament")}
      ${extractFunction(runtimeSource, "openFeaturedTournament")}
      return openFeaturedTournament;`;
    const factory = new Function("localStorage", "openModal", "laShowScreen", "toast", "show", "switchTourneyTab", "waitForAuth", "sio", "window", "joinOnlineTournament", body);
    const open = factory(
      { getItem: () => (opts.loggedIn === false ? null : JSON.stringify({ id: 1 })) },
      (m: string) => calls.push(`modal:${m}`),
      (s: string) => calls.push(`tela:${s}`),
      (msg: string, kind: string) => toasts.push([msg, kind]),
      (s: string) => calls.push(`show:${s}`),
      (t: string) => calls.push(`aba:${t}`),
      (fn: () => void) => fn(),
      { emit: (_ev: string, _p: unknown, cb: (r: Reply) => void) => cb(reply) },
      { confirm: () => (opts.confirm ?? true) },
      (id: number) => joined.push(id),
    );
    open();
    return { toasts, joined, calls };
  }
  const t = (over: Record<string, unknown>) => ({ id: 1, name: "Natal", status: "registering", official: true, currentPlayers: 3, maxPlayers: 16, scheduledStartAt: null, ...over });

  it("sem conta: abre o cadastro e não consulta nada", () => {
    const out = run({ tournaments: [t({})] }, { loggedIn: false });
    expect(out.calls).toEqual(["modal:m-auth", "tela:la-register"]);
    expect(out.joined).toEqual([]);
  });
  it("torneio oficial aberto: pede confirmação e inscreve no certo; recusar não inscreve", () => {
    expect(run({ tournaments: [t({ id: 7 })] }).joined).toEqual([7]);
    expect(run({ tournaments: [t({ id: 7 })] }, { confirm: false }).joined).toEqual([]);
  });
  it("nenhum torneio oficial: 'ainda não abriram'", () => {
    const out = run({ tournaments: [t({ official: false })] });
    expect(out.toasts).toEqual([["As inscrições do torneio ainda não abriram. Volte em breve!", "info"]]);
    expect(run({ tournaments: [] }).toasts[0][0]).toContain("ainda não abriram");
  });
  it("oficial lotado: 'lotadas ou encerradas'", () => {
    const out = run({ tournaments: [t({ currentPlayers: 16 })] });
    expect(out.toasts[0][0]).toContain("lotadas ou encerradas");
    expect(out.joined).toEqual([]);
  });
  it("oficial com sorteio automático e horário já passado: 'lotadas ou encerradas'", () => {
    const out = run({ tournaments: [t({ autoStart: true, scheduledStartAt: new Date(Date.now() - 60_000).toISOString() })] });
    expect(out.toasts[0][0]).toContain("lotadas ou encerradas");
  });
  it("oficial já iniciado: 'já começou'", () => {
    const out = run({ tournaments: [t({ status: "active" })] });
    expect(out.toasts[0][0]).toContain("já começou");
    expect(out.joined).toEqual([]);
  });
  it("oficial concluído: 'já terminou'", () => {
    const out = run({ tournaments: [t({ status: "completed" })] });
    expect(out.toasts[0][0]).toContain("já terminou");
  });
  it("prioridade: lotado vence iniciado, e iniciado vence terminado", () => {
    expect(run({ tournaments: [t({ status: "completed" }), t({ status: "active", id: 2 }), t({ id: 3, currentPlayers: 16 })] }).toasts[0][0]).toContain("lotadas ou encerradas");
    expect(run({ tournaments: [t({ status: "completed" }), t({ status: "active", id: 2 })] }).toasts[0][0]).toContain("já começou");
  });
  it("torneio não oficial iniciado não muda a mensagem de quem não tem oficial", () => {
    expect(run({ tournaments: [t({ status: "active", official: false })] }).toasts[0][0]).toContain("ainda não abriram");
  });
  it("com elegível e outros estados juntos, inscreve no elegível mais próximo", () => {
    const out = run({ tournaments: [t({ id: 5, status: "active" }), t({ id: 9, scheduledStartAt: "2027-01-01T21:00:00Z" }), t({ id: 4, scheduledStartAt: "2026-12-25T21:00:00Z" })] });
    expect(out.joined).toEqual([4]);
    expect(out.toasts).toEqual([]);
  });
  it("já inscrito (mesmo com o torneio lotado): avisa que está inscrito e não pede confirmação", () => {
    for (const currentPlayers of [3, 16]) {
      const out = run({ tournaments: [t({ joined: true, currentPlayers })] });
      expect(out.joined).toEqual([]);
      expect(out.toasts).toHaveLength(1);
      expect(out.toasts[0][0]).toContain("Você já está inscrito");
    }
  });
  it("erro na consulta: mostra o erro (ou um aviso genérico) e não inscreve nem diz que não abriu", () => {
    const comErro = run({ error: "Falha de rede" });
    expect(comErro.toasts).toEqual([["Falha de rede", "warn"]]);
    const semResposta = run(undefined);
    expect(semResposta.toasts[0][0]).toContain("Não foi possível consultar");
    expect(semResposta.toasts[0][1]).toBe("warn");
    expect(comErro.joined).toEqual([]);
  });
});

describe("aba 1×1 Online: o que cada pessoa vê (executa as funções reais)", () => {
  const escape = (v: unknown) => String(v ?? "").replace(/[&<>'"]/g, c => `&#${c.charCodeAt(0)};`);
  function render(tournaments: any[], me: number | null = 50, filter = "all"): string {
    const el = { innerHTML: "" };
    const factory = new Function("document", "window", "escapeRoomText", "_tournamentFilter", "currentSocketUserId",
      `${listSource()} _tournamentsAs = currentSocketUserId(); return list => { renderTournamentsList(list); clearTimeout(_tournamentsClockTimer); };`);
    factory({ getElementById: () => el }, { localUser: me === null ? null : { id: me } }, escape, filter, () => me)(tournaments);
    return el.innerHTML;
  }
  const t = (over: Record<string, unknown> = {}) => ({
    id: 7, creatorId: 1, name: "Torneio de Mano Natalino", status: "registering", official: true, autoStart: true, joined: false,
    currentPlayers: 1, maxPlayers: 16, currentRound: 0, prize: null, players: [{ userName: "Ana" }],
    scheduledStartAt: new Date(Date.now() + 86_400_000).toISOString(), ...over,
  });

  it("quem não está inscrito vê só Me inscrever; quem está vê só que está inscrito e Sair", () => {
    const fora = render([t()]);
    expect(fora).toContain("joinOnlineTournament(7)");
    expect(fora).not.toContain("leaveOnlineTournament");
    const dentro = render([t({ joined: true })]);
    expect(dentro).toContain("Você está inscrito");
    expect(dentro).toContain("leaveOnlineTournament(7)");
    expect(dentro).not.toContain("joinOnlineTournament");
  });
  it("lotado: sem Me inscrever para quem está fora, e quem está dentro continua podendo sair", () => {
    expect(render([t({ currentPlayers: 16 })])).toContain("Vagas esgotadas");
    expect(render([t({ currentPlayers: 16 })])).not.toContain("joinOnlineTournament");
    expect(render([t({ currentPlayers: 16, joined: true })])).toContain("leaveOnlineTournament(7)");
  });
  it("sorteio automático com o horário já passado: inscrições encerradas", () => {
    const html = render([t({ scheduledStartAt: new Date(Date.now() - 1000).toISOString() })]);
    expect(html).toContain("Inscrições encerradas");
    expect(html).not.toContain("joinOnlineTournament");
    expect(html).not.toContain("Inscrições abertas");
    // Sem sorteio automático o horário é só informativo: a inscrição continua.
    expect(render([t({ autoStart: false, scheduledStartAt: new Date(Date.now() - 1000).toISOString() })])).toContain("joinOnlineTournament(7)");
  });
  it("editar, cancelar e sortear são só de quem criou; sortear só com a chave cheia", () => {
    const outro = render([t({ currentPlayers: 16 })]);
    for (const f of ["editOnlineTournament", "cancelOnlineTournament", "startOnlineTournamentManually"]) expect(outro).not.toContain(f);
    const dono = render([t()], 1);
    expect(dono).toContain("editOnlineTournament(7)");
    expect(dono).toContain("cancelOnlineTournament(7)");
    expect(dono).not.toContain("startOnlineTournamentManually");
    expect(render([t({ currentPlayers: 16 })], 1)).toContain("startOnlineTournamentManually(7)");
    expect(render([t({ status: "completed" })], 1)).toContain("duplicateOnlineTournament(7)");
  });
  it("em andamento não oferece inscrição nem saída", () => {
    const html = render([t({ status: "active", currentRound: 1, joined: true })]);
    expect(html).toContain("rodada 2");
    expect(html).not.toMatch(/joinOnlineTournament|leaveOnlineTournament/);
  });
  it("o oficial aberto vem primeiro e a ordem dos outros não muda; a lista recebida não é alterada", () => {
    const lista = [t({ id: 1, official: false, name: "Um" }), t({ id: 2, official: false, name: "Dois" }), t({ id: 3, name: "Oficial" })];
    const html = render(lista);
    const [oficial, um, dois] = ["Oficial<", "Um<", "Dois<"].map(nome => html.indexOf(nome));
    expect(oficial).toBeGreaterThan(-1);
    expect(um).toBeGreaterThan(oficial);
    expect(dois).toBeGreaterThan(um);
    expect(lista.map(x => x.id)).toEqual([1, 2, 3]);
  });
  it("nome, prêmio e jogadores entram como texto", () => {
    const html = render([t({ name: "<img src=x onerror=1>", prize: "<b>p</b>", players: [{ userName: "<i>j</i>" }] })]);
    expect(html).not.toMatch(/<img|<b>p|<i>j/);
  });
  it("sem campeonato, diz onde a inscrição vai aparecer em vez de mandar criar", () => {
    const html = render([]);
    expect(html).toContain("Nenhum campeonato aberto no momento");
    expect(html).toContain("Me inscrever");
  });

  describe("capa do torneio de Natal", () => {
    // Relógio fixo na véspera: a campanha tem dia certo (25/12/2026) e os testes não podem vencer com o calendário.
    beforeEach(() => { vi.useFakeTimers({ now: new Date("2026-12-24T12:00:00Z"), toFake: ["Date"] }); });
    afterEach(() => { vi.useRealTimers(); });
    const natal = (over: Record<string, unknown> = {}) => t({ prize: "Troféu Galo Natalino", bestOf: 3, scheduledStartAt: "2026-12-25T21:00:00.000Z", ...over });
    const anoNovo = (over: Record<string, unknown> = {}) => t({ id: 8, name: "Torneio de Mano de Ano Novo", scheduledStartAt: "2027-01-01T21:00:00.000Z", ...over });

    it("só o oficial de 25/12/2026 com inscrição aberta vira capa, uma vez, e vem antes do Ano Novo", () => {
      const html = render([anoNovo(), natal()]);
      expect(html.match(/class="ot-hero"/g)).toHaveLength(1);
      expect(html.indexOf("Natalino")).toBeLessThan(html.indexOf("Torneio de Mano de Ano Novo"));
      expect(html).toContain("Outros campeonatos");
      expect(html).toContain("joinOnlineTournament(8)");
      for (const fora of [{ official: false }, { status: "active" }, { status: "completed" }, { name: "Torneio de Mano de Ano Novo" },
        { scheduledStartAt: null }, { scheduledStartAt: "2027-12-25T21:00:00.000Z" }, { name: "Copa de Natal", scheduledStartAt: "2026-12-26T21:00:00.000Z" }])
        expect(render([natal(fora)]), JSON.stringify(fora)).not.toContain("ot-hero");
    });
    it("mostra nome, prêmio e vagas do torneio", () => {
      const html = render([natal({ currentPlayers: 3 })]);
      expect(html).toContain('aria-label="Torneio de Mano Natalino"');
      expect(html).toContain("O campeão leva o <b>Troféu Galo Natalino</b>");
      expect(html).toContain("3 de 16 inscritos");
      expect(html).toContain("Restam 13 vagas");
      expect(render([natal({ currentPlayers: 15 })])).toContain("Resta 1 vaga<");
      expect(render([natal({ prize: "Caneca" })])).toContain("Prêmio: <b>Caneca</b>");
      expect(render([natal({ prize: null })])).not.toContain("ot-hero-prize");
    });
    it("o formato é o que o servidor informa; sem a informação, não promete nenhum", () => {
      expect(render([natal()])).toContain("Melhor de 3");
      expect(render([natal({ bestOf: 5 })])).toContain("Melhor de 5");
      const unica = render([natal({ bestOf: 1 })]);
      expect(unica).toContain("Partida única");
      expect(unica).not.toContain("Melhor de");
      expect(render([natal({ bestOf: undefined })])).not.toMatch(/Melhor de|Partida única/);
    });
    it("o horário é o de Brasília, dito na capa e no convite, seja qual for o fuso do aparelho", async () => {
      const before = process.env.TZ;
      try {
        for (const [tz, local] of [["America/Manaus", 17], ["Asia/Tokyo", 6], ["America/Sao_Paulo", 18]] as const) {
          process.env.TZ = tz;
          expect(new Date("2026-12-25T21:00:00.000Z").getHours(), tz).toBe(local); // o fuso do aparelho mudou mesmo
          const html = render([natal()]);
          expect(html, tz).toContain("Sexta, 25/12");
          expect(html, tz).toContain("às 18:00");
          expect(html, tz).toContain("horário de Brasília");
          const out = await share({ share: async () => {} });
          expect(out.shared[0].text, tz).toContain("25/12 às 18:00 (horário de Brasília)");
        }
      } finally { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; }
    });
    it("dentro da capa, cada situação tem uma ação só", () => {
      const fora = render([natal()]);
      expect(fora).toContain('class="ot-hero"');
      expect(fora).toContain("joinOnlineTournament(7)");
      expect(fora).not.toContain("leaveOnlineTournament");
      for (const currentPlayers of [3, 16]) {
        const dentro = render([natal({ joined: true, currentPlayers })]);
        expect(dentro).toContain('class="ot-hero"');
        expect(dentro).toContain("leaveOnlineTournament(7)");
        expect(dentro).not.toContain("joinOnlineTournament");
      }
      const lotado = render([natal({ currentPlayers: 16 })]);
      expect(lotado).toContain('class="ot-hero"');
      expect(lotado).toContain('<div class="ot-full">Vagas esgotadas</div>');
      expect(lotado).not.toMatch(/joinOnlineTournament|leaveOnlineTournament/);
    });
    it("lotado: a capa é a primeira para quem está dentro; quem ficou de fora vê antes o oficial que ainda dá para entrar", () => {
      const fora = render([natal({ currentPlayers: 16 }), anoNovo()]);
      expect(fora.indexOf("Torneio de Mano de Ano Novo")).toBeLessThan(fora.indexOf("Natalino"));
      expect(fora).not.toContain('class="ot-hero"');
      const dentro = render([anoNovo(), natal({ currentPlayers: 16, joined: true })]);
      expect(dentro).toContain('class="ot-hero"');
      expect(dentro.indexOf("Natalino")).toBeLessThan(dentro.indexOf("Torneio de Mano de Ano Novo"));
    });
    it("conta ainda não conferida: a capa aparece, sem oferecer inscrição nem saída; na demora, tentar de novo", () => {
      const pendente = (waitOver: boolean) => {
        const el = { innerHTML: "" };
        new Function("document", "window", "escapeRoomText", "_tournamentFilter", "currentSocketUserId", "list",
          `${listSource()} _tournamentsAs = null; _tournamentsWaitOver = ${waitOver}; renderTournamentsList(list); clearTimeout(_tournamentsClockTimer);`)(
          { getElementById: () => el }, { localUser: { id: 50 } }, escape, "all", () => 50, [natal({ joined: false })]);
        return el.innerHTML;
      };
      for (const waitOver of [false, true]) {
        expect(pendente(waitOver)).toContain('class="ot-hero"');
        expect(pendente(waitOver)).not.toMatch(/joinOnlineTournament|leaveOnlineTournament/);
      }
      expect(pendente(false)).toContain("Conferindo sua inscrição...");
      expect(pendente(true)).toContain("retryOnlineTournaments()");
    });
    it("na hora do sorteio a capa sai e fica o cartão com as inscrições encerradas", () => {
      vi.setSystemTime(new Date("2026-12-25T20:59:59.999Z"));
      expect(render([natal()])).toContain('class="ot-hero"');
      vi.setSystemTime(new Date("2026-12-25T21:00:00.000Z"));
      const fora = render([natal()]);
      expect(fora).not.toContain("ot-hero");
      expect(fora).toContain("Inscrições encerradas");
      expect(fora).not.toContain("joinOnlineTournament");
      expect(render([natal({ joined: true })])).toContain("Você está inscrito. Sorteando a chave...");
    });
    it("editar, cancelar e sortear na capa são só de quem criou; nome e prêmio entram como texto", () => {
      const acoes = ["editOnlineTournament(7)", "cancelOnlineTournament(7)", "startOnlineTournamentManually(7)"];
      const [dono, outro, semConta] = [1, 50, null].map(me => render([natal({ currentPlayers: 16 })], me));
      for (const f of acoes) {
        expect(dono).toContain(f);
        expect(outro).not.toContain(f);
        expect(semConta).not.toContain(f);
      }
      expect(render([natal()], 1)).not.toContain("startOnlineTournamentManually");
      expect(outro).toContain("openPublicTournamentBracket(7)");
      expect(render([natal({ name: "Natal <img src=x>", prize: "<b>p</b>" })])).not.toMatch(/<img|<b>p/);
    });
    it("Criar o meu abre a criação", () => {
      const box = { open: false, scrollIntoView: () => {} };
      new Function("document", `${extractFunction(runtimeSource, "openCreateTournament")} openCreateTournament();`)(
        { getElementById: (id: string) => (id === "ot-create" ? box : null) });
      expect(box.open).toBe(true);
    });

    const SHARE_URL = /var SHARE_PUBLIC_URL = '([^']+)'/.exec(runtimeSource)![1];
    async function share(nav: Record<string, unknown>, id = 7) {
      const out = { shared: [] as any[], copied: [] as string[], prompts: [] as string[], toasts: [] as string[] };
      const real = nav.share as ((d: unknown) => Promise<void>) | undefined;
      const navigator = { ...nav, ...(real ? { share: (d: unknown) => { out.shared.push(d); return real(d); } } : {}),
        ...(nav.clipboard ? { clipboard: { writeText: async (s: string) => { if (nav.clipboard === "nega") throw new Error("negado"); out.copied.push(s); } } } : {}) };
      await new Function("navigator", "SHARE_PUBLIC_URL", "_tournamentsData", "toast", "prompt", `${extractFunction(runtimeSource, "shareOnlineTournament")} return shareOnlineTournament(${id});`)(
        navigator, SHARE_URL, [natal()], (m: string) => out.toasts.push(m), (_l: string, v: string) => out.prompts.push(v));
      return out;
    }
    it("Compartilhar usa o domínio oficial; desistir não faz nada e falha de verdade copia o convite", async () => {
      expect(SHARE_URL).toBe("https://www.trucomeugalo.com.br");
      const falha = (name: string) => async () => { throw Object.assign(new Error(name), { name }); };
      const ok = await share({ share: async () => {}, clipboard: "ok" });
      expect(ok.shared).toEqual([{ title: "Torneio de Mano Natalino", text: expect.stringContaining("Torneio de Mano Natalino"), url: SHARE_URL }]);
      expect(ok.copied).toEqual([]);
      const desistiu = await share({ share: falha("AbortError"), clipboard: "ok" });
      expect([desistiu.copied, desistiu.prompts, desistiu.toasts]).toEqual([[], [], []]);
      const falhou = await share({ share: falha("NotAllowedError"), clipboard: "ok" });
      expect(falhou.copied).toHaveLength(1);
      expect(falhou.copied[0]).toContain(SHARE_URL);
      expect(falhou.toasts).toHaveLength(1);
      expect((await share({ share: falha("DataError"), clipboard: "nega" })).prompts).toHaveLength(1);
      expect((await share({})).prompts).toHaveLength(1);
      expect((await share({ share: async () => {} }, 99)).shared).toEqual([]);
    });
  });

  it("a aba online empilha os blocos (block) e, sem conexão, conecta", () => {
    const run = (tab: string, connected: boolean) => {
      const els: Record<string, any> = {};
      const calls: string[] = [];
      const factory = new Function("document", "loadTourneyHistory", "renderBracketInner", "loadOnlineTournaments", "ensureSocket", "sio", "sioConnected",
        `let _currentTourneyTab = 'piquetes'; ${extractFunction(runtimeSource, "switchTourneyTab")} return switchTourneyTab;`);
      factory({ getElementById: (id: string) => (els[id] ??= { style: {}, classList: { toggle: () => {} } }) },
        () => calls.push("historico"), () => calls.push("chave"), () => calls.push("lista"), () => calls.push("conecta"), connected ? {} : null, connected)(tab);
      return { calls, display: (n: string) => els[`tourney-panel-${n}`].style.display };
    };
    const online = run("online", false);
    expect(online.display("online")).toBe("block");
    expect(online.display("piquetes")).toBe("none");
    expect(online.calls).toEqual(["lista", "conecta"]);
    expect(run("online", true).calls).toEqual(["lista"]);
    for (const outra of ["piquetes", "bracket", "history"]) {
      expect(run(outra, true).display(outra)).toBe("flex");
      expect(run(outra, true).display("online")).toBe("none");
    }
  });
  it("a lista vem antes dos lembretes e da criação, que fica recolhida", () => {
    const at = (s: string) => legacyMarkup.indexOf(s);
    expect(at('id="ot-tournaments-list"')).toBeGreaterThan(at('id="tourney-panel-online"'));
    expect(at('id="ot-push-reminders"')).toBeGreaterThan(at('id="ot-tournaments-list"'));
    expect(at('id="ot-create"')).toBeGreaterThan(at('id="ot-push-reminders"'));
    expect(at('id="ot-name"')).toBeGreaterThan(at('id="ot-create"'));
    expect(legacyMarkup).toContain('<details id="ot-create" class="ot-create">');
  });
  it("Me inscrever sem conta abre o cadastro e não fica esperando conexão", () => {
    const calls: string[] = [];
    const factory = new Function("localStorage", "openModal", "laShowScreen", "toast", "waitForAuth", "sio", "sioConnected", "sioAuthenticated",
      `${extractFunction(runtimeSource, "joinOnlineTournament")} return joinOnlineTournament;`);
    factory({ getItem: () => null }, (m: string) => calls.push(m), (s: string) => calls.push(s), () => {}, () => calls.push("espera"), null, false, false)(7);
    expect(calls).toEqual(["m-auth", "la-register"]);
  });
});

describe("aba 1×1 Online: conta, espera e relógio (ressalvas da auditoria do PR #94)", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-25T20:00:00Z")); });
  afterEach(() => { vi.useRealTimers(); });
  const natal = (over: Record<string, unknown> = {}) => ({
    id: 7, creatorId: 1, name: "Natal", status: "registering", official: true, autoStart: true, joined: false, currentPlayers: 3,
    maxPlayers: 16, currentRound: 0, players: [], scheduledStartAt: "2026-12-25T21:00:00Z", ...over,
  });
  /** O cliente inteiro da lista, com conexão, conta e tela de mentira. */
  function cliente({ me = 50 as number | null, conectado = true, autenticado = true, aberta = true, filtro = "all" } = {}) {
    const el = { innerHTML: "" };
    const pedidos: Array<(res?: any) => void> = [];
    const calls: string[] = [];
    const st = { me, conectado, autenticado, aberta };
    const api = new Function("document", "window", "escapeRoomText", "st", "emit", "calls", `
      let _tournamentsData = []; const _tournamentFilter = ${JSON.stringify(filtro)}, _currentTourneyTab = "online";
      let sio = { emit }, sioConnected = st.conectado, sioAuthenticated = st.autenticado, sioAuthUserId = st.autenticado ? st.me : null;
      const currentSocketUserId = () => st.me;
      const refreshTournamentReminderControl = () => {};
      const ensureSocket = () => { calls.push("conecta"); };
      const _sioDoAuth = () => { calls.push("entra na conta"); };
      ${listSource()}
      return {
        carregar: loadOnlineTournaments, tentar: retryOnlineTournaments, esquecer: forgetTournamentsOfAccount,
        desenhar: () => renderTournamentsList(_tournamentsData), // o que filterTournaments faz depois de trocar o filtro
        entrou() { sioAuthenticated = true; sioAuthUserId = st.me; },
        caiu() { sioAuthenticated = false; sioAuthUserId = null; },
      };`)(
      { getElementById: (id: string) => (id === "tournament-scr" ? { classList: { contains: () => st.aberta } } : el) },
      { localUser: me === null ? null : { id: me } }, String, st, (_e: string, _p: unknown, cb: (r: any) => void) => pedidos.push(cb), calls);
    return { api, el, pedidos, calls, st };
  }

  it("consulta de antes da entrada na conta não oferece inscrição nem saída; a de depois, sim", () => {
    const c = cliente({ autenticado: false });
    c.api.carregar();
    c.pedidos[0]({ tournaments: [natal()] });
    expect(c.el.innerHTML).toContain("Conferindo sua inscrição");
    expect(c.el.innerHTML).toContain("Natal");
    expect(c.el.innerHTML).not.toMatch(/joinOnlineTournament|leaveOnlineTournament/);
    c.api.entrou();
    c.api.carregar();
    c.pedidos[1]({ tournaments: [natal({ joined: true })] });
    expect(c.el.innerHTML).toContain("leaveOnlineTournament(7)");
  });
  it("visitante sem conta vê a lista e o Me inscrever na primeira resposta", () => {
    const c = cliente({ me: null, autenticado: false });
    c.api.carregar();
    c.pedidos[0]({ tournaments: [natal()] });
    expect(c.el.innerHTML).toContain("joinOnlineTournament(7)");
  });
  it("volta de uma queda: a resposta sem conta não troca o que já se sabia da minha inscrição", () => {
    const c = cliente();
    c.api.carregar();
    c.pedidos[0]({ tournaments: [natal({ joined: true })] });
    c.api.caiu();
    c.api.carregar();
    c.pedidos[1]({ tournaments: [natal()] });
    expect(c.el.innerHTML).toContain("Você está inscrito");
  });
  it("troca de conta com a aba aberta: a lista da conta anterior sai e a resposta atrasada dela não volta", () => {
    const c = cliente();
    c.api.carregar();
    c.pedidos[0]({ tournaments: [natal({ joined: true })] });
    c.api.carregar();
    c.api.esquecer();
    c.st.me = 51;
    c.pedidos[1]({ tournaments: [natal({ joined: true })] });
    vi.advanceTimersByTime(1);
    expect(c.el.innerHTML).toContain("Buscando campeonatos");
    expect(c.el.innerHTML).not.toContain("inscrito");
    const fechada = cliente({ aberta: false });
    fechada.api.esquecer();
    vi.advanceTimersByTime(1);
    expect(fechada.pedidos).toHaveLength(0);
  });
  it("sem conexão ou sem resposta, em 10 s aparece Tentar de novo, que conecta; a resposta tardia ainda vale", () => {
    const semRede = cliente({ conectado: false, autenticado: false });
    semRede.api.carregar();
    vi.advanceTimersByTime(9_999);
    expect(semRede.el.innerHTML).toContain("Buscando campeonatos");
    vi.advanceTimersByTime(1);
    expect(semRede.el.innerHTML).toContain("retryOnlineTournaments()");
    semRede.api.tentar();
    expect(semRede.calls).toEqual(["conecta"]);
    expect(semRede.el.innerHTML).toContain("Buscando campeonatos");

    const muda = cliente();
    muda.api.carregar();
    vi.advanceTimersByTime(10_000);
    expect(muda.el.innerHTML).toContain("Tentar de novo");
    muda.pedidos[0]({ tournaments: [natal()] });
    expect(muda.el.innerHTML).toContain("joinOnlineTournament(7)");
  });
  it("conta que não confirma: em 10 s oferece tentar de novo, que entra na conta outra vez", () => {
    const c = cliente({ autenticado: false });
    c.api.carregar();
    c.pedidos[0]({ tournaments: [natal()] });
    vi.advanceTimersByTime(10_000);
    expect(c.el.innerHTML).toContain("Não deu para conferir sua inscrição");
    c.api.tentar();
    expect(c.calls).toEqual(["entra na conta"]);
    expect(c.el.innerHTML).not.toMatch(/joinOnlineTournament|leaveOnlineTournament/);
  });
  it("erro na consulta: sem lista oferece tentar de novo; com lista, ela continua com aviso até a próxima resposta", () => {
    const c = cliente();
    c.api.carregar();
    c.pedidos[0]({ error: "falhou" });
    expect(c.el.innerHTML).toContain("Tentar de novo");
    c.api.carregar();
    c.pedidos[1]({ tournaments: [natal()] });
    const antes = c.el.innerHTML;
    expect(antes).not.toContain("ot-stale");
    c.api.carregar();
    c.pedidos[2]({ error: "falhou" });
    expect(c.el.innerHTML).toMatch(/^<div class="ot-stale".*retryOnlineTournaments\(\)/);
    expect(c.el.innerHTML.endsWith(antes)).toBe(true);
    c.api.tentar();
    expect(c.el.innerHTML).toBe(antes);
    c.pedidos[3]({ tournaments: [natal()] });
    vi.advanceTimersByTime(10_000);
    expect(c.el.innerHTML).toBe(antes);
  });
  it("lista na tela e consulta sem resposta: em 10 s avisa; a resposta tardia tira o aviso", () => {
    const c = cliente();
    c.api.carregar();
    c.pedidos[0]({ tournaments: [natal()] });
    c.api.carregar();
    vi.advanceTimersByTime(9_999);
    expect(c.el.innerHTML).not.toContain("ot-stale");
    vi.advanceTimersByTime(1);
    expect(c.el.innerHTML).toContain("ot-stale");
    expect(c.el.innerHTML).toContain("joinOnlineTournament(7)");
    c.pedidos[1]({ tournaments: [natal({ currentPlayers: 16 })] });
    expect(c.el.innerHTML).not.toContain("ot-stale");
    expect(c.el.innerHTML).toContain("Vagas esgotadas");
  });
  it("filtro sem resultado: a hora marcada continua sendo acompanhada", () => {
    const c = cliente({ filtro: "active" });
    c.api.carregar();
    c.pedidos[0]({ tournaments: [natal()] });
    expect(c.el.innerHTML).toContain("Nenhum campeonato em andamento");
    vi.advanceTimersByTime(3_600_500);
    expect(c.pedidos).toHaveLength(2);
    c.pedidos[1]({ tournaments: [natal({ status: "active" })] });
    expect(c.el.innerHTML).toContain("Em andamento, rodada 1");
  });
  it("filtro sem resultado e consulta que falha: avisa que a lista é antiga e oferece tentar de novo", () => {
    const c = cliente({ filtro: "active" });
    c.api.carregar();
    c.pedidos[0]({ tournaments: [natal()] });
    const antes = c.el.innerHTML;
    expect(antes).toContain("Nenhum campeonato em andamento no momento");
    expect(antes).not.toContain("ot-stale");
    const avisa = () => {
      expect(c.el.innerHTML).toMatch(/^<div class="ot-stale"[^>]*><span>Não deu para atualizar a lista\.<\/span>.*retryOnlineTournaments\(\)/);
      expect(c.el.innerHTML).toContain("Nenhum campeonato em andamento na última lista que chegou");
      expect(c.el.innerHTML).not.toContain("no momento");
    };
    c.api.carregar(); // sem resposta
    vi.advanceTimersByTime(10_000);
    avisa();
    c.api.tentar();
    expect(c.el.innerHTML).toBe(antes);
    c.pedidos[2]({ error: "falhou" });
    avisa();
    c.api.tentar();
    c.pedidos[3]({ tournaments: [natal({ status: "active" })] });
    expect(c.el.innerHTML).toContain("Em andamento, rodada 1");
    expect(c.el.innerHTML).not.toContain("ot-stale");
  });
  it("sem lista nenhuma e consulta que falhou: trocar o filtro não vira 'nenhum campeonato'", () => {
    const c = cliente();
    c.api.carregar();
    c.pedidos[0]({ error: "falhou" });
    c.api.desenhar();
    expect(c.el.innerHTML).toContain("Não foi possível buscar os campeonatos agora");
    expect(c.el.innerHTML).toContain("retryOnlineTournaments()");
    c.api.tentar();
    c.pedidos[1]({ tournaments: [] });
    c.api.desenhar();
    expect(c.el.innerHTML).toContain("Nenhum campeonato aberto no momento");
  });
  it("tela parada: na hora marcada a inscrição fecha sozinha e a chave é consultada até sair", () => {
    const c = cliente();
    c.api.carregar();
    c.pedidos[0]({ tournaments: [natal()] });
    vi.advanceTimersByTime(3_599_000);
    expect(c.el.innerHTML).toContain("joinOnlineTournament(7)");
    vi.advanceTimersByTime(1_500);
    expect(c.el.innerHTML).toContain("Inscrições encerradas");
    expect(c.pedidos).toHaveLength(2);
    c.pedidos[1]({ tournaments: [natal()] });
    vi.advanceTimersByTime(15_000);
    expect(c.pedidos).toHaveLength(3);
    c.pedidos[2]({ tournaments: [natal({ status: "active" })] });
    expect(c.el.innerHTML).toContain("Em andamento, rodada 1");
    vi.advanceTimersByTime(3_600_000);
    expect(c.pedidos).toHaveLength(3);
  });
  it("sorteio que não sai: para de consultar depois de 10 min; fora da tela não consulta", () => {
    const c = cliente();
    c.api.carregar();
    c.pedidos[0]({ tournaments: [natal({ scheduledStartAt: new Date(Date.now() + 1000).toISOString() })] });
    for (let i = 0; i < 80; i += 1) { vi.advanceTimersByTime(15_000); c.pedidos.at(-1)!({ tournaments: [natal({ scheduledStartAt: "2026-12-25T20:00:01Z" })] }); }
    expect(c.pedidos.length).toBeGreaterThan(30);
    expect(c.pedidos.length).toBeLessThan(45);
    const saiu = cliente({ aberta: false });
    saiu.api.carregar();
    saiu.pedidos[0]({ tournaments: [natal({ scheduledStartAt: new Date(Date.now() + 1000).toISOString() })] });
    vi.advanceTimersByTime(60_000);
    expect(saiu.pedidos).toHaveLength(1);
  });
  it("ordem: o oficial lotado ou encerrado não passa na frente, a não ser para quem está nele", () => {
    const oficialNaFrente = (over: Record<string, unknown>) => {
      const c = cliente();
      c.api.carregar();
      c.pedidos[0]({ tournaments: [natal({ id: 1, official: false, name: "Um comum" }), natal({ id: 2, name: "O da casa", ...over })] });
      return c.el.innerHTML.indexOf("O da casa") < c.el.innerHTML.indexOf("Um comum");
    };
    expect(oficialNaFrente({})).toBe(true);
    expect(oficialNaFrente({ currentPlayers: 16 })).toBe(false);
    expect(oficialNaFrente({ scheduledStartAt: "2026-12-25T19:59:00Z" })).toBe(false);
    expect(oficialNaFrente({ currentPlayers: 16, joined: true })).toBe(true);
    expect(oficialNaFrente({ scheduledStartAt: "2026-12-25T19:59:00Z", joined: true })).toBe(true);
  });
});

describe("tela Ver chave (executa as funções reais)", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function tela() {
    const nos = new Map<string, any>();
    const no = (id: string) => {
      const classes = new Set<string>();
      if (!nos.has(id)) nos.set(id, { id, innerHTML: "", textContent: "", style: { removeProperty() {} }, insertAdjacentElement() {},
        classList: { add: (c: string) => { classes.add(c); if (c === "on") idas.push(id); }, remove: (c: string) => classes.delete(c) } });
      return nos.get(id);
    };
    const idas: string[] = [];
    const doc = { hidden: false, getElementById: no, querySelectorAll: () => [...nos.values()] };
    const pedidos: Array<{ id: number; responder: (d: unknown) => Promise<void>; falhar: () => Promise<void> }> = [];
    const ouvinte = (nome: string) => {
      const achado = runtimeSource.match(new RegExp(`sio\\.on\\('${nome}', (\\(data\\) => \\{[\\s\\S]*?\\n  \\})\\);`));
      expect(achado, `ouvinte de ${nome}`).not.toBeNull();
      return achado![1];
    };
    const avisos: string[] = [];
    const api = new Function("document", "window", "switchTourneyTab", "trpcQuery", "console", "toast", `
      var _currentBracketTournamentId = null, _bracketAutoRefreshTimer = null, _bracketVisit = 0, _bracketAsked = 0, _bracketShown = 0;
      let _tournamentsData = [];
      const cpuSaveLeft = () => {}, renderHome = () => {}, SFX = { click() {} }, renderTournamentsList = () => {};
      ${["show", "escapeRoomText", "tournamentSeriesWins", "openTournamentBracket", "leaveTournamentBracket", "closeTournamentBracket", "renderTournamentBracket", "renderTournamentWalkoverControls"].map(n => extractFunction(runtimeSource, n)).join("\n")}
      async ${extractFunction(runtimeSource, "loadTournamentBracket")}
      return { abrir: openTournamentBracket, voltar: closeTournamentBracket, ir: show, aviso: ${ouvinte("tournament_bracket_updated")},
        resultado: ${ouvinte("tournament_match_result")}, cancelado: ${ouvinte("tournament_cancelled")} };`)(
      doc, {},
      (aba: string) => idas.push(`aba ${aba}`),
      (_rota: string, { tournamentId }: { tournamentId: number }) => new Promise((ok, erro) => pedidos.push({
        id: tournamentId,
        responder: async d => { ok(d); await vi.advanceTimersByTimeAsync(0); },
        falhar: async () => { erro(new Error("sem rede")); await vi.advanceTimersByTimeAsync(0); },
      })),
      { error() {}, warn() {} }, (texto: string) => avisos.push(texto),
    );
    return { api, pedidos, idas, avisos, doc, chave: () => no("tb-bracket").innerHTML as string };
  }
  const jogo = (over: Record<string, unknown> = {}) => ({ p1UserId: 1, p1Name: "Juca", p2UserId: 2, p2Name: "Anderson", winnerId: null, status: "pending", bestOf: 3, games: [], roomCode: "ABCD", ...over });
  const chave = (over: Record<string, unknown> = {}) => ({ id: 7, name: "Natalino", status: "active", players: [], maxPlayers: 16, totalRounds: 3, currentRoundIndex: 0, rounds: [[jogo()]], ...over });
  const rodadas = (html: string) => [...html.matchAll(/margin-bottom:\.5rem;white-space:nowrap">\s*([^<]*?)\s*<\/div>/g)].map(m => m[1].replace("🔴 ", ""));

  it("em andamento, o nome da rodada sai do total sorteado: a 1ª de três é Quartas, não Final", async () => {
    const t = tela();
    t.api.abrir(7);
    await t.pedidos[0].responder(chave());
    expect(rodadas(t.chave())).toEqual(["Quartas"]);
    t.api.abrir(7);
    await t.pedidos[1].responder(chave({ currentRoundIndex: 2, rounds: [[jogo()], [jogo()], [jogo()]] }));
    expect(rodadas(t.chave())).toEqual(["Quartas", "Semifinal", "Final"]);
    t.api.abrir(7);
    await t.pedidos[2].responder(chave({ totalRounds: 4 }));
    expect(rodadas(t.chave())).toEqual(["Oitavas"]);
  });
  it("encerrado, a última rodada jogada é a final, mesmo que o previsto fosse maior", async () => {
    const t = tela();
    t.api.abrir(7);
    await t.pedidos[0].responder(chave({ status: "completed", totalRounds: 4, currentRoundIndex: 1, rounds: [[jogo(), jogo()], [jogo({ winnerId: 1, winnerName: "Juca", status: "done" })]] }));
    expect(rodadas(t.chave())).toEqual(["Semifinal", "Final"]);
  });
  it("folga em português; série em andamento com o placar dela e sem vencedor; W.O. sem partida não mostra 0 a 0", async () => {
    const t = tela();
    t.api.abrir(7);
    await t.pedidos[0].responder(chave({ rounds: [[jogo({ p2UserId: null, p2Name: "BYE", winnerId: 1, status: "bye" })]] }));
    expect(t.chave()).toContain("Folga: avança direto");
    expect(t.chave()).not.toContain("BYE");
    const selos = () => [...t.chave().matchAll(/margin-left:\.35rem">(\d)<\/span>/g)].map(m => m[1]);
    t.api.abrir(7);
    await t.pedidos[1].responder(chave({ rounds: [[jogo({ games: [{ winnerId: 2 }] })]] }));
    expect(selos()).toEqual(["0", "1"]);
    expect(t.chave()).not.toContain("line-through");
    expect(t.chave()).not.toContain("🏆");
    t.api.abrir(7);
    await t.pedidos[2].responder(chave({ rounds: [[jogo({ winnerId: 1, status: "done", decisionReason: "walkover" })]] }));
    expect(selos()).toEqual([]);
    expect(t.chave()).toContain("Classificado por W.O.");
    t.api.abrir(7);
    await t.pedidos[3].responder(chave({ rounds: [[jogo({ winnerId: 1, status: "done", decisionReason: "walkover", games: [{ winnerId: 2 }] })]] }));
    expect(selos()).toEqual(["0", "1"]);
  });
  it("nome do jogador entra como texto, também na dica", async () => {
    const t = tela();
    t.api.abrir(7);
    await t.pedidos[0].responder(chave({ rounds: [[jogo({ p1Name: '"><img src=x onerror=alert(1)>' })]] }));
    expect(t.chave()).not.toContain("<img");
    expect(t.chave()).toContain('title="&quot;&gt;&lt;img');
  });
  it("aviso do servidor: busca a chave que está aberta e ignora a de outro torneio", async () => {
    const t = tela();
    t.api.abrir(7);
    t.api.aviso({ tournamentId: 8, bracketData: { rounds: [] } });
    expect(t.pedidos).toHaveLength(1);
    t.api.aviso({ tournamentId: 7, bracketData: { rounds: [] } });
    expect(t.pedidos.map(p => p.id)).toEqual([7, 7]);
  });
  it("aberta, consulta a cada 8 s; com o aparelho em segundo plano espera; ao sair da tela para", () => {
    const t = tela();
    t.api.abrir(7);
    vi.advanceTimersByTime(16_000);
    expect(t.pedidos).toHaveLength(3);
    t.doc.hidden = true;
    vi.advanceTimersByTime(16_000);
    expect(t.pedidos).toHaveLength(3);
    t.doc.hidden = false;
    vi.advanceTimersByTime(8_000);
    expect(t.pedidos).toHaveLength(4);
    t.api.ir("online-game");
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(16_000);
    expect(t.pedidos).toHaveLength(4);
  });
  it("saiu da chave sem usar Voltar: aviso do servidor não consulta, não avisa nem muda a tela em que a pessoa está", async () => {
    const t = tela();
    t.api.abrir(7);
    await t.pedidos[0].responder(chave());
    t.api.aviso({ tournamentId: 7 });
    t.api.ir("online-game"); // a partida começou com a segunda consulta ainda no caminho
    const antes = t.chave();
    await t.pedidos[1].responder(chave({ rounds: [[jogo({ p1Name: "Atrasada" })]] }));
    expect(t.chave()).toBe(antes);
    t.api.aviso({ tournamentId: 7 });
    t.api.resultado({ tournamentId: 7 });
    expect(t.pedidos).toHaveLength(2);
    expect(t.avisos).toEqual([]);
    t.api.cancelado({ tournamentId: 7 });
    expect(t.idas).toEqual(["tournament-bracket", "online-game"]);
    // De volta à chave, os avisos valem outra vez.
    t.api.abrir(7);
    t.api.resultado({ tournamentId: 7 });
    expect(t.pedidos).toHaveLength(4);
    expect(t.avisos).toContain("🏆 Resultado registrado! Chave atualizada.");
  });
  it("abrir A, B e A de novo: a resposta da primeira visita não entra na tela", async () => {
    const t = tela();
    const com = (nome: string) => chave({ rounds: [[jogo({ p1Name: nome })]] });
    t.api.abrir(7);
    t.api.abrir(9);
    t.api.abrir(7);
    await t.pedidos[0].responder(com("Primeira visita"));
    await t.pedidos[1].responder(com("Do nove"));
    expect(t.chave()).toBe("");
    await t.pedidos[2].responder(com("Visita de agora"));
    expect(t.chave()).toContain("Visita de agora");
    // O mesmo ao sair e voltar para a mesma chave.
    vi.advanceTimersByTime(8_000);
    t.api.ir("home");
    t.api.abrir(7);
    await t.pedidos[3].responder(com("De antes de sair"));
    expect(t.chave()).toContain("Visita de agora");
  });
  it("nome comprido: só o nome encolhe; o placar da série e o da partida ficam fora do trecho cortado", async () => {
    const t = tela();
    const nome = "Nome Comprido Que Não Cabe No Cartão Da Chave";
    /** Cada lado do confronto: o que está dentro do trecho que ganha reticências e o que vem depois dele. */
    const lados = () => [...t.chave().matchAll(/<div title="[^"]*" style="display:flex;[^"]*">\s*<span style="min-width:0;[^"]*text-overflow:ellipsis;[^"]*">([^<]*)<\/span>(.*)/g)]
      .map(m => ({ nome: m[1], fora: [...m[2].matchAll(/<span style="flex:none;[^"]*">([^<]*)<\/span>/g)].map(x => x[1]) }));
    t.api.abrir(7);
    await t.pedidos[0].responder(chave({ rounds: [[jogo({ p1Name: nome, p2Name: nome, games: [{ winnerId: 1 }, { winnerId: 2 }] })]] }));
    expect(lados()).toEqual([{ nome, fora: ["1"] }, { nome, fora: ["1"] }]);
    t.api.abrir(7);
    await t.pedidos[1].responder(chave({ rounds: [[jogo({ p1Name: nome, p2Name: nome, bestOf: 1, winnerId: 2, status: "done", scoreP1: 7, scoreP2: 18 })]] }));
    expect(lados()).toEqual([{ nome, fora: [] }, { nome: `🏆 ${nome}`, fora: ["7×18"] }]);
  });
  it("resposta atrasada não troca a mais nova nem a chave de outro torneio; falha mantém a tela", async () => {
    const t = tela();
    const com = (nome: string) => chave({ rounds: [[jogo({ p1Name: nome })]] });
    t.api.abrir(7);
    vi.advanceTimersByTime(8_000);
    await t.pedidos[1].responder(com("Nova"));
    await t.pedidos[0].responder(com("Antiga"));
    expect(t.chave()).toContain("Nova");
    vi.advanceTimersByTime(8_000);
    await t.pedidos[2].falhar();
    expect(t.chave()).toContain("Nova");
    vi.advanceTimersByTime(8_000);
    t.api.abrir(9);
    await t.pedidos[3].responder(com("Do outro torneio"));
    expect(t.chave()).toContain("Nova");
    await t.pedidos[4].responder(com("Do nove"));
    expect(t.chave()).toContain("Do nove");
  });
  it("rede lenta: resposta que demora mais que 8 s ainda aparece", async () => {
    const t = tela();
    t.api.abrir(7);
    vi.advanceTimersByTime(20_000);
    await t.pedidos[0].responder(chave({ rounds: [[jogo({ p1Name: "Demorada" })]] }));
    expect(t.chave()).toContain("Demorada");
  });
  it("Voltar leva à lista de campeonatos e para de consultar", () => {
    const t = tela();
    t.api.abrir(7);
    t.api.voltar();
    expect(t.idas).toEqual(["tournament-bracket", "tournament-scr", "aba online"]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
