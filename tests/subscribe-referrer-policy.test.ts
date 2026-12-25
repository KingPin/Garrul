/**
 * The emailed confirm and unsubscribe pages POST a form back to themselves.
 * Under `Referrer-Policy: no-referrer` browsers serialize that POST's Origin
 * as `null`, which the self-origin CSRF check in lib/cors.ts rejects with
 * err.origin.forbidden — so no reader could ever press the button.
 *
 * The POST tests in subscriptions-confirm.test.ts build the request by hand
 * with a correct Origin, so they cannot catch this: it is the browser that
 * produces `null`, from the header asserted here.
 */
import { describe, expect, it } from "vitest";
import worker from "../src/index";

const SELF = "https://comments.test.example";
const TOKEN = "0".repeat(64);

// Every lookup misses: these pages render "link expired" for an unknown token,
// which is enough to see the headers the global middleware sets.
const emptyD1 = {
	prepare() {
		return {
			bind() {
				return this;
			},
			async first() {
				return null;
			},
			async all() {
				return { results: [] };
			},
			async run() {
				return { success: true, meta: { changes: 0 } };
			},
		};
	},
};

const get = async (path: string): Promise<Response> =>
	await worker.fetch(
		new Request(`${SELF}${path}`),
		{
			ALLOWED_ORIGINS: "https://blog.example.com",
			IP_HASH_SECRET: "test-ip-hash-secret",
			JWT_SECRET: "test-jwt-secret",
			DB: emptyD1,
		} as unknown as Record<string, unknown>,
		{} as ExecutionContext,
	);

describe("Referrer-Policy on the emailed subscription pages", () => {
	it.each([
		`/api/v1/subscribe/confirm/${TOKEN}`,
		`/api/v1/subscribe/unsubscribe/${TOKEN}`,
	])("serves %s as same-origin with no-store and strict CSP", async (path) => {
		const res = await get(path);
		expect(res.headers.get("referrer-policy")).toBe("same-origin");
		expect(res.headers.get("cache-control")).toBe("no-store");
		const csp = res.headers.get("content-security-policy") ?? "";
		expect(csp).toContain("default-src 'none'");
		expect(csp).toContain("form-action 'self'");
		expect(csp).toContain("base-uri 'none'");
		expect(csp).toContain("frame-ancestors 'none'");
	});

	it.each([
		"/api/v1/health",
		// RFC 8058 target: a mail provider's server calls it, no form, no page.
		`/api/v1/subscribe/unsubscribe/${TOKEN}/one-click`,
	])("keeps no-referrer on %s", async (path) => {
		const res = await get(path);
		expect(res.headers.get("referrer-policy")).toBe("no-referrer");
	});
});
