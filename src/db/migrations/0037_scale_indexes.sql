-- Targeted indexes for admin comment detail, admin stats, user erasure/export,
-- and ordered post feeds at scale (#12).

-- Admin comment detail IP-sibling lookup (WHERE ip_hash = ? ORDER BY created_at DESC LIMIT 10).
CREATE INDEX IF NOT EXISTS comments_ip_hash_created_idx
  ON comments(ip_hash, created_at DESC)
  WHERE ip_hash IS NOT NULL;

-- Admin stats banned-user count without walking all users (SELECT COUNT(*) WHERE is_banned = 1).
CREATE INDEX IF NOT EXISTS users_banned_idx
  ON users(id)
  WHERE is_banned = 1;

-- Per-user lookups in eraseUserData / exportUserData.
CREATE INDEX IF NOT EXISTS reports_reporter_user_idx ON reports(reporter_user_id);
CREATE INDEX IF NOT EXISTS reactions_user_idx        ON reactions(user_id);
CREATE INDEX IF NOT EXISTS page_votes_user_idx       ON page_votes(user_id);
CREATE INDEX IF NOT EXISTS page_reactions_user_idx   ON page_reactions(user_id);

-- Ordered per-post feed index with id tie-breaker (listLatestApprovedComments).
CREATE INDEX IF NOT EXISTS comments_post_status_created_id_idx
  ON comments(post_slug, status, created_at, id);
