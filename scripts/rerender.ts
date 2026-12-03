#!/usr/bin/env tsx
/**
 * Re-render stored comments after a sanitizer change.
 *
 * Bump CURRENT_RENDERER_VERSION in src/lib/markdown.ts, then run:
 *   npm run rerender              # local D1 (Miniflare)
 *   npm run rerender -- --remote  # production D1
 *
 * Image uploads: pass the image origin with `--image-origin <url>` or the
 * IMAGE_PUBLIC_URL environment variable, so each comment keeps the images the
 * ledger attaches to it. Without an origin no image renders, so the run
 * stops before its first write if any stale comment has a ledger row in
 * `uploads`, unless `--no-images` says that is intended (it also ignores any
 * origin given). A stale comment with no ledger row renders the same with or
 * without an origin, so `![` in old bodies alone never stops the run (and so
 * never stops the rerender step of `npm run upgrade`).
 *
 * Pages through comments whose `renderer_version` is below the current
 * value, re-renders body_md → body_html, and writes back via UPDATE.
 * Each page is a single `wrangler d1 execute` call so the work is
 * resumable: a crash in the middle leaves the table in a consistent
 * state where the next run picks up where this one stopped.
 *
 * Idempotent: a comment already at CURRENT_RENDERER_VERSION is skipped
 * by the WHERE clause, on read and again on write, so an edit saved
 * between the two is not overwritten.
 */
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

import { wranglerCommand } from "./node-cli";
import { groupKeysByComment } from "../src/db/rerender";
import {
	CURRENT_RENDERER_VERSION,
	renderMarkdown,
} from "../src/lib/markdown";
import { imageOriginFor } from "../src/lib/uploads";

// The binding, not `database_name` — see the docblock in src/db/migrate.ts.
const DB_BINDING = "DB";
const PAGE_SIZE = 100;
const isRemote = process.argv.includes("--remote");
const remoteFlag = isRemote ? "--remote" : "--local";

type StaleRow = {
	id: string;
	body_md: string;
	created_at: number;
};

const wrangler = (args: string[]): string =>
	execFileSync(...wranglerCommand(args), {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});

const d1Json = (sql: string): unknown => {
	const out = wrangler([
		"d1",
		"execute",
		DB_BINDING,
		remoteFlag,
		"--json",
		"--command",
		sql,
	]);
	try {
		return JSON.parse(out);
	} catch {
		return null;
	}
};

const d1Rows = <T>(sql: string): T[] =>
	(d1Json(sql) as Array<{ results?: T[] }> | null)?.[0]?.results ?? [];

