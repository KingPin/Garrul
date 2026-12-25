/**
 * Tests for GET /embed/:slug — the iframe-variant comment page.
 *
 * Two things here are security-relevant and were previously unguarded: which
 * origins may frame the page (frame-ancestors, absent before, and it does not
 * fall back to default-src), and which origin receives its postMessage height
 * reports (`parent_origin`, previously accepted from anyone).
 */
import { describe, it, expect } from "vitest";
import worker from "../src/index";

type Env = Partial<{
	TURNSTILE_SITE_KEY: string;
	ALLOWED_ORIGINS: string;
	ENV: string;
	IP_HASH_SECRET: string;
	JWT_SECRET: string;
}>;

const SELF = "https://comments.test.example";

// src/lib/require-config.ts refuses to serve *any* route without these, so a
// harness that drives the real app has to supply them.
const REQUIRED_SECRETS = {
	IP_HASH_SECRET: "test-ip-hash-secret",
	JWT_SECRET: "test-jwt-secret",
} as const;

const fetchPage = async (path: string, env: Env = {}): Promise<Response> => {
	const merged: Env = {
		ALLOWED_ORIGINS: "https://blog.example.com",
		...REQUIRED_SECRETS,
		...env,
	};
	return worker.fetch(
		new Request(`${SELF}${path}`),
		merged as unknown as Record<string, unknown>,
		{} as ExecutionContext,
	);
};

const directive = (res: Response, name: string): string | undefined =>
	(res.headers.get("content-security-policy") ?? "")
		.split(";")
		.map((d) => d.trim())
		.find((d) => d.startsWith(name));

