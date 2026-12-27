import { accessDeniedHtml } from "../../admin-ui/layout";
import { renderAudit, type AuditFilters } from "../../admin-ui/pages/audit";
import { renderCommentDetail } from "../../admin-ui/pages/comment-detail";
import { renderDashboard } from "../../admin-ui/pages/dashboard";
import {
	QUEUE_SHORTCUTS,
	renderQueue,
	type QueueFilters,
} from "../../admin-ui/pages/queue";
import {
	ADMIN_ACTIONS,
	AUDIT_TARGET_KINDS,
	adminBoundedQueueCounts,
	adminBulkApproveAndDismiss,
	adminBulkUpdateCommentStatus,
	adminCommentsByHost,
	adminEditCommentBody,
	adminGetCommentDetail,
	adminInsertAudit,
	adminLatestAuditByTarget,
	adminLatestVerdictByComment,
	adminListAudit,
	adminListComments,
	adminListHosts,
	adminOldestPending,
	adminSpamRate,
	adminStats,
	adminTimeline,
	adminTopCommenters,
	adminTopPosts,
	countModeratorNotesByTarget,
	countOpenReportsByComment,
	deleteModeratorNote,
	getComment,
	getModeratorNote,
	getPost,
	getUser,
	insertModeratorNote,
	invalidateQueueCountsCache,
	isModeratorNoteTarget,
	listModeratorNotes,
	peekCachedQueueCounts,
	setPostClosed,
	upsertPost,
	type AdminAction,
	type AdminAuditFilter,
	type AdminCommentFilter,
	type AdminCommentSort,
	type AuditTargetKind,
	type CommentStatus,
	type ModeratorNoteTarget,
} from "../../db/queries";
import { listCommentUploads } from "../../db/uploads";
import { releaseDeletedImages } from "../../lib/image-sweep";
import { log } from "../../lib/log";
import {
	CURRENT_RENDERER_VERSION,
	renderMarkdown,
	renderMarkdownWithImages,
	validateBody,
} from "../../lib/markdown";
import {
	keepAndResolveReports,
	moderateComment,
	moderateThread,
	pinComment,
	resolveReports,
	type CommentAction,
} from "../../lib/moderation";
import { postModeratorReply } from "../../lib/opbot/reply";
import { checkRateLimit } from "../../lib/ratelimit";
import { loadSettings } from "../../lib/settings";
import { bustSiteFeeds, bustTreeCache } from "../../lib/tree-cache";
import { imageOriginFor, MAX_IMAGES_PER_COMMENT } from "../../lib/uploads";
import { peekCachedLatestVersion } from "../../lib/version-check";
import { fireWebhooks, type WebhookEvent } from "../../lib/webhook";
import {
	adminRouter,
	parseCursor,
	parseDateMs,
	renderPage,
	requireAdmin,
	requireMod,
	tryExecutionCtx,
} from "./middleware";

export const moderationRoutes = adminRouter();

// The dashboard's aggregates, resolved data only (never cache in-flight
// Promises across Workers requests to avoid cross-request I/O errors).
// 7d/30d stay warm for 60s; 90d stays warm for 5m to protect D1 row reads.
type DashboardRange = 7 | 30 | 90;
const DASHBOARD_MEMO_SHORT_MS = 60_000;
const DASHBOARD_MEMO_LONG_MS = 300_000;
type DashboardBaseData = Pick<
	DashboardData,
	"stats" | "oldest_pending" | "by_host" | "open_reported_comments"
>;
type DashboardRangeData = Pick<
	DashboardData,
	"timeline" | "top_posts" | "top_commenters" | "spam_rate"
>;
// Cache range-independent full-table aggregates separately from range-scoped
// metrics so toggling 7d / 30d / 90d never re-runs the whole-table scans.
const dashboardBaseMemo = new WeakMap<
	D1Database,
	{ at: number; data: DashboardBaseData }
>();
const dashboardRangeMemo = new WeakMap<
	D1Database,
	Map<DashboardRange, { at: number; data: DashboardRangeData }>
>();
type DashboardData = Parameters<typeof renderDashboard>[0];

const parseDashboardRange = (raw: string | undefined): DashboardRange =>
	raw === "7" ? 7 : raw === "90" ? 90 : 30;

const loadDashboardBase = async (db: D1Database): Promise<DashboardBaseData> => {
	const now = Date.now();
	const hit = dashboardBaseMemo.get(db);
	if (hit && now - hit.at < DASHBOARD_MEMO_SHORT_MS) return hit.data;
	const [stats, oldestPending, byHost, queueCounts] = await Promise.all([
		adminStats(db),
		adminOldestPending(db),
		adminCommentsByHost(db),
		adminBoundedQueueCounts(db),
	]);
	const data: DashboardBaseData = {
		stats,
		oldest_pending: oldestPending,
		by_host: byHost,
		open_reported_comments: queueCounts.reported,
	};
	dashboardBaseMemo.set(db, { at: Date.now(), data });
	return data;
};

const loadDashboardRange = async (
	db: D1Database,
	range: DashboardRange,
): Promise<DashboardRangeData> => {
	const now = Date.now();
	const ttl = range === 90 ? DASHBOARD_MEMO_LONG_MS : DASHBOARD_MEMO_SHORT_MS;
	let byRange = dashboardRangeMemo.get(db);
	const hit = byRange?.get(range);
	if (hit && now - hit.at < ttl) return hit.data;
	const [timeline, topPosts, topCommenters, spamRate] = await Promise.all([
		adminTimeline(db, range),
		adminTopPosts(db, range, 5),
		adminTopCommenters(db, range, 5),
		adminSpamRate(db, range),
	]);
	const data: DashboardRangeData = {
		timeline,
		top_posts: topPosts,
		top_commenters: topCommenters,
		spam_rate: spamRate,
	};
	if (!byRange) {
		byRange = new Map();
		dashboardRangeMemo.set(db, byRange);
	}
	byRange.set(range, { at: Date.now(), data });
	return data;
};

