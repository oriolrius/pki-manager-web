CREATE TABLE `spiffe_install_codes` (
	`id` text PRIMARY KEY NOT NULL,
	`domain_id` text NOT NULL,
	`code_hash` text NOT NULL,
	`created_by` text,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`expires_at` integer NOT NULL,
	`cancelled_at` integer,
	`used_at` integer,
	`used_ip` text,
	FOREIGN KEY (`domain_id`) REFERENCES `spiffe_trust_domains`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `spiffe_install_codes_code_hash_unique` ON `spiffe_install_codes` (`code_hash`);--> statement-breakpoint
CREATE INDEX `idx_spiffe_install_codes_domain` ON `spiffe_install_codes` (`domain_id`,`created_at`);--> statement-breakpoint
ALTER TABLE `spiffe_trust_domains` ADD `demo` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `uq_spiffe_trust_domains_demo` ON `spiffe_trust_domains` (`demo`) WHERE demo = 1;