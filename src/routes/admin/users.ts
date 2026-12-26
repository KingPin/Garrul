import { accessDeniedHtml } from "../../admin-ui/layout";
import {
	renderSubscriptions,
	type SubscriptionsFilters,
} from "../../admin-ui/pages/subscriptions";
import { renderUserDetail } from "../../admin-ui/pages/user-detail";
import { renderUsers, type UsersFilters } from "../../admin-ui/pages/users";
import {
	adminBoundedCommentCountsByUsers,
	adminGetSubscription,
	adminGetUserDetail,
	adminInsertAudit,
	adminListHosts,
	adminListSubscriptions,
	adminListUsers,
	adminPruneUnconfirmedSubscriptions,
	adminRotateSubscriptionConfirmToken,
	countActiveAdmins,
	exportUserData,
	getPost,
	getUser,
	isUserRole,
	listModeratorNotes,
	MAX_PRUNE_UNCONFIRMED_SUBS,
	peekCachedQueueCounts,
	markSubscriptionUnsubscribed,
	PRUNE_UNCONFIRMED_AGE_DAYS,
	setUserRole,
	type AdminAction,
	type AdminUsersFilter,
	type UserRole,
} from "../../db/queries";
import { FALLBACK_LOCALE, tFor } from "../../i18n";
import { isActiveUser } from "../../lib/active-user";
import { renderConfirmEmailHtml } from "../../lib/digest";
import { sendEmail } from "../../lib/email";
import { confirmSendBudgets, reserveSend } from "../../lib/email-budget";
import { banUser, eraseUser } from "../../lib/moderation";
import { fillSubject, subjectTitle } from "../../lib/post-title";
import { publicBaseUrl } from "../../lib/public-base";
import { checkRateLimit } from "../../lib/ratelimit";
import { revokeOtherSessions, revokeUserSessions } from "../../lib/session";
import { loadNumbers } from "../../lib/settings";
import {
	EXPORT_QUERY_BUDGET,
	exportQueryCost,
	exportStream,
	siteExportCsv,
	siteExportJson,
	type ExportCounts,
} from "../../lib/site-export";
import { imageOriginFor } from "../../lib/uploads";
import { peekCachedLatestVersion } from "../../lib/version-check";
import {
	adminRouter,
	parseCursor,
	parseTriState,
	renderPage,
	requireAdmin,
	tryExecutionCtx,
} from "./middleware";

export const usersRoutes = adminRouter();

const USER_PROVIDERS = new Set(["github", "google", "facebook", "x", "discord", "anon", "owner"]);
const USER_DETAIL_LIMIT = 50;

usersRoutes.get("/users", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;
	const q = (c.req.query("q") ?? "").trim();
	const roleRaw = (c.req.query("role") ?? "").trim();
	const role: UsersFilters["role"] = isUserRole(roleRaw) ? roleRaw : "";
	const banned = parseTriState(c.req.query("banned"));
	const providerRaw = (c.req.query("provider") ?? "").trim();
	const provider = USER_PROVIDERS.has(providerRaw) ? providerRaw : "";
	const cursor = parseCursor(c.req.query("before"));
	const cursorTs = cursor?.ts ?? null;
	const cursorId = cursor?.id ?? null;

	const dbFilter: AdminUsersFilter = {};
	if (q) dbFilter.q = q;
	if (role) dbFilter.role = role;
	if (banned === "yes") dbFilter.banned = true;
	else if (banned === "no") dbFilter.banned = false;
	if (provider) dbFilter.provider = provider;
	const rows = await adminListUsers(c.env.DB, dbFilter, 51, cursorTs, cursorId);
	const trimmed = rows.slice(0, 50);
	const last = trimmed[trimmed.length - 1];
	const nextCursor =
		rows.length > 50 && last ? `${last.created_at}|${last.id}` : null;
	const [commentCounts, updateInfo, queueCounts] = await Promise.all([
		adminBoundedCommentCountsByUsers(
			c.env.DB,
			trimmed.map((u) => u.id),
		),
		peekCachedLatestVersion(c.env),
		peekCachedQueueCounts(c.env.DB),
	]);
	const filters: UsersFilters = { q, role, banned, provider };
	return c.html(
		renderPage(
			c,
			"Users",
			renderUsers(
				trimmed,
				filters,
				nextCursor,
				user.id,
				cursorTs != null && cursorId != null,
				commentCounts,
			),
			user,
			updateInfo,
			{ queuePending: queueCounts.pending },
		),
	);
});

