/** Image release on delete, the bulk path, and the orphan sweep, against real SQLite and the R2 stub. */
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findOwnedAttachable } from "../src/db/uploads";
import { insertUpload } from "./helpers/uploads";
import { eraseUserData } from "../src/db/queries";
import { releaseDeletedImages, runImageSweep } from "../src/lib/image-sweep";
import { moderateComment, moderateThread } from "../src/lib/moderation";
import { ORPHAN_TTL_MS } from "../src/lib/uploads";
import { comments } from "../src/routes/api.comments";
import { ADMIN_ID, ADMIN_SID, adminHarness } from "./helpers/admin-sqlite";
import { installMockCaches, uninstallMockCaches } from "./helpers/mock-caches";
import { makeR2 } from "./helpers/r2";

const NOW = 1_800_000_000_000;
const K = (n: number) => `i/${String(n).padStart(22, "a")}.png`;

beforeEach(() => {
	installMockCaches();
});
afterEach(() => uninstallMockCaches());

const setup = () => {
	const r2 = makeR2();
	const h = adminHarness({ IMAGES: r2.bucket });
	h.sqlite.exec(
		"INSERT INTO users (id, provider, provider_id, name, created_at) VALUES ('u1', 'github', '9', 'Ann', 1)",
	);
	h.sqlite.exec("INSERT INTO posts (slug, title, url, created_at) VALUES ('p', 'P', NULL, 1)");
	const addComment = (id: string, status = "approved", parent: string | null = null) =>
		h.sqlite
			.prepare(
				`INSERT INTO comments (id, post_slug, parent_id, user_id, body_md, body_html, status, created_at, depth)
				 VALUES (?, 'p', ?, 'u1', 'x', '<p>x</p>', ?, 1, ?)`,
			)
			.run(id, parent, status, parent ? 2 : 1);
	// An upload row plus its object; attached to `commentId` when given.
	const addUpload = async (n: number, commentId: string | null, createdAt = NOW) => {
		await insertUpload(h.env.DB, {
			id: `id${n}`,
			key: K(n),
			user_id: "u1",
			content_type: "image/png",
			bytes: 3,
			created_at: createdAt,
		});
		await r2.bucket.put(K(n), new Uint8Array([1, 2, 3]));
		if (commentId)
			h.sqlite.prepare("UPDATE uploads SET comment_id = ? WHERE id = ?").run(commentId, `id${n}`);
	};
	const rows = () =>
		(h.sqlite.prepare("SELECT id FROM uploads ORDER BY id").all() as { id: string }[]).map((r) => r.id);
	// Delete the way every app path does, with an UPDATE, so the trigger fires.
	const del = (id: string) => h.sqlite.prepare("UPDATE comments SET status = 'deleted' WHERE id = ?").run(id);
	const attachedTo = (id: string) =>
		(h.sqlite.prepare("SELECT COUNT(*) AS n FROM uploads WHERE comment_id = ?").get(id) as { n: number }).n;
	return { r2, h, addComment, addUpload, rows, del, attachedTo };
};

type S = ReturnType<typeof setup>;

const act = (s: S, id: string, action: "delete" | "spam", executionCtx?: { waitUntil(p: Promise<unknown>): void }) =>
	moderateComment({
		env: s.h.env,
		executionCtx,
		reqUrl: "http://localhost/x",
		adminId: ADMIN_ID,
		commentId: id,
		action,
	});

