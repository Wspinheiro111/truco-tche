/**
 * Limpeza única das contas de teste que vieram na carga da Manus (QA, torneio, discovery, cross-host).
 * São contas com e-mail em domínio RESERVADO (RFC 2606 / RFC 6761 / RFC 6762): `.local`, `.test`, `.invalid`,
 * `.example`, `.localhost`, `example.com`, `example.org` e `example.net` (e subdomínios). Um endereço reservado
 * não prova sozinho que ninguém real o usou: por isso a limpeza só age sobre uma LISTA DE IDS que o operador
 * conferiu (`listar`) e aprovou (`--ids`), nunca sobre "quantas contas".
 *
 * Quem apaga é `deleteUserById` (server/db.ts), a mesma rotina do painel de administrador: conta sem histórico
 * financeiro é apagada; conta com histórico (Pix, extrato, compra ou saldo) é desativada e passa a se chamar
 * "Conta removida". Este módulo só escolhe QUAIS contas e confere as travas; não toca no banco: recebe as linhas e
 * a função que exclui (assim o teste roda sem banco e a CLI usa a rotina de verdade).
 *
 * Travas (`limpar` só age com todas):
 *   - `--confirmo`;
 *   - `--ids` IGUAL, conta por conta, ao conjunto de contas de teste de agora (o `listar` mostra a lista). Se
 *     alguém criou, apagou ou mudou uma conta no meio, o conjunto muda e nada é feito (código 3);
 *   - dentro da transação de cada exclusão, com a conta já travada e antes de qualquer escrita, `contaElegivel`
 *     confere de novo e-mail, papel e estado: conta que mudou de condição é RECUSADA e nada nela é alterado;
 *   - administradores e contas já removidas nunca entram, mesmo com e-mail de teste.
 * A saída só tem contagens, números de conta, a classe do domínio reservado e datas: nunca e-mail, nome ou senha.
 */

/** Terminação do domínio que só existe para teste. */
export const SUFIXOS_RESERVADOS = ["local", "test", "invalid", "example", "localhost"] as const;
/** Domínios de exemplo (e os subdomínios deles). */
export const DOMINIOS_EXEMPLO = ["example.com", "example.org", "example.net"] as const;

function dominioDe(email: string | null | undefined): string {
  if (typeof email !== "string" || !email.includes("@")) return "";
  return email.trim().toLowerCase().split("@").pop() ?? "";
}

/** Qual regra reservada pegou o domínio ("local", "test", "invalid", "example", "localhost", "example.com"...), ou null. */
export function classeDoDominio(email: string | null | undefined): string | null {
  const dominio = dominioDe(email);
  if (!dominio) return null;
  const ultimo = dominio.split(".").pop() ?? "";
  if ((SUFIXOS_RESERVADOS as readonly string[]).includes(ultimo)) return ultimo;
  return DOMINIOS_EXEMPLO.find(d => dominio === d || dominio.endsWith(`.${d}`)) ?? null;
}

export function ehEmailDeTeste(email: string | null | undefined): boolean {
  return classeDoDominio(email) !== null;
}

export interface LinhaConta {
  id: number;
  email: string | null;
  role: string;
  openId: string;
}

/**
 * Uma conta pode ser limpa? E-mail de domínio reservado, não administrador e não removida. É a ÚNICA definição:
 * a escolha inicial (`selecionarContasDeTeste`) e a conferência dentro da transação de cada exclusão usam esta.
 * `null` (a conta já não existe) não é elegível.
 */
export function contaElegivel(conta: LinhaConta | null | undefined): boolean {
  return !!conta && ehEmailDeTeste(conta.email) && conta.role !== "admin" && !String(conta.openId).startsWith("removida-");
}

/** Contas de teste que podem ser limpas, em ordem de id. */
export function selecionarContasDeTeste(linhas: readonly LinhaConta[]): number[] {
  return linhas
    .filter(contaElegivel)
    .map(l => l.id)
    .sort((a, b) => a - b);
}

/** O que o `listar` mostra de cada conta, para o operador conferir a lista antes de aprovar (nada de dado pessoal). */
export interface DetalheConta {
  partidas: number;
  /** Tem Pix, extrato, compra ou saldo: a rotina vai DESATIVAR em vez de apagar (informativo; a rotina decide na hora). */
  financeiro: boolean;
  /** AAAA-MM-DD */
  criada: string | null;
  /** AAAA-MM-DD */
  ultimoAcesso: string | null;
}

