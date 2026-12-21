/**
 * Notification digest job.
 *
 * Runs from the worker's `scheduled` export (see src/index.ts). Each
 * tick:
 *   1. Find pending notifications older than DEBOUNCE_MS (5 min) so a
 *      thread burst coalesces.
 *   2. Group by subscription → one digest per subscriber.
 *   3. Render the digest HTML, send via Resend.
 *   4. Mark the digest's notification_ids as sent_at = now.
 *
 * If sending fails for a digest, the notification rows stay pending and
 * we'll retry on the next cron tick. We process up to MAX_DIGESTS_PER_TICK
 * subscribers per run so a backlog doesn't blow past the 30-second
 * scheduled-handler budget.
 *
 * The digest email is plain-HTML with text-only fallback. Each comment
 * line is a permalink to /c/<id> which redirects to the post page anchor.
 */
import {
	getCommentsByIds,
	getPostsBySlugs,
	getUsersByIds,
	listPendingDigests,
	markDigestSent,
} from "../db/queries";
import { FALLBACK_LOCALE, type Translator, tFor } from "../i18n";
import { CronBudget } from "./cron-budget";
import { emailConfigured, sendEmail } from "./email";
import { imagesToLinks, sanitizeForEmail } from "./markdown";
import { publicBaseUrl } from "./public-base";
import { fillSubject, subjectTitle, substituteTitle } from "./post-title";

type DigestEnv = {
	DB: D1Database;
	EMAIL_PROVIDER?: string;
	RESEND_API_KEY?: string;
	BREVO_API_KEY?: string;
	MAILKUBE_API_KEY?: string;
	EMAIL_FROM?: string;
	PUBLIC_BASE_URL?: string;
};

const DEBOUNCE_MS = 5 * 60 * 1000;
const MAX_DIGESTS_PER_TICK = 25;
const IN_CHUNK = 90;

const escapeHtml = (s: string | null | undefined): string => {
	if (s == null) return "";
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
};

/**
 * Fill `{title}` with an emphasized, escaped title.
 *
 * Emphasis lives here rather than in the string table so no locale file
 * contains markup: a translator cannot open a tag they forget to close. The
 * template is escaped first (it is repo content, but a stray `<` in a
 * translation should render, not parse), then the one span of intentional
 * markup is substituted in.
 *
 * Substitution goes through `substituteTitle` for the reasons documented there
 * (replacement function, global pattern) — the escaping is what's local.
 */
const fillTitle = (template: string, title: string): string =>
	substituteTitle(
		escapeHtml(template),
		() => `<strong>${escapeHtml(title)}</strong>`,
	);

/**
 * The translator is a parameter, not an import.
 *
 * Confirmation mail is rendered inside a request that already negotiated a
 * locale; digests are rendered by a cron tick that has no request at all and
 * reads the locale off the subscription row. Neither caller can rely on a
 * module-level `t`, and a module-global "active locale" would leak between
 * concurrent sends in the same isolate.
 */
export const renderConfirmEmailHtml = (params: {
	postTitle: string;
	confirmUrl: string;
	t: Translator;
}): string => {
	const t = params.t;
	return `<!doctype html><html><body style="font-family:system-ui,sans-serif;max-width:560px;margin:auto;padding:24px;color:#111827;">
<h1 style="font-size:18px;margin:0 0 12px;">${escapeHtml(t("email.confirm.heading"))}</h1>
<p>${fillTitle(t("email.confirm.intro"), params.postTitle)}</p>
<p>${escapeHtml(t("email.confirm.ignore"))}</p>
<p style="margin-top:20px;"><a href="${params.confirmUrl}"
   style="background:#111827;color:#fff;padding:10px 16px;border-radius:6px;
   text-decoration:none;display:inline-block;">${escapeHtml(t("email.confirm.cta"))}</a></p>
<p style="margin-top:20px;font-size:12px;color:#6b7280;">${escapeHtml(t("email.confirm.paste"))}<br>${escapeHtml(params.confirmUrl)}</p>
</body></html>`;
};

