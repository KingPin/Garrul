/**
 * Feature-flag resolution tests (src/lib/settings.ts).
 *
 * The contract under test is the precedence chain:
 *
 *     DB row  >  env var  >  hardcoded default
 *
 * plus the per-isolate memo that fronts it (GET /api/v1/config is hit on
 * every widget mount, so loadFlags() must avoid a D1 read when warm and bust
 * cleanly on save).
 *
 * No Miniflare: a hand-rolled `settings` D1 stub + an in-memory KV stub, in
 * the same style as votes.test.ts.
 */
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { Hono } from "hono";
import type { Requestable } from "./helpers/app";
import {
	loadFlags,
	loadNumbers,
	loadSettings,
	loadStrings,
	loadTexts,
	canonicalReactionKinds,
	reactionKinds,
	bustSettingsCache,
	parseIntSetting,
	parseStringSetting,
	FLAG_KEYS,
	NUMBER_KEYS,
	STRING_KEYS,
	STAFF_BADGE_LABEL_MAX,
	numberBounds,
	stringOptions,
	type FlagKey,
	type NumberKey,
	type ResolvedTexts,
} from "../src/lib/settings";
import { reactions } from "../src/routes/api.reactions";
import { comments } from "../src/routes/api.comments";
import { buildConfigPayload, config } from "../src/routes/api.config";
import type { Bindings } from "../src/index";

// In-memory KV double for TREE_CACHE. Tracks delete calls so a test can prove
// bustSettingsCache() actually drops the resolved object.
const makeKv = () => {
	const store = new Map<string, string>();
	let deletes = 0;
	// Total put() calls, not distinct keys: the account-wide write cap counts
	// every write, so a test proving concurrent misses don't each write needs
	// the call count rather than the resulting store size.
	let puts = 0;
	let gets = 0;
	return {
		store,
		gets: () => gets,
		deletes: () => deletes,
		puts: () => puts,
		async get(key: string, type?: "json") {
			gets++;
			const raw = store.get(key);
			if (raw == null) return null;
			return type === "json" ? JSON.parse(raw) : raw;
		},
		async put(key: string, value: string) {
			puts++;
			store.set(key, value);
		},
		async delete(key: string) {
			deletes++;
			store.delete(key);
		},
	};
};

// D1 double exposing only what getAllSettings() needs: prepare().all() over
// `SELECT key, value FROM settings`. Counts reads so cache-hit tests can prove
// the DB was never touched.
const makeDb = (rows: Record<string, string>) => {
	let reads = 0;
	let hold: Promise<void> | null = null;
	return {
		reads: () => reads,
		setRow: (key: string, value: string) => {
			rows[key] = value;
		},
		holdNextRead: (p: Promise<void>) => {
			hold = p;
		},
		prepare(_sql: string) {
			return {
				async all() {
					reads++;
					const parked = hold;
					hold = null;
					// Rows are snapshotted before parking: a read in flight
					// returns what it saw when it started.
					const snapshot = Object.entries(rows);
					if (parked) await parked;
					return {
						results: snapshot.map(([key, value]) => ({ key, value })),
					};
				},
			};
		},
	};
};

const mkEnv = (
	dbRows: Record<string, string> = {},
	envVars: Record<string, string> = {},
) => {
	const kv = makeKv();
	const db = makeDb(dbRows);
	const env = {
		DB: db,
		TREE_CACHE: kv,
		...envVars,
	} as unknown as Bindings;
	return { env, kv, db };
};

// The settings memo is module-level, so start every test cold.
beforeEach(async () => {
	await bustSettingsCache(mkEnv().env);
});

describe("loadFlags — defaults", () => {
	it("returns built-in defaults when no DB rows and no env vars", async () => {
		const { env } = mkEnv();
		const flags = await loadFlags(env);
		expect(flags).toEqual({
			comments_enabled: true,
			reactions_enabled: true,
			votes_enabled: true,
			downvotes_enabled: true,
			page_reactions_enabled: false,
			page_votes_enabled: false,
			show_deleted_placeholders: false,
			spam_first_comment_moderate: false,
			spam_provider_enabled: true,
			code_highlight_enabled: true,
			image_uploads_enabled: false,
			hold_image_comments: false,
			moderator_email_enabled: false,
			turnstile_always: false,
		});
	});

	it("always-on Turnstile defaults OFF", async () => {
		// The upgrade case: an install that lands this version keeps challenging
		// only anonymous posts. Defaulting ON would put a challenge in front of
		// every signed-in commenter on every existing instance without asking.
		const { env } = mkEnv();
		expect((await loadFlags(env)).turnstile_always).toBe(false);
	});

	it("moderator email defaults OFF", async () => {
		// Outbound mail an upgrade never asked for is the failure this default
		// prevents: an existing install that lands this version keeps its queue
		// silent until an operator opts in, so nobody's Resend quota or sending
		// reputation gets spent on their behalf.
		const { env } = mkEnv();
		expect((await loadFlags(env)).moderator_email_enabled).toBe(false);
	});

	it("page-level features default OFF", async () => {
		const { env } = mkEnv();
		const flags = await loadFlags(env);
		expect(flags.page_reactions_enabled).toBe(false);
		expect(flags.page_votes_enabled).toBe(false);
	});

	it("resolves a value for every canonical flag key", async () => {
		const { env } = mkEnv();
		const flags = await loadFlags(env);
		for (const key of FLAG_KEYS) {
			expect(typeof flags[key as FlagKey]).toBe("boolean");
		}
	});
});

