/**
 * Admin UI (HTML pages) + JSON action endpoints.
 *
 * Domain sub-routers live under `src/routes/admin/`; this module wires the
 * shared security/CSRF middleware, mounts the sub-routers in registration
 * order, and re-exports the helpers/constants imported by tests.
 */
import { ownerLogin } from "./admin-owner";
import { importsRoutes } from "./admin/imports";
import { adminRouter, adminSecurityMiddleware } from "./admin/middleware";
import { moderationRoutes } from "./admin/moderation";
import { opbotsRoutes } from "./admin/opbots";
import { postsRoutes } from "./admin/posts";
import { savedRepliesRoutes } from "./admin/saved-replies";
import { settingsRoutes } from "./admin/settings";
import { usageRoutes } from "./admin/usage";
import { usersRoutes } from "./admin/users";
import { webhooksRoutes } from "./admin/webhooks";

const admin = adminRouter();

admin.use("*", adminSecurityMiddleware);

// Unauthenticated by design: the single-use owner token is the credential.
// Mounted after the guards above so Origin/CSP/no-store apply.
admin.route("/owner", ownerLogin);

admin.route("/", moderationRoutes);
admin.route("/", postsRoutes);
admin.route("/", usersRoutes);
admin.route("/", opbotsRoutes);
admin.route("/", settingsRoutes);
admin.route("/", webhooksRoutes);
admin.route("/", usageRoutes);
admin.route("/", savedRepliesRoutes);
admin.route("/", importsRoutes);

export { admin };
export {
	NOTE_BODY_MAX,
	parseNoteBody,
} from "./admin/moderation";
export {
	SAVED_REPLY_BODY_MAX,
	SAVED_REPLY_TITLE_MAX,
	parseSavedReplyBody,
} from "./admin/saved-replies";
export { roleAuditAction } from "./admin/users";
