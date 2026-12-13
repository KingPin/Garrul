/**
 * Session-id cookies backed by KV.
 *
 * - 32 bytes of randomness, hex-encoded → 64-char session_id
 * - Cookie attributes: HttpOnly; Secure; SameSite=None; Partitioned
 *   (Partitioned = CHIPS, scopes the cookie per top-level site so
 *    Safari ITP / Chrome 3PC-deprecation don't evict it)
 * - Dev fallback (ENV=dev): SameSite=Lax + no Secure, so plain HTTP
 *   wrangler dev works without HTTPS
 * - 30-day TTL in KV and cookie; both slid forward once less than half is
 *   left, so a user who returns at least every 15 days stays signed in
 *
 * The cookie value IS the session id. The KV value is the user_id +
 * expiry. To revoke a session, delete the KV entry; the cookie becomes
 * inert immediately. Signout goes through destroySession, which does
 * exactly that before expiring the cookie — clearing the cookie alone
 * would leave the server-side record replayable for its full TTL.
 */
import type { MiddlewareHandler } from "hono";
import { log } from "./log";

// Structural shape of the bits of a Hono context this module uses. Defining
// it structurally (instead of `Context<{Bindings:Env}>`) keeps callers free
// to add Variables / sub-paths without TS invariance fights.
type SessionCtx = {
	env: Env;
	req: { header(name: string): string | undefined };
	header(name: string, value: string, options?: { append?: boolean }): void;
};

/**
 * The session cookie carries the `__Host-` prefix in production.
 *
 * The prefix makes the *browser* enforce what we already send — Secure, Path=/,
 * no Domain — and, critically, refuse the cookie from any host but the exact
 * one that set it. Without it, script on a compromised sibling subdomain can
 * set `garrul_sess` with `Domain=yourdomain.com`; the browser then sends two
 * cookies of that name and `parseCookie` returns whichever arrives first, so an
 * attacker can fixate a session id of their choosing. That's not hypothetical
 * here: the documented deployment is `comments.<yourdomain>`, sharing eTLD+1
 * with everything else the operator runs.
 *
 * `__Host-` requires Secure, which a `wrangler dev` instance over plain HTTP
 * can't set — hence the env-dependent name rather than an unconditional one.
 *
 * Renaming the cookie invalidates the one every signed-in user currently holds,
 * so deploying this signs everybody out once. The old KV records stay until
 * their TTL runs out; nothing reads them, and LEGACY_COOKIE_NAME is expired
 * alongside every cookie write below so the dead cookie doesn't linger for a
 * month in the browsers of upgraded installs.
 */
const COOKIE_NAME_PROD = "__Host-garrul_sess";
const LEGACY_COOKIE_NAME = "garrul_sess";
const cookieName = (env: Pick<Env, "ENV">): string =>
	env.ENV === "dev" ? LEGACY_COOKIE_NAME : COOKIE_NAME_PROD;
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
// Slide the TTL only once less than this much lifetime is left, not on every
// read: KV writes are capped at 1000/day *account-wide*. A once-a-day slide
// cost one write per signed-in reader per day, so ~1000 daily readers alone
// hit the cap. Half the TTL is ≤ 2 writes per reader per month, and anyone
// who returns at least every 15 days stays signed in. The rarer the refresh,
// the smaller the window in which a concurrent refresh could resurrect a
// session that signout just deleted.
const SESSION_REFRESH_BELOW_SECONDS = SESSION_TTL_SECONDS / 2;
// Session ids are exactly 64 lowercase hex chars (32 random bytes). Reject
// anything else before it reaches a KV op — an oversized cookie would blow the
// 512-byte KV key limit and throw, turning every request (and signout) into a
// 500 the user can't recover from.
const SESSION_ID_RE = /^[0-9a-f]{64}$/;
const sessionKey = (sid: string): string => `sess:${sid}`;

/**
 * Per-user session revocation epoch: every session issued at or before this
 * timestamp is dead.
 *
 * The only session key is `sess:<sid>`, so there is no reverse index a ban
 * could walk to delete a user's sessions — and because readSession *slides*
 * the 30-day TTL, an active banned user's cookie would otherwise never expire.
 * A ban stamps this key instead and readSession compares it against the
 * session's `issued_at`. That costs one extra KV **read** per authenticated
 * request, deliberately spending the abundant quota (reads) rather than the
 * scarce one — KV writes are capped at 1000/day *account-wide*, which is the
 * outage primitive this project has already been burned by.
 *
 * The stamp is not cleared on unban: it stays a cutoff so cookies minted before
 * the ban can never come back to life. A subsequent fresh login gets a newer
 * `issued_at` and is unaffected.
 */
