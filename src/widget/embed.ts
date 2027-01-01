/**
 * Garrul embed widget — single-file vanilla TS, bundled into dist/embed.js.
 *
 * Host page contract:
 *   <div id="garrul" data-slug="post-slug-here"></div>
 *   <script src="https://comments.example.com/embed.js" defer></script>
 *
 * Optional data-* attributes:
 *   data-api="https://comments.example.com"  // origin of the Garrul Worker
 *   data-title="Post title"                  // sent on every comment create;
 *                                            // server keeps the first non-null
 *   data-url="https://blog/.../post-url"     // ditto
 *   data-published="2026-09-11T12:00:00Z"    // ditto (ISO 8601 or epoch ms);
 *                                            // anchors age-based auto-close,
 *                                            // recorded once on post creation
 *
 * Behavior:
 *   1. Mount a Shadow DOM on DOMContentLoaded.
 *   2. Render a skeleton so the slot reserves height within ~50ms.
 *   3. Fetch GET /api/v1/bootstrap?slug=<slug> — one call carrying the config,
 *      the session user, the first page of comments, and (when those surfaces
 *      are on) page engagement and subscribe-bell state. A self-hosted Worker
 *      older than this bundle answers 404 and the widget falls back to the five
 *      calls it replaced; see fetchBootstrap.
 *   4. Render the threaded tree once data arrives.
 *   5. On submit, POST /api/v1/comments. Reload list on success.
 *   6. "Load more" appends older top-level threads via ?before=<cursor>.
 *
 * XSS posture:
 *   - All untrusted text → textContent (never as parsed HTML).
 *   - Server-sanitized HTML (body_html, identicon SVG) is the only thing
 *     parsed as HTML, and it's parsed via Range.createContextualFragment
 *     after src/lib/markdown.ts has already allowlist-sanitized it.
 *   - Skeleton blocks are static template strings (no user input), and the
 *     stylesheet is build-time generated from styles.css — neither is
 *     reachable from anything a commenter can type.
 *
 * Why Shadow DOM: total style isolation. Host CSS can't bleed in; ours
 * can't bleed out. Public theming surface is the documented CSS variables
 * (docs/THEMING.md).
 */

// The stylesheet and string table come first on purpose: placing the large
// CSS string ahead of the JS lets gzip reuse more of the code that follows
// (~0.4 KB gzipped against the 30 KB budget). Keep them at the top.
// Generated from styles.css by scripts/build-styles.ts (gitignored, rebuilt by
// build:assets). Edit styles.css, never the .gen file.
import { STYLE_CSS } from "./styles.gen";
import { makeS, type StringTable, type WidgetKey } from "./strings";
import { actionErrorMessage, HttpStatusError, loadErrorMessage } from "./load-error";
import { watchForSignIn } from "./auth-recovery";
import { autoSizeTextarea } from "./autosize";
import {
	adoptLegacyDraft,
	type DraftSaver,
	disposeAllDrafts,
	draftKey,
	draftSaver,
	draftStorage,
	flushAllDrafts,
	legacyDraftKey,
} from "./drafts";
import { fireAllPending, type Pending, pendingFor, schedulePending } from "./pending-action";
import { authorKey, readAuthor, rememberAuthor } from "./author";
import { forgetGuestTokens, guestKeysKey, guestToken, rememberGuestToken } from "./guest-keys";
import { createTurnstileGate, type TurnstileGate } from "./turnstile-gate";
import {
	type ReactionCount,
	type ReactionKind,
	mergeReactionTotals,
	pickReactionKinds,
} from "./reactions";
// The node shape this file renders, plus the arithmetic that turns a POST echo
// into one. Kept out of here so the depth/flatten/placement rules are reachable
// from the DOM-free test pool — see the module header.
import {
	type PostedEcho,
	type SwapCtx,
	type TreeAuthor,
	type TreeNode,
	deletionHoldsFocus,
	expandShowMoreFocus,
	mergeEdited,
	prependAnchor,
	readPostedEcho,
	removeProvisionalThread,
	replaceCommentInPlace,
	replaceThreadInPlace,
	synthesizePosted,
	topLevelPlacement,
} from "./comment-node";
import {
	commentAnchorId,
	commentHref,
	commentIdFromHash,
	hashAction,
	listHolds,
	MAX_SEEK_PAGES,
	seekComment,
} from "./permalink";
import {
	type EditWindowState,
	TICK_MS,
	countdownStartsIn,
	editWindowLabel,
	editWindowState,
} from "./edit-window";
import { absoluteTime, isoTime, relativeTime } from "./time";
// The mount request and the wire shapes it carries. Kept out of this file so the
// fallback rule can be tested without a DOM — see boot.ts's header.
import {
	type BootstrapResponse,
	type ConfigResponse,
	type EngagementSection,
	type MountSeed,
	type PageVoteState,
	type SortKey,
	type SubscriptionSection,
	fetchBootstrap,
	fetchConfig,
	formTokenWanted,
	postMetaFromDataset,
} from "./boot";
import { highlightCode, setCodeHighlight } from "./code-highlight";
import { createFormTokenCache } from "./form-token";
import { attachImageControls, imageUploadsOn, setImageUploads } from "./image-upload";

// The widget's translator. A module singleton is correct only because init()
// binds exactly one `#garrul` element per page; a multi-mount widget would have
// to carry this on WidgetCtx instead. Read through `s(...)` at render time
// rather than captured into module constants, so the swap below takes effect on
// the first render of the tree.
let { s, sAround } = makeS();

// The resolved locale, and the two things negotiation is fed from. All three
// are module state for the same single-mount reason as the translator above.
//
// `locale` stays "en" until /api/v1/config answers, which is deliberate: the
// server owns negotiation (it knows the operator's default_locale and which
// locales are reviewed enough to auto-select), so the widget asks rather than
// guesses. Nothing but the loading skeleton renders before the answer arrives.
let locale = "en";
/** `data-lang` on the mount element — the operator's explicit choice. */
let langExplicit = "";
/** The host page's `<html lang>`. A hint; the server may decline to use it. */
let langHint = "";

/**
 * The server's comment-length ceiling, from /api/v1/config. Module state for
 * the same single-mount reason as the translator, and seeded with the value
 * lib/markdown.ts actually enforces so the counter is right even if the config
 * call is the one thing that fails.
 */
let maxBodyChars = 10_000;
/** How close to the ceiling the counter appears. Silent above this. */
const COUNT_WARN_AT = 500;
const REPORT_UNDO_MS = 5000;

/** Operator override for the staff badge (config `staff_badge_label`); null = locale string. */
let staffLabel: string | null = null;

const isStaff = (me: Me): boolean => me?.role === "mod" || me?.role === "admin";

/** Unchecked by default: a mod's comment is a reader's comment unless they say otherwise. */
const buildStaffToggle = (): HTMLLabelElement => {
	const wrap = el("label", "gr-staff-toggle");
	const cb = el("input");
	cb.type = "checkbox";
	cb.className = "gr-staff-cb";
	cb.name = "as_staff";
	wrap.append(cb, document.createTextNode(` ${s("w.post_as_staff")}`));
	return wrap;
};

/** The POST fragment for the toggle inside `scope`; empty when absent or unchecked. */
const asStaffField = (scope: ParentNode): { as_staff?: true } =>
	(scope.querySelector(".gr-staff-cb") as HTMLInputElement | null)?.checked
		? { as_staff: true }
		: {};

/** Counter backing `nextId` — one sequence for every generated element id. */
let idCounter = 0;

/** A unique id with the given prefix, for aria-describedby/aria-labelledby targets. */
const nextId = (prefix: string): string => `${prefix}-${++idCounter}`;

/**
 * Build an API URL carrying the resolved locale.
 *
 * Server error bodies are rendered verbatim by the widget, so a German reader
 * hitting a rate limit has to get the German sentence. `?lang=` rather than a
 * header because a header would need adding to Access-Control-Allow-Headers on
 * every cross-site embed (src/lib/cors.ts).
 *
 * English sends nothing at all — it is the server's default, so the param would
 * be pure noise on the overwhelming majority of requests.
 */
const apiUrl = (base: string, path: string): string =>
	locale === "en"
		? base + path
		: `${base + path + (path.indexOf("?") < 0 ? "?" : "&")}lang=${encodeURIComponent(locale)}`;

/**
 * Every widget request rides the session cookie, and every JSON request has the
 * same method/header/body shape. Two helpers instead of the same options object
 * at twenty call sites, and one place to look when the fetch contract changes.
 */
const apiFetch = (base: string, path: string, init?: RequestInit): Promise<Response> =>
	fetch(apiUrl(base, path), { credentials: "include", ...init });

const apiJson = (
	base: string,
	path: string,
	body: unknown,
	method = "POST",
	headers?: Record<string, string>,
): Promise<Response> =>
	apiFetch(base, path, {
		method,
		headers: { "content-type": "application/json", ...headers },
		body: JSON.stringify(body),
	});

/**
 * A 401, or the missing-name 400 for a widget that believes it is signed in:
 * the session ended elsewhere. Any other 400 is the reader's to fix and keeps
 * its own message.
 */
const sessionLost = (res: Response, json: { code?: string } | null, signedIn: boolean): boolean =>
	res.status === 401 || (signedIn && res.status === 400 && json?.code === "name_required");

// Mark a vote button with its state: set/unset data-mine to highlight it visually,
// and set aria-pressed so screen readers know whether the user's vote is cast.
const markVote = (btn: HTMLElement, on: boolean): void => {
	if (on) btn.dataset.mine = "1";
	else delete btn.dataset.mine;
	btn.setAttribute("aria-pressed", String(on));
};

type VoteResponse = {
	ok: boolean;
	comment_id: string;
	score_up: number;
	score_down: number;
	my_vote: -1 | 0 | 1;
};

type ReactionResponse = {
	ok: boolean;
	added: boolean;
	/** Absent on a Worker deployed before the field existed — the widget is
	 *  served by the same Worker, so this is belt-and-braces, but a stale
	 *  cached embed.js against a newer API is the shape that does happen. */
	reactions?: Record<string, number>;
};

type ListResponse = {
	post: unknown;
	threads: TreeNode[];
	next_cursor: string | null;
	// The order this page was actually built in. Optional: a server older than
	// `default_sort` omits it, and the widget then keeps whatever it asked for —
	// falling back to `new` when it asked for nothing, which is the mount case:
	// the reader's preference starts null because choosing the default is the
	// server's job, and a server too old to send `sort` is also too old to have
	// applied one.
	sort?: SortKey;
	// Per-post thread-lifecycle state (src/lib/thread.ts). The widget shows the
	// composer only when accepting_comments is true; closed_reason picks the
	// notice copy. Both optional so an older server (pre-thread-lifecycle) that
	// omits them degrades to "open".
	accepting_comments?: boolean;
	closed_reason?: "comments_disabled" | "post_closed" | "sunset" | "aged_out" | null;
};

type Me = {
	id: string;
	provider: string;
	name: string;
	email: string | null;
	avatar_url: string | null;
	is_admin: boolean;
	/** From /auth/me (publicUser). Gates the post-as-staff box; the server re-checks. */
	role?: "user" | "mod" | "admin";
} | null;


/**
 * The `<time>` element behind a comment's timestamp. The visible label is
 * relative ("2 hours ago"), the `datetime` attribute keeps the exact ISO value
 * for machines and copy-paste, and `title` carries the reader's local wall
 * clock — so nothing that used to be readable off the old UTC string is lost.
 */
const buildTime = (ts: number): HTMLTimeElement => {
	const e = el("time", "gr-time", relativeTime(ts, Date.now(), locale));
	e.dateTime = isoTime(ts);
	e.title = absoluteTime(ts, locale);
	return e;
};

const el = <K extends keyof HTMLElementTagNameMap>(
	tag: K,
	cls?: string,
	text?: string,
): HTMLElementTagNameMap[K] => {
	const e = document.createElement(tag);
	if (cls) e.className = cls;
	if (text != null) e.textContent = text;
	return e;
};

/**
 * The composer's inline status box: submit errors and the Turnstile notices. A
 * polite live region so a screen-reader user learns that a post failed or that
 * the anti-spam check needs them — neither of which was announced before, since
 * the visible change happens well away from the button they just activated.
 *
 * `role="status"` carries an implicit `aria-live="polite"`; both are set because
 * older AT pairs honour one or the other.
 *
 * The box is never hidden via `hidden` or `display: none`. Both remove an
 * element from the accessibility tree, and a live region has to already be in
 * that tree when its text changes for the change to be announced — a region
 * that appears and fills in at the same moment is precisely the case screen
 * readers miss. So it stays in the tree permanently and `.gr-error:empty`
 * collapses it out of the layout while it holds no message.
 *
 * That rule uses `position: absolute` rather than a zero height because these
 * boxes are flex children (`.gr-form` gap 0.5rem, `.gr-reply-form` gap 0.4rem)
 * and a flex item earns its share of the gap however small it is. Taking it out
 * of flow avoids having to cancel two different gap values. No offsets are set,
 * so it stays at its static position and cannot extend the page.
 */
const statusBox = (cls: string): HTMLElement => {
	const box = el("div", cls);
	box.setAttribute("role", "status");
	box.setAttribute("aria-live", "polite");
	return box;
};

/**
 * Show a message in a `statusBox`. Setting the text is all that's needed: the
 * box is already in the accessibility tree, so this is a live mutation, and
 * going from empty to non-empty is what makes it visible again.
 */
const showStatus = (
	box: HTMLElement,
	message: string,
	kind: "error" | "notice" = "error",
): void => {
	box.classList.toggle("is-notice", kind === "notice");
	box.textContent = message;
};

const clearStatus = (box: HTMLElement): void => {
	box.textContent = "";
	box.classList.remove("is-notice");
};

/** Why an action did not go through (`fail`), or drop that message (`clear`). */
type ActionStatus = {
	fail: (err: unknown, body: { error?: string } | null) => void;
	clear: () => void;
};

/**
 * One error box for a row or bar. It is made on the first failure, appended to
 * `host()`, and reused after that, so a row that never fails has no box at all.
 */
const lazyActionStatus = (
	host: () => HTMLElement,
	key?: "w.load_more_failed",
): ActionStatus => {
	let box: HTMLElement | null = null;
	let text = "";
	// The first message is written a tick after the box joins the tree: a live
	// region that appears already filled is the case screen readers miss.
	let flush: ReturnType<typeof setTimeout> | null = null;
	return {
		fail: (err, body) => {
			const detail = actionErrorMessage(err, body, s);
			text = key ? s(key, { detail }) : detail;
			if (box) {
				if (flush === null) showStatus(box, text);
				return;
			}
			const made = statusBox("gr-error is-inline");
			box = made;
			host().appendChild(made);
			flush = setTimeout(() => {
				flush = null;
				showStatus(made, text);
			}, 0);
		},
		clear: () => {
			if (flush !== null) clearTimeout(flush);
			flush = null;
			if (box) clearStatus(box);
		},
	};
};

/**
 * The "<label> \u00b7 Undo" mark that replaces a delayed action's button (Report,
 * row Unsubscribe). `restore` is the button Undo brings back. A null `pending`
 * draws the settled, Undo-less form (a rebuild while the request is in flight).
 */
const undoMark = (label: string, id: string, restore: HTMLElement, pending: Pending | null): HTMLElement => {
	const done = el("span", "gr-reported", pending ? `${label} \u00b7 ` : label);
	if (!pending) return done;
	const undoBtn = el("button", undefined, s("w.undo"));
	undoBtn.type = "button";
	// Screen readers would otherwise announce only "Undo".
	const said = el("span", undefined, label);
	said.id = id;
	said.hidden = true;
	undoBtn.setAttribute("aria-describedby", id);
	done.append(said, undoBtn);
	undoBtn.addEventListener("click", () => {
		// The request already went out (a rebuild kept this mark past its window):
		// Undo undoes nothing, so retire it instead of restoring the button.
		if (pending.settled) {
			if (done.isConnected) retireUndo(done, label);
			return;
		}
		pending.cancel();
		if (done.isConnected) {
			done.replaceWith(restore);
			restore.focus();
		}
	});
	return done;
};

// Per-row settle hooks, by subscription id. Module-level because a reload
// rebuilds the bell during a row's Undo window: the old bell's DELETE must reach
// the row the new bell drew.
const unsubRowUi = new Map<
	string,
	{ isConnected(): boolean; sent(): void; fail(msg: string): void }
>();
const unsubbing = new Set<string>();
// Live ActionStatus per `.gr-actions` row and in-flight delayed actions, so
// failures after an Undo window route to the row on screen (even if a
// re-render replaced the row mid-flight).
const rowStatusOf = new WeakMap<HTMLElement, ActionStatus>();
const inFlightActions = new Set<string>();

const markHasFocus = (mark: HTMLElement): boolean => {
	const active = (mark.getRootNode() as Document | ShadowRoot).activeElement;
	return active === mark || (active != null && active === mark.querySelector("button"));
};

/** The request is on its way: drop Undo, its description and the separator, keeping focus on a live node. */
const retireUndo = (mark: HTMLElement, label: string): void => {
	const hadFocus = markHasFocus(mark);
	mark.textContent = label;
	if (hadFocus) {
		mark.tabIndex = -1;
		mark.focus();
	}
};

/** The request failed: put the button back, and focus with it if focus was on the mark. */
const restoreFromMark = (mark: HTMLElement, restore: HTMLElement): void => {
	const hadFocus = markHasFocus(mark);
	mark.replaceWith(restore);
	if (hadFocus) restore.focus();
};

/**
 * Parse a TRUSTED HTML chunk into a DocumentFragment. Use only for content
 * we control (style tag) or server-sanitized output (body_html, identicon SVG).
 */
const parseTrustedHtml = (html: string): DocumentFragment => {
	const range = document.createRange();
	return range.createContextualFragment(html);
};

/** Grow a composer to fit its content, capped against the live viewport. */
const autoSize = (ta: HTMLTextAreaElement): void =>
	autoSizeTextarea(ta, window.innerHeight);

// ── Draft autosave ──────────────────────────────────────────────────────────
// A long comment shouldn't vanish on an accidental reload or a failed submit.
// Drafts live ONLY in the visitor's own browser (localStorage), keyed by the
// Worker origin, the slug, and the parent id for replies, so two Garrul
// installs embedded on the same host origin never read each other's drafts.
// No server state, no PII leaves the device; the value is re-inserted via
// textarea.value (never as HTML), so no XSS surface. Key shape and legacy
// (slug-only) adoption live in ./drafts (DOM-free, unit-tested).

// The saver behind each draft textarea, so submit() can reach the top one.
const draftOf = new WeakMap<HTMLTextAreaElement, DraftSaver>();
const resetToWrite = new WeakMap<HTMLTextAreaElement, () => void>();
const syncCount = new WeakMap<HTMLTextAreaElement, () => void>();

const clearDraft = (key: string): void => {
	try {
		localStorage.removeItem(key);
	} catch {
		// Safari private mode / disabled storage: nothing to clear.
	}
};

/**
 * Wire a textarea to localStorage: restore any saved draft on mount, then
 * persist (debounced) on input. Returns the saver so the reply form can flush
 * on Cancel and drop on a successful post (see draftSaver). All storage access
 * is wrapped — a throwing localStorage (Safari private mode, quota, disabled)
 * degrades to no autosave, never breaks the composer.
 */
const attachDraft = (
	ta: HTMLTextAreaElement,
	key: string,
	legacyKey: string,
): DraftSaver => {
	try {
		// draftStorage() absorbs a throwing `localStorage` getter or a full
		// quota, so a blocked store degrades to a page-lifetime copy.
		adoptLegacyDraft(draftStorage(), key, legacyKey);
		const saved = draftStorage().getItem(key);
		// Only restore into an empty field so we never clobber a server-provided
		// or already-typed value.
		if (saved && !ta.value) {
			ta.value = saved;
			syncCount.get(ta)?.();
			// Same shape as the edit prefill: content arrives before the form is in
			// the DOM (buildForm builds, the caller mounts), and an unmounted
			// textarea can't be measured. Defer to just after the mount — the same
			// microtask trick buildReplyForm uses to observe its own parent.
			queueMicrotask(() => autoSize(ta));
		}
	} catch {
		// Storage unavailable — skip restore.
	}
	const saver = draftSaver(draftStorage, key, () => ta.value);
	ta.addEventListener("input", saver.schedule);
	draftOf.set(ta, saver);
	return saver;
};

// ── Remembered author ───────────────────────────────────────────────────────
// Anonymous readers get their name (and notify email, when they gave one)
// prefilled on the next visit. Shape and merge rules live in ./author.

/**
 * `localStorage`, or null where merely touching the getter throws — or where
 * the operator opted out with `data-remember="off"` (a privacy policy that
 * can't cover a stored address). Every author read and write goes through here.
 */
const authorStore = (host: HTMLElement): Storage | null => {
	if (host.dataset.remember === "off") return null;
	try {
		return localStorage;
	} catch {
		return null;
	}
};

/** Fill an input from saved details, only when the reader hasn't typed. */
const prefill = (input: HTMLInputElement | null, value: string): void => {
	if (input && value && !input.value) input.value = value;
};

type MdFormat = {
	before?: string;
	after?: string;
	linePrefix?: string;
	placeholder?: string;
};

/**
 * Apply a markdown formatting action to the textarea's current selection.
 * Inline formats wrap the selection (or a placeholder when empty); block
 * formats prefix every selected line. Keeps focus and re-fires `input` so the
 * preview/required state stays in sync.
 */
const applyMarkdown = (ta: HTMLTextAreaElement, fmt: MdFormat): void => {
	// A locked field (post in flight, prefill loading, edit window closed) takes
	// no edits from any path, not just the ones that type.
	if (ta.readOnly || ta.disabled) return;
	const { selectionStart, selectionEnd, value } = ta;
	let from: number;
	let text: string;
	let keep: [number, number];
	if (fmt.linePrefix) {
		const lineStart = value.lastIndexOf("\n", selectionStart - 1) + 1;
		const block = value.slice(lineStart, selectionEnd);
		const prefixed = block
			.split("\n")
			.map((line) => fmt.linePrefix + line)
			.join("\n");
		from = lineStart;
		text = prefixed;
		keep = [lineStart, lineStart + prefixed.length];
	} else {
		const before = fmt.before ?? "";
		const after = fmt.after ?? "";
		const inner = value.slice(selectionStart, selectionEnd) || fmt.placeholder || "";
		from = selectionStart;
		text = before + inner + after;
		keep = [selectionStart + before.length, selectionStart + before.length + inner.length];
	}
	ta.focus();
	ta.setSelectionRange(from, selectionEnd);
	// execCommand is the only write the browser records on the undo stack, so
	// Ctrl+Z can take a toolbar action back. Assigning `value` clears that stack.
	// Where execCommand is unavailable or refuses, fall back to setRangeText.
	if (!document.execCommand("insertText", false, text)) {
		ta.setRangeText(text, from, selectionEnd, "end");
		ta.dispatchEvent(new Event("input", { bubbles: true }));
	}
	ta.selectionStart = keep[0];
	ta.selectionEnd = keep[1];
};

// Toolbar buttons, left to right. `label` is the visible glyph — untranslated,
// because B/I/❝/• read as icons the way a word processor's do. `title` names the
// string key for the tooltip / aria-label; `ph` names the key for the sample
// text inserted when nothing is selected. Both are resolved at build time, not
// module-init time, so the locale is already known.
const TOOLBAR: {
	label: string;
	title: WidgetKey;
	ph?: WidgetKey;
	fmt: MdFormat;
}[] = [
	{ label: "B", title: "w.md.bold", ph: "w.md.ph.bold", fmt: { before: "**", after: "**" } },
	{ label: "I", title: "w.md.italic", ph: "w.md.ph.italic", fmt: { before: "_", after: "_" } },
	{ label: "🔗", title: "w.md.link", ph: "w.md.ph.link", fmt: { before: "[", after: "](https://)" } },
	{ label: "</>", title: "w.md.code", ph: "w.md.ph.code", fmt: { before: "`", after: "`" } },
	{ label: "❝", title: "w.md.quote", fmt: { linePrefix: "> " } },
	{ label: "•", title: "w.md.list", fmt: { linePrefix: "- " } },
];

const buildToolbar = (ta: HTMLTextAreaElement): HTMLElement => {
	const bar = el("div", "gr-toolbar");
	bar.setAttribute("role", "toolbar");
	bar.setAttribute("aria-label", s("w.toolbar"));
	for (const item of TOOLBAR) {
		const btn = el("button", "gr-toolbar-btn", item.label);
		btn.type = "button";
		const title = s(item.title);
		btn.title = title;
		btn.setAttribute("aria-label", title);
		const fmt: MdFormat = item.ph
			? { ...item.fmt, placeholder: s(item.ph) }
			: item.fmt;
		btn.addEventListener("click", () => applyMarkdown(ta, fmt));
		bar.appendChild(btn);
	}
	return bar;
};

/**
 * The two keyboard shortcuts every comment box a reader has already used has:
 * Cmd/Ctrl+Enter posts, Escape backs out. The widget shipped with no keydown
 * handler at all, so a keyboard user had to tab past the preview tab, the six
 * toolbar buttons and the captcha to reach Post.
 *
 * Bound on the form, not the textarea, so it works from the name field and the
 * notify checkbox too.
 */
const bindComposerKeys = (
	form: HTMLFormElement,
	key: string,
	onCancel?: () => void,
): void => {
	form.addEventListener("keydown", (e) => {
		// An IME candidate window owns both keys while composing; Enter picks a
		// candidate and Escape cancels the composition. Posting half a word of
		// Japanese because the widget grabbed the keystroke is the failure mode.
		if (e.isComposing) return;
		const busy = busyKeys.has(key);
		if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
			e.preventDefault();
			// requestSubmit(), not submit(): submit() skips the submit event, and
			// the submit event is where every form in this widget does its work.
			// A held key auto-repeats, and each repeat used to be another post.
			if (!e.repeat && !busy) form.requestSubmit();
			return;
		}
		if (e.key === "Escape" && onCancel) {
			e.preventDefault();
			// The host page may run its own Escape handler (lightbox, drawer,
			// modal). Closing a reply box should not also close whatever the
			// reader has open around it.
			e.stopPropagation();
			// Mid-post the box stays: its text is what is being sent.
			if (!busy) onCancel();
		}
	});
};

// Composers with a post in flight, keyed by draft key rather than by form, so
// a form a reload rebuilds is still the same busy composer. `inflight` holds
// the posts themselves: loadOnce waits them out before tearing the tree down.
const busyKeys = new Set<string>();
const inflight = new Set<Promise<void>>();
// Composers with an image upload in flight; postOnce refuses to send meanwhile.
const uploadBusy = new WeakMap<HTMLTextAreaElement, () => boolean>();
// Attach and paste are for signed-in readers only; set on every mount.
let uploadsSignedIn = false;
// Handed-off forms, locked until the reload replaces them. A reload that fails
// keeps the tree (and so these forms): loadFailed unlocks them, loadOnce's
// teardown drops them.
const heldForms = new Set<() => void>();

