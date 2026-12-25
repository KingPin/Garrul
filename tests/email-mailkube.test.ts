/**
 * Mailkube adapter in src/lib/email.ts, selected by EMAIL_PROVIDER=mailkube.
 *
 * Pins the request shape Mailkube accepts (Resend's body, a bearer key and the
 * User-Agent the API requires), the List-Unsubscribe pass-through, and the same
 * "no PII in logs" guarantee the other providers have: Mailkube's `message`
 * echoes input, and its `name` is logged only when it is a snake_case code.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emailConfigured, sendEmail } from "../src/lib/email";

vi.mock("../src/lib/version.gen", () => ({
	CURRENT_VERSION: "0.0.1",
	REPO_OWNER: "kingpin",
	REPO_NAME: "garrul",
}));

const ENV = { EMAIL_PROVIDER: "mailkube", MAILKUBE_API_KEY: "mk_test" };
const URL = "https://api.mailkube.com/mta/v1/emails";
const VICTIM = "subscriber@example.com";
const INPUT = {
	to: VICTIM,
	from: "Garrul <comments@example.com>",
	subject: "New reply",
	html: "<p>hi</p>",
};
const UNSUB = {
	"List-Unsubscribe": "<https://c.example/u/x>",
	"List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
};

type Call = { url: string; init: RequestInit };
let calls: Call[];
let lines: string[];

const respondWith = (status: number, body: string) =>
	vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
		calls.push({ url: String(url), init });
		return new Response(body, { status, headers: { "content-type": "application/json" } });
	});
const ok = () => respondWith(200, JSON.stringify({ id: "id_1", message_id: "<x@msg.example.com>" }));
const refuse = (status: number, name: string) =>
	respondWith(status, JSON.stringify({ name, message: `cannot send to ${VICTIM}`, statusCode: status }));
const body = (i = 0) => JSON.parse(String(calls[i]?.init.body)) as Record<string, unknown>;
const logLine = () => JSON.parse(lines[0] as string) as Record<string, unknown>;

beforeEach(() => {
	calls = [];
	lines = [];
	vi.spyOn(console, "log").mockImplementation((s: unknown) => {
		lines.push(String(s));
	});
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("emailConfigured", () => {
	it("follows EMAIL_PROVIDER, not whichever key happens to exist", () => {
		expect(emailConfigured({ EMAIL_PROVIDER: "mailkube", MAILKUBE_API_KEY: "k" })).toBe(true);
		expect(emailConfigured({ EMAIL_PROVIDER: "mailkube", MAILKUBE_API_KEY: "" })).toBe(false);
		expect(emailConfigured({ EMAIL_PROVIDER: "mailkube", RESEND_API_KEY: "k" })).toBe(false);
		expect(emailConfigured({ EMAIL_PROVIDER: "mailkube", BREVO_API_KEY: "k" })).toBe(false);
		expect(emailConfigured({ EMAIL_PROVIDER: "resend", MAILKUBE_API_KEY: "k" })).toBe(false);
		expect(emailConfigured({ EMAIL_PROVIDER: "brevo", MAILKUBE_API_KEY: "k" })).toBe(false);
	});
});

describe("sendEmail — Mailkube request", () => {
	it("posts Resend's shape with a bearer key and the User-Agent Mailkube requires", async () => {
		ok();
		expect(await sendEmail(ENV, { ...INPUT, text: "hi", headers: UNSUB })).toBe(true);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe(URL);
		expect(calls[0]?.init.method).toBe("POST");
		expect(calls[0]?.init.headers).toEqual({
			authorization: "Bearer mk_test",
			"content-type": "application/json",
			"user-agent": "garrul/0.0.1",
		});
		// The From header goes through untouched, display name included, and the
		// List-Unsubscribe pair rides in the body, not on the request.
		expect(body()).toEqual({
			from: "Garrul <comments@example.com>",
			to: [VICTIM],
			subject: "New reply",
			html: "<p>hi</p>",
			text: "hi",
			headers: UNSUB,
		});
		expect(lines).toEqual([]);
	});

	it("omits text and headers when the input has none", async () => {
		ok();
		await sendEmail(ENV, INPUT);
		expect(calls[0]?.url).toBe(URL);
		expect(body()).not.toHaveProperty("text");
		expect(body()).not.toHaveProperty("headers");
	});

	it("sends no other provider's key", async () => {
		ok();
		await sendEmail(
			{ ...ENV, RESEND_API_KEY: "re_secret", BREVO_API_KEY: "xkeysib-secret" },
			INPUT,
		);
		expect(calls[0]?.url).toBe(URL);
		expect(JSON.stringify(calls[0]?.init)).not.toMatch(/re_secret|xkeysib-secret/);
	});

	it("makes no call without the key", async () => {
		ok();
		expect(await sendEmail({ EMAIL_PROVIDER: "mailkube" }, INPUT)).toBe(false);
		expect(calls).toHaveLength(0);
	});
});

describe("sendEmail — Mailkube failure logging", () => {
	it("logs the code, never the recipient or the message", async () => {
		refuse(403, "invalid_api_key");
		expect(await sendEmail(ENV, INPUT)).toBe(false);
		expect(calls[0]?.url).toBe(URL);
		expect(lines).toHaveLength(1);
		expect(logLine()).toMatchObject({
			msg: "email.send_failed",
			status: 403,
			provider: "mailkube",
			code: "invalid_api_key",
		});
		expect(lines[0]).not.toContain(VICTIM);
		expect(lines[0]).not.toContain("cannot send to");
	});

	it.each([
		[422, "link_reputation_blocked"],
		[422, "from_domain_not_allowed"],
	])("logs %i %s without the message that echoes the input", async (status, name) => {
		refuse(status, name);
		expect(await sendEmail(ENV, INPUT)).toBe(false);
		expect(calls[0]?.url).toBe(URL);
		expect(logLine()).toMatchObject({ status, provider: "mailkube", code: name });
		expect(lines[0]).not.toContain(VICTIM);
	});

	it("reads the code from `name`, not from a `code` field", async () => {
		respondWith(400, JSON.stringify({ code: "validation_error", message: "bad" }));
		await sendEmail(ENV, INPUT);
		expect(logLine().code).toBe("unknown");
	});

	it("does not log a name that carries a person's name", async () => {
		respondWith(422, JSON.stringify({ name: "Invalid recipient Alice Smith" }));
		await sendEmail(ENV, INPUT);
		expect(logLine().code).toBe("unknown");
		expect(lines[0]).not.toContain("Alice");
	});

	it("clamps an oversized name", async () => {
		respondWith(422, JSON.stringify({ name: "x".repeat(100) }));
		await sendEmail(ENV, INPUT);
		expect(logLine().code).toBe("unknown");
	});

	it("logs unknown for a body without a name", async () => {
		respondWith(500, JSON.stringify({ message: `failed for ${VICTIM}` }));
		await sendEmail(ENV, INPUT);
		expect(logLine().code).toBe("unknown");
		expect(lines[0]).not.toContain(VICTIM);
	});

	it("logs unparsed for a body that is not JSON", async () => {
		respondWith(502, `<html>upstream failed for ${VICTIM}</html>`);
		await sendEmail(ENV, INPUT);
		expect(logLine().code).toBe("unparsed");
		expect(lines[0]).not.toContain(VICTIM);
	});

	it("logs a thrown fetch with the provider", async () => {
		vi.stubGlobal("fetch", async () => {
			throw new Error("network down");
		});
		expect(await sendEmail(ENV, INPUT)).toBe(false);
		expect(logLine()).toMatchObject({ msg: "email.send_error", provider: "mailkube" });
	});
});
