/**
 * Free-text moderator reply composer (`@alpinejs/csp`).
 *
 * Inside the queue reply modal, `commentId`, `authorName`, and `postTitle`
 * are read from the enclosing `<dialog data-comment-id="..." ...>` dataset;
 * on `/admin/comments/:id` they come from `data-config` directly.
 */
import { dataConfig, escapeHtml } from "../escape";
import { REPLY_VARS_HINT } from "./reply-vars";

export type ReplyComposerOptions = {
	/** Comment ID (omit inside the queue modal where the dialog supplies it). */
	commentId?: string;
	/** Display name of the signed-in moderator. */
	modName: string;
	/** Author display name for `{name}` substitution. */
	authorName?: string;
	/** Post title (or slug) for `{post}` substitution. */
	postTitle?: string;
	/** Reload the page after posting. */
	reloadOnPost?: boolean;
	/** Dispatch `reply-posted` to close the enclosing modal after posting. */
	closeModalOnPost?: boolean;
	/** Offer the saved-reply picker as a prefill source. */
	offerSavedReplies?: boolean;
};

export const replyComposer = (o: ReplyComposerOptions): string => {
	const offer = o.offerSavedReplies !== false;
	const cfg = dataConfig({
		commentId: o.commentId ?? "",
		modName: o.modName,
		authorName: o.authorName ?? "",
		postTitle: o.postTitle ?? "",
		reloadOnPost: Boolean(o.reloadOnPost),
		closeModalOnPost: Boolean(o.closeModalOnPost),
	});
	return `<div class="reply-composer" x-data="replyComposer" data-config="${cfg}">
  <p class="muted m-0-5">Posting as <strong>${escapeHtml(o.modName)}</strong> — published immediately, no spam check.</p>
${
	offer
		? `  <p class="m-0-5">
    <button type="button" class="btn" @click="togglePicker"
            x-text="pickerLabel">Insert a saved reply</button>
  </p>
  <div x-show="pickerOpen" x-cloak class="mb-2">
    <input type="search" x-model="replyQuery" placeholder="Filter saved replies…"
           aria-label="Filter saved replies" class="w-full mb-2"
           x-show="hasReplies" x-cloak>
    <ul class="reply-list" x-show="hasReplies" x-cloak>
      <template x-for="r in filteredReplies" :key="r.id">
        <li>
          <button type="button"
                  :class="savedReplyId === r.id ? 'reply-pick active' : 'reply-pick'"
                  @click="pick(r)">
            <strong x-text="r.title"></strong>
            <span class="muted" x-text="r.scope"></span>
          </button>
        </li>
      </template>
    </ul>
    <p class="muted" x-show="emptyFilteredReplies" x-cloak>
      No saved replies match your filter.
    </p>
    <p class="muted" x-show="emptyReplies" x-cloak>
      No saved replies yet. Write the reply below — you can save it for reuse afterwards.
    </p>
    <p class="muted fs-xs">${escapeHtml(REPLY_VARS_HINT)}</p>
  </div>`
		: ""
}
  <label class="block">Reply (markdown)<br>
    <textarea :value="body" @input="onEdit" @keydown="onComposerKeydown" rows="8" maxlength="10000"
              placeholder="Write a reply…"
              class="textarea-mono-tall"></textarea>
  </label>
  <div class="muted fs-xs flex-row">
    <span>Ctrl/Cmd+Enter to post</span>
    <span x-text="charCountLabel">0 / 10,000</span>
  </div>
  <div x-show="previewing" x-cloak class="reply-preview my-2">
    <p class="muted m-0-25">Preview</p>
    <div x-ref="preview"><div x-ignore></div></div>
  </div>
  <p class="my-2">
    <label><input type="checkbox" x-model="notify"> Notify thread subscribers by email</label>
    <br><label><input type="checkbox" x-model="asStaff"> Reply as staff (shows a staff badge)</label>
  </p>
  <p>
    <button type="button" :disabled="sendDisabled" @click="send">Post reply</button>
    <button type="button" :disabled="sendDisabled" class="btn" @click="togglePreview"
            x-text="previewLabel">Preview</button>
    <button type="button" :disabled="bodyEmpty" class="btn" @click="toggleSave">Save for reuse</button>
  </p>
  <div x-show="saveOpen" x-cloak class="mt-2">
    <p class="muted m-0-25" x-show="tooLongToSave" x-cloak>
      Too long to save as a preset (over 8000 characters). It can still be posted.
    </p>
    <label class="block">Title<br>
      <input type="text" x-model="saveTitle" maxlength="120" class="w-full">
    </label>
    <label class="block mt-1">Scope<br>
      <select x-model="saveScope">
        <option value="private">private</option>
        <option value="shared">shared</option>
      </select>
    </label>
    <p class="mt-2">
      <button type="button" :disabled="saveDisabled" @click="saveForReuse">Save</button>
      <button type="button" :disabled="saving" class="btn" @click="closeSave">Cancel</button>
    </p>
  </div>
</div>`;
};
