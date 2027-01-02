ALTER TABLE `bank_matches` ADD `sets_amount` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `expenses` ADD `original_currency` text;--> statement-breakpoint
ALTER TABLE `expenses` ADD `original_cents` integer;