describe("loadFlags — env var over default", () => {
	it("env var disables a default-on flag", async () => {
		const { env } = mkEnv({}, { COMMENTS_ENABLED: "0" });
		const flags = await loadFlags(env);
		expect(flags.comments_enabled).toBe(false);
	});

	it("env var enables a default-off page flag", async () => {
		const { env } = mkEnv({}, { PAGE_VOTES_ENABLED: "true" });
		const flags = await loadFlags(env);
		expect(flags.page_votes_enabled).toBe(true);
	});

	it("honors legacy env names for votes/downvotes", async () => {
		const { env } = mkEnv(
			{},
			{ VOTING_ENABLED: "false", DOWNVOTES_ENABLED: "off" },
		);
		const flags = await loadFlags(env);
		expect(flags.votes_enabled).toBe(false);
		expect(flags.downvotes_enabled).toBe(false);
	});

	it("treats various falsy spellings as off", async () => {
		for (const raw of ["0", "false", "no", "off", "FALSE", " Off "]) {
			const { env } = mkEnv({}, { REACTIONS_ENABLED: raw });
			await bustSettingsCache(env); // memo is not keyed by env
			const flags = await loadFlags(env);
			expect(flags.reactions_enabled, `raw=${JSON.stringify(raw)}`).toBe(false);
		}
	});

	it("treats a non-empty non-falsy value as on", async () => {
		const { env } = mkEnv({}, { PAGE_REACTIONS_ENABLED: "1" });
		const flags = await loadFlags(env);
		expect(flags.page_reactions_enabled).toBe(true);
	});
});

describe("loadFlags — DB row over env var", () => {
	it("DB row beats a conflicting env var (DB on, env off)", async () => {
		const { env } = mkEnv(
			{ comments_enabled: "true" },
			{ COMMENTS_ENABLED: "0" },
		);
		const flags = await loadFlags(env);
		expect(flags.comments_enabled).toBe(true);
	});

	it("DB row beats a conflicting env var (DB off, env on)", async () => {
		const { env } = mkEnv(
			{ page_votes_enabled: "false" },
			{ PAGE_VOTES_ENABLED: "true" },
		);
		const flags = await loadFlags(env);
		expect(flags.page_votes_enabled).toBe(false);
	});

	it("falls back to the default when a stored row is junk", async () => {
		const { env } = mkEnv({ comments_enabled: "" });
		const flags = await loadFlags(env);
		// "" is treated as "no opinion" → default (true) applies.
		expect(flags.comments_enabled).toBe(true);
	});

	it("a row for one flag does not disturb the others", async () => {
		const { env } = mkEnv({ votes_enabled: "false" });
		const flags = await loadFlags(env);
		expect(flags.votes_enabled).toBe(false);
		expect(flags.comments_enabled).toBe(true);
		expect(flags.reactions_enabled).toBe(true);
	});
});

describe("loadSettings — memo, no KV", () => {
	beforeEach(async () => {
		vi.useFakeTimers();
		// Module-level memo survives between tests in this file.
		await bustSettingsCache(mkEnv().env);
	});
	afterEach(() => vi.useRealTimers());

	it("never reads or writes KV", async () => {
		const { env, kv } = mkEnv();
		await loadSettings(env);
		expect(kv.puts()).toBe(0);
		expect(kv.gets()).toBe(0);
	});

	it("serves the memo without a D1 read inside the window", async () => {
		const { env, db } = mkEnv();
		await loadSettings(env);
		const reads = db.reads();
		await loadSettings(env);
		expect(db.reads()).toBe(reads);
	});

	it("re-derives once the memo is 60 s old", async () => {
		const { env, db } = mkEnv();
		await loadSettings(env);
		const reads = db.reads();
		vi.advanceTimersByTime(60_000);
		await loadSettings(env);
		expect(db.reads()).toBe(reads + 1);
	});

	it("bustSettingsCache forces a re-derive and deletes the legacy KV key", async () => {
		const { env, db, kv } = mkEnv();
		await loadSettings(env);
		const reads = db.reads();
		await bustSettingsCache(env);
		expect(kv.deletes()).toBe(1);
		await loadSettings(env);
		expect(db.reads()).toBe(reads + 1);
	});

	it("a rejected derive does not wedge inFlight: the next call retries", async () => {
		const { env, db } = mkEnv({ votes_enabled: "0" });
		const realPrepare = db.prepare.bind(db);
		let fail = true;
		db.prepare = (sql: string) =>
			fail
				? {
						async all() {
							fail = false;
							throw new Error("D1 down");
						},
					}
				: realPrepare(sql);
		await expect(loadSettings(env)).rejects.toThrow("D1 down");
		const reads = db.reads();
		expect((await loadSettings(env)).flags.votes_enabled).toBe(false);
		expect(db.reads()).toBe(reads + 1);
	});

	it("a stale derive's rejection does not clear a newer derive's inFlight", async () => {
		const { env, db } = mkEnv({ votes_enabled: "0" });
		const realPrepare = db.prepare.bind(db);
		let rejectA!: (e: Error) => void;
		let first = true;
		db.prepare = (sql: string) =>
			first
				? {
						all() {
							first = false;
							return new Promise((_, rej) => {
								rejectA = rej;
							});
						},
					}
				: realPrepare(sql);
		const a = loadSettings(env);
		const aSettled = a.catch(() => {});
		await bustSettingsCache(env);
		let releaseB!: () => void;
		db.holdNextRead(
			new Promise<void>((r) => {
				releaseB = r;
			}),
		);
		const b = loadSettings(env);
		rejectA(new Error("A failed"));
		await expect(a).rejects.toThrow("A failed");
		await aSettled;
		const reads = db.reads();
		const c = loadSettings(env); // must join B, not start a third read
		expect(db.reads()).toBe(reads);
		releaseB();
		await expect(b).resolves.toBeDefined();
		await expect(c).resolves.toBeDefined();
		expect(db.reads()).toBe(reads);
	});

	it("a derive started before a save cannot repopulate the memo with old values", async () => {
		const { env, db } = mkEnv({ votes_enabled: "0" });
		// Park the first D1 read so a save can land while it is in flight.
		let release!: () => void;
		db.holdNextRead(
			new Promise<void>((r) => {
				release = r;
			}),
		);
		const stale = loadSettings(env);
		await bustSettingsCache(env);
		db.setRow("votes_enabled", "1");
		const fresh = loadSettings(env);
		release();
		const [a, b] = await Promise.all([stale, fresh]);
		expect(a.flags.votes_enabled).toBe(false); // the old caller got what it read
		expect(b.flags.votes_enabled).toBe(true); // post-save caller did not join the old promise
		expect((await loadSettings(env)).flags.votes_enabled).toBe(true); // memo holds the new derive
	});
});

