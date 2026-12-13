/**
 * Bounded retention pruning for cron-drained tables:
 *   - delivered `notifications` (keyed on delivery timestamp `sent_at`)
 *   - delivered `moderator_notifications` (keyed on `sent_at`)
 *   - expired `owner_login_tokens` (keyed on `expires_at`)
 *
 * Runs as an independent pass on the shared CronBudget so an idle tick still
 * retires old rows in bounded batches without blowing the D1 query budget.
 */
import {
	pruneOwnerLoginTokens,
	pruneSentModeratorNotifications,
	pruneSentNotifications,
} from "../db/queries";
import { CronBudget } from "./cron-budget";
import { log } from "./log";

export const SENT_NOTIFICATION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const SENT_MOD_NOTIFICATION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const OWNER_TOKEN_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const CRON_PRUNE_BATCH = 500;

export const runCronPruning = async (
	env: { DB: D1Database },
	now = Date.now(),
	budget = new CronBudget(),
): Promise<{
	notifications: number;
	moderatorNotifications: number;
	ownerTokens: number;
}> => {
	let notifications = 0;
	let moderatorNotifications = 0;
	let ownerTokens = 0;

	if (budget.tryReserve({ queries: 1 })) {
		notifications = await pruneSentNotifications(
			env.DB,
			now - SENT_NOTIFICATION_RETENTION_MS,
			CRON_PRUNE_BATCH,
		).catch((err) => {
			log.warn("cron_prune.notifications_failed", { error: String(err) });
			return 0;
		});
	}

	if (budget.tryReserve({ queries: 1 })) {
		moderatorNotifications = await pruneSentModeratorNotifications(
			env.DB,
			now - SENT_MOD_NOTIFICATION_RETENTION_MS,
			CRON_PRUNE_BATCH,
		).catch((err) => {
			log.warn("cron_prune.moderator_notifications_failed", {
				error: String(err),
			});
			return 0;
		});
	}

	if (budget.tryReserve({ queries: 1 })) {
		ownerTokens = await pruneOwnerLoginTokens(
			env.DB,
			now - OWNER_TOKEN_RETENTION_MS,
			CRON_PRUNE_BATCH,
		).catch((err) => {
			log.warn("cron_prune.owner_tokens_failed", { error: String(err) });
			return 0;
		});
	}

	return { notifications, moderatorNotifications, ownerTokens };
};
