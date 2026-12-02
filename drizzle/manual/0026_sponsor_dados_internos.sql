-- Dados do patrocinador (PR 16): valor, CNPJ/CPF, plano, contato, pagamento e observações.
-- Rodar no banco de produção ANTES de publicar o PR 16 (o código já lê estas colunas).
-- Aplicar à mão: não usar drizzle-kit migrate nem db:push (o histórico de migrações está fora de sincronia).
-- Só acrescenta colunas; não mexe em nenhum dado existente.
-- Pode ser repetido sem erro: ADD COLUMN IF NOT EXISTS (TiDB e MariaDB aceitam).
-- Antes: backup do banco e conferir as colunas com SHOW COLUMNS FROM `sponsors`;

ALTER TABLE `sponsors` ADD COLUMN IF NOT EXISTS `sponsorshipValueCents` int NULL;
ALTER TABLE `sponsors` ADD COLUMN IF NOT EXISTS `document` varchar(14) NULL;
ALTER TABLE `sponsors` ADD COLUMN IF NOT EXISTS `plan` enum('ouro','prata','bronze') NOT NULL DEFAULT 'bronze';
ALTER TABLE `sponsors` ADD COLUMN IF NOT EXISTS `contactName` varchar(200) NULL;
ALTER TABLE `sponsors` ADD COLUMN IF NOT EXISTS `contactPhone` varchar(40) NULL;
ALTER TABLE `sponsors` ADD COLUMN IF NOT EXISTS `contactEmail` varchar(200) NULL;
ALTER TABLE `sponsors` ADD COLUMN IF NOT EXISTS `paymentStatus` enum('pendente','pago') NOT NULL DEFAULT 'pendente';
ALTER TABLE `sponsors` ADD COLUMN IF NOT EXISTS `notes` text NULL;

-- Conferir depois: as 8 colunas, tipos e padrões.
-- SHOW COLUMNS FROM `sponsors`;
