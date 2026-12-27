import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	editGuardStmt,
	getComment,
	updateCommentBodyStmt,
} from "../src/db/queries";
import type { Bindings } from "../src/index";
import { renderCommentDetail } from "../src/admin-ui/pages/comment-detail";
import { checkBlocklist, compileBlocklist } from "../src/lib/spam/blocklist";
import { comments } from "../src/routes/api.comments";
import { ADMIN_ID, MOD_ID, MOD_SID, adminHarness } from "./helpers/admin-sqlite";
import { installMockCaches, uninstallMockCaches } from "./helpers/mock-caches";

const AUTHOR_ID = "01HAUTHOR00000000000000001";
const AUTHOR_SID = "c".repeat(64);
const IMG_KEEP = `i/${"A".repeat(22)}.png`;
const IMG_DROP = `i/${"B".repeat(22)}.png`;
const IMG_ORIGIN = "https://img.example.com";

beforeEach(() => {
	installMockCaches();
});
afterEach(() => {
	uninstallMockCaches();
});

const sessionJson = (userId: string) =>
	JSON.stringify({
		user_id: userId,
		issued_at: Date.now() - 1000,
		expires_at: Date.now() + 86_400_000,
	});

const setup = (extraEnv: Record<string, unknown> = {}) => {
	const deletedKeys: string[] = [];
	const images = {
		delete: vi.fn(async (keys: string | string[]) => {
			if (Array.isArray(keys)) deletedKeys.push(...keys);
			else deletedKeys.push(keys);
		}),
	};
	const h = adminHarness(extraEnv);
	const now = Date.now();
	h.sqlite
		.prepare(
			"INSERT INTO users (id, provider, provider_id, name, created_at) VALUES (?, 'github', '99', 'Alice', ?)",
		)
		.run(AUTHOR_ID, now);
	h.sqlite
		.prepare("INSERT INTO posts (slug, title, url, created_at) VALUES ('post-1', 'Post 1', 'https://example.com/post-1', ?)")
		.run(now);
	h.env.SESSIONS.put(`sess:${AUTHOR_SID}`, sessionJson(AUTHOR_ID));

	const publicApp = new Hono<{ Bindings: Bindings }>().route(
		"/api/v1/comments",
		comments,
	);
	const publicReq = (
		path: string,
		opts: { method?: string; body?: unknown; sid?: string } = {},
	) => {
		const { method = "GET", body, sid } = opts;
		const headers: Record<string, string> = {};
		if (sid) headers.cookie = `__Host-garrul_sess=${sid}`;
		if (body !== undefined) headers["content-type"] = "application/json";
		return publicApp.request(
			path,
			{
				method,
				headers,
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			},
			h.env as unknown as Record<string, unknown>,
		);
	};

	const seedComment = (
		id: string,
		bodyMd = "Secret phone 555-0199",
		status = "approved",
		editedAt: number | null = null,
		editedBy: string | null = null,
	) => {
		h.sqlite
			.prepare(
				`INSERT INTO comments (id, post_slug, parent_id, user_id, body_md, body_html, renderer_version, status, edited_at, edited_by, created_at, depth)
				 VALUES (?, 'post-1', NULL, ?, ?, ?, 3, ?, ?, ?, ?, 1)`,
			)
			.run(id, AUTHOR_ID, bodyMd, `<p>${bodyMd}</p>`, status, editedAt, editedBy, now);
	};

	return { ...h, images, deletedKeys, publicReq, seedComment, now };
};

