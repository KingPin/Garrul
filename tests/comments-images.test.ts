/**
 * Comment POST/PATCH with bucket images (Task 6): ownership, the per-comment
 * limit, the hold-for-approval setting, and the ledger written in one batch
 * with the comment. Real SQLite (every migration applied) through the
 * admin-sqlite D1 shim, whose batch() rolls back like D1's.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { comments } from "../src/routes/api.comments";
import { insertUpload } from "../src/db/uploads";
import { bustSettingsCache } from "../src/lib/settings";
import { ATTACH_WINDOW_MS } from "../src/lib/uploads";
import { t } from "../src/i18n";
import { installMockCaches, uninstallMockCaches } from "./helpers/mock-caches";
import { makeD1, makeKv } from "./helpers/admin-sqlite";
import type { Bindings } from "../src/index";

const MIGRATIONS_DIR = join(__dirname, "../src/db/migrations");

const SID = "a".repeat(64);
const SID2 = "b".repeat(64);
const SID_ADMIN = "c".repeat(64);
const USER = "01HU000000000000000000";
const OTHER = "01HU000000000000000001";
const ADMIN = "01HU0000000000000000AD";
const SLUG = "pics";
const ORIGIN = "https://img.example.com";

const K = (n: number): string => `i/${"A".repeat(20)}${String(n).padStart(2, "0")}.png`;
const img = (...keys: string[]): string => keys.map((k) => `![pic](${ORIGIN}/${k})`).join("\n\n");

const makeSessions = () => ({
	async get(key: string) {
		const userId =
			key === `sess:${SID}`
				? USER
				: key === `sess:${SID2}`
					? OTHER
					: key === `sess:${SID_ADMIN}`
						? ADMIN
						: null;
		return userId ? JSON.stringify({ user_id: userId, expires_at: 4_102_444_800_000 }) : null;
	},
	async put() {},
	async delete() {},
});

let sqlite: DatabaseSync;
let env: Bindings;
let db: { batch: (s: unknown[]) => Promise<unknown> };
let pending: Promise<unknown>[];

const execCtx = {
	waitUntil(p: Promise<unknown>) {
		pending.push(p);
	},
	passThroughOnException() {},
} as unknown as ExecutionContext;

beforeEach(async () => {
	installMockCaches();
	sqlite = new DatabaseSync(":memory:");
	for (const file of readdirSync(MIGRATIONS_DIR)
		.filter((f) => f.endsWith(".sql"))
		.sort()) {
		sqlite.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
	}
	const user = sqlite.prepare(
		`INSERT INTO users (id, provider, provider_id, name, email, is_admin, role, created_at)
		 VALUES (?, 'github', ?, ?, ?, 0, 'user', ?)`,
	);
	user.run(USER, "1", "Ann", "ann@example.com", 1_700_000_000_000);
	user.run(OTHER, "2", "Bob", "bob@example.com", 1_700_000_000_000);
	sqlite
		.prepare(
			`INSERT INTO users (id, provider, provider_id, name, email, is_admin, role, created_at)
			 VALUES (?, 'github', '3', 'Op', 'op@example.com', 1, 'admin', ?)`,
		)
		.run(ADMIN, 1_700_000_000_000);
	sqlite
		.prepare("INSERT INTO posts (slug, title, url, created_at) VALUES (?, ?, ?, ?)")
		.run(SLUG, "Pics", "https://blog.example/pics", 1_700_000_000_000);
	// A confirmed subscriber, so a published comment enqueues a notification row.
	sqlite
		.prepare(
			`INSERT INTO subscriptions (id, post_slug, email, token, created_at, confirmed_at)
			 VALUES ('s1', ?, 'sub@example.com', 'tok', 0, 0)`,
		)
		.run(SLUG);
	db = makeD1(sqlite);
	env = {
		DB: db,
		TREE_CACHE: makeKv(),
		SESSIONS: makeSessions(),
		ANALYTICS: { writeDataPoint() {} },
		ENV: "dev",
		EDIT_WINDOW_MINUTES: "15",
		IP_HASH_SECRET: "test-secret",
		SPAM_LINK_THRESHOLD: "-1",
		MODERATOR_EMAIL_ENABLED: "true",
		IMAGES: {},
		IMAGE_PUBLIC_URL: ORIGIN,
	} as unknown as Bindings;
	pending = [];
	await bustSettingsCache(env);
});
afterEach(() => {
	uninstallMockCaches();
	vi.unstubAllGlobals();
});

const app = new Hono<{ Bindings: Bindings }>().route("/", comments);

const send = async (
	method: string,
	path: string,
	body: Record<string, unknown>,
	opts: { sid?: string | null; env?: Bindings } = {},
) => {
	const sid = opts.sid === undefined ? SID : opts.sid;
	const res = await app.request(
		path,
		{
			method,
			headers: {
				"content-type": "application/json",
				...(sid ? { cookie: `garrul_sess=${sid}` } : {}),
			},
			body: JSON.stringify(body),
		},
		(opts.env ?? env) as unknown as Record<string, unknown>,
		execCtx,
	);
	await Promise.all(pending);
	return res;
};
const post = (body: string, opts?: { sid?: string | null; env?: Bindings }) =>
	send("POST", "/", { slug: SLUG, body }, opts);
const patch = (id: string, body: string, opts?: { sid?: string | null; env?: Bindings }) =>
	send("PATCH", `/${id}`, { body }, opts);

const setFlag = async (key: string, value: boolean) => {
	sqlite
		.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, 0)")
		.run(key, String(value));
	await bustSettingsCache(env);
};

const seedUpload = (key: string, userId = USER, createdAt = Date.now()) =>
	insertUpload(env.DB, {
		id: `u-${key}`,
		key,
		user_id: userId,
		content_type: "image/png",
		bytes: 10,
		created_at: createdAt,
	});

let seq = 0;
/** A live comment by USER with `keys` already attached in the ledger. */
const seedComment = (keys: string[] = [], status = "approved", userId = USER): string => {
	const id = `01HC00000000000000000000${String(seq++).padStart(2, "0")}`;
	sqlite
		.prepare(
			`INSERT INTO comments (id, post_slug, parent_id, user_id, body_md, body_html,
			   renderer_version, status, created_at, depth)
			 VALUES (?, ?, NULL, ?, ?, '', 4, ?, ?, 1)`,
		)
		.run(id, SLUG, userId, img(...keys) || "text", status, Date.now());
	for (const k of keys) {
		sqlite
			.prepare(
				`INSERT INTO uploads (id, key, user_id, comment_id, content_type, bytes, created_at)
				 VALUES (?, ?, ?, ?, 'image/png', 10, ?)`,
			)
			.run(`u-${k}`, k, userId, id, Date.now() - 2 * ATTACH_WINDOW_MS);
	}
	return id;
};

