import type {
	AdminComment,
	AuditRowWithAdmin,
	CommentStatus,
} from "../../db/queries";
import { identiconSvg } from "../../lib/identicon";
import { sanitizeForEmail as resanitizeBodyHtml } from "../../lib/markdown";
import { renderHostFilter } from "../components/host-filter";
import { replyComposer } from "../components/reply-composer";
import { escapeHtml, jsLiteral } from "../escape";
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

/**
 * Direct-reply count on a hidden comment. Deliberately no claim about what
 * readers see: the replies may be hidden too, and this cheap count can't tell.
 * Empty string otherwise.
 */
export const replyHint = (c: AdminComment): string => {
	const n = c.reply_count ?? 0;
	return (c.status === "spam" || c.status === "pending") && n > 0
		? ` <span class="pill" title="Direct replies to this comment, any status">↳ ${n} direct repl${n === 1 ? "y" : "ies"}</span>`
		: "";
};

/** Open-report count badge for a queue row. Empty string when zero. */
const reportBadge = (n: number): string =>
	n > 0
		? ` <span class="pill spam" title="${n} open report${n === 1 ? "" : "s"}">⚑ ${n}</span>`
		: "";

/**
 * Moderator-note count badge. Empty string when zero.
 *
 * The count, not the notes: the queue is a list of decisions to make, and the
 * badge's whole job is to say "someone already looked at this — read the
 * detail page before you act". Inlining bodies here would put another mod's
 * private reasoning on the screen a moderator skims fastest.
 */
const noteBadge = (n: number, about: string): string =>
	n > 0
		? ` <span class="pill note-badge" title="${n} moderator note${n === 1 ? "" : "s"} on ${about}">✎ ${n}</span>`
		: "";

/**
 * Note counts for the visible rows, keyed by the thing the note is about.
 * Two lookups because a row carries two targets: the comment in front of you
 * and the account that wrote it, and "this account has history" is the more
 * useful of the two to see before approving.
 */
export type QueueNoteCounts = {
	comment: Record<string, number>;
	user: Record<string, number>;
};

/**
 * The queue's keyboard shortcuts, in the order they're listed to the user:
 * keys, full description, and the short label the hint strip has room for.
 *
 * One list, three consumers: the hint strip above the list, the help
 * popover (the route hands QUEUE_SHORTCUTS to `layout` as `opts.shortcuts`),
 * and the `onKey` switch below. Splitting them is how a popover ends up
 * promising a key the page no longer handles.
 */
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

