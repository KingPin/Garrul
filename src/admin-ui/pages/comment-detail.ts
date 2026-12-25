import type {
	AdminComment,
	AdminCommentDetail,
	AuditRowWithAdmin,
	ModeratorNoteWithAuthor,
	Report,
	SpamVerdictRow,
} from "../../db/queries";
import { identiconSvg } from "../../lib/identicon";
import { sanitizeForEmail as resanitizeBodyHtml } from "../../lib/markdown";
import { moderatorNotes } from "../components/moderator-notes";
import {
	commentIdLiteral,
	replyComposer,
} from "../components/reply-composer";
import { escapeHtml, formatTime, jsLiteral } from "../escape";
import { replyHint } from "./queue";

const isHttpUrl = (u: string | null | undefined): u is string =>
	typeof u === "string" && /^https?:\/\//i.test(u);

const authorBlock = (c: AdminComment, isAdmin = true): string => {
	const name = c.author_name ?? "(deleted user)";
	const avatar = c.author_avatar_url
		? `<img class="author-avatar" src="${escapeHtml(c.author_avatar_url)}" alt="" width="40" height="40">`
		: `<span class="author-avatar" style="width:40px;height:40px">${identiconSvg(c.user_id, 40)}</span>`;
	const badges: string[] = [];
	if (c.author_is_admin) badges.push('<span class="pill admin">admin</span>');
	if (c.author_is_banned) badges.push('<span class="pill banned">banned</span>');
	const nameHtml = isAdmin
		? `<a href="/admin/users/${escapeHtml(c.user_id)}">${escapeHtml(name)}</a>`
		: escapeHtml(name);
	const queueByUserHref = `/admin/queue?status=all&user_id=${encodeURIComponent(c.user_id)}`;
	return `
<div class="author-cell" style="max-width:none">
  ${avatar}
  <span class="author-meta">
    <span class="author-name">${nameHtml} ${badges.join(" ")}</span>
    <span class="author-sub muted">${escapeHtml(c.author_provider ?? "anon")} · <code>${escapeHtml(c.user_id)}</code> · <a href="${queueByUserHref}">All comments by this author</a></span>
  </span>
</div>`;
};

const commentCard = (
	c: AdminComment,
	heading: string,
	imageOrigin: string | undefined,
	isAdmin = true,
	isSelected = false,
): string => {
	const postHref = `/admin/queue?status=all&post_slug=${encodeURIComponent(c.post_slug)}`;
	const idHtml = isSelected
		? `<code>${escapeHtml(c.id)}</code> <button type="button" class="copy-id" @click="navigator.clipboard.writeText(${jsLiteral(c.id)}); $dispatch('toast',{text:'ID copied'})">Copy ID</button>`
		: `<a href="/admin/comments/${escapeHtml(c.id)}">${escapeHtml(c.id)}</a>`;
	const liveLinks = isSelected
		? ` · <a href="/c/${encodeURIComponent(c.id)}" target="_blank" rel="noopener noreferrer">Permalink ↗</a>${
				isHttpUrl(c.post_url)
					? ` · <a href="${escapeHtml(c.post_url)}" target="_blank" rel="noopener noreferrer nofollow">View post ↗</a>`
					: ""
			}`
		: "";
	return `
<div class="comment-card">
  <div class="muted" style="font-size:0.75rem">${heading}</div>
  <div class="comment-card-head">
    ${authorBlock(c, isAdmin)}
    <span class="pill ${c.status}">${c.status}</span>
  </div>
  <div class="muted" style="font-size:0.75rem">
    ${formatTime(c.created_at)} · <a href="${postHref}" title="Filter queue by this post"><code>${escapeHtml(c.post_slug)}</code></a>
    · ${idHtml}${liveLinks}
  </div>
  <div class="md" x-ignore>${resanitizeBodyHtml(c.body_html, imageOrigin)}</div>
</div>`;
};

const verdictPill = (v: SpamVerdictRow): string => {
	const klass =
		v.verdict === "spam"
			? "spam"
			: v.verdict === "ham"
				? "approved"
				: "pending";
	const score = v.score != null ? ` ${v.score.toFixed(2)}` : "";
	return `<span class="pill ${klass}">${escapeHtml(v.source)}: ${escapeHtml(v.verdict)}${score}</span>`;
};

