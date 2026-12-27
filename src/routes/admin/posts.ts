import { renderPosts, type PostsFilters } from "../../admin-ui/pages/posts";
import {
	adminBoundedCommentCountsByPosts,
	adminBulkSetPostsClosed,
	adminInsertAudit,
	adminListHosts,
	adminListPosts,
	adminMergeOrRenamePost,
	adminUpdatePost,
	getPost,
	MAX_BULK_POST_SLUGS,
	peekCachedQueueCounts,
	type AdminPostsFilter,
	type PostMergeMode,
} from "../../db/queries";
import { allowedPostUrl } from "../../lib/cors";
import { log } from "../../lib/log";
import { bustPageEngagementCache } from "../../lib/page-engagement-cache";
import { checkRateLimit } from "../../lib/ratelimit";
import { PUBLISHED_AT_MAX } from "../../lib/thread";
import { bustSiteFeeds, bustTreeCache } from "../../lib/tree-cache";
import { peekCachedLatestVersion } from "../../lib/version-check";
import {
	adminRouter,
	parseCursor,
	renderPage,
	requireAdmin,
	requireMod,
} from "./middleware";

export const postsRoutes = adminRouter();

const POST_SLUG_RE = /^[a-zA-Z0-9_\-./]{1,200}$/;
const MAX_TITLE_CHARS = 300;
const MAX_URL_CHARS = 2048;

const parseAdminPublishedAt = (
	raw: unknown,
): { ok: true; value: number | null } | { ok: false } => {
	if (raw === null || raw === "") return { ok: true, value: null };
	if (typeof raw === "number") {
		return Number.isFinite(raw) && raw > 0 && raw <= PUBLISHED_AT_MAX
			? { ok: true, value: Math.trunc(raw) }
			: { ok: false };
	}
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (trimmed === "") return { ok: true, value: null };
		const ms = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
			? Date.parse(`${trimmed}T00:00:00Z`)
			: Date.parse(trimmed);
		return Number.isFinite(ms) && ms > 0 && ms <= PUBLISHED_AT_MAX
			? { ok: true, value: Math.trunc(ms) }
			: { ok: false };
	}
	return { ok: false };
};

const isValidHttpUrl = (raw: string): boolean => {
	try {
		const u = new URL(raw);
		return u.protocol === "https:" || u.protocol === "http:";
	} catch {
		return false;
	}
};

postsRoutes.get("/posts", async (c) => {
	const user = await requireMod(c);
	if (user instanceof Response) return user;

	const q = (c.req.query("q") ?? "").trim();
	const closedRaw = (c.req.query("closed") ?? "").trim();
	const closed: PostsFilters["closed"] =
		closedRaw === "yes" || closedRaw === "no" ? closedRaw : "";
	const hostRaw = (c.req.query("host") ?? "").trim();
	const host = hostRaw.length > 0 && hostRaw.length <= 253 ? hostRaw : "";

	const cursor = parseCursor(c.req.query("before"));
	const cursorTs = cursor?.ts ?? null;
	const cursorSlug = cursor?.id ?? null;

	const filter: AdminPostsFilter = {};
	if (q) filter.q = q;
	if (closed) filter.closed = closed;
	if (host) filter.host = host;

	const [rows, hosts, updateInfo, queueCounts] = await Promise.all([
		adminListPosts(c.env.DB, filter, 51, cursorTs, cursorSlug),
		adminListHosts(c.env.DB),
		peekCachedLatestVersion(c.env),
		peekCachedQueueCounts(c.env.DB),
	]);
	const trimmed = rows.slice(0, 50);
	const commentCounts = await adminBoundedCommentCountsByPosts(
		c.env.DB,
		trimmed.map((p) => p.slug),
	);
	const last = trimmed[trimmed.length - 1];
	const nextCursor =
		rows.length > 50 && last ? `${last.created_at}|${last.slug}` : null;

	return c.html(
		renderPage(
			c,
			"Posts",
			renderPosts(
				trimmed,
				{ q, closed, host },
				nextCursor,
				user.role === "admin",
				cursorTs != null && cursorSlug != null,
				hosts,
				commentCounts,
			),
			user,
			updateInfo,
			{ queuePending: queueCounts.pending },
		),
	);
});

