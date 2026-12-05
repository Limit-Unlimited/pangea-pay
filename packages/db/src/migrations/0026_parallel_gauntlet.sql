CREATE TABLE `ledger_customers` (
	`id` varchar(36) NOT NULL DEFAULT (UUID()),
	`tenant_id` varchar(36) NOT NULL,
	`customer_id` varchar(36) NOT NULL,
	`fineract_client_id` int NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `ledger_customers_id` PRIMARY KEY(`id`),
	CONSTRAINT `ledger_customers_customer_id_unique` UNIQUE(`customer_id`)
);
--> statement-breakpoint
CREATE TABLE `ledger_holds` (
	`id` varchar(36) NOT NULL DEFAULT (UUID()),
	`tenant_id` varchar(36) NOT NULL,
	`transaction_id` varchar(36) NOT NULL,
	`account_id` varchar(36) NOT NULL,
	`fineract_hold_id` int NOT NULL,
	`amount` decimal(18,4) NOT NULL,
	`currency` varchar(3) NOT NULL,
	`status` enum('held','released','settled') NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `ledger_holds_id` PRIMARY KEY(`id`),
	CONSTRAINT `ledger_holds_transaction_id_unique` UNIQUE(`transaction_id`)
);
--> statement-breakpoint
CREATE TABLE `ledger_outbox` (
	`id` varchar(36) NOT NULL DEFAULT (UUID()),
	`tenant_id` varchar(36) NOT NULL,
	`operation` varchar(30) NOT NULL,
	`payload` json NOT NULL,
	`idempotency_key` varchar(150) NOT NULL,
	`status` enum('pending','processing','done','failed') NOT NULL DEFAULT 'pending',
	`attempts` int NOT NULL DEFAULT 0,
	`next_attempt_at` timestamp NOT NULL DEFAULT (now()),
	`last_error` text,
	`result` text,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `ledger_outbox_id` PRIMARY KEY(`id`),
	CONSTRAINT `ledger_outbox_idempotency_key_unique` UNIQUE(`idempotency_key`)
);
--> statement-breakpoint
CREATE TABLE `ledger_wallets` (
	`id` varchar(36) NOT NULL DEFAULT (UUID()),
	`tenant_id` varchar(36) NOT NULL,
	`account_id` varchar(36) NOT NULL,
	`fineract_client_id` int NOT NULL,
	`fineract_savings_account_id` int NOT NULL,
	`currency` varchar(3) NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `ledger_wallets_id` PRIMARY KEY(`id`),
	CONSTRAINT `ledger_wallets_account_id_unique` UNIQUE(`account_id`)
);
--> statement-breakpoint
ALTER TABLE `tenants` ADD `ledger_provider` enum('none','fineract') DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE `tenants` ADD `fineract_tenant_identifier` varchar(100);--> statement-breakpoint
ALTER TABLE `ledger_customers` ADD CONSTRAINT `ledger_customers_tenant_id_tenants_id_fk` FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `ledger_customers` ADD CONSTRAINT `ledger_customers_customer_id_customers_id_fk` FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `ledger_holds` ADD CONSTRAINT `ledger_holds_tenant_id_tenants_id_fk` FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `ledger_holds` ADD CONSTRAINT `ledger_holds_transaction_id_transactions_id_fk` FOREIGN KEY (`transaction_id`) REFERENCES `transactions`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `ledger_holds` ADD CONSTRAINT `ledger_holds_account_id_accounts_id_fk` FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `ledger_outbox` ADD CONSTRAINT `ledger_outbox_tenant_id_tenants_id_fk` FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `ledger_wallets` ADD CONSTRAINT `ledger_wallets_tenant_id_tenants_id_fk` FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `ledger_wallets` ADD CONSTRAINT `ledger_wallets_account_id_accounts_id_fk` FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `ledger_outbox_status_next_attempt_idx` ON `ledger_outbox` (`status`,`next_attempt_at`);