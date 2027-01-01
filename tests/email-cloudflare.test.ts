/**
 * Cloudflare Email Sending adapter in src/lib/email.ts, selected by
 * EMAIL_PROVIDER=cloudflare.
 *
 * Pins the message the binding is handed and the "no PII in logs" guarantee the
 * other two have: a rejection's `message` can quote the recipient, so only a
 * `code` of the documented shape is logged.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emailConfigured, sendEmail, sendEmailDetailed } from "../src/lib/email";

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

const send = vi.fn();
const ENV = { EMAIL_PROVIDER: "cloudflare", EMAIL: { send } as unknown as SendEmail };
let lines: string[];

beforeEach(() => {
	lines = [];
	send.mockReset().mockResolvedValue({ messageId: "x" });
	vi.spyOn(console, "log").mockImplementation((s: unknown) => {
		lines.push(String(s));
	});
	vi.stubGlobal("fetch", () => {
		throw new Error("the binding path must not fetch");
	});
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it("is configured by the binding, and only when selected", () => {
	expect(emailConfigured(ENV)).toBe(true);
	expect(emailConfigured({ EMAIL_PROVIDER: "cloudflare" })).toBe(false);
	expect(emailConfigured({ EMAIL_PROVIDER: "cloudflare", RESEND_API_KEY: "k" })).toBe(false);
	expect(emailConfigured({ ...ENV, EMAIL_PROVIDER: "resend" })).toBe(false);
});

describe("the message", () => {
	it("splits the sender and passes the unsubscribe headers through", async () => {
		expect(await sendEmail(ENV, { ...INPUT, text: "hi", headers: UNSUB })).toBe(true);
		expect(send.mock.calls).toEqual([
			[
				{
					from: { name: "Garrul", email: "comments@example.com" },
					to: VICTIM,
					subject: "New reply",
					html: "<p>hi</p>",
					text: "hi",
					headers: UNSUB,
				},
			],
		]);
		expect(lines).toEqual([]);
	});

	it("sends a bare address as a string, and omits what the input lacks", async () => {
		await sendEmail(ENV, { ...INPUT, from: "comments@example.com" });
		expect(send.mock.calls[0]?.[0]).toEqual({
			from: "comments@example.com",
			to: VICTIM,
			subject: "New reply",
			html: "<p>hi</p>",
		});
	});
});

describe("failures", () => {
	const reject = (code?: unknown) =>
		send.mockRejectedValue(Object.assign(new Error(`cannot send to ${VICTIM}`), { code }));

	it("logs the code, never the recipient", async () => {
		reject("E_RECIPIENT_PLAN_RESTRICTED");
		expect(await sendEmailDetailed(ENV, INPUT)).toEqual({
			ok: false,
			code: "E_RECIPIENT_PLAN_RESTRICTED",
		});
		expect(lines).toHaveLength(1);
		expect(JSON.parse(lines[0] as string)).toMatchObject({
			msg: "email.send_failed",
			provider: "cloudflare",
			code: "E_RECIPIENT_PLAN_RESTRICTED",
		});
		expect(lines[0]).not.toContain(VICTIM);
	});

	it.each([undefined, 7, `E_${VICTIM}`, "Invalid recipient Alice"])(
		"reports code %s as unknown",
		async (code) => {
			reject(code);
			expect(await sendEmailDetailed(ENV, INPUT)).toEqual({ ok: false, code: "unknown" });
			expect(lines[0]).not.toMatch(/subscriber|Alice/);
		},
	);

	it("gives up after 10s, as the fetch providers do", async () => {
		vi.useFakeTimers();
		send.mockReturnValue(new Promise(() => {}));
		const res = sendEmailDetailed(ENV, INPUT);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(await res).toEqual({ ok: false, code: "E_TIMEOUT" });
	});

	it("leaves no timer behind after a send", async () => {
		vi.useFakeTimers();
		await sendEmail(ENV, INPUT);
		expect(vi.getTimerCount()).toBe(0);
	});
});