// -- numeric display settings ------------------------------------------------
//
// loadNumbers() mirrors loadFlags()'s precedence (DB > env > default) and shares
// its memo, but resolves integers with a per-key [min,max] clamp.

describe("parseIntSetting — clamp + fallback", () => {
	it("returns the fallback for undefined / empty / junk", () => {
		expect(parseIntSetting(undefined, 25, 1, 200)).toBe(25);
		expect(parseIntSetting("", 25, 1, 200)).toBe(25);
		expect(parseIntSetting("   ", 25, 1, 200)).toBe(25);
		expect(parseIntSetting("abc", 25, 1, 200)).toBe(25);
	});

	it("clamps below min and above max", () => {
		expect(parseIntSetting("-5", 25, 1, 200)).toBe(1);
		expect(parseIntSetting("0", 25, 1, 200)).toBe(1);
		expect(parseIntSetting("9999", 25, 1, 200)).toBe(200);
	});

	it("passes an in-range value through", () => {
		expect(parseIntSetting("50", 25, 1, 200)).toBe(50);
	});

	it("parses a leading integer from a decimal-ish string", () => {
		// Number.parseInt semantics: "12.9" -> 12.
		expect(parseIntSetting("12.9", 25, 1, 200)).toBe(12);
	});
});

describe("loadNumbers — defaults", () => {
	it("returns built-in defaults when no DB rows and no env vars", async () => {
		const { env } = mkEnv();
		const numbers = await loadNumbers(env);
		expect(numbers).toEqual({
			comments_per_page: 25,
			replies_per_thread: 3,
			auto_collapse_depth: 3,
			auto_close_days: 0,
			auto_close_at: 0,
			community_min_votes: 5,
			community_collapse_ratio: 0,
			// 15 (not the old 5-minute code fallback) is the documented default;
			// -1 / 0 are the "check disabled" sentinels for the two spam dials.
			edit_window_minutes: 15,
			spam_link_threshold: -1,
			spam_honeypot_min_ms: 0,
			spam_ai_threshold: 70,
			// 0 = retention off. This default is load-bearing: a non-zero value
			// here would start irreversibly erasing ip_hash / user_agent on the
			// first cron tick after an upgrade, on instances that never asked for
			// it. See src/db/ip-retention.ts.
			ip_hash_retention_days: 0,
			// Same reasoning, and just as load-bearing: a non-zero default would
			// start deleting an operator's moderation history on the first cron tick
			// after an upgrade. See src/db/audit-retention.ts.
			audit_log_retention_days: 0,
			// The confirmation-email ceiling. Unlike every other dial here these have
			// no "off" value — 0 would be a ceiling that refuses all new
			// subscriptions, so the clamp floor is 1. The daily default sits above
			// Resend's free-tier 100/day deliberately, so the provider's limit is
			// what a normal instance meets first. See src/lib/email-budget.ts.
			confirm_send_burst_max: 20,
			confirm_send_daily_max: 200,
		});
	});

	it("resolves a number for every canonical number key", async () => {
		const { env } = mkEnv();
		const numbers = await loadNumbers(env);
		for (const key of NUMBER_KEYS) {
			expect(typeof numbers[key as NumberKey]).toBe("number");
		}
	});

	it("every default sits within its own clamp bounds", async () => {
		for (const key of NUMBER_KEYS) {
			const b = numberBounds(key as NumberKey);
			expect(b.default).toBeGreaterThanOrEqual(b.min);
			expect(b.default).toBeLessThanOrEqual(b.max);
		}
	});
});

