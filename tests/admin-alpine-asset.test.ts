import { describe, expect, it } from "vitest";
import { ALPINE_ASSET_PATH, ALPINE_VERSION } from "../src/admin-ui/alpine.bundled";
import { layout } from "../src/admin-ui/layout";
import { ADMIN_CSP } from "../src/admin-ui/styles";
import { renderAbout } from "../src/admin-ui/pages/about";
import { renderSavedReplyForm } from "../src/admin-ui/pages/saved-replies";
import { replyComposer } from "../src/admin-ui/components/reply-composer";
import { embed } from "../src/routes/embed";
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

describe("self-hosted Alpine.js", () => {
	it("serves the versioned Alpine bundle with immutable cache headers and nosniff", async () => {
		const res = await embed.request(ALPINE_ASSET_PATH);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
		expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		const body = await res.text();
		expect(body).toContain(`Alpine.js v${ALPINE_VERSION}`);
		expect(body.length).toBeGreaterThan(10_000);
	});

	it("loads Alpine from the self-hosted path and drops jsDelivr from ADMIN_CSP", () => {
		expect(ADMIN_CSP).not.toContain("cdn.jsdelivr.net");
		expect(ADMIN_CSP).toContain("script-src 'self' 'unsafe-eval'");
		expect(ADMIN_CSP).toContain("base-uri 'none'");
		expect(ADMIN_CSP).toContain("form-action 'self'");
		const html = layout("Dashboard", "<p>ok</p>", adminUser, null);
		expect(html).toContain(`<script src="${ALPINE_ASSET_PATH}" defer></script>`);
		expect(html).not.toContain("cdn.jsdelivr.net");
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
		const composer = replyComposer({ commentIdExpr: "'c1'", modName: "Mod" });
		expect(composer).not.toContain("x-html");
		expect(composer).toContain('<div x-ref="preview"><div x-ignore></div></div>');

		const saved = renderSavedReplyForm({ existing: null, error: null });
		expect(saved).not.toContain("x-html");
		expect(saved).toContain('<div x-ref="preview"><div x-ignore></div></div>');
	});
});
