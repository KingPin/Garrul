/**
 * Telegram operator digest (Tier 4).
 *
 * Runs from the worker's `scheduled` export (see src/index.ts) alongside the
 * email digest and webhook-retry passes. The cron fires every 15 minutes, so
 * this function self-gates to roughly once per day via a bookkeeping row in
 * the `settings` table (`tg_digest_last_sent_at`). The drift (~the first
 * eligible tick after the interval elapses) is fine for an operator summary.
 *
 * Recipients are the linked operators who opted in (`telegram_links.digest`).
 * The link is identity-only — but the digest carries no per-action authority,
 * it's a read-only status summary, so we don't re-check roles here. (Banning,
 * approving, etc. from a button still re-checks the linked user's role.)
 *
 * The summary reuses the same admin-dashboard queries the slash commands use:
 * pending count, open reports + top flagged thread, 7-day spam rate, and the
 * oldest still-pending comment. No comment bodies, names, or emails are sent —
 * only counts, slugs, and ages — so this stays clear of the no-PII logging and
 * messaging conventions.
 */
import { getSetting, listTelegramDigestLinks, setSetting } from "../db/queries";
import type { Bindings } from "../index";
import { CronBudget } from "./cron-budget";
import { log } from "./log";
import { collectDigest, relativeAge } from "./opbot/readouts";
import { publicBaseUrl } from "./public-base";
import { sendMessage } from "./telegram";

type DigestEnv = {
	DB: D1Database;
	TELEGRAM_BOT_TOKEN?: string;
	PUBLIC_BASE_URL?: string;
};

// settings key holding the epoch-ms of the last successful digest send.
const LAST_SENT_KEY = "tg_digest_last_sent_at";
// Fire at most once per ~day. Slightly under 24h so a digest that lands a few
// minutes late one day doesn't push the next one a full extra cron tick out.
const INTERVAL_MS = 23 * 3600 * 1000;

// Escapes for parse_mode=HTML. Quotes are escaped too because the same helper
// feeds href="..." attributes (the queue link) — a stray quote there would
// break the attribute and make Telegram reject the message.
const escapeTg = (s: string): string =>
	s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");

const adminBase = (env: DigestEnv): string | null => publicBaseUrl(env);

const renderDigest = async (env: DigestEnv, now: number): Promise<string> => {
	const d = await collectDigest(env as Bindings, now);

	const base = adminBase(env);

	const lines: string[] = ["<b>Garrul daily digest</b>"];

	lines.push(
		`• Pending: <b>${d.pending}</b>`,
		`• Open reports: <b>${d.openReports}</b>${
			d.topFlagged
				? ` — most on <code>${escapeTg(d.topFlagged.slug)}</code> (${d.topFlagged.count})`
				: ""
		}`,
		`• Spam (7d): <b>${d.spamPct}%</b> of ${d.spamTotal}`,
		`• Banned users: <b>${d.banned}</b>`,
	);

	if (d.oldestAgeMs !== null) {
		lines.push(
			`• Oldest pending: <b>${relativeAge(now - d.oldestAgeMs, now)}</b> old`,
		);
	}

	if (base) {
		lines.push(
			"",
			`<a href="${escapeTg(`${base}/admin/queue`)}">Open moderation queue</a>`,
		);
	}

	return lines.join("\n");
};

export const runTelegramDigest = async (
	env: DigestEnv,
	now: number = Date.now(),
	budget: CronBudget = new CronBudget(),
): Promise<void> => {
	const token = env.TELEGRAM_BOT_TOKEN;
	if (!token) return;

	// Daily gate. A missing/garbage stored value reads as "never sent", so the
	// first eligible tick after a deploy sends one and stamps the clock.
	if (!budget.tryReserve({ queries: 1 })) return;
	const last = Number(await getSetting(env.DB, LAST_SENT_KEY));
	if (Number.isFinite(last) && last > 0 && now - last < INTERVAL_MS) return;

	if (!budget.tryReserve({ queries: 1 })) return;
	const recipients = await listTelegramDigestLinks(env.DB);
	// No opted-in operators: do nothing and DON'T stamp the clock, so the first
	// person to opt in gets a digest on the next tick rather than waiting a day.
	if (recipients.length === 0) return;

	if (budget.maxFetches <= 0) return;
	if (recipients.length > budget.maxFetches) {
		log.warn("telegram.digest.recipients_capped", {
			configured: recipients.length,
			limit: budget.maxFetches,
			dropped: recipients.length - budget.maxFetches,
		});
	}
	const effectiveRecipients = recipients.slice(0, budget.maxFetches);
	if (!budget.tryReserve({ fetches: effectiveRecipients.length, queries: 5 })) return;

	const text = await renderDigest(env, now);

	let sent = 0;
	for (const link of effectiveRecipients) {
		const res = await sendMessage(token, link.tg_chat_id, text);
		if (res.ok) sent++;
	}

	// Stamp the clock once we've attempted a send pass. Even a partial failure
	// counts — we don't want a single unreachable chat to re-trigger the whole
	// digest every 15 minutes for the operators it DID reach.
	await setSetting(env.DB, LAST_SENT_KEY, String(now));
	log.info("telegram.digest.sent", { recipients: effectiveRecipients.length, sent });
};
