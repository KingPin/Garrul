/**
 * Real-SQLite query-plan verification for migration 0037 (fresh install +
 * populated v2.51.0 upgrade) and multi-chunk loadAuthors batching (#12).
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	adminGetCommentDetail,
	adminStats,
	eraseUserData,
	exportUserData,
	listLatestApprovedComments,
} from "../src/db/queries";
import type { Bindings } from "../src/index";
import { loadSettings } from "../src/lib/settings";
import { buildTreePage } from "../src/routes/api.comments";

const MIGRATIONS_DIR = join(__dirname, "../src/db/migrations");
const ALL_MIGRATIONS = readdirSync(MIGRATIONS_DIR)
	.filter((f) => f.endsWith(".sql"))
	.sort();

type RecordedStmt = { sql: string; binds: unknown[] };

const makeSpyD1 = (sqlite: DatabaseSync) => {
	const recorded: RecordedStmt[] = [];
	const batchSizes: number[] = [];
	// Serialize batch() transactions across concurrent Promise.all callers on one DatabaseSync.
	let txChain: Promise<void> = Promise.resolve();

	const makeStmt = (sql: string) => {
		const stmt = sqlite.prepare(sql);
		let bound: unknown[] = [];
		return {
			sql,
			bind(...args: unknown[]) {
				if (args.length > 100) {
					throw new Error(`D1: ${args.length} bound parameters > 100`);
				}
				bound = args;
				return this;
			},
			async first<T>() {
				recorded.push({ sql, binds: bound });
				return (stmt.get(...(bound as never[])) ?? null) as T | null;
			},
			async all<T>() {
				recorded.push({ sql, binds: bound });
				return { results: stmt.all(...(bound as never[])) as T[] };
			},
			async run() {
				recorded.push({ sql, binds: bound });
				const r = stmt.run(...(bound as never[]));
				return { success: true, meta: { changes: r.changes } };
			},
		};
	};

	const db = {
		prepare(sql: string) {
			return makeStmt(sql);
		},
		async batch(stmts: ReturnType<typeof makeStmt>[]) {
			batchSizes.push(stmts.length);
			const run = async () => {
				sqlite.exec("BEGIN");
				try {
					const out = [];
					for (const s of stmts) {
						out.push(
							await (/^\s*(INSERT|UPDATE|DELETE)/i.test(s.sql)
								? s.run()
								: s.all()),
						);
					}
					sqlite.exec("COMMIT");
					return out;
				} catch (err) {
					sqlite.exec("ROLLBACK");
					throw err;
				}
			};
			const next = txChain.then(run, run);
			txChain = next.then(
				() => {},
				() => {},
			);
			return next;
		},
	} as unknown as D1Database;

	const explain = (predicate: (sql: string) => boolean): string => {
		const hit = recorded.find((r) => predicate(r.sql));
		if (!hit) {
			throw new Error(`No recorded SQL matched predicate. Saw:\n${recorded.map((r) => r.sql).join("\n---\n")}`);
		}
		return (
			sqlite
				.prepare(`EXPLAIN QUERY PLAN ${hit.sql}`)
				.all(...(hit.binds as never[])) as { detail: string }[]
		)
			.map((r) => r.detail)
			.join("\n");
	};

	return { db, recorded, batchSizes, explain };
};

const seedPopulatedData = (sqlite: DatabaseSync) => {
	const insUser = sqlite.prepare(
		`INSERT INTO users (id, provider, provider_id, name, email, is_admin, is_banned, role, created_at)
		 VALUES (?, 'anon', ?, ?, ?, 0, ?, 'user', ?)`,
	);
	for (let i = 0; i < 60; i++) {
		insUser.run(
			`u${String(i).padStart(3, "0")}`,
			`p${i}`,
			`User ${i}`,
			`u${i}@example.com`,
			i < 2 ? 1 : 0,
			1_700_000_000_000 + i,
		);
	}
	sqlite
		.prepare("INSERT INTO posts (slug, title, created_at) VALUES ('quiet', 'Quiet', 1), ('busy', 'Busy', 1)")
		.run();

	const insComment = sqlite.prepare(
		`INSERT INTO comments (id, post_slug, user_id, body_md, body_html, status, ip_hash, created_at, depth)
		 VALUES (?, ?, ?, 'hi', '<p>hi</p>', ?, ?, ?, 1)`,
	);
	for (let i = 0; i < 5; i++) {
		insComment.run(
			`cq${String(i).padStart(4, "0")}`,
			"quiet",
			`u${String(i).padStart(3, "0")}`,
			"approved",
			i < 4 ? "shared-ip-hash" : `ipq-${i}`,
			1_700_000_001_000 + i,
		);
	}
	for (let i = 0; i < 200; i++) {
		insComment.run(
			`cb${String(i).padStart(4, "0")}`,
			"busy",
			`u${String(i % 60).padStart(3, "0")}`,
			i % 5 === 0 ? "spam" : "approved",
			`ipb-${i}`,
			1_700_000_002_000 + i,
		);
	}

	const insReport = sqlite.prepare(
		`INSERT INTO reports (id, comment_id, reporter_user_id, reason, status, created_at)
		 VALUES (?, ?, ?, 'spam', 'open', ?)`,
	);
	const insReaction = sqlite.prepare(
		`INSERT INTO reactions (comment_id, user_id, kind, created_at)
		 VALUES (?, ?, 'fire', ?)`,
	);
	const insPageVote = sqlite.prepare(
		`INSERT INTO page_votes (post_slug, user_id, value, created_at)
		 VALUES ('quiet', ?, 1, ?)`,
	);
	const insPageReaction = sqlite.prepare(
		`INSERT INTO page_reactions (post_slug, user_id, kind, created_at)
		 VALUES ('quiet', ?, 'fire', ?)`,
	);
	for (let i = 0; i < 50; i++) {
		const uid = i === 0 ? "u005" : `u${String(10 + i).padStart(3, "0")}`;
		const cid = `cb${String(i + 1).padStart(4, "0")}`;
		const ts = 1_700_000_003_000 + i;
		insReport.run(`r${i}`, cid, uid, ts);
		insReaction.run(cid, uid, ts);
		insPageVote.run(uid, ts);
		insPageReaction.run(uid, ts);
	}
};

const verifyScalePlans = async (sqlite: DatabaseSync) => {
	sqlite.exec("ANALYZE");
	const { db, recorded, explain } = makeSpyD1(sqlite);

	const detail = await adminGetCommentDetail(db, "cq0000");
	expect(detail?.ip_siblings.length).toBeGreaterThan(0);
	const ipPlan = explain((s) => s.includes("WHERE c.ip_hash = ?"));
	expect(ipPlan).toContain("comments_ip_hash_created_idx");
	expect(ipPlan).not.toContain("TEMP B-TREE FOR ORDER BY");

	recorded.length = 0;
	const stats = await adminStats(db);
	expect(stats.banned_users).toBe(2);
	const statsPlan = explain((s) => s.includes("WHERE is_banned = 1"));
	expect(statsPlan).toContain("users_banned_idx");

	for (const slug of ["quiet", "busy"] as const) {
		recorded.length = 0;
		const latest = await listLatestApprovedComments(db, slug, 50);
		expect(latest.length).toBeGreaterThan(0);
		const feedPlan = explain((s) => s.includes("WHERE c.post_slug = ? AND c.status = 'approved'"));
		expect(feedPlan).toContain("comments_post_status_created_id_idx (post_slug=? AND status=?)");
		expect(feedPlan).not.toContain("TEMP B-TREE FOR ORDER BY");
		expect(feedPlan).not.toContain("comments_created_idx");
	}

	recorded.length = 0;
	const exp = await exportUserData(db, "u005");
	expect(exp?.reports_filed).toHaveLength(1);
	expect(exp?.reactions).toHaveLength(1);
	expect(exp?.page_votes).toHaveLength(1);
	expect(exp?.page_reactions).toHaveLength(1);

	expect(explain((s) => s.includes("FROM reports WHERE reporter_user_id = ?"))).toContain(
		"reports_reporter_user_idx",
	);
	expect(explain((s) => s.includes("FROM reactions"))).toContain("reactions_user_idx");
	expect(explain((s) => s.includes("FROM page_votes"))).toContain("page_votes_user_idx");
	expect(explain((s) => s.includes("FROM page_reactions"))).toContain("page_reactions_user_idx");

	recorded.length = 0;
	await eraseUserData(db, {
		id: "u005",
		email: "u5@example.com",
		placeholderName: "[deleted]",
		redactBodies: false,
		now: Date.now(),
	});
	expect(
		explain((s) => s.includes("UPDATE reports SET reporter_ip_hash = NULL")),
	).toContain("reports_reporter_user_idx");
};

describe("0037 scale indexes & query plans (#12)", () => {
	it("uses targeted indexes on a fresh install under ANALYZE", async () => {
		const sqlite = new DatabaseSync(":memory:");
		for (const f of ALL_MIGRATIONS) {
			sqlite.exec(readFileSync(join(MIGRATIONS_DIR, f), "utf8"));
		}
		seedPopulatedData(sqlite);
		await verifyScalePlans(sqlite);
	});

	it("uses targeted indexes when upgrading populated v2.51.0 data to 0037", async () => {
		const sqlite = new DatabaseSync(":memory:");
		const idx0037 = ALL_MIGRATIONS.indexOf("0037_scale_indexes.sql");
		for (const f of ALL_MIGRATIONS.slice(0, idx0037)) {
			sqlite.exec(readFileSync(join(MIGRATIONS_DIR, f), "utf8"));
		}
		seedPopulatedData(sqlite);
		for (const f of ALL_MIGRATIONS.slice(idx0037)) {
			sqlite.exec(readFileSync(join(MIGRATIONS_DIR, f), "utf8"));
		}
		await verifyScalePlans(sqlite);
	});
});

describe("buildTreePage author batching (#12)", () => {
	it("batches >90 distinct authors into a single db.batch call", async () => {
		const sqlite = new DatabaseSync(":memory:");
		for (const f of ALL_MIGRATIONS) {
			sqlite.exec(readFileSync(join(MIGRATIONS_DIR, f), "utf8"));
		}
		sqlite
			.prepare("INSERT INTO posts (slug, title, created_at) VALUES ('many-authors', 'Many', 1)")
			.run();
		sqlite
			.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('comments_per_page', '100', 1)")
			.run();

		const insUser = sqlite.prepare(
			`INSERT INTO users (id, provider, provider_id, name, is_admin, role, created_at)
			 VALUES (?, 'anon', ?, ?, 0, 'user', 1)`,
		);
		const insComment = sqlite.prepare(
			`INSERT INTO comments (id, post_slug, user_id, body_md, body_html, renderer_version, status, created_at, depth)
			 VALUES (?, 'many-authors', ?, 'hello', '<p>hello</p>', 1, 'approved', ?, 1)`,
		);

		const AUTHOR_COUNT = 95;
		for (let i = 0; i < AUTHOR_COUNT; i++) {
			const uid = `ua${String(i).padStart(3, "0")}`;
			insUser.run(uid, uid, `Author ${i}`);
			insComment.run(
				`c${String(i).padStart(4, "0")}`,
				uid,
				1_700_000_000_000 + i,
			);
		}

		const { db, batchSizes } = makeSpyD1(sqlite);
		const env = {
			DB: db,
			TREE_CACHE: {
				get: async () => null,
				put: async () => {},
				delete: async () => {},
			},
			SESSIONS: {
				get: async () => null,
				put: async () => {},
				delete: async () => {},
			},
		} as unknown as Bindings;

		const resolved = await loadSettings(env);
		const tree = await buildTreePage(env, "http://localhost/api/v1/comments", {
			slug: "many-authors",
			sort: "new",
			beforeRaw: null,
			session: null,
			flags: resolved.flags,
			numbers: resolved.numbers,
		});

		expect("payload" in tree).toBe(true);
		if (!("payload" in tree)) return;
		expect(tree.payload.threads).toHaveLength(AUTHOR_COUNT);
		expect(new Set(tree.payload.threads.map((t) => t.author.name)).size).toBe(AUTHOR_COUNT);
		// loadAuthors splits 95 authors across AUTHOR_BATCH (90) into one 2-statement db.batch call.
		expect(batchSizes).toContain(2);
	});
});