describe("PATCH /admin/api/comments/:id/body — admin/mod edit & redaction", () => {
	it("redacts approved, pending, and spam comments without logging body text", async () => {
		const s = setup();
		s.seedComment("c-app", "Secret phone 555-0199", "approved");
		s.seedComment("c-pen", "Private addr 123 Main", "pending");
		s.seedComment("c-spm", "Spammy payload secret", "spam");

		for (const [id, oldText, sid] of [
			["c-app", "Secret phone 555-0199", MOD_SID],
			["c-pen", "Private addr 123 Main", undefined],
			["c-spm", "Spammy payload secret", undefined],
		] as const) {
			const newBody = "[redacted by moderator]";
			const res = await s.request(`/admin/api/comments/${id}/body`, {
				method: "PATCH",
				sid,
				body: {
					body_md: newBody,
					reason: "Removed PII",
					expected_edited_at: null,
				},
			});
			expect(res.status).toBe(200);
			const json = (await res.json()) as {
				ok: boolean;
				edited_by: string;
				edited_at: number;
				detached_images: number;
			};
			expect(json.ok).toBe(true);
			expect(json.edited_by).toBe("moderator");
			expect(typeof json.edited_at).toBe("number");
			expect(json.detached_images).toBe(0);

			const row = await getComment(s.env.DB, id);
			expect(row?.body_md).toBe(newBody);
			expect(row?.body_html).toContain(newBody);
			expect(row?.edited_by).toBe("moderator");

			const audit = s.sqlite
				.prepare(
					"SELECT admin_id, action, reason, meta FROM audit_log WHERE target_id = ? AND action = 'comment.redact'",
				)
				.get(id) as { admin_id: string; action: string; reason: string; meta: string };
			expect(audit.admin_id).toBe(sid === MOD_SID ? MOD_ID : ADMIN_ID);
			expect(audit.reason).toBe("Removed PII");
			expect(audit.meta).not.toContain(oldText);
			expect(audit.meta).not.toContain(newBody);
			expect(JSON.parse(audit.meta)).toEqual({
				prev_len: oldText.length,
				next_len: newBody.length,
				detached_images: 0,
			});
		}
	});

	it("enforces auth, rejects deleted comments, validates inputs, and detects edit conflicts", async () => {
		const s = setup();
		s.seedComment("c-del", "gone", "deleted");
		s.seedComment("c-live", "orig", "approved", 12345, "author");

		// Unauthenticated -> 401
		const noAuth = await s.request("/admin/api/comments/c-live/body", {
			method: "PATCH",
			sid: "invalid",
			body: { body_md: "x" },
		});
		expect(noAuth.status).toBe(401);

		// Missing comment -> 404
		const missing = await s.request("/admin/api/comments/nope/body", {
			method: "PATCH",
			body: { body_md: "x" },
		});
		expect(missing.status).toBe(404);

		// Deleted -> 409
		const delRes = await s.request("/admin/api/comments/c-del/body", {
			method: "PATCH",
			body: { body_md: "x" },
		});
		expect(delRes.status).toBe(409);
		expect(await delRes.json()).toEqual({ error: "comment_deleted" });

		// Empty body -> 400
		const empty = await s.request("/admin/api/comments/c-live/body", {
			method: "PATCH",
			body: { body_md: "   " },
		});
		expect(empty.status).toBe(400);

		// Invalid expected_edited_at -> 400
		const badTs = await s.request("/admin/api/comments/c-live/body", {
			method: "PATCH",
			body: { body_md: "ok", expected_edited_at: -1 },
		});
		expect(badTs.status).toBe(400);

		// Optimistic conflict -> 409 with current edited_at, no mutation, no audit
		const conflict = await s.request("/admin/api/comments/c-live/body", {
			method: "PATCH",
			body: { body_md: "edited", expected_edited_at: null },
		});
		expect(conflict.status).toBe(409);
		expect(await conflict.json()).toEqual({
			error: "edit_conflict",
			edited_at: 12345,
		});
		expect((await getComment(s.env.DB, "c-live"))?.body_md).toBe("orig");
		expect(
			s.sqlite
				.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'comment.redact'")
				.get(),
		).toEqual({ n: 0 });

		// Matching timestamp succeeds
		const ok = await s.request("/admin/api/comments/c-live/body", {
			method: "PATCH",
			body: { body_md: "edited", expected_edited_at: 12345 },
		});
		expect(ok.status).toBe(200);
		expect((await getComment(s.env.DB, "c-live"))?.body_md).toBe("edited");
	});

	it("detaches removed uploads with created_at=0 and releases them from R2 unless opted out", async () => {
		const deletedKeys: string[] = [];
		const images = {
			delete: vi.fn(async (keys: string | string[]) => {
				if (Array.isArray(keys)) deletedKeys.push(...keys);
				else deletedKeys.push(keys);
			}),
		};
		const s = setup({ IMAGES: images, IMAGE_PUBLIC_URL: IMG_ORIGIN });
		s.seedComment(
			"c-img",
			`![keep](${IMG_ORIGIN}/${IMG_KEEP}) ![drop](${IMG_ORIGIN}/${IMG_DROP})`,
			"approved",
		);
		s.sqlite
			.prepare(
				"INSERT INTO uploads (id, key, user_id, comment_id, content_type, bytes, created_at) VALUES (?, ?, ?, 'c-img', 'image/png', 100, ?)",
			)
			.run("u-keep", IMG_KEEP, AUTHOR_ID, s.now);
		s.sqlite
			.prepare(
				"INSERT INTO uploads (id, key, user_id, comment_id, content_type, bytes, created_at) VALUES (?, ?, ?, 'c-img', 'image/png', 200, ?)",
			)
			.run("u-drop", IMG_DROP, AUTHOR_ID, s.now);

		// Opt-out leaves uploads attached and skips R2 delete
		const keepAll = await s.request("/admin/api/comments/c-img/body", {
			method: "PATCH",
			body: {
				body_md: `![keep](${IMG_ORIGIN}/${IMG_KEEP})`,
				detach_removed_images: false,
			},
		});
		expect(keepAll.status).toBe(200);
		expect((await keepAll.json()) as { detached_images: number }).toMatchObject({
			detached_images: 0,
		});
		expect(images.delete).not.toHaveBeenCalled();

		// Re-run with detach_removed_images: true (default)
		const detach = await s.request("/admin/api/comments/c-img/body", {
			method: "PATCH",
			body: { body_md: `![keep](${IMG_ORIGIN}/${IMG_KEEP})` },
		});
		expect(detach.status).toBe(200);
		expect((await detach.json()) as { detached_images: number }).toMatchObject({
			detached_images: 1,
		});
		expect(deletedKeys).toEqual([IMG_DROP]);
		// Kept upload stays attached
		const keepRow = s.sqlite
			.prepare("SELECT comment_id FROM uploads WHERE id = 'u-keep'")
			.get() as { comment_id: string | null };
		expect(keepRow.comment_id).toBe("c-img");
		// Dropped upload row is swept out after R2 delete
		const dropRow = s.sqlite
			.prepare("SELECT id FROM uploads WHERE id = 'u-drop'")
			.get();
		expect(dropRow).toBeUndefined();
	});

	it("blocks author edits and /source after moderator redaction and exposes edited_by in tree", async () => {
		const s = setup();
		s.seedComment("c-pub", "original text", "approved");

		// Unedited comment omits edited_by in public tree
		const treeBefore = await s.publicReq("/api/v1/comments?slug=post-1");
		expect(treeBefore.status).toBe(200);
		const beforeJson = (await treeBefore.json()) as {
			threads: Array<{ id: string; edited_by?: string }>;
		};
		expect(beforeJson.threads[0]?.edited_by).toBeUndefined();

		// Moderator redacts
		const redact = await s.request("/admin/api/comments/c-pub/body", {
			method: "PATCH",
			body: { body_md: "[redacted by moderator]" },
		});
		expect(redact.status).toBe(200);

		// Public tree includes edited_by: "moderator"
		const treeAfter = await s.publicReq("/api/v1/comments?slug=post-1");
		expect(treeAfter.status).toBe(200);
		const afterJson = (await treeAfter.json()) as {
			threads: Array<{ id: string; edited_by?: string }>;
		};
		expect(afterJson.threads[0]?.edited_by).toBe("moderator");

		// Author GET /source -> 403 redacted_by_moderator (human-readable error + code)
		const srcRes = await s.publicReq("/api/v1/comments/c-pub/source", {
			sid: AUTHOR_SID,
		});
		expect(srcRes.status).toBe(403);
		expect(await srcRes.json()).toEqual({
			error: "This comment was edited by a moderator and cannot be modified.",
			code: "redacted_by_moderator",
		});

		// Author PATCH -> 403 redacted_by_moderator
		const patchRes = await s.publicReq("/api/v1/comments/c-pub", {
			method: "PATCH",
			sid: AUTHOR_SID,
			body: { body: "restore original" },
		});
		expect(patchRes.status).toBe(403);
		expect(await patchRes.json()).toEqual({
			error: "This comment was edited by a moderator and cannot be modified.",
			code: "redacted_by_moderator",
		});

		// Direct SQL guards also refuse overwrite
		const updRes = await updateCommentBodyStmt(
			s.env.DB,
			"c-pub",
			"bypass",
			"<p>bypass</p>",
			3,
		).run();
		expect(updRes.meta?.changes).toBe(0);
		await expect(
			s.env.DB.batch([editGuardStmt(s.env.DB, "c-pub")]),
		).rejects.toThrow(/malformed JSON/);

		// Renders edited by moderator pill in comment detail HTML
		const comment = (await getComment(s.env.DB, "c-pub"))!;
		const html = renderCommentDetail({
			comment: {
				...comment,
				author_name: "Alice",
				author_email: null,
				author_avatar_url: null,
				author_provider: "github",
				author_is_admin: false,
				author_is_banned: false,
				host: "example.com",
				post_url: "https://example.com/post-1",
				post_title: "Post 1",
				reply_count: 0,
			},
			parent: null,
			replies: [],
			ip_siblings: [],
			user_recent: [],
			verdicts: [],
			reports: [],
			audit: [],
		});
		expect(html).toContain("edited by moderator");
		expect(html).toContain("Edit / redact");
		expect(html).toContain("Insert [redacted by moderator]");
	});

	it("blocks moderators from editing admin or staff comments and rejects foreign image keys", async () => {
		const s = setup({
			IMAGES: { delete: vi.fn(async () => {}) },
			IMAGE_PUBLIC_URL: IMG_ORIGIN,
		});
		// Seed a comment authored by the admin and a staff comment authored by a normal user.
		s.sqlite
			.prepare(
				`INSERT INTO comments (id, post_slug, parent_id, user_id, body_md, body_html, renderer_version, status, as_staff, created_at, depth)
				 VALUES ('c-admin', 'post-1', NULL, ?, 'Admin note', '<p>Admin note</p>', 3, 'approved', 0, ?, 1)`,
			)
			.run(ADMIN_ID, s.now);
		s.sqlite
			.prepare(
				`INSERT INTO comments (id, post_slug, parent_id, user_id, body_md, body_html, renderer_version, status, as_staff, created_at, depth)
				 VALUES ('c-staff', 'post-1', NULL, ?, 'Staff note', '<p>Staff note</p>', 3, 'approved', 1, ?, 1)`,
			)
			.run(AUTHOR_ID, s.now);
		s.seedComment("c-target", "User comment", "approved");

		// Moderator blocked on admin comment and staff comment
		const modOnAdmin = await s.request("/admin/api/comments/c-admin/body", {
			method: "PATCH",
			sid: MOD_SID,
			body: { body_md: "tampered" },
		});
		expect(modOnAdmin.status).toBe(403);
		expect(await modOnAdmin.json()).toEqual({
			error: "cannot_edit_admin_comment",
		});

		const modOnStaff = await s.request("/admin/api/comments/c-staff/body", {
			method: "PATCH",
			sid: MOD_SID,
			body: { body_md: "tampered" },
		});
		expect(modOnStaff.status).toBe(403);

		// Moderator UI hides Edit / redact on admin comment
		const adminRow = (await getComment(s.env.DB, "c-admin"))!;
		const modHtml = renderCommentDetail(
			{
				comment: {
					...adminRow,
					author_name: "Op",
					author_email: null,
					author_avatar_url: null,
					author_provider: "github",
					author_is_admin: true,
					author_is_banned: false,
					host: "example.com",
					post_url: null,
					post_title: null,
					reply_count: 0,
				},
				parent: null,
				replies: [],
				ip_siblings: [],
				user_recent: [],
				verdicts: [],
				reports: [],
				audit: [],
			},
			false,
		);
		expect(modHtml).not.toContain("Edit / redact");

		// Reject adding an image key not already attached to this comment
		const foreign = await s.request("/admin/api/comments/c-target/body", {
			method: "PATCH",
			body: { body_md: `![x](${IMG_ORIGIN}/${IMG_DROP})` },
		});
		expect(foreign.status).toBe(400);
		expect(await foreign.json()).toEqual({ error: "foreign_image_key" });
	});
});

