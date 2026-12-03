import { describe, expect, it } from "vitest";
import { countImages, insertAt, insertPos, pastedImage, statusMessage } from "../src/widget/image-upload";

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
