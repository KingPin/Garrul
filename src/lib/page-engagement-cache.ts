/**
 * Shared edge cache for anonymous page-level engagement (reactions & votes).
 *
 * Both `GET /api/v1/bootstrap` (including `?view=engagement`) and
 * `GET /api/v1/page-engagement` read through this module so anonymous viewers
 * share one per-colo edge cache entry per `(slug, enabled surfaces)` and skip
 * D1 reads under read spikes.
 *
 * Only non-personalized totals are stored in the cache (`my_reactions` and
 * `my_vote` are never written to or trusted from cached JSON). Signed-in
 * callers bypass the cache completely and read D1 directly so their own state
 * always stays consistent with live totals.
 */
import {
	getPageVote,
	listPageReactions,
	listUserPageReactions,
} from "../db/queries";
import { cacheKey, dropCache, matchCache, putCache } from "./response-cache";
import type { ResolvedFlags } from "./settings";

export const PAGE_ENGAGEMENT_CACHE_TTL = 60; // seconds

export type PageEngagementSurfaces = {
	reactions: boolean;
	votes: boolean;
};

export type CachedPageEngagementTotals = {
	reactions?: Record<string, number>;
	votes?: { score_up: number; score_down: number };
};

export const reactionTotals = (
	rows: { kind: string; count: number }[],
): Record<string, number> => {
	const out: Record<string, number> = {};
	for (const r of rows) out[r.kind] = r.count;
	return out;
};

/**
 * Cache-key Request for anonymous page-engagement totals.
 *
 * Keyed on enabled surfaces (`r`/`v`) so enabling reactions or votes never
 * serves an incomplete entry written before the flag changed.
 */
export const pageEngagementCacheKey = (
	reqUrl: string,
	slug: string,
	surfaces: PageEngagementSurfaces,
): Request =>
	cacheKey(reqUrl, "page-engagement", {
		slug,
		r: surfaces.reactions ? 1 : 0,
		v: surfaces.votes ? 1 : 0,
	});

const SURFACE_COMBOS: readonly PageEngagementSurfaces[] = [
	{ reactions: true, votes: false },
	{ reactions: false, votes: true },
	{ reactions: true, votes: true },
];

/** Drop every active surface combination for `slug` in the handling colo. */
export const bustPageEngagementCache = async (
	reqUrl: string,
	slug: string,
): Promise<void> => {
	await Promise.all(
		SURFACE_COMBOS.map((surfaces) =>
			dropCache(pageEngagementCacheKey(reqUrl, slug, surfaces)),
		),
	);
};

const isNonNegativeFinite = (v: unknown): v is number =>
	typeof v === "number" && Number.isFinite(v) && v >= 0;

/**
 * Reject corrupted or poisoned cached payloads (including any entry that
 * mistakenly carries personalized `my_reactions` or `my_vote` fields).
 */
const isValidCachedTotals = (
	raw: unknown,
	surfaces: PageEngagementSurfaces,
): raw is CachedPageEngagementTotals => {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
	const rec = raw as Record<string, unknown>;
	if ("my_reactions" in rec || "my_vote" in rec) return false;

	if (surfaces.reactions) {
		const reactions = rec.reactions;
		if (!reactions || typeof reactions !== "object" || Array.isArray(reactions)) {
			return false;
		}
		for (const count of Object.values(reactions)) {
			if (!isNonNegativeFinite(count)) return false;
		}
	}

	if (surfaces.votes) {
		const votes = rec.votes;
		if (!votes || typeof votes !== "object" || Array.isArray(votes)) {
			return false;
		}
		const vr = votes as Record<string, unknown>;
		if ("my_vote" in vr) return false;
		if (!isNonNegativeFinite(vr.score_up) || !isNonNegativeFinite(vr.score_down)) {
			return false;
		}
	}

	return true;
};

const formatAnonymousPayload = (
	totals: CachedPageEngagementTotals,
	surfaces: PageEngagementSurfaces,
): Record<string, unknown> => {
	const out: Record<string, unknown> = {};
	if (surfaces.reactions) {
		out.reactions = totals.reactions ?? {};
		out.my_reactions = [];
	}
	if (surfaces.votes && totals.votes) {
		out.votes = {
			score_up: totals.votes.score_up,
			score_down: totals.votes.score_down,
			my_vote: 0,
		};
	}
	return out;
};

/**
 * Load page engagement for `slug`, returning `undefined` when both surfaces
 * are disabled. Anonymous reads share the edge cache across endpoints;
 * signed-in reads bypass the cache to preserve per-user accuracy.
 */
export const loadPageEngagement = async (
	db: D1Database,
	reqUrl: string,
	flags: Pick<ResolvedFlags, "page_reactions_enabled" | "page_votes_enabled">,
	slug: string,
	userId: string | null,
	waitUntil?: (p: Promise<unknown>) => void,
): Promise<Record<string, unknown> | undefined> => {
	const surfaces: PageEngagementSurfaces = {
		reactions: flags.page_reactions_enabled,
		votes: flags.page_votes_enabled,
	};
	if (!surfaces.reactions && !surfaces.votes) return undefined;

	if (userId !== null) {
		const [reactionRows, myReactionSet, voteResult] = await Promise.all([
			surfaces.reactions ? listPageReactions(db, slug) : Promise.resolve(null),
			surfaces.reactions
				? listUserPageReactions(db, slug, userId)
				: Promise.resolve(null),
			surfaces.votes ? getPageVote(db, slug, userId) : Promise.resolve(null),
		]);
		const out: Record<string, unknown> = {};
		if (reactionRows !== null && myReactionSet !== null) {
			out.reactions = reactionTotals(reactionRows);
			out.my_reactions = [...myReactionSet];
		}
		if (voteResult !== null) {
			out.votes = voteResult;
		}
		return out;
	}

	const key = pageEngagementCacheKey(reqUrl, slug, surfaces);
	const hit = await matchCache(key);
	if (hit) {
		try {
			const parsed: unknown = JSON.parse(await hit.text());
			if (isValidCachedTotals(parsed, surfaces)) {
				return formatAnonymousPayload(parsed, surfaces);
			}
		} catch {
			// Corrupt cached entry — fall through to rebuild from D1 and overwrite.
		}
	}

	const [reactionRows, voteTotals] = await Promise.all([
		surfaces.reactions ? listPageReactions(db, slug) : Promise.resolve(null),
		surfaces.votes ? getPageVote(db, slug, null) : Promise.resolve(null),
	]);
	const totals: CachedPageEngagementTotals = {};
	if (reactionRows !== null) totals.reactions = reactionTotals(reactionRows);
	if (voteTotals !== null) {
		totals.votes = {
			score_up: voteTotals.score_up,
			score_down: voteTotals.score_down,
		};
	}

	// Invalidation is best-effort within PAGE_ENGAGEMENT_CACHE_TTL (60s): an
	// anonymous read that started before a write can complete its deferred
	// cache.put after bustPageEngagementCache deletes the key.
	await putCache(
		key,
		JSON.stringify(totals),
		PAGE_ENGAGEMENT_CACHE_TTL,
		waitUntil,
	);
	return formatAnonymousPayload(totals, surfaces);
};
