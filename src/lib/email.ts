/**
 * Minimal transactional-mail client. Three providers, one fetch each:
 * Resend (POST /emails), Brevo (POST /v3/smtp/email) and Mailkube
 * (POST /mta/v1/emails).
 *
 * We deliberately don't bring in any provider's SDK — each API is one fetch
 * call and we keep the bundle lean.
 *
 * EMAIL_PROVIDER must be "resend", "brevo" or "mailkube", with that provider's
 * key (RESEND_API_KEY / BREVO_API_KEY / MAILKUBE_API_KEY). Without both, the
 * helper returns false and the caller logs + continues. This way self-hosters
 * who don't want notifications can leave the env vars unset.
 */

import { log } from "./log";
import { CURRENT_VERSION } from "./version.gen";

export type SendEmailInput = {
	to: string;
	from: string;
	subject: string;
	html: string;
	text?: string;
	/**
	 * Extra headers to set on the *outgoing message* — not on the request to
	 * the provider. All three providers take these as a `headers` field in the
	 * POST body; the `headers` on the fetch call below are a different thing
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
	MAILKUBE_API_KEY?: string;
};

/** The one "can this install send mail" gate: the provider *and* its key. */
export const emailConfigured = (env: EmailEnv): boolean =>
	(env.EMAIL_PROVIDER === "resend" && !!env.RESEND_API_KEY) ||
	(env.EMAIL_PROVIDER === "brevo" && !!env.BREVO_API_KEY) ||
	(env.EMAIL_PROVIDER === "mailkube" && !!env.MAILKUBE_API_KEY);

// The providers' error codes are snake_case enums (`validation_error`,
// `unauthorized`, …). Clamping to that shape keeps an unexpected body from
// putting arbitrary remote text into a log line.
const ERROR_CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;
// Brevo documents a few codes with spaces. They are an explicit list, not a
// wider regex: a character class that allows spaces would also pass
// "Invalid recipient Alice Smith".
const BREVO_SPACED_CODES = new Set(["api-key not found", "DNS records not properly configured"]);

/**
 * The error *code* from a provider failure, and nothing else.
 *
 * Resend's error bodies look like
 *
 *     { "statusCode": 422, "name": "validation_error",
 *       "message": "Invalid `to` field. …someone@example.com…" }
 *
 * Mailkube's use the same envelope (`{ "name": "invalid_api_key", "message":
 * "…", "statusCode": 403 }`), and Brevo's look like
 * `{ "code": "unauthorized", "message": "…" }`. In all three the free-text
 * `message` can interpolate the offending field, so on the digest and
 * confirmation paths it echoes a subscriber's address straight into the log
 * — and "no PII in logs" is a project rule, not a preference (CLAUDE.md,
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
 * Brevo wants `sender: {name?, email}` where Resend takes the raw `From`
 * string. The last `<…>` is the address, so a quoted name may itself hold
 * `<`; surrounding quotes go and `\"` unescapes. Brevo caps names at 70.
 */
const brevoSender = (from: string): { name?: string; email: string } => {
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

const MAILKUBE_USER_AGENT = `garrul/${CURRENT_VERSION}`;

const request = (env: EmailEnv, input: SendEmailInput) => {
	const extras = input.headers ? { headers: input.headers } : {};
	if (env.EMAIL_PROVIDER === "brevo") {
		return {
			url: "https://api.brevo.com/v3/smtp/email",
			headers: { "api-key": env.BREVO_API_KEY ?? "", "content-type": "application/json" },
			body: {
				sender: brevoSender(input.from),
				to: [{ email: input.to }],
				subject: input.subject,
				htmlContent: input.html,
				...(input.text ? { textContent: input.text } : {}),
				...extras,
			},
			errorField: "code" as const,
		};
	}
	// Resend and Mailkube take the same body: the raw `From`, a `to` array.
	const body = {
		from: input.from,
		to: [input.to],
		subject: input.subject,
		html: input.html,
		...(input.text ? { text: input.text } : {}),
		...extras,
	};
	if (env.EMAIL_PROVIDER === "mailkube") {
		return {
			url: "https://api.mailkube.com/mta/v1/emails",
			headers: {
				authorization: `Bearer ${env.MAILKUBE_API_KEY}`,
				"content-type": "application/json",
				// Mailkube answers 400 `missing_user_agent` without one.
				"user-agent": MAILKUBE_USER_AGENT,
			},
			body,
			errorField: "name" as const,
		};
	}
	return {
		url: "https://api.resend.com/emails",
		headers: {
			authorization: `Bearer ${env.RESEND_API_KEY}`,
			"content-type": "application/json",
		},
		body,
		errorField: "name" as const,
	};
};

const EMAIL_TIMEOUT_MS = 10_000;

export const sendEmail = async (env: EmailEnv, input: SendEmailInput): Promise<boolean> => {
	if (!emailConfigured(env)) return false;
	const req = request(env, input);
	try {
		const res = await fetch(req.url, {
			method: "POST",
			headers: req.headers,
			body: JSON.stringify(req.body),
			signal: AbortSignal.timeout(EMAIL_TIMEOUT_MS),
		});
		if (!res.ok) {
			log.warn("email.send_failed", {
				status: res.status,
				provider: env.EMAIL_PROVIDER,
				code: await providerErrorCode(res, req.errorField),
			});
			return false;
		}
		await res.body?.cancel().catch(() => {});
		return true;
	} catch (err) {
		log.warn("email.send_error", { provider: env.EMAIL_PROVIDER, error: String(err) });
		return false;
	}
};
