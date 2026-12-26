import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	editGuardStmt,
	getComment,
	updateCommentBodyStmt,
} from "../src/db/queries";
import type { Bindings } from "../src/index";
import { renderCommentDetail } from "../src/admin-ui/pages/comment-detail";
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

		// Author GET /source -> 403 redacted_by_moderator
		const srcRes = await s.publicReq("/api/v1/comments/c-pub/source", {
			sid: AUTHOR_SID,
		});
		expect(srcRes.status).toBe(403);
		expect(await srcRes.json()).toEqual({ error: "redacted_by_moderator" });

		// Author PATCH -> 403 redacted_by_moderator
		const patchRes = await s.publicReq("/api/v1/comments/c-pub", {
			method: "PATCH",
			sid: AUTHOR_SID,
			body: { body: "restore original" },
		});
		expect(patchRes.status).toBe(403);
		expect(await patchRes.json()).toEqual({ error: "redacted_by_moderator" });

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
});
