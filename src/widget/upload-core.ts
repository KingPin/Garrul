/**
 * Heavy image-compression & upload execution helpers bundled into `embed-upload.js`.
 *
 * Imported only by `upload-entry.ts` (and unit tests) so `embed.js` ships only
 * the lightweight attach-button / paste stub in `image-upload.ts` (#17a).
 */
import { prepareImage } from "./image-prep";
import type { Translate, WidgetKey } from "./strings";

export type UploadCfg = {
	base: string;
	enabled: boolean;
	origin: string | null;
	maxImages: number;
	maxBytes: number;
	/** Reads the translator at call time; the locale is installed after boot. */
	t: Translate;
};

export const MAX_EDGE = 1600;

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

export const runImageUpload = async (
	file: File,
	captured: { value: string; pos: number },
	ta: HTMLTextAreaElement,
	c: UploadCfg,
	post: (blob: Blob) => Promise<{ status: number; url?: string | undefined }>,
	onStatus: (msg: string | null) => void,
): Promise<void> => {
	const say = (key: WidgetKey): void => {
		const max =
			key === "upload.too_many"
				? c.maxImages
				: Math.round((c.maxBytes / 1048576) * 10) / 10;
		onStatus(c.t(key, { max }));
	};

	if (c.origin && countImages(ta.value, c.origin) >= c.maxImages) {
		say("upload.too_many");
		return;
	}

	const blob = await prepareImage(file, {
		maxEdge: MAX_EDGE,
		maxBytes: c.maxBytes,
	});
	if (typeof blob === "string") {
		say(
			blob === "too_large"
				? "upload.too_large"
				: blob === "bad_type"
					? "upload.bad_type"
					: "upload.failed",
		);
		return;
	}

	const res = await post(blob);
	// A cancelled reply or a closed edit window: nothing to tell, the orphan is swept.
	if (!ta.isConnected || ta.readOnly) return onStatus(null);
	if (res.status !== 201 || !res.url) return say(statusMessage(res.status));

	const text = `![image](${res.url})`;
	const pos = insertPos(captured, ta);
	ta.value = insertAt(ta.value, pos, text);
	ta.selectionStart = ta.selectionEnd = pos + text.length;
	ta.focus();
	onStatus(null);
	ta.dispatchEvent(new Event("input", { bubbles: true }));
};