describe("loadNumbers — env var over default", () => {
	it("env var overrides the default", async () => {
		const { env } = mkEnv({}, { COMMENTS_PER_PAGE: "50" });
		const numbers = await loadNumbers(env);
		expect(numbers.comments_per_page).toBe(50);
	});

	it("clamps an out-of-range env value", async () => {
		const { env } = mkEnv({}, { COMMENTS_PER_PAGE: "9999" });
		const numbers = await loadNumbers(env);
		expect(numbers.comments_per_page).toBe(200);
	});

	it("falls back to default for a junk env value", async () => {
		const { env } = mkEnv({}, { REPLIES_PER_THREAD: "lots" });
		const numbers = await loadNumbers(env);
		expect(numbers.replies_per_thread).toBe(3);
	});
});

describe("loadNumbers — DB row over env var", () => {
	it("DB row beats a conflicting env var", async () => {
		const { env } = mkEnv(
			{ comments_per_page: "10" },
			{ COMMENTS_PER_PAGE: "100" },
		);
		const numbers = await loadNumbers(env);
		expect(numbers.comments_per_page).toBe(10);
	});

	it("clamps a hostile DB value (no DoS-via-huge-slice)", async () => {
		const { env } = mkEnv({ comments_per_page: "1000000" });
		const numbers = await loadNumbers(env);
		expect(numbers.comments_per_page).toBe(200);
	});

	it("clamps a negative DB value up to min", async () => {
		const { env } = mkEnv({ replies_per_thread: "-1" });
		const numbers = await loadNumbers(env);
		expect(numbers.replies_per_thread).toBe(0);
	});

	it("a row for one number does not disturb the others", async () => {
		const { env } = mkEnv({ comments_per_page: "10" });
		const numbers = await loadNumbers(env);
		expect(numbers.comments_per_page).toBe(10);
		expect(numbers.replies_per_thread).toBe(3);
		expect(numbers.auto_collapse_depth).toBe(3);
	});
});

describe("loadNumbers — memo", () => {
	it("serves a warm cache without touching D1", async () => {
		const { env, db } = mkEnv({ comments_per_page: "10" });
		const first = await loadNumbers(env);
		expect(db.reads()).toBe(1);
		const second = await loadNumbers(env);
		expect(db.reads()).toBe(1);
		expect(second).toEqual(first);
	});

	it("forces a fresh D1 read after a bust", async () => {
		const { env, db } = mkEnv({ comments_per_page: "10" });
		await loadNumbers(env);
		expect(db.reads()).toBe(1);
		await bustSettingsCache(env);
		await loadNumbers(env);
		expect(db.reads()).toBe(2);
	});
});

// -- one derivation, every group --------------------------------------------
//
// Flags, numbers and strings all derive from the same `getAllSettings` read plus
// `env`, so they share one memoized derivation: one D1 read serves every group.
// These tests pin that so a future split is deliberate.
describe("settings memo — one derivation for all groups", () => {
	it("resolves every group from one D1 read", async () => {
		const { env, db } = mkEnv({
			comments_enabled: "false",
			comments_per_page: "10",
			default_locale: "de",
		});
		const { flags, numbers, strings } = await loadSettings(env);
		expect(flags.comments_enabled).toBe(false);
		expect(numbers.comments_per_page).toBe(10);
		expect(strings.default_locale).toBe("de");
		expect(db.reads()).toBe(1);
	});

	it("warms every group, whichever one asked first", async () => {
		const { env, db } = mkEnv({
			comments_enabled: "false",
			comments_per_page: "10",
		});
		const flags = await loadFlags(env);
		expect(db.reads()).toBe(1);
		// Numbers and strings ride the entry that loadFlags() populated.
		const numbers = await loadNumbers(env);
		const strings = await loadStrings(env);
		expect(db.reads()).toBe(1);
		expect(flags.comments_enabled).toBe(false);
		expect(numbers.comments_per_page).toBe(10);
		expect(strings.default_locale).toBe("auto");
	});

	it("a bust drops every group at once", async () => {
		const { env, kv, db } = mkEnv({ comments_per_page: "10" });
		await loadSettings(env);
		expect(db.reads()).toBe(1);
		await bustSettingsCache(env);
		expect(kv.deletes()).toBe(1);
		await loadFlags(env);
		expect(db.reads()).toBe(2);
	});

	it("collapses concurrent cold misses onto one derivation", async () => {
		const { env, db } = mkEnv({ comments_per_page: "10" });
		const [a, b, c] = await Promise.all([
			loadFlags(env),
			loadNumbers(env),
			loadStrings(env),
		]);
		// One D1 read for three concurrent misses. Without the in-flight share
		// this is 3.
		expect(db.reads()).toBe(1);
		expect(a.comments_enabled).toBe(true);
		expect(b.comments_per_page).toBe(10);
		expect(c.default_locale).toBe("auto");
	});

	it("re-derives after the in-flight share settles", async () => {
		const { env, db } = mkEnv({ comments_per_page: "10" });
		await Promise.all([loadFlags(env), loadNumbers(env)]);
		expect(db.reads()).toBe(1);
		await bustSettingsCache(env);
		// The share is per-derivation, not a second cache: once it settles a bust
		// is honoured immediately.
		await loadNumbers(env);
		expect(db.reads()).toBe(2);
	});

});