const loadDashboardData = async (
	db: D1Database,
	range: DashboardRange,
): Promise<DashboardData> => {
	const [base, scoped] = await Promise.all([
		loadDashboardBase(db),
		loadDashboardRange(db, range),
	]);
	return { ...base, ...scoped, range_days: range };
};

moderationRoutes.get("/", async (c) => {
	const user = await requireMod(c);
	if (user instanceof Response) return user;
	const range = parseDashboardRange(c.req.query("range"));
	const [data, updateInfo, { flags, numbers, strings, texts }, queueCounts] = await Promise.all([
		loadDashboardData(c.env.DB, range),
		peekCachedLatestVersion(c.env),
		// The anti-spam summary line reports the resolved heuristic dials, so it
		// has to read them the same way evaluateSpam does.
		loadSettings(c.env),
		peekCachedQueueCounts(c.env.DB),
	]);
	const body = renderDashboard(
		data,
		c.env,
		flags,
		numbers,
		strings,
		texts,
		user.role === "admin",
	);
	return c.html(
		renderPage(c, "Dashboard", body, user, updateInfo, {
			queuePending: queueCounts.pending,
		}),
	);
});

const ALLOWED_BACK_KEYS = new Set([
	"status",
	"reported",
	"q",
	"post_slug",
	"user_id",
	"from",
	"to",
	"host",
	"sort",
	"before",
]);

/**
 * Rebuild a relative `/admin/queue?...` back URL strictly from allowlisted
 * query keys so untrusted `?back=` params can never redirect off-page.
 */
export const sanitizeQueueBackUrl = (raw: string | undefined): string => {
	if (!raw) return "/admin/queue";
	try {
		const u = new URL(raw, "https://garrul.local");
		if (u.origin !== "https://garrul.local" || u.pathname !== "/admin/queue") {
			return "/admin/queue";
		}
		const clean = new URLSearchParams();
		for (const [k, v] of u.searchParams.entries()) {
			if (ALLOWED_BACK_KEYS.has(k) && v.length > 0 && v.length <= 253) {
				clean.set(k, v);
			}
		}
		const qs = clean.toString();
		return qs ? `/admin/queue?${qs}` : "/admin/queue";
	} catch {
		return "/admin/queue";
	}
};

const parseQueueCursor = (
	raw: string | undefined,
	sort: AdminCommentSort,
): { ts: number; id: string } | null => {
	if (!raw || sort === "reported") return null;
	if (sort === "old") {
		return raw.startsWith("old:") ? parseCursor(raw.slice(4)) : null;
	}
	return raw.startsWith("old:") ? null : parseCursor(raw);
};

moderationRoutes.get("/queue", async (c) => {
	const user = await requireMod(c);
	if (user instanceof Response) return user;
	const statusParam = c.req.query("status") ?? "pending";
	const status: CommentStatus | "all" =
		statusParam === "approved" ||
		statusParam === "pending" ||
		statusParam === "spam" ||
		statusParam === "deleted"
			? statusParam
			: "all";

	const q = (c.req.query("q") ?? "").trim();
	const postSlug = (c.req.query("post_slug") ?? "").trim();
	const userId = (c.req.query("user_id") ?? "").trim();
	const fromRaw = c.req.query("from");
	const toRaw = c.req.query("to");
	const fromMs = parseDateMs(fromRaw);
	// "to" is inclusive in the UI but the SQL uses < — push it forward 24h.
	const toMs = parseDateMs(toRaw);
	const toExclusive = toMs != null ? toMs + 86_400_000 : null;
	// DNS hostnames cap at 253 chars; anything longer is junk/noise — drop
	// silently rather than 4xx so a malformed bookmark just falls back to
	// "all domains".
	const hostRaw = (c.req.query("host") ?? "").trim();
	const host = hostRaw.length > 0 && hostRaw.length <= 253 ? hostRaw : "";

	// The "reported" view cuts across statuses (a reported comment may be
	// approved, pending, etc.), so it ignores the status tab.
	const reportedRaw = (c.req.query("reported") ?? "").trim();
	const reported = reportedRaw === "1" || reportedRaw === "true";

	const sortRaw = (c.req.query("sort") ?? "").trim();
	const sort: AdminCommentSort =
		sortRaw === "old"
			? "old"
			: sortRaw === "reported" && reported
				? "reported"
				: "new";

	const cursor = parseQueueCursor(c.req.query("before"), sort);
	const cursorTs = cursor?.ts ?? null;
	const cursorId = cursor?.id ?? null;

	// When the reported view is active, drop the status constraint so reported
	// comments of any status show up together.
	const filter: AdminCommentFilter = {
		status: reported ? "all" : status,
		sort,
	};
	if (q) filter.q = q;
	if (postSlug) filter.post_slug = postSlug;
	if (userId) filter.user_id = userId;
	if (fromMs != null) filter.from = fromMs;
	if (toExclusive != null) filter.to = toExclusive;
	if (host) filter.host = host;
	if (reported) filter.reported = true;

	const rows = await adminListComments(c.env.DB, filter, 51, cursorTs, cursorId);
	const trimmed = rows.slice(0, 50);
	const last = trimmed[trimmed.length - 1];
	const nextCursor =
		sort !== "reported" && rows.length > 50 && last
			? `${sort === "old" ? "old:" : ""}${last.created_at}|${last.id}`
			: null;

	// Everything below is independent of everything else, so it runs as one
	// round of concurrent reads rather than sequential ones.
	const ids = trimmed.map((r) => r.id);
	const [
		latestAudit,
		latestVerdicts,
		// Open-report counts for the visible rows → queue badges. Operator-only;
		// never surfaced in the public payload (avoids a brigading signal).
		reportCounts,
		// Note badges. Two counts per row — the comment and the account that
		// wrote it — deduped to one lookup each, since a queue page is routinely
		// one account posting fifty times.
		commentNoteCounts,
		userNoteCounts,
		hosts,
		updateInfo,
		tabCounts,
		// Surface the per-post close toggle only when the queue is scoped to a
		// single post. A post row may not exist yet (no comments) — treat absent
		// as open so the operator can still pre-close it.
		postState,
	] = await Promise.all([
		adminLatestAuditByTarget(c.env.DB, "comment", ids),
		adminLatestVerdictByComment(c.env.DB, ids),
		countOpenReportsByComment(c.env.DB, ids),
		countModeratorNotesByTarget(c.env.DB, "comment", ids),
		// User-target notes are admin-only to match /admin/users access. Mods
		// neither read nor mutate user-level notes (saves a D1 query too).
		user.role === "admin"
			? countModeratorNotesByTarget(c.env.DB, "user", [
					...new Set(trimmed.map((r) => r.user_id)),
				])
			: Promise.resolve({} as Record<string, number>),
		adminListHosts(c.env.DB),
		peekCachedLatestVersion(c.env),
		adminBoundedQueueCounts(c.env.DB),
		postSlug
			? getPost(c.env.DB, postSlug).then((p) => ({
					slug: postSlug,
					closed: p?.closed ?? false,
				}))
			: null,
	]);
	const filters: QueueFilters = {
		status,
		q,
		post_slug: postSlug,
		user_id: userId,
		from: fromRaw ?? "",
		to: toRaw ?? "",
		host,
		reported,
		sort,
	};
	const currentCursor = cursor
		? `${sort === "old" ? "old:" : ""}${cursor.ts}|${cursor.id}`
		: null;
	return c.html(
		renderPage(
			c,
			"Queue",
			renderQueue(
				trimmed,
				filters,
				nextCursor,
				latestAudit,
				hosts,
				postState,
				reportCounts,
				user.name,
				{ comment: commentNoteCounts, user: userNoteCounts },
				imageOriginFor(c.env),
				user.role === "admin",
				currentCursor,
				tabCounts,
				latestVerdicts,
			),
			user,
			updateInfo,
			{ shortcuts: QUEUE_SHORTCUTS, queuePending: tabCounts.pending },
		),
	);
});

