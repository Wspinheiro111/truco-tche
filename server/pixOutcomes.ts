import type { PixUpdateOutcome } from "./db";

/** Resultados em que o aviso foi realmente tratado: só estes podem ser lembrados como "já processados". */
export const PIX_SETTLED_OUTCOMES: ReadonlySet<PixUpdateOutcome> = new Set<PixUpdateOutcome>(['credited', 'already-credited', 'refunded', 'closed']);