/**
 * Run `run` as the one post for composer `key`; a submit while it runs is
 * dropped (Ctrl+Enter three times used to send three). The textarea is
 * read-only and the toolbar and `cancel` disabled until it settles, so nothing
 * typed mid-post is lost to the clear that follows success.
 *
 * `run` must call the `handOff` it gets before it reloads: loadOnce waits on
 * every post still in `inflight`, its own included. Handing off leaves the
 * form locked for good — the reload is about to replace it, and until then it
 * still holds the text just sent, so unlocking it is an invitation to send it
 * twice. A read-only textarea is also what refuses that form's next submit
 * once `key` is free again; the form the reload builds starts unlocked.
 */
const postOnce = (
	form: HTMLFormElement,
	key: string,
	run: (handOff: (restore?: () => void) => void) => Promise<void>,
	cancel?: HTMLButtonElement,
): void => {
	const ta = form.querySelector("textarea");
	// A pick or paste still uploading: its image has to land before the text goes.
	if (busyKeys.has(key) || ta?.readOnly || (ta && uploadBusy.get(ta)?.())) return;
	const locked = [...form.querySelectorAll<HTMLButtonElement>(".gr-toolbar-btn")];
	if (cancel) locked.push(cancel);
	const lock = (on: boolean): void => {
		// An expired editor stays closed: the settle after a refused save must not
		// hand back a field the window has shut (expire() marks the form).
		if (!on && form.hasAttribute("data-expired")) {
			// Cancel is the only way out of a closed editor, so it comes back.
			if (cancel) {
				cancel.disabled = false;
				// Save was disabled while focused. Chrome can still report it as the active
				// element until focus fixup runs, so test for a disabled one too.
				const active = (form.getRootNode() as Document | ShadowRoot).activeElement;
				if (!active || (active as HTMLButtonElement).disabled) cancel.focus();
			}
			return;
		}
		if (ta) ta.readOnly = on;
		for (const b of locked) b.disabled = on;
	};
	let settle = (): void => {};
	const p = new Promise<void>((r) => {
		settle = r;
	});
	let handedOff = false;
	const leave = (): void => {
		inflight.delete(p);
		settle();
	};
	busyKeys.add(key);
	inflight.add(p);
	lock(true);
	// `restore` undoes what a post that landed consumed (the sent text), for a
	// reload that fails and so leaves this form on screen. Not passed when the
	// post did not land: the reader keeps the text.
	void run((restore) => {
		handedOff = true;
		leave();
		heldForms.add(() => {
			restore?.();
			lock(false);
			if (!form.hasAttribute("data-expired"))
				for (const b of form.querySelectorAll<HTMLButtonElement>("button[type=submit]"))
					b.disabled = false;
		});
	}).finally(() => {
		leave();
		busyKeys.delete(key);
		if (!handedOff) lock(false);
	});
};

/**
 * Wrap a composer textarea in a GitHub-style "Write | Preview" tab strip.
 * Returns a container that should be inserted where the textarea would have
 * gone; the textarea is moved inside it.
 *
 * Preview renders server-side via POST /api/v1/preview, so the HTML shown is
 * byte-identical to a posted comment (same sanitizer) — we inject it with
 * parseTrustedHtml at the same trust level as stored body_html.
 */
const buildWritePreview = (
	textarea: HTMLTextAreaElement,
	apiBase: string,
	compact = false,
): HTMLElement => {
	const wrap = el("div", compact ? "gr-compose gr-compose-nested" : "gr-compose");
	const tabs = el("div", "gr-tabs");
	tabs.setAttribute("role", "tablist");
	tabs.setAttribute("aria-label", s("w.tab.list"));
	const writeTab = el("button", "gr-tab gr-tab-active", s("w.tab.write"));
	writeTab.type = "button";
	writeTab.id = nextId("gr-tab-write");
	writeTab.setAttribute("role", "tab");
	writeTab.setAttribute("aria-selected", "true");
	const previewTab = el("button", "gr-tab", s("w.tab.preview"));
	previewTab.type = "button";
	previewTab.id = nextId("gr-tab-preview");
	previewTab.setAttribute("role", "tab");
	previewTab.setAttribute("aria-selected", "false");
	// Roving tabindex: exactly one tab sits in the sequential Tab order.
	previewTab.tabIndex = -1;
	tabs.append(writeTab, previewTab);

	const toolbar = buildToolbar(textarea);
	// Every composer in the widget (top-level, reply, edit) is wrapped here, so
	// this is the one place that has to grow the box while the author types.
	// applyMarkdown fires `input` (execCommand does it itself), so toolbar insertions size too.
	textarea.addEventListener("input", () => autoSize(textarea));
	// One row under the box: what you can write on the left, how to send it on
	// the right. The whole row hides together in Preview mode.
	const hintId = nextId("gr-hint");
	const hint = el("div", "gr-md-hint");
	hint.id = hintId;
	// Silent until the author is close to the ceiling. A permanent "9,847 left"
	// on a limit almost nobody reaches is a nag, not information — the counter
	// is here for the person pasting an essay, and for them it has to appear
	// before they hit Post, not after the server rejects it.
	const counter = el("span", "gr-count");
	counter.hidden = true;
	const paintCount = (): void => {
		const left = maxBodyChars - textarea.value.length;
		counter.hidden = left > COUNT_WARN_AT;
		if (counter.hidden) return;
		counter.textContent =
			left < 0 ? s("w.count_over", { n: -left }) : s("w.count_left", { n: left });
		counter.classList.toggle("is-over", left < 0);
	};
	textarea.addEventListener("input", paintCount);
	syncCount.set(textarea, paintCount);
	paintCount();
	hint.append(
		el("span", undefined, s("w.md_hint")),
		counter,
		el("span", "gr-kbd-hint", s("w.kbd_hint")),
	);
	if (uploadsSignedIn && imageUploadsOn()) {
		const status = el("span", "gr-upload-status");
		status.setAttribute("role", "status");
		const { busy } = attachImageControls(
			textarea,
			toolbar,
			async (blob) => {
				const ctl = new AbortController();
				const timer = setTimeout(() => ctl.abort(), 60000);
				try {
					const res = await apiFetch(apiBase, "/api/v1/uploads", {
						method: "POST",
						headers: { "content-type": blob.type },
						body: blob,
						signal: ctl.signal,
					});
					const j = res.status === 201 ? ((await res.json().catch(() => null)) as { url?: string } | null) : null;
					return { status: res.status, url: j?.url };
				} catch {
					return { status: 0 };
				} finally {
					clearTimeout(timer);
				}
			},
			(msg) => {
				status.textContent = msg ?? "";
			},
			(p) => {
				const q = p.then(
					() => {},
					() => {},
				);
				inflight.add(q);
				void q.then(() => inflight.delete(q));
			},
		);
		uploadBusy.set(textarea, busy);
		hint.append(status);
	}
	textarea.setAttribute("aria-describedby", hintId);
	const pane = el("div", "gr-preview");
	pane.hidden = true;
	pane.id = nextId("gr-panel-preview");
	pane.setAttribute("role", "tabpanel");
	pane.setAttribute("aria-labelledby", previewTab.id);
	// Rendered preview HTML usually has no focusable content, so the panel
	// itself takes the tab stop (hidden in Write mode, so no extra stop there).
	pane.tabIndex = 0;
	// The Write tabpanel groups the textarea with its hint row so both tabs
	// control a real panel; the toolbar stays in the shared header row and
	// keeps hiding on its own.
	const writePanel = el("div", "gr-write");
	writePanel.id = nextId("gr-panel-write");
	writePanel.setAttribute("role", "tabpanel");
	writePanel.setAttribute("aria-labelledby", writeTab.id);
	writePanel.append(textarea, hint);
	writeTab.setAttribute("aria-controls", writePanel.id);
	previewTab.setAttribute("aria-controls", pane.id);

	const showWrite = (): void => {
		writeTab.classList.add("gr-tab-active");
		previewTab.classList.remove("gr-tab-active");
		writeTab.setAttribute("aria-selected", "true");
		previewTab.setAttribute("aria-selected", "false");
		writeTab.tabIndex = 0;
		previewTab.tabIndex = -1;
		toolbar.hidden = false;
		writePanel.hidden = false;
		pane.hidden = true;
	};
	resetToWrite.set(textarea, showWrite);

	let previewSeq = 0;
	const showPreview = async (): Promise<void> => {
		previewTab.classList.add("gr-tab-active");
		writeTab.classList.remove("gr-tab-active");
		previewTab.setAttribute("aria-selected", "true");
		writeTab.setAttribute("aria-selected", "false");
		previewTab.tabIndex = 0;
		writeTab.tabIndex = -1;
		toolbar.hidden = true;
		writePanel.hidden = true;
		pane.hidden = false;
		// Every request takes a number; only the latest may write the pane, so a
		// slow earlier response cannot overwrite a newer preview.
		const seq = ++previewSeq;
		const body = textarea.value.trim();
		if (!body) {
			pane.textContent = s("w.preview.empty");
			return;
		}
		pane.textContent = s("w.preview.loading");
		try {
			const res = await apiJson(apiBase, "/api/v1/preview", { body });
			if (!res.ok) throw new Error(String(res.status));
			const data = (await res.json()) as { html?: string };
			if (seq !== previewSeq) return;
			pane.textContent = "";
			pane.appendChild(parseTrustedHtml(data.html ?? ""));
			highlightCode(pane);
		} catch {
			if (seq === previewSeq) pane.textContent = s("w.preview.failed");
		}
	};

	writeTab.addEventListener("click", showWrite);
	previewTab.addEventListener("click", () => {
		void showPreview();
	});
	// Manual activation per the WAI-ARIA tabs pattern: arrows/Home/End move
	// focus between the tabs, Enter/Space (a button's native click) activates.
	// Selection deliberately does not follow focus — Preview costs a network
	// round-trip, so arrowing across it must not fire a fetch.
	tabs.addEventListener("keydown", (e) => {
		const order = [writeTab, previewTab];
		const idx = order.indexOf(e.target as HTMLButtonElement);
		if (idx === -1) return;
		let next: number;
		if (e.key === "ArrowLeft" || e.key === "ArrowRight") next = 1 - idx;
		else if (e.key === "Home") next = 0;
		else if (e.key === "End") next = 1;
		else return;
		const from = order[idx];
		const to = order[next];
		if (!from || !to) return;
		e.preventDefault();
		from.tabIndex = -1;
		to.tabIndex = 0;
		to.focus();
	});

	// Tabs and toolbar share one header row (GitHub-style): tabs left,
	// formatting buttons right. The toolbar hides itself in Preview mode,
	// and the row wraps to two lines on narrow embeds.
	const head = el("div", "gr-compose-head");
	head.append(tabs, toolbar);
	wrap.append(head, writePanel, pane);
	return wrap;
};

const buildSkeleton = (): DocumentFragment => {
	const frag = document.createDocumentFragment();
	const root = el("div", "gr-root");
	const list = el("div", "gr-list");
	list.setAttribute("role", "status");
	list.setAttribute("aria-busy", "true");
	list.setAttribute("aria-label", s("w.loading_comments"));
	for (let i = 0; i < 3; i++) {
		const row = el("article", "gr-comment");
		const avatarWrap = el("div", "gr-avatar");
		avatarWrap.appendChild(el("div", "gr-skel gr-skel-avatar"));
		const lines = el("div");
		lines.style.cssText = "flex:1;display:flex;flex-direction:column;gap:0.4em;";
		const widths = ["30%", "85%", "65%"];
		for (const w of widths) {
			const line = el("div", "gr-skel gr-skel-line");
			line.style.width = w;
			lines.appendChild(line);
		}
		row.append(avatarWrap, lines);
		list.appendChild(row);
	}
	root.appendChild(list);
	frag.appendChild(root);
	return frag;
};

const buildAvatar = (a: TreeAuthor): HTMLElement => {
	const wrap = el("div", "gr-avatar");
	if (a.avatar_url) {
		const img = el("img");
		img.setAttribute("src", a.avatar_url);
		img.setAttribute("alt", "");
		// The 40px wrapper already reserves the box, so these buy no layout
		// stability — they buy the network. A long thread is a long thread of
		// provider avatars, every one of them a separate cross-origin request
		// fired eagerly and decoded on the main thread while the reader is still
		// looking at the first comment.
		img.setAttribute("width", "40");
		img.setAttribute("height", "40");
		img.setAttribute("loading", "lazy");
		img.setAttribute("decoding", "async");
		// Provider CDNs get no referrer: which post someone is reading is not
		// GitHub's or Google's business.
		img.setAttribute("referrerpolicy", "no-referrer");
		wrap.appendChild(img);
	} else if (a.avatar_svg) {
		wrap.appendChild(parseTrustedHtml(a.avatar_svg));
	}
	return wrap;
};

type WidgetCtx = {
	apiBase: string;
	apiOrigin: string;
	slug: string;
	host: HTMLElement;
	root: ShadowRoot;
	me: Me;
	editWindowMs: number;
	turnstileSiteKey: string | null;
	// Operator opted into challenging signed-in commenters as well. The server
	// already folded the site key into this answer, so it is only ever true on
	// an install that can actually render a challenge.
	turnstileAlways: boolean;
	commentsEnabled: boolean;
	// Per-post acceptance (folds in the global flag, per-post close, and
	// auto-close). Drives Reply visibility and the composer/closed-notice
	// swap. closedReason picks the notice copy.
	acceptingComments: boolean;
	closedReason:
		| "comments_disabled"
		| "post_closed"
		| "sunset"
		| "aged_out"
		| null;
	reactionsEnabled: boolean;
	votingEnabled: boolean;
	downvotesEnabled: boolean;
	pageReactionsEnabled: boolean;
	pageVotesEnabled: boolean;
	// Enabled reaction kinds per surface, in the operator's order, resolved once
	// from config. The page bar reads `pageReactionKinds` and nothing else, so
	// every mount mode that renders the bar gets the same list.
	reactionKinds: readonly ReactionKind[];
	pageReactionKinds: readonly ReactionKind[];
	// Whether this install can send mail at all (EMAIL_FROM + PUBLIC_BASE_URL,
	// derived server-side). Gates both subscribe affordances — the bell and the
	// composer's notify checkbox — because POST /api/v1/subscribe 503s without
	// them, and an opt-in that cannot possibly deliver is worse than no opt-in.
	subscriptionsEnabled: boolean;
	// Reply-collapse tuning (server config). repliesPerThread: replies shown
	// under a parent before a "Show N more" button (0 = all). autoCollapseDepth:
	// a comment at depth >= this starts with its replies collapsed (0 = never).
	repliesPerThread: number;
	autoCollapseDepth: number;
	// Community auto-collapse thresholds (src/routes/api.config.ts). A comment
	// folds client-side when down/(up+down) ≥ ratio% once total votes ≥ floor
	// (and downvotes are on). ratio 0 = disabled.
	communityMinVotes: number;
	communityCollapseRatio: number;
	// What the mount's bootstrap call already answered, so the engagement bar and
	// the subscribe bell render from it instead of each firing their own GET.
	seed: MountSeed;
	reload: () => void;
	/**
	 * Request that once the next reload's tree lands, focus (and optionally
	 * announce) something — see `pendingReveal`/`revealAfterReload` near
	 * `focusPostedComment` below. `id: null` skips straight to the status-box
	 * fallback. Exists because `ctx.reload()` runs `root.replaceChildren()`
	 * before any code after the call gets a chance to touch the old tree.
	 */
	revealAfterReload: (id: string | null, announce?: string) => void;
	/** Precomputed permalink base for this mount; see src/widget/permalink.ts. */
	permalinkFor: (id: string) => string;
};

/**
 * Fetch the signed form-render timestamp from the server. The token
 * carries the wall-clock at mint time, so the honeypot-timing heuristic
 * only works if we mint *when the form first appears*, not when the
 * user clicks submit (otherwise `elapsed` is just network latency).
 *
 * Call `prefetchFormToken(apiBase)` at form-render to start the fetch,
 * then `getFormToken(apiBase)` inside the submit handler to await the
 * already-in-flight (or resolved) promise. The promise is cached at
 * module scope so reply forms and the top-level form share one fetch.
 *
 * Assumes one widget mount per document — the bundle hard-codes
 * `getElementById("garrul")`, so a second mount with a different
 * `apiBase` would silently reuse the first's token. If that mounting
 * model changes, scope this cache to the widget context instead.
 *
 * When anti-spam timing is disabled the route 404s and we resolve to
 * an empty string — the server then ignores the absent `form_ts`.
 */
// Cache + refresh state machine lives in form-token.ts (DOM-free, unit-tested).
// `formTokenBase` is the apiBase of the last caller; the triggers below stay
// inert until the first composer focus has set it, so nothing mints at mount.
let formTokenBase = "";
const formToken = createFormTokenCache(async () => {
	try {
		const res = await apiFetch(formTokenBase, "/api/v1/comments/form-token");
		if (!res.ok) return null;
		const json = (await res.json()) as { token?: string };
		return json.token || null;
	} catch {
		return null;
	}
}, Date.now, () => document.hidden);
/**
 * Apply the config's answer for this mount. `loadOnce` runs on every reload,
 * so the flag can flip between mounts on one page. A flip from disabled back
 * to enabled drops both cached slots; an enabled-to-enabled reload keeps them.
 */
const setFormTokenEnabled = (wanted: boolean): void => formToken.setEnabled(wanted);
const prefetchFormToken = (apiBase: string): void => {
	formTokenBase = apiBase;
	formToken.ensure();
};
const getFormToken = (apiBase: string): Promise<string> => {
	formTokenBase = apiBase;
	return formToken.token();
};
// Retry a failed mint, or refresh an old token, when the network returns or a
// suspended tab wakes (its timers did not run). Once per document, like pagehide.
const retryFormToken = (force: boolean): void => {
	if (formTokenBase) formToken.ensure(force);
};
window.addEventListener("online", () => retryFormToken(true));
document.addEventListener("visibilitychange", () => {
	if (document.visibilityState === "visible") retryFormToken(false);
});

/**
 * The live top-level composer's Turnstile handle. The submit handler runs as a
 * free function with no closure over the mount site, so it needs a lookup.
 *
 * A `WeakMap` keyed on the form used to live here, on the theory that GC would
 * clean up after a re-render. It can't: `mountTurnstileFrame` registers its
 * message listener on `window`, and that closure retains the iframe, the token
 * input and the detached form subtree. The handle is what keeps the form
 * reachable, so a map keyed on the form is never collected — every `loadOnce`
 * re-render (sign-in, sort change, a posted comment or reply) leaked another
 * permanent listener pointing at a dead frame.
 *
 * One record instead, matching the single-widget-per-document assumption the
 * form-token cache already relies on (see `prefetchFormToken`). Teardown is
 * explicit: `destroyTopComposerTurnstile` runs at the two places that discard
 * the shadow tree.
 */
let topComposerTurnstile: {
	form: HTMLFormElement;
	gate: TurnstileGate;
	/** No-op until the gate arms and the frame actually mounts. */
	reset: (force?: boolean) => void;
	destroy: () => void;
} | null = null;

const destroyTopComposerTurnstile = (): void => {
	topComposerTurnstile?.destroy();
	topComposerTurnstile = null;
};

const replyDisposers = new Map<HTMLElement, () => void>();

const disposeReplyForm = (form: HTMLElement): void => {
	const fn = replyDisposers.get(form);
	if (!fn) return;
	replyDisposers.delete(form);
	fn();
};

const disposeSubtreeReplyForms = (rootEl: ParentNode): void => {
	if (rootEl instanceof HTMLElement && rootEl.classList.contains("gr-reply-form")) {
		disposeReplyForm(rootEl);
	}
	for (const f of rootEl.querySelectorAll<HTMLElement>(".gr-reply-form")) {
		disposeReplyForm(f);
	}
};

const disposeAllReplyForms = (): void => {
	const entries = [...replyDisposers.values()];
	replyDisposers.clear();
	for (const fn of entries) fn();
};

/**
 * The Turnstile record for `form`, or null when it belongs to a superseded
 * render. Guards against a stale record outliving its form for the window
 * between a reload starting and the teardown below running.
 */
const turnstileFor = (
	form: HTMLFormElement,
): typeof topComposerTurnstile | null =>
	topComposerTurnstile?.form === form ? topComposerTurnstile : null;

/**
 * Mount Cloudflare Turnstile in a same-origin iframe instead of inline.
 *
 * Why not just render it directly: api.js fingerprints the rendered element
 * by walking parentNode and calling `tagName.toLowerCase()`. Inside our
 * Shadow DOM that walk hits the ShadowRoot, whose `tagName` is undefined —
 * Turnstile crashes with "Cannot read properties of undefined (reading
 * 'toLowerCase')" and the widget never paints. The Worker route
 * `/embed/turnstile-frame` hosts the widget in a light-DOM page; we embed
 * that here and shuttle the token back via postMessage so the form's
 * existing `cf-turnstile-response` input keeps working unchanged.
 */
type TurnstileFrameHandle = {
	/**
	 * `force` reloads even a live frame. A request that threw (offline) may have
	 * re-armed the challenge into a dead network, with no error to say so.
	 */
	reset: (force?: boolean) => void;
	destroy: () => void;
};

/**
 * What the caller wants to hear about. Every field is optional so a call site
 * can subscribe to only the messages it acts on.
 *
 * The hidden input is still maintained here regardless — it is what the form
 * serializes and what `submit()` reads — so a listener never has to mirror the
 * token itself, only react to it arriving.
 */
type TurnstileFrameListener = {
	onToken?: (token: string) => void;
	onExpired?: () => void;
	/**
	 * `code` is Turnstile's own error code, present only when the error came
	 * from its `error-callback`. Absent means the frame never came up — see the
	 * wire protocol in src/routes/embed-iframe.ts.
	 */
	onError?: (code?: string) => void;
	/** `render()` returned: api.js loaded and a widget is painted. */
	onReady?: () => void;
	/** The challenge needs a human to act before a token can exist. */
	onInteractive?: () => void;
	/**
	 * The network came back while the frame was not alive. Return true to reload
	 * it (after undoing whatever was shown for the outage), false to leave it.
	 */
	onOnline?: () => boolean;
};

const mountTurnstileFrame = (
	container: HTMLElement,
	apiBase: string,
	listener: TurnstileFrameListener,
): TurnstileFrameHandle => {
	const apiOrigin = new URL(apiBase).origin;

	const frame = el("iframe") as HTMLIFrameElement;
	frame.className = "gr-turnstile-frame";
	frame.title = s("w.ts.title");
	frame.setAttribute("scrolling", "no");
	frame.setAttribute(
		"sandbox",
		"allow-scripts allow-same-origin allow-popups",
	);
	// Turnstile's bundle probes for several sensor features for bot-signal
	// scoring. The browser's default Permissions-Policy denies these in
	// cross-origin iframes unless the parent delegates via allow=, which
	// throws "xr-spatial-tracking is not allowed" + siblings into the host
	// console on every page load. Delegating here is purely a console-noise
	// fix — none of these features touch user input.
	frame.setAttribute(
		"allow",
		"xr-spatial-tracking; accelerometer; gyroscope; magnetometer",
	);
	const parentOrigin = encodeURIComponent(window.location.origin);
	// The frame route honours ?theme= so Turnstile's own chrome follows a
	// pinned data-theme on #garrul instead of the OS. Anything other than an
	// explicit light/dark falls through to "auto", which is what the frame's
	// color-scheme already resolves.
	const root = container.getRootNode();
	const pinned =
		root instanceof ShadowRoot ? root.host.getAttribute("data-theme") : null;
	const theme = pinned === "light" || pinned === "dark" ? pinned : "auto";
	frame.src = `${apiBase}/embed/turnstile-frame?parent_origin=${parentOrigin}&theme=${theme}`;
	container.appendChild(frame);

	const tokenInput = el("input") as HTMLInputElement;
	tokenInput.type = "hidden";
	tokenInput.name = "cf-turnstile-response";
	container.appendChild(tokenInput);

	const ac = new AbortController();
	// Alive = the frame document is running and has not since errored. A frame
	// that loaded offline or errored on a dropped network cannot take a reset
	// message, so it is reloaded instead.
	let alive = false;
	const reload = (): void => {
		alive = false;
		// Assigning the same URL navigates again; a plain reload() would be
		// cross-origin.
		const src = frame.src;
		frame.src = src;
	};
	const onMessage = (e: MessageEvent): void => {
		if (e.origin !== apiOrigin) return;
		if (e.source !== frame.contentWindow) return;
		const data = e.data as
			| { type?: string; token?: string; code?: string }
			| undefined
			| null;
		if (!data || typeof data.type !== "string") return;
		switch (data.type) {
			case "garrul:turnstile-token":
				alive = true;
				if (typeof data.token === "string") {
					tokenInput.value = data.token;
					listener.onToken?.(data.token);
				}
				return;
			case "garrul:turnstile-expired":
				// Turnstile auto-re-challenges; clear the stale token so a
				// submit can't reuse it (siteverify would reject anyway).
				tokenInput.value = "";
				listener.onExpired?.();
				return;
			case "garrul:turnstile-error":
				alive = false;
				// Anything that isn't a string is treated as no code at all, which
				// is the latching path — a frame that can't name its error doesn't
				// get to ask for a retry.
				listener.onError?.(
					typeof data.code === "string" ? data.code : undefined,
				);
				return;
			// The two mount-state messages exist so a submit waiting on a token
			// can tell "the challenge wants a click" from "the frame never came
			// up" — see the wire protocol in src/routes/embed-iframe.ts.
			case "garrul:turnstile-ready":
				alive = true;
				listener.onReady?.();
				return;
			case "garrul:turnstile-interactive":
				alive = true;
				listener.onInteractive?.();
				return;
		}
	};
	window.addEventListener("message", onMessage, { signal: ac.signal });
	// Per handle, removed with the message listener by destroy().
	window.addEventListener(
		"online",
		() => {
			if (alive) return;
			if (listener.onOnline?.() ?? true) reload();
		},
		{ signal: ac.signal },
	);

	return {
		reset: (force) => {
			tokenInput.value = "";
			if (force || !alive) return reload();
			// contentWindow is null only if the iframe was detached; in
			// that case there's nothing to reset.
			frame.contentWindow?.postMessage(
				{ type: "garrul:turnstile-reset" },
				apiOrigin,
			);
		},
		destroy: () => ac.abort(),
	};
};

const reactionsByKind = (rs: ReactionCount[]): Map<string, ReactionCount> => {
	const m = new Map<string, ReactionCount>();
	for (const r of rs) m.set(r.kind, r);
	return m;
};

/**
 * The header that lets this browser edit or delete `n` without a session, or
 * nothing when it didn't post it, or posted it too long ago. Read when the
 * control is drawn, not when it is used: a window that closes in between then
 * gets the server's "edit window has expired", where a request with no
 * credential at all would read as a lost session.
 */
const guestAuth = (n: TreeNode, ctx: WidgetCtx): Record<string, string> | null => {
	const token = guestToken(
		authorStore(ctx.host),
		ctx.apiOrigin,
		n.id,
		Date.now() - ctx.editWindowMs,
	);
	return token ? { "x-garrul-edit-token": token } : null;
};

/** Keep the token an anonymous post came back with. Before its node is drawn. */
const keepGuestToken = (
	ctx: Pick<WidgetCtx, "host" | "apiOrigin" | "editWindowMs">,
	json: { edit_token?: string; comment?: { id?: string; created_at?: number } } | null,
): void => {
	const { id, created_at: at } = json?.comment ?? {};
	if (!json?.edit_token || !id || !at) return;
	rememberGuestToken(
		authorStore(ctx.host),
		ctx.apiOrigin,
		id,
		[json.edit_token, at],
		Date.now() - ctx.editWindowMs,
	);
};

