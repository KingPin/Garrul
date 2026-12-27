import { renderPosts, type PostsFilters } from "../../admin-ui/pages/posts";
import {
	adminInsertAudit,
	adminListPosts,
	adminUpdatePost,
	getPost,
	peekCachedQueueCounts,
	type AdminPostsFilter,
} from "../../db/queries";
import { allowedPostUrl } from "../../lib/cors";
import { PUBLISHED_AT_MAX } from "../../lib/thread";
import { bustTreeCache } from "../../lib/tree-cache";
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

	const cursor = parseCursor(c.req.query("before"));
	const cursorTs = cursor?.ts ?? null;
	const cursorSlug = cursor?.id ?? null;

	const filter: AdminPostsFilter = {};
	if (q) filter.q = q;
	if (closed) filter.closed = closed;

	const [rows, updateInfo, queueCounts] = await Promise.all([
		adminListPosts(c.env.DB, filter, 51, cursorTs, cursorSlug),
		peekCachedLatestVersion(c.env),
		peekCachedQueueCounts(c.env.DB),
	]);
	const trimmed = rows.slice(0, 50);
	const last = trimmed[trimmed.length - 1];
	const nextCursor =
		rows.length > 50 && last ? `${last.created_at}|${last.slug}` : null;

	return c.html(
		renderPage(
			c,
			"Posts",
			renderPosts(
				trimmed,
				{ q, closed },
				nextCursor,
				user.role === "admin",
				cursorTs != null && cursorSlug != null,
			),
			user,
			updateInfo,
			{ queuePending: queueCounts.pending },
		),
	);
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
