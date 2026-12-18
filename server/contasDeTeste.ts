/**
 * Limpeza única das contas de teste que vieram na carga da Manus (QA, torneio, discovery, cross-host).
 * São contas com e-mail em domínio RESERVADO (RFC 2606 / RFC 6761): `.local`, `.test`, `.invalid`, `.example`,
 * `.localhost`, `example.com`, `example.org` e `example.net` (e subdomínios). Nenhum jogador real tem um desses
 * endereços. Cada envio em massa para elas volta como bounce e pesa na reputação do domínio de envio.
 *
 * Quem apaga é `deleteUserById` (server/db.ts), a mesma rotina do painel de administrador: conta sem histórico
 * financeiro é apagada; conta com histórico (Pix, extrato, compra ou saldo) é desativada e passa a se chamar
 * "Conta removida". Este módulo só escolhe QUAIS contas e confere as travas; não toca no banco: recebe as linhas e
 * a função que exclui (assim o teste roda sem banco e a CLI usa a rotina de verdade).
 *
 * Travas (`limpar` só age com as três):
 *   - `confirmo` (flag --confirmo);
 *   - `esperado` igual ao número de contas escolhidas agora (o `listar` mostra o número; se alguém criou ou
 *     apagou conta no meio, a contagem muda e nada é feito);
 *   - administradores e contas já removidas nunca entram, mesmo com e-mail de teste.
 * A saída só tem contagens e números de conta: nunca e-mail, nome ou senha.
 */

/** Terminação do domínio que só existe para teste. */
export const SUFIXOS_RESERVADOS = ["local", "test", "invalid", "example", "localhost"] as const;
/** Domínios de exemplo (e os subdomínios deles). */
export const DOMINIOS_EXEMPLO = ["example.com", "example.org", "example.net"] as const;

export function ehEmailDeTeste(email: string | null | undefined): boolean {
  if (typeof email !== "string" || !email.includes("@")) return false;
  const dominio = email.trim().toLowerCase().split("@").pop() ?? "";
  if (!dominio) return false;
  const ultimo = dominio.split(".").pop() ?? "";
  if ((SUFIXOS_RESERVADOS as readonly string[]).includes(ultimo)) return true;
  return DOMINIOS_EXEMPLO.some(d => dominio === d || dominio.endsWith(`.${d}`));
}

export interface LinhaConta {
  id: number;
  email: string | null;
  role: string;
  openId: string;
}

/** Contas de teste que podem ser limpas, em ordem de id: e-mail de domínio reservado, não administrador e não removida. */
export function selecionarContasDeTeste(linhas: readonly LinhaConta[]): number[] {
  return linhas
    .filter(l => ehEmailDeTeste(l.email) && l.role !== "admin" && !String(l.openId).startsWith("removida-"))
    .map(l => l.id)
    .sort((a, b) => a - b);
}

export interface OpcoesLimpeza {
  modo: "listar" | "limpar";
  /** Todas as contas (id, e-mail, papel, openId), lidas agora. */
  linhas: readonly LinhaConta[];
  /** Quantas partidas cada conta tem (só para mostrar). */
  partidas?: ReadonlyMap<number, number>;
  confirmo?: boolean;
  esperado?: number | null;
  /** `deleteUserById` do jogo. */
  excluir: (id: number) => Promise<{ mode: "deleted" | "anonymized" }>;
  /** Lê as contas de novo depois de limpar (para contar as que sobraram). */
  reler?: () => Promise<readonly LinhaConta[]>;
}

export interface ResultadoLimpeza {
  /** 0 ok; 1 houve falha em alguma conta; 2 uso errado ou falta confirmação; 3 a contagem esperada não bate. */
  codigo: 0 | 1 | 2 | 3;
  ids: number[];
  apagadas: number;
  desativadas: number;
  falhas: number[];
  sobraram: number | null;
  linhas: string[];
}

export async function limparContasDeTeste(op: OpcoesLimpeza): Promise<ResultadoLimpeza> {
  const ids = selecionarContasDeTeste(op.linhas);
  const saida: string[] = [];
  const r: ResultadoLimpeza = { codigo: 0, ids, apagadas: 0, desativadas: 0, falhas: [], sobraram: null, linhas: saida };
  saida.push(`--- modo ${op.modo}`);
  saida.push(`contas ${op.linhas.length} | de teste (e-mail em domínio reservado) ${ids.length} | demais ${op.linhas.length - ids.length}`);
  saida.push(`ids de teste: ${ids.join(",")}`);
  if (op.partidas) saida.push(`partidas das contas de teste: ${ids.reduce((s, id) => s + (op.partidas!.get(id) ?? 0), 0)}`);
  if (op.modo === "listar") return r;

  if (!op.confirmo) {
    saida.push("RECUSADO: falta --confirmo; nada foi alterado");
    r.codigo = 2;
    return r;
  }
  if (op.esperado == null || !Number.isInteger(op.esperado) || op.esperado < 0) {
    saida.push("RECUSADO: falta --esperado <quantas contas>; nada foi alterado");
    r.codigo = 2;
    return r;
  }
  if (op.esperado !== ids.length) {
    saida.push(`RECUSADO: --esperado ${op.esperado} não bate com ${ids.length} conta(s) de teste agora; nada foi alterado`);
    r.codigo = 3;
    return r;
  }
  for (const id of ids) {
    try {
      const { mode } = await op.excluir(id);
      if (mode === "deleted") r.apagadas++;
      else r.desativadas++;
    } catch {
      r.falhas.push(id);
    }
  }
  saida.push(`RESUMO apagadas ${r.apagadas} | desativadas (com histórico financeiro) ${r.desativadas} | falhas ${r.falhas.length}${r.falhas.length ? ` (ids: ${r.falhas.join(",")})` : ""}`);
  if (op.reler) {
    const depois = await op.reler();
    r.sobraram = selecionarContasDeTeste(depois).length;
    saida.push(`contas agora ${depois.length} | de teste que sobraram ${r.sobraram}`);
  }
  if (r.falhas.length) r.codigo = 1;
  return r;
}
