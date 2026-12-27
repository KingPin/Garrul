/**
 * Telegram operator bot.
 *
 * Two layers:
 *   1. renderTelegramBody — the outbound notification body (shape, HTML
 *      escaping, event-tailored inline keyboard). Stub DB, no worker.
 *   2. The inbound /telegram/webhook route, against REAL SQLite (every
 *      migration applied) with the Bot API fetch mocked:
 *        - rejects a missing / wrong secret token (403), accepts the right one;
 *        - a callback runs the moderation action and writes an audit row ONLY
 *          when the linked user has the required role (mod to moderate, admin
 *          to ban) — rejected otherwise, no audit row, no status change;
 *        - /start <code> redeems a KV link token and writes telegram_links;
 *        - a slash command returns read-only data and mutates nothing.
 *
 * fireWebhook is mocked so moderation doesn't reach the delivery pipeline; the
 * Bot API client's global fetch is mocked so no network is touched.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/webhook", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/lib/webhook")>()),
	fireWebhook: vi.fn(),
}));
vi.mock("../src/lib/opbot/actions", async (importOriginal) => {
	const orig = await importOriginal<typeof import("../src/lib/opbot/actions")>();
	return { ...orig, unbanUser: vi.fn(orig.unbanUser) };
});

import { encodePayload } from "../src/lib/opbot/codec";
import { decodeCallback, encodeCallback } from "../src/lib/telegram";
import { fireWebhook } from "../src/lib/webhook";
import type { WebhookPayload } from "../src/lib/webhook";
import { renderTelegramBody } from "../src/lib/webhook-adapters";

// --------------------------------------------------------------------------
// Part 1: renderTelegramBody — stub DB (mirrors webhook-adapters.test.ts).
// --------------------------------------------------------------------------

type Row = Record<string, unknown> | null;

const makeStubDb = (rows: { comments: Row; users: Row; posts: Row }) => {
	let lastSql = "";
	const stub = {
		prepare(sql: string) {
			lastSql = sql;
			return {
				bind() {
					return this;
				},
				async first() {
					if (lastSql.includes("FROM comments")) return rows.comments;
					if (lastSql.includes("FROM users")) return rows.users;
					if (lastSql.includes("FROM posts")) return rows.posts;
					return null;
				},
				async all() {
					return { results: [] };
				},
				async run() {
					return {};
				},
			};
		},
	};
	return stub as unknown as Parameters<typeof renderTelegramBody>[0];
};

const payload = (over: Partial<WebhookPayload> = {}): WebhookPayload => ({
	event: "comment.posted",
	comment_id: "01HC000000000000000000",
	post_slug: "hello-world",
	user_id: "01HU000000000000000000",
	ts: 1700000000000,
	...over,
});

const stubRows = {
	comments: {
		id: "01HC000000000000000000",
		post_slug: "hello-world",
		body_md: "Hello *world*",
		body_html: "<p>hello</p>",
		renderer_version: 1,
		status: "approved",
		edited_at: null,
		deleted_at: null,
		ip_hash: null,
		user_agent: null,
		created_at: 1_700_000_000_000,
		parent_id: null,
		user_id: "01HU000000000000000000",
	},
	users: {
		id: "01HU000000000000000000",
		name: "Alice",
		avatar_url: null,
		provider: "github",
		email: null,
		is_admin: 0,
		is_banned: 0,
		role: "user",
		created_at: 0,
		updated_at: 0,
	},
	posts: {
		slug: "hello-world",
		title: "Hello, world!",
		url: null,
		created_at: 0,
	},
};

describe("renderTelegramBody", () => {
	it("returns a sendMessage body with HTML parse_mode and an inline keyboard", async () => {
		const out = await renderTelegramBody(makeStubDb(stubRows), payload(), {
			chatId: "12345",
		});
		const body = JSON.parse(out);
		expect(body.parse_mode).toBe("HTML");
		expect(body.chat_id).toBe("12345");
		expect(typeof body.text).toBe("string");
		expect(body.text).toContain("Alice");
		expect(Array.isArray(body.reply_markup.inline_keyboard)).toBe(true);
		// Delete + Ban are always offered.
		const labels = body.reply_markup.inline_keyboard
			.flat()
			.map((b: { text: string }) => b.text);
		expect(labels.some((l: string) => l.includes("Ban"))).toBe(true);
		// stubRows' comment is already approved, so no redundant Approve button.
		expect(labels.some((l: string) => l.includes("Approve"))).toBe(false);
		expect(labels.some((l: string) => l.includes("Spam"))).toBe(true);
	});

	it("offers a Reply button on alerts", async () => {
		const body = JSON.parse(
			await renderTelegramBody(makeStubDb(stubRows), payload(), { chatId: "1" }),
		);
		const labels = body.reply_markup.inline_keyboard
			.flat()
			.map((b: { text: string }) => b.text);
		expect(labels).toContain("↩️ Reply");
	});

	it("HTML-escapes &, <, > in the snippet (no raw markup reaches Telegram)", async () => {
		const rows = {
			...stubRows,
			comments: { ...stubRows.comments, body_md: "<script>alert(1)&" },
		};
		const body = JSON.parse(
			await renderTelegramBody(makeStubDb(rows), payload()),
		);
		expect(body.text).toContain("&lt;script&gt;");
		expect(body.text).toContain("&amp;");
		expect(body.text).not.toContain("<script>");
	});

	it("escapes double quotes in user-derived text (safe for href attributes)", async () => {
		const rows = {
			...stubRows,
			users: { ...stubRows.users, name: 'Al"ice' },
		};
		const body = JSON.parse(
			await renderTelegramBody(makeStubDb(rows), payload()),
		);
		expect(body.text).toContain("Al&quot;ice");
		expect(body.text).not.toContain('Al"ice');
	});

	it("clips an oversized snippet to the cap without splitting an HTML entity", async () => {
		// 2000 ampersands → capped to SNIPPET_CAP then escaped to ~5× as many
		// chars, which blows past Telegram's 4096 limit and forces a clip.
		const rows = {
			...stubRows,
			comments: { ...stubRows.comments, body_md: "&".repeat(2000) },
		};
		const body = JSON.parse(
			await renderTelegramBody(makeStubDb(rows), payload()),
		);
		expect(body.text.length).toBeLessThanOrEqual(4096);
		const snippet = /<blockquote>(.*)<\/blockquote>/s.exec(body.text)?.[1] ?? "";
		expect(snippet.length).toBeGreaterThan(0);
		// No dangling partial entity (e.g. a trailing "&am" from a cut "&amp;").
		expect(/&[#a-zA-Z0-9]+$/.test(snippet)).toBe(false);
	});

	it("tailors the keyboard to the comment's status, not the event", async () => {
		const labelsFor = async (
			status: string,
			event: WebhookPayload["event"] = "comment.posted",
		) => {
			const rows = {
				...stubRows,
				comments: { ...stubRows.comments, status },
			};
			const body = JSON.parse(
				await renderTelegramBody(makeStubDb(rows), payload({ event })),
			);
			return body.reply_markup.inline_keyboard
				.flat()
				.map((b: { text: string }) => b.text) as string[];
		};

		// Already-approved (e.g. a trusted author's auto-approved post): offer
		// Spam, but not a no-op Approve.
		const approved = await labelsFor("approved");
		expect(approved.some((l) => l.includes("Approve"))).toBe(false);
		expect(approved.some((l) => l.includes("Spam"))).toBe(true);

		// Pending: the full Approve/Spam triage.
		const pending = await labelsFor("pending");
		expect(pending.some((l) => l.includes("Approve"))).toBe(true);
		expect(pending.some((l) => l.includes("Spam"))).toBe(true);

		// Spam-flagged: offer restore ("Not spam"), not Approve.
		const spam = await labelsFor("spam", "comment.spam");
		expect(spam.some((l) => l.includes("Not spam"))).toBe(true);
		expect(spam.some((l) => l.includes("Approve"))).toBe(false);

		// A report adds Resolve on top of the status-driven first row.
		const reported = await labelsFor("pending", "comment.reported");
		expect(reported.some((l) => l.includes("Resolve"))).toBe(true);
		expect(reported.some((l) => l.includes("Approve"))).toBe(true);
	});

	it("omits chat_id when not supplied (dispatcher always adds it)", async () => {
		const body = JSON.parse(
			await renderTelegramBody(makeStubDb(stubRows), payload()),
		);
		expect(body.chat_id).toBeUndefined();
	});
});

// --------------------------------------------------------------------------
// Part 2: inbound route — real SQLite + mocked Bot API fetch.
// --------------------------------------------------------------------------

import { insertComment } from "../src/db/queries";
import type { CommentStatus } from "../src/db/queries";
import type { Bindings } from "../src/index";
import { issueTelegramLinkToken, telegram } from "../src/routes/telegram";
import { installMockCaches, uninstallMockCaches } from "./helpers/mock-caches";

const MIGRATIONS_DIR = join(__dirname, "../src/db/migrations");

const makeD1 = (db: DatabaseSync): any => {
	const mk = (sql: string) => {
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
	};
	return {
		prepare: mk,
		// upsertTelegramLink uses db.batch([...]) for an atomic delete+insert.
		async batch(stmts: { run: () => Promise<unknown> }[]) {
			const out: unknown[] = [];
			for (const s of stmts) out.push(await s.run());
			return out;
		},
	};
};

const freshDb = () => {
	const sqlite = new DatabaseSync(":memory:");
	for (const file of readdirSync(MIGRATIONS_DIR)
		.filter((f) => f.endsWith(".sql"))
		.sort()) {
		sqlite.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
	}
	return { sqlite, db: makeD1(sqlite) };
};

// Map-backed KV: link tokens are issued/redeemed against this. Ignores TTL.
const mapKv = () => {
	const store = new Map<string, string>();
	return {
		async get(key: string, type?: "json") {
			const raw = store.get(key);
			if (raw == null) return null;
			return type === "json" ? JSON.parse(raw) : raw;
		},
		async put(key: string, value: string) {
			store.set(key, value);
		},
		async delete(key: string) {
			store.delete(key);
		},
	};
};

const openKv = () => ({
	async get() {
		return null;
	},
	async put() {},
	async delete() {},
});

const execCtx = {
	waitUntil() {},
	passThroughOnException() {},
} as unknown as ExecutionContext;

const SECRET = "test-webhook-secret";

let sqlite: DatabaseSync;
let db: any;
let oauthKv: ReturnType<typeof mapKv>;
// Captured Bot API calls: { method, body }.
let tgCalls: { method: string; body: Record<string, unknown> }[];

const mkEnv = (): Bindings =>
	({
		DB: db,
		RATE_LIMITS: openKv(),
		OAUTH_STATE: oauthKv,
		TREE_CACHE: openKv(),
		ANALYTICS: { writeDataPoint() {} },
		IP_HASH_SECRET: "test-secret",
		ENV: "dev",
		PUBLIC_BASE_URL: "https://comments.example.com",
		TELEGRAM_BOT_TOKEN: "123:ABC",
		TELEGRAM_WEBHOOK_SECRET: SECRET,
	}) as unknown as Bindings;

const app = () =>
	new Hono<{ Bindings: Bindings }>().route("/telegram", telegram);

const post = (env: Bindings, update: unknown, secret: string | null) =>
	app().request(
		"/telegram/webhook",
		{
			method: "POST",
			headers: {
				"content-type": "application/json",
				...(secret == null
					? {}
					: { "x-telegram-bot-api-secret-token": secret }),
			},
			body: JSON.stringify(update),
		},
		env as unknown as Record<string, unknown>,
		execCtx,
	);

const seedUser = (id: string, role: "user" | "mod" | "admin", name = "Mod") => {
	sqlite
		.prepare(
			"INSERT INTO users (id, provider, provider_id, name, role, is_admin, created_at) VALUES (?, 'github', ?, ?, ?, ?, ?)",
		)
		.run(id, id, name, role, role === "admin" ? 1 : 0, 1_700_000_000_000);
};

const seedComment = async (
	status: CommentStatus = "pending",
): Promise<string> => {
	const c = await insertComment(db, {
		post_slug: "hello",
		parent_id: null,
		user_id: "01HAUTHOR000000000000000AB",
		body_md: "a comment",
		body_html: "<p>a comment</p>",
		renderer_version: 1,
		status,
		ip_hash: null,
		user_agent: null,
		depth: 1,
	});
	return c.id;
};

const linkOperator = async (tgUserId: string, userId: string) => {
	const { upsertTelegramLink } = await import("../src/db/queries");
	await upsertTelegramLink(db, {
		tg_user_id: tgUserId,
		tg_chat_id: "555",
		user_id: userId,
	});
};

const auditCount = (action: string): number =>
	(
		sqlite
			.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = ?")
			.get(action) as { n: number }
	).n;

const commentStatus = (id: string): string =>
	(
		sqlite.prepare("SELECT status FROM comments WHERE id = ?").get(id) as {
			status: string;
		}
	).status;

beforeEach(() => {
	const fresh = freshDb();
	sqlite = fresh.sqlite;
	db = fresh.db;
	oauthKv = mapKv();
	tgCalls = [];
	// FK targets for insertComment.
	sqlite
		.prepare(
			"INSERT INTO users (id, provider, provider_id, name, created_at) VALUES (?, 'anon', NULL, 'Author', ?)",
		)
		.run("01HAUTHOR000000000000000AB", 1_700_000_000_000);
	sqlite
		.prepare("INSERT INTO posts (slug, created_at) VALUES ('hello', ?)")
		.run(1_700_000_000_000);

	// Mock the Bot API client's global fetch — capture method + body, no network.
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: { body?: string }) => {
			const method = String(url).split("/").pop() ?? "";
			let body: Record<string, unknown> = {};
			try {
				body = init?.body ? JSON.parse(init.body) : {};
			} catch {
				/* ignore */
			}
			tgCalls.push({ method, body });
			return new Response(JSON.stringify({ ok: true, result: {} }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}),
	);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("POST /telegram/webhook — auth", () => {
	it("rejects a missing secret header with 403", async () => {
		const res = await post(mkEnv(), { update_id: 1 }, null);
		expect(res.status).toBe(403);
	});

	it("rejects a wrong secret with 403", async () => {
		const res = await post(mkEnv(), { update_id: 1 }, "nope");
		expect(res.status).toBe(403);
	});

	it("accepts the correct secret and acks an empty update with 200", async () => {
		const res = await post(mkEnv(), { update_id: 1 }, SECRET);
		expect(res.status).toBe(200);
	});
});

