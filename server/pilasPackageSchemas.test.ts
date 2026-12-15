import { describe, expect, it } from "vitest";
import { createPackageInput, deletePackageInput, PACKAGE_LIMITS, updatePackageInput } from "./pilasPackageSchemas";

const valid = { name: "Pacote Peão", pilas: 100, priceCents: 1000, bonusPilas: 10 };

describe("validação dos pacotes de Pilas", () => {
  it("aceita pacote válido, inclusive nos limites", () => {
    expect(createPackageInput.safeParse(valid).success).toBe(true);
    expect(createPackageInput.safeParse({ ...valid, priceCents: PACKAGE_LIMITS.priceCentsMin, pilas: 1, bonusPilas: 0 }).success).toBe(true);
    expect(createPackageInput.safeParse({ ...valid, priceCents: PACKAGE_LIMITS.priceCentsMax, pilas: PACKAGE_LIMITS.pilasMax, bonusPilas: PACKAGE_LIMITS.bonusMax }).success).toBe(true);
  });

  it("recusa um centavo, uma Pila ou um selo acima do limite", () => {
    expect(createPackageInput.safeParse({ ...valid, priceCents: PACKAGE_LIMITS.priceCentsMax + 1 }).success).toBe(false);
    expect(createPackageInput.safeParse({ ...valid, priceCents: PACKAGE_LIMITS.priceCentsMin - 1 }).success).toBe(false);
    expect(createPackageInput.safeParse({ ...valid, pilas: PACKAGE_LIMITS.pilasMax + 1 }).success).toBe(false);
    expect(createPackageInput.safeParse({ ...valid, pilas: 0 }).success).toBe(false);
    expect(createPackageInput.safeParse({ ...valid, bonusPilas: PACKAGE_LIMITS.bonusMax + 1 }).success).toBe(false);
    expect(createPackageInput.safeParse({ ...valid, badge: "x".repeat(PACKAGE_LIMITS.badgeMax + 1) }).success).toBe(false);
  });

  it("recusa fracionários, NaN, Infinity e texto no lugar de número", () => {
    for (const bad of [1.5, Number.NaN, Number.POSITIVE_INFINITY, "100" as unknown as number]) {
      expect(createPackageInput.safeParse({ ...valid, pilas: bad }).success).toBe(false);
      expect(createPackageInput.safeParse({ ...valid, priceCents: bad }).success).toBe(false);
      expect(updatePackageInput.safeParse({ id: 1, priceCents: bad }).success).toBe(false);
    }
  });

  it("nome: corta espaços, recusa vazio e longo", () => {
    expect(createPackageInput.parse({ ...valid, name: "  Gaudério  " }).name).toBe("Gaudério");
    expect(createPackageInput.safeParse({ ...valid, name: "   " }).success).toBe(false);
    expect(createPackageInput.safeParse({ ...valid, name: "n".repeat(PACKAGE_LIMITS.nameMax + 1) }).success).toBe(false);
  });

  it("edição: campos opcionais, mas cada um válido e ao menos um presente", () => {
    expect(updatePackageInput.safeParse({ id: 3, active: false }).success).toBe(true);
    expect(updatePackageInput.safeParse({ id: 3, badge: null }).success).toBe(true);
    expect(updatePackageInput.safeParse({ id: 3 }).success).toBe(false);
    expect(updatePackageInput.safeParse({ id: 3, name: undefined }).success).toBe(false);
    expect(updatePackageInput.safeParse({ id: 3, priceCents: -1 }).success).toBe(false);
    expect(updatePackageInput.safeParse({ id: 3, bonusPilas: -1 }).success).toBe(false);
    expect(updatePackageInput.safeParse({ id: 3, displayOrder: 1.2 }).success).toBe(false);
  });

  it("identificador: inteiro positivo", () => {
    for (const id of [0, -1, 1.5, Number.NaN, 2 ** 40]) {
      expect(updatePackageInput.safeParse({ id, active: true }).success).toBe(false);
      expect(deletePackageInput.safeParse({ id }).success).toBe(false);
    }
    expect(deletePackageInput.safeParse({ id: 7 }).success).toBe(true);
  });
});
