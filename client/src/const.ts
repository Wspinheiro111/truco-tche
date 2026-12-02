export { COOKIE_NAME, ONE_YEAR_MS } from "@shared/const";

/**
 * Para onde mandar quem precisa entrar: a tela de login do próprio app.
 *
 * O login externo não é mais montado aqui: a ida precisa de um nonce gravado pelo
 * servidor num cookie (auth.loginUrl / startGoogleLink), e um `state` feito no navegador
 * seria recusado na volta. A tela de entrar do app pede esse endereço ao servidor.
 */
export const LOGIN_PATH = "/?conta=entrar";

export const getLoginUrl = () => LOGIN_PATH;

/** Já estamos indo para a tela de entrar? Evita redirecionar de novo para o mesmo lugar. */
export const isOnLoginPath = () =>
  typeof window !== "undefined" && new URLSearchParams(window.location.search).get("conta") === "entrar";