describe("POST /telegram/webhook — callback moderation + role gate", () => {
	const callbackUpdate = (tgUserId: string, data: string) => ({
		update_id: 2,
		callback_query: {
			id: "cbq1",
			from: { id: Number(tgUserId) },
			message: {
				message_id: 10,
				chat: { id: 555 },
				text: "alert",
			},
			data,
		},
	});

	it("applies the action and writes an audit row when the linked user is a mod", async () => {
		seedUser("01HMOD0000000000000000000A", "mod");
		await linkOperator("42", "01HMOD0000000000000000000A");
		const id = await seedComment("pending");

		const res = await post(
			mkEnv(),
			callbackUpdate("42", encodeCallback("approve", id)),
			SECRET,
		);
		expect(res.status).toBe(200);
		expect(commentStatus(id)).toBe("approved");
		expect(auditCount("approve")).toBe(1);
		// Acknowledged the tap.
		expect(tgCalls.some((c) => c.method === "answerCallbackQuery")).toBe(true);
	});

	it("edits the message with a done-by line and the keyboard for the new status", async () => {
		seedUser("01HMOD0000000000000000000A", "mod");
		await linkOperator("42", "01HMOD0000000000000000000A");
		const id = await seedComment("pending");
		await post(
			mkEnv(),
			callbackUpdate("42", encodeCallback("approve", id)),
			SECRET,
		);
		const edit = tgCalls.find((c) => c.method === "editMessageText");
		expect(edit).toBeDefined();
		const text = String(edit?.body.text);
		expect(text.startsWith("alert\n\n<b>Approved by ")).toBe(true);
		const markup = edit?.body.reply_markup as {
			inline_keyboard: { text: string; callback_data: string }[][];
		};
		const rows = markup.inline_keyboard;
		expect(rows[0]?.map((b) => b.text)).toEqual(["🚫 Spam"]);
		expect(rows[1]?.map((b) => b.text)).toContain("↩️ Reply");
		// Reply decodes to null until its handler lands (allowlist); the rest decode.
		for (const b of rows.flat().filter((b) => !b.text.includes("Reply")))
			expect(decodeCallback(b.callback_data)).not.toBeNull();
	});

	it("fires the downstream webhook with a real executionCtx (not undefined)", async () => {
		// Regression: the callback path once passed executionCtx: undefined, so
		// fireWebhook short-circuited and moderation from Telegram never notified
		// other endpoints (no comment.spam delivery, no restore notification).
		vi.mocked(fireWebhook).mockClear();
		seedUser("01HMOD0000000000000000000A", "mod");
		await linkOperator("42", "01HMOD0000000000000000000A");
		const id = await seedComment("pending");

		await post(
			mkEnv(),
			callbackUpdate("42", encodeCallback("spam", id)),
			SECRET,
		);

		expect(vi.mocked(fireWebhook)).toHaveBeenCalledTimes(1);
		const [, ctx, payload] = vi.mocked(fireWebhook).mock.calls[0]!;
		expect(typeof ctx?.waitUntil).toBe("function");
		expect(payload.event).toBe("comment.spam");
		expect(payload.comment_id).toBe(id);
	});

	it("refuses to ban when the linked user is only a mod (no audit, no ban)", async () => {
		seedUser("01HMOD0000000000000000000A", "mod");
		await linkOperator("42", "01HMOD0000000000000000000A");
		const id = await seedComment("approved");

		await post(
			mkEnv(),
			callbackUpdate("42", encodeCallback("ban", id)),
			SECRET,
		);

		const banned = (
			sqlite
				.prepare(
					"SELECT is_banned FROM users WHERE id = '01HAUTHOR000000000000000AB'",
				)
				.get() as { is_banned: number }
		).is_banned;
		expect(banned).toBe(0);
		expect(auditCount("ban")).toBe(0);
	});

	it("allows an admin to ban the comment author", async () => {
		seedUser("01HADMIN00000000000000000A", "admin");
		await linkOperator("99", "01HADMIN00000000000000000A");
		const id = await seedComment("approved");

		await post(
			{ ...mkEnv(), SESSIONS: openKv() } as unknown as Bindings,
			callbackUpdate("99", encodeCallback("ban", id)),
			SECRET,
		);

		const banned = (
			sqlite
				.prepare(
					"SELECT is_banned FROM users WHERE id = '01HAUTHOR000000000000000AB'",
				)
				.get() as { is_banned: number }
		).is_banned;
		expect(banned).toBe(1);
		const toasts = tgCalls.filter((c) => c.method === "answerCallbackQuery").map((c) => String(c.body.text));
		expect(toasts).toEqual(["✓ Banned the comment author"]);
	});

	it("rejects a callback from an unlinked Telegram user (no action)", async () => {
		const id = await seedComment("pending");
		await post(
			mkEnv(),
			callbackUpdate("7", encodeCallback("approve", id)),
			SECRET,
		);
		expect(commentStatus(id)).toBe("pending");
		expect(auditCount("comment.approve")).toBe(0);
	});
});

