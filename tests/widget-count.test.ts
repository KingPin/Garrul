/**
 * The post-list comment-count script (src/widget/count.ts).
 *
 * Node has no DOM, so document, location, and fetch are minimal stubs. Each
 * test re-imports the module because `document.currentScript` and auto-run are
 * module-top-level.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

type CountEl = {
	dataset: { garrulCount?: string };
	textContent: string;
};

type StubOptions = {
	script?: { src?: string; dataset?: { api?: string; lang?: string } } | null;
	els?: CountEl[];
	htmlLang?: string;
	readyState?: DocumentReadyState;
	locationOrigin?: string;
	fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
};

const flush = () => new Promise((r) => setTimeout(r, 15));

const setup = async (opts: StubOptions) => {
	vi.resetModules();
	const listeners = new Map<string, () => void>();
	const fetchSpy = vi.fn(
		opts.fetchImpl ??
			(async () =>
				new Response(JSON.stringify({ labels: {} }), {
					status: 200,
					headers: { "content-type": "application/json" },
				})),
	);
	vi.stubGlobal("fetch", fetchSpy);
	vi.stubGlobal("location", { origin: opts.locationOrigin ?? "https://blog.test" });
	vi.stubGlobal("document", {
		currentScript: opts.script === undefined ? { src: "https://comments.test/count.js", dataset: {} } : opts.script,
		readyState: opts.readyState ?? "complete",
		documentElement: { lang: opts.htmlLang ?? "" },
		querySelectorAll: () => opts.els ?? [],
		addEventListener: (type: string, fn: () => void) => listeners.set(type, fn),
	});
	// @ts-expect-error count.ts is a standalone script with no exports (TS2306 under isolatedModules).
	await import("../src/widget/count");
	await flush();
	return { fetchSpy, listeners };
};

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("widget count.js", () => {
	it("fills [data-garrul-count] text from labels, forwards lang/hl, omits credentials, and skips blank slugs", async () => {
		const a: CountEl = { dataset: { garrulCount: "post-a" }, textContent: "Comments" };
		const b: CountEl = { dataset: { garrulCount: " post-b " }, textContent: "Comments" };
		const blank: CountEl = { dataset: { garrulCount: "   " }, textContent: "Leave unchanged" };
		const { fetchSpy } = await setup({
			script: { src: "https://comments.test/count.js", dataset: { lang: "ru" } },
			htmlLang: "en-US",
			els: [a, b, blank],
			fetchImpl: async () =>
				new Response(
					JSON.stringify({
						labels: { "post-a": "3 комментария", "post-b": "0 комментариев" },
					}),
					{ status: 200 },
				),
		});

		expect(fetchSpy).toHaveBeenCalledTimes(1);
		const [urlStr, init] = fetchSpy.mock.calls[0]!;
		const url = new URL(urlStr);
		expect(url.origin).toBe("https://comments.test");
		expect(url.pathname).toBe("/api/v1/counts");
		expect(url.searchParams.get("slugs")).toBe("post-a,post-b");
		expect(url.searchParams.get("include")).toBe("labels");
		expect(url.searchParams.get("lang")).toBe("ru");
		expect(url.searchParams.get("hl")).toBe("en-US");
		expect(init).toEqual({ credentials: "omit" });
		expect(a.textContent).toBe("3 комментария");
		expect(b.textContent).toBe("0 комментариев");
		expect(blank.textContent).toBe("Leave unchanged");
	});

	it("strips trailing slashes and whitespace from data-api, and falls back to script.src when empty", async () => {
		const el1: CountEl = { dataset: { garrulCount: "one" }, textContent: "Comments" };
		const first = await setup({
			script: { src: "https://cdn.test/count.js", dataset: { api: " https://api.test/// " } },
			els: [el1],
		});
		expect(first.fetchSpy.mock.calls[0]?.[0]).toMatch(/^https:\/\/api\.test\/api\/v1\/counts\?/);

		const el2: CountEl = { dataset: { garrulCount: "one" }, textContent: "Comments" };
		const second = await setup({
			script: { src: "https://comments.test/assets/count.js", dataset: { api: "  " } },
			els: [el2],
		});
		expect(second.fetchSpy.mock.calls[0]?.[0]).toMatch(/^https:\/\/comments\.test\/api\/v1\/counts\?/);
	});

	it("deduplicates repeated slugs and batches requests at 100 unique slugs", async () => {
		const els: CountEl[] = [];
		for (let i = 0; i < 105; i++) {
			const slug = `s-${i}`;
			els.push({ dataset: { garrulCount: slug }, textContent: "Comments" });
			if (i === 0) els.push({ dataset: { garrulCount: slug }, textContent: "Comments (dup)" });
		}
		const { fetchSpy } = await setup({
			els,
			fetchImpl: async (urlStr) => {
				const requested = new URL(urlStr).searchParams.get("slugs")!.split(",");
				const labels: Record<string, string> = {};
				for (const s of requested) labels[s] = `label:${s}`;
				return new Response(JSON.stringify({ labels }), { status: 200 });
			},
		});

		expect(fetchSpy).toHaveBeenCalledTimes(2);
		const batch1 = new URL(fetchSpy.mock.calls[0]![0]).searchParams.get("slugs")!.split(",");
		const batch2 = new URL(fetchSpy.mock.calls[1]![0]).searchParams.get("slugs")!.split(",");
		expect(batch1).toHaveLength(100);
		expect(batch2).toHaveLength(5);
		expect(els[0]?.textContent).toBe("label:s-0");
		expect(els[1]?.textContent).toBe("label:s-0");
		expect(els[els.length - 1]?.textContent).toBe("label:s-104");
	});

	it("keeps existing markup text and logs a warning on HTTP error or network rejection", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const el1: CountEl = { dataset: { garrulCount: "post-a" }, textContent: "Fallback A" };
		await setup({
			els: [el1],
			fetchImpl: async () => new Response("err", { status: 500 }),
		});
		expect(el1.textContent).toBe("Fallback A");
		expect(warn).toHaveBeenCalledTimes(1);

		const el2: CountEl = { dataset: { garrulCount: "post-b" }, textContent: "Fallback B" };
		await setup({
			els: [el2],
			fetchImpl: async () => {
				throw new TypeError("offline");
			},
		});
		expect(el2.textContent).toBe("Fallback B");
		expect(warn).toHaveBeenCalledTimes(2);
	});

	it("waits for DOMContentLoaded when document.readyState is loading", async () => {
		const el: CountEl = { dataset: { garrulCount: "post-a" }, textContent: "Comments" };
		const { fetchSpy, listeners } = await setup({
			readyState: "loading",
			els: [el],
			fetchImpl: async () => new Response(JSON.stringify({ labels: { "post-a": "1 comment" } }), { status: 200 }),
		});
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(el.textContent).toBe("Comments");
		listeners.get("DOMContentLoaded")?.();
		await flush();
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(el.textContent).toBe("1 comment");
	});

	it("handles prototype-named slugs safely without reading Object.prototype properties", async () => {
		const protoEl: CountEl = { dataset: { garrulCount: "__proto__" }, textContent: "Comments" };
		const ctorEl: CountEl = { dataset: { garrulCount: "constructor" }, textContent: "Comments" };
		const missingToStringEl: CountEl = { dataset: { garrulCount: "toString" }, textContent: "Fallback" };
		await setup({
			els: [protoEl, ctorEl, missingToStringEl],
			fetchImpl: async () =>
				new Response(
					'{"labels":{"__proto__":"2 comments","constructor":"0 comments"}}',
					{ status: 200 },
				),
		});
		expect(protoEl.textContent).toBe("2 comments");
		expect(ctorEl.textContent).toBe("0 comments");
		expect(missingToStringEl.textContent).toBe("Fallback");
	});
});
