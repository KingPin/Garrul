/**
 * Page-level engagement — react / vote on the article itself, no comment.
 *
 *   GET  /api/v1/page-engagement?slug=<slug>
 *        → current totals + the caller's own state, for initial widget render.
 *   POST /api/v1/page-engagement/reactions   { slug, kind }   toggle a reaction
 *   POST /api/v1/page-engagement/votes       { slug, value }  cast/clear a vote
 *
 * Gated behind page_reactions_enabled / page_votes_enabled (both default OFF).
 * Identity mirrors comments/reactions: authed users by session user_id,
 * anonymous viewers by the ip_hash-keyed ghost user, so a repeat click
 * toggles the same row. Shares the per-IP rate-limit bucket.
 *
 * Like comment votes, a successful write does NOT bust any cache — the widget
 * patches the DOM from the returned totals.
 */
import { Hono } from "hono";
import type { Bindings } from "../index";
import {
	castPageVote,
	getPageVote,
	listPageReactions,
	listUserPageReactions,
	togglePageReaction,
	upsertPost,
	type VoteValue,
} from "../db/queries";
import { checkActorEligible, materializeActor } from "../lib/active-user";
import { requireIpHash } from "../lib/ip-hash";
import { checkRateLimit } from "../lib/ratelimit";
import { readSession } from "../lib/session";
import { writeEvent } from "../lib/analytics";
import { loadFlags, loadSettings, reactionKinds } from "../lib/settings";
import { FALLBACK_LOCALE, tFor } from "../i18n";
import type { LocaleVars } from "../lib/locale";

const pageEngagement = new Hono<{ Bindings: Bindings; Variables: LocaleVars }>();

const SLUG_RE = /^[a-zA-Z0-9_\-./]{1,200}$/;

const normalizeValue = (raw: unknown): VoteValue | null => {
	if (raw === 1 || raw === -1 || raw === 0) return raw;
	if (typeof raw === "string") {
		if (raw === "1") return 1;
		if (raw === "-1") return -1;
		if (raw === "0") return 0;
	}
	return null;
};

const validateSlug = (raw: string): string | null => {
	const slug = raw.trim();
	if (!slug || !SLUG_RE.test(slug)) return null;
	return slug;
};

/** Exported for `GET /api/v1/bootstrap`, which folds in this route's GET body. */
export const reactionTotals = (
	rows: { kind: string; count: number }[],
): Record<string, number> => {
	const out: Record<string, number> = {};
	for (const r of rows) out[r.kind] = r.count;
	return out;
};

// -- GET initial state -------------------------------------------------------

pageEngagement.get("/", async (c) => {
	// Shadows the module-level English `t` for the whole handler; the widget
	// renders `json.error` verbatim, so this is what makes the error match the
	// language the rest of the widget is in.
	const t = c.get("t") ?? tFor(FALLBACK_LOCALE);
	const slug = validateSlug(c.req.query("slug") ?? "");
	if (!slug) return c.json({ error: t("err.post.invalid") }, 400);

	const flags = await loadFlags(c.env);
	// Resolve identity only if at least one surface is on AND a session/ghost
	// is cheap to read — but we avoid creating a ghost on a pure GET. Use the
	// session user when present; anonymous viewers get totals only (their own
	// state shows after they first interact).
	const session = await readSession(c);
	const userId = session?.user_id ?? null;

	const out: Record<string, unknown> = {};

	if (flags.page_reactions_enabled) {
		const totals = reactionTotals(await listPageReactions(c.env.DB, slug));
		const mine = userId
			? [...(await listUserPageReactions(c.env.DB, slug, userId))]
			: [];
		out.reactions = totals;
		out.my_reactions = mine;
	}

	if (flags.page_votes_enabled) {
		out.votes = await getPageVote(c.env.DB, slug, userId);
	}

	return c.json(out);
});

// -- POST a reaction ---------------------------------------------------------

type ReactionBody = { slug?: string; kind?: string };

