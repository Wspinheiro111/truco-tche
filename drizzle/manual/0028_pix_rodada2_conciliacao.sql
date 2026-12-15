-- PR A da auditoria 360°, rodada 2 (Truco Meu Galo): corpo da solicitação congelado, fila de
-- conciliação e transição dos Pix pendentes anteriores. Roda DEPOIS do 0027 e ANTES de publicar.
-- Aplicar à mão: não usar drizzle-kit migrate nem db:push (o histórico de migrações está fora de sincronia).
-- Cada comando roda uma vez; se a coluna ou o índice já existirem, o comando dá erro e pode ser pulado.
--
-- ═══ ROTEIRO DE PUBLICAÇÃO (P3-071-05) ═══════════════════════════════════════════════════════
-- 0. Backup do banco. Conferir `SHOW COLUMNS FROM pixPayments` e que o 0027 já foi aplicado.
-- 1. Rodar a SEÇÃO A (colunas e índice). Não muda dado nenhum.
-- 2. Rodar a SEÇÃO B (conferência dos Pix pendentes anteriores) e ler o resultado.
-- 3. Rodar a SEÇÃO C (adoção dos Pix pendentes anteriores sem ambiguidade).
-- 4. Publicar o código novo com UMA instância de cada vez e sem manter instâncias antigas
--    atendendo ao mesmo tempo: uma instância antiga cria Pix sem intentKey/openSlot, e o jogador
--    poderia ter dois Pix abertos do mesmo pacote. O código novo reaproveita um Pix pendente
--    antigo mesmo sem openSlot (ver openPixIntent), mas a instância antiga não faz o inverso.
-- 5. Rodar a SEÇÃO D (conferência depois da publicação) e, no painel admin, a conciliação.
-- REVERSÃO: voltar o código anterior e, se for preciso, a SEÇÃO E. As colunas novas são nuláveis
-- ou têm padrão, então o código antigo continua funcionando com elas presentes (a reversão do
-- schema é opcional e nunca apaga registro financeiro).

-- ─── SEÇÃO A: colunas novas ────────────────────────────────────────────────────────────────────
ALTER TABLE `pixPayments` ADD COLUMN `requestDescription` varchar(255) NULL;
ALTER TABLE `pixPayments` ADD COLUMN `payerEmail` varchar(320) NULL;
ALTER TABLE `pixPayments` ADD COLUMN `nextReconcileAt` timestamp NULL;
ALTER TABLE `pixPayments` ADD COLUMN `reconcileAttempts` int NOT NULL DEFAULT 0;
ALTER TABLE `pixPayments` ADD COLUMN `needsReview` boolean NOT NULL DEFAULT false;
ALTER TABLE `pixPayments` ADD COLUMN `reviewNote` varchar(255) NULL;
ALTER TABLE `pixPayments` ADD INDEX `pxp_reconcile_idx` (`status`, `nextReconcileAt`);

-- ─── SEÇÃO B: conferência dos Pix pendentes anteriores (só leitura) ────────────────────────────
-- B1) Pix pendentes antigos (com identificador do Mercado Pago, sem intentKey) ainda dentro do prazo:
--   SELECT id, userId, packageId, mpPaymentId, amountCents, expiresAt, createdAt FROM `pixPayments`
--    WHERE status = 'pending' AND mpPaymentId IS NOT NULL AND intentKey IS NULL AND openSlot IS NULL
--      AND (expiresAt IS NULL OR expiresAt > NOW());
-- B2) Duplicidades históricas: mais de um desses por jogador e pacote (NÃO adotar sem decidir):
--   SELECT userId, packageId, COUNT(*) AS qtd, GROUP_CONCAT(id) AS ids FROM `pixPayments`
--    WHERE status = 'pending' AND mpPaymentId IS NOT NULL AND intentKey IS NULL AND openSlot IS NULL
--      AND (expiresAt IS NULL OR expiresAt > NOW())
--    GROUP BY userId, packageId HAVING COUNT(*) > 1;
-- B3) Pix pendentes antigos já vencidos: continuam podendo ser creditados se forem pagos
--     (a conciliação do admin os confere); não ocupam vaga de Pix aberto.

-- ─── SEÇÃO C: adoção dos pendentes anteriores SEM ambiguidade ──────────────────────────────────
-- Só os que são o único pendente vivo do jogador naquele pacote recebem a vaga de Pix aberto.
-- Os de B2 ficam de fora: tratar à mão (o código novo ainda os reconhece pelo identificador).
UPDATE `pixPayments` p
JOIN (
  SELECT userId, packageId, MIN(id) AS id FROM `pixPayments`
   WHERE status = 'pending' AND mpPaymentId IS NOT NULL AND intentKey IS NULL AND openSlot IS NULL
     AND (expiresAt IS NULL OR expiresAt > NOW())
   GROUP BY userId, packageId HAVING COUNT(*) = 1
) one ON one.id = p.id
SET p.openSlot = CONCAT(p.userId, ':', p.packageId)
WHERE NOT EXISTS (SELECT 1 FROM (SELECT openSlot FROM `pixPayments`) x WHERE x.openSlot = CONCAT(p.userId, ':', p.packageId));

