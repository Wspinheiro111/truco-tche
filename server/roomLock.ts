/**
 * Uma operação por vez em cada sala.
 *
 * Cada ação de uma sala online (jogada, Truco, Envido, Flor, desistência, tempo esgotado,
 * próxima mão, reconexão, sincronização) lê o estado da sala em memória, valida, aplica a
 * transição, grava o snapshot com controle de versão e só então avisa os jogadores. Se duas
 * ações da mesma sala se intercalam nesse caminho, a segunda parte da mesma versão que a
 * primeira ainda está gravando: perde a gravação, a sala volta ao estado gravado e a jogada
 * legítima é recusada ("Estado atualizado por outra instância").
 *
 * `withRoomLock` executa as operações da mesma sala uma depois da outra, na ordem de chegada,
 * do começo ao fim (inclusive a gravação e a emissão). Salas diferentes não se esperam.
 *
 * O que isto NÃO substitui: a gravação otimista por versão no banco (`updateActiveOnlineGame`)
 * continua sendo a proteção entre instâncias do servidor; esta fila só existe na memória de
 * uma instância e serve para a instância não competir consigo mesma.
 *
 * Regras de uso:
 *  - a trava é tomada só na ENTRADA (o manipulador do socket, o temporizador, a tarefa); as
 *    funções internas que a operação chama não a tomam de novo, ou esperariam por si mesmas;
 *  - uma operação com a trava nunca espera por outra sala;
 *  - uma operação que falha (lança) libera a sala para a seguinte.
 */

const tails = new Map<string, Promise<void>>();

/** Operações da sala `code` esperando ou em andamento (para os testes e o monitoramento). */
export function roomLockPending(code: string): boolean {
  return tails.has(code);
}

export function withRoomLock<T>(code: string | null | undefined, operation: () => Promise<T> | T): Promise<T> {
  // Sem sala (o socket ainda não entrou em nenhuma): nada a serializar.
  if (!code) return Promise.resolve().then(operation);
  const previous = tails.get(code) ?? Promise.resolve();
  // A anterior terminando bem ou mal libera a seguinte.
  const run = previous.then(operation);
  const tail = run.then(() => undefined, () => undefined);
  tails.set(code, tail);
  void tail.then(() => {
    if (tails.get(code) === tail) tails.delete(code);
  });
  return run;
}
