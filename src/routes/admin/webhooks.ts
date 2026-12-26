import type { Bindings } from "../../index";
import { accessDeniedHtml } from "../../admin-ui/layout";
import {
	renderWebhookForm,
	renderWebhooksList,
	type WebhookFormData,
} from "../../admin-ui/pages/webhooks";
import {
	adminInsertAudit,
	createWebhookEndpoint,
	deleteWebhookEndpoint,
	getWebhookEndpoint,
	isWebhookAdapter,
	listRecentWebhookDeliveries,
	listWebhookEndpoints,
	MAX_WEBHOOK_ENDPOINTS,
	peekCachedQueueCounts,
	retryWebhookDelivery,
	updateWebhookEndpoint,
	type WebhookAdapter,
	type WebhookDeliveryFilter,
	type WebhookDeliveryStatus,
	type WebhookEndpoint,
} from "../../db/queries";
import { SNOWFLAKE_RE, discordEnabled, validateDiscordChannel } from "../../lib/discord";
import { checkRateLimit } from "../../lib/ratelimit";
import { loadDiscordSettings } from "../../lib/settings";
import { checkOutboundUrl } from "../../lib/url-safety";
import { peekCachedLatestVersion } from "../../lib/version-check";
import { sendWebhookTest } from "../../lib/webhook";
import { adminRouter, renderPage, requireAdmin } from "./middleware";

export const webhooksRoutes = adminRouter();

// -------------------------- webhook endpoints -------------------------------
//
// Operator-only CRUD for /webhook_endpoints rows. Mods don't see this; webhook
// configuration is operator territory (secrets, outbound URLs).
//
// The env-shim banner is driven by a stale `WEBHOOK_URL` env var coexisting
// with a populated table — that's the misconfiguration that buys the user
// the legacy unsigned-no-retry semantics. If the table is empty, the shim is
// the only delivery surface and the banner reminds the operator to migrate.

const isEnvShimActive = (env: Bindings, endpoints: WebhookEndpoint[]): boolean =>
	Boolean(env.WEBHOOK_URL) && endpoints.length === 0;

webhooksRoutes.get("/webhooks", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;
	const endpointId = (c.req.query("endpoint_id") ?? "").trim();
	const statusRaw = (c.req.query("status") ?? "").trim();
	const status: WebhookDeliveryStatus | undefined =
		statusRaw === "pending" || statusRaw === "delivered" || statusRaw === "giveup"
			? statusRaw
			: undefined;
	const filter: WebhookDeliveryFilter = {};
	if (endpointId) filter.endpoint_id = endpointId;
	if (status) filter.status = status;
	const [updateInfo, endpoints, deliveries, queueCounts] = await Promise.all([
		peekCachedLatestVersion(c.env),
		listWebhookEndpoints(c.env.DB),
		listRecentWebhookDeliveries(c.env.DB, 50, filter),
		peekCachedQueueCounts(c.env.DB),
	]);
	return c.html(
		renderPage(
			c,
			"Webhooks",
			renderWebhooksList(
				endpoints,
				{
					active: isEnvShimActive(c.env, endpoints),
					url: c.env.WEBHOOK_URL ?? "",
				},
				deliveries,
				{ endpoint_id: endpointId, status: status ?? "" },
			),
			user,
			updateInfo,
			{ queuePending: queueCounts.pending },
		),
	);
});

// Must stay above /webhooks/:id so "new" is not captured as an id.
webhooksRoutes.get("/webhooks/new", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;
	const [updateInfo, queueCounts] = await Promise.all([
		peekCachedLatestVersion(c.env),
		peekCachedQueueCounts(c.env.DB),
	]);
	const data: WebhookFormData = { endpoint: null, error: null };
	return c.html(
		renderPage(c, "Add webhook", renderWebhookForm(data), user, updateInfo, {
			queuePending: queueCounts.pending,
		}),
	);
});

webhooksRoutes.get("/webhooks/:id", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;
	const id = c.req.param("id");
	const endpoint = await getWebhookEndpoint(c.env.DB, id);
	if (!endpoint) {
		return c.html(
			accessDeniedHtml(404, "That webhook endpoint no longer exists."),
			404,
		);
	}
	const [updateInfo, queueCounts] = await Promise.all([
		peekCachedLatestVersion(c.env),
		peekCachedQueueCounts(c.env.DB),
	]);
	const data: WebhookFormData = { endpoint, error: null };
	return c.html(
		renderPage(c, "Edit webhook", renderWebhookForm(data), user, updateInfo, {
			queuePending: queueCounts.pending,
		}),
	);
});

// Validation helpers used by both POST and PATCH. Centralized so an
// operator who PATCHes a URL gets the same SSRF/scheme checks as a
// fresh create.
type WebhookBody = {
	url?: unknown;
	secret?: unknown;
	events?: unknown;
	adapter?: unknown;
	enabled?: unknown;
};

