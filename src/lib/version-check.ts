/**
 * Passive "update available" check for the admin UI.
 *
 * The Worker checks the GitHub releases API at most once per hour, shared
 * across all isolates via the TREE_CACHE KV namespace (key `meta:latest-
 * release`). The refresh runs only after `requireRole` has accepted an admin
 * or mod session, so no anonymous request can trigger a GitHub fetch or a KV
 * write. It runs through `executionCtx.waitUntil` so an admin request is
 * never blocked on the network round-trip. Failures are logged via `log.warn`
 * (`version_check.failed` / `version_check.malformed`) and a `null`-marker
 * is cached for 1h so we don't hammer the API when it's unreachable.
 *
 * Optional GITHUB_TOKEN env var raises the unauth 60/hr rate limit if
 * shared Cloudflare egress IPs put us close to the cap.
 */
import { CURRENT_VERSION, REPO_OWNER, REPO_NAME } from "./version.gen";
import { renderMarkdown } from "./markdown";
import { log } from "./log";

export type UpdateInfo = {
	current: string;
	latest: string;
	behind: boolean;
	url: string;
};

export type ReleaseSummary = {
	tag: string;
	name: string;
	url: string;
	publishedAt: string;
	bodyHtml: string;
};

type CacheEntry =
	| { kind: "ok"; latest: string; url: string; fetchedAt: number }
	| { kind: "null"; fetchedAt: number };

type ReleasesCacheEntry =
	| { kind: "ok"; releases: ReleaseSummary[]; fetchedAt: number }
	| { kind: "null"; fetchedAt: number };

type Env = {
	TREE_CACHE: KVNamespace;
	GITHUB_TOKEN?: string;
};

const CACHE_KEY = "meta:latest-release";
const RELEASES_CACHE_KEY = "meta:recent-releases";
const RECENT_RELEASES_LIMIT = 5;
// 1h, not 24h: unauthenticated GitHub allows 60 req/hr per IP, and this costs
// at most two of them — one per cache key — so an operator sees a new release
// the hour it lands instead of up to a day later. Both TTLs also bound the KV
// *write* rate (48/day worst case against a 1000/day account-wide free-tier
// cap), which is the reason not to shorten this further; the refresh is behind
// admin auth, so it is not a per-request write.
const OK_TTL_SEC = 3_600;
const NULL_TTL_SEC = 3_600; // same on failure, so we don't hammer GitHub

const stripV = (s: string): string => s.replace(/^v/, "");

const parts = (s: string): [number, number, number] | null => {
	const segs = stripV(s).split(/[-+]/)[0]?.split(".");
	if (!segs || segs.length !== 3) return null;
	const out: [number, number, number] = [0, 0, 0];
	for (let i = 0; i < 3; i++) {
		const n = Number.parseInt(segs[i] as string, 10);
		if (!Number.isFinite(n)) return null;
		out[i] = n;
	}
	return out;
};

const isBehind = (current: string, latest: string): boolean => {
	const pc = parts(current);
	const pl = parts(latest);
	if (!pc || !pl) return false;
	for (let i = 0; i < 3; i++) {
		const cv = pc[i] as number;
		const lv = pl[i] as number;
		if (cv !== lv) return lv > cv;
	}
	return false;
};

const VERSION_CHECK_TIMEOUT_MS = 8_000;

const defaultReleaseUrl = (tag: string): string =>
	`https://github.com/${REPO_OWNER}/${REPO_NAME}/releases/tag/${encodeURIComponent(tag)}`;

const safeReleaseUrl = (raw: unknown, tag: string): string => {
	if (typeof raw === "string") {
		try {
			if (new URL(raw).protocol === "https:") return raw;
		} catch {
			// Fall through to the canonical GitHub release URL.
		}
	}
	return defaultReleaseUrl(tag);
};

