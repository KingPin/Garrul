import type { Bindings } from "../../index";
import { escapeHtml } from "../../admin-ui/escape";
import { renderOperator } from "../../admin-ui/pages/operator";
import {
	auditRetentionStats,
	isAuditRetentionEnabled,
	MIN_AUDIT_RETENTION_DAYS,
	pruneAuditLog,
} from "../../db/audit-retention";
import {
	isRetentionEnabled,
	MIN_RETENTION_DAYS,
	retentionStats,
	sweepExpiredIpHashes,
} from "../../db/ip-retention";
import {
	adminInsertAudit,
	peekCachedQueueCounts,
	type AdminAction,
} from "../../db/queries";
import { rerenderBatch, rerenderStats } from "../../db/rerender";
import { runSeedDemo } from "../../db/seed-demo";
import { runComentarioImport } from "../../lib/import/comentario";
import {
	decodeImportInput,
	ImportTooLargeError,
	MAX_IMPORT_BYTES,
	type ImportPlan,
} from "../../lib/import/core";
import { runCusdisImport } from "../../lib/import/cusdis";
import { runDisqusImport } from "../../lib/import/disqus";
import { runIssoImport } from "../../lib/import/isso";
import { runRemark42Import } from "../../lib/import/remark42";
import { emailConfigured, sendEmailDetailed } from "../../lib/email";
import { log } from "../../lib/log";
import { checkRateLimit } from "../../lib/ratelimit";
import { loadNumbers } from "../../lib/settings";
import { bustSiteFeeds, bustTreeCache } from "../../lib/tree-cache";
import { imageOriginFor } from "../../lib/uploads";
import { peekCachedLatestVersion } from "../../lib/version-check";
import { adminRouter, renderPage, requireAdmin, type Ctx } from "./middleware";

export const importsRoutes = adminRouter();

// Default-deny: only allow seed-demo when ENV is explicitly "dev". A fresh
// deploy that forgot to set ENV=production would otherwise satisfy
// `env.ENV !== "production"` and let an admin seed demo content into a real
// instance. Matches the SameSite=Lax cookie fallback gate in lib/session.ts.
const isSeedDemoAllowed = (env: Bindings): boolean => env.ENV === "dev";

importsRoutes.get("/operator", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;
	const stats = await rerenderStats(c.env.DB);
	const { ip_hash_retention_days, audit_log_retention_days } =
		await loadNumbers(c.env);
	// One `now` for both sweeps' stats so the two cards can't disagree about
	// where the cutoff falls.
	const now = Date.now();
	const retention = await retentionStats(
		c.env.DB,
		ip_hash_retention_days,
		now,
	);
	const auditRetention = await auditRetentionStats(
		c.env.DB,
		audit_log_retention_days,
		now,
	);
	const [updateInfo, queueCounts] = await Promise.all([
		peekCachedLatestVersion(c.env),
		peekCachedQueueCounts(c.env.DB),
	]);
	return c.html(
		renderPage(
			c,
			"Operator",
			renderOperator({
				rerender: stats,
				retention,
				audit_retention: auditRetention,
				seed_demo_allowed: isSeedDemoAllowed(c.env),
				email_diagnostic: {
					configured: emailConfigured(c.env) && Boolean(c.env.EMAIL_FROM),
					provider: c.env.EMAIL_PROVIDER ?? null,
					from: c.env.EMAIL_FROM ?? null,
					admin_email: user.email ?? null,
				},
			}),
			user,
			updateInfo,
			{ queuePending: queueCounts.pending },
		),
	);
});

const RERENDER_MAX_BATCH = 100;

importsRoutes.post("/api/ops/rerender", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;
	const body = await c.req
		.json<{
			batch?: number;
			cursor?: { created_at: number; id: string } | null;
		}>()
		.catch(() => ({}) as Record<string, never>);
	const batchRaw = Number(body.batch ?? 50);
	const batch =
		Number.isFinite(batchRaw) && batchRaw > 0
			? Math.min(RERENDER_MAX_BATCH, Math.floor(batchRaw))
			: 50;
	const cursor =
		body.cursor &&
		typeof body.cursor.created_at === "number" &&
		typeof body.cursor.id === "string"
			? body.cursor
			: null;

	const result = await rerenderBatch(c.env.DB, batch, cursor, imageOriginFor(c.env));
	if (result.processed > 0) {
		await adminInsertAudit(c.env.DB, {
			admin_id: user.id,
			action: "rerender",
			target_kind: "system",
			target_id: null,
			reason: null,
			meta: {
				batch_size: batch,
				processed: result.processed,
				cursor_after: result.next_cursor,
			},
		});
	}
	return c.json({
		ok: true,
		processed: result.processed,
		next_cursor: result.next_cursor,
	});
});

