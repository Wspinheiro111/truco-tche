/**
 * Mídia de patrocinador enviada pelo painel e guardada no próprio site: `/manus-storage/sponsors/<id>.<ext>`.
 * Regra única do servidor (cadastro e rota do armazenamento) e do jogo. O painel (runtime legado) é um script solto,
 * sem import, e guarda uma cópia da expressão; patrocinadorPainel.test.ts falha se ela ficar diferente.
 */
export const SPONSOR_MEDIA_EXTENSIONS = ["png", "jpg", "jpeg", "webp", "gif", "mp4", "webm"] as const;

const FILE = `sponsors/[A-Za-z0-9_-]{6,32}\\.(?:${SPONSOR_MEDIA_EXTENSIONS.join("|")})`;
/** Chave no armazenamento. Sem a opção `m`, `^` e `$` pegam o texto inteiro: quebra de linha no fim não passa. */
export const SPONSOR_MEDIA_KEY = new RegExp(`^${FILE}$`);
/** Endereço no próprio site. */
export const SPONSOR_MEDIA_PATH = new RegExp(`^/manus-storage/${FILE}$`);
