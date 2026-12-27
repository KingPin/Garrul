import type {
	AdminComment,
	AdminCommentSort,
	AuditRowWithAdmin,
	CommentStatus,
	LatestSpamVerdict,
} from "../../db/queries";
import { identiconSvg } from "../../lib/identicon";
import { sanitizeForEmail as resanitizeBodyHtml } from "../../lib/markdown";
import { renderHostFilter } from "../components/host-filter";
import { replyComposer } from "../components/reply-composer";
import { dataConfig, escapeHtml, formatTime, isHttpsUrl } from "../escape";
import { kbdKeys } from "../layout";

const relTime = (ts: number, now: number = Date.now()): string => {
	const diff = Math.max(0, now - ts);
	const m = Math.floor(diff / 60_000);
	if (m < 1) return "just now";
	if (m < 60) return `${m}m ago`;
	const h = Math.floor(m / 60);
	if (h < 24) return `${h}h ago`;
	const d = Math.floor(h / 24);
	return `${d}d ago`;
};

const auditStrip = (a: AuditRowWithAdmin | undefined): string => {
	if (!a) return "";
	const who = a.admin_name ?? a.admin_id.slice(0, 8);
	return `<span class="audit-strip">${escapeHtml(a.action)} by ${escapeHtml(who)} · ${relTime(a.created_at)}</span>`;
};

export const replyHint = (c: AdminComment): string => {
	const n = c.reply_count ?? 0;
	return (c.status === "spam" || c.status === "pending") && n > 0
		? ` <span class="pill" title="Direct replies to this comment, any status">↳ ${n} direct repl${n === 1 ? "y" : "ies"}</span>`
		: "";
};

const reportBadge = (n: number): string =>
	n > 0
		? ` <span class="pill spam" title="${n} open report${n === 1 ? "" : "s"}">⚑ ${n}</span>`
		: "";

const noteBadge = (n: number, about: string): string =>
	n > 0
		? ` <span class="pill note-badge" title="${n} moderator note${n === 1 ? "" : "s"} on ${about}">✎ ${n}</span>`
		: "";

const verdictBadge = (v: LatestSpamVerdict | undefined): string => {
	if (!v) return "";
	const klass =
		v.verdict === "spam"
			? "spam"
			: v.verdict === "ham"
				? "approved"
				: "pending";
	const score = v.score != null ? ` ${v.score.toFixed(2)}` : "";
	return ` <span class="pill ${klass} verdict-pill" title="Latest spam verdict (${escapeHtml(v.source)})">${escapeHtml(v.source)}: ${escapeHtml(v.verdict)}${score}</span>`;
};

const parentBadge = (parentId: string | null, backQs: string): string =>
	parentId
		? ` <a class="pill" href="/admin/comments/${encodeURIComponent(parentId)}${backQs}" title="View parent comment">↩ parent</a>`
		: "";

export type QueueNoteCounts = {
	comment: Record<string, number>;
	user: Record<string, number>;
};

const QUEUE_KEYS: ReadonlyArray<readonly [string, string, string]> = [
	["j / k", "Move the row cursor", "move"],
	["x", "Select / deselect the row", "select"],
	["o", "Open comment details", "open"],
	["a", "Approve the row under the cursor", "approve"],
	["s", "Mark it as spam", "spam"],
	["d", "Delete it (asks first)", "delete"],
	["r", "Reply to it", "reply"],
	["Esc", "Clear the cursor", "clear"],
];

export const QUEUE_SHORTCUTS: ReadonlyArray<readonly [string, string]> =
	QUEUE_KEYS.map(([keys, desc]) => [keys, desc] as const);

const shortcutStrip = (): string =>
	`<p class="muted shortcut-strip" x-show="noSelection">${QUEUE_KEYS.map(
		([keys, desc, short]) =>
			`<span title="${escapeHtml(desc.toLowerCase())}">${kbdKeys(keys)} ${escapeHtml(short)}</span>`,
	).join("")}</p>`;

export type QueueFilters = {
	status: CommentStatus | "all";
	q: string;
	post_slug: string;
	user_id: string;
	from: string;
	to: string;
	host: string;
	reported: boolean;
	sort?: AdminCommentSort;
};

const queryString = (f: QueueFilters): string => {
	const params = new URLSearchParams();
	if (f.reported) params.set("reported", "1");
	else if (f.status !== "pending") params.set("status", f.status);
	if (f.q) params.set("q", f.q);
	if (f.post_slug) params.set("post_slug", f.post_slug);
	if (f.user_id) params.set("user_id", f.user_id);
	if (f.from) params.set("from", f.from);
	if (f.to) params.set("to", f.to);
	if (f.host) params.set("host", f.host);
	if (f.sort && f.sort !== "new") {
		if (f.sort === "old" || (f.sort === "reported" && f.reported)) {
			params.set("sort", f.sort);
		}
	}
	const s = params.toString();
	return s ? `?${s}` : "";
};

