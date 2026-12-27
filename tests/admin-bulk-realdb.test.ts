/**
 * Bulk moderation at the edge of BULK_ACTION_LIMIT, through a D1 stub that
 * enforces D1's 100-bound-parameter cap. The helper used to bind one `?` per
 * id plus two status binds, so 99 ids was 101 parameters.
 */
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { comments } from "../src/routes/api.comments";
import { bustSettingsCache } from "../src/lib/settings";
import { ADMIN_ID, adminHarness } from "./helpers/admin-sqlite";
import { installMockCaches, uninstallMockCaches } from "./helpers/mock-caches";
import {
	adminBulkUpdateCommentStatus,
	adminLatestVerdictByComment,
	adminListComments,
	invalidateQueueCountsCache,
	peekCachedQueueCounts,
} from "../src/db/queries";
import { sanitizeQueueBackUrl } from "../src/routes/admin/moderation";
import { siteFeedCacheKey } from "../src/lib/tree-cache";

let cache: ReturnType<typeof installMockCaches>;
beforeEach(() => {
	cache = installMockCaches();
});
afterEach(() => uninstallMockCaches());

const seeded = (n: number, extraEnv: Record<string, unknown> = {}) => {
	const h = adminHarness(extraEnv);
	h.sqlite.exec(
		"INSERT INTO users (id, provider, provider_id, name, created_at) VALUES ('u1', 'anon', NULL, 'Ann', 1)",
	);
	h.sqlite.exec("INSERT INTO posts (slug, title, url, created_at) VALUES ('p', 'P', NULL, 1)");
	const ins = h.sqlite.prepare(
		`INSERT INTO comments (id, post_slug, parent_id, user_id, body_md, body_html, status, created_at, depth)
		 VALUES (?, 'p', NULL, 'u1', 'x', '<p>x</p>', 'approved', ?, 1)`,
	);
	const ids = Array.from({ length: n }, (_, i) => `c${String(i).padStart(4, "0")}`);
	for (const [i, id] of ids.entries()) ins.run(id, i + 1);
	const spamCount = () =>
		(h.sqlite.prepare("SELECT COUNT(*) AS n FROM comments WHERE status = 'spam'").get() as {
			n: number;
		}).n;
	const bulk = (body: unknown) =>
		h.request("/admin/api/comments/bulk", { method: "POST", body });
	return { h, ids, spamCount, bulk };
};

describe("POST /admin/api/comments/bulk — parameter cap", () => {
	for (const n of [99, 100]) {
		it(`spams ${n} ids in one request`, async () => {
			const { ids, spamCount, bulk } = seeded(n);
			const res = await bulk({ ids, action: "spam" });
			expect(res.status).toBe(200);
			expect(spamCount()).toBe(n);
		});
	}

	it("still refuses 101 ids with too_many and changes nothing", async () => {
		const { ids, spamCount, bulk } = seeded(101);
		const res = await bulk({ ids, action: "spam" });
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: "too_many" });
		expect(spamCount()).toBe(0);
	});
});

