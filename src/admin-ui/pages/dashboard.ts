import type { Bindings } from "../../index";
import type {
	AdminStats,
	CommentsByHostRow,
	SpamRate,
	TimelinePoint,
	TopCommenter,
	TopPost,
} from "../../db/queries";
import { spamSummary } from "../components/spam-summary";
import type {
	ResolvedFlags,
	ResolvedNumbers,
	ResolvedStrings,
	ResolvedTexts,
} from "../../lib/settings";
import { identiconSvg } from "../../lib/identicon";
import { publicBaseUrl } from "../../lib/public-base";
import { barChartSvg } from "../charts";
import { dataConfig, escapeHtml, isHttpsUrl } from "../escape";

export type DashboardData = {
	stats: AdminStats;
	timeline: TimelinePoint[];
	top_posts: TopPost[];
	top_commenters: TopCommenter[];
	oldest_pending: { id: string; created_at: number } | null;
	spam_rate: SpamRate;
	by_host: CommentsByHostRow[];
	open_reported_comments?: number;
	range_days?: 7 | 30 | 90;
};

const relAge = (ts: number, now: number = Date.now()): string => {
	const diff = Math.max(0, now - ts);
	const m = Math.floor(diff / 60_000);
	if (m < 1) return "just now";
	if (m < 60) return `${m}m`;
	const h = Math.floor(m / 60);
	if (h < 24) return `${h}h`;
	const d = Math.floor(h / 24);
	const hRem = h % 24;
	return hRem ? `${d}d ${hRem}h` : `${d}d`;
};

const topPostsList = (posts: TopPost[]): string => {
	if (posts.length === 0)
		return '<li class="muted">No approved comments yet.</li>';
	return posts
		.map((p) => {
			const label = p.title?.trim() || p.post_slug;
			const href = `/admin/queue?status=all&post_slug=${encodeURIComponent(p.post_slug)}`;
			return `<li><a href="${href}">${escapeHtml(label)}</a> <span class="muted">· ${p.count}</span></li>`;
		})
		.join("");
};

const topCommentersList = (
	commenters: TopCommenter[],
	isAdmin = true,
): string => {
	if (commenters.length === 0)
		return '<li class="muted">No approved comments yet.</li>';
	return commenters
		.map((u) => {
			const avatar = isHttpsUrl(u.avatar_url)
				? `<img class="author-avatar" src="${escapeHtml(u.avatar_url)}" alt="" width="20" height="20">`
				: `<span class="author-avatar avatar-20">${identiconSvg(u.user_id, 20)}</span>`;
			const inner = `${avatar}${escapeHtml(u.name)}`;
			const author = isAdmin
				? `<a class="inline-check-gap" href="/admin/users/${escapeHtml(u.user_id)}">${inner}</a>`
				: `<span class="inline-check-gap">${inner}</span>`;
			return `<li>${author} <span class="muted">· ${u.count}</span></li>`;
		})
		.join("");
};

const oldestPendingCell = (
	oldest: { id: string; created_at: number } | null,
): string => {
	if (!oldest)
		return '<div class="muted">No pending comments.</div>';
	return `<a href="/admin/comments/${escapeHtml(oldest.id)}">${relAge(oldest.created_at)} ago</a>`;
};

const spamRatePct = (r: SpamRate): string => {
	if (r.total === 0) return "—";
	const pct = (r.spam / r.total) * 100;
	return `${pct.toFixed(1)}%`;
};

const HOSTS_VISIBLE = 10;

