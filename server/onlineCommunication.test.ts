import { describe, expect, it } from "vitest";
import { moderateChat } from "./roomChat";
import { onlineVoiceText } from "./onlineVoice";

describe("chat da mesa", () => {
  it("bloqueia palavrões sem bloquear palavras maiores", () => {
    expect(moderateChat("  Boa partida, disputa apertada!  ")).toEqual({
      text: "Boa partida, disputa apertada!", blocked: false,
    });
    expect(moderateChat("Cuzão!")).toMatchObject({ blocked: true });
    expect(moderateChat("Isso é uma mERDA.")).toMatchObject({ blocked: true });
    expect(moderateChat("x".repeat(161))).toBeNull();
    expect(moderateChat({ text: "Boa partida!" })).toBeNull();
  });
});

describe("voz das negociações", () => {
  it.each([
    ["call_truco", 2, "Truco"],
    ["accept_truco", 2, "Quero"],
    ["refuse_truco", 2, "Não quero"],
    ["raise_truco", 3, "Quero e Retruco"],
    ["team_action:raise_truco", 4, "Quero e Vale Quatro"],
    ["call_flor:flor", 1, "Flor"],
    ["call_flor:contra_flor", 1, "Contra Flor"],
    ["team_action:call_flor:contra_flor_resto", 1, "Contra Flor e o resto"],
    ["call_envido:envido", 1, "Envido"],
    ["call_envido:real_envido", 1, "Real Envido"],
    ["team_action:call_envido:falta_envido", 1, "Falta Envido"],
  ] as const)("anuncia %s ao nível %s", (event, level, expected) => {
    expect(onlineVoiceText(event, level)).toBe(expected);
  });
});
