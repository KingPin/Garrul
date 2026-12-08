/**
 * Brevo adapter in src/lib/email.ts, selected by EMAIL_PROVIDER=brevo.
 *
 * Pins the request shape Brevo accepts (verified by a live send), the sender
 * parse from EMAIL_FROM, and the same "no PII in logs" guarantee the Resend
 * path has: Brevo's `message` echoes input, and its `code` is logged only
 * when it is a known shape.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emailConfigured, sendEmail } from "../src/lib/email";

const ENV = { EMAIL_PROVIDER: "brevo", BREVO_API_KEY: "xkeysib-test" };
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
const ok = () => respondWith(201, JSON.stringify({ messageId: "<x@relay>" }));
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
		expect(emailConfigured({ EMAIL_PROVIDER: "resend", RESEND_API_KEY: "k" })).toBe(true);
		expect(emailConfigured({ EMAIL_PROVIDER: "brevo", BREVO_API_KEY: "k" })).toBe(true);
		expect(emailConfigured({ EMAIL_PROVIDER: "brevo", RESEND_API_KEY: "k" })).toBe(false);
		expect(emailConfigured({ EMAIL_PROVIDER: "resend", BREVO_API_KEY: "k" })).toBe(false);
		expect(
			emailConfigured({ EMAIL_PROVIDER: "smtp", RESEND_API_KEY: "k", BREVO_API_KEY: "k" }),
		).toBe(false);
		expect(emailConfigured({})).toBe(false);
	});
});

describe("sendEmail — Brevo request", () => {
	it("posts Brevo's shape with the api-key header", async () => {
		ok();
		expect(await sendEmail(ENV, { ...INPUT, text: "hi", headers: UNSUB })).toBe(true);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe("https://api.brevo.com/v3/smtp/email");
		expect(calls[0]?.init.headers).toEqual({
			"api-key": "xkeysib-test",
			"content-type": "application/json",
		});
		expect(body()).toEqual({
			sender: { name: "Garrul", email: "comments@example.com" },
			to: [{ email: VICTIM }],
			subject: "New reply",
			htmlContent: "<p>hi</p>",
			textContent: "hi",
			headers: UNSUB,
		});
		expect(lines).toEqual([]);
	});

	it("omits textContent and headers when the input has none", async () => {
		ok();
		await sendEmail(ENV, INPUT);
		expect(body()).not.toHaveProperty("textContent");
		expect(body()).not.toHaveProperty("headers");
	});

	it.each([
		['"Sum Guy" <c@example.com>', { name: "Sum Guy", email: "c@example.com" }],
		["c@example.com", { email: "c@example.com" }],
		[" <c@example.com> ", { email: "c@example.com" }],
		['"Alex \\"Ace\\" Lee" <c@example.com>', { name: 'Alex "Ace" Lee', email: "c@example.com" }],
		['"A <b>" <c@example.com>', { name: "A <b>", email: "c@example.com" }],
	])("parses sender %s", async (from, sender) => {
		ok();
		await sendEmail(ENV, { ...INPUT, from });
		expect(body().sender).toEqual(sender);
	});

	it("clamps the sender name to Brevo's 70 chars", async () => {
		ok();
		await sendEmail(ENV, { ...INPUT, from: `${"n".repeat(80)} <c@example.com>` });
		expect((body().sender as { name: string }).name).toHaveLength(70);
	});
});

describe("sendEmail — Brevo failure logging", () => {
	it("logs the code, never the recipient or the message", async () => {
		respondWith(401, JSON.stringify({ message: "Key not found", code: "unauthorized" }));
		expect(await sendEmail(ENV, INPUT)).toBe(false);
		expect(lines).toHaveLength(1);
		expect(logLine()).toMatchObject({
			msg: "email.send_failed",
			status: 401,
			provider: "brevo",
			code: "unauthorized",
		});
		expect(lines[0]).not.toContain(VICTIM);
		expect(lines[0]).not.toContain("Key not found");
	});

	it("passes a documented space-containing code through verbatim", async () => {
		respondWith(
			400,
			JSON.stringify({
				code: "DNS records not properly configured",
				message: `cannot send to ${VICTIM}`,
			}),
		);
		expect(await sendEmail(ENV, INPUT)).toBe(false);
		expect(logLine().code).toBe("DNS records not properly configured");
		expect(lines[0]).not.toContain(VICTIM);
	});

	it("does not log a code that carries a name", async () => {
		respondWith(400, JSON.stringify({ code: "Invalid recipient Alice Smith" }));
		await sendEmail(ENV, INPUT);
		expect(logLine().code).toBe("unknown");
		expect(lines[0]).not.toContain("Alice");
	});

	it("clamps oversized and unparseable codes", async () => {
		respondWith(400, JSON.stringify({ code: "x".repeat(100) }));
		await sendEmail(ENV, INPUT);
		expect(logLine().code).toBe("unknown");

		lines = [];
		respondWith(502, `<html>upstream failed for ${VICTIM}</html>`);
		await sendEmail(ENV, INPUT);
		expect(logLine().code).toBe("unparsed");
		expect(lines[0]).not.toContain(VICTIM);
	});
});