const renderDigestHtml = (params: {
	postTitle: string;
	publicBase: string;
	unsubscribeUrl: string;
	items: { author: string; commentId: string; html: string; createdAt: number }[];
	t: Translator;
}): string => {
	const t = params.t;
	const rows = params.items
		.map(
			(it) => `
<tr><td style="padding:12px 0;border-bottom:1px solid #e5e7eb;">
  <div style="font-size:13px;color:#6b7280;">
    ${escapeHtml(it.author)} · <a href="${params.publicBase}/c/${it.commentId}">${escapeHtml(t("email.digest.permalink"))}</a>
  </div>
  <div style="margin-top:6px;font-size:14px;color:#111827;">${it.html}</div>
</td></tr>`,
		)
		.join("");
	const count = params.items.length;
	return `<!doctype html><html><body style="font-family:system-ui,sans-serif;max-width:560px;margin:auto;padding:24px;color:#111827;">
<h1 style="font-size:18px;margin:0 0 12px;">${escapeHtml(t("email.digest.heading", { count, title: params.postTitle }))}</h1>
<table style="width:100%;border-collapse:collapse;">${rows}</table>
<p style="margin-top:24px;font-size:12px;color:#6b7280;">
  <a href="${params.unsubscribeUrl}" style="color:#6b7280;">${escapeHtml(t("email.digest.unsubscribe"))}</a>
</p>
</body></html>`;
};

type DigestRow = Awaited<ReturnType<typeof listPendingDigests>>[number];

/**
 * Select the largest prefix of pending digests whose hoisted post, comment, and
 * worst-case author lookups plus at least one completion write (2 queries) fit
 * within the remaining per-tick D1 query budget.
 */
const fitDigestBatch = (
	digests: DigestRow[],
	remainingQueries: number,
): {
	selected: DigestRow[];
	uniqueSlugs: string[];
	uniqueCommentIds: string[];
	lookupQueries: number;
} | null => {
	for (let k = digests.length; k >= 1; k--) {
		const selected = digests.slice(0, k);
		const uniqueSlugs = Array.from(new Set(selected.map((d) => d.post_slug)));
		const uniqueCommentIds = Array.from(
			new Set(selected.flatMap((d) => d.comment_ids)),
		);
		const postChunks = Math.ceil(uniqueSlugs.length / IN_CHUNK);
		const commentChunks = Math.ceil(uniqueCommentIds.length / IN_CHUNK);
		const worstUserChunks = Math.ceil(uniqueCommentIds.length / IN_CHUNK);
		const lookupQueries = postChunks + commentChunks;
		if (lookupQueries + worstUserChunks + 2 <= remainingQueries) {
			return { selected, uniqueSlugs, uniqueCommentIds, lookupQueries };
		}
	}
	return null;
};

