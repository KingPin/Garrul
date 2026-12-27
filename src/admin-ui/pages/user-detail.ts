import type {
	AdminComment,
	AdminUserDetail,
	AuditRowWithAdmin,
	ModeratorNoteWithAuthor,
	User,
} from "../../db/queries";
import { identiconSvg } from "../../lib/identicon";
import { sanitizeForEmail as resanitizeBodyHtml } from "../../lib/markdown";
import { moderatorNotes } from "../components/moderator-notes";
import { dataConfig, escapeHtml, formatTime, isHttpsUrl } from "../escape";

const userHeader = (d: AdminUserDetail, viewer: User): string => {
	const u = d.user;
	const avatar = isHttpsUrl(u.avatar_url)
		? `<img class="author-avatar" src="${escapeHtml(u.avatar_url)}" alt="" width="64" height="64">`
		: `<span class="author-avatar avatar-64">${identiconSvg(u.id, 64)}</span>`;
	const erasedBadge = u.erased_at ? '<span class="pill">erased</span>' : "";
	const canManageRole = viewer.role === "admin" && viewer.id !== u.id;
	const roleControls = canManageRole
		? `
  <div class="actions">
    <template x-if="notUser">
      <button type="button" :disabled="roleBusy" @click="demote">Demote to user</button>
    </template>
    <template x-if="notMod">
      <button type="button" :disabled="roleBusy" @click="makeMod">Make mod</button>
    </template>
    <template x-if="notAdmin">
      <button type="button" :disabled="roleBusy" @click="makeAdmin">Make admin</button>
    </template>
  </div>`
		: "";
	const canExport = viewer.role === "admin";
	const viewerCanErase = viewer.role === "admin" && viewer.id !== u.id;
	return `
<div class="user-head">
  ${avatar}
  <div class="user-meta">
    <h2 class="m-0">${escapeHtml(u.name)}
      <span class="pill admin" x-show="isAdmin"${u.role === "admin" ? "" : " x-cloak"}>admin</span>
      <span class="pill mod" x-show="isMod"${u.role === "mod" ? "" : " x-cloak"}>mod</span>
      <span class="pill banned" x-show="banned"${u.is_banned ? "" : " x-cloak"}>banned</span>
      ${erasedBadge}</h2>
    <div class="muted">${escapeHtml(u.email ?? "—")} · ${escapeHtml(u.provider)} · joined ${formatTime(u.created_at)}</div>
    <div class="muted"><code>${escapeHtml(u.id)}</code></div>
    ${u.erased_at ? `<div class="muted">Personal data erased ${formatTime(u.erased_at)}.</div>` : ""}
  </div>
  <div class="actions actions-wide">
    ${
			viewer.id === u.id
				? ""
				: `<template x-if="notBanned">
      <span class="flex-row-sm">
        <input id="user-ban-reason" aria-label="Ban reason (optional)" type="text" x-model="banReason" maxlength="300" placeholder="Ban reason (optional)" class="input-compact">
        <button type="button" :disabled="banBusy" class="bad" @click="ban">Ban</button>
      </span>
    </template>`
		}
    <template x-if="banned">
      <button type="button" :disabled="banBusy" @click="unban">Unban</button>
    </template>
    ${
			viewer.role === "admin"
				? `<button type="button" :disabled="banBusy" @click="revokeSessions">${
						viewer.id === u.id ? "Sign out other sessions" : "Sign out everywhere"
					}</button>`
				: ""
		}
  </div>
</div>
${roleControls}
${canExport ? exportPanel(u.id) : ""}
${viewerCanErase ? erasePanel(u.role !== "admin") : ""}`;
};

const exportPanel = (id: string): string => {
	const filename = `garrul-export-${id.replace(/[^A-Za-z0-9_-]/g, "") || "user"}.json`;
	const cfg = dataConfig({ userId: id, filename });
	return `
<details class="details-divider">
  <summary class="cursor-pointer">Export personal data…</summary>
  <p class="muted">
    Everything the instance holds about this account, as JSON: profile,
    comments (including stored IP hashes and user agents), reports they filed,
    subscriptions for their address (without capability tokens), Telegram and
    Discord links, uploaded images, votes and reactions, spam classifications,
    moderation actions taken against them, and moderator notes on their account
    (without author). Which moderator acted or wrote a note is omitted — that's
    a third party's data.
  </p>
  <p class="muted">
    The file is a personal-data export in the clear. Treat the download like a
    database dump, and confirm the requester's identity before sending it.
  </p>
  <p><button type="button" class="btn" x-data="userExport" data-config="${cfg}" :disabled="busy" @click="download">Download JSON</button></p>
</details>`;
};