/** The viewer wrote this comment, as far as this browser can prove. */
const isMine = (n: TreeNode, ctx: WidgetCtx): boolean =>
	(ctx.me != null && n.author.id === ctx.me.id) || guestAuth(n, ctx) != null;

// Vote up/down buttons. Anonymous viewers can vote — the server hashes
// their IP into a ghost user (same identity rules as anonymous comments
// and reactions). On click we POST and patch the local TreeNode + DOM
// rather than reloading the whole list: the vote endpoint does not bust
// the tree cache by design, so a reload would just re-fetch the stale
// counters until the next comment-write triggers invalidation.
const buildVotes = (n: TreeNode, ctx: WidgetCtx, status: ActionStatus): HTMLElement => {
	const wrap = el("div", "gr-votes");
	const score = n.score_up - n.score_down;

	// Self-voting is blocked server-side (vote_self_forbidden) and the
	// anonymous case can't be detected client-side without leaking ghost
	// identities. For signed-in viewers, render a read-only score so the
	// author still sees who's reacting to their comment, just without the
	// affordance to game it.
	if (ctx.me && ctx.me.id === n.author.id) {
		const scoreEl = el("span", "gr-vote-score", String(score));
		scoreEl.setAttribute(
			"aria-label",
			`${s("w.vote.up")}: ${n.score_up}, ${s("w.vote.down")}: ${n.score_down}`,
		);
		wrap.appendChild(scoreEl);
		return wrap;
	}

	const up = el("button", "gr-vote");
	up.type = "button";
	up.setAttribute("aria-label", s("w.vote.up"));
	up.appendChild(document.createTextNode("▲"));
	markVote(up, n.my_vote === 1);

	const scoreEl = el("span", "gr-vote-score", String(score));

	const down = el("button", "gr-vote");
	down.type = "button";
	down.setAttribute("aria-label", s("w.vote.down"));
	down.appendChild(document.createTextNode("▼"));
	markVote(down, n.my_vote === -1);

	const cast = async (value: -1 | 0 | 1): Promise<void> => {
		up.disabled = true;
		down.disabled = true;
		try {
			const res = await apiJson(ctx.apiBase, "/api/v1/votes", { comment_id: n.id, value });
			if (!res.ok) {
				status.fail(null, await res.json().catch(() => null));
				return;
			}
			const body = (await res.json()) as VoteResponse;
			status.clear();
			// Mutate the node so a later re-render (Load more, reload) reflects
			// the new state, and patch the DOM directly so the user sees the
			// change without a full list reload.
			n.score_up = body.score_up;
			n.score_down = body.score_down;
			n.my_vote = body.my_vote;
			scoreEl.textContent = String(body.score_up - body.score_down);
			markVote(up, body.my_vote === 1);
			markVote(down, body.my_vote === -1);
		} catch (err) {
			// Network/parse failure: the UI is left as it was; say why and let the user retry.
			status.fail(err, null);
		} finally {
			up.disabled = false;
			down.disabled = false;
		}
	};

	up.addEventListener("click", () => {
		void cast(n.my_vote === 1 ? 0 : 1);
	});
	down.addEventListener("click", () => {
		void cast(n.my_vote === -1 ? 0 : -1);
	});

	wrap.append(up, scoreEl, down);
	// Hide the downvote button when downvotes are disabled site-wide. The
	// flag is exposed via /api/v1/config; we read it once on widget mount.
	if (!ctx.downvotesEnabled) down.hidden = true;
	return wrap;
};

// Emoji reactions. Like votes above, a click patches the local TreeNode and
// this one row rather than reloading: `ctx.reload()` runs replaceChildren() on
// the whole shadow tree, so the most frequent interaction in the widget was
// also the most destructive one — it dropped scroll position and any open
// composer with a half-typed draft in it.
const buildReactions = (n: TreeNode, ctx: WidgetCtx, status: ActionStatus): HTMLElement => {
	const wrap = el("div", "gr-reactions");
	const cells = new Map<
		string,
		{ btn: HTMLButtonElement; count: HTMLElement }
	>();

	// The single place that knows how a reaction renders: run at build time and
	// again after every toggle, reading whatever is currently on the node.
	const paint = (): void => {
		const map = reactionsByKind(n.reactions);
		for (const [kind, cell] of cells) {
			const r = map.get(kind);
			const count = r?.count ?? 0;
			if (r?.mine) cell.btn.dataset.mine = "1";
			else delete cell.btn.dataset.mine;
			// `data-mine` is what the stylesheet highlights; aria-pressed is the
			// same fact for a reader who can't see the highlight.
			cell.btn.setAttribute("aria-pressed", r?.mine ? "true" : "false");
			cell.count.textContent = String(count);
			cell.count.hidden = count === 0;
			// An anonymous reader who un-reacts the last 👍 has to see the button
			// go away, because that is the rule the initial render below applies.
			// The old full reload got this for free.
			if (!ctx.me) cell.btn.hidden = count === 0;
		}
	};

	const map = reactionsByKind(n.reactions);
	for (const { kind, emoji, labelKey } of ctx.reactionKinds) {
		// Hide zero-count kinds unless the viewer is signed in (so signed-in
		// users can react with a kind nobody else has used yet). Anonymous
		// readers see only used kinds.
		if ((map.get(kind)?.count ?? 0) === 0 && !ctx.me) continue;
		const btn = el("button", "gr-reaction");
		btn.type = "button";
		btn.dataset.kind = kind;
		// The label is hidden text rather than visible text: a row of labelled cells
		// per comment would be more chrome than the comment. Hidden *in the tree*
		// though, never an aria-label — that would become the whole accessible
		// name and drop the count child, so a screen reader announced "Funny, not
		// pressed" and never the number the button exists to report. The emoji is
		// taken out of the name for the reason the label is needed at all: on a
		// couple of them ("crying face") the glyph's own name reads as the wrong
		// sentiment entirely.
		btn.title = s(labelKey);
		const emojiSpan = el("span", "gr-reaction-emoji", emoji);
		emojiSpan.setAttribute("aria-hidden", "true");
		btn.append(el("span", "gr-sr", s(labelKey)), emojiSpan);
		const count = el("span", "gr-reaction-count", "");
		btn.appendChild(count);
		cells.set(kind, { btn, count });
		btn.addEventListener("click", async () => {
			btn.disabled = true;
			try {
				const res = await apiJson(
					ctx.apiBase,
					"/api/v1/reactions",
					{ comment_id: n.id, kind },
				);
				if (!res.ok) {
					status.fail(null, await res.json().catch(() => null));
					return;
				}
				const body = (await res.json()) as ReactionResponse;
				// No counts to patch from means an API older than this bundle;
				// fall back to the reload this used to do rather than merging
				// against `{}`, which would blank every reaction on the comment.
				if (!body.reactions) {
					// Focus only, no announcement: refocusing the article is itself
					// the confirmation for assistive tech, and this path is a legacy
					// fallback for a server old enough to have never sent counts, so
					// it adds no new string to a bundle under a hard size budget.
					ctx.revealAfterReload(n.id);
					ctx.reload();
					return;
				}
				// Mutate the node so a later re-render (Load more, sort change)
				// still reflects the toggle, then repaint this row.
				n.reactions = mergeReactionTotals(
					n.reactions,
					body.reactions,
					kind,
					body.added,
				);
				paint();
				status.clear();
			} catch (err) {
				// Network/parse failure: the UI is left as it was; say why and let the user retry.
				status.fail(err, null);
			} finally {
				btn.disabled = false;
			}
		});
		wrap.appendChild(btn);
	}
	paint();
	return wrap;
};

/**
 * Article-level engagement bar (emoji reactions + a helpful/up vote tally)
 * shown above the thread. Gated by ctx.pageReactionsEnabled /
 * pageVotesEnabled. Built synchronously, then populated from the mount's
 * bootstrap payload (or GET /api/v1/page-engagement on the legacy path); clicks
 * optimistically patch from the authoritative totals each POST returns (same
 * no-cache-bust pattern as comment votes).
 */
const buildPageEngagement = (ctx: WidgetCtx): HTMLElement => {
	const wrap = el("div", "gr-page-engage");
	// Reactions and votes share the bar's one error box.
	const barStatus = lazyActionStatus(() => wrap);

	// --- reactions ---
	const reactCells = new Map<
		string,
		{ btn: HTMLButtonElement; count: HTMLElement }
	>();
	if (ctx.pageReactionsEnabled) {
		// The prompt is what turns a row of chips into an invitation — without it
		// the bar reads as a tally of what other people did.
		wrap.appendChild(
			el("div", "gr-page-react-prompt", s("w.page.react_prompt")),
		);
		const reactWrap = el("div", "gr-page-reactions");
		for (const { kind, emoji, labelKey } of ctx.pageReactionKinds) {
			const btn = el("button", "gr-reaction gr-reaction-labelled");
			btn.type = "button";
			btn.dataset.kind = kind;
			btn.setAttribute("aria-pressed", "false");
			// DOM puts label before face so assistive tech hears label before count,
			// while CSS `column-reverse` paints emoji+count visually above label.
			const face = el("span", "gr-reaction-face");
			const emojiSpan = el("span", "gr-reaction-emoji", emoji);
			emojiSpan.setAttribute("aria-hidden", "true");
			face.appendChild(emojiSpan);
			const count = el("span", "gr-reaction-count", "0");
			face.appendChild(count);
			btn.append(el("span", "gr-reaction-label", s(labelKey)), face);
			reactCells.set(kind, { btn, count });
			reactWrap.appendChild(btn);
		}
		wrap.appendChild(reactWrap);
	}

	const setReactions = (
		totals: Record<string, number>,
		mine: string[],
	): void => {
		const mineSet = new Set(mine);
		for (const [kind, cell] of reactCells) {
			cell.count.textContent = String(totals[kind] ?? 0);
			const isMine = mineSet.has(kind);
			if (isMine) cell.btn.dataset.mine = "1";
			else delete cell.btn.dataset.mine;
			cell.btn.setAttribute("aria-pressed", isMine ? "true" : "false");
		}
	};

	const toggleReaction = async (
		kind: string,
		cell: { btn: HTMLButtonElement; count: HTMLElement },
	): Promise<void> => {
		cell.btn.disabled = true;
		try {
			const res = await apiJson(
				ctx.apiBase,
				"/api/v1/page-engagement/reactions",
				{ slug: ctx.slug, kind },
			);
			if (!res.ok) {
				barStatus.fail(null, await res.json().catch(() => null));
				return;
			}
			const body = (await res.json()) as {
				added: boolean;
				reactions: Record<string, number>;
			};
			for (const [k, c] of reactCells) {
				c.count.textContent = String(body.reactions[k] ?? 0);
			}
			if (body.added) cell.btn.dataset.mine = "1";
			else delete cell.btn.dataset.mine;
			cell.btn.setAttribute("aria-pressed", body.added ? "true" : "false");
			barStatus.clear();
		} catch (err) {
			// The UI is left as it was; say why and let the user retry.
			barStatus.fail(err, null);
		} finally {
			cell.btn.disabled = false;
		}
	};

	for (const [kind, cell] of reactCells) {
		cell.btn.addEventListener("click", () => void toggleReaction(kind, cell));
	}

	// --- vote tally ---
	let up: HTMLButtonElement | null = null;
	let down: HTMLButtonElement | null = null;
	let scoreEl: HTMLElement | null = null;
	let myVote: -1 | 0 | 1 = 0;

	const setVote = (s: PageVoteState): void => {
		myVote = s.my_vote;
		if (scoreEl) scoreEl.textContent = String(s.score_up - s.score_down);
		if (up) markVote(up, myVote === 1);
		if (down) markVote(down, myVote === -1);
	};

	const castVote = async (value: -1 | 0 | 1): Promise<void> => {
		if (!up || !down) return;
		up.disabled = true;
		down.disabled = true;
		try {
			const res = await apiJson(
				ctx.apiBase,
				"/api/v1/page-engagement/votes",
				{ slug: ctx.slug, value },
			);
			if (!res.ok) {
				barStatus.fail(null, await res.json().catch(() => null));
				return;
			}
			setVote((await res.json()) as PageVoteState);
			barStatus.clear();
		} catch (err) {
			// The UI is left as it was; say why and let the user retry.
			barStatus.fail(err, null);
		} finally {
			up.disabled = false;
			down.disabled = false;
		}
	};

	if (ctx.pageVotesEnabled) {
		const voteWrap = el("div", "gr-page-votes");
		const label = el("span", "gr-page-vote-label", s("w.page.helpful"));
		up = el("button", "gr-vote");
		up.type = "button";
		up.setAttribute("aria-label", s("w.page.up"));
		up.appendChild(document.createTextNode("▲"));
		// aria-pressed only ever gets set from setVote, which needs a resolved
		// `votes` payload — set it here too so a bootstrap that's missing votes
		// (or hasn't resolved yet) doesn't leave the button with no toggle
		// semantics at all.
		markVote(up, false);
		scoreEl = el("span", "gr-vote-score", "0");
		down = el("button", "gr-vote");
		down.type = "button";
		down.setAttribute("aria-label", s("w.page.down"));
		down.appendChild(document.createTextNode("▼"));
		markVote(down, false);
		if (!ctx.downvotesEnabled) down.hidden = true;
		up.addEventListener("click", () => void castVote(myVote === 1 ? 0 : 1));
		down.addEventListener("click", () => void castVote(myVote === -1 ? 0 : -1));
		voteWrap.append(label, up, scoreEl, down);
		wrap.appendChild(voteWrap);
	}

	// Populate initial state. Anonymous viewers get totals only (their own
	// state appears after they first interact) — matches the GET endpoint.
	const apply = (body: EngagementSection): void => {
		if (body.reactions) setReactions(body.reactions, body.my_reactions ?? []);
		if (body.votes) setVote(body.votes);
	};
	// The mount's bootstrap call already carried this, so the seed is the normal
	// path and the GET below only runs on the legacy fallback. This bar exists
	// only when a page_* flag is on, which is the same condition bootstrap emits
	// `engagement` under, so a bootstrapped mount always has a seed to apply.
	if (ctx.seed.bootstrapped) {
		if (ctx.seed.engagement) apply(ctx.seed.engagement);
	} else {
		void (async () => {
			try {
				const res = await apiFetch(
					ctx.apiBase,
					`/api/v1/page-engagement?slug=${encodeURIComponent(ctx.slug)}`,
				);
				if (!res.ok) return;
				apply((await res.json()) as EngagementSection);
			} catch {
				// initial counts stay at 0; interaction still works
			}
		})();
	}

	return wrap;
};

/**
 * Subscribe-to-thread bell for the thread toolbar.
 *
 * Until this existed, the only way to subscribe was the composer's notify
 * checkbox — so a reader who wanted replies by email but had nothing to say
 * could not subscribe at all. No new endpoint: `POST /api/v1/subscribe` already
 * accepts a standalone `{post_slug, email?}` with double opt-in, a per-address
 * pending cap and a global send budget.
 *
 * **Two bells, and which one you get is a security decision.**
 *
 * *Anonymous* (and signed-in-with-no-address, below): an action, never a state
 * toggle. `POST /api/v1/subscribe` deliberately returns a constant shape for a
 * caller who has not proved they own the inbox, because mirroring the stored
 * `confirmed_at` would make it a subscription oracle — an unauthenticated prober
 * could learn "this address already follows this post", from a branch that sends
 * no mail, so the victim would never see it. A bell that rendered
 * subscribed-vs-not would have to ask that question. So on this path: no state
 * query, no localStorage marker, and no unsubscribe (that stays token-based via
 * the emailed link). Repeat clicks are fine by design — the upsert is
 * non-destructive and refunds send budget when no mail actually goes out.
 *
 * *Session with a provider-verified address*: a real toggle, whose mount state
 * arrives in the bootstrap payload (`GET /api/v1/subscribe/mine?post_slug=` on
 * the legacy path) and which cancels through
 * `DELETE /api/v1/subscribe/mine/:id`. There is no oracle to leak here, because
 * the only address in play is one the session already proved it owns — the
 * question "does this address follow this post" is being asked by the address.
 *
 * The branch is on `sessionEmail`, **not** on "is signed in". An X/Twitter
 * reader is signed in and has no address at all (their v2 API exposes none under
 * our scopes), so a session-shaped bell would post no address, take a 400 on
 * every click, and read back as never-subscribed no matter what. They get the
 * anonymous bell, which works.
 */
const bellRefresh = new WeakMap<HTMLElement, () => Promise<void>>();
// The managed bell last built for a thread. A delayed unsubscribe can settle
// after a reload replaced the bell that scheduled it; the result belongs on
// the one on screen now.
const liveBell = new Map<string, HTMLElement>();

const buildSubscribeBell = (
	apiBase: string,
	slug: string,
	sessionEmail: string | null,
	seed: MountSeed,
): HTMLElement => {
	// The whole managed/unmanaged split in one flag. `sessionEmail` itself is
	// never sent — the server reads the address off the session — but its
	// presence is what says the server *can*.
	const managed = sessionEmail != null;
	const wrap = el("div", "gr-subscribe");
	const btn = el("button", "gr-subscribe-btn");
	btn.type = "button";
	const glyph = el("span", "gr-reaction-emoji", "🔔");
	btn.appendChild(glyph);
	// Announce the outcome: the click's only visible result is this text, and a
	// reader on a screen reader would otherwise get nothing back at all.
	//
	// It has to be a `statusBox`, not a hidden span promoted to a live region on
	// use. A `hidden` element is outside the accessibility tree, so filling it and
	// revealing it in the same task is not a mutation of a live region — it is a
	// region appearing already-populated, which announces nothing. The box stays
	// in the tree from mount and CSS collapses it while it is `:empty`, exactly as
	// the composer's status box does.
	const status = statusBox("gr-subscribe-status");
	// Focusable so a successful subscribe can move focus here: the form it came
	// from is hidden on the anonymous path, and focus would otherwise fall to <body>.
	status.tabIndex = -1;

	const say = (msg: string): void => {
		status.textContent = msg;
	};

	// Managed-path state. `subId` is both the flag and the handle: non-null means
	// this reader follows the thread *and* holds the id `DELETE /mine/:id` needs.
	// `pending` is the un-confirmed half — a row exists, but no mail flows until
	// the reader clicks the link, so the bell is honestly neither lit nor unlit.
	let subId: string | null = null;
	let pending = false;

	const renderBell = (): void => {
		const label = subId
			? s(pending ? "w.subscribe.awaiting" : "w.unsubscribe")
			: s("w.subscribe");
		btn.setAttribute("aria-label", label);
		btn.title = label;
		glyph.textContent = subId && !pending ? "🔕" : "🔔";
		btn.classList.toggle("gr-subscribe-pending", pending);
		// A toggle on the managed path, a disclosure on the anonymous one (set
		// below). Never both — they describe different controls.
		if (managed) btn.setAttribute("aria-pressed", String(subId != null));
	};

	// Anonymous readers need to supply an address; a signed-in reader's comes
	// from the session (and auto-confirms when the provider vouched for it), so
	// asking would be a worse experience *and* would let them subscribe an inbox
	// that isn't theirs. Declared before `send` because `send` hides it on
	// success.
	const form = el("form", "gr-subscribe-form");
	form.hidden = true;
	const emailInput = el("input") as HTMLInputElement;
	// Assigned only on the anonymous path: the signed-in bell posts straight from
	// its own click and never builds a form, so `setBusy` has to tolerate null.
	let submit: HTMLButtonElement | null = null;

	// Disabling the bell alone left the form wide open — the submit button and the
	// Enter key inside the input both reach `send` without going near the bell. So
	// disable whichever control is actually live. Disabling the submit button also
	// suppresses implicit submission, which is what closes the Enter-key path.
	const setBusy = (busy: boolean): void => {
		btn.disabled = busy;
		if (submit) submit.disabled = busy;
	};

	// One flag for every write below — subscribe, cancel-from-the-bell and
	// cancel-from-a-row — rather than one per control, because the bell and a
	// panel row can act on the same subscription.
	let inFlight = false;

	/**
	 * The manage disclosure: everything this address follows, not just this
	 * thread. Managed readers only — an address the session hasn't proved is an
	 * address whose list it has no business being handed.
	 *
	 * Lazy on purpose. The bell's own state read fires on every widget mount, but
	 * this one only ever fires for a reader who asked, which is rare enough that
	 * loading it up front would be pure waste on every page view.
	 */
	const panel = el("div", "gr-subscribe-panel");
	panel.hidden = true;
	const manageBtn = el("button", "gr-subscribe-manage", s("w.manage"));
	manageBtn.type = "button";
	manageBtn.setAttribute("aria-expanded", "false");
	let panelLoaded = false;

	const applyState = (body: SubscriptionSection): void => {
		// Both halves or neither: a `subscribed` with no id is a server too old
		// to have sent one, and a toggle with no id to cancel is a button that
		// lies. Falling back to the unlit bell leaves subscribing working.
		subId = body.subscribed && body.id ? body.id : null;
		pending = subId != null && body.pending === true;
		renderBell();
	};

	const loadState = async (): Promise<void> => {
		try {
			const res = await apiFetch(
				apiBase,
				`/api/v1/subscribe/mine?post_slug=${encodeURIComponent(slug)}`,
			);
			if (!res.ok) return;
			applyState((await res.json()) as SubscriptionSection);
		} catch {
			// Fail soft, matching the reactions block: the bell stays unlit and
			// subscribing still works, which is exactly what it did before it had
			// any state to read. An unreachable /mine must not cost the reader the
			// control itself.
		}
	};

	const cancel = async (id: string): Promise<boolean> => {
		if (inFlight) return false;
		inFlight = true;
		setBusy(true);
		try {
			const res = await apiFetch(
				apiBase,
				`/api/v1/subscribe/mine/${encodeURIComponent(id)}`,
				{ method: "DELETE" },
			);
			if (!res.ok) {
				say(
					res.status === 429
						? s("w.subscribe.ratelimit")
						: s("w.unsubscribe.failed"),
				);
				return false;
			}
			say(s("w.unsubscribe.done"));
			// An open row for this thread must not send the same DELETE again.
			pendingFor(`unsub:${id}`)?.cancel();
			// The bell tracks this thread; a row cancelled from the panel may be it.
			if (subId === id) {
				subId = null;
				pending = false;
				renderBell();
			}
			return true;
		} catch {
			say(s("w.unsubscribe.failed"));
			return false;
		} finally {
			inFlight = false;
			setBusy(false);
		}
	};

	type PanelRow = { id: string; post_slug: string; title: string | null };

	// Row unsubscribes are delayed so a misclick can be taken back (the same
	// pending registry Report uses). Their DELETE does not go through `cancel`:
	// that one refuses while its shared flag is set, which would silently drop a
	// second row maturing during a slow DELETE. In flight is tracked per id, and
	// the settle hooks are looked up by id so a rebuilt panel gets the result.
	const sendUnsubscribe = async (id: string): Promise<void> => {
		if (unsubbing.has(id)) return;
		unsubbing.add(id);
		unsubRowUi.get(id)?.sent();
		let failure: "w.subscribe.ratelimit" | "w.unsubscribe.failed" | null = null;
		try {
			const res = await apiFetch(apiBase, `/api/v1/subscribe/mine/${encodeURIComponent(id)}`, {
				method: "DELETE",
				// The pagehide flush must survive the page leaving.
				keepalive: true,
			});
			if (!res.ok) failure = res.status === 429 ? "w.subscribe.ratelimit" : "w.unsubscribe.failed";
		} catch {
			failure = "w.unsubscribe.failed";
		}
		unsubbing.delete(id);
		if (failure) {
			unsubRowUi.get(id)?.fail(s(failure));
			return;
		}
		unsubRowUi.delete(id);
		// The bell tracks this thread; a row unsubscribed from the panel may be it.
		if (subId === id) {
			subId = null;
			pending = false;
			renderBell();
		}
		// This bell was replaced while the Undo window ran: refresh the mounted one.
		const mounted = liveBell.get(`${apiBase}\n${slug}`);
		if (!wrap.isConnected && mounted && mounted !== wrap) void bellRefresh.get(mounted)?.();
	};

	const renderPanel = (rows: PanelRow[]): void => {
		for (const [id, ui] of unsubRowUi) {
			if (!ui.isConnected()) unsubRowUi.delete(id);
		}
		panel.textContent = "";
		if (rows.length === 0) {
			panel.appendChild(el("p", "gr-subscribe-empty", s("w.manage.empty")));
			return;
		}
		const ul = el("ul", "gr-subscribe-list");
		for (const row of rows) {
			const li = el("li");
			const key = `unsub:${row.id}`;
			// `title` is null until the host page has told the server one, so the
			// slug is the honest fallback — a row with no label is a row the reader
			// cannot tell apart from the next one.
			const titleEl = el("span", "gr-subscribe-title", row.title || row.post_slug);
			titleEl.id = nextId("gr-sub-title");
			li.appendChild(titleEl);
			const errs = lazyActionStatus(() => li);
			const drop = el("button", "gr-subscribe-drop", s("w.unsubscribe.row"));
			drop.type = "button";
			drop.setAttribute("aria-describedby", titleEl.id);
			let mark: HTMLElement | null = null;
			const showUnsubscribed = (p: Pending | null): HTMLElement =>
				(mark = undoMark(s("w.unsubscribed"), `gr-unsub-${row.id}`, drop, p));
			unsubRowUi.set(row.id, {
				isConnected: () => li.isConnected,
				sent: () => {
					if (mark?.isConnected) retireUndo(mark, s("w.unsubscribed"));
				},
				fail: (msg) => {
					if (mark?.isConnected) restoreFromMark(mark, drop);
					errs.fail(null, { error: msg });
				},
			});
			drop.addEventListener("click", () => {
				errs.clear();
				const done = showUnsubscribed(schedulePending(key, () => void sendUnsubscribe(row.id), REPORT_UNDO_MS));
				drop.replaceWith(done);
				(done.lastElementChild as HTMLElement).focus();
			});
			const live = pendingFor(key);
			// Rebuilt mid-window or mid-DELETE: redraw the state, no focus grab.
			if (live) li.appendChild(showUnsubscribed(live));
			else if (unsubbing.has(row.id)) li.appendChild(showUnsubscribed(null));
			else li.appendChild(drop);
			ul.appendChild(li);
		}
		panel.appendChild(ul);
	};

	const loadPanel = async (): Promise<void> => {
		panelLoaded = true;
		try {
			const res = await apiFetch(apiBase, "/api/v1/subscribe/mine");
			if (!res.ok) throw new Error(String(res.status));
			const body = (await res.json()) as { subscriptions?: PanelRow[] };
			renderPanel(body.subscriptions ?? []);
		} catch {
			// Not sticky: clearing the flag lets a second open retry, which is the
			// only recovery a reader has for a blip.
			panelLoaded = false;
			panel.textContent = "";
			panel.appendChild(el("p", "gr-subscribe-empty", s("w.manage.failed")));
		}
	};

	// A write from either control invalidates the list. Re-fetching rather than
	// splicing keeps one source of truth — the panel can be stale for reasons
	// this tab never saw (another tab, an emailed unsubscribe link).
	const invalidatePanel = (): void => {
		panelLoaded = false;
		if (!panel.hidden) void loadPanel();
	};

	manageBtn.addEventListener("click", () => {
		panel.hidden = !panel.hidden;
		manageBtn.setAttribute("aria-expanded", String(!panel.hidden));
		if (!panel.hidden && !panelLoaded) void loadPanel();
	});

	// `message` is already localized by the server (it negotiates from ?lang=).
	// Rendered via textContent — as every server string in this widget is — so a
	// future message containing markup is text, not markup.
	const send = async (email: string): Promise<void> => {
		// The disabled attributes are the affordance; this flag is the guarantee.
		// A subscribe POST costs the operator send budget and the reader a
		// duplicate email, so it is worth being certain rather than trusting that
		// no path can re-enter while a request is open.
		if (inFlight) return;
		inFlight = true;
		setBusy(true);
		try {
			const res = await apiJson(
				apiBase,
				"/api/v1/subscribe",
				email ? { post_slug: slug, email } : { post_slug: slug },
			);
			const body = (await res.json().catch(() => null)) as {
				message?: string;
			} | null;
			if (!res.ok) {
				// A rate limit is the one failure where "try again" is actively bad
				// advice: the retry cannot succeed and each one pushes the window
				// further out. Every other status keeps the generic message, which
				// is honest — the widget cannot tell a bad address from an outage.
				//
				// Deliberately not rendering `body.error`: on some paths the server
				// puts localized prose there, on others a machine code
				// ("invalid_email"), and there is no way to tell them apart from
				// here. Only `message`, on success, is contracted to be prose.
				say(res.status === 429 ? s("w.subscribe.ratelimit") : s("w.subscribe.failed"));
				return;
			}
			say(body?.message ?? s("w.subscribe.done"));
			if (managed) {
				// Re-read rather than assume. The POST deliberately returns no
				// subscription id (it would tell a caller who may not own the address
				// *when* it subscribed), and only the re-read settles
				// pending-vs-confirmed honestly — a provider-verified address
				// auto-confirms and never gets a confirmation mail at all.
				await loadState();
				invalidatePanel();
			} else {
				form.hidden = true;
				btn.hidden = true;
				// Toggle button disappeared on anonymous subscribe: move focus to status.
				status.focus();
			}
		} catch {
			say(s("w.subscribe.failed"));
		} finally {
			inFlight = false;
			setBusy(false);
		}
	};

	if (!managed) {
		emailInput.className = "gr-email-input";
		emailInput.type = "email";
		emailInput.required = true;
		emailInput.placeholder = s("w.email_ph");
		emailInput.setAttribute("aria-label", s("w.email_label"));
		emailInput.autocomplete = "email";
		submit = el("button", "gr-subscribe-submit", s("w.subscribe.submit"));
		submit.type = "submit";
		form.append(emailInput, submit);
		// Only on this path is the bell a disclosure — managed, it is a toggle and
		// carries aria-pressed instead. Safe to expose: this says whether the email
		// field is showing, never whether the reader is subscribed, which is the
		// one thing the endpoint refuses to reveal.
		btn.setAttribute("aria-expanded", "false");
		form.addEventListener("submit", (e) => {
			e.preventDefault();
			const email = emailInput.value.trim();
			if (email) void send(email);
		});
	}

	btn.addEventListener("click", () => {
		if (managed) {
			// Read `subId` at click time, not at bind time: the panel, a cancel, and
			// the post-subscribe re-read all move it underneath this handler.
			const id = subId;
			if (id) {
				void cancel(id).then((ok) => {
					if (ok) invalidatePanel();
				});
			} else {
				void send("");
			}
			return;
		}
		form.hidden = !form.hidden;
		btn.setAttribute("aria-expanded", String(!form.hidden));
		if (!form.hidden) emailInput.focus();
	});

	renderBell();
	// The composer's subscribe cannot know the id or pending-vs-confirmed; it
	// asks the bell to re-read instead.
	if (managed) {
		liveBell.set(`${apiBase}\n${slug}`, wrap);
		bellRefresh.set(wrap, async () => {
			await loadState();
			invalidatePanel();
		});
	}
	wrap.append(btn);
	if (managed) wrap.append(manageBtn);
	wrap.append(form, status);
	if (managed) {
		wrap.append(panel);
		// Seeded from the mount request when there was one. An omitted section on a
		// bootstrapped mount is an answer — see MountSeed — so the bell stays unlit
		// rather than spending a request to be told so.
		if (seed.bootstrapped) {
			if (seed.subscription) applyState(seed.subscription);
		} else {
			void loadState();
		}
	}
	return wrap;
};