const byHostPanel = (rows: CommentsByHostRow[]): string => {
	if (rows.length === 0)
		return `<div class="card"><h3>Comments by domain</h3><div class="muted">No comments yet.</div></div>`;
	const visible = rows.slice(0, HOSTS_VISIBLE);
	const overflow = rows.length - visible.length;
	const trs = visible
		.map((r) => {
			const rate = r.total > 0 ? ((r.spam / r.total) * 100).toFixed(1) : "0.0";
			const href = `/admin/queue?status=all&host=${encodeURIComponent(r.host)}`;
			return `
<tr>
  <td><a href="${href}"><code>${escapeHtml(r.host)}</code></a></td>
  <td>${r.total}</td>
  <td>${r.pending}</td>
  <td>${r.spam}</td>
  <td class="muted">${rate}%</td>
</tr>`;
		})
		.join("");
	const more = overflow > 0
		? `<div class="muted fs-md mt-2">…and ${overflow} more domain${overflow === 1 ? "" : "s"}</div>`
		: "";
	return `
<div class="card">
  <h3>Comments by domain</h3>
  <div class="table-wrap"><table>
    <thead><tr>
      <th>Host</th><th>Total</th><th>Pending</th><th>Spam</th><th>Spam %</th>
    </tr></thead>
    <tbody>${trs}</tbody>
  </table></div>
  ${more}
</div>`;
};

const embedOrigin = (env: Bindings): string =>
	publicBaseUrl(env) ?? "https://comments.example.com";

const EMBED_LANGS = [
	"",
	"en",
	"ar",
	"de",
	"es",
	"fr",
	"it",
	"ja",
	"nb",
	"nl",
	"pl",
	"pt",
	"ru",
	"zh-Hans",
	"zh-Hant",
] as const;

const embedCard = (env: Bindings, collapsed = false): string => {
	const rawOrigin = embedOrigin(env);
	const origin = escapeHtml(rawOrigin);
	const cfg = dataConfig({ origin: rawOrigin });
	const snippet = `&lt;div id="garrul" data-slug="YOUR_PAGE_SLUG" data-api="${origin}"&gt;&lt;/div&gt;
&lt;script src="${origin}/embed.js" defer&gt;&lt;/script&gt;`;
	const langOpts = EMBED_LANGS.map(
		(l) => `<option value="${l}">${l === "" ? "Auto (site default)" : l}</option>`,
	).join("");
	const inner = `
  <div class="card-head">
    ${collapsed ? "" : "<h3>Embed on your site</h3>"}
    <button type="button" class="btn btn-secondary" :disabled="hasSlugError" @click="copy">Copy</button>
  </div>
  <p class="muted">Paste this where comments should appear. Set <code>data-slug</code> to a stable per-page id.</p>
  <div class="filter-bar mb-2">
    <label>Slug
      <input type="text" x-model="slug" maxlength="200" placeholder="YOUR_PAGE_SLUG" aria-label="Post slug"></label>
    <label>Mode
      <select x-model="mode" aria-label="Embed mode">
        <option value="thread">Comments thread</option>
        <option value="reactions">Reactions bar only</option>
      </select></label>
    <label>Language
      <select x-model="lang" aria-label="Widget language">${langOpts}</select></label>
    <label class="inline-check">
      <input type="checkbox" x-model="lazy"> Lazy-load (IntersectionObserver)
    </label>
  </div>
  <p class="text-bad fs-sm mt-1" x-show="hasSlugError" x-cloak x-text="slugError"></p>
  <pre class="embed-snippet" x-ref="embed"><code x-text="snippet">${snippet}</code></pre>
  <p class="muted">Want a different look? The <a href="https://garrul.com/theme" target="_blank" rel="noopener">theme builder</a> previews presets and colors on the real widget and hands you the snippet to paste next to this one.</p>`;
	if (collapsed) {
		return `
<details class="card" x-data="embedCopy" data-config="${cfg}">
  <summary class="cursor-pointer fw-bold">Embed on your site</summary>
  <div class="mt-3">${inner}</div>
</details>`;
	}
	return `<div class="card" x-data="embedCopy" data-config="${cfg}">${inner}</div>`;
};

