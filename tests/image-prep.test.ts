import { describe, expect, it } from "vitest";
import { fitWithin, pickKind, prepareImage } from "../src/widget/image-prep";

describe("fitWithin", () => {
	it("scales landscape", () => expect(fitWithin(4000, 3000, 1600)).toEqual({ w: 1600, h: 1200 }));
	it("scales portrait", () => expect(fitWithin(3000, 4000, 1600)).toEqual({ w: 1200, h: 1600 }));
	it("scales square", () => expect(fitWithin(2000, 2000, 1600)).toEqual({ w: 1600, h: 1600 }));
	it("does not upscale", () => expect(fitWithin(800, 600, 1600)).toEqual({ w: 800, h: 600 }));
	it("keeps exactly max", () => expect(fitWithin(1600, 900, 1600)).toEqual({ w: 1600, h: 900 }));
	it("never yields a zero edge", () => expect(fitWithin(10000, 1, 1600).h).toBe(1));
});

describe("pickKind", () => {
	it("classifies types", () => {
		expect(pickKind("image/gif")).toBe("gif");
		for (const t of ["image/jpeg", "image/png", "image/webp"]) expect(pickKind(t)).toBe("still");
		expect(pickKind("image/svg+xml")).toBeNull();
		expect(pickKind("text/plain")).toBeNull();
	});
});

describe("prepareImage (no canvas needed)", () => {
	const opts = { maxEdge: 1600, maxBytes: 100 };
	it("rejects bad types", async () => {
		expect(await prepareImage(new File(["x"], "a.svg", { type: "image/svg+xml" }), opts)).toBe("bad_type");
	});
	it("returns small GIFs unchanged", async () => {
		const f = new File(["GIF89a"], "a.gif", { type: "image/gif" });
		expect(await prepareImage(f, opts)).toBe(f);
	});
	it("rejects oversized GIFs", async () => {
		const f = new File([new Uint8Array(101)], "a.gif", { type: "image/gif" });
		expect(await prepareImage(f, opts)).toBe("too_large");
	});
	it("returns failed instead of throwing", async () => {
		const f = new File(["x"], "a.png", { type: "image/png" });
		expect(await prepareImage(f, opts)).toBe("failed");
	});
});