const verdictsSection = (verdicts: SpamVerdictRow[]): string => {
	if (verdicts.length === 0) return "";
	const rows = verdicts
		.map(
			(v) => `
<tr>
  <td>${verdictPill(v)}</td>
  <td class="muted">${formatTime(v.created_at)}</td>
  <td class="row-body"><code style="font-size:0.7rem">${escapeHtml(v.raw ?? "")}</code></td>
</tr>`,
		)
		.join("");
	return `
<div class="card">
  <h3>Spam verdicts</h3>
  <div class="table-wrap"><table>
    <thead><tr><th>Verdict</th><th>When</th><th>Raw</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>
</div>`;
};

/**
 * Reader reports for the selected comment. Reasons are free-text from
 * (possibly anonymous) reporters, so they're escaped here. Reporter identity
 * (ip_hash / user_id) is intentionally NOT shown — operators act on the
 * content, not the reporter, and exposing the hash adds no moderation value.
 * "Dismiss reports" resolves every OPEN report on the comment in one click.
 */
const reportsSection = (commentId: string, reports: Report[]): string => {
	if (reports.length === 0) return "";
	const open = reports.filter((r) => r.status === "open");
	const rows = reports
		.map(
			(r) => `
<tr>
  <td><span class="pill ${r.status === "open" ? "pending" : "approved"}">${r.status}</span></td>
  <td class="muted">${formatTime(r.created_at)}</td>
  <td class="row-body">${r.reason ? escapeHtml(r.reason) : '<span class="muted">(no reason given)</span>'}</td>
</tr>`,
		)
		.join("");
	const dismiss =
		open.length > 0
			? `
  <div class="actions" style="margin-top:0.5rem"
       x-data="{ busy: false,
         resolve() {
           this.busy = true;
           const trimmed = typeof this.reason === 'string' ? this.reason.trim() : '';
           const payload = trimmed ? { reason: trimmed } : {};
           return fetch('/admin/api/comments/${escapeHtml(commentId)}/reports/resolve', {
             method: 'POST',
             headers: { 'content-type': 'application/json' },
             body: JSON.stringify(payload),
           }).then(r => {
             this.checkAuth(r);
             if (!r.ok) throw new Error('action failed: ' + r.status);
             this.$dispatch('toast', { text: 'Reports dismissed' });
             setTimeout(() => location.reload(), 600);
           }).catch(e => {
             this.$dispatch('toast', { text: e.message, kind: 'bad' });
           }).finally(() => { this.busy = false; });
         }
       }">
    <button :disabled="busy" @click="resolve()">Dismiss reports</button>
  </div>`
			: "";
	return `
<div class="card">
  <h3>Reader reports (${open.length} open / ${reports.length} total)</h3>
  <div class="table-wrap"><table>
    <thead><tr><th>Status</th><th>When</th><th>Reason</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>
  ${dismiss}
</div>`;
};

const auditSection = (rows: AuditRowWithAdmin[], title: string): string => {
	if (rows.length === 0) return "";
	const trs = rows
		.map(
			(r) => `
<tr>
  <td>${formatTime(r.created_at)}</td>
  <td><span class="pill">${escapeHtml(r.action)}</span></td>
  <td>${escapeHtml(r.admin_name ?? r.admin_id)}</td>
  <td class="muted">${escapeHtml(r.reason ?? "")}</td>
</tr>`,
		)
		.join("");
	return `
<div class="card">
  <h3>${title}</h3>
  <div class="table-wrap"><table>
    <thead><tr><th>When</th><th>Action</th><th>Admin</th><th>Reason</th></tr></thead>
    <tbody>${trs}</tbody>
  </table></div>
</div>`;
};

/**
 * One-click "Ban author" — reuses POST /admin/api/users/:id { banned } with the
 * comment's author and records the originating comment in the audit meta.
 * Admin-only (the ban route is admin-gated). For anonymous (ghost) authors a
 * ban blocks the hashed IP, i.e. the whole network egress — behind CGNAT or a
 * shared IP that can catch bystanders, so the confirm copy spells that out.
 */
