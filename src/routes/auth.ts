/**
 * /api/v1/auth/:provider/start    302 → provider authorize URL
 * /api/v1/auth/:provider/callback exchange code, upsert user, issue session
 * POST /api/v1/auth/signout       revoke KV session + clear cookie
 * GET  /api/v1/auth/me            current session user (or null)
 *
 * The callback returns a tiny self-closing HTML page that postMessages
 * `{type: "garrul:auth", ok: true}` to window.opener and closes. The widget
 * (src/widget/embed.ts) listens for that message to refresh state without
 * a page reload. The widget does not navigate to the start route when the
 * popup is blocked; it asks the reader to allow pop-ups. The callback always
 * answers with that page and never redirects.
 */
import { Hono } from "hono";
import type { Bindings } from "../index";
import {
	PROVIDERS,
	ProviderHttpError,
	buildAuthorizeUrl,
	callbackUrl,
	computeCodeChallenge,
	consumeHandoff,
	exchangeCodeForToken,
	genCodeVerifier,
	isProvider,
	issueHandoff,
	issueState,
	verifyState,
} from "../lib/oauth";
import { getUser, upsertOauthUser, type User } from "../db/queries";
import { requireActiveUser } from "../lib/active-user";
import {
	buildShortCookie,
	clearShortCookie,
	destroySession,
	issueSession,
	isUserSessionRevoked,
	parseCookie,
	readSession,
	revokeSession,
} from "../lib/session";
import { writeEvent } from "../lib/analytics";
import { log } from "../lib/log";
import { requireIpHash } from "../lib/ip-hash";
import { checkRateLimit, type LimitConfig } from "../lib/ratelimit";

/**
 * Burst limit for the three routes that can cost a KV delete per request.
 * A reader signs out or signs in a handful of times a day; five per ten
 * seconds and thirty per ten minutes is far above that. The limit raises the
 * cost of exhausting the account-wide 1000 KV deletes/day and stops casual
 * floods. It does NOT cap the total: one sequential IP at one colo can still
 * spend 4,320 deletes/day, concurrency undercounts on the Cache API backend,
 * and an IPv6 identity is a /64. The full fix is an authenticated session id
 * (follow-up). Each route has its
 * own scope (ratelimit.ts requires it for any route with its own config), and
 * that is also load-bearing: /callback and /session/exchange fire
 * back-to-back from one IP, so a shared bucket at DEFAULTS (1 per 10 s)
 * would block the exchange that completes every widget sign-in.
 *
 * The limiter is per colo and bounds the rate, not the total; an attacker
 * spread across colos can still spend deletes. The delete itself stays:
 * skipping it on a KV miss would leave a replayable session behind, because
 * KV is eventually consistent and caches negative lookups.
 */
const AUTH_LIMITS: LimitConfig = {
	short: { max: 5, windowSec: 10 },
	long: { max: 30, windowSec: 600 },
};

/** 429 to hand back, or null when the caller is within budget. */
const enforceAuthLimit = async (
	c: {
		req: { url: string; raw: Request };
		env: Bindings;
		json: (body: unknown, status: 429) => Response;
	},
	scope: "auth-signout" | "auth-exchange" | "auth-callback",
): Promise<Response | null> => {
	const ipHash = await requireIpHash(c);
	if (typeof ipHash !== "string") return ipHash;
	const rl = await checkRateLimit(c.req.url, ipHash, {
		scope,
		config: AUTH_LIMITS,
		env: c.env,
	});
	return rl.ok ? null : c.json({ error: "ratelimited" }, 429);
};

