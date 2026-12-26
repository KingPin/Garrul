import { renderAbout } from "../../admin-ui/pages/about";
import { renderSettings } from "../../admin-ui/pages/settings";
import {
	adminInsertAudit,
	applySettingsBatch,
	deleteSettings,
	getAllSettings,
	peekCachedQueueCounts,
} from "../../db/queries";
import { validateBody } from "../../lib/markdown";
import { checkRateLimit } from "../../lib/ratelimit";
import {
	bustSettingsCache,
	canonicalReactionKinds,
	FLAG_KEYS,
	isReactionKindsKey,
	loadSettings,
	NUMBER_KEYS,
	numberBounds,
	reactionKinds,
	resolveStringInput,
	STRING_KEYS,
	textMax,
	TEXT_KEYS,
} from "../../lib/settings";
import { checkSpam } from "../../lib/spam";
import { parseBlocklist } from "../../lib/spam/blocklist";
import { evaluateLocalHeuristics } from "../../lib/spam/heuristics";
import { CLEF_MODELS, type ClefModel } from "../../lib/spam/workers-ai";
import {
	peekCachedLatestVersion,
	peekCachedRecentReleases,
} from "../../lib/version-check";
import { adminRouter, renderPage, requireAdmin, requireMod } from "./middleware";

export const settingsRoutes = adminRouter();

settingsRoutes.get("/settings", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;
	const [updateInfo, { flags, numbers, strings, texts }, dbRows, queueCounts] = await Promise.all([
		peekCachedLatestVersion(c.env),
		loadSettings(c.env),
		getAllSettings(c.env.DB),
		peekCachedQueueCounts(c.env.DB),
	]);
	const overriddenKeys = new Set(Object.keys(dbRows));
	return c.html(
		renderPage(
			c,
			"Settings",
			renderSettings(c.env, flags, numbers, strings, texts, overriddenKeys),
			user,
			updateInfo,
			{ queuePending: queueCounts.pending },
		),
	);
});

// Persist runtime settings overrides. Body is either
//   { flags: { comments_enabled: bool, … },     — boolean feature toggles
//     numbers: { comments_per_page: 25, … },     — numeric display settings
//     strings: { default_locale: "de", … },      — enumerated string settings
//     texts: { spam_blocklist: "…", … } }        — free-form multi-line text
//   { reset: true }                              — clear all overrides
// The four groups are independent; any subset may be present.
// Admin-only; same-origin CSRF check is enforced by the admin middleware.
const ALL_SETTING_KEYS = new Set<string>([
	...FLAG_KEYS,
	...NUMBER_KEYS,
	...STRING_KEYS,
	...TEXT_KEYS,
]);

type SettingsBody = {
	flags?: Record<string, unknown>;
	numbers?: Record<string, unknown>;
	strings?: Record<string, unknown>;
	texts?: Record<string, unknown>;
	reset?: unknown;
	reset_keys?: unknown;
};