// D1 allows 50 queries per Worker invocation on the Free plan, and the old
// route ran three per id (comment read, audit insert, webhook endpoint load).
describe("POST /admin/api/comments/bulk — fixed query count", () => {
	const countedBulk = async (n: number) => {
		const s = seeded(n);
		// Both runs must start with a cold settings memo, or the second skips
		// the settings read and the counts differ for the wrong reason.
		await bustSettingsCache(s.h.env);
		const db = s.h.env.DB as unknown as { prepare: (sql: string) => unknown };
		const real = db.prepare.bind(db);
		let queries = 0;
		db.prepare = (sql: string) => {
			queries++;
			return real(sql);
		};
		const res = await s.bulk({ ids: s.ids, action: "spam" });
		expect(res.status).toBe(200);
		// Let the waitUntil'd webhook dispatch reach its endpoint load.
		await new Promise((r) => setTimeout(r, 0));
		return { ...s, res, queries };
	};

	it("runs the same number of D1 queries at 3 ids and at 100", async () => {
		const small = await countedBulk(3);
		const big = await countedBulk(100);
		expect(big.queries).toBe(small.queries);

		expect(await big.res.json()).toEqual({
			ok: true,
			status: "spam",
			touched: big.ids,
			unchanged: [],
			resolved_reports: [],
			undo_prev_status: "approved",
		});
		expect(big.spamCount()).toBe(100);
		const audits = big.h.sqlite
			.prepare("SELECT admin_id, action, target_kind, target_id, reason, meta FROM audit_log ORDER BY target_id")
			.all();
		expect(audits).toEqual(
			big.ids.map((id) => ({
				admin_id: ADMIN_ID,
				action: "bulk.spam",
				target_kind: "comment",
				target_id: id,
				reason: null,
				meta: JSON.stringify({
					batch_size: 100,
					new_status: "spam",
					prev_status: "approved",
				}),
			})),
		);
	});

	it("fires one webhook per comment from a single endpoint load", async () => {
		const { h, ids, bulk } = seeded(3);
		h.sqlite.exec(
			"INSERT INTO webhook_endpoints (id, url, created_at, updated_at) VALUES ('w1', 'https://hooks.example.com/x', 1, 1)",
		);
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () => new Response("ok", { status: 200 }));
		try {
			expect((await bulk({ ids, action: "spam" })).status).toBe(200);
			await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(3));
			const bodies = fetchSpy.mock.calls.map(([, init]) => {
				const { ts, ...rest } = JSON.parse(String(init?.body));
				expect(typeof ts).toBe("number");
				return rest;
			});
			expect(bodies).toEqual(
				ids.map((id) => ({ event: "comment.spam", comment_id: id, post_slug: "p", user_id: "u1" })),
			);
		} finally {
			fetchSpy.mockRestore();
		}
	});

	it("rolls back the status change when the audit insert fails", async () => {
		const { h, ids, spamCount, bulk } = seeded(3);
		h.sqlite.exec(
			"CREATE TRIGGER boom BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'boom'); END",
		);
		const spy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			expect((await bulk({ ids, action: "spam" })).status).toBe(500);
		} finally {
			spy.mockRestore();
		}
		expect(spamCount()).toBe(0);
	});
});

