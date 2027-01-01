/**
 * Editing and deleting an anonymous comment with the token its POST returned.
 *
 * This is an authorization contract, so most of it is refusals: the ghost user
 * behind an anonymous comment is shared by everyone on the same IP who types
 * the same name, and none of them may touch a comment they can't prove is
 * theirs. Driven through the real routes on real SQLite; only siteverify is
 * stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { comments } from "../src/routes/api.comments";
import { corsAndCsrf } from "../src/lib/cors";
import { GUEST_EDIT_HEADER, signGuestEdit } from "../src/lib/guest-edit";
import { installMockCaches, uninstallMockCaches } from "./helpers/mock-caches";
import { makeD1 as sqliteD1 } from "./helpers/admin-sqlite";
import type { Bindings } from "../src/index";

const MIGRATIONS_DIR = join(__dirname, "../src/db/migrations");
const SECRET = "test-jwt-secret";
const SLUG = "hello";
const SID = "a".repeat(64);
const SIGNED_IN = "01HU00000000000000SIGNED";
const IP = "203.0.113.7";

let sqlite: DatabaseSync;
let env: Record<string, unknown>;
let sql: string[];

const execCtx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

const call = (
	method: string,
	path: string,
	opts: { token?: string; cookie?: boolean; body?: unknown; ip?: string } = {},
) =>
	new Hono<{ Bindings: Bindings }>().route("/", comments).request(
		path,
		{
			method,
			headers: {
				"cf-connecting-ip": opts.ip ?? IP,
				...(opts.body ? { "content-type": "application/json" } : {}),
				...(opts.token ? { [GUEST_EDIT_HEADER]: opts.token } : {}),
				...(opts.cookie ? { cookie: `__Host-garrul_sess=${SID}; garrul_sess=${SID}` } : {}),
			},
			...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
		},
		env,
		execCtx,
	);

type Posted = { comment: { id: string }; edit_token?: string };
const post = async (name = "Ada", opts: { cookie?: boolean; ip?: string } = {}): Promise<Posted> => {
	// Fresh rate-limit counters: one post per 10 seconds is not what's under test.
	installMockCaches();
	const res = await call("POST", "/", {
		...opts,
		body: { slug: SLUG, name, body: "frist", turnstile_token: "ok" },
	});
	expect(res.status).toBe(201);
	return (await res.json()) as Posted;
};
const row = (id: string) =>
	sqlite.prepare("SELECT body_md, status, deleted_by FROM comments WHERE id = ?").get(id) as {
		body_md: string;
		status: string;
		deleted_by: string | null;
	};
const age = (id: string, minutes: number) =>
	sqlite
		.prepare("UPDATE comments SET created_at = created_at - ? WHERE id = ?")
		.run(minutes * 60_000, id);

beforeEach(() => {
	installMockCaches();
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => Response.json({ success: true, hostname: "example.com" })),
	);
	sqlite = new DatabaseSync(":memory:");
	for (const f of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort()) {
		sqlite.exec(readFileSync(join(MIGRATIONS_DIR, f), "utf8"));
	}
	sqlite
		.prepare(
			`INSERT INTO users (id, provider, provider_id, name, is_admin, role, created_at)
			 VALUES (?, 'github', 'gh-1', 'Signed In', 0, 'user', 0)`,
		)
		.run(SIGNED_IN);
	sql = [];
	const db = sqliteD1(sqlite);
	const prepare = db.prepare;
	// The admin helper's batch runs every statement as a write; answer reads
	// with rows, as comments-delete-thread.test.ts does.
	db.prepare = (q: string) => {
		sql.push(q);
		return Object.assign(prepare(q), { sql: q });
	};
	db.batch = async (stmts: { sql: string; all(): unknown; run(): unknown }[]) => {
		const out = [];
		for (const s of stmts)
			out.push(await (/^\s*(INSERT|UPDATE|DELETE)/i.test(s.sql) ? s.run() : s.all()));
		return out;
	};
	env = {
		DB: db,
		TREE_CACHE: { get: async () => null, put: async () => {}, delete: async () => {} },
		SESSIONS: {
			get: async (key: string) =>
				key === `sess:${SID}`
					? JSON.stringify({ user_id: SIGNED_IN, expires_at: 4_102_444_800_000 })
					: null,
			put: async () => {},
			delete: async () => {},
		},
		ANALYTICS: { writeDataPoint() {} },
		ENV: "dev",
		IP_HASH_SECRET: "test-ip-secret",
		JWT_SECRET: SECRET,
		TURNSTILE_SECRET: "ts",
		TURNSTILE_SITE_KEY: "ts",
	};
});
afterEach(() => {
	uninstallMockCaches();
	vi.unstubAllGlobals();
});

describe("the token a POST returns", () => {
	it("comes back to an anonymous author, outside the public comment shape", async () => {
		const res = await post();
		expect(res.edit_token).toBe(await signGuestEdit(SECRET, res.comment.id));
		expect(res.comment).not.toHaveProperty("edit_token");
	});

	it("is not minted for a session", async () => {
		expect(await post("", { cookie: true })).not.toHaveProperty("edit_token");
	});

	it("is not minted when editing is switched off", async () => {
		env.EDIT_WINDOW_MINUTES = "0";
		expect(await post()).not.toHaveProperty("edit_token");
	});

	it("is never in the public list", async () => {
		const { edit_token } = await post();
		const list = await (await call("GET", `/?slug=${SLUG}`)).text();
		expect(list).toContain("frist");
		expect(list).not.toContain(edit_token);
	});
});

describe("with the token", () => {
	it("loads the source, saves an edit and deletes", async () => {
		const { comment, edit_token: token = "" } = await post();
		const src = await call("GET", `/${comment.id}/source`, { token });
		expect(await src.json()).toEqual({ body_md: "frist" });

		const edit = await call("PATCH", `/${comment.id}`, { token, body: { body: "first" } });
		expect(edit.status).toBe(200);
		expect(row(comment.id).body_md).toBe("first");

		const del = await call("DELETE", `/${comment.id}`, { token });
		expect(del.status).toBe(200);
		expect(row(comment.id)).toMatchObject({ status: "deleted", deleted_by: "author" });
	});

	it("works from another network, and after signing in", async () => {
		const { comment, edit_token: token = "" } = await post();
		const roamed = await call("PATCH", `/${comment.id}`, {
			token,
			ip: "198.51.100.9",
			body: { body: "from the train" },
		});
		expect(roamed.status).toBe(200);
		const signedIn = await call("PATCH", `/${comment.id}`, {
			token,
			cookie: true,
			body: { body: "signed in since" },
		});
		expect(signedIn.status).toBe(200);
	});

	it("stops when the edit window does, for delete too", async () => {
		const { comment, edit_token: token = "" } = await post();
		age(comment.id, 16);
		expect((await call("GET", `/${comment.id}/source`, { token })).status).toBe(403);
		expect((await call("PATCH", `/${comment.id}`, { token, body: { body: "late" } })).status).toBe(403);
		expect((await call("DELETE", `/${comment.id}`, { token })).status).toBe(403);
		expect(row(comment.id)).toMatchObject({ body_md: "frist", status: "approved" });
	});

	it("is refused once the IP is banned, whatever name the ban landed on", async () => {
		const { comment, edit_token: token = "" } = await post();
		await post("Troll");
		sqlite.prepare("UPDATE users SET is_banned = 1 WHERE name = 'Troll'").run();
		const res = await call("PATCH", `/${comment.id}`, { token, body: { body: "spam" } });
		expect(res.status).toBe(403);
		expect(row(comment.id).body_md).toBe("frist");
	});

	it("re-runs the spam pass, so an edit can't smuggle in what a post couldn't", async () => {
		env.SPAM_LINK_THRESHOLD = "1";
		const { comment, edit_token: token = "" } = await post();
		const body = "https://a.example https://b.example https://c.example";
		expect((await call("PATCH", `/${comment.id}`, { token, body: { body } })).status).toBe(200);
		expect(row(comment.id).status).toBe("pending");
	});

	it("spends the same budget a session does", async () => {
		const { comment, edit_token: token = "" } = await post();
		const codes: number[] = [];
		for (let i = 0; i < 6; i++) {
			codes.push((await call("PATCH", `/${comment.id}`, { token, body: { body: `v${i}` } })).status);
		}
		expect(codes).toEqual([200, 200, 200, 200, 200, 429]);
	});
});

describe("without it", () => {
	it("the same IP and name get nowhere", async () => {
		const mine = await post("Ada");
		const theirs = await post("Ada");
		// Same ghost, so ownership alone would say yes.
		const owners = sqlite.prepare("SELECT COUNT(DISTINCT user_id) AS n FROM comments").get();
		expect(owners).toEqual({ n: 1 });
		const token = theirs.edit_token ?? "";
		expect((await call("PATCH", `/${mine.comment.id}`, { token, body: { body: "x" } })).status).toBe(403);
		expect((await call("DELETE", `/${mine.comment.id}`, { token })).status).toBe(403);
		expect((await call("DELETE", `/${mine.comment.id}`)).status).toBe(401);
		expect(row(mine.comment.id)).toMatchObject({ body_md: "frist", status: "approved" });
	});

	it("no secret means no tokens, in either direction", async () => {
		env.JWT_SECRET = "";
		const { comment, ...rest } = await post();
		expect(rest).toEqual({});
		expect((await call("DELETE", `/${comment.id}`, { token: "0".repeat(64) })).status).toBe(403);
	});

	it("a forged token is refused before any D1 read", async () => {
		const { comment } = await post();
		sql = [];
		for (const token of ["nope", "0".repeat(64), await signGuestEdit("other", comment.id)]) {
			expect((await call("DELETE", `/${comment.id}`, { token })).status).toBe(403);
			expect((await call("GET", `/${comment.id}/source`, { token })).status).toBe(403);
		}
		expect(sql).toEqual([]);
	});
});

it("the CORS preflight allows the header", async () => {
	const res = await new Hono()
		.use("*", corsAndCsrf())
		.request(
			"/api/v1/comments/x",
			{ method: "OPTIONS", headers: { origin: "https://blog.example" } },
			{ ALLOWED_ORIGINS: "https://blog.example" },
		);
	expect(res.headers.get("access-control-allow-headers")).toContain(GUEST_EDIT_HEADER);
});
