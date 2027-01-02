CREATE TABLE `mail_inbox` (
	`id` integer PRIMARY KEY NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`host` text DEFAULT '' NOT NULL,
	`username` text DEFAULT '' NOT NULL,
	`folder` text DEFAULT '' NOT NULL,
	`since_date` text DEFAULT '' NOT NULL,
	`uid_validity` text,
	`revision` integer DEFAULT 0 NOT NULL,
	`auth_failed_at` text,
	`last_success_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `mail_inbox_messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`uid_validity` text NOT NULL,
	`uid` integer NOT NULL,
	`internal_date` text DEFAULT '' NOT NULL,
	`size` integer DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'retry' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`reason` text DEFAULT '' NOT NULL,
	`sender` text DEFAULT '' NOT NULL,
	`subject` text DEFAULT '' NOT NULL,
	`sent_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mail_inbox_messages_uid_uq` ON `mail_inbox_messages` (`uid_validity`,`uid`);--> statement-breakpoint
CREATE INDEX `mail_inbox_messages_status_idx` ON `mail_inbox_messages` (`status`);--> statement-breakpoint
CREATE TABLE `mail_links` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`mail_id` integer NOT NULL,
	`inbox_item_id` integer,
	`expense_id` integer,
	`message_id` integer,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`mail_id`) REFERENCES `mails`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`inbox_item_id`) REFERENCES `receipt_inbox_items`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`expense_id`) REFERENCES `expenses`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`message_id`) REFERENCES `mail_inbox_messages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mail_links_item_uq` ON `mail_links` (`mail_id`,`inbox_item_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `mail_links_expense_uq` ON `mail_links` (`mail_id`,`expense_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `mail_links_message_uq` ON `mail_links` (`mail_id`,`message_id`);--> statement-breakpoint
CREATE INDEX `mail_links_item_idx` ON `mail_links` (`inbox_item_id`);--> statement-breakpoint
CREATE INDEX `mail_links_expense_idx` ON `mail_links` (`expense_id`);--> statement-breakpoint
CREATE INDEX `mail_links_message_idx` ON `mail_links` (`message_id`);--> statement-breakpoint
CREATE TABLE `mails` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`stored_path` text NOT NULL,
	`sha256` text NOT NULL,
	`size_bytes` integer DEFAULT 0 NOT NULL,
	`message_id` text DEFAULT '' NOT NULL,
	`sender` text DEFAULT '' NOT NULL,
	`subject` text DEFAULT '' NOT NULL,
	`sent_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mails_sha_uq` ON `mails` (`sha256`);