// --- IP-hash retention -----------------------------------------------------
//
// Runs the same sweep as the cron, one batch per call, so an operator who just
// turned retention on doesn't have to wait out a backlog 15 minutes at a time.
// The window itself is not settable here — it's a Settings dial — and the
// endpoint refuses when the resolved value is off or below the floor, rather
// than picking a window of its own. Audited: this destroys data irreversibly,
// so "who drained the hashes" has to be answerable.

importsRoutes.post("/api/ops/ip-retention", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;

	const { ip_hash_retention_days: days } = await loadNumbers(c.env);
	if (!isRetentionEnabled(days)) {
		return c.json(
			{
				error: "retention_disabled",
				retention_days: days,
				min_days: MIN_RETENTION_DAYS,
			},
			400,
		);
	}

	const result = await sweepExpiredIpHashes(c.env.DB, days, Date.now());
	if (result.comments > 0 || result.reports > 0) {
		await adminInsertAudit(c.env.DB, {
			admin_id: user.id,
			action: "ip_retention.sweep",
			target_kind: "system",
			target_id: null,
			reason: null,
			meta: {
				retention_days: days,
				comments: result.comments,
				reports: result.reports,
			},
		});
	}
	return c.json({ ok: true, ...result });
});

// --- Audit-log retention ---------------------------------------------------
//
// Same shape as the IP sweep above: one batch per call so an operator who just
// turned retention on can drain a backlog without waiting out the cron, the
// window itself stays a Settings dial, and the endpoint refuses rather than
// inventing a window when the resolved value is off or below the floor.
//
// Audited, with the same wrinkle worth naming: this writes an audit row
// recording the deletion of audit rows. That is deliberate — the sweep is the
// one action that can erase its own evidence, so the record of it running has
// to survive, and it does: the new row is written now and so is far newer than
// any cutoff it could delete.

importsRoutes.post("/api/ops/audit-retention", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;

	const { audit_log_retention_days: days } = await loadNumbers(c.env);
	if (!isAuditRetentionEnabled(days)) {
		return c.json(
			{
				error: "retention_disabled",
				retention_days: days,
				min_days: MIN_AUDIT_RETENTION_DAYS,
			},
			400,
		);
	}

	const result = await pruneAuditLog(c.env.DB, days, Date.now());
	if (result.deleted > 0) {
		await adminInsertAudit(c.env.DB, {
			admin_id: user.id,
			action: "audit_retention.sweep",
			target_kind: "system",
			target_id: null,
			reason: null,
			meta: { retention_days: days, deleted: result.deleted },
		});
	}
	return c.json({ ok: true, ...result });
});

// ---------------------------- Comment imports ------------------------------
//
// Admin-only. Each source keeps its own endpoint URL so its format sniff and
// published wrong-file error code (`not_disqus_xml`, `not_remark42_export`,
// etc.) stay distinct, while sharing size limits, gzip decoding, cache busting,
// and audit logging here.

// Bound per-slug invalidation so a large multi-post import doesn't spend hundreds
// of cache deletes before clearing the site-wide feeds; excess slugs expire via TTL.
const MAX_IMPORT_CACHE_BUST_SLUGS = 25;

const bustImportCaches = async (
	env: Bindings,
	reqUrl: string,
	slugs: string[],
): Promise<void> => {
	if (slugs.length === 0) return;
	await bustSiteFeeds(env, reqUrl);
	const numbers = await loadNumbers(env).catch(() => undefined);
	for (const slug of slugs.slice(0, MAX_IMPORT_CACHE_BUST_SLUGS)) {
		await bustTreeCache(env, reqUrl, slug, numbers, { siteFeeds: false });
	}
};

type ImportBaseOpts = {
	dry_run: boolean;
	include_deleted: boolean;
	include_spam: boolean;
	onTouchedSlugs: (slugs: string[]) => void;
};