const authorLine = (c: AdminComment, noteCount: number, isAdmin = true): string => {
	const avatar = isHttpsUrl(c.author_avatar_url)
		? `<img class="author-avatar" src="${escapeHtml(c.author_avatar_url)}" alt="" width="28" height="28">`
		: `<span class="author-avatar">${identiconSvg(c.user_id, 28)}</span>`;
	const badges: string[] = [];
	if (c.author_is_admin) badges.push('<span class="pill admin">admin</span>');
	if (c.author_is_banned) badges.push('<span class="pill banned">banned</span>');
	const inner = `${avatar}<span>${escapeHtml(c.author_name ?? "(deleted user)")}</span>`;
	const who = isAdmin
		? `<a class="queue-author" href="/admin/users/${escapeHtml(c.user_id)}">${inner}</a>`
		: `<span class="queue-author">${inner}</span>`;
	return `${who}${badges.join("")}${noteBadge(noteCount, "this account")}
      <span class="muted queue-when">${escapeHtml(c.author_provider ?? "anon")} · ${formatTime(c.created_at)}</span>`;
};

const scoreFacts = (c: AdminComment): string => {
	const up = c.score_up ?? 0;
	const down = c.score_down ?? 0;
	const net = up - down;
	const cls = net > 0 ? "score-pos" : net < 0 ? "score-neg" : "muted";
	return `<span title="Vote score"><span class="score ${cls}">${net > 0 ? "+" : ""}${net}</span> ${up}↑ ${down}↓</span>`;
};

const isHttpUrl = (u: string | null | undefined): u is string =>
	typeof u === "string" && /^https?:\/\//i.test(u);

const rowFoot = (
	c: AdminComment,
	audit: AuditRowWithAdmin | undefined,
	backQs = "",
): string => {
	const label = escapeHtml(c.post_title || c.post_slug);
	const where = escapeHtml(`${c.host} · ${c.post_slug}`);
	const post = isHttpUrl(c.post_url)
		? `<a href="${escapeHtml(c.post_url)}" target="_blank" rel="noopener noreferrer nofollow" title="${where} (opens in a new tab)">${label} ↗</a>`
		: `<span title="${where}">${label}</span>`;
	return `<span class="queue-post">on ${post}</span>
      <span class="queue-facts">${scoreFacts(c)}
        <a href="/admin/comments/${encodeURIComponent(c.id)}${backQs}">Details</a>
        <button type="button" class="copy-id" title="Copy comment ID" x-data="copyIdBtn" data-copy="${escapeHtml(c.id)}" @click="copy">Copy ID</button>
        ${auditStrip(audit)}</span>`;
};

const ROW_ACTIONS: Record<
	CommentStatus,
	ReadonlyArray<{
		action: "approve" | "spam" | "delete";
		label: string;
		toast: string;
	}>
> = {
	pending: [
		{ action: "approve", label: "Approve", toast: "Approved" },
		{ action: "spam", label: "Spam", toast: "Marked as spam" },
		{ action: "delete", label: "Delete", toast: "Deleted" },
	],
	approved: [
		{ action: "spam", label: "Spam", toast: "Marked as spam" },
		{ action: "delete", label: "Delete", toast: "Deleted" },
	],
	spam: [
		{ action: "approve", label: "Restore", toast: "Restored" },
		{ action: "delete", label: "Delete", toast: "Deleted" },
	],
	deleted: [{ action: "approve", label: "Restore", toast: "Restored" }],
};

export const rowActionToasts = (): Record<string, Record<string, string>> =>
	Object.fromEntries(
		Object.entries(ROW_ACTIONS).map(([status, acts]) => [
			status,
			Object.fromEntries(acts.map((a) => [a.action, a.toast])),
		]),
	);

