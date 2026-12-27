-- Preserve unsubscribe links from colliding source subscriptions retired during
-- post thread merges (including chained A -> B -> C merges).
CREATE TABLE IF NOT EXISTS subscription_aliases (
	old_token       TEXT PRIMARY KEY,
	subscription_id TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
	created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS subscription_aliases_sub_idx
	ON subscription_aliases(subscription_id);