describe("POST /telegram/webhook — /start linking", () => {
	const startUpdate = (tgUserId: string, code: string) => ({
		update_id: 3,
		message: {
			message_id: 11,
			chat: { id: 777, type: "private" },
			from: { id: Number(tgUserId) },
			text: `/start ${code}`,
		},
	});

	it("redeems a valid token and writes a telegram_links row", async () => {
		seedUser("01HMOD0000000000000000000A", "mod");
		const code = await issueTelegramLinkToken(
			oauthKv as unknown as KVNamespace,
			"01HMOD0000000000000000000A",
		);

		const res = await post(mkEnv(), startUpdate("42", code), SECRET);
		expect(res.status).toBe(200);

		const link = sqlite
			.prepare(
				"SELECT user_id, tg_user_id FROM telegram_links WHERE tg_user_id = '42'",
			)
			.get() as { user_id: string; tg_user_id: string } | undefined;
		expect(link?.user_id).toBe("01HMOD0000000000000000000A");
	});

	it("refuses /start linking in a group chat without consuming the token", async () => {
		seedUser("01HMOD0000000000000000000A", "mod");
		const code = await issueTelegramLinkToken(
			oauthKv as unknown as KVNamespace,
			"01HMOD0000000000000000000A",
		);
		await post(
			mkEnv(),
			{
				update_id: 99,
				message: {
					message_id: 12,
					chat: { id: -100123, type: "supergroup" },
					from: { id: 42 },
					text: `/start ${code}`,
				},
			},
			SECRET,
		);
		expect(sqlite.prepare("SELECT COUNT(*) AS n FROM telegram_links").get()).toEqual({ n: 0 });
		// Token was not consumed, so redeeming in a private DM still succeeds.
		await post(mkEnv(), startUpdate("42", code), SECRET);
		const link = sqlite
			.prepare("SELECT user_id FROM telegram_links WHERE tg_user_id = '42'")
			.get() as { user_id: string } | undefined;
		expect(link?.user_id).toBe("01HMOD0000000000000000000A");
	});

	it("does not link on an invalid / expired code", async () => {
		seedUser("01HMOD0000000000000000000A", "mod");
		await post(mkEnv(), startUpdate("42", "deadbeef".repeat(6)), SECRET);
		const n = (
			sqlite.prepare("SELECT COUNT(*) AS n FROM telegram_links").get() as {
				n: number;
			}
		).n;
		expect(n).toBe(0);
	});
});

