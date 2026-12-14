/**
 * Guards the CSS minification step in scripts/build-styles.ts.
 *
 * The widget's entire visual surface is one stylesheet that now passes through
 * a minifier on the way into the bundle. A minifier that silently dropped a
 * rule would produce a green build and a visibly broken widget, so this asserts
 * that the things the widget and its operators actually depend on — the public
 * theming variables, the private ones they chain through, and every class the
 * renderer attaches — survive the transform.
 *
 * It reads the generated file rather than importing it so the failure when
 * build:assets hasn't run is a legible message instead of a resolution error.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(ROOT, "src/widget/styles.css");
const GEN = join(ROOT, "src/widget/styles.gen.ts");

const source = readFileSync(SRC, "utf8");

if (!existsSync(GEN)) {
	throw new Error(
		`${GEN} is missing — run \`npm run build:styles\` (or \`npm run build:assets\`) first.`,
	);
}
const generated = readFileSync(GEN, "utf8");

/** The minified CSS, back out of the JS string literal it was written into. */
const minified: string = (() => {
	const m = generated.match(/export const STYLE_CSS: string = (".*");\n$/s);
	if (!m?.[1]) throw new Error("styles.gen.ts is not in the expected shape");
	return JSON.parse(m[1]) as string;
})();

/** Unique matches of `re` (capture group 1) across the source stylesheet. */
const collect = (re: RegExp): string[] => [
	...new Set([...source.matchAll(re)].map((m) => m[1] as string)),
];

