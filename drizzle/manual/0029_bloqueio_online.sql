-- Bloqueio de jogo online (2 partidas 1x1 seguidas de 18-0 = 48 h; bloqueio manual pelo painel).
-- Aplicar à mão ANTES de publicar o código novo (nao usar drizzle-kit migrate nem db:push).
-- Só cria uma tabela nova; não mexe em dado nenhum. Se já existir, o comando dá erro e pode ser pulado.
CREATE TABLE `onlineBlocks` (
	`id` int AUTO_INCREMENT NOT NULL,
	`userId` int NOT NULL,
	`kind` enum('auto','manual') NOT NULL,
	`reason` varchar(255) NOT NULL,
	`blockedUntil` timestamp(3) NULL,
	`triggerMatchId` int,
	`createdBy` int,
	`createdAt` timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	`liftedAt` timestamp(3) NULL,
	`liftedBy` int,
	CONSTRAINT `onlineBlocks_id` PRIMARY KEY(`id`),
	CONSTRAINT `onlineBlocks_userId_users_id_fk` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action,
	KEY `ob_user_idx` (`userId`)
);