describe("GET /embed/:slug", () => {
	it("renders the widget mount with the slug", async () => {
		const res = await fetchPage("/embed/hello");
		expect(res.status).toBe(200);
		const body = await res.text();
		expect(body).toContain('data-slug="hello"');
		expect(body).toContain("/embed.js");
	});

	// Comment-body links keep their own target="_blank"; this only decides where
	// the widget's own links (the timestamp permalink) navigate: the top window.
	it("targets links at the top window", async () => {
		const body = await (await fetchPage("/embed/hello")).text();
		expect(body).toContain('<base target="_top">');
	});

	it("reports the permalink scroll via external resize.js", async () => {
		const res = await fetchPage("/embed/hello?parent_origin=https://blog.example.com", {
			ALLOWED_ORIGINS: "https://blog.example.com",
		});
		const body = await res.text();
		expect(body).toContain('/embed/resize.js');
		expect(body).toContain('data-parent-origin="https://blog.example.com"');
		expect(body.indexOf("/embed/resize.js")).toBeLessThan(body.indexOf("/embed.js"));
		expect(directive(res, "script-src")).not.toContain("'unsafe-inline'");
		expect(directive(res, "base-uri")).toBe("base-uri 'none'");

		const jsRes = await fetchPage("/embed/resize.js");
		expect(jsRes.status).toBe(200);
		expect(jsRes.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
		expect(jsRes.headers.get("x-content-type-options")).toBe("nosniff");
		const jsBody = await jsRes.text();
		expect(jsBody).toContain("garrul:scroll");
		expect(jsBody).not.toContain('"*"');
	});

	it("rejects an over-long slug", async () => {
		const res = await fetchPage(`/embed/${"x".repeat(201)}`);
		expect(res.status).toBe(400);
	});

	describe("parent_origin allowlist", () => {
		it("honors an allowlisted origin", async () => {
			const res = await fetchPage(
				"/embed/hello?parent_origin=https%3A%2F%2Fblog.example.com",
			);
			expect(await res.text()).toContain('data-parent-origin="https://blog.example.com"');
		});

		it("drops an origin that isn't allowlisted", async () => {
			// Before this, any site could frame the page with its own origin and
			// receive the height stream; the same unvalidated value is what made
			// the sibling Turnstile frame a token-harvesting primitive.
			const res = await fetchPage(
				"/embed/hello?parent_origin=https%3A%2F%2Fevil.example",
			);
			const body = await res.text();
			expect(body).not.toContain("evil.example");
			expect(body).not.toContain("data-parent-origin=");
		});

		it("drops a value that isn't a bare origin", async () => {
			const res = await fetchPage(
				"/embed/hello?parent_origin=https%3A%2F%2Fblog.example.com%2Fpath",
			);
			expect(await res.text()).not.toContain("data-parent-origin=");
		});

		it("accepts the Worker's own origin", async () => {
			const res = await fetchPage(
				`/embed/hello?parent_origin=${encodeURIComponent(SELF)}`,
			);
			expect(await res.text()).toContain(`data-parent-origin="${SELF}"`);
		});

		it("does not fall back to document.referrer", async () => {
			const res = await fetchPage("/embed/hello");
			expect(await res.text()).not.toContain("document.referrer");
		});

		it("never posts to a wildcard target", async () => {
			const body = await fetchPage("/embed/hello").then((r) => r.text());
			expect(body).not.toContain('postMessage(msg, "*")');
			expect(body).not.toContain(', "*")');
		});
	});

	describe("frame-ancestors", () => {
		it("pins framing to ALLOWED_ORIGINS plus its own origin", async () => {
			const res = await fetchPage("/embed/hello");
			const fa = directive(res, "frame-ancestors");
			expect(fa).toBeDefined();
			expect(fa).toContain("https://blog.example.com");
			expect(fa).toContain(SELF);
		});

		it("does not name an unlisted origin", async () => {
			const res = await fetchPage("/embed/hello", {
				ALLOWED_ORIGINS: "https://only.example",
			});
			const fa = directive(res, "frame-ancestors") ?? "";
			expect(fa).toContain("https://only.example");
			expect(fa).not.toContain("blog.example.com");
		});

		it("relaxes to * under ENV=dev, matching the CORS gate", async () => {
			// A local instance normally has no ALLOWED_ORIGINS at all, and
			// lib/cors.ts waives the origin check under the same flag. Requested
			// over localhost because index.ts refuses to serve ENV=dev on any
			// other host.
			const res = await worker.fetch(
				new Request("http://localhost:8787/embed/hello"),
				{
					ENV: "dev",
					ALLOWED_ORIGINS: "",
					...REQUIRED_SECRETS,
				} as unknown as Record<string, unknown>,
				{} as ExecutionContext,
			);
			expect(res.status).toBe(200);
			expect(directive(res, "frame-ancestors")).toBe("frame-ancestors *");
		});
	});

	describe("frame-src", () => {
		it("names 'self', which is what hosts the Turnstile gate", async () => {
			// Regression guard. The widget frames `/embed/turnstile-frame`,
			// not challenges.cloudflare.com directly, so a frame-src naming only
			// Turnstile blocks the gate here — and an anonymous post needs a token
			// whether or not the operator configured Turnstile, so the whole
			// anonymous path on this route 400s with nothing explaining why.
			const res = await fetchPage("/embed/hello");
			const fs = directive(res, "frame-src") ?? "";
			expect(fs).toContain("'self'");
			expect(fs).toContain("https://challenges.cloudflare.com");
		});

		it("ignores an unlisted or allowlisted ?api= override in CSP", async () => {
			for (const origin of ["https://evil.example", "https://blog.example.com"]) {
				const res = await fetchPage(`/embed/hello?api=${encodeURIComponent(origin)}`);
				for (const name of ["script-src", "connect-src", "frame-src"]) {
					const d = directive(res, name) ?? "";
					expect(d).not.toContain(origin);
					expect(d).toContain("'self'");
				}
			}
		});
	});

	describe("?lang=", () => {
		it("lands on both <html lang> and data-lang", async () => {
			// Two consumers, not one: <html lang> is what assistive tech and the
			// browser's own UI read, data-lang is what the widget negotiates with.
			const res = await fetchPage("/embed/hello?lang=de");
			const body = await res.text();
			expect(body).toContain('<html lang="de">');
			expect(body).toContain('data-lang="de"');
		});

		it("defaults <html lang> to en when absent and omits empty data-lang", async () => {
			const body = await fetchPage("/embed/hello").then((r) => r.text());
			expect(body).toContain('<html lang="en">');
			expect(body).not.toContain("data-lang=");
		});

		it("narrows a regional tag to the locale that will render", async () => {
			const body = await fetchPage("/embed/hello?lang=de-AT").then((r) =>
				r.text(),
			);
			expect(body).toContain('<html lang="de">');
			// The raw request still goes to the widget — the server matches it
			// again, and a future de-AT registry entry should reach it intact.
			expect(body).toContain('data-lang="de-AT"');
		});

		it("claims English in <html lang> for a tag that has no strings", async () => {
			// Otherwise ?lang=xx tells a screen reader to switch voice for a frame
			// that came back in English.
			const body = await fetchPage("/embed/hello?lang=xx").then((r) => r.text());
			expect(body).toContain('<html lang="en">');
			expect(body).toContain('data-lang="xx"');
		});

		it("cannot break out of either attribute", async () => {
			// <html lang> can only be a registry key now, so the payload can only
			// reach data-lang — where the route's job is keeping it in its quotes.
			const res = await fetchPage(
				`/embed/hello?lang=${encodeURIComponent('"><script>alert(1)</script>')}`,
			);
			const body = await res.text();
			expect(body).not.toContain("<script>alert(1)</script>");
			expect(body).toContain('<html lang="en">');
			expect(body).toContain("&quot;&gt;&lt;script&gt;");
		});
	});

	describe("?preset=", () => {
		it("forwards a known preset to data-preset", async () => {
			const res = await fetchPage("/embed/hello?preset=soft");
			expect(await res.text()).toContain('data-preset="soft"');
		});

		it("emits no attribute at all for an unknown preset", async () => {
			// Closed vocabulary, not an escape: an attribute no CSS rule matches
			// is dead weight in a cached page, and the default palette is the
			// right answer for a typo.
			const res = await fetchPage("/embed/hello?preset=neon");
			const body = await res.text();
			expect(body).not.toContain("data-preset");
			expect(body).not.toContain("neon");
		});

		it("cannot break out of the attribute", async () => {
			const res = await fetchPage(
				`/embed/hello?preset=${encodeURIComponent('soft" onload="alert(1)')}`,
			);
			const body = await res.text();
			expect(body).not.toContain("onload");
			expect(body).not.toContain("data-preset");
		});
	});

	describe("?published=", () => {
		it("forwards the value to data-published", async () => {
			const res = await fetchPage(
				`/embed/hello?published=${encodeURIComponent("2026-09-11T12:00:00Z")}`,
			);
			expect(await res.text()).toContain('data-published="2026-09-11T12:00:00Z"');
		});

		it("emits no attribute when the param is absent", async () => {
			// The widget reads `ds.published ?? null`, so an empty attribute would
			// send post_published: "" instead of omitting the field.
			const res = await fetchPage("/embed/hello");
			expect(await res.text()).not.toContain("data-published");
		});

		it("cannot break out of the attribute", async () => {
			const res = await fetchPage(
				`/embed/hello?published=${encodeURIComponent('x" onload="alert(1)')}`,
			);
			const body = await res.text();
			expect(body).not.toContain('" onload="');
			expect(body).toContain("data-published=\"x&quot; onload=&quot;alert(1)\"");
		});
	});

	describe("?mode=", () => {
		it("maps mode=reactions onto data-mode", async () => {
			const body = await fetchPage("/embed/hello?mode=reactions").then((r) => r.text());
			expect(body).toContain('data-mode="reactions"');
		});

		it("emits no attribute when absent or unknown", async () => {
			// Closed vocabulary: the widget treats any other value as the thread,
			// so forwarding it would only put dead bytes in a cached page.
			for (const q of ["", "?mode=thread", "?mode=REACTIONS"]) {
				const body = await fetchPage(`/embed/hello${q}`).then((r) => r.text());
				expect(body).not.toContain("data-mode");
			}
		});

		it("cannot break out of the attribute", async () => {
			const body = await fetchPage(
				`/embed/hello?mode=${encodeURIComponent('reactions" onload="alert(1)')}`,
			).then((r) => r.text());
			expect(body).not.toContain("onload");
			expect(body).not.toContain("data-mode");
		});
	});

	it("ignores ?api= overrides (even allowlisted ones) while preserving parent_origin height messages", async () => {
		for (const path of [
			"/embed/hello?api=https%3A%2F%2Fevil.example",
			"/embed/hello?api=https%3A%2F%2Fblog.example.com&parent_origin=https%3A%2F%2Fblog.example.com",
			"/embed/?slug=hello&api=https%3A%2F%2Fblog.example.com&parent_origin=https%3A%2F%2Fblog.example.com",
		]) {
			const res = await fetchPage(path);
			const body = await res.text();
			expect(body).not.toContain("evil.example");
			expect(body).toContain(`data-api="${SELF}"`);
			expect(body).toContain(`<script src="${SELF}/embed.js"></script>`);
			if (path.includes("parent_origin=")) {
				expect(body).toContain('data-parent-origin="https://blog.example.com"');
				expect(body).toContain("/embed/resize.js");
			}
		}
	});
});

describe("GET /embed/?slug= (the static shell's URL, served by the Worker as fallback)", () => {
	it("targets links at the top window", async () => {
		const body = await (await fetchPage("/embed/?slug=hello")).text();
		expect(body).toContain('<base target="_top">');
	});

	it("renders the same page as /embed/<slug>", async () => {
		const q = "theme=dark&preset=soft&lang=de-AT&parent_origin=https%3A%2F%2Fblog.example.com";
		const viaPath = await fetchPage(`/embed/my-post?${q}`);
		const viaQuery = await fetchPage(`/embed/?slug=my-post&${q}`);
		expect(viaQuery.status).toBe(200);
		expect(await viaQuery.text()).toBe(await viaPath.text());
		expect(viaQuery.headers.get("content-security-policy")).toBe(
			viaPath.headers.get("content-security-policy"),
		);
	});

	it("400s without a slug", async () => {
		expect((await fetchPage("/embed/")).status).toBe(400);
	});
});

describe("GET /embed (no slash)", () => {
	it("redirects to /embed/ with the query, like Static Assets", async () => {
		const res = await fetchPage("/embed?slug=my-post&theme=dark");
		expect(res.status).toBe(307);
		expect(res.headers.get("location")).toBe("/embed/?slug=my-post&theme=dark");
	});

	it("serves /embed/ framable: frame-ancestors, no X-Frame-Options", async () => {
		const res = await fetchPage("/embed/?slug=my-post");
		expect(res.status).toBe(200);
		expect(res.headers.get("x-frame-options")).toBeNull();
		expect(directive(res, "frame-ancestors")).toBeDefined();
	});

	it("measures document.body.scrollHeight for shrink-back and omits dead MutationObserver (#8)", async () => {
		const body = await (await fetchPage("/embed/resize.js")).text();
		expect(body).toContain("document.body.scrollHeight");
		expect(body).not.toContain("documentElement.scrollHeight");
		expect(body).toContain("new ResizeObserver(post)");
		expect(body).not.toContain("MutationObserver");
	});
});
