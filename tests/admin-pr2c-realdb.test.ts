/**
 * PR 2c real-SQLite route & render tests:
 *   - Audit target links & client-paginated export
 *   - 401 direct OAuth popup sign-in & same-origin return
 *   - Dashboard 7d/30d/90d range toggle & clickable SVG bar links
 */
import { describe, expect, it } from "vitest";
import { renderAudit } from "../src/admin-ui/pages/audit";
import { ADMIN_ACTIONS } from "../src/db/queries";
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

	it("exports 500-row cursor pages, enforces admin-only, and audits only page 1", async () => {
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

		// Audited strictly once (page 1 only).
		const exportAudits = h.sqlite
			.prepare("SELECT action, meta FROM audit_log WHERE action = 'audit.export'")
			.all() as { action: string; meta: string }[];
		expect(exportAudits).toHaveLength(1);
		expect(JSON.parse(exportAudits[0]!.meta)).toEqual({
			format: "csv",
			filters: [],
		});
	});
});
