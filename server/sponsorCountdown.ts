// Contagem "Partida patrocinada por…" no início da partida online.
//
// Quando há patrocinador ativo, o servidor segura a primeira vez da partida
// por 5 segundos: o relógio de 30s só começa a correr depois do "1".

import { listActiveSponsors } from "./db";

export const SPONSOR_COUNTDOWN_MS = 5_000;
const CACHE_MS = 30_000;

type DatedSponsor = { startDate?: string | null; endDate?: string | null };

/** Mesma regra de datas do sponsor.listActive. */
export function sponsorsRunningOn<T extends DatedSponsor>(list: T[], today: string): T[] {
  return list.filter(s => {
    if (s.startDate && s.startDate > today) return false;
    if (s.endDate && s.endDate < today) return false;
    return true;
  });
}

/** Empurra o início da primeira vez para depois da contagem. */
export function holdFirstTurn<T extends { turnStartedAt: number }>(state: T, ms: number): T {
  if (!(ms > 0)) return state;
  return { ...state, turnStartedAt: state.turnStartedAt + ms };
}

let cached: { at: number; ms: number } | null = null;

/** 5s se houver patrocinador ativo hoje; 0 se não houver ou se o banco falhar. */
export async function sponsorCountdownMs(now = Date.now()): Promise<number> {
  if (cached && now - cached.at < CACHE_MS) return cached.ms;
  let ms = 0;
  try {
    const today = new Date(now).toISOString().slice(0, 10);
    ms = sponsorsRunningOn(await listActiveSponsors(), today).length > 0 ? SPONSOR_COUNTDOWN_MS : 0;
  } catch {
    ms = 0; // sem banco, a partida começa na hora
  }
  cached = { at: now, ms };
  return ms;
}

export function resetSponsorCountdownCache(): void {
  cached = null;
}