usersRoutes.get("/users/:id", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;
	const id = c.req.param("id");
	const cursor = parseCursor(c.req.query("before"));
	const cursorTs = cursor?.ts ?? null;
	const cursorId = cursor?.id ?? null;

	const detail = await adminGetUserDetail(
		c.env.DB,
		id,
		USER_DETAIL_LIMIT,
		cursorTs,
		cursorId,
	);
	if (!detail) {
		return c.html(accessDeniedHtml(404, "That user does not exist."), 404);
	}
	const [updateInfo, notes, queueCounts] = await Promise.all([
		peekCachedLatestVersion(c.env),
		listModeratorNotes(c.env.DB, "user", id),
		peekCachedQueueCounts(c.env.DB),
	]);
	return c.html(
		renderPage(
			c,
			detail.user.name,
			renderUserDetail(
				detail,
				user,
				notes,
				imageOriginFor(c.env),
				cursorTs != null && cursorId != null,
			),
			user,
			updateInfo,
			{ queuePending: queueCounts.pending },
		),
	);
});

usersRoutes.get("/subscriptions", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;
	const q = (c.req.query("q") ?? "").trim();
	const postSlug = (c.req.query("post_slug") ?? "").trim();
	const confirmed = parseTriState(c.req.query("confirmed"));
	const unsubscribed = parseTriState(c.req.query("unsubscribed"));
	const hostRaw = (c.req.query("host") ?? "").trim();
	const host = hostRaw.length > 0 && hostRaw.length <= 253 ? hostRaw : "";

	const filter: Parameters<typeof adminListSubscriptions>[1] = {};
	if (q) filter.q = q;
	if (postSlug) filter.post_slug = postSlug;
	if (confirmed === "yes") filter.confirmed = true;
	if (confirmed === "no") filter.confirmed = false;
	if (unsubscribed === "yes") filter.unsubscribed = true;
	if (unsubscribed === "no") filter.unsubscribed = false;
	if (host) filter.host = host;

	const limit = 50;
	const cursor = parseCursor(c.req.query("before"));
	const cursorCreatedAt = cursor?.ts ?? null;
	const cursorId = cursor?.id ?? null;

	const rows = await adminListSubscriptions(
		c.env.DB,
		filter,
		limit + 1,
		cursorCreatedAt,
		cursorId,
	);
	let nextCursor: string | null = null;
	if (rows.length > limit) {
		const last = rows[limit - 1];
		if (last) nextCursor = `${last.created_at}|${last.id}`;
		rows.length = limit;
	}

	const filters: SubscriptionsFilters = {
		q,
		post_slug: postSlug,
		confirmed,
		unsubscribed,
		host,
	};
	const [hosts, updateInfo, queueCounts] = await Promise.all([
		adminListHosts(c.env.DB),
		peekCachedLatestVersion(c.env),
		peekCachedQueueCounts(c.env.DB),
	]);
	return c.html(
		renderPage(
			c,
			"Subscriptions",
			renderSubscriptions(
				rows,
				filters,
				nextCursor,
				hosts,
				cursorCreatedAt != null && cursorId != null,
			),
			user,
			updateInfo,
			{ queuePending: queueCounts.pending },
		),
	);
});

usersRoutes.post("/api/users/:id", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;
	const id = c.req.param("id");
	const body = await c.req
		.json<{ banned?: boolean; reason?: string; from_comment?: unknown }>()
		.catch(() => null);
	if (!body || typeof body.banned !== "boolean") {
		return c.json({ error: "invalid_body" }, 400);
	}
	const result = await banUser({
		env: c.env,
		adminId: user.id,
		userId: id,
		banned: body.banned,
		fromComment:
			typeof body.from_comment === "string" ? body.from_comment : null,
		reason: body.reason ?? null,
	});
	if (!result.ok) {
		return c.json(
			{ error: result.error },
			result.error === "not_found" ? 404 : 400,
		);
	}
	return c.json({ ok: true, id: result.id, banned: result.banned });
});

/**
 * Kill every session the target user holds — the remedy for a stolen or
 * leaked cookie, which the 30-day sliding TTL otherwise keeps alive with no
 * kill switch. Non-destructive: the user just signs in again. Targeting
 * yourself means "sign out everywhere else" — the revocation epoch would
 * take the session making this request with it, so the caller's browser is
 * handed a fresh session that postdates the stamp.
 */