moderationRoutes.get("/comments/:id", async (c) => {
	const user = await requireMod(c);
	if (user instanceof Response) return user;
	const id = c.req.param("id");
	const detail = await adminGetCommentDetail(c.env.DB, id);
	if (!detail) {
		return c.html(accessDeniedHtml(404, "That comment does not exist."), 404);
	}
	const [updateInfo, notes, queueCounts] = await Promise.all([
		peekCachedLatestVersion(c.env),
		listModeratorNotes(c.env.DB, "comment", id),
		peekCachedQueueCounts(c.env.DB),
	]);
	const backUrl = sanitizeQueueBackUrl(c.req.query("back"));
	return c.html(
		renderPage(
			c,
			`Comment ${id.slice(0, 8)}`,
			renderCommentDetail(
				detail,
				user.role === "admin",
				user.name,
				notes,
				user.id,
				imageOriginFor(c.env),
				backUrl,
			),
			user,
			updateInfo,
			{ queuePending: queueCounts.pending },
		),
	);
});

moderationRoutes.get("/audit", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;

	const adminId = (c.req.query("admin_id") ?? "").trim();
	const actionRaw = (c.req.query("action") ?? "").trim();
	const targetKindRaw = (c.req.query("target_kind") ?? "").trim();
	const targetId = (c.req.query("target_id") ?? "").trim();
	const fromRaw = c.req.query("from");
	const toRaw = c.req.query("to");
	const fromMs = parseDateMs(fromRaw);
	const toMs = parseDateMs(toRaw);
	const toExclusive = toMs != null ? toMs + 86_400_000 : null;
	const hostRaw = (c.req.query("host") ?? "").trim();
	const host = hostRaw.length > 0 && hostRaw.length <= 253 ? hostRaw : "";

	const cursor = parseCursor(c.req.query("before"));
	const cursorTs = cursor?.ts ?? null;
	const cursorId = cursor?.id ?? null;

	const validKinds = AUDIT_TARGET_KINDS;
	const kindFilter: AuditTargetKind | undefined = (
		validKinds as ReadonlyArray<string>
	).includes(targetKindRaw)
		? (targetKindRaw as AuditTargetKind)
		: undefined;
	const actionFilter: AdminAction | undefined = (
		ADMIN_ACTIONS as ReadonlyArray<string>
	).includes(actionRaw)
		? (actionRaw as AdminAction)
		: undefined;

	const filter: AdminAuditFilter = {};
	if (adminId) filter.admin_id = adminId;
	if (actionFilter) filter.action = actionFilter;
	if (kindFilter) filter.target_kind = kindFilter;
	if (targetId) filter.target_id = targetId;
	if (fromMs != null) filter.from = fromMs;
	if (toExclusive != null) filter.to = toExclusive;
	if (host) filter.host = host;

	const rows = await adminListAudit(c.env.DB, filter, 51, cursorTs, cursorId);
	const trimmed = rows.slice(0, 50);
	const last = trimmed[trimmed.length - 1];
	const nextCursor =
		rows.length > 50 && last ? `${last.created_at}|${last.id}` : null;

	const hosts = await adminListHosts(c.env.DB);

	const filters: AuditFilters = {
		admin_id: adminId,
		action: actionFilter ?? "",
		target_kind: kindFilter ?? "",
		target_id: targetId,
		from: fromRaw ?? "",
		to: toRaw ?? "",
		host,
	};
	const [updateInfo, queueCounts] = await Promise.all([
		peekCachedLatestVersion(c.env),
		peekCachedQueueCounts(c.env.DB),
	]);
	return c.html(
		renderPage(
			c,
			"Audit",
			renderAudit(
				trimmed,
				filters,
				nextCursor,
				ADMIN_ACTIONS,
				hosts,
				cursorTs != null && cursorId != null,
			),
			user,
			updateInfo,
			{ queuePending: queueCounts.pending },
		),
	);
});