export type ArgumentosLimpeza =
  | { ok: true; modo: "listar" }
  | { ok: true; modo: "limpar"; ids: number[] | null; confirmo: boolean }
  | { ok: false; mensagem: string };

export const USO = "Uso: limpar-contas-teste.mjs listar | limpar --ids <a lista do listar, separada por vírgula> --confirmo";
const LISTA_DE_IDS = /^[1-9]\d{0,9}(,[1-9]\d{0,9})*$/;

/**
 * Lê os argumentos com rigor: nada além do previsto, cada opção no máximo uma vez, `--ids` só com a lista de números
 * (sem repetir). As mensagens nunca reproduzem o que foi digitado.
 */
export function lerArgumentos(args: readonly string[]): ArgumentosLimpeza {
  const modo = args[0];
  if (modo !== "listar" && modo !== "limpar") return { ok: false, mensagem: USO };
  const resto = args.slice(1);
  if (modo === "listar") {
    return resto.length === 0 ? { ok: true, modo } : { ok: false, mensagem: "o listar não tem argumentos; " + USO };
  }
  let ids: number[] | null = null;
  let confirmo = false;
  for (let i = 0; i < resto.length; i++) {
    const a = resto[i];
    if (a === "--confirmo") {
      if (confirmo) return { ok: false, mensagem: "argumento repetido: --confirmo" };
      confirmo = true;
    } else if (a === "--ids") {
      if (ids) return { ok: false, mensagem: "argumento repetido: --ids" };
      const valor = resto[++i];
      if (typeof valor !== "string" || !LISTA_DE_IDS.test(valor)) {
        return { ok: false, mensagem: "valor inválido em --ids: use a lista de números do listar, separada por vírgula, sem repetir" };
      }
      const lista = valor.split(",").map(Number);
      if (lista.some(n => !Number.isSafeInteger(n) || n > 2147483647) || new Set(lista).size !== lista.length) {
        return { ok: false, mensagem: "valor inválido em --ids: use a lista de números do listar, separada por vírgula, sem repetir" };
      }
      ids = lista;
    } else if (a === "--esperado") {
      return { ok: false, mensagem: "o --esperado foi trocado por --ids <a lista do listar>; " + USO };
    } else {
      return { ok: false, mensagem: "argumento desconhecido; " + USO };
    }
  }
  return { ok: true, modo, ids, confirmo };
}

export interface OpcoesLimpeza {
  modo: "listar" | "limpar";
  /** Todas as contas (id, e-mail, papel, openId), lidas agora. */
  linhas: readonly LinhaConta[];
  /** Detalhes de cada conta (só para o `listar` mostrar). */
  detalhes?: ReadonlyMap<number, DetalheConta>;
  confirmo?: boolean;
  /** A lista exata de ids que o operador conferiu no `listar`. */
  ids?: readonly number[] | null;
  /**
   * `deleteUserById` do jogo, chamado com `confirmar: contaElegivel` (a conferência dentro da transação). Se a conta mudou
   * de condição, ela lança um erro de nome `UserDeletionRefusedError`: vira "recusada", não "falha".
   */
  excluir: (id: number) => Promise<{ mode: "deleted" | "anonymized" }>;
  /** Lê as contas de novo depois de limpar (para conferir se sobrou alguma). */
  reler?: () => Promise<readonly LinhaConta[]>;
  /** Cada linha da saída é entregue aqui assim que nasce, para o relatório não se perder se algo falhar depois. */
  emitir?: (linha: string) => void;
}

export interface ResultadoLimpeza {
  /**
   * 0 ok; 1 alguma conta falhou, foi recusada porque mudou de condição, ainda sobrou conta de teste ou a conferência
   * final não pôde ser feita; 2 uso errado ou falta confirmação; 3 a lista de ids não bate com as contas de teste de agora.
   */
  codigo: 0 | 1 | 2 | 3;
  ids: number[];
  apagadas: number;
  desativadas: number;
  recusadas: number[];
  falhas: number[];
  /** Quantas contas de teste ainda eram elegíveis na conferência final (null = não conferiu). */
  sobraram: number | null;
  linhas: string[];
}