// Same keys the help popover lists, spelled out where the moderating
// happens — a shortcut nobody knows about is a shortcut nobody uses.
const shortcutStrip = (): string =>
	`<p class="muted shortcut-strip" x-show="selected.length === 0">${QUEUE_KEYS.map(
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
	/** The cross-status "reported" view (comments with open reader reports). */
	reported: boolean;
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
	const s = params.toString();
	return s ? `?${s}` : "";
};

// Who wrote it. Account-level badges sit next to the name, ahead of the
// comment-level ones, so the two kinds of note badge stay tellable apart.
const authorLine = (c: AdminComment, noteCount: number, isAdmin = true): string => {
	const avatar = c.author_avatar_url
		? `<img class="author-avatar" src="${escapeHtml(c.author_avatar_url)}" alt="" width="28" height="28">`
		: `<span class="author-avatar">${identiconSvg(c.user_id, 28)}</span>`;
	const badges: string[] = [];
	if (c.author_is_admin) badges.push('<span class="pill admin">admin</span>');
	if (c.author_is_banned) badges.push('<span class="pill banned">banned</span>');
	const inner = `${avatar}<span>${escapeHtml(c.author_name ?? "(deleted user)")}</span>`;
	const who = isAdmin
		? `<a class="queue-author" href="/admin/users/${escapeHtml(c.user_id)}">${inner}</a>`
		: `<span class="queue-author">${inner}</span>`;
	const exact = new Date(c.created_at).toISOString().slice(0, 16).replace("T", " ");
	return `${who}${badges.join("")}${noteBadge(noteCount, "this account")}
      <span class="muted queue-when" title="${escapeHtml(exact)} UTC">${escapeHtml(c.author_provider ?? "anon")} · ${relTime(c.created_at)}</span>`;
};

// Net vote score with up/down split. We render the net first (the value
// brigading mitigation cares about) and the raw counts after it so a mod
// scanning the queue can spot e.g. 50↑/49↓ noise.
const scoreFacts = (c: AdminComment): string => {
	const up = c.score_up ?? 0;
	const down = c.score_down ?? 0;
	const net = up - down;
	const cls = net > 0 ? "score-pos" : net < 0 ? "score-neg" : "muted";
	return `<span title="Vote score"><span class="score ${cls}">${net > 0 ? "+" : ""}${net}</span> ${up}↑ ${down}↓</span>`;
};

// Only http(s) page URLs get turned into a link. A stored post.url could in
// principle carry a javascript:/data: scheme; refusing to emit those as an
// href keeps the admin DOM safe (mirrors the markdown renderer's URL allowlist).
const isHttpUrl = (u: string | null | undefined): u is string =>
	typeof u === "string" && /^https?:\/\//i.test(u);

// Which post, and which comment. The title links back to the page the comment
// lives on (new tab) when we have a usable URL; otherwise it is plain text.
// Host and slug are in the tooltip: a long slug must not set the row height.
const rowFoot = (c: AdminComment, audit: AuditRowWithAdmin | undefined): string => {
	const label = escapeHtml(c.post_title || c.post_slug);
	const where = escapeHtml(`${c.host} · ${c.post_slug}`);
	const post = isHttpUrl(c.post_url)
		? `<a href="${escapeHtml(c.post_url)}" target="_blank" rel="noopener noreferrer nofollow" title="${where} (opens in a new tab)">${label} ↗</a>`
		: `<span title="${where}">${label}</span>`;
	return `<span class="queue-post">on ${post}</span>
      <span class="queue-facts">${scoreFacts(c)}
        <a href="/admin/comments/${encodeURIComponent(c.id)}">Details</a>
        <button type="button" class="copy-id" title="Copy comment ID"
          @click="navigator.clipboard.writeText(${jsLiteral(c.id)}); $dispatch('toast',{text:'ID copied'})">Copy ID</button>
        ${auditStrip(audit)}</span>`;
};

// Opening the reply modal carries the row's saved-reply variable context
// ({name}, {post}) alongside the id. The values live in the card scope's
// `rowCtx` map rather than being inlined here, because the keyboard shortcut
// opens the same modal from a cursor position with no row element in hand.
const openReply = (id: string): string => `openReply(${jsLiteral(id)})`;

/**
 * The lifecycle transitions a row offers, per current status, with the toast
 * each one earns.
 *
 * One table because the row's buttons and the keyboard shortcuts are two
 * consumers of the same rule, and drift between them is silent: `a` on an
 * already-approved comment re-audits it and fires a second approval webhook,
 * `s` on a deleted one quietly turns it into spam. The buttons render from
 * this; the browser handler gets the same table serialized into its scope.
 */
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

/** `{ [status]: { [action]: toast } }` — the browser copy of ROW_ACTIONS. */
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
			`<button :disabled="busy" class="${action === "approve" ? "good" : "bad"}" data-id="${escapeHtml(c.id)}" data-action="${action}" data-toast="${escapeHtml(toast)}" @click="runRowAct($el.dataset, v => { busy = v; })">${label}</button>`,
	);
	const parts: string[] = [];
	if (
		opts.reportedView &&
		(opts.openReports ?? 0) > 0 &&
		(c.status === "approved" || c.status === "pending")
	) {
		parts.push(
			`<button :disabled="busy" class="good" data-id="${escapeHtml(c.id)}" data-action="approve_and_dismiss" data-toast="Kept &amp; reports dismissed" @click="runRowAct($el.dataset, v => { busy = v; })">Keep &amp; dismiss</button>`,
		);
	}
	// Reply opens the free-text composer — mods only see it on
	// approved/pending comments. No point replying to deleted/spam.
	if (c.status !== "deleted" && c.status !== "spam") {
		parts.push(
			`<button :disabled="busy" @click="${openReply(c.id)}">Reply</button>`,
		);
	}
	// Pin lives outside ROW_ACTIONS on purpose: that table is status-keyed and
	// drives keyboard shortcuts plus `bulk-done` row removal, and a pinned row
	// must stay put. Reload so the label flips.
	if (c.status === "approved" && c.parent_id === null) {
		const verb = c.pinned_at != null ? "unpin" : "pin";
		parts.push(
			`<button :disabled="busy" @click="busy=true; act(${jsLiteral(c.id)},${jsLiteral(verb)}).then(()=>location.reload()).catch(e=>$dispatch('toast',{text:e.message||'Action failed',kind:'bad'})).finally(()=>busy=false)">${verb === "pin" ? "Pin" : "Unpin"}</button>`,
		);
	}
	// A pending row leads with the decision; a published one is mostly replied
	// to, so its destructive buttons go last.
	return (c.status === "pending"
		? [...moderate, ...parts]
		: [...parts, ...moderate]
	).join("");
};

/**
 * Per-post comment-lifecycle state, surfaced only when the queue is filtered
 * down to a single post_slug. Drives the "Close / Open comments" toggle.
 */
export type PostLifecycle = { slug: string; closed: boolean };

const tabCountBadge = (n: number | undefined): string => {
	if (!n || n <= 0) return "";
	return ` <span class="tab-count">${n >= 100 ? "99+" : n}</span>`;
};

const tabLink = (
	href: string,
	status: string,
	active: boolean,
	count?: number,
): string =>
	`<a class="tab${active ? " active" : ""}" href="${href}"${active ? ' aria-current="page"' : ""}>${status}${tabCountBadge(count)}</a>`;

export const renderQueue = (
	rows: AdminComment[],
	filters: QueueFilters,
	nextCursor: string | null,
	latestAudit: Map<string, AuditRowWithAdmin> = new Map(),
	hosts: string[] = [],
	post: PostLifecycle | null = null,
	reportCounts: Record<string, number> = {},
	/** Signed-in moderator's display name, shown as the reply composer's identity. */
	modName = "",
	noteCounts: QueueNoteCounts = { comment: {}, user: {} },
	/** imageOriginFor(env): bucket images in bodies stay visible. */
	imageOrigin?: string,
	isAdmin = true,
	hasCursor = false,
	tabCounts?: { pending: number; reported: number },
): string => {
	const statusTabs = ["all", "approved", "pending", "spam", "deleted"]
		.map((s) => {
			// Status tabs preserve every other active filter — clicking
			// "spam" while a search is active should keep the search.
			const tabFilters = {
				...filters,
				reported: false,
				status: s as QueueFilters["status"],
			};
			const href = `/admin/queue${queryString(tabFilters)}`;
			const active = !filters.reported && s === filters.status;
			return tabLink(href, s, active, s === "pending" ? tabCounts?.pending : undefined);
		})
		.join("");
	// Cross-status "reported" tab — its own filter dimension, not a status.
	const reportedHref = `/admin/queue${queryString({ ...filters, reported: true })}`;
	const tabs =
		statusTabs + tabLink(reportedHref, "reported", filters.reported, tabCounts?.reported);

	// Everything but the search box folds behind a button on phones, and starts
	// unfolded when one of those filters is what's narrowing the list.
	const hasMoreFilters = Boolean(
		filters.post_slug ||
			filters.user_id ||
			filters.from ||
			filters.to ||
			filters.host,
	);
	const hasFilters = Boolean(filters.q || hasMoreFilters);
	// Submitting the filter form (or clearing) must keep the active tab. The
	// reported view is its own dimension, so carry it through as a hidden field
	// and point "clear" back at it; otherwise the form would silently drop the
	// user out of the reported tab and into the status view.
	const tabHidden = filters.reported
		? `<input type="hidden" name="reported" value="1">`
		: `<input type="hidden" name="status" value="${escapeHtml(filters.status)}">`;
	const clearHref = filters.reported
		? "/admin/queue?reported=1"
		: `/admin/queue?status=${escapeHtml(filters.status)}`;
	const filterBar = `