// Per-flow cookie: holds the whole signed state payload (lib/oauth issueState).
// The name's suffix is the first 8 hex chars of the (48-hex-char) state token,
// which gives 32 bits of disambiguation between concurrent OAuth flows in the
// same browser. Without this, two tabs would clobber a single global cookie and
// only the most-recently-started flow could complete; the other tab's /callback
// would always fail with "invalid state". The full state is compared inside the
// signed payload, so the truncated name is only a bucket, never the check.
//
// **`__Host-` in production, and that prefix is the security boundary, not
// decoration.** A signature proves the server issued the payload; it says
// nothing about *which browser* holds it. Without the prefix, an attacker who
// controls any sibling subdomain (`other.example.com` when the Worker is
// `comments.example.com`) can run their own /start, take the resulting valid
// cookie, and plant it in a victim's browser as a `Domain=example.com;
// Path=/api/v1/auth` cookie — host-only defaults on our own write do not stop a
// sibling from setting a *different* cookie with the same name, and the random
// per-flow suffix means it won't even collide with a flow the victim started.
// Navigating the victim to the callback with the attacker's unused code then
// passes every check and signs the victim into the attacker's account
// (RFC 6749 §10.12 login CSRF). `__Host-` is the one cookie attribute set a
// sibling cannot forge: browsers reject a `__Host-` write that carries a Domain
// or a path other than `/`.
//
// Dev keeps the bare name because `__Host-` also requires Secure, which a
// `wrangler dev` instance over plain HTTP cannot satisfy — same split as the
// session cookie in lib/session.ts. There is deliberately **no** fallback to
// the old unprefixed name in production: accepting it would leave the planting
// path open, which is the whole point of the rename. The cost is that an OAuth
// flow started in the 600 seconds before a deploy fails once with "invalid
// state" and has to be retried.
const OAUTH_BIND_COOKIE_PREFIX_PROD = "__Host-garrul_oauth_b_";
const OAUTH_BIND_COOKIE_PREFIX_DEV = "garrul_oauth_b_";
const OAUTH_BIND_TTL_SECONDS = 600;

// `state` is always 48 lowercase hex chars (randomState in lib/oauth). Check
// that on the way back in, *before* the value reaches bindCookieName: the first
// 8 chars land in a Set-Cookie **name**, where a `;` or `=` would let an
// unauthenticated caller append attributes to that header (a cookie-planting
// primitive), a control character would make the runtime reject the header
// outright, and an over-long value would just be a logged 500. verifyState
// catches a wrong state, but only after it has already been interpolated.
const STATE_RE = /^[0-9a-f]{48}$/;

const bindCookieName = (env: { ENV: string }, state: string): string =>
	`${env.ENV === "dev" ? OAUTH_BIND_COOKIE_PREFIX_DEV : OAUTH_BIND_COOKIE_PREFIX_PROD}${state.slice(0, 8)}`;

const auth = new Hono<{ Bindings: Bindings }>();

const parseAdminEmails = (raw: string | undefined): Set<string> => {
	if (!raw) return new Set();
	return new Set(
		raw
			.split(",")
			.map((s) => s.trim().toLowerCase())
			.filter(Boolean),
	);
};

const parseAllowedOrigins = (raw: string | undefined): Set<string> => {
	if (!raw) return new Set();
	return new Set(
		raw
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean),
	);
};

auth.get("/:provider/start", async (c) => {
	const provider = c.req.param("provider");
	if (!isProvider(provider)) return c.json({ error: "unknown_provider" }, 404);

	const cfg = PROVIDERS[provider];
	const env = c.env as unknown as Record<string, string | undefined>;
	const clientId = env[cfg.client_id_env];
	const clientSecret = env[cfg.client_secret_env];
	if (!clientId || !clientSecret) {
		return c.json({ error: "provider_not_configured" }, 503);
	}

	// `return` is where the widget wants us to deliver focus after the
	// popup closes (its top-level origin, e.g. the blog page). It must
	// match an entry in ALLOWED_ORIGINS — that's the same allowlist the
	// cross-site API origin gate uses, so dev workflows already populate
	// it (e.g. ALLOWED_ORIGINS="http://localhost:5173"). No ENV=dev
	// bypass: a wide-open postMessage target is a real footgun even
	// locally.
	const rawReturn = c.req.query("return") ?? "";
	const allowed = parseAllowedOrigins(env.ALLOWED_ORIGINS);
	const selfOrigin = new URL(c.req.url).origin;
	let return_origin = "";
	try {
		const u = new URL(rawReturn);
		const candidate = u.origin;
		if (candidate === selfOrigin || allowed.has(candidate)) {
			return_origin = candidate;
		}
	} catch {
		// rawReturn was malformed; leave return_origin empty.
	}

	// PKCE: providers that require it (X/Twitter) get a per-flow verifier and
	// an S256 challenge in the authorize redirect. Non-PKCE providers
	// (GitHub/Google/Facebook/Discord) skip this entirely.
	const code_verifier = cfg.pkce ? genCodeVerifier() : undefined;
	const code_challenge = code_verifier
		? await computeCodeChallenge(code_verifier)
		: undefined;

	// The flow's entire state is a signed payload in a per-flow cookie — no
	// server-side write, which is what stops this unauthenticated route from
	// being an account-wide KV-quota exhaustion primitive (see issueState).
	// The cookie is also what binds the flow to THIS browser, and the binding
	// rests on the `__Host-` prefix rather than on the signature: an attacker
	// can mint a state+cookie pair from their own /start, so what has to be
	// impossible is *planting* that pair in a victim's browser. See
	// OAUTH_BIND_COOKIE_PREFIX_PROD above for why an unprefixed name left that
	// open to any sibling subdomain (RFC 6749 §10.12 login CSRF).
	const { state, token } = await issueState(c.env.JWT_SECRET, {
		provider,
		return_origin,
		...(code_verifier ? { code_verifier } : {}),
	});

	c.header(
		"Set-Cookie",
		buildShortCookie(
			bindCookieName(c.env, state),
			token,
			OAUTH_BIND_TTL_SECONDS,
			c.env,
		),
		{ append: true },
	);

	const redirect = callbackUrl(c.env, c.req.url, provider);
	const url = buildAuthorizeUrl(
		provider,
		clientId,
		redirect,
		state,
		code_challenge,
	);
	writeEvent(c.env.ANALYTICS, "oauth.start", { provider });
	c.header("cache-control", "no-store");
	return c.redirect(url, 302);
});

