/**
 * Real-SQLite tests for bounded cron digest queries, chunked pooled lookups,
 * bounded table pruning, and 0036_cron_indexes.sql across both fresh installs
 * and populated v2.51.0 upgrades.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
	MAX_NOTIFICATIONS_PER_DIGEST,
	getCommentsByIds,
	getPostsBySlugs,
	getUsersByIds,
	listPendingDigests,
	markDigestSent,
	pruneOwnerLoginTokens,
	pruneSentModeratorNotifications,
	pruneSentNotifications,
	pruneWebhookDeliveries,
} from "../src/db/queries";
import { makeD1 } from "./helpers/admin-sqlite";

const MIGRATIONS_DIR = join(__dirname, "../src/db/migrations");
const migrationFiles = () =>
	readdirSync(MIGRATIONS_DIR)
		.filter((f) => f.endsWith(".sql"))
		.sort();

const openFresh = (): DatabaseSync => {
	const db = new DatabaseSync(":memory:");
	for (const file of migrationFiles()) {
		db.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
	}
	return db;
};

const explain = (db: DatabaseSync, sql: string, ...binds: unknown[]): string[] => {
	const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(binds as never[])) as Array<{
		detail: string;
	}>;
	return rows.map((r) => r.detail);
};

describe("0036_cron_indexes — fresh install, populated upgrade, and EXPLAIN QUERY PLAN", () => {
	it("upgrades a populated v2.51.0 database cleanly and selects 0036 indexes", async () => {
		const sqlite = new DatabaseSync(":memory:");
		const files = migrationFiles();
		const prior = files.filter((f) => !f.startsWith("0036_"));
		const m0036 = files.find((f) => f.startsWith("0036_"));
		expect(m0036).toBe("0036_cron_indexes.sql");
		for (const file of prior) {
			sqlite.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
		}

		// Populate v2.51.0 tables before applying 0036.
		sqlite.prepare("INSERT INTO posts (slug, title, created_at) VALUES ('p1', 'Post 1', 1)").run();
		sqlite.prepare("INSERT INTO users (id, provider, name, created_at) VALUES ('u1', 'github', 'Alice', 1)").run();
		sqlite
			.prepare(
				`INSERT INTO comments (id, post_slug, user_id, body_md, body_html, status, created_at)
				 VALUES ('c1', 'p1', 'u1', 'hi', '<p>hi</p>', 'approved', 1)`,
			)
			.run();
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
		// Seed ~50 rows per table so ANALYZE reflects realistic selectivity rather than a 1-row table scan.
		const insN = sqlite.prepare(
			`INSERT INTO notifications (id, subscription_id, comment_id, created_at, sent_at) VALUES (?, 'sub1', 'c1', ?, ?)`,
		);
		const insM = sqlite.prepare(
			`INSERT INTO moderator_notifications (id, comment_id, reason, created_at, sent_at) VALUES (?, 'c1', 'pending', ?, ?)`,
		);
		const insW = sqlite.prepare(
			`INSERT INTO webhook_deliveries (id, endpoint_id, event, payload, status, attempts, next_attempt_at, created_at)
			 VALUES (?, 'ep1', 'comment.posted', '{}', ?, 1, 0, ?)`,
		);
		const insT = sqlite.prepare(
			`INSERT INTO owner_login_tokens (token_hash, user_id, expires_at, used_at) VALUES (?, 'u1', ?, NULL)`,
		);
		for (let i = 0; i < 50; i++) {
			insN.run(`n_s_${i}`, 50, i < 10 ? 100 : 9_000);
			insN.run(`n_p_${i}`, 5_000 + i, null);
			insM.run(`m_${i}`, 50, i < 10 ? 100 : 9_000);
			insW.run(`w_${i}`, i < 10 ? "delivered" : "pending", i < 10 ? 100 : 9_000);
			insT.run(`h_${i}`, i < 10 ? 100 : 9_000);
		}

		// Apply 0036 on the populated DB and refresh planner stats (like D1 ANALYZE).
		sqlite.exec(readFileSync(join(MIGRATIONS_DIR, m0036!), "utf8"));
		sqlite.exec("ANALYZE");

		const digestPlan = explain(
			sqlite,
			`WITH eligible_subs AS (
			   SELECT s.id AS subscription_id, s.email, s.token, s.post_slug, s.locale,
			          MIN(n.created_at) AS first_at, MIN(n.id) AS first_id
			     FROM notifications n
			     JOIN subscriptions s ON s.id = n.subscription_id
			    WHERE n.sent_at IS NULL
			      AND n.created_at < ?1
			      AND s.unsubscribed_at IS NULL
			      AND s.confirmed_at IS NOT NULL
			    GROUP BY s.id
			    ORDER BY first_at ASC, first_id ASC
			    LIMIT ?2
			 ),
			 ranked AS (
			   SELECT n.id AS notification_id, n.comment_id, e.subscription_id,
			          ROW_NUMBER() OVER (PARTITION BY n.subscription_id ORDER BY n.created_at ASC, n.id ASC) AS rn
			     FROM eligible_subs e
			     JOIN notifications n ON n.subscription_id = e.subscription_id
			    WHERE n.sent_at IS NULL AND n.created_at < ?1
			 )
			 SELECT notification_id FROM ranked WHERE rn <= ?3`,
			1000,
			25,
			50,
		).join("\n");
		expect(digestPlan).toContain("notifications_pending_order_idx");

		const notifPrunePlan = explain(
			sqlite,
			`SELECT id FROM notifications WHERE sent_at IS NOT NULL AND sent_at < ?1 LIMIT 500`,
			1000,
		).join("\n");
		expect(notifPrunePlan).toContain("notifications_sent_at_idx");

		const modPrunePlan = explain(
			sqlite,
			`SELECT id FROM moderator_notifications WHERE sent_at IS NOT NULL AND sent_at < ?1 LIMIT 500`,
			1000,
		).join("\n");
		expect(modPrunePlan).toContain("moderator_notifications_sent_at_idx");

		const webhookPrunePlan = explain(
			sqlite,
			`SELECT id FROM webhook_deliveries WHERE status IN ('delivered', 'giveup') AND created_at < ?1 LIMIT 500`,
			1000,
		).join("\n");
		expect(webhookPrunePlan).toContain("webhook_deliveries_status_created_idx");

		const tokenPrunePlan = explain(
			sqlite,
			`SELECT token_hash FROM owner_login_tokens WHERE expires_at < ?1 LIMIT 500`,
			1000,
		).join("\n");
		expect(tokenPrunePlan).toContain("owner_login_tokens_expires_idx");
	});
});

describe("listPendingDigests CTE and chunked lookups", () => {
	it("caps subscribers at limit and rows per subscriber at MAX_NOTIFICATIONS_PER_DIGEST without splitting", async () => {
		const sqlite = openFresh();
		const db = makeD1(sqlite);
		sqlite.prepare("INSERT INTO posts (slug, title, created_at) VALUES ('p1', 'Post 1', 1)").run();
		sqlite.prepare("INSERT INTO users (id, provider, name, created_at) VALUES ('u1', 'github', 'Alice', 1)").run();

		const insComment = sqlite.prepare(
			`INSERT INTO comments (id, post_slug, user_id, body_md, body_html, status, created_at)
			 VALUES (?, 'p1', 'u1', 'hi', '<p>hi</p>', 'approved', 1)`,
		);
		const insSub = sqlite.prepare(
			`INSERT INTO subscriptions (id, post_slug, email, token, confirmed_at, created_at)
			 VALUES (?, 'p1', ?, ?, 1, 1)`,
		);
		const insNotif = sqlite.prepare(
			`INSERT INTO notifications (id, subscription_id, comment_id, created_at, sent_at)
			 VALUES (?, ?, ?, ?, NULL)`,
		);

		insSub.run("sub1", "s1@example.com", "t1");
		insSub.run("sub2", "s2@example.com", "t2");
		insSub.run("sub3", "s3@example.com", "t3");

		// Interleave sub1 and sub2 rows, with sub1 having 60 (> MAX_NOTIFICATIONS_PER_DIGEST = 50).
		for (let i = 0; i < 60; i++) {
			const cid = `c_${String(i).padStart(3, "0")}`;
			insComment.run(cid);
			insNotif.run(`n1_${String(i).padStart(3, "0")}`, "sub1", cid, 100 + i * 2);
			if (i < 5) {
				insNotif.run(`n2_${String(i).padStart(3, "0")}`, "sub2", cid, 101 + i * 2);
			}
		}
		insNotif.run("n3_000", "sub3", "c_000", 500);

		const batch = await listPendingDigests(db, 10_000, 2);
		expect(batch).toHaveLength(2);
		expect(batch[0]?.subscription_id).toBe("sub1");
		expect(batch[0]?.notification_ids).toHaveLength(MAX_NOTIFICATIONS_PER_DIGEST);
		expect(batch[1]?.subscription_id).toBe("sub2");
		expect(batch[1]?.notification_ids).toHaveLength(5);

		// markDigestSent handles > 90 rows via chunked statements inside db.batch.
		await markDigestSent(db, batch[0]!.notification_ids, "sub1", 99_000);
		const remainingSub1 = await listPendingDigests(db, 10_000, 10);
		const sub1Left = remainingSub1.find((d) => d.subscription_id === "sub1");
		expect(sub1Left?.notification_ids).toHaveLength(10);
	});

	it("chunks getCommentsByIds, getUsersByIds, and getPostsBySlugs within D1's 100-bind limit", async () => {
		const sqlite = openFresh();
		const db = makeD1(sqlite); // throws if any statement binds > 100 params
		const insPost = sqlite.prepare("INSERT INTO posts (slug, title, created_at) VALUES (?, ?, 1)");
		const insUser = sqlite.prepare("INSERT INTO users (id, provider, name, created_at) VALUES (?, 'anon', ?, 1)");
		const insComment = sqlite.prepare(
			`INSERT INTO comments (id, post_slug, user_id, body_md, body_html, status, created_at)
			 VALUES (?, ?, ?, 'hi', '<p>hi</p>', 'approved', 1)`,
		);

		const commentIds: string[] = [];
		const userIds: string[] = [];
		const slugs: string[] = [];
		for (let i = 0; i < 150; i++) {
			const slug = `slug-${i}`;
			const uid = `u-${i}`;
			const cid = `c-${i}`;
			insPost.run(slug, `Title ${i}`);
			insUser.run(uid, `User ${i}`);
			insComment.run(cid, slug, uid);
			slugs.push(slug);
			userIds.push(uid);
			commentIds.push(cid);
		}

		const posts = await getPostsBySlugs(db, [...slugs, slugs[0]!]);
		const users = await getUsersByIds(db, [...userIds, userIds[0]!]);
		const comments = await getCommentsByIds(db, [...commentIds, commentIds[0]!]);
		expect(posts.size).toBe(150);
		expect(users.size).toBe(150);
		expect(comments.size).toBe(150);
	});
});

describe("bounded pruning helpers", () => {
	it("prunes up to limit rows per table, using sent_at for notifications and preserving pending/fresh rows", async () => {
		const sqlite = openFresh();
		const db = makeD1(sqlite);
		sqlite.prepare("INSERT INTO posts (slug, title, created_at) VALUES ('p1', 'Post 1', 1)").run();
		sqlite.prepare("INSERT INTO users (id, provider, name, created_at) VALUES ('u1', 'github', 'Alice', 1)").run();
		sqlite
			.prepare(
				`INSERT INTO comments (id, post_slug, user_id, body_md, body_html, status, created_at)
				 VALUES ('c1', 'p1', 'u1', 'hi', '<p>hi</p>', 'approved', 1)`,
			)
			.run();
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

		// 3 old-sent notifications, 1 old-created-but-recently-sent (must keep!), 1 pending (must keep!).
		const insNotif = sqlite.prepare(
			`INSERT INTO notifications (id, subscription_id, comment_id, created_at, sent_at) VALUES (?, 'sub1', 'c1', ?, ?)`,
		);
		insNotif.run("n_old_1", 10, 100);
		insNotif.run("n_old_2", 10, 100);
		insNotif.run("n_old_3", 10, 100);
		insNotif.run("n_recent_sent", 10, 9_500);
		insNotif.run("n_pending", 10, null);

		// 3 old-sent mod notifications, 1 pending, 1 recent.
		const insMod = sqlite.prepare(
			`INSERT INTO moderator_notifications (id, comment_id, reason, created_at, sent_at) VALUES (?, 'c1', 'pending', ?, ?)`,
		);
		insMod.run("m_old_1", 10, 100);
		insMod.run("m_old_2", 10, 100);
		insMod.run("m_old_3", 10, 100);
		insMod.run("m_recent", 10, 9_500);
		insMod.run("m_pending", 10, null);

		// 3 expired owner tokens, 1 live token.
		const insTok = sqlite.prepare(
			`INSERT INTO owner_login_tokens (token_hash, user_id, expires_at, used_at) VALUES (?, 'u1', ?, NULL)`,
		);
		insTok.run("t_old_1", 100);
		insTok.run("t_old_2", 100);
		insTok.run("t_old_3", 100);
		insTok.run("t_fresh", 9_500);

		// 3 old delivered/giveup webhook deliveries, 1 pending old delivery, 1 fresh delivered.
		const insWh = sqlite.prepare(
			`INSERT INTO webhook_deliveries (id, endpoint_id, event, payload, status, attempts, next_attempt_at, created_at)
			 VALUES (?, 'ep1', 'comment.posted', '{}', ?, 1, 0, ?)`,
		);
		insWh.run("w_old_1", "delivered", 100);
		insWh.run("w_old_2", "giveup", 100);
		insWh.run("w_old_3", "delivered", 100);
		insWh.run("w_pending", "pending", 100);
		insWh.run("w_fresh", "delivered", 9_500);

		expect(await pruneSentNotifications(db, 1_000, 2)).toBe(2);
		expect(await pruneSentNotifications(db, 1_000, 2)).toBe(1);
		expect(sqlite.prepare("SELECT id FROM notifications ORDER BY id").all()).toEqual([
			{ id: "n_pending" },
			{ id: "n_recent_sent" },
		]);

		expect(await pruneSentModeratorNotifications(db, 1_000, 2)).toBe(2);
		expect(await pruneSentModeratorNotifications(db, 1_000, 2)).toBe(1);
		expect(sqlite.prepare("SELECT id FROM moderator_notifications ORDER BY id").all()).toEqual([
			{ id: "m_pending" },
			{ id: "m_recent" },
		]);

		expect(await pruneOwnerLoginTokens(db, 1_000, 2)).toBe(2);
		expect(await pruneOwnerLoginTokens(db, 1_000, 2)).toBe(1);
		expect(sqlite.prepare("SELECT token_hash FROM owner_login_tokens ORDER BY token_hash").all()).toEqual([
			{ token_hash: "t_fresh" },
		]);

		expect(await pruneWebhookDeliveries(db, 1_000, 2)).toBe(2);
		expect(await pruneWebhookDeliveries(db, 1_000, 2)).toBe(1);
		expect(sqlite.prepare("SELECT id FROM webhook_deliveries ORDER BY id").all()).toEqual([
			{ id: "w_fresh" },
			{ id: "w_pending" },
		]);
	});
});
