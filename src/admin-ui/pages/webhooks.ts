import {
	MAX_WEBHOOK_ENDPOINTS,
	type WebhookDeliveryWithEndpoint,
	type WebhookEndpoint,
} from "../../db/queries";
import { dataConfig, escapeHtml, formatTime } from "../escape";

const ALL_EVENTS = [
	"comment.posted",
	"comment.edited",
	"comment.deleted",
	"comment.approved",
	"comment.spam",
	"comment.reported",
] as const;

const ADAPTERS: Array<{ value: string; label: string }> = [
	{ value: "generic", label: "Generic JSON (v1 contract)" },
	{ value: "slack", label: "Slack incoming webhook" },
	{ value: "discord", label: "Discord webhook" },
	{ value: "telegram", label: "Telegram bot (chat id in URL field)" },
	{ value: "discord_bot", label: "Discord bot (channel ID in URL field)" },
];

const endpointRow = (e: WebhookEndpoint): string => {
	const eventsLabel = e.events == null ? "all events" : e.events.join(", ");
	const signedPill = e.secret
		? '<span class="pill approved">signed</span>'
		: '<span class="pill pending">unsigned</span>';
	const autoDisableNote = e.disabled_at
		? `<div class="muted fs-xs" x-show="disabled"${e.enabled ? " x-cloak" : ""}>auto-paused ${formatTime(e.disabled_at)} after ${e.fail_count} fails</div>`
		: "";
	const cfg = dataConfig({ id: e.id, enabled: Boolean(e.enabled) });
	return `
<tr x-data="webhookRow" data-config="${cfg}">
  <td>
    <div><code>${escapeHtml(e.url)}</code></div>
    <div class="muted fs-xs">${escapeHtml(eventsLabel)} · ${escapeHtml(e.adapter)}</div>
    ${autoDisableNote}
  </td>
  <td>${signedPill}</td>
  <td><span class="pill" :class="statusClass" x-text="statusText">${e.enabled ? "enabled" : "disabled"}</span></td>
  <td class="muted">${formatTime(e.created_at)}</td>
  <td class="actions">
    <button type="button" :disabled="busy" class="btn" @click="toggle" x-text="toggleText">${e.enabled ? "Disable" : "Enable"}</button>
    <a href="/admin/webhooks/${escapeHtml(e.id)}" class="btn">Edit</a>
    <button type="button" :disabled="busy" class="btn" @click="test">Send test</button>
    <button type="button" :disabled="busy" class="bad" @click="remove">Delete</button>
  </td>
</tr>`;
};

const eventChecklist = (selected: ReadonlySet<string>): string =>
	ALL_EVENTS.map(
		(ev) => `
<label class="inline-check-mr">
  <input type="checkbox" name="event_${ev}" ${selected.has(ev) ? "checked" : ""}> ${escapeHtml(ev)}
</label>`,
	).join("");

const adapterSelect = (selected: string): string =>
	ADAPTERS.map(
		(a) =>
			`<option value="${escapeHtml(a.value)}"${a.value === selected ? " selected" : ""}>${escapeHtml(a.label)}</option>`,
	).join("");

const deliveryRow = (d: WebhookDeliveryWithEndpoint): string => {
	const cfg = dataConfig({ id: d.id, status: d.status });
	return `
<tr x-data="webhookDeliveryRow" data-config="${cfg}">
  <td class="muted">${formatTime(d.delivered_at ?? d.created_at)}</td>
  <td>
    <div><code>${escapeHtml(d.endpoint_url)}</code></div>
    <div class="muted fs-xs">${escapeHtml(d.endpoint_adapter)}</div>
  </td>
  <td><code>${escapeHtml(d.event)}</code></td>
  <td><span class="pill" :class="statusClass" x-text="status">${d.status}</span></td>
  <td>${d.attempts}</td>
  <td class="muted">${d.last_error ? `<code>${escapeHtml(d.last_error)}</code>` : "—"}</td>
  <td class="actions">
    <template x-if="isGiveup">
      <button type="button" class="btn" :disabled="busy" @click="retry">Retry</button>
    </template>
  </td>
</tr>`;
};

export type WebhookDeliveryFilters = {
	endpoint_id: string;
	status: "" | "pending" | "delivered" | "giveup";
};

