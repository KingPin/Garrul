import {
	renderUsageDashboard,
	renderUsageSetup,
	renderUsageTokenError,
} from "../../admin-ui/pages/usage";
import { adminCommentsByHost } from "../../db/queries";
import {
	fetchUsageSnapshot,
	isUsageConfigured,
	peekUsageSnapshot,
	verifyToken,
} from "../../lib/cf-usage";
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
	const [updateInfo, byHost] = await Promise.all([
		peekCachedLatestVersion(c.env),
		adminCommentsByHost(c.env.DB),
	]);
	if (!isUsageConfigured(c.env)) {
		return c.html(
			renderPage(c, "Usage", renderUsageSetup(byHost), user, updateInfo),
		);
	}
	const skipCache = c.req.query("refresh") === "1";
	try {
		if (!skipCache) {
			const cached = await peekUsageSnapshot(c.env);
			if (cached) {
				return c.html(
					renderPage(c, "Usage", renderUsageDashboard(cached, byHost), user, updateInfo),
				);
			}
		}
		// Cache miss or explicit Refresh: verify the token before hitting GraphQL
		// — surfaces revoked / wrong-scope tokens instead of cryptic GraphQL failures.
		const tokenOk = await verifyToken(
			c.env.CF_API_TOKEN as string,
			c.env.CF_ACCOUNT_ID as string,
		);
		if (!tokenOk.ok || tokenOk.status !== "active") {
			const errMsg = tokenOk.ok ? `status:${tokenOk.status}` : tokenOk.error;
			return c.html(
				renderPage(c, "Usage", renderUsageTokenError(errMsg, byHost), user, updateInfo),
			);
		}
		const snapshot = await fetchUsageSnapshot(c.env, { skipCache: true });
		return c.html(
			renderPage(c, "Usage", renderUsageDashboard(snapshot, byHost), user, updateInfo),
		);
	} catch (err) {
		return c.html(
			renderPage(c, "Usage", renderUsageTokenError(String(err), byHost), user, updateInfo),
		);
	}
});
