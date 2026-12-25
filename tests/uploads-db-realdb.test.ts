/** Upload ledger queries against REAL SQLite (every migration applied; batch() rolls back like D1). */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import {
	attachGuardStmt,
	attachStmts,
	deleteUploadRows,
	detachStmt,
	expireFailedUpload,
	findOwnedAttachable,
	insertUploadIfUnderCap,
	listCommentUploads,
	listSweepable,
	listUploadsForComments,
} from "../src/db/uploads";
import { insertUpload } from "./helpers/uploads";
import { ATTACH_WINDOW_MS, ORPHAN_TTL_MS } from "../src/lib/uploads";
import { makeD1 } from "./helpers/admin-sqlite";

const MIGRATIONS_DIR = join(__dirname, "../src/db/migrations");
const NOW = 1_800_000_000_000;
const K = (n: number) => `i/${String(n).padStart(22, "a")}.png`;

let sqlite: DatabaseSync;
let db: D1Database;

const addComment = (id: string, status = "approved") =>
	sqlite
		.prepare(
			`INSERT INTO comments (id, post_slug, user_id, body_md, body_html, status, created_at)
			 VALUES (?, 'p', 'A', 'b', 'b', ?, 1)`,
		)
		.run(id, status);

const upload = (n: number, user: string, createdAt = NOW) =>
	insertUpload(db, {
		id: `id${n}`,
		key: K(n),
		user_id: user,
		content_type: "image/png",
		bytes: 10,
		created_at: createdAt,
	});

const commentOf = (n: number) =>
	(sqlite.prepare("SELECT comment_id FROM uploads WHERE key = ?").get(K(n)) as { comment_id: string | null })
		.comment_id;

const insertCommentStmt = (id: string) =>
	db
		.prepare(
			`INSERT INTO comments (id, post_slug, user_id, body_md, body_html, status, created_at)
			 VALUES (?, 'p', 'A', 'b', 'b', 'approved', 1)`,
		)
		.bind(id);

beforeEach(() => {
	sqlite = new DatabaseSync(":memory:");
	for (const f of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort()) {
		sqlite.exec(readFileSync(join(MIGRATIONS_DIR, f), "utf8"));
	}
	sqlite.exec("INSERT INTO posts (slug, created_at) VALUES ('p', 1)");
	sqlite.exec(
		"INSERT INTO users (id, provider, provider_id, name, created_at) VALUES ('A', 'github', '1', 'A', 1)",
	);
	db = makeD1(sqlite);
});

describe("findOwnedAttachable", () => {
	it("returns the owner's unattached key, not another user's", async () => {
		await upload(1, "A");
		expect(await findOwnedAttachable(db, "A", [K(1)], null, NOW)).toEqual([K(1)]);
		expect(await findOwnedAttachable(db, "B", [K(1)], null, NOW)).toEqual([]);
		expect(await findOwnedAttachable(db, "A", [K(99)], null, NOW)).toEqual([]);
	});

	it("matches an attached key only for its own comment", async () => {
		await upload(1, "A");
		addComment("X");
		sqlite.prepare("UPDATE uploads SET comment_id = 'X'").run();
		expect(await findOwnedAttachable(db, "A", [K(1)], "X", NOW)).toEqual([K(1)]);
		expect(await findOwnedAttachable(db, "A", [K(1)], null, NOW)).toEqual([]);
		expect(await findOwnedAttachable(db, "A", [K(1)], "Y", NOW)).toEqual([]);
	});

	it("rejects an unattached key past the attach window", async () => {
		await upload(1, "A", NOW - ATTACH_WINDOW_MS - 1);
		await upload(2, "A", NOW - ATTACH_WINDOW_MS + 1);
		expect(await findOwnedAttachable(db, "A", [K(1), K(2)], null, NOW)).toEqual([K(2)]);
	});
});