// Readers see plain text; the failure code stays in the postMessage payload
// and the logs. A caller with something worth saying passes its own `text`.
const statusText = (ok: boolean): string =>
	ok ? "Signed in. You can close this window." : "Sign-in failed.";

const randomNonce = (): string => {
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);
	let bin = "";
	for (const b of bytes) bin += String.fromCharCode(b);
	return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

const finishHtml = (
	return_origin: string,
	ok: boolean,
	msg = "",
	handoff: string | null = null,
	text = statusText(ok),
	nonce = "",
): string => {
	const nonceAttr = nonce ? ` nonce="${nonce}"` : "";
	// When return_origin wasn't validated against ALLOWED_ORIGINS (e.g. the
	// caller didn't pass `?return=` or passed an unrecognized origin), we
	// have no safe target to postMessage to. Previously we fell back to
	// `targetOrigin="*"` which leaks the auth-completion message to whatever
	// happens to be the opener. Render a static page instead — the popup
	// closes itself on success (a failure page stays up so the reader can
	// read why) and the parent notices that close and infers state via
	// /auth/me. That inference lives in src/widget/auth-recovery.ts; it was described
	// here for a while before it actually existed (issue #58), so keep the
	// two in step if either moves.
	if (!return_origin) {
		return `<!doctype html>
<html><head><meta charset="utf-8"><title>Garrul</title></head>
<body>
<p>${text}</p>
${ok ? `<script${nonceAttr}>setTimeout(function(){ window.close(); }, 250);</script>\n` : ""}</body></html>`;
	}
	// return_origin is a validated, allow-listed string here; JSON.stringify
	// emits it as a safe JS string literal. `handoff` is a 48-hex-char token
	// minted by issueHandoff and consumed by /session/exchange; the widget
	// uses it to materialize a session cookie in its own (embedder) CHIPS
	// partition — the popup's Set-Cookie is partitioned to comments.* and
	// can't be read by the embedder iframe.
	const payload = JSON.stringify({
		type: "garrul:auth",
		ok,
		message: msg,
		handoff,
	});
	const targetOrigin = JSON.stringify(return_origin);
	return `<!doctype html>
<html><head><meta charset="utf-8"><title>Garrul</title></head>
<body>
<p>${text}</p>
<script${nonceAttr}>
(function() {
	try {
		if (window.opener && !window.opener.closed) {
			window.opener.postMessage(${payload}, ${targetOrigin});
		}
	} catch (e) {}${ok ? "\n\tsetTimeout(function(){ window.close(); }, 250);" : ""}
})();
</script>
</body></html>`;
};

