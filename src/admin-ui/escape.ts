export const escapeHtml = (s: string | null | undefined): string => {
	if (s == null) return "";
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
};

// Embed values as code-safe, HTML-escaped JS string literals so the resulting
// Alpine expression is well-formed and injection-proof regardless of the
// underlying string content (defense in depth: ULIDs are safe today, but the
// typing is just `string`).
//
// JSON.stringify alone is not enough: it leaves `<`, `>`, `/` and the line
// separators U+2028/U+2029 raw, which are unsafe once the literal is embedded
// as executable JS (markup-context breakout / older-JS line terminators). We
// re-encode those as `\uXXXX` escapes — valid inside a JS string and inert —
// then escapeHtml for the surrounding double-quoted attribute.
export const jsLiteral = (s: string): string => escapeHtml(jsLiteralRaw(s));

// The same JS literal *without* the HTML-escaping pass, for values embedded in
// a block that is escapeHtml'd as a whole further out (see the x-data blobs in
// admin-ui/pages/*). Running escapeHtml twice would emit `&amp;quot;`, which
// decodes to the text `&quot;` instead of a quote and breaks the expression.
// Chained single-character replaces rather than one char-class regex with a
// function replacer: the output is byte-identical, but CodeQL's
// js/bad-code-sanitization query only models literal-replacement escaping, so
// the function form gets every jsLiteral flow flagged as unsanitized.
export const formatTs = (ts: number | null | undefined): string =>
	ts == null ? "—" : new Date(ts).toISOString().slice(0, 16).replace("T", " ");

/** Render an explicit UTC `<time datetime="…">` element for HTML tables and metadata. */
export const formatTime = (ts: number | null | undefined): string => {
	if (ts == null) return "—";
	const d = new Date(ts);
	if (Number.isNaN(d.getTime())) return "—";
	const iso = d.toISOString();
	return `<time datetime="${iso}">${iso.slice(0, 16).replace("T", " ")} UTC</time>`;
};

export const jsLiteralRaw = (s: string): string =>
	JSON.stringify(s)
		.replace(/</g, "\\u003c")
		.replace(/>/g, "\\u003e")
		.replace(/\//g, "\\u002f")
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029");
