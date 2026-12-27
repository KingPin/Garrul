/**
 * Posts / Threads management page (`/admin/posts`).
 */
import type { Post } from "../../db/queries";
import { dataConfig, escapeHtml, formatTime } from "../escape";

export type PostsFilters = {
	q: string;
	closed: "" | "yes" | "no";
};

const postsQueryString = (f: PostsFilters): string => {
	const params = new URLSearchParams();
	if (f.q) params.set("q", f.q);
	if (f.closed) params.set("closed", f.closed);
	const s = params.toString();
	return s ? `?${s}` : "";
};

const isHttpUrl = (u: string | null | undefined): u is string =>
	typeof u === "string" && /^https?:\/\//i.test(u);

const isoDate = (ts: number | null): string => {
	if (ts == null) return "";
	const d = new Date(ts);
	return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
};

export const renderPosts = (
	rows: Post[],
	filters: PostsFilters,
	nextCursor: string | null,
	isAdmin: boolean,
	hasCursor = false,
): string => {
	const hasFilters = Boolean(filters.q || filters.closed);
	const closedOptions = [
		{ value: "", label: "any state" },
		{ value: "no", label: "open only" },
		{ value: "yes", label: "closed only" },
	]
		.map(
			(o) =>
				`<option value="${o.value}"${o.value === filters.closed ? " selected" : ""}>${o.label}</option>`,
		)
		.join("");

	const rowsHtml = rows.length
		? rows
				.map((p) => {
					const queueHref = `/admin/queue?status=all&post_slug=${encodeURIComponent(p.slug)}`;
					const urlHtml = isHttpUrl(p.url)
						? `<div class="muted fs-xs wrap-anywhere"><a href="${escapeHtml(p.url)}" target="_blank" rel="noopener noreferrer nofollow">${escapeHtml(p.url)} ↗</a></div>`
						: p.url
							? `<div class="muted fs-xs">${escapeHtml(p.url)}</div>`
							: "";
					const editBtn = isAdmin
						? `<button type="button" data-slug="${escapeHtml(p.slug)}" data-title="${escapeHtml(p.title ?? "")}" data-url="${escapeHtml(p.url ?? "")}" data-published-at="${escapeHtml(isoDate(p.published_at))}" @click="openEditFromEl">Edit</button>`
						: "";
					const rowCfg = dataConfig({ slug: p.slug, closed: Boolean(p.closed) });
					return `
<tr x-data="postRow" data-config="${rowCfg}">
  <td>
    <div><a href="${queueHref}"><code>${escapeHtml(p.slug)}</code></a></div>
    ${p.title ? `<div>${escapeHtml(p.title)}</div>` : '<div class="muted">(no title)</div>'}
    ${urlHtml}
  </td>
  <td><span class="pill" :class="statusClass" x-text="statusText">${p.closed ? "closed" : "open"}</span></td>
  <td class="muted">${formatTime(p.published_at)}</td>
  <td class="muted">${formatTime(p.created_at)}</td>
  <td class="actions">
    <button type="button" :disabled="busy" @click="toggle" x-text="toggleText">${p.closed ? "Open" : "Close"}</button>
    ${editBtn}
  </td>
</tr>`;
				})
				.join("")
		: `<tr><td colspan="5" class="muted">No posts match.</td></tr>`;

	const qs = postsQueryString(filters);
	const firstLink = hasCursor ? `<a href="/admin/posts${qs}">← First</a> ` : "";
	const nextHref = nextCursor
		? `/admin/posts${qs}${qs ? "&" : "?"}before=${encodeURIComponent(nextCursor)}`
		: null;
	const next = nextHref
		? `${firstLink}<a href="${nextHref}">Next →</a>`
		: `${firstLink}<span class="muted">end</span>`;

	const editDialog = isAdmin
		? `
<dialog class="reply-modal" x-ref="editDialog" aria-label="Edit post metadata"
        @cancel.prevent="closeEdit"
        @click="onBackdropClick">
  <div class="reply-modal-inner">
    <h3 class="mt-0">Edit post <code x-text="edit.slug"></code></h3>
    <p class="muted mt-0">
      Non-empty title and URL values are never overwritten by embed traffic.
      Leaving a field empty clears it (letting future embeds populate title/URL).
      <code>published_at</code> anchors <code>AUTO_CLOSE_DAYS</code>.
    </p>
    <form @submit.prevent="saveEdit">
      <p>
        <label>Title<br>
          <input type="text" x-model="edit.title" maxlength="300" class="w-full input-pad-lg">
        </label>
      </p>
      <p>
        <label>Canonical URL (http/https on an <code>ALLOWED_ORIGINS</code> origin)<br>
          <input type="url" x-model="edit.url" maxlength="2048" placeholder="https://example.com/post" class="w-full input-pad-lg">
        </label>
      </p>
      <p>
        <label>Published date (UTC)<br>
          <span class="flex-row">
            <input type="date" x-model="edit.published_at" class="input-pad-lg">
            <button type="button" class="secondary" x-show="hasPublished" x-cloak @click="clearPublished">Clear</button>
          </span>
        </label>
      </p>
      <p class="text-bad" x-show="hasError" x-cloak x-text="editError"></p>
      <p class="flex-row-plain">
        <button type="submit" class="btn-primary" :disabled="saving">
          <span x-show="notSaving">Save</span>
          <span x-show="saving" x-cloak>Saving…</span>
        </button>
        <button type="button" class="btn" :disabled="saving" @click="closeEdit">Cancel</button>
      </p>
    </form>
  </div>
</dialog>`
		: "";

	return `
<form class="filter-bar queue-filters" method="get" action="/admin/posts">
  <label class="filter-search">Search slug or title
    <input type="text" name="q" placeholder="post slug or title" value="${escapeHtml(filters.q)}"></label>
  <label>State
    <select name="closed">${closedOptions}</select></label>
  <button type="submit">Filter</button>
  ${hasFilters ? '<a href="/admin/posts" class="muted">clear</a>' : ""}
</form>

<div class="card" x-data="postsPage">
  <div class="table-wrap"><table>
    <thead><tr><th>Post</th><th>State</th><th>Published</th><th>First seen</th><th>Actions</th></tr></thead>
    <tbody>${rowsHtml}</tbody>
  </table></div>
  <div class="pager">${next}</div>
  ${editDialog}
</div>`;
};
