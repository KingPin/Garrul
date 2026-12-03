-- Image upload ledger.
--
-- One row per image stored in R2. The row exists before any comment does:
-- comment_id stays NULL until a comment claims the key, and the sweep removes
-- unclaimed rows (and their objects) after ORPHAN_TTL_MS. comment_id carries no
-- foreign key on purpose: the sweep must also find rows whose comment is gone.
-- created_at is epoch milliseconds; an unattached row is attachable only
-- while it is younger than ATTACH_WINDOW_MS (see src/lib/uploads.ts).
CREATE TABLE IF NOT EXISTS uploads (
	id           TEXT PRIMARY KEY,
	key          TEXT NOT NULL UNIQUE,
	user_id      TEXT NOT NULL,
	comment_id   TEXT,
	content_type TEXT NOT NULL,
	bytes        INTEGER NOT NULL,
	created_at   INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_uploads_comment ON uploads(comment_id);
CREATE INDEX IF NOT EXISTS idx_uploads_user ON uploads(user_id);
CREATE INDEX IF NOT EXISTS idx_uploads_comment_created ON uploads(comment_id, created_at);
