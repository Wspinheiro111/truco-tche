CREATE TABLE `roomChatMessages` (
	`id` int AUTO_INCREMENT NOT NULL,
	`roomCode` varchar(10) NOT NULL,
	`senderId` int,
	`senderName` varchar(100),
	`text` varchar(160) NOT NULL,
	`createdAt` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `roomChatMessages_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `whatsappOffers` (
	`userId` int NOT NULL,
	`phone` varchar(20),
	`acceptedAt` timestamp,
	`revokedAt` timestamp,
	`textVersion` varchar(40) NOT NULL,
	CONSTRAINT `whatsappOffers_userId` PRIMARY KEY(`userId`)
);
--> statement-breakpoint
ALTER TABLE `whatsappOffers` ADD CONSTRAINT `whatsappOffers_userId_users_id_fk` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `chat_room_cursor` ON `roomChatMessages` (`roomCode`,`id`);--> statement-breakpoint
CREATE INDEX `chat_created_at` ON `roomChatMessages` (`createdAt`);