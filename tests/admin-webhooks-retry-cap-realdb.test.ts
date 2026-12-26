import { describe, expect, it } from "vitest";
import {
	listRecentWebhookDeliveries,
	MAX_WEBHOOK_ENDPOINTS,
} from "../src/db/queries";
import { adminHarness, MOD_SID } from "./helpers/admin-sqlite";

const seedEndpoint = (
	h: ReturnType<typeof adminHarness>,
	id: string,
	enabled = 1,
	url = `https://hooks.example.com/${id}`,
) => {
	h.sqlite
		.prepare(
			`INSERT INTO webhook_endpoints
			   (id, url, secret, events, adapter, enabled, fail_count, disabled_at, created_at, updated_at)
			 VALUES (?, ?, NULL, NULL, 'generic', ?, 0, NULL, 1, 1)`,
		)
		.run(id, url, enabled);
};

const seedDelivery = (
	h: ReturnType<typeof adminHarness>,
	id: string,
	endpointId: string,
	status: "pending" | "delivered" | "giveup",
	attempts = 10,
) => {
	h.sqlite
		.prepare(
			`INSERT INTO webhook_deliveries
			   (id, endpoint_id, event, payload, status, attempts, last_error, next_attempt_at, created_at, delivered_at)
			 VALUES (?, ?, 'comment.posted', '{}', ?, ?, 'timeout', 1000, 1000, NULL)`,
		)
		.run(id, endpointId, status, attempts);
};

describe("webhook endpoint cap (atomic)", () => {
	it("enforces MAX_WEBHOOK_ENDPOINTS on create while allowing edit/delete above cap", async () => {
		const h = adminHarness();
		for (let i = 0; i < MAX_WEBHOOK_ENDPOINTS; i++) {
			seedEndpoint(h, `ep-${i}`);
		}
		const over = await h.request("/admin/api/webhooks", {
			method: "POST",
			body: { url: "https://hooks.example.com/overflow", adapter: "generic" },
		});
		expect(over.status).toBe(409);
		expect(await over.json()).toEqual({
			error: "webhook_limit_reached",
			max: MAX_WEBHOOK_ENDPOINTS,
		});

		// Existing endpoint above cap (simulate legacy 11th row) can still edit & delete.
		seedEndpoint(h, "ep-legacy");
		const patchRes = await h.request("/admin/api/webhooks/ep-legacy", {
			method: "PATCH",
			body: { enabled: false },
		});
		expect(patchRes.status).toBe(200);
		const delRes = await h.request("/admin/api/webhooks/ep-legacy", {
			method: "DELETE",
			body: {},
		});
		expect(delRes.status).toBe(200);
	});
});

describe("webhook delivery filters and manual giveup retry", () => {
	it("filters deliveries by endpoint_id and status", async () => {
		const h = adminHarness();
		seedEndpoint(h, "ep-a");
		seedEndpoint(h, "ep-b");
		seedDelivery(h, "d1", "ep-a", "giveup", 10);
		seedDelivery(h, "d2", "ep-a", "delivered", 1);
		seedDelivery(h, "d3", "ep-b", "giveup", 10);

		const byEp = await listRecentWebhookDeliveries(h.env.DB, 50, {
			endpoint_id: "ep-a",
		});
		expect(byEp.map((d) => d.id).sort()).toEqual(["d1", "d2"]);

		const byStatus = await listRecentWebhookDeliveries(h.env.DB, 50, {
			status: "giveup",
		});
		expect(byStatus.map((d) => d.id).sort()).toEqual(["d1", "d3"]);

		const both = await listRecentWebhookDeliveries(h.env.DB, 50, {
			endpoint_id: "ep-a",
			status: "giveup",
		});
		expect(both.map((d) => d.id)).toEqual(["d1"]);
	});

	it("retries giveup rows atomically, rejects non-giveup/disabled/missing, and audits", async () => {
		const h = adminHarness();
		seedEndpoint(h, "ep-on", 1);
		seedEndpoint(h, "ep-off", 0);
		seedDelivery(h, "d-giveup", "ep-on", "giveup", 10);
		seedDelivery(h, "d-pending", "ep-on", "pending", 1);
		seedDelivery(h, "d-delivered", "ep-on", "delivered", 1);
		seedDelivery(h, "d-disabled", "ep-off", "giveup", 10);

		const modDenied = await h.request("/admin/api/webhooks/deliveries/d-giveup/retry", {
			method: "POST",
			body: {},
			sid: MOD_SID,
		});
		expect(modDenied.status).toBe(403);

		const missing = await h.request("/admin/api/webhooks/deliveries/nope/retry", {
			method: "POST",
			body: {},
		});
		expect(missing.status).toBe(404);

		const disabled = await h.request("/admin/api/webhooks/deliveries/d-disabled/retry", {
			method: "POST",
			body: {},
		});
		expect(disabled.status).toBe(409);
		expect(await disabled.json()).toEqual({ error: "endpoint_disabled" });

		const pending = await h.request("/admin/api/webhooks/deliveries/d-pending/retry", {
			method: "POST",
			body: {},
		});
		expect(pending.status).toBe(409);
		expect(await pending.json()).toEqual({ error: "not_giveup" });

		const delivered = await h.request("/admin/api/webhooks/deliveries/d-delivered/retry", {
			method: "POST",
			body: {},
		});
		expect(delivered.status).toBe(409);

		const ok = await h.request("/admin/api/webhooks/deliveries/d-giveup/retry", {
			method: "POST",
			body: {},
		});
		expect(ok.status).toBe(200);
		expect(await ok.json()).toEqual({
			ok: true,
			id: "d-giveup",
			status: "pending",
		});
		expect(
			h.sqlite
				.prepare("SELECT status, attempts FROM webhook_deliveries WHERE id = 'd-giveup'")
				.get(),
		).toEqual({ status: "pending", attempts: 0 });

		// Second retry is a 409 because status is already pending.
		const again = await h.request("/admin/api/webhooks/deliveries/d-giveup/retry", {
			method: "POST",
			body: {},
		});
		expect(again.status).toBe(409);

		const audit = h.sqlite
			.prepare("SELECT action, target_kind, target_id, meta FROM audit_log WHERE action = 'webhook.retry'")
			.get() as { action: string; target_kind: string; target_id: string; meta: string };
		expect(audit.target_kind).toBe("webhook");
		expect(audit.target_id).toBe("ep-on");
		expect(JSON.parse(audit.meta)).toEqual({
			delivery_id: "d-giveup",
			prev_attempts: 10,
			endpoint_id: "ep-on",
		});
	});
});
