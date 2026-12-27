/**
 * PR 2b real-SQLite route & query tests:
 *   - Settings per-key reset (`reset_keys`)
 *   - Posts bounded comment counts, host filter, bulk open/close
 *   - Users bounded comment counts & detail status breakdown
 *   - Subscriptions stale-pending prune
 *   - Operator test-email diagnostic
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	adminBoundedCommentCountsByPosts,
	adminBoundedCommentCountsByUsers,
	adminGetUserDetail,
	adminPruneUnconfirmedSubscriptions,
	MAX_BULK_POST_SLUGS,
	MAX_PRUNE_UNCONFIRMED_SUBS,
	upsertSubscription,
} from "../src/db/queries";
import { adminHarness, MOD_SID } from "./helpers/admin-sqlite";

describe("PR 2b — Settings per-key reset", () => {
	it("resets a single override standalone, rejects invalid/overlapping keys, and audits", async () => {
		const h = adminHarness({ COMMENTS_PER_PAGE: "20" });
		h.sqlite.exec(
			`INSERT INTO settings (key, value, updated_at) VALUES
			 ('comments_enabled', 'false', 1),
			 ('comments_per_page', '50', 1)`,
		);

		const badKey = await h.request("/admin/settings", {
			method: "POST",
			body: { reset_keys: ["not_a_real_key"] },
		});
		expect(badKey.status).toBe(400);
		expect(await badKey.json()).toEqual({ error: "invalid_reset_keys" });

		const overlap = await h.request("/admin/settings", {
			method: "POST",
			body: {
				numbers: { comments_per_page: 30 },
				reset_keys: ["comments_per_page"],
			},
		});
		expect(overlap.status).toBe(400);
		expect(await overlap.json()).toEqual({ error: "reset_write_overlap" });

		const okRes = await h.request("/admin/settings", {
			method: "POST",
			body: { reset_keys: ["comments_per_page"] },
		});
		expect(okRes.status).toBe(200);
		const payload = (await okRes.json()) as {
			ok: boolean;
			reset_keys: string[];
			resolved: { numbers: Record<string, number> };
		};
		expect(payload.ok).toBe(true);
		expect(payload.reset_keys).toEqual(["comments_per_page"]);
		expect(payload.resolved.numbers.comments_per_page).toBe(20);

		const remaining = h.sqlite
			.prepare("SELECT key, value FROM settings ORDER BY key")
			.all();
		expect(remaining).toEqual([{ key: "comments_enabled", value: "false" }]);

		const audit = h.sqlite
			.prepare("SELECT action, meta FROM audit_log WHERE action = 'settings.update'")
			.get() as { action: string; meta: string } | undefined;
		expect(audit).toBeDefined();
		expect(JSON.parse(audit!.meta)).toEqual({ reset_keys: ["comments_per_page"] });
	});
});

describe("PR 2b — Posts bounded counts, host filter, and bulk open/close", () => {
	it("caps per-post comment counts at 100 and uses comments_post_idx", async () => {
		const h = adminHarness();
		h.sqlite.exec(
			`INSERT INTO users (id, provider, provider_id, name, created_at) VALUES ('u1', 'anon', NULL, 'Ann', 1);
			 INSERT INTO posts (slug, title, url, created_at) VALUES
			   ('busy', 'Busy', 'https://a.example/busy', 10),
			   ('quiet', 'Quiet', 'https://b.example/quiet', 20),
			   ('empty', 'Empty', 'https://a.example/empty', 30);`,
		);
		const ins = h.sqlite.prepare(
			`INSERT INTO comments (id, post_slug, parent_id, user_id, body_md, body_html, status, created_at, depth)
			 VALUES (?, ?, NULL, 'u1', 'x', '<p>x</p>', 'approved', ?, 1)`,
		);
		for (let i = 0; i < 105; i++) ins.run(`cb${i}`, "busy", i + 1);
		ins.run("cq1", "quiet", 1);

		const counts = await adminBoundedCommentCountsByPosts(h.env.DB, [
			"busy",
			"quiet",
			"empty",
			...Array.from({ length: 48 }, (_, i) => `extra-${i}`),
		]);
		expect(counts.get("busy")).toBe(100);
		expect(counts.get("quiet")).toBe(1);
		expect(counts.get("empty") ?? 0).toBe(0);
		expect(counts.size).toBe(51);

		const plan = h.sqlite
			.prepare(
				`EXPLAIN QUERY PLAN
				 SELECT t.value AS slug,
				        (SELECT COUNT(*) FROM (SELECT 1 FROM comments WHERE post_slug = t.value LIMIT 100)) AS n
				   FROM json_each('["busy"]') t`,
			)
			.all() as { detail: string }[];
		expect(plan.map((p) => p.detail).join(" | ")).toMatch(
			/USING COVERING INDEX comments_post_/,
		);
	});

	it("bulk-closes/opens up to 25 posts, rejects 26, allows mod, and filters by host", async () => {
		const h = adminHarness();
		const insPost = h.sqlite.prepare(
			"INSERT INTO posts (slug, title, url, created_at, closed) VALUES (?, ?, ?, ?, 0)",
		);
		for (let i = 0; i < 26; i++) {
			insPost.run(`p${i}`, `Post ${i}`, `https://a.example/p${i}`, i + 1);
		}
		insPost.run("other", "Other", "https://b.example/other", 100);

		const tooMany = await h.request("/admin/api/posts/bulk-close", {
			method: "POST",
			body: { slugs: Array.from({ length: MAX_BULK_POST_SLUGS + 1 }, (_, i) => `p${i}`), closed: true },
		});
		expect(tooMany.status).toBe(400);
		expect(await tooMany.json()).toEqual({ error: "too_many" });

		const closeRes = await h.request("/admin/api/posts/bulk-close", {
			method: "POST",
			sid: MOD_SID,
			body: { slugs: ["p0", "p1", "missing"], closed: true },
		});
		expect(closeRes.status).toBe(200);
		expect(await closeRes.json()).toEqual({
			ok: true,
			closed: true,
			touched: ["p0", "p1"],
			unchanged: ["missing"],
			already_in_state: [],
		});

		// Second close on p0 should classify p0 as already_in_state (distinguished from missing).
		const reClose = await h.request("/admin/api/posts/bulk-close", {
			method: "POST",
			sid: MOD_SID,
			body: { slugs: ["p0", "missing"], closed: true },
		});
		expect(reClose.status).toBe(200);
		expect(await reClose.json()).toEqual({
			ok: true,
			closed: true,
			touched: [],
			unchanged: ["p0", "missing"],
			already_in_state: ["p0"],
		});

		const audits = h.sqlite
			.prepare("SELECT action, target_id FROM audit_log WHERE action = 'post.bulk_close' ORDER BY target_id")
			.all();
		expect(audits).toEqual([
			{ action: "post.bulk_close", target_id: "p0" },
			{ action: "post.bulk_close", target_id: "p1" },
		]);

		const hostPage = await h.request("/admin/posts?host=b.example");
		expect(hostPage.status).toBe(200);
		const html = await hostPage.text();
		expect(html).toContain("<code>other</code>");
		expect(html).not.toContain("<code>p0</code>");
	});
});

describe("PR 2b — Users bounded counts and detail breakdown", () => {
	it("caps list counts at 100 using an index and returns full breakdown on detail", async () => {
		const h = adminHarness();
		h.sqlite.exec(
			`INSERT INTO users (id, provider, provider_id, name, created_at) VALUES
			   ('u_busy', 'github', 'g1', 'Busy User', 10),
			   ('u_mix', 'github', 'g2', 'Mix User', 20);
			 INSERT INTO posts (slug, title, url, created_at) VALUES ('p1', 'P1', NULL, 1);`,
		);
		const ins = h.sqlite.prepare(
			`INSERT INTO comments (id, post_slug, parent_id, user_id, body_md, body_html, status, created_at, depth)
			 VALUES (?, 'p1', NULL, ?, 'x', '<p>x</p>', ?, ?, 1)`,
		);
		for (let i = 0; i < 105; i++) ins.run(`ub${i}`, "u_busy", "approved", i + 1);
		ins.run("um1", "u_mix", "approved", 1);
		ins.run("um2", "u_mix", "pending", 2);
		ins.run("um3", "u_mix", "spam", 3);
		ins.run("um4", "u_mix", "deleted", 4);

		const counts = await adminBoundedCommentCountsByUsers(h.env.DB, ["u_busy", "u_mix"]);
		expect(counts.get("u_busy")).toBe(100);
		expect(counts.get("u_mix")).toBe(4);

		const detail = await adminGetUserDetail(h.env.DB, "u_mix", 50, null, null);
		expect(detail?.comment_counts).toEqual({
			approved: 1,
			pending: 1,
			spam: 1,
			deleted: 1,
			total: 4,
		});

		const listHtml = await (await h.request("/admin/users")).text();
		expect(listHtml).toContain("99+");
		const detailHtml = await (await h.request("/admin/users/u_mix")).text();
		expect(detailHtml).toContain("Comments (4):");
		expect(detailHtml).toContain("/admin/queue?status=pending&user_id=u_mix");
	});
});

describe("PR 2b — Subscriptions stale-pending prune", () => {
	it("prunes only >7d unconfirmed active subscriptions, handles notifications FK, and audits", async () => {
		const h = adminHarness();
		const now = Date.now();
		const oldTs = now - 10 * 86_400_000;
		const freshTs = now - 2 * 86_400_000;
		h.sqlite.exec(
			`INSERT INTO posts (slug, title, url, created_at) VALUES ('p1', 'P1', NULL, 1);
			 INSERT INTO comments (id, post_slug, parent_id, user_id, body_md, body_html, status, created_at, depth)
			   VALUES ('c_n', 'p1', NULL, '${"01HADMIN0000000000000000AB"}', 'hi', '<p>hi</p>', 'approved', 1, 1);
			 INSERT INTO subscriptions (id, post_slug, email, token, created_at, confirmed_at, unsubscribed_at) VALUES
			   ('s_stale', 'p1', 'stale@example.com', 't1', ${oldTs}, NULL, NULL),
			   ('s_resent', 'p1', 'resent@example.com', 't5', ${oldTs}, NULL, NULL),
			   ('s_fresh', 'p1', 'fresh@example.com', 't2', ${freshTs}, NULL, NULL),
			   ('s_conf', 'p1', 'conf@example.com', 't3', ${oldTs}, ${oldTs}, NULL),
			   ('s_unsub', 'p1', 'unsub@example.com', 't4', ${oldTs}, NULL, ${oldTs});
			 INSERT INTO audit_log (id, admin_id, action, target_kind, target_id, reason, meta, created_at)
			   VALUES ('a_resend', '${"01HADMIN0000000000000000AB"}', 'sub.resend', 'subscription', 's_resent', NULL, '{}', ${freshTs});
			 INSERT INTO notifications (id, subscription_id, comment_id, created_at)
			   VALUES ('n1', 's_stale', 'c_n', ${oldTs});`,
		);

		const modDenied = await h.request("/admin/api/subscriptions/prune-unconfirmed", {
			method: "POST",
			sid: MOD_SID,
			body: {},
		});
		expect(modDenied.status).toBe(403);

		const res = await h.request("/admin/api/subscriptions/prune-unconfirmed", {
			method: "POST",
			body: {},
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, deleted: 1, has_more: false });

		const remaining = h.sqlite
			.prepare("SELECT id FROM subscriptions ORDER BY id")
			.all();
		expect(remaining).toEqual([
			{ id: "s_conf" },
			{ id: "s_fresh" },
			{ id: "s_resent" },
			{ id: "s_unsub" },
		]);
		const audit = h.sqlite
			.prepare("SELECT action, meta FROM audit_log WHERE action = 'sub.prune_unconfirmed'")
			.get() as { action: string; meta: string } | undefined;
		expect(audit).toBeDefined();
		expect(JSON.parse(audit!.meta)).toEqual({ deleted: 1, older_than_days: 7 });
		expect(MAX_PRUNE_UNCONFIRMED_SUBS).toBe(500);
	});

	it("does not prune a pending subscription whose confirm token was just refreshed publicly", async () => {
		const h = adminHarness();
		const now = Date.now();
		const oldTs = now - 10 * 86_400_000;
		h.sqlite.exec(
			`INSERT INTO posts (slug, title, url, created_at) VALUES ('p1', 'P1', NULL, 1);
			 INSERT INTO subscriptions (id, post_slug, email, token, created_at, confirmed_at, unsubscribed_at)
			   VALUES ('s_refresh', 'p1', 'refresh@example.com', 't1', ${oldTs}, NULL, NULL);`,
		);
		const fresh = await upsertSubscription(
			h.env.DB,
			"p1",
			"refresh@example.com",
			"a".repeat(64),
			"c".repeat(64),
			false,
		);
		expect(fresh.confirm_token).toBe("c".repeat(64));
		expect(await adminPruneUnconfirmedSubscriptions(h.env.DB, now - 7 * 86_400_000)).toBe(0);
		expect(
			h.sqlite.prepare("SELECT COUNT(*) AS n FROM subscriptions WHERE id = 's_refresh'").get(),
		).toEqual({ n: 1 });
	});
});

describe("PR 2b — Operator test email diagnostic", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("enforces admin-only, config & email checks, ignores caller recipient, sanitizes failures, and audits without PII", async () => {
		const hUnconf = adminHarness();
		const modDenied = await hUnconf.request("/admin/api/ops/test-email", {
			method: "POST",
			sid: MOD_SID,
			body: {},
		});
		expect(modDenied.status).toBe(403);
		expect(
			(await hUnconf.request("/admin/api/ops/test-email", { method: "POST", body: {} })).status,
		).toBe(503);

		const h = adminHarness({
			EMAIL_PROVIDER: "resend",
			RESEND_API_KEY: "re_test_key",
			EMAIL_FROM: "Garrul <no-reply@example.com>",
		});
		h.sqlite.exec("UPDATE users SET email = 'admin@example.com' WHERE role = 'admin'");
		const sentBodies: Array<Record<string, unknown>> = [];
		const origFetch = globalThis.fetch;
		globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
			const parsedUrl = new URL(
				typeof url === "string" ? url : url instanceof URL ? url.href : url.url,
			);
			if (parsedUrl.hostname === "api.resend.com") {
				sentBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
				if (sentBodies.length === 1) {
					return new Response(JSON.stringify({ id: "mail_1" }), { status: 200 });
				}
				return new Response(
					JSON.stringify({
						name: "validation_error",
						message: "Invalid recipient secret@example.com",
					}),
					{ status: 422 },
				);
			}
			return origFetch(url, init);
		}) as typeof fetch;

		try {
			// Supply an attacker-controlled `to` — must be ignored!
			const okRes = await h.request("/admin/api/ops/test-email", {
				method: "POST",
				body: { to: "evil@attacker.example" },
			});
			expect(okRes.status).toBe(200);
			expect(await okRes.json()).toEqual({ ok: true, provider: "resend" });
			const adminRow = h.sqlite
				.prepare("SELECT email FROM users WHERE role = 'admin' LIMIT 1")
				.get() as { email: string };
			expect(sentBodies[0]?.to).toEqual([adminRow.email]);

			const failRes = await h.request("/admin/api/ops/test-email", {
				method: "POST",
				body: {},
			});
			expect(failRes.status).toBe(502);
			expect(await failRes.json()).toEqual({
				error: "email_send_failed",
				code: "validation_error",
				message: "Email send failed (validation_error)",
			});

			const audits = h.sqlite
				.prepare("SELECT action, meta FROM audit_log WHERE action = 'ops.test_email' ORDER BY rowid")
				.all() as { action: string; meta: string }[];
			expect(audits).toHaveLength(2);
			expect(JSON.parse(audits[0]!.meta)).toEqual({ provider: "resend", ok: true });
			expect(JSON.parse(audits[1]!.meta)).toEqual({
				provider: "resend",
				ok: false,
				code: "validation_error",
			});
			expect(audits[0]!.meta).not.toContain(adminRow.email);
			expect(audits[1]!.meta).not.toContain("secret@example.com");

			// Clear admin email -> 400
			h.sqlite.exec("UPDATE users SET email = NULL WHERE role = 'admin'");
			const noEmail = await h.request("/admin/api/ops/test-email", {
				method: "POST",
				body: {},
			});
			expect(noEmail.status).toBe(400);
			expect(await noEmail.json()).toEqual({ error: "admin_email_missing" });
		} finally {
			globalThis.fetch = origFetch;
		}
	});
});