const sqlEsc = (s: string): string => s.replace(/'/g, "''");

/**
 * The image origin for this run: `--image-origin <url>`, else IMAGE_PUBLIC_URL,
 * normalised the way the Worker does it. `--no-images` wins over both. A value
 * that is given but invalid is an error, never a silent "no images".
 */
export const resolveImageOrigin = (
	argv: readonly string[],
	env: Record<string, string | undefined>,
): { origin: string | undefined; noImages: boolean; error?: string } => {
	const noImages = argv.includes("--no-images");
	const at = argv.indexOf("--image-origin");
	const raw = at >= 0 ? (argv[at + 1] ?? "") : env.IMAGE_PUBLIC_URL || undefined;
	if (noImages) return { origin: undefined, noImages };
	if (raw === undefined) return { origin: undefined, noImages };
	const origin = imageOriginFor({ IMAGES: true, IMAGE_PUBLIC_URL: raw });
	if (!origin) {
		return {
			origin: undefined,
			noImages,
			error: `image origin "${raw}" is not an https URL (or http on localhost)`,
		};
	}
	return { origin, noImages };
};

/** Why the run must stop before writing, or null to go ahead. */
export const imagePreflightError = (
	staleWithUploads: number,
	origin: string | undefined,
	noImages: boolean,
): string | null =>
	staleWithUploads > 0 && !origin && !noImages
		? `${staleWithUploads} stale comment(s) have uploaded images but no image origin was given. ` +
			"Pass --image-origin <url> or set IMAGE_PUBLIC_URL so their uploaded images keep " +
			"rendering, or pass --no-images to render them without images."
		: null;

export const updateSql = (id: string, body_html: string): string =>
	`UPDATE comments
	   SET body_html = '${sqlEsc(body_html)}',
	       renderer_version = ${CURRENT_RENDERER_VERSION}
	 WHERE id = '${sqlEsc(id)}' AND renderer_version < ${CURRENT_RENDERER_VERSION}`;

const fetchPage = (
	cursorCreatedAt: number | null,
	cursorId: string | null,
): StaleRow[] => {
	const where =
		cursorCreatedAt != null && cursorId != null
			? `WHERE renderer_version < ${CURRENT_RENDERER_VERSION}
			   AND (created_at, id) > (${cursorCreatedAt}, '${sqlEsc(cursorId)}')`
			: `WHERE renderer_version < ${CURRENT_RENDERER_VERSION}`;
	return d1Rows<StaleRow>(`SELECT id, body_md, created_at FROM comments
	             ${where}
	             ORDER BY created_at ASC, id ASC
	             LIMIT ${PAGE_SIZE}`);
};

/**
 * Stale comments that own at least one ledger row. Only these can render an
 * image (allowKeys is the comment's own ledger keys), so only these need an origin.
 */
export const STALE_WITH_UPLOADS_SQL = `SELECT COUNT(*) AS n FROM comments
  WHERE renderer_version < ${CURRENT_RENDERER_VERSION}
    AND EXISTS (SELECT 1 FROM uploads u WHERE u.comment_id = comments.id)`;

const countStaleWithUploads = (): number => d1Rows<{ n: number }>(STALE_WITH_UPLOADS_SQL)[0]?.n ?? 0;

const fetchOwnedKeys = (ids: string[]): Map<string, Set<string>> =>
	groupKeysByComment(
		d1Rows<{ comment_id: string | null; key: string }>(
			`SELECT comment_id, key FROM uploads
			  WHERE comment_id IN (${ids.map((id) => `'${sqlEsc(id)}'`).join(", ")})`,
		),
	);

const main = () => {
	if (!isRemote) {
		console.warn(
			"[rerender] running against LOCAL D1 (Miniflare). " +
				"Pass --remote to target production.",
		);
	}
	const { origin, noImages, error } = resolveImageOrigin(process.argv, process.env);
	if (error) throw new Error(error);
	const stop = imagePreflightError(origin || noImages ? 0 : countStaleWithUploads(), origin, noImages);
	if (stop) throw new Error(stop);
	console.log(
		`[rerender] target ${remoteFlag}, version → ${CURRENT_RENDERER_VERSION}, images ${origin ?? "off"}`,
	);
	let cursorCreatedAt: number | null = null;
	let cursorId: string | null = null;
	let total = 0;
	while (true) {
		const rows = fetchPage(cursorCreatedAt, cursorId);
		if (rows.length === 0) break;
		const owned = origin ? fetchOwnedKeys(rows.map((r) => r.id)) : new Map<string, Set<string>>();
		for (const row of rows) {
			const html = renderMarkdown(row.body_md, {
				imageOrigin: origin,
				allowKeys: owned.get(row.id) ?? new Set(),
			});
			d1Json(updateSql(row.id, html));
			total++;
			cursorCreatedAt = row.created_at;
			cursorId = row.id;
		}
		console.log(`[rerender] processed ${total}`);
		if (rows.length < PAGE_SIZE) break;
	}
	console.log(`[rerender] done (${total} rendered)`);
};

// Guarded so tests/rerender-images-realdb.test.ts can import the pure helpers without
// shelling out to wrangler.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		main();
	} catch (err) {
		console.error("[rerender] failed:", err instanceof Error ? err.message : err);
		process.exit(1);
	}
}