export const renderWebhooksList = (
	endpoints: WebhookEndpoint[],
	envShim: { active: boolean; url: string },
	deliveries: WebhookDeliveryWithEndpoint[] = [],
	filters: WebhookDeliveryFilters = { endpoint_id: "", status: "" },
): string => {
	const atCap = endpoints.length >= MAX_WEBHOOK_ENDPOINTS;
	const rows = endpoints.length
		? endpoints.map(endpointRow).join("")
		: '<tr><td colspan="5" class="muted">No webhook endpoints configured yet.</td></tr>';
	const deliveryRows = deliveries.length
		? deliveries.map(deliveryRow).join("")
		: '<tr><td colspan="7" class="muted">No queued or recent delivery attempts recorded.</td></tr>';
	const endpointFilterOptions = [
		`<option value=""${filters.endpoint_id === "" ? " selected" : ""}>all endpoints</option>`,
		...endpoints.map(
			(e) =>
				`<option value="${escapeHtml(e.id)}"${filters.endpoint_id === e.id ? " selected" : ""}>${escapeHtml(e.url)}</option>`,
		),
	].join("");
	const statusFilterOptions = (
		[
			["", "any status"],
			["pending", "pending"],
			["delivered", "delivered"],
			["giveup", "giveup"],
		] as const
	)
		.map(
			([v, label]) =>
				`<option value="${v}"${filters.status === v ? " selected" : ""}>${label}</option>`,
		)
		.join("");
	const hasFilters = Boolean(filters.endpoint_id || filters.status);
	const envBanner = envShim.active
		? `
<div class="card card-warn">
  <p>
    <strong>Legacy <code>WEBHOOK_URL</code> in use</strong> —
    <code>${escapeHtml(envShim.url)}</code> is being delivered to as an
    unsigned, retry-less endpoint. Add a real endpoint below (with an HMAC
    secret) and remove the env var to gain signing + automatic retries.
  </p>
</div>`
		: "";
	return `
${envBanner}
<div class="card">
  <h3 class="mt-0">Webhook endpoints <span class="muted fs-sm">(${endpoints.length} / ${MAX_WEBHOOK_ENDPOINTS})</span></h3>
  <p class="muted">
    Each enabled endpoint receives a POST per matching event. Endpoints
    with an HMAC secret get an <code>X-Garrul-Signature</code> header;
    receivers should reject unsigned deliveries in production. Failed
    deliveries are retried with exponential backoff for ~9 hours before
    the row is given up; an endpoint that gives up 10 deliveries in a
    row is auto-paused.
  </p>
  <p>${
		atCap
			? `<span class="muted">Endpoint limit (${MAX_WEBHOOK_ENDPOINTS}) reached — remove an endpoint before adding another.</span>`
			: '<a href="/admin/webhooks/new" class="btn">+ Add endpoint</a>'
	}</p>
  <div class="table-wrap"><table>
    <thead><tr><th>URL</th><th>Signed</th><th>Status</th><th>Created</th><th>Actions</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>
</div>
<div class="card">
  <h3 class="mt-0">Recent deliveries</h3>
  <p class="muted">
    Retry queue entries and completed/given-up attempts across configured endpoints (latest 50).
  </p>
  <form class="filter-bar" method="get" action="/admin/webhooks">
    <label>Endpoint
      <select name="endpoint_id">${endpointFilterOptions}</select></label>
    <label>Status
      <select name="status">${statusFilterOptions}</select></label>
    <button type="submit">Filter</button>
    ${hasFilters ? '<a href="/admin/webhooks" class="muted">clear</a>' : ""}
  </form>
  <div class="table-wrap"><table>
    <thead><tr><th>When</th><th>Endpoint</th><th>Event</th><th>Status</th><th>Attempts</th><th>Last error</th><th>Actions</th></tr></thead>
    <tbody>${deliveryRows}</tbody>
  </table></div>
</div>`;
};

export type WebhookFormData = {
	endpoint: WebhookEndpoint | null;
	error: string | null;
};

