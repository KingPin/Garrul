import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	ADMIN_CSS_PATH,
	ADMIN_JS_PATH,
	ALPINE_VERSION,
} from "../src/admin-ui/alpine.bundled";
import { accessDeniedHtml, layout } from "../src/admin-ui/layout";
import { ADMIN_CSP } from "../src/admin-ui/styles";
import { renderAbout } from "../src/admin-ui/pages/about";
import { renderSavedReplyForm } from "../src/admin-ui/pages/saved-replies";
import { replyComposer } from "../src/admin-ui/components/reply-composer";
import { embed } from "../src/routes/embed";
import { ownerLogin } from "../src/routes/admin-owner";
import type { User } from "../src/db/queries";

const adminUser: User = {
	id: "u-admin",
	provider: "github",
	provider_id: "1",
	name: "Admin",
	email: "admin@example.com",
	avatar_url: null,
	is_admin: true,
	role: "admin",
	is_banned: false,
	erased_at: null,
	created_at: 1_700_000_000_000,
};

describe("self-hosted @alpinejs/csp admin assets", () => {
	it("serves hashed admin JS and CSS bundles with immutable cache headers and nosniff", async () => {
		const jsRes = await embed.request(ADMIN_JS_PATH);
		expect(jsRes.status).toBe(200);
		expect(jsRes.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
		expect(jsRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
		expect(jsRes.headers.get("x-content-type-options")).toBe("nosniff");
		const jsBody = await jsRes.text();
		expect(jsBody).toContain(`Alpine.js CSP v${ALPINE_VERSION}`);
		expect(jsBody.length).toBeGreaterThan(10_000);

		const cssRes = await embed.request(ADMIN_CSS_PATH);
		expect(cssRes.status).toBe(200);
		expect(cssRes.headers.get("content-type")).toBe("text/css; charset=utf-8");
		expect(cssRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
		expect(cssRes.headers.get("x-content-type-options")).toBe("nosniff");
		expect(await cssRes.text()).toContain("[x-cloak]");

		const headers = readFileSync(join(__dirname, "../public/_headers"), "utf8");
		expect(headers).toContain(`${ADMIN_JS_PATH}\n  Cache-Control: public, max-age=31536000, immutable`);
		expect(headers).toContain(`${ADMIN_CSS_PATH}\n  Cache-Control: public, max-age=31536000, immutable`);
	});

	it("drops unsafe-eval, unsafe-inline styles, data: images, and jsDelivr from ADMIN_CSP", async () => {
		expect(ADMIN_CSP).not.toContain("cdn.jsdelivr.net");
		expect(ADMIN_CSP).not.toContain("unsafe-eval");
		expect(ADMIN_CSP).not.toContain("unsafe-inline");
		expect(ADMIN_CSP).toContain("script-src 'self' https://static.cloudflareinsights.com");
		expect(ADMIN_CSP).toContain("style-src 'self'");
		expect(ADMIN_CSP).toContain("img-src 'self' https:");
		expect(ADMIN_CSP).toContain("base-uri 'none'");
		expect(ADMIN_CSP).toContain("form-action 'self'");

		const html = layout("Dashboard", "<p>ok</p>", adminUser, null);
		expect(html).toContain(`<link rel="stylesheet" href="${ADMIN_CSS_PATH}">`);
		expect(html).toContain(`<script src="${ADMIN_JS_PATH}" defer></script>`);
		expect(html).not.toContain("<style");

		const denied = accessDeniedHtml(401, "Sign in.");
		expect(denied).toContain(`<link rel="stylesheet" href="${ADMIN_CSS_PATH}">`);
		expect(denied).not.toContain("<style");

		const ownerRes = await ownerLogin.request("/");
		const ownerHtml = await ownerRes.text();
		expect(ownerHtml).toContain(`<link rel="stylesheet" href="${ADMIN_CSS_PATH}">`);
		expect(ownerHtml).not.toContain("<style");
	});

	it("wraps rendered release notes in x-ignore and strips unexpected attributes on read", () => {
		const html = renderAbout([
			{
				tag: "v1.0.0",
				name: "Release 1",
				url: "https://github.com/KingPin/Garrul/releases/tag/v1.0.0",
				publishedAt: "2026-12-01T00:00:00Z",
				bodyHtml: '<p x-init="alert(1)" onclick="alert(2)">Notes <code>ok</code></p><ul><li>item</li></ul>',
			},
		]);
		expect(html).toContain('<div class="md release-body" x-ignore>');
		expect(html).not.toContain("x-init");
		expect(html).not.toContain("onclick");
		expect(html).toContain("<p>Notes <code>ok</code></p><ul><li>item</li></ul>");
	});

	it("avoids x-html in preview surfaces and nests x-ignore inside x-ref", () => {
		const composer = replyComposer({ commentId: "c1", modName: "Mod" });
		expect(composer).not.toContain("x-html");
		expect(composer).toContain('<div x-ref="preview"><div x-ignore></div></div>');

		const saved = renderSavedReplyForm({ existing: null, error: null });
		expect(saved).not.toContain("x-html");
		expect(saved).toContain('<div x-ref="preview"><div x-ignore></div></div>');
	});
});
