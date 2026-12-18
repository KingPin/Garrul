import { ar } from "./ar";
import { de } from "./de";
import { en, type StringKey } from "./en";
import { es } from "./es";
import { fr } from "./fr";
import { it } from "./it";
import { ja } from "./ja";
import { nb } from "./nb";
import { nl } from "./nl";
import { pl } from "./pl";
import { pt } from "./pt";
import { ru } from "./ru";
import { zhHans } from "./zh-Hans";
import { zhHant } from "./zh-Hant";

export type { StringKey };

/** Plural-capable message value. See `tFor` for the selection rules. */
export type PluralForms = Partial<Record<Intl.LDMLPluralRule, string>>;
export type Message = string | PluralForms;

export type Vars = Record<string, string | number>;
export type Translator = (key: StringKey, vars?: Vars) => string;

export type LocaleStatus = "source" | "reviewed" | "machine-seeded";

export interface LocaleMeta {
	/** English name — admin UI, docs. */
	readonly label: string;
	/** Native name — shown to operators choosing a locale. */
	readonly endonym: string;
	/**
	 * Right-to-left script. The widget's layout uses logical properties, so
	 * `dir` is the only layout switch required for an RTL locale.
	 */
	readonly rtl: boolean;
	/**
	 * Gates *automatic* selection.
	 *
	 * `source` and `reviewed` locales may be picked up from the host page's
	 * `<html lang>`. `machine-seeded` ones are LLM output that no native
	 * speaker has checked, so they require an explicit `data-lang=` opt-in —
	 * which means the only person who ever sees one is an operator who typed
	 * the tag, and therefore reads the language. That is what keeps shipping
	 * unreviewed translations honest.
	 */
	readonly status: LocaleStatus;
	/**
	 * GitHub handle of whoever is willing to be asked about this translation.
	 *
	 * Independent of `status`. `reviewed` records that a native speaker checked
	 * the strings that shipped; `maintainer` records that someone will answer
	 * for them later. A locale can honestly be the first without the second —
	 * `pl` and `nb` are — because an unmaintained locale degrades to English
	 * per key as strings are added, never to broken text, and the parity test
	 * still catches a renamed placeholder. Unowned locale files are how
	 * comparable projects ended up with thirty of them, half untouched since
	 * 2019, so a handle here is worth asking for; it is not a precondition.
	 */
	readonly maintainer?: string;
}

/**
 * Where negotiation lands when nothing else matched, and what a handler binds
 * its translator to when there is no per-request one.
 *
 * Named `FALLBACK_LOCALE`, not `DEFAULT_LOCALE`, because that name is already
 * taken by the *env var* an operator sets to choose the site's language — and
 * that one defaults to `auto`, not to English. Two constants a line apart in an
 * import list, both plausibly "the default locale", meaning opposite things: one
 * is the end of the chain, the other is a step near the front of it.
 */
export const FALLBACK_LOCALE = "en";

/**
 * Every locale Garrul knows about.
 *
 * Most non-English locales are machine-seeded: LLM output that no native
 * speaker has checked. They ship because the alternative — holding translations until a
 * volunteer appears — is how a project ends up with none, and because the
 * `machine-seeded` status confines them to operators who explicitly asked for
 * the language. What fails in machine translation of ~90 short UI strings is
 * register and consistency, not comprehensibility: exactly what a native
 * operator spots in thirty seconds and fixes in a five-line PR.
 *
 * Keep this list sorted by tag after English, and keep `TABLES` and
 * `WIDGET_TABLES` in the same order — the parity test checks that a registered
 * locale has both, but nothing enforces the reading order for a human.
 */
export const LOCALES: Record<string, LocaleMeta> = {
	ar: { label: "Arabic", endonym: "العربية", rtl: true, status: "machine-seeded" },
	en: { label: "English", endonym: "English", rtl: false, status: "source" },
	de: { label: "German", endonym: "Deutsch", rtl: false, status: "machine-seeded" },
	es: { label: "Spanish", endonym: "Español", rtl: false, status: "machine-seeded" },
	fr: { label: "French", endonym: "Français", rtl: false, status: "machine-seeded" },
	it: { label: "Italian", endonym: "Italiano", rtl: false, status: "machine-seeded" },
	ja: { label: "Japanese", endonym: "日本語", rtl: false, status: "machine-seeded" },
	// `nb`, not `no`: the table is Bokmål specifically, and calling it `no` would
	// claim the macrolanguage — including Nynorsk, which this is not and which
	// can still arrive as its own `nn` entry. `no` and `nb` are sibling primary
	// subtags rather than tag-and-variant, so matchLocale's primary-subtag hop
	// can't bridge them the way it bridges `pt-BR` → `pt`; a host page tagged
	// `<html lang="no">` reaches this table through the macrolanguage alias in
	// negotiate.ts instead. Reviewed by Stine, a native speaker, in PR #125.
	nb: {
		label: "Norwegian Bokmål",
		endonym: "Norsk bokmål",
		rtl: false,
		status: "reviewed",
	},
	nl: { label: "Dutch", endonym: "Nederlands", rtl: false, status: "machine-seeded" },
	// Reviewed by @mhajduczek, a native speaker, in PR #125, plural forms included.
	pl: { label: "Polish", endonym: "Polski", rtl: false, status: "reviewed" },
	// Bare `pt`, not `pt-BR`: matchLocale tries the exact tag and then the primary
	// subtag, so a `pt-BR` key would never match a host page's `<html lang="pt">`.
	// One table serves both variants — see the variant policy in src/i18n/pt.ts.
	pt: { label: "Portuguese", endonym: "Português", rtl: false, status: "machine-seeded" },
	ru: { label: "Russian", endonym: "Русский", rtl: false, status: "machine-seeded" },
	// Reviewed by @hotbob011, a native speaker, in PR #286, who also maintains it.
	"zh-Hans": {
		label: "Simplified Chinese",
		endonym: "简体中文",
		rtl: false,
		status: "reviewed",
		maintainer: "@hotbob011",
	},
	"zh-Hant": {
		label: "Traditional Chinese",
		endonym: "繁體中文",
		rtl: false,
		status: "machine-seeded",
	},
};