describe("POST /telegram/webhook — slash commands are read-only", () => {
	const cmdUpdate = (tgUserId: string, text: string) => ({
		update_id: 4,
		message: {
			message_id: 12,
			chat: { id: 555 },
			from: { id: Number(tgUserId) },
			text,
		},
	});

	it("/queue returns data for a linked mod and mutates nothing", async () => {
		seedUser("01HMOD0000000000000000000A", "mod");
		await linkOperator("42", "01HMOD0000000000000000000A");
		await seedComment("pending");

		const res = await post(mkEnv(), cmdUpdate("42", "/queue"), SECRET);
		expect(res.status).toBe(200);
		// Replied with a sendMessage; no audit rows written by a read command.
		expect(tgCalls.some((c) => c.method === "sendMessage")).toBe(true);
		const audits = (
			sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log").get() as {
				n: number;
			}
		).n;
		expect(audits).toBe(0);
	});

	it("a slash command from an unlinked user replies but does not run", async () => {
		const res = await post(mkEnv(), cmdUpdate("7", "/stats"), SECRET);
		expect(res.status).toBe(200);
		// It still answers (the not-linked notice), but writes no audit.
		const audits = (
			sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log").get() as {
				n: number;
			}
		).n;
		expect(audits).toBe(0);
	});
});

describe("POST /telegram/webhook — command readouts and edge replies", () => {
	const MOD = "01HMOD0000000000000000000A";
	const say = (text: string) =>
		post(
			mkEnv(),
			{ update_id: 5, message: { message_id: 13, chat: { id: 555 }, from: { id: 42 }, text } },
			SECRET,
		);
	// Text of the last sendMessage the bot sent.
	const lastReply = () =>
		String(tgCalls.filter((c) => c.method === "sendMessage").at(-1)?.body.text);

	beforeEach(async () => {
		seedUser(MOD, "mod");
		await linkOperator("42", MOD);
	});

	it("/stats, /comment and /user render read-only readouts", async () => {
		const id = await seedComment("pending");
		await say("/stats@GarrulBot");
		expect(lastReply()).toContain("Spam rate (7d): <b>0%</b>");
		await say(`/comment ${id}`);
		expect(lastReply()).toContain("Status: <b>pending</b>");
		expect(lastReply()).toContain("Author: Author");
		expect(lastReply()).toContain(`https://comments.example.com/admin/comments/${id}`);
		await say(`/user ${MOD}`);
		expect(lastReply()).toBe("Your account doesn't have moderation access.");
		expect(auditCount("approve")).toBe(0);
	});

	it("allows admins to run /user while refusing mods", async () => {
		const ADMIN = "01HADMIN00000000000000000B";
		seedUser(ADMIN, "admin");
		await linkOperator("43", ADMIN);
		await say(`/user ${MOD}`);
		expect(lastReply()).toBe("Your account doesn't have moderation access.");
		await post(
			mkEnv(),
			{
				update_id: 9,
				message: {
					message_id: 15,
					chat: { id: 778, type: "private" },
					from: { id: 43 },
					text: `/user ${MOD}`,
				},
			},
			SECRET,
		);
		expect(lastReply()).toContain("Role: <b>mod</b>");
	});

	it("answers usage, not-found and help for bad arguments and unknown commands", async () => {
		const ADMIN = "01HADMIN00000000000000000C";
		seedUser(ADMIN, "admin");
		await linkOperator("44", ADMIN);
		const sayAdmin = (text: string) =>
			post(
				mkEnv(),
				{
					update_id: 10,
					message: {
						message_id: 16,
						chat: { id: 779, type: "private" },
						from: { id: 44 },
						text,
					},
				},
				SECRET,
			);
		await say("/comment");
		expect(lastReply()).toBe("Usage: /comment &lt;id&gt;");
		await sayAdmin("/user");
		expect(lastReply()).toBe("Usage: /user &lt;id&gt;");
		await sayAdmin("/user 01HNOPE");
		expect(lastReply()).toBe("No such user.");
		await say("/frobnicate");
		expect(lastReply()).toContain("<b>Garrul operator bot</b>");
		const before = tgCalls.length;
		await say("hello bot");
		await say("/start");
		expect(tgCalls.length).toBe(before + 2);
	});

	it("resolves reports and acks an unknown callback without acting", async () => {
		const id = await seedComment("approved");
		sqlite
			.prepare(
				`INSERT INTO reports (id, comment_id, reporter_user_id, reason, created_at)
				 VALUES ('r1', ?, '01HAUTHOR000000000000000AB', 'spam', 1)`,
			)
			.run(id);
		const tap = (data: string) =>
			post(
				mkEnv(),
				{ update_id: 6, callback_query: { id: "cbq2", from: { id: 42 }, data } },
				SECRET,
			);
		await tap(encodeCallback("resolve", id));
		const open = sqlite
			.prepare("SELECT COUNT(*) AS n FROM reports WHERE status = 'open'")
			.get() as { n: number };
		expect(open.n).toBe(0);
		await tap("not-a-garrul-callback");
		await tap(encodeCallback("delete", "01HNOPE"));
		const toasts = tgCalls
			.filter((c) => c.method === "answerCallbackQuery")
			.map((c) => c.body.text);
		expect(toasts).toHaveLength(3);
		// No message on the tap, so nothing to edit.
		expect(tgCalls.some((c) => c.method === "editMessageText")).toBe(false);
	});

	it("acks without calling the Bot API when the token is missing", async () => {
		const env = { ...mkEnv(), TELEGRAM_BOT_TOKEN: undefined } as unknown as Bindings;
		const res = await post(env, { update_id: 7, message: { chat: { id: 1 }, text: "/queue" } }, SECRET);
		expect(await res.json()).toEqual({ ok: true });
		expect(tgCalls).toEqual([]);
	});
});

