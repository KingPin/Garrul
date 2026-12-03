import { describe, expect, it } from "vitest";
import {
	IMAGE_KEY_RE,
	imageKeyFromUrl,
	imageOriginFor,
	newImageKey,
	sniffImage,
} from "../src/lib/uploads";

const bytes = (...b: number[]) => new Uint8Array(b);
const ascii = (s: string) => new TextEncoder().encode(s);

describe("sniffImage", () => {
	it("identifies JPEG, PNG, GIF and WebP by magic bytes", () => {
		expect(sniffImage(bytes(0xff, 0xd8, 0xff, 0xe0, 0, 0x10))).toEqual({ type: "image/jpeg", ext: "jpg" });
		expect(sniffImage(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0))).toEqual({ type: "image/png", ext: "png" });
		expect(sniffImage(ascii("GIF87a\x01\x00"))).toEqual({ type: "image/gif", ext: "gif" });
		expect(sniffImage(ascii("GIF89a\x01\x00"))).toEqual({ type: "image/gif", ext: "gif" });
		expect(sniffImage(ascii("RIFF\x00\x00\x00\x00WEBPVP8 "))).toEqual({ type: "image/webp", ext: "webp" });
	});

	it("returns null for SVG, HTML, truncated, random and empty input", () => {
		expect(sniffImage(ascii("<svg xmlns='http://www.w3.org/2000/svg'></svg>"))).toBeNull();
		expect(sniffImage(ascii("<?xml version='1.0'?><svg></svg>"))).toBeNull();
		expect(sniffImage(ascii("<html><script>alert(1)</script>"))).toBeNull();
		expect(sniffImage(bytes(0x89, 0x50, 0x4e))).toBeNull();
		expect(sniffImage(bytes(0xff, 0xd8))).toBeNull();
		expect(sniffImage(ascii("RIFF\x00\x00\x00\x00WAVE"))).toBeNull();
		expect(sniffImage(bytes(1, 2, 3))).toBeNull();
		expect(sniffImage(new Uint8Array(0))).toBeNull();
	});
});

describe("newImageKey", () => {
	it("matches IMAGE_KEY_RE and is distinct across calls", () => {
		const keys = new Set<string>();
		for (let i = 0; i < 1000; i++) {
			const k = newImageKey("webp");
			expect(IMAGE_KEY_RE.test(k)).toBe(true);
			expect(k.startsWith("i/")).toBe(true);
			expect(k.endsWith(".webp")).toBe(true);
			keys.add(k);
		}
		expect(keys.size).toBe(1000);
	});
});

describe("imageOriginFor", () => {
	it("returns the origin only when IMAGES is bound and the URL is https or local http", () => {
		expect(imageOriginFor({ IMAGES: {}, IMAGE_PUBLIC_URL: "https://img.example.com/" })).toBe("https://img.example.com");
		expect(imageOriginFor({ IMAGE_PUBLIC_URL: "https://img.example.com/" })).toBeUndefined();
		expect(imageOriginFor({ IMAGES: {} })).toBeUndefined();
		expect(imageOriginFor({ IMAGES: {}, IMAGE_PUBLIC_URL: "http://img.example.com" })).toBeUndefined();
		expect(imageOriginFor({ IMAGES: {}, IMAGE_PUBLIC_URL: "http://localhost:8788" })).toBe("http://localhost:8788");
		expect(imageOriginFor({ IMAGES: {}, IMAGE_PUBLIC_URL: "http://127.0.0.1:8788" })).toBe("http://127.0.0.1:8788");
		expect(imageOriginFor({ IMAGES: {}, IMAGE_PUBLIC_URL: "not a url" })).toBeUndefined();
	});
});

describe("imageKeyFromUrl", () => {
	const origin = "https://img.example.com";
	const key = newImageKey("webp");

	it("accepts an exact-origin, credential-free, query-free URL with a valid key", () => {
		expect(imageKeyFromUrl(`${origin}/${key}`, origin)).toBe(key);
	});

	it("rejects every foreign, malformed or traversal URL", () => {
		const bad = [
			`https://img.example.com.evil.com/${key}`,
			`https://evil.com/${key}`,
			`http://img.example.com/${key}`,
			`https://user@img.example.com/${key}`,
			`https://user:pw@img.example.com/${key}`,
			`${origin}/${key}?x=1`,
			`${origin}/${key}#a`,
			`${origin}/i/../x.webp`,
			`${origin}/i/%2e%2e/${key}`,
			`${origin}/x/${key.slice(2)}`,
			`${origin}/i/${key.slice(2, -5)}.svg`,
			"javascript:alert(1)",
			"",
		];
		for (const u of bad) expect(imageKeyFromUrl(u, origin), u).toBeNull();
	});
});
