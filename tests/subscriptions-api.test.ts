/**
 * POST /api/v1/subscribe — response shape (M6).
 *
 * The response used to mirror the stored `confirmed_at`, so a `"confirmed"`
 * answer told an unauthenticated caller that the address is already subscribed
 * to this post. That path also sends no mail, which made it a *silent* probe:
 * the victim never saw anything. It also returned `subscription_id`, a ULID, so
 * the reply leaked roughly when they had subscribed.
 *
 * Real SQLite + the mock Cache API (the rate limiter's backend) + a fetch stub
 * standing in for Resend, so "was an email sent" is observable.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { subscriptions } from "../src/routes/api.subscriptions";
import { confirmSubscription, upsertSubscription } from "../src/db/queries";
import { makeKv } from "./helpers/kv";
import { installMockCaches, uninstallMockCaches } from "./helpers/mock-caches";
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

const SLUG = "oracle";
const EMAIL = "victim@example.com";

let sqlite: DatabaseSync;
let env: Bindings;
let sent: string[];

beforeEach(() => {
	installMockCaches();
	sent = [];
	vi.stubGlobal("fetch", async (url: string) => {
		sent.push(String(url));
		return new Response("{}", { status: 200 });
	});

	sqlite = new DatabaseSync(":memory:");
	for (const file of readdirSync(MIGRATIONS_DIR)
		.filter((f) => f.endsWith(".sql"))
		.sort()) {
		sqlite.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
	}
	sqlite
		.prepare("INSERT INTO posts (slug, title, url, created_at) VALUES (?, ?, ?, ?)")
		.run(SLUG, "Oracle", null, 1_700_000_000_000);

	env = {
		DB: makeD1(sqlite),
		// The route resolves the confirmation-email caps through loadNumbers.
		TREE_CACHE: makeKv(),
		ENV: "dev",
		IP_HASH_SECRET: "test-secret",
		PUBLIC_BASE_URL: "https://comments.example",
		EMAIL_FROM: "no-reply@example.com",
		EMAIL_PROVIDER: "resend",
		RESEND_API_KEY: "re_test",
	} as unknown as Bindings;
});

afterEach(() => {
	uninstallMockCaches();
	vi.unstubAllGlobals();
});

// The subscribe bucket is 1 request per 10s per IP hash, so back-to-back cases
// have to arrive from different addresses or the second one is a 429.
const subscribe = (body: unknown, ip = "203.0.113.1") =>
	new Hono<{ Bindings: Bindings }>()
		.route("/", subscriptions)
		.request(
			"/",
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					"cf-connecting-ip": ip,
				},
				body: JSON.stringify(body),
			},
			env as unknown as Record<string, unknown>,
		);

type Payload = {
	ok?: boolean;
	status?: string;
	subscription_id?: string;
	message?: string;
};

describe("POST /subscribe — response is not a subscription oracle", () => {
	it("answers pending for a brand-new address", async () => {
		const res = await subscribe({ post_slug: SLUG, email: EMAIL });
		expect(res.status).toBe(200);
		const body = (await res.json()) as Payload;
		expect(body.status).toBe("pending");
		expect(body.subscription_id).toBeUndefined();
		expect(sent).toHaveLength(1);
	});

	it("answers pending for an already-confirmed address, byte for byte", async () => {
		const sub = await upsertSubscription(
			env.DB,
			SLUG,
			EMAIL,
			"tok",
			"confirm-tok",
			false,
		);
		await confirmSubscription(env.DB, sub.id);
		sent = [];

		const res = await subscribe({ post_slug: SLUG, email: EMAIL });
		const body = (await res.json()) as Payload;
		expect(body.status).toBe("pending");
		expect(body.subscription_id).toBeUndefined();
		// No mail on this branch — which is exactly why the reply must not
		// distinguish it. The probe stays silent either way.
		expect(sent).toHaveLength(0);
	});

	it("returns the same payload for a fresh and an existing address", async () => {
		const first = await (
			await subscribe({ post_slug: SLUG, email: EMAIL }, "203.0.113.1")
		).text();
		const second = await (
			await subscribe({ post_slug: SLUG, email: EMAIL }, "203.0.113.2")
		).text();
		expect(second).toBe(first);
	});
});

describe("POST /subscribe — Mailkube", () => {
	beforeEach(() => {
		Object.assign(env, { EMAIL_PROVIDER: "mailkube", RESEND_API_KEY: "", MAILKUBE_API_KEY: "mk_test" });
	});

	it("posts the confirmation to Mailkube with the bearer key", async () => {
		const calls: { url: string; init: RequestInit }[] = [];
		vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
			calls.push({ url: String(url), init });
			return new Response(JSON.stringify({ id: "id_1", message_id: "<x@msg.example.com>" }), {
				status: 200,
			});
		});
		const res = await subscribe({ post_slug: SLUG, email: EMAIL });
		expect(((await res.json()) as Payload).status).toBe("pending");
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe("https://api.mailkube.com/mta/v1/emails");
		expect(calls[0]?.init.headers).toMatchObject({ authorization: "Bearer mk_test" });
		const mail = JSON.parse(String(calls[0]?.init.body)) as {
			from: string;
			to: string[];
			html: string;
		};
		expect(mail.from).toBe("no-reply@example.com");
		expect(mail.to).toEqual([EMAIL]);
		const row = sqlite
			.prepare("SELECT confirm_token FROM subscriptions WHERE email = ?")
			.get(EMAIL) as { confirm_token: string };
		expect(mail.html).toContain(`/api/v1/subscribe/confirm/${row.confirm_token}`);
	});

	it("still answers pending when Mailkube refuses the send", async () => {
		const calls: string[] = [];
		vi.stubGlobal("fetch", async (url: string) => {
			calls.push(String(url));
			return new Response(JSON.stringify({ name: "invalid_api_key", statusCode: 403 }), {
				status: 403,
			});
		});
		const res = await subscribe({ post_slug: SLUG, email: EMAIL });
		expect(res.status).toBe(200);
		const body = (await res.json()) as Payload;
		expect(body.status).toBe("pending");
		expect(body.subscription_id).toBeUndefined();
		expect(calls).toEqual(["https://api.mailkube.com/mta/v1/emails"]);
	});
});

describe("POST /subscribe — post_slug is held to the read side's alphabet", () => {
	// The slug is stored verbatim, becomes the mail-subject fallback when the
	// post has no title, and is rendered on the confirm/unsubscribe pages. A
	// length cap alone let CR, LF and angle brackets through.
	it.each([
		["a CR/LF pair", "oracle\r\nBcc: x@y.z"],
		["angle brackets", "<img src=x onerror=alert(1)>"],
		["a space", "two words"],
		["a query string", "oracle?x=1"],
		["over 200 chars", "a".repeat(201)],
		["empty", ""],
	])("400s a slug with %s and writes nothing", async (_label, post_slug) => {
		const res = await subscribe({ post_slug, email: EMAIL });
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toBe(
			"Invalid post identifier.",
		);
		const rows = sqlite
			.prepare("SELECT COUNT(*) AS n FROM subscriptions")
			.get() as { n: number };
		expect(rows.n).toBe(0);
		expect(sent).toEqual([]);
	});

	it("still accepts the full slug alphabet", async () => {
		const res = await subscribe({ post_slug: "blog/2026/Hello_World-1.html", email: EMAIL });
		expect(res.status).toBe(200);
		const row = sqlite
			.prepare("SELECT post_slug FROM subscriptions WHERE email = ?")
			.get(EMAIL) as { post_slug: string };
		expect(row.post_slug).toBe("blog/2026/Hello_World-1.html");
	});
});

describe("POST /subscribe — refusals before a row is written", () => {
	const count = () =>
		(sqlite.prepare("SELECT COUNT(*) AS n FROM subscriptions").get() as { n: number }).n;

	it("429s a second request from the same address inside the bucket window", async () => {
		expect((await subscribe({ post_slug: SLUG, email: EMAIL }, "203.0.113.9")).status).toBe(200);
		const res = await subscribe({ post_slug: SLUG, email: "other@example.com" }, "203.0.113.9");
		expect(res.status).toBe(429);
		expect(count()).toBe(1);
	});

	it("400s a body that is not JSON", async () => {
		const res = await new Hono<{ Bindings: Bindings }>().route("/", subscriptions).request(
			"/",
			{
				method: "POST",
				headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.10" },
				body: "{not json",
			},
			env as unknown as Record<string, unknown>,
		);
		expect(res.status).toBe(400);
		expect(count()).toBe(0);
	});

	it("caps never-confirmed rows per address so the confirm mail can't be a mailbomb", async () => {
		const pending = sqlite.prepare(
			`INSERT INTO subscriptions (id, post_slug, email, token, created_at, confirmed_at)
			 VALUES (?, ?, ?, ?, ?, NULL)`,
		);
		for (let i = 0; i < 5; i++) pending.run(`p${i}`, `other-${i}`, EMAIL, `tok-${i}`, Date.now());
		const res = await subscribe({ post_slug: SLUG, email: EMAIL }, "203.0.113.11");
		expect(res.status).toBe(429);
		expect(((await res.json()) as { reason: string }).reason).toBe("pending_limit_exceeded");
		expect(count()).toBe(5);
		expect(sent).toEqual([]);
	});

	// Nothing deletes a pending row, so without a window five forged subscribes
	// locked the address out of email subscriptions forever.
	it("frees a pending slot once the row is a week old", async () => {
		const pending = sqlite.prepare(
			`INSERT INTO subscriptions (id, post_slug, email, token, created_at, confirmed_at)
			 VALUES (?, ?, ?, ?, ?, NULL)`,
		);
		const eightDaysAgo = Date.now() - 8 * 24 * 60 * 60 * 1000;
		for (let i = 0; i < 5; i++) pending.run(`p${i}`, `other-${i}`, EMAIL, `tok-${i}`, eightDaysAgo);
		const res = await subscribe({ post_slug: SLUG, email: EMAIL }, "203.0.113.13");
		expect(res.status).toBe(200);
		expect(sent).toHaveLength(1);
	});

	it("does not count pending rows the reader cancelled", async () => {
		const pending = sqlite.prepare(
			`INSERT INTO subscriptions (id, post_slug, email, token, created_at, confirmed_at, unsubscribed_at)
			 VALUES (?, ?, ?, ?, ?, NULL, ?)`,
		);
		for (let i = 0; i < 5; i++) {
			pending.run(`p${i}`, `other-${i}`, EMAIL, `tok-${i}`, Date.now(), Date.now());
		}
		const res = await subscribe({ post_slug: SLUG, email: EMAIL }, "203.0.113.14");
		expect(res.status).toBe(200);
		expect(sent).toHaveLength(1);
	});

	it("503s instead of storing an unconfirmable row when outbound email isn't set up", async () => {
		const { EMAIL_FROM: _from, ...rest } = env as unknown as Record<string, unknown>;
		env = rest as unknown as Bindings;
		const res = await subscribe({ post_slug: SLUG, email: EMAIL }, "203.0.113.12");
		expect(res.status).toBe(503);
		expect(count()).toBe(0);
	});
});

describe("POST /unsubscribe with an unknown token", () => {
	it.each(["/unsubscribe/nope", "/unsubscribe/nope/row/x"])("%s answers the expired-link page", async (path) => {
		const res = await new Hono<{ Bindings: Bindings }>()
			.route("/", subscriptions)
			.request(path, { method: "POST" }, env as unknown as Record<string, unknown>);
		expect(res.headers.get("content-type")).toContain("text/html");
		expect(await res.text()).toContain("Link expired or already used.");
	});
});
