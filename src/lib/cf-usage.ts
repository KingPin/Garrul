/**
 * Cloudflare GraphQL Analytics API client for the usage dashboard.
 *
 * The dashboard surfaces today's Workers / D1 / KV / Workers AI usage vs the
 * free-tier ceilings. The API is queried server-side with a token
 * stored in CF_API_TOKEN; results are cached in TREE_CACHE under
 * `cfusage:*` for CACHE_TTL_SEC so a tab-flapping admin can't drive
 * up our per-account analytics quota.
 *
 * Failure semantics: every panel is independent. If one of the four
 * sub-queries (workers / d1 / kv / ai) returns an error, the others still
 * render — the caller gets `{ ok: false, error }` for the failing
 * panel only. This keeps the page useful even when one of Cloudflare's
 * APIs is intermittently down or the token is missing one scope.
 *
 * Free-tier ceilings (as of 2026-05) live in src/admin-ui/pages/usage.ts
 * next to the chart that renders them. Update both sites together if
 * the limits change.
 */
import { log } from "./log";

export const isUsageConfigured = (env: {
	CF_API_TOKEN?: string;
	CF_ACCOUNT_ID?: string;
}): boolean => Boolean(env.CF_API_TOKEN && env.CF_ACCOUNT_ID);

const CF_GRAPHQL_URL = "https://api.cloudflare.com/client/v4/graphql";
const CF_USER_VERIFY_URL =
	"https://api.cloudflare.com/client/v4/user/tokens/verify";
const cfAccountVerifyUrl = (accountId: string): string =>
	`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(
		accountId,
	)}/tokens/verify`;
const CACHE_TTL_SEC = 300; // 5 minutes
const REQUEST_TIMEOUT_MS = 10_000;

export type Panel<T> =
	| { ok: true; data: T }
	| { ok: false; error: string };

export type UsageSnapshot = {
	asOf: number; // ms epoch
	workers: Panel<{ today: number; last30d: number }>;
	d1: Panel<{
		reads_today: number;
		writes_today: number;
		storage_bytes: number | null;
	}>;
	kv: Panel<{
		reads_today: number;
		writes_today: number;
		storage_bytes: number | null;
	}>;
	ai: Panel<AiData>;
};

type UsageEnv = {
	CF_API_TOKEN?: string;
	CF_ACCOUNT_ID?: string;
	TREE_CACHE: KVNamespace;
};

const CACHE_KEY = "cfusage:snapshot";

// -- token verification ------------------------------------------------------

export type TokenVerifyResult =
	| { ok: true; status: "active" | "disabled" | "expired" }
	| { ok: false; error: string };

const probeVerify = async (
	url: string,
	token: string,
): Promise<TokenVerifyResult> => {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
	try {
		const res = await fetch(url, {
			headers: { authorization: `Bearer ${token}` },
			signal: controller.signal,
		});
		if (!res.ok) {
			return { ok: false, error: `http_${res.status}` };
		}
		const body = (await res.json().catch(() => null)) as
			| { success?: boolean; result?: { status?: string } }
			| null;
		if (!body?.success || !body.result?.status) {
			return { ok: false, error: "invalid_response" };
		}
		const status = body.result.status;
		if (status === "active" || status === "disabled" || status === "expired") {
			return { ok: true, status };
		}
		return { ok: false, error: `unknown_status:${status}` };
	} catch (err) {
		return { ok: false, error: String(err) };
	} finally {
		clearTimeout(timer);
	}
};

/**
 * Cloudflare issues two kinds of API token and each one is only
 * verifiable at its own endpoint:
 *
 *   user-owned     -> /user/tokens/verify
 *   account-owned  -> /accounts/{id}/tokens/verify   (`cfat`-prefixed)
 *
 * Probing the wrong endpoint returns 401 "Invalid API Token" even for a
 * valid, correctly-scoped token. We used to probe only the user one, so
 * every operator holding an account-owned token got the token-error page
 * and never reached the GraphQL calls that would have worked fine.
 *
 * Try the account endpoint first — the dashboard flow our setup guide
 * links to hands out account-owned tokens — and fall back to the user
 * endpoint. The extra round trip is only paid by user-owned tokens.
 *
 * This is a token-validity check only, never an account check: the
 * account endpoint ignores the ID in its path and verifies the bearer
 * alone, so a wrong CF_ACCOUNT_ID still passes here and surfaces later
 * as a per-panel `account_not_found` on the dashboard. Verified against
 * the live API 2026-08-01.
 */