type ImportSpec = {
	wrongFormatError: string;
	action: AdminAction;
	sniff: (doc: string) => boolean;
	run: (
		c: Ctx,
		doc: string,
		secret: string,
		baseOpts: ImportBaseOpts,
	) => Promise<ImportPlan>;
};

const SAFE_IMPORT_ERR_RE =
	/^(?:could not gunzip import:|(?:isso|comentario|commento|disqus|cusdis|remark42)\b)/i;

const sanitizeImportError = (err: unknown, action: string): string => {
	const msg = err instanceof Error ? err.message : String(err);
	if (SAFE_IMPORT_ERR_RE.test(msg) && !/D1_ERROR|SQLITE/i.test(msg)) {
		return msg;
	}
	const ref = Math.random().toString(36).slice(2, 10);
	log.error("admin_import_failed", { action, ref, error: msg });
	return `internal_error (ref: ${ref})`;
};

const handleImport = async (c: Ctx, spec: ImportSpec): Promise<Response> => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;

	const contentLength = Number(c.req.header("content-length") ?? "0");
	if (contentLength > MAX_IMPORT_BYTES) {
		return c.json({ error: "too_large" }, 413);
	}
	// Byte-accurate recheck for bodies that dodge the header check (e.g.
	// chunked encoding with no content-length). String .length counts
	// UTF-16 code units, which undercounts UTF-8 bytes for multibyte
	// content — so measure the raw bytes before decoding.
	const buf = await c.req.arrayBuffer();
	if (buf.byteLength === 0) return c.json({ error: "empty_body" }, 400);
	if (buf.byteLength > MAX_IMPORT_BYTES) {
		return c.json({ error: "too_large" }, 413);
	}

	let doc: string;
	try {
		doc = await decodeImportInput(buf);
	} catch (err) {
		if (err instanceof ImportTooLargeError) {
			return c.json({ error: "too_large" }, 413);
		}
		return c.json({ error: spec.wrongFormatError }, 400);
	}
	if (!spec.sniff(doc)) {
		return c.json({ error: spec.wrongFormatError }, 400);
	}

	const dryRun = c.req.header("x-dry-run") === "1";
	const includeDeleted = c.req.header("x-include-deleted") === "1";
	const includeSpam = c.req.header("x-include-spam") === "1";

	// Reuse IP_HASH_SECRET for the importer's HMAC-derived ghost
	// provider_id. Same secret rotation rules apply.
	const secret = c.env.IP_HASH_SECRET;
	if (!secret) return c.json({ error: "ip_hash_secret_missing" }, 500);

	try {
		let touchedSlugs: string[] = [];
		const plan = await spec.run(c, doc, secret, {
			dry_run: dryRun,
			include_deleted: includeDeleted,
			include_spam: includeSpam,
			onTouchedSlugs: (slugs) => {
				touchedSlugs = slugs;
			},
		});
		if (!dryRun && touchedSlugs.length > 0) {
			await bustImportCaches(c.env, c.req.url, touchedSlugs);
		}
		await adminInsertAudit(c.env.DB, {
			admin_id: user.id,
			action: spec.action,
			target_kind: "system",
			target_id: null,
			meta: { dry_run: dryRun, ...plan },
		});
		return c.json({ ok: true, dry_run: dryRun, plan });
	} catch (err) {
		return c.json({ error: `import_failed:${sanitizeImportError(err, spec.action)}` }, 400);
	}
};

importsRoutes.post("/api/ops/import-disqus", (c) =>
	handleImport(c, {
		wrongFormatError: "not_disqus_xml",
		action: "import.disqus",
		sniff: (xml) => /<disqus\b|<thread\b|<post\b/i.test(xml.slice(0, 4096)),
		run: (ctx, xml, secret, opts) => runDisqusImport(ctx.env.DB, xml, secret, opts),
	}),
);

importsRoutes.post("/api/ops/import-remark42", (c) =>
	handleImport(c, {
		wrongFormatError: "not_remark42_export",
		action: "import.remark42",
		sniff: (jsonl) => {
			const firstLine = jsonl.slice(0, 4096).split("\n", 1)[0]?.trim() ?? "";
			return (
				firstLine.startsWith("{") &&
				(firstLine.includes('"version"') || firstLine.includes('"locator"'))
			);
		},
		run: (ctx, jsonl, secret, opts) => runRemark42Import(ctx.env.DB, jsonl, secret, opts),
	}),
);