const revocationKey = (userId: string): string => `sessrev:${userId}`;

type SessionRecord = {
	user_id: string;
	// Set once at issue and never moved. `expires_at` can't stand in for it:
	// the sliding TTL pushes that forward, which would let a session outrun a
	// revocation stamp simply by staying active.
	issued_at: number;
	expires_at: number;
};

type Env = {
	SESSIONS: KVNamespace;
	ENV: string;
};

const newSessionId = (): string => {
	const bytes = new Uint8Array(32);
	crypto.getRandomValues(bytes);
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
};

export const parseCookie = (
	header: string | undefined,
	name: string,
): string | null => {
	if (!header) return null;
	for (const part of header.split(";")) {
		const eq = part.indexOf("=");
		if (eq < 0) continue;
		if (part.slice(0, eq).trim() === name) {
			const raw = part.slice(eq + 1).trim();
			// An empty value can't be a real session; keep scanning so a later
			// same-name cookie (e.g. one tossed in at a broader scope) can't
			// shadow the valid one and make us skip revocation.
			if (!raw) continue;
			// Malformed percent-encoding (e.g. `%E0%A4%A`) makes
			// decodeURIComponent throw; treat it as a non-match and keep
			// scanning rather than letting a garbage cookie 500 the request.
			try {
				return decodeURIComponent(raw);
			} catch {
			}
		}
	}
	return null;
};

const buildSetCookie = (
	value: string,
	maxAgeSeconds: number,
	env: Env,
	name = cookieName(env),
): string => {
	const parts = [
		`${name}=${value}`,
		"Path=/",
		`Max-Age=${maxAgeSeconds}`,
		"HttpOnly",
	];
	if (env.ENV === "dev") {
		parts.push("SameSite=Lax");
	} else {
		parts.push("SameSite=None", "Secure", "Partitioned");
	}
	return parts.join("; ");
};

/**
 * Expire the pre-`__Host-` cookie. Emitted alongside every session-cookie write
 * in production so an upgraded install doesn't leave an inert `garrul_sess`
 * sitting in the browser for the rest of its 30-day Max-Age. Attributes have to
 * match the original write for the removal to apply to a Partitioned cookie.
 * Droppable a release or two after the rename has shipped.
 */
const clearLegacyCookie = (c: SessionCtx): void => {
	if (c.env.ENV === "dev") return;
	c.header("Set-Cookie", buildSetCookie("", 0, c.env, LEGACY_COOKIE_NAME), {
		append: true,
	});
};

/**
 * Short-lived auxiliary cookie used by the OAuth state-binding double-
 * submit check. The name is per-flow — `garrul_oauth_b_<state[0:8]>`, see
 * OAUTH_BIND_COOKIE_PREFIX in routes/auth.ts — not a single fixed cookie,
 * so two tabs mid-login don't clobber each other's state. Scoped tightly
 * to /api/v1/auth so it
 * is sent only on the start → callback round-trip, and uses SameSite=Lax
 * because the callback is a top-level same-site GET from the provider
 * (SameSite=Strict would not deliver after the cross-site redirect).
 */
export const buildShortCookie = (
	name: string,
	value: string,
	maxAgeSeconds: number,
	env: { ENV: string },
	path = "/api/v1/auth",
): string => {
	// A `__Host-` name is only honored by the browser when the write carries
	// Secure, `Path=/`, and no Domain — otherwise the whole Set-Cookie is
	// dropped, silently, and the flow it protects starts failing instead of the
	// prefix protecting anything. So the prefix decides those attributes here
	// rather than trusting each caller to pass a matching path: the invariant
	// lives with the name, and a caller that asks for a narrower path on a
	// `__Host-` cookie gets `/` regardless. Losing the /api/v1/auth scoping is
	// the price of the prefix, and it is worth paying — the cookie is HttpOnly
	// and lives 600 seconds, while an unprefixed name is plantable by any
	// sibling subdomain (see OAUTH_BIND_COOKIE_PREFIX_PROD in routes/auth.ts).
	const hostPrefixed = name.startsWith("__Host-");
	const parts = [
		`${name}=${value}`,
		`Path=${hostPrefixed ? "/" : path}`,
		`Max-Age=${maxAgeSeconds}`,
		"HttpOnly",
		"SameSite=Lax",
	];
	if (hostPrefixed || env.ENV !== "dev") {
		parts.push("Secure");
	}
	return parts.join("; ");
};