describe("POST /telegram/webhook — refusals that still answer the operator", () => {
	const ADMIN = "01HADMIN00000000000000000A";
	const say = (tgUserId: string, text: string) =>
		post(
			mkEnv(),
			{
				update_id: 8,
				message: {
					message_id: 14,
					chat: { id: 555, type: "private" },
					from: { id: Number(tgUserId) },
					text,
				},
			},
			SECRET,
		);
	const replies = () => tgCalls.filter((c) => c.method === "sendMessage").map((c) => String(c.body.text));
	const toasts = () => tgCalls.filter((c) => c.method === "answerCallbackQuery").map((c) => String(c.body.text));

	it("tells a linked account that lost its mod role it has no access", async () => {
		seedUser(ADMIN, "user");
		await linkOperator("42", ADMIN);
		await say("42", "/queue");
		expect(replies()).toEqual(["Your account doesn't have moderation access."]);
	});

	it("names an invalid code and an operator deleted before redeeming", async () => {
		await say("42", `/start ${"deadbeef".repeat(6)}`);
		const code = await issueTelegramLinkToken(oauthKv as unknown as KVNamespace, "01HGONE0000000000000000000");
		await say("42", `/start ${code}`);
		expect(replies()).toEqual([
			"That link code is invalid or expired. Generate a fresh one in the admin panel.",
			"Linking failed: that operator account no longer exists.",
		]);
		expect(sqlite.prepare("SELECT COUNT(*) AS n FROM telegram_links").get()).toEqual({ n: 0 });
	});

	it("refuses to ban the operator's own comment", async () => {
		seedUser(ADMIN, "admin");
		await linkOperator("42", ADMIN);
		const id = await seedComment("approved");
		sqlite.prepare("UPDATE comments SET user_id = ? WHERE id = ?").run(ADMIN, id);
		await post(
			mkEnv(),
			{ update_id: 9, callback_query: { id: "cbq3", from: { id: 42 }, data: encodeCallback("ban", id) } },
			SECRET,
		);
		expect(toasts()).toEqual(["Not banned: that is you, or the last admin who can still sign in."]);
		expect(sqlite.prepare("SELECT is_banned FROM users WHERE id = ?").get(ADMIN)).toEqual({ is_banned: 0 });
	});

	it("throttles a flood from one Telegram user with a reply, not silence", async () => {
		installMockCaches();
		try {
			seedUser(ADMIN, "mod");
			await linkOperator("42", ADMIN);
			for (let i = 0; i < 11; i++) await say("42", "/queue");
			expect(replies().at(-1)).toBe("Slow down a moment and try again.");
			expect(replies().filter((r) => r.includes("Moderation queue"))).toHaveLength(10);
		} finally {
			uninstallMockCaches();
		}
	});
});

describe("POST /telegram/webhook — ban, flagged posts and callback floods", () => {
	const MOD = "01HMOD0000000000000000000B";
	const tap = (data: string) =>
		post(
			{ ...mkEnv(), SESSIONS: openKv() } as unknown as Bindings,
			{ update_id: 10, callback_query: { id: "cbq4", from: { id: 42 }, data } }, SECRET);
	const toasts = () => tgCalls.filter((c) => c.method === "answerCallbackQuery").map((c) => String(c.body.text));

	it("names the most-flagged post in /queue", async () => {
		seedUser(MOD, "mod");
		await linkOperator("42", MOD);
		const id = await seedComment("approved");
		sqlite
			.prepare(
				`INSERT INTO reports (id, comment_id, reporter_user_id, reason, status, created_at)
				 VALUES ('r1', ?, NULL, 'spam', 'open', 1)`,
			)
			.run(id);
		await post(
			mkEnv(),
			{ update_id: 11, message: { message_id: 15, chat: { id: 555 }, from: { id: 42 }, text: "/queue" } },
			SECRET,
		);
		const text = tgCalls.find((c) => c.method === "sendMessage")?.body.text;
		expect(String(text)).toContain("Most flagged: <code>hello</code> (1)");
	});

	it("answers a flood of button taps with a toast, not silence", async () => {
		installMockCaches();
		try {
			seedUser(MOD, "mod");
			await linkOperator("42", MOD);
			const id = await seedComment("pending");
			for (let i = 0; i < 11; i++) await tap(encodeCallback("approve", id));
			expect(toasts().at(-1)).toBe("Slow down a moment and try again.");
		} finally {
			uninstallMockCaches();
		}
	});
});

