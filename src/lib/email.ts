/**
 * Minimal transactional-mail client. Three providers, one call each:
 * Resend (POST /emails), Brevo (POST /v3/smtp/email) and Cloudflare Email
 * Sending (the `EMAIL` send_email binding, so no key and no outbound fetch).
 *
 * We deliberately don't bring in an SDK — each API is one call and we keep
 * the bundle lean.
 *
 * EMAIL_PROVIDER must be "resend", "brevo" or "cloudflare", with what that
 * provider needs (RESEND_API_KEY / BREVO_API_KEY / the EMAIL binding). Without
 * both, the helper returns false and the caller logs + continues. This way
 * self-hosters who don't want notifications can leave the env vars unset.
 */

import { log } from "./log";

export type SendEmailInput = {
	to: string;
	from: string;
	subject: string;
	html: string;
	text?: string;
	/**
	 * Extra headers to set on the *outgoing message* — not on the request to
	 * the provider. Every provider takes these as a `headers` field beside the
	 * subject; the `headers` on the fetch call below are a different thing
	 * entirely and the two must not be conflated.
	 *
	 * Only used for `List-Unsubscribe` / `List-Unsubscribe-Post` today. Header
	 * values are CRLF-injection-safe by construction at the one call site
	 * (`PUBLIC_BASE_URL` + a 64-char hex token), so there is no sanitizer here.
	 * A future caller interpolating anything host-supplied must sanitize first.
	 */
	headers?: Record<string, string>;
};

export type EmailEnv = {
	EMAIL_PROVIDER?: string;
	RESEND_API_KEY?: string;
	BREVO_API_KEY?: string;
	EMAIL?: SendEmail;
};

/** The one "can this install send mail" gate: the provider *and* its key or binding. */
export const emailConfigured = (env: EmailEnv): boolean =>
	(env.EMAIL_PROVIDER === "resend" && !!env.RESEND_API_KEY) ||
	(env.EMAIL_PROVIDER === "brevo" && !!env.BREVO_API_KEY) ||
	(env.EMAIL_PROVIDER === "cloudflare" && !!env.EMAIL);

// Resend's and Brevo's error codes are snake_case enums (`validation_error`,
// `unauthorized`, …). Clamping to that shape keeps an unexpected body from
// putting arbitrary remote text into a log line.
const ERROR_CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;
// Brevo documents a few codes with spaces. They are an explicit list, not a
// wider regex: a character class that allows spaces would also pass
// "Invalid recipient Alice Smith".
const BREVO_SPACED_CODES = new Set(["api-key not found", "DNS records not properly configured"]);
// Cloudflare's are `E_RECIPIENT_NOT_ALLOWED` and the like.
const CLOUDFLARE_CODE_RE = /^E_[A-Z_]{1,62}$/;

/**
 * The error *code* from a provider failure, and nothing else.
 *
 * Resend's error bodies look like
 *
 *     { "statusCode": 422, "name": "validation_error",
 *       "message": "Invalid `to` field. …someone@example.com…" }
 *
 * and Brevo's like `{ "code": "unauthorized", "message": "…" }`. In both the
 * free-text `message` can interpolate the offending field, so on the digest
 * and confirmation paths it echoes a subscriber's address straight into the
 * log — and "no PII in logs" is a project rule, not a preference (CLAUDE.md,
 * Logging). The code is an enum with no caller data in it, which is all an
 * operator needs to tell a bad address from a throttle from a bad key.
 */
const providerErrorCode = async (res: Response, field: "name" | "code"): Promise<string> => {
	try {
		const value = ((await res.json()) as Record<string, unknown>)[field];
		if (typeof value !== "string") return "unknown";
		return ERROR_CODE_RE.test(value) || (field === "code" && BREVO_SPACED_CODES.has(value))
			? value
			: "unknown";
	} catch {
		return "unparsed";
	}
};

/**
 * Brevo and Cloudflare want the name and address apart where Resend takes the
 * raw `From` string. The last `<…>` is the address, so a quoted name may itself
 * hold `<`; surrounding quotes go and `\"` unescapes. Brevo caps names at 70.
 */