// The bulk path once left deleted_by NULL, so the tree read a bulk-deleted
// spam parent as an author delete and returned its real author.
describe("POST /admin/api/comments/bulk — delete keeps a hidden parent masked", () => {
	it("bulk-deleting a spam parent with an approved reply leaves an anonymous placeholder", async () => {
		const { h, bulk } = seeded(0);
		h.sqlite.exec(
			"INSERT INTO users (id, provider, provider_id, name, created_at) VALUES ('u2', 'github', '9', 'Hidden Author', 1)",
		);
		h.sqlite.exec(
			`INSERT INTO comments (id, post_slug, parent_id, user_id, body_md, body_html, status, created_at, depth)
			 VALUES ('root', 'p', NULL, 'u2', 'x', '<p>x</p>', 'spam', 1, 1),
			        ('kid', 'p', 'root', 'u1', 'y', '<p>y</p>', 'approved', 2, 2)`,
		);
		expect((await bulk({ ids: ["root"], action: "delete" })).status).toBe(200);

		const app = new Hono().route("/", comments);
		const res = await app.request("/?slug=p", {}, h.env as unknown as Record<string, unknown>);
		expect(res.status).toBe(200);
		const page = (await res.json()) as { threads: Record<string, unknown>[] };
		expect(page.threads[0]).toMatchObject({
			id: "root",
			status: "deleted",
			deleted_by: "moderator",
			author: { id: "", name: "[deleted]" },
		});
		expect(JSON.stringify(page)).not.toContain("Hidden Author");
	});

	it("skips no-op status changes and never clobbers author-deleted comments", async () => {
		const { h, bulk } = seeded(0);
		h.sqlite.exec(
			`INSERT INTO comments (id, post_slug, parent_id, user_id, body_md, body_html, status, deleted_by, deleted_at, created_at, depth)
			 VALUES ('auth-del', 'p', NULL, 'u1', '', '', 'deleted', 'author', 123, 1, 1),
			        ('already-spam', 'p', NULL, 'u1', 'x', '<p>x</p>', 'spam', NULL, NULL, 2, 1),
			        ('live', 'p', NULL, 'u1', 'x', '<p>x</p>', 'pending', NULL, NULL, 3, 1)`,
		);
		const delRes = await bulk({ ids: ["auth-del", "live"], action: "delete" });
		expect(delRes.status).toBe(200);
		expect(await delRes.json()).toEqual({
			ok: true,
			status: "deleted",
			touched: ["live"],
			unchanged: ["auth-del"],
			resolved_reports: [],
		});
		expect(
			h.sqlite.prepare("SELECT deleted_by, deleted_at FROM comments WHERE id = 'auth-del'").get(),
		).toEqual({ deleted_by: "author", deleted_at: 123 });
		expect(
			h.sqlite.prepare("SELECT deleted_by FROM comments WHERE id = 'live'").get(),
		).toEqual({ deleted_by: "moderator" });

		// Bulk spam skips both the already-spam row and the author-deleted row.
		const spamRes = await bulk({ ids: ["already-spam", "auth-del"], action: "spam" });
		const spamBody = (await spamRes.json()) as {
			ok: boolean;
			status: string;
			touched: string[];
			unchanged: string[];
			resolved_reports: string[];
		};
		expect({ ...spamBody, unchanged: spamBody.unchanged.sort() }).toEqual({
			ok: true,
			status: "spam",
			touched: [],
			unchanged: ["already-spam", "auth-del"],
			resolved_reports: [],
		});
		// Only 1 audit row (for 'live'), never for 'auth-del' or no-op 'already-spam'.
		expect(
			h.sqlite.prepare("SELECT target_id, action FROM audit_log ORDER BY rowid").all(),
		).toEqual([{ target_id: "live", action: "bulk.delete" }]);

		// Bulk restore must never revive an author-deleted comment in a mixed selection.
		const restoreRes = await bulk({ ids: ["auth-del", "live"], action: "restore" });
		expect(restoreRes.status).toBe(200);
		expect(await restoreRes.json()).toEqual({
			ok: true,
			status: "approved",
			touched: ["live"],
			unchanged: ["auth-del"],
			resolved_reports: [],
		});
		expect(
			h.sqlite.prepare("SELECT status, deleted_by FROM comments WHERE id = 'auth-del'").get(),
		).toEqual({ status: "deleted", deleted_by: "author" });
	});

	it("bulk restore revives legacy tombstones with deleted_by IS NULL while skipping author deletions", async () => {
		const { h, bulk } = seeded(0);
		h.sqlite.exec(
			`INSERT INTO comments (id, post_slug, parent_id, user_id, body_md, body_html, status, deleted_by, created_at, depth)
			 VALUES ('legacy-del', 'p', NULL, 'u1', 'old', '<p>old</p>', 'deleted', NULL, 1, 1),
			        ('auth-del', 'p', NULL, 'u1', '', '', 'deleted', 'author', 2, 1)`,
		);
		const res = await bulk({ ids: ["legacy-del", "auth-del"], action: "restore" });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			ok: true,
			status: "approved",
			touched: ["legacy-del"],
			unchanged: ["auth-del"],
			resolved_reports: [],
		});
		expect(
			h.sqlite.prepare("SELECT status, deleted_by FROM comments WHERE id = 'legacy-del'").get(),
		).toEqual({ status: "approved", deleted_by: null });
		expect(
			h.sqlite.prepare("SELECT status, deleted_by FROM comments WHERE id = 'auth-del'").get(),
		).toEqual({ status: "deleted", deleted_by: "author" });
	});

	it("approve_and_dismiss approves only pending comments and leaves spam/deleted rows untouched", async () => {
		const { h, bulk } = seeded(0);
		h.sqlite.exec(
			`INSERT INTO comments (id, post_slug, parent_id, user_id, body_md, body_html, status, deleted_by, created_at, depth)
			 VALUES ('rep-app', 'p', NULL, 'u1', 'ok', '<p>ok</p>', 'approved', NULL, 1, 1),
			        ('rep-pen', 'p', NULL, 'u1', 'ok', '<p>ok</p>', 'pending', NULL, 2, 1),
			        ('auth-del', 'p', NULL, 'u1', '', '', 'deleted', 'author', 3, 1),
			        ('mod-del', 'p', NULL, 'u1', '', '', 'deleted', 'moderator', 4, 1),
			        ('spam-row', 'p', NULL, 'u1', 'buy', '<p>buy</p>', 'spam', NULL, 5, 1)`,
		);
		h.sqlite.exec(
			`INSERT INTO reports (id, comment_id, reporter_ip_hash, reason, status, created_at)
			 VALUES ('r1', 'rep-app', 'h1', 'rude', 'open', 1),
			        ('r2', 'rep-pen', 'h2', 'spam', 'open', 2),
			        ('r3', 'auth-del', 'h3', 'old', 'open', 3),
			        ('r4', 'mod-del', 'h4', 'old', 'open', 4),
			        ('r5', 'spam-row', 'h5', 'spam', 'open', 5)`,
		);
		const res = await bulk({
			ids: ["rep-app", "rep-pen", "auth-del", "mod-del", "spam-row"],
			action: "approve_and_dismiss",
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			ok: boolean;
			status: string;
			touched: string[];
			unchanged: string[];
			resolved_reports: string[];
		};
		expect(body.ok).toBe(true);
		expect(body.status).toBe("approved");
		expect(body.touched.sort()).toEqual(["rep-app", "rep-pen"]);
		expect(body.resolved_reports.sort()).toEqual(["rep-app", "rep-pen"]);
		expect(body.unchanged.sort()).toEqual(["auth-del", "mod-del", "spam-row"]);
		// rep-pen flipped to approved; spam/deleted rows stayed untouched.
		expect(h.sqlite.prepare("SELECT status, deleted_by FROM comments WHERE id = 'rep-pen'").get()).toEqual({
			status: "approved",
			deleted_by: null,
		});
		expect(h.sqlite.prepare("SELECT status, deleted_by FROM comments WHERE id = 'auth-del'").get()).toEqual({
			status: "deleted",
			deleted_by: "author",
		});
		expect(h.sqlite.prepare("SELECT status, deleted_by FROM comments WHERE id = 'mod-del'").get()).toEqual({
			status: "deleted",
			deleted_by: "moderator",
		});
		expect(h.sqlite.prepare("SELECT status FROM comments WHERE id = 'spam-row'").get()).toEqual({
			status: "spam",
		});
		expect(
			h.sqlite
				.prepare("SELECT comment_id FROM reports WHERE status = 'open' ORDER BY comment_id")
				.all(),
		).toEqual([
			{ comment_id: "auth-del" },
			{ comment_id: "mod-del" },
			{ comment_id: "spam-row" },
		]);
		const audits = h.sqlite
			.prepare("SELECT target_id, action FROM audit_log ORDER BY action, target_id")
			.all();
		expect(audits).toEqual([
			{ target_id: "rep-pen", action: "bulk.approve" },
			{ target_id: "rep-app", action: "report.resolve" },
			{ target_id: "rep-pen", action: "report.resolve" },
		]);
	});

	it("approve_and_dismiss derives changed and audits from rows updated inside the batch", async () => {
		const { h } = seeded(0);
		h.sqlite.exec(
			`INSERT INTO comments (id, post_slug, parent_id, user_id, body_md, body_html, status, deleted_by, created_at, depth)
			 VALUES ('pen-mod', 'p', NULL, 'u1', 'a', '<p>a</p>', 'pending', NULL, 1, 1),
			        ('pen-auth', 'p', NULL, 'u1', 'b', '<p>b</p>', 'pending', NULL, 2, 1)`,
		);
		h.sqlite.exec(
			`INSERT INTO reports (id, comment_id, reporter_ip_hash, reason, status, created_at)
			 VALUES ('r1', 'pen-mod', 'h1', 'spam', 'open', 1),
			        ('r2', 'pen-auth', 'h2', 'spam', 'open', 2)`,
		);
		const origBatch = h.env.DB.batch.bind(h.env.DB);
		h.env.DB.batch = (stmts) => {
			h.sqlite.exec(
				`UPDATE comments SET status = 'deleted', deleted_by = 'moderator' WHERE id = 'pen-mod';
				 UPDATE comments SET status = 'deleted', deleted_by = 'author' WHERE id = 'pen-auth';`,
			);
			return origBatch(stmts);
		};
		const { adminBulkApproveAndDismiss } = await import("../src/db/queries");
		const res = await adminBulkApproveAndDismiss(h.env.DB, ["pen-mod", "pen-auth"], {
			adminId: "01HADMIN000000000000000000",
		});
		expect(res.changed).toEqual([]);
		expect(res.resolvedReports).toEqual([]);
		expect(res.unchanged.sort()).toEqual(["pen-auth", "pen-mod"]);
		expect(h.sqlite.prepare("SELECT id, status FROM comments ORDER BY id").all()).toEqual([
			{ id: "pen-auth", status: "deleted" },
			{ id: "pen-mod", status: "deleted" },
		]);
		expect(h.sqlite.prepare("SELECT COUNT(*) AS n FROM reports WHERE status = 'open'").get()).toEqual({
			n: 2,
		});
		expect(h.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log").get()).toEqual({ n: 0 });
	});
});

