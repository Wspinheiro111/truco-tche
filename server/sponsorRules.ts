// Regras de patrocinador usadas pela rota pública, pelo painel e pelo início
// da partida online. Um lugar só, para servidor e jogo seguirem o mesmo critério.

/** Fuso comercial do Truco Meu Galo: as datas de campanha valem no horário de Brasília. */
export const SPONSOR_TIME_ZONE = "America/Sao_Paulo";

/** Data de hoje (AAAA-MM-DD) no horário de Brasília. */
export function brToday(now: number | Date = Date.now()): string {
  // en-CA formata como AAAA-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone: SPONSOR_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" })
    .format(typeof now === "number" ? new Date(now) : now);
}

type DatedSponsor = { startDate?: string | null; endDate?: string | null };

/** Campanha valendo no dia `today` (início e fim inclusivos). */
export function sponsorsRunningOn<T extends DatedSponsor>(list: T[], today: string): T[] {
  return list.filter(s => {
    if (s.startDate && s.startDate > today) return false;
    if (s.endDate && s.endDate < today) return false;
    return true;
  });
}

export type SponsorPlan = "ouro" | "prata" | "bronze";

/** Só o que o jogo precisa. Campo novo da tabela não entra aqui sem querer. */
export type PublicSponsor = {
  id: number;
  name: string;
  mediaUrl: string;
  mediaType: "image" | "video";
  linkUrl: string | null;
  plan: SponsorPlan;
};

export function publicSponsor(s: {
  id: number;
  name: string;
  mediaUrl: string;
  mediaType?: string | null;
  linkUrl?: string | null;
  plan?: string | null;
}): PublicSponsor {
  return {
    id: s.id,
    name: s.name,
    mediaUrl: s.mediaUrl,
    mediaType: s.mediaType === "video" ? "video" : "image",
    linkUrl: s.linkUrl ?? null,
    plan: s.plan === "ouro" || s.plan === "prata" ? s.plan : "bronze",
  };
}

/** Quantas vezes cada plano aparece a cada volta do rodízio. */
export const PLAN_WEIGHT: Record<SponsorPlan, number> = { ouro: 3, prata: 2, bronze: 1 };

export function planWeight(plan: string | null | undefined): number {
  return PLAN_WEIGHT[(plan as SponsorPlan) ?? "bronze"] ?? 1;
}

/**
 * Rodízio ponderado suave (o mesmo do nginx): a cada escolha, cada patrocinador
 * soma o próprio peso, o maior vence e desconta o total. Em qualquer janela de
 * 6 partidas com um de cada plano saem 3 ouro, 2 prata e 1 bronze, intercalados,
 * e a ordem da lista não dá vantagem a ninguém.
 */
export function createWeightedRotation() {
  const current = new Map<number, number>();
  return function pick<T extends { id: number; plan?: string | null }>(list: T[]): T | null {
    if (!list.length) return null;
    const ids = new Set(list.map(s => s.id));
    for (const id of Array.from(current.keys())) if (!ids.has(id)) current.delete(id);
    let total = 0;
    let best: T | null = null;
    let bestScore = -Infinity;
    for (const s of list) {
      const w = planWeight(s.plan);
      total += w;
      const score = (current.get(s.id) ?? 0) + w;
      current.set(s.id, score);
      if (score > bestScore) {
        bestScore = score;
        best = s;
      }
    }
    if (best) current.set(best.id, bestScore - total);
    return best;
  };
}

// ─── CNPJ / CPF ────────────────────────────────────────────────────────────

/**
 * Normaliza o documento: tira pontuação e passa letras para maiúsculas.
 * O CNPJ alfanumérico (Receita, a partir de julho de 2026) tem letras nas 12
 * primeiras posições; CPF continua só com dígitos.
 */
export function normalizeDocument(value: string): string {
  return value.replace(/[^0-9a-zA-Z]/g, "").toUpperCase();
}

/** Valor de cada caractere no cálculo do dígito verificador: código ASCII − 48. */
const charValue = (c: string) => c.charCodeAt(0) - 48;

function checkDigit(base: string, weights: number[]): number {
  const sum = weights.reduce((acc, w, i) => acc + charValue(base[i]) * w, 0);
  const r = sum % 11;
  return r < 2 ? 0 : 11 - r;
}

/** Confere CPF (11 dígitos) ou CNPJ (14 posições, numérico ou alfanumérico). */
export function isValidCpfCnpj(value: string): boolean {
  const d = normalizeDocument(value);
  if (/^(\d)\1+$/.test(d)) return false;
  if (/^\d{11}$/.test(d)) {
    const d1 = checkDigit(d, [10, 9, 8, 7, 6, 5, 4, 3, 2]);
    const d2 = checkDigit(d, [11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
    return d1 === Number(d[9]) && d2 === Number(d[10]);
  }
  if (/^[0-9A-Z]{12}\d{2}$/.test(d)) {
    const d1 = checkDigit(d, [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
    const d2 = checkDigit(d, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
    return d1 === Number(d[12]) && d2 === Number(d[13]);
  }
  return false;
}