<form class="filter-bar queue-filters" method="get" action="/admin/queue" x-data="{ more: ${hasMoreFilters} }">
  ${tabHidden}
  <label class="filter-search">Search comments
    <input type="text" name="q" placeholder="Words in the comment" value="${escapeHtml(filters.q)}"></label>
  <button type="button" class="filter-toggle" aria-controls="queue-more-filters" :aria-expanded="more" @click="more = !more">Filters</button>
  <div class="filter-more" id="queue-more-filters" :class="more && 'open'">
    <label>Post
      <input type="text" name="post_slug" placeholder="post slug" value="${escapeHtml(filters.post_slug)}"></label>
    <label>Domain
      ${renderHostFilter({ hosts, selected: filters.host })}</label>
    <label>From (UTC)
      <input type="date" name="from" value="${escapeHtml(filters.from)}"></label>
    <label>To (UTC, inclusive)
      <input type="date" name="to" value="${escapeHtml(filters.to)}"></label>
    ${filters.user_id ? `<input type="hidden" name="user_id" value="${escapeHtml(filters.user_id)}"><span class="muted">user: <code>${escapeHtml(filters.user_id)}</code></span>` : ""}
    <button type="submit">Filter</button>
    ${hasFilters ? `<a href="${clearHref}" class="muted">clear</a>` : ""}
  </div>
