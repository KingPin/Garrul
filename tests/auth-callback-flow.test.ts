/**
 * The OAuth round trip, /start → provider → /callback, against REAL SQLite.
 *
 * The provider's token and userinfo endpoints are a stubbed fetch, so no
 * network is touched. The flow's state rides only in the /start cookie; the
 * callback must turn a good exchange into a user row, a session and a
 * one-time handoff posted to the allow-listed opener, and must turn every
 * failure (token, profile, banned) into a failed page with no session.
 */
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { Hono } from "hono";
import { auth } from "../src/routes/auth";
import type { Bindings } from "../src/index";
import { adminHarness, makeKv } from "./helpers/admin-sqlite";
import { installMockCaches, uninstallMockCaches } from "./helpers/mock-caches";

const BLOG = "https://blog.example.com";

const setup = (extra: Record<string, unknown> = {}) => {
	const h = adminHarness();
	const sessions = makeKv();
	const oauthState = makeKv();
	const env = {
		DB: h.env.DB,
		SESSIONS: sessions,
		OAUTH_STATE: oauthState,
		ANALYTICS: { writeDataPoint() {} },
		JWT_SECRET: "test-jwt-secret",
		IP_HASH_SECRET: "test-ip-hash-secret",
		ENV: "dev",
		GOOGLE_CLIENT_ID: "cid",
		GOOGLE_CLIENT_SECRET: "csecret",
		ALLOWED_ORIGINS: BLOG,
		ADMIN_EMAILS: "boss@example.com",
		...extra,
	} as unknown as Bindings;
	const app = new Hono<{ Bindings: Bindings }>().route("/", auth);
	const call = (path: string, cookie = "", override: Record<string, unknown> = {}) =>
		app.request(path, { headers: cookie ? { cookie } : {} }, { ...env, ...override } as never);

	// Run /start, then the callback with the cookie /start set.
	const signIn = async (
		returnTo = BLOG,
		override: Record<string, unknown> = {},
		oldCookie = "",
	) => {
		const start = await call(`/google/start?return=${encodeURIComponent(returnTo)}`);
		expect(start.status).toBe(302);
		const state = new URL(start.headers.get("location") as string).searchParams.get("state");
		const startCookie = (start.headers.get("set-cookie") as string).split(";", 1)[0];
		const cookie = oldCookie ? `${startCookie}; ${oldCookie}` : startCookie;
		return call(`/google/callback?code=auth-code&state=${state}`, cookie, override);
	};
	const users = () =>
		h.sqlite.prepare("SELECT provider_id, name, role FROM users WHERE provider = 'google'").all();
	const sessionKeys = () => [...sessions.store.keys()].filter((k) => k.startsWith("sess:"));
	return { ...h, oauthState, sessions, signIn, users, sessionKeys };
};

// Token endpoint, then userinfo; each answer is [status, body].
const provider = (token: [number, unknown], profile: [number, unknown] = [200, {}]) => {
	const fetchMock = vi.fn(async (url: string) => {
		const [status, body] = String(url).includes("/token") ? token : profile;
		return new Response(JSON.stringify(body), { status });
	});
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
};

const PROFILE = { sub: "g-1", email: "boss@example.com", email_verified: true, name: "Boss" };

// Run the finish page's inline script against a fake window; report what it did.
const runPage = (html: string) => {
	const openStart = html.indexOf("<script");
	if (openStart === -1) return { posted: [], closes: 0 };
	const openEnd = html.indexOf(">", openStart);
	if (openEnd === -1) throw new Error("unterminated <script> open tag");
	const openTag = html.slice(openStart, openEnd + 1);
	if (!/^<script(?:\s+nonce="[^"]+")?>$/.test(openTag)) {
		throw new Error(`unexpected script open tag: ${openTag}`);
	}
	const closeStart = html.indexOf("</script>", openEnd + 1);
	if (closeStart === -1) throw new Error("missing </script> tag");
	const script = html.slice(openEnd + 1, closeStart);
	const posted: unknown[] = [];
	let closes = 0;
	const win = {
		opener: { closed: false, postMessage: (m: unknown) => posted.push(m) },
		close: () => closes++,
	};
	new Function("window", "setTimeout", script)(win, (fn: () => void) => fn());
	return { posted, closes };
};

beforeEach(() => {
	installMockCaches();
});

afterEach(() => {
	uninstallMockCaches();
	vi.unstubAllGlobals();
});