export const renderDashboard = (
	data: DashboardData,
	env: Bindings,
	flags: ResolvedFlags,
	numbers: ResolvedNumbers,
	strings: ResolvedStrings,
	texts: ResolvedTexts,
	isAdmin = true,
): string => {
	const { stats, timeline, top_posts, top_commenters, oldest_pending, spam_rate, by_host } = data;
	const openReported = data.open_reported_comments ?? 0;
	const openReportedLabel = openReported >= 100 ? "99+" : String(openReported);
	const settingsHint = isAdmin ? ` See <a href="/admin/settings#moderation">Settings</a> to change.` : "";
	const usersTile = isAdmin
		? `<a class="stat" href="/admin/users"><div class="v">${stats.total_users}</div><div class="l">users</div></a>`
		: `<div class="stat"><div class="v">${stats.total_users}</div><div class="l">users</div></div>`;
	const bannedTile = isAdmin
		? `<a class="stat${stats.banned_users > 0 ? " bad" : ""}" href="/admin/users?banned=yes"><div class="v">${stats.banned_users}</div><div class="l">banned</div></a>`
		: `<div class="stat${stats.banned_users > 0 ? " bad" : ""}"><div class="v">${stats.banned_users}</div><div class="l">banned</div></div>`;
	const range: 7 | 30 | 90 =
		data.range_days === 7 || data.range_days === 90 ? data.range_days : 30;
	const rangeLinks = ([7, 30, 90] as const)
		.map((d) =>
			d === range
				? `<a class="pill active" href="/admin?range=${d}" aria-current="page">${d}d</a>`
				: `<a class="pill" href="/admin?range=${d}">${d}d</a>`,
		)
		.join(" ");
	const hasComments = stats.total_comments > 0;
	return `
<div class="card">
  <h2>Overview</h2>
  <div class="stat-grid">
    <a class="stat accent" href="/admin/queue?status=all"><div class="v">${stats.total_comments}</div><div class="l">total comments</div></a>
    <a class="stat${stats.pending_comments > 0 ? " warn" : ""}" href="/admin/queue?status=pending"><div class="v">${stats.pending_comments}</div><div class="l">pending</div></a>
    <a class="stat${openReported > 0 ? " warn" : ""}" href="/admin/queue?reported=1"><div class="v">${openReportedLabel}</div><div class="l">open reports</div></a>
    <a class="stat${stats.spam_comments > 0 ? " bad" : ""}" href="/admin/queue?status=spam"><div class="v">${stats.spam_comments}</div><div class="l">spam</div></a>
    ${usersTile}
    ${bannedTile}
    <div class="stat">
      <div class="v fs-lg">${oldestPendingCell(oldest_pending)}</div>
      <div class="l">oldest pending</div>
    </div>
    <div class="stat">
      <div class="v">${spamRatePct(spam_rate)}</div>
      <div class="l">spam rate (${range}d)</div>
    </div>
  </div>
  <p class="muted">Anti-spam: ${spamSummary(env, flags, numbers, strings, texts)}.${settingsHint}</p>
</div>

${hasComments ? "" : embedCard(env, false)}

<div class="card">
  <div class="card-head">
    <h3>Comments per day (last ${range} days)</h3>
    <nav aria-label="Dashboard date range">${rangeLinks}</nav>
  </div>
  <p class="muted chart-lead">Comments received each UTC day. Hover a bar for the date and count, or click to open that day in the queue.</p>
  ${barChartSvg(timeline, (day) => `/admin/queue?status=all&from=${day}&to=${day}`)}
</div>

<div class="dash-cols">
  <div class="card">
    <h3>Top posts (${range}d)</h3>
    <ul class="dash-list">${topPostsList(top_posts)}</ul>
  </div>
  <div class="card">
    <h3>Top commenters (${range}d)</h3>
    <ul class="dash-list">${topCommentersList(top_commenters, isAdmin)}</ul>
  </div>
</div>

${byHostPanel(by_host)}

<div class="card">
  <h3>Quick actions</h3>
  <ul>
    <li><a href="/admin/queue?status=pending">Review ${stats.pending_comments} pending comment(s)</a></li>
    ${openReported > 0 ? `<li><a href="/admin/queue?reported=1">Review ${openReportedLabel} reported comment(s)</a></li>` : ""}
    <li><a href="/admin/queue?status=spam">Inspect spam folder</a></li>
    ${isAdmin ? '<li><a href="/admin/audit">Audit log</a></li>\n    <li><a href="/admin/users">Manage users</a></li>' : ""}
  </ul>
</div>
${hasComments ? embedCard(env, true) : ""}`;
};
