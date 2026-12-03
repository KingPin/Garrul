import { describe, expect, it } from "vitest";
import { embed } from "../src/routes/embed";

describe("GET /embed-upload.js", () => {
	it("serves the bundle with the highlighter's headers", async () => {
		const res = await embed.request("/embed-upload.js");
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("application/javascript");
		expect(res.headers.get("cache-control")).toBe("public, max-age=3600, s-maxage=86400");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(await res.text()).toContain("__garrulImagePrep");
	});
});