const actionButtons = (
	c: AdminComment,
	opts: { reportedView?: boolean; openReports?: number } = {},
): string => {
	const moderate = ROW_ACTIONS[c.status].map(
		({ action, label, toast }) =>
			`<button type="button" :disabled="busy" class="${action === "approve" ? "good" : "bad"}" data-id="${escapeHtml(c.id)}" data-action="${action}" data-toast="${escapeHtml(toast)}" @click="runAction">${label}</button>`,
	);
	const parts: string[] = [];
	if (
		opts.reportedView &&
		(opts.openReports ?? 0) > 0 &&
		(c.status === "approved" || c.status === "pending")
	) {
		parts.push(
			`<button type="button" :disabled="busy" class="good" data-id="${escapeHtml(c.id)}" data-action="approve_and_dismiss" data-toast="Kept &amp; reports dismissed" @click="runAction">Keep &amp; dismiss</button>`,
		);
	}
	if (c.status !== "deleted" && c.status !== "spam") {
		parts.push(
			`<button type="button" :disabled="busy" @click="replyFromRow">Reply</button>`,
		);
	}
	if (c.status === "approved" && c.parent_id === null) {
		const verb = c.pinned_at != null ? "unpin" : "pin";
		parts.push(
			`<button type="button" :disabled="busy" data-id="${escapeHtml(c.id)}" data-action="${verb}" @click="togglePin">${verb === "pin" ? "Pin" : "Unpin"}</button>`,
		);
	}
	return (c.status === "pending"
		? [...moderate, ...parts]
		: [...parts, ...moderate]
	).join("");
};

export type PostLifecycle = { slug: string; closed: boolean };

const tabCountBadge = (
	n: number | undefined,
	kind?: "pending" | "reported",
): string => {
	if (!n || n <= 0) return "";
	const label = n >= 100 ? "99+" : String(n);
	if (kind === "pending") {
		return ` <span class="tab-count" x-show="hasPendingCount" x-text="pendingCountLabel">${label}</span>`;
	}
	if (kind === "reported") {
		return ` <span class="tab-count" x-show="hasReportedCount" x-text="reportedCountLabel">${label}</span>`;
	}
	return ` <span class="tab-count">${label}</span>`;
};

const tabLink = (
	href: string,
	status: string,
	active: boolean,
	count?: number,
	kind?: "pending" | "reported",
): string =>
	`<a class="tab${active ? " active" : ""}" href="${href}"${active ? ' aria-current="page"' : ""}>${status}${tabCountBadge(count, kind)}</a>`;