describe("GET /:provider/callback — full round trip", () => {
	it("creates the user, issues a session and posts a handoff to the opener", async () => {
		const fetchMock = provider([200, { access_token: "at" }], [200, PROFILE]);
		const { signIn, users, sessionKeys, oauthState } = setup();
		const res = await signIn();
		expect(res.headers.get("cache-control")).toBe("no-store");
		const csp = res.headers.get("content-security-policy") ?? "";
		expect(csp).toContain("default-src 'none'");
		expect(csp).toContain("base-uri 'none'");
		expect(csp).toContain("frame-ancestors 'none'");
		const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1];
		expect(nonce).toBeTruthy();
		const html = await res.text();
		expect(html).toContain(`<script nonce="${nonce}">`);

		expect(users()).toEqual([{ provider_id: "g-1", name: "Boss", role: "admin" }]);
		expect(sessionKeys()).toHaveLength(1);
		const handoff = html.match(/"handoff":"([0-9a-f]+)"/)?.[1] as string;
		expect(handoff).toMatch(/^[0-9a-f]{48}$/);
		expect([...oauthState.store.keys()].some((k) => k.includes(handoff))).toBe(true);
		expect(html).toContain(`"type":"garrul:auth","ok":true`);
		expect(html).toContain(`postMessage(`);
		expect(html).toContain(`"${BLOG}"`);
		const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
		expect(String(init.body)).toContain("code=auth-code");
	});

	const OLD_COOKIE = `garrul_sess=${"d".repeat(64)}`;

	it("fails closed when revoking the old session throws: no new session record", async () => {
		provider([200, { access_token: "at" }], [200, PROFILE]);
		const h = setup();
		h.sessions.delete = async () => {
			throw new Error("KV delete cap");
		};
		const res = await h.signIn(BLOG, {}, OLD_COOKIE);
		expect(res.status).toBeGreaterThanOrEqual(500);
		expect(h.sessionKeys()).toEqual([]);
	});

	it("never calls SESSIONS.delete when the request has no session cookie", async () => {
		provider([200, { access_token: "at" }], [200, PROFILE]);
		const h = setup();
		const del = vi.spyOn(h.sessions, "delete");
		await h.signIn();
		expect(del).not.toHaveBeenCalled();
	});

	it("renders a static page with no postMessage target for an unlisted return origin", async () => {
		provider([200, { access_token: "at" }], [200, PROFILE]);
		const html = await (await setup().signIn("https://evil.example.com")).text();
		expect(html).toContain("Signed in.");
		expect(html).not.toContain("postMessage");
	});

	it.each([
		["token_exchange_failed", [500, {}], [200, PROFILE]],
		["token_exchange_failed", [200, { error: "invalid_grant" }], [200, PROFILE]],
		["profile_fetch_failed", [200, { access_token: "at" }], [401, {}]],
	] as const)("fails with %s and writes nothing", async (message, token, profile) => {
		provider(token as [number, unknown], profile as [number, unknown]);
		const { signIn, users, sessionKeys } = setup();
		const res = await signIn();
		expect(res.headers.get("cache-control")).toBe("no-store");
		const csp = res.headers.get("content-security-policy") ?? "";
		expect(csp).toContain("default-src 'none'");
		expect(csp).toContain("base-uri 'none'");
		expect(csp).toContain("frame-ancestors 'none'");
		const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1];
		expect(nonce).toBeTruthy();
		const html = await res.text();
		expect(html).toContain(`<script nonce="${nonce}">`);
		expect(html).toContain(`"ok":false,"message":"${message}"`);
		expect(html).toContain("<p>Sign-in failed.</p>");
		expect(users()).toEqual([]);
		expect(sessionKeys()).toEqual([]);
	});

	it("refuses a banned account without issuing a session", async () => {
		provider([200, { access_token: "at" }], [200, PROFILE]);
		const h = setup();
		h.sqlite
			.prepare(
				`INSERT INTO users (id, provider, provider_id, name, is_banned, role, created_at)
				 VALUES ('01HBANNED00000000000000000', 'google', 'g-1', 'Boss', 1, 'user', 1)`,
			)
			.run();
		const html = await (await h.signIn()).text();
		expect(html).toContain(`"message":"banned"`);
		expect(html).toContain("<p>Sign-in failed.</p>");
		expect(h.sessionKeys()).toEqual([]);
	});

	// A failed sign-in has to stay on screen: the widget drops the message on
	// !ok, so the popup is the only place the reader can see why.
	it.each([
		["posting", BLOG],
		["static", "https://evil.example.com"],
	])("%s page closes the popup on success only", async (_, returnTo) => {
		provider([200, { access_token: "at" }], [200, PROFILE]);
		expect(runPage(await (await setup().signIn(returnTo)).text()).closes).toBe(1);
		provider([500, {}]);
		const failed = runPage(await (await setup().signIn(returnTo)).text());
		expect(failed.closes).toBe(0);
		expect(failed.posted).toHaveLength(returnTo === BLOG ? 1 : 0);
	});

	it("passes another provider's 429 Retry-After through and asks the reader to wait", async () => {
		const fetchMock = vi.fn(
			async () => new Response("slow down", { status: 429, headers: { "retry-after": "30" } }),
		);
		vi.stubGlobal("fetch", fetchMock);
		const res = await setup().signIn();
		expect(res.status).toBe(503);
		expect(res.headers.get("retry-after")).toBe("30");
		const html = await res.text();
		expect(html).toContain(`"message":"token_exchange_rate_limited"`);
		expect(html).toContain("Wait a few minutes");
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("answers 503 when the provider loses its credentials mid-flow", async () => {
		const fetchMock = provider([200, { access_token: "at" }]);
		const res = await setup().signIn(BLOG, { GOOGLE_CLIENT_SECRET: "" });
		expect(res.status).toBe(503);
		expect(fetchMock).not.toHaveBeenCalled();
	});
});
