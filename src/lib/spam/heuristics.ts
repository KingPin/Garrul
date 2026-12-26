/**
 * Lightweight, in-core anti-spam heuristics. Pure functions (one DB read for
 * `isFirstComment`); no external dependencies. Each heuristic is independently
 * gated by its env var — when unset, the caller skips it entirely.
 *
 * A `true` flag downgrades the eventual `insertComment` status to `'pending'`.
 * Nothing here 400s the request; flagged comments still land in D1 and appear
 * in the admin queue at /admin/queue?status=pending.
 */

import { constantTimeEqual, hmacHex } from "../hmac";
import {
	checkBlocklist,
	type BlocklistHit,
	type BlocklistTerm,
} from "./blocklist";

// Upper bound on form-token lifetime, applied by verifyFormTimestamp.
// Stops a scripted attacker from minting one token, waiting `minMs`, and
// then reusing it indefinitely. One hour comfortably covers a human
// reading + composing a long reply.
const FORM_TS_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * HMAC-SHA-256 of the timestamp (ms since epoch) using SPAM_FORM_TS_SECRET.
 * Token format: "<ms>.<hex-sig>". Verification recomputes the sig and checks
 * elapsed time against `minMs`.
 *
 * Mint a signed form-render timestamp. The widget submits this back; the
 * server checks that enough wall-clock time has passed before accepting.
 */
export const signFormTimestamp = async (
	nowMs: number,
	secret: string,
): Promise<string> => `${nowMs}.${await hmacHex(secret, String(nowMs))}`;

/**
 * Verify a form-render timestamp token.
 *
 * Returns `{ flag: true }` if the token is missing, malformed, fails HMAC
 * verification, OR the elapsed wall-clock time is below `minMs`. Returns
 * `{ flag: false }` only when the token is genuine AND the human spent at
 * least `minMs` filling the form.
 */
export const verifyFormTimestamp = async (
	token: string | undefined,
	secret: string,
	nowMs: number,
	minMs: number,
): Promise<{ flag: boolean; reason?: string }> => {
	if (!token) return { flag: true, reason: "form_ts.missing" };
	const dot = token.indexOf(".");
	if (dot <= 0) return { flag: true, reason: "form_ts.malformed" };
	const tsRaw = token.slice(0, dot);
	const sigRaw = token.slice(dot + 1);
	const ts = Number.parseInt(tsRaw, 10);
	if (!Number.isFinite(ts)) return { flag: true, reason: "form_ts.malformed" };

	const expected = await hmacHex(secret, String(ts));
	if (!constantTimeEqual(expected, sigRaw)) {
		return { flag: true, reason: "form_ts.bad_sig" };
	}

	const elapsed = nowMs - ts;
	// Negative elapsed = clock skew or replayed-from-future. Treat as flag.
	if (elapsed < 0) return { flag: true, reason: "form_ts.future" };
	if (elapsed < minMs) return { flag: true, reason: "form_ts.too_fast" };
	if (elapsed > FORM_TS_MAX_AGE_MS) {
		return { flag: true, reason: "form_ts.too_old" };
	}
	return { flag: false };
};

/**
 * Count URL-like substrings in the markdown body. Anything matching
 * `http(s)://` or `mailto:` schemes counts — matches the renderer allowlist
 * in src/lib/markdown.ts. Scheme-less domains (e.g. `www.example.com`)
 * are NOT counted; if a spammer relies on the gfm autolinker to make a
 * bare domain clickable, this signal misses it, but the rendered HTML
 * will still go through the strict sanitizer.
 */
const URL_RE = /\b(?:https?:\/\/|mailto:)\S+/gi;
export const countLinks = (bodyMd: string): number => {
	if (!bodyMd) return 0;
	const matches = bodyMd.match(URL_RE);
	return matches ? matches.length : 0;
};

/**
 * True when the author has no approved comment yet. Only `approved` rows
 * count: a still-pending first comment must not vouch for the second, or a
 * held spammer just posts again and goes live. Caller gates on the resolved
 * `spam_first_comment_moderate` setting (or an enabled classifier, which uses
 * this as a feature) before paying the query.
 */
export const isFirstComment = async (
	db: D1Database,
	userId: string,
): Promise<boolean> => {
	const row = await db
		.prepare(`SELECT 1 AS one FROM comments WHERE user_id = ? AND status = 'approved' LIMIT 1`)
		.bind(userId)
		.first<{ one: number } | null>();
	return row == null;
};

export type LocalHeuristicsInput = {
	bodyMd: string;
	authorName: string;
	postUrl: string | null;
	isFirstComment: boolean;
	linkThreshold: number;
	blocklistTerms: readonly BlocklistTerm[];
	firstCommentModerate: boolean;
};

export type LocalHeuristicsResult = {
	linkCount: { count: number; threshold: number; flagged: boolean } | null;
	blocklist: {
		term: string | null;
		field: BlocklistHit["field"] | null;
		flagged: boolean;
	} | null;
	firstComment: { is_first: boolean; flagged: boolean } | null;
	reasons: string[];
	heuristicsRaw: Record<string, unknown>;
};

/**
 * Pure local heuristic evaluation shared by production comment intake and the
 * admin dry-run spam rule tester so both evaluate identical rules.
 */
export const evaluateLocalHeuristics = (
	input: LocalHeuristicsInput,
): LocalHeuristicsResult => {
	const reasons: string[] = [];
	const heuristicsRaw: Record<string, unknown> = {};

	let linkCount: LocalHeuristicsResult["linkCount"] = null;
	if (input.linkThreshold >= 0) {
		const n = countLinks(input.bodyMd);
		const flagged = n > input.linkThreshold;
		linkCount = { count: n, threshold: input.linkThreshold, flagged };
		heuristicsRaw.link_count = { count: n, threshold: input.linkThreshold };
		if (flagged) reasons.push(`link_count:${n}`);
	}

	let blocklist: LocalHeuristicsResult["blocklist"] = null;
	if (input.blocklistTerms.length > 0) {
		const blocked = checkBlocklist(input.blocklistTerms, {
			body_md: input.bodyMd,
			author_name: input.authorName,
			post_url: input.postUrl,
		});
		blocklist = {
			term: blocked?.term ?? null,
			field: blocked?.field ?? null,
			flagged: blocked !== null,
		};
		heuristicsRaw.blocklist = {
			term: blocked?.term ?? null,
			field: blocked?.field ?? null,
		};
		if (blocked) reasons.push(`blocklist:${blocked.field}:${blocked.term}`);
	}

	let firstComment: LocalHeuristicsResult["firstComment"] = null;
	if (input.firstCommentModerate) {
		const flagged = input.isFirstComment;
		firstComment = { is_first: input.isFirstComment, flagged };
		heuristicsRaw.first_comment = { is_first: input.isFirstComment };
		if (flagged) reasons.push("first_comment");
	}

	return { linkCount, blocklist, firstComment, reasons, heuristicsRaw };
};
