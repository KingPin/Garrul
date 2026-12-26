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
import { replyComposer } from "../components/reply-composer";
import { dataConfig, escapeHtml, formatTime, isHttpsUrl } from "../escape";
import { replyHint } from "./queue";

const isHttpUrl = (u: string | null | undefined): u is string =>
	typeof u === "string" && /^https?:\/\//i.test(u);

const authorBlock = (c: AdminComment, isAdmin = true): string => {
	const name = c.author_name ?? "(deleted user)";
	const avatar = isHttpsUrl(c.author_avatar_url)
		? `<img class="author-avatar" src="${escapeHtml(c.author_avatar_url)}" alt="" width="40" height="40">`
		: `<span class="author-avatar avatar-40">${identiconSvg(c.user_id, 40)}</span>`;
	const badges: string[] = [];
	if (c.author_is_admin) badges.push('<span class="pill admin">admin</span>');
	if (c.author_is_banned) badges.push('<span class="pill banned">banned</span>');
	const nameHtml = isAdmin
		? `<a href="/admin/users/${escapeHtml(c.user_id)}">${escapeHtml(name)}</a>`
		: escapeHtml(name);
	const queueByUserHref = `/admin/queue?status=all&user_id=${encodeURIComponent(c.user_id)}`;
	return `
<div class="author-cell max-w-none">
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
		? `<code>${escapeHtml(c.id)}</code> <button type="button" class="copy-id" x-data="copyIdBtn" data-copy="${escapeHtml(c.id)}" @click="copy">Copy ID</button>`
		: `<a href="/admin/comments/${escapeHtml(c.id)}">${escapeHtml(c.id)}</a>`;
	const liveLinks = isSelected
		? ` · <a href="/c/${encodeURIComponent(c.id)}" target="_blank" rel="noopener noreferrer">Permalink ↗</a>${
				isHttpUrl(c.post_url)
					? ` · <a href="${escapeHtml(c.post_url)}" target="_blank" rel="noopener noreferrer nofollow">View post ↗</a>`
					: ""
			}`
		: "";
	const modEditedBadge =
		c.edited_by === "moderator"
			? ' <span class="pill mod-edited">edited by moderator</span>'
			: "";
	return `
<div class="comment-card">
  <div class="muted fs-xs">${heading}</div>
  <div class="comment-card-head">
    ${authorBlock(c, isAdmin)}
    <span><span class="pill ${c.status}">${c.status}</span>${modEditedBadge}</span>
  </div>
  <div class="muted fs-xs">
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
  <td class="row-body"><code class="fs-2xs">${escapeHtml(v.raw ?? "")}</code></td>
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

const reportsSection = (reports: Report[]): string => {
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
  <div class="actions mt-2">
    <button type="button" :disabled="reportsBusy" @click="resolveReports">Dismiss reports</button>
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

const banAuthorWarning = (c: AdminComment): string =>
	(c.author_provider ?? "anon") === "anon"
		? "Ban this anonymous author? This blocks their hashed IP (the whole network egress) — behind shared IPs/CGNAT it can also block bystanders. Continue?"
		: "Ban this author? They will no longer be able to comment. Continue?";

const banAuthorAction = (
	c: AdminComment,
	isAdmin: boolean,
	viewerId = "",
): string => {
	if (!isAdmin || (viewerId !== "" && c.user_id === viewerId)) return "";
	if (c.author_is_banned) {
		return `
<div class="actions mt-2">
  <span class="muted">Author is already banned.</span>
  <button type="button" :disabled="banBusy" @click="unbanAuthor">Unban author</button>
</div>`;
	}
	return `
<div class="actions mt-2">
  <button type="button" class="bad" :disabled="banBusy" @click="banAuthor">Ban author</button>
</div>`;
};

const actionsFor = (c: AdminComment, hasOpenReports = false): string => {
	const { status } = c;
	const parts: string[] = [];
	if (hasOpenReports && (status === "approved" || status === "pending")) {
		parts.push(
			`<button type="button" :disabled="busy" class="good" data-action="approve_and_dismiss" @click="actFromEl">Keep &amp; dismiss reports</button>`,
		);
	}
	if (status !== "approved")
		parts.push(
			`<button type="button" :disabled="busy" data-action="approve" @click="actFromEl">${status === "spam" || status === "deleted" ? "Restore" : "Approve"}</button>`,
		);
	if (status !== "spam" && status !== "deleted")
		parts.push(
			`<button type="button" :disabled="busy" class="bad" data-action="spam" @click="actFromEl">Spam</button>`,
		);
	if (status !== "deleted" && (c.reply_count ?? 0) > 0)
		parts.push(
			`<button type="button" :disabled="busy" class="bad" data-action="spam_thread" @click="actFromEl">Spam thread</button>`,
		);
	if (status !== "deleted")
		parts.push(
			`<button type="button" :disabled="busy" class="bad" data-action="delete" @click="actFromEl">Delete</button>`,
		);
	if (status === "approved" && c.parent_id === null) {
		const pinned = c.pinned_at != null;
		parts.push(
			`<button type="button" :disabled="busy" data-action="${pinned ? "unpin" : "pin"}" @click="actFromEl">${pinned ? "Unpin" : "Pin"}</button>`,
		);
	}
	return parts.join("");
};

export const renderCommentDetail = (
	d: AdminCommentDetail,
	isAdmin = false,
	modName = "",
	notes: ModeratorNoteWithAuthor[] = [],
	viewerId = "",
	imageOrigin?: string,
	backUrl = "/admin/queue",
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
		? `<div class="card" x-data="ipSiblings">
		     <button type="button" class="card-toggle" :aria-expanded="open" @click="toggle">
		       IP-hash siblings (${ip_siblings.length})
		       <span class="muted" x-text="chevron">▶</span>
		     </button>
		     <div x-show="open" x-cloak class="mt-2">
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
	const replySection =
		comment.status === "deleted" || comment.status === "spam"
			? ""
			: `<div class="card">
	     <h3>Reply</h3>
	     ${replyComposer({
				commentId: comment.id,
				modName,
				authorName: comment.author_name ?? "",
				postTitle: comment.post_title || comment.post_slug,
				reloadOnPost: true,
			})}
	   </div>`;

	const hasOpenReports = reports.some((r) => r.status === "open");
	const canEdit =
		comment.status !== "deleted" &&
		(isAdmin || (!comment.author_is_admin && comment.as_staff !== 1));
	const detailCfg = dataConfig({
		id: comment.id,
		authorId: comment.user_id,
		banWarning: banAuthorWarning(comment),
		bodyMd: comment.body_md,
		editedAt: comment.edited_at,
		canEdit,
		hasImages: Boolean(imageOrigin),
	});
	const redactToggleBtn = canEdit
		? `<button type="button" class="secondary" :disabled="busy" :aria-expanded="redactOpen" @click="toggleRedact">Edit / redact</button>`
		: "";
	const redactPanel = canEdit
		? `
  <div class="mt-2" x-show="redactOpen" x-cloak>
    <h3>Edit / redact comment</h3>
    <p class="muted fs-xs">Saving marks this comment as edited by a moderator and blocks the author from editing it back inside the edit window.</p>
    <div class="mt-2">
      <textarea x-model="redactBody" rows="6" maxlength="10000" aria-label="Edited comment markdown" class="input-pad w-full"></textarea>
    </div>
    <div class="actions mt-2 max-w-none">
      <button type="button" class="secondary" :disabled="redactBusy" @click="insertRedactedMarker">Insert [redacted by moderator]</button>
    </div>
    <div class="mt-2">
      <label class="muted fs-sm">Reason (optional, saved to audit log)<br>
        <input type="text" x-model="redactReason" maxlength="300" placeholder="e.g. removed personal information" class="max-w-420 input-pad">
      </label>
      <p class="muted fs-xs">Warning: the audit reason is stored in the audit log — never paste redacted personal data or removed text here.</p>
    </div>
    <div class="mt-2" x-show="hasImages" x-cloak>
      <label class="fs-sm">
        <input type="checkbox" x-model="detachRemovedImages">
        Delete removed uploaded images (removes from R2 immediately; edge/browser caches may retain bytes until cache TTL expires)
      </label>
    </div>
    <p class="bad fs-sm mt-2" role="alert" x-show="hasRedactError" x-cloak x-text="redactError"></p>
    <div class="actions mt-2 max-w-none">
      <button type="button" class="btn-primary" :disabled="redactSaveDisabled" @click="saveRedact">Save edit</button>
      <button type="button" class="secondary" :disabled="redactBusy" @click="cancelRedact">Cancel</button>
    </div>
  </div>`
		: "";
	return `
<a href="${escapeHtml(backUrl)}" class="muted">← back to queue</a>
<div x-data="commentDetail" data-config="${detailCfg}">
<div class="card">
  <h2>Comment${replyHint(comment)}</h2>
  ${commentCard(comment, "Selected", imageOrigin, isAdmin, true)}
  <div class="mt-2">
    <label class="muted fs-sm">Reason (optional, saved to audit log)<br>
      <input type="text" x-model="reason" maxlength="300" placeholder="e.g. spam link farm" class="max-w-420 input-pad">
    </label>
  </div>
  <div class="actions mt-2 max-w-none">${actionsFor(comment, hasOpenReports)}${redactToggleBtn}</div>
  ${redactPanel}
  ${banAuthorAction(comment, isAdmin, viewerId)}
</div>

${reportsSection(reports)}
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
  <pre class="pre-wrap">${escapeHtml(comment.body_md)}</pre>
</div>

${replySection}
${parentSection}
${repliesSection}
${siblingsSection}
${userRecentSection}
${auditSection(audit, "Audit history for this comment")}
`;
};