describe("POST /admin/api/comments/bulk — site-feed busts", () => {
	it("drops each site-feed key exactly once across comments on 3 posts", async () => {
		const origins = ["https://blog.example", "https://other.example"];
		const { h, bulk } = seeded(0, { ALLOWED_ORIGINS: origins.join(",") });
		const ins = h.sqlite.prepare(
			`INSERT INTO comments (id, post_slug, parent_id, user_id, body_md, body_html, status, created_at, depth)
			 VALUES (?, ?, NULL, 'u1', 'x', '<p>x</p>', 'approved', 1, 1)`,
		);
		const ids: string[] = [];
		for (const slug of ["a", "b", "c"]) {
			h.sqlite.exec(
				`INSERT INTO posts (slug, title, url, created_at) VALUES ('${slug}', 'T', NULL, 1)`,
			);
			for (const n of [1, 2]) {
				ins.run(`${slug}${n}`, slug);
				ids.push(`${slug}${n}`);
			}
		}
		const deletes = new Map<string, number>();
		const real = cache.delete.bind(cache);
		cache.delete = async (req) => {
			const u = typeof req === "string" ? req : req.url;
			deletes.set(u, (deletes.get(u) ?? 0) + 1);
			return real(req);
		};
		expect((await bulk({ ids, action: "spam" })).status).toBe(200);
		const keys = (["atom", "json"] as const).flatMap((f) =>
			["", ...origins].map((s) => siteFeedCacheKey("http://localhost/", f, s).url),
		);
		expect(keys).toHaveLength(6);
		for (const k of keys) expect(deletes.get(k)).toBe(1);
	});
});