export const AUDIT_EXPORT_PAGE_SIZE = 500;
export const AUDIT_EXPORT_MAX_PAGES = 5;

moderationRoutes.post("/api/audit/export", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;
	const rl = await checkRateLimit(c.req.url, `user:${user.id}`, {
		scope: "audit_export",
		env: c.env,
		config: {
			short: { max: 10, windowSec: 60 },
			long: { max: 60, windowSec: 3600 },
		},
	});
	if (!rl.ok) return c.json({ error: "rate_limited" }, 429);

	const rawBody: unknown = await c.req.json().catch(() => null);
	if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
		return c.json({ error: "invalid_body" }, 400);
	}
	const body = rawBody as {
		admin_id?: unknown;
		action?: unknown;
		target_kind?: unknown;
		target_id?: unknown;
		from?: unknown;
		to?: unknown;
		host?: unknown;
		cursor?: unknown;
		format?: unknown;
	};

	const adminId = typeof body.admin_id === "string" ? body.admin_id.trim() : "";
	const actionRaw = typeof body.action === "string" ? body.action.trim() : "";
	const targetKindRaw =
		typeof body.target_kind === "string" ? body.target_kind.trim() : "";
	const targetId = typeof body.target_id === "string" ? body.target_id.trim() : "";
	const fromRaw = typeof body.from === "string" ? body.from : undefined;
	const toRaw = typeof body.to === "string" ? body.to : undefined;
	const fromMs = parseDateMs(fromRaw);
	const toMs = parseDateMs(toRaw);
	const toExclusive = toMs != null ? toMs + 86_400_000 : null;
	const hostRaw = typeof body.host === "string" ? body.host.trim() : "";
	const host = hostRaw.length > 0 && hostRaw.length <= 253 ? hostRaw : "";
	const cursorRaw = typeof body.cursor === "string" ? body.cursor : undefined;
	const cursor = parseCursor(cursorRaw);
	const cursorTs = cursor?.ts ?? null;
	const cursorId = cursor?.id ?? null;

	const kindFilter: AuditTargetKind | undefined = (
		AUDIT_TARGET_KINDS as ReadonlyArray<string>
	).includes(targetKindRaw)
		? (targetKindRaw as AuditTargetKind)
		: undefined;
	const actionFilter: AdminAction | undefined = (
		ADMIN_ACTIONS as ReadonlyArray<string>
	).includes(actionRaw)
		? (actionRaw as AdminAction)
		: undefined;

	const filter: AdminAuditFilter = {};
	if (adminId) filter.admin_id = adminId;
	if (actionFilter) filter.action = actionFilter;
	if (kindFilter) filter.target_kind = kindFilter;
	if (targetId) filter.target_id = targetId;
	if (fromMs != null) filter.from = fromMs;
	if (toExclusive != null) filter.to = toExclusive;
	if (host) filter.host = host;

	const rows = await adminListAudit(
		c.env.DB,
		filter,
		AUDIT_EXPORT_PAGE_SIZE + 1,
		cursorTs,
		cursorId,
	);
	const trimmed = rows.slice(0, AUDIT_EXPORT_PAGE_SIZE);
	const last = trimmed[trimmed.length - 1];
	const next_cursor =
		rows.length > AUDIT_EXPORT_PAGE_SIZE && last
			? `${last.created_at}|${last.id}`
			: null;

	// Audit every exported page (marking follow-up pages `continued: true`) so
	// a crafted cursor cannot bypass the audit trail.
	await adminInsertAudit(c.env.DB, {
		admin_id: user.id,
		action: "audit.export",
		target_kind: "system",
		target_id: "audit_log",
		reason: null,
		meta: {
			format: body.format === "json" ? "json" : "csv",
			filters: Object.keys(filter),
			continued: cursorTs != null || cursorId != null,
		},
	});

	return c.json({ ok: true, rows: trimmed, next_cursor });
});

// --------------------------- Moderator notes -------------------------------
//
// POST   /admin/api/notes      { target_kind, target_id, body }
// DELETE /admin/api/notes/:id
//
// Internal annotations on a comment or a user. Mod-gated both ways: a note is
// team context, so every mod reads and writes them, and there is no
// owner-private tier the way saved replies have one.
//
// Deletion is author-or-admin, which is deliberately *looser* than the
// owner-only rule on saved replies. A saved reply is a mod's own tool; a note
// is a claim about someone that sits in front of the whole team, so an admin
// has to be able to strike one. Both cases audit.
//
// One target lookup per write, so a typo'd id can't leave a note nothing will
// ever show. The audit row is filed against the *target*, not the note, so
// "someone wrote a note about this" lands in the history the comment and user
// pages already render — with `meta.note_id` and never the body.

export const NOTE_BODY_MAX = 4000;

type NoteBody = { target_kind?: unknown; target_id?: unknown; body?: unknown };

type NoteFields = {
	target_kind: ModeratorNoteTarget;
	target_id: string;
	body: string;
};

