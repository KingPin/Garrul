/**
 * The comment POST waits on siteverify, Akismet and Workers AI. Each call is
 * bounded, so a hung provider costs the reader a few seconds rather than
 * holding the request open, and a failed siteverify is a 400, not a 500.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkSpam, type SpamCheckInput } from "../src/lib/spam";
import { verifyTurnstile } from "../src/lib/turnstile";
import { sendEmail } from "../src/lib/email";
import { exchangeCodeForToken, PROVIDERS, type ProviderId } from "../src/lib/oauth";
import { getCachedLatestVersion, getCachedRecentReleases } from "../src/lib/version-check";

const input: SpamCheckInput = {
	body_md: "Hello world",
	author_name: "Daisy",
	author_email: null,
	user_agent: "test-ua",
	post_url: "https://example.com/post",
	is_first_comment: false,
};

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("external call timeouts", () => {
	it("siteverify carries a timeout signal and fails closed when it throws", async () => {
		const fetch = vi.fn(async (_url: string, _init?: RequestInit) => {
			throw new DOMException("timed out", "TimeoutError");
		});
		vi.stubGlobal("fetch", fetch);
		await expect(
			verifyTurnstile("tok", "secret", { expectedHostname: "example.com" }),
		).resolves.toBe(false);
		expect(fetch.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
	});

	it("Akismet carries a timeout signal and reads a timeout as no opinion", async () => {
		const fetch = vi.fn(async (_url: string, _init?: RequestInit) => {
			throw new DOMException("timed out", "TimeoutError");
		});
		vi.stubGlobal("fetch", fetch);
		const env = {
			SPAM_PROVIDER: "akismet",
			AKISMET_API_KEY: "k",
			AKISMET_SITE_URL: "https://example.com",
		};
		await expect(checkSpam(env, input)).resolves.toBeNull();
		expect(fetch.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
	});

	it("a Workers AI call that never answers is no opinion after 5 s", async () => {
		vi.useFakeTimers();
		const ai = { run: vi.fn(() => new Promise(() => {})) };
		const v = checkSpam({ SPAM_PROVIDER: "workers-ai", AI: ai as unknown as Ai }, input);
		await vi.advanceTimersByTimeAsync(5_000);
		await expect(v).resolves.toBeNull();
	});
	it("a decisions call carries a 5 s timeout signal, and a timeout is no opinion", async () => {
		// Fake timers can't drive AbortSignal.timeout, so pin the deadline at
		// the call instead of waiting it out.
		const timeout = vi.spyOn(AbortSignal, "timeout");
		const fetch = vi.fn(async (_url: string, _init?: RequestInit) => {
			throw new DOMException("timed out", "TimeoutError");
		});
		vi.stubGlobal("fetch", fetch);
		const env = { SPAM_PROVIDER: "decisions", SPAM_DECISIONS_API_KEY: "k" };
		await expect(
			checkSpam(env, input, 70, "clef-flash", "vendor/decider"),
		).resolves.toBeNull();
		expect(timeout).toHaveBeenCalledWith(5_000);
		expect(fetch.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
		timeout.mockRestore();
	});

	it("a decisions body that times out mid-read is no opinion", async () => {
		// The timeout signal also aborts the body stream, so res.json() rejects.
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({
				ok: true,
				status: 200,
				json: () => Promise.reject(new DOMException("timed out", "TimeoutError")),
			})),
		);
		const env = { SPAM_PROVIDER: "decisions", SPAM_DECISIONS_API_KEY: "k" };
		await expect(
			checkSpam(env, input, 70, "clef-flash", "vendor/decider"),
		).resolves.toBeNull();
	});

	it("sendEmail carries a 10s timeout signal for every provider and returns false on timeout", async () => {
		const timeout = vi.spyOn(AbortSignal, "timeout");
		const warn = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			for (const env of [
				{ EMAIL_PROVIDER: "resend", RESEND_API_KEY: "re_test" },
				{ EMAIL_PROVIDER: "brevo", BREVO_API_KEY: "xkeysib_test" },
				{ EMAIL_PROVIDER: "mailkube", MAILKUBE_API_KEY: "mk_test" },
			]) {
				const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
					throw new DOMException("timed out", "TimeoutError");
				});
				vi.stubGlobal("fetch", fetchMock);
				await expect(
					sendEmail(env, {
						to: "reader@example.com",
						from: "Garrul <no-reply@example.com>",
						subject: "Hi",
						html: "<p>Hi</p>",
					}),
				).resolves.toBe(false);
				expect(timeout).toHaveBeenCalledWith(10_000);
				expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
			}
		} finally {
			warn.mockRestore();
			timeout.mockRestore();
		}
	});

	it("sendEmail cancels 2xx response bodies and still returns true if cancel() rejects", async () => {
		const cancelOk = vi.fn(async () => {});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({
				ok: true,
				status: 200,
				body: { cancel: cancelOk },
			})),
		);
		const env = { EMAIL_PROVIDER: "resend", RESEND_API_KEY: "re_test" };
		const msg = {
			to: "reader@example.com",
			from: "Garrul <no-reply@example.com>",
			subject: "Hi",
			html: "<p>Hi</p>",
		};
		await expect(sendEmail(env, msg)).resolves.toBe(true);
		expect(cancelOk).toHaveBeenCalledTimes(1);

		const cancelErr = vi.fn(async () => {
			throw new Error("stream error");
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({
				ok: true,
				status: 200,
				body: { cancel: cancelErr },
			})),
		);
		await expect(sendEmail(env, msg)).resolves.toBe(true);
		expect(cancelErr).toHaveBeenCalledTimes(1);
	});

	it("OAuth token exchange and all provider profile fetches carry 10s timeouts", async () => {
		const timeout = vi.spyOn(AbortSignal, "timeout");
		try {
			const timeoutFetch = vi.fn(async (_url: string, _init?: RequestInit) => {
				throw new DOMException("timed out", "TimeoutError");
			});
			vi.stubGlobal("fetch", timeoutFetch);
			await expect(
				exchangeCodeForToken("github", "code", "id", "sec", "https://cb"),
			).rejects.toThrow();
			expect(timeout).toHaveBeenCalledWith(10_000);
			expect(timeoutFetch.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);

			for (const provider of Object.keys(PROVIDERS) as ProviderId[]) {
				timeoutFetch.mockClear();
				await expect(PROVIDERS[provider].fetch_profile("tok")).rejects.toThrow();
				expect(timeoutFetch.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
			}

			// GitHub profile fetch makes a second fetch to /user/emails; verify that carries a signal too.
			const ghFetch = vi
				.fn()
				.mockResolvedValueOnce({
					ok: true,
					status: 200,
					json: async () => ({ id: 1, login: "test-user", name: "Test User", avatar_url: null }),
				})
				.mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"));
			vi.stubGlobal("fetch", ghFetch);
			await expect(PROVIDERS.github.fetch_profile("tok")).rejects.toThrow();
			expect(ghFetch).toHaveBeenCalledTimes(2);
			expect(ghFetch.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
			expect(ghFetch.mock.calls[1]?.[1]?.signal).toBeInstanceOf(AbortSignal);
		} finally {
			timeout.mockRestore();
		}
	});

	it("version-check GitHub fetches carry 8s timeouts and return null on timeout", async () => {
		const timeout = vi.spyOn(AbortSignal, "timeout");
		const warn = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			const kv = {
				get: async () => null,
				put: async () => {},
			} as unknown as KVNamespace;
			const timeoutFetch = vi.fn(async (_url: string, _init?: RequestInit) => {
				throw new DOMException("timed out", "TimeoutError");
			});
			vi.stubGlobal("fetch", timeoutFetch);
			await expect(getCachedLatestVersion({ TREE_CACHE: kv })).resolves.toBeNull();
			await expect(getCachedRecentReleases({ TREE_CACHE: kv })).resolves.toBeNull();
			expect(timeout).toHaveBeenCalledWith(8_000);
			expect(timeoutFetch).toHaveBeenCalledTimes(2);
			expect(timeoutFetch.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
			expect(timeoutFetch.mock.calls[1]?.[1]?.signal).toBeInstanceOf(AbortSignal);
		} finally {
			warn.mockRestore();
			timeout.mockRestore();
		}
	});
});
