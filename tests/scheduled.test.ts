/**
 * Cron-pass isolation (issue #16). The scheduled handler runs six
 * independent passes per tick — email digest + moderator digest + webhook
 * retries + Telegram digest + IP-hash retention + audit-log retention — each
 * under its
 * own waitUntil with its own catch. These tests pin that a throw in any pass
 * (a) never skips the others and (b) is caught and logged rather than surfacing
 * as an unhandled rejection.
 *
 * The run* functions are mocked at the module boundary; everything
 * else in src/index.ts loads for real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/digest", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/lib/digest")>()),
	runDigest: vi.fn(),
}));
vi.mock("../src/lib/moderator-digest", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/lib/moderator-digest")>()),
	runModeratorDigest: vi.fn(),
}));
vi.mock("../src/lib/webhook", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/lib/webhook")>()),
	runWebhookRetries: vi.fn(),
}));
vi.mock("../src/lib/discord-digest", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/lib/discord-digest")>()),
	runDiscordDigest: vi.fn(),
}));
vi.mock("../src/lib/telegram-digest", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/lib/telegram-digest")>()),
	runTelegramDigest: vi.fn(),
}));
vi.mock("../src/db/ip-retention", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/db/ip-retention")>()),
	runIpRetention: vi.fn(),
}));
vi.mock("../src/db/audit-retention", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/db/audit-retention")>()),
	runAuditRetention: vi.fn(),
}));
vi.mock("../src/lib/cron-pruning", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/lib/cron-pruning")>()),
	runCronPruning: vi.fn(),
}));

import worker from "../src/index";
import { runIpRetention } from "../src/db/ip-retention";
import { runAuditRetention } from "../src/db/audit-retention";
import { runCronPruning } from "../src/lib/cron-pruning";
import { runDigest } from "../src/lib/digest";
import { log } from "../src/lib/log";
import { runDiscordDigest } from "../src/lib/discord-digest";
import { runModeratorDigest } from "../src/lib/moderator-digest";
import { runTelegramDigest } from "../src/lib/telegram-digest";
import { runWebhookRetries } from "../src/lib/webhook";

// Collects waitUntil promises so the test can settle them and prove
// none reject.
const makeCtx = () => {
	const tracked: Promise<unknown>[] = [];
	const ctx = {
		waitUntil: (p: Promise<unknown>) => {
			tracked.push(p);
		},
		passThroughOnException: () => {},
	} as unknown as ExecutionContext;
	return { ctx, tracked };
};

const scheduled = (ctx: ExecutionContext) =>
	worker.scheduled(
		{} as ScheduledEvent,
		{} as Parameters<typeof worker.scheduled>[1],
		ctx,
	);

describe("scheduled handler pass isolation", () => {
	let errSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		vi.mocked(runDigest).mockReset().mockResolvedValue(undefined);
		vi.mocked(runModeratorDigest).mockReset().mockResolvedValue(undefined);
		vi.mocked(runWebhookRetries).mockReset().mockResolvedValue(undefined);
		vi.mocked(runTelegramDigest).mockReset().mockResolvedValue(undefined);
		vi.mocked(runDiscordDigest).mockReset().mockResolvedValue(undefined);
		vi.mocked(runIpRetention).mockReset().mockResolvedValue(undefined);
		vi.mocked(runAuditRetention).mockReset().mockResolvedValue(undefined);
		vi.mocked(runCronPruning).mockReset().mockResolvedValue({
			notifications: 0,
			moderatorNotifications: 0,
			ownerTokens: 0,
		});
		errSpy = vi.spyOn(log, "error").mockImplementation(() => {});
	});

	afterEach(() => {
		errSpy.mockRestore();
	});

	it("runs all passes under separate waitUntil calls", async () => {
		const { ctx, tracked } = makeCtx();
		await scheduled(ctx);
		expect(tracked).toHaveLength(9);
		await Promise.all(tracked);
		expect(runDigest).toHaveBeenCalledTimes(1);
		expect(runModeratorDigest).toHaveBeenCalledTimes(1);
		expect(runWebhookRetries).toHaveBeenCalledTimes(1);
		expect(runTelegramDigest).toHaveBeenCalledTimes(1);
		expect(runDiscordDigest).toHaveBeenCalledTimes(1);
		expect(runIpRetention).toHaveBeenCalledTimes(1);
		expect(runAuditRetention).toHaveBeenCalledTimes(1);
		expect(runCronPruning).toHaveBeenCalledTimes(1);
		expect(errSpy).not.toHaveBeenCalled();
	});

	it("a digest failure doesn't skip the other passes and is caught + logged", async () => {
		vi.mocked(runDigest).mockRejectedValue(new Error("digest boom"));
		const { ctx, tracked } = makeCtx();
		await scheduled(ctx);
		// All promises settle without rejection — the catch is inside.
		await expect(Promise.all(tracked)).resolves.toBeDefined();
		expect(runWebhookRetries).toHaveBeenCalledTimes(1);
		expect(runTelegramDigest).toHaveBeenCalledTimes(1);
		expect(errSpy).toHaveBeenCalledWith(
			"scheduled.digest",
			expect.objectContaining({
				error: expect.stringContaining("digest boom"),
			}),
		);
	});

	it("a moderator-digest failure doesn't skip the other passes and is caught + logged", async () => {
		vi.mocked(runModeratorDigest).mockRejectedValue(new Error("mod boom"));
		const { ctx, tracked } = makeCtx();
		await scheduled(ctx);
		await expect(Promise.all(tracked)).resolves.toBeDefined();
		expect(runDigest).toHaveBeenCalledTimes(1);
		expect(runWebhookRetries).toHaveBeenCalledTimes(1);
		expect(errSpy).toHaveBeenCalledWith(
			"scheduled.moderator_digest",
			expect.objectContaining({
				error: expect.stringContaining("mod boom"),
			}),
		);
	});

	it("a webhook-retries failure doesn't skip the other passes and is caught + logged", async () => {
		vi.mocked(runWebhookRetries).mockRejectedValue(new Error("retry boom"));
		const { ctx, tracked } = makeCtx();
		await scheduled(ctx);
		await expect(Promise.all(tracked)).resolves.toBeDefined();
		expect(runDigest).toHaveBeenCalledTimes(1);
		expect(runTelegramDigest).toHaveBeenCalledTimes(1);
		expect(errSpy).toHaveBeenCalledWith(
			"scheduled.webhook_retries",
			expect.objectContaining({ error: expect.stringContaining("retry boom") }),
		);
	});

	it("a telegram-digest failure doesn't skip the other passes and is caught + logged", async () => {
		vi.mocked(runTelegramDigest).mockRejectedValue(new Error("tg boom"));
		const { ctx, tracked } = makeCtx();
		await scheduled(ctx);
		await expect(Promise.all(tracked)).resolves.toBeDefined();
		expect(runDigest).toHaveBeenCalledTimes(1);
		expect(runWebhookRetries).toHaveBeenCalledTimes(1);
		expect(errSpy).toHaveBeenCalledWith(
			"scheduled.telegram_digest",
			expect.objectContaining({ error: expect.stringContaining("tg boom") }),
		);
	});

	it("an ip-retention failure doesn't skip the other passes and is caught + logged", async () => {
		vi.mocked(runIpRetention).mockRejectedValue(new Error("retention boom"));
		const { ctx, tracked } = makeCtx();
		await scheduled(ctx);
		await expect(Promise.all(tracked)).resolves.toBeDefined();
		expect(runDigest).toHaveBeenCalledTimes(1);
		expect(runWebhookRetries).toHaveBeenCalledTimes(1);
		expect(runTelegramDigest).toHaveBeenCalledTimes(1);
		expect(errSpy).toHaveBeenCalledWith(
			"scheduled.ip_retention",
			expect.objectContaining({
				error: expect.stringContaining("retention boom"),
			}),
		);
	});

	it("an audit-retention failure doesn't skip the other passes and is caught + logged", async () => {
		vi.mocked(runAuditRetention).mockRejectedValue(new Error("audit boom"));
		const { ctx, tracked } = makeCtx();
		await scheduled(ctx);
		await expect(Promise.all(tracked)).resolves.toBeDefined();
		expect(runDigest).toHaveBeenCalledTimes(1);
		expect(runWebhookRetries).toHaveBeenCalledTimes(1);
		expect(runIpRetention).toHaveBeenCalledTimes(1);
		expect(errSpy).toHaveBeenCalledWith(
			"scheduled.audit_retention",
			expect.objectContaining({ error: expect.stringContaining("audit boom") }),
		);
	});

	it("a cron-pruning failure doesn't skip the other passes and is caught + logged", async () => {
		vi.mocked(runCronPruning).mockRejectedValue(new Error("prune boom"));
		const { ctx, tracked } = makeCtx();
		await scheduled(ctx);
		await expect(Promise.all(tracked)).resolves.toBeDefined();
		expect(runDigest).toHaveBeenCalledTimes(1);
		expect(runWebhookRetries).toHaveBeenCalledTimes(1);
		expect(errSpy).toHaveBeenCalledWith(
			"scheduled.cron_pruning",
			expect.objectContaining({ error: expect.stringContaining("prune boom") }),
		);
	});
});
