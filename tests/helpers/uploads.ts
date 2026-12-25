import type { UploadRow } from "../../src/db/uploads";

/** Test fixture helper to insert an upload row directly without the pending cap. */
export const insertUpload = async (
	db: D1Database,
	row: Omit<UploadRow, "comment_id">,
): Promise<void> => {
	await db
		.prepare(
			`INSERT INTO uploads (id, key, user_id, comment_id, content_type, bytes, created_at)
			 VALUES (?, ?, ?, NULL, ?, ?, ?)`,
		)
		.bind(row.id, row.key, row.user_id, row.content_type, row.bytes, row.created_at)
		.run();
};
