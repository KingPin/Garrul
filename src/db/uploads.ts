/**
 * Upload ledger queries. Every bound-parameter list stays under D1's cap of
 * 100: a comment holds at most MAX_IMAGES_PER_COMMENT keys and bulk lookups
 * chunk at CHUNK, the same margin as AUTHOR_BATCH in api.comments.ts.
 */
import { ATTACH_WINDOW_MS, ORPHAN_TTL_MS } from "../lib/uploads";

export type UploadRow = {
	id: string;
	key: string;
	user_id: string;
	comment_id: string | null;
	content_type: string;
	bytes: number;
	created_at: number;
};

const CHUNK = 90;

const marks = (n: number): string => Array(n).fill("?").join(",");

const unique = (keys: string[]): string[] => [...new Set(keys)];

const chunks = <T>(items: T[]): T[][] => {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += CHUNK) out.push(items.slice(i, i + CHUNK));
	return out;
};

// A key is claimable by `userId` when it is already attached to `commentId`
// (an edit keeping its image) or still unattached and inside the attach
// window. The window is shorter than the sweep TTL so the two never race.
// `comment_id = NULL` is never true, so a null commentId matches only the
// unattached branch.
const CLAIMABLE = `user_id = ? AND key IN (%KEYS%)
	AND (comment_id = ? OR (comment_id IS NULL AND created_at > ?))`;

/**
 * Atomically insert an unattached upload row only while the user holds fewer
 * than `maxPending` live unattached uploads inside the attach window.
 * Rows past ATTACH_WINDOW_MS (including deleted-comment rows at created_at = 0
 * and failed-put rows expired past the attach window) do not count.
 */
export const insertUploadIfUnderCap = async (
	db: D1Database,
	row: Omit<UploadRow, "comment_id">,
	maxPending: number,
): Promise<boolean> => {
	const cutoff = row.created_at - ATTACH_WINDOW_MS;
	const res = await db
		.prepare(
			`INSERT INTO uploads (id, key, user_id, comment_id, content_type, bytes, created_at)
			 SELECT ?, ?, ?, NULL, ?, ?, ?
			  WHERE (SELECT COUNT(*) FROM uploads
			          WHERE user_id = ? AND comment_id IS NULL AND created_at > ?) < ?`,
		)
		.bind(
			row.id,
			row.key,
			row.user_id,
			row.content_type,
			row.bytes,
			row.created_at,
			row.user_id,
			cutoff,
			maxPending,
		)
		.run();
	return (res.meta?.changes ?? 0) > 0;
};

/**
 * Move a failed-put row just past ATTACH_WINDOW_MS so it immediately stops
 * counting toward the user's pending cap and cannot be attached, while
 * staying tracked for ~1 hour (ORPHAN_TTL_MS - ATTACH_WINDOW_MS) before the
 * cron sweep deletes any timed-out R2 object and removes the row.
 */
export const expireFailedUpload = async (
	db: D1Database,
	key: string,
	now: number,
): Promise<void> => {
	const expiredAt = Math.max(1, now - ATTACH_WINDOW_MS - 1);
	await db
		.prepare(
			`UPDATE uploads SET created_at = ?
			  WHERE key = ? AND comment_id IS NULL`,
		)
		.bind(expiredAt, key)
		.run();
};

export const findOwnedAttachable = async (
	db: D1Database,
	userId: string,
	keys: string[],
	commentId: string | null,
	now: number,
): Promise<string[]> => {
	const ks = unique(keys);
	if (ks.length === 0) return [];
	const { results } = await db
		.prepare(`SELECT key FROM uploads WHERE ${CLAIMABLE.replace("%KEYS%", marks(ks.length))}`)
		.bind(userId, ...ks, commentId, now - ATTACH_WINDOW_MS)
		.all<{ key: string }>();
	return (results ?? []).map((r) => r.key);
};

