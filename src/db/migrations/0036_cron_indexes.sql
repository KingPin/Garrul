-- Cron digest ordering and bounded table pruning indexes.
-- Forward-only. Never edit once shipped.

CREATE INDEX IF NOT EXISTS notifications_pending_order_idx
	ON notifications(created_at, id)
	WHERE sent_at IS NULL;

CREATE INDEX IF NOT EXISTS notifications_sent_at_idx
	ON notifications(sent_at)
	WHERE sent_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS moderator_notifications_sent_at_idx
	ON moderator_notifications(sent_at)
	WHERE sent_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS webhook_deliveries_status_created_idx
	ON webhook_deliveries(status, created_at);

CREATE INDEX IF NOT EXISTS owner_login_tokens_expires_idx
	ON owner_login_tokens(expires_at);