export const parseNoteBody = (
	body: NoteBody,
): { ok: true; fields: NoteFields } | { ok: false; error: string } => {
	if (!isModeratorNoteTarget(body.target_kind)) {
		return { ok: false, error: "target_kind_invalid" };
	}
	const target_id =
		typeof body.target_id === "string" ? body.target_id.trim() : "";
	if (target_id.length === 0) {
		return { ok: false, error: "target_required" };
	}
	if (typeof body.body !== "string" || body.body.trim().length === 0) {
		return { ok: false, error: "body_required" };
	}
	if (body.body.length > NOTE_BODY_MAX) {
		return { ok: false, error: "body_too_long" };
	}
	return {
		ok: true,
		fields: { target_kind: body.target_kind, target_id, body: body.body.trim() },
	};
};

moderationRoutes.post("/api/notes", async (c) => {
	const user = await requireMod(c);
	if (user instanceof Response) return user;
	const raw = await c.req.json<NoteBody>().catch(() => null);
	if (!raw) return c.json({ error: "invalid_body" }, 400);
	const parsed = parseNoteBody(raw);
	if (!parsed.ok) return c.json({ error: parsed.error }, 400);
	const { target_kind, target_id, body } = parsed.fields;
	if (target_kind === "user" && user.role !== "admin") {
		return c.json({ error: "not_authorized" }, 403);
	}
	const target =
		target_kind === "comment"
			? await getComment(c.env.DB, target_id)
			: await getUser(c.env.DB, target_id);
	if (!target) return c.json({ error: "target_not_found" }, 404);
	const note = await insertModeratorNote(c.env.DB, {
		target_kind,
		target_id,
		author_id: user.id,
		body,
	});
	await adminInsertAudit(c.env.DB, {
		admin_id: user.id,
		action: "note.create",
		target_kind,
		target_id,
		meta: { note_id: note.id },
	});
	return c.json({ ok: true, id: note.id });
});

moderationRoutes.delete("/api/notes/:id", async (c) => {
	const user = await requireMod(c);
	if (user instanceof Response) return user;
	const id = c.req.param("id");
	const existing = await getModeratorNote(c.env.DB, id);
	if (!existing) return c.json({ error: "not_found" }, 404);
	if (existing.target_kind === "user" && user.role !== "admin") {
		return c.json({ error: "not_authorized" }, 403);
	}
	if (existing.author_id !== user.id && user.role !== "admin") {
		return c.json({ error: "not_author" }, 403);
	}
	const deleted = await deleteModeratorNote(c.env.DB, id);
	if (!deleted) return c.json({ error: "not_found" }, 404);
	await adminInsertAudit(c.env.DB, {
		admin_id: user.id,
		action: "note.delete",
		target_kind: existing.target_kind,
		target_id: existing.target_id,
		// `own` distinguishes a mod tidying their own note from an admin
		// striking someone else's — the reason this route is not owner-only.
		meta: { note_id: id, own: existing.author_id === user.id },
	});
	return c.json({ ok: true, id });
});

// Must stay above the /api/comments/:id routes: Hono matches in registration order, so :id would take "bulk" as a comment id.
const BULK_ACTION_LIMIT = 100;

moderationRoutes.post("/api/comments/bulk", async (c) => {
	const user = await requireMod(c);
	if (user instanceof Response) return user;
	const body = await c.req
		.json<{
			ids?: unknown;
			action?: string;
			reason?: unknown;
			expected_status?: unknown;
		}>()
		.catch(() => null);
	if (!body) return c.json({ error: "invalid_body" }, 400);
	const action = body.action as CommentAction | "approve_and_dismiss" | undefined;
	if (!Array.isArray(body.ids)) {
		return c.json({ error: "invalid_ids" }, 400);
	}
	const ids = (body.ids as unknown[]).filter(
		(x): x is string => typeof x === "string" && x.length > 0,
	);
	if (ids.length === 0) return c.json({ error: "empty_ids" }, 400);
	if (ids.length > BULK_ACTION_LIMIT) {
		return c.json({ error: "too_many" }, 400);
	}
	const reason =
		typeof body.reason === "string"
			? body.reason.trim().slice(0, 300) || null
			: null;
	let expectedStatus: CommentStatus | undefined;
	if (body.expected_status !== undefined) {
		if (
			body.expected_status !== "pending" &&
			body.expected_status !== "approved" &&
			body.expected_status !== "spam" &&
			body.expected_status !== "deleted"
		) {
			return c.json({ error: "invalid_expected_status" }, 400);
		}
		expectedStatus = body.expected_status;
	}
	const execCtx = tryExecutionCtx(c);
	if (action === "approve_and_dismiss") {
		if (expectedStatus !== undefined) {
			return c.json({ error: "expected_status_not_supported" }, 400);
		}
		const res = await adminBulkApproveAndDismiss(c.env.DB, ids, {
			adminId: user.id,
			reason,
		});
		if (res.changed.length || res.resolvedReports.length) {
			invalidateQueueCountsCache(c.env.DB);
		}
		for (const slug of new Set(res.changed.map((r) => r.post_slug))) {
			await bustTreeCache(c.env, c.req.url, slug, undefined, { siteFeeds: false });
		}
		if (res.changed.length) await bustSiteFeeds(c.env, c.req.url);
		if (res.changed.length) {
			fireWebhooks(
				c.env,
				execCtx,
				res.changed.map((r) => ({
					event: "comment.approved" as const,
					comment_id: r.id,
					post_slug: r.post_slug,
					user_id: r.user_id,
					ts: Date.now(),
				})),
			);
		}
		const touched = Array.from(
			new Set([...res.changed.map((r) => r.id), ...res.resolvedReports]),
		);
		return c.json({
			ok: true,
			status: "approved",
			touched,
			unchanged: res.unchanged,
			resolved_reports: res.resolvedReports,
		});
	}
	let newStatus: CommentStatus;
	switch (action) {
		case "approve":
		case "restore":
			newStatus = "approved";
			break;
		case "spam":
			newStatus = "spam";
			break;
		case "delete":
			newStatus = "deleted";
			break;
		case "requeue":
			newStatus = "pending";
			break;
		default:
			return c.json({ error: "invalid_action" }, 400);
	}
	const bulkAction: AdminAction =
		action === "spam"
			? "bulk.spam"
			: action === "delete"
				? "bulk.delete"
				: action === "restore"
					? "bulk.restore"
					: action === "requeue"
						? "bulk.requeue"
						: "bulk.approve";
	// A fixed number of D1 queries at any size (D1 allows 50 per invocation on
	// the Free plan): status + audit in one batch, cache busts on the Cache
	// API, and one webhook endpoint load for every event.
	const { changed, unchanged } = await adminBulkUpdateCommentStatus(
		c.env.DB,
		ids,
		newStatus,
		{
			adminId: user.id,
			action: bulkAction,
			reason,
			...(expectedStatus !== undefined ? { expectedStatus } : {}),
			// Never revive author-deleted rows in a mixed bulk selection.
			allowReviveAuthorDeleted: false,
		},
	);
	if (changed.length) invalidateQueueCountsCache(c.env.DB);
	const touched = changed.map((r) => r.id);
	for (const slug of new Set(changed.map((r) => r.post_slug))) {
		await bustTreeCache(c.env, c.req.url, slug, undefined, { siteFeeds: false });
	}
	if (changed.length) await bustSiteFeeds(c.env, c.req.url);
	if (newStatus === "deleted" && touched.length) {
		const release = releaseDeletedImages(c.env);
		if (execCtx) execCtx.waitUntil(release);
		else await release;
	}
	const webhookEvent: WebhookEvent | null =
		newStatus === "approved"
			? "comment.approved"
			: newStatus === "spam"
				? "comment.spam"
				: newStatus === "deleted"
					? "comment.deleted"
					: null;
	if (webhookEvent && changed.length) {
		fireWebhooks(
			c.env,
			execCtx,
			changed.map((r) => ({
				event: webhookEvent,
				comment_id: r.id,
				post_slug: r.post_slug,
				user_id: r.user_id,
				ts: Date.now(),
			})),
		);
	}
	// Offer bulk Undo only when non-destructive and every changed row shared a
	// single restorable prev_status (never reviving deleted rows).
	let undoPrevStatus: CommentStatus | null = null;
	if (action !== "delete" && action !== "requeue" && changed.length > 0) {
		const prevs = new Set(changed.map((r) => r.prev_status));
		if (prevs.size === 1) {
			const only = changed[0]!.prev_status;
			if (only === "pending" || only === "approved" || only === "spam") {
				undoPrevStatus = only;
			}
		}
	}
	return c.json({
		ok: true,
		status: newStatus,
		touched,
		unchanged,
		resolved_reports: [],
		...(undoPrevStatus ? { undo_prev_status: undoPrevStatus } : {}),
	});
});