usersRoutes.post("/api/users/:id/revoke-sessions", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;
	const id = c.req.param("id");
	const target = await getUser(c.env.DB, id);
	if (!target) return c.json({ error: "not_found" }, 404);
	if (target.id === user.id) {
		await revokeOtherSessions(c, user.id);
	} else {
		await revokeUserSessions(c.env, target.id);
	}
	await adminInsertAudit(c.env.DB, {
		admin_id: user.id,
		action: "user.revoke_sessions",
		target_kind: "user",
		target_id: target.id,
	});
	return c.json({ ok: true, self: target.id === user.id });
});

/**
 * Everything the instance holds about one user, as a JSON download — the
 * mechanism behind a GDPR Art. 15 (access) / Art. 20 (portability) request.
 * See `docs/compliance/dsar-runbook.md` for the process around it.
 *
 * A POST (protected by the admin middleware's strict `Origin` gate) so
 * cross-site, same-site sibling subdomain, and commenter-link clicks cannot
 * trigger D1 reads or audit-log writes.
 *
 * The file contains the subject's `ip_hash` and comment bodies in the clear.
 * It is a personal-data export by construction — handle the download itself as
 * carefully as a D1 dump.
 */
usersRoutes.post("/api/users/:id/export", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;
	const id = c.req.param("id");
	const data = await exportUserData(c.env.DB, id);
	if (!data) return c.json({ error: "not_found" }, 404);

	// Record that an export happened, never what was in it — an audit row that
	// echoed the payload would recreate the personal data it is auditing.
	await adminInsertAudit(c.env.DB, {
		admin_id: user.id,
		action: "user.export",
		target_kind: "user",
		target_id: id,
		reason: null,
		meta: {
			comments: data.comments.length,
			reports_filed: data.reports_filed.length,
			subscriptions: data.subscriptions.length,
		},
	});

	// The id is a ULID in practice, but it arrives from the URL — clamp it to
	// the safe set rather than trusting that, so nothing can smuggle a quote or
	// a newline into the header.
	const safeId = id.replace(/[^A-Za-z0-9_-]/g, "") || "user";
	// `c.body`, not `new Response` — a raw Response drops the headers the admin
	// middleware prepared with `c.header()` (CSP, nosniff, frame-options,
	// referrer-policy), the same trap `lib/cors.ts` backfills around.
	return c.body(JSON.stringify(data, null, 2), 200, {
		"content-type": "application/json; charset=utf-8",
		"content-disposition": `attachment; filename="garrul-export-${safeId}.json"`,
		// Never let an export sit in a shared cache.
		"cache-control": "no-store",
	});
});

/**
 * The whole comment layer as one download — JSON (every exported table) or
 * CSV (comments only, for a spreadsheet). Contents and exclusions live in
 * lib/site-export.ts. Streamed, so the Worker never holds the file.
 *
 * POST-only so the admin middleware's strict `Origin` gate protects it (same
 * reason as the per-user export above). It reads every row of nine tables — one
 * click spends a visible slice of the D1 free-tier daily read quota.
 */
usersRoutes.post("/api/export", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;
	let format = c.req.query("format");
	if (format === undefined) {
		const body = await c.req.json<{ format?: unknown }>().catch(() => null);
		if (body && typeof body.format === "string") format = body.format;
	}
	format ??= "json";
	if (format !== "json" && format !== "csv") {
		return c.json({ error: "invalid_format" }, 400);
	}
	// Refused before any byte streams — see EXPORT_QUERY_BUDGET.
	const queries = await exportQueryCost(c.env.DB, format);
	if (queries > EXPORT_QUERY_BUDGET) {
		return c.json(
			{
				error: "export_too_large",
				queries,
				budget: EXPORT_QUERY_BUDGET,
				hint: "Too large to export in one Worker request; run `npm run db:export` instead.",
			},
			413,
		);
	}

	const counts: ExportCounts = {};
	const chunks =
		format === "json"
			? siteExportJson(c.env.DB, counts)
			: siteExportCsv(c.env.DB, counts);
	const ctx = tryExecutionCtx(c);
	const body = exportStream(chunks, (complete) => {
		// Counts only exist once the stream has run, so the audit row is
		// written at close. `waitUntil` keeps the insert alive when the client
		// hangs up; awaiting it too means the last byte lands after the row.
		const write = adminInsertAudit(c.env.DB, {
			admin_id: user.id,
			action: "site.export",
			target_kind: "system",
			meta: { format, counts, complete },
		});
		ctx?.waitUntil(write);
		return write;
	});

	const date = new Date().toISOString().slice(0, 10);
	// `c.body`, not `new Response` — see the per-user export above.
	return c.body(body, 200, {
		"content-type":
			format === "json"
				? "application/json; charset=utf-8"
				: "text/csv; charset=utf-8",
		"content-disposition": `attachment; filename="garrul-export-${date}.${format}"`,
		"cache-control": "no-store",
	});
});

