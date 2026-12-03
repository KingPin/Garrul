-- Release a comment's images the moment it becomes deleted: detach every
-- ledger row and zero its clock. Zero is older than any orphan cutoff and
-- outside the attach window, so the row can never be re-claimed, sorts first
-- in the orphan listing, and the sweep takes it on its next pass.
--
-- A trigger rather than a statement in each delete path, so no writer of
-- status = 'deleted' (moderator, author, bulk, erase, anything added later)
-- can be missed. That is what lets the sweep stay a single indexed orphan
-- query instead of walking every deleted comment on each cron tick.
CREATE TRIGGER IF NOT EXISTS uploads_release_on_delete
AFTER UPDATE OF status ON comments
WHEN NEW.status = 'deleted'
BEGIN
	UPDATE uploads SET comment_id = NULL, created_at = 0 WHERE comment_id = NEW.id;
END;

-- Rows already attached to deleted comments before the trigger existed.
UPDATE uploads SET comment_id = NULL, created_at = 0
 WHERE comment_id IN (SELECT id FROM comments WHERE status = 'deleted');
