/**
 * Rerender under renderer v4: a comment renders only the image keys the ledger
 * attaches to it, and a write never overwrites an edit saved after the read.
 * The wrangler script's decisions live in pure helpers, tested here without
 * wrangler.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { groupKeysByComment, rerenderBatch } from "../src/db/rerender";
import { CURRENT_RENDERER_VERSION } from "../src/lib/markdown";
import { STALE_WITH_UPLOADS_SQL, imagePreflightError, resolveImageOrigin, updateSql } from "../scripts/rerender";
import { ADMIN_ID, adminHarness } from "./helpers/admin-sqlite";
import { installMockCaches, uninstallMockCaches } from "./helpers/mock-caches";

beforeEach(() => installMockCaches());
afterEach(() => uninstallMockCaches());

const O = "https://img.example.com";
const K = "i/AAAAAAAAAAAAAAAAAAAAAA.webp";
const K2 = "i/BBBBBBBBBBBBBBBBBBBBBB.png";

const seed = (h: ReturnType<typeof adminHarness>) => {
	h.sqlite.prepare("INSERT INTO posts (slug, title, url, created_at) VALUES ('p', 'P', NULL, 1)").run();
	const ins = h.sqlite.prepare(
		`INSERT INTO comments (id, post_slug, parent_id, user_id, body_md, body_html,
		                       renderer_version, status, ip_hash, user_agent, created_at, depth)
		 VALUES (?, 'p', NULL, ?, ?, 'stale', 3, 'approved', 'h', 'ua', ?, 0)`,
	);
	// owner and copycat use the same key; only owner holds it in the ledger.
	ins.run("owner", ADMIN_ID, `![mine](${O}/${K})`, 1);
	ins.run("copycat", ADMIN_ID, `![theirs](${O}/${K})`, 2);
	// An imported or feature-off body naming a valid bucket URL with no ledger row.
	ins.run("imported", ADMIN_ID, `![old](${O}/${K2})`, 3);
	h.sqlite
		.prepare(
			`INSERT INTO uploads (id, key, user_id, comment_id, content_type, bytes, created_at)
			 VALUES ('u1', ?, ?, 'owner', 'image/webp', 10, 1)`,
		)
		.run(K, ADMIN_ID);
};

const bodies = (h: ReturnType<typeof adminHarness>) =>
	Object.fromEntries(
		(h.sqlite.prepare("SELECT id, body_html FROM comments").all() as Array<{ id: string; body_html: string }>).map(
			(r) => [r.id, r.body_html],
		),
	);

describe("rerenderBatch with an image origin", () => {
	it("renders only the keys the ledger attaches to each comment", async () => {
		const h = adminHarness();
		seed(h);
		const r = await rerenderBatch(h.env.DB, 10, null, O);
		expect(r.processed).toBe(3);
		const b = bodies(h);
		expect(b.owner).toBe(`<p><img src="${O}/${K}" alt="mine" loading="lazy" decoding="async"></p>`);
		expect(b.copycat).not.toContain("<img");
		expect(b.imported).not.toContain("<img");
	});

	it("renders no images without an origin", async () => {
		const h = adminHarness();
		seed(h);
		await rerenderBatch(h.env.DB, 10, null);
		expect(Object.values(bodies(h)).some((html) => html.includes("<img"))).toBe(false);
	});

	it("passes the configured origin from the admin rerender route", async () => {
		const h = adminHarness({ IMAGES: {}, IMAGE_PUBLIC_URL: O });
		seed(h);
		const res = await h.request("/admin/api/ops/rerender", { method: "POST", body: { batch: 10 } });
		expect(((await res.json()) as { processed: number }).processed).toBe(3);
		const b = bodies(h);
		expect(b.owner).toContain("<img");
		expect(b.copycat).not.toContain("<img");
	});

	it("does not overwrite an edit committed between the read and the write", async () => {
		const h = adminHarness();
		seed(h);
		const db = h.env.DB as unknown as { prepare(sql: string): { all(): Promise<unknown> } };
		const prepare = db.prepare.bind(db);
		const raced = {
			...db,
			batch: (h.env.DB as unknown as { batch: unknown }).batch,
			prepare(sql: string) {
				const stmt = prepare(sql);
				if (!sql.includes("SELECT id, body_md")) return stmt;
				const all = stmt.all.bind(stmt);
				stmt.all = async () => {
					const out = await all();
					h.sqlite
						.prepare("UPDATE comments SET body_html = 'edited', renderer_version = ? WHERE id = 'owner'")
						.run(CURRENT_RENDERER_VERSION);
					return out;
				};
				return stmt;
			},
		};
		await rerenderBatch(raced as unknown as D1Database, 10, null, O);
		expect(bodies(h).owner).toBe("edited");
	});
});

describe("groupKeysByComment", () => {
	it("groups keys per comment and skips unattached rows", () => {
		const g = groupKeysByComment([
			{ comment_id: "a", key: K },
			{ comment_id: "a", key: K2 },
			{ comment_id: "b", key: K2 },
			{ comment_id: null, key: "i/CCCCCCCCCCCCCCCCCCCCCC.gif" },
		]);
		expect([...g.keys()].sort()).toEqual(["a", "b"]);
		expect(g.get("a")).toEqual(new Set([K, K2]));
		expect(g.get("b")).toEqual(new Set([K2]));
	});
});

describe("scripts/rerender.ts helpers", () => {
	it("takes the origin from --image-origin over IMAGE_PUBLIC_URL and normalises it", () => {
		expect(resolveImageOrigin(["--image-origin", `${O}/`], { IMAGE_PUBLIC_URL: "https://other.example" }).origin).toBe(
			O,
		);
		expect(resolveImageOrigin([], { IMAGE_PUBLIC_URL: `${O}/` }).origin).toBe(O);
		expect(resolveImageOrigin([], {}).origin).toBeUndefined();
	});

	it("rejects an invalid origin instead of dropping images silently", () => {
		const r = resolveImageOrigin(["--image-origin", "http://img.example.com"], {});
		expect(r.origin).toBeUndefined();
		expect(r.error).toBeTruthy();
		expect(resolveImageOrigin(["--image-origin"], {}).error).toBeTruthy();
	});

	it("--no-images wins over any origin", () => {
		expect(resolveImageOrigin(["--no-images"], { IMAGE_PUBLIC_URL: O })).toEqual({ origin: undefined, noImages: true });
	});

	it("counts only stale comments that own a ledger row, not bodies that merely contain ![", () => {
		const h = adminHarness();
		seed(h);
		const count = () => (h.sqlite.prepare(STALE_WITH_UPLOADS_SQL).get() as { n: number }).n;
		// owner has an uploads row; copycat and imported contain "![" but have none.
		expect(count()).toBe(1);
		expect(imagePreflightError(count(), undefined, false)).not.toBeNull();
		// Already current: not stale, so not counted.
		h.sqlite.prepare("UPDATE comments SET renderer_version = ? WHERE id = 'owner'").run(CURRENT_RENDERER_VERSION);
		expect(count()).toBe(0);
		// Stale again but with no ledger row: "![" alone never stops the run.
		h.sqlite.prepare("UPDATE comments SET renderer_version = 3 WHERE id = 'owner'").run();
		h.sqlite.prepare("DELETE FROM uploads").run();
		expect(count()).toBe(0);
		expect(imagePreflightError(count(), undefined, false)).toBeNull();
	});

	it("stops before writing when stale comments own uploads and no origin was given", () => {
		const msg = imagePreflightError(2, undefined, false);
		expect(msg).toContain("--image-origin");
		expect(msg).toContain("IMAGE_PUBLIC_URL");
		expect(msg).toContain("--no-images");
		expect(imagePreflightError(0, undefined, false)).toBeNull();
		expect(imagePreflightError(2, O, false)).toBeNull();
		expect(imagePreflightError(2, undefined, true)).toBeNull();
	});

	it("writes only rows still below the current version", () => {
		const sql = updateSql("it's", "<p>x</p>");
		expect(sql).toMatch(new RegExp(`WHERE id = 'it''s' AND renderer_version < ${CURRENT_RENDERER_VERSION}$`));
	});
});
