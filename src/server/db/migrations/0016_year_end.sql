CREATE TABLE `tax_filings` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`kind` text NOT NULL,
	`period_key` text NOT NULL,
	`filed_on` text NOT NULL,
	`figures` text NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`reopened_at` text,
	`reopen_reason` text DEFAULT '' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `tax_filings_period_idx` ON `tax_filings` (`kind`,`period_key`);--> statement-breakpoint
CREATE TABLE `tax_years` (
	`year` integer PRIMARY KEY NOT NULL,
	`data` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `fixed_assets` ADD `disposal_kind` text;--> statement-breakpoint
ALTER TABLE `fixed_assets` ADD `disposal_document_id` integer REFERENCES documents(id) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE `fixed_assets` ADD `disposal_tax_rate_bp` integer;--> statement-breakpoint
ALTER TABLE `fixed_assets` ADD `disposal_paid_at` text;--> statement-breakpoint
ALTER TABLE `fixed_assets` ADD `is_used` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `fixed_assets` ADD `allowance` text DEFAULT 'none' NOT NULL;--> statement-breakpoint
UPDATE `fixed_assets` SET `disposal_kind` = CASE WHEN coalesce(`disposal_proceeds_cents`, 0) > 0 THEN 'sold' ELSE 'scrapped' END WHERE `disposal_date` IS NOT NULL;