const fmt = (ids: readonly number[]) => ids.join(",");

export async function limparContasDeTeste(op: OpcoesLimpeza): Promise<ResultadoLimpeza> {
  const ids = selecionarContasDeTeste(op.linhas);
  const saida: string[] = [];
  const dizer = (linha: string) => { saida.push(linha); op.emitir?.(linha); };
  const r: ResultadoLimpeza = { codigo: 0, ids, apagadas: 0, desativadas: 0, recusadas: [], falhas: [], sobraram: null, linhas: saida };
  dizer(`--- modo ${op.modo}`);
  dizer(`contas ${op.linhas.length} | de teste (e-mail em domínio reservado) ${ids.length} | demais ${op.linhas.length - ids.length}`);
  dizer(`ids de teste: ${fmt(ids)}`);
  if (op.modo === "listar") {
    const porId = new Map(op.linhas.map(l => [l.id, l]));
    let partidas = 0;
    for (const id of ids) {
      const d = op.detalhes?.get(id);
      partidas += d?.partidas ?? 0;
      dizer(`id ${id} | domínio ${classeDoDominio(porId.get(id)?.email) ?? "-"} | partidas ${d?.partidas ?? 0} | histórico financeiro ${d?.financeiro ? "sim (será desativada)" : "não (será apagada)"} | criada ${d?.criada ?? "-"} | último acesso ${d?.ultimoAcesso ?? "nunca"}`);
    }
    if (op.detalhes) dizer(`partidas das contas de teste: ${partidas}`);
    return r;
  }

  if (!op.confirmo) {
    dizer("RECUSADO: falta --confirmo; nada foi alterado");
    r.codigo = 2;
    return r;
  }
  const pedidos = op.ids ?? null;
  if (!pedidos || pedidos.length === 0 || pedidos.some(n => !Number.isInteger(n) || n < 1) || new Set(pedidos).size !== pedidos.length) {
    dizer("RECUSADO: falta --ids <a lista do listar> (números inteiros, sem repetir); nada foi alterado");
    r.codigo = 2;
    return r;
  }
  const faltam = ids.filter(id => !pedidos.includes(id));
  const sobram = pedidos.filter(id => !ids.includes(id)).sort((a, b) => a - b);
  if (faltam.length || sobram.length) {
    dizer(`RECUSADO: --ids não bate com as contas de teste de agora (faltam na lista: ${fmt(faltam) || "nenhuma"} | a mais na lista: ${fmt(sobram) || "nenhuma"}); nada foi alterado`);
    r.codigo = 3;
    return r;
  }
  for (const id of ids) {
    try {
      const { mode } = await op.excluir(id);
      if (mode === "deleted") r.apagadas++;
      else r.desativadas++;
    } catch (e) {
      if (e instanceof Error && e.name === "UserDeletionRefusedError") r.recusadas.push(id);
      else r.falhas.push(id);
    }
  }
  dizer(
    `RESUMO apagadas ${r.apagadas} | desativadas (com histórico financeiro) ${r.desativadas}`
    + ` | recusadas (a conta mudou de condição) ${r.recusadas.length}${r.recusadas.length ? ` (ids: ${fmt(r.recusadas)})` : ""}`
    + ` | falhas ${r.falhas.length}${r.falhas.length ? ` (ids: ${fmt(r.falhas)})` : ""}`,
  );
  let incompleta = r.falhas.length > 0 || r.recusadas.length > 0;
  if (op.reler) {
    try {
      const depois = await op.reler();
      const restantes = selecionarContasDeTeste(depois);
      r.sobraram = restantes.length;
      dizer(`contas agora ${depois.length} | de teste que sobraram ${r.sobraram}`);
      if (restantes.length) {
        dizer(`AVISO: ainda há conta de teste (ids: ${fmt(restantes)}); rode o listar de novo e confira antes de repetir`);
        incompleta = true;
      }
    } catch {
      dizer("AVISO: a conferência final não pôde ser feita; as exclusões acima já foram concluídas; rode o listar para conferir");
      incompleta = true;
    }
  }
  if (incompleta) r.codigo = 1;
  return r;
}
