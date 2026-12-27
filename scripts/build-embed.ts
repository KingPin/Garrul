#!/usr/bin/env tsx
/**
 * Bundles src/widget/embed.ts → dist/embed.js (minified). The source map goes
 * to dist/embed.js.map for local debugging only: nothing serves it, so the
 * bundle carries no sourceMappingURL that would 404 in every reader's devtools.
 *
 * The Worker reads dist/embed.js at module-load via a Wrangler text rule
 * and serves it under GET /embed.js (see src/routes/embed.ts).
 *
 * Targets ES2020 — broad enough for every browser shipping in 2026,
 * narrow enough to skip class-fields polyfills. Raising it buys nothing:
 * measured at es2021/es2022/es2023, the output is byte-for-byte identical,
 * so the target is a compatibility promise only, not a size lever (#79).
 *
 * Also emits a per-module composition table and dist/embed.meta.json. The
 * table is the thing that makes size work evidence-based — it answers
 * "what is actually big" before anyone starts optimizing on a hunch.
 */
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LOCALES } from "../src/i18n";
import { FRAME_SHELL_HTML, frameShellHeaders, readFrameEnv } from "./frame-shell";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const OUT_DIR = join(ROOT, "dist");
const OUT_FILE = join(OUT_DIR, "embed.js");
const EMBED_TS = join(ROOT, "src/widget/embed.bundled.ts");
const META_FILE = join(OUT_DIR, "embed.meta.json");
const HL_FILE = join(OUT_DIR, "embed-highlight.js");
const HL_TS = join(ROOT, "src/widget/embed-highlight.bundled.ts");
const UP_FILE = join(OUT_DIR, "embed-upload.js");
const UP_TS = join(ROOT, "src/widget/embed-upload.bundled.ts");
const COUNT_FILE = join(OUT_DIR, "count.js");
const COUNT_TS = join(ROOT, "src/widget/count.bundled.ts");

mkdirSync(OUT_DIR, { recursive: true });

// The lazy highlighter bundle is built first: embed.js bakes in a hash of its
// bytes so the widget can load a content-addressed URL. highlight.js carries no
// license comment of its own and legalComments is "none", so the banner carries
// its full BSD-3-Clause LICENSE: the clause for binary redistribution requires
// the notice, conditions and disclaimer, not just the license name.
const hlVersion = JSON.parse(
	readFileSync(join(ROOT, "node_modules/highlight.js/package.json"), "utf8"),
).version;
const hlLicense = readFileSync(join(ROOT, "node_modules/highlight.js/LICENSE"), "utf8")
	.trim()
	.replaceAll("*/", "* /");
await build({
	entryPoints: [join(ROOT, "src/widget/highlight-entry.ts")],
	outfile: HL_FILE,
	bundle: true,
	minify: true,
	format: "iife",
	platform: "browser",
	target: ["es2020"],
	legalComments: "none",
	banner: { js: `/*! highlight.js v${hlVersion}\n\n${hlLicense}\n*/` },
	logLevel: "info",
});
const hlJs = readFileSync(HL_FILE, "utf8");
const hlHash = createHash("sha256").update(hlJs).digest("hex").slice(0, 12);

// Lazy image-compression bundle: same content-addressed scheme as the highlighter.
await build({
	entryPoints: [join(ROOT, "src/widget/upload-entry.ts")],
	outfile: UP_FILE,
	bundle: true,
	minify: true,
	format: "iife",
	platform: "browser",
	target: ["es2020"],
	legalComments: "none",
	logLevel: "info",
});
const upJs = readFileSync(UP_FILE, "utf8");
const upHash = createHash("sha256").update(upJs).digest("hex").slice(0, 12);