const finishResponse = (
	c: {
		header(name: string, value: string): void;
		html(html: string, status?: 200 | 503): Response | Promise<Response>;
	},
	status: 200 | 503,
	return_origin: string,
	ok: boolean,
	msg = "",
	handoff: string | null = null,
	text = statusText(ok),
): Response | Promise<Response> => {
	const nonce = randomNonce();
	c.header("cache-control", "no-store");
	c.header(
		"content-security-policy",
		`default-src 'none'; script-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'`,
	);
	return c.html(finishHtml(return_origin, ok, msg, handoff, text, nonce), status);
};

auth.get("/:provider/callback", async (c) => {
	const limited = await enforceAuthLimit(c, "auth-callback");
	if (limited) return limited;
	const provider = c.req.param("provider");
	if (!isProvider(provider)) return c.text("unknown_provider", 404);

	const code = c.req.query("code");
	const state = c.req.query("state");
	if (!code || !state) return c.text("missing code/state", 400);
	// Same generic message verifyState failures get — a malformed state is not
	// worth a distinguishable answer.
	if (!STATE_RE.test(state)) return c.text("invalid state", 400);

	// The signed payload lives in this flow's cookie. verifyState checks the
	// signature, the 10-minute age bound, the provider, and — in constant
	// time — that the payload is bound to the `state` the provider echoed
	// back. One generic error for every failure: don't tell the attacker
	// which check tripped.
	const cookieName = bindCookieName(c.env, state);
	const stateToken = parseCookie(c.req.header("cookie"), cookieName);
	const payload = stateToken
		? await verifyState(c.env.JWT_SECRET, stateToken, { provider, state })
		: null;
	if (!payload) {
		c.header("Set-Cookie", clearShortCookie(cookieName, c.env), {
			append: true,
		});
		return c.text("invalid state", 400);
	}

	// Clear this flow's cookie on every path past this point — that clear is
	// what makes the state single-use now that nothing is consumed from
	// storage. Other concurrent flows' cookies are scoped to their own state
	// suffix and remain intact.
	c.header("Set-Cookie", clearShortCookie(cookieName, c.env), {
		append: true,
	});

	const cfg = PROVIDERS[provider];
	const env = c.env as unknown as Record<string, string | undefined>;
	const clientId = env[cfg.client_id_env];
	const clientSecret = env[cfg.client_secret_env];
	if (!clientId || !clientSecret) {
		return c.text("provider_not_configured", 503);
	}

	const redirect = callbackUrl(c.env, c.req.url, provider);

	let accessToken: string;
	try {
		accessToken = await exchangeCodeForToken(
			provider,
			code,
			clientId,
			clientSecret,
			redirect,
			payload.code_verifier,
		);
	} catch (err) {
		log.error("oauth.token", {
			provider,
			error: String(err),
			...(err instanceof ProviderHttpError && { status: err.status, retry_after: err.retryAfter }),
		});
		if (err instanceof ProviderHttpError && err.status === 429) {
			writeEvent(c.env.ANALYTICS, "oauth.failed", { provider, outcome: "token_exchange_rate_limited" });
			// GitHub's 429 is the egress-address block exchangeCodeForToken
			// already retried, and its Retry-After is not worth honouring; any
			// other provider's is a real rate limit, so pass its wait along.
			const github = provider === "github";
			if (!github && err.retryAfter) c.header("Retry-After", err.retryAfter);
			const text = github
				? "Sign-in failed: GitHub refused this server's request (HTTP 429). Sign in again; a new attempt may get through."
				: "Sign-in failed: the sign-in provider is rate-limiting this server (HTTP 429). Wait a few minutes, then sign in again.";
			return finishResponse(c, 503, payload.return_origin, false, "token_exchange_rate_limited", null, text);
		}
		writeEvent(c.env.ANALYTICS, "oauth.failed", { provider, outcome: "token_exchange" });
		return finishResponse(c, 200, payload.return_origin, false, "token_exchange_failed");
	}

	let profile: Awaited<ReturnType<typeof cfg.fetch_profile>>;
	try {
		profile = await cfg.fetch_profile(accessToken);
	} catch (err) {
		log.error("oauth.profile", { provider, error: String(err) });
		writeEvent(c.env.ANALYTICS, "oauth.failed", { provider, outcome: "profile_fetch" });
		return finishResponse(c, 200, payload.return_origin, false, "profile_fetch_failed");
	}

	const adminEmails = parseAdminEmails(env.ADMIN_EMAILS);
	const user = await upsertOauthUser(
		c.env.DB,
		provider,
		profile.provider_id,
		profile.name,
		profile.email,
		profile.avatar_url,
		adminEmails,
	);

	if (user.is_banned) {
		return finishResponse(c, 200, payload.return_origin, false, "banned");
	}

	// Capture one authorization timestamp for both the popup session and the
	// cross-site handoff so a revocation landing before /session/exchange runs
	// invalidates the exchanged session too.
	const authAt = Date.now();
	// Revoke any session the browser already holds before minting a new one,
	// so re-login (a common "I might be compromised" remediation) doesn't leave
	// the previous sid live and replayable in KV for its full TTL.
	await revokeSession(c);
	await issueSession(c, user.id, authAt);
	// Same user_id is also reachable via the handoff token below. The popup
	// Set-Cookie above is what works on same-eTLD+1 embeds; the handoff is
	// what works for cross-site embeds whose CHIPS partition the popup can't
	// reach.
	const handoff = await issueHandoff(c.env.OAUTH_STATE, user.id, authAt);
	writeEvent(c.env.ANALYTICS, "oauth.complete", { provider });

	return finishResponse(c, 200, payload.return_origin, true, "", handoff);
});