describe("queue review", () => {
	const cb = (data: string) => ({
		update_id: 3,
		callback_query: {
			id: "cbq-q",
			from: { id: 42 },
			message: { message_id: 10, chat: { id: 555 }, text: "x" },
			data,
		},
	});
	type Kb = { inline_keyboard: { text: string; callback_data: string }[][] };
	const lastEdit = () =>
		[...tgCalls].reverse().find((c) => c.method === "editMessageText");
	const seedThree = async () => {
		const ids: string[] = [];
		for (let i = 0; i < 3; i++) {
			const id = await seedComment("pending");
			sqlite
				.prepare("UPDATE comments SET created_at = ?, body_md = ? WHERE id = ?")
				.run(1_700_000_001_000 + i * 1000, `body ${i} <b>`, id as string);
			ids.push(id);
		}
		return ids;
	};
	const asMod = async () => {
		seedUser("01HMOD0000000000000000000A", "mod");
		await linkOperator("42", "01HMOD0000000000000000000A");
	};

	it("/queue carries a Review button and unchanged text", async () => {
		await asMod();
		await post(
			mkEnv(),
			{
				update_id: 1,
				message: { message_id: 1, chat: { id: 555 }, from: { id: 42 }, text: "/queue" },
			},
			SECRET,
		);
		const send = tgCalls.find((c) => c.method === "sendMessage");
		expect(String(send?.body.text).startsWith("<b>Moderation queue</b>")).toBe(true);
		expect(send?.body.reply_markup).toEqual({
			inline_keyboard: [[{ text: "Review ▶", callback_data: "g:rv:-" }]],
		});
	});

	it("rv shows the oldest pending card; nx walks on and ends empty", async () => {
		await asMod();
		const [a, b, c] = (await seedThree()) as [string, string, string];
		await post(mkEnv(), cb("g:rv:-"), SECRET);
		let e = lastEdit();
		expect(String(e?.body.text)).toContain("Pending comment");
		expect(String(e?.body.text)).toContain("body 0 &lt;b&gt;");
		const rows = ((e?.body.reply_markup ?? { inline_keyboard: [] }) as Kb).inline_keyboard;
		expect(rows[0]?.map((x) => x.callback_data)).toEqual([`g:approve:${a}:q`, `g:spam:${a}:q`]);
		expect(rows.at(-1)).toEqual([{ text: "⏭ Next", callback_data: `g:nx:${a}` }]);

		await post(mkEnv(), cb(`g:nx:${a}`), SECRET);
		expect(String(lastEdit()?.body.text)).toContain("body 1");
		expect(JSON.stringify(lastEdit()?.body.reply_markup)).toContain(`g:nx:${b}`);

		sqlite.prepare("UPDATE comments SET status='approved' WHERE id IN (?, ?)").run(a, b);
		await post(mkEnv(), cb(`g:nx:${c}`), SECRET);
		e = lastEdit();
		expect(e?.body.text).toBe("Queue is empty 🎉");
		expect(e?.body.reply_markup).toBeUndefined();
	});

	it("nx on a vanished comment restarts from the oldest pending", async () => {
		await asMod();
		const [a] = (await seedThree()) as [string];
		await post(mkEnv(), cb("g:nx:01HGONE00000000000000000XX"), SECRET);
		expect(JSON.stringify(lastEdit()?.body.reply_markup)).toContain(`g:nx:${a}`);
	});

	it("an action on a queue card keeps Next and the done-by line", async () => {
		await asMod();
		const [a] = (await seedThree()) as [string];
		await post(mkEnv(), cb(`g:approve:${a}:q`), SECRET);
		expect(commentStatus(a)).toBe("approved");
		const e = lastEdit();
		expect(String(e?.body.text)).toContain("Approved by");
		expect(JSON.stringify(e?.body.reply_markup)).toContain(`g:nx:${a}`);
	});

	it("rv and nx are refused for a non-mod", async () => {
		seedUser("01HUSER000000000000000000A", "user");
		await linkOperator("42", "01HUSER000000000000000000A");
		await seedThree();
		await post(mkEnv(), cb("g:rv:-"), SECRET);
		expect(lastEdit()).toBeUndefined();
	});
});