const ledger = () =>
	sqlite.prepare("SELECT key, comment_id, created_at FROM uploads ORDER BY key").all() as Array<{
		key: string;
		comment_id: string | null;
		created_at: number;
	}>;
const attached = (commentId: string) =>
	ledger()
		.filter((r) => r.comment_id === commentId)
		.map((r) => r.key);
const commentRows = () =>
	sqlite.prepare("SELECT id, status, body_md FROM comments ORDER BY rowid").all() as Array<{
		id: string;
		status: string;
		body_md: string;
	}>;
const count = (table: string) =>
	(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

/** Spy on batch; `before` runs once, ahead of the first batch, to stage a race. */
const hookBatch = (before?: () => Promise<unknown>) => {
	const calls: number[] = [];
	const orig = db.batch.bind(db);
	let hook = before;
	db.batch = async (stmts: unknown[]) => {
		calls.push(stmts.length);
		const h = hook;
		hook = undefined;
		if (h) await h();
		return orig(stmts);
	};
	return calls;
};

describe("POST /comments with images", () => {
	it("attaches the author's own uploads in one batch with the insert", async () => {
		await seedUpload(K(1));
		await seedUpload(K(2));
		const calls = hookBatch();
		const res = await post(img(K(1), K(2)));
		expect(res.status).toBe(201);
		const { comment } = (await res.json()) as { comment: { id: string; body_html: string } };
		expect(comment.body_html).toContain(`src="${ORIGIN}/${K(1)}"`);
		expect(attached(comment.id)).toEqual([K(1), K(2)]);
		// insert + one attach UPDATE + the guard
		expect(calls).toEqual([3]);
	});

	it.each([
		["another user's key", async () => seedUpload(K(1), OTHER)],
		["an unknown key", async () => {}],
		[
			"a swept key",
			async () => {
				await seedUpload(K(1));
				sqlite.prepare("DELETE FROM uploads").run();
			},
		],
		["an unattached key past the attach window", async () => seedUpload(K(1), USER, Date.now() - ATTACH_WINDOW_MS - 60_000)],
		["a key attached to another comment", async () => void seedComment([K(1)])],
	])("refuses %s with err.images.not_yours and writes no comment", async (_label, setup) => {
		await setup();
		const before = count("comments");
		const res = await post(img(K(1)));
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: t("err.images.not_yours") });
		expect(count("comments")).toBe(before);
	});

	it("refuses a fifth distinct image, counting a repeated image once", async () => {
		for (let i = 1; i <= 5; i++) await seedUpload(K(i));
		const five = await post(img(K(1), K(2), K(3), K(4), K(5)));
		expect(five.status).toBe(400);
		expect(await five.json()).toEqual({ error: t("err.images.too_many", { max: 4 }) });
		expect(count("comments")).toBe(0);

		const repeat = await post(img(K(1), K(2), K(3), K(4), K(1)));
		expect(repeat.status).toBe(201);
		expect(count("comments")).toBe(1);
	});

	it("lets exactly one of two posts racing for one key commit; the other gets 409", async () => {
		await seedUpload(K(1));
		let winner: Response | undefined;
		hookBatch(async () => {
			winner = await post(img(K(1)));
		});
		const loser = await post(img(K(1)));
		expect(winner?.status).toBe(201);
		expect(loser.status).toBe(409);
		expect(await loser.json()).toEqual({ error: t("err.images.conflict") });
		const rows = commentRows();
		expect(rows).toHaveLength(1);
		expect(attached(rows[0]?.id ?? "")).toEqual([K(1)]);
	});

	it("refuses an anonymous author's bucket image", async () => {
		await seedUpload(K(1));
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json({ success: true, hostname: "example.com" })),
		);
		const anonEnv = { ...env, TURNSTILE_SECRET: "secret" } as unknown as Bindings;
		const res = await send(
			"POST",
			"/",
			{ slug: SLUG, body: img(K(1)), name: "Guest", turnstile_token: "tok" },
			{ sid: null, env: anonEnv },
		);
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: t("err.images.not_yours") });
		expect(count("comments")).toBe(0);
	});

	describe("hold_image_comments", () => {
		it("holds an image comment with a clean verdict and notifies moderators, not subscribers", async () => {
			await setFlag("hold_image_comments", true);
			await seedUpload(K(1));
			const res = await post(img(K(1)));
			expect(res.status).toBe(201);
			expect(commentRows().map((r) => r.status)).toEqual(["pending"]);
			expect(count("notifications")).toBe(0);
			expect(count("moderator_notifications")).toBe(1);
		});

		it("publishes an admin's image comment and notifies subscribers", async () => {
			await setFlag("hold_image_comments", true);
			await seedUpload(K(1), ADMIN);
			const res = await post(img(K(1)), { sid: SID_ADMIN });
			expect(res.status).toBe(201);
			expect(commentRows().map((r) => r.status)).toEqual(["approved"]);
			expect(count("notifications")).toBe(1);
			expect(count("moderator_notifications")).toBe(0);
		});

		it("publishes a text-only comment and notifies subscribers (control)", async () => {
			await setFlag("hold_image_comments", true);
			const res = await post("just words");
			expect(res.status).toBe(201);
			expect(commentRows().map((r) => r.status)).toEqual(["approved"]);
			expect(count("notifications")).toBe(1);
			expect(count("moderator_notifications")).toBe(0);
		});

		it("publishes an image comment when the hold is off", async () => {
			await seedUpload(K(1));
			const res = await post(img(K(1)));
			expect(res.status).toBe(201);
			expect(commentRows().map((r) => r.status)).toEqual(["approved"]);
			expect(count("notifications")).toBe(1);
		});
	});
});

