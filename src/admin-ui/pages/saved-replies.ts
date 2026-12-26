/**
 * Saved Replies admin page — canned moderator responses (`@alpinejs/csp`).
 */
import type { SavedReply, User } from "../../db/queries";
import { dataConfig, escapeHtml, formatTime } from "../escape";
import { REPLY_VARS_HINT } from "../components/reply-vars";

const ownerCell = (
	reply: SavedReply,
	viewer: User,
	ownerName: string | null,
): string => {
	if (reply.owner_id === viewer.id) return '<span class="muted">you</span>';
	return ownerName ? escapeHtml(ownerName) : `<span class="muted">deleted user</span>`;
};

const scopePill = (scope: SavedReply["scope"]): string =>
	scope === "shared"
		? '<span class="pill approved">shared</span>'
		: '<span class="pill pill-private">private</span>';

const bodySnippet = (md: string, max = 120): string => {
	const flat = md.replace(/\s+/g, " ").trim();
	if (!flat) return "";
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

const replyRow = (
	reply: SavedReply,
	viewer: User,
	ownerName: string | null,
): string => {
	const canEdit =
		reply.owner_id === viewer.id ||
		(viewer.role === "admin" && reply.scope === "shared");
	const snippet = bodySnippet(reply.body_md);
	return `
<tr>
  <td>
    <div><strong>${escapeHtml(reply.title)}</strong></div>
    ${snippet ? `<div class="muted fs-sm">${escapeHtml(snippet)}</div>` : ""}
    <div class="muted fs-xs">updated ${formatTime(reply.updated_at)}</div>
  </td>
  <td>${scopePill(reply.scope)}</td>
  <td>${ownerCell(reply, viewer, ownerName)}</td>
  <td class="actions">
    ${canEdit ? `<a href="/admin/saved-replies/${escapeHtml(reply.id)}" class="btn">Edit</a>` : '<span class="muted">read-only</span>'}
  </td>
</tr>`;
};

export const renderSavedRepliesList = (
	replies: SavedReply[],
	viewer: User,
	ownersById: Map<string, string>,
): string => {
	const rows = replies.length
		? replies
				.map((r) => replyRow(r, viewer, ownersById.get(r.owner_id) ?? null))
				.join("")
		: '<tr><td colspan="4" class="muted">No saved replies yet.</td></tr>';
	return `
<div class="card">
  <h3 class="mt-0">Saved replies</h3>
  <p class="muted">
    Pre-written replies you (or your team) can drop into the moderation
    queue. Mark a reply as <strong>shared</strong> to make it visible to
    every mod and admin; <strong>private</strong> replies are visible
    only to you. Markdown goes through the same sanitizer as comment
    bodies; raw HTML is stripped.
  </p>
  <p><a href="/admin/saved-replies/new" class="btn">+ New saved reply</a></p>
  <div class="table-wrap"><table>
    <thead><tr>
      <th>Title</th><th>Scope</th><th>Owner</th><th>Actions</th>
    </tr></thead>
    <tbody>${rows}</tbody>
  </table></div>
</div>`;
};

export const renderSavedReplyForm = (opts: {
	existing: SavedReply | null;
	error: string | null;
	canChangeScope?: boolean;
}): string => {
	const e = opts.existing;
	const action = e
		? `/admin/api/saved-replies/${encodeURIComponent(e.id)}`
		: `/admin/api/saved-replies`;
	const method = e ? "PATCH" : "POST";
	const heading = e ? "Edit saved reply" : "New saved reply";
	const errorBanner = opts.error
		? `<div class="card card-bad"><strong>Error:</strong> ${escapeHtml(opts.error)}</div>`
		: "";
	const title = e?.title ?? "";
	const body = e?.body_md ?? "";
	const scope = e?.scope ?? "private";
	const deleteButton = e
		? `<button type="button" class="bad" :disabled="busy" @click="del">Delete saved reply</button>`
		: "";
	const cfg = dataConfig({
		action,
		method,
		id: e?.id ?? "",
	});
	return `
${errorBanner}
<div class="card" x-data="savedReplyForm" data-config="${cfg}">
  <h3 class="mt-0">${heading}</h3>
  <form @submit.prevent="submit">
    <p>
      <label>Title<br>
        <input type="text" name="title" required maxlength="120"
               value="${escapeHtml(title)}" class="max-w-480">
      </label>
    </p>
    <p>
      <label>Body (markdown)<br>
        <textarea name="body_md" x-ref="bodyField" @input="clearPreview" required rows="10"
                  maxlength="8000" class="textarea-mono-tall">${escapeHtml(body)}</textarea>
      </label>
      <span class="muted fs-xs">${escapeHtml(REPLY_VARS_HINT)}</span>
    </p>
    <div x-show="previewing" x-cloak class="reply-preview my-2">
      <p class="muted m-0-25">Preview</p>
      <div x-ref="preview"><div x-ignore></div></div>
    </div>
    <p>
      <label>Scope<br>
        <select name="scope">
          ${opts.canChangeScope === false ? "" : `<option value="private"${scope === "private" ? " selected" : ""}>Private — only you</option>\n          `}<option value="shared"${scope === "shared" ? " selected" : ""}>Shared — all mods + admins</option>
        </select>
      </label>
    </p>
    <p>
      <button type="submit" :disabled="busy">Save</button>
      <button type="button" class="btn" :disabled="busy" @click="togglePreview" x-text="previewLabel">Preview</button>
      ${deleteButton}
      <a href="/admin/saved-replies" class="btn">Cancel</a>
    </p>
  </form>
</div>`;
};
