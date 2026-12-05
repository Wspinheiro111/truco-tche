// Início novo: os números do cartão de perfil, a última partida contra os
// gaudérios e o resumo do aparelho para quem ainda não entrou.
//
// O jogo antigo continua dono do que já escrevia na Home (nome, nível, moedas,
// Pilas, quem entrou, salas abertas). Este módulo só LÊ o que o jogo já guardou
// neste aparelho (perfil em "truco_P5", histórico em "truco_hist") e preenche
// nós próprios, que nascem escondidos na marcação. Ele não chama o jogo, não
// fala com o servidor e não grava nada (só `getItem`). Se qualquer leitura
// vier estranha, ou o aparelho não deixar ler, os nós continuam escondidos e a
// Home segue funcionando sem eles: número duvidoso é pior que número nenhum.
//
// O que a conferência NÃO cobre (limites conhecidos, de propósito):
//   - O XP não é cruzado com as vitórias. Só o jogo sabe quanto cada partida
//     rende (120 por vitória, 30 por derrota, mais o que o Passe soma); copiar
//     essa conta aqui esconderia o perfil de gente real se ela mudasse.
//   - Os números são conferidos com a tela só pelo nível e pelas vitórias. Se o
//     jogo não conseguir gravar uma derrota (armazenamento cheio), o guardado
//     fica uma partida atrás do que ele tem na memória, e a Home mostra o
//     guardado: ler a memória do jogo está fora do que este módulo faz.
//   - O selo de nível e as moedas do cartão (#pb-lv, #pb-coins) são do jogo, que
//     trata armazenamento ilegível como perfil inicial; este módulo só esconde
//     o que ele mesmo escreve.

import { TARGET_1V1 } from "@shared/gameEngine";

/** Guarda contra perfil adulterado: nenhum número real chega perto disso. */
const MAX_COUNT = 1_000_000_000;
const DEFAULT_GREETING = "vivente";
const DEFAULT_AVATAR = "🤠";
/** Só as partidas contra os gaudérios ficam guardadas no aparelho; as online ficam no servidor. */
const LAST_LABEL = "Última contra os gaudérios";
const DAY_MS = 86_400_000;
/** O maior instante que uma data do navegador aceita. */
const MAX_TIME = 8.64e15;
/** Quantas unidades do nome cabem na saudação. */
const HELLO_MAX = 18;

export interface LocalProfile {
  xp: number;
  wins: number;
  games: number;
  streak: number;
}

export interface LastMatch {
  ts: number;
  charName: string;
  charAv: string;
  mine: number;
  theirs: number;
  won: boolean;
}

/**
 * O que a leitura de uma chave do armazenamento do aparelho devolveu. "Nada
 * guardado" (`raw: null`) e "o navegador não deixou ler" são coisas diferentes:
 * a primeira é um aparelho novo e legítimo; a segunda não diz nada sobre o
 * perfil, então nada pode ser mostrado a partir dela.
 */
export type StoredRead = { readable: true; raw: string | null } | { readable: false };

export interface HomeInput {
  /** O jogo mostrou o cartão de quem entrou (#home-auth-logged). */
  logged: boolean;
  /** Texto de #hcl-name. */
  accountName: string;
  /** Texto de #pb-lv, escrito pelo jogo. */
  levelText: string;
  /** Texto de #pb-wins, escrito pelo jogo (ex.: "12v"). */
  winsText: string;
  /** Leitura de "truco_P5". */
  profile: StoredRead;
  /** Leitura de "truco_hist". */
  history: StoredRead;
  now: number;
}

export interface HomeModel {
  helloName: string;
  xp: { pct: number; text: string } | null;
  stats: { wins: string; winsLabel: string; rate: string; streak: string; streakLabel: string } | null;
  last: { when: string; score: string; won: boolean; versus: string; avatar: string } | null;
  /** Resumo do aparelho para quem não entrou na conta; vazio quando não há o que contar. */
  guest: string;
}

