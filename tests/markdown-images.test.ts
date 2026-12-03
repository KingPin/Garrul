/**
 * Renderer v4: bucket-origin images. Without an origin the renderer is the v3
 * renderer byte for byte; with one, only an exact bucket URL renders, always in
 * one fixed <img> shape, and the reported keys are exactly the keys in that HTML.
 */
import { describe, it, expect } from "vitest";
import {
	CURRENT_RENDERER_VERSION,
	countImages,
	imagesToLinks,
	renderMarkdown,
	renderMarkdownWithImages,
	sanitizeForEmail,
} from "../src/lib/markdown";

const O = "https://img.example.com";
const K = "i/AAAAAAAAAAAAAAAAAAAAAA.webp";
const K2 = "i/BBBBBBBBBBBBBBBBBBBBBB.png";
const U = `${O}/${K}`;
const U2 = `${O}/${K2}`;
const img = (key: string, alt: string) =>
	`<img src="${O}/${key}" alt="${alt}" loading="lazy" decoding="async">`;
const opts = { imageOrigin: O };

// Same list as the imageKeyFromUrl rejection test in tests/uploads-lib.test.ts.
const REJECTED = [
	`https://img.example.com.evil.com/${K}`,
	`https://evil.com/${K}`,
	`http://img.example.com/${K}`,
	`https://user@img.example.com/${K}`,
	`https://user:pw@img.example.com/${K}`,
	`${U}?x=1`,
	`${U}#a`,
	`${O}/i/../x.webp`,
	`${O}/i/%2e%2e/${K}`,
	`${O}/x/${K.slice(2)}`,
	`${O}/i/${K.slice(2, -5)}.svg`,
	"javascript:alert(1)",
];

const srcKeys = (html: string): string[] =>
	[...html.matchAll(/<img src="([^"]*)"/g)].map((m) => (m[1] as string).slice(O.length + 1));

describe("renderMarkdown with an image origin", () => {
	it("renders a bucket image in the fixed shape", () => {
		expect(renderMarkdown(`![a cat](${U})`, opts)).toBe(`<p>${img(K, "a cat")}</p>`);
	});

	it("renders reference-style and angle-bracket destinations the same way", () => {
		expect(renderMarkdown(`![x][r]\n\n[r]: ${U}`, opts)).toBe(`<p>${img(K, "x")}</p>`);
		expect(renderMarkdown(`![x](<${U}>)`, opts)).toBe(`<p>${img(K, "x")}</p>`);
	});

	it("escapes the alt text and drops the title", () => {
		const out = renderMarkdown(`![a"><script>alert(1)</script>](${U} "t")`, opts);
		expect(out).not.toContain("<script");
		expect(out).not.toContain("title=");
		expect(out).toContain('alt="a&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"');
		expect(out).toMatch(/^<p><img src="[^"]+" alt="[^"<>]*" loading="lazy" decoding="async"><\/p>$/);
	});

	it("renders every rejected URL exactly as the origin-less renderer does", () => {
		for (const u of REJECTED) {
			const body = `before ![a](${u}) after`;
			expect(renderMarkdown(body, opts), u).toBe(renderMarkdown(body));
			expect(renderMarkdown(body, opts), u).not.toContain("<img");
		}
	});

	it("renders no <img> at all without an origin", () => {
		for (const body of [`![a cat](${U})`, `![x][r]\n\n[r]: ${U}`, `![x](<${U}>)`]) {
			expect(renderMarkdown(body)).not.toContain("<img");
			expect(renderMarkdownWithImages(body).keys).toEqual([]);
		}
	});

	it("keeps raw HTML <img> dropped", () => {
		expect(renderMarkdown(`<img src=${U}>`, opts)).not.toContain("<img");
		expect(renderMarkdown(`<img src="${U}" alt="" loading="lazy" decoding="async">`, opts)).not.toContain(
			"<img",
		);
	});

	it("allowKeys drops a valid key outside the set", () => {
		const out = renderMarkdownWithImages(`![a](${U}) ![b](${U2})`, { imageOrigin: O, allowKeys: new Set([K]) });
		expect(out.html).toBe(`<p>${img(K, "a")} </p>`);
		expect(out.keys).toEqual([K]);
		const none = renderMarkdownWithImages(`![a](${U})`, { imageOrigin: O, allowKeys: new Set() });
		expect(none.html).not.toContain("<img");
		expect(none.keys).toEqual([]);
	});

	it("CURRENT_RENDERER_VERSION is 4", () => {
		expect(CURRENT_RENDERER_VERSION).toBe(4);
	});
});

