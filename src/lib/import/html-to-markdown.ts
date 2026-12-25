/**
 * HTML → markdown conversion for comment importers, plus the entity decoder
 * both it and the XML parsers need.
 *
 * This lives in the importer core rather than inside the Disqus adapter, which
 * is where it started and where the umbrella issue (#104) first placed it. The
 * reasoning there was that Disqus is the only source storing HTML bodies, so
 * every other adapter could pass markdown straight through. That turns out to be
 * wrong for Remark42: its `Comment.Orig` (markdown) field is `omitempty`, and
 * all three of Remark42's own importers — Disqus, WordPress and Commento — write
 * only `Text` (HTML) and never `Orig`. So any comment that reached Remark42 by
 * migration exports with no markdown at all, and its adapter needs this
 * converter as a fallback or it imports an empty body.
 *
 * The output is markdown, never HTML: every caller feeds it to `renderMarkdown`
 * from `src/lib/markdown.ts`, which is the strict allowlist. Nothing here is a
 * sanitizer, and it must not be treated as one — it exists to preserve links and
 * paragraph breaks that a bare tag strip would lose.
 */

export const decodeEntities = (s: string): string =>
	s
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)))
		.replace(/&amp;/g, "&");

const MAX_HTML_INPUT_CHARS = 100_000;

const TAG_START_RE = /[A-Za-z/!?]/;

// Linear-time stack-based HTML tag stripper. Replaces the fixed-point regex
// loop (which was O(N^2) on runs of '<' with no closing '>'). A '<' only
// opens a tag when followed in the surviving output by a tag-start char
// ([A-Za-z/!?]), so stray '<3' prose never pairs with a later '->' while
// nested tags like `<scr<script>ipt>` and `<<script>script>` still strip
// completely in one pass.
export const stripTagsRepeatedly = (s: string): string => {
	const out: string[] = [];
	const opens: number[] = [];
	for (let i = 0; i < s.length; i++) {
		const ch = s[i]!;
		if (ch === ">" && opens.length > 0) {
			out.length = opens.pop()!;
		} else {
			if (out.length > 0 && out[out.length - 1] === "<" && TAG_START_RE.test(ch)) {
				opens.push(out.length - 1);
			}
			out.push(ch);
		}
	}
	return out.join("");
};

const encodeMarkdownDestination = (url: string): string =>
	url.replace(/[\s<>()]/g, (ch) =>
		ch === "(" ? "%28" : ch === ")" ? "%29" : encodeURIComponent(ch),
	);

type OpenAnchorScan =
	| { kind: "eof" }
	| { kind: "lt"; index: number }
	| { kind: "end"; index: number; href: string | null };

