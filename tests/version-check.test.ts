/**
 * Version-check cache and behind-detection logic. Tests drive the exported
 * functions directly with a KV stub and a mocked fetch.
 */
import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import {
	getCachedLatestVersion,
	getCachedRecentReleases,
	peekCachedLatestVersion,
	peekCachedRecentReleases,
	refreshVersionCache,
} from "../src/lib/version-check";

vi.mock("../src/lib/version.gen", () => ({
	CURRENT_VERSION: "0.0.1",
	REPO_OWNER: "kingpin",
	REPO_NAME: "garrul",
}));

const warnSpy = vi.fn();
vi.mock("../src/lib/log", () => ({
	log: {
		warn: (...args: unknown[]) => warnSpy(...args),
		info: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
	},
}));

class StubKV {
	store = new Map<string, string>();
	puts = 0;
	async get(key: string): Promise<string | null> {
		return this.store.get(key) ?? null;
	}
	async put(key: string, value: string): Promise<void> {
		this.puts++;
		this.store.set(key, value);
	}
}

const makeEnv = () =>
	({ TREE_CACHE: new StubKV() as unknown as KVNamespace }) as {
		TREE_CACHE: KVNamespace;
	};

const okResponse = (body: unknown) =>
	new Response(JSON.stringify(body), {
		status: 200,
		headers: { "content-type": "application/json" },
	});

const errResponse = (status: number) =>
	new Response("error", { status });

describe("version-check", () => {
	let fetchMock: ReturnType<typeof vi.fn>;
	const originalFetch = globalThis.fetch;

	beforeEach(() => {
		warnSpy.mockClear();
		fetchMock = vi.fn();
		globalThis.fetch = fetchMock as unknown as typeof fetch;
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		vi.restoreAllMocks();
	});

	it("hits GitHub once on cold cache, reuses on warm cache", async () => {
		const env = makeEnv();
		fetchMock.mockResolvedValueOnce(
			okResponse({
				tag_name: "v0.0.2",
				html_url: "https://github.com/kingpin/garrul/releases/tag/v0.0.2",
			}),
		);

		const first = await getCachedLatestVersion(env);
		const second = await getCachedLatestVersion(env);

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(first?.latest).toBe("v0.0.2");
		expect(second?.latest).toBe("v0.0.2");
		expect(first?.behind).toBe(true);
	});

	it("caches a null marker on GitHub 5xx and backs off", async () => {
		const env = makeEnv();
		fetchMock.mockResolvedValueOnce(errResponse(503));

		const first = await getCachedLatestVersion(env);
		const second = await getCachedLatestVersion(env);

		expect(first).toBeNull();
		expect(second).toBeNull();
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(warnSpy).toHaveBeenCalledWith(
			"version_check.failed",
			expect.objectContaining({ status: 503 }),
		);
	});

	it("reports behind=false when current matches latest", async () => {
		const env = makeEnv();
		fetchMock.mockResolvedValueOnce(
			okResponse({
				tag_name: "v0.0.1",
				html_url: "https://github.com/kingpin/garrul/releases/tag/v0.0.1",
			}),
		);

		const info = await getCachedLatestVersion(env);
		expect(info?.behind).toBe(false);
	});

	it("strips the v-prefix when comparing semver", async () => {
		const env = makeEnv();
		fetchMock.mockResolvedValueOnce(
			okResponse({
				tag_name: "0.1.0",
				html_url: "https://github.com/kingpin/garrul/releases/tag/0.1.0",
			}),
		);
		const info = await getCachedLatestVersion(env);
		expect(info?.behind).toBe(true);
		expect(info?.latest).toBe("0.1.0");
	});

	it("peek never triggers a fetch", async () => {
		const env = makeEnv();
		const cold = await peekCachedLatestVersion(env);
		expect(cold).toBeNull();
		expect(fetchMock).not.toHaveBeenCalled();

		// Populate the cache via the real path.
		fetchMock.mockResolvedValueOnce(
			okResponse({
				tag_name: "v0.0.2",
				html_url: "https://github.com/kingpin/garrul/releases/tag/v0.0.2",
			}),
		);
		await getCachedLatestVersion(env);

		const warm = await peekCachedLatestVersion(env);
		expect(warm?.latest).toBe("v0.0.2");
	});

	it("treats a malformed GitHub payload as a failure", async () => {
		const env = makeEnv();
		fetchMock.mockResolvedValueOnce(okResponse({ unexpected: "shape" }));
		const info = await getCachedLatestVersion(env);
		expect(info).toBeNull();
		expect(warnSpy).toHaveBeenCalledWith("version_check.malformed");
	});
});

