/**
 * Edge-cache sharing, concurrency isolation, corruption healing, retry-on-put-failure,
 * and write-invalidation tests for anonymous page-level engagement (#7).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type { Bindings } from "../src/index";
import { castPageVote, togglePageReaction } from "../src/db/queries";
import {
	bustPageEngagementCache,
	pageEngagementCacheKey,
	type PageEngagementSurfaces,
} from "../src/lib/page-engagement-cache";
import { bustSettingsCache } from "../src/lib/settings";
import { auth } from "../src/routes/auth";
import { bootstrap } from "../src/routes/api.bootstrap";
import { comments } from "../src/routes/api.comments";
import { config } from "../src/routes/api.config";
import { pageEngagement } from "../src/routes/api.page-engagement";
import { localeMiddleware } from "../src/lib/locale";
import { ADMIN_ID, MOD_ID, adminHarness } from "./helpers/admin-sqlite";
import {
	installMockCaches,
	uninstallMockCaches,
	type MockCache,
} from "./helpers/mock-caches";

const SLUG = "cached-post";
const OTHER_SLUG = "other-post";
const ADMIN_SID = "a".repeat(64);
const execCtx = {
	waitUntil() {},
	passThroughOnException() {},
} as unknown as ExecutionContext;

let cache: MockCache;

const buildApp = () =>
	new Hono<{ Bindings: Bindings }>()
		.use("/api/*", localeMiddleware())
		.route("/api/v1/bootstrap", bootstrap)
		.route("/api/v1/comments", comments)
		.route("/api/v1/config", config)
		.route("/api/v1/auth", auth)
		.route("/api/v1/page-engagement", pageEngagement);

const makeHarness = (
	surfaces: PageEngagementSurfaces = { reactions: true, votes: true },
) => {
	const h = adminHarness({
		PAGE_REACTIONS_ENABLED: surfaces.reactions ? "true" : "false",
		PAGE_VOTES_ENABLED: surfaces.votes ? "true" : "false",
		ENV: "dev",
		IP_HASH_SECRET: "test-secret",
		ANALYTICS: { writeDataPoint() {} },
		SESSIONS: {
			async get(key: string) {
				return key === `sess:${ADMIN_SID}`
					? JSON.stringify({
							user_id: ADMIN_ID,
							expires_at: 4_102_444_800_000,
						})
					: null;
			},
			async put() {},
			async delete() {},
		} as unknown as KVNamespace,
	});
	h.sqlite
		.prepare("INSERT INTO posts (slug, title, created_at) VALUES (?, 'Post', 1), (?, 'Other', 1)")
		.run(SLUG, OTHER_SLUG);
	return h;
};

const req = (
	app: ReturnType<typeof buildApp>,
	env: Bindings,
	path: string,
	sid?: string,
) =>
	app.request(
		`http://localhost${path}`,
		{ headers: sid ? { cookie: `garrul_sess=${sid}` } : {} },
		env as unknown as Record<string, unknown>,
		execCtx,
	);

const spySql = (env: Bindings) => {
	const queries: string[] = [];
	const origPrepare = env.DB.prepare.bind(env.DB);
	const wrappedEnv = {
		...env,
		DB: {
			...env.DB,
			prepare(sql: string) {
				queries.push(sql);
				return origPrepare(sql);
			},
		},
	} as unknown as Bindings;
	return { wrappedEnv, queries };
};

const hasEngagementSql = (queries: string[]) =>
	queries.some((sql) =>
		/\b(page_reaction_totals|page_reactions|page_votes|FROM posts)\b/i.test(sql),
	);

beforeEach(async () => {
	cache = installMockCaches();
	const { env } = makeHarness();
	await bustSettingsCache(env);
});

afterEach(() => {
	uninstallMockCaches();
});

describe("shared anonymous page-engagement edge cache (#7)", () => {
	it("warms from /bootstrap and serves /page-engagement with 0 engagement D1 reads (and vice versa)", async () => {
		const app = buildApp();
		const { env } = makeHarness();
		await togglePageReaction(env.DB, SLUG, MOD_ID, "fire");
		await castPageVote(env.DB, SLUG, MOD_ID, 1);

		// 1) Full /bootstrap warms the shared engagement key; /page-engagement hits it with 0 D1 reads.
		const bootRes = await req(app, env, `/api/v1/bootstrap?slug=${SLUG}`);
		expect(bootRes.status).toBe(200);
		const bootBody = (await bootRes.json()) as {
			engagement: { reactions: Record<string, number>; my_reactions: string[]; votes: Record<string, number> };
		};
		expect(bootBody.engagement).toEqual({
			reactions: { fire: 1 },
			my_reactions: [],
			votes: { score_up: 1, score_down: 0, my_vote: 0 },
		});

		const key = pageEngagementCacheKey(`http://localhost/api/v1/bootstrap`, SLUG, {
			reactions: true,
			votes: true,
		}).url;
		expect(cache.store.has(key)).toBe(true);

		const spy1 = spySql(env);
		const peRes = await req(app, spy1.wrappedEnv, `/api/v1/page-engagement?slug=${SLUG}`);
		expect(peRes.status).toBe(200);
		expect(await peRes.json()).toEqual(bootBody.engagement);
		expect(hasEngagementSql(spy1.queries)).toBe(false);

		// 2) Reverse direction: clear cache, warm via /page-engagement, read via /bootstrap?view=engagement.
		cache.store.clear();
		const peWarm = await req(app, env, `/api/v1/page-engagement?slug=${SLUG}`);
		expect(peWarm.status).toBe(200);
		expect(cache.store.has(key)).toBe(true);

		const spy2 = spySql(env);
		const viewRes = await req(
			app,
			spy2.wrappedEnv,
			`/api/v1/bootstrap?slug=${SLUG}&view=engagement`,
		);
		expect(viewRes.status).toBe(200);
		expect(((await viewRes.json()) as { engagement: unknown }).engagement).toEqual(
			bootBody.engagement,
		);
		expect(hasEngagementSql(spy2.queries)).toBe(false);
	});

	it("omits personalized fields from cached JSON and separates cache keys by enabled surfaces", async () => {
		const app = buildApp();
		const { env } = makeHarness({ reactions: true, votes: true });
		await togglePageReaction(env.DB, SLUG, ADMIN_ID, "love");
		await castPageVote(env.DB, SLUG, ADMIN_ID, 1);

		await req(app, env, `/api/v1/page-engagement?slug=${SLUG}`);
		const bothKey = pageEngagementCacheKey("http://localhost/", SLUG, {
			reactions: true,
			votes: true,
		}).url;
		const stored = (await cache.store.get(bothKey)?.json()) as Record<string, unknown>;
		expect(stored).toEqual({
			reactions: { love: 1 },
			votes: { score_up: 1, score_down: 0 },
		});
		expect(stored).not.toHaveProperty("my_reactions");
		expect((stored.votes as Record<string, unknown>)).not.toHaveProperty("my_vote");

		// Reactions-only flag configuration resolves a distinct surface key.
		const reactionsOnlyEnv = {
			...env,
			PAGE_REACTIONS_ENABLED: "true",
			PAGE_VOTES_ENABLED: "false",
		} as unknown as Bindings;
		await bustSettingsCache(reactionsOnlyEnv);
		const rOnlyRes = await req(
			app,
			reactionsOnlyEnv,
			`/api/v1/page-engagement?slug=${SLUG}`,
		);
		const rOnlyBody = (await rOnlyRes.json()) as Record<string, unknown>;
		expect(rOnlyBody).toEqual({ reactions: { love: 1 }, my_reactions: [] });
		const rOnlyKey = pageEngagementCacheKey("http://localhost/", SLUG, {
			reactions: true,
			votes: false,
		}).url;
		expect(cache.store.has(rOnlyKey)).toBe(true);
		expect(rOnlyKey).not.toBe(bothKey);
	});

	it("bypasses the anonymous cache for signed-in readers under concurrent reads without polluting it", async () => {
		const app = buildApp();
		const { env } = makeHarness();
		await togglePageReaction(env.DB, SLUG, ADMIN_ID, "fire");
		await castPageVote(env.DB, SLUG, ADMIN_ID, 1);

		const [anonRes, authedRes, anonRes2] = await Promise.all([
			req(app, env, `/api/v1/bootstrap?slug=${SLUG}&view=engagement`),
			req(app, env, `/api/v1/bootstrap?slug=${SLUG}&view=engagement`, ADMIN_SID),
			req(app, env, `/api/v1/page-engagement?slug=${SLUG}`),
		]);

		expect(anonRes.status).toBe(200);
		expect(authedRes.status).toBe(200);
		expect(anonRes2.status).toBe(200);

		const anonBody = ((await anonRes.json()) as { engagement: unknown }).engagement;
		const authedBody = ((await authedRes.json()) as { engagement: unknown }).engagement;
		const anonBody2 = await anonRes2.json();

		expect(authedBody).toEqual({
			reactions: { fire: 1 },
			my_reactions: ["fire"],
			votes: { score_up: 1, score_down: 0, my_vote: 1 },
		});
		expect(anonBody).toEqual({
			reactions: { fire: 1 },
			my_reactions: [],
			votes: { score_up: 1, score_down: 0, my_vote: 0 },
		});
		expect(anonBody2).toEqual(anonBody);

		// Verify the cached entry never picked up personalized fields from the signed-in read.
		const key = pageEngagementCacheKey("http://localhost/", SLUG, {
			reactions: true,
			votes: true,
		}).url;
		const cached = (await cache.store.get(key)?.json()) as Record<string, unknown>;
		expect(cached).toEqual({
			reactions: { fire: 1 },
			votes: { score_up: 1, score_down: 0 },
		});
	});

	it("rebuilds and heals corrupt or personalized cached entries on both endpoints", async () => {
		const app = buildApp();
		const { env } = makeHarness();
		await togglePageReaction(env.DB, SLUG, MOD_ID, "fire");

		const key = pageEngagementCacheKey("http://localhost/", SLUG, {
			reactions: true,
			votes: true,
		}).url;

		// Case 1: Truncated invalid JSON healed by /bootstrap.
		cache.store.set(key, new Response('{"reactions":{"fire":'));
		const bootRes = await req(app, env, `/api/v1/bootstrap?slug=${SLUG}&view=engagement`);
		expect(bootRes.status).toBe(200);
		expect(((await bootRes.json()) as { engagement: unknown }).engagement).toEqual({
			reactions: { fire: 1 },
			my_reactions: [],
			votes: { score_up: 0, score_down: 0, my_vote: 0 },
		});
		expect(await cache.store.get(key)?.json()).toEqual({
			reactions: { fire: 1 },
			votes: { score_up: 0, score_down: 0 },
		});

		// Case 2: Entry polluted with personalized `my_vote` rejected & healed by /page-engagement.
		cache.store.set(
			key,
			new Response(
				JSON.stringify({
					reactions: { fire: 99 },
					votes: { score_up: 99, score_down: 0, my_vote: 1 },
				}),
			),
		);
		const peRes = await req(app, env, `/api/v1/page-engagement?slug=${SLUG}`);
		expect(peRes.status).toBe(200);
		expect(await peRes.json()).toEqual({
			reactions: { fire: 1 },
			my_reactions: [],
			votes: { score_up: 0, score_down: 0, my_vote: 0 },
		});
		expect(await cache.store.get(key)?.json()).toEqual({
			reactions: { fire: 1 },
			votes: { score_up: 0, score_down: 0 },
		});
	});

	it("returns D1 totals if cache put rejects and caches on the next retry", async () => {
		const app = buildApp();
		const { env } = makeHarness();
		await togglePageReaction(env.DB, SLUG, MOD_ID, "fire");

		const origPut = cache.put.bind(cache);
		let failOnce = true;
		cache.put = async (k, res) => {
			if (failOnce) {
				failOnce = false;
				throw new Error("cache put unavailable");
			}
			return origPut(k, res);
		};

		const firstRes = await req(app, env, `/api/v1/page-engagement?slug=${SLUG}`);
		expect(firstRes.status).toBe(200);
		expect(await firstRes.json()).toEqual({
			reactions: { fire: 1 },
			my_reactions: [],
			votes: { score_up: 0, score_down: 0, my_vote: 0 },
		});
		const key = pageEngagementCacheKey("http://localhost/", SLUG, {
			reactions: true,
			votes: true,
		}).url;
		expect(cache.store.has(key)).toBe(false);

		const secondRes = await req(app, env, `/api/v1/page-engagement?slug=${SLUG}`);
		expect(secondRes.status).toBe(200);
		expect(cache.store.has(key)).toBe(true);
	});

	it("busts the slug cache on POST /reactions and POST /votes while leaving other slugs intact", async () => {
		const app = buildApp();
		const { env } = makeHarness();

		// Warm both slugs.
		await req(app, env, `/api/v1/page-engagement?slug=${SLUG}`);
		await req(app, env, `/api/v1/page-engagement?slug=${OTHER_SLUG}`);

		const slugKey = pageEngagementCacheKey("http://localhost/", SLUG, {
			reactions: true,
			votes: true,
		}).url;
		const otherKey = pageEngagementCacheKey("http://localhost/", OTHER_SLUG, {
			reactions: true,
			votes: true,
		}).url;
		expect(cache.store.has(slugKey)).toBe(true);
		expect(cache.store.has(otherKey)).toBe(true);

		// POST reaction busts SLUG only.
		const reactPost = await app.request(
			"http://localhost/api/v1/page-engagement/reactions",
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					"cf-connecting-ip": "203.0.113.10",
				},
				body: JSON.stringify({ slug: SLUG, kind: "fire" }),
			},
			env as unknown as Record<string, unknown>,
			execCtx,
		);
		expect(reactPost.status).toBe(200);
		expect(cache.store.has(slugKey)).toBe(false);
		expect(cache.store.has(otherKey)).toBe(true);

		// Re-warm SLUG, then POST vote busts SLUG only.
		await req(app, env, `/api/v1/page-engagement?slug=${SLUG}`);
		expect(cache.store.has(slugKey)).toBe(true);

		const votePost = await app.request(
			"http://localhost/api/v1/page-engagement/votes",
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					"cf-connecting-ip": "203.0.113.11",
				},
				body: JSON.stringify({ slug: SLUG, value: 1 }),
			},
			env as unknown as Record<string, unknown>,
			execCtx,
		);
		expect(votePost.status).toBe(200);
		expect(cache.store.has(slugKey)).toBe(false);
		expect(cache.store.has(otherKey)).toBe(true);
	});

	it("pins best-effort invalidation when a deferred read cache.put completes after bustPageEngagementCache", async () => {
		const app = buildApp();
		const { env } = makeHarness();

		const pendingWaitUntils: Promise<unknown>[] = [];
		const delayedExecCtx = {
			waitUntil(p: Promise<unknown>) {
				pendingWaitUntils.push(p);
			},
			passThroughOnException() {},
		} as unknown as ExecutionContext;

		let releasePut!: () => void;
		const putGate = new Promise<void>((resolve) => {
			releasePut = resolve;
		});
		let putStarted!: () => void;
		const putStartedPromise = new Promise<void>((resolve) => {
			putStarted = resolve;
		});
		const origPut = cache.put.bind(cache);
		cache.put = async (k, res) => {
			putStarted();
			await putGate;
			return origPut(k, res);
		};

		const readRes = await app.request(
			`http://localhost/api/v1/page-engagement?slug=${SLUG}`,
			{},
			env as unknown as Record<string, unknown>,
			delayedExecCtx,
		);
		expect(readRes.status).toBe(200);
		await putStartedPromise;

		// Write + invalidation runs before the read's deferred cache.put finishes.
		await togglePageReaction(env.DB, SLUG, MOD_ID, "fire");
		await bustPageEngagementCache("http://localhost/", SLUG);

		// Releasing the delayed put must not throw and leaves the TTL-bounded snapshot.
		releasePut();
		await expect(Promise.all(pendingWaitUntils)).resolves.toBeDefined();

		const slugKey = pageEngagementCacheKey("http://localhost/", SLUG, {
			reactions: true,
			votes: true,
		}).url;
		expect(cache.store.has(slugKey)).toBe(true);
		const cached = (await cache.store.get(slugKey)?.json()) as Record<string, unknown>;
		expect(cached.reactions).toEqual({});
	});
});
