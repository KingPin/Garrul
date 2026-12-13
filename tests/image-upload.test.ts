import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pastedImage } from "../src/widget/image-upload";
import {
	countImages,
	insertAt,
	insertPos,
	statusMessage,
	type UploadCfg,
} from "../src/widget/upload-core";

describe("image-upload helpers", () => {
	it("pastedImage intercepts a bare image but not one that comes with text", () => {
		const img = new File(["x"], "a.png", { type: "image/png" });
		const doc = new File(["x"], "a.pdf", { type: "application/pdf" });
		expect(pastedImage([img], "")).toBe(img);
		expect(pastedImage([img], "cell text")).toBeUndefined();
		expect(pastedImage([doc], "")).toBeUndefined();
	});
	it("insertAt inserts and never replaces", () => {
		expect(insertAt("abcd", 2, "XY")).toBe("abXYcd");
		expect(insertAt("abcd", 99, "X")).toBe("abcdX");
		expect(insertAt("abcd", -3, "X")).toBe("Xabcd");
	});
	it("insertPos uses the captured caret only while the text is unchanged", () => {
		const captured = { value: "hello", pos: 2 };
		expect(insertPos(captured, { value: "hello", selectionStart: 5 })).toBe(2);
		expect(insertPos(captured, { value: "oh hello", selectionStart: 8 })).toBe(8);
	});
	it("countImages counts references into the image origin only", () => {
		const o = "https://img.example.com";
		const v = `![image](${o}/i/a.png) text ![image](${o}/i/b.webp) ![x](https://other.com/i/c.png)`;
		expect(countImages(v, o)).toBe(2);
		expect(countImages("", o)).toBe(0);
	});
	it("statusMessage maps HTTP codes", () => {
		expect(statusMessage(413)).toBe("upload.too_large");
		expect(statusMessage(415)).toBe("upload.bad_type");
		expect(statusMessage(429)).toBe("upload.rate_limited");
		expect(statusMessage(500)).toBe("upload.failed");
		expect(statusMessage(0)).toBe("upload.failed");
	});
});

describe("image-upload lazy loader (#9)", () => {
	type MockEl = {
		tag: string;
		type?: string;
		accept?: string;
		hidden?: boolean;
		className?: string;
		textContent?: string;
		title?: string;
		src?: string;
		async?: boolean;
		onload?: () => void;
		onerror?: () => void;
		files?: File[];
		value?: string;
		attrs: Record<string, string>;
		listeners: Record<string, ((e?: unknown) => void)[]>;
		setAttribute(k: string, v: string): void;
		addEventListener(ev: string, fn: (e?: unknown) => void): void;
		dispatch(ev: string, e?: unknown): void;
	};

	let scripts: MockEl[];
	let win: { __garrulImageUpload?: NonNullable<Window["__garrulImageUpload"]> };

	const mkEl = (tag: string): MockEl => {
		const el: MockEl = {
			tag,
			attrs: {},
			listeners: {},
			setAttribute(k, v) {
				el.attrs[k] = v;
			},
			addEventListener(ev, fn) {
				if (!el.listeners[ev]) el.listeners[ev] = [];
				el.listeners[ev].push(fn);
			},
			dispatch(ev, e) {
				for (const fn of el.listeners[ev] ?? []) fn(e);
			},
		};
		return el;
	};

	const setupStubs = () => {
		scripts = [];
		win = {};
		vi.stubGlobal("__GARRUL_UP_HASH__", "up1");
		vi.stubGlobal("window", win);
		vi.stubGlobal("document", {
			createElement: (tag: string) => mkEl(tag),
			head: { appendChild: (s: MockEl) => scripts.push(s) },
		});
	};

	beforeEach(() => {
		vi.resetModules();
		vi.useFakeTimers();
		setupStubs();
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	const mountUploader = async () => {
		const mod = await import("../src/widget/image-upload");
		const cfg: UploadCfg = {
			base: "https://c.example",
			enabled: true,
			origin: "https://img.example",
			maxImages: 4,
			maxBytes: 1_048_576,
			t: (k) => k,
		};
		mod.setImageUploads(cfg);

		const taListeners: Record<string, ((e: unknown) => void)[]> = {};
		const ta = {
			value: "",
			selectionStart: 0,
			readOnly: false,
			disabled: false,
			addEventListener(ev: string, fn: (e: unknown) => void) {
				if (!taListeners[ev]) taListeners[ev] = [];
				taListeners[ev].push(fn);
			},
		} as unknown as HTMLTextAreaElement;
		const appended: MockEl[] = [];
		const toolbar = {
			append: (...els: MockEl[]) => appended.push(...els),
		} as unknown as HTMLElement;
		const tracked: Promise<unknown>[] = [];
		const statuses: (string | null)[] = [];

		mod.attachImageControls(
			ta,
			toolbar,
			async () => ({ status: 201, url: "https://img.example/i/1.webp" }),
			(msg) => statuses.push(msg),
			(p) => tracked.push(p),
		);

		const triggerPaste = () => {
			const f = new File(["x"], "a.png", { type: "image/png" });
			for (const fn of taListeners.paste ?? []) {
				fn({
					preventDefault() {},
					clipboardData: { files: [f], getData: () => "" },
				});
			}
		};

		return {
			triggerPaste,
			flush: async () => {
				await Promise.all(tracked.splice(0));
			},
			statuses,
		};
	};

	it("resets loading on transient onerror and succeeds on the next attempt", async () => {
		const u = await mountUploader();
		u.triggerPaste();
		expect(scripts).toHaveLength(1);
		scripts[0]?.onerror?.();
		await u.flush();
		expect(u.statuses.at(-1)).toBe("upload.failed");

		const uploadFn = vi.fn(async () => {});
		u.triggerPaste();
		expect(scripts).toHaveLength(2);
		win.__garrulImageUpload = uploadFn;
		scripts[1]?.onload?.();
		await u.flush();
		expect(uploadFn).toHaveBeenCalledTimes(1);
	});

	it("resets loading on timeout and reuses a late-arriving global without injecting a second script", async () => {
		const u = await mountUploader();
		u.triggerPaste();
		expect(scripts).toHaveLength(1);

		await vi.advanceTimersByTimeAsync(20_000);
		await u.flush();
		expect(u.statuses.at(-1)).toBe("upload.failed");

		// Late chunk finishes executing after timeout: next upload must reuse it directly.
		const uploadFn = vi.fn(async () => {});
		win.__garrulImageUpload = uploadFn;
		u.triggerPaste();
		await u.flush();
		expect(scripts).toHaveLength(1);
		expect(uploadFn).toHaveBeenCalledTimes(1);
	});
});