describe("attachStmts and attachGuardStmt", () => {
	it("attaches for the owner and changes 0 rows for another user", async () => {
		await upload(1, "A");
		const mine = attachStmts(db, "B", "X", [K(1)], NOW);
		expect(((await db.batch(mine)) as { meta: { changes: number } }[])[0]?.meta.changes).toBe(0);
		const own = attachStmts(db, "A", "X", [K(1)], NOW);
		expect(((await db.batch(own)) as { meta: { changes: number } }[])[0]?.meta.changes).toBe(1);
		expect(commentOf(1)).toBe("X");
		expect(attachStmts(db, "A", "X", [], NOW)).toEqual([]);
		expect(attachGuardStmt(db, "X", [])).toBeNull();
	});

	it("commits when every key is claimed", async () => {
		await upload(1, "A");
		await upload(2, "A");
		const keys = [K(1), K(2)];
		await db.batch([
			insertCommentStmt("X"),
			...attachStmts(db, "A", "X", keys, NOW),
			attachGuardStmt(db, "X", keys)!,
		]);
		expect(commentOf(1)).toBe("X");
		expect(commentOf(2)).toBe("X");
	});

	it("rolls back the comment when a second comment claims the same key", async () => {
		await upload(1, "A");
		await db.batch([
			insertCommentStmt("X"),
			...attachStmts(db, "A", "X", [K(1)], NOW),
			attachGuardStmt(db, "X", [K(1)])!,
		]);
		await expect(
			db.batch([
				insertCommentStmt("Y"),
				...attachStmts(db, "A", "Y", [K(1)], NOW),
				attachGuardStmt(db, "Y", [K(1)])!,
			]),
		).rejects.toThrow();
		expect(sqlite.prepare("SELECT id FROM comments WHERE id = 'Y'").get()).toBeUndefined();
		expect(commentOf(1)).toBe("X");
	});

	it("rolls back when another user's key is claimed", async () => {
		await upload(1, "A");
		await expect(
			db.batch([
				insertCommentStmt("Y"),
				...attachStmts(db, "B", "Y", [K(1)], NOW),
				attachGuardStmt(db, "Y", [K(1)])!,
			]),
		).rejects.toThrow();
		expect(sqlite.prepare("SELECT id FROM comments WHERE id = 'Y'").get()).toBeUndefined();
		expect(commentOf(1)).toBeNull();
	});
});

describe("detachStmt", () => {
	it("nulls every other row of the comment and restarts its clock", async () => {
		await upload(1, "A", 5);
		await upload(2, "A", 5);
		await upload(3, "A", 5);
		sqlite.prepare("UPDATE uploads SET comment_id = 'X' WHERE key IN (?, ?)").run(K(1), K(2));
		sqlite.prepare("UPDATE uploads SET comment_id = 'Z' WHERE key = ?").run(K(3));
		await db.batch([detachStmt(db, "X", [K(1)], NOW)]);
		expect(commentOf(1)).toBe("X");
		expect(commentOf(2)).toBeNull();
		expect(commentOf(3)).toBe("Z");
		const row = sqlite.prepare("SELECT created_at FROM uploads WHERE key = ?").get(K(2)) as { created_at: number };
		expect(row.created_at).toBe(NOW);
		await db.batch([detachStmt(db, "X", [], NOW)]);
		expect(commentOf(1)).toBeNull();
	});
});