-- ─── SEÇÃO D: conferência depois da publicação (só leitura; todos devem dar 0 linhas) ──────────
--   SELECT userId, packageId, COUNT(*) FROM `pixPayments` WHERE openSlot IS NOT NULL GROUP BY userId, packageId HAVING COUNT(*) > 1;
--   SELECT id FROM `pixPayments` WHERE openSlot IS NOT NULL AND status <> 'pending';
--   SELECT id, reviewNote FROM `pixPayments` WHERE needsReview = true;   -- divergências para o admin tratar
--   SELECT COUNT(*) FROM `pixPayments` WHERE mpPaymentId IS NULL AND intentKey IS NOT NULL AND createdAt < NOW() - INTERVAL 1 HOUR; -- órfãos à espera da conciliação

-- ─── SEÇÃO F (OPCIONAL, P3-071-04): restrições dos pacotes de Pilas no banco ───────────────────
-- A validação já é feita pelo servidor; estas restrições são a segunda barreira contra gravação direta.
-- Exigem MySQL 8.0.16+ ou TiDB 7.2+ (no TiDB: SET GLOBAL tidb_enable_check_constraint = ON).
-- PRIMEIRO conferir os dados existentes; só aplicar se a consulta devolver 0 linhas:
--   SELECT * FROM `pilasPackages` WHERE priceCents < 100 OR priceCents > 1000000 OR pilas < 1 OR pilas > 1000000 OR bonusPilas < 0 OR bonusPilas > 1000000;
--   SELECT * FROM `pixPayments` WHERE amountCents < 0 OR pilasToCredit < 0;
-- ALTER TABLE `pilasPackages` ADD CONSTRAINT `pilasPackages_price_chk` CHECK (`priceCents` BETWEEN 100 AND 1000000);
-- ALTER TABLE `pilasPackages` ADD CONSTRAINT `pilasPackages_pilas_chk` CHECK (`pilas` BETWEEN 1 AND 1000000);
-- ALTER TABLE `pilasPackages` ADD CONSTRAINT `pilasPackages_bonus_chk` CHECK (`bonusPilas` BETWEEN 0 AND 1000000);
-- ALTER TABLE `pixPayments` ADD CONSTRAINT `pixPayments_amount_chk` CHECK (`amountCents` >= 0 AND `pilasToCredit` >= 0);

-- ─── SEÇÃO E: reversão ──────────────────────────────────────────────────────────────────────
-- REGRA: o rollback normal é SÓ DO CÓDIGO (voltar o checkpoint). O código anterior funciona com as colunas
-- presentes, então NADA aqui precisa ser desfeito para voltar a versão. Não remover colunas "por limpeza".
--
-- Remover as colunas só se TODAS as pré-condições forem verdadeiras (cada consulta deve devolver 0):
--   -- há intenção sem pagamento ainda em andamento (os dados congelados do pedido seriam perdidos):
--   SELECT COUNT(*) FROM `pixPayments` WHERE `mpPaymentId` IS NULL AND `intentKey` IS NOT NULL AND `status` = 'pending' AND `expiresAt` > NOW();
--   -- há divergência anotada ainda não tratada pelo admin (a anotação seria perdida):
--   SELECT COUNT(*) FROM `pixPayments` WHERE `needsReview` = 1;
--   -- há Pix pendente que a conciliação ainda precisa acompanhar:
--   SELECT COUNT(*) FROM `pixPayments` WHERE `status` = 'pending' AND `mpPaymentId` IS NOT NULL AND `expiresAt` > NOW();
-- Antes de qualquer DROP, guardar cópia dos dados que seriam perdidos:
--   CREATE TABLE `pixPayments_bkp_0028` AS SELECT `id`, `requestDescription`, `needsReview`, `reviewNote`, `reconcileAttempts`, `nextReconcileAt` FROM `pixPayments`;
-- Só então (opcional):
-- ALTER TABLE `pixPayments` DROP INDEX `pxp_reconcile_idx`;
-- ALTER TABLE `pixPayments` DROP COLUMN `reviewNote`, DROP COLUMN `needsReview`, DROP COLUMN `reconcileAttempts`,
--   DROP COLUMN `nextReconcileAt`, DROP COLUMN `payerEmail`, DROP COLUMN `requestDescription`;
-- (A SEÇÃO C só preenche openSlot; para desfazer: UPDATE pixPayments SET openSlot = NULL WHERE intentKey IS NULL;)
