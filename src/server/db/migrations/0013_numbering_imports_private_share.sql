CREATE TABLE `document_imports` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`file_name` text NOT NULL,
	`stored_path` text,
	`sha256` text NOT NULL,
	`size_bytes` integer DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'new' NOT NULL,
	`text_source` text,
	`text` text DEFAULT '' NOT NULL,
	`result` text,
	`model` text DEFAULT '' NOT NULL,
	`error` text DEFAULT '' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`started_at` text,
	`finished_at` text,
	`document_id` integer,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`document_id`) REFERENCES `documents`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `document_imports_sha_uq` ON `document_imports` (`sha256`);--> statement-breakpoint
CREATE INDEX `document_imports_status_idx` ON `document_imports` (`status`);--> statement-breakpoint
ALTER TABLE `documents` ADD `source` text DEFAULT 'nesev' NOT NULL;--> statement-breakpoint
ALTER TABLE `expense_lines` ADD `business_share_bp` integer DEFAULT 10000 NOT NULL;--> statement-breakpoint
ALTER TABLE `settings` ADD `number_formats` text;