-- Track who last edited a comment ('author' | 'moderator').
-- NULL for unedited comments and pre-migration edits.
-- Once set to 'moderator', author edits are blocked so a redacted
-- comment cannot be overwritten back by its author inside the edit window.
ALTER TABLE comments ADD COLUMN edited_by TEXT;