/**
 * The shared countdown ticker.
 *
 * One interval for the whole widget, not one per comment. A thread can carry
 * dozens of the reader's own comments, and `time.ts` already declined to tick
 * timestamps on exactly this cost argument — the difference here is that a
 * closing deadline is actionable where an age is not, so it earns a timer, but
 * only one.
 *
 * A registered tick returns `false` when it is done, which is also how teardown
 * works: the tree is rebuilt wholesale on every reload, so a tick whose element
 * is no longer `isConnected` simply says so and is dropped. That means no
 * caller anywhere has to remember to unregister, and the interval stops itself
 * once the last countdown has gone.
 *
 * A tick registered with a delay (see `registerCountdown`) is the one case where
 * that answer isn't prompt: nothing asks it until the boundary, so an abandoned
 * editor's DOM stays reachable through the closure until then rather than for
 * the fifteen seconds it used to. That is the trade for not running a timer
 * across a window measured in days, and it holds one element per abandoned
 * surface, not a growing set.
 */
const countdownTicks = new Set<() => boolean>();
let countdownTimer: ReturnType<typeof setInterval> | undefined;

const tickCountdowns = (): void => {
	// Deleting from a Set mid-iteration is well-defined: a removed entry that
	// has not been visited yet is simply not visited.
	for (const tick of countdownTicks) if (!tick()) countdownTicks.delete(tick);
	if (countdownTicks.size === 0 && countdownTimer !== undefined) {
		clearInterval(countdownTimer);
		countdownTimer = undefined;
	}
};

const joinCountdown = (tick: () => boolean): void => {
	countdownTicks.add(tick);
	countdownTimer ??= setInterval(tickCountdowns, TICK_MS);
};

/**
 * `setTimeout` keeps its delay in a signed 32-bit int, and a larger one wraps
 * round to fire *immediately* — which would defeat the whole point of waiting.
 * A week, the longest window the setting accepts, is comfortably inside this, so
 * the clamp only catches a nonsense `edit_window_minutes`, and all it costs is
 * an idle ticker for the remainder of the wait.
 */
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Put `tick` on the shared ticker, `delayMs` from now (immediately by default).
 *
 * Deferring is what keeps a long window cheap: see `countdownStartsIn`. The one
 * read at the boundary does double duty — a `false` there means the element went
 * away while we waited, so there is nothing left to join the ticker for.
 */
const registerCountdown = (tick: () => boolean, delayMs = 0): void => {
	if (delayMs <= 0) {
		joinCountdown(tick);
		return;
	}
	setTimeout(() => {
		if (tick()) joinCountdown(tick);
	}, Math.min(delayMs, MAX_TIMEOUT_MS));
};

/**
 * The Edit button plus the chip saying how long is left to use it.
 *
 * Returns `null` when the window has already closed — including when editing is
 * switched off entirely, which `editWindowState` folds into the same phase.
 */
const buildEditControl = (
	n: TreeNode,
	ctx: WidgetCtx,
	main: HTMLElement,
): HTMLElement | null => {
	const state = editWindowState(n.created_at, ctx.editWindowMs, Date.now());
	if (state.phase === "expired") return null;

	const wrap = el("span", "gr-edit-window");
	const btn = el("button", undefined, s("w.edit"));
	btn.type = "button";
	btn.addEventListener("click", () => {
		openEditor(n, ctx, main);
	});

	// Deliberately not a live region. This text changes every 15 seconds, and a
	// polite announcement on each change would make the thread unusable with a
	// screen reader. `aria-describedby` instead reads the remaining time when
	// the button takes focus — the moment it is decision-relevant, and never
	// otherwise. Same reasoning, and the same pattern, as the delete-confirm
	// prompt below.
	const chip = el("span", "gr-edit-left");
	chip.id = nextId("gr-edit-left");
	btn.setAttribute("aria-describedby", chip.id);
	const paint = (at: EditWindowState): void => {
		chip.textContent = editWindowLabel(at, locale, s) ?? "";
	};
	paint(state);

	registerCountdown(() => {
		if (!wrap.isConnected) return false;
		const now = editWindowState(n.created_at, ctx.editWindowMs, Date.now());
		if (now.phase === "expired") {
			// Take the whole affordance away rather than leave a button that
			// opens an editor the server will refuse to save; hand focus to an
			// adjacent control first if focus is inside this wrapper.
			const active = (wrap.getRootNode() as Document | ShadowRoot).activeElement;
			const hadFocus = active != null && wrap.contains(active);
			const rowEl = wrap.parentElement;
			wrap.remove();
			if (hadFocus) rowEl?.querySelector<HTMLElement>("button, a[href]")?.focus();
			return false;
		}
		paint(now);
		return true;
	}, countdownStartsIn(n.created_at, ctx.editWindowMs, Date.now()));

	wrap.append(btn, chip);
	return wrap;
};

const buildActions = (
	n: TreeNode,
	ctx: WidgetCtx,
	main: HTMLElement,
	status: ActionStatus,
): HTMLElement => {
	const row = el("div", "gr-actions");
	rowStatusOf.set(row, status);
	// A delayed action settles after its Undo window, when a re-render may have
	// replaced this row: route errors and marks to the row on screen, not this one.
	const liveRow = (): HTMLElement | null =>
		ctx.root
			.getElementById(commentAnchorId(n.id))
			?.querySelector<HTMLElement>(":scope > .gr-comment .gr-actions") ?? null;
	const liveStatus = (): ActionStatus | null => {
		const live = liveRow();
		if (live) return rowStatusOf.get(live) ?? status;
		return row.isConnected ? status : null;
	};
	const liveMark = (): HTMLElement | null =>
		liveRow()?.querySelector<HTMLElement>(".gr-reported") ?? null;

	// `can_reply` is server-computed from the real stored depth. Past the flatten
	// threshold every node reports depth 4, so the old `n.depth < 4` test dead-ended
	// threads four levels before the server actually stops accepting replies — it
	// survives only as the fallback for edge-cached payloads that predate the field.
	const canReply = n.can_reply ?? n.depth < 4;
	if (ctx.acceptingComments && canReply && n.status !== "deleted") {
		// The class is how an in-place swap reopens a reply form (see swapCtx).
		const replyBtn = el("button", "gr-reply-btn", s("w.reply"));
		replyBtn.type = "button";
		replyBtn.addEventListener("click", (e) => {
			// Editor forms share the `gr-reply-form` class (and styling) but tag
			// themselves with `data-mode="edit"` — narrow the guard so an open
			// editor doesn't silently swallow Reply clicks.
			if (main.querySelector('.gr-reply-form:not([data-mode="edit"])')) {
				return;
			}
			const form = buildReplyForm(n, ctx);
			main.appendChild(form);
			// Only a reader's own click moves focus: swapCtx reopens forms with a
			// synthetic .click(), which must not pull focus off what they are on.
			if (e.isTrusted) form.querySelector("textarea")?.focus();
		});
		row.appendChild(replyBtn);
	}

	const isOwnComment = isMine(n, ctx);
	const isOwn = isOwnComment && n.status !== "deleted";
	if (isOwn && ctx.acceptingComments && n.edited_by !== "moderator") {
		const editControl = buildEditControl(n, ctx, main);
		if (editControl) row.appendChild(editControl);
	}
	if (isOwn) {
		const delBtn = el("button", undefined, s("w.delete"));
		delBtn.type = "button";
		const key = `delete:${n.id}`;
		const guest = guestAuth(n, ctx);
		// Delete is delayed REPORT_UNDO_MS, like Report: one click shows
		// "Comment deleted · Undo" and nothing is sent until the window closes, so
		// a misclick costs nothing. That window replaces the old in-place "Delete
		// this comment?" confirm. The timer lives in the pending registry, so a
		// re-render redraws the mark (pendingFor below), and leaving the page sends
		// the delete at once (keepalive) so a deliberate one is not lost.
		const showDeleting = (pending: Pending | null): HTMLElement =>
			undoMark(s("w.delete_done"), `gr-del-${n.id}`, delBtn, pending);
		const send = async (): Promise<void> => {
			inFlightActions.add(key);
			const mark0 = liveMark();
			if (mark0) retireUndo(mark0, s("w.delete_done"));
			let failure: unknown = null;
			let failBody: { error?: string } | null = null;
			// Set once the server has confirmed the delete. A throw after that
			// is a render problem, not a failed delete: reload, never "failed".
			let landed = false;
			const seq = bumpMutation(ctx.root);
			try {
				let res: Response;
				try {
					res = await apiFetch(
						ctx.apiBase,
						`/api/v1/comments/${encodeURIComponent(n.id)}`,
						{ method: "DELETE", keepalive: true, ...(guest ? { headers: guest } : {}) },
					);
				} finally {
					inFlightActions.delete(key);
				}
				if (res.ok) {
					landed = true;
					// The server answers with the re-rendered thread (null: pruned
					// whole), so only that thread changes and the reader keeps
					// their place. No `thread` key is a Worker older than this
					// widget: reload as before.
					const json = (await res.json().catch(() => ({}))) as {
						root_id?: string;
						thread?: TreeNode | null;
					};
					const threadEl = ctx.root.getElementById(commentAnchorId(json.root_id ?? ""));
					const next = threadEl?.nextElementSibling;
					const prev = threadEl?.previousElementSibling;
					const hadFocus = deletionHoldsFocus(
						ctx.root.activeElement,
						liveMark(),
						threadEl ?? ctx.root.getElementById(commentAnchorId(n.id)),
					);
					// Removing the page's only thread would leave a bare list with no
					// "no comments yet": reload for that one.
					// A later delete, post or edit meanwhile: this snapshot may predate it.
					if (
						json.root_id &&
						json.thread !== undefined &&
						mutationSeq.get(ctx.root) === seq &&
						(json.thread ||
							ctx.root.querySelectorAll(".gr-list > .gr-thread").length > 1) &&
						replaceThreadInPlace(swapCtx(mountCtx.get(ctx.root) ?? ctx), json.root_id, json.thread)
					) {
						// Focus only, no announcement: landing on the tombstone (or
						// what is left of the thread) is the confirmation for
						// assistive tech. A thread that went away hands focus to the
						// adjacent thread's control, or composer/toolbar if none remain.
						if (
							hadFocus &&
							!focusPostedComment(ctx.root, n.id) &&
							!focusPostedComment(ctx.root, json.root_id)
						) {
							const fallback =
								(next ?? prev)?.querySelector<HTMLElement>("button, a[href]") ??
								ctx.root.querySelector<HTMLElement>(
									".gr-body-input, .gr-subscribe-btn, #gr-sort-select",
								);
							fallback?.focus();
						}
						return;
					}
					if (hadFocus) {
						if (!json.thread && ctx.root.querySelectorAll(".gr-list > .gr-thread").length <= 1) {
							revealAfterReload(
								ctx.root,
								null,
								undefined,
								".gr-body-input, .gr-subscribe-btn, .gr-page-status",
							);
						} else {
							ctx.revealAfterReload(n.id);
						}
					}
					ctx.reload();
					return;
				}
				failBody = await res.json().catch(() => null);
				if (sessionLost(res, null, true)) {
					ctx.revealAfterReload(null, s("w.session_expired"));
					ctx.reload();
					return;
				}
			} catch (err) {
				if (landed) {
					ctx.reload();
					return;
				}
				// Network failure — same handling as a refusal below.
				failure = err;
			}
			// The delete did not happen: put the button back so a second attempt is
			// one click away, and say why beside it.
			const mark = liveMark();
			if (mark && !delBtn.isConnected) restoreFromMark(mark, delBtn);
			liveStatus()?.fail(failure, failBody);
		};
		delBtn.addEventListener("click", () => {
			liveStatus()?.clear();
			const done = showDeleting(schedulePending(key, () => void send(), REPORT_UNDO_MS));
			delBtn.replaceWith(done);
			(done.lastElementChild as HTMLElement).focus();
		});
		const pending = pendingFor(key);
		// Rebuilt while a delete is in its Undo window or in flight: no focus grab.
		if (pending) row.appendChild(showDeleting(pending));
		else if (inFlightActions.has(key)) row.appendChild(showDeleting(null));
		else row.appendChild(delBtn);
		// A session can delete at any age; a guest's token stops with the edit
		// window, so Delete leaves the row when Edit does.
		if (guest) {
			registerCountdown(() => {
				if (!row.isConnected) return false;
				if (guestAuth(n, ctx)) return true;
				const hadFocus = ctx.root.activeElement === delBtn;
				delBtn.remove();
				if (hadFocus) row.querySelector<HTMLElement>("button, a[href]")?.focus();
				return false;
			}, countdownStartsIn(n.created_at, ctx.editWindowMs, Date.now()));
		}
	}

	// Report: any reader can flag a visible comment they didn't write. It's
	// independent of whether the thread accepts new comments (you can still
	// report on a closed thread) and of sign-in (the endpoint allows anon,
	// rate-limited + deduped server-side). Hidden on deleted comments and on
	// the viewer's own (reporting yourself is meaningless).
	if (n.status !== "deleted" && !isOwnComment) {
		const reportBtn = el("button", "gr-report", s("w.report"));
		reportBtn.type = "button";
		const key = `report:${n.id}`;
		// Report is delayed REPORT_UNDO_MS so a misclick can be taken back
		// with no request sent. The timer lives in the pending registry, not in
		// this closure, so a re-render that rebuilds this row redraws the same
		// "Reported · Undo" state (see the pendingFor check below). Leaving the
		// page sends it at once (keepalive) so a deliberate report is not lost.
		const showReported = (pending: Pending | null): HTMLElement =>
			undoMark(s("w.reported"), `gr-rep-${n.id}`, reportBtn, pending);
		const send = async (): Promise<void> => {
			inFlightActions.add(key);
			// The report is on its way: retire Undo now so it cannot restore Report
			// while the POST is in flight. Keep focus on a live node.
			const done0 = liveMark();
			if (done0) retireUndo(done0, s("w.reported"));
			let ok = false;
			let failBody: { error?: string } | null = null;
			let failErr: unknown = null;
			try {
				const res = await apiFetch(ctx.apiBase, `/api/v1/comments/${encodeURIComponent(n.id)}/report`, {
					method: "POST",
					keepalive: true,
				});
				ok = res.ok;
				if (!ok) failBody = await res.json().catch(() => null);
			} catch (err) {
				failErr = err;
			} finally {
				inFlightActions.delete(key);
			}
			if (!ok) {
				const done = liveMark();
				if (done && !reportBtn.isConnected) restoreFromMark(done, reportBtn);
				liveStatus()?.fail(failErr, failBody);
			}
		};
		reportBtn.addEventListener("click", () => {
			liveStatus()?.clear();
			const done = showReported(schedulePending(key, send, REPORT_UNDO_MS));
			reportBtn.replaceWith(done);
			(done.lastElementChild as HTMLElement).focus();
		});
		const pending = pendingFor(key);
		if (pending) {
			// Rebuilt while a report is in its Undo window: no focus grab.
			row.appendChild(showReported(pending));
		} else if (inFlightActions.has(key)) {
			row.appendChild(showReported(null));
		} else {
			row.appendChild(reportBtn);
		}
	}

	return row;
};

const openEditor = (n: TreeNode, ctx: WidgetCtx, main: HTMLElement): void => {
	// Symmetric to the Reply-button guard: only one editor at a time on a
	// given comment. Reply forms (no data-mode) may coexist alongside.
	if (main.querySelector('.gr-reply-form[data-mode="edit"]')) return;
	const bodyEl = main.querySelector(".gr-body");
	if (!bodyEl) return;
	const wrap = el("form", "gr-reply-form");
	wrap.setAttribute("data-mode", "edit");
	const ta = el("textarea");
	ta.value = "";
	ta.placeholder = s("w.loading");
	ta.setAttribute("aria-label", s("w.edit_ph"));
	ta.required = true;
	const actions = el("div", "gr-reply-actions");
	const save = el("button", undefined, s("w.save"));
	save.type = "submit";
	const cancel = el("button", undefined, s("w.cancel"));
	cancel.type = "button";
	// One dismissal path for the button and for Escape. The rewrite is kept as a
	// draft (attached once the prefill lands) and flushed here, because the
	// debounced save may not have run and a reopened editor reads storage at once.
	let draft: DraftSaver | null = null;
	const dismiss = (): void => {
		draft?.flush();
		wrap.remove();
		main.querySelector<HTMLElement>(".gr-edit-window button")?.focus();
	};
	cancel.addEventListener("click", dismiss);
	const key = draftKey(ctx.apiOrigin, ctx.slug, `edit:${n.id}`);
	bindComposerKeys(wrap, key, dismiss);
	actions.append(save, cancel);

	// Unlike the chip in the actions row, this one IS a live region: the window
	// closing under someone who is mid-sentence is an event, and it happens
	// nowhere near whatever they are looking at.
	const errBox = statusBox("gr-error is-inline");

	/**
	 * Has the window closed? Asked of the clock every time, never cached. The
	 * shared ticker only re-reads it every 15 seconds, so a flag the tick sets
	 * is stale for up to that long — and both of the moments that consult this
	 * (a prefill landing, a submit) can fall inside the gap.
	 */
	const isExpired = (): boolean =>
		editWindowState(n.created_at, ctx.editWindowMs, Date.now()).phase ===
		"expired";

	/**
	 * The window ran out while this editor was open. Retire the surfaces that
	 * would fail and say why — before this, Save stayed live, the PATCH came
	 * back 403, and the button quietly re-enabled itself with nothing on screen
	 * to explain it. Cancel stays enabled: dismissing is still valid, and it is
	 * the only way out.
	 *
	 * Idempotent: the tick, a landing prefill and a submit can each be the first
	 * to notice, and re-showing the same string is a no-op.
	 */
	const expire = (): void => {
		wrap.setAttribute("data-expired", "");
		// Read-only, not disabled: a disabled field cannot be selected or copied,
		// and the text is the only thing the author has left to take away.
		ta.disabled = false;
		ta.readOnly = true;
		for (const b of wrap.querySelectorAll<HTMLButtonElement>(".gr-toolbar-btn")) b.disabled = true;
		// Disabling the focused Save would drop focus to <body>, and Escape then reaches
		// nothing. Cancel stays enabled, so it takes the focus instead.
		if ((wrap.getRootNode() as Document | ShadowRoot).activeElement === save) cancel.focus();
		save.disabled = true;
		// An editor opened after expiry never gets its prefill, so the field is
		// empty and the placeholder is the only thing in it — "Loading…", for a
		// load that is not coming. Clear it and let the notice below be what the
		// box says. (A window that closed on an editor already open has the body
		// in the field, so the placeholder was never visible there.)
		ta.placeholder = "";
		showStatus(errBox, s("w.edit_expired"));
	};

	// Prefill with the original markdown source. The tree payload only carries
	// body_html, so we fetch body_md on demand from the author-only source
	// endpoint (same author + edit-window gate as the PATCH). Disable both the
	// field and Save while it loads so the author can't type over content that's
	// about to be replaced, nor submit an empty body before the prefill lands;
	// re-enable and focus once it arrives.
	ta.disabled = true;
	save.disabled = true;
	let loaded = false;
	let lockedErr = "";
	const guest = guestAuth(n, ctx) ?? {};
	apiFetch(ctx.apiBase, `/api/v1/comments/${encodeURIComponent(n.id)}/source`, { headers: guest })
		.then((res) => {
			// The session ended elsewhere: the editor would only fail on Save.
			if (sessionLost(res, null, true)) {
				ctx.revealAfterReload(null, s("w.session_expired"));
				ctx.reload();
				return null;
			}
			return res.json().then(
				(d) => (res.ok ? d : d && (d as { code?: string }).code === "redacted_by_moderator" ? d : null),
				() => null,
			);
		})
		.then((data: { body_md?: string; code?: string; error?: string } | null) => {
			if (data?.code === "redacted_by_moderator" && typeof data.error === "string") {
				lockedErr = data.error;
			} else if (data && typeof data.body_md === "string") {
				ta.value = data.body_md;
				loaded = true;
			}
		})
		.catch(() => {})
		.finally(() => {
			// The author may have hit Cancel before the fetch resolved.
			if (!ta.isConnected) return;
			// Or the window may have closed while it was in flight — the click that
			// opened this editor could itself have landed after expiry, since the
			// Edit button only leaves the row on a tick. Handing back a field and a
			// Save the server has already stopped accepting is the one thing this
			// whole surface exists to prevent, so say so instead.
			if (isExpired()) {
				expire();
				return;
			}
			if (lockedErr) {
				ta.placeholder = "";
				main.querySelector(".gr-edit-window")?.remove();
				showStatus(errBox, lockedErr);
				return;
			}
			// A blank, saveable editor would overwrite the comment with nothing.
			if (!loaded) {
				ta.placeholder = "";
				showStatus(errBox, s("w.edit_load_failed"));
				return;
			}
			// Attach only now: a saver on the still-empty field could write "" over a
			// real draft. A stored draft that differs from the fetched source wins.
			const saved = draftStorage().getItem(key);
			if (saved && saved !== ta.value) ta.value = saved;
			draft = attachDraft(ta, key, legacyDraftKey(ctx.slug, `edit:${n.id}`));
			syncCount.get(ta)?.();
			ta.disabled = false;
			save.disabled = false;
			ta.placeholder = s("w.edit_ph");
			// The whole point of issue #52: the box opens showing the comment, not
			// a 3-line window onto it. Has to run here, after the prefill lands.
			autoSize(ta);
			ta.focus();
		});
	wrap.append(buildWritePreview(ta, ctx.apiBase, true), actions, errBox);

	registerCountdown(() => {
		if (!wrap.isConnected) return false;
		if (!isExpired()) return true;
		expire();
		return false;
	}, countdownStartsIn(n.created_at, ctx.editWindowMs, Date.now()));

	// Save comes back after a refused save, unless the window has closed meanwhile.
	const reopenSave = (): void => {
		if (!wrap.hasAttribute("data-expired")) save.disabled = false;
	};
	const post = async (handOff: () => void): Promise<void> => {
		// The tick only re-reads the clock every 15 seconds, so a submit can land
		// in the gap between the window closing and the tick noticing. Ask the
		// clock directly and take the editor down here rather than send a PATCH
		// we know the server will refuse.
		if (isExpired()) {
			expire();
			return;
		}
		save.disabled = true;
		clearStatus(errBox);
		const sent = ta.value;
		try {
			const res = await apiJson(
				ctx.apiBase,
				`/api/v1/comments/${encodeURIComponent(n.id)}`,
				{ body: sent },
				"PATCH",
				guest,
			);
			if (res.ok) {
				bumpMutation(ctx.root);
				draft?.dropIf(sent);
				// Focus only, no announcement: focusing the article makes
				// assistive tech read the edited body, which is itself the
				// confirmation, and it adds no new string to a bundle under a
				// hard size budget.
				//
				// Redraw just this comment from the echo, so the reader keeps their
				// place. Not a hand-off: the form leaves with the old row, and
				// postOnce frees the key when this returns. A status change (a spam
				// re-check sent it to the queue) reloads, as does a missing row.
				const echo = readPostedEcho(
					((await res.json().catch(() => null)) as { comment?: unknown } | null)?.comment,
				);
				if (
					echo?.status === n.status &&
					replaceCommentInPlace(swapCtx(ctx, key), n.id, mergeEdited(n, echo))
				) {
					focusPostedComment(ctx.root, n.id);
					return;
				}
				handOff();
				ctx.revealAfterReload(n.id);
				ctx.reload();
				return;
			}
			// Every other refusal — a 429, a body that failed validation, a spam
			// verdict — used to re-enable Save and say nothing, which reads as the
			// button not working. The server's message is already localized.
			const json = (await res.json().catch(() => null)) as { error?: string } | null;
			if (sessionLost(res, null, true)) {
				handOff();
				ctx.revealAfterReload(null, s("w.session_expired"));
				ctx.reload();
				return;
			}
			showStatus(errBox, actionErrorMessage(null, json, s));
			reopenSave();
		} catch (err) {
			showStatus(errBox, actionErrorMessage(err, null, s));
			reopenSave();
		}
	};
	wrap.addEventListener("submit", (e) => {
		e.preventDefault();
		postOnce(wrap, key, post, cancel);
	});
	bodyEl.insertAdjacentElement("afterend", wrap);
};