postsRoutes.post("/api/posts/bulk-close", async (c) => {
	const user = await requireMod(c);
	if (user instanceof Response) return user;

	const body = await c.req
		.json<{ slugs?: unknown; closed?: unknown }>()
		.catch(() => null);
	if (!body || typeof body.closed !== "boolean" || !Array.isArray(body.slugs)) {
		return c.json({ error: "invalid_body" }, 400);
	}
	if (body.slugs.length === 0) {
		return c.json({ error: "empty_slugs" }, 400);
	}
	if (body.slugs.length > MAX_BULK_POST_SLUGS) {
		return c.json({ error: "too_many" }, 400);
	}
	const slugs: string[] = [];
	for (const raw of body.slugs) {
		if (typeof raw !== "string") return c.json({ error: "invalid_slugs" }, 400);
		const s = raw.trim();
		if (!POST_SLUG_RE.test(s)) return c.json({ error: "invalid_slugs" }, 400);
		slugs.push(s);
	}
	const { changed, unchanged, already_in_state } = await adminBulkSetPostsClosed(
		c.env.DB,
		slugs,
		body.closed,
		{ adminId: user.id },
	);
	try {
		for (const slug of changed) {
			await bustTreeCache(c.env, c.req.url, slug, undefined, { siteFeeds: false });
		}
		if (changed.length > 0) await bustSiteFeeds(c.env, c.req.url);
	} catch (err) {
		log.warn("posts.bulk_close_bust_failed", { error: String(err), count: changed.length });
	}
	return c.json({
		ok: true,
		closed: body.closed,
		touched: changed,
		unchanged,
		already_in_state,
	});
});

postsRoutes.patch("/api/posts", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;

	const body = await c.req
		.json<{
			slug?: unknown;
			title?: unknown;
			url?: unknown;
			published_at?: unknown;
		}>()
		.catch(() => null);
	if (!body) return c.json({ error: "invalid_body" }, 400);

	if (typeof body.slug !== "string" || !POST_SLUG_RE.test(body.slug)) {
		return c.json({ error: "invalid_slug" }, 400);
	}
	const slug = body.slug;

	const patch: {
		title?: string | null;
		url?: string | null;
		published_at?: number | null;
	} = {};

	if (body.title !== undefined) {
		if (body.title === null) {
			patch.title = null;
		} else if (typeof body.title === "string") {
			const t = body.title.trim();
			if (t.length > MAX_TITLE_CHARS) return c.json({ error: "title_too_long" }, 400);
			patch.title = t === "" ? null : t;
		} else {
			return c.json({ error: "invalid_title" }, 400);
		}
	}

	if (body.url !== undefined) {
		if (body.url === null) {
			patch.url = null;
		} else if (typeof body.url === "string") {
			const u = body.url.trim();
			if (u === "") {
				patch.url = null;
			} else if (u.length > MAX_URL_CHARS || !isValidHttpUrl(u)) {
				return c.json({ error: "invalid_url" }, 400);
			} else {
				const allowed = allowedPostUrl(u, c.env.ALLOWED_ORIGINS);
				if (!allowed) return c.json({ error: "url_origin_not_allowed" }, 400);
				patch.url = allowed;
			}
		} else {
			return c.json({ error: "invalid_url" }, 400);
		}
	}

	if (body.published_at !== undefined) {
		const parsed = parseAdminPublishedAt(body.published_at);
		if (!parsed.ok) return c.json({ error: "invalid_published_at" }, 400);
		patch.published_at = parsed.value;
	}

	const existing = await getPost(c.env.DB, slug);
	if (!existing) return c.json({ error: "not_found" }, 404);

	const updated = await adminUpdatePost(c.env.DB, slug, patch);
	if (!updated) return c.json({ error: "not_found" }, 404);

	await adminInsertAudit(c.env.DB, {
		admin_id: user.id,
		action: "post.update",
		target_kind: "post",
		target_id: slug,
		meta: {
			prev: {
				title: existing.title,
				url: existing.url,
				published_at: existing.published_at,
			},
			next: {
				title: updated.title,
				url: updated.url,
				published_at: updated.published_at,
			},
		},
	});
	await bustTreeCache(c.env, c.req.url, slug);
	return c.json({ ok: true, post: updated });
});

