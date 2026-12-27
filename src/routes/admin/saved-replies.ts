import { accessDeniedHtml } from "../../admin-ui/layout";
import {
	renderSavedRepliesList,
	renderSavedReplyForm,
} from "../../admin-ui/pages/saved-replies";
import {
	adminInsertAudit,
	deleteSavedReply,
	getSavedReply,
	getUsersByIds,
	insertSavedReply,
	isSavedReplyScope,
	listSavedRepliesForUser,
	peekCachedQueueCounts,
	updateSavedReply,
	type SavedReplyScope,
} from "../../db/queries";
import { peekCachedLatestVersion } from "../../lib/version-check";
import { adminRouter, renderPage, requireMod } from "./middleware";

export const savedRepliesRoutes = adminRouter();

// ---------------------------- Saved replies --------------------------------
//
// Pre-written moderator replies. A mod authors a markdown body; we never
// store rendered HTML — every post goes through renderMarkdown at post time
// so a renderer-version bump always applies (matches comments).
//
// Visibility:
//   - 'private' replies are visible only to the owner.
//   - 'shared' replies are visible to every mod + admin.
//
// Mutation:
//   - Only the owner can edit or delete (enforced in SQL via owner_id WHERE).
//     Even an admin can't modify another mod's reply through the API — they
//     can sign in as that user via OAuth if they really need to.
//
// Posting one is not a saved-reply operation any more: a mod posts through
// POST /admin/api/comments/:id/reply (see "Moderator replies" below) with the
// preset's markdown as the request body, and an optional `saved_reply_id` for
// audit provenance only. Saved replies are a *prefill* source, not a posting
// path — the dedicated `saved-replies/:id/post` endpoint was removed when free
// text became the canonical reply input.

// Exported so tests can assert the parser against the real values
// instead of pinning literal numbers that would silently drift.
export const SAVED_REPLY_TITLE_MAX = 120;
export const SAVED_REPLY_BODY_MAX = 8000;

type SavedReplyBody = {
	title?: unknown;
	body_md?: unknown;
	scope?: unknown;
};

type SavedReplyFields = {
	title: string;
	body_md: string;
	scope: SavedReplyScope;
};

export const parseSavedReplyBody = (
	body: SavedReplyBody,
): { ok: true; fields: SavedReplyFields } | { ok: false; error: string } => {
	if (typeof body.title !== "string" || body.title.trim().length === 0) {
		return { ok: false, error: "title_required" };
	}
	if (body.title.length > SAVED_REPLY_TITLE_MAX) {
		return { ok: false, error: "title_too_long" };
	}
	if (typeof body.body_md !== "string" || body.body_md.trim().length === 0) {
		return { ok: false, error: "body_required" };
	}
	if (body.body_md.length > SAVED_REPLY_BODY_MAX) {
		return { ok: false, error: "body_too_long" };
	}
	if (!isSavedReplyScope(body.scope)) {
		return { ok: false, error: "scope_invalid" };
	}
	return {
		ok: true,
		fields: {
			title: body.title.trim(),
			body_md: body.body_md,
			scope: body.scope,
		},
	};
};

savedRepliesRoutes.get("/saved-replies", async (c) => {
	const user = await requireMod(c);
	if (user instanceof Response) return user;
	const [updateInfo, replies, queueCounts] = await Promise.all([
		peekCachedLatestVersion(c.env),
		listSavedRepliesForUser(c.env.DB, user.id),
		peekCachedQueueCounts(c.env.DB),
	]);
	const ownerIds = Array.from(new Set(replies.map((r) => r.owner_id)));
	const owners = await getUsersByIds(c.env.DB, ownerIds);
	const ownersById = new Map<string, string>();
	for (const [id, u] of owners) ownersById.set(id, u.name);
	return c.html(
		renderPage(
			c,
			"Saved replies",
			renderSavedRepliesList(replies, user, ownersById),
			user,
			updateInfo,
			{ queuePending: queueCounts.pending },
		),
	);
});

// Must stay above /saved-replies/:id so "new" is not captured as an id.
savedRepliesRoutes.get("/saved-replies/new", async (c) => {
	const user = await requireMod(c);
	if (user instanceof Response) return user;
	const [updateInfo, queueCounts] = await Promise.all([
		peekCachedLatestVersion(c.env),
		peekCachedQueueCounts(c.env.DB),
	]);
	return c.html(
		renderPage(
			c,
			"New saved reply",
			renderSavedReplyForm({ existing: null, error: null }),
			user,
			updateInfo,
			{ queuePending: queueCounts.pending },
		),
	);
});

