/**
 * Limpeza única das contas de teste da carga da Manus (lógica e travas em server/contasDeTeste.ts). Roda dentro da
 * imagem do jogo, com o usuário `truco_app` (DATABASE_URL montada pelo compose a partir do volume de segredos), e
 * apaga pela MESMA rotina do painel de administrador (`deleteUserById`).
 *
 *   listar                          : só lê; mostra as contas de teste (id, classe do domínio, partidas, se tem
 *                                     histórico financeiro, datas) e a lista de ids para aprovar.
 *   limpar --ids <lista> --confirmo  : apaga (ou desativa, se tiver histórico financeiro) EXATAMENTE essas contas. Recusa
 *                                     se a lista não for igual às contas de teste de agora (código 3) ou se faltar
 *                                     --confirmo/--ids (código 2). Cada exclusão confere de novo a conta dentro da
 *                                     transação e recusa a que mudou de condição.
 *
 * Faça um backup antes (README, "Contas de teste"). A saída nunca traz e-mail, nome ou senha, nem o texto de um erro
 * do banco: só códigos como ER_ACCESS_DENIED_ERROR.
 */
import mysql from "mysql2/promise";
import { deleteUserById, sanitizarLogsDeErro } from "../server/db";
import { codigoSeguroDoErro } from "../server/erroSeguro";
import { contaElegivel, lerArgumentos, limparContasDeTeste, type DetalheConta, type LinhaConta } from "../server/contasDeTeste";

// Os registros de erro internos que a rotina reutilizada e o pool do jogo fazem (server/db.ts) passam a trazer só o
// código do erro, como as mensagens deste comando: a mensagem de um erro do banco pode trazer usuário, servidor ou valores.
sanitizarLogsDeErro(true);
const codigoDoErro = codigoSeguroDoErro;

function dia(v: unknown): string | null {
  const d = v instanceof Date ? v : typeof v === "string" || typeof v === "number" ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : null;
}

async function principal(): Promise<number> {
  const a = lerArgumentos(process.argv.slice(2));
  if (!a.ok) {
    console.log(a.mensagem);
    return 2;
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.log("sem DATABASE_URL");
    return 2;
  }

  let conn: mysql.Connection | null = null;
  try {
    const u = new URL(url);
    conn = await mysql.createConnection({
      host: u.hostname,
      port: Number(u.port || 3306),
      user: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
      database: u.pathname.replace(/^\//, ""),
    });
    const c = conn;
    const ler = async (): Promise<LinhaConta[]> => {
      const [rows] = await c.query("SELECT id, email, role, openId FROM users ORDER BY id");
      return rows as LinhaConta[];
    };

    const linhas = await ler();
    let detalhes: Map<number, DetalheConta> | undefined;
    if (a.modo === "listar") {
      // Só para o operador conferir a lista; quem decide apagar ou desativar é a rotina do jogo, na hora.
      const [pm] = await c.query("SELECT userId, COUNT(*) AS n FROM matches GROUP BY userId");
      const [fin] = await c.query(
        "SELECT userId FROM pixPayments UNION SELECT userId FROM pilasTransactions UNION SELECT userId FROM userPurchases"
        + " UNION SELECT userId FROM pilasBalance WHERE balance <> 0 OR totalPurchased <> 0 OR totalSpent <> 0",
      );
      const [us] = await c.query("SELECT id, createdAt, lastSignedIn FROM users");
      const partidas = new Map((pm as Array<{ userId: number; n: number }>).map(r => [r.userId, Number(r.n)]));
      const comFinanceiro = new Set((fin as Array<{ userId: number }>).map(r => r.userId));
      detalhes = new Map((us as Array<{ id: number; createdAt: unknown; lastSignedIn: unknown }>).map(r => [r.id, {
        partidas: partidas.get(r.id) ?? 0,
        financeiro: comFinanceiro.has(r.id),
        criada: dia(r.createdAt),
        ultimoAcesso: dia(r.lastSignedIn),
      }]));
    }

    const resultado = await limparContasDeTeste({
      modo: a.modo,
      linhas,
      detalhes,
      confirmo: a.modo === "limpar" ? a.confirmo : false,
      ids: a.modo === "limpar" ? a.ids : null,
      // A conferência DENTRO da transação de cada exclusão: conta que mudou de condição é recusada, nada nela é alterado.
      excluir: id => deleteUserById(id, { confirmar: conta => contaElegivel(conta) }),
      reler: ler,
      emitir: linha => console.log(linha),
    });
    return resultado.codigo;
  } catch (e) {
    console.log(`ERRO (${codigoDoErro(e)}): a limpeza parou; se já houve exclusões, o relatório está acima; rode o listar para conferir o estado`);
    return 1;
  } finally {
    if (conn) await conn.end().catch(() => undefined);
  }
}

process.on("unhandledRejection", () => {
  console.log("ERRO (erro inesperado): a limpeza parou; rode o listar para conferir o estado");
  process.exit(1);
});
process.exit(await principal());
