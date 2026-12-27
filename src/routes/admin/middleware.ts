import { Hono, type Context, type MiddlewareHandler } from "hono";
import type { Bindings } from "../../index";
import type { User } from "../../db/queries";
import { getUser } from "../../db/queries";
import { accessDeniedHtml, layout, type LayoutOpts } from "../../admin-ui/layout";
import { ADMIN_CSP } from "../../admin-ui/styles";
import { isActiveUser } from "../../lib/active-user";
import { isUsageConfigured } from "../../lib/cf-usage";
import { PROVIDERS, type ProviderId } from "../../lib/oauth";
import { readSession } from "../../lib/session";
import { refreshVersionCache, type UpdateInfo } from "../../lib/version-check";

export type Ctx = Context<{ Bindings: Bindings }>;

export const adminRouter = () => new Hono<{ Bindings: Bindings }>();

export const wantsHtml = (c: Ctx): boolean => {
	const accept = c.req.header("accept") ?? "";
	return accept.includes("text/html");
};

/**
 * Hono's `c.executionCtx` getter throws when the runtime supplied none
 * (non-HTTP entry points, some test harnesses); returning undefined lets callers
 * fall back safely without crashing.
 */
export const tryExecutionCtx = (c: Ctx): Ctx["executionCtx"] | undefined => {
	try {
		return c.executionCtx;
	} catch {
		return undefined;
	}
};

// Thin wrapper so every admin layout call computes the same env-derived
// nav opts (currently just whether the optional usage dashboard is wired
// up). Centralized so adding a future env-gated link doesn't require
// touching ~17 callsites.
//
// `opts` is for the per-page extras a route knows and this wrapper can't
// derive — currently only the page's own keyboard shortcuts. The derived
// opts are spread last so a caller can't accidentally override them.
export const renderPage = (
	c: Ctx,
	title: string,
	body: string,
	user: User,
	updateInfo: UpdateInfo | null,
	opts: Omit<LayoutOpts, "usage_link" | "telegram_link" | "activePath"> = {},
): string =>
	layout(title, body, user, updateInfo, {
		...opts,
		usage_link: isUsageConfigured(c.env),
		telegram_link: Boolean(c.env.TELEGRAM_BOT_TOKEN),
		activePath: c.req.path,
	});

const PROVIDER_LABELS: Record<ProviderId, string> = {
	github: "GitHub",
	google: "Google",
	facebook: "Facebook",
	twitter: "X",
	discord: "Discord",
};

export const configuredOAuthProviders = (
	env: Bindings,
): Array<{ id: ProviderId; label: string }> => {
	const rec = env as unknown as Record<string, string | undefined>;
	const out: Array<{ id: ProviderId; label: string }> = [];
	for (const id of Object.keys(PROVIDERS) as ProviderId[]) {
		const cfg = PROVIDERS[id];
		if (rec[cfg.client_id_env] && rec[cfg.client_secret_env]) {
			out.push({ id, label: PROVIDER_LABELS[id] });
		}
	}
	return out;
};

// Gate the admin-area pages and APIs. `level: "admin"` is the historical
// behavior — only users with role='admin' (equivalently is_admin=1) pass.
// `level: "mod"` is the new gate for moderation endpoints: role='mod' OR
// role='admin'. Banned users never pass either gate.
export const requireRole = async (
	c: Ctx,
	level: "admin" | "mod",
): Promise<User | Response> => {
	const session = await readSession(c);
	if (!session) {
		if (wantsHtml(c)) {
			return c.html(
				accessDeniedHtml(401, "You need to sign in to access the admin area.", {
					providers: configuredOAuthProviders(c.env),
				}),
				401,
			);
		}
		return c.json({ error: "not_authenticated" }, 401);
	}
	const user = await getUser(c.env.DB, session.user_id);
	const allowed =
		!!user &&
		isActiveUser(user) &&
		(level === "mod"
			? user.role === "mod" || user.role === "admin"
			: user.role === "admin");
	if (!allowed) {
		if (wantsHtml(c)) {
			return c.html(
				accessDeniedHtml(403, "Your account does not have access to this area."),
				403,
			);
		}
		return c.json({ error: "not_authorized" }, 403);
	}
	// Only an accepted admin/mod session may cost a GitHub fetch or a KV write.
	// Skipping the refresh when executionCtx is unavailable is correct — the
	// banner reads the cache and nothing else depends on it.
	tryExecutionCtx(c)?.waitUntil(refreshVersionCache(c.env));
	return user;
};

export const requireAdmin = (c: Ctx): Promise<User | Response> =>
	requireRole(c, "admin");

export const requireMod = (c: Ctx): Promise<User | Response> =>
	requireRole(c, "mod");

export const adminSecurityMiddleware: MiddlewareHandler<{
	Bindings: Bindings;
}> = async (c, next) => {
	c.header("content-security-policy", ADMIN_CSP);
	c.header("x-content-type-options", "nosniff");
	c.header("referrer-policy", "no-referrer");
	c.header("x-frame-options", "DENY");
	// Every admin response is per-moderator data: queue contents, user emails,
	// audit trails, webhook secrets. Without this it lands in the browser's disk
	// cache and bfcache, so it survives sign-out and is readable by the next
	// person on the machine. `no-store` also keeps it out of any intermediary.
	c.header("cache-control", "no-store, max-age=0");

	// Fail-closed same-origin CSRF defense for all non-safe admin methods.
	// The Origin header must match the request URL's origin — there is no
	// legitimate cross-origin admin client.
	const method = c.req.method;
	if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
		const origin = c.req.header("origin");
		const reqUrl = new URL(c.req.url);
		if (!origin || origin !== `${reqUrl.protocol}//${reqUrl.host}`) {
			return c.json({ error: "origin_mismatch" }, 403);
		}
	}
	await next();
};

// Parse a YYYY-MM-DD string into a ms-epoch timestamp at the start of UTC day.
// Returns null on any malformed input.
export const parseDateMs = (raw: string | undefined): number | null => {
	if (!raw) return null;
	if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
	const ms = Date.parse(`${raw}T00:00:00Z`);
	return Number.isFinite(ms) ? ms : null;
};

export const parseTriState = (raw: string | undefined): "" | "yes" | "no" => {
	if (raw === "yes" || raw === "no") return raw;
	return "";
};

export const parseCursor = (
	before: string | null | undefined,
): { ts: number; id: string } | null => {
	if (!before) return null;
	const parts = before.split("|");
	const a = parts[0];
	const b = parts[1];
	if (parts.length !== 2 || !a || !b) return null;
	const ts = Number(a);
	return Number.isFinite(ts) ? { ts, id: b } : null;
};