/**
 * Erase a user's personal data. Irreversible, so the body has to carry an
 * explicit `confirm: "ERASE"` alongside the flag — a bare POST to this URL does
 * nothing. Guards on self / other-admins live in `eraseUser`.
 */
usersRoutes.post("/api/users/:id/erase", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;
	const id = c.req.param("id");
	const body = await c.req
		.json<{ confirm?: unknown; redact_bodies?: unknown; reason?: string }>()
		.catch(() => null);
	if (!body || body.confirm !== "ERASE") {
		return c.json({ error: "confirmation_required" }, 400);
	}
	if (typeof body.redact_bodies !== "boolean") {
		return c.json({ error: "invalid_body" }, 400);
	}
	const result = await eraseUser({
		env: c.env,
		reqUrl: c.req.url,
		adminId: user.id,
		userId: id,
		redactBodies: body.redact_bodies,
		reason: body.reason ?? null,
	});
	if (!result.ok) {
		return c.json({ error: result.error }, result.error === "not_found" ? 404 : 400);
	}
	return c.json({ ok: true, id: result.id, counts: result.counts });
});

export const roleAuditAction = (
	from: UserRole,
	to: UserRole,
): AdminAction | null => {
	if (from === to) return null;
	if (to === "admin") return "role.grant_admin";
	if (from === "admin") return "role.revoke_admin";
	if (to === "mod") return "role.grant_mod";
	return "role.revoke_mod";
};

usersRoutes.post("/api/users/:id/role", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;
	const id = c.req.param("id");
	const body = await c.req
		.json<{ role?: unknown; reason?: string }>()
		.catch(() => null);
	if (!body || !isUserRole(body.role)) {
		return c.json({ error: "invalid_role" }, 400);
	}
	// Self-demotion would leave the instance without an admin if this is the
	// last one. Block self role changes entirely — operators must promote a
	// peer to admin first and have them demote, or use the DB CLI for the
	// emergency case. Same defense-in-depth as ban: easy to misclick.
	if (id === user.id) {
		return c.json({ error: "cannot_change_own_role" }, 400);
	}
	const target = await getUser(c.env.DB, id);
	if (!target) return c.json({ error: "not_found" }, 404);
	const action = roleAuditAction(target.role, body.role);
	if (!action) return c.json({ ok: true, id, role: target.role });
	// Refuse a demotion that would leave the instance with zero admins.
	// Self-change is already blocked above; this catches the parallel
	// case where two admins simultaneously demote each other. The check
	// is intentionally NOT a transaction with setUserRole — a true race
	// here would require both requests to read count=2 before either
	// writes, which is a narrow window and the worst case is a recovery
	// via the DB CLI, not silent state corruption.
	// Only guard when demoting an active admin, so demoting an already-banned
	// admin is still allowed even when only one active admin remains.
	if (target.role === "admin" && isActiveUser(target) && body.role !== "admin") {
		const admins = await countActiveAdmins(c.env.DB);
		if (admins <= 1) {
			return c.json({ error: "last_admin" }, 400);
		}
	}
	await setUserRole(c.env.DB, id, body.role);
	await adminInsertAudit(c.env.DB, {
		admin_id: user.id,
		action,
		target_kind: "user",
		target_id: id,
		reason: body.reason ?? null,
		// No `target_name`. `target_id` identifies the user, the audit page joins
		// the current name at read time, and a display name copied in here is
		// personal data that outlives the account it belongs to — erasure
		// anonymizes `users.name` but has never reached the audit log.
		meta: {
			from: target.role,
			to: body.role,
		},
	});
	return c.json({ ok: true, id, role: body.role });
});

const randomToken = (): string => {
	const bytes = new Uint8Array(32);
	crypto.getRandomValues(bytes);
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
};

usersRoutes.post("/api/subscriptions/prune-unconfirmed", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;
	const rl = await checkRateLimit(c.req.url, `user:${user.id}`, {
		scope: "sub_prune",
		env: c.env,
		config: {
			short: { max: 3, windowSec: 30 },
			long: { max: 20, windowSec: 3600 },
		},
	});
	if (!rl.ok) return c.json({ error: "rate_limited" }, 429);
	const cutoff = Date.now() - PRUNE_UNCONFIRMED_AGE_DAYS * 86_400_000;
	const deleted = await adminPruneUnconfirmedSubscriptions(
		c.env.DB,
		cutoff,
		MAX_PRUNE_UNCONFIRMED_SUBS,
		{ adminId: user.id },
	);
	return c.json({
		ok: true,
		deleted,
		has_more: deleted === MAX_PRUNE_UNCONFIRMED_SUBS,
	});
});

