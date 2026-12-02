ALTER TABLE `commissions` DROP FOREIGN KEY `commissions_customer_id_customers_id_fk`;
--> statement-breakpoint
ALTER TABLE `customer_documents` DROP FOREIGN KEY `customer_documents_customer_id_customers_id_fk`;
--> statement-breakpoint
ALTER TABLE `customer_linked_users` DROP FOREIGN KEY `customer_linked_users_customer_id_customers_id_fk`;
--> statement-breakpoint
ALTER TABLE `customer_risk_assessments` DROP FOREIGN KEY `customer_risk_assessments_customer_id_customers_id_fk`;
--> statement-breakpoint
ALTER TABLE `customer_screening_results` DROP FOREIGN KEY `customer_screening_results_customer_id_customers_id_fk`;
--> statement-breakpoint
ALTER TABLE `account_status_history` DROP FOREIGN KEY `account_status_history_account_id_accounts_id_fk`;
--> statement-breakpoint
ALTER TABLE `accounts` DROP FOREIGN KEY `accounts_customer_id_customers_id_fk`;
--> statement-breakpoint
ALTER TABLE `beneficiaries` DROP FOREIGN KEY `beneficiaries_customer_id_customers_id_fk`;
--> statement-breakpoint
ALTER TABLE `web_user_customer_links` DROP FOREIGN KEY `wucl_user_fk`;
--> statement-breakpoint
ALTER TABLE `web_user_sessions` DROP FOREIGN KEY `web_user_sessions_user_id_web_users_id_fk`;
--> statement-breakpoint
ALTER TABLE `transaction_status_history` DROP FOREIGN KEY `transaction_status_history_transaction_id_transactions_id_fk`;
--> statement-breakpoint
ALTER TABLE `compliance_case_notes` DROP FOREIGN KEY `compliance_case_notes_case_id_compliance_cases_id_fk`;
--> statement-breakpoint
ALTER TABLE `journal_lines` DROP FOREIGN KEY `journal_lines_journal_entry_id_journal_entries_id_fk`;
--> statement-breakpoint
ALTER TABLE `api_access_tokens` DROP FOREIGN KEY `api_access_tokens_consumer_id_api_consumers_id_fk`;
--> statement-breakpoint
ALTER TABLE `idempotency_keys` DROP FOREIGN KEY `idempotency_keys_consumer_id_api_consumers_id_fk`;
--> statement-breakpoint
ALTER TABLE `reconciliation_items` DROP FOREIGN KEY `reconciliation_items_upload_id_reconciliation_uploads_id_fk`;
--> statement-breakpoint
ALTER TABLE `sanction_screening_hits` DROP FOREIGN KEY `ssh_result_fk`;
--> statement-breakpoint
ALTER TABLE `sanction_screening_hits` DROP FOREIGN KEY `ssh_customer_fk`;
--> statement-breakpoint
ALTER TABLE `commissions` ADD CONSTRAINT `commissions_customer_id_customers_id_fk` FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `customer_documents` ADD CONSTRAINT `customer_documents_customer_id_customers_id_fk` FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `customer_linked_users` ADD CONSTRAINT `customer_linked_users_customer_id_customers_id_fk` FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `customer_risk_assessments` ADD CONSTRAINT `customer_risk_assessments_customer_id_customers_id_fk` FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `customer_screening_results` ADD CONSTRAINT `customer_screening_results_customer_id_customers_id_fk` FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `account_status_history` ADD CONSTRAINT `account_status_history_account_id_accounts_id_fk` FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `accounts` ADD CONSTRAINT `accounts_customer_id_customers_id_fk` FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `beneficiaries` ADD CONSTRAINT `beneficiaries_customer_id_customers_id_fk` FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `web_user_customer_links` ADD CONSTRAINT `web_user_customer_links_user_id_web_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `web_users`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `web_user_sessions` ADD CONSTRAINT `web_user_sessions_user_id_web_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `web_users`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `transaction_status_history` ADD CONSTRAINT `transaction_status_history_transaction_id_transactions_id_fk` FOREIGN KEY (`transaction_id`) REFERENCES `transactions`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `compliance_case_notes` ADD CONSTRAINT `compliance_case_notes_case_id_compliance_cases_id_fk` FOREIGN KEY (`case_id`) REFERENCES `compliance_cases`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `journal_lines` ADD CONSTRAINT `journal_lines_journal_entry_id_journal_entries_id_fk` FOREIGN KEY (`journal_entry_id`) REFERENCES `journal_entries`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `api_access_tokens` ADD CONSTRAINT `api_access_tokens_consumer_id_api_consumers_id_fk` FOREIGN KEY (`consumer_id`) REFERENCES `api_consumers`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `idempotency_keys` ADD CONSTRAINT `idempotency_keys_consumer_id_api_consumers_id_fk` FOREIGN KEY (`consumer_id`) REFERENCES `api_consumers`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `reconciliation_items` ADD CONSTRAINT `reconciliation_items_upload_id_reconciliation_uploads_id_fk` FOREIGN KEY (`upload_id`) REFERENCES `reconciliation_uploads`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `sanction_screening_hits` ADD CONSTRAINT `ssh_result_fk` FOREIGN KEY (`screening_result_id`) REFERENCES `customer_screening_results`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `sanction_screening_hits` ADD CONSTRAINT `ssh_customer_fk` FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `web_user_customer_links` DROP FOREIGN KEY `wucl_customer_fk`;--> statement-breakpoint
ALTER TABLE `web_user_customer_links` ADD CONSTRAINT `web_user_customer_links_customer_id_customers_id_fk` FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON DELETE no action ON UPDATE no action;