describe("moderateComment", () => {
	it("delete removes the comment's objects and rows, keeps other comments' files", async () => {
		const s = setup();
		s.addComment("c1");
		s.addComment("c2");
		await s.addUpload(1, "c1");
		await s.addUpload(2, "c2");
		expect((await act(s, "c1", "delete")).ok).toBe(true);
		expect([...s.r2.objects.keys()]).toEqual([K(2)]);
		expect(s.rows()).toEqual(["id2"]);
	});

	it("hands the release to waitUntil when there is a context", async () => {
		const s = setup();
		s.addComment("c1");
		await s.addUpload(1, "c1");
		const waited: Promise<unknown>[] = [];
		await act(s, "c1", "delete", { waitUntil: (p) => void waited.push(p) });
		expect(waited.length).toBeGreaterThan(0);
		await Promise.all(waited);
		expect(s.rows()).toEqual([]);
	});

	it("an R2 failure still returns ok and leaves the rows for the sweep", async () => {
		const s = setup();
		s.addComment("c1");
		await s.addUpload(1, "c1");
		s.r2.failDeletes(true);
		expect((await act(s, "c1", "delete")).ok).toBe(true);
		expect(s.rows()).toEqual(["id1"]);
		s.r2.failDeletes(false);
		expect(await runImageSweep(s.h.env, NOW)).toBe(1);
		expect(s.rows()).toEqual([]);
		expect(s.r2.objects.size).toBe(0);
	});

	it("spam keeps the files, for a comment and for a thread", async () => {
		const s = setup();
		s.addComment("c1");
		s.addComment("c2", "approved", "c1");
		await s.addUpload(1, "c1");
		await s.addUpload(2, "c2");
		await act(s, "c1", "spam");
		await moderateThread({
			env: s.h.env,
			executionCtx: undefined,
			reqUrl: "http://localhost/x",
			adminId: ADMIN_ID,
			commentId: "c1",
		});
		expect(s.rows()).toEqual(["id1", "id2"]);
		expect(s.r2.objects.size).toBe(2);
	});
});

describe("author delete route", () => {
	it("releases the files", async () => {
		const s = setup();
		s.addComment("c1");
		await s.addUpload(1, "c1");
		const app = new Hono().route("/", comments);
		const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
		const res = await app.request(
			"/c1",
			{ method: "DELETE", headers: { cookie: `__Host-garrul_sess=${ADMIN_SID}`, origin: "http://localhost" } },
			s.h.env as unknown as Record<string, unknown>,
			ctx,
		);
		expect(res.status).toBe(200);
		await vi.waitFor(() => expect(s.rows()).toEqual([]));
		expect(s.r2.objects.size).toBe(0);
	});
});

describe("bulk delete", () => {
	it("releases every selected comment's files with one listing query", async () => {
		const s = setup();
		for (const id of ["c1", "c2", "c3"]) s.addComment(id);
		await s.addUpload(1, "c1");
		await s.addUpload(2, "c2");
		await s.addUpload(3, "c3");
		const prep = vi.spyOn(s.h.env.DB, "prepare");
		const res = await s.h.request("/admin/api/comments/bulk", {
			method: "POST",
			body: { ids: ["c1", "c2"], action: "delete" },
		});
		expect(res.status).toBe(200);
		await vi.waitFor(() => expect(s.rows()).toEqual(["id3"]));
		expect([...s.r2.objects.keys()]).toEqual([K(3)]);
		const listings = prep.mock.calls.filter(([sql]) => /FROM uploads\s+WHERE comment_id IS NULL/.test(String(sql)));
		expect(listings).toHaveLength(1);
	});

	it("bulk spam keeps files", async () => {
		const s = setup();
		s.addComment("c1");
		await s.addUpload(1, "c1");
		await s.h.request("/admin/api/comments/bulk", { method: "POST", body: { ids: ["c1"], action: "spam" } });
		expect(s.rows()).toEqual(["id1"]);
	});
});

describe("uploads_release_on_delete trigger", () => {
	it("detaches a deleted comment's rows with a zero clock, so they can't be re-claimed", async () => {
		const s = setup();
		s.addComment("c1");
		await s.addUpload(1, "c1");
		s.del("c1");
		expect(s.h.sqlite.prepare("SELECT comment_id, created_at FROM uploads").get()).toEqual({
			comment_id: null,
			created_at: 0,
		});
		expect(await findOwnedAttachable(s.h.env.DB, "u1", [K(1)], null, NOW)).toEqual([]);
	});

	it("leaves rows attached when a comment turns spam, pending or approved", async () => {
		const s = setup();
		s.addComment("c1");
		await s.addUpload(1, "c1");
		for (const st of ["spam", "pending", "approved"])
			s.h.sqlite.prepare("UPDATE comments SET status = ? WHERE id = 'c1'").run(st);
		expect(s.attachedTo("c1")).toBe(1);
	});

	it("erase with redacted bodies detaches every file of the user", async () => {
		const s = setup();
		s.addComment("c1");
		s.addComment("c2", "deleted");
		await s.addUpload(1, "c1");
		await eraseUserData(s.h.env.DB, { id: "u1", email: null, placeholderName: "x", redactBodies: true, now: NOW });
		expect(s.attachedTo("c1")).toBe(0);
		expect(await runImageSweep(s.h.env, NOW)).toBe(1);
		expect(s.r2.objects.size).toBe(0);
	});
});

