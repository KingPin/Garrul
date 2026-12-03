import { CURRENT_RENDERER_VERSION, renderMarkdown } from "../lib/markdown";
import { listUploadsForComments } from "./uploads";

export type RerenderCursor = { created_at: number; id: string };

export type RerenderBatchResult = {
	processed: number;
	next_cursor: RerenderCursor | null;
};

export type RerenderStats = {
	current_version: number;
	up_to_date: number;
	stale: number;
	oldest_version: number | null;
};

export const rerenderStats = async (
	db: D1Database,
): Promise<RerenderStats> => {
	const row = await db
		.prepare(
			`SELECT
        COUNT(CASE WHEN renderer_version >= ? THEN 1 END) AS up_to_date,
        COUNT(CASE WHEN renderer_version <  ? THEN 1 END) AS stale,
        MIN(CASE WHEN renderer_version < ? THEN renderer_version END)
                                                           AS oldest_version
        FROM comments`,
		)
		.bind(
			CURRENT_RENDERER_VERSION,
			CURRENT_RENDERER_VERSION,
			CURRENT_RENDERER_VERSION,
		)
		.first<{
			up_to_date: number;
			stale: number;
			oldest_version: number | null;
		}>();
	return {
		current_version: CURRENT_RENDERER_VERSION,
		up_to_date: row?.up_to_date ?? 0,
		stale: row?.stale ?? 0,
		oldest_version: row?.oldest_version ?? null,
	};
};

/** Ledger rows → each comment's own keys. Rows with no comment are skipped. */
export const groupKeysByComment = (
	rows: ReadonlyArray<{ comment_id: string | null; key: string }>,
): Map<string, Set<string>> => {
	const out = new Map<string, Set<string>>();
	for (const r of rows) {
		if (!r.comment_id) continue;
		const keys = out.get(r.comment_id) ?? new Set<string>();
		keys.add(r.key);
		out.set(r.comment_id, keys);
	}
	return out;
};

/**
 * Re-render one page of stale comments. With `imageOrigin`, each comment may
 * render only the keys the ledger attaches to it, so an imported or feature-off
 * body that names a bucket URL (or another comment's key) gains no <img>.
 */
export const rerenderBatch = async (
	db: D1Database,
	batchSize: number,
	cursor: RerenderCursor | null,
	imageOrigin?: string,
): Promise<RerenderBatchResult> => {
	const where = cursor
		? `renderer_version < ? AND (created_at, id) > (?, ?)`
		: `renderer_version < ?`;
	const binds = cursor
		? [CURRENT_RENDERER_VERSION, cursor.created_at, cursor.id, batchSize]
		: [CURRENT_RENDERER_VERSION, batchSize];

	const result = await db
		.prepare(
			`SELECT id, body_md, created_at FROM comments
        WHERE ${where}
        ORDER BY created_at ASC, id ASC
        LIMIT ?`,
		)
		.bind(...binds)
		.all<{ id: string; body_md: string; created_at: number }>();

	const rows = result.results ?? [];
	if (rows.length === 0) return { processed: 0, next_cursor: null };

	const owned = imageOrigin
		? groupKeysByComment(await listUploadsForComments(db, rows.map((r) => r.id)))
		: new Map<string, Set<string>>();
	// The version guard keeps an edit committed after the SELECT above: that
	// edit already stored current-version HTML, which this must not overwrite.
	const stmts = rows.map((r) => {
		const html = renderMarkdown(r.body_md, {
			imageOrigin,
			allowKeys: owned.get(r.id) ?? new Set(),
		});
		return db
			.prepare(
				`UPDATE comments
            SET body_html = ?, renderer_version = ?
          WHERE id = ? AND renderer_version < ?`,
			)
			.bind(html, CURRENT_RENDERER_VERSION, r.id, CURRENT_RENDERER_VERSION);
	});
	await db.batch(stmts);

	const last = rows[rows.length - 1];
	const next_cursor =
		rows.length < batchSize || !last
			? null
			: { created_at: last.created_at, id: last.id };
	return { processed: rows.length, next_cursor };
};
