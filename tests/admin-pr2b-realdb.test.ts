/**
 * PR 2b real-SQLite route & query tests:
 *   - Settings per-key reset (`reset_keys`)
 *   - Posts bounded comment counts, host filter, bulk open/close
 *   - Users bounded comment counts & detail status breakdown
 *   - Subscriptions stale-pending prune
 *   - Operator test-email diagnostic
 */
import { describe, expect, it } from "vitest";
import { adminHarness } from "./helpers/admin-sqlite";

describe("PR 2b — Settings per-key reset", () => {
	it("resets a single override standalone, rejects invalid/overlapping keys, and audits", async () => {
		const h = adminHarness({ COMMENTS_PER_PAGE: "20" });
		h.sqlite.exec(
			`INSERT INTO settings (key, value, updated_at) VALUES
			 ('comments_enabled', 'false', 1),
			 ('comments_per_page', '50', 1)`,
		);

		const badKey = await h.request("/admin/settings", {
			method: "POST",
			body: { reset_keys: ["not_a_real_key"] },
		});
		expect(badKey.status).toBe(400);
		expect(await badKey.json()).toEqual({ error: "invalid_reset_keys" });

		const overlap = await h.request("/admin/settings", {
			method: "POST",
			body: {
				numbers: { comments_per_page: 30 },
				reset_keys: ["comments_per_page"],
			},
		});
		expect(overlap.status).toBe(400);
		expect(await overlap.json()).toEqual({ error: "reset_write_overlap" });

		const okRes = await h.request("/admin/settings", {
			method: "POST",
			body: { reset_keys: ["comments_per_page"] },
		});
		expect(okRes.status).toBe(200);
		const payload = (await okRes.json()) as {
			ok: boolean;
			reset_keys: string[];
			resolved: { numbers: Record<string, number> };
		};
		expect(payload.ok).toBe(true);
		expect(payload.reset_keys).toEqual(["comments_per_page"]);
		expect(payload.resolved.numbers.comments_per_page).toBe(20);

		const remaining = h.sqlite
			.prepare("SELECT key, value FROM settings ORDER BY key")
			.all();
		expect(remaining).toEqual([{ key: "comments_enabled", value: "false" }]);

		const audit = h.sqlite
			.prepare("SELECT action, meta FROM audit_log WHERE action = 'settings.update'")
			.get() as { action: string; meta: string } | undefined;
		expect(audit).toBeDefined();
		expect(JSON.parse(audit!.meta)).toEqual({ reset_keys: ["comments_per_page"] });
	});
});
