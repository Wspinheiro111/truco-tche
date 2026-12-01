CREATE TABLE `authRateLimits` (
	`bucketKey` varchar(96) NOT NULL,
	`hits` int NOT NULL DEFAULT 0,
	`resetAt` timestamp(3) NOT NULL,
	CONSTRAINT `authRateLimits_bucketKey` PRIMARY KEY(`bucketKey`)
);
--> statement-breakpoint
CREATE INDEX `auth_rate_limits_reset_idx` ON `authRateLimits` (`resetAt`);--> statement-breakpoint
-- Links de nova senha antigos ficavam em texto puro: deixam de valer (o código novo só procura pelo SHA-256).
UPDATE `pinResetTokens` SET `used` = true WHERE `used` = false;--> statement-breakpoint
-- Fim do PIN: as credenciais antigas (PIN de 6 dígitos) são apagadas e as sessões abertas com elas caem.
-- Conta, Pilas e histórico ficam. O jogador cria a senha nova em "Esqueci minha senha".
-- Rodar ANTES de publicar o código desta versão (senão apaga também senhas criadas depois da publicação).
UPDATE `users` SET `pinHash` = NULL, `sessionVersion` = `sessionVersion` + 1 WHERE `pinHash` IS NOT NULL;