</form>`;

	// Per-post freeze toggle. Only meaningful when the queue is scoped to one
	// post (a global flag/auto-close still applies on top of this; this controls
	// only the manual per-post `closed` column). Mod-gated server-side.
	const lifecycleBar = post
		? `
<div class="filter-bar post-lifecycle" x-data="{ closed: ${post.closed ? "true" : "false"}, busy: false,
  async toggle() {
    this.busy = true;
    try {
      const r = await fetch('/admin/api/posts/close', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ slug: ${jsLiteral(post.slug)}, closed: !this.closed }),
      });
      this.checkAuth(r);
      if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error || ('Failed: ' + r.status)); }
      const j = await r.json();
      this.closed = !!j.closed;
      this.$dispatch('toast', { text: this.closed ? 'Comments closed for this thread' : 'Comments reopened for this thread' });
    } catch (e) {
      this.$dispatch('toast', { text: e.message || 'Action failed', kind: 'bad' });
    } finally { this.busy = false; }
  }
}">
  <span class="muted">thread <code>${escapeHtml(post.slug)}</code>:</span>
  <span class="pill" :class="closed ? 'spam' : 'approved'" x-text="closed ? 'closed' : 'open'"></span>
  <button :disabled="busy" @click="toggle()" x-text="closed ? 'Open comments' : 'Close comments'"></button>
</div>`
		: "";

	const rowsHtml = rows.length
		? rows
				.map(
					(c) => `