describe("POST /admin/api/ops/spam-test — dry-run spam rule tester", () => {
	it("evaluates saved and unsaved draft heuristics without DB writes or polluting compileBlocklist memo", async () => {
		const s = setup();
		// Prime compileBlocklist memo with the live saved rule.
		const liveRaw = "savedspam";
		compileBlocklist(liveRaw);
		s.sqlite
			.prepare(
				"INSERT INTO settings (key, value, updated_at) VALUES ('spam_blocklist', ?, ?)",
			)
			.run(liveRaw, s.now);
		s.sqlite
			.prepare(
				"INSERT INTO settings (key, value, updated_at) VALUES ('spam_link_threshold', '1', ?)",
			)
			.run(s.now);

		// Local dry-run with saved rules (clean)
		const clean = await s.request("/admin/api/ops/spam-test", {
			method: "POST",
			body: { body_md: "Hello https://ok.example" },
		});
		expect(clean.status).toBe(200);
		const cleanJson = (await clean.json()) as {
			ok: boolean;
			verdict: string;
			using_draft: boolean;
			checks: {
				form_ts: { status: string };
				link_count: { count: number; threshold: number; flagged: boolean };
				blocklist: { flagged: boolean };
			};
			classifier: { ran: boolean; skipped_reason: string };
		};
		expect(cleanJson.ok).toBe(true);
		expect(cleanJson.verdict).toBe("approved");
		expect(cleanJson.using_draft).toBe(false);
		expect(cleanJson.checks.form_ts.status).toBe("skipped");
		expect(cleanJson.checks.link_count).toEqual({
			count: 1,
			threshold: 1,
			flagged: false,
		});
		expect(cleanJson.checks.blocklist.flagged).toBe(false);
		expect(cleanJson.classifier.ran).toBe(false);

		// Unsaved draft rules match blocklist on body, name, and url + link threshold + first_comment
		const draft = await s.request("/admin/api/ops/spam-test", {
			method: "POST",
			body: {
				body_md: "Visit https://a.example and https://b.example for draftterm",
				author_name: "Alice",
				post_url: "https://example.com/post",
				is_first_comment: true,
				blocklist: "draftterm\nbadname\n*promo*",
				link_threshold: 1,
				honeypot_min_ms: 2500,
				first_comment_moderate: true,
			},
		});
		expect(draft.status).toBe(200);
		const draftJson = (await draft.json()) as {
			verdict: string;
			using_draft: boolean;
			reasons: string[];
			checks: {
				form_ts: { status: string; min_ms: number };
				link_count: { flagged: boolean };
				blocklist: { term: string; field: string; flagged: boolean };
				first_comment: { is_first: boolean; flagged: boolean };
			};
		};
		expect(draftJson.verdict).toBe("pending");
		expect(draftJson.using_draft).toBe(true);
		expect(draftJson.checks.form_ts.min_ms).toBe(2500);
		expect(draftJson.checks.link_count.flagged).toBe(true);
		expect(draftJson.checks.blocklist).toEqual({
			term: "draftterm",
			field: "body",
			flagged: true,
		});
		expect(draftJson.checks.first_comment).toEqual({
			is_first: true,
			flagged: true,
		});

		// Draft blocklist match on author_name and post_url
		const nameHit = await s.request("/admin/api/ops/spam-test", {
			method: "POST",
			body: {
				body_md: "Innocent text",
				author_name: "BadName",
				blocklist: "badname",
			},
		});
		expect((await nameHit.json()) as Record<string, unknown>).toMatchObject({
			verdict: "pending",
			checks: { blocklist: { term: "badname", field: "name", flagged: true } },
		});
		const urlHit = await s.request("/admin/api/ops/spam-test", {
			method: "POST",
			body: {
				body_md: "Innocent text",
				post_url: "https://example.com/big-promo-deal",
				blocklist: "*promo*",
			},
		});
		expect((await urlHit.json()) as Record<string, unknown>).toMatchObject({
			verdict: "pending",
			checks: { blocklist: { term: "*promo*", field: "url", flagged: true } },
		});

		// compileBlocklist memo must still match savedspam, not draftterm
		const memoTerms = compileBlocklist(liveRaw);
		expect(
			checkBlocklist(memoTerms, { body_md: "draftterm", author_name: "A" }),
		).toBeNull();
		expect(
			checkBlocklist(memoTerms, { body_md: "savedspam", author_name: "A" }),
		).toEqual({ term: "savedspam", field: "body" });

		// Zero moderation/settings/audit rows written during local dry-runs
		expect(
			s.sqlite.prepare("SELECT COUNT(*) AS n FROM comments").get(),
		).toEqual({ n: 0 });
		expect(
			s.sqlite.prepare("SELECT COUNT(*) AS n FROM spam_verdicts").get(),
		).toEqual({ n: 0 });
		expect(
			s.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log").get(),
		).toEqual({ n: 0 });
		expect(
			s.sqlite.prepare("SELECT COUNT(*) AS n FROM settings").get(),
		).toEqual({ n: 2 });
	});

	it("runs opt-in live Akismet classifier with is_test=1 and audits provider/verdict only", async () => {
		const s = setup({
			SPAM_PROVIDER: "akismet",
			AKISMET_API_KEY: "test-key",
			AKISMET_SITE_URL: "https://blog.example.com",
		});
		const origFetch = globalThis.fetch;
		let sentBody = "";
		globalThis.fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
			sentBody = String(init?.body ?? "");
			return new Response("true", {
				status: 200,
				headers: { "x-akismet-pro-tip": "discard" },
			});
		}) as typeof fetch;
		try {
			const res = await s.request("/admin/api/ops/spam-test", {
				method: "POST",
				body: {
					body_md: "Sensitive sample text https://a.example",
					author_name: "Secret Author",
					post_url: "https://blog.example.com/secret-post",
					provider_enabled: true,
					link_threshold: 0,
					run_classifier: true,
				},
			});
			expect(res.status).toBe(200);
			const json = (await res.json()) as {
				verdict: string;
				classifier: {
					ran: boolean;
					provider: string;
					verdict: string;
					reason: string;
					would_be_skipped_in_prod: boolean;
				};
			};
			expect(json.verdict).toBe("pending");
			expect(json.classifier).toEqual({
				ran: true,
				provider: "akismet",
				verdict: "spam",
				score: null,
				reason: "akismet.discard",
				would_be_skipped_in_prod: true,
			});
			const params = new URLSearchParams(sentBody);
			expect(params.get("is_test")).toBe("1");

			const audit = s.sqlite
				.prepare(
					"SELECT admin_id, action, meta FROM audit_log WHERE action = 'ops.spam_test_live'",
				)
				.get() as { admin_id: string; action: string; meta: string };
			expect(audit.admin_id).toBe(ADMIN_ID);
			expect(audit.meta).not.toContain("Sensitive sample text");
			expect(audit.meta).not.toContain("Secret Author");
			expect(audit.meta).not.toContain("secret-post");
			expect(JSON.parse(audit.meta)).toEqual({
				provider: "akismet",
				verdict: "spam",
			});
		} finally {
			globalThis.fetch = origFetch;
		}
	});

	it("enforces admin role, input validation, and rate limits", async () => {
		const s = setup({
			SPAM_PROVIDER: "akismet",
			AKISMET_API_KEY: "test-key",
			AKISMET_SITE_URL: "https://blog.example.com",
		});

		// Non-admin moderator -> 403
		const modRes = await s.request("/admin/api/ops/spam-test", {
			method: "POST",
			sid: MOD_SID,
			body: { body_md: "hello" },
		});
		expect(modRes.status).toBe(403);

		// Invalid post_url schemes / lengths
		for (const badUrl of [
			"javascript:alert(1)",
			"ftp://example.com/file",
			`https://example.com/${"a".repeat(2050)}`,
		]) {
			const res = await s.request("/admin/api/ops/spam-test", {
				method: "POST",
				body: { body_md: "hello", post_url: badUrl },
			});
			expect(res.status).toBe(400);
		}

		// Oversized blocklist and out-of-range link_threshold
		const bigBlock = await s.request("/admin/api/ops/spam-test", {
			method: "POST",
			body: { body_md: "hello", blocklist: "a".repeat(100_000) },
		});
		expect(bigBlock.status).toBe(400);

		const badThreshold = await s.request("/admin/api/ops/spam-test", {
			method: "POST",
			body: { body_md: "hello", link_threshold: -999 },
		});
		expect(badThreshold.status).toBe(400);

		// Global live classifier short burst limit (5/60s -> 6th returns 429)
		const origFetch = globalThis.fetch;
		globalThis.fetch = vi.fn(async () => new Response("false", { status: 200 })) as typeof fetch;
		try {
			let lastStatus = 0;
			for (let i = 0; i < 6; i++) {
				const res = await s.request("/admin/api/ops/spam-test", {
					method: "POST",
					body: {
						body_md: "hello",
						provider_enabled: true,
						run_classifier: true,
					},
				});
				lastStatus = res.status;
			}
			expect(lastStatus).toBe(429);
		} finally {
			globalThis.fetch = origFetch;
		}
	});
});
