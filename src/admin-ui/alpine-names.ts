/**
 * DOM-free canonical list of registered `@alpinejs/csp` component names.
 * Imported by both `src/admin-ui/client/index.ts` (browser bundle) and
 * `tests/admin-csp-compliance.test.ts` (Node/Vitest) so Workers/root
 * `tsconfig.json` never needs DOM types.
 */
export const REGISTERED_ALPINE_NAMES = [
	"adminLogin",
	"adminShell",
	"updateBanner",
	"toastTray",
	"auditExport",
	"embedCopy",
	"copyIdBtn",
	"usageRefresh",
	"queueFilters",
	"postLifecycle",
	"queueModal",
	"queuePage",
	"queueRow",
	"replyComposer",
	"moderatorNotes",
	"commentDetail",
	"ipSiblings",
	"userDetail",
	"userExport",
	"userRow",
	"postsPage",
	"postRow",
	"subscriptionRow",
	"subscriptionsPrune",
	"savedReplyForm",
	"webhookRow",
	"webhookDeliveryRow",
	"webhookForm",
	"telegramLinked",
	"telegramLink",
	"discordSettings",
	"discordLinked",
	"discordLink",
	"operatorRerender",
	"operatorIpRetention",
	"operatorAuditRetention",
	"operatorExport",
	"operatorSeed",
	"operatorTestEmail",
	"operatorImport",
	"settingsPage",
] as const;

export type RegisteredAlpineName = (typeof REGISTERED_ALPINE_NAMES)[number];
