// Regras do mural de aniversariantes (PR 3 do painel do administrador): um lugar só para o servidor decidir
// quem pode entrar, quem aparece na semana e o que vai para o jogo (só primeiro nome e dia, nunca ano nem idade).
import { brToday } from "./sponsorRules";

export { brToday };

/** Só maiores de 18 anos entram no mural (e só eles têm a data guardada). */
export const BIRTHDAY_MIN_AGE = 18;
/** Quantos aniversariantes a Home mostra na semana. */
export const BIRTHDAY_PUBLIC_LIMIT = 30;
export const BIRTHDAY_FALLBACK_NAME = "Jogador";
const FIRST_NAME_MAX = 30;

function toUtc(iso: string): Date {
  return new Date(`${iso}T00:00:00Z`);
}

function toIso(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** Data AAAA-MM-DD que existe no calendário (recusa 2026-02-31). */
export function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = toUtc(value);
  return !Number.isNaN(d.getTime()) && toIso(d) === value;
}

/** Nascimento aceitável: data real, a partir de 1900 e não depois de hoje. */
export function isValidBirthDate(value: string, today: string): boolean {
  return isValidIsoDate(value) && value >= "1900-01-01" && value <= today;
}

/** Idade completa em `today` (os dois AAAA-MM-DD). Quem faz aniversário hoje já tem a idade nova. */
export function ageOn(birthDate: string, today: string): number {
  const [by, bm, bd] = birthDate.split("-").map(Number);
  const [ty, tm, td] = today.split("-").map(Number);
  let age = ty - by;
  if (tm < bm || (tm === bm && td < bd)) age -= 1;
  return age;
}

export function isAdultOn(birthDate: string, today: string): boolean {
  return ageOn(birthDate, today) >= BIRTHDAY_MIN_AGE;
}

/** Data mais recente de nascimento que ainda é maior de idade em `today` (usada no filtro do banco). */
export function latestAdultBirthDate(today: string): string {
  const [ty, tm, td] = today.split("-").map(Number);
  const year = ty - BIRTHDAY_MIN_AGE;
  // 29/02 de hoje: 18 anos atrás esse dia pode não existir; quem nasceu em 28/02 daquele ano já completou 18.
  const day = tm === 2 && td === 29 && !isLeapYear(year) ? 28 : td;
  return `${String(year).padStart(4, "0")}-${String(tm).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** A semana (domingo a sábado) que contém `today`, como 7 datas AAAA-MM-DD. */
export function weekDates(today: string): string[] {
  const base = toUtc(today);
  const start = new Date(base.getTime() - base.getUTCDay() * 86400000);
  return Array.from({ length: 7 }, (_, i) => toIso(new Date(start.getTime() + i * 86400000)));
}

/** Quem nasceu em 29/02 comemora em 28/02 nos anos sem dia 29. */
function celebratesOn(birthDate: string, date: string): boolean {
  const birthMd = birthDate.slice(5);
  const md = date.slice(5);
  if (birthMd === md) return true;
  return birthMd === "02-29" && md === "02-28" && !isLeapYear(Number(date.slice(0, 4)));
}

/**
 * Os MM-DD que o banco deve procurar para a semana, um grupo por dia, na ordem de quem fica com a vaga quando há mais
 * gente do que o limite: hoje, os próximos dias da semana e, por último, os que já passaram (do mais recente para o
 * mais antigo). Quem comemora no mesmo dia está no mesmo grupo e tem a mesma vez: nos anos sem dia 29, o 02-29 fica
 * junto do 02-28; em ano bissexto são dois dias, cada um com a sua vez.
 */
export function weekMonthDays(today: string): string[][] {
  const days = weekDates(today);
  const i = days.indexOf(today);
  return [...days.slice(i), ...days.slice(0, i).reverse()].map(d => {
    const md = d.slice(5);
    return md !== "02-29" && celebratesOn("2000-02-29", d) ? [md, "02-29"] : [md];
  });
}

/**
 * Primeiro nome para exibir: primeira palavra, sem caracteres de controle, no máximo 30 letras. Se a palavra parece um
 * e-mail ou um telefone (o campo de nome aceita qualquer texto), sai o nome genérico: contato de ninguém vai para a Home.
 */
export function firstNameOf(name: string | null | undefined): string {
  const cleaned = String(name ?? "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .trim();
  const first = cleaned.split(/\s+/)[0] ?? "";
  if (!first || first.includes("@") || (first.match(/\d/g) ?? []).length >= 6) return BIRTHDAY_FALLBACK_NAME;
  return Array.from(first).slice(0, FIRST_NAME_MAX).join("");
}

/** Só o que a Home precisa: primeiro nome, dia, mês e se é hoje. Nunca ano, idade, e-mail ou id. */
export type PublicBirthday = { firstName: string; day: number; month: number; weekday: number; isToday: boolean };

/**
 * Transforma uma linha do banco no que vai para o jogo, para a semana de `today`. Devolve null se a pessoa não
 * comemora nesta semana (ou ainda não é maior de idade): o filtro do banco e esta função concordam de propósito.
 */
export function publicBirthday(row: { name: string | null; birthDate: string }, today: string): PublicBirthday | null {
  if (!isAdultOn(row.birthDate, today)) return null;
  const date = weekDates(today).find(d => celebratesOn(row.birthDate, d));
  if (!date) return null;
  const d = toUtc(date);
  return {
    firstName: firstNameOf(row.name),
    day: d.getUTCDate(),
    month: d.getUTCMonth() + 1,
    weekday: d.getUTCDay(),
    isToday: date === today,
  };
}

/** Ordem da lista: por dia da semana, depois pelo nome. */
export function sortBirthdays(list: PublicBirthday[]): PublicBirthday[] {
  return [...list].sort((a, b) => a.weekday - b.weekday || a.firstName.localeCompare(b.firstName, "pt-BR"));
}
