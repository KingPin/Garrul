/**
 * Posts / Threads management page (`/admin/posts`).
 */
import { MAX_BULK_POST_SLUGS, type Post } from "../../db/queries";
import { renderHostFilter } from "../components/host-filter";
import { dataConfig, escapeHtml, formatTime } from "../escape";

export type PostsFilters = {
	q: string;
	closed: "" | "yes" | "no";
	host?: string;
};

const postsQueryString = (f: PostsFilters): string => {
	const params = new URLSearchParams();
	if (f.q) params.set("q", f.q);
	if (f.closed) params.set("closed", f.closed);
	if (f.host) params.set("host", f.host);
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
	hosts: string[] = [],
	commentCounts: Map<string, number> = new Map(),
): string => {
	const hasFilters = Boolean(filters.q || filters.closed || filters.host);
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
					const count = commentCounts.get(p.slug) ?? 0;
					const countLabel = count >= 100 ? "99+" : String(count);
					const urlHtml = isHttpUrl(p.url)
						? `<div class="muted fs-xs wrap-anywhere"><a href="${escapeHtml(p.url)}" target="_blank" rel="noopener noreferrer nofollow">${escapeHtml(p.url)} ↗</a></div>`
						: p.url
							? `<div class="muted fs-xs">${escapeHtml(p.url)}</div>`
							: "";
					const editBtn = isAdmin
						? `<button type="button" data-slug="${escapeHtml(p.slug)}" data-title="${escapeHtml(p.title ?? "")}" data-url="${escapeHtml(p.url ?? "")}" data-published-at="${escapeHtml(isoDate(p.published_at))}" @click="openEditFromEl">Edit</button> <button type="button" data-slug="${escapeHtml(p.slug)}" data-url="${escapeHtml(p.url ?? "")}" @click="openMigrateFromEl">Migrate</button>`
						: "";
					const rowCfg = dataConfig({ slug: p.slug, closed: Boolean(p.closed) });
					return `
<tr x-data="postRow" data-config="${rowCfg}" @posts-closed-updated.window="onBulkClosed">
  <td><input type="checkbox" aria-label="Select ${escapeHtml(p.slug)}" value="${escapeHtml(p.slug)}" x-model="selected"></td>
  <td>
    <div><a href="${queueHref}"><code>${escapeHtml(p.slug)}</code></a></div>
    ${p.title ? `<div>${escapeHtml(p.title)}</div>` : '<div class="muted">(no title)</div>'}
    ${urlHtml}
  </td>
  <td><a href="${queueHref}">${countLabel}</a></td>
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
		: `<tr><td colspan="7" class="muted">No posts match.</td></tr>`;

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

	const migrateDialog = isAdmin
		? `
<dialog class="reply-modal" x-ref="migrateDialog" aria-label="Migrate or merge post slug"
        @cancel.prevent="closeMigrate"
        @click="onMigrateBackdropClick">
  <div class="reply-modal-inner">
    <h3 class="mt-0">Migrate or merge <code x-text="migrate.from_slug"></code></h3>
    <p class="muted mt-0 fs-sm">
      Renames a slug or merges this thread into an existing post atomically.
      Remember to update <code>data-slug</code> on your host site template so new comments land on the destination.
    </p>
    <div class="mt-2">
      <label>Mode<br>
        <select x-model="migrate.mode" :disabled="migrateBusy" @change="clearMigratePreview" class="w-full input-pad-lg">
          <option value="rename">Rename to new slug</option>
          <option value="merge">Merge into existing post</option>
        </select>
      </label>
    </div>
    <div class="mt-2">
      <label>Destination slug<br>
        <input type="text" x-model="migrate.to_slug" :disabled="migrateBusy" @input="clearMigratePreview" maxlength="200" placeholder="new-post-slug" class="w-full input-pad-lg">
      </label>
    </div>
    <div class="mt-2" x-show="isMigrateRename" x-cloak>
      <label class="fs-sm">
        <input type="checkbox" x-model="migrate.update_url" :disabled="migrateBusy" @change="clearMigratePreview">
        Update canonical URL
      </label>
      <div class="mt-2" x-show="showMigrateUrlInput" x-cloak>
        <input type="text" x-model="migrate.to_url" :disabled="migrateBusy" @input="clearMigratePreview" maxlength="2048" placeholder="https://example.com/new-post (empty clears URL)" class="w-full input-pad-lg">
      </div>
    </div>
    <div class="mt-2">
      <label>Reason (optional, saved to audit log)<br>
        <input type="text" x-model="migrate.reason" :disabled="migrateBusy" maxlength="300" placeholder="e.g. URL restructured" class="w-full input-pad-lg">
      </label>
    </div>
    <div class="actions mt-2 max-w-none">
      <button type="button" class="secondary" :disabled="migratePreviewDisabled" @click="previewMigrate">Preview impact</button>
    </div>
    <div class="card mt-2" role="status" aria-live="polite" x-show="hasMigratePreview" x-cloak>
      <p class="mt-0"><strong>Impact preview</strong></p>
      <ul class="fs-sm">
        <li x-text="migrateCommentsText"></li>
        <li x-text="migrateSubsText"></li>
        <li x-text="migrateEngagementText"></li>
        <li x-text="migrateWriteBudgetText"></li>
      </ul>
      <p class="fs-sm text-bad" x-show="migrateClosedMismatch" x-cloak>Note: source and destination open/closed states differ; the destination's state is kept.</p>
      <p class="fs-sm text-bad" x-show="migrateUnpinsSource" x-cloak>The destination already has a pinned comment, so the source pin will be cleared.</p>
      <p class="fs-sm muted" x-show="migrateHasSubCollisions" x-cloak>Colliding subscriptions will be merged into the destination; existing unsubscribe links remain valid via aliases.</p>
      <p class="fs-sm text-bad" x-show="migrateOverBudget" x-cloak>Estimated D1 writes exceed the safety cap for a single merge. Split or prune before retrying.</p>
    </div>
    <div class="mt-2" x-show="canConfirmMigrate" x-cloak>
      <label>Type destination slug to confirm (<code x-text="migrate.to_slug"></code>)<br>
        <input type="text" x-model="migrate.confirmText" :disabled="migrateBusy" maxlength="200" autocomplete="off" class="w-full input-pad-lg">
      </label>
    </div>
    <p class="text-bad fs-sm mt-2" role="alert" x-show="hasMigrateError" x-cloak x-text="migrateError"></p>
    <p class="flex-row-plain mt-2">
      <button type="button" class="bad" :disabled="migrateExecuteDisabled" @click="executeMigrate" x-text="migrateExecuteLabel">Execute</button>
      <button type="button" class="btn" :disabled="migrateBusy" @click="closeMigrate">Cancel</button>
    </p>
  </div>
</dialog>`
		: "";

	const pageCfg = dataConfig({
		allSlugs: rows.map((p) => p.slug),
		maxBulk: MAX_BULK_POST_SLUGS,
	});

	return `
<form class="filter-bar queue-filters" method="get" action="/admin/posts">
  <label class="filter-search">Search slug or title
    <input type="text" name="q" placeholder="post slug or title" value="${escapeHtml(filters.q)}"></label>
  <label>State
    <select name="closed">${closedOptions}</select></label>
  <label>Domain
    ${renderHostFilter({ hosts, selected: filters.host ?? "" })}</label>
  <button type="submit">Filter</button>
  ${hasFilters ? '<a href="/admin/posts" class="muted">clear</a>' : ""}
</form>

<div class="card" x-data="postsPage" data-config="${pageCfg}">
  <div class="bulk-bar" x-show="hasSelection" x-cloak>
    <strong role="status" x-text="selectionLabel"></strong>
    <span class="text-bad fs-xs" x-show="overLimit" x-cloak>Max ${MAX_BULK_POST_SLUGS} per batch</span>
    <button type="button" class="bad" :disabled="bulkDisabled" @click="bulkCloseSelected">Close selected</button>
    <button type="button" :disabled="bulkDisabled" @click="bulkOpenSelected">Open selected</button>
    <button type="button" class="secondary" :disabled="bulkBusy" @click="clearSelection">Clear</button>
  </div>
  <div class="table-wrap"><table>
    <thead><tr>
      <th><input type="checkbox" aria-label="Select all posts" :checked="allSelected" @change="toggleAll"></th>
      <th>Post</th><th>Comments</th><th>State</th><th>Published</th><th>First seen</th><th>Actions</th>
    </tr></thead>
    <tbody>${rowsHtml}</tbody>
  </table></div>
  <div class="pager">${next}</div>
  ${editDialog}
  ${migrateDialog}
</div>`;
};