importsRoutes.post("/api/ops/import-comentario", (c) =>
	handleImport(c, {
		wrongFormatError: "not_comentario_export",
		action: "import.comentario",
		sniff: (doc) => {
			const head = doc.slice(0, 4096).trimStart();
			return (
				head.startsWith("{") &&
				head.includes('"version"') &&
				!head.includes('"source"')
			);
		},
		run: (ctx, doc, secret, opts) =>
			runComentarioImport(ctx.env.DB, doc, secret, {
				...opts,
				domain: ctx.req.header("x-import-domain")?.trim() || null,
			}),
	}),
);

importsRoutes.post("/api/ops/import-isso", (c) =>
	handleImport(c, {
		wrongFormatError: "not_isso_dump",
		action: "import.isso",
		sniff: (doc) => /^\s*\[\s*[{\]]/.test(doc.slice(0, 4096)),
		run: (ctx, doc, secret, opts) =>
			runIssoImport(ctx.env.DB, doc, secret, {
				...opts,
				site: ctx.req.header("x-import-site")?.trim() || null,
			}),
	}),
);

importsRoutes.post("/api/ops/import-cusdis", (c) =>
	handleImport(c, {
		wrongFormatError: "not_cusdis_dump",
		action: "import.cusdis",
		sniff: (doc) => {
			const head = doc.slice(0, 4096).trimStart();
			return head.startsWith("{") && /"source"\s*:\s*"cusdis"/.test(head);
		},
		run: (ctx, doc, secret, opts) =>
			runCusdisImport(ctx.env.DB, doc, secret, {
				...opts,
				project: ctx.req.header("x-import-domain")?.trim() || null,
				site: ctx.req.header("x-import-site")?.trim() || null,
			}),
	}),
);

importsRoutes.post("/api/ops/seed-demo", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;
	if (!isSeedDemoAllowed(c.env)) {
		return c.json({ error: "disabled_in_production" }, 403);
	}
	const result = await runSeedDemo(c.env.DB);
	await adminInsertAudit(c.env.DB, {
		admin_id: user.id,
		action: "seed-demo",
		target_kind: "system",
		target_id: null,
		reason: null,
		meta: result,
	});
	return c.json({ ok: true, ...result });
});

importsRoutes.post("/api/ops/test-email", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;
	const rl = await checkRateLimit(c.req.url, `user:${user.id}`, {
		scope: "ops_test_email",
		env: c.env,
		config: {
			short: { max: 3, windowSec: 60 },
			long: { max: 10, windowSec: 3600 },
		},
	});
	if (!rl.ok) return c.json({ error: "rate_limited" }, 429);
	const from = c.env.EMAIL_FROM;
	if (!emailConfigured(c.env) || !from) {
		return c.json({ error: "email_not_configured" }, 503);
	}
	// Never accept a caller-supplied recipient: always send to the signed-in
	// admin's own account email.
	const to = (user.email ?? "").trim();
	if (!to || !to.includes("@")) {
		return c.json({ error: "admin_email_missing" }, 400);
	}
	const host = new URL(c.req.url).host;
	const provider = c.env.EMAIL_PROVIDER ?? "unknown";
	const ts = new Date().toISOString();
	const res = await sendEmailDetailed(c.env, {
		to,
		from,
		subject: `[Garrul] Test email from ${host}`,
		html: `<p>Your Garrul email provider (<strong>${escapeHtml(provider)}</strong>) is working.</p><p>Instance: <code>${escapeHtml(host)}</code><br>Sent: ${escapeHtml(ts)}</p>`,
		text: `Your Garrul email provider (${provider}) is working.\nInstance: ${host}\nSent: ${ts}\n`,
	});
	await adminInsertAudit(c.env.DB, {
		admin_id: user.id,
		action: "ops.test_email",
		target_kind: "system",
		target_id: "email",
		reason: null,
		// No recipient email in audit_log metadata.
		meta: {
			provider: c.env.EMAIL_PROVIDER ?? "unknown",
			ok: res.ok,
			...(res.ok ? {} : { code: res.code }),
		},
	});
	if (!res.ok) {
		return c.json(
			{
				error: "email_send_failed",
				code: res.code,
				message: `Email send failed (${res.code})`,
			},
			502,
		);
	}
	return c.json({ ok: true, provider: c.env.EMAIL_PROVIDER ?? "unknown" });
});
