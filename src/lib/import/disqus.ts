/**
 * Disqus XML adapter.
 *
 * Reads a Disqus comment-export XML file and normalises it for the importer
 * core:
 *
 *   <thread>         → SourceThread  (posts.slug derived from <link> or <id>)
 *   <post>           → SourceComment (body HTML converted to markdown, then
 *                       re-rendered through the allowlist by the core —
 *                       Disqus' raw HTML is never stored)
 *   <post>/<author>  → SourceAuthor  (users.provider='anon')
 *   <post>/<parent>  → parent_source_id, resolved by Disqus dsq:id
 *
 * Disqus is the only supported source that stores comment bodies as HTML with
 * no markdown alongside, so it is the one adapter whose main path runs through
 * `htmlToMarkdown`. (Remark42 uses the same converter, but only as a fallback.)
 *
 * `parseDisqusXml` returns the Disqus-native shape and is tested directly;
 * `DISQUS_ADAPTER.parse` maps that onto the core's normalised shape.
 */
import {
	type ImportAdapter,
	type ImportOptions,
	type ImportPlan,
	MAX_IMPORT_BYTES,
	type SourceExport,
	runImport,
} from "./core";
import { decodeEntities, htmlToMarkdown } from "./html-to-markdown";

export type DisqusThread = {
	dsq_id: string;
	link: string | null;
	title: string | null;
	created_at: number;
	is_closed: boolean;
};

export type DisqusAuthor = {
	name: string;
	email: string | null;
	is_anonymous: boolean;
};

export type DisqusPost = {
	dsq_id: string;
	thread_dsq_id: string;
	parent_dsq_id: string | null;
	created_at: number;
	is_deleted: boolean;
	is_spam: boolean;
	message_html: string;
	author: DisqusAuthor;
};

export type DisqusExport = {
	threads: DisqusThread[];
	posts: DisqusPost[];
};

const stripCdata = (s: string): string => {
	const m = s.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
	return m ? m[1]! : s;
};

const isTagBoundary = (ch: string | undefined): boolean =>
	ch === undefined || ch === ">" || ch === "/" || ch === " " || ch === "\t" || ch === "\n" || ch === "\r";

// Linear-time, CDATA-aware XML tag scanner. Skips `<![CDATA[...]]>` blocks
// completely so literal `</post>`, `</message>`, or spoofed `<post dsq:id=…>`
// text inside a comment body cannot truncate or split structural elements.
const scanXmlTags = (
	xml: string,
	tag: string,
	limit = Number.POSITIVE_INFINITY,
): { open: string; inner: string }[] => {
	const out: { open: string; inner: string }[] = [];
	const openToken = `<${tag}`;
	const closeToken = `</${tag}>`;
	let i = 0;
	while (i < xml.length && out.length < limit) {
		if (xml.startsWith("<![CDATA[", i)) {
			const cdataEnd = xml.indexOf("]]>", i + 9);
			if (cdataEnd === -1) break;
			i = cdataEnd + 3;
			continue;
		}
		const lt = xml.indexOf("<", i);
		if (lt === -1) break;
		if (xml.startsWith("<![CDATA[", lt)) {
			const cdataEnd = xml.indexOf("]]>", lt + 9);
			if (cdataEnd === -1) break;
			i = cdataEnd + 3;
			continue;
		}
		if (
			!xml.startsWith(openToken, lt) ||
			!isTagBoundary(xml[lt + openToken.length])
		) {
			i = lt + 1;
			continue;
		}
		const openEnd = xml.indexOf(">", lt + openToken.length);
		if (openEnd === -1) break;
		const open = xml.slice(lt, openEnd + 1);
		if (open.endsWith("/>")) {
			i = openEnd + 1;
			continue;
		}
		// Scan forward for matching </tag>, skipping CDATA sections.
		let j = openEnd + 1;
		let closeAt = -1;
		while (j < xml.length) {
			const nextLt = xml.indexOf("<", j);
			if (nextLt === -1) break;
			if (xml.startsWith("<![CDATA[", nextLt)) {
				const cdataEnd = xml.indexOf("]]>", nextLt + 9);
				if (cdataEnd === -1) break;
				j = cdataEnd + 3;
				continue;
			}
			if (xml.startsWith(closeToken, nextLt)) {
				closeAt = nextLt;
				break;
			}
			j = nextLt + 1;
		}
		if (closeAt === -1) break;
		out.push({ open, inner: xml.slice(openEnd + 1, closeAt) });
		i = closeAt + closeToken.length;
	}
	return out;
};

const findSelfClosingTag = (xml: string, tag: string): string | null => {
	const openToken = `<${tag}`;
	let i = 0;
	while (i < xml.length) {
		const lt = xml.indexOf("<", i);
		if (lt === -1) return null;
		if (xml.startsWith("<![CDATA[", lt)) {
			const cdataEnd = xml.indexOf("]]>", lt + 9);
			if (cdataEnd === -1) return null;
			i = cdataEnd + 3;
			continue;
		}
		if (
			xml.startsWith(openToken, lt) &&
			isTagBoundary(xml[lt + openToken.length])
		) {
			const openEnd = xml.indexOf(">", lt + openToken.length);
			if (openEnd === -1) return null;
			return xml.slice(lt, openEnd + 1);
		}
		i = lt + 1;
	}
	return null;
};