type WebhookFields = {
	url: string;
	// Three-state, and the distinction matters: absent = leave whatever is
	// stored alone, null = clear the secret, string = set it. The edit form no
	// longer prefills the stored value (it's write-only), so a two-state
	// `string | null` would silently unsign every endpoint on the next save.
	// updateWebhookEndpoint already skips keys that are undefined.
	secret?: string | null | undefined;
	events: string[] | null;
	adapter: WebhookAdapter;
	enabled: boolean;
};

const VALID_EVENTS = [
	"comment.posted",
	"comment.edited",
	"comment.deleted",
	"comment.approved",
	"comment.spam",
	"comment.reported",
] as const;

const isValidEvent = (v: unknown): v is (typeof VALID_EVENTS)[number] =>
	typeof v === "string" &&
	(VALID_EVENTS as readonly string[]).includes(v);

// Telegram chat id: a signed integer (negative for groups/supergroups, e.g.
// -1001234567890) or a public channel username (@name, 5–32 chars). This is
// what the telegram adapter stores in the `url` column instead of a URL.
const isValidTelegramChatId = (v: string): boolean =>
	/^-?\d{1,20}$/.test(v) || /^@[A-Za-z][A-Za-z0-9_]{4,31}$/.test(v);

const parseWebhookBody = async (
	body: WebhookBody,
	env: Bindings,
): Promise<
	{ ok: true; fields: WebhookFields } | { ok: false; error: string }
> => {
	if (typeof body.url !== "string" || body.url.length === 0) {
		return { ok: false, error: "url_required" };
	}

	const adapter = body.adapter ?? "generic";
	if (!isWebhookAdapter(adapter)) {
		return { ok: false, error: "adapter_invalid" };
	}

	// The telegram adapter repurposes the `url` field as a destination chat id
	// (the real target is the fixed Bot API host, composed from
	// TELEGRAM_BOT_TOKEN at dispatch). Validate its shape instead of running
	// the URL/SSRF guard, which is built for arbitrary operator URLs.
	if (adapter === "telegram") {
		if (!isValidTelegramChatId(body.url)) {
			return { ok: false, error: "chat_id_invalid" };
		}
	} else if (adapter === "discord_bot") {
		// `url` holds a channel id; the real target is the fixed Discord API host.
		if (!SNOWFLAKE_RE.test(body.url)) {
			return { ok: false, error: "channel_id_invalid" };
		}
		const { guildId } = await loadDiscordSettings(env);
		if (!discordEnabled(env) || !env.DISCORD_BOT_TOKEN || !guildId) {
			return { ok: false, error: "discord_not_configured" };
		}
		const ch = await validateDiscordChannel(
			env.DISCORD_BOT_TOKEN,
			body.url,
			guildId,
		);
		if (!ch.ok) return { ok: false, error: ch.error };
	} else {
		// allowHttp only in dev — production endpoints must be https to make
		// the signing+secret guarantees meaningful end-to-end.
		const safe = checkOutboundUrl(body.url, { allowHttp: env.ENV === "dev" });
		if (!safe.ok) return { ok: false, error: `url:${safe.reason}` };
	}

	// undefined stays undefined all the way to the UPDATE, which is what keeps a
	// blank field on the edit form from wiping a secret the form can no longer
	// show. An explicit null (the "remove signing" button) still clears it.
	let secret: string | null | undefined;
	if (body.secret === null) {
		secret = null;
	} else if (body.secret !== undefined && body.secret !== "") {
		if (typeof body.secret !== "string") {
			return { ok: false, error: "secret_invalid" };
		}
		// 16 bytes of entropy minimum — anything shorter is unsafe for HMAC
		// signing and almost certainly a typo (admin meant "no secret").
		if (body.secret.length < 16) {
			return { ok: false, error: "secret_too_short" };
		}
		if (body.secret.length > 256) {
			return { ok: false, error: "secret_too_long" };
		}
		secret = body.secret;
	}

	let events: string[] | null = null;
	if (body.events !== undefined && body.events !== null) {
		if (!Array.isArray(body.events)) {
			return { ok: false, error: "events_invalid" };
		}
		const filtered = body.events.filter(isValidEvent);
		if (filtered.length !== body.events.length) {
			return { ok: false, error: "events_unknown" };
		}
		// Every known event selected = "no filter"; store NULL so receivers
		// see future events too without a re-save.
		events = filtered.length === VALID_EVENTS.length ? null : filtered;
	}

	const enabled = body.enabled !== false; // default true

	return {
		ok: true,
		fields: { url: body.url, secret, events, adapter, enabled },
	};
};

webhooksRoutes.post("/api/webhooks", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;
	const body = await c.req.json<WebhookBody>().catch(() => null);
	if (!body) return c.json({ error: "invalid_body" }, 400);
	const parsed = await parseWebhookBody(body, c.env);
	if (!parsed.ok) return c.json({ error: parsed.error }, 400);
	// On create there is nothing to preserve, so "absent" collapses to "unsigned".
	const created = await createWebhookEndpoint(c.env.DB, {
		...parsed.fields,
		secret: parsed.fields.secret ?? null,
	});
	if (!created) {
		return c.json(
			{ error: "webhook_limit_reached", max: MAX_WEBHOOK_ENDPOINTS },
			409,
		);
	}
	await adminInsertAudit(c.env.DB, {
		admin_id: user.id,
		action: "webhook.create",
		target_kind: "webhook",
		target_id: created.id,
		// Never write the secret to the audit log — just whether one is set.
		meta: {
			url: created.url,
			adapter: created.adapter,
			enabled: created.enabled,
			has_secret: created.secret != null,
			events: created.events,
		},
	});
	return c.json({ ok: true, id: created.id });
});

