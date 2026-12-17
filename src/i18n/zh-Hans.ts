/**
 * Simplified Chinese server strings.
 *
 * Intentionally empty: only the widget (reader-facing comment UI) is translated
 * for zh-Hans. Everything the server renders — API error bodies, subscription
 * pages, transactional mail, Atom feeds — falls back to the English source per
 * key. The empty table exists so the locale registry still pairs every locale
 * with a server table (see tests/i18n-parity.test.ts).
 */
import type { LocaleTable } from "./index";

export const zhHans = {} satisfies LocaleTable;
