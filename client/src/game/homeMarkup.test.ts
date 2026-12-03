import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { legacyMarkup } from "./legacyMarkup";

// Contrato do Início novo. O jogo antigo (game-runtime.js) escreve na Home por
// id, sem conferir se o nó existe, e os testes manuais de ponta a ponta acham
// os botões por texto e por seletor. Estes testes prendem o que não pode
// sumir nem duplicar quando alguém mexer na marcação ou no estilo.

const root = process.cwd();
const rawModule = readFileSync(resolve(root, "client/src/game/legacyMarkup.ts"), "utf8");
const css = readFileSync(resolve(root, "client/src/game/home.css"), "utf8");
const artDir = resolve(root, "client/public/arte/home");

const END = '<section class="scr" id="ai-selection"';
const home = legacyMarkup.slice(0, legacyMarkup.indexOf(END));

function count(text: string, piece: string): number {
  return text.split(piece).length - 1;
}

/** A tag de abertura do elemento com esse id. */
function openTag(id: string): string {
  const match = new RegExp(`<[a-z0-9]+[^>]*\\sid="${id}"[^>]*>`).exec(legacyMarkup);
  if (!match) throw new Error(`id não encontrado: ${id}`);
  return match[0];
}

/** O que vem dentro do elemento, quando ele só tem texto. */
function textOnlyContent(id: string): string | null {
  const tag = openTag(id);
  const from = legacyMarkup.indexOf(tag) + tag.length;
  const next = legacyMarkup.indexOf("<", from);
  return legacyMarkup.startsWith("</", next) ? legacyMarkup.slice(from, next) : null;
}

/** Ids em que o jogo antigo escreve ou que ele mostra e esconde. */
const RUNTIME_IDS = [
  "home", "pb-name", "pb-lv", "pb-wins", "pb-coins", "pb-xp", "pb-pilas",
  "home-auth-cta", "home-auth-logged", "hcl-name", "hcl-info",
  "header-online-count", "online-badge",
  "home-active-rooms", "home-active-rooms-count", "home-active-rooms-list",
  "notification-unread-badge", "admin-btn",
];

/** Ids novos, preenchidos pelo módulo homeLive ou usados para acessibilidade. */
const NEW_IDS = [
  "hm-hello-name", "hm-xp", "hm-xp-fill", "hm-xp-txt", "hm-stats", "hm-wins", "hm-wins-lb", "hm-rate", "hm-streak",
  "hm-streak-lb", "hm-last", "hm-last-av", "hm-last-when", "hm-last-score", "hm-last-res", "hm-last-vs",
  "hm-modes-t", "hm-more-t", "hm-guest-prof",
];

const PILAS_CLICK = "show('shop-scr');shopTab('pilas',document.querySelector('[onclick*=pilas]'))";

/** A pílula dos Pilas é um span: Enter e Espaço precisam clicar por ela. */
const PILAS_KEY = "if(event.key==='Enter'||event.key===' '){event.preventDefault();this.click()}";

/** Todos os cliques da Home, um por botão, na ordem da marcação (atalhos, Pilas, corpo). Nenhum caminho novo de jogo. */
const CLICKS = [
  "openOnlineLobby()",
  "show('tournament-scr');renderTournament()",
  "show('history-scr');renderHistory()",
  "show('profile-scr')",
  PILAS_CLICK,
  "openModal('m-auth');laShowScreen('la-register')",
  "openModal('m-auth');laShowScreen('la-login')",
  "openModal('m-auth');laShowScreen('la-logged')",
  "openAISelection()",
  "openOnlineLobby()",
  "openInPersonTableScreen()",
  "openOnlineLobby()",
  "startTournament()",
  "openAISelection()",
  "show('tutorial-scr')",
  "show('rules-scr')",
  "show('ranking-scr');renderRanking()",
  "show('regional-scr');renderRegional()",
  "toast('Conquistas em breve, tchê! 🏆','info')",
  "show('shop-scr');loadServerPurchases();renderShop()",
  "openFriendsScreen()",
  "openNotificationsCenter()",
  "openModal('m-auth');renderAuthModal()",
  "openSettings()",
  "cycleLang()",
  "toggleTheme()",
  "show('admin-scr');loadAdminSponsors()",
  "openLegalScreen()",
];