/** One UPDATE with the same predicate as findOwnedAttachable. */
export const attachStmts = (
	db: D1Database,
	userId: string,
	commentId: string,
	keys: string[],
	now: number,
): D1PreparedStatement[] => {
	const ks = unique(keys);
	if (ks.length === 0) return [];
	return [
		db
			.prepare(
				`UPDATE uploads SET comment_id = ? WHERE ${CLAIMABLE.replace("%KEYS%", marks(ks.length))}`,
			)
			.bind(commentId, userId, ...ks, commentId, now - ATTACH_WINDOW_MS),
	];
};

/**
 * Run last in a batch after attachStmts. A zero-row UPDATE never rolls a D1
 * batch back, so "all n keys must be claimed" is enforced here instead:
 * json('') raises "malformed JSON", which aborts the batch and rolls back the
 * comment insert and every statement before it. The SELECT yields NULL (no
 * error) when the count is high enough.
 */
export const attachGuardStmt = (
	db: D1Database,
	commentId: string,
	keys: string[],
): D1PreparedStatement | null => {
	const ks = unique(keys);
	if (ks.length === 0) return null;
	return db
		.prepare(
			`SELECT CASE WHEN (SELECT COUNT(*) FROM uploads
			   WHERE comment_id = ? AND key IN (${marks(ks.length)})) < ? THEN json('') END`,
		)
		.bind(commentId, ...ks, ks.length);
};

/** Detach every row of the comment except `keepKeys`, restarting their orphan clock at `now`. */
export const detachStmt = (
	db: D1Database,
	commentId: string,
	keepKeys: string[],
	now: number,
): D1PreparedStatement => {
	const ks = unique(keepKeys);
	return db
		.prepare(
			`UPDATE uploads SET comment_id = NULL, created_at = ?
			  WHERE comment_id = ?${ks.length ? ` AND key NOT IN (${marks(ks.length)})` : ""}`,
		)
		.bind(now, commentId, ...ks);
};

export const listCommentUploads = async (
	db: D1Database,
	commentId: string,
): Promise<Pick<UploadRow, "id" | "key">[]> => {
	const { results } = await db
		.prepare("SELECT id, key FROM uploads WHERE comment_id = ?")
		.bind(commentId)
		.all<Pick<UploadRow, "id" | "key">>();
	return results ?? [];
};

export const listUploadsForComments = async (
	db: D1Database,
	commentIds: string[],
): Promise<Pick<UploadRow, "id" | "key" | "comment_id">[]> => {
	const out: Pick<UploadRow, "id" | "key" | "comment_id">[] = [];
	for (const part of chunks(unique(commentIds))) {
		const { results } = await db
			.prepare(`SELECT id, key, comment_id FROM uploads WHERE comment_id IN (${marks(part.length)})`)
			.bind(...part)
			.all<Pick<UploadRow, "id" | "key" | "comment_id">>();
		out.push(...(results ?? []));
	}
	return out;
};

/**
 * Unattached rows past the orphan TTL, oldest first. That includes every file
 * of a deleted comment: 0035's trigger detaches those rows with created_at = 0,
 * so they come first. One range on idx_uploads_comment_created, so the cost is
 * bounded by `limit` however large the ledger grows.
 */
export const listSweepable = async (
	db: D1Database,
	now: number,
	limit: number,
): Promise<Pick<UploadRow, "id" | "key">[]> => {
	const { results } = await db
		.prepare(
			`SELECT id, key FROM uploads
			  WHERE comment_id IS NULL AND created_at < ?
			  ORDER BY created_at LIMIT ?`,
		)
		.bind(now - ORPHAN_TTL_MS, limit)
		.all<Pick<UploadRow, "id" | "key">>();
	return results ?? [];
};

export const deleteUploadRows = async (db: D1Database, ids: string[]): Promise<void> => {
	for (const part of chunks(unique(ids))) {
		await db
			.prepare(`DELETE FROM uploads WHERE id IN (${marks(part.length)})`)
			.bind(...part)
			.run();
	}
};
