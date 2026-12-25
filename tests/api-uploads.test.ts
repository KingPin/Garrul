/**
 * POST /api/v1/uploads — real-sqlite D1, in-memory R2, mock Cache API (the
 * limiter's backend). Route-level tests mount the router alone; the last
 * block drives the whole app through worker.fetch.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index";
import { uploads } from "../src/routes/api.uploads";
import { bustSettingsCache } from "../src/lib/settings";
import { ATTACH_WINDOW_MS, MAX_IMAGE_BYTES, ORPHAN_TTL_MS } from "../src/lib/uploads";
import { makeMockDoNamespace } from "./helpers/do";
import { installMockCaches, uninstallMockCaches } from "./helpers/mock-caches";
import { makeR2 } from "./helpers/r2";
import type { Bindings } from "../src/index";

const MIGRATIONS_DIR = join(__dirname, "../src/db/migrations");

const makeD1 = (db: DatabaseSync): any => ({
	prepare(sql: string) {
		const stmt = db.prepare(sql);
		let bound: unknown[] = [];
		return {
			bind(...args: unknown[]) {
				bound = args;
				return this;
			},
			async run() {
				const r = stmt.run(...(bound as never[]));
				return { success: true, meta: { changes: r.changes } };
			},
			async first() {
				return stmt.get(...(bound as never[])) ?? null;
			},
			async all() {
				return { results: stmt.all(...(bound as never[])) };
			},
		};
	},
});

const SID = "a".repeat(64);
const SID_BANNED = "b".repeat(64);
const USER = "01HU000000000000000000";
const BANNED = "01HU000000000000000001";

const sessions = () => ({
	async get(key: string) {
		const userId = key === `sess:${SID}` ? USER : key === `sess:${SID_BANNED}` ? BANNED : null;
		return userId ? JSON.stringify({ user_id: userId, expires_at: 4_102_444_800_000 }) : null;
	},
	put: vi.fn(async () => {}),
	async delete() {},
});

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const png = (size = 64): Uint8Array => {
	const b = new Uint8Array(size);
	b.set(PNG_SIG);
	return b;
};
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');

let sqlite: DatabaseSync;
let r2: ReturnType<typeof makeR2>;
let kvSessions: ReturnType<typeof sessions>;
let env: Bindings;

const makeEnv = (extra: object = {}) =>
	({
		DB: makeD1(sqlite),
		TREE_CACHE: { get: async () => null, put: vi.fn(async () => {}), delete: async () => {} },
		SESSIONS: kvSessions,
		ANALYTICS: { writeDataPoint() {} },
		ENV: "dev",
		IP_HASH_SECRET: "test-secret",
		JWT_SECRET: "test-jwt-secret",
		ALLOWED_ORIGINS: "https://blog.example.com",
		IMAGES: r2.bucket,
		IMAGE_PUBLIC_URL: "https://img.example.com",
		...extra,
	}) as unknown as Bindings;

beforeEach(async () => {
	installMockCaches();
	sqlite = new DatabaseSync(":memory:");
	for (const f of readdirSync(MIGRATIONS_DIR)
		.filter((n) => n.endsWith(".sql"))
		.sort()) {
		sqlite.exec(readFileSync(join(MIGRATIONS_DIR, f), "utf8"));
	}
	const user = sqlite.prepare(
		"INSERT INTO users (id, provider, provider_id, name, is_banned, created_at) VALUES (?, ?, ?, ?, ?, ?)",
	);
	user.run(USER, "anon", null, "Tester", 0, 1_700_000_000_000);
	user.run(BANNED, "anon", null, "Banned", 1, 1_700_000_000_000);
	sqlite.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('image_uploads_enabled', 'true', 0)").run();
	r2 = makeR2();
	kvSessions = sessions();
	env = makeEnv();
	await bustSettingsCache(env);
});
afterEach(() => {
	uninstallMockCaches();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const app = new Hono<{ Bindings: Bindings }>().route("/", uploads);

const upload = (
	body: BodyInit | null,
	headers: Record<string, string> = {},
	e: Bindings = env,
	sid: string | null = SID,
) =>
	app.request(
		"/",
		{
			method: "POST",
			headers: { ...(sid ? { cookie: `garrul_sess=${sid}` } : {}), ...headers },
			body,
		},
		e as unknown as Record<string, unknown>,
		ctx,
	);

const rows = () => sqlite.prepare("SELECT * FROM uploads").all() as Record<string, unknown>[];

describe("POST /api/v1/uploads", () => {
	it("404 disabled with no binding", async () => {
		const res = await upload(png(), {}, makeEnv({ IMAGES: undefined }));
		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ error: "disabled" });
	});

	it("404 disabled when the flag is off", async () => {
		sqlite.prepare("DELETE FROM settings").run();
		await bustSettingsCache(env);
		expect((await upload(png())).status).toBe(404);
	});

	it("401 unauthorized with no session", async () => {
		const res = await upload(png(), {}, env, null);
		expect(res.status).toBe(401);
		expect(await res.json()).toEqual({ error: "unauthorized" });
	});

	it("403 forbidden for a banned user, nothing stored", async () => {
		const res = await upload(png(), {}, env, SID_BANNED);
		expect(res.status).toBe(403);
		expect(await res.json()).toEqual({ error: "forbidden" });
		expect(r2.objects.size).toBe(0);
		expect(rows()).toHaveLength(0);
	});

	it("201 with url and key; object and ledger row carry the sniffed type", async () => {
		const res = await upload(png(100));
		expect(res.status).toBe(201);
		const { url, key } = (await res.json()) as { url: string; key: string };
		expect(key).toMatch(/^i\/[A-Za-z0-9_-]{22}\.png$/);
		expect(url).toBe(`https://img.example.com/${key}`);
		expect(r2.objects.get(key)?.httpMetadata).toEqual({
			contentType: "image/png",
			cacheControl: "public, max-age=900",
		});
		expect(r2.objects.get(key)?.body.byteLength).toBe(100);
		const [row] = rows();
		expect(row).toMatchObject({
			key,
			user_id: USER,
			comment_id: null,
			content_type: "image/png",
			bytes: 100,
		});
	});

	it("a PNG sent as image/svg+xml is accepted as png", async () => {
		const res = await upload(png(), { "content-type": "image/svg+xml" });
		expect(res.status).toBe(201);
		expect(rows()[0]?.content_type).toBe("image/png");
	});

	it("an SVG sent as image/png is 415 bad_type", async () => {
		const res = await upload(SVG, { "content-type": "image/png" });
		expect(res.status).toBe(415);
		expect(await res.json()).toEqual({ error: "bad_type" });
		expect(r2.objects.size).toBe(0);
	});

	it("an empty body is 415 bad_type", async () => {
		expect((await upload(null)).status).toBe(415);
	});

	it("413 for 2 MB + 1 byte even with Content-Length: 10; nothing stored", async () => {
		const res = await upload(png(MAX_IMAGE_BYTES + 1), { "content-length": "10" });
		expect(res.status).toBe(413);
		expect(await res.json()).toEqual({ error: "too_large" });
		expect(r2.objects.size).toBe(0);
		expect(rows()).toHaveLength(0);
	});

	it("413 for a chunked body with no Content-Length", async () => {
		const big = png(MAX_IMAGE_BYTES + 1);
		const stream = new ReadableStream<Uint8Array>({
			start(c) {
				c.enqueue(big.slice(0, 1000));
				c.enqueue(big.slice(1000));
				c.close();
			},
		});
		const res = await app.request(
			"/",
			{
				method: "POST",
				headers: { cookie: `garrul_sess=${SID}` },
				body: stream,
				// @ts-expect-error node fetch needs duplex for stream bodies
				duplex: "half",
			},
			env as unknown as Record<string, unknown>,
			ctx,
		);
		expect(res.status).toBe(413);
		expect(r2.objects.size).toBe(0);
	});

	it("accepts exactly MAX_IMAGE_BYTES", async () => {
		expect((await upload(png(MAX_IMAGE_BYTES))).status).toBe(201);
	});

	it("the 4th upload inside 10 s is 429 (short window)", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		for (let i = 0; i < 3; i++) expect((await upload(png())).status).toBe(201);
		const res = await upload(png());
		expect(res.status).toBe(429);
		expect(await res.json()).toEqual({ error: "rate_limited" });
	});

	it("the 21st upload within an hour is 429, spaced past the short window", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		for (let i = 0; i < 20; i++) {
			expect((await upload(png())).status, `upload ${i + 1}`).toBe(201);
			vi.setSystemTime(Date.now() + 11_000);
		}
		const res = await upload(png());
		expect(res.status).toBe(429);
		expect(rows()).toHaveLength(20);
	});

	it("caps live unattached uploads per user across rate-limit windows without counting attached or deleted rows", async () => {
		const ins = sqlite.prepare(
			"INSERT INTO uploads (id, key, user_id, comment_id, content_type, bytes, created_at) VALUES (?, ?, ?, ?, 'image/png', 64, ?)",
		);
		const now = Date.now();
		for (let i = 0; i < 19; i++) {
			ins.run(`p-${i}`, `i/pending${String(i).padStart(15, "0")}.png`, USER, null, now);
		}
		// Attached row, deleted-comment row (created_at = 0), and stale unattached row
		// past ATTACH_WINDOW_MS must not count.
		ins.run("att-1", "i/attached00000000000001.png", USER, "c-1", now);
		ins.run("del-1", "i/deleted000000000000001.png", USER, null, 0);
		ins.run("old-1", "i/expired000000000000001.png", USER, null, now - ATTACH_WINDOW_MS - 1);

		const putSpy = vi.spyOn(r2.bucket, "put");
		// 20th live unattached upload succeeds.
		expect((await upload(png())).status).toBe(201);
		expect(putSpy).toHaveBeenCalledTimes(1);

		// 21st live unattached upload is rejected before touching R2.
		const blocked = await upload(png());
		expect(blocked.status).toBe(429);
		expect(await blocked.json()).toEqual({ error: "rate_limited" });
		expect(putSpy).toHaveBeenCalledTimes(1);
	});

	it("a failed put keeps the unattached row and returns 500", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(r2.bucket, "put").mockRejectedValue(new Error("boom"));
		const before = Date.now();
		const res = await upload(png());
		const after = Date.now();
		expect(res.status).toBe(500);
		expect(rows()).toHaveLength(1);
		expect(rows()[0]?.comment_id).toBeNull();
		expect(Number(rows()[0]?.created_at)).toBeLessThanOrEqual(after - ATTACH_WINDOW_MS - 1);
		expect(Number(rows()[0]?.created_at)).toBeGreaterThan(before - ORPHAN_TTL_MS);
		expect(r2.objects.size).toBe(0);
	});

	it("a failed put does not consume the pending upload cap", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const ins = sqlite.prepare(
			"INSERT INTO uploads (id, key, user_id, comment_id, content_type, bytes, created_at) VALUES (?, ?, ?, NULL, 'image/png', 64, ?)",
		);
		const now = Date.now();
		for (let i = 0; i < 19; i++) {
			ins.run(`p-${i}`, `i/pending${String(i).padStart(15, "0")}.png`, USER, now);
		}
		const putSpy = vi.spyOn(r2.bucket, "put").mockRejectedValueOnce(new Error("transient"));
		expect((await upload(png())).status).toBe(500);
		// Retry succeeds because the failed put row expired past ATTACH_WINDOW_MS.
		expect((await upload(png())).status).toBe(201);
		expect(putSpy).toHaveBeenCalledTimes(2);
	});

	it("a put that stores the bytes then throws leaves an object the row tracks", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const real = r2.bucket.put.bind(r2.bucket) as (...a: unknown[]) => Promise<unknown>;
		vi.spyOn(r2.bucket, "put").mockImplementation((async (...a: unknown[]) => {
			await real(...a);
			throw new Error("timeout after write");
		}) as never);
		expect((await upload(png())).status).toBe(500);
		const [row] = rows();
		expect(r2.objects.has(String(row?.key))).toBe(true);
	});

	it("routes the decision to the Durable Object limiter when bound", async () => {
		const mock = makeMockDoNamespace();
		const res = await upload(png(), {}, makeEnv({ RATE_LIMIT_DO: mock.namespace }));
		expect(res.status).toBe(201);
		expect(mock.fetches).toBe(1);
		expect(mock.names.length).toBeGreaterThan(0);
	});

	it("writes nothing to KV for a normal session", async () => {
		await upload(png());
		expect(kvSessions.put).not.toHaveBeenCalled();
		expect(env.TREE_CACHE.put).not.toHaveBeenCalled();
	});
});

describe("through the full app", () => {
	const fetchApp = (path: string, init: RequestInit, e: Bindings = env) =>
		worker.fetch(
			new Request(`http://localhost:8787${path}`, init),
			e as unknown as Record<string, unknown>,
			ctx,
		);

	it("a valid 1 MB image passes the whole stack", async () => {
		const res = await fetchApp("/api/v1/uploads", {
			method: "POST",
			headers: { cookie: `garrul_sess=${SID}` },
			body: png(1024 * 1024),
		});
		expect(res.status).toBe(201);
	});

	it("a 65 KiB JSON POST to /api/v1/comments still gets 413", async () => {
		const res = await fetchApp("/api/v1/comments", {
			method: "POST",
			headers: { cookie: `garrul_sess=${SID}`, "content-type": "application/json" },
			body: JSON.stringify({ body: "x".repeat(65 * 1024) }),
		});
		expect(res.status).toBe(413);
	});

	it("a foreign Origin is rejected by the allowlist", async () => {
		const prod = makeEnv({ ENV: "production", ALLOWED_ORIGINS: "https://blog.example.com" });
		const res = await worker.fetch(
			new Request("https://comments.example.com/api/v1/uploads", {
				method: "POST",
				headers: { origin: "https://evil.example.net", cookie: `__Host-garrul_sess=${SID}` },
				body: png(),
			}),
			prod as unknown as Record<string, unknown>,
			ctx,
		);
		expect(res.status).toBe(403);
		expect(r2.objects.size).toBe(0);
	});
});