const banAuthorAction = (
	c: AdminComment,
	isAdmin: boolean,
	viewerId = "",
): string => {
	if (!isAdmin || (viewerId !== "" && c.user_id === viewerId)) return "";
	if (c.author_is_banned) {
		return `<div class="muted" style="margin-top:0.5rem">Author is already banned.</div>`;
	}
	const isAnon = (c.author_provider ?? "anon") === "anon";
	const warning = isAnon
		? "Ban this anonymous author? This blocks their hashed IP (the whole network egress) — behind shared IPs/CGNAT it can also block bystanders. Continue?"
		: "Ban this author? They will no longer be able to comment. Continue?";
	return `
<div class="actions" style="margin-top:0.5rem" x-data="{ busy: false,
  ban() {
    if (!confirm(${jsLiteral(warning)})) return;
    this.busy = true;
    return fetch('/admin/api/users/${escapeHtml(c.user_id)}', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ banned: true, from_comment: ${jsLiteral(c.id)}, reason: (typeof this.reason === 'string' && this.reason.trim()) ? this.reason.trim() : undefined }),
    }).then(async r => {
      this.checkAuth(r);
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || ('ban failed: ' + r.status));
      this.$dispatch('toast', { text: 'Author banned' });
      setTimeout(() => location.reload(), 600);
    }).catch(e => {
      this.$dispatch('toast', { text: e.message, kind: 'bad' });
    }).finally(() => { this.busy = false; });
  }
}">
  <button class="bad" :disabled="busy" @click="ban()">Ban author</button>
</div>`;
};

const actionsFor = (c: AdminComment, hasOpenReports = false): string => {
	const { status } = c;
	const parts: string[] = [];
	if (hasOpenReports && (status === "approved" || status === "pending")) {
		parts.push(
			`<button :disabled="busy" class="good" @click="busy=true; act('approve_and_dismiss').finally(()=>busy=false)">Keep &amp; dismiss reports</button>`,
		);
	}
	if (status !== "approved")
		parts.push(
			`<button :disabled="busy" @click="busy=true; act('approve').finally(()=>busy=false)">${status === "spam" || status === "deleted" ? "Restore" : "Approve"}</button>`,
		);
	if (status !== "spam" && status !== "deleted")
		parts.push(
			`<button :disabled="busy" class="bad" @click="busy=true; act('spam').finally(()=>busy=false)">Spam</button>`,
		);
	// Cascade: this comment and every reply below it. The confirm names the
	// scope rather than a count — reply_count is direct children only.
	if (status !== "deleted" && (c.reply_count ?? 0) > 0)
		parts.push(
			`<button :disabled="busy" class="bad" @click="if (confirm('Mark this comment and every reply below it as spam?')) { busy=true; act('spam_thread').finally(()=>busy=false) }">Spam thread</button>`,
		);
	if (status !== "deleted")
		parts.push(
			`<button :disabled="busy" class="bad" @click="if (confirm('Delete this comment?')) { busy=true; act('delete').finally(()=>busy=false) }">Delete</button>`,
		);
	// Pin: approved top-level only. `pinned_at` is undefined on SELECTs that
	// don't fetch it; `!= null` treats that as unpinned.
	if (status === "approved" && c.parent_id === null) {
		const pinned = c.pinned_at != null;
		parts.push(
			`<button :disabled="busy" @click="busy=true; act('${pinned ? "unpin" : "pin"}').finally(()=>busy=false)">${pinned ? "Unpin" : "Pin"}</button>`,
		);
	}
	return parts.join("");
};

