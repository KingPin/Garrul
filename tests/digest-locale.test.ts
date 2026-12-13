/**
 * Digest mail is written in the subscriber's language.
 *
 * This is the failure the whole i18n effort exists to fix: a reader subscribes
 * from a German page, and five minutes later an English email arrives. The
 * cron tick that sends it has no request to negotiate a locale from, so the
 * only place the answer can come from is the subscription row — which is why
 * `subscriptions.locale` exists.
 *
 * Real SQLite with every migration applied, and `fetch` stubbed at the Resend
 * boundary so the assertions are made against the bytes that would actually
 * have been sent.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CronBudget } from "../src/lib/cron-budget";
import { runDigest } from "../src/lib/digest";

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
	async batch(stmts: Array<{ run(): Promise<unknown> }>) {
		db.exec("BEGIN");
		try {
			const out = [];
			for (const s of stmts) out.push(await s.run());
			db.exec("COMMIT");
			return out;
		} catch (err) {
			db.exec("ROLLBACK");
			throw err;
		}
	},
});

const SLUG = "willkommen";
const SUB_ID = "01HSUB0000000000000000";
const T0 = 1_700_000_000_000;
/** Comfortably past DEBOUNCE_MS, so the queued notifications are due. */
const NOW = T0 + 60 * 60 * 1000;

let sqlite: DatabaseSync;
let sent: { subject: string; html: string }[];

const env = () =>
	({
		DB: makeD1(sqlite),
		EMAIL_PROVIDER: "resend",
		RESEND_API_KEY: "re_test",
		EMAIL_FROM: "comments@example.com",
		PUBLIC_BASE_URL: "https://comments.example.com",
	}) as never;

/** Queue `count` approved comments against the subscription, all due. */
const queue = (count: number): void => {
	for (let i = 0; i < count; i++) {
		sqlite
			.prepare(
				`INSERT INTO comments (id, post_slug, user_id, body_md, body_html, created_at)
				 VALUES (?, ?, ?, ?, ?, ?)`,
			)
			.run(`c${i}`, SLUG, "u1", "hallo", "<p>hallo</p>", T0);
		sqlite
			.prepare(
				`INSERT INTO notifications (id, subscription_id, comment_id, created_at, sent_at)
				 VALUES (?, ?, ?, ?, NULL)`,
			)
			.run(`n${i}`, SUB_ID, `c${i}`, T0);
	}
};

/** Give the subscription a locale, or NULL for a row predating the column. */
const setLocale = (locale: string | null): void => {
	sqlite
		.prepare("UPDATE subscriptions SET locale = ? WHERE id = ?")
		.run(locale, SUB_ID);
};

