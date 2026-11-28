const ENVIDO_NAMES: Record<string, string> = {
  envido: "Envido", envido2: "Envido", real_envido: "Real Envido", falta_envido: "Falta Envido",
};
const FLOR_NAMES: Record<string, string> = {
  flor: "Flor", contra_flor: "Contra Flor", contra_flor_resto: "Contra Flor e o resto",
};

export function onlineVoiceText(eventId: string | null, level: number) {
  const [event, action] = (eventId ?? "").replace(/^team_action:/, "").split(":");
  if (event === "call_truco" || event === "raise_truco") {
    if (level === 2) return "Truco";
    if (level === 3) return event === "raise_truco" ? "Quero e Retruco" : "Retruco";
    if (level === 4) return event === "raise_truco" ? "Quero e Vale Quatro" : "Vale Quatro";
  }
  if (event === "call_envido") return ENVIDO_NAMES[action ?? "envido"];
  if (event === "call_flor") return FLOR_NAMES[action ?? "flor"];
  if (/^accept_(truco|envido|flor)$/.test(event)) return "Quero";
  if (/^refuse_(truco|envido|flor)$/.test(event)) return "Não quero";
}