const parseSender = (from: string): { name?: string; email: string } => {
	// String slicing, not a regex: `^(.*?)\s*<…` backtracks quadratically on
	// runs of spaces (CodeQL js/polynomial-redos).
	const s = from.trim();
	const lt = s.lastIndexOf("<");
	const email = lt >= 0 && s.endsWith(">") ? s.slice(lt + 1, -1).trim() : "";
	if (!email || email.includes(">")) return { email: s };
	const name = s
		.slice(0, lt)
		.trim()
		.replace(/^"(.*)"$/, "$1")
		.replace(/\\(.)/g, "$1")
		.slice(0, 70);
	return name ? { name, email } : { email };
};

const request = (env: EmailEnv, input: SendEmailInput) => {
	const extras = input.headers ? { headers: input.headers } : {};
	if (env.EMAIL_PROVIDER === "brevo") {
		return {
			url: "https://api.brevo.com/v3/smtp/email",
			headers: { "api-key": env.BREVO_API_KEY ?? "", "content-type": "application/json" },
			body: {
				sender: parseSender(input.from),
				to: [{ email: input.to }],
				subject: input.subject,
				htmlContent: input.html,
				...(input.text ? { textContent: input.text } : {}),
				...extras,
			},
			errorField: "code" as const,
		};
	}
	return {
		url: "https://api.resend.com/emails",
		headers: {
			authorization: `Bearer ${env.RESEND_API_KEY}`,
			"content-type": "application/json",
		},
		body: {
			from: input.from,
			to: [input.to],
			subject: input.subject,
			html: input.html,
			...(input.text ? { text: input.text } : {}),
			...extras,
		},
		errorField: "name" as const,
	};
};

const EMAIL_TIMEOUT_MS = 10_000;

export type SendEmailResult =
	| { ok: true }
	| { ok: false; code: string; status?: number };

/**
 * Cloudflare Email Sending, through the binding.
 *
 * `send()` rejects instead of answering with a status, and its `message` can
 * quote the recipient, so only a `code` of the documented shape is logged. It
 * takes no abort signal, hence the race: a send that loses it may still go out,
 * which is equally true of an aborted fetch.
 */
const sendViaBinding = async (
	binding: SendEmail,
	input: SendEmailInput,
): Promise<SendEmailResult> => {
	const sender = parseSender(input.from);
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			binding.send({
				// The object form requires a name; a bare address goes as a string.
				from: sender.name ? { name: sender.name, email: sender.email } : sender.email,
				to: input.to,
				subject: input.subject,
				html: input.html,
				...(input.text ? { text: input.text } : {}),
				...(input.headers ? { headers: input.headers } : {}),
			}),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(Object.assign(new Error("timeout"), { code: "E_TIMEOUT" })),
					EMAIL_TIMEOUT_MS,
				);
			}),
		]);
		return { ok: true };
	} catch (err) {
		const raw = (err as { code?: unknown } | null)?.code;
		const code = typeof raw === "string" && CLOUDFLARE_CODE_RE.test(raw) ? raw : "unknown";
		log.warn("email.send_failed", { provider: "cloudflare", code });
		return { ok: false, code };
	} finally {
		clearTimeout(timer);
	}
};

export const sendEmailDetailed = async (
	env: EmailEnv,
	input: SendEmailInput,
): Promise<SendEmailResult> => {
	if (!emailConfigured(env)) return { ok: false, code: "not_configured" };
	if (env.EMAIL_PROVIDER === "cloudflare" && env.EMAIL) return sendViaBinding(env.EMAIL, input);
	const req = request(env, input);
	try {
		const res = await fetch(req.url, {
			method: "POST",
			headers: req.headers,
			body: JSON.stringify(req.body),
			signal: AbortSignal.timeout(EMAIL_TIMEOUT_MS),
		});
		if (!res.ok) {
			const code = await providerErrorCode(res, req.errorField);
			log.warn("email.send_failed", {
				status: res.status,
				provider: env.EMAIL_PROVIDER,
				code,
			});
			return { ok: false, code, status: res.status };
		}
		await res.body?.cancel().catch(() => {});
		return { ok: true };
	} catch (err) {
		log.warn("email.send_error", { provider: env.EMAIL_PROVIDER, error: String(err) });
		return { ok: false, code: "network_error" };
	}
};

export const sendEmail = async (env: EmailEnv, input: SendEmailInput): Promise<boolean> =>
	(await sendEmailDetailed(env, input)).ok;