const buildHoneypot = (): HTMLInputElement => {
	const honey = el("input");
	honey.className = "gr-honeypot";
	honey.name = "website";
	honey.type = "text";
	honey.tabIndex = -1;
	honey.setAttribute("aria-hidden", "true");
	honey.autocomplete = "off";
	// `readonly` makes browser autofill / password managers skip the field.
	honey.readOnly = true;
	return honey;
};

const buildTurnstileSlot = (): HTMLElement => {
	const slot = el("div", "gr-turnstile");
	slot.setAttribute("role", "group");
	slot.setAttribute("aria-label", s("w.ts.title"));
	return slot;
};

const buildNameInput = (cls?: string): HTMLInputElement => {
	const name = el("input");
	if (cls) {
		name.className = cls;
		name.name = "name";
	}
	name.type = "text";
	name.placeholder = s("w.name_ph");
	name.setAttribute("aria-label", s("w.name_ph"));
	name.required = true;
	// Overrides form-level autocomplete="off" for the display name field.
	name.setAttribute("autocomplete", "nickname");
	return name;
};

const waitForTurnstile = async (
	gate: TurnstileGate,
	submitBtn: HTMLButtonElement | null,
	notice: (msg: string) => void,
): Promise<string | null> => {
	const label = submitBtn?.textContent ?? "";
	if (submitBtn) submitBtn.textContent = s("w.ts.checking");
	const waited = await gate.wait();
	if (submitBtn) submitBtn.textContent = label;
	if (!waited.ok) {
		switch (waited.reason) {
			case "interactive":
				notice(s("w.ts.interactive"));
				return null;
			case "timeout":
				notice(s("w.ts.timeout"));
				return null;
			case "retrying":
				notice(s("w.ts.retrying"));
				return null;
			case "failed":
				return null;
		}
	}
	return waited.token;
};

const buildReplyForm = (parent: TreeNode, ctx: WidgetCtx): HTMLElement => {
	// Mint the timing token now so the honeypot-timing heuristic has
	// real elapsed seconds to measure when the user eventually submits.
	prefetchFormToken(ctx.apiBase);
	const wrap = el("form", "gr-reply-form");
	const ta = el("textarea");
	ta.placeholder = s("w.reply_ph", { name: parent.author.name });
	ta.setAttribute("aria-label", s("w.reply_ph", { name: parent.author.name }));
	ta.required = true;
	const key = draftKey(ctx.apiOrigin, ctx.slug, parent.id);
	const draft = attachDraft(ta, key, legacyDraftKey(ctx.slug, parent.id));

	let nameInput: HTMLInputElement | null = null;
	if (!ctx.me) {
		nameInput = buildNameInput();
		prefill(nameInput, readAuthor(authorStore(ctx.host), authorKey(ctx.apiOrigin)).name);
		wrap.appendChild(nameInput);
	}
	if (isStaff(ctx.me)) wrap.appendChild(buildStaffToggle());
	wrap.appendChild(buildWritePreview(ta, ctx.apiBase, true));

	const honey = buildHoneypot();
	wrap.appendChild(honey);

	// Placeholder for the Turnstile iframe. The mount is deferred until
	// after `submit` and `errBox` exist so the error-callback closure can
	// disable/notify them; we just reserve the DOM slot here.
	const tsSlot =
		ctx.turnstileSiteKey && (!ctx.me || ctx.turnstileAlways)
			? buildTurnstileSlot()
			: null;
	if (tsSlot) wrap.appendChild(tsSlot);

	const actions = el("div", "gr-reply-actions");
	const submit = el("button", undefined, s("w.post_reply"));
	submit.type = "submit";
	const cancel = el("button", undefined, s("w.cancel"));
	cancel.type = "button";
	actions.append(submit, cancel);
	wrap.appendChild(actions);

	const errBox = statusBox("gr-error is-inline");
	wrap.appendChild(errBox);

	// Mount Turnstile inside its same-origin iframe (see mountTurnstileFrame
	// docs) so api.js's parent-chain fingerprinter never crosses our Shadow
	// DOM boundary. Cleanup tracks the wrap's removal from the DOM (cancel
	// button, reply submit success, reload) so the global message listener
	// doesn't accumulate across the page lifetime.
	let tsHandle: TurnstileFrameHandle | null = null;
	let tsGate: TurnstileGate | null = null;
	if (tsSlot) {
		// Unlike the top-level composer, this mounts eagerly: opening a reply form
		// *is* the intent signal, so there is nothing left to defer. The gate is
		// here for the other half of its job — letting submit wait for a token
		// that hasn't arrived yet.
		tsGate = createTurnstileGate({
			mount: () => {
				tsHandle = mountTurnstileFrame(tsSlot, ctx.apiBase, {
					onToken: (token) => tsGate?.token(token),
					onExpired: () => tsGate?.signal("expired"),
					onError: (code) => tsGate?.signal("error", code),
					onReady: () => tsGate?.signal("ready"),
					onInteractive: () => tsGate?.signal("interactive"),
					onOnline: () => {
						// A permanent failure is a config verdict: no reload, no UI change.
						if (tsGate?.failed && !tsGate.recover()) return false;
						tsGate?.clear();
						tsSlot.hidden = false;
						if (!busyKeys.has(key)) submit.disabled = false;
						clearStatus(errBox);
						return true;
					},
				});
			},
			// Turnstile said to retry, and the gate has budget for it. Re-arm the
			// challenge and leave everything else alone: the composer stays usable
			// and no message is written, so a blip nobody was waiting on heals
			// without the visitor ever seeing it.
			onRetry: () => tsHandle?.reset(),
			onFailed: () => {
				tsSlot.hidden = true;
				submit.disabled = true;
				showStatus(
					errBox,
					s("w.ts.failed"),
				);
			},
		});
		tsGate.arm();
		const cleanupObserver = new MutationObserver(() => {
			if (!wrap.isConnected) disposeReplyForm(wrap);
		});
		replyDisposers.set(wrap, () => {
			tsGate?.dispose();
			tsHandle?.destroy();
			cleanupObserver.disconnect();
		});
		queueMicrotask(() => {
			if (wrap.parentNode) {
				cleanupObserver.observe(wrap.parentNode, { childList: true });
			}
		});
	}

	// Escape and the Cancel button are the same act, so they run the same
	// teardown: disposing only this form's Turnstile gate/observer and removing
	// the form. An Escape that only hid the box would leak the gate's global
	// message listener for the rest of the page's life. The draft survives a
	// cancel, so reopening Reply restores it: the cancel flushes first, because
	// the debounced save may not have run yet and the reopened form reads storage
	// at once. A successful post drops the draft instead (see the submit path),
	// so its teardown is `dismiss` alone.
	const dismiss = (): void => {
		disposeReplyForm(wrap);
		wrap.remove();
	};
	const parentReplyBtn = (): HTMLElement | null =>
		ctx.root
			.getElementById(commentAnchorId(parent.id))
			?.querySelector<HTMLElement>(":scope > .gr-comment .gr-reply-btn") ??
		null;
	const cancelReply = (): void => {
		draft.flush();
		dismiss();
		// The form (and the focus in it) is gone: hand focus back to the opener.
		parentReplyBtn()?.focus();
	};
	cancel.addEventListener("click", cancelReply);
	bindComposerKeys(wrap, key, cancelReply);

	// Same precedence as the top-level composer: the Turnstile failure message
	// is sticky, so nothing here overwrites it or hands the button back.
	const notice = (message: string): void => {
		if (tsGate?.failed) return;
		showStatus(errBox, message, "notice");
		submit.disabled = false;
	};

	const post = async (handOff: (restore?: () => void) => void): Promise<void> => {
		resetToWrite.get(ta)?.();
		submit.disabled = true;
		if (!tsGate?.failed) clearStatus(errBox);

		// Turnstile needs a moment even when it mounted with the form: a reply
		// posted within about a second of opening the box used to send an empty
		// token, which the API rejects outright.
		let waitedToken = "";
		if (tsGate) {
			const token = await waitForTurnstile(tsGate, submit, notice);
			if (token === null) return;
			waitedToken = token;
		}

		try {
			const formTs = await getFormToken(ctx.apiBase);
			// Read the live input last, preferring it over the resolved token in
			// case Turnstile refreshed in between, and never post an empty one.
			const turnstileToken =
				(wrap.querySelector(
					'input[name="cf-turnstile-response"]',
				) as HTMLInputElement | null)?.value ||
				waitedToken ||
				"";
			if (tsGate && !turnstileToken) {
				notice(s("w.ts.interactive"));
				return;
			}
			const res = await apiJson(ctx.apiBase, "/api/v1/comments", {
				slug: ctx.slug,
				name: nameInput?.value ?? "",
				body: ta.value,
				parent_id: parent.id,
				turnstile_token: turnstileToken,
				website: honey.value,
				form_ts: formTs,
				...asStaffField(wrap),
				...postMetaFromDataset(ctx.host.dataset),
			});
			const json = (await res.json().catch(() => null)) as {
				error?: string;
				code?: string;
				comment?: { id?: string; status?: string; created_at?: number };
				edit_token?: string;
			} | null;
			if (!res.ok) {
				if (tsGate?.failed) return;
				if (sessionLost(res, json, ctx.me != null)) {
					handOff();
					ctx.revealAfterReload(null, s("w.session_expired"));
					ctx.reload();
					return;
				}
				showStatus(errBox, actionErrorMessage(null, json, s));
				submit.disabled = false;
				// Single-use once siteverify has seen it: re-challenge, and make the
				// next wait actually wait instead of replaying the spent token.
				tsHandle?.reset();
				tsGate?.clear();
				return;
			}
			// Reply landed — drop the saved draft (and any pending save of it)
			// before the list re-renders.
			draft.dropIf(ta.value);
			if (nameInput)
				rememberAuthor(authorStore(ctx.host), authorKey(ctx.apiOrigin), { name: nameInput.value });
			// The 201 carries the whole comment, so render it rather than paying a
			// GET to read it back (see insertPostedNode). Pending replies take the
			// same path as approved ones: `status` comes from the echo, so the
			// "Pending approval" badge is drawn from the server's verdict either way.
			keepGuestToken(ctx, json);
			const posted = readPostedEcho(json?.comment);
			if (posted && insertPostedNode(ctx, posted, parent)) {
				// The reload used to take this form down with the rest of the tree,
				// gate and all. Nothing does now, so it dismisses itself.
				dismiss();
				return;
			}
			// Echo unusable, or the parent is no longer on screen. Fall back to the
			// reload, and to the parent comment's id so focus still lands somewhere
			// sensible on a response that omits the new comment's own.
			handOff(() => {
				resetToWrite.get(ta)?.();
				ta.value = "";
				ta.dispatchEvent(new Event("input"));
				draft.dropIf("");
				tsHandle?.reset();
				tsGate?.clear();
			});
			ctx.revealAfterReload(json?.comment?.id ?? parent.id, s("w.posted"));
			ctx.reload();
		} catch (err) {
			if (tsGate?.failed) return;
			showStatus(errBox, actionErrorMessage(err, null, s));
			submit.disabled = false;
			// Only a network failure can have left the challenge re-armed into a dead
			// connection; a server rejection keeps the cheap message reset.
			tsHandle?.reset(err instanceof TypeError);
			tsGate?.clear();
		}
	};
	wrap.addEventListener("submit", (e) => {
		e.preventDefault();
		postOnce(wrap, key, post, cancel);
	});

	return wrap;
};

/**
 * Community auto-collapse (Reddit/HN "below threshold"). Purely cosmetic and
 * reversible: a heavily-downvoted comment's body is folded behind a toggle, the
 * content stays in the payload, and votes stay live so it can recover. Derived
 * client-side because votes deliberately don't bust the tree cache — a server
 * flag would be stale against the score the widget already shows. The
 * min-votes floor is the brigading guard (without it, 1 downvote = 100% would
 * fold every fresh comment).
 */
const shouldCollapseLowScore = (n: TreeNode, ctx: WidgetCtx): boolean => {
	if (!ctx.downvotesEnabled || ctx.communityCollapseRatio <= 0) return false;
	const total = n.score_up + n.score_down;
	if (total < ctx.communityMinVotes) return false;
	return (n.score_down / total) * 100 >= ctx.communityCollapseRatio;
};

const buildComment = (n: TreeNode, ctx: WidgetCtx): HTMLElement => {
	// <article> rather than <div>: it gives assistive tech a real comment
	// boundary in what is otherwise an undifferentiated run of divs, and it is
	// the element the HTML spec names for exactly this ("a forum post, a
	// magazine article, a user-submitted comment").
	const row = el("article", "gr-comment");
	row.dataset.id = n.id;
	if (n.flatten_from) row.dataset.flat = "1";
	const nameId = `gr-name-${n.id}`;
	row.setAttribute("aria-labelledby", nameId);
	row.appendChild(buildAvatar(n.author));

	const main = el("div", "gr-main");

	const meta = el("div", "gr-meta");
	const nameEl = el("span", "gr-name", n.author.name);
	nameEl.id = nameId;
	meta.appendChild(nameEl);
	if (n.author.provider !== "anon") meta.appendChild(verifiedBadge(n.author.provider));
	if (n.pinned) meta.appendChild(el("span", "gr-pinned", s("w.pinned")));
	// textContent via el(): the label is operator text and never parsed as HTML.
	if (n.staff) meta.appendChild(el("span", "gr-staff", staffLabel ?? s("w.staff")));
	// The timestamp is the permalink, the way Reddit/HN/Disqus do it — a plain
	// anchor, so right-click-copy, middle-click and Cmd-click all work natively
	// and we spend no bytes on a clipboard shim. Clicking it is handled by the
	// existing hash-scroll at the bottom of this file — except a click on the
	// hash already in the URL, which fires no hashchange, so it reveals here.
	const permalink = el("a", "gr-permalink");
	permalink.href = ctx.permalinkFor(n.id);
	permalink.addEventListener("click", (e) => {
		// A modified click opens a new tab or window; this page stays put.
		if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
			return;
		}
		const r = permalink.getRootNode();
		if (permalink.hash === window.location.hash && r instanceof ShadowRoot) {
			revealHashTarget(r, true);
		}
	});
	// The visible label is relative ("6 minutes ago"), which collides across
	// comments on an active thread and says nothing about where the link goes —
	// a links-list reads as a column of bare durations. The name carries the
	// commenter and the absolute time instead; the visible label is untouched.
	permalink.setAttribute(
		"aria-label",
		s("w.permalink", {
			name: n.author.name,
			time: absoluteTime(n.created_at, locale),
		}),
	);
	permalink.appendChild(buildTime(n.created_at));
	meta.appendChild(permalink);
	if (n.edited_at) meta.appendChild(el("span", "gr-edited", s("w.edited")));
	// Author-only signal: the list endpoint returns the viewer's own queued
	// comments, so this badge is only ever seen by the author themselves.
	if (n.status === "pending") {
		meta.appendChild(el("span", "gr-pending", s("w.pending")));
	}

	const body = el("div", "gr-body");
	if (n.status === "deleted") {
		const label = s(
			n.deleted_by === "moderator" ? "w.removed_by_mod" : "w.deleted",
		);
		const p = el("p", "gr-deleted");
		p.appendChild(el("del", undefined, label));
		body.appendChild(p);
	} else {
		if (n.flatten_from) {
			// Visual hint that this reply was lifted out of a deeper level.
			const tag = el("span", "gr-flatten", `@${n.flatten_from} `);
			body.appendChild(tag);
		}
		// body_html is sanitized by src/lib/markdown.ts before storage.
		body.appendChild(parseTrustedHtml(n.body_html));
		highlightCode(body);
	}

	main.append(meta, body);

	// Community auto-collapse: fold a heavily-downvoted (approved) comment's
	// body behind a toggle. Reversible and cosmetic — the content is already in
	// the DOM, just hidden.
	if (n.status === "approved" && shouldCollapseLowScore(n, ctx)) {
		body.hidden = true;
		const toggle = el("button", "gr-low-score") as HTMLButtonElement;
		toggle.type = "button";
		let shown = false;
		const apply = () => {
			body.hidden = !shown;
			toggle.textContent = s(shown ? "w.lowscore.hide" : "w.lowscore.show");
			toggle.setAttribute("aria-expanded", String(shown));
		};
		toggle.addEventListener("click", () => {
			shown = !shown;
			apply();
		});
		apply();
		body.insertAdjacentElement("beforebegin", toggle);
	}

	// Votes/reactions only on public (approved) comments — a pending comment
	// isn't visible to anyone but its author, so engagement is meaningless.
	// One error box per row, in the actions row beside the control that failed.
	const rowStatus = lazyActionStatus(() => actions);
	if (n.status === "approved") {
		if (ctx.votingEnabled) main.appendChild(buildVotes(n, ctx, rowStatus));
		if (ctx.reactionsEnabled) main.appendChild(buildReactions(n, ctx, rowStatus));
	}
	const actions = buildActions(n, ctx, main, rowStatus);
	main.appendChild(actions);

	row.appendChild(main);
	return row;
};

/** Total nested replies under a node (whole subtree), for the toggle label. */
const countDescendants = (n: TreeNode): number => {
	let total = n.replies.length;
	for (const r of n.replies) total += countDescendants(r);
	return total;
};

/**
 * Collapse/expand control for a node's replies. Hides/shows the replies
 * container in place (all replies are already in the DOM). `startCollapsed`
 * comes from the auto-collapse-depth setting.
 *
 * Returns handles rather than just the button because both the collapsed flag
 * and the count are closure state, and neither survives contact with a reply
 * that arrives after the toggle was built: the label would sit one short, and a
 * container that auto-collapsed would swallow the new reply behind
 * `display: none`. Every insert going through a full re-render is what has kept
 * that unreachable, so the handles are what a caller needs in order not to.
 */
const buildCollapseToggle = (
	repliesEl: HTMLElement,
	count: number,
	startCollapsed: boolean,
): { btn: HTMLButtonElement; reveal: () => void; countUp: () => void } => {
	const btn = el("button", "gr-collapse") as HTMLButtonElement;
	btn.type = "button";
	let collapsed = startCollapsed;
	let total = count;
	const apply = () => {
		repliesEl.style.display = collapsed ? "none" : "";
		// The disclosure triangle is a glyph, not a word, so it stays outside the
		// string — the count and its noun do not.
		const caret = el("span", "gr-caret", collapsed ? "▸" : "▾");
		caret.setAttribute("aria-hidden", "true");
		btn.replaceChildren(caret, ` ${s("w.replies", { n: total })}`);
		btn.setAttribute("aria-expanded", String(!collapsed));
	};
	btn.addEventListener("click", () => {
		collapsed = !collapsed;
		apply();
	});
	apply();
	return {
		btn,
		reveal: () => {
			if (!collapsed) return;
			collapsed = false;
			apply();
		},
		countUp: () => {
			total += 1;
			apply();
		},
	};
};

/**
 * "Collapse all" / "Expand all" for every reply toggle in `list`.
 *
 * Drives the per-node toggles by clicking them, so each one's closure state,
 * caret and aria-expanded stay the single source of truth. The label is the
 * action the next click performs; it re-syncs whenever a toggle flips or the
 * list's contents change (load more, an in-place insert or thread swap), so it
 * never promises the opposite of what happens. Hidden by CSS while the list
 * holds no toggle (a page with no replies yet).
 */
const buildCollapseAll = (list: HTMLElement): HTMLButtonElement => {
	const btn = el("button", "gr-collapse-all") as HTMLButtonElement;
	btn.type = "button";
	const toggles = () => [...list.querySelectorAll<HTMLButtonElement>(".gr-collapse")];
	// A toggle inside a folded thread is off screen; its expanded state must not
	// keep the label on "Collapse all" once every visible thread is folded.
	const shown = (t: HTMLElement) => {
		for (let e = t.parentElement; e && e !== list; e = e.parentElement) if (e.style.display === "none") return false;
		return true;
	};
	let collapseNext = true;
	const sync = () => {
		collapseNext = toggles().some((t) => shown(t) && t.getAttribute("aria-expanded") === "true");
		btn.textContent = s(collapseNext ? "w.collapse_all" : "w.expand_all");
	};
	btn.addEventListener("click", () => {
		const want = String(!collapseNext);
		for (const t of toggles()) if (t.getAttribute("aria-expanded") !== want) t.click();
	});
	new MutationObserver(sync).observe(list, {
		subtree: true,
		childList: true,
		attributeFilter: ["aria-expanded"],
	});
	sync();
	return btn;
};

/**
 * A node's mounted reply list: the container its direct replies render into,
 * plus what an insert has to tell the toggle in front of it.
 *
 * Keyed on the `.gr-thread` wrap because that is the element the insert path
 * can find from an id (`commentAnchorId`), and because the mount is created
 * lazily — a node with no replies has no container and no toggle at all until
 * someone replies to it.
 */
type ReplyMount = {
	container: HTMLElement;
	reveal: () => void;
	countUp: () => void;
};

const replyMounts = new WeakMap<HTMLElement, ReplyMount>();
/** Each capped list's "Show N more" button -> the replies it still hides. */
const hiddenReplies = new WeakMap<HTMLElement, TreeNode[]>();

/**
 * The reply list for `n`, mounting the container and its toggle on first use.
 *
 * `startCollapsed` is computed here rather than passed so there is one rule for
 * it. A caller that has just inserted the reader's own reply into a list that
 * would auto-collapse calls `reveal()` afterwards; hiding a comment somebody
 * made two seconds ago is never the right answer.
 */
const replyMountFor = (
	threadEl: HTMLElement,
	n: TreeNode,
	ctx: WidgetCtx,
): ReplyMount => {
	const existing = replyMounts.get(threadEl);
	if (existing) return existing;
	const container = el("div", "gr-replies");
	// Per-comment collapse toggle; auto-collapsed when this node is nested
	// at/deeper than the configured depth (0 = never auto-collapse).
	// A branch holding the permalink target never starts collapsed.
	const startCollapsed =
		ctx.autoCollapseDepth > 0 &&
		n.depth >= ctx.autoCollapseDepth &&
		!listHolds(n.replies, commentIdFromHash(window.location.hash));
	const toggle = buildCollapseToggle(
		container,
		countDescendants(n),
		startCollapsed,
	);
	threadEl.append(toggle.btn, container);
	const mount: ReplyMount = {
		container,
		reveal: toggle.reveal,
		countUp: toggle.countUp,
	};
	replyMounts.set(threadEl, mount);
	return mount;
};

/**
 * Render a parent's direct replies into `container`, capping at
 * repliesPerThread and appending a "Show N more replies" button for the rest
 * (0 = show all). The cap applies recursively as each reply is itself a thread.
 */
const renderReplyList = (
	container: HTMLElement,
	replies: TreeNode[],
	ctx: WidgetCtx,
): void => {
	const limit = ctx.repliesPerThread;
	// A permalink target past the cap shows every reply: the target must be in
	// the DOM, and splitting the list around it would hide its siblings oddly.
	const showAll = listHolds(
		replies.slice(limit),
		commentIdFromHash(window.location.hash),
	);
	const initial =
		limit > 0 && replies.length > limit && !showAll ? limit : replies.length;
	for (let i = 0; i < initial; i++) {
		container.appendChild(buildThread(replies[i]!, ctx));
	}
	if (initial < replies.length) {
		const hidden = replies.slice(initial);
		const more = el("button", "gr-showmore") as HTMLButtonElement;
		more.type = "button";
		more.textContent = s("w.more_replies", { n: hidden.length });
		// A hash that arrives after this render opens the batch (findHashTarget).
		hiddenReplies.set(more, hidden);
		more.addEventListener("click", () => {
			// Same arbitration as `appendThreads`, on the reply side: this batch was
			// captured when the list rendered, and `insertPostedNode` can have put
			// one of these replies on screen live in the meantime — a load that
			// raced a post puts the reply in `hidden` and the 201 then draws it
			// after the button. Revealing the batch would then draw it twice. No
			// repositioning needed, unlike top level: replies are ordered
			// `created_at ASC`, this batch goes before the button and the live node
			// is the newest, so last is already where it belongs.
			const onScreen = new Set<string>();
			for (const child of container.querySelectorAll<HTMLElement>(
				":scope > .gr-thread",
			)) {
				if (child.dataset.id) onScreen.add(child.dataset.id);
			}
			let firstNew: HTMLElement | null = null;
			for (const r of hidden) {
				if (onScreen.has(r.id)) continue;
				const threadEl = buildThread(r, ctx);
				if (!firstNew) firstNew = threadEl;
				container.insertBefore(threadEl, more);
			}
			expandShowMoreFocus(more, document.activeElement, () => {
				(firstNew ?? container).querySelector<HTMLElement>("button, a[href]")?.focus();
			});
		});
		container.appendChild(more);
	}
};

const buildThread = (n: TreeNode, ctx: WidgetCtx): HTMLElement => {
	const wrap = el("div", "gr-thread");
	wrap.dataset.id = n.id;
	// Anchor id for the /c/:id permalink redirect to scroll into view.
	wrap.id = commentAnchorId(n.id);
	// Read by `prependAnchor`, so a freshly posted comment lands below the pin.
	if (n.pinned) wrap.dataset.pinned = "1";
	wrap.appendChild(buildComment(n, ctx));
	if (n.replies.length > 0) {
		renderReplyList(replyMountFor(wrap, n, ctx).container, n.replies, ctx);
	}
	return wrap;
};

/**
 * Thread mutations (delete, post, edit) seen per mount. A delete's thread
 * snapshot is taken when the server handles it, so one that finishes after a
 * later mutation lands holds the older thread: applying it would bring back a
 * deleted comment, drop a new reply or revert an edit.
 */
const mutationSeq = new WeakMap<object, number>();
const bumpMutation = (root: object): number => {
	const seq = (mutationSeq.get(root) ?? 0) + 1;
	mutationSeq.set(root, seq);
	return seq;
};

/**
 * The DOM side of the in-place swaps in comment-node.ts.
 *
 * A form inside `old` with a post in flight refuses the swap, so the caller
 * falls back to the reload (loadOnce waits posts out); `ownKey` exempts the
 * edit doing the swap. Otherwise the draft savers inside flush and retire — what
 * loadOnce's `disposeAllDrafts` does for the whole tree — and each reply form
 * that was open reopens on its comment, if it is still there and repliable,
 * restoring its text from that draft.
 */