usersRoutes.post("/api/subscriptions/:id", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;
	const id = c.req.param("id");
	const body = await c.req
		.json<{ action?: string; reason?: string }>()
		.catch(() => null);
	const action = body?.action;
	if (action !== "unsubscribe" && action !== "resend") {
		return c.json({ error: "invalid_action" }, 400);
	}

	const sub = await adminGetSubscription(c.env.DB, id);
	if (!sub) return c.json({ error: "not_found" }, 404);

	if (action === "unsubscribe") {
		if (sub.unsubscribed_at == null) {
			await markSubscriptionUnsubscribed(c.env.DB, id);
		}
		await adminInsertAudit(c.env.DB, {
			admin_id: user.id,
			action: "sub.unsubscribe",
			target_kind: "subscription",
			target_id: id,
			reason: body?.reason ?? null,
			// No `email`. `target_id` is the subscription id and the row is
			// soft-unsubscribed rather than deleted, so the address is still
			// reachable from the subscription itself — copying it here only created a
			// second copy that erasure never found.
			meta: { post_slug: sub.post_slug },
		});
		return c.json({ ok: true, id, status: "unsubscribed" });
	}

	// resend: rotate confirm_token + re-issue the confirmation email.
	const publicBase = publicBaseUrl(c.env);
	const from = c.env.EMAIL_FROM;
	if (!publicBase || !from) {
		return c.json({ error: "email_not_configured" }, 503);
	}
	if (sub.confirmed_at != null) {
		return c.json({ error: "already_confirmed" }, 409);
	}
	if (sub.unsubscribed_at != null) {
		return c.json({ error: "unsubscribed" }, 409);
	}

	const rl = await checkRateLimit(c.req.url, user.id, {
		scope: "admin-sub-resend",
		config: {
			short: { max: 5, windowSec: 10 },
			long: { max: 30, windowSec: 600 },
		},
		env: c.env,
	});
	if (!rl.ok) {
		return c.json({ error: "rate_limited" }, 429);
	}
	const numbers = await loadNumbers(c.env);
	const budget = await reserveSend(c.env.DB, confirmSendBudgets(numbers));
	if (!budget.ok) {
		return c.json({ error: "email_budget_exceeded" }, 429);
	}

	// Send the confirmation email first; only persist the rotated token
	// when delivery succeeds. If we rotated first and sendEmail returned
	// false, the previous token would already be invalid and the user
	// would have no working confirmation link at all.
	const newToken = randomToken();
	const post = await getPost(c.env.DB, sub.post_slug);
	const confirmUrl = `${publicBase}/api/v1/subscribe/confirm/${newToken}`;
	// Sanitized again here, not just on the write path: a database upgraded from
	// an earlier version can still hold a title with a CR/LF in it, and a mail
	// subject is a header value.
	const title = subjectTitle(post?.title, sub.post_slug);
	// The subscriber's language, not the operator's. This route is admin-facing
	// but the mail it produces is not: it lands in the reader's inbox, and a
	// resend arriving in a different language than the original would read as a
	// phishing attempt rather than a helpful nudge.
	const subT = tFor(sub.locale ?? FALLBACK_LOCALE);
	const html = renderConfirmEmailHtml({
		postTitle: title,
		confirmUrl,
		t: subT,
	});
	let sent = false;
	try {
		sent = await sendEmail(c.env, {
			to: sub.email,
			from,
			subject: fillSubject(subT("email.confirm.subject"), title),
			html,
		});
	} catch (err) {
		await budget.release();
		throw err;
	}
	if (!sent) {
		await budget.release();
		return c.json({ error: "email_send_failed" }, 502);
	}
	await adminRotateSubscriptionConfirmToken(c.env.DB, id, newToken);

	await adminInsertAudit(c.env.DB, {
		admin_id: user.id,
		action: "sub.resend",
		target_kind: "subscription",
		target_id: id,
		reason: body?.reason ?? null,
		// See the note on sub.unsubscribe above — the address stays on the
		// subscription row, not in here.
		meta: { post_slug: sub.post_slug },
	});
	return c.json({ ok: true, id, status: "resent" });
});
