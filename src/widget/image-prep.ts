/**
 * Pure helpers for the lazily loaded upload bundle (embed-upload.js): turn a
 * picked or pasted file into an upload-ready Blob. Re-encoding through a canvas
 * drops all metadata (EXIF, GPS) and bakes in the orientation.
 */

export type PrepResult = Blob | "too_large" | "bad_type" | "failed";

export function fitWithin(w: number, h: number, max: number): { w: number; h: number } {
	const long = Math.max(w, h);
	if (long <= max) return { w, h };
	const k = max / long;
	return { w: Math.max(1, Math.round(w * k)), h: Math.max(1, Math.round(h * k)) };
}

export function pickKind(type: string): "gif" | "still" | null {
	if (type === "image/gif") return "gif";
	if (type === "image/jpeg" || type === "image/png" || type === "image/webp") return "still";
	return null;
}

type Surface = OffscreenCanvas | HTMLCanvasElement;

function makeCanvas(w: number, h: number): Surface {
	if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(w, h);
	const c = document.createElement("canvas");
	c.width = w;
	c.height = h;
	return c;
}

function encode(c: Surface, type: string, quality: number): Promise<Blob | null> {
	if ("convertToBlob" in c) return c.convertToBlob({ type, quality }).catch(() => null);
	return new Promise((res) => c.toBlob(res, type, quality));
}

const QUALITIES = [0.85, 0.7, 0.5] as const;

export async function prepareImage(
	file: File,
	opts: { maxEdge: number; maxBytes: number },
): Promise<PrepResult> {
	const kind = pickKind(file.type);
	if (!kind) return "bad_type";
	if (kind === "gif") return file.size <= opts.maxBytes ? file : "too_large";
	try {
		// createImageBitmap applies EXIF orientation.
		const bmp = await createImageBitmap(file);
		let c: Surface;
		let ctx: CanvasRenderingContext2D | null;
		let w: number;
		let h: number;
		try {
			({ w, h } = fitWithin(bmp.width, bmp.height, opts.maxEdge));
			c = makeCanvas(w, h);
			ctx = c.getContext("2d") as CanvasRenderingContext2D | null;
			if (!ctx) return "failed";
			ctx.drawImage(bmp, 0, 0, w, h);
		} finally {
			bmp.close?.();
		}

		let out = await encode(c, "image/webp", QUALITIES[0]);
		if (out && out.type === "image/webp") {
			if (out.size <= opts.maxBytes) return out;
			for (const q of QUALITIES.slice(1)) {
				out = await encode(c, "image/webp", q);
				if (!out) return "failed";
				if (out.size <= opts.maxBytes) return out;
			}
			return "too_large";
		}

		// No WebP encoder: JPEG has no alpha, so paint white behind once, then step down quality.
		ctx.globalCompositeOperation = "destination-over";
		ctx.fillStyle = "#fff";
		ctx.fillRect(0, 0, w, h);
		for (const q of QUALITIES) {
			out = await encode(c, "image/jpeg", q);
			if (!out) return "failed";
			if (out.size <= opts.maxBytes) return out;
		}
		return "too_large";
	} catch {
		return "failed";
	}
}