const swapCtx = (ctx: WidgetCtx, ownKey?: string): SwapCtx<HTMLElement> => ({
	find: (id) => ctx.root.getElementById(commentAnchorId(id)),
	row: (thread) => thread.querySelector(":scope > .gr-comment"),
	build: (n, thread) => (thread ? buildThread : buildComment)(n, ctx),
	swap: (old, next) => {
		const forms = [...old.querySelectorAll<HTMLElement>(".gr-reply-form")].map((f) => {
			const id = f.closest<HTMLElement>(".gr-comment")?.dataset.id ?? "";
			const edit = f.dataset.mode === "edit";
			return { id, edit, key: draftKey(ctx.apiOrigin, ctx.slug, edit ? `edit:${id}` : id) };
		});
		if (forms.some((f) => f.key !== ownKey && busyKeys.has(f.key))) return false;
		for (const ta of old.querySelectorAll("textarea")) draftOf.get(ta)?.dispose();
		disposeSubtreeReplyForms(old);
		if (next) old.replaceWith(next);
		else old.remove();
		for (const f of forms) {
			if (f.edit) continue;
			ctx.root
				.getElementById(commentAnchorId(f.id))
				?.querySelector<HTMLElement>(":scope > .gr-comment .gr-reply-btn")
				?.click();
		}
		return true;
	},
});

// Mirror of src/lib/oauth.ts ProviderId. The widget is bundled separately
// (no server imports) so the union is duplicated here. The server's
// /api/v1/config derives the provider list from PROVIDERS + env presence
// (see src/routes/api.config.ts); PROVIDER_LABELS is the widget-side set of
// ids it knows how to render, and the widget filters the /config response
// against it so an unknown id can never reach the button renderer.
type OAuthProvider = "github" | "google" | "facebook" | "twitter" | "discord";

const PROVIDER_LABELS: Record<OAuthProvider, string> = {
	github: "GitHub",
	google: "Google",
	facebook: "Facebook",
	twitter: "X",
	discord: "Discord",
};

const isKnownProvider = (p: string): p is OAuthProvider =>
	Object.keys(PROVIDER_LABELS).includes(p);

/**
 * The signed-in badge: "✓ GitHub" rather than "verified". Signing in proves an
 * account exists at that provider, not who owns it — anyone can register a
 * GitHub account under someone else's name — so the badge names what was
 * checked. The full sentence is the accessible name and the tooltip; the
 * visible provider name is hidden from assistive tech so it isn't read twice.
 * A provider this widget build doesn't know keeps the generic word.
 */
const verifiedBadge = (provider: string): HTMLElement => {
	const label = isKnownProvider(provider) ? PROVIDER_LABELS[provider] : null;
	if (!label) return el("span", "gr-verified", s("w.verified"));
	const badge = el("span", "gr-verified");
	const sentence = s("w.signed_in_with", { provider: label });
	badge.title = sentence;
	badge.appendChild(el("span", "gr-sr", sentence));
	const visible = el("span", undefined, label);
	visible.setAttribute("aria-hidden", "true");
	badge.appendChild(visible);
	return badge;
};

const buildAuthBlock = (
	me: Me,
	apiBase: string,
	providers: ReadonlyArray<OAuthProvider>,
	onSignedIn: () => void,
	onSignedOut: () => void,
	onProblem: (message: string) => void,
): HTMLElement | null => {
	if (me) {
		const wrap = el("div", "gr-signed");
		// The name renders in its own styled span, so the sentence is split around
		// the slot rather than cut into two half-sentences — a translator can move
		// {name} to wherever their language puts it and the styling follows.
		const [before, after] = sAround("w.posting_as", "name");
		if (before) wrap.appendChild(el("span", undefined, before));
		wrap.appendChild(el("span", "gr-signed-name", `@${me.name}`));
		if (after) wrap.appendChild(el("span", undefined, after));
		if (me.provider !== "anon") wrap.appendChild(verifiedBadge(me.provider));
		const out = el("button", undefined, s("w.sign_out"));
		out.type = "button";
		out.addEventListener("click", async () => {
			out.disabled = true;
			try {
				await apiJson(apiBase, "/api/v1/auth/signout", {});
			} catch {
				// signout is best-effort; the cookie clears server-side and
				// reload will pick up the new state regardless.
			}
			onSignedOut();
		});
		wrap.appendChild(out);
		return wrap;
	}

	// No OAuth providers configured on the server → no sign-in row at all.
	// Anonymous commenting still works via the regular form.
	if (providers.length === 0) return null;

	const wrap = el("div", "gr-signin");
	wrap.appendChild(
		el("span", "gr-signin-label", s("w.signin_prompt")),
	);
	for (const p of providers) {
		const btn = el("button", undefined, PROVIDER_LABELS[p]);
		btn.type = "button";
		btn.addEventListener("click", () => startOauth(p, apiBase, onSignedIn, onProblem));
		wrap.appendChild(btn);
	}
	return wrap;
};

const buildForm = (
	apiBase: string,
	siteKey: string | null,
	signedIn: boolean,
	subscriptionsEnabled: boolean,
	// Separate from `signedIn` on purpose: it governs one branch, the notify
	// checkbox's email field. The name field keys off the session existing,
	// which is a different question.
	sessionEmail: string | null,
	// Operator opted into challenging signed-in commenters too, so the Turnstile
	// slot is no longer implied by `!signedIn` alone.
	turnstileAlways: boolean,
	// Session role is mod/admin: offer the opt-in staff box. The server re-checks.
	staffEligible: boolean,
): HTMLFormElement => {
	const form = document.createElement("form");
	form.className = "gr-form";
	form.autocomplete = "off";

	const body = el("textarea");
	body.className = "gr-body-input";
	body.name = "body";
	body.placeholder = s("w.body_ph");
	body.setAttribute("aria-label", s("w.body_ph"));
	body.required = true;

	// The card frames everything the reader fills in: name field on top, notify
	// and staff options below the editor. The Turnstile slot and submit stay
	// outside it: the challenge iframe is a fixed 300px, and the card's padding
	// would push it past a 320px viewport.
	const card = buildWritePreview(body, apiBase);
	form.appendChild(card);

	if (!signedIn) {
		card.prepend(buildNameInput("gr-name-input"));
	}

	form.appendChild(buildHoneypot());

	// Notify-me opt-in. No address on the session: an email field appears
	// alongside the checkbox. With one: just the box, since we already have it.
	//
	// Skipped entirely on an install with no outbound mail configured. The
	// endpoint 503s there, so the checkbox was an opt-in that could never
	// deliver — the reader ticked it, posted, and simply never heard anything.
	// The submit handler reads the checkbox out of the DOM, so its absence is
	// also what stops the POST being attempted.
	if (subscriptionsEnabled) {
		const notifyWrap = el("label", "gr-notify");
		const notifyCb = el("input") as HTMLInputElement;
		notifyCb.type = "checkbox";
		notifyCb.className = "gr-notify-cb";
		notifyCb.name = "notify";
		// The leading space separates the label from its checkbox; it's layout, not
		// copy, so it stays out of the string table.
		const notifyText = document.createTextNode(` ${s("w.notify")}`);
		notifyWrap.append(notifyCb, notifyText);
		card.appendChild(notifyWrap);

		// `sessionEmail`, not `signedIn`. An X/Twitter reader is signed in with no
		// address at all, so the no-field branch posted `{post_slug}` with nothing
		// for the server to fall back to — a 400 on every tick, silently, since the
		// subscribe POST here is fire-and-forget.
		if (sessionEmail == null) {
			const emailInput = el("input") as HTMLInputElement;
			emailInput.className = "gr-email-input";
			emailInput.name = "email";
			emailInput.type = "email";
			emailInput.placeholder = s("w.email_ph");
			emailInput.setAttribute("aria-label", s("w.email_label"));
			emailInput.autocomplete = "email";
			emailInput.hidden = true;
			// Disabled while unticked: a hidden field that fails native validation
			// would otherwise block the post with no visible reason.
			emailInput.disabled = true;
			notifyCb.addEventListener("change", () => {
				emailInput.hidden = !notifyCb.checked;
				emailInput.required = notifyCb.checked;
				emailInput.disabled = !notifyCb.checked;
			});
			card.appendChild(emailInput);
		}
	}

	// Turnstile renders for anonymous posts, and for signed-in ones too when the
	// operator set `turnstile_always`. Otherwise a signed-in post skips the
	// challenge server-side, so don't include the widget either. This just
	// reserves the slot in the right spot relative to siblings; loadOnce wires
	// the gate that fills it on the visitor's first composer focus.
	//
	// Keep this immediately before the submit button. The mount grows the slot
	// from 0 to ~78px synchronously, so anything focusable *below* it would move
	// out from under the cursor between mousedown and mouseup and lose the
	// click. The focusin trigger excludes the submit button for exactly that
	// reason — moving the slot means revisiting that exclusion.
	if (staffEligible) card.appendChild(buildStaffToggle());

	if (siteKey && (!signedIn || turnstileAlways)) {
		form.appendChild(buildTurnstileSlot());
	}

	const submit = el("button", "gr-submit", s("w.post_comment"));
	submit.type = "submit";

	const errBox = statusBox("gr-error is-inline");

	form.append(submit, errBox);
	return form;
};

/**
 * Teardown for the in-flight sign-in attempt's recovery watcher, if any. A
 * reader who opens the GitHub popup, abandons it and clicks Google would
 * otherwise leave the first watcher armed: both would see the Google session
 * and each would fire a full widget reload.
 */
let stopPreviousRecovery: (() => void) | null = null;

const startOauth = (
	provider: OAuthProvider,
	apiBase: string,
	onSuccess: () => void,
	onProblem: (message: string) => void,
): void => {
	const ret = encodeURIComponent(window.location.origin);
	const url = `${apiBase}/api/v1/auth/${provider}/start?return=${ret}`;
	// We intentionally do NOT pass `noopener` here: the OAuth callback page
	// posts a `garrul:auth` message back via `window.opener.postMessage`, and
	// `noopener` would null `window.opener` in the popup AND make this call
	// return `null` (defeating the popup-blocked check below). Cross-origin
	// `opener.location` writes are blocked by modern browsers for cross-origin
	// popups, so the opener relationship is safe in practice.
	const popup = window.open(
		url,
		"garrul-oauth",
		"width=520,height=640,menubar=no,toolbar=no",
	);
	stopPreviousRecovery?.();
	let stopRecovery: (() => void) | null = null;
	const stopAll = (): void => {
		window.removeEventListener("message", handler);
		stopRecovery?.();
		stopRecovery = null;
		if (stopPreviousRecovery === stopAll) stopPreviousRecovery = null;
	};
	stopPreviousRecovery = stopAll;

	const handler = (e: MessageEvent): void => {
		const apiOrigin = new URL(apiBase).origin;
		// Accept the message only from the API origin AND from our popup window
		// (e.source check is best-effort — popup is null in some browsers when
		// cross-origin). The shape check is the real defense.
		if (e.origin !== apiOrigin) return;
		const data = e.data as {
			type?: string;
			ok?: boolean;
			handoff?: string | null;
		} | null;
		if (!data || data.type !== "garrul:auth") return;
		if (!data.ok) {
			stopAll();
			onProblem(s("w.signin_failed"));
			return;
		}
		// The popup's Set-Cookie is in its own (api-origin) CHIPS partition and
		// won't be visible to this top-level on cross-site embeds. Exchange the
		// handoff token from THIS context so the Set-Cookie lands in our
		// partition. Servers without handoff support omit the field — fall
		// through to onSuccess (same-site embeds still see the popup cookie).
		const handoff = typeof data.handoff === "string" ? data.handoff : "";
		if (!handoff) {
			stopAll();
			onSuccess();
			return;
		}
		window.removeEventListener("message", handler);
		void apiJson(apiBase, "/api/v1/auth/session/exchange", { token: handoff })
			.then((res) => {
				if (!res.ok) {
					onProblem(s("w.signin_failed"));
					return;
				}
				stopAll();
				onSuccess();
			})
			// Leave the recovery watcher armed on a failed exchange: the popup
			// already minted a session, and on a same-site embed its cookie is
			// readable from here, so /auth/me can still rescue this.
			.catch(() => onProblem(s("w.signin_failed")));
	};
	// Second channel, for host pages that send `Cross-Origin-Opener-Policy:
	// same-origin`. That header severs the popup's `window.opener`, so the
	// `garrul:auth` message above is never sent and the handler never runs —
	// silently, since the popup still reports success. See issue #58 and the
	// module header in ./auth-recovery.
	//
	// Armed before the message listener so `handler` can never observe
	// `stopRecovery` in its temporal dead zone.
	stopRecovery = watchForSignIn({
		checkSignedIn: () => fetchMe(apiBase).then((me) => me != null),
		onSignedIn: () => {
			stopAll();
			onSuccess();
		},
		win: window,
		doc: document,
		// Survives COOP: the header nulls `opener` inside the popup, but this
		// side of the handle keeps reporting `closed` accurately. Spread rather
		// than passing undefined — exactOptionalPropertyTypes is on.
		...(popup ? { popupClosed: () => popup.closed } : {}),
	});
	window.addEventListener("message", handler);
	if (!popup) {
		// Blocked: say so and stay put. A top-level redirect never returned the
		// reader and set the cookie in the wrong partition. The provider button
		// stays, so the next click is a fresh user gesture.
		stopAll();
		onProblem(s("w.signin_popup_blocked"));
	}
};

/**
 * Mirror the host page's text direction onto the widget's own element.
 *
 * Direction already inherits through the shadow boundary — a shadow root is
 * style encapsulation, not a separate document — so this changes no layout on
 * its own. What it buys is a `dir` attribute the widget's *own* CSS and JS can
 * key off: `:host-context([dir="rtl"])` is the obvious way to reach the host
 * page's direction from inside a shadow tree and Firefox has never implemented
 * it, so the direction has to be readable locally instead.
 *
 * The computed style is what's read, not the attribute: a host page can set
 * `direction: rtl` in a stylesheet and never write `dir` anywhere.
 */
const applyDirection = (host: HTMLElement) => {
	const dir = getComputedStyle(document.documentElement).direction;
	host.dir = dir === "rtl" ? "rtl" : "ltr";
};

/**
 * Origin of the <script> that loaded this bundle, or null if it can't be
 * determined — the fallback for `data-api` when the host page omits it.
 *
 * Read here, at module scope, and not inside init(): `document.currentScript`
 * is only non-null *while* a script is executing. init() runs synchronously
 * from the tail of this file when the document is already parsed, but a plain
 * (non-deferred) <script> in the body defers it to DOMContentLoaded — where
 * currentScript is null and the origin silently fell back to the *host page's*.
 * Every cross-origin embed on that path pointed the widget's whole API at the
 * blog it was embedded in unless the integrator set data-api by hand.
 */
const SCRIPT_ORIGIN: string | null = (() => {
	const s = document.currentScript as HTMLScriptElement | null;
	try {
		// `.src` is "" for an inline script; new URL("") throws, hence the catch.
		return s?.src ? new URL(s.src).origin : null;
	} catch {
		return null;
	}
})();

const init = () => {
	const host = document.getElementById("garrul");
	if (!host) return;

	const slug = host.dataset.slug;
	if (!slug) {
		// Release before returning: nothing else in this file ever will, and a
		// one-line error message marooned in 220px of reserved space is a worse
		// diagnostic than the message on its own.
		releaseSpace(host);
		host.textContent = "[garrul] missing data-slug";
		return;
	}

	const apiBase = host.dataset.api ?? SCRIPT_ORIGIN ?? window.location.origin;

	applyDirection(host);
	// Locale is a property of the site, not of the reader: data-lang is what the
	// operator chose, <html lang> is what their theme claims. Accept-Language and
	// navigator.language are deliberately never consulted — a German comment box
	// under English prose reads as broken, not helpful.
	langExplicit = host.dataset.lang ?? "";
	langHint = document.documentElement.lang;

	const root = host.attachShadow({ mode: "open" });
	const style = el("style");
	style.textContent = STYLE_CSS;
	root.append(style);
	if (host.dataset.mode !== "reactions") root.append(buildSkeleton());

	// Hand the height back as soon as there is real content to measure. Holding
	// the reservation would leave a short thread — "be the first to comment"
	// plus a composer — sitting in 220px of dead space forever.
	void load(root, slug, apiBase, host).finally(() => {
		releaseSpace(host);
	});
};

/**
 * Did `reserveSpace` actually write the inline `min-height`?
 *
 * Load-bearing, because `releaseSpace` clears an inline style rather than
 * restoring one. A host that sized #garrul inline themselves sends
 * `reserveSpace` down its early return — and clearing unconditionally once the
 * thread arrived would then delete *their* value, collapsing the element at the
 * exact moment it filled up. Only what we wrote is ours to take back.
 */
let reservedHeight = false;

/**
 * Claim the widget's eventual height before the document finishes parsing.
 *
 * A plain (non-deferred) <script> in the body executes during parse, but
 * init() waits for DOMContentLoaded. In between, #garrul is 0px tall — and
 * then it jumps to the skeleton's height, shoving the footer and everything
 * else below the thread down the page. Claiming the box at execution time
 * turns that jump into nothing moving at all.
 *
 * Two shifts this cannot fix, so the docs cover them instead:
 * - With the recommended `defer`, this runs in the same tick as init() and
 *   buys nothing. Reserving space before a deferred script runs is the host
 *   page's job — AGENTS.md §3 and docs/THEMING.md say so.
 * - The skeleton → real thread swap. Nobody can size a thread they have not
 *   fetched.
 *
 * `min-height`, so a longer thread outgrows it rather than being clipped, and
 * only when the host has not sized the element themselves — this writes an
 * inline style, which would otherwise silently beat their stylesheet.
 */
const reserveSpace = () => {
	// Absent when the <script> sits above the mount element. Nothing to reserve
	// yet, and init() will find it on DOMContentLoaded either way.
	const host = document.getElementById("garrul");
	if (!host) return;
	// A lone reactions bar is one row, not three skeleton comments; reserving
	// 220px would shift the page the other way when it lands.
	if (host.dataset.mode === "reactions") return;
	const existing = getComputedStyle(host).minHeight;
	if (existing && existing !== "0px" && existing !== "auto") return;
	// Three skeleton rows and their gaps. Deliberately not the loaded widget's
	// height: over-reserving trades one shift for a page-length hole.
	host.style.minHeight = "220px";
	reservedHeight = true;
};

/**
 * Hand the reservation back. Every exit from init() has to reach this: the
 * value is inline and nothing else ever clears it, so a path that skips it
 * leaves 220px of dead space under the widget for the life of the page.
 */
const releaseSpace = (host: HTMLElement) => {
	if (!reservedHeight) return;
	host.style.minHeight = "";
	reservedHeight = false;
};

// One pending `online` retry per root, so repeated failures never stack them.
const onlineRetry = new WeakMap<ShadowRoot, () => void>();

const renderError = (root: ShadowRoot, err: unknown, retry: () => void) => {
	mountCtx.delete(root);
	destroyTopComposerTurnstile();
	disposeAllReplyForms();
	root.replaceChildren();
	const style = el("style");
	style.textContent = STYLE_CSS;
	const wrap = el("div", "gr-root");
	wrap.appendChild(el("div", "gr-error", loadErrorMessage(err, s)));
	const again = el("button", "gr-loadmore", s("w.retry"));
	again.type = "button";
	// Once per click or per reconnect, then it is spent: a failed retry renders a
	// fresh error and arms a fresh one, so an edge that keeps refusing is asked
	// once per reader action, never in a loop.
	const prev = onlineRetry.get(root);
	if (prev) window.removeEventListener("online", prev);
	const go = (): void => {
		window.removeEventListener("online", go);
		onlineRetry.delete(root);
		// A reconnect after something else already rendered the thread is a no-op.
		if (!mountCtx.has(root)) retry();
	};
	onlineRetry.set(root, go);
	window.addEventListener("online", go);
	again.addEventListener("click", () => {
		again.disabled = true;
		go();
	});
	wrap.appendChild(again);
	root.append(style, wrap);
};

const fetchPage = async (
	apiBase: string,
	slug: string,
	cursor: string | null,
	sort: SortKey | null = null,
): Promise<ListResponse> => {
	const qs = new URLSearchParams({ slug });
	if (cursor) qs.set("before", cursor);
	if (sort) qs.set("sort", sort);
	const res = await apiFetch(apiBase, `/api/v1/comments?${qs.toString()}`);
	if (!res.ok) throw new HttpStatusError(res.status);
	return (await res.json()) as ListResponse;
};

/**
 * Render top-level threads into the list, never drawing an id twice.
 *
 * The id check is load-more's arbitration with `insertPostedNode`. A comment
 * rendered from its own POST echo is on screen without the server having been
 * asked where it belongs, so a later page can legitimately contain it — under
 * `old` when the post landed on what was already the last page, and under `top`
 * at whatever rank a comment with no votes takes.
 *
 * Which is why a provisional node (`[data-posted]`) is *replaced* rather than
 * skipped. Skipping keeps a guess that this very response disproves: under
 * `old` the following page would render after a comment newer than all of it,
 * and under `top` a score-0 post would sit above the ranks the server just
 * sent. Rebuilding it here, in the order the page arrived in, is the server
 * answering the question the echo path had to guess at — and it picks up the
 * votes, reactions and replies the provisional node was drawn without. The
 * accent carries over: the comment is still the reader's own.
 *
 * The cost is that a form left open under one's own just-posted comment does
 * not survive that particular Load More. Every other node on screen is
 * untouched, which is more than the pre-v2.20.0 post-then-reload kept.
 *
 * An id already on screen that is *not* provisional is left alone: it is a
 * genuine overlap between pages, and the copy on screen is as authoritative as
 * the one in this response.
 */
const appendThreads = (
	list: HTMLElement,
	threads: TreeNode[],
	ctx: WidgetCtx,
): void => {
	const onScreen = new Map<string, HTMLElement>();
	for (const child of list.querySelectorAll<HTMLElement>(":scope > .gr-thread")) {
		const id = child.dataset.id;
		if (id && !onScreen.has(id)) onScreen.set(id, child);
	}
	for (const t of threads) {
		const existing = onScreen.get(t.id);
		if (existing && existing.dataset.posted !== "1") continue;
		const built = buildThread(t, ctx);
		if (existing) {
			built.dataset.posted = "1";
			removeProvisionalThread(existing, disposeSubtreeReplyForms);
		}
		onScreen.set(t.id, built);
		list.appendChild(built);
	}
};

const fetchMe = async (apiBase: string): Promise<Me> => {
	try {
		const res = await apiFetch(apiBase, "/api/v1/auth/me");
		if (!res.ok) return null;
		const json = (await res.json()) as { user: Me };
		return json.user;
	} catch {
		return null;
	}
};


// Squash overlapping load() invocations: if a load is in flight when a
// second one is requested (e.g. the user reacts and submits quickly), we
// just flag a follow-up and re-run once after the current one finishes.
// Prevents two concurrent root.replaceChildren() calls racing each other.
// `sort` is sticky across reloads on the same mount so an in-flight reload
// triggered by a reply doesn't drop the reader's selection. It starts `null`
// — "no preference", i.e. whatever the operator's `default_sort` resolves to —
// and is pinned to the order the first response reports, so a reload can't
// silently land in a different order than the page the reader is looking at.
const loadState = new WeakMap<
	ShadowRoot,
	{
		running: boolean;
		queued: boolean;
		sort: SortKey | null;
		// The anchor id (see commentAnchorId) of the last hash target actually
		// revealed for this root — see revealHashTarget below. `null` until a
		// hash reveal has succeeded at least once.
		revealedHash: string | null;
		// Fetches and appends the next top-level page; resolves true when a
		// page was appended. Never rejects. `null` when no page is left.
		loadNext: (() => Promise<boolean>) | null;
		// The anchor id of the last hash a seek finished for, found or not. A
		// reload must not re-page for a hash already sought: an unknown or
		// deleted id would otherwise cost MAX_SEEK_PAGES requests per reload.
		soughtHash: string | null;
		// A hash was followed while a load ran. It is newer reader intent than
		// any queued reveal, so the render (or a failed reload that keeps the
		// tree) seeks it instead.
		hashDuringLoad: boolean;
	}
>();

const load = async (
	root: ShadowRoot,
	slug: string,
	apiBase: string,
	host: HTMLElement,
): Promise<void> => {
	let st = loadState.get(root);
	if (!st) {
		st = {
			running: false,
			queued: false,
			sort: null,
			revealedHash: null,
			loadNext: null,
			soughtHash: null,
			hashDuringLoad: false,
		};
		loadState.set(root, st);
		// Wire the permalink reveal to same-document fragment navigations here
		// rather than in init(): a naive addEventListener at the reveal's own
		// call site (inside loadOnce, below) would leak one listener per reload
		// and fire the reveal N times, because loadOnce runs on every reload —
		// not just at mount. This `if (!st)` branch, by contrast, only runs
		// once per root's lifetime (the first load() call creates the state
		// entry; every later call, from a reply, a sort change, a reconnect,
		// finds it already there), so piggybacking here gets "exactly one
		// listener per mount" for free, with no second WeakSet just to
		// remember whether one was already bound.
		window.addEventListener("hashchange", () => onHashChange(root));
	}
	if (st.running) {
		st.queued = true;
		return;
	}
	st.running = true;
	try {
		await loadOnce(root, slug, apiBase, host, st.sort);
	} finally {
		st.running = false;
		if (st.queued) {
			st.queued = false;
			await load(root, slug, apiBase, host);
		}
	}
};

const setSort = (root: ShadowRoot, sort: SortKey): void => {
	const st = loadState.get(root);
	if (st) st.sort = sort;
};

// A per-root "focus and announce after the next render" request. `submit()`,
// a reply, an edit, a moderation delete and the reaction legacy-API fallback
// all trigger a reload, and `loadOnce` destroys the old tree
// (`root.replaceChildren()`) before any code written after `ctx.reload()`
// gets a chance to touch it — so what should happen once the *new* tree
// lands has to be stashed here instead, and consumed by loadOnce itself
// (see the arbitration at its tail, below `root.append(style, wrap)`).
//
// A WeakMap keyed on the request's own root, not queued as a list: only the
// most recent request matters, and this also has to survive the
// queued-reload race in `load()` above — if a second load() call arrives
// while one is running, `st.queued` fires a follow-up `load()` after the
// first finishes, and it is that follow-up's `loadOnce` (the one that
// actually renders last) which must be the one to consume the request, not
// whichever render happened to run first. A WeakMap already keyed by root
// does this for free: whichever loadOnce runs last reads-and-deletes
// whatever is there, with no separate flag needed to track who "owns" it.
type PendingReveal = {
	id: string | null;
	announce?: string;
	/** Selector inside the new tree to focus when there is no `id` to reveal. */
	focus?: string;
};
const pendingReveal = new WeakMap<ShadowRoot, PendingReveal>();

/**
 * Setter for `pendingReveal`. Called directly by `submit()` (it has `root`
 * in scope but no `ctx`); wrapped as `ctx.revealAfterReload` for the other
 * four reload sites, which have `ctx` but would otherwise need `root`
 * threaded through just for this.
 */