/** Mesma regra do jogo (lvlOf): o menor nível L em que 300·L² passa do XP. */
export function levelOf(xp: number): number {
  if (!Number.isFinite(xp) || xp < 0) return 1;
  let level = Math.floor(Math.sqrt(xp / 300)) + 1;
  while (300 * level * level <= xp) level++;
  while (level > 1 && 300 * (level - 1) * (level - 1) > xp) level--;
  return level;
}

/** O nível L vai de 300·(L−1)² até 300·L². */
export function xpProgress(xp: number): { level: number; pct: number; missing: number } {
  const level = levelOf(xp);
  const floor = 300 * (level - 1) * (level - 1);
  const ceil = 300 * level * level;
  const pct = Math.round(((xp - floor) / (ceil - floor)) * 100);
  return { level, pct: Math.max(0, Math.min(100, pct)), missing: ceil - xp };
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_COUNT;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Lê o perfil guardado pelo jogo. Sem nada guardado, vale o perfil inicial do
 * jogo (tudo zero), igual ao que ele mesmo usa. Qualquer valor fora do
 * esperado, ou que contradiga o jeito como o jogo conta, devolve null, e aí
 * nada é mostrado.
 *
 * O jogo só mexe nesses números em `endGame`: soma 1 em `games` e, junto, 1 em
 * `wins` (e em `streak`) ou 1 em `losses` (e zera `streak`). Então, num perfil
 * que ele gravou: vitórias nunca passam de partidas, a sequência nunca passa
 * das vitórias, e vitórias mais derrotas nunca passam das partidas.
 */
export function parseProfile(raw: string | null | undefined): LocalProfile | null {
  if (raw === null || raw === undefined || raw === "") return { xp: 0, wins: 0, games: 0, streak: 0 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const xp = parsed.xp ?? 0;
  const wins = parsed.wins ?? 0;
  const games = parsed.games ?? 0;
  const streak = parsed.streak ?? 0;
  if (!isCount(xp) || !isCount(wins) || !isCount(games) || !isCount(streak)) return null;
  if (wins > games || streak > wins) return null;
  const losses = parsed.losses ?? 0;
  if (!isCount(losses) || wins + losses > games) return null;
  return { xp, wins, games, streak };
}

/** Aproveitamento em %, ou null quando ainda não dá para calcular. */
export function winRate(wins: number, games: number): number | null {
  if (!isCount(wins) || !isCount(games) || games === 0 || wins > games) return null;
  return Math.round((wins / games) * 100);
}

/**
 * A opção "Truco a 15" do jogo (nos Ajustes, aberto pela Home). Cada partida
 * tem UMA meta: 12, ou 15 com a opção ligada. O jogo lê a opção de novo a cada
 * mão (`deal()`), então desligar ou ligar a opção no meio de uma partida, se um
 * dia a tela deixar, mudaria a meta dali em diante. Esse caso não é coberto: o
 * placar que sair dele é julgado como o de qualquer partida, e some se não couber
 * em nenhuma das duas metas ou aparece se couber numa delas (15×13, por exemplo,
 * cabe na meta 15). A entrada guardada não diz qual era a meta, e entre uma
 * partida e outra ela pode ter mudado.
 *
 * Retomar uma partida salva também ficaria fora da conta, porque `Object.assign`
 * devolveria ao jogo um placar vindo de fora. Hoje isso não acontece: a função
 * que salva usa um nome que não existe e o erro é engolido, então nada é salvo.
 * Os testes de homeLive.test.ts travam esses pontos do texto do jogo.
 */
const TARGET_VARIANT_15 = 15;

/**
 * O maior número de pontos que uma única jogada soma no jogo contra os
 * gaudérios: Contra-Flor aceita (6) e Contra-Flor e o Resto recusada (6). O
 * envido soma no máximo 5 e o truco 4. A falta e o resto são a exceção que não
 * cabe nesta conta: valem "meta menos o maior placar", então deixam quem
 * ganha, no máximo, exatamente na meta. Testes leem o texto do jogo e travam
 * cada ponto onde ele soma placar e quanto soma; não provam o jogo, e quebram
 * de propósito quando ele muda, para esta constante ser revista.
 */
const MAX_AWARD = 6;

/**
 * Se a partida fechou com a meta `target` (12 ou 15): o jogo encerra no
 * instante em que quem acabou de pontuar chega à meta, então o vencedor tem a
 * meta ou mais, mas não passa de (meta - 1) + a maior jogada; e quem perdeu
 * nunca chegou à meta da própria partida (senão teria ganho).
 */
function reachableWith(target: number, winner: number, loser: number): boolean {
  return (
    winner >= target &&
    winner <= target - 1 + MAX_AWARD &&
    loser >= 0 &&
    loser <= target - 1
  );
}

/**
 * Se o jogo pode ter fechado uma partida com esse placar.
 *
 * Como a entrada não guarda a meta, o placar vale se couber em UMA das duas
 * metas possíveis, a mesma para o vencedor e para o perdedor: vencedor de 12 a
 * 17 com perdedor de 0 a 11 (meta 12), ou vencedor de 15 a 20 com perdedor de 0
 * a 14 (meta 15). Não é uma caixa com os dois limites soltos: 13×12, 14×12 e
 * 14×13 ficam de fora, porque com a meta 12 o perdedor não passa de 11 e com a
 * meta 15 o vencedor não fecha com menos de 15. São 126 placares ao todo.
 * Quem vence sempre tem mais que quem perde (a meta é maior que o teto do
 * perdedor), então não há comparação à parte.
 *
 * Limite conhecido, de propósito: o jogo tem dois defeitos (um Envido repetido
 * que soma duas vezes e o atalho "F" depois do fim da partida) que podem gravar
 * um placar impossível no histórico. Quando ele cai fora dessas duas caixas, a
 * Home esconde a linha em vez de mostrá-lo; quando cai dentro, não há como
 * distingui-lo de uma partida legítima. Os defeitos estão no motor, que esta
 * mudança não toca, e são levados ao dono.
 */
export function isPossibleFinalScore(winner: number, loser: number): boolean {
  if (!Number.isInteger(winner) || !Number.isInteger(loser)) return false;
  return reachableWith(TARGET_1V1, winner, loser) || reachableWith(TARGET_VARIANT_15, winner, loser);
}

/**
 * O formato exato que o jogo grava: `${meus}×${dele}`, números inteiros sem zero
 * à esquerda e sem nada em volta (nem espaço, nem quebra de linha).
 */
const SCORE_FORMAT = /^(0|[1-9]\d?)×(0|[1-9]\d?)$/;

/**
 * A partida mais recente do histórico local (o jogo guarda a mais nova primeiro).
 *
 * O jogo só grava uma partida quando alguém chega à meta de pontos (12, ou 15
 * na variante) e o placar é "meus×dele". Placar e resultado que o jogo não
 * consegue produzir, ou que se contradizem (0×12 com vitória, 12×12, 16×15),
 * não são mostrados: ver `isPossibleFinalScore`.
 */
export function parseLastMatch(raw: string | null | undefined): LastMatch | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const entry = parsed.find(isRecord);
  if (!entry) return null;
  const { ts, charName, charAv, score, result } = entry;
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0 || ts > MAX_TIME) return null;
  if (typeof charName !== "string" || !charName.trim() || charName.length > 40) return null;
  if (result !== "win" && result !== "lose") return null;
  const points = typeof score === "string" ? SCORE_FORMAT.exec(score) : null;
  if (!points) return null;
  const mine = Number(points[1]);
  const theirs = Number(points[2]);
  const won = result === "win";
  const winner = won ? mine : theirs;
  const loser = won ? theirs : mine;
  if (!isPossibleFinalScore(winner, loser)) return null;
  const avatar = typeof charAv === "string" && charAv.length > 0 && charAv.length <= 12 ? charAv : DEFAULT_AVATAR;
  return { ts, charName: charName.trim(), charAv: avatar, mine, theirs, won };
}

