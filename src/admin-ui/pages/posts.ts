/**
 * Posts / Threads management page (`/admin/posts`).
 *
 * Mods and admins can browse posts, filter by slug/title or open/closed state,
 * and freeze/unfreeze threads (reusing `POST /admin/api/posts/close`).
 * Metadata edits (`title`, `url`, `published_at`) are admin-only via
 * `PATCH /admin/api/posts`.
 */
import type { Post } from "../../db/queries";
import { escapeHtml, formatTime, jsLiteral } from "../escape";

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
						? `<div class="muted" style="font-size:0.78rem;overflow-wrap:anywhere"><a href="${escapeHtml(p.url)}" target="_blank" rel="noopener noreferrer nofollow">${escapeHtml(p.url)} ↗</a></div>`
						: p.url
							? `<div class="muted" style="font-size:0.78rem">${escapeHtml(p.url)}</div>`
							: "";
					const editBtn = isAdmin
						? `<button type="button" @click="openEdit(${jsLiteral(p.slug)}, ${jsLiteral(p.title ?? "")}, ${jsLiteral(p.url ?? "")}, ${jsLiteral(isoDate(p.published_at))})">Edit</button>`
						: "";
					return `
<tr x-data="{ closed: ${p.closed ? "true" : "false"}, busy: false,
  async toggle() {
    this.busy = true;
    try {
      const r = await fetch('/admin/api/posts/close', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ slug: ${jsLiteral(p.slug)}, closed: !this.closed }),
      });
      this.checkAuth(r);
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || ('Failed: ' + r.status));
      this.closed = !!j.closed;
      this.$dispatch('toast', { text: this.closed ? 'Comments closed' : 'Comments reopened' });
    } catch (e) {
      this.$dispatch('toast', { text: e.message || 'Action failed', kind: 'bad' });
    } finally { this.busy = false; }
  }
}">
  <td>
    <div><a href="${queueHref}"><code>${escapeHtml(p.slug)}</code></a></div>
    ${p.title ? `<div>${escapeHtml(p.title)}</div>` : '<div class="muted">(no title)</div>'}
    ${urlHtml}
  </td>
  <td><span class="pill" :class="closed ? 'spam' : 'approved'" x-text="closed ? 'closed' : 'open'">${p.closed ? "closed" : "open"}</span></td>
  <td class="muted">${formatTime(p.published_at)}</td>
  <td class="muted">${formatTime(p.created_at)}</td>
  <td class="actions">
    <button type="button" :disabled="busy" @click="toggle()" x-text="closed ? 'Open' : 'Close'">${p.closed ? "Open" : "Close"}</button>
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
        @cancel.prevent="closeEdit()"
        @click="if ($event.target === $el) closeEdit()">
  <div class="reply-modal-inner">
    <h3 style="margin-top:0">Edit post <code x-text="edit.slug"></code></h3>
    <p class="muted" style="margin-top:0">
      Non-empty title and URL values are never overwritten by embed traffic.
      Leaving a field empty clears it (letting future embeds populate title/URL).
      <code>published_at</code> anchors <code>AUTO_CLOSE_DAYS</code>.
    </p>
    <form @submit.prevent="saveEdit()">
      <p>
        <label>Title<br>
          <input type="text" x-model="edit.title" maxlength="300" style="width:100%;padding:0.4rem 0.6rem">
        </label>
      </p>
      <p>
        <label>Canonical URL (http/https on an <code>ALLOWED_ORIGINS</code> origin)<br>
          <input type="url" x-model="edit.url" maxlength="2048" placeholder="https://example.com/post" style="width:100%;padding:0.4rem 0.6rem">
        </label>
      </p>
      <p>
        <label>Published date (UTC)<br>
          <span style="display:flex;gap:0.5rem;align-items:center">
            <input type="date" x-model="edit.published_at" style="padding:0.4rem 0.6rem">
            <button type="button" class="secondary" x-show="edit.published_at" @click="edit.published_at = ''">Clear</button>
          </span>
        </label>
      </p>
      <p style="color:var(--bad)" x-show="editError" x-text="editError"></p>
      <p style="display:flex;gap:0.5rem">
        <button type="submit" class="btn-primary" :disabled="saving">
          <span x-show="!saving">Save</span>
          <span x-show="saving">Saving…</span>
        </button>
        <button type="button" class="btn" :disabled="saving" @click="closeEdit()">Cancel</button>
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

<div class="card" x-data="{
  edit: { slug: '', title: '', url: '', published_at: '' },
  initialEdit: { title: '', url: '', published_at: '' },
  saving: false,
  editError: '',
  lastTrigger: null,
  openEdit(slug, title, url, published_at) {
    this.lastTrigger = document.activeElement;
    this.edit = { slug, title, url, published_at };
    this.initialEdit = { title, url, published_at };
    this.editError = '';
    const dlg = this.$refs.editDialog;
    if (dlg && !dlg.open && typeof dlg.showModal === 'function') dlg.showModal();
  },
  closeEdit() {
    const dlg = this.$refs.editDialog;
    if (dlg && dlg.open && typeof dlg.close === 'function') dlg.close();
    const prev = this.lastTrigger;
    this.lastTrigger = null;
    if (prev && prev.isConnected && typeof prev.focus === 'function') prev.focus();
  },
  async saveEdit() {
    if (this.saving) return;
    const body = { slug: this.edit.slug };
    if (this.edit.title !== this.initialEdit.title) body.title = this.edit.title;
    if (this.edit.url !== this.initialEdit.url) body.url = this.edit.url;
    if (this.edit.published_at !== this.initialEdit.published_at) {
      body.published_at = this.edit.published_at || null;
    }
    if (Object.keys(body).length === 1) {
      this.closeEdit();
      return;
    }
    this.saving = true;
    this.editError = '';
    try {
      const r = await fetch('/admin/api/posts', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      this.checkAuth(r);
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        const msg = j.error === 'url_origin_not_allowed'
          ? 'URL origin must be in ALLOWED_ORIGINS'
          : (j.error || ('Save failed: ' + r.status));
        throw new Error(msg);
      }
      this.$dispatch('toast', { text: 'Post updated' });
      this.closeEdit();
      setTimeout(() => location.reload(), 300);
    } catch (e) {
      this.editError = e.message || 'Save failed';
    } finally { this.saving = false; }
  }
}">
  <div class="table-wrap"><table>
    <thead><tr><th>Post</th><th>State</th><th>Published</th><th>First seen</th><th>Actions</th></tr></thead>
    <tbody>${rowsHtml}</tbody>
  </table></div>
  <div class="pager">${next}</div>
  ${editDialog}
</div>`;
};
