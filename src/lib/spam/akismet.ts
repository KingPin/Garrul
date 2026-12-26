/**
 * Akismet content classifier.
 *
 * Privacy note: this sends `body_md`, the author's display name, and the
 * post URL to Automattic. We deliberately do NOT forward the raw client IP
 * or the hashed IP — Akismet can't do anything useful with a Garrul-specific
 * HMAC, and shipping the raw IP would break the project's privacy posture
 * (see src/lib/ip-hash.ts). Operators who enable Akismet must disclose this
 * in their privacy policy; the template at docs/privacy-policy.template.md
 * has a stub for it.
 *
 * API: https://akismet.com/developers/comment-check/
 * Endpoint: POST https://{api-key}.rest.akismet.com/1.1/comment-check
 * Body: application/x-www-form-urlencoded
 * Response: "true" (spam) or "false" (ham). An "X-akismet-pro-tip: discard"
 * header marks high-confidence "blatant spam" that's safe to silently drop —
 * we still flag to `pending` rather than dropping, but it's recorded.
 */

import { log } from "../log";
import type { SpamCheckInput, SpamVerdict } from "./index";

// The comment POST waits on this; past it the check is "no opinion".
const TIMEOUT_MS = 3_000;

type AkismetConfig = {
	apiKey: string;
	siteUrl: string;
};

// Akismet's API contract puts the key in the *hostname*, so the secret is part
// of every request URL — and some runtimes echo the URL back in fetch error
// strings and error bodies. Strip the exact secret before anything reaches the
// logs. Same defense, same reason as scrubToken in src/lib/webhook.ts.
const scrubKey = (s: string, apiKey: string): string =>
	apiKey ? s.split(apiKey).join("***") : s;

export const checkAkismet = async (
	cfg: AkismetConfig,
	input: SpamCheckInput,
): Promise<SpamVerdict | null> => {
	const form = new URLSearchParams();
	form.set("blog", cfg.siteUrl);
	form.set("comment_type", "comment");
	form.set("comment_author", input.author_name);
	// Privacy posture: author_email is deliberately omitted so OAuth users'
	// email addresses don't egress to Automattic, consistent with the
	// constant-IP choice below. Documented in docs/ANTISPAM.md.
	form.set("comment_content", input.body_md);
	if (input.post_url) form.set("permalink", input.post_url);
	if (input.user_agent) form.set("user_agent", input.user_agent);
	if (input.is_test) form.set("is_test", "1");
	// Akismet expects user_ip; we don't send the real IP for privacy reasons,
	// but a missing value makes the call less accurate. Send 127.0.0.1 as a
	// neutral placeholder so the request passes Akismet's required-fields
	// check; the model is robust to a uniform constant.
	form.set("user_ip", "127.0.0.1");

	try {
		const res = await fetch(
			`https://${cfg.apiKey}.rest.akismet.com/1.1/comment-check`,
			{
				method: "POST",
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					// App-identifying UA per Akismet's API contract — they
					// use it for rate-limit bucketing and abuse reporting.
					// Without it every Garrul instance shares the default
					// Workers UA with every other CF Worker.
					"user-agent": "Garrul/1 | Akismet/1.1",
				},
				body: form.toString(),
				signal: AbortSignal.timeout(TIMEOUT_MS),
			},
		);
		if (!res.ok) {
			const body = await res.text().catch(() => "");
			log.warn("spam.adapter.error", {
				provider: "akismet",
				status: res.status,
				body: scrubKey(body.slice(0, 200), cfg.apiKey),
			});
			return null;
		}
		const text = (await res.text()).trim().toLowerCase();
		const proTip = res.headers.get("x-akismet-pro-tip");
		if (text === "true") {
			return {
				spam: true,
				reason: proTip === "discard" ? "akismet.discard" : "akismet.spam",
				raw: { response: text, pro_tip: proTip },
			};
		}
		if (text === "false") return { spam: false, raw: { response: text } };
		log.warn("spam.adapter.error", {
			provider: "akismet",
			unexpected_body: scrubKey(text.slice(0, 60), cfg.apiKey),
		});
		return null;
	} catch (err) {
		log.warn("spam.adapter.error", {
			provider: "akismet",
			error: scrubKey(String(err), cfg.apiKey),
		});
		return null;
	}
};
