/**
 * Real-SQLite tests for `/admin/posts` (Threads) management page and
 * `PATCH /admin/api/posts`.
 */
import { describe, expect, it } from "vitest";
import { ADMIN_ID, MOD_SID, adminHarness } from "./helpers/admin-sqlite";
import { adminListPosts } from "../src/db/queries";

const seeded = () => {
	const h = adminHarness({ ALLOWED_ORIGINS: "https://example.com" });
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

	it("rejects non-http(s) URLs, rejects unlisted origins, and allows clearing", async () => {
		const h = seeded();
		const badScheme = await h.request("/admin/api/posts", {
			method: "PATCH",
			body: { slug: "blog/first", url: "javascript:alert(1)" },
		});
		expect(badScheme.status).toBe(400);
		expect(await badScheme.json()).toEqual({ error: "invalid_url" });

		const unlistedOrigin = await h.request("/admin/api/posts", {
			method: "PATCH",
			body: { slug: "blog/first", url: "https://evil.example/post" },
		});
		expect(unlistedOrigin.status).toBe(400);
		expect(await unlistedOrigin.json()).toEqual({
			error: "url_origin_not_allowed",
		});

		const cleared = await h.request("/admin/api/posts", {
			method: "PATCH",
			body: { slug: "blog/first", url: "" },
		});
		expect(cleared.status).toBe(200);
		const clearedJson = (await cleared.json()) as {
			post: { url: string | null };
		};
		expect(clearedJson.post.url).toBeNull();
	});

	it("preserves exact published_at on title-only PATCH and emits diff-only saveEdit", async () => {
		const h = seeded();
		const exactTs = Date.parse("2026-05-01T19:42:31.123Z");
		h.sqlite
			.prepare("UPDATE posts SET published_at = ? WHERE slug = 'blog/first'")
			.run(exactTs);

		const res = await h.request("/admin/api/posts", {
			method: "PATCH",
			body: { slug: "blog/first", title: "Renamed Only" },
		});
		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			post: { title: string; published_at: number };
		};
		expect(json.post.title).toBe("Renamed Only");
		expect(json.post.published_at).toBe(exactTs);

		const html = await (await h.request("/admin/posts")).text();
		expect(html).toContain("this.initialEdit = { title, url, published_at };");
		expect(html).toContain("if (this.edit.published_at !== this.initialEdit.published_at)");
		expect(html).toContain("if (Object.keys(body).length === 1)");
	});

	it("rejects out-of-range published_at and safely renders pre-existing invalid timestamps", async () => {
		const h = seeded();
		for (const bad of [9e15, 0, -1000, "2200-01-01", "1969-12-31"]) {
			const res = await h.request("/admin/api/posts", {
				method: "PATCH",
				body: { slug: "blog/first", published_at: bad },
			});
			expect(res.status, String(bad)).toBe(400);
			expect(await res.json()).toEqual({ error: "invalid_published_at" });
		}

		// Pre-existing out-of-range value must not throw RangeError on GET /admin/posts.
		h.sqlite
			.prepare("UPDATE posts SET published_at = 9000000000000000 WHERE slug = 'blog/first'")
			.run();
		const page = await h.request("/admin/posts");
		expect(page.status).toBe(200);
		expect(await page.text()).toContain("blog/first");
	});

	it("filters and pages posts via posts_created_slug_idx with row-value seek", async () => {
		const h = seeded();
		h.sqlite
			.prepare(
				`INSERT INTO posts (slug, title, url, created_at, closed, published_at)
				 VALUES ('blog/tie-a', 'Tie A', NULL, 2000, 0, NULL),
				        ('blog/tie-b', 'Tie B', NULL, 2000, 0, NULL)`,
			)
			.run();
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

		const page1 = await adminListPosts(h.env.DB, {}, 2, null, null);
		expect(page1.map((p) => p.slug)).toEqual(["blog/tie-b", "blog/tie-a"]);
		const last1 = page1[page1.length - 1]!;
		const page2 = await adminListPosts(
			h.env.DB,
			{},
			2,
			last1.created_at,
			last1.slug,
		);
		expect(page2.map((p) => p.slug)).toEqual(["blog/second", "blog/first"]);
		const last2 = page2[page2.length - 1]!;
		const page3 = await adminListPosts(
			h.env.DB,
			{},
			2,
			last2.created_at,
			last2.slug,
		);
		expect(page3).toEqual([]);

		const plan = (
			h.sqlite
				.prepare(
					"EXPLAIN QUERY PLAN SELECT slug, title, url, created_at, closed, published_at FROM posts WHERE (created_at, slug) < (?, ?) ORDER BY created_at DESC, slug DESC LIMIT 51",
				)
				.all(2000, "blog/tie-a") as { detail: string }[]
		)
			.map((r) => r.detail)
			.join("\n");
		expect(plan).toContain("SEARCH");
		expect(plan).toContain("posts_created_slug_idx");
		expect(plan).not.toContain("SCAN");
	});
});
