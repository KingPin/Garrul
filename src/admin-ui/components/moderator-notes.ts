/**
 * Moderator notes card, shared by comment-detail and user-detail pages (`@alpinejs/csp`).
 */
import type { ModeratorNoteWithAuthor } from "../../db/queries";
import { dataConfig, escapeHtml, formatTime } from "../escape";

const NOTE_BODY_MAX = 4000;

export type ModeratorNotesOptions = {
	target_kind: "comment" | "user";
	target_id: string;
	notes: ModeratorNoteWithAuthor[];
	viewerId: string;
	viewerIsAdmin: boolean;
};

const noteRow = (
	n: ModeratorNoteWithAuthor,
	canDelete: boolean,
): string => `
<li class="note">
  <div class="note-meta muted">
    <strong>${escapeHtml(n.author_name ?? n.author_id)}</strong>
    · ${formatTime(n.created_at)}
    ${
			canDelete
				? `<button type="button" class="btn bad note-del"
              data-id="${escapeHtml(n.id)}"
              :disabled="busy" @click="removeFromEl">Delete</button>`
				: ""
		}
  </div>
  <div class="note-body">${escapeHtml(n.body)}</div>
</li>`;

export const moderatorNotes = (o: ModeratorNotesOptions): string => {
	const rows = o.notes
		.map((n) => noteRow(n, o.viewerIsAdmin || n.author_id === o.viewerId))
		.join("");
	const list = o.notes.length
		? `<ul class="note-list">${rows}</ul>`
		: `<p class="muted">No notes yet. Anything written here is visible to every moderator and to no one else.</p>`;
	const cfg = dataConfig({
		target_kind: o.target_kind,
		target_id: o.target_id,
	});
	return `
<div class="card" x-data="moderatorNotes" data-config="${cfg}">
  <h3>Moderator notes (${o.notes.length})</h3>
  <p class="muted m-0-5">
    Internal to the moderation team — never shown in the widget, and plain
    text, not markdown. Notes attached to a user account are included (without
    author attribution) in personal-data exports.
  </p>
  ${list}
  <label class="block mt-2">Add a note<br>
    <textarea x-model="body" rows="3" maxlength="${NOTE_BODY_MAX}"
              placeholder="Context for whoever picks this up next…"
              class="textarea-plain"></textarea>
  </label>
  <p class="mt-2">
    <button type="button" :disabled="addDisabled" @click="add">Add note</button>
  </p>
</div>`;
};