// --------------------------- Moderator replies -----------------------------
//
// POST /admin/api/comments/:id/reply
//   { body_md, saved_reply_id?, notify? }
//
// The canonical way a moderator answers a comment from the admin panel. Free
// text is the general case; a saved reply is only a *prefill* of it, which is
// why this route is keyed on the comment being answered rather than on a saved
// reply. `saved_reply_id` is provenance for the audit row and nothing else.
//
// The reply is a child of the target (not a top-level comment), authored by the
// moderator's own user, status=approved — Turnstile and the spam pipeline are
// bypassed because a mod posting under their own name has already vouched for
// the content. Body is always re-rendered through renderMarkdown at post time;
// we never trust stored HTML.
//
// Length is bounded by the *comment* cap (MAX_BODY_CHARS, via validateBody),
// not SAVED_REPLY_BODY_MAX. What we insert here is a comment, so it gets the
// comment's rules; a saved reply's 8k body always fits inside that.

moderationRoutes.post("/api/comments/:id/reply", async (c) => {
	const user = await requireMod(c);
	if (user instanceof Response) return user;
	const body = await c.req
		.json<{
			body_md?: unknown;
			saved_reply_id?: unknown;
			notify?: unknown;
			as_staff?: unknown;
		}>()
		.catch(() => null);
	if (!body) return c.json({ error: "invalid_body" }, 400);

	// Optional, but not coercible: `"false"` and `0` are what a buggy client sends
	// when it means "don't email anyone", and silently reading either as true
	// mails the whole thread. Absent stays absent; anything present must be a
	// real boolean. `as_staff` follows the same rule.
	if (body.notify != null && typeof body.notify !== "boolean") {
		return c.json({ error: "invalid_body" }, 400);
	}
	if (body.as_staff != null && typeof body.as_staff !== "boolean") {
		return c.json({ error: "invalid_body" }, 400);
	}
	if (body.saved_reply_id != null && typeof body.saved_reply_id !== "string") {
		return c.json({ error: "invalid_body" }, 400);
	}

	const res = await postModeratorReply({
		env: c.env,
		executionCtx: tryExecutionCtx(c),
		reqUrl: c.req.url,
		actor: user,
		commentId: c.req.param("id"),
		bodyMd: typeof body.body_md === "string" ? body.body_md : "",
		savedReplyId: body.saved_reply_id,
		notify: body.notify,
		asStaff: body.as_staff,
	});
	if (!res.ok) {
		return res.error === "body_too_long"
			? c.json({ error: res.error, max: res.max }, 400)
			: c.json({ error: res.error }, res.error === "comment_not_found" ? 404 : 400);
	}
	return c.json({ ok: true, id: res.id, notified: res.notified });
});

