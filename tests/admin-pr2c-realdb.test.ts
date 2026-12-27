/**
 * PR 2c real-SQLite route & render tests:
 *   - Audit target links & client-paginated export
 *   - 401 direct OAuth popup sign-in & same-origin return
 *   - Dashboard 7d/30d/90d range toggle & clickable SVG bar links
 */
import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { renderAudit } from "../src/admin-ui/pages/audit";
import { ADMIN_ACTIONS } from "../src/db/queries";
import { auth } from "../src/routes/auth";
import { AUDIT_EXPORT_PAGE_SIZE } from "../src/routes/admin/moderation";
import { ADMIN_ID, adminHarness, MOD_SID } from "./helpers/admin-sqlite";

describe("PR 2c — Audit target links & paginated export", () => {
	it("links post, webhook, and saved_reply targets on /admin/audit", () => {
		const html = renderAudit(
			[
				{
					id: "a1",
					admin_id: ADMIN_ID,
					admin_name: "Boss",
					action: "post.close",
					target_kind: "post",
					target_id: "hello-world",
					reason: null,
					meta: null,
					created_at: 1_700_000_000_000,
				},
				{
					id: "a2",
					admin_id: ADMIN_ID,
					admin_name: "Boss",
					action: "webhook.update",
					target_kind: "webhook",
					target_id: "wh12345678",
					reason: null,
					meta: null,
					created_at: 1_700_000_001_000,
				},
				{
					id: "a3",
					admin_id: ADMIN_ID,
					admin_name: "Boss",
					action: "saved_reply.update",
					target_kind: "saved_reply",
					target_id: "sr12345678",
					reason: null,
					meta: null,
					created_at: 1_700_000_002_000,
				},
			],
			{
				admin_id: "",
				action: "",
				target_kind: "",
				target_id: "",
				from: "",
				to: "",
				host: "",
			},
			null,
			ADMIN_ACTIONS,
		);
		expect(html).toContain('href="/admin/queue?status=all&post_slug=hello-world"');
		expect(html).toContain('href="/admin/webhooks/wh12345678"');
		expect(html).toContain('href="/admin/saved-replies/sr12345678"');
		expect(html).toContain('x-data="auditExport"');
	});

	it("exports 500-row cursor pages, enforces admin-only, rejects null body, and audits every page", async () => {
		const h = adminHarness();
		const ins = h.sqlite.prepare(
			`INSERT INTO audit_log (id, admin_id, action, target_kind, target_id, reason, meta, created_at)
			 VALUES (?, ?, 'approve', 'comment', 'c1', NULL, NULL, ?)`,
		);
		for (let i = 0; i < AUDIT_EXPORT_PAGE_SIZE + 5; i++) {
			ins.run(`row_${String(i).padStart(4, "0")}`, ADMIN_ID, 1_700_000_000_000 + i);
		}

		const modDenied = await h.request("/admin/api/audit/export", {
			method: "POST",
			sid: MOD_SID,
			body: {},
		});
		expect(modDenied.status).toBe(403);

		const p1Res = await h.request("/admin/api/audit/export", {
			method: "POST",
			body: { format: "csv" },
		});
		expect(p1Res.status).toBe(200);
		const p1 = (await p1Res.json()) as {
			rows: Array<{ id: string }>;
			next_cursor: string | null;
		};
		expect(p1.rows).toHaveLength(AUDIT_EXPORT_PAGE_SIZE);
		expect(p1.next_cursor).toBeTruthy();

		const p2Res = await h.request("/admin/api/audit/export", {
			method: "POST",
			body: { format: "csv", cursor: p1.next_cursor },
		});
		expect(p2Res.status).toBe(200);
		const p2 = (await p2Res.json()) as {
			rows: Array<{ id: string }>;
			next_cursor: string | null;
		};
		expect(p2.rows).toHaveLength(5);
		expect(p2.next_cursor).toBeNull();

		const badNull = await h.request("/admin/api/audit/export", {
			method: "POST",
			body: null as unknown as Record<string, unknown>,
		});
		expect(badNull.status).toBe(400);
		expect(await badNull.json()).toEqual({ error: "invalid_body" });

		// Truncated / malformed JSON must fail with 400 rather than silently exporting all records.
		const app = (await import("hono")).Hono;
		const { admin } = await import("../src/routes/admin");
		const { ADMIN_SID } = await import("./helpers/admin-sqlite");
		const malformedRes = await new app().route("/admin", admin).request(
			"/admin/api/audit/export",
			{
				method: "POST",
				headers: {
					cookie: `__Host-garrul_sess=${ADMIN_SID}`,
					origin: "http://localhost",
					"content-type": "application/json",
				},
				body: '{"action":',
			},
			h.env,
		);
		expect(malformedRes.status).toBe(400);
		expect(await malformedRes.json()).toEqual({ error: "invalid_body" });

		// Audited on every page with `continued` flag so forged cursors cannot bypass audit.
		const exportAudits = h.sqlite
			.prepare("SELECT action, meta FROM audit_log WHERE action = 'audit.export' ORDER BY rowid")
			.all() as { action: string; meta: string }[];
		expect(exportAudits).toHaveLength(2);
		expect(JSON.parse(exportAudits[0]!.meta)).toEqual({
			format: "csv",
			filters: [],
			continued: false,
		});
		expect(JSON.parse(exportAudits[1]!.meta)).toEqual({
			format: "csv",
			filters: [],
			continued: true,
		});

		// Explicit empty object {} remains a valid unfiltered export.
		const explicitEmpty = await h.request("/admin/api/audit/export", {
			method: "POST",
			body: {},
		});
		expect(explicitEmpty.status).toBe(200);
	});
});