// Standalone post-list count script (/count.js). Loaded by host pages, never by
// the widget, so it needs no content hash.
await build({
	entryPoints: [join(ROOT, "src/widget/count.ts")],
	outfile: COUNT_FILE,
	bundle: true,
	minify: true,
	format: "iife",
	platform: "browser",
	target: ["es2020"],
	legalComments: "none",
	logLevel: "info",
});
const countJs = readFileSync(COUNT_FILE, "utf8");

const result = await build({
	entryPoints: [join(ROOT, "src/widget/embed.ts")],
	outfile: OUT_FILE,
	bundle: true,
	minify: true,
	format: "iife",
	platform: "browser",
	target: ["es2020"],
	sourcemap: "external",
	legalComments: "none",
	metafile: true,
	define: {
		__GARRUL_HL_HASH__: JSON.stringify(hlHash),
		__GARRUL_UP_HASH__: JSON.stringify(upHash),
	},
	logLevel: "info",
});

writeFileSync(META_FILE, JSON.stringify(result.metafile, null, 2));

// Per-input contribution to the bundle, largest first. These are minified
// bytes, not gzipped — gzip shares a dictionary across the whole file, so
// there is no honest way to attribute compressed bytes to one module.
const output = Object.values(result.metafile.outputs).find((o) => o.entryPoint);
if (output) {
	const rows = Object.entries(output.inputs)
		.map(([file, v]) => ({ file, bytes: v.bytesInOutput }))
		.filter((r) => r.bytes > 0)
		.sort((a, b) => b.bytes - a.bytes);
	const total = rows.reduce((sum, r) => sum + r.bytes, 0);

	console.log("[build-embed] composition (minified bytes, pre-gzip):");
	for (const { file, bytes } of rows) {
		const pct = total > 0 ? ((bytes / total) * 100).toFixed(1) : "0.0";
		console.log(
			`  ${String(bytes).padStart(7)}  ${pct.padStart(5)}%  ${file}`,
		);
	}
	console.log(`  ${String(total).padStart(7)}  100.0%  total`);
}

// Re-emit the bundle as a TS string export so the worker imports it as a
// regular module — no wrangler text-loader rule required of self-hosters.
// embed.bundled.ts is gitignored; it's a build artifact regenerated on
// every `npm run build:embed`.
const js = readFileSync(OUT_FILE, "utf8");
writeFileSync(
	EMBED_TS,
	`// AUTO-GENERATED by scripts/build-embed.ts — do not edit.
export const EMBED_JS = ${JSON.stringify(js)};
`,
);
console.log(`[build-embed] wrote ${EMBED_TS}`);
writeFileSync(
	HL_TS,
	`// AUTO-GENERATED by scripts/build-embed.ts — do not edit.
export const EMBED_HIGHLIGHT_JS = ${JSON.stringify(hlJs)};
`,
);
console.log(`[build-embed] wrote ${HL_TS}`);
writeFileSync(
	UP_TS,
	`// AUTO-GENERATED by scripts/build-embed.ts — do not edit.
export const EMBED_UPLOAD_JS = ${JSON.stringify(upJs)};
`,
);
console.log(`[build-embed] wrote ${UP_TS}`);
writeFileSync(
	COUNT_TS,
	`// AUTO-GENERATED by scripts/build-embed.ts — do not edit.
export const COUNT_JS = ${JSON.stringify(countJs)};
`,
);
console.log(`[build-embed] wrote ${COUNT_TS}`);

// Static Assets copy. With `[assets] directory = "./public"` in wrangler.toml
// Cloudflare serves this path before the Worker runs, so a browser-cache miss
// on embed.js is not a billed Worker request. The Hono route in
// src/routes/embed.ts stays as the fallback for a wrangler.toml without the
// block. Same bytes, same two headers — scripts/check-bundle-size.ts enforces it.
const PUBLIC_DIR = join(ROOT, "public");
mkdirSync(PUBLIC_DIR, { recursive: true });
writeFileSync(join(PUBLIC_DIR, "embed.js"), js);
writeFileSync(join(PUBLIC_DIR, "embed-highlight.js"), hlJs);
writeFileSync(join(PUBLIC_DIR, "embed-upload.js"), upJs);
writeFileSync(join(PUBLIC_DIR, "count.js"), countJs);

