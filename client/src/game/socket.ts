const loadedScripts = new Map<string, Promise<void>>();

function loadExternalScript(src: string): Promise<void> {
  const existing = loadedScripts.get(src);
  if (existing) return existing;
  const promise = new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(`Não foi possível carregar ${src}`));
    document.head.appendChild(script);
  });
  loadedScripts.set(src, promise);
  return promise;
}

type SocketLike = { on: (event: string, cb: (...args: any[]) => void) => unknown } & Partial<Record<"disconnect" | "close" | "connect" | "open", (...args: any[]) => unknown>>;
/** Sockets vivos. O que foi encerrado sai daqui (não fica preso na memória). */
const createdSockets = new Set<SocketLike>();
const socketHooks: Array<(socket: SocketLike) => void> = [];

/** Quantos sockets o registro guarda agora (para teste). */
export function trackedSocketCount(): number {
  return createdSockets.size;
}

/**
 * Registra um socket criado: ganchos rodam já, e ele sai do registro ao ser encerrado.
 * O runtime aposenta a conexão com `old.off(); old.disconnect()`, e o off() apaga
 * qualquer ouvinte: por isso a saída fica no próprio disconnect()/close() do socket,
 * não num ouvinte. Se o mesmo socket for reaberto (connect/open), volta ao registro.
 */
export function trackSocket(socket: SocketLike): void {
  createdSockets.add(socket);
  const wrap = (name: "disconnect" | "close" | "connect" | "open", tracked: boolean) => {
    const orig = socket[name];
    if (typeof orig !== "function") return;
    socket[name] = function (this: unknown, ...args: unknown[]) {
      if (tracked) createdSockets.add(socket);
      else createdSockets.delete(socket);
      return orig.apply(this, args);
    };
  };
  wrap("disconnect", false);
  wrap("close", false);
  wrap("connect", true);
  wrap("open", true);
  // Servidor encerrou de vez (sem reconexão automática): também sai.
  socket.on("disconnect", (reason: unknown) => {
    if (String(reason) === "io server disconnect") createdSockets.delete(socket);
  });
  for (const hook of socketHooks) {
    try { hook(socket); } catch (error) { console.warn("[Socket] Gancho falhou", error); }
  }
}

/**
 * Chama `hook` para cada socket criado pelo jogo, na hora da criação (e para os que
 * já existem). Assim um ouvinte nunca perde o primeiro evento da conexão.
 */
export function onSocketCreated(hook: (socket: SocketLike) => void): void {
  socketHooks.push(hook);
  for (const socket of Array.from(createdSockets)) hook(socket);
}

function withSocketHooks(factory: (...args: unknown[]) => SocketLike) {
  const wrapped = function (this: unknown, ...args: unknown[]) {
    const socket = factory.apply(this, args);
    if (socket && typeof socket.on === "function") trackSocket(socket);
    return socket;
  };
  // O runtime usa io.Manager e afins: mantém as propriedades da fábrica original.
  return Object.assign(wrapped, factory);
}

export async function prepareSocketIo(): Promise<void> {
  if (typeof window._sioFn === "function") return;
  await loadExternalScript("/api/socketio/socket.io.js");
  window._sioFn = typeof window.io === "function" ? withSocketHooks(window.io as (...args: unknown[]) => SocketLike) : null;
  window._sioClientReady = Boolean(window._sioFn);
}

export async function ensureInPersonQrLibraries(): Promise<void> {
  await Promise.all([
    typeof window.QRCode === "undefined" ? loadExternalScript("https://cdn.jsdelivr.net/npm/qrcodejs@1.0.0/qrcode.min.js") : Promise.resolve(),
    typeof window.Html5Qrcode === "undefined" ? loadExternalScript("https://unpkg.com/html5-qrcode@2.3.8/html5-qrcode.min.js") : Promise.resolve(),
  ]);
}

declare global {
  interface Window {
    _sioFn?: unknown;
    _sioClientReady?: boolean;
    QRCode?: unknown;
    Html5Qrcode?: unknown;
    Peer?: unknown;
    __trucoEnsureQrLibraries?: () => Promise<void>;
    io?: unknown;
  }
}
