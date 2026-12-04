-- What every file of a theme looked like (Shopify's MD5 checksum per path) right after Theme Sync last
-- wrote, deleted or confirmed it. A file whose checksum differs, a file missing from the record, or a
-- recorded file that is gone was changed in Shopify (theme code editor, theme editor or another app).
-- Additive only: older code ignores this table. To remove it: DROP TABLE `theme_file_fingerprints`.
CREATE TABLE IF NOT EXISTS `theme_file_fingerprints` (
	`id` text PRIMARY KEY NOT NULL,
	`shop_id` text NOT NULL,
	`theme_id` text NOT NULL,
	`files` text NOT NULL,
	`watching_since` integer NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`shop_id`) REFERENCES `shops`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `theme_file_fingerprints_theme_unique` ON `theme_file_fingerprints` (`shop_id`,`theme_id`);
