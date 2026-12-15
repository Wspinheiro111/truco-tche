import { z } from "zod";

/**
 * Validação compartilhada dos pacotes de Pilas (criação e edição pelo administrador).
 * Valores em centavos e Pilas são inteiros, com teto, para que um erro de digitação ou
 * uma chamada direta à API não cadastre preço negativo, fracionário ou absurdo. Os tamanhos
 * de texto acompanham as colunas de `pilasPackages`.
 */
export const PACKAGE_LIMITS = {
  /** Preço mínimo: R$ 1,00 (mesmo piso que já existia na criação). */
  priceCentsMin: 100,
  /** Preço máximo: R$ 10.000,00. */
  priceCentsMax: 1_000_000,
  pilasMax: 1_000_000,
  bonusMax: 1_000_000,
  nameMax: 100,
  badgeMax: 50,
  displayOrderMin: -9999,
  displayOrderMax: 9999,
} as const;

const L = PACKAGE_LIMITS;
const name = z.string().trim().min(1).max(L.nameMax);
const pilas = z.number().int().min(1).max(L.pilasMax);
const priceCents = z.number().int().min(L.priceCentsMin).max(L.priceCentsMax);
const bonusPilas = z.number().int().min(0).max(L.bonusMax);
const badge = z.string().trim().max(L.badgeMax);
const displayOrder = z.number().int().min(L.displayOrderMin).max(L.displayOrderMax);
const packageId = z.number().int().positive().max(2_147_483_647);

export const createPackageInput = z.object({
  name,
  pilas,
  priceCents,
  bonusPilas: bonusPilas.optional(),
  badge: badge.optional(),
  displayOrder: displayOrder.optional(),
});

export const updatePackageInput = z
  .object({
    id: packageId,
    name: name.optional(),
    pilas: pilas.optional(),
    priceCents: priceCents.optional(),
    bonusPilas: bonusPilas.optional(),
    badge: badge.nullable().optional(),
    active: z.boolean().optional(),
    displayOrder: displayOrder.optional(),
  })
  .refine(input => Object.keys(input).some(key => key !== "id" && input[key as keyof typeof input] !== undefined), {
    message: "Informe ao menos um campo para alterar",
  });

export const deletePackageInput = z.object({ id: packageId });
