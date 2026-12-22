-- Aniversariantes da semana (PR 3 do painel do administrador): tabela nova `birthdayProfiles`.
-- Rodar no banco de produção ANTES de publicar o PR (o código lê e grava esta tabela, e a exclusão de conta a usa).
-- Aplicar à mão: não usar drizzle-kit migrate nem db:push (o histórico de migrações está fora de sincronia
-- e o gerador arrasta alterações de outras tabelas).
-- Na VPS a conta do jogo (`truco_app`) só tem SELECT/INSERT/UPDATE/DELETE: rode com a conta ROOT do MySQL
-- (veja deploy/vps/README.md, "Novo recurso com tabela nova").
-- Só CRIA uma tabela; não mexe em nenhum dado nem em outras tabelas. Pode ser repetido sem erro (IF NOT EXISTS).
-- Antes: backup do banco e conferir que a tabela ainda não existe (SHOW TABLES LIKE 'birthdayProfiles').
-- A chave estrangeira usa ON DELETE CASCADE: apagar a conta apaga o aniversário junto. Ela exige o mesmo tipo de `users.id`
-- (int, com sinal), como nas outras tabelas do jogo.

CREATE TABLE IF NOT EXISTS `birthdayProfiles` (
  `userId` int NOT NULL,
  `birthDate` date NOT NULL,
  `showOnMural` boolean NOT NULL DEFAULT false,
  `consentAt` timestamp NULL,
  `createdAt` timestamp NOT NULL DEFAULT (now()),
  `updatedAt` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT `birthdayProfiles_userId` PRIMARY KEY (`userId`),
  KEY `birthday_show_idx` (`showOnMural`),
  CONSTRAINT `birthdayProfiles_userId_fk` FOREIGN KEY (`userId`) REFERENCES `users` (`id`) ON DELETE CASCADE
);
-- Sem CHARSET/COLLATE de propósito: a tabela herda o padrão do banco (utf8mb4), como as outras.

-- Conferir depois: SHOW CREATE TABLE `birthdayProfiles`;
-- Desfazer: prefira voltar a imagem do jogo (a tabela e as datas ficam). DROP TABLE apaga as datas: só depois de backup.
-- Fora do histórico drizzle/meta de propósito; reconciliar numa reorganização futura.
