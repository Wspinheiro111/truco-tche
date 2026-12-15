-- PR A da auditoria 360° (Truco Meu Galo): intenção de Pix idempotente e conciliação.
-- Rodar no banco de produção ANTES de publicar o PR (o código passa a ler e gravar estas colunas).
-- Aplicar à mão: não usar drizzle-kit migrate nem db:push (o histórico de migrações está fora de sincronia).
-- Não apaga nem altera dado nenhum: só afrouxa uma coluna e acrescenta duas, com índices únicos.
-- Os registros antigos ficam com intentKey e openSlot nulos (vários nulos são permitidos em índice único).
-- Antes: backup do banco e conferir as colunas com SHOW COLUMNS FROM `pixPayments`;
-- Cada comando roda uma vez; se a coluna ou o índice já existirem, o comando dá erro e pode ser pulado.

-- 1) O identificador do Mercado Pago passa a poder ser nulo: a intenção é gravada antes do pagamento externo.
ALTER TABLE `pixPayments` MODIFY COLUMN `mpPaymentId` varchar(64) NULL;

-- 2) Chave estável da intenção (chave de idempotência e external_reference no Mercado Pago).
ALTER TABLE `pixPayments` ADD COLUMN `intentKey` varchar(64) NULL;
ALTER TABLE `pixPayments` ADD UNIQUE INDEX `pixPayments_intentKey_unique` (`intentKey`);

-- 3) Um Pix em aberto por jogador e pacote ("usuário:pacote"); fica nulo quando o Pix termina ou vence.
ALTER TABLE `pixPayments` ADD COLUMN `openSlot` varchar(40) NULL;
ALTER TABLE `pixPayments` ADD UNIQUE INDEX `pixPayments_openSlot_unique` (`openSlot`);

-- Conferir depois: mpPaymentId aceita NULL; intentKey e openSlot existem, com os dois índices únicos.
-- SHOW COLUMNS FROM `pixPayments`;
-- SHOW INDEX FROM `pixPayments`;

-- ─── OPCIONAL: restrições dos pacotes de Pilas no banco (P2-003) ───────────────────────────────
-- A validação já é feita pelo servidor. Estas restrições são uma segunda barreira, para o caso de
-- alguém gravar direto no banco. Exigem MySQL 8.0.16+ ou TiDB 7.2+ (no TiDB: SET GLOBAL tidb_enable_check_constraint = ON).
-- Antes, conferir que nenhum pacote existente viola:
--   SELECT * FROM `pilasPackages` WHERE priceCents < 100 OR priceCents > 1000000 OR pilas < 1 OR pilas > 1000000 OR bonusPilas < 0 OR bonusPilas > 1000000;
-- ALTER TABLE `pilasPackages` ADD CONSTRAINT `pilasPackages_price_chk` CHECK (`priceCents` BETWEEN 100 AND 1000000);
-- ALTER TABLE `pilasPackages` ADD CONSTRAINT `pilasPackages_pilas_chk` CHECK (`pilas` BETWEEN 1 AND 1000000);
-- ALTER TABLE `pilasPackages` ADD CONSTRAINT `pilasPackages_bonus_chk` CHECK (`bonusPilas` BETWEEN 0 AND 1000000);
