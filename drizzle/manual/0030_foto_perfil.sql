-- Foto de perfil (PR "Editar perfil e foto"): coluna nova `avatarKey` em `users`.
-- Rodar no banco de produção ANTES de publicar o PR (o código já lê e grava esta coluna).
-- Aplicar à mão: não usar drizzle-kit migrate nem db:push.
-- Na VPS a conta do jogo (`truco_app`) não altera tabelas: rode com a conta ROOT do MySQL.
-- Só ADICIONA uma coluna nula; nenhum dado existente muda. Antes: backup e conferir que a coluna não existe
-- (SHOW COLUMNS FROM `users` LIKE 'avatarKey').

ALTER TABLE `users` ADD COLUMN `avatarKey` varchar(100) NULL;