export const clearShortCookie = (
	name: string,
	env: { ENV: string },
	path = "/api/v1/auth",
): string => buildShortCookie(name, "", 0, env, path);

const mintSession = async (
	c: SessionCtx,
	userId: string,
	issuedAt: number,
): Promise<string> => {
	sessionReads.delete(c);
	const sid = newSessionId();
	const record: SessionRecord = {
		user_id: userId,
		issued_at: issuedAt,
		expires_at: issuedAt + SESSION_TTL_SECONDS * 1000,
	};
	await c.env.SESSIONS.put(sessionKey(sid), JSON.stringify(record), {
		expirationTtl: SESSION_TTL_SECONDS,
	});
	c.header("Set-Cookie", buildSetCookie(sid, SESSION_TTL_SECONDS, c.env), {
		append: true,
	});
	clearLegacyCookie(c);
	return sid;
};

export const issueSession = (
	c: SessionCtx,
	userId: string,
	issuedAt = Date.now(),
): Promise<string> => mintSession(c, userId, issuedAt);

/**
 * Fail-closed check against `sessrev:<userId>`: true when the user has a
 * revocation epoch at or after `issuedAt`, or an unparseable stamp.
 */
export const isUserSessionRevoked = async (
	env: Pick<Env, "SESSIONS">,
	userId: string,
	issuedAt: number,
): Promise<boolean> => {
	const revoked = await env.SESSIONS.get(revocationKey(userId));
	if (revoked === null) return false;
	const epoch = Number(revoked);
	// An unparseable stamp is treated as revoking everything: it can only come
	// from our own write, and failing closed on a ban is the safe direction.
	return !Number.isFinite(epoch) || issuedAt <= epoch;
};

/**
 * Delete the KV record for the session named by the request cookie, if any,
 * without touching the cookie itself. Used both by signout (which then expires
 * the cookie) and by re-login (which is about to overwrite it) so a fresh
 * session never orphans a still-replayable record.
 */
export const revokeSession = async (c: SessionCtx): Promise<void> => {
	sessionReads.delete(c);
	const sid = parseCookie(c.req.header("cookie"), cookieName(c.env));
	if (sid && SESSION_ID_RE.test(sid)) {
		await c.env.SESSIONS.delete(sessionKey(sid));
	}
};

/**
 * Kill every session this user currently holds, without needing to enumerate
 * them. Called when a user is banned — see `revocationKey`.
 */
export const revokeUserSessions = async (
	env: Pick<Env, "SESSIONS">,
	userId: string,
): Promise<void> => {
	await env.SESSIONS.put(revocationKey(userId), String(Date.now()), {
		// No session can outlive the TTL, so neither does the stamp.
		expirationTtl: SESSION_TTL_SECONDS,
	});
};

/**
 * "Sign out everywhere else": stamp the revocation epoch, then hand the
 * calling browser a replacement session that survives it. The stamp kills
 * every session issued at or before it — the caller's included — so the
 * replacement's `issued_at` is forced strictly past the epoch rather than
 * read from the clock: Workers freeze Date.now() during synchronous work, so
 * a plain mint can land in the same millisecond as the stamp and die with
 * the rest. Stamp first, mint second — if the mint fails the caller is
 * merely signed out too, never left with a revoke that silently didn't land.
 */
export const revokeOtherSessions = async (
	c: SessionCtx,
	userId: string,
): Promise<void> => {
	const epoch = Date.now();
	await c.env.SESSIONS.put(revocationKey(userId), String(epoch), {
		// No session can outlive the TTL, so neither does the stamp.
		expirationTtl: SESSION_TTL_SECONDS,
	});
	// Delete the caller's old record outright rather than leaving it for the
	// epoch check to reap on its next read — same no-orphan rule as re-login.
	await revokeSession(c);
	await mintSession(c, userId, Math.max(Date.now(), epoch + 1));
};

export const destroySession = async (c: SessionCtx): Promise<void> => {
	await revokeSession(c);
	c.header("Set-Cookie", buildSetCookie("", 0, c.env), { append: true });
	clearLegacyCookie(c);
};

type SessionRead = { sid: string; user_id: string } | null;