describe("POST /telegram/webhook — ban reason, /unban and /user ban state", () => {
	const ADMIN = "01HADMIN00000000000000000B";
	const MOD = "01HMOD0000000000000000000C";
	const AUTHOR = "01HAUTHOR000000000000000AB";
	const BOT_ID = 123; // from the "123:ABC" test token
	const PROMPT = (id: string) =>
		`Ban reason for comment ${id} — send the reason as a reply to this message.`;
	const replies = () => tgCalls.filter((c) => c.method === "sendMessage");
	const lastText = () => String(replies().at(-1)?.body.text);
	const answer = (tgUserId: string, text: string, promptText: string, fromId = BOT_ID) =>
		post(
			{ ...mkEnv(), SESSIONS: openKv() } as unknown as Bindings,
			{
				update_id: 20,
				message: {
					message_id: 30,
					chat: { id: 555 },
					from: { id: Number(tgUserId) },
					text,
					reply_to_message: { message_id: 29, chat: { id: 555 }, from: { id: fromId }, text: promptText },
				},
			},
			SECRET,
		);
	const say = (tgUserId: string, text: string) =>
		post(
			mkEnv(),
			{ update_id: 21, message: { message_id: 31, chat: { id: 555 }, from: { id: Number(tgUserId) }, text } },
			SECRET,
		);
	const isBanned = (id: string) =>
		(sqlite.prepare("SELECT is_banned FROM users WHERE id = ?").get(id) as { is_banned: number }).is_banned;
	const banReason = () =>
		(sqlite.prepare("SELECT reason FROM audit_log WHERE action = 'ban'").get() as { reason: string | null } | undefined)
			?.reason;

	beforeEach(async () => {
		seedUser(ADMIN, "admin", "Boss");
		seedUser(MOD, "mod");
		await linkOperator("42", ADMIN);
		await linkOperator("43", MOD);
	});

	it("ban reason: an admin banr tap sends a force_reply prompt", async () => {
		const id = await seedComment("approved");
		await post(
			mkEnv(),
			{
				update_id: 22,
				callback_query: {
					id: "cb",
					from: { id: 42 },
					message: { message_id: 10, chat: { id: 555 }, text: "alert" },
					data: encodeCallback("banr", id),
				},
			},
			SECRET,
		);
		expect(lastText()).toBe(
			`Ban reason for comment <code>${id}</code> — send the reason as a reply to this message, <a href="tg://user?id=42">Boss</a>.`,
		);
		expect(replies().at(-1)?.body.reply_markup).toEqual({ force_reply: true, selective: true });
		expect(tgCalls.find((c) => c.method === "answerCallbackQuery")?.body.text).toBeUndefined();
	});

	it("ban reason: a mod banr tap is refused with a toast and no prompt", async () => {
		const id = await seedComment("approved");
		await post(
			mkEnv(),
			{
				update_id: 22,
				callback_query: { id: "cb", from: { id: 43 }, message: { message_id: 10, chat: { id: 555 } }, data: encodeCallback("banr", id) },
			},
			SECRET,
		);
		expect(replies()).toHaveLength(0);
		expect(tgCalls.find((c) => c.method === "answerCallbackQuery")?.body.text).toBe(
			"Your account doesn't have moderation access.",
		);
	});

	it("ban reason: an admin's reply bans the author with the trimmed, capped text", async () => {
		const id = await seedComment("approved");
		await answer("42", `  ${"x".repeat(600)}  `, PROMPT(id));
		expect(isBanned(AUTHOR)).toBe(1);
		expect(banReason()).toBe("x".repeat(500));
		expect(lastText()).toBe("<b>Banned by Boss</b>");
	});

	it("ban reason: a reply to a message not from the bot is ignored as a prompt answer", async () => {
		const id = await seedComment("approved");
		await answer("42", "spam farm", PROMPT(id), 999);
		expect(isBanned(AUTHOR)).toBe(0);
		expect(auditCount("ban")).toBe(0);
	});

	it("ban reason: a mod's reply is refused and nothing is banned", async () => {
		const id = await seedComment("approved");
		await answer("43", "spam farm", PROMPT(id));
		expect(lastText()).toBe("Your account doesn't have moderation access.");
		expect(isBanned(AUTHOR)).toBe(0);
		expect(auditCount("ban")).toBe(0);
	});

	it("ban reason: the staff and self guards still run on a prompt answer", async () => {
		const id = await seedComment("approved");
		sqlite.prepare("UPDATE comments SET user_id = ? WHERE id = ?").run(ADMIN, id);
		await answer("42", "oops", PROMPT(id));
		expect(isBanned(ADMIN)).toBe(0);
		expect(lastText()).toBe("Not banned: that is you, or the last admin who can still sign in.");
	});

	it("unban: an admin lifts a ban and it is audited; a mod is refused", async () => {
		sqlite.prepare("UPDATE users SET is_banned = 1 WHERE id = ?").run(AUTHOR);
		await say("43", `/unban ${AUTHOR}`);
		expect(lastText()).toBe("Your account doesn't have moderation access.");
		expect(isBanned(AUTHOR)).toBe(1);
		await say("42", "/unban");
		expect(lastText()).toBe("Usage: /unban &lt;id&gt;");
		await say("42", "/unban 01HNOPE");
		expect(lastText()).toBe("No such user.");
		await say("42", `/unban ${AUTHOR}`);
		expect(lastText()).toBe("Unbanned Author.");
		expect(isBanned(AUTHOR)).toBe(0);
		expect(auditCount("unban")).toBe(1);
	});

	it("/user shows the ban reason, no reason, purged audit, or not banned", async () => {
		await say("42", `/user ${AUTHOR}`);
		expect(lastText()).toContain("\nNot banned");
		expect(lastText()).not.toContain("⛔");
		const id = await seedComment("approved");
		await answer("42", "a <b> reason", PROMPT(id));
		await say("42", `/user ${AUTHOR}`);
		expect(lastText()).toContain("Banned — a &lt;b&gt; reason");
		sqlite.prepare("UPDATE audit_log SET reason = NULL WHERE action = 'ban'").run();
		await say("42", `/user ${AUTHOR}`);
		expect(lastText()).toContain("Banned — no reason given");
		sqlite.prepare("DELETE FROM audit_log").run();
		await say("42", `/user ${AUTHOR}`);
		expect(lastText()).toContain("Banned — reason no longer available");
	});
});