<li class="queue-row" x-data="{ busy: false, gone: false }"
    x-show="!gone" x-transition.opacity
    :class="allIds[cursor] === ${jsLiteral(c.id)} ? 'row-cursor' : ''"
    @bulk-done.window="if ($event.detail.ids.includes(${jsLiteral(c.id)})) gone = true"
    @restore-row.window="if ($event.detail.id === ${jsLiteral(c.id)}) gone = false">
  <label class="queue-check"><input type="checkbox" aria-label="Select comment by ${escapeHtml(c.author_name ?? "(deleted user)")}" :value="${jsLiteral(c.id)}" x-model="selected" :disabled="busy"></label>
  <div>
    <div class="queue-head">
      ${authorLine(c, noteCounts.user[c.user_id] ?? 0, isAdmin)}
      <span><span class="pill ${c.status}">${c.status}</span>${reportBadge(reportCounts[c.id] ?? 0)}${replyHint(c)}${noteBadge(noteCounts.comment[c.id] ?? 0, "this comment")}</span>
    </div>
    <div class="md queue-body" x-ignore>${resanitizeBodyHtml(c.body_html, imageOrigin)}</div>
    <div class="muted queue-foot">${rowFoot(c, latestAudit.get(c.id))}</div>
  </div>
  <div class="queue-actions">${actionButtons(c, { reportedView: filters.reported, openReports: reportCounts[c.id] ?? 0 })}</div>
</li>`,
				)
				.join("")
		: `<li class="muted queue-empty">No comments match.</li>`;

	const allIds = rows.map((r) => r.id);
	// Saved-reply variable context per row: the author's display name and the
	// post's human title (slug when the crawler never gave us one). Kept as a
	// map keyed by comment id so both the Reply button and the keyboard
	// shortcut resolve it the same way.
	//
	// Built literal-by-literal through jsLiteral rather than JSON.stringify'd
	// whole: unlike `allIds` these values are user-authored (a display name, a
	// page <title>), and JSON.stringify leaves `<`, `>` and U+2028/U+2029 raw
	// inside what becomes executable JS. See tests/admin-js-context-escaping.
	const rowCtx = `{${rows
		.map(
			(r) =>
				`${jsLiteral(r.id)}: { name: ${jsLiteral(r.author_name ?? "")}, post: ${jsLiteral(r.post_title || r.post_slug)}, status: ${jsLiteral(r.status)} }`,
		)
		.join(", ")}}`;

	const qs = queryString(filters);
	const firstLink = hasCursor ? `<a href="/admin/queue${qs}">← First</a> ` : "";
	const nextHref = nextCursor
		? `/admin/queue${qs}${qs ? "&" : "?"}before=${encodeURIComponent(nextCursor)}`
		: null;
	const next = nextHref
		? `${firstLink}<a href="${nextHref}">Next →</a>`
		: `${firstLink}<span class="muted">end</span>`;

	const bulkButtons = (() => {
		if (filters.reported) {
			return [
				`<button :disabled="bulkBusy" class="good" @click="bulk('approve')">Approve</button>`,
				`<button :disabled="bulkBusy" class="bad" @click="bulk('spam')">Spam</button>`,
				`<button :disabled="bulkBusy" class="bad" @click="bulk('delete')">Delete</button>`,
			];
		}
		switch (filters.status) {
			case "approved":
				return [
					`<button :disabled="bulkBusy" class="bad" @click="bulk('spam')">Spam</button>`,
					`<button :disabled="bulkBusy" class="bad" @click="bulk('delete')">Delete</button>`,
				];
			case "spam":
				return [
					`<button :disabled="bulkBusy" class="good" @click="bulk('restore')">Restore</button>`,
					`<button :disabled="bulkBusy" class="bad" @click="bulk('delete')">Delete</button>`,
				];
			case "deleted":
				return [
					`<button :disabled="bulkBusy" class="good" @click="bulk('restore')">Restore</button>`,
				];
			default:
				return [
					`<button :disabled="bulkBusy" class="good" @click="bulk('approve')">Approve</button>`,
					`<button :disabled="bulkBusy" class="bad" @click="bulk('spam')">Spam</button>`,
					`<button :disabled="bulkBusy" class="bad" @click="bulk('delete')">Delete</button>`,
				];
		}
	})().join("\n      ");
	const refreshHref = `/admin/queue${qs}`;
	const pageClearedRow = rows.length
		? `<li class="muted queue-empty" x-show="allIds.length > 0 && liveIds().length === 0" x-cloak>
  Page cleared.
  <a href="${refreshHref}">Refresh</a>${nextHref ? ` · <a href="${nextHref}">Next page →</a>` : ""}