export const runDigest = async (
	env: DigestEnv,
	now: number = Date.now(),
	budget: CronBudget = new CronBudget(),
): Promise<void> => {
	if (!emailConfigured(env)) return;
	const from = env.EMAIL_FROM;
	const publicBase = publicBaseUrl(env);
	if (!from || !publicBase) return;

	const maxSubs = Math.min(MAX_DIGESTS_PER_TICK, budget.remainingFetches);
	if (maxSubs <= 0 || !budget.tryReserve({ queries: 1 })) return;

	const digests = await listPendingDigests(
		env.DB,
		now - DEBOUNCE_MS,
		maxSubs,
	);
	if (digests.length === 0) return;

	// Hoist post, comment, and author lookups once across the selected prefix
	// instead of querying per subscriber inside the loop, reserving every
	// lookup chunk from CronBudget before querying D1.
	const batch = fitDigestBatch(digests, budget.remainingQueries);
	if (!batch || !budget.tryReserve({ queries: batch.lookupQueries })) return;

	const [postsBySlug, commentsById] = await Promise.all([
		getPostsBySlugs(env.DB, batch.uniqueSlugs),
		getCommentsByIds(env.DB, batch.uniqueCommentIds),
	]);
	const userIds = Array.from(
		new Set(
			batch.uniqueCommentIds
				.map((cid) => commentsById.get(cid))
				.filter((c): c is NonNullable<typeof c> => c != null && c.status === "approved")
				.map((c) => c.user_id),
		),
	);
	if (userIds.length > 0) {
		const userChunks = Math.ceil(userIds.length / IN_CHUNK);
		if (!budget.tryReserve({ queries: userChunks })) return;
	}
	const usersById = await getUsersByIds(env.DB, userIds);

	for (const d of batch.selected) {
		const post = postsBySlug.get(d.post_slug) ?? null;
		const items: { author: string; commentId: string; html: string; createdAt: number }[] = [];
		for (const cid of d.comment_ids) {
			const comment = commentsById.get(cid);
			if (!comment || comment.status !== "approved") continue;
			const author = usersById.get(comment.user_id);
			items.push({
				author: author?.name ?? "Anonymous",
				commentId: comment.id,
				// Re-sanitize for email: stored body_html is already sanitized for
				// browser rendering, but email clients have a different threat
				// model (some strip scripts, others execute attribute handlers).
				// Strip everything except inline text formatting + safe anchors.
				// Images become links first; sanitizeForEmail with no origin drops <img>.
				html: sanitizeForEmail(imagesToLinks(comment.body_html)),
				createdAt: comment.created_at,
			});
		}
		if (items.length === 0) {
			// Every comment was moderated/deleted in the debounce window;
			// just clear the rows so we don't retry forever.
			if (!budget.tryReserve({ queries: 2 })) break;
			await markDigestSent(env.DB, d.notification_ids, d.subscription_id, now);
			continue;
		}
		if (!budget.tryReserve({ fetches: 1, queries: 2 })) break;

		const unsubscribeUrl = `${publicBase}/api/v1/subscribe/unsubscribe/${d.token}`;
		// Sanitized again here, not just on the write path: a database upgraded
		// from an earlier version can still hold a title with a CR/LF in it, and
		// a mail subject is a header value.
		const title = subjectTitle(post?.title, d.post_slug);
		// The subscriber's own locale. `tFor` whitelists against LOCALES and
		// falls back to English, so a row carrying a tag from a locale that has
		// since been removed degrades instead of throwing in the cron handler.
		const t = tFor(d.locale ?? FALLBACK_LOCALE);
		const html = renderDigestHtml({
			postTitle: title,
			publicBase,
			unsubscribeUrl,
			items,
			t,
		});

		const ok = await sendEmail(env, {
			to: d.email,
			from,
			// fillSubject rather than t()'s own interpolation: both are
			// $&-safe, but keeping every host-supplied title on one audited
			// substitution path means there is only one place to check.
			subject: fillSubject(t("email.digest.subject"), title),
			html,
			// RFC 8058. These render the mail client's *native* Unsubscribe
			// button — Gmail's bulk-sender guidance expects one-click, and the
			// footer link below is the fallback for clients that ignore
			// headers, not a substitute for it.
			//
			// HTTPS only, no `mailto:` alternative: Garrul has no inbound mail
			// handling, so a mailto would advertise an address nothing reads
			// and every unsubscribe through it would silently fail.
			//
			// Both values are safe to drop into a header unescaped by
			// construction — `publicBase` is operator-set config and `d.token`
			// is 64 hex chars from `randomToken`. Nothing host-supplied gets
			// near them; a future interpolation that isn't would need
			// sanitizing (see the note on SendEmailInput.headers).
			headers: {
				"List-Unsubscribe": `<${unsubscribeUrl}/one-click>`,
				"List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
			},
		});

		if (ok) {
			await markDigestSent(env.DB, d.notification_ids, d.subscription_id, now);
		}
		// On send failure, leave rows pending — the next tick retries.
	}
};