// Admin-only post slug migration (rename) and thread merge.
// Supports `dry_run: true` for previewing counts and D1 write budget without
// mutating state or spending the merge rate limit.
postsRoutes.post("/api/posts/merge", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;

	const raw = await c.req.json<unknown>().catch(() => null);
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return c.json({ error: "invalid_body" }, 400);
	}
	const body = raw as Record<string, unknown>;
	if (body.mode !== "rename" && body.mode !== "merge") {
		return c.json({ error: "invalid_mode" }, 400);
	}
	const mode: PostMergeMode = body.mode;

	if (typeof body.from_slug !== "string" || typeof body.to_slug !== "string") {
		return c.json({ error: "invalid_slug" }, 400);
	}
	const fromSlug = body.from_slug.trim();
	const toSlug = body.to_slug.trim();
	if (!POST_SLUG_RE.test(fromSlug) || !POST_SLUG_RE.test(toSlug)) {
		return c.json({ error: "invalid_slug" }, 400);
	}
	if (fromSlug === toSlug) {
		return c.json({ error: "same_slug" }, 400);
	}

	const dryRun = body.dry_run === undefined ? false : body.dry_run;
	if (typeof dryRun !== "boolean") {
		return c.json({ error: "invalid_body" }, 400);
	}

	let reason: string | null = null;
	if (body.reason !== undefined && body.reason !== null) {
		if (typeof body.reason !== "string") {
			return c.json({ error: "invalid_body" }, 400);
		}
		reason = body.reason.trim().slice(0, 300) || null;
	}

	let setToUrl = false;
	let toUrl: string | null | undefined;
	if (body.to_url !== undefined) {
		if (mode === "merge") {
			return c.json({ error: "to_url_only_for_rename" }, 400);
		}
		if (body.to_url === null) {
			setToUrl = true;
			toUrl = null;
		} else if (typeof body.to_url === "string") {
			const u = body.to_url.trim();
			if (u === "") {
				setToUrl = true;
				toUrl = null;
			} else if (u.length > MAX_URL_CHARS || !isValidHttpUrl(u)) {
				return c.json({ error: "invalid_url" }, 400);
			} else {
				const allowed = allowedPostUrl(u, c.env.ALLOWED_ORIGINS);
				if (!allowed) return c.json({ error: "url_origin_not_allowed" }, 400);
				setToUrl = true;
				toUrl = allowed;
			}
		} else {
			return c.json({ error: "invalid_url" }, 400);
		}
	}

	if (!dryRun) {
		// Cap at 4 merges/day × 20k max estimated writes = 80k/day, leaving 20k
		// headroom below the Workers Free Tier 100k D1 writes/day allowance.
		const rl = await checkRateLimit(c.req.url, `user:${user.id}`, {
			scope: "posts_merge",
			env: c.env,
			config: {
				short: { max: 2, windowSec: 60 },
				long: { max: 4, windowSec: 86_400 },
			},
		});
		if (!rl.ok) return c.json({ error: "rate_limited" }, 429);
	}

	const result = await adminMergeOrRenamePost({
		db: c.env.DB,
		adminId: user.id,
		mode,
		fromSlug,
		toSlug,
		...(setToUrl ? { setToUrl: true, toUrl: toUrl ?? null } : {}),
		reason,
		dryRun,
	});
	if (!result.ok) {
		if (
			result.error === "source_not_found" ||
			result.error === "target_not_found"
		) {
			return c.json({ error: result.error }, 404);
		}
		if (result.error === "write_budget_exceeded") {
			return c.json(
				{
					error: result.error,
					estimated_writes: result.estimated_writes,
					max_writes: result.max_writes,
				},
				409,
			);
		}
		return c.json({ error: result.error }, 409);
	}
	if (result.dry_run) {
		return c.json({ ok: true, dry_run: true, impact: result.impact });
	}

	const busts = await Promise.allSettled([
		bustTreeCache(c.env, c.req.url, fromSlug, undefined, { siteFeeds: false }),
		bustTreeCache(c.env, c.req.url, toSlug),
		bustPageEngagementCache(c.req.url, fromSlug),
		bustPageEngagementCache(c.req.url, toSlug),
	]);
	for (const b of busts) {
		if (b.status === "rejected") {
			log.warn("posts.merge_cache_bust_failed", {
				from_slug: fromSlug,
				to_slug: toSlug,
				error: b.reason instanceof Error ? b.reason.message : String(b.reason),
			});
		}
	}

	return c.json({
		ok: true,
		dry_run: false,
		impact: result.impact,
		moved_comments: result.moved_comments,
		unpinned_source: result.unpinned_source,
		moved_subscriptions: result.moved_subscriptions,
		merged_subscriptions: result.merged_subscriptions,
		repointed_notifications: result.repointed_notifications,
		moved_page_reactions: result.moved_page_reactions,
		deduped_page_reactions: result.deduped_page_reactions,
		moved_page_votes: result.moved_page_votes,
		deduped_page_votes: result.deduped_page_votes,
	});
});
