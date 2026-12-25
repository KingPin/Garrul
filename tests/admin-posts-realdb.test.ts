/**
 * Real-SQLite tests for `/admin/posts` (Threads) management page and
 * `PATCH /admin/api/posts`.
 */
import { describe, expect, it } from "vitest";
import { ADMIN_ID, MOD_SID, adminHarness } from "./helpers/admin-sqlite";
import { adminListPosts } from "../src/db/queries";

const seeded = () => {
	const h = adminHarness();
	const run = (sql: string, ...args: unknown[]) =>
		h.sqlite.prepare(sql).run(...(args as never[]));
	run(
		`INSERT INTO posts (slug, title, url, created_at, closed, published_at)
		 VALUES ('blog/first', 'First Post', 'https://example.com/first', 1000, 0, 900)`,
	);
	run(
		`INSERT INTO posts (slug, title, url, created_at, closed, published_at)
		 VALUES ('blog/second', 'Second Post', NULL, 2000, 1, NULL)`,
	);
	return h;
};

describe("/admin/posts", () => {
	it("renders posts for admins (with Edit) and mods (without Edit)", async () => {
		const h = seeded();
		const adminRes = await h.request("/admin/posts");
		expect(adminRes.status).toBe(200);
		const adminHtml = await adminRes.text();
		expect(adminHtml).toContain("blog/first");
		expect(adminHtml).toContain("blog/second");
		expect(adminHtml).toContain('@click="openEdit(');
		expect(adminHtml).toContain('aria-label="Edit post metadata"');

		const modRes = await h.request("/admin/posts", { sid: MOD_SID });
		expect(modRes.status).toBe(200);
		const modHtml = await modRes.text();
		expect(modHtml).toContain("blog/first");
		expect(modHtml).not.toContain('@click="openEdit(');
		expect(modHtml).not.toContain('aria-label="Edit post metadata"');
	});

	it("forbids mods from editing post metadata", async () => {
		const h = seeded();
		const res = await h.request("/admin/api/posts", {
			method: "PATCH",
			sid: MOD_SID,
			body: { slug: "blog/first", title: "Hacked" },
		});
		expect(res.status).toBe(403);
	});

	it("allows admins to update title, url, and published_at and audits the change", async () => {
		const h = seeded();
		const res = await h.request("/admin/api/posts", {
			method: "PATCH",
			body: {
				slug: "blog/first",
				title: "Updated Title",
				url: "https://example.com/updated",
				published_at: "2026-05-01",
			},
		});
		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			ok: boolean;
			post: { title: string; url: string; published_at: number };
		};
		expect(json.ok).toBe(true);
		expect(json.post.title).toBe("Updated Title");
		expect(json.post.url).toBe("https://example.com/updated");
		expect(json.post.published_at).toBe(Date.parse("2026-05-01T00:00:00Z"));

		const audit = h.sqlite
			.prepare(
				"SELECT action, target_kind, target_id, admin_id FROM audit_log WHERE action = 'post.update'",
			)
			.get() as {
			action: string;
			target_kind: string;
			target_id: string;
			admin_id: string;
		};
		expect(audit).toEqual({
			action: "post.update",
			target_kind: "post",
			target_id: "blog/first",
			admin_id: ADMIN_ID,
		});
	});

	it("rejects non-http(s) URLs", async () => {
		const h = seeded();
		const res = await h.request("/admin/api/posts", {
			method: "PATCH",
			body: { slug: "blog/first", url: "javascript:alert(1)" },
		});
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: "invalid_url" });
	});

	it("filters and pages posts via posts_created_slug_idx", async () => {
		const h = seeded();
		const closedOnly = await adminListPosts(
			h.env.DB,
			{ closed: "yes" },
			10,
			null,
			null,
		);
		expect(closedOnly.map((p) => p.slug)).toEqual(["blog/second"]);
		const searched = await adminListPosts(
			h.env.DB,
			{ q: "First" },
			10,
			null,
			null,
		);
		expect(searched.map((p) => p.slug)).toEqual(["blog/first"]);

		const plan = (
			h.sqlite
				.prepare(
					"EXPLAIN QUERY PLAN SELECT slug, title, url, created_at, closed, published_at FROM posts ORDER BY created_at DESC, slug DESC LIMIT 51",
				)
				.all() as { detail: string }[]
		)
			.map((r) => r.detail)
			.join("\n");
		expect(plan).toContain("posts_created_slug_idx");
	});
});
