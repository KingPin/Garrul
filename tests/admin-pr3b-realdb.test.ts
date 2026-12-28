import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	MAX_POST_MERGE_WRITES,
	getPost,
	getSubscriptionByToken,
	listPendingDigests,
	upsertSubscription,
} from "../src/db/queries";
import type { Bindings } from "../src/index";
import { comments } from "../src/routes/api.comments";
import { subscriptions } from "../src/routes/api.subscriptions";
import { ADMIN_ID, ADMIN_SID, MOD_SID, adminHarness } from "./helpers/admin-sqlite";
import { installMockCaches, uninstallMockCaches } from "./helpers/mock-caches";

beforeEach(() => {
	installMockCaches();
});
afterEach(() => {
	uninstallMockCaches();
});

const setup = (extraEnv: Record<string, unknown> = {}) => {
	const h = adminHarness({
		ALLOWED_ORIGINS: "https://blog.example.com",
		...extraEnv,
	});
	// Enforce FK checks on every statement just like real D1.
	h.sqlite.exec("PRAGMA foreign_keys = ON;");
	const now = Date.now();
	const addUser = h.sqlite.prepare(
		"INSERT INTO users (id, provider, provider_id, name, created_at) VALUES (?, 'github', ?, ?, ?)",
	);
	addUser.run("u1", "11", "User One", now);
	addUser.run("u2", "12", "User Two", now);
	addUser.run("u3", "13", "User Three", now);

	const addPost = (
		slug: string,
		title: string | null = slug,
		url: string | null = `https://blog.example.com/${slug}`,
		closed = 0,
		publishedAt: number | null = 1_700_000_000_000,
	) => {
		h.sqlite
			.prepare(
				"INSERT INTO posts (slug, title, url, created_at, closed, published_at) VALUES (?, ?, ?, ?, ?, ?)",
			)
			.run(slug, title, url, now, closed, publishedAt);
	};

	const addComment = (
		id: string,
		postSlug: string,
		userId = "u1",
		pinnedAt: number | null = null,
	) => {
		h.sqlite
			.prepare(
				`INSERT INTO comments (id, post_slug, parent_id, user_id, body_md, body_html, renderer_version, status, pinned_at, created_at, depth)
				 VALUES (?, ?, NULL, ?, 'hi', '<p>hi</p>', 3, 'approved', ?, ?, 1)`,
			)
			.run(id, postSlug, userId, pinnedAt, now);
	};

	const addSub = (opts: {
		id: string;
		slug: string;
		email: string;
		token?: string;
		createdAt?: number;
		confirmedAt?: number | null;
		confirmToken?: string | null;
		unsubscribedAt?: number | null;
		lastNotifiedAt?: number | null;
		locale?: string | null;
	}) => {
		h.sqlite
			.prepare(
				`INSERT INTO subscriptions (id, post_slug, email, token, created_at, confirmed_at, confirm_token, unsubscribed_at, last_notified_at, locale)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				opts.id,
				opts.slug,
				opts.email,
				opts.token ?? `${opts.id.replace(/[^a-f0-9]/gi, "0").padEnd(64, "a").slice(0, 64)}`,
				opts.createdAt ?? now,
				opts.confirmedAt ?? null,
				opts.confirmToken ?? null,
				opts.unsubscribedAt ?? null,
				opts.lastNotifiedAt ?? null,
				opts.locale ?? null,
			);
	};

	const addNotif = (id: string, subId: string, commentId: string) => {
		h.sqlite
			.prepare(
				"INSERT INTO notifications (id, subscription_id, comment_id, created_at, sent_at) VALUES (?, ?, ?, ?, NULL)",
			)
			.run(id, subId, commentId, now);
	};

	const addReaction = (slug: string, userId: string, kind: string) => {
		h.sqlite
			.prepare(
				"INSERT INTO page_reactions (post_slug, user_id, kind, created_at) VALUES (?, ?, ?, ?)",
			)
			.run(slug, userId, kind, now);
	};

	const addVote = (slug: string, userId: string, value: 1 | -1) => {
		h.sqlite
			.prepare(
				"INSERT INTO page_votes (post_slug, user_id, value, created_at) VALUES (?, ?, ?, ?)",
			)
			.run(slug, userId, value, now);
	};

	return { ...h, now, addPost, addComment, addSub, addNotif, addReaction, addVote };
};

describe("POST /admin/api/posts/merge — rename & merge", () => {
	it("renames a post slug atomically, preserving pins, subs, tokens, notifications, and engagement totals", async () => {
		const s = setup();
		s.addPost("old-slug", "Old Title", "https://blog.example.com/old", 1, 1_600_000_000_000);
		s.addComment("c1", "old-slug", "u1", 1_700_000_000_000);
		s.addComment("c2", "old-slug", "u2", null);
		s.addSub({ id: "s1", slug: "old-slug", email: "a@example.com", token: "keep-tok", confirmedAt: 100 });
		s.addNotif("n1", "s1", "c1");
		s.addReaction("old-slug", "u1", "heart");
		s.addReaction("old-slug", "u2", "heart");
		s.addVote("old-slug", "u1", 1);
		s.addVote("old-slug", "u2", -1);

		const res = await s.request("/admin/api/posts/merge", {
			method: "POST",
			body: {
				mode: "rename",
				from_slug: "old-slug",
				to_slug: "new-slug",
				to_url: "https://blog.example.com/new",
				reason: "URL restructured",
			},
		});
		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			ok: boolean;
			dry_run: boolean;
			moved_comments: number;
			unpinned_source: boolean;
			moved_subscriptions: number;
			moved_page_reactions: number;
			moved_page_votes: number;
		};
		expect(json).toMatchObject({
			ok: true,
			dry_run: false,
			moved_comments: 2,
			unpinned_source: false,
			moved_subscriptions: 1,
			moved_page_reactions: 2,
			moved_page_votes: 2,
		});

		expect(await getPost(s.env.DB, "old-slug")).toBeNull();
		const dst = await getPost(s.env.DB, "new-slug");
		expect(dst).toMatchObject({
			slug: "new-slug",
			title: "Old Title",
			url: "https://blog.example.com/new",
			closed: true,
			published_at: 1_600_000_000_000,
		});
		// Pin preserved
		const c1 = s.sqlite
			.prepare("SELECT post_slug, pinned_at FROM comments WHERE id = 'c1'")
			.get() as { post_slug: string; pinned_at: number | null };
		expect(c1).toEqual({ post_slug: "new-slug", pinned_at: 1_700_000_000_000 });
		// Subscription token & notification preserved
		const sub = s.sqlite
			.prepare("SELECT post_slug, token FROM subscriptions WHERE id = 's1'")
			.get() as { post_slug: string; token: string };
		expect(sub).toEqual({ post_slug: "new-slug", token: "keep-tok" });
		const notif = s.sqlite
			.prepare("SELECT subscription_id FROM notifications WHERE id = 'n1'")
			.get() as { subscription_id: string };
		expect(notif.subscription_id).toBe("s1");
		// Totals rebuilt
		expect(
			s.sqlite
				.prepare("SELECT post_slug, kind, count FROM page_reaction_totals")
				.all(),
		).toEqual([{ post_slug: "new-slug", kind: "heart", count: 2 }]);
		expect(
			s.sqlite
				.prepare("SELECT page_votes_up, page_votes_down FROM posts WHERE slug = 'new-slug'")
				.get(),
		).toEqual({ page_votes_up: 1, page_votes_down: 1 });
		// Audit recorded
		const audit = s.sqlite
			.prepare("SELECT admin_id, action, target_id, reason FROM audit_log WHERE action = 'post.rename'")
			.get() as { admin_id: string; action: string; target_id: string; reason: string };
		expect(audit).toEqual({
			admin_id: ADMIN_ID,
			action: "post.rename",
			target_id: "new-slug",
			reason: "URL restructured",
		});
	});

	it("preserves existing URL when to_url is omitted on rename", async () => {
		const s = setup();
		s.addPost("src-keep", "Title", "https://blog.example.com/keep");
		const res = await s.request("/admin/api/posts/merge", {
			method: "POST",
			body: { mode: "rename", from_slug: "src-keep", to_slug: "dst-keep" },
		});
		expect(res.status).toBe(200);
		expect((await getPost(s.env.DB, "dst-keep"))?.url).toBe(
			"https://blog.example.com/keep",
		);
	});

	it("merges threads with pin guard, consent precedence, notification repointing, and engagement dedup", async () => {
		const s = setup();
		s.addPost("src", "Source Title", "https://blog.example.com/src", 0, 1_500_000_000_000);
		s.addPost("dst", "Target Title", "https://blog.example.com/dst", 1, 1_600_000_000_000);

		s.addComment("cs-pin", "src", "u1", 10);
		s.addComment("cd-pin", "dst", "u2", 20);
		s.addComment("cs-2", "src", "u3", null);

		// 1. (dst unsub, src active) -> stays unsub
		s.addSub({ id: "d1", slug: "dst", email: "e1@example.com", confirmedAt: 100, unsubscribedAt: 200 });
		s.addSub({ id: "s1", slug: "src", email: "e1@example.com", confirmedAt: 300 });
		s.addNotif("n1", "s1", "cs-pin");

		// 2. (dst active, src newer unsub) -> becomes unsub
		s.addSub({ id: "d2", slug: "dst", email: "e2@example.com", confirmedAt: 100, lastNotifiedAt: 150 });
		s.addSub({ id: "s2", slug: "src", email: "e2@example.com", confirmedAt: 100, unsubscribedAt: 250, lastNotifiedAt: 300, locale: "de" });

		// 3. (dst active, src older unsub) -> stays active
		s.addSub({ id: "d3", slug: "dst", email: "e3@example.com", confirmedAt: 500 });
		s.addSub({ id: "s3", slug: "src", email: "e3@example.com", confirmedAt: 100, unsubscribedAt: 200 });

		// 4. (dst pending created at 10, src unsub at 50) -> becomes unsub, stays unconfirmed
		s.addSub({ id: "d4", slug: "dst", email: "e4@example.com", createdAt: 10, confirmToken: "ct4" });
		s.addSub({ id: "s4", slug: "src", email: "e4@example.com", unsubscribedAt: 50 });

		// 5. (dst pending, src active) -> upgrades to active, clears confirm_token
		s.addSub({ id: "d5", slug: "dst", email: "e5@example.com", confirmToken: "ct5" });
		s.addSub({ id: "s5", slug: "src", email: "e5@example.com", confirmedAt: 400 });
		s.addNotif("n5", "s5", "cs-2");

		// 6. Non-colliding source sub keeps its id & token
		s.addSub({ id: "s6", slug: "src", email: "e6@example.com", token: "tok-unique", confirmedAt: 100 });

		// Reactions & votes with collisions (target vote wins)
		s.addReaction("src", "u1", "heart");
		s.addReaction("dst", "u1", "heart");
		s.addReaction("src", "u2", "heart");
		s.addReaction("src", "u2", "fire");
		s.addVote("src", "u1", -1);
		s.addVote("dst", "u1", 1);
		s.addVote("src", "u2", -1);

		const res = await s.request("/admin/api/posts/merge", {
			method: "POST",
			body: { mode: "merge", from_slug: "src", to_slug: "dst" },
		});
		expect(res.status).toBe(200);
		const json = (await res.json()) as Record<string, unknown>;
		expect(json).toMatchObject({
			ok: true,
			dry_run: false,
			moved_comments: 2,
			unpinned_source: true,
			moved_subscriptions: 1,
			merged_subscriptions: 5,
			repointed_notifications: 1,
			moved_page_reactions: 2,
			deduped_page_reactions: 1,
			moved_page_votes: 1,
			deduped_page_votes: 1,
		});

		expect(await getPost(s.env.DB, "src")).toBeNull();
		const dst = await getPost(s.env.DB, "dst");
		expect(dst).toMatchObject({
			title: "Target Title",
			url: "https://blog.example.com/dst",
			closed: true,
			published_at: 1_600_000_000_000,
		});
		// Target pin kept, source unpinned
		expect(
			s.sqlite.prepare("SELECT pinned_at FROM comments WHERE id = 'cs-pin'").get(),
		).toEqual({ pinned_at: null });
		expect(
			s.sqlite.prepare("SELECT pinned_at FROM comments WHERE id = 'cd-pin'").get(),
		).toEqual({ pinned_at: 20 });

		// Unsent notification on active s1 merged into opted-out d1 is dropped (never wakes up later).
		expect(
			s.sqlite.prepare("SELECT subscription_id FROM notifications WHERE id = 'n1'").get(),
		).toBeUndefined();
		// Active-to-active notification repointed from s5 -> d5.
		expect(
			s.sqlite.prepare("SELECT subscription_id FROM notifications WHERE id = 'n5'").get(),
		).toEqual({ subscription_id: "d5" });

		// Consent outcomes
		const subById = (id: string) =>
			s.sqlite
				.prepare(
					"SELECT post_slug, token, confirmed_at, confirm_token, unsubscribed_at, last_notified_at, locale FROM subscriptions WHERE id = ?",
				)
				.get(id) as Record<string, unknown>;
		expect(subById("d1").unsubscribed_at).toBe(200);
		expect(subById("d2")).toMatchObject({
			unsubscribed_at: 250,
			last_notified_at: 300,
			locale: "de",
		});
		expect(subById("d3").unsubscribed_at).toBeNull();
		expect(subById("d4")).toMatchObject({
			confirmed_at: null,
			confirm_token: null,
			unsubscribed_at: 50,
		});
		expect(subById("d5")).toMatchObject({
			confirmed_at: 400,
			confirm_token: null,
			unsubscribed_at: null,
		});
		expect(subById("s6")).toMatchObject({
			post_slug: "dst",
			token: "tok-unique",
		});

		// Engagement totals rebuilt; target vote (u1=+1) won over src (u1=-1)
		expect(
			s.sqlite
				.prepare("SELECT kind, count FROM page_reaction_totals WHERE post_slug = 'dst' ORDER BY kind")
				.all(),
		).toEqual([
			{ kind: "fire", count: 1 },
			{ kind: "heart", count: 2 },
		]);
		expect(
			s.sqlite
				.prepare("SELECT page_votes_up, page_votes_down FROM posts WHERE slug = 'dst'")
				.get(),
		).toEqual({ page_votes_up: 1, page_votes_down: 1 });
	});

	it("preserves source pin on merge when target has no pinned comment", async () => {
		const s = setup();
		s.addPost("src-pin");
		s.addPost("dst-nopin");
		s.addComment("cp1", "src-pin", "u1", 99);
		s.addComment("cd1", "dst-nopin", "u2", null);

		const res = await s.request("/admin/api/posts/merge", {
			method: "POST",
			body: { mode: "merge", from_slug: "src-pin", to_slug: "dst-nopin" },
		});
		expect(res.status).toBe(200);
		expect((await res.json()) as Record<string, unknown>).toMatchObject({
			unpinned_source: false,
		});
		expect(
			s.sqlite.prepare("SELECT post_slug, pinned_at FROM comments WHERE id = 'cp1'").get(),
		).toEqual({ post_slug: "dst-nopin", pinned_at: 99 });
	});

	it("supports zero-mutation dry_run preview and enforces the write-budget cap", async () => {
		const s = setup();
		s.addPost("big-src");
		s.addPost("big-dst");
		// 2,860 comments * 7 + 10 = 20,030 > MAX_POST_MERGE_WRITES (20,000)
		const ins = s.sqlite.prepare(
			"INSERT INTO comments (id, post_slug, parent_id, user_id, body_md, body_html, renderer_version, status, created_at, depth) VALUES (?, 'big-src', NULL, 'u1', 'x', '<p>x</p>', 3, 'approved', ?, 1)",
		);
		s.sqlite.exec("BEGIN");
		for (let i = 0; i < 2860; i++) ins.run(`bc-${i}`, s.now + i);
		s.sqlite.exec("COMMIT");

		const preview = await s.request("/admin/api/posts/merge", {
			method: "POST",
			body: { mode: "merge", from_slug: "big-src", to_slug: "big-dst", dry_run: true },
		});
		expect(preview.status).toBe(200);
		expect(await preview.json()).toMatchObject({
			ok: true,
			dry_run: true,
			impact: {
				comments: 2860,
				max_writes: MAX_POST_MERGE_WRITES,
				exceeds_write_budget: true,
			},
		});
		expect(
			s.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log").get(),
		).toEqual({ n: 0 });

		const exec = await s.request("/admin/api/posts/merge", {
			method: "POST",
			body: { mode: "merge", from_slug: "big-src", to_slug: "big-dst" },
		});
		expect(exec.status).toBe(409);
		expect(await exec.json()).toMatchObject({ error: "write_budget_exceeded" });
		expect(await getPost(s.env.DB, "big-src")).not.toBeNull();
	});

	it("enforces admin RBAC, validation, conflicts, and rate limiting", async () => {
		const s = setup();
		s.addPost("a");
		s.addPost("b");

		expect(
			(
				await s.request("/admin/api/posts/merge", {
					method: "POST",
					sid: "bad",
					body: { mode: "rename", from_slug: "a", to_slug: "c" },
				})
			).status,
		).toBe(401);
		expect(
			(
				await s.request("/admin/api/posts/merge", {
					method: "POST",
					sid: MOD_SID,
					body: { mode: "rename", from_slug: "a", to_slug: "c" },
				})
			).status,
		).toBe(403);
		expect(
			(
				await s.request("/admin/api/posts/merge", {
					method: "POST",
					body: { mode: "rename", from_slug: "a", to_slug: "a" },
				})
			).status,
		).toBe(400);
		expect(
			(
				await s.request("/admin/api/posts/merge", {
					method: "POST",
					body: { mode: "merge", from_slug: "a", to_slug: "b", to_url: "https://blog.example.com/x" },
				})
			).status,
		).toBe(400);
		expect(
			(
				await s.request("/admin/api/posts/merge", {
					method: "POST",
					body: { mode: "rename", from_slug: "a", to_slug: "c", to_url: "https://evil.example.com/x" },
				})
			).status,
		).toBe(400);
		expect(
			(
				await s.request("/admin/api/posts/merge", {
					method: "POST",
					body: { mode: "rename", from_slug: "missing", to_slug: "c", dry_run: true },
				})
			).status,
		).toBe(404);
		expect(
			(
				await s.request("/admin/api/posts/merge", {
					method: "POST",
					body: { mode: "rename", from_slug: "a", to_slug: "b", dry_run: true },
				})
			).status,
		).toBe(409);
		expect(
			(
				await s.request("/admin/api/posts/merge", {
					method: "POST",
					body: { mode: "merge", from_slug: "a", to_slug: "missing", dry_run: true },
				})
			).status,
		).toBe(404);

		// Burst limit: 2/60s -> 3rd execute returns 429
		let lastStatus = 0;
		for (let i = 0; i < 3; i++) {
			const r = await s.request("/admin/api/posts/merge", {
				method: "POST",
				body: { mode: "rename", from_slug: `miss-${i}`, to_slug: `dst-${i}` },
			});
			lastStatus = r.status;
		}
		expect(lastStatus).toBe(429);
	});

	it("preserves unsubscribe aliases across chained A -> B -> C merges and works with one-click POST", async () => {
		const s = setup();
		const tokA = "a".repeat(64);
		const tokB = "b".repeat(64);
		const tokC = "c".repeat(64);
		s.addPost("pA", "Title A", "https://blog.example.com/a", 0, 1_500_000_000_000);
		s.addPost("pB", null, null, 0, null);
		s.addPost("pC", "Title C", "https://blog.example.com/c", 1, 1_600_000_000_000);
		s.addComment("ca1", "pA");
		s.addComment("cb1", "pB");

		s.addSub({ id: "sa", slug: "pA", email: "chain@example.com", token: tokA, confirmedAt: 100 });
		s.addSub({ id: "sb", slug: "pB", email: "chain@example.com", token: tokB, confirmedAt: 200 });
		s.addSub({ id: "sc", slug: "pC", email: "chain@example.com", token: tokC, confirmedAt: 300 });

		// Unsent notification on opted-out source must be deleted, not repointed.
		s.addSub({ id: "s-optout", slug: "pA", email: "opt@example.com", confirmedAt: 100, unsubscribedAt: 150 });
		s.addSub({ id: "d-active", slug: "pB", email: "opt@example.com", confirmedAt: 200 });
		s.addNotif("n-optout", "s-optout", "ca1");

		// Older source unsubscribe must NOT suppress a newer pending destination signup.
		s.addSub({ id: "s-old-unsub", slug: "pA", email: "newpend@example.com", confirmedAt: 10, unsubscribedAt: 50 });
		s.addSub({ id: "d-new-pend", slug: "pB", email: "newpend@example.com", createdAt: 200, confirmToken: "ct-new" });

		const m1 = await s.request("/admin/api/posts/merge", {
			method: "POST",
			body: { mode: "merge", from_slug: "pA", to_slug: "pB" },
		});
		expect(m1.status).toBe(200);
		// NULL target metadata backfilled from source pA.
		expect(await getPost(s.env.DB, "pB")).toMatchObject({
			title: "Title A",
			url: "https://blog.example.com/a",
			published_at: 1_500_000_000_000,
		});
		// Opted-out source notification was dropped.
		expect(
			s.sqlite.prepare("SELECT id FROM notifications WHERE id = 'n-optout'").get(),
		).toBeUndefined();
		// Newer pending signup stayed un-suppressed.
		expect(
			s.sqlite.prepare("SELECT unsubscribed_at FROM subscriptions WHERE id = 'd-new-pend'").get(),
		).toEqual({ unsubscribed_at: null });

		const m2 = await s.request("/admin/api/posts/merge", {
			method: "POST",
			body: { mode: "merge", from_slug: "pB", to_slug: "pC" },
		});
		expect(m2.status).toBe(200);

		// Audit stores source_meta and preflight counts.
		const audit = s.sqlite
			.prepare("SELECT meta FROM audit_log WHERE action = 'post.merge' AND target_id = 'pC'")
			.get() as { meta: string };
		const parsedAudit = JSON.parse(audit.meta) as {
			source_meta: { title: string; closed: boolean };
			preflight: { comments: number };
		};
		expect(parsedAudit.source_meta.title).toBe("Title A");
		expect(parsedAudit.preflight.comments).toBe(2);

		// Original tokA still resolves to surviving sc after A -> B -> C merge.
		const resolved = await getSubscriptionByToken(s.env.DB, tokA);
		expect(resolved?.id).toBe("sc");

		// One-click unsubscribe POST using tokA unsubscribes surviving sc.
		const subApp = new Hono<{ Bindings: Bindings }>().route(
			"/api/v1/subscribe",
			subscriptions,
		);
		const unsubRes = await subApp.request(
			`/api/v1/subscribe/unsubscribe/${tokA}/one-click`,
			{ method: "POST" },
			s.env as unknown as Record<string, unknown>,
		);
		expect(unsubRes.status).toBe(200);
		const afterSc = s.sqlite
			.prepare("SELECT unsubscribed_at FROM subscriptions WHERE id = 'sc'")
			.get() as { unsubscribed_at: number | null };
		expect(afterSc.unsubscribed_at).not.toBeNull();
	});

	it("invalidates an older pending confirm token when a newer source opt-out wins a merge", async () => {
		const s = setup();
		s.addPost("src");
		s.addPost("dst");
		const oldTok = "c".repeat(64);
		s.addSub({
			id: "s",
			slug: "src",
			email: "a@example.test",
			createdAt: 10,
			confirmedAt: 12,
			unsubscribedAt: 40,
		});
		s.addSub({
			id: "d",
			slug: "dst",
			email: "a@example.test",
			createdAt: 20,
			confirmToken: oldTok,
		});
		const mergeRes = await s.request("/admin/api/posts/merge", {
			method: "POST",
			body: { mode: "merge", from_slug: "src", to_slug: "dst" },
		});
		expect(mergeRes.status).toBe(200);
		const confirmApp = new Hono<{ Bindings: Bindings }>().route(
			"/api/v1/subscribe",
			subscriptions,
		);
		await confirmApp.request(
			`/api/v1/subscribe/confirm/${oldTok}`,
			{ method: "POST" },
			s.env as unknown as Record<string, unknown>,
		);
		expect(
			s.sqlite.prepare("SELECT unsubscribed_at, confirm_token FROM subscriptions WHERE id = 'd'").get(),
		).toEqual({ unsubscribed_at: 40, confirm_token: null });
	});

	it("reconciles pre-existing destination subscriptions on rename", async () => {
		const s = setup();
		s.addPost("src");
		s.addSub({ id: "s", slug: "src", email: "a@example.test", confirmedAt: 40 });
		await upsertSubscription(s.env.DB, "dst", "a@example.test", "c".repeat(64), "d".repeat(64), false);
		const preview = await s.request("/admin/api/posts/merge", {
			method: "POST",
			body: { mode: "rename", from_slug: "src", to_slug: "dst", dry_run: true },
		});
		expect(preview.status).toBe(200);
		const exec = await s.request("/admin/api/posts/merge", {
			method: "POST",
			body: { mode: "rename", from_slug: "src", to_slug: "dst" },
		});
		expect(exec.status).toBe(200);
		expect(
			s.sqlite.prepare("SELECT COUNT(*) AS n FROM subscriptions WHERE post_slug = 'dst'").get(),
		).toEqual({ n: 1 });
	});

	it("retires unsent notifications on both sides when merged destination is inactive", async () => {
		const s = setup();
		s.addPost("src");
		s.addPost("dst");
		s.addComment("c1", "src");
		s.addComment("c2", "dst");
		// Case 1: active src merged into opted-out dst
		s.addSub({ id: "s1", slug: "src", email: "a@example.test", createdAt: 10, confirmedAt: 12 });
		s.addSub({ id: "d1", slug: "dst", email: "a@example.test", createdAt: 20, confirmedAt: 25, unsubscribedAt: 40 });
		s.addNotif("n1", "s1", "c1");
		// Case 2: opted-out src winning over active dst with queued mail
		s.addSub({ id: "s2", slug: "src", email: "b@example.test", createdAt: 10, confirmedAt: 12, unsubscribedAt: 50 });
		s.addSub({ id: "d2", slug: "dst", email: "b@example.test", createdAt: 20, confirmedAt: 25 });
		s.addNotif("n2", "d2", "c2");

		const res = await s.request("/admin/api/posts/merge", {
			method: "POST",
			body: { mode: "merge", from_slug: "src", to_slug: "dst" },
		});
		expect(res.status).toBe(200);
		await upsertSubscription(s.env.DB, "dst", "a@example.test", "e".repeat(64), null, true);
		await upsertSubscription(s.env.DB, "dst", "b@example.test", "f".repeat(64), null, true);
		expect(await listPendingDigests(s.env.DB, Date.now() + 50_000, 10)).toHaveLength(0);
	});

	it("counts existing subscription_aliases in the merge write-budget guard", async () => {
		const s = setup();
		s.addPost("src");
		s.addPost("dst");
		s.sqlite.exec(`
WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1500)
INSERT INTO subscriptions (id,post_slug,email,token,created_at,confirmed_at)
SELECT 's'||i,'src',i||'@example.test',printf('%064x',i),1,1 FROM n
UNION ALL
SELECT 'd'||i,'dst',i||'@example.test',printf('%064x',i+1500),1,1 FROM n;
WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<21000)
INSERT INTO subscription_aliases SELECT printf('%064x',i+3000),'s'||(1+((i-1)%1500)),1 FROM n;
`);
		const preview = (await (
			await s.request("/admin/api/posts/merge", {
				method: "POST",
				body: { mode: "merge", from_slug: "src", to_slug: "dst", dry_run: true },
			})
		).json()) as { impact: { estimated_writes: number; exceeds_write_budget: boolean } };
		expect(preview.impact.estimated_writes).toBeGreaterThan(MAX_POST_MERGE_WRITES);
		expect(preview.impact.exceeds_write_budget).toBe(true);
		const exec = await s.request("/admin/api/posts/merge", {
			method: "POST",
			body: { mode: "merge", from_slug: "src", to_slug: "dst" },
		});
		expect(exec.status).toBe(409);
	});

	it("keeps a concurrent reply and its parent on the same slug when a merge races POST /api/v1/comments", async () => {
		const s = setup({ IP_HASH_SECRET: "local-test" });
		s.addPost("src");
		s.addPost("dst");
		s.addComment("parent", "src");
		const app = new Hono<{ Bindings: Bindings }>().route("/api/v1/comments", comments);
		let moved = false;
		const prepare = s.env.DB.prepare.bind(s.env.DB);
		s.env.DB.prepare = (sql: string) => {
			const statement = prepare(sql);
			if (sql.includes("FROM comments WHERE id = ?") && !moved) {
				const getFirst = statement.first.bind(statement);
				statement.first = async () => {
					const row = await getFirst();
					moved = true;
					const m = await s.request("/admin/api/posts/merge", {
						method: "POST",
						body: { mode: "merge", from_slug: "src", to_slug: "dst" },
					});
					expect(m.status).toBe(200);
					return row;
				};
			}
			return statement;
		};
		const r = await app.request(
			"/api/v1/comments",
			{
				method: "POST",
				headers: {
					"cf-connecting-ip": "192.0.2.1",
					cookie: `__Host-garrul_sess=${ADMIN_SID}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({ slug: "src", parent_id: "parent", body: "Hello there" }),
			},
			s.env as unknown as Record<string, unknown>,
			{ waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext,
		);
		expect(moved).toBe(true);
		expect(r.status).toBe(400);
		expect(
			s.sqlite
				.prepare(
					"SELECT COUNT(*) AS total FROM comments c JOIN comments p ON c.parent_id = p.id WHERE c.post_slug <> p.post_slug",
				)
				.get(),
		).toEqual({ total: 0 });
		expect(await getPost(s.env.DB, "src")).toBeNull();
	});

	it("schema invariant: every table referencing posts is explicitly handled", () => {
		const s = setup();
		const tables = s.sqlite
			.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
			.all() as Array<{ name: string }>;
		const refsPosts: string[] = [];
		for (const { name } of tables) {
			const fks = s.sqlite
				.prepare(`PRAGMA foreign_key_list("${name}")`)
				.all() as Array<{ table: string }>;
			if (fks.some((fk) => fk.table === "posts")) refsPosts.push(name);
		}
		expect(refsPosts.sort()).toEqual([
			"comments",
			"page_reaction_totals",
			"page_reactions",
			"page_votes",
		]);
	});
});