describe("POST /telegram/webhook — reply with saved replies", () => {
	const ADMIN = "01HADMIN00000000000000000B";
	const MOD = "01HMOD0000000000000000000C";
	const OTHER = "01HMOD0000000000000000000D";
	const BOT_ID = 123;
	const TS = 1_700_000_000_000;
	const sent = () => tgCalls.filter((c) => c.method === "sendMessage");
	const lastText = () => String(sent().at(-1)?.body.text);
	const keyboard = () =>
		(
			sent().at(-1)?.body.reply_markup as
				| { inline_keyboard: { text: string; callback_data: string }[][] }
				| undefined
		)?.inline_keyboard ?? [];
	const preset = (id: string, owner: string, scope: "private" | "shared", title: string, body = "Hi {name}") =>
		sqlite
			.prepare(
				"INSERT INTO saved_replies (id, owner_id, title, body_md, scope, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
			)
			.run(id, owner, title, body, scope, TS, TS);
	const tap = (tgUserId: string, data: string, chatType = "private") =>
		post(
			mkEnv(),
			{
				update_id: 40,
				callback_query: {
					id: "cb",
					from: { id: Number(tgUserId) },
					message: { message_id: 10, chat: { id: 555, type: chatType }, text: "picker" },
					data,
				},
			},
			SECRET,
		);
	const answerPrompt = (tgUserId: string, text: string, promptText: string, fromId = BOT_ID) =>
		post(
			mkEnv(),
			{
				update_id: 41,
				message: {
					message_id: 30,
					chat: { id: 555, type: "private" },
					from: { id: Number(tgUserId) },
					text,
					reply_to_message: { message_id: 29, chat: { id: 555 }, from: { id: fromId }, text: promptText },
				},
			},
			SECRET,
		);
	const replyRows = () =>
		sqlite.prepare("SELECT body_md, parent_id FROM comments WHERE parent_id IS NOT NULL").all() as {
			body_md: string;
			parent_id: string;
		}[];
	const auditSaved = () =>
		(sqlite.prepare("SELECT meta FROM audit_log WHERE action = 'comment.reply'").get() as { meta: string } | undefined)
			?.meta;

	beforeEach(async () => {
		seedUser(ADMIN, "admin", "Boss");
		seedUser(MOD, "mod", "Moddy");
		seedUser(OTHER, "mod", "Other");
		await linkOperator("42", ADMIN);
		await linkOperator("43", MOD);
		await linkOperator("44", OTHER);
	});

	it("reply tap lists presets with truncated labels, Write custom, and caps at 99", async () => {
		const id = await seedComment("approved");
		const long = "L".repeat(70);
		preset("01HSR00000000000000000000A", MOD, "shared", long);
		for (let i = 0; i < 100; i++) preset(`01HSR0000000000000000${String(i).padStart(5, "0")}`, MOD, "shared", `t${i}`);
		await tap("43", encodeCallback("reply", id));
		expect(lastText()).toBe(`Reply to comment <code>${id}</code>:`);
		const rows = keyboard();
		expect(rows).toHaveLength(100);
		expect(rows.at(-1)).toEqual([{ text: "✏️ Write custom", callback_data: `g:rc:${id}` }]);
		const labels = rows.slice(0, -1).map((r) => r[0]?.text ?? "");
		expect(labels).toContain(`${"L".repeat(60)}…`);
		expect(rows[0]?.[0]?.callback_data).toMatch(new RegExp(`^g:sr:${id}:01HSR`));
	});

	it("reply tap with no presets still offers Write custom", async () => {
		const id = await seedComment("approved");
		await tap("43", encodeCallback("reply", id));
		expect(keyboard()).toEqual([[{ text: "✏️ Write custom", callback_data: `g:rc:${id}` }]]);
	});

	it("group chats list only shared presets; private lists own private plus shared", async () => {
		const id = await seedComment("approved");
		preset("01HSR00000000000000000000S", OTHER, "shared", "Shared one");
		preset("01HSR00000000000000000000M", MOD, "private", "Mine");
		preset("01HSR00000000000000000000X", OTHER, "private", "Theirs");
		await tap("43", encodeCallback("reply", id), "supergroup");
		expect(keyboard().flat().map((b) => b.text)).toEqual(["Shared one", "✏️ Write custom"]);
		await tap("43", encodeCallback("reply", id), "private");
		expect(keyboard().flat().map((b) => b.text).sort()).toEqual(["Mine", "Shared one", "✏️ Write custom"].sort());
	});

	it("sr tap posts the expanded preset, audits saved_reply_id and edits the picker", async () => {
		const id = await seedComment("approved");
		preset("01HSR00000000000000000000S", OTHER, "shared", "Hello", "Hi {name} from {mod}");
		await tap("43", encodePayload("telegram", "sr", id, ["01HSR00000000000000000000S"]));
		expect(replyRows()).toEqual([{ body_md: "Hi Author from Moddy", parent_id: id }]);
		expect(auditSaved()).toContain("01HSR00000000000000000000S");
		const edit = tgCalls.find((c) => c.method === "editMessageText");
		expect(edit?.body.text).toBe("Reply posted by Moddy");
		expect(edit?.body.reply_markup).toBeUndefined();
	});

	it("sr with a private preset from a group or a non-owner posts nothing", async () => {
		const id = await seedComment("approved");
		preset("01HSR00000000000000000000M", MOD, "private", "Mine");
		const data = encodePayload("telegram", "sr", id, ["01HSR00000000000000000000M"]);
		await tap("43", data, "group");
		expect(lastText()).toBe("That saved reply isn't available here.");
		await tap("44", data, "private");
		expect(lastText()).toBe("That saved reply isn't available here.");
		expect(replyRows()).toHaveLength(0);
	});

	it("rc tap sends a force_reply prompt; the reply posts verbatim", async () => {
		const id = await seedComment("approved");
		await tap("43", encodeCallback("rc", id));
		// selective force_reply targets only @mentioned users, so the tapping moderator is mentioned.
		const prompt = `Reply to comment <code>${id}</code> — send your text as a reply to this message, <a href="tg://user?id=43">Moddy</a>.`;
		expect(lastText()).toBe(prompt);
		expect(sent().at(-1)?.body.reply_markup).toEqual({ force_reply: true, selective: true });
		await answerPrompt("43", "Thanks {name}", `Reply to comment ${id} — send your text as a reply to this message.`);
		expect(replyRows()).toEqual([{ body_md: "Thanks {name}", parent_id: id }]);
		expect(lastText()).toBe("Reply posted by Moddy");
		await answerPrompt("43", "ignored", `Reply to comment ${id} — send`, 999);
		expect(replyRows()).toHaveLength(1);
	});

	it("refusals answer the operator in chat", async () => {
		const gone = await seedComment("deleted");
		const prompt = (cid: string) => `Reply to comment ${cid} — send your text as a reply to this message.`;
		await answerPrompt("43", "x", prompt(gone));
		expect(lastText()).toBe("That comment was deleted.");
		const ok = await seedComment("approved");
		await answerPrompt("43", "x".repeat(20_000), prompt(ok));
		expect(lastText()).toMatch(/^Reply too long \(max \d+ characters\)\.$/);
		sqlite.prepare("UPDATE comments SET depth = 99 WHERE id = ?").run(ok);
		await answerPrompt("43", "hi", prompt(ok));
		expect(lastText()).toBe("That thread is too deep to reply to. Reply higher up from the dashboard.");
		expect(replyRows()).toHaveLength(0);
	});

	it("a reply prompt answer passes the real executionCtx downstream", async () => {
		vi.mocked(fireWebhook).mockClear();
		const id = await seedComment("approved");
		await answerPrompt("43", "hello", `Reply to comment ${id} — send your text as a reply to this message.`);
		expect(vi.mocked(fireWebhook)).toHaveBeenCalled();
		const [, ctx] = vi.mocked(fireWebhook).mock.calls[0]!;
		expect(ctx?.waitUntil).toBe(execCtx.waitUntil);
	});

	it("help lists /unban and the staff refusal has no Discord wording", async () => {
		const say = (text: string) =>
			post(mkEnv(), { update_id: 42, message: { message_id: 31, chat: { id: 555 }, from: { id: 42 }, text } }, SECRET);
		await say("/help");
		expect(lastText()).toContain("/unban &lt;id&gt; — lift a ban");
		const { unbanUser } = await import("../src/lib/opbot/actions");
		vi.mocked(unbanUser).mockResolvedValueOnce({ ok: false, error: "target_is_staff" });
		await say(`/unban ${MOD}`);
		expect(lastText()).toBe("You can't unban a moderator or admin.");
	});
});

describe("renderTelegramBody — images", () => {
	const html = `<p><img src="https://img.example.com/i/AAAAAAAAAAAAAAAAAAAAAA.webp" alt="a" loading="lazy" decoding="async"> <img src="https://img.example.com/i/BBBBBBBBBBBBBBBBBBBBBB.png" alt="" loading="lazy" decoding="async"></p>`;

	it("names the image count next to the links", async () => {
		const rows = { ...stubRows, comments: { ...stubRows.comments, body_html: html } };
		const body = JSON.parse(await renderTelegramBody(makeStubDb(rows), payload()));
		expect(body.text).toMatch(/<\/blockquote>[\s\S]*\(2 images\)$/);
	});

	it("keeps the count when the snippet fills the message", async () => {
		const rows = {
			...stubRows,
			comments: { ...stubRows.comments, body_md: "&".repeat(2000), body_html: html },
		};
		const body = JSON.parse(await renderTelegramBody(makeStubDb(rows), payload()));
		expect(body.text.length).toBeLessThanOrEqual(4096);
		expect(body.text.endsWith("</blockquote>\n(2 images)")).toBe(true);
	});
});