describe("getCachedRecentReleases", () => {
	const originalFetch = globalThis.fetch;
	afterEach(() => {
		globalThis.fetch = originalFetch;
	});
	const serve = (res: () => Response | Promise<Response>) => {
		const fetchMock = vi.fn(async () => res());
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		return fetchMock;
	};

	it("keeps published releases, filling a missing name and URL, and caches them", async () => {
		const env = makeEnv();
		const fetchMock = serve(() =>
			okResponse([
				{ tag_name: "v2.0.0", name: "v2.0.0 — big", html_url: "https://x.example/v2", published_at: "2026-09-01", body: "**new**" },
				{ tag_name: "v1.9.0" },
				{ tag_name: "v2.1.0-rc", draft: true },
				{ name: "no tag" },
				null,
			]),
		);
		const releases = await getCachedRecentReleases(env);
		expect(releases).toEqual([
			{ tag: "v2.0.0", name: "v2.0.0 — big", url: "https://x.example/v2", publishedAt: "2026-09-01", bodyHtml: "<p><strong>new</strong></p>" },
			{ tag: "v1.9.0", name: "v1.9.0", url: "https://github.com/kingpin/garrul/releases/tag/v1.9.0", publishedAt: "", bodyHtml: "" },
		]);
		expect(await getCachedRecentReleases(env)).toEqual(releases);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it.each([
		["a non-2xx answer", () => errResponse(403)],
		["a non-array body", () => okResponse({ message: "rate limited" })],
		["a network error", () => Promise.reject(new Error("offline"))],
	])("caches a null entry after %s and stops asking", async (_label, res) => {
		const env = makeEnv();
		const fetchMock = serve(res);
		expect(await getCachedRecentReleases(env)).toBeNull();
		expect(await getCachedRecentReleases(env)).toBeNull();
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});
});

describe("version-check — token, corrupt cache, peek and refresh", () => {
	const originalFetch = globalThis.fetch;
	afterEach(() => {
		globalThis.fetch = originalFetch;
	});
	// Answers the latest-release URL and the releases-list URL separately.
	const serve = () => {
		const fetchMock = vi.fn(async (url: string) =>
			url.endsWith("/releases/latest")
				? okResponse({ tag_name: "v0.0.2" })
				: okResponse([{ tag_name: "v0.0.2" }]),
		);
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		return fetchMock;
	};

	it("sends GITHUB_TOKEN as a bearer on both requests and builds a missing release URL", async () => {
		const fetchMock = serve();
		const env = { ...makeEnv(), GITHUB_TOKEN: "ghp_test" };
		const info = await getCachedLatestVersion(env);
		await getCachedRecentReleases(env);
		expect(info?.url).toBe("https://github.com/kingpin/garrul/releases/tag/v0.0.2");
		for (const call of fetchMock.mock.calls as unknown as Array<[string, RequestInit]>) {
			expect((call[1].headers as Record<string, string>).Authorization).toBe("Bearer ghp_test");
		}
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("logs a thrown latest-release fetch and returns null", async () => {
		warnSpy.mockClear();
		globalThis.fetch = vi.fn(async () => {
			throw new Error("offline");
		}) as unknown as typeof fetch;
		expect(await getCachedLatestVersion(makeEnv())).toBeNull();
		expect(warnSpy).toHaveBeenCalledWith("version_check.failed", { error: "offline" });
	});

	it.each([
		["unparseable JSON", "{not json"],
		["a non-object", "42"],
	])("ignores a cache entry holding %s and refetches", async (_label, raw) => {
		const fetchMock = serve();
		const env = makeEnv();
		const kv = env.TREE_CACHE as unknown as StubKV;
		kv.store.set("meta:latest-release", raw);
		kv.store.set("meta:recent-releases", raw);
		expect((await getCachedLatestVersion(env))?.latest).toBe("v0.0.2");
		expect((await getCachedRecentReleases(env))?.map((r) => r.tag)).toEqual(["v0.0.2"]);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("peeks the releases cache without fetching", async () => {
		const env = makeEnv();
		globalThis.fetch = vi.fn() as unknown as typeof fetch;
		expect(await peekCachedRecentReleases(env)).toBeNull();
		expect(globalThis.fetch).not.toHaveBeenCalled();
		serve();
		await getCachedRecentReleases(env);
		expect((await peekCachedRecentReleases(env))?.map((r) => r.tag)).toEqual(["v0.0.2"]);
	});

	it("refreshVersionCache fills both keys with two fetches and two writes on a cold cache", async () => {
		const env = makeEnv();
		const fetchMock = vi.fn();
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		fetchMock
			.mockResolvedValueOnce(okResponse({ tag_name: "v0.0.2", html_url: "u" }))
			.mockResolvedValueOnce(okResponse([{ tag_name: "v0.0.2", name: "x", html_url: "u", published_at: "", body: "" }]));
		warnSpy.mockClear();
		await refreshVersionCache(env);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect((env.TREE_CACHE as unknown as StubKV).puts).toBe(2);
		expect(await peekCachedLatestVersion(env)).toMatchObject({ latest: "v0.0.2", behind: true });
		expect(warnSpy).toHaveBeenCalledWith("version_check.behind", expect.objectContaining({ latest: "v0.0.2" }));
	});

	it("shares one refresh across concurrent callers", async () => {
		const env = makeEnv();
		const fetchMock = vi.fn();
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		fetchMock
			.mockResolvedValueOnce(okResponse({ tag_name: "v0.0.3", html_url: "u" }))
			.mockResolvedValueOnce(okResponse([]));
		await Promise.all(Array.from({ length: 10 }, () => refreshVersionCache(env)));
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect((env.TREE_CACHE as unknown as StubKV).puts).toBe(2);
	});

	it("warns about being behind once per latest version, not per refresh", async () => {
		const env = makeEnv();
		const fetchMock = vi.fn();
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		fetchMock
			.mockResolvedValueOnce(okResponse({ tag_name: "v0.0.4", html_url: "u" }))
			.mockResolvedValueOnce(okResponse([]));
		warnSpy.mockClear();
		await refreshVersionCache(env);
		// Warm cache: no fetch, but the refresh still evaluates `behind`.
		await refreshVersionCache(env);
		const behindCalls = warnSpy.mock.calls.filter((c) => c[0] === "version_check.behind");
		expect(behindCalls).toHaveLength(1);
	});

	it.each([
		"javascript:alert(1)",
		"http://evil.example/release",
		"data:text/html,<script>alert(1)</script>",
		"not-a-url",
	])("replaces non-https or malformed release URL (%s) on fresh and cached reads", async (badUrl) => {
		const env = makeEnv();
		const expected = "https://github.com/kingpin/garrul/releases/tag/v9.9.9";
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(okResponse({ tag_name: "v9.9.9", html_url: badUrl }))
			.mockResolvedValueOnce(
				okResponse([{ tag_name: "v9.9.9", name: "v9.9.9", html_url: badUrl, published_at: "", body: "" }]),
			);
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		expect((await getCachedLatestVersion(env))?.url).toBe(expected);
		expect((await getCachedRecentReleases(env))?.[0]?.url).toBe(expected);

		// Also sanitize pre-existing poisoned cache entries on read/peek.
		const kv = env.TREE_CACHE as unknown as StubKV;
		kv.store.set(
			"meta:latest-release",
			JSON.stringify({ kind: "ok", latest: "v9.9.9", url: badUrl, fetchedAt: Date.now() }),
		);
		kv.store.set(
			"meta:recent-releases",
			JSON.stringify({
				kind: "ok",
				releases: [{ tag: "v9.9.9", name: "v9.9.9", url: badUrl, publishedAt: "", bodyHtml: "" }],
				fetchedAt: Date.now(),
			}),
		);
		expect((await peekCachedLatestVersion(env))?.url).toBe(expected);
		expect((await peekCachedRecentReleases(env))?.[0]?.url).toBe(expected);
	});
});
