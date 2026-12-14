import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const legacyMarkupModule = readFileSync(resolve(process.cwd(), "client/src/game/legacyMarkup.ts"), "utf8");
const legacyMarkup = JSON.parse(legacyMarkupModule.replace(/^export const legacyMarkup = /, "").trim().replace(/;$/, "")) as string;
const html = [
  readFileSync(resolve(process.cwd(), "client/src/game/game.css"), "utf8"),
  legacyMarkup,
  readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8"),
].join("\n");

describe("gameplay visual contract", () => {
  it("keeps the full player hand responsive without clipping card containers", () => {
    expect(html).toContain("width:clamp(54px,18vw,82px)");
    expect(html).toContain("height:clamp(82px,26vw,122px)");
    expect(html).toContain("#online-game .hand,#p-hand");
    expect(html).toContain("overflow:visible");
    expect(html).toContain("@media (max-width:390px)");
  });

  it("retains a resolved online trick with both cards and a visible winner result", () => {
    expect(html).toContain('id="og-trick-result"');
    expect(html).toContain("showOnlineResolvedTrick(data)");
    expect(html).toContain("const tableCards = state.table && state.table.length ? state.table : (resolvedTrick ? resolvedTrick.cards : [])");
    expect(html).toContain("Você ganhou a vaza");
    expect(html).toContain("Adversário ganhou a vaza");
  });

  it("deixa as cartas jogáveis acessíveis por Tab, Enter e Espaço e tira do foco as que não podem ser jogadas", () => {
    expect(html).toContain("function bindPlayableCard(el, playable, onPlay)");
    expect(html).toContain("el.tabIndex=0;");
    expect(html).toContain("el.tabIndex=-1;");
    expect(html).toContain("if(e.key!=='Enter'&&e.key!==' '&&e.key!=='Spacebar')return;");
    // PR #67: a ordem mostrada é só visual; a jogada acha o índice real pelo id da carta mostrada.
    expect(html).toContain("bindPlayableCard(d, can, ()=>humanPlay(TT_G.pHand.findIndex(c=>c.id===card.id)));");
    expect(html).toContain("bindPlayableCard(d, playable, () => {");
    expect(html).toContain("allCards.forEach(c => { c.classList.add('dis'); bindPlayableCard(c, false); });");
  });

  it("mantém na mesa por assentos a última vaza concluída quando a mão termina no meio de outra vaza", () => {
    expect(html).toContain("const showLastTrick = state.roundWins.length > 0 && lastTrickCards.length > 0 && (!state.table.length || handClosed);");
    expect(html).toContain("const played = showLastTrick ? lastTrickCards : state.table;");
  });

  it("tem a marcação das telas que o runtime abre", () => {
    const ids = new Set([...legacyMarkup.matchAll(/id="([^"]+)"/g)].map(m => m[1]));
    for (const id of ["m-go", "go-score", "shop-scr", "shop-content", "regional-scr", "region-grid", "admin-scr", "admin-sponsor-list",
      "admin-tab-monitoring", "m-sponsor-form", "m-delete-user", "m-history", "hist-list", "coach-overlay", "ob-overlay", "replay-scr", "first-tip"]) {
      expect(ids.has(id), id).toBe(true);
    }
    for (const target of html.matchAll(/show\('([\w-]+)'\)/g)) expect(ids.has(target[1]), target[1]).toBe(true);
  });

  it("reconcilia rapidamente o estado persistido entre instâncias durante a espera e após ações", () => {
    expect(html).toContain("const ONLINE_STATE_SYNC_WAITING_MS = 700");
    expect(html).toContain("const ONLINE_STATE_SYNC_PLAYING_MS = 1200");
    expect(html).toContain("function syncOnlineStateNow()");
    expect(html).toContain("sioGameActive ? ONLINE_STATE_SYNC_PLAYING_MS : ONLINE_STATE_SYNC_WAITING_MS");
    expect(html).toContain("function emitOnlineGameplayAction(type, payload, callback)");
    expect(html).toContain("sio.emit('team_play_card', payload, callback)");
    expect(html).toContain("emitOnlineGameplayAction('play_card', { cardId: card.id }");
    expect(html).toContain("syncOnlineStateNow();");
  });

  it("mantém a mesa com placar superior e controles laterais no desktop, preservando ações acessíveis no mobile", () => {
    expect(html).toContain("<div class=\"og-hdr\">");
    expect(html).toContain("position:absolute;");
    expect(html).toContain("transform:translateY(-38%)");
    expect(html).toContain("@media (max-width:820px)");
    expect(html).toContain(".og-action-btns{flex-direction:row");
    expect(html).toContain("padding:.4rem clamp(.4rem,13vw,11rem) .4rem .4rem");
  });

  it("expõe uma auditoria objetiva para a mesa mobile com placar, ações, mão e vaza dentro do viewport", () => {
    expect(html).toContain("function auditOnlineMobileLayout()");
    expect(html).toContain("scoreVisible: withinViewport(score)");
    expect(html).toContain("actionsVisible: withinViewport(actions)");
    expect(html).toContain("handVisible: withinViewport(hand)");
    expect(html).toContain("tableVisible: withinViewport(table)");
    expect(html).toContain("cardsVisible: cards.length === 3 && cards.every(withinViewport)");
    expect(html).toContain('document.body.dataset.onlineLayoutAudit = JSON.stringify(result)');
  });

  it("usa a coleção fornecida de avatares sem repetir os dois jogadores da mesma partida", () => {
    expect(html).toContain("const ONLINE_GAME_AVATARS = [");
    expect(html).toContain("brabao-apartamento_bc25f853.png");
    expect(html).toContain("churrasqueiro_052a93c8.png");
    expect(html).toContain("ONLINE_GAME_AVATARS[role === 'p2' ? secondIndex : firstIndex]");
    expect(html).toContain("const secondIndex = (firstIndex + 1) % ONLINE_GAME_AVATARS.length");
  });

  it("mostra um indicador acessível de presença para o adversário", () => {
    expect(html).toContain(".og-presence.online");
    expect(html).toContain(".og-presence.reconnecting");
    expect(html).toContain(".og-presence.offline");
    expect(html).toContain("window._ogOpponentPresence = 'reconnecting'");
    expect(html).toContain("window._ogOpponentPresence = 'online'");
    expect(html).toContain("window._ogOpponentPresence = 'offline'");
  });
});
