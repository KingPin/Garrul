import { deleteUploadRows, listSweepable, type UploadRow } from "../db/uploads";
import type { Bindings } from "../index";
import { log } from "./log";
import { SWEEP_BATCH } from "./uploads";

type Env = Pick<Bindings, "DB" | "IMAGES">;

// R2 accepts up to 1000 keys per delete call.
const R2_DELETE_BATCH = 1000;

/**
 * Delete the objects, then their ledger rows. A failed R2 chunk keeps its rows
 * so the next sweep retries; it never throws. Returns the rows retired.
 */
export const releaseUploads = async (
	env: Env,
	rows: Pick<UploadRow, "id" | "key">[],
): Promise<number> => {
	if (!env.IMAGES || rows.length === 0) return 0;
	let retired = 0;
	for (let i = 0; i < rows.length; i += R2_DELETE_BATCH) {
		const part = rows.slice(i, i + R2_DELETE_BATCH);
		try {
			await env.IMAGES.delete(part.map((r) => r.key));
			await deleteUploadRows(
				env.DB,
				part.map((r) => r.id),
			);
			retired += part.length;
		} catch (err) {
			log.warn("images.release_failed", { count: part.length, error: err instanceof Error ? err.message : String(err) });
		}
	}
	return retired;
};

/**
 * Release the files of comments just deleted (single, author and bulk delete),
 * without waiting for the cron. The status write already detached their rows
 * with created_at = 0 (0035's trigger), so they lead the orphan listing; any
 * past one R2 batch go on the next sweep.
 */
export const releaseDeletedImages = async (env: Env): Promise<number> => {
	if (!env.IMAGES) return 0;
	try {
		return await releaseUploads(env, await listSweepable(env.DB, Date.now(), R2_DELETE_BATCH));
	} catch (err) {
		log.warn("images.release_failed", { error: err instanceof Error ? err.message : String(err) });
		return 0;
	}
};

/**
 * Cron pass: orphans past the TTL, which includes the files of deleted
 * comments. No claim step: rows past 24 h are outside the 23 h attach window,
 * and a released row's created_at = 0 is too.
 */
export const runImageSweep = async (env: Env, now = Date.now()): Promise<number> => {
	if (!env.IMAGES) return 0;
	return releaseUploads(env, await listSweepable(env.DB, now, SWEEP_BATCH));
};