export const verifyToken = async (
	token: string,
	accountId?: string,
): Promise<TokenVerifyResult> => {
	if (!accountId) return probeVerify(CF_USER_VERIFY_URL, token);
	const account = await probeVerify(cfAccountVerifyUrl(accountId), token);
	if (account.ok) return account;
	const user = await probeVerify(CF_USER_VERIFY_URL, token);
	if (user.ok) return user;
	// Both failed. Keep each probe's error instead of collapsing to one —
	// the two can disagree (a transient 5xx on one, a hard 401 on the
	// other), and the operator needs to see which said what.
	return { ok: false, error: `account:${account.error} user:${user.error}` };
};

// -- date helpers ------------------------------------------------------------

const isoDay = (offsetDays: number): string => {
	const d = new Date(Date.now() - offsetDays * 86_400_000);
	return d.toISOString().slice(0, 10);
};

// -- GraphQL ----------------------------------------------------------------

type GraphQLBody = {
	query: string;
	variables: Record<string, unknown>;
};

const graphql = async <T>(
	token: string,
	body: GraphQLBody,
): Promise<T | { __error: string }> => {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
	try {
		const res = await fetch(CF_GRAPHQL_URL, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${token}`,
			},
			body: JSON.stringify(body),
			signal: controller.signal,
		});
		if (!res.ok) return { __error: `http_${res.status}` };
		const json = (await res.json().catch(() => null)) as
			| { data?: T; errors?: { message: string }[] }
			| null;
		if (!json) return { __error: "invalid_json" };
		if (json.errors && json.errors.length > 0) {
			return { __error: json.errors.map((e) => e.message).join("; ") };
		}
		if (!json.data) return { __error: "no_data" };
		return json.data;
	} catch (err) {
		return { __error: String(err) };
	} finally {
		clearTimeout(timer);
	}
};

const isError = <T>(v: T | { __error: string }): v is { __error: string } =>
	typeof v === "object" && v !== null && "__error" in v;

// -- Workers requests --------------------------------------------------------

const fetchWorkers = async (
	token: string,
	accountId: string,
): Promise<Panel<{ today: number; last30d: number }>> => {
	const today = isoDay(0);
	const last30 = isoDay(30);
	const query = `query ($accountTag: String!, $today: Date!, $last30: Date!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      today: workersInvocationsAdaptive(
        filter: { date: $today }
        limit: 10
      ) { sum { requests } }
      last30d: workersInvocationsAdaptive(
        filter: { date_geq: $last30 }
        limit: 1000
      ) { sum { requests } }
    }
  }
}`;
	const data = await graphql<{
		viewer: {
			accounts: {
				today: { sum: { requests: number } }[];
				last30d: { sum: { requests: number } }[];
			}[];
		};
	}>(token, {
		query,
		variables: { accountTag: accountId, today, last30 },
	});
	if (isError(data)) return { ok: false, error: data.__error };
	const account = data.viewer.accounts[0];
	if (!account) return { ok: false, error: "account_not_found" };
	const sumOf = (rows: { sum: { requests: number } }[]): number =>
		rows.reduce((acc, r) => acc + (r.sum?.requests ?? 0), 0);
	return {
		ok: true,
		data: {
			today: sumOf(account.today),
			last30d: sumOf(account.last30d),
		},
	};
};

// -- D1 ----------------------------------------------------------------------

type D1Data = {
	reads_today: number;
	writes_today: number;
	storage_bytes: number | null;
};

const fetchD1 = async (
	token: string,
	accountId: string,
): Promise<Panel<D1Data>> => {
	const today = isoDay(0);
	const query = `query ($accountTag: String!, $today: Date!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      d1AnalyticsAdaptiveGroups(
        filter: { date: $today }
        limit: 1000
      ) {
        sum {
          rowsRead
          rowsWritten
        }
      }
    }
  }
}`;
	const data = await graphql<{
		viewer: {
			accounts: {
				d1AnalyticsAdaptiveGroups: {
					sum: { rowsRead: number; rowsWritten: number };
				}[];
			}[];
		};
	}>(token, {
		query,
		variables: { accountTag: accountId, today },
	});
	if (isError(data)) return { ok: false, error: data.__error };
	const account = data.viewer.accounts[0];
	if (!account) return { ok: false, error: "account_not_found" };
	const rows = account.d1AnalyticsAdaptiveGroups;
	// Rows, not queries: the free-tier ceilings (and billing) count rows
	// scanned and written. `readQueries` undercounts by the rows per query.
	const reads = rows.reduce((a, r) => a + (r.sum?.rowsRead ?? 0), 0);
	const writes = rows.reduce((a, r) => a + (r.sum?.rowsWritten ?? 0), 0);
	// Storage size is not exposed via the analytics API; the dashboard
	// shows null and links to the Cloudflare console for that metric.
	return {
		ok: true,
		data: { reads_today: reads, writes_today: writes, storage_bytes: null },
	};
};

// -- KV ----------------------------------------------------------------------

type KvData = {
	reads_today: number;
	writes_today: number;
	storage_bytes: number | null;
};

const fetchKv = async (
	token: string,
	accountId: string,
): Promise<Panel<KvData>> => {
	const today = isoDay(0);
	const query = `query ($accountTag: String!, $today: Date!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      kvOperationsAdaptiveGroups(
        filter: { date: $today, actionType_in: ["read", "write"] }
        limit: 1000
      ) {
        sum { requests }
        dimensions { actionType }
      }
    }
  }
}`;
	const data = await graphql<{
		viewer: {
			accounts: {
				kvOperationsAdaptiveGroups: {
					sum: { requests: number };
					dimensions: { actionType: string };
				}[];
			}[];
		};
	}>(token, {
		query,
		variables: { accountTag: accountId, today },
	});
	if (isError(data)) return { ok: false, error: data.__error };
	const account = data.viewer.accounts[0];
	if (!account) return { ok: false, error: "account_not_found" };
	const rows = account.kvOperationsAdaptiveGroups;
	let reads = 0;
	let writes = 0;
	for (const r of rows) {
		const n = r.sum?.requests ?? 0;
		if (r.dimensions.actionType === "read") reads += n;
		else if (r.dimensions.actionType === "write") writes += n;
	}
	return {
		ok: true,
		data: { reads_today: reads, writes_today: writes, storage_bytes: null },
	};
};

// -- Workers AI --------------------------------------------------------------

type AiData = { neurons_today: number; inferences_today: number };

const fetchAi = async (
	token: string,
	accountId: string,
): Promise<Panel<AiData>> => {
	const today = isoDay(0);
	const query = `query ($accountTag: String!, $today: Date!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      aiInferenceAdaptiveGroups(
        filter: { date: $today }
        limit: 1000
      ) {
        count
        sum { totalNeurons }
      }
    }
  }
}`;
	const data = await graphql<{
		viewer: {
			accounts: {
				aiInferenceAdaptiveGroups: {
					count: number;
					sum: { totalNeurons: number };
				}[];
			}[];
		};
	}>(token, {
		query,
		variables: { accountTag: accountId, today },
	});
	if (isError(data)) return { ok: false, error: data.__error };
	const account = data.viewer.accounts[0];
	if (!account) return { ok: false, error: "account_not_found" };
	const rows = account.aiInferenceAdaptiveGroups;
	return {
		ok: true,
		data: {
			neurons_today: rows.reduce((a, r) => a + (r.sum?.totalNeurons ?? 0), 0),
			inferences_today: rows.reduce((a, r) => a + (r.count ?? 0), 0),
		},
	};
};

// -- public entry ------------------------------------------------------------

export const peekUsageSnapshot = async (
	env: UsageEnv,
): Promise<UsageSnapshot | null> => {
	const cached = await env.TREE_CACHE.get(CACHE_KEY, "json").catch(
		() => null,
	);
	return (cached as UsageSnapshot | null) ?? null;
};

export const CACHE_WRITE_FAILED = "cache_write_failed";

export const fetchUsageSnapshot = async (
	env: UsageEnv,
	opts: { skipCache?: boolean; requireCacheWrite?: boolean } = {},
): Promise<UsageSnapshot> => {
	if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID) {
		throw new Error("usage_not_configured");
	}
	if (!opts.skipCache) {
		const cached = await env.TREE_CACHE.get(CACHE_KEY, "json").catch(
			() => null,
		);
		if (cached) return cached as UsageSnapshot;
	}
	const [workers, d1, kv, ai] = await Promise.all([
		fetchWorkers(env.CF_API_TOKEN, env.CF_ACCOUNT_ID),
		fetchD1(env.CF_API_TOKEN, env.CF_ACCOUNT_ID),
		fetchKv(env.CF_API_TOKEN, env.CF_ACCOUNT_ID),
		fetchAi(env.CF_API_TOKEN, env.CF_ACCOUNT_ID),
	]);
	const snapshot: UsageSnapshot = {
		asOf: Date.now(),
		workers,
		d1,
		kv,
		ai,
	};
	// Best-effort cache write by default — never let a KV failure block GET.
	// Explicit refresh passes requireCacheWrite so the caller surfaces the failure
	// instead of claiming success and reloading a stale cached snapshot.
	try {
		await env.TREE_CACHE.put(CACHE_KEY, JSON.stringify(snapshot), {
			expirationTtl: CACHE_TTL_SEC,
		});
	} catch (err) {
		log.warn("usage.cache_put_failed", { error: String(err) });
		if (opts.requireCacheWrite) {
			throw new Error(CACHE_WRITE_FAILED);
		}
	}
	return snapshot;
};
