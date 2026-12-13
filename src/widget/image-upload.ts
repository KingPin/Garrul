/**
 * Lightweight composer image attach & paste stub bundled into `embed.js`.
 *
 * Loads `embed-upload.js` on first use and delegates validation, compression,
 * and upload insertion to `window.__garrulImageUpload` (`upload-core.ts` /
 * `upload-entry.ts`) so none of the heavy image helpers sit in `embed.js`.
 */
import type { UploadCfg } from "./upload-core";

declare const __GARRUL_UP_HASH__: string;

type UploadFn = NonNullable<Window["__garrulImageUpload"]>;

const ACCEPT = "image/jpeg,image/png,image/webp,image/gif";
const LOAD_TIMEOUT_MS = 20000;

let cfg: UploadCfg | null = null;
let loading: Promise<UploadFn | null> | null = null;

/** First call per page wins; an open tab keeps the state it mounted with. */
export const setImageUploads = (c: UploadCfg): void => {
	cfg ??= c;
};

/** True when composers should get the attach button and paste handling. */
export const imageUploadsOn = (): boolean => !!cfg?.enabled && !!cfg.origin;

/**
 * The pasted image to upload, or undefined to let the paste proceed. Office
 * apps put text and a rendered image on the clipboard together; the text wins.
 */
export const pastedImage = (files: Iterable<File>, text: string): File | undefined =>
	text ? undefined : [...files].find((x) => x.type.startsWith("image/"));

const load = (): Promise<UploadFn | null> => {
	if (window.__garrulImageUpload) return Promise.resolve(window.__garrulImageUpload);
	loading ??= new Promise((resolve) => {
		const s = document.createElement("script");
		s.async = true;
		s.src = `${cfg?.base}/embed-upload.js?h=${__GARRUL_UP_HASH__}`;
		const finish = (fn: UploadFn | null): void => {
			clearTimeout(timer);
			if (!fn) loading = null;
			resolve(fn);
		};
		const timer = setTimeout(
			() => finish(window.__garrulImageUpload ?? null),
			LOAD_TIMEOUT_MS,
		);
		s.onload = () => finish(window.__garrulImageUpload ?? null);
		s.onerror = () => finish(null);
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
	const c = cfg as UploadCfg;
	let busy = false;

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

	const start = (file: File): void => {
		// disabled: the editor is still loading the comment's source, which
		// would overwrite the inserted image markdown when it lands.
		if (busy || ta.readOnly || ta.disabled) return;
		busy = true;
		onStatus(c.t("upload.uploading"));
		const captured = { value: ta.value, pos: ta.selectionStart };
		const p = load()
			.then((fn) =>
				fn
					? fn(file, captured, ta, c, post, onStatus)
					: onStatus(c.t("upload.failed")),
			)
			.catch(() => onStatus(c.t("upload.failed")));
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
		const f = pastedImage(
			e.clipboardData?.files ?? [],
			e.clipboardData?.getData("text/plain") ?? "",
		);
		if (!f) return;
		e.preventDefault();
		start(f);
	});
	return { busy: () => busy };
};