const revealAfterReload = (
	root: ShadowRoot,
	id: string | null,
	announce?: string,
	focus?: string,
): void => {
	// Built conditionally rather than `{ id, announce }`: exactOptionalPropertyTypes
	// treats an explicit `announce: undefined` as different from the key being
	// absent, and PendingReveal's `announce?` means the latter.
	pendingReveal.set(root, {
		id,
		...(announce !== undefined ? { announce } : {}),
		...(focus !== undefined ? { focus } : {}),
	});
};

/**
 * Move focus to a freshly posted comment so the post is announced and the
 * keyboard caret lands somewhere meaningful, instead of silently returning to
 * an emptied composer.
 *
 * Returns false when the comment is not in the rendered tree — under `sort=old`
 * on a paged thread it belongs on the last page and `load()` re-fetches the
 * first. That case is backlog #45 and is deliberately not solved here; the
 * caller falls back to the live region.
 *
 * The `tabindex="-1"` is left in place after focus moves away: it keeps the
 * article out of the sequential tab order permanently, costs nothing to leave,
 * and poses no risk to future interactions (focus or otherwise).
 */
const focusPostedComment = (root: ShadowRoot, id: string): boolean => {
	const node = root.getElementById(commentAnchorId(id));
	const article = node?.querySelector<HTMLElement>(".gr-comment");
	if (!article) return false;
	article.tabIndex = -1;
	article.focus();
	return true;
};

/**
 * Reveal a permalink target (#garrul-comment-<id>): scroll it into view and
 * then move focus to it. Browsers don't auto-scroll to — or focus — anchors
 * inside a shadow root, so both have to happen by hand. Called once the tree
 * is in the DOM (see loadOnce, below) and again on every `hashchange` (see
 * load(), above) — a same-document fragment navigation the browser cannot
 * reach into the shadow root to act on itself.
 *
 * Silent no-op when the hash isn't one of ours, or when it is but the
 * comment isn't in the rendered tree — a hash for another page must never
 * surface as an error. Callers that want an unloaded target fetched first use
 * `seekHashTarget`, which pages until the target renders and then calls this.
 *
 * Reveals a given hash at most once per root. Scrolling alone was harmless
 * on every reload, because the re-render was already resetting scroll
 * position; moving focus is not — a reader who followed a permalink, read on,
 * and then changed sort order or posted a reply must not be yanked back onto
 * a comment they already left. `loadState.revealedHash` tracks the last hash
 * that actually found its target; the browser itself only fires `hashchange`
 * for a hash that actually changed, so gating on "already revealed this one"
 * here matches what a reader can actually re-trigger. Returns whether it
 * revealed anything, so loadOnce's arbitration can fall through when it
 * didn't.
 */
const revealHashTarget = (root: ShadowRoot, again = false): boolean => {
	const id = commentIdFromHash(window.location.hash);
	if (!id) return false;
	const anchorId = commentAnchorId(id);
	const st = loadState.get(root);
	// `again`: the reader clicked the timestamp of the comment already in the
	// URL — a fresh request to see it, not a reload re-running the reveal.
	if (!again && st?.revealedHash === anchorId) return false;
	const target = findHashTarget(root, id);
	if (!target) return false;
	// A target inside an auto-collapsed branch is in the DOM but display:none,
	// so scroll and focus would do nothing. Open each branch that holds it.
	for (
		let a = target.parentElement?.closest<HTMLElement>(".gr-thread") ?? null;
		a;
		a = a.parentElement?.closest<HTMLElement>(".gr-thread") ?? null
	) {
		const mount = replyMounts.get(a);
		if (mount?.container.contains(target)) mount.reveal();
	}
	// The CSS half of the reduced-motion promise lives in styles.css; scroll
	// behavior is set here, so it has to be honored here too. `matchMedia` is
	// guarded because the widget also runs under the iframe route and in test
	// DOMs that don't implement it.
	const still = window.matchMedia?.(
		"(prefers-reduced-motion: reduce)",
	)?.matches;
	// The iframe shells hook this single scrollIntoView call to scroll the host page (garrul:scroll).
	target.scrollIntoView({
		block: "center",
		behavior: still ? "auto" : "smooth",
	});
	// Scrolling alone only serves a sighted mouse user; move the caret too so
	// keyboard and screen-reader users land on the comment (WCAG 2.4.3).
	focusPostedComment(root, id);
	// The link resolved: a "not available" left by an earlier miss is stale.
	const box = permalinkStatus(root);
	if (box?.textContent === s("w.permalink_missing")) clearStatus(box);
	// Outline it for 2 s so the eye finds it once the scroll stops.
	const article = target.querySelector<HTMLElement>(".gr-comment");
	if (article) {
		clearTimeout(targetTimers.get(article));
		article.classList.add("gr-target");
		targetTimers.set(
			article,
			setTimeout(() => article.classList.remove("gr-target"), 2000),
		);
	}
	// Record only on success: a hash pointing at a comment that hasn't
	// rendered yet (paged thread, or a reload still in flight) must not count
	// as revealed, so a reload that renders it can still catch it.
	if (st) st.revealedHash = anchorId;
	return true;
};

const targetTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

/**
 * The page-level status box: the composer's, or the one made below for a thread
 * without a composer (closed). Not a bare `.gr-error`: Load more's failure box
 * and inline row/form boxes share that class.
 */
const permalinkStatus = (root: ShadowRoot): HTMLElement | null =>
	root.querySelector<HTMLElement>(".gr-form > .gr-error, .gr-page-status");

/** Write to the page status box, making it on first use (filled a tick later so screen readers announce it). */
const writePageStatus = (
	root: ShadowRoot,
	message: string,
	kind: "error" | "notice" = "error",
): void => {
	// A failed anti-spam gate owns the composer's box with a sticky message that
	// explains the disabled Submit: page messages go to their own box then.
	const box = topComposerTurnstile?.gate.failed
		? root.querySelector<HTMLElement>(".gr-page-status")
		: permalinkStatus(root);
	if (box) {
		showStatus(box, message, kind);
		return;
	}
	const made = statusBox("gr-error is-inline gr-page-status");
	root.querySelector(".gr-root")?.prepend(made);
	setTimeout(() => showStatus(made, message, kind), 0);
};

/**
 * The thread node for comment `id`, or null. A target in a capped reply list
 * that rendered before the hash pointed at it sits behind "Show N more": open
 * that batch (its replies render with the current hash, so any capped list
 * nested inside opens too). Collapsed branches are opened by the caller.
 */
const findHashTarget = (root: ShadowRoot, id: string): HTMLElement | null => {
	const anchorId = commentAnchorId(id);
	if (!root.getElementById(anchorId)) {
		for (const b of root.querySelectorAll<HTMLElement>(".gr-showmore")) {
			if (listHolds(hiddenReplies.get(b) ?? [], id)) {
				b.click();
				break;
			}
		}
	}
	return root.getElementById(anchorId);
};

/**
 * Page forward (at most MAX_SEEK_PAGES) until the hash target is in the DOM,
 * then reveal it. A capped reply list is opened by findHashTarget and a
 * collapsed branch by revealHashTarget, so only top-level paging is needed
 * here. An unknown id
 * costs at most MAX_SEEK_PAGES requests, then says so in the status box.
 */
const seekHashTarget = async (root: ShadowRoot): Promise<void> => {
	const startId = commentIdFromHash(window.location.hash);
	if (!startId) return;
	// No tree yet (onHashChange defers while a load runs; this also covers a
	// first load that failed): nothing to search and no pager to search with,
	// so recording the hash as sought here would make the next render's own
	// seek return early and leave the target unrevealed.
	if (!mountCtx.has(root)) return;
	const anchorId = commentAnchorId(startId);
	const st = loadState.get(root);
	// Already revealed, or already sought and not found: a reload (reply, sort
	// change) must not page again for the same hash. A different hash differs
	// here, so a hashchange still seeks.
	if (st && (st.revealedHash === anchorId || st.soughtHash === anchorId)) return;
	const found = await seekComment(
		() => {
			// Re-read the hash on every call: a hashchange can land mid-seek, and
			// revealHashTarget acts on the current hash, so this must check the
			// same one. The new hashchange's own seek returns at once while a
			// fetch is in flight and relies on this loop to carry it.
			const id = commentIdFromHash(window.location.hash);
			if (!id) return true;
			if (!findHashTarget(root, id)) return false;
			revealHashTarget(root);
			return true;
		},
		() => loadState.get(root)?.loadNext?.() ?? null,
		MAX_SEEK_PAGES,
	);
	// Only while the hash is still this one: a reset (#top) that landed during
	// the await must not be undone by this late write.
	if (st && window.location.hash === `#${anchorId}`) st.soughtHash = anchorId;
	if (found) return;
	// The reader left the last revealed comment for one that is not here, so
	// coming back to it is a fresh visit (see hashAction's "none").
	if (st) st.revealedHash = null;
	// A macrotask, for the same live-region reason as loadOnce's announce;
	// skipped if the reader has already moved on to another hash.
	const missed = window.location.hash;
	setTimeout(() => {
		if (window.location.hash === missed)
			writePageStatus(root, s("w.permalink_missing"), "notice");
	}, 0);
};

/**
 * `hashchange`: act on a link the reader just followed. While a load runs,
 * leave the hash to that load's post-render arbitration — a seek now would
 * search a tree about to be torn down and could mark the hash sought unseen.
 */
const onHashChange = (root: ShadowRoot): void => {
	const st = loadState.get(root);
	if (!st) return;
	const act = hashAction(st.revealedHash, window.location.hash);
	if (act === "reset") {
		st.revealedHash = null;
		st.soughtHash = null;
		st.hashDuringLoad = false;
	} else if (act === "reveal") {
		if (st.running) st.hashDuringLoad = true;
		else void seekHashTarget(root);
	}
};

/** The order the rendered page is actually in; see `loadState`'s `sort`. */
const activeSortFor = (root: ShadowRoot): SortKey =>
	loadState.get(root)?.sort ?? "new";

/**
 * The mount's live render context, so the top-level `submit()` can build a
 * comment node without holding one.
 *
 * `submit()` is wired when the composer is constructed and has `root` but no
 * `ctx` — `buildForm` runs before `loadOnce` has built one. Keyed on the root
 * like `loadState` and `pendingReveal`, and overwritten by every render, so
 * what is read out always belongs to the tree currently on screen. A miss (a
 * submit racing the very first render) falls back to the reload path.
 */
const mountCtx = new WeakMap<ShadowRoot, WidgetCtx>();

/**
 * The insertion point directly after `thread` and after everything already
 * flattened out of it.
 *
 * `buildSubtree` emits a flattened subtree in DFS pre-order into the array its
 * nearest un-flattened ancestor sits in, so a comment's lifted descendants are
 * exactly the run of `[data-flat]` threads immediately following it. A new
 * reply to that comment joins the end of that run. `{ before: null }` means the
 * run reaches the end of the list, which `insertBefore` reads as "append".
 *
 * `null` — no insertion point — is the case where the run runs into a "Show N
 * more replies" button. Where it continues is then inside a batch that is not
 * rendered yet, and that button inserts its batch immediately before itself
 * when pressed, so anything placed here would end up above replies older than
 * it the moment the reader expands the list. The caller falls back to a reload
 * rather than guess, the same as for a parent that has been paged out.
 */
const afterFlattenedRun = (thread: Element): { before: Node | null } | null => {
	let last = thread;
	for (let sib = thread.nextElementSibling; sib; sib = sib.nextElementSibling) {
		const row = sib.querySelector(":scope > .gr-comment");
		if (!sib.classList.contains("gr-thread") || !row?.hasAttribute("data-flat")) {
			return sib.classList.contains("gr-showmore")
				? null
				: { before: last.nextSibling };
		}
		last = sib;
	}
	return { before: last.nextSibling };
};

/**
 * Put the comment the server just echoed straight into the rendered tree,
 * instead of re-fetching the thread to find it.
 *
 * Backlog #9 and #45 are one bug seen from two sides. Posting used to
 * `ctx.reload()`, which spent a second Worker request on the most expensive
 * path the widget has — and re-fetched *page one*, so under `sort=old` on a
 * thread past `comments_per_page` the reader's own comment came back on a page
 * nobody was looking at (issue #94). Rendering the 201's own payload answers
 * both: no request, and the node is placed relative to what is actually on
 * screen. It also keeps scroll position and every other open form, which a
 * `root.replaceChildren()` could not.
 *
 * Not optimistic, despite #9's title: whether a comment is held for moderation
 * is a server verdict (muted words, Akismet, Workers AI, first-comment hold),
 * so the thing rendered here is the server's answer, arriving one request
 * earlier rather than being guessed and rolled back.
 *
 * Returns false when the tree cannot take the node — no rendered list, a reply
 * whose parent has been paged out, or a flattened reply whose place on the tier
 * is hidden behind a "Show N more replies" button (see `afterFlattenedRun`).
 * All of them mean "fall back to the old post-then-reload path", exactly as
 * `readPostedEcho` returning `null` does: a comment in the wrong place is worse
 * than a second request.
 */
const insertPostedNode = (
	ctx: WidgetCtx,
	echo: PostedEcho,
	parent: TreeNode | null,
): boolean => {
	bumpMutation(ctx.root);
	const list = ctx.root.querySelector(".gr-list");
	if (!list) return false;

	// Announce and move focus, having established the comment is on screen. Two
	// callers because "already there" is a success with nothing to draw.
	const announcePosted = (): true => {
		focusPostedComment(ctx.root, echo.id);
		// No `setTimeout(0)` here, unlike loadOnce's arbitration. That delay exists
		// because `root.replaceChildren()` had just built a brand-new live region,
		// and a region has to be in the accessibility tree *before* its text
		// changes. This path never destroys the tree, so writePageStatus writes
		// synchronously to the mounted box (or preserves a sticky Turnstile error).
		writePageStatus(ctx.root, s("w.posted"), "notice");
		return true;
	};

	// A load that overlapped this POST can already have drawn the comment: the
	// server commits before it answers, so any reload or Load More that fetched
	// after the commit and landed before the 201 got back here includes it. The
	// duplicate check in `appendThreads` cannot see that — it compares a page
	// against the screen, and here it is the screen that is ahead. Inserting
	// anyway would leave one comment rendered twice under a single anchor id.
	if (ctx.root.getElementById(commentAnchorId(echo.id))) return announcePosted();

	const { node, slot } = synthesizePosted(echo, parent);

	// Resolve the destination before building anything, so a miss costs nothing.
	let container: Element;
	let before: Node | null = null;
	if (!slot) {
		container = list;
		// First comment on the thread: "no comments yet" is now false. The sort
		// selector stays absent until the next real load — it renders off
		// `data.threads.length`, and one comment has no order to choose between.
		// The subscribe bell is unaffected; it renders off the settings, not the
		// thread, so it is already on screen wherever it belongs.
		list.querySelector(".gr-empty")?.remove();
		if (topLevelPlacement(activeSortFor(ctx.root)) === "prepend") {
			before = prependAnchor(list);
		}
	} else if (!parent) {
		return false;
	} else {
		const parentThread = ctx.root.getElementById(commentAnchorId(parent.id));
		if (!parentThread) return false;
		if (slot.into === "replies") {
			// Plain append, even past a "Show N more replies" button. The hidden
			// replies are the *newer* ones — renderReplyList slices from the end of
			// an ascending list — so a comment posted seconds ago belongs after
			// them, and the button reveals its batch by inserting before itself,
			// which keeps the order right once it is pressed.
			container = replyMountFor(parentThread, parent, ctx).container;
		} else {
			// A reply to an already-flattened comment is lifted onto that comment's
			// own tier (see `replySlot`), not nested under it.
			const tier = parentThread.parentElement;
			if (!tier) return false;
			const spot = afterFlattenedRun(parentThread);
			if (!spot) return false;
			container = tier;
			before = spot.before;
		}
	}

	const threadEl = buildThread(node, ctx);
	// Marks it as the reader's own for this render. Under `old` and `top` its
	// position is provisional (see `topLevelPlacement`), and "here is what you
	// posted" is the one claim that stays true either way.
	threadEl.dataset.posted = "1";
	container.insertBefore(threadEl, before);

	// Every list this node now sits inside shows one comment more — and none of
	// them may be a collapsed list hiding a comment made two seconds ago.
	for (
		let a = threadEl.parentElement?.closest<HTMLElement>(".gr-thread") ?? null;
		a;
		a = a.parentElement?.closest<HTMLElement>(".gr-thread") ?? null
	) {
		const mount = replyMounts.get(a);
		if (!mount) continue;
		mount.countUp();
		mount.reveal();
	}

	return announcePosted();
};

// Closed-state notice copy, picked from the server's closed_reason enum so the
// reader sees *why* the thread is frozen rather than a generic line.
const closedNotice = (reason: ListResponse["closed_reason"]): string => {
	// The switch is logic and stays; each branch names its own key so a
	// translator sees four independent sentences rather than one to disambiguate.
	switch (reason) {
		case "post_closed":
			return s("w.closed.post");
		case "aged_out":
			return s("w.closed.aged");
		case "sunset":
			return s("w.closed.sunset");
		default:
			return s("w.closed.other");
	}
};

