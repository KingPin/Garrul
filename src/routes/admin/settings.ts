import { renderAbout } from "../../admin-ui/pages/about";
import { renderSettings } from "../../admin-ui/pages/settings";
import {
	adminInsertAudit,
	deleteSettings,
	getAllSettings,
	peekCachedQueueCounts,
	setSetting,
} from "../../db/queries";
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

	for (const [key, value] of Object.entries(writtenFlags)) {
		await setSetting(c.env.DB, key, value ? "true" : "false");
	}
	for (const [key, value] of Object.entries(writtenNumbers)) {
		await setSetting(c.env.DB, key, String(value));
	}
	for (const [key, value] of Object.entries(writtenStrings)) {
		await setSetting(c.env.DB, key, value);
	}
	for (const [key, value] of Object.entries(writtenTexts)) {
		await setSetting(c.env.DB, key, value);
	}
	if (resetKeys.length > 0) {
		await deleteSettings(c.env.DB, resetKeys);
	}
	// One memo holds all four groups, so a write or reset invalidates it.
	const wrote =
		Object.keys(writtenFlags).length > 0 ||
		Object.keys(writtenNumbers).length > 0 ||
		Object.keys(writtenStrings).length > 0 ||
		Object.keys(writtenTexts).length > 0 ||
		resetKeys.length > 0;
	if (wrote) {
		await bustSettingsCache(c.env);
	}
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
	await adminInsertAudit(c.env.DB, {
		admin_id: user.id,
		action: "settings.update",
		target_kind: "system",
		target_id: "settings",
		meta: {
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
		},
	});
	return c.json({
		ok: true,
		flags: writtenFlags,
		numbers: writtenNumbers,
		strings: writtenStrings,
		texts: writtenTexts,
		...(resolvedReset ? { reset_keys: resetKeys, resolved: resolvedReset } : {}),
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
