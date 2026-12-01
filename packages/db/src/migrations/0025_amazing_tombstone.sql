CREATE TABLE `balance_change_requests` (
	`id` varchar(36) NOT NULL,
	`tenant_id` varchar(36) NOT NULL,
	`account_id` varchar(36) NOT NULL,
	`request_ref` varchar(30) NOT NULL,
	`kind` enum('fund','adjust') NOT NULL,
	`direction` enum('credit','debit') NOT NULL,
	`amount` decimal(18,4) NOT NULL,
	`currency` varchar(3) NOT NULL,
	`nostro_account_id` varchar(36),
	`value_date` date,
	`reference` varchar(60),
	`reason` text NOT NULL,
	`status` enum('pending','approved','rejected','cancelled') NOT NULL DEFAULT 'pending',
	`requested_by` varchar(36) NOT NULL,
	`requested_at` timestamp NOT NULL DEFAULT (now()),
	`decided_by` varchar(36),
	`decided_at` timestamp,
	`decision_note` text,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `balance_change_requests_id` PRIMARY KEY(`id`),
	CONSTRAINT `balance_change_requests_request_ref_unique` UNIQUE(`request_ref`)
);
--> statement-breakpoint
ALTER TABLE `balance_change_requests` ADD CONSTRAINT `balance_change_requests_tenant_id_tenants_id_fk` FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `balance_change_requests` ADD CONSTRAINT `balance_change_requests_account_id_accounts_id_fk` FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `balance_change_requests` ADD CONSTRAINT `balance_change_requests_requested_by_users_id_fk` FOREIGN KEY (`requested_by`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `balance_change_requests` ADD CONSTRAINT `balance_change_requests_decided_by_users_id_fk` FOREIGN KEY (`decided_by`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `balance_change_requests_tenant_status_idx` ON `balance_change_requests` (`tenant_id`,`status`);