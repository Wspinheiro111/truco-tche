/**
 * Vínculo socket → mesa, com a identidade de cada vínculo (P2-23-03).
 *
 * Uma ação de um socket entra na fila da mesa que ele ocupava ao chegar e só roda se, ao
 * pegar a trava, o socket ainda estiver no MESMO vínculo. Comparar só o código da mesa não
 * basta: o socket pode sair da mesa A, ir para B e voltar para A enquanto a ação espera
 * (A→B→A), e a ação antiga rodaria na volta como se nada tivesse mudado. Cada troca de mesa
 * (ou saída) dá ao vínculo uma marca nova; regravar a mesma mesa não muda a marca, para não
 * cancelar ações legítimas (sincronização e reconexão regravam o vínculo atual).
 */
export class SocketBindings extends Map<string, string> {
  private seq = 0;
  private readonly marks = new Map<string, number>();

  override set(socketId: string, code: string): this {
    if (super.get(socketId) !== code || !this.marks?.has(socketId)) this.marks?.set(socketId, ++this.seq);
    return super.set(socketId, code);
  }

  override delete(socketId: string): boolean {
    this.marks.delete(socketId);
    return super.delete(socketId);
  }

  override clear(): void {
    this.marks.clear();
    super.clear();
  }

  /** A marca do vínculo atual do socket (undefined sem vínculo). */
  mark(socketId: string): number | undefined {
    return this.marks.get(socketId);
  }
}
