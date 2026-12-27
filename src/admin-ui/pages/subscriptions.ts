import {
	MAX_PRUNE_UNCONFIRMED_SUBS,
	PRUNE_UNCONFIRMED_AGE_DAYS,
	type Subscription,
} from "../../db/queries";
import { renderHostFilter } from "../components/host-filter";
import { dataConfig, escapeHtml, formatTime } from "../escape";

export type SubscriptionsFilters = {
	q: string;
	post_slug: string;
	confirmed: "" | "yes" | "no";
	unsubscribed: "" | "yes" | "no";
	host: string;
};

const queryString = (f: SubscriptionsFilters): string => {
	const params = new URLSearchParams();
	if (f.q) params.set("q", f.q);
	if (f.post_slug) params.set("post_slug", f.post_slug);
	if (f.confirmed) params.set("confirmed", f.confirmed);
	if (f.unsubscribed) params.set("unsubscribed", f.unsubscribed);
	if (f.host) params.set("host", f.host);
	const s = params.toString();
	return s ? `?${s}` : "";
};

const subStatus = (sub: Subscription): "unsubscribed" | "confirmed" | "pending" => {
	if (sub.unsubscribed_at != null) return "unsubscribed";
	if (sub.confirmed_at != null) return "confirmed";
	return "pending";
};

const statusPill = (sub: Subscription): string => {
	const st = subStatus(sub);
	const cls =
		st === "unsubscribed" ? "banned" : st === "confirmed" ? "approved" : "pending";
	return `<span class="pill ${cls}" :class="pillClass" x-text="status">${st}</span>`;
};

const actionButtons = (sub: Subscription): string => {
	const parts: string[] = [];
	if (sub.unsubscribed_at == null) {
		parts.push(
			`<button type="button" :disabled="busy" x-show="canUnsubscribe" class="bad" @click="unsubscribe">Unsubscribe</button>`,
		);
	}
	if (sub.confirmed_at == null && sub.unsubscribed_at == null) {
		parts.push(
			`<button type="button" :disabled="busy" x-show="canResend" @click="resend">Resend confirm</button>`,
		);
	}
	return parts.join("");
};

export const renderSubscriptions = (
	rows: Subscription[],
	filters: SubscriptionsFilters,
	nextCursor: string | null,
	hosts: string[] = [],
	hasCursor = false,
): string => {
	const selOpts = (
		name: "confirmed" | "unsubscribed",
		current: SubscriptionsFilters["confirmed"],
	): string => {
		const labels: Record<string, string> = {
			"": "any",
			yes: name === "confirmed" ? "confirmed only" : "unsubscribed only",
			no: name === "confirmed" ? "pending only" : "active only",
		};
		return ["", "yes", "no"]
			.map(
				(v) =>
					`<option value="${v}"${v === current ? " selected" : ""}>${escapeHtml(labels[v] ?? v)}</option>`,
			)
			.join("");
	};

	const trs = rows.length
		? rows
				.map(
					(s) => `
<tr x-data="subscriptionRow" data-config="${dataConfig({ id: s.id, status: subStatus(s) })}">
  <td>${statusPill(s)}</td>
  <td class="muted">${formatTime(s.created_at)}</td>
  <td><code>${escapeHtml(s.email)}</code></td>
  <td><a href="/admin/queue?status=all&post_slug=${encodeURIComponent(s.post_slug)}"><code>${escapeHtml(s.post_slug)}</code></a></td>
  <td class="muted">${formatTime(s.last_notified_at)}</td>
  <td class="actions">${actionButtons(s)}</td>
</tr>`,
				)
				.join("")
		: `<tr><td colspan="6" class="muted">No subscriptions match.</td></tr>`;

	const qs = queryString(filters);
	const firstLink = hasCursor ? `<a href="/admin/subscriptions${qs}">← First</a> ` : "";
	const nextHref = nextCursor
		? `/admin/subscriptions${qs}${qs ? "&" : "?"}before=${encodeURIComponent(nextCursor)}`
		: null;
	const next = nextHref
		? `${firstLink}<a href="${nextHref}">Next →</a>`
		: `${firstLink}<span class="muted">end</span>`;

	const hasFilters = Boolean(
		filters.q ||
			filters.post_slug ||
			filters.confirmed ||
			filters.unsubscribed ||
			filters.host,
	);

	return `
<form class="filter-bar queue-filters" method="get" action="/admin/subscriptions">
  <label>Email
    <input type="text" name="q" placeholder="email search" value="${escapeHtml(filters.q)}"></label>
  <label>Post
    <input type="text" name="post_slug" placeholder="post slug" value="${escapeHtml(filters.post_slug)}"></label>
  <label>Confirmation
    <select name="confirmed">${selOpts("confirmed", filters.confirmed)}</select></label>
  <label>State
    <select name="unsubscribed">${selOpts("unsubscribed", filters.unsubscribed)}</select></label>
  <label>Domain
    ${renderHostFilter({ hosts, selected: filters.host })}</label>
  <button type="submit">Filter</button>
  ${hasFilters ? '<a href="/admin/subscriptions" class="muted">clear</a>' : ""}
</form>

<div class="card">
  <div class="flex-row mb-2" x-data="subscriptionsPrune">
    <button type="button" class="secondary" :disabled="busy" @click="prune">Prune stale pending (&gt;${PRUNE_UNCONFIRMED_AGE_DAYS}d)</button>
    <span class="muted fs-xs">Deletes up to ${MAX_PRUNE_UNCONFIRMED_SUBS} unconfirmed rows older than ${PRUNE_UNCONFIRMED_AGE_DAYS} days.</span>
  </div>
  <div class="table-wrap"><table>
    <thead><tr>
      <th>Status</th><th>Subscribed</th><th>Email</th><th>Post</th><th>Last notified</th><th>Actions</th>
    </tr></thead>
    <tbody>${trs}</tbody>
  </table></div>
  <div class="pager">${next}</div>
</div>`;
};
