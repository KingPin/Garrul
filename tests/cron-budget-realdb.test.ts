/**
 * Integration tests for shared CronBudget across all scheduled passes and
 * decoupled idle-tick pruning against REAL SQLite.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	enqueueModeratorNotification,
	enqueueWebhookDelivery,
	setTelegramDigest,
	upsertTelegramLink,
} from "../src/db/queries";
import { CronBudget } from "../src/lib/cron-budget";
import {
	OWNER_TOKEN_RETENTION_MS,
	SENT_MOD_NOTIFICATION_RETENTION_MS,
	SENT_NOTIFICATION_RETENTION_MS,
	runCronPruning,
} from "../src/lib/cron-pruning";
import { runDigest } from "../src/lib/digest";
import { runDiscordDigest } from "../src/lib/discord-digest";
import { runModeratorDigest } from "../src/lib/moderator-digest";
import { bustSettingsCache } from "../src/lib/settings";
import { runTelegramDigest } from "../src/lib/telegram-digest";
import { runWebhookRetries } from "../src/lib/webhook";
import { ADMIN_ID, MOD_ID, adminHarness } from "./helpers/admin-sqlite";

const NOW = Date.now();
const DAY = 24 * 60 * 60 * 1000;

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("idle cron tick pruning (#18)", () => {
	it("retires expired rows across all 4 pruned tables while keeping pending and recent rows", async () => {
		const { env, sqlite } = adminHarness();
		sqlite.prepare("INSERT INTO posts (slug, title, created_at) VALUES ('p1', 'Post 1', 1)").run();
		sqlite
			.prepare(
				`INSERT INTO comments (id, post_slug, user_id, body_md, body_html, status, created_at)
				 VALUES ('c1', 'p1', ?, 'hi', '<p>hi</p>', 'approved', 1)`,
			)
			.run(ADMIN_ID);
		sqlite
			.prepare(
				`INSERT INTO subscriptions (id, post_slug, email, token, confirmed_at, created_at)
				 VALUES ('sub1', 'p1', 'a@example.com', 'tok1', 1, 1)`,
			)
			.run();
		sqlite
			.prepare(
				`INSERT INTO webhook_endpoints (id, url, adapter, enabled, fail_count, created_at, updated_at)
				 VALUES ('ep1', 'https://example.org/hook', 'generic', 1, 0, 1, 1)`,
			)
			.run();

		const insNotif = sqlite.prepare(
			`INSERT INTO notifications (id, subscription_id, comment_id, created_at, sent_at) VALUES (?, 'sub1', 'c1', ?, ?)`,
		);
		insNotif.run("n_expired", 1, NOW - SENT_NOTIFICATION_RETENTION_MS - 1_000);
		insNotif.run("n_recent", 1, NOW - 1_000);
		insNotif.run("n_pending", NOW - 10 * 60 * 1000, null);

		const insMod = sqlite.prepare(
			`INSERT INTO moderator_notifications (id, comment_id, reason, created_at, sent_at) VALUES (?, 'c1', 'pending', ?, ?)`,
		);
		insMod.run("m_expired", 1, NOW - SENT_MOD_NOTIFICATION_RETENTION_MS - 1_000);
		insMod.run("m_recent", 1, NOW - 1_000);
		insMod.run("m_pending", NOW - 10 * 60 * 1000, null);

		const insTok = sqlite.prepare(
			`INSERT INTO owner_login_tokens (token_hash, user_id, expires_at, used_at) VALUES (?, ?, ?, NULL)`,
		);
		insTok.run("t_expired", ADMIN_ID, NOW - OWNER_TOKEN_RETENTION_MS - 1_000);
		insTok.run("t_live", ADMIN_ID, NOW + 60_000);

		const insWh = sqlite.prepare(
			`INSERT INTO webhook_deliveries (id, endpoint_id, event, payload, status, attempts, next_attempt_at, created_at)
			 VALUES (?, 'ep1', 'comment.posted', '{}', ?, 1, ?, ?)`,
		);
		insWh.run("w_expired", "delivered", 0, NOW - 40 * DAY);
		insWh.run("w_pending_future", "pending", NOW + 60_000, NOW - 40 * DAY);

		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);

		const budget = new CronBudget();
		await runWebhookRetries(env, budget);
		const counts = await runCronPruning(env, NOW, budget);

		expect(fetchMock).not.toHaveBeenCalled();
		expect(counts).toEqual({
			notifications: 1,
			moderatorNotifications: 1,
			ownerTokens: 1,
		});
		expect(sqlite.prepare("SELECT id FROM notifications ORDER BY id").all()).toEqual([
			{ id: "n_pending" },
			{ id: "n_recent" },
		]);
		expect(sqlite.prepare("SELECT id FROM moderator_notifications ORDER BY id").all()).toEqual([
			{ id: "m_pending" },
			{ id: "m_recent" },
		]);
		expect(sqlite.prepare("SELECT token_hash FROM owner_login_tokens ORDER BY token_hash").all()).toEqual([
			{ token_hash: "t_live" },
		]);
		expect(sqlite.prepare("SELECT id FROM webhook_deliveries ORDER BY id").all()).toEqual([
			{ id: "w_pending_future" },
		]);
	});
});

describe("busy cron tick shared budget (#5)", () => {
	it("caps outbound fetches across all passes, handles mixed mail outcomes, and defers overflow to next tick", async () => {
		const { env, sqlite } = adminHarness({
			EMAIL_PROVIDER: "resend",
			RESEND_API_KEY: "re_test",
			EMAIL_FROM: "comments@example.com",
			PUBLIC_BASE_URL: "https://comments.example.com",
			ADMIN_EMAILS: "mod@example.com",
			MODERATOR_EMAIL_ENABLED: "true",
			TELEGRAM_BOT_TOKEN: "tg-tok",
			DISCORD_BOT_TOKEN: "dc-tok",
			DISCORD_PUBLIC_KEY: "ab".repeat(32),
		});
		sqlite
			.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('moderator_email_enabled', 'true', 1), ('discord_digest_channel_id', '555555555555555555', 1)")
			.run();
		await bustSettingsCache(env);

		sqlite.prepare("INSERT INTO posts (slug, title, created_at) VALUES ('p1', 'Post 1', 1)").run();
		sqlite
			.prepare(
				`INSERT INTO comments (id, post_slug, user_id, body_md, body_html, status, created_at)
				 VALUES ('c_ok', 'p1', ?, 'good', '<p>good</p>', 'approved', 1),
				        ('c_del', 'p1', ?, 'gone', '<p>gone</p>', 'deleted', 1),
				        ('c_pend', 'p1', ?, 'hold', '<p>hold</p>', 'pending', 1)`,
			)
			.run(ADMIN_ID, ADMIN_ID, ADMIN_ID);

		// Moderator digest pending item (older than 5 min debounce).
		await enqueueModeratorNotification(env.DB, "c_pend", "pending");
		sqlite.prepare("UPDATE moderator_notifications SET created_at = ?").run(NOW - 10 * 60 * 1000);

		// Subscriber digests: s1 (ok), s2 (mail failure -> retry next tick), s3 (empty/deleted -> cleared), s4 (deferred by budget).
		const insSub = sqlite.prepare(
			`INSERT INTO subscriptions (id, post_slug, email, token, confirmed_at, created_at)
			 VALUES (?, 'p1', ?, ?, 1, 1)`,
		);
		const insNotif = sqlite.prepare(
			`INSERT INTO notifications (id, subscription_id, comment_id, created_at, sent_at)
			 VALUES (?, ?, ?, ?, NULL)`,
		);
		insSub.run("s1", "s1@example.com", "t1");
		insSub.run("s2", "s2@example.com", "t2");
		insSub.run("s3", "s3@example.com", "t3");
		insSub.run("s4", "s4@example.com", "t4");
		insNotif.run("n1", "s1", "c_ok", NOW - 10 * 60 * 1000 - 40);
		insNotif.run("n2", "s2", "c_ok", NOW - 10 * 60 * 1000 - 30);
		insNotif.run("n3", "s3", "c_del", NOW - 10 * 60 * 1000 - 20);
		insNotif.run("n4", "s4", "c_ok", NOW - 10 * 60 * 1000 - 10);

		// Webhook retry + chat digests.
		sqlite
			.prepare(
				`INSERT INTO webhook_endpoints (id, url, adapter, enabled, fail_count, created_at, updated_at)
				 VALUES ('ep1', 'https://example.org/hook', 'generic', 1, 0, 1, 1)`,
			)
			.run();
		await enqueueWebhookDelivery(env.DB, "ep1", "comment.posted", '{"ok":true}', 1);
		await upsertTelegramLink(env.DB, { tg_user_id: "tg1", tg_chat_id: "chat1", user_id: MOD_ID });
		await setTelegramDigest(env.DB, MOD_ID, true);

		const calls: string[] = [];
		const warnSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				calls.push(url);
				if (new URL(url).hostname === "api.resend.com") {
					const body = JSON.parse(String(init?.body)) as { to: string[] };
					if (body.to[0] === "s2@example.com") {
						return new Response(JSON.stringify({ name: "rate_limit" }), { status: 429 });
					}
					return new Response(JSON.stringify({ id: "mail-ok" }), { status: 200 });
				}
				return new Response(JSON.stringify({ ok: true, id: "ok" }), { status: 200 });
			}),
		);

		try {
			// Tight budget: 4 outbound fetches total across all passes!
			// moderator(1) + digest(s1=1, s2=1, s3=0, s4 deferred) + webhook(1) = 4 fetches.
			// Telegram and Discord see 0 remaining fetches and defer cleanly without stamping LAST_SENT_KEY.
			const budget = new CronBudget({ maxFetches: 4, maxQueries: 45 });
			await runModeratorDigest(env, NOW, budget);
			await runDigest(env, NOW, budget);
			await runWebhookRetries(env, budget);
			await runTelegramDigest(env, NOW, budget);
			await runDiscordDigest(env, NOW, budget);
			await runCronPruning(env, NOW, budget);

			expect(calls.length).toBeLessThanOrEqual(4);
			expect(calls).toHaveLength(4);
			expect(
				sqlite
					.prepare("SELECT id FROM notifications WHERE sent_at IS NULL ORDER BY id")
					.all(),
			).toEqual([{ id: "n2" }, { id: "n4" }]);
			expect(
				sqlite.prepare("SELECT key FROM settings WHERE key IN ('tg_digest_last_sent_at', 'dc_digest_last_sent_at')").all(),
			).toEqual([]);

			// Next tick with a fresh CronBudget drains s2, s4, Telegram, and Discord.
			calls.length = 0;
			vi.stubGlobal(
				"fetch",
				vi.fn(async (url: string) => {
					calls.push(url);
					return new Response(JSON.stringify({ ok: true, id: "ok" }), { status: 200 });
				}),
			);
			const nextBudget = new CronBudget();
			await runModeratorDigest(env, NOW + 5 * 60 * 1000, nextBudget);
			await runDigest(env, NOW + 5 * 60 * 1000, nextBudget);
			await runWebhookRetries(env, nextBudget);
			await runTelegramDigest(env, NOW + 5 * 60 * 1000, nextBudget);
			await runDiscordDigest(env, NOW + 5 * 60 * 1000, nextBudget);

			expect(
				sqlite.prepare("SELECT COUNT(*) AS n FROM notifications WHERE sent_at IS NULL").get(),
			).toEqual({ n: 0 });
			expect(calls.some((u) => new URL(u).hostname === "api.telegram.org")).toBe(true);
			expect(calls.some((u) => new URL(u).hostname === "discord.com")).toBe(true);
		} finally {
			warnSpy.mockRestore();
		}
	});
});