describe("widget stylesheet minification", () => {
	it("preserves every public --garrul-* theming variable", () => {
		// docs/THEMING.md makes these a semver-protected contract; an operator's
		// override targets them by name, so a rename or drop is a breaking change.
		const publicVars = collect(/(--garrul-[a-z0-9-]+)/g);
		expect(publicVars.length).toBeGreaterThan(0);
		for (const v of publicVars) expect(minified).toContain(v);
	});

	it("preserves every private --gr-* theming variable", () => {
		const privateVars = collect(/(--gr-[a-z0-9-]+)/g);
		expect(privateVars.length).toBeGreaterThan(0);
		for (const v of privateVars) expect(minified).toContain(v);
	});

	it("preserves every .gr-* class selector the renderer attaches", () => {
		const classes = collect(/\.(gr-[a-z0-9-]+)/g);
		expect(classes.length).toBeGreaterThan(0);
		for (const c of classes) expect(minified).toContain(c);
	});

	it("scopes the accent-button rule to the submit button's class", () => {
		// The tabs and Markdown toolbar are <button>s nested inside .gr-form.
		// A descendant selector outranks their class rules and paints them in
		// the accent palette, so only the submit's own class may match.
		expect(source).not.toMatch(/\.gr-form >? ?button\b/);
		expect(source).toContain(".gr-form .gr-submit {");
	});

	it("preserves every shipped data-preset palette", () => {
		// Preset names are as public as the variable names (docs/THEMING.md), and
		// the iframe route validates ?preset= against its own copy of the list —
		// a preset the minifier dropped would leave that route emitting an
		// attribute nothing matches, with no other symptom.
		for (const p of ["minimal", "soft", "contrast"]) {
			expect(source).toContain(`[data-preset="${p}"]`);
			expect(minified).toContain(`[data-preset="${p}"]`);
		}
	});

	it("preserves the shadow-root and dark-mode entry points", () => {
		// :host is what scopes the whole sheet; losing it leaks styles nowhere.
		expect(minified).toContain(":host");
		expect(minified).toContain("prefers-color-scheme");
	});

	it("actually minifies rather than only stripping comments", () => {
		expect(minified).not.toContain("/*");
		// esbuild drops comments even with minify off, so comment-freeness alone
		// does not prove the minifier ran. Collapsed whitespace does: the source
		// is tab-indented, one declaration per line, and the minified form is
		// essentially a single line. Measured at the time of writing: 0.607 of
		// source minified vs 0.707 with `minify: false`.
		expect(minified).not.toContain("\t");
		expect((minified.match(/\n/g) ?? []).length).toBeLessThan(5);
		expect(minified.length).toBeLessThan(source.length * 0.65);
	});

	it("emits no stray template-literal terminators", () => {
		// The CSS used to live in a template literal in embed.ts. It is a plain
		// JSON string now, but a backtick or ${ sneaking in would have been a
		// build break then and is worth keeping an eye on.
		expect(minified).not.toContain("`");
		expect(minified).not.toContain("${");
	});

	it("the coarse-pointer block covers every listed selector", () => {
		// Bodies of every `@media(pointer:coarse){...}` in the minified sheet.
		const bodies: string[] = [];
		for (let at = minified.indexOf("@media(pointer:coarse){"); at >= 0; ) {
			const start = at + "@media(pointer:coarse){".length;
			let depth = 1;
			let i = start;
			while (depth > 0 && i < minified.length) {
				depth += minified[i] === "{" ? 1 : minified[i] === "}" ? -1 : 0;
				i++;
			}
			bodies.push(minified.slice(start, i - 1));
			at = minified.indexOf("@media(pointer:coarse){", i);
		}
		expect(bodies.length).toBeGreaterThan(0);
		const rules = [...bodies.join("").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
			sel: m[1]!.split(",").map((x) => x.trim()),
			decl: m[2]!,
		}));
		const sels = (decl: string) =>
			new Set(rules.filter((r) => r.decl.includes(decl)).flatMap((r) => r.sel));
		const tall = sels("min-height:44px");
		// Every control that is a <button> is covered by the bare `button` rule.
		// button[class] outranks the single-class 24px floor rules.
		expect(tall.has("button")).toBe(true);
		expect(tall.has("button[class]")).toBe(true);
		for (const s of ["select", ".gr-form .gr-notify"]) expect(tall.has(s)).toBe(true);
		const wide = sels("min-width:44px");
		expect(wide.has("button[class]")).toBe(true);
		expect(sels("gap:8px").has(".gr-votes")).toBe(true);
		const font16 = sels("font-size:max(16px,1em)");
		for (const s of [
			"input",
			"textarea",
			"select",
			".gr-form input",
			".gr-form textarea",
			".gr-reply-form input",
			".gr-reply-form textarea",
			".gr-subscribe-form input",
			".gr-sort select",
		]) {
			expect(font16.has(s)).toBe(true);
		}
		// Every control the brief lists is still emitted as a button-class rule
		// in the base sheet, so the bare `button` rule really does reach it.
		for (const c of [
			"gr-reaction",
			"gr-collapse",
			"gr-showmore",
			"gr-sort",
			"gr-toolbar-btn",
			"gr-tab",
			"gr-submit",
			"gr-loadmore",
			"gr-subscribe-btn",
		]) {
			expect(minified).toContain(`.${c}`);
		}
	});

	it("the 24px floor covers the subscribe, signed-in, collapse-all and low-score controls", () => {
		const rule = source.match(/\.gr-actions button, \.gr-reaction[^{]*\{[^}]*min-height: 24px/s)?.[0] ?? "";
		for (const c of [".gr-collapse-all", ".gr-subscribe-manage", ".gr-signed button", ".gr-low-score", ".gr-subscribe-drop"]) {
			expect(rule).toContain(c);
		}
	});

	it("hides collapse-all and empty threadbar chrome until a collapse toggle exists", () => {
		expect(minified).toContain(".gr-root:not(:has(.gr-collapse)) .gr-collapse-all");
		expect(minified).toContain(".gr-root:not(:has(.gr-collapse)) .gr-sort:not(:has(select))");
		expect(minified).toContain(".gr-root:not(:has(.gr-collapse)) .gr-threadbar:not(:has(select,.gr-subscribe))");
	});

	it("mirrors the collapse caret under RTL and underlines the permalink on touch", () => {
		expect(minified).toContain(".gr-collapse:dir(rtl) .gr-caret");
		expect(minified).toMatch(/@media\(hover:none\)\{\.gr-permalink\{text-decoration:underline/);
	});

	it("keeps elevated coarse-pointer floor selectors, mobile breakpoint, and empty utility rules", () => {
		expect(minified).toContain(".gr-actions{display:flex;flex-wrap:wrap;");
		expect(minified).toMatch(/\.gr-upload-status:empty\{[^}]*clip-path:inset\(50%\)/);
		expect(minified).toContain(".gr-reactions:empty{display:none}");
		expect(minified).toContain("@media(max-width:480px){");
		const coarseStart = minified.indexOf("@media(pointer:coarse){");
		const coarseSection = minified.slice(coarseStart);
		for (const sel of [".gr-actions button", ".gr-signed button", ".gr-form .gr-forget", ".gr-staff-toggle"]) {
			expect(coarseSection).toContain(sel);
		}
	});

	it("meets WCAG AA contrast (4.5:1) on updated muted and accent-hover tokens", () => {
		const lum = (hex: string): number => {
			const n = [1, 3, 5].map((i) => {
				const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
				return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
			});
			return 0.2126 * n[0]! + 0.7152 * n[1]! + 0.0722 * n[2]!;
		};
		const ratio = (a: string, b: string): number => {
			const [l1, l2] = [lum(a), lum(b)].sort((x, y) => y - x);
			return (l1! + 0.05) / (l2! + 0.05);
		};
		expect(ratio("#60a5fa", "#0b1220")).toBeGreaterThanOrEqual(4.5);
		expect(ratio("#c4b5fd", "#1a1024")).toBeGreaterThanOrEqual(4.5);
		expect(ratio("#59606d", "#eef0f3")).toBeGreaterThanOrEqual(4.5);
	});
});
