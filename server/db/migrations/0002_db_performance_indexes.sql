-- Phase 2: query-driven composite and partial indexes (idempotent, PGlite + PostgreSQL 16 compatible).
CREATE INDEX IF NOT EXISTS "sessions_user_active_created_idx" ON "sessions" USING btree ("user_id","created_at" DESC) WHERE revoked_at IS NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sessions_revoked_at_idx" ON "sessions" USING btree ("revoked_at") WHERE revoked_at IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "alert_events_created_at_idx" ON "alert_events" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "orders_working_symbol_idx" ON "orders" USING btree ("symbol","created_at","id") WHERE status IN ('open', 'partially_filled');--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "orders_parent_idx" ON "orders" USING btree ("parent_order_id") WHERE parent_order_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "orders_account_created_idx" ON "orders" USING btree ("account_id","created_at" DESC,"id" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fills_account_executed_id_idx" ON "fills" USING btree ("account_id","executed_at" DESC,"id" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ledger_entries_account_code_idx" ON "ledger_entries" USING btree ("account_id","account_code");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ledger_entries_order_idx" ON "ledger_entries" USING btree ("order_id") WHERE order_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ledger_entries_fill_idx" ON "ledger_entries" USING btree ("fill_id") WHERE fill_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_audit_logs_user_session_created_idx" ON "agent_audit_logs" USING btree ("user_id","session_id","created_at" DESC) WHERE session_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ohlcv_bars_timeframe_ts_idx" ON "ohlcv_bars" USING btree ("timeframe","timestamp");