describe("releaseDeletedImages / runImageSweep", () => {
	it("releases more than one sweep batch at once (bulk delete)", async () => {
		const s = setup();
		for (let i = 0; i < 130; i++) {
			s.addComment(`c${i}`);
			await s.addUpload(i, `c${i}`);
		}
		for (let i = 0; i < 130; i++) s.del(`c${i}`);
		expect(await releaseDeletedImages(s.h.env)).toBe(130);
		expect(s.rows()).toEqual([]);
	});

	it("is a no-op without IMAGES", async () => {
		const s = setup();
		s.addComment("c1");
		await s.addUpload(1, "c1");
		s.del("c1");
		const env = { DB: s.h.env.DB } as Parameters<typeof runImageSweep>[0];
		expect(await runImageSweep(env, NOW)).toBe(0);
		expect(await releaseDeletedImages(env)).toBe(0);
		expect(s.rows()).toEqual(["id1"]);
	});

	it("returns 0 and keeps rows when the R2 delete fails", async () => {
		const s = setup();
		s.addComment("c1");
		await s.addUpload(1, "c1");
		s.del("c1");
		s.r2.failDeletes(true);
		expect(await runImageSweep(s.h.env, NOW)).toBe(0);
		expect(s.rows()).toEqual(["id1"]);
	});

	it("sweeps in batches of 100", async () => {
		const s = setup();
		s.addComment("c1");
		for (let i = 0; i < 130; i++) await s.addUpload(i, "c1");
		s.del("c1");
		expect(await runImageSweep(s.h.env, NOW)).toBe(100);
		expect(await runImageSweep(s.h.env, NOW)).toBe(30);
		expect(s.r2.objects.size).toBe(0);
	});

	it("race: a 23h30m unattached row is neither attachable nor swept; at 24h+1ms it is swept, still unattachable", async () => {
		const s = setup();
		s.addComment("c1");
		await s.addUpload(1, null, NOW);
		const at = (ms: number) => NOW + ms;
		const early = at(23.5 * 3_600_000);
		expect(await findOwnedAttachable(s.h.env.DB, "u1", [K(1)], null, early)).toEqual([]);
		expect(await runImageSweep(s.h.env, early)).toBe(0);
		expect(s.rows()).toEqual(["id1"]);
		const late = at(ORPHAN_TTL_MS + 1);
		expect(await findOwnedAttachable(s.h.env.DB, "u1", [K(1)], null, late)).toEqual([]);
		expect(await runImageSweep(s.h.env, late)).toBe(1);
		expect(s.rows()).toEqual([]);
	});

	it("erase: sweep at now+24h+1ms removes redacted-comment files and unattached uploads", async () => {
		const s = setup();
		s.addComment("c1");
		await s.addUpload(1, "c1");
		s.del("c1"); // what redactBodies leaves behind
		await s.addUpload(2, null);
		expect(await runImageSweep(s.h.env, NOW + ORPHAN_TTL_MS + 1)).toBe(2);
		expect(s.rows()).toEqual([]);
		expect(s.r2.objects.size).toBe(0);
	});

	it("keeps files of a kept (non-redacted) comment", async () => {
		const s = setup();
		s.addComment("c1");
		await s.addUpload(1, "c1");
		expect(await runImageSweep(s.h.env, NOW + ORPHAN_TTL_MS + 1)).toBe(0);
		expect(s.rows()).toEqual(["id1"]);
	});
});