pageEngagement.post("/reactions", async (c) => {
	const t = c.get("t") ?? tFor(FALLBACK_LOCALE);
	const { flags, texts } = await loadSettings(c.env);
	if (!flags.page_reactions_enabled) {
		return c.json({ error: "page_reactions_disabled" }, 403);
	}

	const body = await c.req.json<ReactionBody>().catch(() => null);
	if (!body) return c.json({ error: t("err.internal") }, 400);

	const slug = validateSlug(body.slug ?? "");
	if (!slug) return c.json({ error: t("err.post.invalid") }, 400);
	const kind = (body.kind ?? "").trim();
	// The operator's enabled list, not the whole vocabulary: a kind turned off
	// in Settings has no button, so a POST for it is a script, not a reader.
	// Its stored rows are left alone and still counted on read.
	if (!reactionKinds(texts, "page_reaction_kinds").includes(kind))
		return c.json({ error: "invalid_kind" }, 400);

	const ipHash = await requireIpHash(c);
	if (ipHash instanceof Response) return ipHash;
	const rl = await checkRateLimit(c.req.url, ipHash, {
		scope: "page-reaction",
		env: c.env,
	});
	if (!rl.ok) {
		writeEvent(c.env.ANALYTICS, "ratelimit.hit", {
			outcome: rl.reason ?? null,
			post_slug: slug,
		});
		return c.json({ error: t("err.ratelimit") }, 429);
	}

	const eligible = await checkActorEligible(c, ipHash);
	if (!eligible.ok) return c.json({ error: t("err.banned") }, 403);
	const actor = await materializeActor(c.env.DB, ipHash, eligible);
	if (!actor.ok) return c.json({ error: t("err.banned") }, 403);

	// The post row must exist (FK). Create it lazily — a reader may react
	// before anyone has commented.
	await upsertPost(c.env.DB, slug, null, null);
	const result = await togglePageReaction(c.env.DB, slug, actor.userId, kind);
	const totals = reactionTotals(await listPageReactions(c.env.DB, slug));

	writeEvent(c.env.ANALYTICS, "page_reaction.toggled", {
		post_slug: slug,
		outcome: result.added ? "added" : "removed",
	});

	return c.json({
		ok: true,
		added: result.added,
		reactions: totals,
	});
});

// -- POST a vote -------------------------------------------------------------

type VoteBody = { slug?: string; value?: unknown };

pageEngagement.post("/votes", async (c) => {
	const t = c.get("t") ?? tFor(FALLBACK_LOCALE);
	const flags = await loadFlags(c.env);
	if (!flags.page_votes_enabled) {
		return c.json({ error: "page_votes_disabled" }, 403);
	}

	const body = await c.req.json<VoteBody>().catch(() => null);
	if (!body) return c.json({ error: t("err.internal") }, 400);

	const slug = validateSlug(body.slug ?? "");
	if (!slug) return c.json({ error: t("err.post.invalid") }, 400);
	const value = normalizeValue(body.value);
	if (value === null) return c.json({ error: "invalid_value" }, 400);

	// Downvotes on the page vote follow the same operator switch as comment
	// downvotes — a page vote is a "helpful?" up/down tally.
	if (value === -1 && !flags.downvotes_enabled) {
		return c.json({ error: "downvotes_disabled" }, 403);
	}

	const ipHash = await requireIpHash(c);
	if (ipHash instanceof Response) return ipHash;
	const rl = await checkRateLimit(c.req.url, ipHash, {
		scope: "page-vote",
		env: c.env,
	});
	if (!rl.ok) {
		writeEvent(c.env.ANALYTICS, "ratelimit.hit", {
			outcome: rl.reason ?? null,
			post_slug: slug,
		});
		return c.json({ error: t("err.ratelimit") }, 429);
	}

	const eligible = await checkActorEligible(c, ipHash);
	if (!eligible.ok) return c.json({ error: t("err.banned") }, 403);
	const actor = await materializeActor(c.env.DB, ipHash, eligible);
	if (!actor.ok) return c.json({ error: t("err.banned") }, 403);

	await upsertPost(c.env.DB, slug, null, null);
	const result = await castPageVote(c.env.DB, slug, actor.userId, value);

	writeEvent(c.env.ANALYTICS, "page_vote.cast", {
		post_slug: slug,
		outcome: value === 0 ? "cleared" : value === 1 ? "up" : "down",
	});

	return c.json({
		ok: true,
		score_up: result.score_up,
		score_down: result.score_down,
		my_vote: result.my_vote,
	});
});

export { pageEngagement };
