ALTER TABLE `idempotency_keys` MODIFY COLUMN `response_status` int;--> statement-breakpoint
ALTER TABLE `idempotency_keys` MODIFY COLUMN `response_body` text;--> statement-breakpoint
ALTER TABLE `idempotency_keys` ADD `request_hash` varchar(64);--> statement-breakpoint
DELETE older FROM `idempotency_keys` older
JOIN `idempotency_keys` newer
  ON newer.consumer_id = older.consumer_id
 AND newer.endpoint = older.endpoint
 AND newer.idempotency_key = older.idempotency_key
 AND (newer.created_at > older.created_at OR (newer.created_at = older.created_at AND newer.id > older.id));--> statement-breakpoint
ALTER TABLE `idempotency_keys` ADD CONSTRAINT `idempotency_keys_consumer_endpoint_key` UNIQUE(`consumer_id`,`endpoint`,`idempotency_key`);