settingsRoutes.post("/settings", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;
	const body = await c.req.json<SettingsBody>().catch(() => null);
	if (!body) return c.json({ error: "invalid_body" }, 400);

	if (body.reset === true) {
		await deleteSettings(c.env.DB, [
			...FLAG_KEYS,
			...NUMBER_KEYS,
			...STRING_KEYS,
			...TEXT_KEYS,
		]);
		await bustSettingsCache(c.env);
		await adminInsertAudit(c.env.DB, {
			admin_id: user.id,
			action: "settings.update",
			target_kind: "system",
			target_id: "settings",
			meta: { reset: true },
		});
		return c.json({ ok: true, reset: true });
	}

	const flagsObj =
		body.flags && typeof body.flags === "object" ? body.flags : null;
	const numbersObj =
		body.numbers && typeof body.numbers === "object" ? body.numbers : null;
	const stringsObj =
		body.strings && typeof body.strings === "object" ? body.strings : null;
	const textsObj =
		body.texts && typeof body.texts === "object" ? body.texts : null;

	let resetKeys: string[] = [];
	if (body.reset_keys !== undefined) {
		if (
			!Array.isArray(body.reset_keys) ||
			body.reset_keys.length === 0 ||
			!body.reset_keys.every(
				(k): k is string => typeof k === "string" && ALL_SETTING_KEYS.has(k),
			)
		) {
			return c.json({ error: "invalid_reset_keys" }, 400);
		}
		resetKeys = Array.from(new Set(body.reset_keys));
	}

	if (!flagsObj && !numbersObj && !stringsObj && !textsObj && resetKeys.length === 0) {
		return c.json({ error: "settings_required" }, 400);
	}

	// Only persist known keys; ignore anything else the client sends.
	const writtenFlags: Record<string, boolean> = {};
	if (flagsObj) {
		for (const key of FLAG_KEYS) {
			const raw = flagsObj[key];
			if (raw === undefined) continue;
			if (typeof raw !== "boolean") {
				return c.json({ error: `invalid_flag:${key}` }, 400);
			}
			writtenFlags[key] = raw;
		}
	}

	// Numbers are validated and clamped into their declared [min,max] so a
	// hostile or fat-fingered value can't reach the slice/render paths.
	const writtenNumbers: Record<string, number> = {};
	if (numbersObj) {
		for (const key of NUMBER_KEYS) {
			const raw = numbersObj[key];
			if (raw === undefined) continue;
			const n = typeof raw === "number" ? raw : Number.parseInt(String(raw), 10);
			if (!Number.isFinite(n)) {
				return c.json({ error: `invalid_number:${key}` }, 400);
			}
			const { min, max } = numberBounds(key);
			writtenNumbers[key] = Math.min(max, Math.max(min, Math.trunc(n)));
		}
	}

	// Strings are whitelisted, not clamped: rejecting an off-list value outright
	// (rather than quietly substituting the default the way the resolver does)
	// means a stale admin page can't silently reset a locale the operator picked.
	const writtenStrings: Record<string, string> = {};
	if (stringsObj) {
		for (const key of STRING_KEYS) {
			const raw = stringsObj[key];
			if (raw === undefined) continue;
			const canonical =
				typeof raw === "string" ? resolveStringInput(key, raw) : null;
			if (!canonical) {
				return c.json({ error: `invalid_string:${key}` }, 400);
			}
			writtenStrings[key] = canonical;
		}
	}

	// Free-form text is neither clamped nor whitelisted, so the only check that
	// applies at this layer is the length bound. Over-long is rejected rather
	// than truncated: the resolver truncates silently because it has nobody to
	// report to, but here there is an operator watching, and quietly discarding
	// the tail of a moderation list is how you end up with rules that "didn't
	// save" for no visible reason.
	//
	// Per-term problems are deliberately not errors — see `parseBlocklist`,
	// which drops an over-long or too-wildcarded term and keeps the rest. The
	// settings page reports what actually parsed so a dropped line is visible
	// without one bad line rejecting the whole save.
	const writtenTexts: Record<string, string> = {};
	if (textsObj) {
		for (const key of TEXT_KEYS) {
			const raw = textsObj[key];
			if (raw === undefined) continue;
			if (typeof raw !== "string") {
				return c.json({ error: `invalid_text:${key}` }, 400);
			}
			const value = raw.trim();
			if (value.length > textMax(key)) {
				return c.json({ error: `text_too_long:${key}` }, 400);
			}
			if (isReactionKindsKey(key)) {
				const kinds = canonicalReactionKinds(value);
				if (!kinds) {
					return c.json({ error: `invalid_reaction_kinds:${key}` }, 400);
				}
				writtenTexts[key] = kinds;
				continue;
			}
			// An empty box means an empty list, not "inherit the env default" —
			// an operator clearing a muted-words list has to be able to clear it.
			// Reset (above) is the way back to the env/default value.
			writtenTexts[key] = value;
		}
	}

	if (
		Object.keys(writtenFlags).length === 0 &&
		Object.keys(writtenNumbers).length === 0 &&
		Object.keys(writtenStrings).length === 0 &&
		Object.keys(writtenTexts).length === 0 &&
		resetKeys.length === 0
	) {
		return c.json({ error: "settings_required" }, 400);
	}

	if (resetKeys.length > 0) {
		const rawWrittenKeys = new Set<string>([
			...Object.keys(writtenFlags),
			...Object.keys(writtenNumbers),
			...Object.keys(writtenStrings),
			...Object.keys(writtenTexts),
		]);
		if (resetKeys.some((k) => rawWrittenKeys.has(k))) {
			return c.json({ error: "reset_write_overlap" }, 400);
		}
	}

	const sets: Array<{ key: string; value: string }> = [
		...Object.entries(writtenFlags).map(([key, value]) => ({
			key,
			value: value ? "true" : "false",
		})),
		...Object.entries(writtenNumbers).map(([key, value]) => ({
			key,
			value: String(value),
		})),
		...Object.entries(writtenStrings).map(([key, value]) => ({ key, value })),
		...Object.entries(writtenTexts).map(([key, value]) => ({ key, value })),
	];
	const auditMeta = {
		...writtenFlags,
		...writtenNumbers,
		...writtenStrings,
		// Size, not content: a text setting can run to MAX_TEXT_SETTING_CHARS,
		// and an audit row exists to say who changed what and when, not to
		// keep a copy of every revision of the muted-words list.
		...Object.fromEntries(
			Object.entries(writtenTexts).map(([key, v]) => [key, `${v.length} chars`]),
		),
		...(resetKeys.length > 0 ? { reset_keys: resetKeys } : {}),
	};
	await applySettingsBatch(c.env.DB, {
		sets,
		deletes: resetKeys,
		audit: { adminId: user.id, meta: auditMeta },
	});
	// One memo holds all four groups, so a write or reset invalidates it.
	await bustSettingsCache(c.env);
	let resolvedReset:
		| {
				flags: Record<string, boolean>;
				numbers: Record<string, number>;
				strings: Record<string, string>;
				texts: Record<string, string>;
		  }
		| undefined;
	if (resetKeys.length > 0) {
		const resolvedAll = await loadSettings(c.env);
		const resetSet = new Set(resetKeys);
		resolvedReset = { flags: {}, numbers: {}, strings: {}, texts: {} };
		for (const k of FLAG_KEYS) {
			if (resetSet.has(k)) resolvedReset.flags[k] = resolvedAll.flags[k];
		}
		for (const k of NUMBER_KEYS) {
			if (resetSet.has(k)) resolvedReset.numbers[k] = resolvedAll.numbers[k];
		}
		for (const k of STRING_KEYS) {
			if (resetSet.has(k)) resolvedReset.strings[k] = resolvedAll.strings[k];
		}
		for (const k of TEXT_KEYS) {
			if (resetSet.has(k)) {
				resolvedReset.texts[k] = isReactionKindsKey(k)
					? reactionKinds(resolvedAll.texts, k).join(",")
					: resolvedAll.texts[k];
			}
		}
	}
	return c.json({
		ok: true,
		flags: writtenFlags,
		numbers: writtenNumbers,
		strings: writtenStrings,
		texts: writtenTexts,
		...(resolvedReset ? { reset_keys: resetKeys, resolved: resolvedReset } : {}),
	});
});

