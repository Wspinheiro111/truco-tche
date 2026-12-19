// Regras do mural de recados: um lugar só para o servidor (rota pública e painel) decidir
// o que aparece na Home e como o texto é limpo antes de gravar.
import { brToday } from "./sponsorRules";

export { brToday };

export const MURAL_TITLE_MAX = 120;
export const MURAL_BODY_MAX = 1000;
/** Quantos recados a Home mostra ao mesmo tempo. */
export const MURAL_PUBLIC_LIMIT = 5;

type DatedNotice = { active?: boolean | null; startDate?: string | null; endDate?: string | null };

/** Recado valendo no dia `today` (AAAA-MM-DD em Brasília): ligado e dentro do período, pontas inclusivas. */
export function muralRunningOn<T extends DatedNotice>(list: T[], today: string): T[] {
  return list.filter(n => {
    if (!n.active) return false;
    if (n.startDate && n.startDate > today) return false;
    if (n.endDate && n.endDate < today) return false;
    return true;
  });
}

/** Só o que a Home precisa: nenhum campo interno (autor, datas, ligado) vai para o jogo. */
export type PublicMuralNotice = { id: number; title: string; body: string };

export function publicMuralNotice(n: { id: number; title: string; body: string }): PublicMuralNotice {
  return { id: n.id, title: n.title, body: n.body };
}

/** Tira caracteres de controle (menos quebra de linha e tabulação) e espaços nas pontas. O jogo mostra como texto puro. */
export function cleanMuralText(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .trim();
}

/** Data AAAA-MM-DD que existe no calendário (recusa 2026-02-31). */
export function isValidMuralDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}