// -- route-level flag gating -------------------------------------------------
//
// The gate is the first thing each POST handler runs. With the flag disabled
// by a settings row, the handler returns 403 before any other query — so these
// don't need the full comment/user/ghost stub chain.

const mkGatedEnv = (cachedFlags: Partial<Record<FlagKey, boolean>>) => {
	return {
		TREE_CACHE: makeKv(),
		// The flags come from settings rows; the handler 403s before any other
		// query.
		DB: makeDb(
			Object.fromEntries(
				Object.entries(cachedFlags).map(([k, v]) => [k, String(v)]),
			),
		),
		IP_HASH_SECRET: "x".repeat(32),
		ANALYTICS: { writeDataPoint: () => {} },
		SESSIONS: { get: async () => null },
		RATE_LIMITS: {
			get: async () => null,
			put: async () => {},
			delete: async () => {},
		},
	} as unknown as Bindings;
};

const postJson = (app: Requestable, env: Bindings, body: unknown) =>
	app.request(
		"/",
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		},
		env as unknown as Record<string, unknown>,
	);

describe("route gating — reactions", () => {
	it("403s reactions_disabled when reactions_enabled is off", async () => {
		const app = new Hono<{ Bindings: Bindings }>().route("/", reactions);
		const env = mkGatedEnv({ reactions_enabled: false });
		const res = await postJson(app, env, {
			comment_id: "01HC000000000000000000ABCD",
			kind: "fire",
		});
		expect(res.status).toBe(403);
		expect(((await res.json()) as { error: string }).error).toBe(
			"reactions_disabled",
		);
	});

	it("passes the gate (not 403-disabled) when reactions_enabled is on", async () => {
		const app = new Hono<{ Bindings: Bindings }>().route("/", reactions);
		const env = mkGatedEnv({ reactions_enabled: true });
		const res = await postJson(app, env, {}); // bad body → 400, not 403
		expect(res.status).not.toBe(403);
	});
});

describe("route gating — comments", () => {
	it("403s comments_disabled when comments_enabled is off", async () => {
		const app = new Hono<{ Bindings: Bindings }>().route("/", comments);
		const env = mkGatedEnv({ comments_enabled: false });
		const res = await postJson(app, env, { slug: "x", body: "hi" });
		expect(res.status).toBe(403);
		expect(((await res.json()) as { error: string }).error).toBe(
			"comments_disabled",
		);
	});
});

/**
 * The four settings promoted out of deploy-time env in #45. Two of them carry
 * a sentinel that has to keep meaning exactly what the old env-var gate meant,
 * so pin the whole ladder: unset, junk, out-of-range, and DB-beats-env.
 */
describe("promoted runtime settings — spam_link_threshold", () => {
	it("defaults to -1 (check disabled) when unset", async () => {
		const { env } = mkEnv();
		expect((await loadNumbers(env)).spam_link_threshold).toBe(-1);
	});

	it("treats a junk env value as disabled, matching the old isFinite gate", async () => {
		const { env } = mkEnv({}, { SPAM_LINK_THRESHOLD: "NaN" });
		expect((await loadNumbers(env)).spam_link_threshold).toBe(-1);
	});

	it("clamps a negative env value to the -1 sentinel (old gate: n >= 0)", async () => {
		const { env } = mkEnv({}, { SPAM_LINK_THRESHOLD: "-5" });
		expect((await loadNumbers(env)).spam_link_threshold).toBe(-1);
	});

	it("keeps 0 distinct from off — 0 flags any comment carrying a link", async () => {
		const { env } = mkEnv({}, { SPAM_LINK_THRESHOLD: "0" });
		expect((await loadNumbers(env)).spam_link_threshold).toBe(0);
	});

	it("lets a DB row override the env var", async () => {
		const { env } = mkEnv(
			{ spam_link_threshold: "7" },
			{ SPAM_LINK_THRESHOLD: "3" },
		);
		expect((await loadNumbers(env)).spam_link_threshold).toBe(7);
	});
});

describe("promoted runtime settings — spam_honeypot_min_ms", () => {
	it("defaults to 0 (disabled) when unset", async () => {
		const { env } = mkEnv();
		expect((await loadNumbers(env)).spam_honeypot_min_ms).toBe(0);
	});

	it("floors a negative env value at 0, matching the old > 0 gate", async () => {
		const { env } = mkEnv({}, { SPAM_HONEYPOT_MIN_MS: "-1" });
		expect((await loadNumbers(env)).spam_honeypot_min_ms).toBe(0);
	});

	it("lets a DB row override the env var", async () => {
		const { env } = mkEnv(
			{ spam_honeypot_min_ms: "2500" },
			{ SPAM_HONEYPOT_MIN_MS: "1500" },
		);
		expect((await loadNumbers(env)).spam_honeypot_min_ms).toBe(2500);
	});
});

