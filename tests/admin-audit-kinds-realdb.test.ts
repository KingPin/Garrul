/**
 * Audit-log target_kind filtering across all 7 AuditTargetKind values against real SQLite.
 */
import { describe, expect, it } from "vitest";
import { AUDIT_TARGET_KINDS } from "../src/db/queries";
import { ADMIN_ID, adminHarness } from "./helpers/admin-sqlite";

describe("GET /admin/audit target_kind filter", () => {
	it("renders all 7 target_kind options and filters accurately for each kind", async () => {
		const h = adminHarness();
		const ins = h.sqlite.prepare(
			`INSERT INTO audit_log (id, admin_id, action, target_kind, target_id, created_at)
			 VALUES (?, ?, 'settings.update', ?, ?, ?)`,
		);
		AUDIT_TARGET_KINDS.forEach((kind, i) => {
			ins.run(
				`01HAUD${String(i).padStart(2, "0")}`,
				ADMIN_ID,
				kind,
				`tg${String(i).padStart(2, "0")}-${kind}`,
				1_700_000_000_000 + i,
			);
		});

		const baseHtml = await (await h.request("/admin/audit")).text();
		for (const kind of AUDIT_TARGET_KINDS) {
			expect(baseHtml).toContain(`<option value="${kind}">${kind}</option>`);
		}

		AUDIT_TARGET_KINDS.forEach((kind, i) => {
			void i;
		});
		for (let i = 0; i < AUDIT_TARGET_KINDS.length; i++) {
			const kind = AUDIT_TARGET_KINDS[i]!;
			const res = await h.request(`/admin/audit?target_kind=${encodeURIComponent(kind)}`);
			expect(res.status).toBe(200);
			const html = await res.text();
			expect(html).toContain(`<option value="${kind}" selected>${kind}</option>`);
			const tbody = html.match(/<tbody>[\s\S]*<\/tbody>/)?.[0] ?? "";
			expect(tbody).toContain(`<td>${kind}</td>`);
			expect(tbody).toContain(`tg${String(i).padStart(2, "0")}-`);
			for (const other of AUDIT_TARGET_KINDS) {
				if (other === kind) continue;
				expect(tbody).not.toContain(`<td>${other}</td>`);
			}
		}
	});
});