// The middleware reads the session and most handlers read it again, and each
// read is two KV gets plus a possible slide write. Memoize per request, keyed
// on the context object so the entry dies with it. mintSession and
// revokeSession drop the entry so a re-read after either sees what a fresh
// read would.
const sessionReads = new WeakMap<SessionCtx, Promise<SessionRead>>();

// The Set-Cookie a slide issued, per request, for sessionMiddleware to
// re-attach after the handler (see there).
const slidCookies = new WeakMap<SessionCtx, string>();

export const readSession = (c: SessionCtx): Promise<SessionRead> => {
	let read = sessionReads.get(c);
	if (!read) {
		read = loadSession(c);
		sessionReads.set(c, read);
	}
	return read;
};

const loadSession = async (c: SessionCtx): Promise<SessionRead> => {
	// Deliberately only the current name: accepting LEGACY_COOKIE_NAME as a
	// fallback would keep the sibling-subdomain fixation path open, which is the
	// whole reason for the prefix.
	const sid = parseCookie(c.req.header("cookie"), cookieName(c.env));
	if (!sid || !SESSION_ID_RE.test(sid)) return null;
	const raw = await c.env.SESSIONS.get(sessionKey(sid));
	if (!raw) return null;
	let record: SessionRecord;
	try {
		record = JSON.parse(raw) as SessionRecord;
	} catch {
		// Best-effort: the record is already proven invalid, and this runs
		// before any route rate limit, so a KV delete-cap failure must not turn
		// a *read* into a 500. revokeSession's delete is deliberately not
		// wrapped: there the delete is the whole point.
		await c.env.SESSIONS.delete(sessionKey(sid)).catch(() => {});
		return null;
	}
	const now = Date.now();
	if (record.expires_at < now) {
		await c.env.SESSIONS.delete(sessionKey(sid)).catch(() => {}); // best-effort, see above
		return null;
	}
	// Revocation, checked before the TTL slide below so a dead session is never
	// refreshed on its way out.
	// A record written before `issued_at` existed reads as 0, so any
	// revocation kills it.
	if (await isUserSessionRevoked(c.env, record.user_id, record.issued_at ?? 0)) {
		await c.env.SESSIONS.delete(sessionKey(sid)).catch(() => {}); // best-effort, see above
		return null;
	}
	// Sliding TTL, but only re-write once the remaining lifetime drops below
	// the refresh threshold — avoids a KV write on every authenticated request.
	// The cookie is re-sent too: it carries its own Max-Age from login, so
	// sliding KV alone still lets the browser drop it at day 30.
	if ((record.expires_at - now) / 1000 < SESSION_REFRESH_BELOW_SECONDS) {
		const nextExpiresAt = now + SESSION_TTL_SECONDS * 1000;
		try {
			await c.env.SESSIONS.put(
				sessionKey(sid),
				JSON.stringify({ ...record, expires_at: nextExpiresAt }),
				{ expirationTtl: SESSION_TTL_SECONDS },
			);
			record.expires_at = nextExpiresAt;
			const cookie = buildSetCookie(sid, SESSION_TTL_SECONDS, c.env);
			c.header("Set-Cookie", cookie, { append: true });
			slidCookies.set(c, cookie);
		} catch (err) {
			// Best-effort: KV daily write exhaustion must not 500 read-side session
			// validation. Skip the Set-Cookie slide so KV and browser expiry stay
			// aligned, while keeping explicit issuance and revocation loud.
			log.warn("session.slide_failed", { error: String(err) });
		}
	}
	return { sid, user_id: record.user_id };
};

export const sessionMiddleware = (): MiddlewareHandler<{ Bindings: Env }> => {
	return async (c, next) => {
		const session = await readSession(c);
		// Hono's context allows arbitrary keys via set/get; readers should
		// pull `userId` (string|null) instead of touching cookies directly.
		c.set("userId" as never, session?.user_id ?? null);
		c.set("sessionId" as never, session?.sid ?? null);
		await next();
		// A slide's Set-Cookie is set before the handler runs, and a handler that
		// returns a raw Response (a cached tree page, /counts) replaces the
		// headers it was set on. Without the cookie the browser keeps its old
		// Max-Age and drops the session at day 30 however far KV was slid.
		// The response carries a session id, so no shared cache may keep it,
		// whatever the handler asked for.
		const cookie = slidCookies.get(c);
		if (!cookie) return;
		if (!c.res.headers.getSetCookie().includes(cookie)) {
			c.header("Set-Cookie", cookie, { append: true });
		}
		c.header("Cache-Control", "private, no-store");
	};
};