function startOfDay(time: number): number {
  const date = new Date(time);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/**
 * "hoje", "ontem", "há N dias"; vazio quando a data não ajuda: mais de um mês,
 * ou no futuro (relógio do aparelho que andou para trás), mesmo que seja ainda
 * hoje, porque então "hoje" seria um palpite.
 */
export function dayLabel(ts: number, now: number): string {
  if (!Number.isFinite(ts) || !Number.isFinite(now) || ts > now) return "";
  const days = Math.round((startOfDay(now) - startOfDay(ts)) / DAY_MS);
  if (!Number.isFinite(days) || days < 0 || days > 30) return "";
  if (days === 0) return "hoje";
  if (days === 1) return "ontem";
  return `há ${days} dias`;
}

function thousands(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
}

function firstName(accountName: string): string {
  const first = accountName.trim().split(/\s+/)[0] ?? "";
  if (!first || first === "—") return DEFAULT_GREETING;
  if (first.length <= HELLO_MAX) return first;
  // Não corta um emoji (ou outra letra de duas unidades) pela metade.
  const lastKept = first.charCodeAt(HELLO_MAX - 1);
  const cut = lastKept >= 0xd800 && lastKept <= 0xdbff ? HELLO_MAX - 1 : HELLO_MAX;
  return `${first.slice(0, cut)}…`;
}

/**
 * Decide o que a Home pode mostrar. Os números só aparecem quando o perfil
 * guardado bate com o que o próprio jogo acabou de escrever na tela (nível e
 * vitórias); se não bater, é melhor não mostrar nada. Quem entrou vê o cartão
 * completo; quem não entrou vê só uma linha com o nível e as vitórias do
 * aparelho, que a Home antiga já mostrava para todo mundo.
 */
export function homeModel(input: HomeInput): HomeModel {
  const model: HomeModel = { helloName: DEFAULT_GREETING, xp: null, stats: null, last: null, guest: "" };
  if (input.logged) model.helloName = firstName(input.accountName);

  // Sem poder ler o aparelho não dá para saber nada do perfil: o nível 1 e as
  // zero vitórias que o próprio jogo pinta nessa hora não são de confiança.
  const profile = input.profile.readable ? parseProfile(input.profile.raw) : null;
  if (!profile) return model;
  const progress = xpProgress(profile.xp);
  const consistent =
    String(progress.level) === input.levelText.trim() && `${profile.wins}v` === input.winsText.trim();
  if (!consistent) return model;

  if (!input.logged) {
    if (profile.games > 0) {
      const wins = profile.wins === 1 ? "1 vitória" : `${thousands(profile.wins)} vitórias`;
      model.guest = `Neste aparelho: nível ${thousands(progress.level)} · ${wins} contra os gaudérios.`;
    }
    return model;
  }

  const unit = progress.missing === 1 ? "Falta 1 ponto" : `Faltam ${thousands(progress.missing)} pontos`;
  model.xp = { pct: progress.pct, text: `${unit} pro nível ${progress.level + 1}` };
  const rate = winRate(profile.wins, profile.games);
  model.stats = {
    wins: thousands(profile.wins),
    winsLabel: profile.wins === 1 ? "vitória" : "vitórias",
    rate: rate === null ? "—" : `${rate}%`,
    streak: thousands(profile.streak),
    streakLabel: profile.streak === 1 ? "seguida" : "seguidas",
  };

  const last = input.history.readable ? parseLastMatch(input.history.raw) : null;
  if (last) {
    const when = dayLabel(last.ts, input.now);
    model.last = {
      when: when ? `${LAST_LABEL} · ${when}` : LAST_LABEL,
      score: `${last.mine} × ${last.theirs}`,
      won: last.won,
      versus: `contra ${last.charName}, neste aparelho`,
      avatar: last.charAv,
    };
  }
  return model;
}

/**
 * Ícone gaúcho (SVG em /icones) do adversário pelo emoji salvo na partida.
 * O 🌿 era o avatar do antigo Curupira, que virou o Pescador. Sem personagem, devolve "".
 */
export function charIconFor(avatar: string): string {
  // Cópia de `av` → `ico` de characters.ts (o teste iconesGauchos confere que batem), sem importar outro módulo.
  switch (avatar) {
    case "🤠": return "gauderio";
    case "👩‍🦰": return "prenda";
    case "🧑‍🌾": return "peao";
    case "🧓": return "missioneiro";
    case "⚔️": return "farroupilha";
    case "👸": return "serrana";
    case "🏇": return "pampeano";
    case "🎣":
    case "🌿": return "pescador";
    default: return "";
  }
}

/** O mínimo que `paint` usa de um elemento; facilita testar sem navegador. */
export interface Paintable {
  textContent: string | null;
  hidden: boolean;
  style: { width: string };
  setAttribute(name: string, value: string): void;
}

export interface HomeNodes {
  helloName?: Paintable | null;
  xpBox?: Paintable | null;
  xpFill?: Paintable | null;
  xpText?: Paintable | null;
  statsBox?: Paintable | null;
  wins?: Paintable | null;
  winsLabel?: Paintable | null;
  rate?: Paintable | null;
  streak?: Paintable | null;
  streakLabel?: Paintable | null;
  lastBox?: Paintable | null;
  lastWhen?: Paintable | null;
  lastScore?: Paintable | null;
  lastResult?: Paintable | null;
  lastVersus?: Paintable | null;
  lastAvatar?: Paintable | null;
  guest?: Paintable | null;
}

function setText(node: Paintable | null | undefined, text: string): void {
  if (node && node.textContent !== text) node.textContent = text;
}

function setHidden(node: Paintable | null | undefined, hidden: boolean): void {
  if (node && node.hidden !== hidden) node.hidden = hidden;
}

/** Escreve o modelo na tela: só texto, largura da barra e mostrar/esconder. */
export function paint(model: HomeModel, nodes: HomeNodes): void {
  setText(nodes.helloName, model.helloName);

  if (model.xp && nodes.xpFill && nodes.xpText) {
    nodes.xpFill.style.width = `${model.xp.pct}%`;
    setText(nodes.xpText, model.xp.text);
    setHidden(nodes.xpBox, false);
  } else {
    setHidden(nodes.xpBox, true);
  }

  if (model.stats && nodes.wins && nodes.rate && nodes.streak) {
    setText(nodes.wins, model.stats.wins);
    setText(nodes.winsLabel, model.stats.winsLabel);
    setText(nodes.rate, model.stats.rate);
    setText(nodes.streak, model.stats.streak);
    setText(nodes.streakLabel, model.stats.streakLabel);
    setHidden(nodes.statsBox, false);
  } else {
    setHidden(nodes.statsBox, true);
  }

  if (model.last && nodes.lastScore && nodes.lastResult && nodes.lastVersus) {
    setText(nodes.lastWhen, model.last.when);
    setText(nodes.lastScore, model.last.score);
    setText(nodes.lastResult, model.last.won ? "Vitória" : "Derrota");
    nodes.lastResult.setAttribute("data-res", model.last.won ? "win" : "lose");
    setText(nodes.lastVersus, model.last.versus);
    setText(nodes.lastAvatar, model.last.avatar);
    // O emoji segue no texto (leitores e fallback); o CSS troca pelo ícone gaúcho quando há.
    nodes.lastAvatar?.setAttribute("data-ico", charIconFor(model.last.avatar));
    setHidden(nodes.lastBox, false);
  } else {
    setHidden(nodes.lastBox, true);
  }

  if (model.guest) {
    setText(nodes.guest, model.guest);
    setHidden(nodes.guest, false);
  } else {
    setHidden(nodes.guest, true);
  }
}

/** Só lê. Se o navegador não deixar (ou não tiver armazenamento), diz isso em vez de fingir que está vazio. */
function readStorage(key: string): StoredRead {
  try {
    const value = window.localStorage.getItem(key);
    return typeof value === "string" || value === null ? { readable: true, raw: value } : { readable: false };
  } catch {
    return { readable: false };
  }
}

const noop = (): void => {};

/** Quanto falta para a próxima meia-noite local (mais 1 s de folga), pelo calendário; vale também nos dias de 23 e 25 horas. */
export function msUntilNextDay(now: number): number {
  const next = new Date(now);
  next.setHours(24, 0, 0, 0);
  const wait = next.getTime() - now + 1000;
  // Piso de 1 s: num fuso que volta o relógio perto da meia-noite, `setHours(24)` pode devolver uma meia-noite que já
  // passou (prazo negativo), e `setTimeout` com prazo negativo dispara na hora, rearma e vira laço quente.
  // Relógio sem sentido (NaN) também: um prazo inválido faria o temporizador disparar sem parar.
  return Number.isFinite(wait) ? Math.max(1000, wait) : 1000;
}

/**
 * Liga o módulo à Home já montada. Redesenha quando o jogo reescreve o nível
 * ou as vitórias (ele faz isso toda vez que a Home aparece) e quando alguém
 * entra ou sai da conta. Devolve a função que desliga tudo. Nunca lança erro.
 */
export function installHomeLive(root: ParentNode | null | undefined): () => void {
  try {
    if (!root || typeof MutationObserver === "undefined") return noop;
    const find = (id: string) => root.querySelector<HTMLElement>(`#${id}`);
    const logged = find("home-auth-logged");
    const level = find("pb-lv");
    const wins = find("pb-wins");
    if (!logged || !level || !wins) return noop;
    const guest = find("home-auth-cta");
    const accountName = find("hcl-name");
    const nodes: HomeNodes = {
      helloName: find("hm-hello-name"),
      xpBox: find("hm-xp"),
      xpFill: find("hm-xp-fill"),
      xpText: find("hm-xp-txt"),
      statsBox: find("hm-stats"),
      wins: find("hm-wins"),
      winsLabel: find("hm-wins-lb"),
      rate: find("hm-rate"),
      streak: find("hm-streak"),
      streakLabel: find("hm-streak-lb"),
      lastBox: find("hm-last"),
      lastWhen: find("hm-last-when"),
      lastScore: find("hm-last-score"),
      lastResult: find("hm-last-res"),
      lastVersus: find("hm-last-vs"),
      lastAvatar: find("hm-last-av"),
      guest: find("hm-guest-prof"),
    };

    let stopped = false;
    let frame = 0;
    const render = (): void => {
      frame = 0;
      if (stopped) return;
      try {
        paint(
          homeModel({
            logged: logged.style.display === "block",
            accountName: accountName?.textContent ?? "",
            levelText: level.textContent ?? "",
            winsText: wins.textContent ?? "",
            profile: readStorage("truco_P5"),
            history: readStorage("truco_hist"),
            now: Date.now(),
          }),
          nodes,
        );
      } catch (error) {
        console.warn("[Início]", error);
      }
    };
    // Várias escritas seguidas do jogo viram um desenho só.
    const schedule = (): void => {
      if (!stopped && !frame) frame = window.requestAnimationFrame(render);
    };

    const observer = new MutationObserver(schedule);
    const text = { childList: true, characterData: true, subtree: true };
    const style = { attributes: true, attributeFilter: ["style"] };
    observer.observe(wins, text);
    observer.observe(level, text);
    if (accountName) observer.observe(accountName, text);
    observer.observe(logged, style);
    if (guest) observer.observe(guest, style);
    // O "hoje" e o "ontem" da última partida dependem da data: quando o app
    // volta a aparecer (aba retomada no dia seguinte), a Home é redesenhada, e
    // também na virada do dia, se ela ficar aberta e visível a noite toda.
    const doc = typeof document === "undefined" ? null : document;
    const onVisible = (): void => {
      if (doc?.visibilityState === "visible") schedule();
    };
    doc?.addEventListener("visibilitychange", onVisible);
    let midnight: ReturnType<typeof setTimeout> | undefined;
    const armMidnight = (): void => {
      if (stopped) return;
      midnight = setTimeout(() => {
        midnight = undefined;
        schedule();
        armMidnight();
      }, msUntilNextDay(Date.now()));
    };
    armMidnight();
    render();

    return () => {
      stopped = true;
      observer.disconnect();
      doc?.removeEventListener("visibilitychange", onVisible);
      if (midnight !== undefined) clearTimeout(midnight);
      if (frame) window.cancelAnimationFrame(frame);
    };
  } catch (error) {
    console.warn("[Início]", error);
    return noop;
  }
}