export type LocaleTable = Partial<Record<StringKey, Message>>;

/**
 * Server-side string tables. English is the source; others may be partial.
 *
 * Exported so `tests/i18n-parity.test.ts` can check every registered locale
 * without a hand-maintained list of them — a list that would go stale the first
 * time someone adds a locale and forgets it, which is precisely the failure the
 * parity test exists to catch.
 */
export const TABLES: Record<string, LocaleTable> = {
	ar,
	en,
	de,
	es,
	fr,
	it,
	ja,
	nb,
	nl,
	pl,
	pt,
	ru,
	"zh-Hans": zhHans,
	"zh-Hant": zhHant,
};

/**
 * Whitelist check. Everything that reaches `tFor` from a request goes here.
 *
 * `Object.hasOwn` rather than a truthiness test: a bare `LOCALES[v]` check
 * would accept inherited keys like `toString` and hand them to
 * `Intl.PluralRules`, which throws on a malformed tag.
 */
export const isLocale = (v: string | null | undefined): v is string =>
	typeof v === "string" && Object.hasOwn(LOCALES, v);

/** Eligible for automatic selection from the host page's `<html lang>`. */
export const isAutoSelectable = (locale: string): boolean => {
	const meta = LOCALES[locale];
	return meta !== undefined && meta.status !== "machine-seeded";
};

/**
 * Memoized Intl.PluralRules.
 *
 * This is module-level state, but unlike the `active` locale it replaces it is
 * a pure cache of immutable objects keyed by locale — nothing request-scoped
 * is stored, so there is nothing to leak between concurrent requests.
 */
const pluralRules = new Map<string, Intl.PluralRules>();
const rulesFor = (locale: string): Intl.PluralRules => {
	let rules = pluralRules.get(locale);
	if (!rules) {
		rules = new Intl.PluralRules(locale);
		pluralRules.set(locale, rules);
	}
	return rules;
};

/**
 * Category fallbacks, applied after the locale's own selected category.
 *
 * `one` is in the chain because several languages (Polish, Russian, Ukrainian)
 * never select `other` for an integer — a table filled in only as
 * `{one, other}` would otherwise resolve to nothing for most counts. `pl` ships
 * and is exactly this case, so its table carries `one`/`few`/`many` and treats
 * `other` as the fraction-only form. The chain costs one array entry and
 * removes a silent-breakage class that nobody could see in review.
 */
const FALLBACK_FORMS: Intl.LDMLPluralRule[] = ["other", "one"];

/**
 * Resolve a message to a raw template string.
 *
 * Plural values select on the `count` var — that name is the contract, and
 * `pluralsMissingSelector` in tests/i18n-parity.test.ts enforces that literal
 * call sites for a plural key pass it. Without `count` this doesn't throw and
 * doesn't render braces: it takes the first fallback form, so a caller who
 * forgot gets the plural wording for every value.
 */
const selectForm = (
	msg: Message | undefined,
	locale: string,
	vars?: Vars,
): string | undefined => {
	if (msg === undefined) return undefined;
	if (typeof msg === "string") return msg;
	const n = Number(vars?.count);
	const forms = Number.isFinite(n)
		? [rulesFor(locale).select(n), ...FALLBACK_FORMS]
		: FALLBACK_FORMS;
	for (const form of forms) {
		const value = msg[form];
		if (typeof value === "string") return value;
	}
	return undefined;
};

/**
 * Substitute `{name}` placeholders.
 *
 * The replacement *function* form is deliberate: it stops `$&`, `` $` `` and
 * friends in a var value (author names, post titles — all user-supplied) from
 * being interpreted as replacement patterns. Do not simplify this to a string
 * replacement. Values still get HTML-escaped at the render site; this layer is
 * not an escaping boundary.
 */
const interpolate = (raw: string, vars?: Vars): string => {
	if (!vars) return raw;
	return raw.replace(/\{(\w+)\}/g, (_, name: string) =>
		name in vars ? String(vars[name]) : `{${name}}`,
	);
};

/**
 * Build a translator bound to one locale.
 *
 * Lookup order: the locale's table, then English, then the key itself. That
 * per-key fallback is what lets a partial translation ship — a locale file
 * missing a key renders English there and stays correct everywhere else,
 * instead of blocking every future string addition on three translators.
 *
 * Locale is a parameter rather than module state on purpose. A single Worker
 * isolate serves concurrent requests, so a mutable module-level "active
 * locale" leaks across requests at every `await`.
 */
export const tFor = (locale: string): Translator => {
	const loc = isLocale(locale) ? locale : FALLBACK_LOCALE;
	const table = TABLES[loc] ?? en;
	return (key, vars) => {
		const raw =
			selectForm(table[key], loc, vars) ?? selectForm(en[key], FALLBACK_LOCALE, vars) ?? key;
		return interpolate(raw, vars);
	};
};

/**
 * English translator.
 *
 * Kept as a bound export so the operator-facing surfaces that are English by
 * design — the Telegram bot and the admin routes — can import it directly.
 * Request-scoped code should use `c.get("t")` instead (see src/lib/locale.ts).
 */
export const t: Translator = tFor(FALLBACK_LOCALE);
