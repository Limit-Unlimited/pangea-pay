CREATE TABLE `reference_sequences` (
	`name` varchar(30) NOT NULL,
	`value` bigint unsigned NOT NULL DEFAULT 0,
	CONSTRAINT `reference_sequences_name` PRIMARY KEY(`name`)
);
--> statement-breakpoint
INSERT INTO reference_sequences (name, value) SELECT 'TXN', COALESCE(MAX(CAST(SUBSTRING(reference_number, 5) AS UNSIGNED)), 0) FROM transactions WHERE reference_number LIKE 'TXN-%' AND SUBSTRING(reference_number, 5) REGEXP '^[0-9]+$';
--> statement-breakpoint
INSERT INTO reference_sequences (name, value) SELECT 'ACC', COALESCE(MAX(CAST(SUBSTRING(account_number, 5) AS UNSIGNED)), 0) FROM accounts WHERE account_number LIKE 'ACC-%' AND SUBSTRING(account_number, 5) REGEXP '^[0-9]+$';
--> statement-breakpoint
INSERT INTO reference_sequences (name, value) SELECT 'CUST', COALESCE(MAX(CAST(SUBSTRING(customer_ref, 6) AS UNSIGNED)), 0) FROM customers WHERE customer_ref LIKE 'CUST-%' AND SUBSTRING(customer_ref, 6) REGEXP '^[0-9]+$';
--> statement-breakpoint
INSERT INTO reference_sequences (name, value) SELECT 'SAR', COALESCE(MAX(CAST(SUBSTRING(sar_ref, 5) AS UNSIGNED)), 0) FROM sar_records WHERE sar_ref LIKE 'SAR-%' AND SUBSTRING(sar_ref, 5) REGEXP '^[0-9]+$';
--> statement-breakpoint
INSERT INTO reference_sequences (name, value) SELECT 'ALT', COALESCE(MAX(CAST(SUBSTRING(alert_ref, 5) AS UNSIGNED)), 0) FROM compliance_alerts WHERE alert_ref LIKE 'ALT-%' AND SUBSTRING(alert_ref, 5) REGEXP '^[0-9]+$';
--> statement-breakpoint
INSERT INTO reference_sequences (name, value) SELECT 'CASE', COALESCE(MAX(CAST(SUBSTRING(case_ref, 6) AS UNSIGNED)), 0) FROM compliance_cases WHERE case_ref LIKE 'CASE-%' AND SUBSTRING(case_ref, 6) REGEXP '^[0-9]+$';
--> statement-breakpoint
INSERT INTO reference_sequences (name, value) SELECT 'JNL', COALESCE(MAX(CAST(SUBSTRING(entry_ref, 5) AS UNSIGNED)), 0) FROM journal_entries WHERE entry_ref LIKE 'JNL-%' AND SUBSTRING(entry_ref, 5) REGEXP '^[0-9]+$';
--> statement-breakpoint
INSERT INTO reference_sequences (name, value) SELECT 'CON', COALESCE(MAX(CAST(SUBSTRING(consumer_ref, 5) AS UNSIGNED)), 0) FROM api_consumers WHERE consumer_ref LIKE 'CON-%' AND SUBSTRING(consumer_ref, 5) REGEXP '^[0-9]+$';
--> statement-breakpoint
INSERT INTO reference_sequences (name, value) SELECT 'REC', COALESCE(MAX(CAST(SUBSTRING(upload_ref, 5) AS UNSIGNED)), 0) FROM reconciliation_uploads WHERE upload_ref LIKE 'REC-%' AND SUBSTRING(upload_ref, 5) REGEXP '^[0-9]+$';
--> statement-breakpoint
INSERT INTO reference_sequences (name, value) SELECT 'NOS', COALESCE(MAX(CAST(SUBSTRING(account_ref, 5) AS UNSIGNED)), 0) FROM nostro_accounts WHERE account_ref LIKE 'NOS-%' AND SUBSTRING(account_ref, 5) REGEXP '^[0-9]+$';
--> statement-breakpoint
INSERT INTO reference_sequences (name, value) SELECT 'PF', COALESCE(MAX(CAST(SUBSTRING(prefund_ref, 4) AS UNSIGNED)), 0) FROM prefunding_records WHERE prefund_ref LIKE 'PF-%' AND SUBSTRING(prefund_ref, 4) REGEXP '^[0-9]+$';
