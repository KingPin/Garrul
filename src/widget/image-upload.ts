/**
 * Composer image attach and paste. Loads the compression bundle on first use
 * (the code-highlight.ts script-tag pattern) and inserts `![image](url)` at the
 * caret. Imports nothing from embed.ts, and nothing from image-prep.ts or
 * upload-entry.ts: those belong to the lazy bundle. The global
 * `window.__garrulImagePrep` is declared in upload-entry.ts.
 */
import type { Translate, WidgetKey } from "./strings";

declare const __GARRUL_UP_HASH__: string;

type Cfg = {
	base: string;
	enabled: boolean;
	origin: string | null;
	maxImages: number;
	maxBytes: number;
	/** Reads the translator at call time; the locale is installed after boot. */
	t: Translate;
};
type Prep = NonNullable<Window["__garrulImagePrep"]>;

const ACCEPT = "image/jpeg,image/png,image/webp,image/gif";
const MAX_EDGE = 1600;
const LOAD_TIMEOUT_MS = 20000;

let cfg: Cfg | null = null;
let loading: Promise<Prep | null> | null = null;

/** First call per page wins; an open tab keeps the state it mounted with. */
export const setImageUploads = (c: Cfg): void => {
	cfg ??= c;
};

/** True when composers should get the attach button and paste handling. */
export const imageUploadsOn = (): boolean => !!cfg?.enabled && !!cfg.origin;

/** Insert only, never replace. A position past the end clamps to the end. */
export const insertAt = (value: string, pos: number, text: string): string => {
	const p = Math.max(0, Math.min(pos, value.length));
	return value.slice(0, p) + text + value.slice(p);
};

/**
 * Where the image goes: the caret captured at pick time while the text is
 * unchanged since, else wherever the caret is now.
 */
export const insertPos = (
	captured: { value: string; pos: number },
	ta: { value: string; selectionStart: number },
): number => (ta.value === captured.value ? captured.pos : ta.selectionStart);

/**
 * The pasted image to upload, or undefined to let the paste proceed. Office
 * apps put text and a rendered image on the clipboard together; the text wins.
 */
export const pastedImage = (files: Iterable<File>, text: string): File | undefined =>
	text ? undefined : [...files].find((x) => x.type.startsWith("image/"));

/** Images already in the text: references into the operator's image origin. */
export const countImages = (value: string, origin: string): number =>
	value.split(`${origin}/i/`).length - 1;

/** Message key for a non-201 upload response. */
export const statusMessage = (code: number): WidgetKey =>
	code === 413
		? "upload.too_large"
		: code === 415
			? "upload.bad_type"
			: code === 429
				? "upload.rate_limited"
				: "upload.failed";

const load = (): Promise<Prep | null> => {
	// One attempt per page, kept even when it resolves null.
	loading ??= new Promise((resolve) => {
		const s = document.createElement("script");
		s.async = true;
		s.src = `${cfg?.base}/embed-upload.js?h=${__GARRUL_UP_HASH__}`;
		const timer = setTimeout(() => resolve(null), LOAD_TIMEOUT_MS);
		s.onload = () => {
			clearTimeout(timer);
			resolve(window.__garrulImagePrep ?? null);
		};
		s.onerror = () => {
			clearTimeout(timer);
			resolve(null);
		};
		document.head.appendChild(s);
	});
	return loading;
};

export const attachImageControls = (
	ta: HTMLTextAreaElement,
	toolbar: HTMLElement,
	post: (blob: Blob) => Promise<{ status: number; url?: string | undefined }>,
	onStatus: (msg: string | null) => void,
	track: (p: Promise<unknown>) => void,
): { busy(): boolean } => {
	const c = cfg as Cfg;
	let busy = false;
	const say = (key: WidgetKey): void => {
		const max = key === "upload.too_many" ? c.maxImages : Math.round((c.maxBytes / 1048576) * 10) / 10;
		onStatus(c.t(key, { max }));
	};

	const input = document.createElement("input");
	input.type = "file";
	input.accept = ACCEPT;
	input.hidden = true;
	const btn = document.createElement("button");
	btn.type = "button";
	btn.className = "gr-toolbar-btn";
	btn.textContent = "🖼";
	btn.title = c.t("upload.attach");
	btn.setAttribute("aria-label", btn.title);
	btn.addEventListener("click", () => {
		if (!busy && !ta.readOnly && !ta.disabled) input.click();
	});
	toolbar.append(btn, input);

	const run = async (file: File, captured: { value: string; pos: number }): Promise<void> => {
		const prep = await load();
		if (!prep) return say("upload.failed");
		const blob = await prep(file, { maxEdge: MAX_EDGE, maxBytes: c.maxBytes });
		if (typeof blob === "string")
			return say(
				blob === "too_large" ? "upload.too_large" : blob === "bad_type" ? "upload.bad_type" : "upload.failed",
			);
		const res = await post(blob);
		// A cancelled reply or a closed edit window: nothing to tell, the orphan is swept.
		if (!ta.isConnected || ta.readOnly) return onStatus(null);
		if (res.status !== 201 || !res.url) return say(statusMessage(res.status));
		const text = `![image](${res.url})`;
		const pos = insertPos(captured, ta);
		ta.value = insertAt(ta.value, pos, text);
		ta.selectionStart = ta.selectionEnd = pos + text.length;
		onStatus(null);
		ta.dispatchEvent(new Event("input", { bubbles: true }));
	};

	const start = (file: File): void => {
		// disabled: the editor is still loading the comment's source, which
		// would overwrite the inserted image markdown when it lands.
		if (busy || ta.readOnly || ta.disabled) return;
		if (c.origin && countImages(ta.value, c.origin) >= c.maxImages) {
			say("upload.too_many");
			return;
		}
		busy = true;
		onStatus(c.t("upload.uploading"));
		const p = run(file, { value: ta.value, pos: ta.selectionStart }).catch(() => say("upload.failed"));
		track(p);
		void p.finally(() => {
			busy = false;
		});
	};

	input.addEventListener("change", () => {
		const f = input.files?.[0];
		input.value = "";
		if (f) start(f);
	});
	ta.addEventListener("paste", (e) => {
		const f = pastedImage(e.clipboardData?.files ?? [], e.clipboardData?.getData("text/plain") ?? "");
		if (!f) return;
		e.preventDefault();
		start(f);
	});
	return { busy: () => busy };
};