export const renderCommentDetail = (
	d: AdminCommentDetail,
	isAdmin = false,
	/** Signed-in moderator's display name, shown as the reply composer's identity. */
	modName = "",
	/** Internal notes on this comment, newest first. */
	notes: ModeratorNoteWithAuthor[] = [],
	/** Signed-in moderator's id — decides which notes offer a Delete. */
	viewerId = "",
	/** imageOriginFor(env): bucket images in bodies stay visible. */
	imageOrigin?: string,
): string => {
	const { comment, parent, replies, ip_siblings, user_recent, verdicts, reports, audit } = d;
	const parentSection = parent
		? `<div class="card">${commentCard(parent, "Parent", imageOrigin, isAdmin)}</div>`
		: "";
	const repliesSection = replies.length
		? `<div class="card">
		     <h3>Replies (${replies.length})</h3>
		     ${replies.map((r) => commentCard(r, `Reply`, imageOrigin, isAdmin)).join("")}
		   </div>`
		: "";
	const siblingsSection = ip_siblings.length
		? `<div class="card" x-data="{ open: false }">
		     <h3 style="cursor:pointer" @click="open = !open">
		       IP-hash siblings (${ip_siblings.length})
		       <span class="muted" x-text="open ? '▼' : '▶'"></span>
		     </h3>
		     <div x-show="open" x-cloak>
		       ${ip_siblings.map((s) => commentCard(s, `Same IP-hash`, imageOrigin, isAdmin)).join("")}
		     </div>
		   </div>`
		: "";
	const userRecentSection = user_recent.length
		? `<div class="card">
		     <h3>Other comments by this author (latest 5)</h3>
		     ${user_recent.map((s) => commentCard(s, `Recent`, imageOrigin, isAdmin)).join("")}
		   </div>`
		: "";
	// Same gate the queue uses: there is nothing to answer on a deleted or
	// spam comment. Unlike the queue's modal this composer is always mounted —
	// this page is where a considered reply gets written, with the thread, the
	// spam verdicts and any reader reports all on screen.
	const replySection =
		comment.status === "deleted" || comment.status === "spam"
			? ""
			: `<div class="card">
	     <h3>Reply</h3>
	     ${replyComposer({
				commentIdExpr: commentIdLiteral(comment.id),
				modName,
				// Title first, slug when the crawler never gave us one — the same
				// fallback the queue's modal uses, so `{post}` reads the same
				// whichever composer the moderator reached for. The title rides
				// along on the JOIN this page's query already makes for `host`.
				authorNameExpr: jsLiteral(comment.author_name ?? ""),
				postTitleExpr: jsLiteral(comment.post_title || comment.post_slug),
				onPosted: "setTimeout(() => location.reload(), 600);",
			})}
	   </div>`;

	const hasOpenReports = reports.some((r) => r.status === "open");
	return `
<a href="/admin/queue" class="muted">← back to queue</a>
<div x-data="{ reason: '' }">
<div class="card" x-data="{
  busy: false,
  act(action) {
    this.busy = true;
    const trimmed = this.reason.trim();
    const payload = trimmed ? { action, reason: trimmed } : { action };
    return fetch('/admin/api/comments/${escapeHtml(comment.id)}', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }).then(r => {
      this.checkAuth(r);
      if (!r.ok) return r.json().catch(() => ({})).then(j => {
        throw new Error(j.error === 'too_many'
          ? 'Thread too large (over 100 comments). Use bulk spam.'
          : (j.error || ('action failed: ' + r.status)));
      });
      this.$dispatch('toast', { text: ({ approve: 'Approved', approve_and_dismiss: 'Kept & reports dismissed', spam: 'Marked as spam', delete: 'Deleted', pin: 'Pinned', unpin: 'Unpinned', spam_thread: 'Thread marked spam' }[action] || (action + 'd')) });
      setTimeout(() => location.reload(), 600);
    }).catch(e => {
      this.$dispatch('toast', { text: e.message, kind: 'bad' });
    }).finally(() => { this.busy = false; });
  }
}">
  <h2>Comment${replyHint(comment)}</h2>
  ${commentCard(comment, "Selected", imageOrigin, isAdmin, true)}
  <div style="margin-top:0.6rem">
    <label class="muted" style="font-size:0.8rem">Reason (optional, saved to audit log)<br>
      <input type="text" x-model="reason" maxlength="300" placeholder="e.g. spam link farm" style="width:100%;max-width:420px;padding:0.35rem 0.55rem">
    </label>
  </div>
  <div class="actions" style="margin-top:0.5rem;max-width:none">${actionsFor(comment, hasOpenReports)}</div>
  ${banAuthorAction(comment, isAdmin, viewerId)}
</div>

${reportsSection(comment.id, reports)}
</div>
${verdictsSection(verdicts)}

${moderatorNotes({
	target_kind: "comment",
	target_id: comment.id,
	notes,
	viewerId,
	viewerIsAdmin: isAdmin,
})}

<div class="card">
  <h3>Raw markdown</h3>
  <pre style="white-space:pre-wrap;font-size:0.85rem">${escapeHtml(comment.body_md)}</pre>
</div>

${replySection}
${parentSection}
${repliesSection}
${siblingsSection}
${userRecentSection}
${auditSection(audit, "Audit history for this comment")}
`;
};
