-- Dados do patrocinador (PR 16): valor, CNPJ/CPF, plano, contato, pagamento e observações.
-- Rodar UMA vez no banco de produção ANTES de publicar o PR 16.
-- Aplicar à mão (não usar drizzle-kit migrate nem db:push: o histórico de migrações está fora de sincronia).
-- Só acrescenta colunas; não mexe em nenhum dado existente.
ALTER TABLE `sponsors`
  ADD `sponsorshipValueCents` int NULL,
  ADD `document` varchar(14) NULL,
  ADD `plan` enum('ouro','prata','bronze') NOT NULL DEFAULT 'bronze',
  ADD `contactName` varchar(200) NULL,
  ADD `contactPhone` varchar(40) NULL,
  ADD `contactEmail` varchar(200) NULL,
  ADD `paymentStatus` enum('pendente','pago') NOT NULL DEFAULT 'pendente',
  ADD `notes` text NULL;

-- Conferir:
-- SHOW COLUMNS FROM `sponsors`;