webhooksRoutes.patch("/api/webhooks/:id", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;
	const id = c.req.param("id");
	const existing = await getWebhookEndpoint(c.env.DB, id);
	if (!existing) return c.json({ error: "not_found" }, 404);
	const body = await c.req.json<WebhookBody>().catch(() => null);
	if (!body) return c.json({ error: "invalid_body" }, 400);
	if (
		typeof body.enabled === "boolean" &&
		body.url === undefined &&
		body.adapter === undefined &&
		body.events === undefined &&
		body.secret === undefined
	) {
		await updateWebhookEndpoint(c.env.DB, id, { enabled: body.enabled });
		await adminInsertAudit(c.env.DB, {
			admin_id: user.id,
			action: "webhook.update",
			target_kind: "webhook",
			target_id: id,
			meta: { enabled: body.enabled },
		});
		return c.json({ ok: true, id, enabled: body.enabled });
	}
	const parsed = await parseWebhookBody(body, c.env);
	if (!parsed.ok) return c.json({ error: parsed.error }, 400);
	await updateWebhookEndpoint(c.env.DB, id, parsed.fields);
	await adminInsertAudit(c.env.DB, {
		admin_id: user.id,
		action: "webhook.update",
		target_kind: "webhook",
		target_id: id,
		meta: {
			url: parsed.fields.url,
			adapter: parsed.fields.adapter,
			enabled: parsed.fields.enabled,
			// An absent secret leaves the stored one in place, so report the
			// effective state rather than what the request happened to carry.
			has_secret:
				(parsed.fields.secret === undefined
					? existing.secret
					: parsed.fields.secret) != null,
			secret_rotated:
				parsed.fields.secret !== undefined &&
				parsed.fields.secret !== existing.secret,
			events: parsed.fields.events,
		},
	});
	return c.json({ ok: true, id });
});

webhooksRoutes.post("/api/webhooks/deliveries/:id/retry", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;
	const rl = await checkRateLimit(c.req.url, `user:${user.id}`, {
		scope: "webhook_retry",
		env: c.env,
		config: {
			short: { max: 5, windowSec: 10 },
			long: { max: 30, windowSec: 600 },
		},
	});
	if (!rl.ok) return c.json({ error: "rate_limited" }, 429);
	const id = c.req.param("id");
	const res = await retryWebhookDelivery(c.env.DB, id);
	if (!res.ok) {
		return c.json({ error: res.error }, res.error === "not_found" ? 404 : 409);
	}
	await adminInsertAudit(c.env.DB, {
		admin_id: user.id,
		action: "webhook.retry",
		target_kind: "webhook",
		target_id: res.endpoint_id,
		meta: {
			delivery_id: id,
			prev_attempts: res.prev_attempts,
			endpoint_id: res.endpoint_id,
		},
	});
	return c.json({ ok: true, id, status: "pending" });
});

webhooksRoutes.post("/api/webhooks/:id/test", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;
	const rl = await checkRateLimit(c.req.url, `user:${user.id}`, {
		scope: "webhook_test",
		env: c.env,
		config: {
			short: { max: 3, windowSec: 30 },
			long: { max: 20, windowSec: 3600 },
		},
	});
	if (!rl.ok) return c.json({ error: "rate_limited" }, 429);
	const id = c.req.param("id");
	const existing = await getWebhookEndpoint(c.env.DB, id);
	if (!existing) return c.json({ error: "not_found" }, 404);
	const res = await sendWebhookTest(c.env, existing);
	await adminInsertAudit(c.env.DB, {
		admin_id: user.id,
		action: "webhook.test",
		target_kind: "webhook",
		target_id: id,
		meta: {
			adapter: existing.adapter,
			ok: res.ok,
			status: res.status,
			...(res.error ? { error: res.error } : {}),
		},
	});
	return c.json({
		ok: res.ok,
		status: res.status,
		...(res.error ? { error: res.error } : {}),
	});
});

webhooksRoutes.delete("/api/webhooks/:id", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;
	const id = c.req.param("id");
	const existing = await getWebhookEndpoint(c.env.DB, id);
	if (!existing) return c.json({ error: "not_found" }, 404);
	await deleteWebhookEndpoint(c.env.DB, id);
	await adminInsertAudit(c.env.DB, {
		admin_id: user.id,
		action: "webhook.delete",
		target_kind: "webhook",
		target_id: id,
		meta: { url: existing.url, adapter: existing.adapter },
	});
	return c.json({ ok: true, id });
});
