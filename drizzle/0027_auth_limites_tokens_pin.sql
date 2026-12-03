CREATE TABLE `authRateLimits` (
	`bucketKey` varchar(96) NOT NULL,
	`hits` int NOT NULL DEFAULT 0,
	`resetAt` timestamp(3) NOT NULL,
	CONSTRAINT `authRateLimits_bucketKey` PRIMARY KEY(`bucketKey`)
);
--> statement-breakpoint
CREATE TABLE `passwordResetJobs` (
	`id` int AUTO_INCREMENT NOT NULL,
	`email` varchar(320),
	`status` enum('pending','processing','sent','skipped','failed') NOT NULL DEFAULT 'pending',
	`attempts` int NOT NULL DEFAULT 0,
	`nextAttemptAt` timestamp(3) NOT NULL,
	`lockedUntil` timestamp(3),
	`createdAt` timestamp NOT NULL DEFAULT (now()),
	`updatedAt` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `passwordResetJobs_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `pinResetTokens` ADD `email` varchar(320);--> statement-breakpoint
ALTER TABLE `pinResetTokens` ADD `openId` varchar(64);--> statement-breakpoint
ALTER TABLE `pinResetTokens` ADD `consumedAt` timestamp;--> statement-breakpoint
ALTER TABLE `pinResetTokens` ADD `jobId` int;--> statement-breakpoint
CREATE INDEX `auth_rate_limits_reset_idx` ON `authRateLimits` (`resetAt`);--> statement-breakpoint
CREATE INDEX `password_reset_jobs_due_idx` ON `passwordResetJobs` (`status`,`nextAttemptAt`);--> statement-breakpoint
CREATE INDEX `pin_reset_tokens_job_idx` ON `pinResetTokens` (`jobId`);--> statement-breakpoint
-- Links de nova senha antigos ficavam em texto puro e sem identidade: deixam de valer
-- (o código novo só procura pelo SHA-256 e confere o e-mail e o openId da conta).
-- As senhas e os PINs existentes NÃO são apagados: o PIN antigo continua entrando uma
-- vez, e então o jogador cria a senha nova (veja o README).
UPDATE `pinResetTokens` SET `used` = true WHERE `used` = false;