export const renderQueue = (
	rows: AdminComment[],
	filters: QueueFilters,
	nextCursor: string | null,
	latestAudit: Map<string, AuditRowWithAdmin> = new Map(),
	hosts: string[] = [],
	post: PostLifecycle | null = null,
	reportCounts: Record<string, number> = {},
	modName = "",
	noteCounts: QueueNoteCounts = { comment: {}, user: {} },
	imageOrigin?: string,
	isAdmin = true,
	currentCursor: string | boolean | null = false,
	tabCounts?: { pending: number; reported: number },
	latestVerdicts: Map<string, LatestSpamVerdict> = new Map(),
): string => {
	const hasCursor = Boolean(currentCursor);
	const cursorParam =
		typeof currentCursor === "string" && currentCursor ? currentCursor : null;
	const currentSort: AdminCommentSort =
		filters.sort === "old"
			? "old"
			: filters.sort === "reported" && filters.reported
				? "reported"
				: "new";
	const qs = queryString(filters);
	const backParams = new URLSearchParams(qs ? qs.slice(1) : "");
	if (cursorParam) backParams.set("before", cursorParam);
	const backQuery = backParams.toString();
	const backQs = backQuery
		? `?back=${encodeURIComponent(`/admin/queue?${backQuery}`)}`
		: "";
	const statusTabs = ["all", "approved", "pending", "spam", "deleted"]
		.map((s) => {
			const tabFilters: QueueFilters = {
				...filters,
				reported: false,
				status: s as QueueFilters["status"],
				...(currentSort === "reported" ? { sort: "new" } : {}),
			};
			const href = `/admin/queue${queryString(tabFilters)}`;
			const active = !filters.reported && s === filters.status;
			return tabLink(
				href,
				s,
				active,
				s === "pending" ? tabCounts?.pending : undefined,
				s === "pending" ? "pending" : undefined,
			);
		})
		.join("");
	const reportedHref = `/admin/queue${queryString({ ...filters, reported: true })}`;
	const tabs =
		statusTabs +
		tabLink(
			reportedHref,
			"reported",
			filters.reported,
			tabCounts?.reported,
			"reported",
		);

	const hasMoreFilters = Boolean(
		filters.post_slug ||
			filters.user_id ||
			filters.from ||
			filters.to ||
			filters.host ||
			currentSort !== "new",
	);
	const sortOptions = [
		{ value: "new", label: "Newest first" },
		{ value: "old", label: "Oldest first" },
		...(filters.reported
			? [{ value: "reported", label: "Most reported (top 50)" }]
			: []),
	]
		.map(
			(o) =>
				`<option value="${o.value}"${o.value === currentSort ? " selected" : ""}>${o.label}</option>`,
		)
		.join("");
	const hasFilters = Boolean(filters.q || hasMoreFilters);
	const tabHidden = filters.reported
		? `<input type="hidden" name="reported" value="1">`
		: `<input type="hidden" name="status" value="${escapeHtml(filters.status)}">`;
	const clearHref = filters.reported
		? "/admin/queue?reported=1"
		: `/admin/queue?status=${escapeHtml(filters.status)}`;
	const filterCfg = dataConfig({ more: hasMoreFilters });
	const filterBar = `
<form class="filter-bar queue-filters" method="get" action="/admin/queue" x-data="queueFilters" data-config="${filterCfg}">
  ${tabHidden}
  <label class="filter-search">Search comments
    <input type="text" name="q" placeholder="Words in the comment" value="${escapeHtml(filters.q)}"></label>
  <button type="button" class="filter-toggle" aria-controls="queue-more-filters" :aria-expanded="more" @click="toggleMore">Filters</button>
  <div class="filter-more${hasMoreFilters ? " open" : ""}" id="queue-more-filters" :class="more && 'open'">
    <label>Post
      <input type="text" name="post_slug" placeholder="post slug" value="${escapeHtml(filters.post_slug)}"></label>
    <label>Domain
      ${renderHostFilter({ hosts, selected: filters.host })}</label>
    <label>Sort
      <select name="sort" aria-label="Sort comments">${sortOptions}</select></label>
    <label>From (UTC)
      <input type="date" name="from" value="${escapeHtml(filters.from)}"></label>
    <label>To (UTC, inclusive)
      <input type="date" name="to" value="${escapeHtml(filters.to)}"></label>
    ${filters.user_id ? `<input type="hidden" name="user_id" value="${escapeHtml(filters.user_id)}"><span class="muted">user: <code>${escapeHtml(filters.user_id)}</code></span>` : ""}
    <button type="submit">Filter</button>
    ${hasFilters ? `<a href="${clearHref}" class="muted">clear</a>` : ""}
  </div>
</form>`;

	const lifecycleBar = post
		? `
<div class="filter-bar post-lifecycle" x-data="postLifecycle" data-config="${dataConfig({ slug: post.slug, closed: Boolean(post.closed) })}">
  <span class="muted">thread <code>${escapeHtml(post.slug)}</code>:</span>
  <span class="pill" :class="statusClass" x-text="statusText">${post.closed ? "closed" : "open"}</span>
  <button type="button" :disabled="busy" @click="toggle" x-text="buttonText">${post.closed ? "Open comments" : "Close comments"}</button>
</div>`
		: "";

	const rowsHtml = rows.length
		? rows
				.map(
					(c) => `
<li class="queue-row" x-data="queueRow"
    data-id="${escapeHtml(c.id)}"
    data-author-name="${escapeHtml(c.author_name ?? "")}"
    data-post-title="${escapeHtml(c.post_title || c.post_slug)}"
    x-show="!gone" x-transition.opacity
    :class="isCursor(id) ? 'row-cursor' : ''"
    @bulk-done.window="onBulkDone"
    @restore-row.window="onRestoreRow">
  <label class="queue-check"><input type="checkbox" aria-label="Select comment by ${escapeHtml(c.author_name ?? "(deleted user)")}" :value="id" x-model="selected" @click="onRowCheckClick" :disabled="busy"></label>
  <div>
    <div class="queue-head">
      ${authorLine(c, noteCounts.user[c.user_id] ?? 0, isAdmin)}
      <span><span class="pill ${c.status}">${c.status}</span>${verdictBadge(latestVerdicts.get(c.id))}${reportBadge(reportCounts[c.id] ?? 0)}${parentBadge(c.parent_id, backQs)}${replyHint(c)}${noteBadge(noteCounts.comment[c.id] ?? 0, "this comment")}</span>
    </div>
    <div class="md queue-body" x-ignore>${resanitizeBodyHtml(c.body_html, imageOrigin)}</div>
    <div class="muted queue-foot">${rowFoot(c, latestAudit.get(c.id), backQs)}</div>
  </div>
  <div class="queue-actions">${actionButtons(c, { reportedView: filters.reported, openReports: reportCounts[c.id] ?? 0 })}</div>
</li>`,
				)
				.join("")
		: `<li class="muted queue-empty">No comments match.</li>`;

	const allIds = rows.map((r) => r.id);
	const rowCtx = Object.fromEntries(
		rows.map((r) => [
			r.id,
			{
				name: r.author_name ?? "",
				post: r.post_title || r.post_slug,
				status: r.status,
				reported: (reportCounts[r.id] ?? 0) > 0,
			},
		]),
	);
	const pageCfg = dataConfig({
		allIds,
		rowCtx,
		rowActions: rowActionToasts(),
		reportedView: filters.reported,
		backQs,
		pendingCount: tabCounts?.pending ?? 0,
		reportedCount: tabCounts?.reported ?? 0,
	});
	const firstLink = hasCursor ? `<a href="/admin/queue${qs}">← First</a> ` : "";
	const nextHref = nextCursor
		? `/admin/queue${qs}${qs ? "&" : "?"}before=${encodeURIComponent(nextCursor)}`
		: null;
	const next =
		currentSort === "reported"
			? `<span class="muted">Top 50 most reported</span>`
			: nextHref
				? `${firstLink}<a href="${nextHref}">Next →</a>`
				: `${firstLink}<span class="muted">end</span>`;

	const bulkButtons = (() => {
		if (filters.reported) {
			return [
				`<button type="button" :disabled="bulkBusy" class="good" @click="bulkApproveAndDismiss">Keep &amp; dismiss</button>`,
				`<button type="button" :disabled="bulkBusy" class="good" @click="bulkApprove">Approve</button>`,
				`<button type="button" :disabled="bulkBusy" class="bad" @click="bulkSpam">Spam</button>`,
				`<button type="button" :disabled="bulkBusy" class="bad" @click="bulkDelete">Delete</button>`,
			];
		}
		switch (filters.status) {
			case "approved":
				return [
					`<button type="button" :disabled="bulkBusy" class="bad" @click="bulkSpam">Spam</button>`,
					`<button type="button" :disabled="bulkBusy" class="bad" @click="bulkDelete">Delete</button>`,
				];
			case "spam":
				return [
					`<button type="button" :disabled="bulkBusy" class="good" @click="bulkRestore">Restore</button>`,
					`<button type="button" :disabled="bulkBusy" class="bad" @click="bulkDelete">Delete</button>`,
				];
			case "deleted":
				return [
					`<button type="button" :disabled="bulkBusy" class="good" @click="bulkRestore">Restore</button>`,
				];
			default:
				return [
					`<button type="button" :disabled="bulkBusy" class="good" @click="bulkApprove">Approve</button>`,
					`<button type="button" :disabled="bulkBusy" class="bad" @click="bulkSpam">Spam</button>`,
					`<button type="button" :disabled="bulkBusy" class="bad" @click="bulkDelete">Delete</button>`,
				];
		}
	})().join("\n      ");
	const refreshHref = `/admin/queue${qs}`;
	const pageClearedRow = rows.length
		? `<li class="muted queue-empty" x-show="pageCleared" x-cloak>
  Page cleared.
  <a href="${refreshHref}">Refresh</a>${nextHref ? ` · <a href="${nextHref}">Next page →</a>` : ""}
</li>`
		: "";

	return `
<div x-data="queueModal"
     @open-reply.window="showReply"
     @reply-posted="closeReply">
<div x-data="queuePage" data-config="${pageCfg}"
     @keydown.window="onKey"
     @undo-row.window="undoRow"
     @undo-bulk.window="undoBulk"
     @bulk-done.window="onBulkDone">
<nav class="tabs" aria-label="Comment status">${tabs}</nav>
${filterBar}
${lifecycleBar}
<div class="card queue-card">
  <div class="queue-bar">
    <label><input type="checkbox" @change="toggleAll" :checked="allSelected">
      <span x-text="selectLabel">Select all</span></label>
    ${shortcutStrip()}
    <div class="bulk-actions" x-show="hasSelection" x-cloak>
      <input type="text" x-model="bulkReason" maxlength="300" placeholder="Reason (optional)" aria-label="Bulk action reason" class="bulk-reason">
      ${bulkButtons}
      <button type="button" :disabled="bulkBusy" class="bulk-clear" @click="clearSelection">Clear</button>
    </div>
  </div>
  <ul class="queue-list" role="list">${rowsHtml}${pageClearedRow}</ul>
  <div class="pager">${next}</div>
</div>
</div>
<dialog class="reply-modal" x-ref="replyDialog" aria-label="Reply to this comment"
        @cancel.prevent="closeReply"
        @click="onBackdropClick">
  <div class="reply-modal-inner">
    <h3 class="mt-0">Reply to this comment</h3>
    <template x-if="open">
${replyComposer({
	modName,
	closeModalOnPost: true,
})}
    </template>
    <p><button type="button" class="btn" @click="closeReply">Cancel</button></p>
  </div>
</dialog>
</div>`;
};