auth.post("/signout", async (c) => {
	const limited = await enforceAuthLimit(c, "auth-signout");
	if (limited) return limited;
	await destroySession(c);
	c.header("cache-control", "no-store");
	return c.json({ ok: true });
});

// Exchange a one-time handoff token (minted at the tail of /callback) for a
// real session cookie. The widget calls this from its embedder context so the
// Set-Cookie lands in that context's CHIPS partition — see the handoff
// helpers in src/lib/oauth.ts for the rationale.
auth.post("/session/exchange", async (c) => {
	c.header("cache-control", "no-store");
	const limited = await enforceAuthLimit(c, "auth-exchange");
	if (limited) return limited;
	let parsed: unknown;
	try {
		parsed = await c.req.json();
	} catch {
		return c.json({ error: "err.token.bad" }, 400);
	}
	const token =
		parsed && typeof parsed === "object" && "token" in parsed
			? (parsed as { token: unknown }).token
			: undefined;
	if (typeof token !== "string" || !token) {
		return c.json({ error: "err.token.bad" }, 400);
	}
	const handoff = await consumeHandoff(c.env.OAUTH_STATE, token);
	if (!handoff) return c.json({ error: "err.token.invalid" }, 400);
	const active = await requireActiveUser(c.env.DB, handoff.user_id);
	if (!active) return c.json({ error: "err.banned" }, 403);
	if (await isUserSessionRevoked(c.env, handoff.user_id, handoff.created_at)) {
		return c.json({ error: "err.token.invalid" }, 403);
	}
	// Same reason /callback does it two functions up: without this, the sid this
	// browser already holds stays live and replayable in KV for its full 30 days,
	// so "sign out everywhere by signing in again" silently failed for every
	// widget user — which is the only path that reaches this route.
	await revokeSession(c);
	await issueSession(c, handoff.user_id, handoff.created_at);
	return c.json({ ok: true });
});

/**
 * The `user` object `GET /api/v1/auth/me` answers with — the subset of the row
 * the widget is allowed to see.
 *
 * Everything omitted is omitted on purpose: `provider_id` is the provider's
 * opaque account identifier, and `is_banned` / `erased_at` are moderation state
 * the widget has no rendering for and no business holding. Note a banned or
 * erased identity still gets a `user` here — this answers "who is this cookie",
 * not "may they act"; every write path runs the separate `requireActiveUser`
 * gate.
 *
 * Shared with `GET /api/v1/bootstrap`, which embeds the same object under `user`
 * so the widget's sign-in handling is identical on both boot paths. A second
 * spelling of this projection is how a field would silently start leaking on one
 * route and not the other.
 */
export const publicUser = (u: User): Record<string, unknown> => ({
	id: u.id,
	provider: u.provider,
	name: u.name,
	email: u.email,
	avatar_url: u.avatar_url,
	is_admin: u.is_admin,
	role: u.role,
});

auth.get("/me", async (c) => {
	const session = await readSession(c);
	if (!session) return c.json({ user: null });
	const u = await getUser(c.env.DB, session.user_id);
	// A session outliving its row: report anonymous rather than 500.
	if (!u) return c.json({ user: null });
	return c.json({ user: publicUser(u) });
});

export { auth };
