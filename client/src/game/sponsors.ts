import { installSponsorSlots } from "./sponsorSlots";

export function startLegacySponsorHooks(): void {
  // O runtime legado expõe os hooks de patrocínio após inicializar as telas.
  installSponsorSlots();
  window.dispatchEvent(new Event("truco:sponsors-ready"));
}
