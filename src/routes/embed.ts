/**
 * GET /embed.js — serves the bundled widget.
 *
 * The bundle is built by scripts/build-embed.ts which:
 *   1. esbuild bundles src/widget/embed.ts → dist/embed.js
 *   2. Re-emits the same bytes as src/widget/embed.bundled.ts (a const
 *      string export) so this route imports them as a normal module —
 *      no wrangler text-loader rule required of self-hosters.
 *
 * Fallback route. Since v2.38 the template serves this file from Workers
 * Static Assets (`[assets] directory = "./public"`, written by
 * scripts/build-embed.ts) and this handler is never reached; it stays so a
 * wrangler.toml without the block keeps working, at one Worker request per
 * browser-cache miss. `s-maxage` is honored only by a cache in front of the
 * Worker, which a bare Worker does not have; the cache and nosniff
 * headers match public/_headers.
 *
 * GET /embed-highlight.js — the lazily loaded syntax highlighter, built by the
 * same script. Locale-free too; the widget loads it on demand.
 *
 * GET /count.js — the post-list comment-count script (src/widget/count.ts).
 * Locale-free as well: the labels' language is negotiated by /api/v1/counts.
 *
 * **This asset is locale-free and must stay that way.** The widget carries the
 * English table and fetches any other language from /api/v1/config at runtime,
 * precisely so this URL stays one shared edge object across every embed on
 * every site. Serving a per-locale bundle from here — or adding ?lang= to the
 * script tag — would shatter the cache of the single asset that benefits most
 * from being shared.
 */
import { Hono } from "hono";
import type { Bindings } from "../index";
import { EMBED_JS } from "../widget/embed.bundled";
import { EMBED_HIGHLIGHT_JS } from "../widget/embed-highlight.bundled";
import { EMBED_UPLOAD_JS } from "../widget/embed-upload.bundled";
import { COUNT_JS } from "../widget/count.bundled";
import {
	ADMIN_CSS_BUNDLE,
	ADMIN_CSS_PATH,
	ADMIN_JS,
	ADMIN_JS_PATH,
} from "../admin-ui/alpine.bundled";

const embed = new Hono<{ Bindings: Bindings }>();

embed.get("/embed.js", (c) => {
	c.header("content-type", "application/javascript; charset=utf-8");
	c.header("cache-control", "public, max-age=3600, s-maxage=86400");
	c.header("x-content-type-options", "nosniff");
	return c.body(EMBED_JS);
});

embed.get("/embed-highlight.js", (c) => {
	c.header("content-type", "application/javascript; charset=utf-8");
	c.header("cache-control", "public, max-age=3600, s-maxage=86400");
	c.header("x-content-type-options", "nosniff");
	return c.body(EMBED_HIGHLIGHT_JS);
});

embed.get("/embed-upload.js", (c) => {
	c.header("content-type", "application/javascript; charset=utf-8");
	c.header("cache-control", "public, max-age=3600, s-maxage=86400");
	c.header("x-content-type-options", "nosniff");
	return c.body(EMBED_UPLOAD_JS);
});

embed.get("/count.js", (c) => {
	c.header("content-type", "application/javascript; charset=utf-8");
	c.header("cache-control", "public, max-age=3600, s-maxage=86400");
	c.header("x-content-type-options", "nosniff");
	return c.body(COUNT_JS);
});

// Fallback routes for self-hosted admin JS (@alpinejs/csp + registered
// components) and CSS. Served from Workers Static Assets
// (`public/admin/assets/admin-<hash>.{js,css}`) when `[assets]` is configured;
// mounted here so they stay outside admin auth and `no-store` middleware
// (needed by 401/403 pages, `/admin/owner`, and older wrangler.toml files).
embed.get(ADMIN_JS_PATH, (c) => {
	c.header("content-type", "application/javascript; charset=utf-8");
	c.header("cache-control", "public, max-age=31536000, immutable");
	c.header("x-content-type-options", "nosniff");
	return c.body(ADMIN_JS);
});

embed.get(ADMIN_CSS_PATH, (c) => {
	c.header("content-type", "text/css; charset=utf-8");
	c.header("cache-control", "public, max-age=31536000, immutable");
	c.header("x-content-type-options", "nosniff");
	return c.body(ADMIN_CSS_BUNDLE);
});

export { embed };
