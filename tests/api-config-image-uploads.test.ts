/**
 * GET /api/v1/config — image upload fields.
 *
 * `image_uploads_enabled` needs the IMAGES binding, IMAGE_PUBLIC_URL and the
 * panel flag. `image_origin` (rendering) depends on binding + URL only.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { config } from "../src/routes/api.config";
import { bustSettingsCache } from "../src/lib/settings";
import type { Bindings } from "../src/index";

const kv = () => ({
	get: async () => null,
	put: async () => {},
	delete: async () => {},
});

const app = new Hono<{ Bindings: Bindings }>().route("/", config);

const makeEnv = (rows: Record<string, string>, extra: object = {}) =>
	({
		DB: {
			prepare: () => ({
				bind() {
					return this;
				},
				async all() {
					return {
						results: Object.entries(rows).map(([key, value]) => ({ key, value })),
					};
				},
				async first() {
					return null;
				},
			}),
		},
		TREE_CACHE: kv(),
		...extra,
	}) as unknown as Bindings;

const getConfig = async (rows: Record<string, string>, extra: object = {}) => {
	const env = makeEnv(rows, extra);
	await bustSettingsCache(env);
	const res = await app.request("/", {}, env as unknown as Record<string, unknown>);
	expect(res.status).toBe(200);
	return (await res.json()) as Record<string, unknown>;
};

const BOUND = { IMAGES: {}, IMAGE_PUBLIC_URL: "https://img.example.com" };

beforeEach(async () => {
	await bustSettingsCache(makeEnv({}));
});

describe("GET /api/v1/config image uploads", () => {
	it("is off with no binding even when the flag is on", async () => {
		const cfg = await getConfig({ image_uploads_enabled: "true" });
		expect(cfg.image_uploads_enabled).toBe(false);
		expect(cfg.image_origin).toBeNull();
	});

	it("exposes the origin but stays off when the flag is off", async () => {
		const cfg = await getConfig({}, BOUND);
		expect(cfg.image_uploads_enabled).toBe(false);
		expect(cfg.image_origin).toBe("https://img.example.com");
	});

	it("is on with binding, URL and flag", async () => {
		const cfg = await getConfig({ image_uploads_enabled: "true" }, BOUND);
		expect(cfg.image_uploads_enabled).toBe(true);
	});

	it("reports the limits", async () => {
		const cfg = await getConfig({});
		expect(cfg.max_images_per_comment).toBe(4);
		expect(cfg.max_image_bytes).toBe(2097152);
	});
});