describe("promoted runtime settings — edit_window_minutes", () => {
	// The pre-settings code fell back to 5 minutes while every doc said 15.
	it("defaults to the documented 15, not the old 5-minute code fallback", async () => {
		const { env } = mkEnv();
		expect((await loadNumbers(env)).edit_window_minutes).toBe(15);
	});

	it("still honors an existing env var", async () => {
		const { env } = mkEnv({}, { EDIT_WINDOW_MINUTES: "5" });
		expect((await loadNumbers(env)).edit_window_minutes).toBe(5);
	});

	it("lets a DB row of 0 disable editing outright", async () => {
		const { env } = mkEnv(
			{ edit_window_minutes: "0" },
			{ EDIT_WINDOW_MINUTES: "15" },
		);
		expect((await loadNumbers(env)).edit_window_minutes).toBe(0);
	});

	it("clamps above the one-week ceiling", async () => {
		const { env } = mkEnv({}, { EDIT_WINDOW_MINUTES: "99999" });
		expect((await loadNumbers(env)).edit_window_minutes).toBe(10_080);
	});

	// The ceiling exists to bound the stepper, not to retune existing installs:
	// parseIntSetting clamps env values too, so anything below it must survive
	// untouched. A day and a week are the two plausible "long window" configs.
	it("leaves a pre-existing multi-day env window alone", async () => {
		const { env } = mkEnv({}, { EDIT_WINDOW_MINUTES: "1440" });
		expect((await loadNumbers(env)).edit_window_minutes).toBe(1440);
		await bustSettingsCache(env);
		const week = mkEnv({}, { EDIT_WINDOW_MINUTES: "10080" });
		expect((await loadNumbers(week.env)).edit_window_minutes).toBe(10_080);
	});
});

describe("promoted runtime settings — spam_first_comment_moderate", () => {
	it("defaults off", async () => {
		const { env } = mkEnv();
		expect((await loadFlags(env)).spam_first_comment_moderate).toBe(false);
	});

	it("reads the legacy env var", async () => {
		const { env } = mkEnv({}, { SPAM_FIRST_COMMENT_MODERATE: "true" });
		expect((await loadFlags(env)).spam_first_comment_moderate).toBe(true);
	});

	it("lets a DB row turn it back off over an enabling env var", async () => {
		const { env } = mkEnv(
			{ spam_first_comment_moderate: "false" },
			{ SPAM_FIRST_COMMENT_MODERATE: "true" },
		);
		expect((await loadFlags(env)).spam_first_comment_moderate).toBe(false);
	});
});

describe("spam_provider_enabled — panel-only switch", () => {
	it("defaults on, so an upgrade keeps the configured provider running", async () => {
		const { env } = mkEnv();
		expect((await loadFlags(env)).spam_provider_enabled).toBe(true);
	});

	it("reads no env var", async () => {
		const { env } = mkEnv({}, { SPAM_PROVIDER_ENABLED: "false" });
		expect((await loadFlags(env)).spam_provider_enabled).toBe(true);
	});

	it("turns off from a DB row", async () => {
		const { env } = mkEnv({ spam_provider_enabled: "false" });
		expect((await loadFlags(env)).spam_provider_enabled).toBe(false);
	});
});

describe("code_highlight_enabled — panel-only switch", () => {
	it("defaults on", async () => {
		const { env } = mkEnv();
		expect((await loadFlags(env)).code_highlight_enabled).toBe(true);
	});

	it("reads no env var", async () => {
		const { env } = mkEnv({}, { CODE_HIGHLIGHT_ENABLED: "false" });
		expect((await loadFlags(env)).code_highlight_enabled).toBe(true);
	});

	it("turns off from a DB row", async () => {
		const { env } = mkEnv({ code_highlight_enabled: "false" });
		expect((await loadFlags(env)).code_highlight_enabled).toBe(false);
	});
});

/**
 * GET /form-token gates on the resolved honeypot setting, not raw env. If it
 * kept reading env, an admin enabling fill-time checks from the Settings page
 * would get a 404 here, every submission would arrive unsigned, and the check
 * they just switched on would silently never fire.
 */
describe("promoted runtime settings — /form-token honors the DB override", () => {
	const tokenReq = async (env: Bindings) => {
		const app = new Hono<{ Bindings: Bindings }>().route("/", comments);
		return app.request(
			"/form-token",
			{},
			env as unknown as Record<string, unknown>,
		);
	};

	it("404s while the honeypot check is disabled", async () => {
		const { env } = mkEnv({}, { SPAM_FORM_TS_SECRET: "k" });
		expect((await tokenReq(env)).status).toBe(404);
	});

	it("mints a token when a DB row enables the check with no env var set", async () => {
		const { env } = mkEnv(
			{ spam_honeypot_min_ms: "1500" },
			{ SPAM_FORM_TS_SECRET: "k" },
		);
		const res = await tokenReq(env);
		expect(res.status).toBe(200);
		expect(((await res.json()) as { token: string }).token).toBeTruthy();
	});

	it("404s when a DB row disables a check the env var had enabled", async () => {
		const { env } = mkEnv(
			{ spam_honeypot_min_ms: "0" },
			{ SPAM_FORM_TS_SECRET: "k", SPAM_HONEYPOT_MIN_MS: "1500" },
		);
		expect((await tokenReq(env)).status).toBe(404);
	});
});