// POST /admin/api/preview  { body_md } -> { html }
//
// Render markdown for the reply composer without persisting. A saved reply was
// vetted when it was written; ad hoc text is not, and it posts publicly under
// the moderator's own name, so seeing it first matters.
//
// Deliberately not a call to POST /api/v1/preview: that route is anonymous and
// rate-limited to 5 requests / 10s per IP on a shared bucket, which is the
// wrong shape for an authenticated moderator editing a reply. Here requireMod
// is the gate, and the admin middleware's same-origin check comes for free.
//
// Returning HTML for the page to inject is safe for exactly the reason the
// widget's preview is: renderMarkdown is the strict-allowlist sanitizer, and it
// is the same function that produces the stored body_html.
moderationRoutes.post("/api/preview", async (c) => {
	const user = await requireMod(c);
	if (user instanceof Response) return user;
	const body = await c.req.json<{ body_md?: unknown }>().catch(() => null);
	if (!body) return c.json({ error: "invalid_body" }, 400);
	const valid = validateBody(
		typeof body.body_md === "string" ? body.body_md : "",
	);
	if (!valid.ok) {
		return c.json(
			valid.key === "err.body.too_long"
				? { error: "body_too_long", max: valid.max }
				: { error: "body_required" },
			400,
		);
	}
	// No image origin: this previews a moderator reply, and postModeratorReply
	// renders those without images.
	return c.json({ html: renderMarkdown(valid.body) });
});

moderationRoutes.post("/api/comments/:id", async (c) => {
	const user = await requireMod(c);
	if (user instanceof Response) return user;
	const id = c.req.param("id");
	const body = await c.req
		.json<{ action?: string; reason?: string; expected_status?: unknown }>()
		.catch(() => null);
	if (body?.action === "pin" || body?.action === "unpin") {
		const pinned = await pinComment({
			env: c.env,
			reqUrl: c.req.url,
			adminId: user.id,
			commentId: id,
			pin: body.action === "pin",
		});
		if (!pinned.ok) {
			return c.json({ error: pinned.error }, pinned.error === "not_found" ? 404 : 400);
		}
		return c.json({ ok: true, id: pinned.id, pinned: pinned.pinned });
	}
	const execCtx = tryExecutionCtx(c);
	if (body?.action === "spam_thread") {
		const result = await moderateThread({
			env: c.env,
			executionCtx: execCtx,
			reqUrl: c.req.url,
			adminId: user.id,
			commentId: id,
			reason: body.reason ?? null,
		});
		if (!result.ok) {
			return c.json({ error: result.error }, result.error === "not_found" ? 404 : 400);
		}
		invalidateQueueCountsCache(c.env.DB);
		return c.json({ ok: true, id: result.id, touched: result.touched });
	}
	if (body?.action === "approve_and_dismiss") {
		const result = await keepAndResolveReports({
			env: c.env,
			executionCtx: execCtx,
			reqUrl: c.req.url,
			adminId: user.id,
			commentId: id,
			reason: typeof body.reason === "string" ? body.reason.trim().slice(0, 300) || null : null,
		});
		if (!result.ok) {
			if (result.error === "not_found") return c.json({ error: result.error }, 404);
			return c.json({ error: result.error, status: result.currentStatus }, 409);
		}
		invalidateQueueCountsCache(c.env.DB);
		return c.json({
			ok: true,
			id: result.id,
			status: result.status,
			resolved: result.resolved,
		});
	}
	const action = body?.action as CommentAction | undefined;
	if (
		action !== "approve" &&
		action !== "spam" &&
		action !== "delete" &&
		action !== "restore" &&
		action !== "requeue"
	) {
		return c.json({ error: "invalid_action" }, 400);
	}
	let expectedStatus: CommentStatus | undefined;
	if (body?.expected_status !== undefined) {
		if (
			body.expected_status !== "pending" &&
			body.expected_status !== "approved" &&
			body.expected_status !== "spam" &&
			body.expected_status !== "deleted"
		) {
			return c.json({ error: "invalid_expected_status" }, 400);
		}
		expectedStatus = body.expected_status;
	}
	const result = await moderateComment({
		env: c.env,
		executionCtx: execCtx,
		reqUrl: c.req.url,
		adminId: user.id,
		commentId: id,
		action,
		reason: body?.reason ?? null,
		...(expectedStatus !== undefined ? { expectedStatus } : {}),
	});
	if (!result.ok) {
		if (result.error === "status_conflict") {
			return c.json({ error: result.error, status: result.currentStatus }, 409);
		}
		return c.json({ error: result.error }, 404);
	}
	invalidateQueueCountsCache(c.env.DB);
	return c.json({
		ok: true,
		id: result.id,
		status: result.status,
		prev_status: result.prevStatus,
	});
});

