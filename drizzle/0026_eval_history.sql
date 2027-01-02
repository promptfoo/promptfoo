DROP INDEX IF EXISTS `evals_created_at_idx`;--> statement-breakpoint
CREATE INDEX `evals_created_at_id_idx` ON `evals` (`created_at`,`id`);