describe("parseStringSetting", () => {
	const OPTS = ["auto", "en"];

	it("falls back when the value is absent or empty", () => {
		expect(parseStringSetting(undefined, "auto", OPTS)).toBe("auto");
		expect(parseStringSetting("", "auto", OPTS)).toBe("auto");
		expect(parseStringSetting("   ", "auto", OPTS)).toBe("auto");
	});

	it("accepts a whitelisted value", () => {
		expect(parseStringSetting("en", "auto", OPTS)).toBe("en");
	});

	it("canonicalizes case and surrounding space", () => {
		expect(parseStringSetting("  EN ", "auto", OPTS)).toBe("en");
	});

	it("falls back rather than repairing an off-list value", () => {
		// The whole safety property: a string setting is safe because it is one
		// of a known set, so a near-miss must not be coerced onto the list.
		expect(parseStringSetting("en-GB", "auto", OPTS)).toBe("auto");
		expect(parseStringSetting("de", "auto", OPTS)).toBe("auto");
		expect(parseStringSetting("../../etc", "auto", OPTS)).toBe("auto");
		expect(parseStringSetting("<script>", "auto", OPTS)).toBe("auto");
		expect(parseStringSetting("__proto__", "auto", OPTS)).toBe("auto");
	});
});

describe("loadStrings", () => {
	it("returns built-in defaults when no DB rows and no env vars", async () => {
		const { env } = mkEnv();
		expect(await loadStrings(env)).toEqual({
			default_locale: "auto",
			// `new` deliberately, not `old`: an upgrade must not reorder every
			// thread on an existing install.
			default_sort: "new",
			// The model every install ran before the setting existed, so an
			// upgrade does not change the per-comment cost.
			spam_ai_model: "clef-flash",
		});
	});

	it("resolves SPAM_AI_MODEL to its canonical Clef name and auto-maps legacy clef to clef-2", async () => {
		const { env: env2 } = mkEnv({}, { SPAM_AI_MODEL: "CLEF-2" });
		expect((await loadStrings(env2)).spam_ai_model).toBe("clef-2");
		const { env: legacy } = mkEnv({}, { SPAM_AI_MODEL: "CLEF" });
		expect((await loadStrings(legacy)).spam_ai_model).toBe("clef-2");
	});

	it("auto-maps a stored legacy clef row to clef-2", async () => {
		const { env } = mkEnv({ spam_ai_model: "clef" });
		expect((await loadStrings(env)).spam_ai_model).toBe("clef-2");
	});

	it("falls back to clef-flash for a model outside the whitelist", async () => {
		// A typo must not switch the classifier off, and nothing outside the
		// list may reach `AI.run` — the id is built from this value.
		const { env } = mkEnv({}, { SPAM_AI_MODEL: "@cf/meta/llama-3.1-8b" });
		expect((await loadStrings(env)).spam_ai_model).toBe("clef-flash");
	});

	it("resolves a junk stored model to clef-flash, not to the env value", async () => {
		// DB > env: a present row wins even when it is junk, and junk resolves to
		// the default — so a bad row can't reach AI.run either.
		const { env } = mkEnv({ spam_ai_model: "gpt-4o" }, { SPAM_AI_MODEL: "clef" });
		expect((await loadStrings(env)).spam_ai_model).toBe("clef-flash");
	});

	it("resolves a value for every canonical string key", async () => {
		const { env } = mkEnv();
		const strings = await loadStrings(env);
		for (const key of STRING_KEYS) {
			expect(stringOptions(key)).toContain(strings[key]);
		}
	});

	it("env var beats the default", async () => {
		const { env } = mkEnv({}, { DEFAULT_LOCALE: "en" });
		expect((await loadStrings(env)).default_locale).toBe("en");
	});

	it("DB row beats the env var", async () => {
		const { env } = mkEnv({ default_locale: "auto" }, { DEFAULT_LOCALE: "en" });
		expect((await loadStrings(env)).default_locale).toBe("auto");
	});

	it("an unknown env value falls back to the default, not to the DB row", async () => {
		const { env } = mkEnv({}, { DEFAULT_LOCALE: "kl" });
		expect((await loadStrings(env)).default_locale).toBe("auto");
	});

	it("skips D1 while warm", async () => {
		const { env, db } = mkEnv({ default_locale: "en" });
		await loadStrings(env);
		expect(db.reads()).toBe(1);
		await loadStrings(env);
		expect(db.reads()).toBe(1);
	});

	it("a bust forces the next read back to D1", async () => {
		const { env, db } = mkEnv({ default_locale: "en" });
		await loadStrings(env);
		await bustSettingsCache(env);
		await loadStrings(env);
		expect(db.reads()).toBe(2);
	});
});

