/**
 * Shared helpers for comment image uploads: magic-byte sniffing, key minting,
 * the configured public origin, and URL to key parsing. Pure, no I/O.
 */

export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
export const MAX_IMAGES_PER_COMMENT = 4;
export const MAX_PENDING_UPLOADS_PER_USER = 20;
export const IMAGE_CACHE_CONTROL = "public, max-age=900";
export const ORPHAN_TTL_MS = 86_400_000;
// Must stay below ORPHAN_TTL_MS so the sweep never selects an attachable row.
export const ATTACH_WINDOW_MS = 82_800_000;
export const SWEEP_BATCH = 100;
export const IMAGE_KEY_RE = /^i\/[A-Za-z0-9_-]{22}\.(jpg|png|webp|gif)$/;

export type ImageExt = "jpg" | "png" | "webp" | "gif";
export type ImageType = "image/jpeg" | "image/png" | "image/webp" | "image/gif";

const startsWith = (bytes: Uint8Array, sig: number[], at = 0): boolean =>
	bytes.length >= at + sig.length && sig.every((b, i) => bytes[at + i] === b);

export const sniffImage = (
	bytes: Uint8Array,
): { type: ImageType; ext: ImageExt } | null => {
	if (startsWith(bytes, [0xff, 0xd8, 0xff])) return { type: "image/jpeg", ext: "jpg" };
	if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
		return { type: "image/png", ext: "png" };
	}
	if (
		startsWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
		startsWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
	) {
		return { type: "image/gif", ext: "gif" };
	}
	// RIFF container with a WEBP form type at offset 8.
	if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) {
		return { type: "image/webp", ext: "webp" };
	}
	return null;
};

export const newImageKey = (ext: ImageExt): string => {
	const raw = crypto.getRandomValues(new Uint8Array(16));
	let bin = "";
	for (const b of raw) bin += String.fromCharCode(b);
	const b64url = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
	return `i/${b64url}.${ext}`;
};

export const imageOriginFor = (env: {
	IMAGES?: unknown;
	IMAGE_PUBLIC_URL?: string;
}): string | undefined => {
	if (!env.IMAGES || !env.IMAGE_PUBLIC_URL) return undefined;
	let url: URL;
	try {
		url = new URL(env.IMAGE_PUBLIC_URL);
	} catch {
		return undefined;
	}
	const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
	if (url.protocol === "https:" || (url.protocol === "http:" && local)) return url.origin;
	return undefined;
};

export const imageKeyFromUrl = (raw: string, origin: string): string | null => {
	// The URL parser normalizes dot segments and percent escapes, so refuse them in the raw input.
	if (raw.includes("..") || raw.includes("%") || raw.includes("?") || raw.includes("#")) return null;
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return null;
	}
	if (url.origin !== origin) return null;
	if (url.username || url.password) return null;
	const key = url.pathname.slice(1);
	return IMAGE_KEY_RE.test(key) ? key : null;
};
