import { avaliarMigracao, collectClientKeys, keyFromSponsorUrl, migrateFiles, type MigrationReport } from "./migrarArquivos";

/**
 * Lógica do comando `migrar-arquivos-manus` (P2-073-05, R2-04, R3-02), separada do processo para ser testada com
 * banco e origem falsos. Devolve o CÓDIGO DE SAÍDA: 0 = migração completa e verificada; 1 = incompleta ou recusada
 * por falta de integridade; 2 = uso/configuração inválidos (nada é alterado).
 */
export type MigrationDb = {
  query(sql: string, params?: unknown[]): Promise<[unknown, unknown?]>;
  beginTransaction(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
};

export type MigrationCliOptions = {
  args: string[];
  env: Record<string, string | undefined>;
  /** URL do banco (DATABASE_URL) já validada pelo chamador; usada para a trava de destino da reescrita. */
  databaseUrl: URL;
  db: MigrationDb;
  storageDir: string;
  repoRoot: string;
  fetchFn?: typeof fetch;
  out?: (text: string) => void;
  err?: (text: string) => void;
};

export type MigrationCliResult = { code: number; report?: MigrationReport; reescritos: number };

const LOOPBACK = ["127.0.0.1", "localhost", "::1", "[::1]"];

export async function runMigrationCli(options: MigrationCliOptions): Promise<MigrationCliResult> {
  const { args, env, db, databaseUrl } = options;
  const out = options.out ?? (text => console.log(text));
  const err = options.err ?? (text => console.error(text));
  const flag = (name: string) => args.includes(name);
  const value = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

  const origin = value("--origem");
  if (!origin || !options.storageDir) {
    err("Defina --origem <url da Manus>, STORAGE_DIR e DATABASE_URL.");
    return { code: 2, reescritos: 0 };
  }
  const simular = flag("--simular");
  const reescrever = flag("--reescrever-patrocinadores");
  // Travas da reescrita conferidas ANTES de qualquer cópia: um destino errado não deve nem começar.
  if (reescrever) {
    if (simular) { err("Recusado: --reescrever-patrocinadores não vale com --simular."); return { code: 2, reescritos: 0 }; }
    if (!LOOPBACK.includes(databaseUrl.hostname)) {
      err(`Recusado: --reescrever-patrocinadores só escreve no banco da VPS (loopback), mas DATABASE_URL aponta para ${databaseUrl.hostname}.`);
      return { code: 2, reescritos: 0 };
    }
    const alvo = `${databaseUrl.hostname}:${databaseUrl.port || "3306"}${databaseUrl.pathname}`;
    if (env.MIGRACAO_BANCO_DESTINO !== alvo) {
      err(`Recusado: defina MIGRACAO_BANCO_DESTINO=${alvo} para confirmar o banco que será alterado.`);
      return { code: 2, reescritos: 0 };
    }
  }

  const keys = new Set<string>(await collectClientKeys(options.repoRoot));
  const [certs] = await db.query("SELECT championCertificateKey AS k FROM onlineTournaments WHERE championCertificateKey IS NOT NULL");
  for (const row of certs as Array<{ k: string }>) keys.add(row.k);
  const [sponsors] = await db.query("SELECT id, mediaUrl FROM sponsors");
  const sponsorKeys = new Map<number, string>();
  const semChave: number[] = [];
  for (const row of sponsors as Array<{ id: number; mediaUrl: string }>) {
    const k = keyFromSponsorUrl(row.mediaUrl ?? "");
    if (k) { keys.add(k); sponsorKeys.set(Number(row.id), k); } else semChave.push(Number(row.id));
  }

  const forge = env.BUILT_IN_FORGE_API_URL && env.BUILT_IN_FORGE_API_KEY
    ? { url: env.BUILT_IN_FORGE_API_URL, apiKey: env.BUILT_IN_FORGE_API_KEY } : undefined;
  const report = await migrateFiles({ keys: Array.from(keys), origin, dryRun: simular, forge, replaceInvalid: flag("--substituir-invalidos"), fetchFn: options.fetchFn });
  const veredito = avaliarMigracao(report, { patrocinadoresSemChave: semChave, aceitarPulados: flag("--aceitar-pulados") });
  out(JSON.stringify({ ...report, patrocinadoresSemChave: semChave, incompleto: veredito.incompleto, motivos: veredito.motivos }, null, 2));

  let reescritos = 0;
  if (reescrever) {
    // R3-02 (C): reescrita só com TUDO resolvido e verificado; --aceitar-pulados não libera
    if (!veredito.podeReescrever) {
      err(`Recusado: há referências não resolvidas (${veredito.motivos.join("; ")}); nenhum patrocinador foi reescrito.`);
      return { code: 1, report, reescritos: 0 };
    }
    const ok = new Set(report.itens.filter(i => i.status === "copiado" || i.status === "ja_existe").map(i => i.key));
    await db.beginTransaction();
    try {
      for (const [id, key] of Array.from(sponsorKeys)) {
        if (!ok.has(key)) throw new Error(`patrocinador ${id}: chave ${key} sem cópia verificada`);
        await db.query("UPDATE sponsors SET mediaUrl = ? WHERE id = ?", [`/manus-storage/${key}`, id]);
        reescritos++;
      }
      await db.commit();
    } catch (error) {
      await db.rollback();
      err(`Reescrita desfeita: ${error instanceof Error ? error.message : String(error)}`);
      return { code: 1, report, reescritos: 0 };
    }
  }
  if (simular) out("SIMULAÇÃO: nada foi baixado, copiado nem alterado.");
  if (veredito.incompleto) {
    err(`Migração INCOMPLETA: ${veredito.motivos.join("; ")}. Não aponte o DNS.`);
    return { code: 1, report, reescritos };
  }
  return { code: 0, report, reescritos };
}
