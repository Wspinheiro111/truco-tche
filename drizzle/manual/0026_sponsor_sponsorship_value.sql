-- Valor do patrocínio (PR 16). Rodar UMA vez no banco de produção ANTES de publicar o PR 16.
-- Aplicar à mão (não usar drizzle-kit migrate: o histórico de migrações está fora de sincronia).
-- Coluna nova, opcional: não mexe em nenhum dado existente.
ALTER TABLE `sponsors` ADD `sponsorshipValueCents` int NULL;

-- Conferir:
-- SHOW COLUMNS FROM `sponsors` LIKE 'sponsorshipValueCents';