settingsRoutes.post("/api/ops/spam-test", async (c) => {
	const user = await requireAdmin(c);
	if (user instanceof Response) return user;
	const rl = await checkRateLimit(c.req.url, `user:${user.id}`, {
		scope: "ops_spam_test",
		env: c.env,
		config: {
			short: { max: 20, windowSec: 60 },
			long: { max: 200, windowSec: 3600 },
		},
	});
	if (!rl.ok) return c.json({ error: "rate_limited" }, 429);

	const raw = await c.req.json<unknown>().catch(() => null);
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return c.json({ error: "invalid_body" }, 400);
	}
	const body = raw as Record<string, unknown>;
	if (typeof body.body_md !== "string") {
		return c.json({ error: "invalid_body_md" }, 400);
	}
	const bodyCheck = validateBody(body.body_md);
	if (!bodyCheck.ok) {
		return c.json({ error: "invalid_body_md" }, 400);
	}
	let authorName = "Test Author";
	if (body.author_name !== undefined && body.author_name !== null) {
		if (typeof body.author_name !== "string") {
			return c.json({ error: "invalid_author_name" }, 400);
		}
		const trimmed = body.author_name.trim();
		if (trimmed.length > 100) {
			return c.json({ error: "invalid_author_name" }, 400);
		}
		if (trimmed) authorName = trimmed;
	}
	let postUrl: string | null = null;
	if (body.post_url !== undefined && body.post_url !== null) {
		if (typeof body.post_url !== "string") {
			return c.json({ error: "invalid_post_url" }, 400);
		}
		const trimmed = body.post_url.trim();
		if (trimmed) {
			if (trimmed.length > 2048) {
				return c.json({ error: "invalid_post_url" }, 400);
			}
			try {
				const parsed = new URL(trimmed);
				if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
					return c.json({ error: "invalid_post_url" }, 400);
				}
				postUrl = trimmed;
			} catch {
				return c.json({ error: "invalid_post_url" }, 400);
			}
		}
	}
	const isFirst =
		body.is_first_comment === undefined ? false : body.is_first_comment;
	if (typeof isFirst !== "boolean") {
		return c.json({ error: "invalid_body" }, 400);
	}
	const runClassifier =
		body.run_classifier === undefined ? false : body.run_classifier;
	if (typeof runClassifier !== "boolean") {
		return c.json({ error: "invalid_body" }, 400);
	}

	const { flags, numbers, strings, texts } = await loadSettings(c.env);
	let usingDraft = false;

	let effectiveBlocklist = texts.spam_blocklist;
	if (body.blocklist !== undefined) {
		if (
			typeof body.blocklist !== "string" ||
			body.blocklist.length > textMax("spam_blocklist")
		) {
			return c.json({ error: "invalid_blocklist" }, 400);
		}
		if (body.blocklist !== texts.spam_blocklist) usingDraft = true;
		effectiveBlocklist = body.blocklist;
	}

	let effectiveLinkThreshold = numbers.spam_link_threshold;
	if (body.link_threshold !== undefined) {
		const b = numberBounds("spam_link_threshold");
		if (
			typeof body.link_threshold !== "number" ||
			!Number.isInteger(body.link_threshold) ||
			body.link_threshold < b.min ||
			body.link_threshold > b.max
		) {
			return c.json({ error: "invalid_link_threshold" }, 400);
		}
		if (body.link_threshold !== numbers.spam_link_threshold) usingDraft = true;
		effectiveLinkThreshold = body.link_threshold;
	}

	let effectiveFirstModerate = flags.spam_first_comment_moderate;
	if (body.first_comment_moderate !== undefined) {
		if (typeof body.first_comment_moderate !== "boolean") {
			return c.json({ error: "invalid_body" }, 400);
		}
		if (body.first_comment_moderate !== flags.spam_first_comment_moderate) {
			usingDraft = true;
		}
		effectiveFirstModerate = body.first_comment_moderate;
	}

	let effectiveProviderEnabled = flags.spam_provider_enabled;
	if (body.provider_enabled !== undefined) {
		if (typeof body.provider_enabled !== "boolean") {
			return c.json({ error: "invalid_body" }, 400);
		}
		if (body.provider_enabled !== flags.spam_provider_enabled) {
			usingDraft = true;
		}
		effectiveProviderEnabled = body.provider_enabled;
	}

	let effectiveAiThreshold = numbers.spam_ai_threshold;
	if (body.ai_threshold !== undefined) {
		const b = numberBounds("spam_ai_threshold");
		if (
			typeof body.ai_threshold !== "number" ||
			!Number.isInteger(body.ai_threshold) ||
			body.ai_threshold < b.min ||
			body.ai_threshold > b.max
		) {
			return c.json({ error: "invalid_ai_threshold" }, 400);
		}
		if (body.ai_threshold !== numbers.spam_ai_threshold) usingDraft = true;
		effectiveAiThreshold = body.ai_threshold;
	}

	let effectiveAiModel = strings.spam_ai_model as ClefModel;
	if (body.ai_model !== undefined) {
		if (
			typeof body.ai_model !== "string" ||
			!(CLEF_MODELS as readonly string[]).includes(body.ai_model)
		) {
			return c.json({ error: "invalid_ai_model" }, 400);
		}
		if (body.ai_model !== strings.spam_ai_model) usingDraft = true;
		effectiveAiModel = body.ai_model as ClefModel;
	}

	let effectiveHoneypotMinMs = numbers.spam_honeypot_min_ms;
	if (body.honeypot_min_ms !== undefined) {
		const b = numberBounds("spam_honeypot_min_ms");
		if (
			typeof body.honeypot_min_ms !== "number" ||
			!Number.isInteger(body.honeypot_min_ms) ||
			body.honeypot_min_ms < b.min ||
			body.honeypot_min_ms > b.max
		) {
			return c.json({ error: "invalid_honeypot_min_ms" }, 400);
		}
		if (body.honeypot_min_ms !== numbers.spam_honeypot_min_ms) usingDraft = true;
		effectiveHoneypotMinMs = body.honeypot_min_ms;
	}

	let effectiveDecisionsModel = texts.spam_decisions_model;
	if (body.decisions_model !== undefined) {
		if (
			typeof body.decisions_model !== "string" ||
			body.decisions_model.length > textMax("spam_decisions_model")
		) {
			return c.json({ error: "invalid_decisions_model" }, 400);
		}
		if (body.decisions_model !== texts.spam_decisions_model) usingDraft = true;
		effectiveDecisionsModel = body.decisions_model;
	}

	// Never call compileBlocklist here: it caches in module scope, and draft
	// rules must never pollute the live comment-POST blocklist memo.
	const terms = parseBlocklist(effectiveBlocklist);
	const local = evaluateLocalHeuristics({
		bodyMd: bodyCheck.body,
		authorName,
		postUrl,
		isFirstComment: isFirst,
		linkThreshold: effectiveLinkThreshold,
		blocklistTerms: terms,
		firstCommentModerate: effectiveFirstModerate,
	});
	const reasons = [...local.reasons];
	const effectiveProvider = effectiveProviderEnabled
		? (c.env.SPAM_PROVIDER ?? null)
		: null;

	let classifier: {
		ran: boolean;
		provider: string | null;
		skipped_reason?: string;
		verdict?: "spam" | "ham" | "no_opinion";
		score?: number | null;
		reason?: string | null;
		would_be_skipped_in_prod?: boolean;
	};
	if (!runClassifier) {
		classifier = {
			ran: false,
			provider: effectiveProvider,
			skipped_reason: effectiveProvider ? "not_requested" : "no_provider",
		};
	} else if (!effectiveProvider) {
		classifier = {
			ran: false,
			provider: null,
			skipped_reason: "no_provider",
		};
	} else {
		const liveRl = await checkRateLimit(c.req.url, "ops:spam_test_live", {
			scope: "ops_spam_test_live",
			env: c.env,
			config: {
				short: { max: 5, windowSec: 60 },
				long: { max: 50, windowSec: 86_400 },
			},
		});
		if (!liveRl.ok) {
			return c.json(
				{ error: "classifier_rate_limited", reason: liveRl.reason ?? "limit" },
				429,
			);
		}
		const cv = await checkSpam(
			c.env,
			{
				body_md: bodyCheck.body,
				author_name: authorName,
				author_email: null,
				user_agent: c.req.header("user-agent") ?? null,
				post_url: postUrl,
				is_first_comment: isFirst,
				is_test: true,
			},
			effectiveAiThreshold,
			effectiveAiModel,
			effectiveDecisionsModel,
		);
		const verdict: "spam" | "ham" | "no_opinion" = cv
			? cv.spam
				? "spam"
				: "ham"
			: "no_opinion";
		await adminInsertAudit(c.env.DB, {
			admin_id: user.id,
			action: "ops.spam_test_live",
			target_kind: "system",
			target_id: "spam",
			reason: null,
			// Never log sample comment body, author name, or URL.
			meta: { provider: effectiveProvider, verdict },
		});
		if (cv?.spam) reasons.push(cv.reason ?? "classifier");
		classifier = {
			ran: true,
			provider: effectiveProvider,
			verdict,
			score: cv?.score ?? null,
			reason: cv?.reason ?? null,
			would_be_skipped_in_prod: local.reasons.length > 0,
		};
	}

	return c.json({
		ok: true,
		verdict: reasons.length > 0 ? "pending" : "approved",
		reasons,
		using_draft: usingDraft,
		checks: {
			form_ts: {
				status: "skipped",
				reason: "submission_only",
				active: Boolean(effectiveHoneypotMinMs > 0 && c.env.SPAM_FORM_TS_SECRET),
				min_ms: effectiveHoneypotMinMs,
			},
			link_count: local.linkCount,
			blocklist: local.blocklist,
			first_comment: local.firstComment,
		},
		classifier,
	});
});

settingsRoutes.get("/about", async (c) => {
	const user = await requireMod(c);
	if (user instanceof Response) return user;
	const [updateInfo, releases, queueCounts] = await Promise.all([
		peekCachedLatestVersion(c.env),
		peekCachedRecentReleases(c.env),
		peekCachedQueueCounts(c.env.DB),
	]);
	return c.html(
		renderPage(c, "About", renderAbout(releases), user, updateInfo, {
			queuePending: queueCounts.pending,
		}),
	);
});