describe("PR 2c — 401 direct OAuth popup sign-in", () => {
	it("shows configured OAuth buttons on 401 HTML, hides them on 403, and allows same-origin return", async () => {
		const h = adminHarness({
			GH_CLIENT_ID: "gh_id",
			GH_CLIENT_SECRET: "gh_secret",
			JWT_SECRET: "test-jwt-secret-1234567890",
		});

		const unauth = await h.request("/admin", {
			headers: { accept: "text/html" },
			sid: "",
		});
		expect(unauth.status).toBe(401);
		const html401 = await unauth.text();
		expect(html401).toContain('x-data="adminLogin"');
		expect(html401).toContain("Sign in with GitHub");

		// Signed-in non-admin gets 403 without OAuth buttons.
		const forbid = await h.request("/admin/audit", {
			headers: { accept: "text/html" },
			sid: MOD_SID,
		});
		expect(forbid.status).toBe(403);
		const html403 = await forbid.text();
		expect(html403).not.toContain('x-data="adminLogin"');
		expect(html403).not.toContain("Sign in with GitHub");

		// Verify /api/v1/auth/github/start accepts same-origin return.
		const app = new Hono();
		app.route("/api/v1/auth", auth);
		const startRes = await app.request(
			"https://comments.example.com/api/v1/auth/github/start?return=https://comments.example.com",
			{},
			h.env,
		);
		expect(startRes.status).toBe(302);
		const setCookie = startRes.headers.get("set-cookie") ?? "";
		expect(setCookie).toContain("=");
	});
});

describe("PR 2c — Dashboard range toggle & clickable SVG day bars", () => {
	it("supports 7d/30d/90d ranges, falls back to 30d, and emits UTC day links", async () => {
		const h = adminHarness();
		h.sqlite.exec(
			`INSERT INTO posts (slug, title, url, created_at) VALUES ('p1', 'P1', NULL, 1);
			 INSERT INTO comments (id, post_slug, parent_id, user_id, body_md, body_html, status, created_at, depth)
			   VALUES ('c1', 'p1', NULL, '${ADMIN_ID}', 'hi', '<p>hi</p>', 'approved', ${Date.now()}, 1);`,
		);

		const r7 = await h.request("/admin?range=7", { headers: { accept: "text/html" } });
		expect(r7.status).toBe(200);
		const html7 = await r7.text();
		expect(html7).toContain("Comments per day (last 7 days)");
		expect(html7).toContain("spam rate (7d)");
		expect(html7).toContain('href="/admin?range=7" aria-current="page"');
		expect(html7).toMatch(/<a href="\/admin\/queue\?status=all&amp;from=\d{4}-\d{2}-\d{2}&amp;to=\d{4}-\d{2}-\d{2}"/);
		expect(html7).toContain('x-data="embedCopy"');

		const r90 = await h.request("/admin?range=90", { headers: { accept: "text/html" } });
		expect(await r90.text()).toContain("Comments per day (last 90 days)");

		const rBad = await h.request("/admin?range=999", { headers: { accept: "text/html" } });
		expect(await rBad.text()).toContain("Comments per day (last 30 days)");
	});
});