// Admin/moderator edit or redaction of a live, pending, or spam comment.
// Refuses deleted comments and enforces optimistic concurrency via optional
// `expected_edited_at`. Audit row records lengths and image count only.
moderationRoutes.patch("/api/comments/:id/body", async (c) => {
	const user = await requireMod(c);
	if (user instanceof Response) return user;
	const id = c.req.param("id");
	const raw = await c.req.json<unknown>().catch(() => null);
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return c.json({ error: "invalid_body" }, 400);
	}
	const body = raw as Record<string, unknown>;
	if (typeof body.body_md !== "string") {
		return c.json({ error: "body_required" }, 400);
	}
	const valid = validateBody(body.body_md);
	if (!valid.ok) {
		return c.json(
			{
				error:
					valid.key === "err.body.too_long"
						? "body_too_long"
						: "body_required",
				...(valid.max != null ? { max: valid.max } : {}),
			},
			400,
		);
	}
	let reason: string | null = null;
	if (body.reason !== undefined && body.reason !== null) {
		if (typeof body.reason !== "string") {
			return c.json({ error: "invalid_body" }, 400);
		}
		reason = body.reason.trim().slice(0, 300) || null;
	}
	let expectedEditedAt: number | null | undefined;
	if (body.expected_edited_at !== undefined) {
		if (
			body.expected_edited_at === null ||
			(typeof body.expected_edited_at === "number" &&
				Number.isInteger(body.expected_edited_at) &&
				body.expected_edited_at >= 0)
		) {
			expectedEditedAt = body.expected_edited_at;
		} else {
			return c.json({ error: "invalid_expected_edited_at" }, 400);
		}
	}
	let detachRemovedImages = true;
	if (body.detach_removed_images !== undefined) {
		if (typeof body.detach_removed_images !== "boolean") {
			return c.json({ error: "invalid_body" }, 400);
		}
		detachRemovedImages = body.detach_removed_images;
	}

	const existing = await getComment(c.env.DB, id);
	if (!existing) {
		return c.json({ error: "not_found" }, 404);
	}
	if (existing.status === "deleted") {
		return c.json({ error: "comment_deleted" }, 409);
	}
	if (user.role !== "admin") {
		const author = await getUser(c.env.DB, existing.user_id);
		if (existing.as_staff === 1 || author?.role === "admin") {
			return c.json({ error: "cannot_edit_admin_comment" }, 403);
		}
	}

	const imageOrigin = imageOriginFor(c.env);
	const rendered = renderMarkdownWithImages(valid.body, { imageOrigin });
	if (imageOrigin && rendered.keys.length > 0) {
		if (rendered.keys.length > MAX_IMAGES_PER_COMMENT) {
			return c.json(
				{ error: "too_many_images", max: MAX_IMAGES_PER_COMMENT },
				400,
			);
		}
		const attached = new Set(
			(await listCommentUploads(c.env.DB, id)).map((u) => u.key),
		);
		if (rendered.keys.some((k) => !attached.has(k))) {
			return c.json({ error: "foreign_image_key" }, 400);
		}
	}
	const result = await adminEditCommentBody({
		db: c.env.DB,
		id,
		adminId: user.id,
		bodyMd: valid.body,
		bodyHtml: rendered.html,
		rendererVersion: CURRENT_RENDERER_VERSION,
		reason,
		...(expectedEditedAt !== undefined ? { expectedEditedAt } : {}),
		detachKeepKeys: detachRemovedImages && imageOrigin ? rendered.keys : null,
	});
	if (!result.ok) {
		if (result.error === "not_found") {
			return c.json({ error: result.error }, 404);
		}
		if (result.error === "edit_conflict") {
			return c.json(
				{ error: result.error, edited_at: result.editedAt },
				409,
			);
		}
		return c.json({ error: result.error }, 409);
	}

	try {
		await bustTreeCache(c.env, c.req.url, result.postSlug);
	} catch (err) {
		log.warn("comment.redact.cache_bust_failed", {
			comment_id: result.id,
			error: err instanceof Error ? err.message : String(err),
		});
	}
	if (result.detachedImages > 0) {
		const execCtx = tryExecutionCtx(c);
		const release = releaseDeletedImages(c.env).catch((err) => {
			log.warn("comment.redact.image_release_failed", {
				comment_id: result.id,
				error: err instanceof Error ? err.message : String(err),
			});
			return 0;
		});
		if (execCtx) execCtx.waitUntil(release);
		else await release;
	}
	return c.json({
		ok: true,
		id: result.id,
		edited_at: result.editedAt,
		edited_by: result.editedBy,
		detached_images: result.detachedImages,
	});
});

// Per-post comment freeze/unfreeze. Flips posts.closed; the lazy thread
// resolver (src/lib/thread.ts) enforces it on the next POST. Mod-gated; the
// admin middleware already applies the same-origin CSRF check.
const POST_SLUG_RE = /^[a-zA-Z0-9_\-./]{1,200}$/;

moderationRoutes.post("/api/posts/close", async (c) => {
	const user = await requireMod(c);
	if (user instanceof Response) return user;
	const body = await c.req
		.json<{ slug?: unknown; closed?: unknown }>()
		.catch(() => null);
	if (!body || typeof body.slug !== "string" || typeof body.closed !== "boolean") {
		return c.json({ error: "invalid_body" }, 400);
	}
	const slug = body.slug.trim();
	if (!slug || !POST_SLUG_RE.test(slug)) {
		return c.json({ error: "invalid_slug" }, 400);
	}
	const closed = body.closed;
	// Ensure a post row exists before flipping — a thread can be pre-closed
	// before its first comment arrives. upsertPost never touches `closed`, so
	// it's safe to create-or-noop here.
	await upsertPost(c.env.DB, slug, null, null);
	await setPostClosed(c.env.DB, slug, closed);
	await adminInsertAudit(c.env.DB, {
		admin_id: user.id,
		action: closed ? "post.close" : "post.open",
		target_kind: "post",
		target_id: slug,
		meta: { post_slug: slug },
	});
	// Bust the cached first page so the closed-state banner reflects immediately
	// for anonymous viewers (the GET payload carries accepting_comments).
	await bustTreeCache(c.env, c.req.url, slug);
	return c.json({ ok: true, slug, closed });
});

// Dismiss (resolve) all open reader reports on a comment. The comment itself
// is moderated via the existing approve/spam/delete actions; this only clears
// the report flags so the comment leaves the "reported" queue. Mod-gated.
moderationRoutes.post("/api/comments/:id/reports/resolve", async (c) => {
	const user = await requireMod(c);
	if (user instanceof Response) return user;
	const id = c.req.param("id");
	const body = await c.req
		.json<{ reason?: unknown }>()
		.catch(() => null);
	const reason =
		typeof body?.reason === "string"
			? body.reason.trim().slice(0, 300) || null
			: null;
	const result = await resolveReports({
		env: c.env,
		adminId: user.id,
		commentId: id,
		reason,
	});
	if (!result.ok) return c.json({ error: result.error }, 404);
	invalidateQueueCountsCache(c.env.DB);
	return c.json({ ok: true, id: result.id, resolved: result.resolved });
});
