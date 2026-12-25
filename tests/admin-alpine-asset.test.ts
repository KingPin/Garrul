import { describe, expect, it } from "vitest";
import { ALPINE_ASSET_PATH, ALPINE_VERSION } from "../src/admin-ui/alpine.bundled";
import { layout } from "../src/admin-ui/layout";
import { ADMIN_CSP } from "../src/admin-ui/styles";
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
		const html = layout("Dashboard", "<p>ok</p>", adminUser, null);
		expect(html).toContain(`<script src="${ALPINE_ASSET_PATH}" defer></script>`);
		expect(html).not.toContain("cdn.jsdelivr.net");
	});
});