describe("listSweepable", () => {
	it("takes orphans past the TTL, including deleted comments' rows, only", async () => {
		await upload(1, "A", NOW - ORPHAN_TTL_MS - 1); // orphan, old
		await upload(2, "A", NOW - ATTACH_WINDOW_MS); // orphan, young
		await upload(3, "A"); // approved
		await upload(4, "A"); // spam
		await upload(5, "A"); // deleted
		addComment("C3");
		addComment("C4", "spam");
		addComment("C5");
		for (const [n, c] of [[3, "C3"], [4, "C4"], [5, "C5"]] as const) {
			sqlite.prepare("UPDATE uploads SET comment_id = ? WHERE key = ?").run(c, K(n));
		}
		sqlite.prepare("UPDATE comments SET status = 'deleted' WHERE id = 'C5'").run();
		const keys = (await listSweepable(db, NOW, 100)).map((r) => r.key).sort();
		expect(keys).toEqual([K(1), K(5)]);
		// A deleted comment's rows sort first (created_at = 0), ahead of older orphans.
		expect((await listSweepable(db, NOW, 1)).map((r) => r.key)).toEqual([K(5)]);
	});

	it("reads uploads only through an index, never a full scan", async () => {
		// Plan the exact SQL listSweepable sends, not a copy of it.
		const sent: string[] = [];
		const spy = {
			...db,
			prepare: (sql: string) => {
				sent.push(sql);
				return db.prepare(sql);
			},
		} as D1Database;
		await listSweepable(spy, NOW, 100);
		expect(sent).toHaveLength(1);
		const plans = sent.map((sql) =>
			(sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail).join("\n"),
		);
		for (const p of plans) {
			expect(p).not.toMatch(/SCAN (u|uploads)\b/);
			expect(p).not.toMatch(/TEMP B-TREE/);
		}
		expect(plans[0]).toMatch(/SEARCH uploads USING INDEX idx_uploads_comment_created/);
	});
});

describe("lists and deletes", () => {
	it("lists by comment and in bulk (chunked past 90 ids)", async () => {
		await upload(1, "A");
		await upload(2, "A");
		sqlite.prepare("UPDATE uploads SET comment_id = 'X' WHERE key = ?").run(K(1));
		sqlite.prepare("UPDATE uploads SET comment_id = 'Y' WHERE key = ?").run(K(2));
		expect(await listCommentUploads(db, "X")).toEqual([{ id: "id1", key: K(1) }]);
		const ids = ["X", "Y", ...Array.from({ length: 150 }, (_, i) => `none${i}`)];
		const rows = await listUploadsForComments(db, ids);
		expect(rows.map((r) => r.comment_id).sort()).toEqual(["X", "Y"]);
	});

	it("deleteUploadRows removes exactly those ids", async () => {
		await upload(1, "A");
		await upload(2, "A");
		await upload(3, "A");
		await deleteUploadRows(db, ["id1", "id3"]);
		const left = sqlite.prepare("SELECT id FROM uploads").all() as { id: string }[];
		expect(left.map((r) => r.id)).toEqual(["id2"]);
		await deleteUploadRows(db, []);
	});
});

describe("pending cap and failed upload expiration", () => {
	it("counts only unattached rows inside ATTACH_WINDOW_MS toward the cap", async () => {
		// 19 live rows + 1 row just outside ATTACH_WINDOW_MS (not yet swept)
		for (let i = 0; i < 19; i++) await upload(i + 1, "A", NOW);
		await upload(20, "A", NOW - ATTACH_WINDOW_MS - 1);
		const inserted = await insertUploadIfUnderCap(
			db,
			{
				id: "id21",
				key: K(21),
				user_id: "A",
				content_type: "image/png",
				bytes: 10,
				created_at: NOW,
			},
			20,
		);
		expect(inserted).toBe(true);
		const blocked = await insertUploadIfUnderCap(
			db,
			{
				id: "id22",
				key: K(22),
				user_id: "A",
				content_type: "image/png",
				bytes: 10,
				created_at: NOW,
			},
			20,
		);
		expect(blocked).toBe(false);
	});

	it("expireFailedUpload releases cap and attachability while delaying sweep by ~1 hour", async () => {
		await upload(1, "A", NOW);
		await expireFailedUpload(db, K(1), NOW);
		expect(await findOwnedAttachable(db, "A", [K(1)], null, NOW)).toEqual([]);
		expect(await listSweepable(db, NOW, 100)).toEqual([]);
		const sweepWindow = ORPHAN_TTL_MS - ATTACH_WINDOW_MS;
		expect((await listSweepable(db, NOW + sweepWindow, 100)).map((r) => r.key)).toEqual([K(1)]);
	});
});