const loadOnce = async (
	root: ShadowRoot,
	slug: string,
	apiBase: string,
	host: HTMLElement,
	sort: SortKey | null,
) => {
	// A reload redraws every thread, which a delete snapshot taken before it
	// must not overwrite; and a mutation that lands while this fetch is out
	// makes what it fetched stale (checked before the tree is replaced).
	const startSeq = bumpMutation(root);
	// data-mode="reactions": the page engagement bar alone. Anything else is the
	// full thread, so a typo degrades to the default widget rather than to nothing.
	const reactionsOnly = host.dataset.mode === "reactions";
	// The instance's identity for draft keys — see WidgetCtx.apiOrigin.
	const apiOrigin = new URL(apiBase).origin;
	let siteKey: string | null = null;
	let turnstileAlways = false;
	// Only used when /api/v1/config never answers — the server always sends a
	// resolved value. Mirrors the server default (src/lib/settings.ts).
	let editWindowMinutes = 15;
	let providers: ReadonlyArray<OAuthProvider> = [];
	let brandingHidden = false;
	let commentsEnabled = true;
	let reactionsEnabled = true;
	let votingEnabled = true;
	let downvotesEnabled = true;
	let pageReactionsEnabled = false;
	let pageVotesEnabled = false;
	// Distinguishes "config loaded and both flags are off" from "config never
	// loaded" — the two default to the same false/false pair below, but only
	// the first one is a real "nothing to render" claim.
	let configLoaded = false;
	let reactionKinds = pickReactionKinds(undefined);
	let pageReactionKinds = reactionKinds;
	// True by default, and read below as `!== false`, so a server older than this
	// bundle — which sends no such field — keeps offering the notify checkbox it
	// has always offered. Only an explicit `false` hides the subscribe UI.
	let subscriptionsEnabled = true;
	// Defaults mirror the server (src/lib/settings.ts) so a failed/absent
	// config fetch degrades gracefully to the same behavior.
	let repliesPerThread = 3;
	let autoCollapseDepth = 3;
	let communityMinVotes = 5;
	let communityCollapseRatio = 0;
	// A reload that fails keeps the tree the reader is looking at and says so in
	// its existing status box; only a mount with nothing on screen is replaced.
	const loadFailed = (err: unknown): void => {
		if (mountCtx.has(root)) {
			// A reveal queued for the reload that just failed must not fire on the
			// next unrelated one.
			pendingReveal.delete(root);
			// The forms a post handed off to this reload stay on screen: give them back.
			const held = [...heldForms];
			heldForms.clear();
			for (const unlock of held) unlock();
			writePageStatus(root, loadErrorMessage(err, s));
			const st = loadState.get(root);
			if (st?.hashDuringLoad) {
				st.hashDuringLoad = false;
				void seekHashTarget(root);
			}
			return;
		}
		// renderError replaces the shadow tree, so the composer this handle
		// belongs to is about to vanish.
		destroyTopComposerTurnstile();
		renderError(root, err, () => void load(root, slug, apiBase, host));
	};
	// The mount request. `null` means this Worker cannot answer it, and every
	// branch below then does exactly what it did before the endpoint existed. A
	// throw means the edge answered and refused, where the fallback would only
	// spend five more requests to be refused five more times — so it renders the
	// error here, exactly as the legacy tree fetch does further down.
	let boot: BootstrapResponse | null;
	try {
		boot = await fetchBootstrap(
			apiBase,
			slug,
			reactionsOnly ? null : sort,
			langExplicit,
			langHint,
			reactionsOnly ? "engagement" : null,
		);
	} catch (err) {
		loadFailed(err);
		return;
	}
	try {
		// Bootstrap's `config` section is byte-identical to /api/v1/config's body
		// (pinned by tests/bootstrap.test.ts), which is what lets one block parse
		// either — including the defensive reads below, so a field missing from a
		// bootstrap payload degrades exactly as one missing from /config does.
		const cfg: ConfigResponse | null = boot
			? (boot.config ?? null)
			: await fetchConfig(apiBase, langExplicit, langHint);
		setFormTokenEnabled(formTokenWanted(cfg));
		if (cfg) {
			configLoaded = true;
			// Install the locale before anything renders below. The table is the
			// locale's own overrides, not a merged copy — makeS falls back to the
			// bundled English per key, so a partial translation renders English
			// exactly where it is incomplete and correct everywhere else.
			if (typeof cfg.locale === "string" && cfg.locale) {
				locale = cfg.locale;
				({ s, sAround } = makeS(
					(cfg.strings ?? {}) as StringTable,
					locale,
				));
				// An RTL locale on an LTR page still has to lay out RTL. The host
				// page's own direction already applied at mount (applyDirection);
				// this only ever tightens it, never flips a page back to LTR.
				if (cfg.rtl === true) host.dir = "rtl";
			}
			siteKey = cfg.turnstile_site_key ?? null;
			// First call per page wins; the highlighter loads only when the flag is on.
			setCodeHighlight(cfg.code_highlight_enabled === true ? (SCRIPT_ORIGIN ?? apiBase) : null);
			setImageUploads({
				base: SCRIPT_ORIGIN ?? apiBase,
				enabled: cfg.image_uploads_enabled === true,
				origin: typeof cfg.image_origin === "string" && cfg.image_origin ? cfg.image_origin : null,
				maxImages: cfg.max_images_per_comment ?? 4,
				maxBytes: cfg.max_image_bytes ?? 2 * 1024 * 1024,
				t: (key, vars) => s(key, vars),
			});
			// Absent on an older server, which is the same as off — that server
			// won't demand a token from a signed-in post either.
			turnstileAlways = cfg.turnstile_always === true;
			editWindowMinutes = cfg.edit_window_minutes ?? 15;
			// Guard the value rather than trusting it: a zero or negative ceiling
			// from a mis-deployed Worker would put every composer permanently in
			// the over-limit state.
			if (typeof cfg.max_body_chars === "number" && cfg.max_body_chars > 0)
				maxBodyChars = cfg.max_body_chars;
			staffLabel =
				typeof cfg.staff_badge_label === "string" && cfg.staff_badge_label
					? cfg.staff_badge_label
					: null;
			providers = (cfg.providers ?? []).filter(isKnownProvider);
			brandingHidden = cfg.branding_hidden === true;
			commentsEnabled = cfg.comments_enabled !== false;
			reactionsEnabled = cfg.reactions_enabled !== false;
			votingEnabled = cfg.voting_enabled !== false;
			downvotesEnabled = cfg.downvotes_enabled !== false;
			pageReactionsEnabled = cfg.page_reactions_enabled === true;
			pageVotesEnabled = cfg.page_votes_enabled === true;
			reactionKinds = pickReactionKinds(cfg.reaction_kinds);
			pageReactionKinds = pickReactionKinds(cfg.page_reaction_kinds);
			subscriptionsEnabled = cfg.subscriptions_enabled !== false;
			if (typeof cfg.replies_per_thread === "number")
				repliesPerThread = cfg.replies_per_thread;
			if (typeof cfg.auto_collapse_depth === "number")
				autoCollapseDepth = cfg.auto_collapse_depth;
			if (typeof cfg.community_min_votes === "number")
				communityMinVotes = cfg.community_min_votes;
			if (typeof cfg.community_collapse_ratio === "number")
				communityCollapseRatio = cfg.community_collapse_ratio;
		}
		// Stamp the language the widget actually ended up rendering in, not the
		// one it hoped for. Unconditional on purpose: a server that omits
		// `locale`, or a config fetch that came back empty, still renders the
		// bundled English — and a screen reader given no `lang` here falls back
		// to the host page's, which is exactly the case where the two disagree.
		host.lang = locale;
	} catch {
		// The config is optional; the widget still renders without Turnstile (the
		// server will reject anonymous POSTs in that case). Only the legacy branch
		// can throw here — a bootstrapped mount already has its config section in
		// hand, and fetchBootstrap's own throw was handled before this block.
		//
		// No config means the same answer formTokenWanted gives a null one: keep
		// the legacy request. Set it here too, because the throw skipped the
		// assignment above and a previous mount on this page may have disabled it.
		setFormTokenEnabled(true);
	}

	const reload = () => {
		void load(root, slug, apiBase, host);
	};
	const permalinkFor = (id: string): string =>
		commentHref(id, {
			dataUrl: host.dataset.url,
			locationHref: window.location.href,
			apiBase,
		});
	const makeCtx = (
		me: Me,
		acceptingComments: boolean,
		closedReason: WidgetCtx["closedReason"],
	): WidgetCtx => ({
		apiBase,
		apiOrigin,
		slug,
		host,
		root,
		me,
		editWindowMs: editWindowMinutes * 60_000,
		turnstileSiteKey: siteKey,
		turnstileAlways,
		commentsEnabled,
		acceptingComments,
		closedReason,
		reactionsEnabled,
		votingEnabled,
		downvotesEnabled,
		pageReactionsEnabled,
		pageVotesEnabled,
		reactionKinds,
		pageReactionKinds,
		subscriptionsEnabled,
		repliesPerThread,
		autoCollapseDepth,
		communityMinVotes,
		communityCollapseRatio,
		seed: {
			bootstrapped: boot != null,
			engagement: boot?.engagement,
			subscription: boot?.subscription,
		},
		reload,
		revealAfterReload: (id: string | null, announce?: string) =>
			revealAfterReload(root, id, announce),
		permalinkFor,
	});

	if (reactionsOnly) {
		root.replaceChildren();
		if (!pageReactionsEnabled && !pageVotesEnabled) {
			// Nothing to show and nothing to fetch. One line for the operator
			// wondering why the embed is empty; readers see nothing at all. Only
			// blame the config when it actually loaded and said so — both flags
			// also default to false when the config fetch itself failed, and
			// that is a different problem than an operator's deliberate setting.
			console.warn(
				configLoaded
					? '[garrul] data-mode="reactions": page reactions and page votes are both off (PAGE_REACTIONS_ENABLED / PAGE_VOTES_ENABLED) — nothing to render'
					: '[garrul] data-mode="reactions": config failed to load — nothing to render',
			);
			return;
		}
		// The bar never reads ctx.me (its `mine` state comes from
		// /page-engagement), so the legacy path skips /auth/me. The bar applies
		// the bootstrap seed, or GETs /page-engagement itself when
		// seed.bootstrapped is false — never /comments, never form-token.
		const me = boot ? ((boot.user ?? null) as Me) : null;
		const style = el("style");
		style.textContent = STYLE_CSS;
		const wrap = el("div", "gr-root");
		wrap.appendChild(buildPageEngagement(makeCtx(me, false, null)));
		root.append(style, wrap);
		return;
	}

	let me: Me;
	let data: ListResponse;
	if (boot) {
		// boot.ts hands these two through uncast on purpose — see BootstrapResponse.
		// The same casts the legacy branch below makes on its own two responses.
		me = (boot.user ?? null) as Me;
		data = boot.comments as ListResponse;
	} else {
		const [meResult, dataResult] = await Promise.all([
			fetchMe(apiBase),
			fetchPage(apiBase, slug, null, sort).catch((err: unknown) => err),
		]);
		if (dataResult instanceof Error) {
			loadFailed(dataResult);
			return;
		}
		me = meResult;
		data = dataResult as ListResponse;
	}
	uploadsSignedIn = me !== null;

	// The order this page is actually in, which is only the same as `sort` once
	// the reader has chosen one: until then `sort` is null and the server picked.
	// Pinned into the mount state so the next reload asks for it explicitly —
	// otherwise an operator changing `default_sort` mid-session would reorder the
	// thread under a reader who never touched the control. Load-more reads it for
	// the same reason, one step sharper: `next_cursor` is a keyset cursor into
	// *this* order and means something else in any other one.
	const activeSort: SortKey = data.sort ?? sort ?? "new";
	setSort(root, activeSort);

	// Per-post acceptance: the server resolves the global flag, per-post close,
	// and auto-close into one boolean + reason. Fall back to the global flag for
	// an older server that doesn't send these fields.
	const acceptingComments =
		typeof data.accepting_comments === "boolean"
			? data.accepting_comments
			: commentsEnabled;
	const closedReason = data.closed_reason ?? null;

	// Last point of no return before the old tree goes away. Deliberately not at
	// the top of loadOnce: the awaited fetches above take hundreds of ms, during
	// which the currently-displayed composer must keep working.
	//
	// Nor while a post is in flight: tearing down its composer abandons it
	// mid-send and rebuilds the box with the posted text restored as a draft.
	// What was fetched above predates that post, so once it settles fetch again,
	// unless a reload already queued behind this one will. The same holds for a
	// delete, post or edit that already landed in place while the fetch was out.
	if (inflight.size || mutationSeq.get(root) !== startSeq) {
		await Promise.allSettled(inflight);
		if (!loadState.get(root)?.queued)
			await loadOnce(root, slug, apiBase, host, activeSort);
		return;
	}
	heldForms.clear();
	destroyTopComposerTurnstile();
	disposeAllReplyForms();
	// The textareas are about to be detached: save what is pending, retire the
	// savers so a stale timer cannot re-save text from a dead field.
	disposeAllDrafts();

	root.replaceChildren();
	const style = el("style");
	style.textContent = STYLE_CSS;

	const wrap = el("div", "gr-root");
	const ctx = makeCtx(me, acceptingComments, closedReason);
	// Publish it for `submit()`, which is wired to a composer built before this
	// context existed. See `mountCtx`.
	mountCtx.set(root, ctx);
	// Article-level engagement bar sits at the very top, above the composer.
	if (pageReactionsEnabled || pageVotesEnabled) {
		wrap.appendChild(buildPageEngagement(ctx));
	}
	const list = el("div", "gr-list");
	if (data.threads.length === 0) {
		// Don't invite a comment the reader can't leave: when comments are
		// closed the closed-state notice below is the whole story.
		list.appendChild(
			el(
				"p",
				"gr-empty",
				s(acceptingComments ? "w.empty.open" : "w.empty.closed"),
			),
		);
	} else {
		appendThreads(list, data.threads, ctx);
	}
	let form: HTMLFormElement | null = null;
	let composer: HTMLTextAreaElement | null = null;
	if (acceptingComments) {
		const authReload = (): void => {
			revealAfterReload(root, null, undefined, ".gr-signed button, .gr-signin button, .gr-body-input");
			reload();
		};
		const authBlock = buildAuthBlock(me, apiBase, providers, authReload, authReload, (m) =>
			writePageStatus(root, m),
		);
		form = buildForm(
			apiBase,
			siteKey,
			me != null,
			subscriptionsEnabled,
			me?.email ?? null,
			turnstileAlways,
			isStaff(me),
		);
		composer = form.querySelector(".gr-body-input") as HTMLTextAreaElement | null;
		if (composer)
			attachDraft(composer, draftKey(apiOrigin, slug, null), legacyDraftKey(slug, null));
		const akey = authorKey(apiOrigin);
		if (host.dataset.remember === "off") {
			clearDraft(akey);
			clearDraft(guestKeysKey(apiOrigin));
		}
		const savedAuthor = readAuthor(authorStore(host), akey);
		const nameField = form.querySelector<HTMLInputElement>(".gr-name-input");
		const emailField = form.querySelector<HTMLInputElement>(".gr-email-input");
		prefill(nameField, savedAuthor.name);
		prefill(emailField, savedAuthor.email);
		if (nameField && (savedAuthor.name || savedAuthor.email)) {
			const forget = el("button", "gr-forget", s("w.forget_me"));
			forget.type = "button";
			forget.addEventListener("click", () => {
				clearDraft(akey);
				forgetGuestTokens(authorStore(host), apiOrigin);
				nameField.value = "";
				if (emailField) emailField.value = "";
				nameField.focus();
				forget.remove();
			});
			nameField.after(forget);
		}
		if (authBlock) wrap.appendChild(authBlock);
		wrap.append(form);
	} else {
		wrap.appendChild(el("p", "gr-empty", closedNotice(closedReason)));
		wrap.appendChild(statusBox("gr-error is-inline gr-page-status"));
	}

	// Thread toolbar: sort on the left, subscribe bell on the right. This row
	// used to exist only to hold the sort selector, hence the generalization
	// rather than a second row — the bell wants exactly this slot, immediately
	// above the list.
	// Chronological order needs no scores, so the selector is no longer gated on
	// voting — only on there being something to sort. A post with no comments
	// used to render "Sort by" over "No comments yet" wherever voting was on;
	// ungating without this check would have spread that to every install.
	const showSort = data.threads.length > 0;
	const bar = el("div", "gr-threadbar");
	const sortWrap = el("div", "gr-sort");
	if (showSort) {
		const label = el("label");
		const sel = el("select") as HTMLSelectElement;
		// Ids are scoped to this widget's shadow root, so a constant cannot
		// collide with anything on the host page.
		sel.id = "gr-sort-select";
		label.htmlFor = sel.id;
		const opts: ReadonlyArray<readonly [SortKey, string]> = [
			["new", s("w.sort.new")],
			["old", s("w.sort.old")],
			// Ranking needs scores. Kept when it is the order on screen even so:
			// voting can be switched off while a reader is sorted by it, and an
			// option that vanishes under the value it holds leaves the control
			// naming an order other than the one being displayed.
			...(votingEnabled || activeSort === "top"
				? ([["top", s("w.sort.top")]] as const)
				: []),
		];
		for (const [value, text] of opts) {
			const opt = el("option") as HTMLOptionElement;
			opt.value = value;
			opt.textContent = text;
			sel.appendChild(opt);
		}
		sel.value = activeSort;
		// The control sits inside the label, so the label text is split around it
		// rather than hard-coded as a "Sort by " prefix — languages that put the
		// control first (or wrap it) can say so in the string.
		const [beforeSel, afterSel] = sAround("w.sort_by", "control");
		label.append(beforeSel, sel, afterSel);
		sortWrap.appendChild(label);
		sel.addEventListener("change", () => {
			const picked = opts.find(([value]) => value === sel.value);
			if (!picked) return;
			setSort(root, picked[0]);
			revealAfterReload(root, null, undefined, ".gr-sort select");
			reload();
		});
	}
	sortWrap.appendChild(buildCollapseAll(list));
	bar.appendChild(sortWrap);
	if (subscriptionsEnabled) {
		// `me?.email`, not `me != null` — a session with no address (X/Twitter,
		// or an anonymous ghost) cannot drive the stateful bell. See the note on
		// buildSubscribeBell.
		bar.appendChild(
			buildSubscribeBell(apiBase, slug, me?.email ?? null, ctx.seed),
		);
	}
	wrap.appendChild(bar);

	wrap.appendChild(list);

	const loadSt = loadState.get(root);
	if (loadSt) loadSt.loadNext = null;
	if (data.next_cursor) {
		const more = el("button", "gr-loadmore", s("w.load_more"));
		more.type = "button";
		const moreStatus = lazyActionStatus(() => wrap, "w.load_more_failed");
		let cursor: string | null = data.next_cursor;
		let pageFetch: Promise<boolean> | null = null;
		const fetchNext = async (): Promise<boolean> => {
			if (!cursor) return false;
			// Read before disabling: a disabled button gives up focus.
			const hadFocus = root.activeElement === more;
			more.disabled = true;
			try {
				const page = await fetchPage(apiBase, slug, cursor, activeSort);
				appendThreads(list, page.threads, ctx);
				const firstNew = page.threads[0];
				// Only the reader's own Load more moves focus; a seek keeps its target.
				if (hadFocus && firstNew) focusPostedComment(root, firstNew.id);
				moreStatus.clear();
				cursor = page.next_cursor;
				if (cursor) {
					more.disabled = false;
				} else {
					more.remove();
					if (loadSt?.loadNext === loadNext) loadSt.loadNext = null;
				}
				return true;
			} catch (err) {
				more.disabled = false;
				moreStatus.fail(err, null);
				return false;
			}
		};
		// One fetch at a time, shared: a seek that starts while the reader's own
		// Load more is in flight awaits that page and then looks, instead of
		// reading the busy button as "no more pages" and giving up unseen.
		const loadNext = (): Promise<boolean> =>
			(pageFetch ??= fetchNext().finally(() => {
				pageFetch = null;
			}));
		more.addEventListener("click", () => void loadNext());
		if (loadSt) loadSt.loadNext = loadNext;
		wrap.appendChild(more);
	}

	if (!brandingHidden) {
		const attr = el("p", "gr-attribution");
		const link = document.createElement("a");
		link.href = "https://garrul.com";
		link.target = "_blank";
		link.rel = "noopener noreferrer";
		// The product name is never translated; only the sentence around it is.
		link.textContent = "Garrul";
		const [beforeLink, afterLink] = sAround("w.powered_by", "link");
		attr.append(beforeLink, link, afterLink);
		wrap.appendChild(attr);
	}

	// Wire up the region heading for assistive tech: a visually-hidden <h2> that
	// gives screen readers a landmark and a name for the entire comments section.
	const heading = el("h2", "gr-sr", s("w.region"));
	heading.id = "gr-region-heading";
	wrap.setAttribute("role", "region");
	wrap.setAttribute("aria-labelledby", heading.id);
	wrap.prepend(heading);

	root.append(style, wrap);

	// Arbitrate what takes focus now that the fresh tree is in the DOM. At
	// most one thing wins:
	//   1. a pending reveal request (the reader just posted, replied, edited,
	//      deleted, or reacted) — it's something they just did, so it beats
	//      restoring a hash target they may have long since read past;
	//   2. otherwise an unrevealed hash target (see revealHashTarget's own
	//      once-per-hash guard) — covers mount, and any reload while a
	//      permalink's hash is still set and hasn't been sought yet. This
	//      seeks: it pages forward (seekHashTarget) when the target is not on
	//      the first page;
	//   3. otherwise nothing; focus is left alone.
	// Read-then-delete rather than a plain read: this is also what makes the
	// mechanism correct under the queued-reload race in load() above. If a
	// second load() arrives while one is running, that reload is queued and
	// re-runs after this loadOnce returns — so whichever loadOnce call
	// happens to run *last* is the one whose render the reader actually
	// sees, and deleting the entry here means that last render is always the
	// one that consumes it, never a stale one an earlier, superseded render
	// already read.
	const hashFollowed = loadSt?.hashDuringLoad === true;
	if (loadSt) loadSt.hashDuringLoad = false;
	const pending = pendingReveal.get(root);
	pendingReveal.delete(root);
	if (pending) {
		// A hash followed during the load is newer than the reveal it queued
		// behind: it wins focus, but the announcement is still owed.
		let revealed =
			hashFollowed || (pending.id != null && focusPostedComment(root, pending.id));
		if (!revealed && pending.id == null && pending.focus) {
			const target = root.querySelector<HTMLElement>(pending.focus);
			target?.focus();
			revealed = !!target;
		}
		// Query from `root`, not `form`: buildForm always builds the composer,
		// but it is only appended into `wrap` when accepting comments (see
		// below), so a reload that closes the thread in the same round-trip as
		// the reader's action leaves `form` holding a `.gr-error` that was
		// never mounted. Querying the live tree instead gives that case a real
		// `null` — a write into a detached box, or a `.focus()` that silently
		// does nothing, is the exact bug this mechanism exists to close.
		const statusEl = permalinkStatus(root);
		if (!revealed && statusEl) {
			// Comment not in the rendered tree (paged thread, hard-deleted row,
			// or no id at all) — fall back to the status box so a keyboard user
			// still lands somewhere meaningful instead of <body>. Focus itself
			// doesn't wait on the live-region timing below (moving focus isn't
			// what triggers an aria-live announcement, filling in text is), so
			// there's nothing to gain by delaying it — and a delay here would
			// be a visible stall between the reader's action and the focus jump.
			statusEl.tabIndex = -1;
			statusEl.focus();
		}
		if (pending.announce) {
			const announce = pending.announce;
			// Deferred to a later task — see the statusBox docstring above: "a
			// live region has to already be in that tree when its text changes
			// for the change to be announced ... a region that appears and
			// fills in at the same moment is precisely the case screen readers
			// miss." `root.append(style, wrap)` above is what put *this* box in
			// the document — root.replaceChildren() killed the previous one —
			// so writing its text in this same synchronous task is that exact
			// case, just triggered by the region being brand new rather than
			// merely empty. A macrotask (not queueMicrotask, which can still
			// run before the browser has registered the new region) gives it
			// a full turn to do so before the text that must be announced lands.
			setTimeout(() => {
				// Re-query rather than close over `statusEl`: another reload
				// can land in the time this task waited to run, and writing
				// into whatever `statusEl` pointed at would be writing into a
				// node root.replaceChildren() may have already destroyed.
				writePageStatus(root, announce, "notice");
			}, 0);
		}
		if (hashFollowed) void seekHashTarget(root);
	} else {
		void seekHashTarget(root);
	}

	// Mint the form-timing token on the reader's first focus anywhere in the
	// composer. Deliberately its own listener, not a rider on the Turnstile
	// one below: that block exists only when a Turnstile slot does, and a
	// signed-in reader on an install without `turnstile_always` has none —
	// their token would be minted at submit, elapsed ≈ network latency, and
	// `evaluateSpam` would flag every one of their comments `form_ts.too_fast`.
	// The server still measures from this mint, so each reader keeps their own
	// start time (CLAUDE.md: never fold form-token into bootstrap). A draft
	// restored by attachDraft fires no focusin and the submit button is excluded,
	// so a pre-filled composer mints now instead of waiting for a focus.
	if (form) {
		if (composer?.value) prefetchFormToken(apiBase);
		const tokenSubmit = form.querySelector("button[type=submit]");
		// Every focus calls ensure(), which is a no-op while a token is cached:
		// that is what retries a failed mint.
		form.addEventListener("focusin", (e: Event) => {
			// Same submit-button exclusion as the Turnstile listener: a submit
			// with no prior focus mints at submit and is flagged — that is the
			// heuristic working, not something to paper over here.
			if (e.target === tokenSubmit) return;
			prefetchFormToken(apiBase);
		});
		const topForm = form;
		const tsBox = topForm.querySelector(".gr-turnstile") as HTMLElement | null;
		if (tsBox) {
			const submitBtn = topForm.querySelector(
				"button[type=submit]",
			) as HTMLButtonElement | null;
			let handle: TurnstileFrameHandle | null = null;

			const gate = createTurnstileGate({
				mount: () => {
					handle = mountTurnstileFrame(tsBox, apiBase, {
						onToken: (token) => gate.token(token),
						onExpired: () => gate.signal("expired"),
						onError: (code) => gate.signal("error", code),
						onReady: () => gate.signal("ready"),
						onInteractive: () => gate.signal("interactive"),
						onOnline: () => {
							// A permanent failure is a config verdict: no reload, no UI change.
							if (gate.failed && !gate.recover()) return false;
							gate.clear();
							tsBox.hidden = false;
							if (submitBtn && !busyKeys.has(draftKey(apiOrigin, slug, null)))
								submitBtn.disabled = false;
							const errEl = topForm.querySelector(".gr-error") as HTMLElement | null;
							// Only the failure text this gate wrote, not an unrelated message.
							if (errEl?.textContent === s("w.ts.failed")) clearStatus(errEl);
							return true;
						},
					});
				},
				onRetry: () => handle?.reset(),
				onFailed: () => {
					tsBox.hidden = true;
					if (submitBtn) submitBtn.disabled = true;
					const errEl = topForm.querySelector(".gr-error") as HTMLElement | null;
					if (errEl) {
						showStatus(errEl, s("w.ts.failed"));
					}
				},
			});

			const onFocusIn = (e: Event): void => {
				if (e.target === submitBtn) return;
				gate.arm();
			};
			topForm.addEventListener("focusin", onFocusIn);

			topComposerTurnstile = {
				form: topForm,
				gate,
				reset: (force) => handle?.reset(force),
				destroy: () => {
					topForm.removeEventListener("focusin", onFocusIn);
					gate.dispose();
					handle?.destroy();
				},
			};
		}

		const key = draftKey(apiOrigin, slug, null);
		topForm.addEventListener("submit", (e) => {
			e.preventDefault();
			postOnce(topForm, key, (handOff) =>
				submit(topForm, root, slug, apiBase, apiOrigin, host, handOff),
			);
		});
		// No cancel handler: the top-level composer is the page's resting state, so
		// Escape has nothing to back out to. Cmd/Ctrl+Enter still posts.
		bindComposerKeys(topForm, key);
	}
};

const submit = async (
	form: HTMLFormElement,
	root: ShadowRoot,
	slug: string,
	apiBase: string,
	apiOrigin: string,
	host: HTMLElement,
	handOff: (restore?: () => void) => void,
) => {
	// Two things write to this box: submit failures, and Turnstile. Precedence:
	// the "anti-spam check failed to load" message wins and is sticky. It means
	// the composer cannot produce a valid post at all, so nothing may overwrite
	// it and nothing may re-enable the button — otherwise the visitor is invited
	// to retry something guaranteed to fail. Every write below is therefore
	// gated on the failure not having happened.
	const errEl = form.querySelector(".gr-error") as HTMLElement | null;
	const topBodyEl = form.querySelector(".gr-body-input") as HTMLTextAreaElement | null;
	if (topBodyEl) resetToWrite.get(topBodyEl)?.();
	const ts = turnstileFor(form);
	if (errEl && !ts?.gate.failed) clearStatus(errEl);
	const submitBtn = form.querySelector("button[type=submit]") as HTMLButtonElement | null;
	if (submitBtn) submitBtn.disabled = true;

	const notice = (message: string): void => {
		if (ts?.gate.failed) return;
		if (errEl) showStatus(errEl, message, "notice");
		// Recoverable, unlike `onFailed` — the visitor can solve the challenge
		// or retry, so give them the button back.
		if (submitBtn) submitBtn.disabled = false;
	};

	// Wait for a token before reading anything else. The mount is deferred to
	// first composer focus, and a draft restored by attachDraft dispatches no
	// events, so a returning visitor can submit a pre-filled composer having
	// focused nothing at all — the hidden input wouldn't even exist yet.
	let waitedToken = "";
	if (ts) {
		const token = await waitForTurnstile(ts.gate, submitBtn, notice);
		if (token === null) return;
		waitedToken = token;
	}

	// Read the fields *after* the wait. The body is read-only by now (postOnce),
	// but the name field is not, and a pre-wait snapshot would post a stale one.
	const nameInput = form.querySelector(".gr-name-input") as HTMLInputElement | null;
	const name = nameInput?.value ?? "";
	const body = (form.querySelector(".gr-body-input") as HTMLTextAreaElement).value;
	const honeypot = (form.querySelector(".gr-honeypot") as HTMLInputElement).value;

	try {
		const formTs = await getFormToken(apiBase);
		// Read the token at the last possible moment — after the form-token
		// await — and prefer the live input over what the gate resolved with, in
		// case Turnstile refreshed in between. Never post an empty or stale one:
		// the API's presence check returns before the rate limiter, but a token
		// that fails siteverify burns the caller's write budget and their retry
		// can eat a 429 (see api.comments.ts).
		const tokenInput = form.querySelector(
			'input[name="cf-turnstile-response"]',
		) as HTMLInputElement | null;
		const turnstileToken = tokenInput?.value || waitedToken || "";
		if (ts && !turnstileToken) {
			notice(s("w.ts.interactive"));
			return;
		}
		const res = await apiJson(apiBase, "/api/v1/comments", {
			slug,
			name,
			body,
			turnstile_token: turnstileToken,
			website: honeypot,
			form_ts: formTs,
			...asStaffField(form),
			...postMetaFromDataset(host.dataset),
		});
		const json = (await res.json().catch(() => null)) as {
			error?: string;
			code?: string;
			comment?: { id?: string; status?: string; created_at?: number };
			edit_token?: string;
		} | null;
		if (!res.ok) {
			// A Turnstile error can arrive while this request is in flight.
			if (ts?.gate.failed) return;
			if (sessionLost(res, json, mountCtx.get(root)?.me != null)) {
				handOff();
				revealAfterReload(root, null, s("w.session_expired"));
				await load(root, slug, apiBase, host);
				return;
			}
			if (errEl) showStatus(errEl, actionErrorMessage(null, json, s));
			if (submitBtn) submitBtn.disabled = false;
			// The token is single-use once siteverify has seen it, so re-challenge
			// and make the next wait actually wait rather than replay it.
			ts?.reset();
			ts?.gate.clear();
			return;
		}

		// Comment landed — drop the saved composer draft so the reload starts
		// from a clean field.
		const draftTa = form.querySelector(".gr-body-input") as HTMLTextAreaElement | null;
		if (draftTa) draftOf.get(draftTa)?.dropIf(draftTa.value);

		// Fire-and-forget subscription — failure here doesn't roll back
		// the comment. The widget already has both inputs handy.
		const notifyCb = form.querySelector(".gr-notify-cb") as HTMLInputElement | null;
		const emailInput = form.querySelector(".gr-email-input") as HTMLInputElement | null;
		if (notifyCb?.checked) {
			// Field presence encodes "the session carries no address" (see
			// buildForm), much as the Turnstile slot encodes its own gate. No field
			// means the server has an address to fall back to, so omitting it is
			// safe. Guarding on a non-empty `email` alone made the checkbox a
			// silent no-op for every signed-in reader.
			const email = emailInput?.value.trim() ?? "";
			if (email || !emailInput) {
				// The composer may have been rebuilt (sort reload, reload fallback)
				// before this settles; then errEl is detached and the page's own
				// status box is the one the reader can see.
				const say = (m: string): void => {
					if (ts?.gate.failed) return;
					if (errEl?.isConnected) showStatus(errEl, m, "notice");
					else writePageStatus(root, m, "notice");
				};
				void (async () => {
					try {
						const r = await apiJson(
							apiBase,
							"/api/v1/subscribe",
							email ? { post_slug: slug, email } : { post_slug: slug },
						);
						// Never `error` here: it can be a machine code ("invalid_email").
						if (!r.ok) {
							say(r.status === 429 ? s("w.subscribe.ratelimit") : s("w.subscribe.failed"));
							return;
						}
						const j = (await r.json().catch(() => null)) as { message?: string } | null;
						say(j?.message ?? s("w.subscribe.done"));
						// No email field = managed reader: let the bell re-read its state.
						if (!emailInput) {
							const bell = root.querySelector(".gr-subscribe") as HTMLElement | null;
							await (bell && bellRefresh.get(bell))?.();
						}
					} catch {
						say(s("w.subscribe.failed"));
					}
				})();
			}
		}
		// The address is remembered only when the reader used it for notify.
		rememberAuthor(authorStore(host), authorKey(apiOrigin), {
			name,
			email: notifyCb?.checked ? (emailInput?.value ?? "") : "",
		});

		// The 201 carries the whole comment, so render it instead of spending a
		// second request reading it back — and instead of re-fetching page one,
		// where under `sort=old` the reader's own comment isn't (issue #94). See
		// insertPostedNode. Pending comments take this path too: `status` comes
		// from the echo, so the "Pending approval" badge is the server's verdict
		// either way, and a persistent badge stays the confirmation rather than a
		// transient notice.
		const posted = readPostedEcho(json?.comment);
		const ctx = mountCtx.get(root);
		if (ctx) keepGuestToken(ctx, json);
		// What the post consumed: the text, the disabled button, and the Turnstile
		// token — single-use once siteverify has seen it, so a composer holding a
		// spent one can only produce a rejected post.
		const consumed = (): void => {
			const bodyInput = form.querySelector(".gr-body-input") as HTMLTextAreaElement | null;
			if (bodyInput) {
				resetToWrite.get(bodyInput)?.();
				bodyInput.value = "";
				// Re-fires what buildWritePreview listens for: shrinks the box back
				// to its resting height and clears the character counter.
				bodyInput.dispatchEvent(new Event("input"));
				// That input scheduled a save of "". A key another tab wrote since is
				// not ours to remove, so cancel it (dropIf keeps a foreign value).
				draftOf.get(bodyInput)?.dropIf("");
			}
			if (submitBtn) submitBtn.disabled = false;
			ts?.reset();
			ts?.gate.clear();
		};
		if (posted && ctx && insertPostedNode(ctx, posted, null)) {
			// The reload used to hand the composer back by rebuilding it. What is
			// left to undo is what the post consumed.
			consumed();
			return;
		}

		// Echo unusable, or no render context yet (a submit racing the very first
		// load). Request the focus-and-announce for once the new tree lands,
		// *before* awaiting the reload: `load()` can return immediately and queue this
		// reload behind one already in flight (see load(), above), so by the
		// time `await` resolves here the tree it resolved against may already
		// be stale. Stashing the request now, keyed on `root`, means whichever
		// loadOnce call actually renders last — this one, or the queued
		// follow-up — is the one that consumes it; see the arbitration at the
		// tail of loadOnce.
		handOff(consumed);
		revealAfterReload(root, json?.comment?.id ?? null, s("w.posted"));
		await load(root, slug, apiBase, host);
	} catch (err) {
		// Same race, and the one that actually bit: a Turnstile error landing
		// mid-submit had its message replaced by the raw exception text here, and the
		// composer was handed back to the visitor with a dead anti-spam widget.
		if (ts?.gate.failed) return;
		if (errEl) showStatus(errEl, actionErrorMessage(err, null, s));
		if (submitBtn) submitBtn.disabled = false;
		ts?.reset(err instanceof TypeError);
		ts?.gate.clear();
	}
};

// pagehide also fires on entering the bfcache; flush retires nothing, so the
// restored page keeps saving.
window.addEventListener("pagehide", flushAllDrafts);
// Same for reports still in their Undo window: a deliberate Report is sent, not lost.
window.addEventListener("pagehide", fireAllPending);

// Runs now, at script-execution time — that is the whole point of it.
reserveSpace();

if (document.readyState === "loading") {
	document.addEventListener("DOMContentLoaded", init);
} else {
	init();
}
