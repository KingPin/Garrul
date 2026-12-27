import {
	renderUsageDashboard,
	renderUsageSetup,
	renderUsageTokenError,
} from "../../admin-ui/pages/usage";
import { adminCommentsByHost, peekCachedQueueCounts } from "../../db/queries";
import {
	CACHE_WRITE_FAILED,
	fetchUsageSnapshot,
	isUsageConfigured,
	peekUsageSnapshot,
	verifyToken,
} from "../../lib/cf-usage";
import { log } from "../../lib/log";
import { peekCachedLatestVersion } from "../../lib/version-check";
import { adminRouter, renderPage, requireAdmin } from "./middleware";

export const usageRoutes = adminRouter();

// -------------------------- Cloudflare usage dashboard ----------------------
//
// Optional feature. When CF_API_TOKEN + CF_ACCOUNT_ID are unset, the page
// shows a setup guide instead of charts and the nav link is hidden by
// layout.ts. We never throw a 500 here just because the operator hasn't
// configured the token — graceful degradation per spec.

usageRoutes.get("/usage", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;
	const [updateInfo, byHost, queueCounts] = await Promise.all([
		peekCachedLatestVersion(c.env),
		adminCommentsByHost(c.env.DB),
		peekCachedQueueCounts(c.env.DB),
	]);
	const navOpts = { queuePending: queueCounts.pending };
	if (!isUsageConfigured(c.env)) {
		return c.html(
			renderPage(c, "Usage", renderUsageSetup(byHost), user, updateInfo, navOpts),
		);
	}
	try {
		const cached = await peekUsageSnapshot(c.env);
		if (cached) {
			return c.html(
				renderPage(c, "Usage", renderUsageDashboard(cached, byHost), user, updateInfo, navOpts),
			);
		}
		// Cache miss: verify the token before hitting GraphQL — surfaces
		// revoked / wrong-scope tokens instead of cryptic GraphQL failures.
		const tokenOk = await verifyToken(
			c.env.CF_API_TOKEN as string,
			c.env.CF_ACCOUNT_ID as string,
		);
		if (!tokenOk.ok || tokenOk.status !== "active") {
			const errMsg = tokenOk.ok ? `status:${tokenOk.status}` : tokenOk.error;
			return c.html(
				renderPage(c, "Usage", renderUsageTokenError(errMsg, byHost), user, updateInfo, navOpts),
			);
		}
		const snapshot = await fetchUsageSnapshot(c.env, { skipCache: true });
		return c.html(
			renderPage(c, "Usage", renderUsageDashboard(snapshot, byHost), user, updateInfo, navOpts),
		);
	} catch (err) {
		const ref = Math.random().toString(36).slice(2, 10);
		log.error("admin_usage_fetch_failed", { ref, error: String(err) });
		return c.html(
			renderPage(
				c,
				"Usage",
				renderUsageTokenError(`Cloudflare API request failed (ref: ${ref})`, byHost),
				user,
				updateInfo,
				navOpts,
			),
		);
	}
});

usageRoutes.post("/api/usage/refresh", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;
	if (!isUsageConfigured(c.env)) {
		return c.json({ error: "not_configured" }, 400);
	}
	try {
		const tokenOk = await verifyToken(
			c.env.CF_API_TOKEN as string,
			c.env.CF_ACCOUNT_ID as string,
		);
		if (!tokenOk.ok || tokenOk.status !== "active") {
			const errMsg = tokenOk.ok ? `status:${tokenOk.status}` : tokenOk.error;
			return c.json({ error: errMsg }, 502);
		}
		await fetchUsageSnapshot(c.env, { skipCache: true, requireCacheWrite: true });
		return c.json({ ok: true });
	} catch (err) {
		if (err instanceof Error && err.message === CACHE_WRITE_FAILED) {
			return c.json(
				{
					error: CACHE_WRITE_FAILED,
					message: "Couldn't save the refreshed data. This page may be up to 5 minutes old.",
				},
				503,
			);
		}
		const ref = Math.random().toString(36).slice(2, 10);
		log.error("admin_usage_refresh_failed", { ref, error: String(err) });
		return c.json({ error: "upstream_error", message: `Cloudflare API request failed (ref: ${ref})` }, 502);
	}
});
