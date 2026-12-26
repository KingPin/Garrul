/**
 * Entry point for the self-hosted `@alpinejs/csp` admin UI bundle.
 *
 * Imports the ESM build (NOT the auto-starting CDN build), registers every
 * `Alpine.data(...)` factory listed in `../alpine-names`, and calls
 * `Alpine.start()` exactly once.
 */
import Alpine from "@alpinejs/csp";
import type { RegisteredAlpineName } from "../alpine-names";
import { commentDetail, ipSiblings, userDetail, userExport } from "./details";
import {
	auditExport,
	discordLink,
	discordLinked,
	discordSettings,
	operatorAuditRetention,
	operatorExport,
	operatorImport,
	operatorIpRetention,
	operatorRerender,
	operatorSeed,
	operatorTestEmail,
	postRow,
	postsPage,
	savedReplyForm,
	subscriptionRow,
	subscriptionsPrune,
	telegramLink,
	telegramLinked,
	userRow,
	webhookDeliveryRow,
	webhookForm,
	webhookRow,
} from "./pages";
import {
	moderatorNotes,
	postLifecycle,
	queueFilters,
	queueModal,
	queuePage,
	queueRow,
	replyComposer,
} from "./queue";
import { settingsPage } from "./settings";
import {
	adminLogin,
	adminShell,
	copyIdBtn,
	embedCopy,
	toastTray,
	updateBanner,
	usageRefresh,
} from "./shell";

export const REGISTERED_ALPINE_COMPONENTS: Record<
	RegisteredAlpineName,
	() => Record<string, unknown>
> = {
	adminLogin,
	adminShell,
	updateBanner,
	toastTray,
	auditExport,
	embedCopy,
	copyIdBtn,
	usageRefresh,
	queueFilters,
	postLifecycle,
	queueModal,
	queuePage,
	queueRow,
	replyComposer,
	moderatorNotes,
	commentDetail,
	ipSiblings,
	userDetail,
	userExport,
	userRow,
	postsPage,
	postRow,
	subscriptionRow,
	subscriptionsPrune,
	savedReplyForm,
	webhookRow,
	webhookDeliveryRow,
	webhookForm,
	telegramLinked,
	telegramLink,
	discordSettings,
	discordLinked,
	discordLink,
	operatorRerender,
	operatorIpRetention,
	operatorAuditRetention,
	operatorExport,
	operatorSeed,
	operatorTestEmail,
	operatorImport,
	settingsPage,
};

// Only start Alpine in a real browser environment so unit tests can import
// REGISTERED_ALPINE_COMPONENTS / factories directly without DOM side effects.
if (typeof window !== "undefined" && typeof document !== "undefined") {
	for (const [name, factory] of Object.entries(REGISTERED_ALPINE_COMPONENTS)) {
		Alpine.data(name, factory);
	}
	(window as unknown as { Alpine?: typeof Alpine }).Alpine = Alpine;
	Alpine.start();
}