describe("staff_badge_label", () => {
	it("defaults to empty and emits null in the config payload", async () => {
		const { env } = mkEnv();
		expect((await loadTexts(env)).staff_badge_label).toBe("");
		const cfg = buildConfigPayload(env, await loadSettings(mkEnv().env), "en");
		expect(cfg.staff_badge_label).toBeNull();
	});

	it("emits the trimmed operator label", async () => {
		const { env } = mkEnv({ staff_badge_label: "  Team  " });
		const cfg = buildConfigPayload(env, await loadSettings(env), "en");
		expect(cfg.staff_badge_label).toBe("Team");
	});

	it("truncates an over-long stored value to its own cap, not the global one", async () => {
		const { env } = mkEnv({ staff_badge_label: "x".repeat(STAFF_BADGE_LABEL_MAX + 10) });
		expect((await loadTexts(env)).staff_badge_label).toHaveLength(STAFF_BADGE_LABEL_MAX);
	});
});

describe("spam_decisions_model", () => {
	it("resolves from SPAM_DECISIONS_MODEL", async () => {
		const { env } = mkEnv({}, { SPAM_DECISIONS_MODEL: "vendor/decider" });
		expect((await loadTexts(env)).spam_decisions_model).toBe("vendor/decider");
	});

	it("lets a stored row beat the env value", async () => {
		// The Settings page writes this row so an operator can compare models
		// without a redeploy.
		const { env } = mkEnv(
			{ spam_decisions_model: "vendor/other" },
			{ SPAM_DECISIONS_MODEL: "vendor/decider" },
		);
		expect((await loadTexts(env)).spam_decisions_model).toBe("vendor/other");
	});
});

const SIX = ["fire", "love", "wow", "laugh", "hmm", "cry"];

describe("reaction kind lists — resolution", () => {
	it("default to the six pre-upgrade kinds, in their old order", async () => {
		const { env } = mkEnv();
		const { texts } = await loadSettings(env);
		expect(reactionKinds(texts, "comment_reaction_kinds")).toEqual(SIX);
		expect(reactionKinds(texts, "page_reaction_kinds")).toEqual(SIX);
	});

	it("resolves a stored list in its stored order, per surface", async () => {
		const { env } = mkEnv({ comment_reaction_kinds: "rocket,fire" });
		const { texts } = await loadSettings(env);
		expect(reactionKinds(texts, "comment_reaction_kinds")).toEqual(["rocket", "fire"]);
		expect(reactionKinds(texts, "page_reaction_kinds")).toEqual(SIX);
	});

	it("drops unknown kinds and repeats on read", async () => {
		const { env } = mkEnv({ page_reaction_kinds: " fire, like ,fire,eyes" });
		const { texts } = await loadSettings(env);
		expect(reactionKinds(texts, "page_reaction_kinds")).toEqual(["fire", "eyes"]);
	});

	it("falls back to the default when nothing valid is left", async () => {
		for (const raw of ["", "bogus", ",,"]) {
			const { env } = mkEnv({ comment_reaction_kinds: raw });
			await bustSettingsCache(env); // memo is not keyed by env
			const { texts } = await loadSettings(env);
			expect(reactionKinds(texts, "comment_reaction_kinds")).toEqual(SIX);
		}
	});

	// A texts object lacking the key must read as "default", not crash.
	it("reads a texts object without the key as the default", () => {
		expect(reactionKinds({} as ResolvedTexts, "comment_reaction_kinds")).toEqual(SIX);
	});

	it("has no env fallback — only a DB row changes it", async () => {
		const { env } = mkEnv({}, { COMMENT_REACTION_KINDS: "rocket" });
		const { texts } = await loadSettings(env);
		expect(reactionKinds(texts, "comment_reaction_kinds")).toEqual(SIX);
	});
});

describe("canonicalReactionKinds — the save-path check", () => {
	it("trims and folds repeats, keeping first-seen order", () => {
		expect(canonicalReactionKinds(" rocket, fire ,rocket")).toBe("rocket,fire");
	});
	it("accepts all twelve", () => {
		const all = "fire,love,wow,laugh,hmm,cry,thumbsup,party,eyes,thanks,rocket,hundred";
		expect(canonicalReactionKinds(all)).toBe(all);
	});
	it("rejects an unknown kind, the retired `like`, and an empty list", () => {
		expect(canonicalReactionKinds("fire,shrug")).toBeNull();
		expect(canonicalReactionKinds("like")).toBeNull();
		expect(canonicalReactionKinds("")).toBeNull();
		expect(canonicalReactionKinds("fire,,love")).toBeNull();
	});
});

describe("GET /api/v1/config — reaction kinds", () => {
	const app = new Hono<{ Bindings: Bindings }>().route("/", config);

	it("serves the default lists on a fresh install", async () => {
		const { env } = mkEnv();
		const body = (await (await app.request("/", {}, env)).json()) as Record<string, unknown>;
		expect(body.reaction_kinds).toEqual(SIX);
		expect(body.page_reaction_kinds).toEqual(SIX);
	});

	it("serves each surface's configured list", async () => {
		const { env } = mkEnv({
			comment_reaction_kinds: "thumbsup,party",
			page_reaction_kinds: "hundred",
		});
		const body = (await (await app.request("/", {}, env)).json()) as Record<string, unknown>;
		expect(body.reaction_kinds).toEqual(["thumbsup", "party"]);
		expect(body.page_reaction_kinds).toEqual(["hundred"]);
	});
});
