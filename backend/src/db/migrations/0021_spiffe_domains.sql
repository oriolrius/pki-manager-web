CREATE TABLE `spiffe_intermediates` (
	`id` text PRIMARY KEY NOT NULL,
	`domain_id` text NOT NULL,
	`integration_id` text,
	`serial_number` text NOT NULL,
	`certificate_pem` text NOT NULL,
	`not_before` integer NOT NULL,
	`not_after` integer NOT NULL,
	`ip_address` text,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`domain_id`) REFERENCES `spiffe_trust_domains`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`integration_id`) REFERENCES `integrations`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE UNIQUE INDEX `spiffe_intermediates_serial_number_unique` ON `spiffe_intermediates` (`serial_number`);--> statement-breakpoint
CREATE INDEX `idx_spiffe_intermediates_domain` ON `spiffe_intermediates` (`domain_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `spiffe_trust_domains` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`ca_id` text NOT NULL,
	`node_ca_id` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`server_address` text NOT NULL,
	`pki_url` text NOT NULL,
	`pki_tls_ca_pem` text,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`ca_id`) REFERENCES `certificate_authorities`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`node_ca_id`) REFERENCES `certificate_authorities`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE UNIQUE INDEX `spiffe_trust_domains_name_unique` ON `spiffe_trust_domains` (`name`);--> statement-breakpoint
CREATE UNIQUE INDEX `spiffe_trust_domains_ca_id_unique` ON `spiffe_trust_domains` (`ca_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `spiffe_trust_domains_node_ca_id_unique` ON `spiffe_trust_domains` (`node_ca_id`);--> statement-breakpoint
ALTER TABLE `certificate_authorities` ADD `purpose` text DEFAULT 'general' NOT NULL;