export const renderWebhookForm = (data: WebhookFormData): string => {
	const e = data.endpoint;
	const isNew = e == null;
	const selectedEvents = new Set<string>(e?.events ?? ALL_EVENTS);
	const url = e?.url ?? "";
	const hasSecret = e?.secret != null && e.secret !== "";
	const adapter = e?.adapter ?? "generic";
	const enabled = e?.enabled ?? true;
	const heading = isNew ? "Add webhook endpoint" : "Edit webhook endpoint";
	const action = isNew
		? "/admin/api/webhooks"
		: `/admin/api/webhooks/${encodeURIComponent(e.id)}`;
	const submitLabel = isNew ? "Create endpoint" : "Save changes";
	const cfg = dataConfig({
		action,
		method: isNew ? "POST" : "PATCH",
		adapter,
		error: data.error,
	});
	return `
<a href="/admin/webhooks" class="muted">← back to webhooks</a>
<div class="card" x-data="webhookForm" data-config="${cfg}">
  <h3 class="mt-0">${heading}</h3>
  <p class="text-bad" x-show="hasError"${data.error ? "" : " x-cloak"} x-text="error">${escapeHtml(data.error ?? "")}</p>
  <form @submit="submit">
    <p>
      <label><span x-text="urlLabel">Endpoint URL</span><br>
        <input type="text" name="url" required value="${escapeHtml(url)}"
          :placeholder="urlPlaceholder"
          placeholder="https://example.com/webhooks/garrul"
          class="max-w-560">
      </label>
      <span class="muted block fs-sm">
        For the <strong>Telegram</strong> adapter, put the destination
        <code>chat id</code> here (e.g. <code>-1001234567890</code> or
        <code>@yourchannel</code>) — not a URL. The bot token comes from the
        <code>TELEGRAM_BOT_TOKEN</code> secret. For the <strong>Discord
        bot</strong> adapter, put the <code>Channel ID</code> here; the bot posts
        alerts with moderation buttons.
      </span>
    </p>
    ${
			hasSecret
				? `<div class="my-4">
      HMAC secret: <span class="pill approved">set</span>
      <button type="button" class="btn" @click="toggleRotate" x-text="rotateLabel">rotate…</button>
      <label class="ml-3 fw-normal">
        <input type="checkbox" name="clear_secret" x-model="clearSecret" @change="onClearSecretChange"> remove signing
      </label>
      <div x-show="rotate" x-cloak class="mt-2 flex-row-sm">
        <input id="webhook-secret-rotate" aria-label="New HMAC secret" :type="secretFieldType" name="secret" x-model="secretInput" :disabled="notRotate" autocomplete="new-password"
          placeholder="new secret, 16–256 characters"
          class="input-secret">
        <button type="button" class="btn" @click="genSecret">Generate</button>
        <button type="button" class="btn" x-show="hasSecretInput" x-cloak @click="toggleShowSecret" x-text="showSecretLabel">Show</button>
        <button type="button" class="btn" x-show="hasSecretInput" x-cloak @click="copySecret">Copy</button>
      </div>
      <span class="muted block fs-sm">
        The stored secret is write-only — it is never rendered back to the
        browser. Leave this alone to keep it. Rotating invalidates the old
        signature immediately, so coordinate with the receiver before changing
        it on a live endpoint.
      </span>
    </div>`
				: `<p>
      <label>HMAC secret (recommended)<br>
        <span class="flex-row-sm">
          <input :type="secretFieldType" name="secret" x-model="secretInput" autocomplete="new-password"
            placeholder="whsec_… (16–256 characters)"
            class="input-secret">
          <button type="button" class="btn" @click="genSecret">Generate</button>
          <button type="button" class="btn" x-show="hasSecretInput" x-cloak @click="toggleShowSecret" x-text="showSecretLabel">Show</button>
          <button type="button" class="btn" x-show="hasSecretInput" x-cloak @click="copySecret">Copy</button>
        </span>
      </label>
      <span class="muted block fs-sm">
        Leave blank to send unsigned. Once saved the secret is write-only: the
        form will offer to rotate or remove it, but never show it again — keep
        your own copy for the receiving end.
      </span>
    </p>`
		}
    <p>
      <label>Adapter<br>
        <select name="adapter" x-model="adapter">${adapterSelect(adapter)}</select>
      </label>
    </p>
    <p>
      Events:<br>
      ${eventChecklist(selectedEvents)}
      <span class="muted block fs-sm">
        All boxes checked = no filter (every event matches).
      </span>
    </p>
    <p>
      <label>
        <input type="checkbox" name="enabled" ${enabled ? "checked" : ""}>
        Enabled
      </label>
    </p>
    <button :disabled="busy" type="submit">
      <span x-show="notBusy">${submitLabel}</span>
      <span x-show="busy" x-cloak>Saving…</span>
    </button>
  </form>
</div>`;
};