describe("PR 2a queue triage helpers & conditional bulk undo", () => {
	it("persists bulk reason, emits undo_prev_status, and enforces expected_status on requeue undo", async () => {
		const { h, bulk } = seeded(0);
		h.sqlite.exec(
			`INSERT INTO comments (id, post_slug, parent_id, user_id, body_md, body_html, status, created_at, depth)
			 VALUES ('c1', 'p', NULL, 'u1', 'a', '<p>a</p>', 'pending', 1, 1),
			        ('c2', 'p', NULL, 'u1', 'b', '<p>b</p>', 'pending', 2, 1)`,
		);
		const res = await bulk({ ids: ["c1", "c2"], action: "approve", reason: "Looks good" });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			ok: true,
			status: "approved",
			touched: ["c1", "c2"],
			unchanged: [],
			resolved_reports: [],
			undo_prev_status: "pending",
		});
		const reasons = h.sqlite
			.prepare("SELECT reason FROM audit_log WHERE action = 'bulk.approve' ORDER BY target_id")
			.all();
		expect(reasons).toEqual([{ reason: "Looks good" }, { reason: "Looks good" }]);

		// Simulate another mod moving c2 to spam before undo fires.
		h.sqlite.exec("UPDATE comments SET status = 'spam' WHERE id = 'c2'");
		const undoRes = await bulk({
			ids: ["c1", "c2"],
			action: "requeue",
			expected_status: "approved",
		});
		expect(undoRes.status).toBe(200);
		expect(await undoRes.json()).toEqual({
			ok: true,
			status: "pending",
			touched: ["c1"],
			unchanged: ["c2"],
			resolved_reports: [],
		});
		expect(
			h.sqlite.prepare("SELECT id, status FROM comments ORDER BY id").all(),
		).toEqual([
			{ id: "c1", status: "pending" },
			{ id: "c2", status: "spam" },
		]);
	});

	it("returns latest spam verdict per comment deterministically", async () => {
		const { h } = seeded(0);
		h.sqlite.exec(
			`INSERT INTO comments (id, post_slug, parent_id, user_id, body_md, body_html, status, created_at, depth)
			 VALUES ('c1', 'p', NULL, 'u1', 'a', '<p>a</p>', 'pending', 1, 1);
			 INSERT INTO spam_verdicts (id, comment_id, source, verdict, score, raw, created_at)
			 VALUES ('v1', 'c1', 'heuristic', 'ham', 0.1, NULL, 100),
			        ('v2', 'c1', 'ai', 'spam', 0.92, NULL, 200);`,
		);
		const map = await adminLatestVerdictByComment(h.env.DB, ["c1", "missing"]);
		expect(map.size).toBe(1);
		expect(map.get("c1")).toEqual({ source: "ai", verdict: "spam", score: 0.92 });
	});

	it("sorts queue by old (flipped cursor) and reported (open report count desc)", async () => {
		const { h } = seeded(0);
		h.sqlite.exec(
			`INSERT INTO comments (id, post_slug, parent_id, user_id, body_md, body_html, status, created_at, depth)
			 VALUES ('c1', 'p', NULL, 'u1', 'a', '<p>a</p>', 'pending', 100, 1),
			        ('c2', 'p', NULL, 'u1', 'b', '<p>b</p>', 'pending', 200, 1),
			        ('c3', 'p', NULL, 'u1', 'c', '<p>c</p>', 'approved', 300, 1);
			 INSERT INTO reports (id, comment_id, reporter_user_id, reporter_ip_hash, reason, status, created_at)
			 VALUES ('r1', 'c1', NULL, 'ip1', 'bad', 'open', 1),
			        ('r2', 'c1', NULL, 'ip2', 'bad', 'open', 2),
			        ('r3', 'c3', NULL, 'ip3', 'bad', 'open', 3);`,
		);
		const oldPage1 = await adminListComments(h.env.DB, { status: "pending", sort: "old" }, 10, null, null);
		expect(oldPage1.map((r) => r.id)).toEqual(["c1", "c2"]);
		const oldPage2 = await adminListComments(h.env.DB, { status: "pending", sort: "old" }, 10, 100, "c1");
		expect(oldPage2.map((r) => r.id)).toEqual(["c2"]);

		const repSorted = await adminListComments(
			h.env.DB,
			{ status: "all", reported: true, sort: "reported" },
			10,
			null,
			null,
		);
		expect(repSorted.map((r) => r.id)).toEqual(["c1", "c3"]);
	});

	it("caches resolved queue counts per D1 binding and invalidates cleanly", async () => {
		const { h } = seeded(0);
		h.sqlite.exec(
			`INSERT INTO comments (id, post_slug, parent_id, user_id, body_md, body_html, status, created_at, depth)
			 VALUES ('c1', 'p', NULL, 'u1', 'a', '<p>a</p>', 'pending', 1, 1)`,
		);
		expect(await peekCachedQueueCounts(h.env.DB)).toEqual({ pending: 1, reported: 0 });
		h.sqlite.exec(
			`INSERT INTO comments (id, post_slug, parent_id, user_id, body_md, body_html, status, created_at, depth)
			 VALUES ('c2', 'p', NULL, 'u1', 'b', '<p>b</p>', 'pending', 2, 1)`,
		);
		// Cached value returned before invalidation.
		expect(await peekCachedQueueCounts(h.env.DB)).toEqual({ pending: 1, reported: 0 });
		invalidateQueueCountsCache(h.env.DB);
		expect(await peekCachedQueueCounts(h.env.DB)).toEqual({ pending: 2, reported: 0 });
	});

	it("sanitizes back URLs strictly to allowlisted /admin/queue params", () => {
		expect(sanitizeQueueBackUrl("/admin/queue?status=spam&q=hi&evil=1")).toBe(
			"/admin/queue?status=spam&q=hi",
		);
		expect(sanitizeQueueBackUrl("https://evil.com/admin/queue?status=spam")).toBe(
			"/admin/queue",
		);
		expect(sanitizeQueueBackUrl("//evil.com/admin/queue")).toBe("/admin/queue");
		expect(sanitizeQueueBackUrl("/admin/users?q=x")).toBe("/admin/queue");
		expect(sanitizeQueueBackUrl("/admin/queue?before=123|c1&sort=old")).toBe(
			"/admin/queue?before=123%7Cc1&sort=old",
		);
		expect(sanitizeQueueBackUrl(undefined)).toBe("/admin/queue");
	});

	it("rejects expected_status on approve_and_dismiss with 400", async () => {
		const { h, bulk } = seeded(0);
		h.sqlite.exec(
			`INSERT INTO comments (id, post_slug, parent_id, user_id, body_md, body_html, status, created_at, depth)
			 VALUES ('c1', 'p', NULL, 'u1', 'a', '<p>a</p>', 'pending', 1, 1)`,
		);
		const res = await bulk({
			ids: ["c1"],
			action: "approve_and_dismiss",
			expected_status: "pending",
		});
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: "expected_status_not_supported" });
	});

	it("does not report or audit rows raced between SELECT and UPDATE batch", async () => {
		const { h } = seeded(0);
		h.sqlite.exec(
			`INSERT INTO comments (id, post_slug, parent_id, user_id, body_md, body_html, status, created_at, depth)
			 VALUES ('c1', 'p', NULL, 'u1', 'a', '<p>a</p>', 'pending', 1, 1),
			        ('c2', 'p', NULL, 'u1', 'b', '<p>b</p>', 'pending', 2, 1)`,
		);
		// Wrap db.batch so another moderator flips c2 to spam right after SELECT.
		const origBatch = h.env.DB.batch.bind(h.env.DB);
		const racingDb = Object.create(h.env.DB) as D1Database;
		racingDb.batch = async (stmts) => {
			h.sqlite.exec("UPDATE comments SET status = 'spam' WHERE id = 'c2'");
			return origBatch(stmts);
		};
		const res = await adminBulkUpdateCommentStatus(
			racingDb,
			["c1", "c2"],
			"approved",
			{ adminId: ADMIN_ID, action: "bulk.approve", allowReviveAuthorDeleted: false },
		);
		expect(res.changed.map((r) => r.id)).toEqual(["c1"]);
		expect(res.unchanged).toEqual(["c2"]);
		const audits = h.sqlite
			.prepare("SELECT target_id FROM audit_log WHERE action = 'bulk.approve'")
			.all();
		expect(audits).toEqual([{ target_id: "c1" }]);
		// c2's concurrent spam status must NOT be overwritten.
		expect(
			h.sqlite.prepare("SELECT id, status FROM comments ORDER BY id").all(),
		).toEqual([
			{ id: "c1", status: "approved" },
			{ id: "c2", status: "spam" },
		]);
	});

	it("drives sort=reported from open reports index without scanning comments", () => {
		const { h } = seeded(0);
		const plan = h.sqlite
			.prepare(
				`EXPLAIN QUERY PLAN
				 SELECT c.id
				   FROM comments c
				   JOIN (
				     SELECT comment_id, COUNT(*) AS open_report_count
				       FROM reports
				      WHERE status = 'open'
				      GROUP BY comment_id
				   ) rr ON rr.comment_id = c.id
				  ORDER BY rr.open_report_count DESC, c.created_at DESC, c.id DESC
				  LIMIT 51`,
			)
			.all() as { detail: string }[];
		const details = plan.map((p) => p.detail).join(" | ");
		expect(details).toContain("reports");
		expect(details).not.toMatch(/SCAN (c|comments)\b/);
	});

	it("preserves the current queue cursor in comment detail back links without leaking it to tabs", async () => {
		const { h } = seeded(0);
		h.sqlite.exec(
			`INSERT INTO comments (id, post_slug, parent_id, user_id, body_md, body_html, status, created_at, depth)
			 VALUES ('co', 'p', NULL, 'u1', 'hi', '<p>hi</p>', 'approved', 5, 1)`,
		);
		const res = await h.request("/admin/queue?status=all&sort=old&before=old%3A1%7Cid");
		expect(res.status).toBe(200);
		const html = await res.text();
		const detailMatch = html.match(/href="(\/admin\/comments\/co[^"]*)"/);
		expect(detailMatch).not.toBeNull();
		const back = new URL(detailMatch![1]!, "https://example.test").searchParams.get("back");
		expect(back).toBe("/admin/queue?status=all&sort=old&before=old%3A1%7Cid");
		// Status tab links must not carry the page cursor.
		const tabHrefs = [...html.matchAll(/class="tab[^"]*"[^>]*href="([^"]*)"/g)].map(
			(m) => m[1] ?? "",
		);
		for (const href of tabHrefs) expect(href).not.toContain("before=");
	});
});