// Static iframe shell at /embed/?slug=…. Its frame-ancestors CSP must list the
// operator's ALLOWED_ORIGINS, which only wrangler.toml knows at build time, so
// it is emitted only when that file has them. Otherwise any stale copy is
// removed and the Worker's `/embed/` route answers instead, at the old cost.
const SHELL_DIR = join(PUBLIC_DIR, "embed");
const tomlPath = join(ROOT, "wrangler.toml");
const frameEnv = readFrameEnv(existsSync(tomlPath) ? readFileSync(tomlPath, "utf8") : null);
rmSync(SHELL_DIR, { recursive: true, force: true });
if (frameEnv) {
	mkdirSync(SHELL_DIR, { recursive: true });
	writeFileSync(join(SHELL_DIR, "index.html"), FRAME_SHELL_HTML);
	await build({
		entryPoints: [join(ROOT, "src/widget/frame.ts")],
		outfile: join(SHELL_DIR, "frame.js"),
		bundle: true,
		minify: true,
		format: "iife",
		platform: "browser",
		target: ["es2020"],
		legalComments: "none",
		define: {
			__GARRUL_FRAME_ENV__: JSON.stringify({
				allowed: frameEnv.allowed,
				locales: Object.keys(LOCALES),
				dev: false,
			}),
		},
		logLevel: "warning",
	});
	console.log(`[build-embed] wrote static iframe shell to ${SHELL_DIR}`);
} else {
	console.log(
		"[build-embed] no usable ALLOWED_ORIGINS in wrangler.toml (missing, [env.*] tables, or ENV=dev): skipping the static iframe shell; /embed/?slug= stays on the Worker",
	);
}

const adminAssetsSource = readFileSync(
	join(ROOT, "src/admin-ui/alpine.bundled.ts"),
	"utf8",
);
const adminJsPath =
	/export const ADMIN_JS_PATH = ("[^"]+");/.exec(adminAssetsSource)?.[1];
const adminCssPath =
	/export const ADMIN_CSS_PATH = ("[^"]+");/.exec(adminAssetsSource)?.[1];
if (!adminJsPath || !adminCssPath) {
	throw new Error(
		"[build-embed] missing ADMIN_JS_PATH/ADMIN_CSS_PATH in src/admin-ui/alpine.bundled.ts (run build:alpine first)",
	);
}
const adminJsUrl = JSON.parse(adminJsPath) as string;
const adminCssUrl = JSON.parse(adminCssPath) as string;

writeFileSync(
	join(PUBLIC_DIR, "_headers"),
	[
		"/embed.js",
		"  Cache-Control: public, max-age=3600, s-maxage=86400",
		"  X-Content-Type-Options: nosniff",
		"",
		"/embed-highlight.js",
		"  Cache-Control: public, max-age=3600, s-maxage=86400",
		"  X-Content-Type-Options: nosniff",
		"",
		"/embed-upload.js",
		"  Cache-Control: public, max-age=3600, s-maxage=86400",
		"  X-Content-Type-Options: nosniff",
		"",
		"/count.js",
		"  Cache-Control: public, max-age=3600, s-maxage=86400",
		"  X-Content-Type-Options: nosniff",
		"",
		adminJsUrl,
		"  Cache-Control: public, max-age=31536000, immutable",
		"  X-Content-Type-Options: nosniff",
		"",
		adminCssUrl,
		"  Cache-Control: public, max-age=31536000, immutable",
		"  X-Content-Type-Options: nosniff",
		"",
		...(frameEnv ? frameShellHeaders(frameEnv) : []),
		"",
	].join("\n"),
);
console.log(`[build-embed] wrote ${join(PUBLIC_DIR, "embed.js")} and _headers`);
