/**
 * Limpeza única das contas de teste da carga da Manus (lógica e travas em server/contasDeTeste.ts). Roda dentro da
 * imagem do jogo, com o usuário `truco_app` (DATABASE_URL montada pelo compose a partir do volume de segredos), e
 * apaga pela MESMA rotina do painel de administrador (`deleteUserById`).
 *
 *   listar                          : só lê; mostra quantas contas de teste há e os números delas.
 *   limpar --esperado <n> --confirmo : apaga (ou desativa, se tiver histórico financeiro). Recusa se <n> não for a
 *                                      contagem de agora (código 3) ou se faltar --confirmo (código 2).
 *
 * Faça um backup antes (README, "Contas de teste"). A saída nunca traz e-mail, nome ou senha.
 */
import mysql from "mysql2/promise";
import { deleteUserById } from "../server/db";
import { limparContasDeTeste, type LinhaConta } from "../server/contasDeTeste";

const args = process.argv.slice(2);
const modo = args[0];
const sair = (codigo: number, msg: string): never => { console.log(msg); process.exit(codigo); };

if (modo !== "listar" && modo !== "limpar") sair(2, "Uso: limpar-contas-teste.mjs listar | limpar --esperado <n> --confirmo");
const resto = args.slice(1);
const confirmo = resto.includes("--confirmo");
const i = resto.indexOf("--esperado");
const esperado = i >= 0 && /^\d+$/.test(resto[i + 1] ?? "") ? Number(resto[i + 1]) : null;
for (const a of resto) {
  if (a === "--confirmo" || a === "--esperado" || /^\d+$/.test(a)) continue;
  sair(2, `argumento desconhecido: ${a.slice(0, 40)}`);
}

const url = process.env.DATABASE_URL ?? sair(2, "sem DATABASE_URL");
const u = new URL(url);
const conn = await mysql.createConnection({
  host: u.hostname,
  port: Number(u.port || 3306),
  user: decodeURIComponent(u.username),
  password: decodeURIComponent(u.password),
  database: u.pathname.replace(/^\//, ""),
});

async function ler(): Promise<LinhaConta[]> {
  const [rows] = await conn.query("SELECT id, email, role, openId FROM users ORDER BY id");
  return rows as LinhaConta[];
}

const [pm] = await conn.query("SELECT userId, COUNT(*) AS n FROM matches GROUP BY userId");
const partidas = new Map((pm as Array<{ userId: number; n: number }>).map(r => [r.userId, Number(r.n)]));

const resultado = await limparContasDeTeste({
  modo,
  linhas: await ler(),
  partidas,
  confirmo,
  esperado,
  excluir: deleteUserById,
  reler: ler,
});
for (const linha of resultado.linhas) console.log(linha);
await conn.end();
process.exit(resultado.codigo);
