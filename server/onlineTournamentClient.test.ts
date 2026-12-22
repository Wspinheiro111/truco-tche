import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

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
    expect(legacyMarkup).toContain("Torneio de Mano Natalino");
  });
  it("escolhe o torneio aberto de início mais próximo e exige conta", () => {
    expect(clientSource).toContain("function pickFeaturedTournament");
    expect(clientSource).toMatch(/function openFeaturedTournament[\s\S]{0,500}la-register/);
    expect(clientSource).toMatch(/function openFeaturedTournament[\s\S]{0,1800}joinOnlineTournament\(featured\.id\)/);
    expect(clientSource).toContain("t.official === true");
    expect(clientSource).toMatch(/function openFeaturedTournament[\s\S]{0,1500}window\.confirm/);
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

describe("listagem de campeonatos: respostas fora de ordem (comportamento, não texto)", () => {
  function harness() {
    const callbacks: Array<(res: any) => void> = [];
    const rendered: any[][] = [];
    const body = `${extractFunction(runtimeSource, "loadOnlineTournaments")}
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

describe("botão da Home: mensagem quando não há torneio aberto", () => {
  it("distingue torneio já iniciado, terminado, lotado e ainda não aberto", () => {
    const body = extractFunction(runtimeSource, "openFeaturedTournament");
    expect(body).toContain("já começou");
    expect(body).toContain("já terminou");
    expect(body).toContain("lotadas ou encerradas");
    expect(body).toContain("ainda não abriram");
  });
});