describe("PATCH /comments/:id with images", () => {
	it("runs guard, update, attach, detach and attach guard in one batch", async () => {
		const id = seedComment([K(1)]);
		await seedUpload(K(2));
		const calls = hookBatch();
		const res = await patch(id, img(K(2)));
		expect(res.status).toBe(200);
		expect(calls).toEqual([5]);
		expect(attached(id)).toEqual([K(2)]);
	});

	it("runs a text-only edit as guard, update and detach in one batch", async () => {
		const id = seedComment();
		const calls = hookBatch();
		const res = await patch(id, "still no pictures");
		expect(res.status).toBe(200);
		expect(calls).toEqual([3]);
		expect(commentRows()[0]?.body_md).toBe("still no pictures");
	});

	it("detaches a key a concurrent edit attached after a text-only edit's read", async () => {
		const id = seedComment();
		await seedUpload(K(1));
		// Edit A reads no attachments; edit B attaches K(1) before A's batch runs.
		const calls = hookBatch(async () => {
			expect((await patch(id, img(K(1)))).status).toBe(200);
		});
		expect((await patch(id, "text only")).status).toBe(200);
		expect(calls).toHaveLength(2);
		expect(commentRows()[0]?.body_md).toBe("text only");
		expect(attached(id)).toEqual([]);
	});

	it("refuses another user's key and keeps the old body", async () => {
		const id = seedComment();
		await seedUpload(K(1), OTHER);
		const res = await patch(id, img(K(1)));
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: t("err.images.not_yours") });
		expect(commentRows()[0]?.body_md).toBe("text");
	});

	it("refuses a fifth distinct image", async () => {
		const id = seedComment([K(1), K(2), K(3), K(4)]);
		await seedUpload(K(5));
		const res = await patch(id, img(K(1), K(2), K(3), K(4), K(5)));
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: t("err.images.too_many", { max: 4 }) });
	});

	it("detaches a removed key, restarting its clock, and lets a later edit re-add it", async () => {
		const id = seedComment([K(1), K(2)]);
		const t0 = Date.now();
		expect((await patch(id, img(K(2)))).status).toBe(200);
		const row = ledger().find((r) => r.key === K(1));
		expect(row?.comment_id).toBeNull();
		expect(row?.created_at).toBeGreaterThanOrEqual(t0);
		expect(attached(id)).toEqual([K(2)]);

		expect((await patch(id, img(K(1), K(2)))).status).toBe(200);
		expect(attached(id)).toEqual([K(1), K(2)]);
	});

	it("detaches the last image when it is removed", async () => {
		const id = seedComment([K(1)]);
		expect((await patch(id, "no picture now")).status).toBe(200);
		expect(attached(id)).toEqual([]);
	});

	it("with no origin, saves the edit and leaves the ledger attached", async () => {
		const id = seedComment([K(1)]);
		const calls = hookBatch();
		const noOrigin = { ...env, IMAGES: undefined } as unknown as Bindings;
		const res = await patch(id, `${img(K(1))}\n\nedited`, { env: noOrigin });
		expect(res.status).toBe(200);
		expect(calls).toEqual([]);
		expect(commentRows()[0]?.body_md).toContain("edited");
		expect(attached(id)).toEqual([K(1)]);
	});

	it("edits an image comment while uploads are switched off (env, not the flag, decides)", async () => {
		await setFlag("image_uploads_enabled", false);
		const id = seedComment([K(1)]);
		const res = await patch(id, `${img(K(1))}\n\nedited`);
		expect(res.status).toBe(200);
		const { comment } = (await res.json()) as { comment: { body_html: string } };
		expect(comment.body_html).toContain(`src="${ORIGIN}/${K(1)}"`);
		expect(attached(id)).toEqual([K(1)]);
	});

	describe("hold_image_comments", () => {
		it("sends an approved comment to pending when an edit adds an image, and notifies moderators", async () => {
			const id = seedComment();
			await seedUpload(K(1));
			await setFlag("hold_image_comments", true);
			const res = await patch(id, img(K(1)));
			expect(res.status).toBe(200);
			expect(commentRows()[0]?.status).toBe("pending");
			expect(count("moderator_notifications")).toBe(1);
		});

		it("keeps an edit that adds an image held when a moderator approves the old text mid-edit", async () => {
			const id = seedComment([], "pending");
			await seedUpload(K(1));
			await setFlag("hold_image_comments", true);
			hookBatch(async () => {
				sqlite.prepare("UPDATE comments SET status = 'approved' WHERE id = ?").run(id);
			});
			const res = await patch(id, img(K(1)));
			expect(res.status).toBe(200);
			expect(commentRows()[0]?.status).toBe("pending");
			expect(attached(id)).toEqual([K(1)]);
		});

		it("lets a text-only edit keep an approval that lands mid-edit", async () => {
			const id = seedComment([K(1)], "pending");
			await setFlag("hold_image_comments", true);
			hookBatch(async () => {
				sqlite.prepare("UPDATE comments SET status = 'approved' WHERE id = ?").run(id);
			});
			const res = await patch(id, `${img(K(1))}\n\nnew words`);
			expect(res.status).toBe(200);
			expect(commentRows()[0]?.status).toBe("approved");
		});

		it("keeps an admin's comment approved when an edit adds an image", async () => {
			const id = seedComment([], "approved", ADMIN);
			await seedUpload(K(1), ADMIN);
			await setFlag("hold_image_comments", true);
			const res = await patch(id, img(K(1)), { sid: SID_ADMIN });
			expect(res.status).toBe(200);
			expect(commentRows()[0]?.status).toBe("approved");
			expect(attached(id)).toEqual([K(1)]);
			expect(count("moderator_notifications")).toBe(0);
		});

		it.each([
			["keeps", () => `${img(K(1))}\n\nnew words`],
			["removes", () => "image gone"],
		])("leaves the status alone when an edit %s an image", async (_label, body) => {
			const id = seedComment([K(1)]);
			await setFlag("hold_image_comments", true);
			const res = await patch(id, body());
			expect(res.status).toBe(200);
			expect(commentRows()[0]?.status).toBe("approved");
			expect(count("moderator_notifications")).toBe(0);
		});
	});

	it.each(["deleted", "spam"])(
		"fails as a whole when a moderator marks the comment %s mid-edit",
		async (status) => {
			const id = seedComment([K(1)]);
			await seedUpload(K(2));
			// Snapshot after the moderator's write: a delete detaches the comment's
			// rows itself (0035's trigger), and the failed edit must change nothing more.
			let before = ledger();
			hookBatch(async () => {
				sqlite.prepare("UPDATE comments SET status = ? WHERE id = ?").run(status, id);
				before = ledger();
			});
			const res = await patch(id, img(K(2)));
			expect(res.status).toBe(404);
			expect(await res.json()).toEqual({ error: t("err.not_found") });
			expect(commentRows()[0]).toMatchObject({ status, body_md: img(K(1)) });
			expect(ledger()).toEqual(before);
		},
	);

	it("leaves the ledger matching the body of the edit that committed last", async () => {
		const id = seedComment([K(1)]);
		await seedUpload(K(2));
		await seedUpload(K(3));
		// Edit A reads first but its batch waits until edit B has fully committed.
		hookBatch(async () => {
			expect((await patch(id, img(K(1), K(3)))).status).toBe(200);
		});
		expect((await patch(id, img(K(2)))).status).toBe(200);
		expect(commentRows()[0]?.body_md).toBe(img(K(2)));
		expect(attached(id)).toEqual([K(2)]);
	});
});
