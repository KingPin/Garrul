-- Keyset pagination index for /admin/posts (newest first, deterministic tie-breaker).
CREATE INDEX IF NOT EXISTS posts_created_slug_idx
  ON posts(created_at DESC, slug DESC);
