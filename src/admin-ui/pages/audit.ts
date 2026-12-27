import { AUDIT_TARGET_KINDS, type AuditRowWithAdmin, type AdminAction } from "../../db/queries";
import { renderHostFilter } from "../components/host-filter";
import { dataConfig, escapeHtml, formatTime } from "../escape";

export type AuditFilters = {
	admin_id: string;
	action: string;
	target_kind: string;
	target_id: string;
	from: string;
	to: string;
	host: string;
};

const queryString = (f: AuditFilters): string => {
	const params = new URLSearchParams();
	if (f.admin_id) params.set("admin_id", f.admin_id);
	if (f.action) params.set("action", f.action);
	if (f.target_kind) params.set("target_kind", f.target_kind);
	if (f.target_id) params.set("target_id", f.target_id);
	if (f.from) params.set("from", f.from);
	if (f.to) params.set("to", f.to);
	if (f.host) params.set("host", f.host);
	const s = params.toString();
	return s ? `?${s}` : "";
};

const targetLink = (kind: string, id: string | null): string => {
	if (!id) return "—";
	if (kind === "comment")
		return `<a href="/admin/comments/${encodeURIComponent(id)}">comment <code>${escapeHtml(id.slice(0, 8))}</code></a>`;
	if (kind === "user")
		return `<a href="/admin/users/${encodeURIComponent(id)}">user <code>${escapeHtml(id.slice(0, 8))}</code></a>`;
	if (kind === "post")
		return `<a href="/admin/queue?status=all&post_slug=${encodeURIComponent(id)}">post <code>${escapeHtml(id.slice(0, 24))}</code></a>`;
	if (kind === "webhook")
		return `<a href="/admin/webhooks/${encodeURIComponent(id)}">webhook <code>${escapeHtml(id.slice(0, 8))}</code></a>`;
	if (kind === "saved_reply")
		return `<a href="/admin/saved-replies/${encodeURIComponent(id)}">saved_reply <code>${escapeHtml(id.slice(0, 8))}</code></a>`;
	return `<code>${escapeHtml(kind)}:${escapeHtml(id.slice(0, 8))}</code>`;
};

const formatAuditMeta = (raw: string | null): string => {
	if (!raw) return "";
	try {
		const parsed: unknown = JSON.parse(raw);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			const pairs = Object.entries(parsed as Record<string, unknown>).map(
				([k, v]) => {
					const val =
						typeof v === "string"
							? v
							: typeof v === "number" || typeof v === "boolean" || v === null
								? String(v)
								: JSON.stringify(v);
					return `<code>${escapeHtml(k)}</code>: ${escapeHtml(val)}`;
				},
			);
			return pairs.join(" · ");
		}
	} catch {
		// fall through to raw escaped text
	}
	return escapeHtml(raw);
};

export const renderAudit = (
	rows: AuditRowWithAdmin[],
	filters: AuditFilters,
	nextCursor: string | null,
	actions: ReadonlyArray<AdminAction>,
	hosts: string[] = [],
	hasCursor = false,
): string => {
	const actionOptions = ["", ...actions]
		.map(
			(a) =>
				`<option value="${escapeHtml(a)}"${a === filters.action ? " selected" : ""}>${a || "any action"}</option>`,
		)
		.join("");
	const kindOptions = ["", ...AUDIT_TARGET_KINDS]
		.map(
			(k) =>
				`<option value="${escapeHtml(k)}"${k === filters.target_kind ? " selected" : ""}>${k || "any kind"}</option>`,
		)
		.join("");

	const trs = rows.length
		? rows
				.map((r) => {
					const meta = formatAuditMeta(r.meta);
					const actorHref = `/admin/audit?admin_id=${encodeURIComponent(r.admin_id)}`;
					return `
<tr>
  <td class="muted">${formatTime(r.created_at)}</td>
  <td><span class="pill">${escapeHtml(r.action)}</span></td>
  <td><a href="${actorHref}" title="Filter audit log by this actor">${escapeHtml(r.admin_name ?? r.admin_id)}</a></td>
  <td>${escapeHtml(r.target_kind)}</td>
  <td>${targetLink(r.target_kind, r.target_id)}</td>
  <td class="muted">${escapeHtml(r.reason ?? "")}</td>
  <td class="muted fs-xs">${meta}</td>
</tr>`;
				})
				.join("")
		: `<tr><td colspan="7" class="muted">No audit rows.</td></tr>`;

	const qs = queryString(filters);
	const firstLink = hasCursor ? `<a href="/admin/audit${qs}">← First</a> ` : "";
	const nextHref = nextCursor
		? `/admin/audit${qs}${qs ? "&" : "?"}before=${encodeURIComponent(nextCursor)}`
		: null;
	const next = nextHref
		? `${firstLink}<a href="${nextHref}">Next →</a>`
		: `${firstLink}<span class="muted">end</span>`;

	const hostHelper = filters.host
		? `<span class="muted fs-md">narrows to comment actions on this domain</span>`
		: "";

	const hasFilters = Boolean(
		filters.admin_id ||
			filters.action ||
			filters.target_kind ||
			filters.target_id ||
			filters.from ||
			filters.to ||
			filters.host,
	);

	return `
<form class="filter-bar queue-filters" method="get" action="/admin/audit">
  <label>Admin ID
    <input type="text" name="admin_id" placeholder="admin id" value="${escapeHtml(filters.admin_id)}"></label>
  <label>Action
    <select name="action">${actionOptions}</select></label>
  <label>Kind
    <select name="target_kind">${kindOptions}</select></label>
  <label>Target ID
    <input type="text" name="target_id" placeholder="target id" value="${escapeHtml(filters.target_id)}"></label>
  <label>Domain
    ${renderHostFilter({ hosts, selected: filters.host })}</label>
  <label>From (UTC)
    <input type="date" name="from" value="${escapeHtml(filters.from)}" title="from (UTC)"></label>
  <label>To (UTC, inclusive)
    <input type="date" name="to" value="${escapeHtml(filters.to)}" title="to (UTC, inclusive)"></label>
  <button type="submit">Filter</button>
  ${hasFilters ? '<a href="/admin/audit" class="muted">clear</a>' : ""}
  ${hostHelper}
</form>

<div class="card">
  <div class="flex-row mb-2" x-data="auditExport" data-config="${dataConfig({ filters, maxPages: 5 })}">
    <button type="button" class="secondary" :disabled="busy" @click="exportCsv">Export CSV</button>
    <button type="button" class="secondary" :disabled="busy" @click="exportJson">Export JSON</button>
    <span class="muted fs-xs" role="status" x-show="hasStatus" x-cloak x-text="statusText"></span>
  </div>
  <div class="table-wrap"><table>
    <thead><tr>
      <th>When</th><th>Action</th><th>Admin</th><th>Kind</th><th>Target</th><th>Reason</th><th>Meta</th>
    </tr></thead>
    <tbody>${trs}</tbody>
  </table></div>
  <div class="pager">${next}</div>
</div>`;
};
