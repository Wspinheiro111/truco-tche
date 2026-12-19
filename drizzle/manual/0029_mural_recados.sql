-- Mural de recados (PR 2 do painel do administrador): tabela nova `muralNotices`.
-- Rodar no banco de produção ANTES de publicar o PR (o código já lê e grava esta tabela).
-- Aplicar à mão: não usar drizzle-kit migrate nem db:push (o histórico de migrações está fora de sincronia
-- e o gerador arrasta alterações de outras tabelas).
-- Na VPS a conta do jogo (`truco_app`) só tem SELECT/INSERT/UPDATE/DELETE: rode com a conta ROOT do MySQL
-- (veja deploy/vps/README.md, "Novo recurso com tabela nova").
-- Só CRIA uma tabela; não mexe em nenhum dado nem em outras tabelas. Pode ser repetido sem erro (IF NOT EXISTS).
-- Antes: backup do banco e conferir que a tabela ainda não existe (SHOW TABLES LIKE 'muralNotices').

CREATE TABLE IF NOT EXISTS `muralNotices` (
  `id` int AUTO_INCREMENT NOT NULL,
  `title` varchar(120) NOT NULL,
  `body` varchar(1000) NOT NULL,
  `active` boolean NOT NULL DEFAULT true,
  `startDate` date NULL,
  `endDate` date NULL,
  `authorId` int NULL,
  `createdAt` timestamp NOT NULL DEFAULT (now()),
  `updatedAt` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT `muralNotices_id` PRIMARY KEY (`id`),
  KEY `mural_active_end_idx` (`active`, `endDate`)
);
-- Sem CHARSET/COLLATE de propósito: a tabela herda o padrão do banco (utf8mb4), como as outras.

-- Conferir depois: SHOW CREATE TABLE `muralNotices`;
-- Desfazer: prefira voltar a imagem do jogo (a tabela e os recados ficam). DROP TABLE apaga os recados: só depois de backup.
-- Fora do histórico drizzle/meta de propósito (o gerador arrastava outras tabelas); reconciliar numa reorganização futura.