describe("renderMarkdownWithImages keys", () => {
	it("dedupes and ignores non-bucket images", () => {
		const r = renderMarkdownWithImages(`![a](${U}) ![b](${U}) ![c](https://evil.com/${K})`, opts);
		expect(r.keys).toEqual([K]);
		expect(srcKeys(r.html)).toEqual([K, K]);
	});

	it("equals the set of keys in rendered src attributes for adversarial bodies", () => {
		const bodies = [
			`[![a](${U})](https://x.example)`,
			`[![a](${U})](javascript:alert(1))`,
			`- ![a](${U})\n- ![b](${U2})`,
			`> ![a](${U})\n> > ![b](${U2})`,
			`| a | b |\n|---|---|\n| ![t](${U}) | ![u](${U2}) |`,
			`![![in](${U})](${U2})`,
			`![x][r]\n\n[r]: ${U}`,
			`![x](<${U2}>)`,
			`\\![a](${U})`,
			`\`![a](${U})\``,
			`\`\`\`\n![a](${U})\n\`\`\``,
			`# ![h](${U})`,
			`<div>![a](${U})</div>`,
			`**![a](${U})** _![b](${U2})_ ~~![c](${U})~~`,
			`![a](${U} "title") ![b](https://evil.com/${K2})`,
		];
		for (const body of bodies) {
			const r = renderMarkdownWithImages(body, opts);
			expect(new Set(srcKeys(r.html)), body).toEqual(new Set(r.keys));
			expect(r.keys.length, body).toBe(new Set(r.keys).size);
		}
		// The table renders nothing, so it claims nothing.
		expect(renderMarkdownWithImages(bodies[4] as string, opts).keys).toEqual([]);
		// The inner image is alt text: only the outer key renders.
		expect(renderMarkdownWithImages(bodies[5] as string, opts).keys).toEqual([K2]);
	});
});

describe("sanitizeForEmail with images", () => {
	const html = `<p>${img(K, "a cat")}</p>`;

	it("keeps the exact shape byte for byte for its own origin", () => {
		expect(sanitizeForEmail(html, O)).toBe(html);
	});

	it("strips an <img> with an extra attribute or another origin", () => {
		const extra = `<p><img src="${U}" alt="a" loading="lazy" decoding="async" onerror="x"></p>`;
		expect(sanitizeForEmail(extra, O)).toBe("<p></p>");
		const foreign = `<p><img src="https://evil.com/${K}" alt="a" loading="lazy" decoding="async"></p>`;
		expect(sanitizeForEmail(foreign, O)).toBe("<p></p>");
		const badKey = `<p><img src="${O}/i/x.svg" alt="a" loading="lazy" decoding="async"></p>`;
		expect(sanitizeForEmail(badKey, O)).toBe("<p></p>");
	});

	it("strips every <img> without an origin", () => {
		expect(sanitizeForEmail(html)).toBe("<p></p>");
	});
});

describe("imagesToLinks", () => {
	it("turns each <img> into a link labelled with its alt text", () => {
		const out = imagesToLinks(renderMarkdown(`![cat](${U})`, opts));
		expect(out).toContain(`<a href="${U}" rel="nofollow ugc noopener" target="_blank">cat</a>`);
		expect(out).not.toContain("<img");
	});

	it("labels an image with empty alt text 'image'", () => {
		expect(imagesToLinks(renderMarkdown(`![](${U})`, opts))).toContain(">image</a>");
	});

	it("survives sanitizeForEmail as a link", () => {
		const out = sanitizeForEmail(imagesToLinks(renderMarkdown(`![a &amp; b](${U})`, opts)));
		expect(out).toBe(`<p><a href="${U}" rel="nofollow ugc noopener" target="_blank">a &amp; b</a></p>`);
	});
});

describe("countImages", () => {
	it("counts rendered images only", () => {
		expect(countImages(renderMarkdown(`![a](${U}) ![b](${U2}) ![c](https://evil.com/x.png)`, opts))).toBe(2);
		expect(countImages("<p>no images</p>")).toBe(0);
	});
});