savedRepliesRoutes.get("/saved-replies/:id", async (c) => {
	const user = await requireMod(c);
	if (user instanceof Response) return user;
	const id = c.req.param("id");
	const reply = await getSavedReply(c.env.DB, id);
	if (!reply) {
		return c.html(
			accessDeniedHtml(404, "That saved reply no longer exists."),
			404,
		);
	}
	// Read visibility: owner can always see it; non-owners only if shared.
	// Private replies are not enumerable across mods. Non-owners who are
	// mods (not admin) still get read-only on shared replies in the list,
	// while admins may edit/delete shared replies left by departed/erased mods.
	if (reply.owner_id !== user.id && reply.scope !== "shared") {
		return c.html(
			accessDeniedHtml(404, "That saved reply no longer exists."),
			404,
		);
	}
	const canEdit =
		reply.owner_id === user.id ||
		(user.role === "admin" && reply.scope === "shared");
	if (!canEdit) {
		return c.html(
			accessDeniedHtml(403, "You don't have permission to edit this saved reply."),
			403,
		);
	}
	const [updateInfo, queueCounts] = await Promise.all([
		peekCachedLatestVersion(c.env),
		peekCachedQueueCounts(c.env.DB),
	]);
	return c.html(
		renderPage(
			c,
			"Edit saved reply",
			renderSavedReplyForm({
				existing: reply,
				error: null,
				canChangeScope: reply.owner_id === user.id,
			}),
			user,
			updateInfo,
			{ queuePending: queueCounts.pending },
		),
	);
});

// JSON list for the queue's Reply picker. Same visibility rules as
// /admin/saved-replies — owner-private OR scope=shared.
savedRepliesRoutes.get("/api/saved-replies", async (c) => {
	const user = await requireMod(c);
	if (user instanceof Response) return user;
	const replies = await listSavedRepliesForUser(c.env.DB, user.id);
	return c.json({
		replies: replies.map((r) => ({
			id: r.id,
			title: r.title,
			body_md: r.body_md,
			scope: r.scope,
			owner_id: r.owner_id,
		})),
	});
});

savedRepliesRoutes.post("/api/saved-replies", async (c) => {
	const user = await requireMod(c);
	if (user instanceof Response) return user;
	const body = await c.req.json<SavedReplyBody>().catch(() => null);
	if (!body) return c.json({ error: "invalid_body" }, 400);
	const parsed = parseSavedReplyBody(body);
	if (!parsed.ok) return c.json({ error: parsed.error }, 400);
	const created = await insertSavedReply(c.env.DB, {
		owner_id: user.id,
		title: parsed.fields.title,
		body_md: parsed.fields.body_md,
		scope: parsed.fields.scope,
	});
	await adminInsertAudit(c.env.DB, {
		admin_id: user.id,
		action: "saved_reply.create",
		target_kind: "saved_reply",
		target_id: created.id,
		meta: { title: created.title, scope: created.scope },
	});
	return c.json({ ok: true, id: created.id });
});

savedRepliesRoutes.patch("/api/saved-replies/:id", async (c) => {
	const user = await requireMod(c);
	if (user instanceof Response) return user;
	const id = c.req.param("id");
	const existing = await getSavedReply(c.env.DB, id);
	if (!existing) return c.json({ error: "not_found" }, 404);
	// Owners can mutate their own replies; admins can also maintain `shared`
	// replies left behind by departed or erased moderators (still never private).
	const isOwner = existing.owner_id === user.id;
	const allowAdminShared = user.role === "admin" && existing.scope === "shared";
	if (!isOwner && !allowAdminShared) {
		return c.json({ error: "not_owner" }, 403);
	}
	const body = await c.req.json<SavedReplyBody>().catch(() => null);
	if (!body) return c.json({ error: "invalid_body" }, 400);
	const parsed = parseSavedReplyBody(body);
	if (!parsed.ok) return c.json({ error: parsed.error }, 400);
	if (!isOwner && parsed.fields.scope !== "shared") {
		return c.json({ error: "cannot_privatize_other_owner" }, 400);
	}
	const changed = await updateSavedReply(c.env.DB, id, user.id, parsed.fields, {
		allowAdminShared,
	});
	if (!changed) return c.json({ error: "not_found" }, 404);
	await adminInsertAudit(c.env.DB, {
		admin_id: user.id,
		action: "saved_reply.update",
		target_kind: "saved_reply",
		target_id: id,
		meta: {
			title: parsed.fields.title,
			scope: parsed.fields.scope,
			scope_changed: existing.scope !== parsed.fields.scope,
		},
	});
	return c.json({ ok: true, id });
});

savedRepliesRoutes.delete("/api/saved-replies/:id", async (c) => {
	const user = await requireMod(c);
	if (user instanceof Response) return user;
	const id = c.req.param("id");
	const existing = await getSavedReply(c.env.DB, id);
	if (!existing) return c.json({ error: "not_found" }, 404);
	const allowAdminShared = user.role === "admin" && existing.scope === "shared";
	if (existing.owner_id !== user.id && !allowAdminShared) {
		return c.json({ error: "not_owner" }, 403);
	}
	const deleted = await deleteSavedReply(c.env.DB, id, user.id, {
		allowAdminShared,
	});
	if (!deleted) return c.json({ error: "not_found" }, 404);
	await adminInsertAudit(c.env.DB, {
		admin_id: user.id,
		action: "saved_reply.delete",
		target_kind: "saved_reply",
		target_id: id,
		meta: { title: existing.title, scope: existing.scope },
	});
	return c.json({ ok: true, id });
});