beforeEach(() => {
	sqlite = new DatabaseSync(":memory:");
	for (const file of readdirSync(MIGRATIONS_DIR)
		.filter((f) => f.endsWith(".sql"))
		.sort()) {
		sqlite.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
	}
	sqlite
		.prepare("INSERT INTO posts (slug, title, url, created_at) VALUES (?, ?, ?, ?)")
		.run(SLUG, "Willkommen", null, T0);
	sqlite
		.prepare(
			"INSERT INTO users (id, provider, name, created_at) VALUES (?, ?, ?, ?)",
		)
		.run("u1", "anon", "Jana", T0);
	sqlite
		.prepare(
			`INSERT INTO subscriptions
			   (id, post_slug, email, token, confirm_token, confirmed_at, created_at)
			 VALUES (?, ?, ?, ?, NULL, ?, ?)`,
		)
		.run(SUB_ID, SLUG, "leser@example.com", "t".repeat(64), T0, T0);

	sent = [];
	vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
		sent.push(JSON.parse(String(init.body)));
		return new Response(JSON.stringify({ id: "sent" }), { status: 200 });
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("runDigest — locale", () => {
	it("writes the mail in the locale the subscriber signed up in", async () => {
		setLocale("de");
		queue(2);
		await runDigest(env(), NOW);

		expect(sent).toHaveLength(1);
		const mail = sent[0] as { subject: string; html: string };
		expect(mail.subject).toBe('Neue Antworten zu „Willkommen“');
		expect(mail.html).toContain("2 neue Kommentare zu „Willkommen“");
		expect(mail.html).toContain(
			"Benachrichtigungen zu diesem Thread abbestellen",
		);
	});

	it("selects the singular form from the subscriber's own plural rules", async () => {
		// The `${count === 1 ? "" : "s"}` this replaced was English grammar
		// hardcoded into the layout — invisible until a second language existed.
		setLocale("de");
		queue(1);
		await runDigest(env(), NOW);

		expect((sent[0] as { html: string }).html).toContain(
			"1 neuer Kommentar zu „Willkommen“",
		);
	});

	it("falls back to English for a row written before the column existed", async () => {
		// NULL is the honest value for those rows, and English is what they have
		// always received — a backfill would claim knowledge we don't have.
		setLocale(null);
		queue(2);
		await runDigest(env(), NOW);

		const mail = sent[0] as { subject: string; html: string };
		expect(mail.subject).toBe('New replies on "Willkommen"');
		// Entity-encoded, not raw: the heading is escaped as a whole, which is
		// also what keeps a post title full of markup out of the mail body.
		expect(mail.html).toContain("2 new comments on &quot;Willkommen&quot;");
	});

	it("falls back to English for a locale that no longer ships", async () => {
		// A locale can be removed after rows already reference it. `tFor`
		// whitelists, so this degrades instead of throwing inside a cron tick
		// where nothing is watching.
		setLocale("xx");
		queue(1);
		await runDigest(env(), NOW);

		expect((sent[0] as { html: string }).html).toContain("1 new comment on");
	});

	it("marks the digest sent so the next tick doesn't repeat it", async () => {
		setLocale("de");
		queue(2);
		await runDigest(env(), NOW);
		await runDigest(env(), NOW);

		expect(sent).toHaveLength(1);
	});

	it("builds permalinks without a doubled slash when PUBLIC_BASE_URL ends in /", async () => {
		queue(1);
		await runDigest({ ...(env() as object), PUBLIC_BASE_URL: "https://x.test/" } as never, NOW);

		const html = (sent[0] as { html: string }).html;
		expect(html).toContain("https://x.test/c/");
		expect(html).not.toContain("//c/");
	});
});

describe("runDigest — images", () => {
	it("sends images as links, never as <img>", async () => {
		queue(1);
		sqlite.prepare("UPDATE comments SET body_html = ? WHERE id = 'c0'").run(`<p><img src="https://img.example.com/i/AAAAAAAAAAAAAAAAAAAAAA.webp" alt="a" loading="lazy" decoding="async"> <img src="https://img.example.com/i/BBBBBBBBBBBBBBBBBBBBBB.png" alt="" loading="lazy" decoding="async"></p>`);
		await runDigest(env(), NOW);

		const html = (sent[0] as { html: string }).html;
		expect(html).not.toContain("<img");
		expect(html).toContain(
			'<a href="https://img.example.com/i/AAAAAAAAAAAAAAAAAAAAAA.webp" rel="nofollow ugc noopener" target="_blank">a</a>',
		);
	});
});

describe("runDigest — hoisted pooled lookups & CronBudget deferral", () => {
	it("handles 3 full digests (150 distinct comments) under D1's 100-bind cap, handles mixed outcomes, and defers overflow", async () => {
		// Replace DB with a 100-bind-enforcing D1 wrapper.
		const d1 = {
			prepare(sql: string) {
				const stmt = sqlite.prepare(sql);
				let bound: unknown[] = [];
				return {
					bind(...args: unknown[]) {
						if (args.length > 100) {
							throw new Error(`D1 bind limit exceeded: ${args.length}`);
						}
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
			async batch(stmts: Array<{ run(): Promise<unknown> }>) {
				sqlite.exec("BEGIN");
				try {
					const out = [];
					for (const s of stmts) out.push(await s.run());
					sqlite.exec("COMMIT");
					return out;
				} catch (err) {
					sqlite.exec("ROLLBACK");
					throw err;
				}
			},
		};
		const testEnv = { ...(env() as object), DB: d1 } as never;

		const insSub = sqlite.prepare(
			`INSERT INTO subscriptions (id, post_slug, email, token, confirm_token, confirmed_at, created_at)
			 VALUES (?, ?, ?, ?, NULL, ?, ?)`,
		);
		const insComment = sqlite.prepare(
			`INSERT INTO comments (id, post_slug, user_id, body_md, body_html, status, created_at)
			 VALUES (?, ?, 'u1', 'hallo', '<p>hallo</p>', ?, ?)`,
		);
		const insNotif = sqlite.prepare(
			`INSERT INTO notifications (id, subscription_id, comment_id, created_at, sent_at)
			 VALUES (?, ?, ?, ?, NULL)`,
		);

		// 3 subscribers with 50 distinct comments each (150 comments total) + 1 intentionally empty + 1 deferred.
		const subIds = ["subA", "subB", "subC", "subEmpty", "subFail"];
		for (const sid of subIds) {
			insSub.run(sid, SLUG, `${sid}@example.com`, `tok-${sid}`, T0, T0);
		}
		for (let s = 0; s < 3; s++) {
			const sid = subIds[s]!;
			for (let i = 0; i < 50; i++) {
				const cid = `c_${s}_${i}`;
				insComment.run(cid, SLUG, "approved", T0);
				insNotif.run(`n_${s}_${String(i).padStart(2, "0")}`, sid, cid, T0 + s * 100 + i);
			}
		}
		insComment.run("c_deleted", SLUG, "deleted", T0);
		insNotif.run("n_empty", "subEmpty", "c_deleted", T0 + 150);
		insNotif.run("n_fail", "subFail", "c_0_0", T0 + 500);

		const fetchRecipients: string[] = [];
		vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
			const payload = JSON.parse(String(init.body)) as { to: string[] };
			const to = payload.to[0] ?? "";
			fetchRecipients.push(to);
			if (to.startsWith("subB@")) {
				return new Response(JSON.stringify({ name: "rate_limit" }), { status: 429 });
			}
			return new Response(JSON.stringify({ id: "ok" }), { status: 200 });
		});

		// Allow 4 outbound fetches so subA, subEmpty, subB, subC are fetched while subFail is deferred.
		const budget = new CronBudget({ maxFetches: 4, maxQueries: 40 });
		await runDigest(testEnv, NOW, budget);

		// subA (sent), subEmpty (intentionally empty -> marked sent), subB (failed -> stays pending), subC (sent), subFail (deferred -> stays pending).
		expect(fetchRecipients).toEqual(["subA@example.com", "subB@example.com", "subC@example.com"]);
		const pendingSubs = sqlite
			.prepare("SELECT DISTINCT subscription_id FROM notifications WHERE sent_at IS NULL ORDER BY subscription_id")
			.all() as Array<{ subscription_id: string }>;
		expect(pendingSubs.map((r) => r.subscription_id)).toEqual(["subB", "subFail"]);

		// Fresh tick retries subB and sends deferred subFail.
		vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ id: "ok" }), { status: 200 }));
		await runDigest(testEnv, NOW, new CronBudget());
		const remaining = sqlite
			.prepare("SELECT COUNT(*) AS n FROM notifications WHERE sent_at IS NULL")
			.get() as { n: number };
		expect(remaining.n).toBe(0);
	});

	const makeCountingD1 = (onAll?: (sql: string) => void) => {
		let calls = 0;
		const baseDb = makeD1(sqlite);
		const db = {
			prepare(sql: string) {
				const st = baseDb.prepare(sql);
				return {
					bind(...args: unknown[]) {
						st.bind(...args);
						return this;
					},
					async run() {
						calls++;
						return st.run();
					},
					async first() {
						calls++;
						return st.first();
					},
					async all() {
						calls++;
						const res = await st.all();
						onAll?.(sql);
						return res;
					},
				};
			},
			batch: (stmts: Array<{ run(): Promise<unknown> }>) => baseDb.batch(stmts),
		};
		return { db, getCalls: () => calls };
	};

	it("never exceeds maxQueries: 1 and leaves rows pending when lookup budget is exhausted", async () => {
		queue(1);
		const { db, getCalls } = makeCountingD1();
		const budget = new CronBudget({ maxFetches: 10, maxQueries: 1 });
		await runDigest({ ...(env() as object), DB: db } as never, NOW, budget);

		expect(getCalls()).toBeLessThanOrEqual(1);
		expect(budget.queriesUsed).toBeLessThanOrEqual(1);
		expect(sent).toHaveLength(0);
		const pending = sqlite
			.prepare("SELECT COUNT(*) AS n FROM notifications WHERE sent_at IS NULL")
			.get() as { n: number };
		expect(pending.n).toBe(1);
	});

	it("aborts lookups without exceeding maxQueries if a competing pass consumes budget mid-queue-read", async () => {
		queue(1);
		const budget = new CronBudget({ maxFetches: 10, maxQueries: 6 });
		const { db, getCalls } = makeCountingD1((sql) => {
			if (sql.includes("FROM notifications")) {
				budget.tryReserve({ queries: budget.remainingQueries });
			}
		});

		await runDigest({ ...(env() as object), DB: db } as never, NOW, budget);

		expect(getCalls()).toBe(1);
		expect(budget.queriesUsed).toBeLessThanOrEqual(6);
		expect(sent).toHaveLength(0);
		const pending = sqlite
			.prepare("SELECT COUNT(*) AS n FROM notifications WHERE sent_at IS NULL")
			.get() as { n: number };
		expect(pending.n).toBe(1);
	});

	it("selects a fitting digest prefix when full-batch lookups exceed remainingQueries", async () => {
		// Subscription 1 (already created in beforeEach) gets 1 comment.
		queue(1);
		// Subscription 2 gets 95 comments on a second post so including it adds
		// extra post + comment + worst-case author chunks that exceed maxQueries=6.
		sqlite.prepare("INSERT INTO posts (slug, title, created_at) VALUES ('post-2', 'Post 2', ?)").run(T0);
		sqlite
			.prepare(
				`INSERT INTO subscriptions (id, post_slug, email, token, confirm_token, confirmed_at, created_at)
				 VALUES ('sub2', 'post-2', 'sub2@example.com', 'tok-sub2', NULL, ?, ?)`,
			)
			.run(T0, T0);
		for (let i = 0; i < 95; i++) {
			const cid = `c_extra_${i}`;
			sqlite
				.prepare(
					`INSERT INTO comments (id, post_slug, user_id, body_md, body_html, status, created_at)
					 VALUES (?, 'post-2', 'u1', 'hi', '<p>hi</p>', 'approved', ?)`,
				)
				.run(cid, T0);
			sqlite
				.prepare(
					`INSERT INTO notifications (id, subscription_id, comment_id, created_at, sent_at)
					 VALUES (?, 'sub2', ?, ?, NULL)`,
				)
				.run(`n_extra_${i}`, cid, T0 + 100 + i);
		}

		const { db, getCalls } = makeCountingD1();

		// 1 (queue) + 1 (post) + 1 (comment) + 1 (user) + 2 (markDigestSent) = 6 queries for sub1 alone.
		const budget = new CronBudget({ maxFetches: 10, maxQueries: 6 });
		await runDigest({ ...(env() as object), DB: db } as never, NOW, budget);

		expect(getCalls()).toBeLessThanOrEqual(6);
		expect(budget.queriesUsed).toBeLessThanOrEqual(6);
		expect(sent).toHaveLength(1);
		const pendingSubs = sqlite
			.prepare("SELECT DISTINCT subscription_id FROM notifications WHERE sent_at IS NULL")
			.all() as Array<{ subscription_id: string }>;
		expect(pendingSubs).toEqual([{ subscription_id: "sub2" }]);
	});
});