describe("marcação do Início", () => {
  it("o arquivo continua sendo uma linha só, gerada por JSON.stringify", () => {
    // Em Windows o git pode entregar o arquivo com fim de linha CRLF.
    expect(rawModule.replace(/\r\n/g, "\n")).toBe(`export const legacyMarkup = ${JSON.stringify(legacyMarkup)};\n`);
  });

  it("a Home abre o documento, ligada e com o visual novo", () => {
    expect(legacyMarkup.startsWith('<!-- ══ HOME ══ -->\n<div id="home" class="scr on hm">')).toBe(true);
    expect(home.length).toBeGreaterThan(5000);
    expect(count(legacyMarkup, END)).toBe(1);
  });

  it("cada id que o jogo usa existe uma vez só", () => {
    for (const id of [...RUNTIME_IDS, ...NEW_IDS]) {
      expect(count(legacyMarkup, `id="${id}"`), id).toBe(1);
      expect(count(home, `id="${id}"`), id).toBe(1);
    }
  });

  it("toda tag da Home é escrita do jeito que estes testes enxergam: nome minúsculo e valor entre aspas duplas", () => {
    // Os testes abaixo procuram `id="..."`, `onclick="..."` etc. Uma tag escrita de outro jeito
    // (aspas simples, maiúscula, sem aspas, atributo colado no anterior) funcionaria no navegador
    // e passaria despercebida por eles.
    const tags = [...home.matchAll(/<[a-zA-Z][^>]*>/g)].map(match => match[0]);
    expect(tags.length).toBeGreaterThan(200);
    for (const tag of tags) {
      expect(tag, tag).toMatch(/^<[a-z0-9]+(?:\s(?:[a-z][a-z0-9-]*|viewBox)(?:="[^"]*")?)*\s?\/?>$/);
    }
  });

  it("nenhum id se repete dentro da Home", () => {
    const ids = [...home.matchAll(/\sid="([^"]+)"/g)].map(match => match[1]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("os nós em que o jogo escreve texto não têm filhos para ele apagar", () => {
    expect(textOnlyContent("pb-coins")).toBe("🪙0");
    expect(textOnlyContent("pb-pilas")).toBe("0");
    expect(textOnlyContent("pb-lv")).toBe("1");
    expect(textOnlyContent("pb-name")).toBe("Peão");
    expect(textOnlyContent("pb-wins")).toBe("0v");
    expect(textOnlyContent("pb-xp")).toBe("");
    expect(textOnlyContent("hcl-name")).toBe("—");
    expect(textOnlyContent("hcl-info")).toBe("Clique para ver perfil");
    expect(textOnlyContent("online-badge")).toBe("0 online");
    expect(textOnlyContent("home-active-rooms-count")).toBe("Entre em um desafio disponível");
    expect(textOnlyContent("home-active-rooms-list")).toBe("");
    expect(textOnlyContent("notification-unread-badge")).toBe("");
  });

  it("não promete gente online antes de o servidor dizer", () => {
    expect(home).toContain('<div id="header-online-count" class="hm-online" role="status" aria-live="polite"></div>');
  });

  it("o que o jogo liga e desliga nasce desligado, do jeito que ele espera", () => {
    for (const id of ["home-auth-cta", "home-auth-logged", "online-badge", "admin-btn"]) {
      expect(openTag(id), id).toContain('style="display:none"');
    }
    expect(openTag("notification-unread-badge")).toContain('style="display:none;');
    for (const id of ["hm-xp", "hm-stats", "hm-last", "hm-guest-prof"]) expect(openTag(id), id).toMatch(/\shidden>$/);
  });

  it("o que o jogo escreve e a Home nova não mostra fica guardado num nó escondido", () => {
    expect(home).toContain(
      '<span hidden><span id="pb-name">Peão</span><span id="pb-wins">0v</span><span id="pb-xp"></span></span>',
    );
  });

  it("os cliques são exatamente os de antes, sem caminho novo", () => {
    const clicks = [...home.matchAll(/\sonclick="([^"]*)"/g)].map(match => match[1]);
    expect(clicks).toEqual(CLICKS);
    const changes = [...home.matchAll(/\sonchange="([^"]*)"/g)].map(match => match[1]);
    expect(changes).toEqual(Array(3).fill("setRoomFilter(this.dataset.roomFilter,this.value)"));
  });

  it("nenhum outro gatilho embutido nem link: só clique, troca de filtro e a tecla da pílula", () => {
    const handlers = [...home.matchAll(/\s(on[a-z]+)="([^"]*)"/g)].map(match => `${match[1]}=${match[2]}`);
    const expected = [
      ...CLICKS.map(code => `onclick=${code}`),
      ...Array(3).fill("onchange=setRoomFilter(this.dataset.roomFilter,this.value)"),
      `onkeydown=${PILAS_KEY}`,
    ];
    expect([...handlers].sort()).toEqual([...expected].sort());
    expect(home).not.toMatch(/<a[\s>]|<form[\s>]|\shref=|javascript:/i);
  });

  it("na marcação os atalhos ficam na ordem do computador: logo, atalhos, Pilas e moedas, saudação, corpo", () => {
    // O módulo da ordem do Tab os leva para depois do corpo no celular, onde o navegador não tem reading-flow.
    const marks = ['<div class="hm-logo">', '<nav class="hm-nav"', '<div class="hm-pills">', '<p class="hm-hello">', '<div class="hm-body">'];
    const at = marks.map(mark => home.indexOf(mark));
    expect(at.every(index => index > 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    for (const mark of marks) expect(count(home, mark), mark).toBe(1);
    // Os cinco são filhos diretos do mesmo .hm-app (é isso que o reading-flow e o módulo reordenam).
    const app = home.slice(home.indexOf('<div class="hm-app">'));
    expect(app.indexOf('<span class="hm-flag"')).toBeLessThan(app.indexOf('<div class="hm-logo">'));
  });

  it("nenhum tabindex positivo, e só a pílula dos Pilas entra no Tab por conta própria", () => {
    expect([...home.matchAll(/tabindex="([^"]*)"/gi)].map(match => match[1])).toEqual(["0"]);
    expect(home).not.toMatch(/tabindex\s*=\s*(?!"0")/i);
    expect(css).not.toMatch(/tabindex/i);
  });

  it("a barra de atalhos e o corpo são o que o reading-flow reordena, e a barra de baixo reserva espaço para o foco", () => {
    expect(css).toMatch(/#home\.hm \.hm-app\{[^}]*reading-flow:grid-rows/);
    expect(css).toMatch(/#home\.hm\{[^}]*scroll-padding-bottom:[^;}]+/);
  });

  it("toda tela aberta pela Home existe", () => {
    const targets = [...home.matchAll(/show\('([^']+)'\)/g)].map(match => match[1]);
    expect(targets.length).toBeGreaterThan(5);
    for (const id of targets) expect(count(legacyMarkup, `id="${id}"`), id).toBe(1);
  });

  it("a pílula dos Pilas continua sendo o primeiro elemento com 'pilas' no clique", () => {
    const first = /<([a-z0-9]+)[^>]*\sonclick="([^"]*pilas[^"]*)"/.exec(legacyMarkup);
    expect(first?.[1]).toBe("span");
    expect(first?.[2]).toBe(PILAS_CLICK);
    expect(first?.[0]).toContain('role="button" tabindex="0"');
    expect(count(home, 'class="pilas-balance-display" id="pb-pilas"')).toBe(1);
  });

  it("visitante vê um botão 'Criar conta' e um 'Entrar', nessa ordem", () => {
    expect(count(home, ">Criar conta</button>")).toBe(1);
    expect(count(home, ">Entrar</button>")).toBe(1);
    const cta = home.slice(home.indexOf('id="home-auth-cta"'), home.indexOf('id="home-auth-logged"'));
    expect(cta).toContain(
      `<div class="hm-row"><button type="button" class="hm-btn hm-btn-gold" onclick="openModal('m-auth');laShowScreen('la-register')">Criar conta</button>` +
        `<button type="button" class="hm-btn hm-btn-ghost" onclick="openModal('m-auth');laShowScreen('la-login')">Entrar</button></div>`,
    );
    expect(count(cta, "<button")).toBe(2);
  });

  it("os atalhos que os testes de ponta a ponta procuram continuam únicos", () => {
    expect([...home.matchAll(/class="[^"]*\bai-entry\b[^"]*"/g)]).toHaveLength(1);
    expect(count(home, 'aria-label="Abrir Mesa Presencial"')).toBe(1);
    expect([...home.matchAll(/<button[^>]*show\('shop-scr'\)/g)]).toHaveLength(1);
    expect([...home.matchAll(/<button[^>]*show\('regional-scr'\)/g)]).toHaveLength(1);
    expect(count(home, 'aria-label="Abrir notificações"')).toBe(1);
    // O primeiro "Torneio dos Piquetes" do documento é o cartão que começa o torneio.
    const first = legacyMarkup.indexOf("Torneio dos Piquetes");
    const button = legacyMarkup.lastIndexOf("<button", first);
    expect(legacyMarkup.slice(button, first)).toContain('onclick="startTournament()"');
    expect(legacyMarkup.slice(button, first)).not.toContain("</button>");
  });

  it("os filtros de sala chegam como o jogo espera para preencher", () => {
    for (const filter of ["mode", "stakeTier", "region"]) expect(count(home, `data-room-filter="${filter}"`)).toBe(1);
    const region = /<select data-room-filter="region"[^>]*>(.*?)<\/select>/.exec(home)?.[1] ?? "";
    expect(region).toBe('<option value="all">Toda região</option>');
    // O jogo compara estes valores com o modo e a faixa de aposta de cada sala.
    const values = (filter: string) => {
      const options = new RegExp(`<select data-room-filter="${filter}"[^>]*>(.*?)</select>`).exec(home)?.[1] ?? "";
      return [...options.matchAll(/<option value="([^"]*)">/g)].map(match => match[1]);
    };
    expect(values("mode")).toEqual(["all", "1v1", "desafio", "torneio"]);
    expect(values("stakeTier")).toEqual(["all", "amistoso", "baixo", "medio", "alto"]);
  });

  it("só usa classes novas, fora as duas que o jogo procura", () => {
    const allowed = new Set(["scr", "on", "hm", "ai-entry", "pilas-balance-display"]);
    const classes = [...home.matchAll(/\sclass="([^"]*)"/g)].flatMap(match => match[1].split(/\s+/));
    expect(classes.length).toBeGreaterThan(100);
    for (const name of classes) expect(allowed.has(name) || name.startsWith("hm-"), name).toBe(true);
    expect(classes.filter(name => name === "on")).toHaveLength(1);
  });

  it("não traz imagem solta, dado de exemplo nem texto do mock", () => {
    expect(home).not.toMatch(/<img|<details|<script|<style|<iframe/i);
    for (const sample of ["Will", "1.250", "Copa do Pago", "01:42:17", "Lida do dia", "Baú"]) {
      expect(home, sample).not.toContain(sample);
    }
  });

  it("todo botão declara o tipo e toda arte é decorativa", () => {
    const buttons = [...home.matchAll(/<button[^>]*>/g)].map(match => match[0]);
    expect(buttons.length).toBeGreaterThan(20);
    for (const tag of buttons) expect(tag, tag).toContain('type="button"');
    const art = [...home.matchAll(/<span class="hm-(?:art|ic|rays|flag|mini)\b[^>]*>/g)].map(match => match[0]);
    expect(art.length).toBeGreaterThan(8);
    for (const tag of art) expect(tag, tag).toContain('aria-hidden="true"');
  });
});

/** Regras do CSS, já sem comentários: seletores e corpo de cada bloco mais interno. */
function cssRules(): Array<{ selectors: string[]; body: string }> {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  return [...clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(match => ({
    selectors: splitSelectors(match[1]),
    body: match[2],
  }));
}

/** Separa por vírgula, sem cortar dentro de :is(...). */
function splitSelectors(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of list) {
    if (char === "(") depth++;
    if (char === ")") depth--;
    if (char === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  parts.push(current.trim());
  return parts;
}

describe("estilo do Início", () => {
  const rules = cssRules();

  it("todo seletor começa por #home.hm, então nada alcança outra tela", () => {
    expect(rules.length).toBeGreaterThan(150);
    for (const rule of rules) {
      for (const selector of rule.selectors) {
        expect(selector === "#home.hm" || selector.startsWith("#home.hm "), selector).toBe(true);
        // As outras telas são irmãs da Home: "~" ou "+" logo depois da raiz sairia dela.
        expect(selector, selector).not.toMatch(/^#home\.hm\s*[~+]/);
      }
    }
  });

  it("não declara display na própria tela (quem mostra e esconde é .scr)", () => {
    const own = rules.filter(rule => rule.selectors.includes("#home.hm"));
    expect(own).toHaveLength(1);
    expect(own[0].body).not.toMatch(/(^|[;\s])display\s*:/);
    expect(own[0].body).not.toMatch(/(^|[;\s])(position|flex-direction|align-items)\s*:/);
  });

  it("só usa !important onde o jogo traz estilo embutido", () => {
    const forced = rules.filter(rule => rule.body.includes("!important")).flatMap(rule => rule.selectors);
    expect(forced.length).toBeGreaterThan(0);
    for (const selector of forced) {
      const allowed =
        selector === "#home.hm [hidden]" ||
        selector.startsWith("#home.hm #home-active-rooms-list ") ||
        selector === "#home.hm .hm-tiles > .hfb";
      expect(allowed, selector).toBe(true);
    }
  });

  it("não usa regra global nem importa nada de fora", () => {
    const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
    for (const banned of ["@import", "@font-face", "@keyframes", "http:", "https:", ":root"]) {
      expect(clean.includes(banned), banned).toBe(false);
    }
    const atRules = [...clean.matchAll(/@([a-z-]+)/g)].map(match => match[1]);
    for (const name of atRules) expect(["media", "supports"], name).toContain(name);
  });

  it("tem foco visível e respeita quem pediu menos movimento", () => {
    expect(css).toContain("#home.hm :focus-visible{outline:");
    const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
    const opening = "@media (prefers-reduced-motion:no-preference){";
    const start = clean.indexOf(opening);
    expect(start).toBeGreaterThan(0);
    expect(count(clean, "prefers-reduced-motion")).toBe(1);
    // Acha a chave que fecha o bloco.
    let depth = 0;
    let end = -1;
    for (let index = start + opening.length - 1; index < clean.length; index++) {
      if (clean[index] === "{") depth++;
      if (clean[index] === "}" && --depth === 0) {
        end = index + 1;
        break;
      }
    }
    expect(end).toBeGreaterThan(start);
    expect(clean.slice(start, end)).toContain("transition:");
    // Fora dele, em qualquer ponto do arquivo, nada se move.
    const outside = clean.slice(0, start) + clean.slice(end);
    expect(outside).not.toMatch(/(transition|animation)(-[a-z-]+)?\s*:\s*(?!none)/);
  });

  it("a linha de cada sala quebra em vez de esconder a aposta e a região", () => {
    expect(css).toContain(
      "#home.hm #home-active-rooms-list > div > span:nth-child(2){white-space:normal!important;overflow-wrap:anywhere}",
    );
  });

  it("com letra grande, o que não cabe desce de linha em vez de vazar, cortar ou partir palavra", () => {
    const bodies = (selector: string) => rules.filter(rule => rule.selectors.includes(selector)).map(rule => rule.body).join(";");
    // Barra de atalhos: quebra em linhas e cada botão tem ao menos a largura do próprio rótulo.
    expect(bodies("#home.hm .hm-nav")).toContain("flex-wrap:wrap");
    expect(bodies("#home.hm .hm-nav-it")).toContain("min-width:max-content");
    // Mesas: a folga entre linhas cabe o assento que sai da mesa (14px) quando o texto desce.
    expect(bodies("#home.hm .hm-mode")).toContain("gap:20px 20px");
    // Perfil: foto e nome descem de linha; "Clique para ver…" não termina em reticências.
    expect(bodies("#home.hm .hm-prof-id")).toContain("flex-wrap:wrap");
    expect(bodies("#home.hm .hm-prof-info")).not.toMatch(/text-overflow|white-space:nowrap/);
    // Números do perfil: a coluna é larga o bastante para o número com milhar e o ícone descem de linha.
    expect(bodies("#home.hm .hm-stats")).toContain("minmax(4.6rem,1fr)");
    expect(bodies("#home.hm .hm-stat b")).toContain("flex-wrap:wrap");
    // Cabeçalho das salas e a linha de cada sala (que o jogo escreve) também descem de linha.
    expect(bodies("#home.hm .hm-rooms-h")).toContain("flex-wrap:wrap");
    expect(bodies("#home.hm #home-active-rooms-list > div")).toContain("flex-wrap:wrap");
    expect(bodies("#home.hm #home-active-rooms-list > div > span:nth-child(2)")).toContain("flex:1 1 7rem!important");
    // Saudação do cabeçalho largo: sem reticências nem linha única forçada.
    const wide = css.slice(css.indexOf("@media (min-width:1600px){"), css.indexOf("/* ── Movimento"));
    expect(wide).toContain(".hm-hello{");
    expect(wide).not.toMatch(/text-overflow|white-space:nowrap/);
    // O espaço que a barra de baixo ocupa acompanha o tamanho da letra (a barra cresce com ela).
    expect(css).toContain("scroll-padding-bottom:calc(6.8rem + 12px)");
  });

  it("toda classe usada na marcação tem estilo, e não sobra estilo de classe que não existe", () => {
    const used = new Set(
      [...home.matchAll(/\sclass="([^"]*)"/g)].flatMap(match => match[1].split(/\s+/)).filter(name => name.startsWith("hm-")),
    );
    const styled = new Set([...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/\.(hm-[a-z0-9-]+)/g)].map(match => match[1]));
    for (const name of used) expect(styled.has(name), `sem estilo: ${name}`).toBe(true);
    for (const name of styled) expect(used.has(name), `estilo sem uso: ${name}`).toBe(true);
  });
});

describe("arte do Início", () => {
  const urls = [...css.matchAll(/url\(([^)]*)\)/g)].map(match => match[1].replace(/['"]/g, ""));

  it("toda imagem do estilo é um arquivo .webp de verdade em /arte/home", () => {
    expect(urls.length).toBeGreaterThan(8);
    for (const url of urls) {
      expect(url, url).toMatch(/^\/arte\/home\/[a-z0-9-]+\.webp$/);
      const file = resolve(root, "client/public", url.slice(1));
      expect(existsSync(file), url).toBe(true);
      const head = readFileSync(file).subarray(0, 12);
      expect(head.subarray(0, 4).toString("latin1"), url).toBe("RIFF");
      expect(head.subarray(8, 12).toString("latin1"), url).toBe("WEBP");
    }
  });

  it("a pasta não guarda arquivo sem uso e continua leve", () => {
    // Arquivos que o próprio sistema cria na pasta não contam.
    const files = readdirSync(artDir).filter(
      name => !name.startsWith(".") && name !== "Thumbs.db" && name !== "desktop.ini",
    );
    expect(files.length).toBeGreaterThan(8);
    const used = new Set(urls.map(url => url.split("/").pop()));
    for (const file of files) expect(used.has(file), file).toBe(true);
    const total = files.reduce((sum, file) => sum + statSync(resolve(artDir, file)).size, 0);
    expect(total).toBeLessThan(130 * 1024);
  });
});