const fetchFromGitHub = async (
	env: Env,
): Promise<{ latest: string; url: string } | null> => {
	const headers: Record<string, string> = {
		Accept: "application/vnd.github+json",
		"User-Agent": "garrul-version-check",
	};
	if (env.GITHUB_TOKEN) {
		headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
	}
	try {
		const res = await fetch(
			`https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest`,
			{ headers, signal: AbortSignal.timeout(VERSION_CHECK_TIMEOUT_MS) },
		);
		if (!res.ok) {
			await res.body?.cancel().catch(() => {});
			log.warn("version_check.failed", {
				status: res.status,
				owner: REPO_OWNER,
				repo: REPO_NAME,
			});
			return null;
		}
		const body: unknown = await res.json();
		if (
			typeof body !== "object" ||
			body === null ||
			typeof (body as { tag_name?: unknown }).tag_name !== "string"
		) {
			log.warn("version_check.malformed");
			return null;
		}
		const tag = (body as { tag_name: string }).tag_name;
		const url = safeReleaseUrl((body as { html_url?: unknown }).html_url, tag);
		return { latest: tag, url };
	} catch (err) {
		log.warn("version_check.failed", { error: (err as Error).message });
		return null;
	}
};

const readCache = async (env: Env): Promise<CacheEntry | null> => {
	const raw = await env.TREE_CACHE.get(CACHE_KEY);
	if (!raw) return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			typeof (parsed as { kind?: unknown }).kind === "string"
		) {
			const entry = parsed as CacheEntry;
			if (entry.kind === "ok") {
				return { ...entry, url: safeReleaseUrl(entry.url, entry.latest) };
			}
			return entry;
		}
		return null;
	} catch {
		return null;
	}
};

const writeCache = async (env: Env, entry: CacheEntry): Promise<void> => {
	const ttl = entry.kind === "ok" ? OK_TTL_SEC : NULL_TTL_SEC;
	await env.TREE_CACHE.put(CACHE_KEY, JSON.stringify(entry), {
		expirationTtl: ttl,
	});
};

/**
 * Returns the cached latest-release info, refreshing if the cache is
 * empty or stale. Read-only callers (admin layout) can pass the existing
 * cache through without forcing a refresh — see `peekCachedLatestVersion`
 * below.
 */
export const getCachedLatestVersion = async (
	env: Env,
): Promise<UpdateInfo | null> => {
	const existing = await readCache(env);
	if (existing && existing.kind === "ok") {
		return {
			current: CURRENT_VERSION,
			latest: existing.latest,
			behind: isBehind(CURRENT_VERSION, existing.latest),
			url: existing.url,
		};
	}
	if (existing && existing.kind === "null") {
		// Recent failure; respect the back-off.
		return null;
	}

	const fresh = await fetchFromGitHub(env);
	if (!fresh) {
		await writeCache(env, { kind: "null", fetchedAt: Date.now() });
		return null;
	}
	await writeCache(env, {
		kind: "ok",
		latest: fresh.latest,
		url: fresh.url,
		fetchedAt: Date.now(),
	});
	return {
		current: CURRENT_VERSION,
		latest: fresh.latest,
		behind: isBehind(CURRENT_VERSION, fresh.latest),
		url: fresh.url,
	};
};

/**
 * Cache-only read for downstream consumers (the admin layout). Never
 * triggers a GitHub fetch; `refreshVersionCache` runs asynchronously from authenticated admin requests.
 */
export const peekCachedLatestVersion = async (
	env: Env,
): Promise<UpdateInfo | null> => {
	const existing = await readCache(env);
	if (!existing || existing.kind !== "ok") return null;
	return {
		current: CURRENT_VERSION,
		latest: existing.latest,
		behind: isBehind(CURRENT_VERSION, existing.latest),
		url: existing.url,
	};
};

const fetchRecentReleasesFromGitHub = async (
	env: Env,
): Promise<ReleaseSummary[] | null> => {
	const headers: Record<string, string> = {
		Accept: "application/vnd.github+json",
		"User-Agent": "garrul-version-check",
	};
	if (env.GITHUB_TOKEN) {
		headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
	}
	try {
		const res = await fetch(
			`https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases?per_page=${RECENT_RELEASES_LIMIT}`,
			{ headers, signal: AbortSignal.timeout(VERSION_CHECK_TIMEOUT_MS) },
		);
		if (!res.ok) {
			await res.body?.cancel().catch(() => {});
			log.warn("releases_fetch.failed", {
				status: res.status,
				owner: REPO_OWNER,
				repo: REPO_NAME,
			});
			return null;
		}
		const body: unknown = await res.json();
		if (!Array.isArray(body)) {
			log.warn("releases_fetch.malformed");
			return null;
		}
		const out: ReleaseSummary[] = [];
		for (const item of body) {
			if (typeof item !== "object" || item === null) continue;
			const r = item as {
				tag_name?: unknown;
				name?: unknown;
				html_url?: unknown;
				published_at?: unknown;
				body?: unknown;
				draft?: unknown;
			};
			if (r.draft === true) continue;
			if (typeof r.tag_name !== "string") continue;
			const tag = r.tag_name;
			out.push({
				tag,
				name: typeof r.name === "string" && r.name ? r.name : tag,
				url: safeReleaseUrl(r.html_url, tag),
				publishedAt:
					typeof r.published_at === "string" ? r.published_at : "",
				bodyHtml: renderMarkdown(typeof r.body === "string" ? r.body : ""),
			});
		}
		return out;
	} catch (err) {
		log.warn("releases_fetch.failed", { error: (err as Error).message });
		return null;
	}
};