</li>`
		: "";

	return `
<nav class="tabs" aria-label="Comment status">${tabs}</nav>
${filterBar}
${lifecycleBar}
<div x-data="{
  open: false,
  commentId: null,
  authorName: '',
  postTitle: '',
  lastTrigger: null,
  showReply(d) {
    this.lastTrigger = document.activeElement;
    this.commentId = d.id;
    this.authorName = d.name || '';
    this.postTitle = d.post || '';
    this.open = true;
    this.$nextTick(() => {
      const dlg = this.$refs.replyDialog;
      if (dlg && !dlg.open && typeof dlg.showModal === 'function') dlg.showModal();
      const ta = dlg && dlg.querySelector('textarea');
      if (ta) ta.focus();
    });
  },
  closeReply() {
    const dlg = this.$refs.replyDialog;
    if (dlg && dlg.open && typeof dlg.close === 'function') dlg.close();
    this.open = false;
    const prev = this.lastTrigger;
    this.lastTrigger = null;
    if (prev && prev.isConnected && typeof prev.focus === 'function') prev.focus();
  }
}"
@open-reply.window="showReply($event.detail)"
@reply-posted="closeReply()">
<div class="card queue-card" x-data="{
  selected: [],
  bulkBusy: false,
  allIds: ${escapeHtml(JSON.stringify(allIds))},
  rowCtx: ${rowCtx},
  rowActions: ${escapeHtml(JSON.stringify(rowActionToasts()))},
  cursor: -1,
  done: {},
  openReply(id) {
    const ctx = this.rowCtx[id] || {};
    this.$dispatch('open-reply', { id: id, name: ctx.name || '', post: ctx.post || '' });
  },
  // --- keyboard driving ------------------------------------------------
  // The cursor is an index into allIds, not a DOM pointer: rows leave the
  // list by going x-show=false, so 'the next row' means the next index
  // this page hasn't already acted on, not the next visible row.
  nextLive(from, dir) {
    for (let i = from; i >= 0 && i < this.allIds.length; i += dir) {
      if (!this.done[this.allIds[i]]) return i;
    }
    return -1;
  },
  move(dir) {
    const start = this.cursor < 0 ? (dir > 0 ? 0 : this.allIds.length - 1) : this.cursor + dir;
    const next = this.nextLive(start, dir);
    if (next < 0) return;
    this.cursor = next;
    const row = this.$el.querySelectorAll('.queue-row')[next];
    if (row && row.scrollIntoView) row.scrollIntoView({ block: 'nearest' });
  },
  advance() {
    const fwd = this.nextLive(this.cursor + 1, 1);
    this.cursor = fwd >= 0 ? fwd : this.nextLive(this.cursor - 1, -1);
  },
  canUndo(action, res) {
    return action !== 'delete' && action !== 'approve_and_dismiss' && res && res.prev_status && res.prev_status !== 'deleted' && res.prev_status !== res.status;
  },
  keyAct(action) {
    const id = this.allIds[this.cursor];
    if (!id || this.done[id]) return;
    // The row's own buttons suppress transitions that don't apply to its
    // status; a shortcut that didn't would be the only way to re-approve an
    // approved comment or spam a deleted one. Same table, same answer.
    const ctx = this.rowCtx[id] || {};
    const label = (this.rowActions[ctx.status] || {})[action];
    if (!label) {
      this.$dispatch('toast', { text: 'Cannot ' + action + ' a comment that is already ' + ctx.status, kind: 'bad' });
      return;
    }
    if (action === 'delete' && !confirm('Delete this comment?')) return;
    // Marked done up front so a fast repeat can't fire twice on one row;
    // rolled back if the request fails, which also puts the cursor's path
    // back the way it was.
    this.done[id] = true;
    this.act(id, action).then(res => {
      const undo = this.canUndo(action, res)
        ? { label: 'Undo', event: 'undo-row', detail: { id, prevStatus: res.prev_status, expectedStatus: res.status } }
        : undefined;
      this.$dispatch('toast', undo ? { text: label, undo } : { text: label });
      this.$dispatch('bulk-done', { ids: [id] });
      this.advance();
    }).catch(e => {
      this.done[id] = false;
      this.$dispatch('toast', { text: e.message || 'Action failed', kind: 'bad' });
    });
  },
  undoRow(d) {
    const map = { pending: 'requeue', approved: 'restore', spam: 'spam' };
    const rev = map[d && d.prevStatus];
    if (!rev || !d.id) return;
    this.act(d.id, rev, d.expectedStatus).then(() => {
      delete this.done[d.id];
      this.$dispatch('restore-row', { id: d.id });
      this.$dispatch('toast', { text: 'Undone' });
    }).catch(e => {
      this.$dispatch('toast', { text: e.message || 'Undo failed', kind: 'bad' });
    });
  },
  keySelect() {
    const id = this.allIds[this.cursor];
    if (!id || this.done[id]) return;
    const i = this.selected.indexOf(id);
    if (i >= 0) this.selected.splice(i, 1);
    else this.selected.push(id);
  },
  keyOpen() {
    const id = this.allIds[this.cursor];
    if (!id) return;
    location.href = '/admin/comments/' + encodeURIComponent(id);
  },
  keyReply() {
    const id = this.allIds[this.cursor];
    if (!id) return;
    const ctx = this.rowCtx[id] || {};
    if (ctx.status === 'deleted' || ctx.status === 'spam') {
      this.$dispatch('toast', { text: 'Nothing to reply to on a ' + ctx.status + ' comment', kind: 'bad' });
      return;
    }
    this.openReply(id);
  },
  onKey(e) {
    // A shortcut that fires while someone is typing a search term is worse
    // than no shortcut at all, so the filter inputs, the reply composer and
    // any open modal all keep the keyboard to themselves. Modifier combos
    // belong to the browser.
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (this.open) return;
    const t = e.target;
    if (t && t.closest && t.closest('input, textarea, select, [contenteditable]')) return;
    if (e.key === 'Escape') { this.cursor = -1; return; }
    if (e.key === 'j') { e.preventDefault(); this.move(1); return; }
    if (e.key === 'k') { e.preventDefault(); this.move(-1); return; }
    if (this.cursor < 0) return;
    if (e.key === 'a') { e.preventDefault(); this.keyAct('approve'); }
    else if (e.key === 's') { e.preventDefault(); this.keyAct('spam'); }
    else if (e.key === 'd') { e.preventDefault(); this.keyAct('delete'); }
    else if (e.key === 'r') { e.preventDefault(); this.keyReply(); }
    else if (e.key === 'x') { e.preventDefault(); this.keySelect(); }
    else if (e.key === 'o') { e.preventDefault(); this.keyOpen(); }
  },
  toggleAll(e) {
    this.selected = e.target.checked ? this.liveIds() : [];
  },
  liveIds() {
    return this.allIds.filter(i => !this.done[i]);
  },
  act(id, action, expectedStatus) {
    const payload = expectedStatus ? { action, expected_status: expectedStatus } : { action };
    return fetch('/admin/api/comments/' + id, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }).then(async r => {
      this.checkAuth(r);
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        if (r.status === 409) throw new Error('Comment changed since page load — refresh');
        throw new Error(j.error || ('action failed: ' + r.status));
      }
      return j;
    });
  },
  // Hiding the row is bulk-done's job, not a local gone=true: the card
  // listens for the same event to mark the id spent, and the keyboard cursor
  // reads that map to decide what to skip.
  runRowAct(ds, setBusy) {
    const id = ds.id;
    const action = ds.action;
    const text = ds.toast;
    if (action === 'delete' && !confirm('Delete this comment?')) return;
    setBusy(true);
    return this.act(id, action).then(res => {
      const undo = this.canUndo(action, res)
        ? { label: 'Undo', event: 'undo-row', detail: { id, prevStatus: res.prev_status, expectedStatus: res.status } }
        : undefined;
      this.$dispatch('toast', undo ? { text, undo } : { text });
      this.$dispatch('bulk-done',{ids:[id]});
    }).catch(e => {
      this.$dispatch('toast', { text: e.message || 'Action failed', kind: 'bad' });
    }).finally(() => { setBusy(false); });
  },
  bulk(action) {
    const ids = this.selected.filter(i => !this.done[i]);
    if (ids.length === 0) return;
    if (!confirm(action + ' ' + ids.length + ' comment(s)?')) return;
    this.bulkBusy = true;
    return fetch('/admin/api/comments/bulk', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids, action }),
    }).then(r => {
      this.checkAuth(r);
      if (!r.ok) throw new Error('bulk action failed: ' + r.status);
      return r.json();
    }).then(j => {
      const doneIds = (j && Array.isArray(j.touched)) ? j.touched : ids;
      const skipped = ids.length - doneIds.length;
      if (skipped > 0) {
        this.$dispatch('toast', { text: action + ' ' + doneIds.length + ' of ' + ids.length + ' — ' + skipped + ' unchanged or failed', kind: 'bad' });
      } else {
        this.$dispatch('toast', { text: action + ' ' + doneIds.length + ' comment(s)' });
      }
      this.$dispatch('bulk-done', { ids: doneIds });
    }).catch(e => {
      this.$dispatch('toast', { text: e.message || 'Bulk failed', kind: 'bad' });
    }).finally(() => { this.bulkBusy = false; });
  }
}" @keydown.window="onKey($event)"
   @undo-row.window="undoRow($event.detail)"
   @bulk-done.window="$event.detail.ids.forEach(i => { done[i] = true; }); selected = selected.filter(i => !done[i]);">
  <div class="queue-bar">
    <label><input type="checkbox" @change="toggleAll($event)" :checked="liveIds().length > 0 && selected.length === liveIds().length">
      <span x-text="selected.length ? selected.length + ' selected' : 'Select all'">Select all</span></label>
    ${shortcutStrip()}
    <div class="bulk-actions" x-show="selected.length > 0" x-cloak>
      ${bulkButtons}
      <button :disabled="bulkBusy" class="bulk-clear" @click="selected = []">Clear</button>
    </div>
  </div>
  <ul class="queue-list" role="list">${rowsHtml}${pageClearedRow}</ul>
  <div class="pager">${next}</div>
</div>
<dialog class="reply-modal" x-ref="replyDialog" aria-label="Reply to this comment"
        @cancel.prevent="closeReply()"
        @click="if ($event.target === $el) closeReply()">
  <div class="reply-modal-inner">
    <h3 style="margin-top:0">Reply to this comment</h3>
    <!-- x-if rather than x-show so each open mounts a fresh composer: closing
         the modal must not leave last time's draft, preview or notify choice
         sitting in the next reply. -->
    <template x-if="open">
${replyComposer({
	commentIdExpr: "commentId",
	modName,
	// Same wrapper scope as commentId: whichever row opened the modal.
	authorNameExpr: "authorName",
	postTitleExpr: "postTitle",
	// The composer has its own Alpine scope, so assigning `open` there would
	// create a new property on the child instead of closing the modal. Bubble an
	// event to the wrapper's @reply-posted handler instead.
	onPosted: "this.$dispatch('reply-posted');",
})}
    </template>
    <p><button type="button" class="btn" @click="closeReply()">Cancel</button></p>
  </div>
</dialog>
</div>`;
};