// Single-pass open-tag attribute scanner for <a> tags. Skips quoted attribute
// values so a literal `>` inside href="https://x.com/?a>b" does not terminate
// the tag early, and captures the first `href` attribute directly (avoiding
// decoy matches like `data-href` or `title='href="..."'`). Quotes inside an
// unquoted value are NOT treated as quote openers.
const scanOpenAnchorTag = (
	html: string,
	lower: string,
	from: number,
): OpenAnchorScan => {
	let i = from;
	let href: string | null = null;
	while (i < html.length) {
		while (i < html.length && /\s/.test(html[i]!)) i++;
		if (i >= html.length) return { kind: "eof" };
		const ch = html[i]!;
		if (ch === ">") return { kind: "end", index: i, href };
		if (ch === "<") return { kind: "lt", index: i };
		if (ch === "/") {
			i++;
			continue;
		}
		const nameStart = i;
		while (i < html.length && !/[\s=></"']/.test(html[i]!)) i++;
		if (i === nameStart) {
			i++;
			continue;
		}
		const name = lower.slice(nameStart, i);
		while (i < html.length && /\s/.test(html[i]!)) i++;
		if (html[i] === "=") {
			i++;
			while (i < html.length && /\s/.test(html[i]!)) i++;
			if (i >= html.length) return { kind: "eof" };
			const vch = html[i]!;
			if (vch === '"' || vch === "'") {
				i++;
				const closeQ = html.indexOf(vch, i);
				if (closeQ === -1) return { kind: "eof" };
				if (name === "href" && href === null) {
					href = html.slice(i, closeQ);
				}
				i = closeQ + 1;
			} else {
				while (i < html.length && !/[\s><]/.test(html[i]!)) i++;
			}
		}
	}
	return { kind: "eof" };
};

// Linear-time <a> → markdown converter using indexOf scans instead of a
// backtracking regex (which can go cubic on repeated unclosed `<a href="..."`
// tokens). Stops immediately once no closing `>` or `</a>` remains.
// ASCII-only lowercasing preserves string length (full `toLowerCase()` expands
// chars like U+0130 `İ` to two code units and drifts slice offsets).
const replaceLinks = (html: string): string => {
	const lower = html.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
	let out = "";
	let pos = 0;
	while (pos < html.length) {
		const start = lower.indexOf("<a", pos);
		if (start === -1) {
			out += html.slice(pos);
			break;
		}
		const after = lower[start + 2];
		if (!after || !/[\s>/]/.test(after)) {
			out += html.slice(pos, start + 2);
			pos = start + 2;
			continue;
		}
		const scan = scanOpenAnchorTag(html, lower, start + 2);
		if (scan.kind === "eof") {
			out += html.slice(pos);
			break;
		}
		if (scan.kind === "lt") {
			out += html.slice(pos, scan.index);
			pos = scan.index;
			continue;
		}
		if (!scan.href) {
			out += html.slice(pos, scan.index + 1);
			pos = scan.index + 1;
			continue;
		}
		const close = lower.indexOf("</a>", scan.index + 1);
		if (close === -1) {
			out += html.slice(pos);
			break;
		}
		const inner = html.slice(scan.index + 1, close);
		const url = decodeEntities(scan.href);
		const safeUrl = encodeMarkdownDestination(url);
		// The label stays entity-encoded here on purpose. Decoding it now
		// turns a literal "&lt;x&gt;" into "<x>", and the tag strip below
		// runs over the whole text — this substitution included — so it
		// would eat the label as though it were markup and leave "[](url)".
		// The single decode at the end of the function covers the label
		// along with everything else.
		const label = stripTagsRepeatedly(inner).trim();
		const replacement = !/^https?:\/\//i.test(url)
			? label
			: label && decodeEntities(label) !== url
				? `[${label}](${safeUrl})`
				: safeUrl;
		out += html.slice(pos, start) + replacement;
		pos = close + 4;
	}
	return out;
};

// Markdown-escape the angle brackets `decodeEntities` just produced.
//
// A source that stores rendered HTML stores the literal text "<span>" as
// "&lt;span&gt;". Decoding recovers "<span>", which is right as *text* and
// wrong as *markdown*: `marked` reads it as a raw HTML tag and the strict
// allowlist in src/lib/markdown.ts then drops it, so the comment silently
// loses the word. A body that was nothing but a tag — a pasted code sample,
// the likeliest place for one — imports as an empty comment.
//
// Escaping here rather than leaving the entities undecoded keeps `body_md`
// idiomatic markdown: an operator editing an imported comment sees `\<span\>`,
// not `&lt;span&gt;`. Both render byte-identically.
//
// Escaping `>` also stops a body that happens to open with "> " from being
// read as a blockquote. Nothing here ever emits a deliberate one — the
// converter strips <blockquote> like every other tag — so there is no
// intentional markup for this to swallow.
//
// The backslash goes first, and it has to: escaping `<` with a backslash is
// only sound if a backslash already in the source is itself escaped. Without
// it "\<script\>" becomes "\\<script\>", which `marked` reads as an escaped
// backslash followed by a *live* tag — the exact loss this function exists to
// prevent, reintroduced by the fix for it. Doubling costs nothing elsewhere:
// `marked` renders "\\" as one backslash, so "C:\path" survives as "C:\path"
// either way, and a source "foo\*bar" now keeps its backslash instead of
// dropping it.
//
// Angle brackets and the escape character, and nothing else. The other
// markdown punctuation is still unescaped, so a literal "*" in the source can
// start emphasis — a fidelity gap, not content loss, and one that belongs
// with the per-source work in #104 rather than here.
const escapeMarkup = (s: string): string =>
	s.replace(/\\/g, "\\\\").replace(/</g, "\\<").replace(/>/g, "\\>");

export const htmlToMarkdown = (html: string): string => {
	if (!html) return "";
	let text = html.slice(0, MAX_HTML_INPUT_CHARS);
	text = replaceLinks(text);
	text = text.replace(/<br\s*\/?>/gi, "\n");
	text = text.replace(/<\/p>/gi, "\n\n");
	text = stripTagsRepeatedly(text);
	// Decode first, then re-escape: the decode is what recovers "&amp;" and
	// friends, and the escape is what stops the angle brackets it produces
	// from being read back as markup by the renderer downstream.
	text = escapeMarkup(decodeEntities(text));
	return text.trim();
};
