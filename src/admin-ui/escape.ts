export const escapeHtml = (s: string | null | undefined): string => {
	if (s == null) return "";
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
};

/**
 * Only allow `https://` URLs for rendered `<img src>` avatars so `img-src 'self' https:`
 * is honored and `data:`/`javascript:`/`http:` URLs fall back to identicons.
 */
export const isHttpsUrl = (u: string | null | undefined): u is string =>
	typeof u === "string" && /^https:\/\//i.test(u);

/** Render an explicit UTC `<time datetime="…">` element for HTML tables and metadata. */
export const formatTime = (ts: number | null | undefined): string => {
	if (ts == null) return "—";
	const d = new Date(ts);
	if (Number.isNaN(d.getTime())) return "—";
	const iso = d.toISOString();
	return `<time datetime="${iso}">${iso.slice(0, 16).replace("T", " ")} UTC</time>`;
};

/**
 * Serialize a JSON config payload safely for a double-quoted HTML `data-config`
 * attribute (`escapeHtml` escapes `&`, `<`, `>`, `"`, and `'`).
 */
export const dataConfig = (value: unknown): string =>
	escapeHtml(
		JSON.stringify(value)
			.replace(/\u2028/g, "\\u2028")
			.replace(/\u2029/g, "\\u2029"),
	);

export const jsLiteral = (s: string): string => escapeHtml(jsLiteralRaw(s));

export const jsLiteralRaw = (s: string): string =>
	JSON.stringify(s)
		.replace(/</g, "\\u003c")
		.replace(/>/g, "\\u003e")
		.replace(/\//g, "\\u002f")
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029");