const readReleasesCache = async (
	env: Env,
): Promise<ReleasesCacheEntry | null> => {
	const raw = await env.TREE_CACHE.get(RELEASES_CACHE_KEY);
	if (!raw) return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			typeof (parsed as { kind?: unknown }).kind === "string"
		) {
			const entry = parsed as ReleasesCacheEntry;
			if (entry.kind === "ok") {
				return {
					...entry,
					releases: entry.releases.map((r) => ({
						...r,
						url: safeReleaseUrl(r.url, r.tag),
					})),
				};
			}
			return entry;
		}
		return null;
	} catch {
		return null;
	}
};

const writeReleasesCache = async (
	env: Env,
	entry: ReleasesCacheEntry,
): Promise<void> => {
	const ttl = entry.kind === "ok" ? OK_TTL_SEC : NULL_TTL_SEC;
	await env.TREE_CACHE.put(RELEASES_CACHE_KEY, JSON.stringify(entry), {
		expirationTtl: ttl,
	});
};

export const getCachedRecentReleases = async (
	env: Env,
): Promise<ReleaseSummary[] | null> => {
	const existing = await readReleasesCache(env);
	if (existing && existing.kind === "ok") return existing.releases;
	if (existing && existing.kind === "null") return null;

	const fresh = await fetchRecentReleasesFromGitHub(env);
	if (!fresh) {
		await writeReleasesCache(env, { kind: "null", fetchedAt: Date.now() });
		return null;
	}
	await writeReleasesCache(env, {
		kind: "ok",
		releases: fresh,
		fetchedAt: Date.now(),
	});
	return fresh;
};

/**
 * Cache-only read for the admin About page. Never triggers a GitHub fetch;
 * `refreshVersionCache` runs asynchronously from authenticated admin requests.
 */
export const peekCachedRecentReleases = async (
	env: Env,
): Promise<ReleaseSummary[] | null> => {
	const existing = await readReleasesCache(env);
	if (!existing || existing.kind !== "ok") return null;
	return existing.releases;
};

/**
 * Refresh the latest-release info and the recent-releases list, cache-aware
 * (each half is a no-op while its KV entry is fresh). Dispatched from
 * `requireRole` in routes/admin.ts via `executionCtx.waitUntil`, so only an
 * authenticated admin or mod request can cause a GitHub fetch or a KV write —
 * an anonymous `GET /admin/anything` used to trigger this on every hit.
 *
 * Concurrent callers share one in-flight refresh: on an expired entry, a
 * burst of admin requests otherwise each fetched and each wrote. Module state
 * is safe here for the same reason `inFlight` in settings.ts is — nothing
 * request-scoped is stored and the promise clears itself on settle.
 */
let inFlight: Promise<void> | null = null;
/** The last `latest` we warned about, so the warning fires once per release. */
let lastWarnedLatest: string | null = null;

export const refreshVersionCache = (env: Env): Promise<void> => {
	if (inFlight) return inFlight;
	inFlight = (async () => {
		const [info] = await Promise.all([
			getCachedLatestVersion(env),
			getCachedRecentReleases(env),
		]);
		if (info && info.behind && info.latest !== lastWarnedLatest) {
			lastWarnedLatest = info.latest;
			log.warn("version_check.behind", {
				current: info.current,
				latest: info.latest,
				url: info.url,
			});
		}
	})().finally(() => {
		inFlight = null;
	});
	return inFlight;
};