const erasePanel = (initiallyShown: boolean): string => `
<details class="details-divider" x-show="canErase"${initiallyShown ? "" : " x-cloak"}>
  <summary class="cursor-pointer">Erase personal data…</summary>
  <div>
    <p class="muted">
      Clears the display name, email, avatar and the provider/IP identifier on
      this account, plus the stored IP hash and user agent on every comment they
      wrote. Email subscriptions for their address and any linked Telegram or
      Discord accounts are removed, and their sessions are revoked. Votes,
      reactions and scores are left as they are.
    </p>
    <p class="muted">
      Comments are <strong>not</strong> deleted by default — the author becomes
      anonymous and the thread stays readable. Tick the box below if the comment
      text itself contains personal data (which also deletes their uploaded
      comment images from storage).
    </p>
    <label class="block my-2">
      <input type="checkbox" x-model="eraseBodies" :disabled="eraseInputDisabled">
      Also blank their comment bodies and mark them deleted
    </label>
    <label class="block my-2">
      Type <code>ERASE</code> to confirm:
      <input type="text" x-model="eraseTyped" :disabled="eraseInputDisabled"
             autocomplete="off" spellcheck="false" class="input-inherit">
    </label>
    <p class="muted">This cannot be undone.</p>
    <div class="actions">
      <button type="button" class="bad" :disabled="eraseConfirmDisabled" @click="runErase">
        Erase this user's data
      </button>
    </div>
    <template x-if="eraseDone">
      <p class="muted">Erased. Reload to see the anonymized record.</p>
    </template>
  </div>
</details>`;

const commentRow = (c: AdminComment, imageOrigin: string | undefined): string => `
<tr>
  <td><span class="pill ${c.status}">${c.status}</span></td>
  <td class="muted">${formatTime(c.created_at)}</td>
  <td><code>${escapeHtml(c.post_slug)}</code></td>
  <td class="row-body"><div class="md" x-ignore>${resanitizeBodyHtml(c.body_html, imageOrigin)}</div></td>
  <td><a href="/admin/comments/${escapeHtml(c.id)}">open →</a></td>
</tr>`;

const auditTable = (rows: AuditRowWithAdmin[]): string => {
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
  <h3>Audit history affecting this user</h3>
  <div class="table-wrap"><table>
    <thead><tr><th>When</th><th>Action</th><th>Admin</th><th>Reason</th></tr></thead>
    <tbody>${trs}</tbody>
  </table></div>
</div>`;
};

export const renderUserDetail = (
	d: AdminUserDetail,
	viewer: User,
	notes: ModeratorNoteWithAuthor[] = [],
	imageOrigin?: string,
	hasCursor = false,
): string => {
	const u = d.user;
	const commentsHtml = d.comments.length
		? d.comments.map((c) => commentRow(c, imageOrigin)).join("")
		: `<tr><td colspan="5" class="muted">No comments yet.</td></tr>`;
	const firstLink = hasCursor
		? `<a href="/admin/users/${escapeHtml(u.id)}">← First</a> `
		: "";
	const nextHref = d.next_cursor
		? `/admin/users/${escapeHtml(u.id)}?before=${encodeURIComponent(d.next_cursor)}`
		: null;
	const next = nextHref
		? `${firstLink}<a href="${nextHref}">Next →</a>`
		: `${firstLink}<span class="muted">end</span>`;
	const banWarning =
		u.provider === "anon"
			? "Ban this anonymous user? This blocks their hashed IP (the whole network egress) — behind shared IPs/CGNAT it can also block bystanders. Continue?"
			: "Ban this user? They will no longer be able to comment. Continue?";
	const cfg = dataConfig({
		userId: u.id,
		banned: Boolean(u.is_banned),
		role: u.role,
		viewerCanErase: viewer.role === "admin" && viewer.id !== u.id,
		banWarning,
	});
	return `
<a href="/admin/users" class="muted">← back to users</a>
<div class="card" x-data="userDetail" data-config="${cfg}">
  ${userHeader(d, viewer)}
  <div class="user-stats">
    <div><span class="muted">Reactions received:</span> ${d.reactions_received}</div>
    ${
			d.comment_counts
				? `<div><span class="muted">Comments (${d.comment_counts.capped ? "1000+" : d.comment_counts.total}):</span> ${(["approved", "pending", "spam", "deleted"] as const)
						.map(
							(st) =>
								`<a class="pill ${st}" href="/admin/queue?status=${st}&user_id=${encodeURIComponent(u.id)}">${d.comment_counts![st]} ${st}</a>`,
						)
						.join(" ")}</div>`
				: ""
		}
  </div>
</div>

${moderatorNotes({
	target_kind: "user",
	target_id: u.id,
	notes,
	viewerId: viewer.id,
	viewerIsAdmin: viewer.role === "admin",
})}

<div class="card">
  <div class="card-head">
    <h3>Comments by ${escapeHtml(u.name)}</h3>
    <a class="btn" href="/admin/queue?status=all&user_id=${encodeURIComponent(u.id)}">Open in queue →</a>
  </div>
  <p class="muted">All statuses, newest first.</p>
  <div class="table-wrap"><table>
    <thead><tr><th>Status</th><th>When</th><th>Post</th><th>Body</th><th></th></tr></thead>
    <tbody>${commentsHtml}</tbody>
  </table></div>
  <div class="pager">${next}</div>
</div>

${auditTable(d.audit)}
`;
};