const innerText = (xml: string, tag: string): string | null => {
	const found = scanXmlTags(xml, tag, 1)[0];
	if (!found) return null;
	return decodeEntities(stripCdata(found.inner.trim()));
};

const attr = (xml: string, key: string): string | null => {
	const re = new RegExp(`${key}\\s*=\\s*"([^"]*)"`);
	const m = xml.match(re);
	return m ? decodeEntities(m[1]!) : null;
};

const dsqId = (tag: string): string | null => attr(tag, "dsq:id");

const parseIso = (s: string | null): number => {
	if (!s) return Date.now();
	const t = Date.parse(s);
	return Number.isFinite(t) ? t : Date.now();
};

const findAll = (xml: string, tag: string): { open: string; inner: string }[] =>
	scanXmlTags(xml, tag);

export const parseDisqusXml = (xml: string): DisqusExport => {
	if (xml.length > MAX_IMPORT_BYTES) {
		throw new Error(`disqus xml too large: ${xml.length} > ${MAX_IMPORT_BYTES}`);
	}

	const threads: DisqusThread[] = [];
	for (const { open, inner } of findAll(xml, "thread")) {
		const id = dsqId(open);
		if (!id) continue;
		threads.push({
			dsq_id: id,
			link: innerText(inner, "link"),
			title: innerText(inner, "title"),
			created_at: parseIso(innerText(inner, "createdAt")),
			// Absent on old exports, and absent means open — the same default
			// `posts.closed` carries.
			is_closed: innerText(inner, "isClosed") === "true",
		});
	}

	const posts: DisqusPost[] = [];
	for (const { open, inner } of findAll(xml, "post")) {
		const id = dsqId(open);
		if (!id) continue;
		const threadOpen = findSelfClosingTag(inner, "thread");
		const parentOpen = findSelfClosingTag(inner, "parent");
		const thread_dsq_id = threadOpen ? dsqId(threadOpen) : null;
		if (!thread_dsq_id) continue;
		const parent_dsq_id = parentOpen ? dsqId(parentOpen) : null;

		const message_html = innerText(inner, "message") ?? "";
		const created_at = parseIso(innerText(inner, "createdAt"));
		const isDeleted = innerText(inner, "isDeleted") === "true";
		const isSpam = innerText(inner, "isSpam") === "true";

		const authorTag = scanXmlTags(inner, "author", 1)[0];
		const author: DisqusAuthor = authorTag
			? {
					name: innerText(authorTag.inner, "name") ?? "anonymous",
					email: innerText(authorTag.inner, "email"),
					is_anonymous:
						innerText(authorTag.inner, "isAnonymous") === "true",
				}
			: { name: "anonymous", email: null, is_anonymous: true };

		posts.push({
			dsq_id: id,
			thread_dsq_id,
			parent_dsq_id,
			created_at,
			is_deleted: isDeleted,
			is_spam: isSpam,
			message_html,
			author,
		});
	}

	return { threads, posts };
};

export const DISQUS_ADAPTER: ImportAdapter = {
	source: "disqus",
	slugFallbackPrefix: "disqus-",
	parse(input: string): SourceExport {
		const parsed = parseDisqusXml(input);
		return {
			threads: parsed.threads.map((t) => ({
				source_id: t.dsq_id,
				link: t.link,
				title: t.title,
				created_at: t.created_at,
				// A thread the forum closed imports as a closed page. Disqus
				// exports no per-comment edit timestamp and no author ban state,
				// so `edited_at` and `is_banned` stay unset here — the core's
				// defaults are the honest answer, not a lossy one.
				closed: t.is_closed,
			})),
			comments: parsed.posts.map((p) => ({
				source_id: p.dsq_id,
				thread_source_id: p.thread_dsq_id,
				parent_source_id: p.parent_dsq_id,
				created_at: p.created_at,
				// Deleted wins over spam: a comment Disqus flagged and then
				// removed is gone either way, and the two flags are independent
				// booleans there, so something has to break the tie. Disqus never
				// yields 'pending' — the export's <isApproved> is not read, so a
				// comment sitting in a Disqus moderation queue still imports as
				// approved, exactly as it did before the status field existed.
				status: p.is_deleted ? "deleted" : p.is_spam ? "spam" : "approved",
				body_md: htmlToMarkdown(p.message_html),
				author: p.author,
			})),
		};
	},
};

export const runDisqusImport = (
	db: D1Database,
	xml: string,
	secret: string,
	opts: ImportOptions = {},
): Promise<ImportPlan> => runImport(db, DISQUS_ADAPTER, xml, secret, opts);
