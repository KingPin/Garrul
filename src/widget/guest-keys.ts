/**
 * Edit tokens for comments this browser posted without signing in.
 *
 * The server hands one back with each anonymous comment (src/lib/guest-edit.ts)
 * and asks for it on edit and delete. Used until the edit window closes, so the
 * buttons survive a reload, and dropped the next time one is saved after that.
 *
 * DOM-free on purpose, like ./author. Keyed by the Worker origin for the same
 * reason. The host page's own scripts can read an entry, but they can already
 * read the comment as it is typed, and all it unlocks is that one comment for
 * a few minutes.
 *
 * With no storage (blocked, full, or `data-remember="off"`) tokens live in
 * memory: the reader can still fix a typo, just not after a reload.
 */
import type { AuthorStorage } from "./author";

/** comment id → [token, the comment's created_at] */
type Keys = Record<string, [token: string, createdAt: number]>;

const memory = new Map<string, Keys>();

export const guestKeysKey = (origin: string): string => `garrul:edit:${origin}`;

const read = (storage: AuthorStorage | null, origin: string): Keys => {
	let stored: unknown;
	try {
		stored = JSON.parse(storage?.getItem(guestKeysKey(origin)) ?? "null");
	} catch {
		// Blocked or corrupt: memory is all there is.
	}
	return { ...(stored as Keys | null), ...memory.get(origin) };
};

const usable = (e: unknown, since: number): e is [string, number] =>
	Array.isArray(e) && typeof e[0] === "string" && e[1] > since;

/**
 * The token for comment `id`, or null when this browser has none that still
 * works. `since` is the oldest created_at still inside the edit window.
 */
export const guestToken = (
	storage: AuthorStorage | null,
	origin: string,
	id: string,
	since: number,
): string | null => {
	const entry = read(storage, origin)[id];
	return usable(entry, since) ? entry[0] : null;
};

const write = (storage: AuthorStorage | null, origin: string, keys: Keys): void => {
	memory.set(origin, keys);
	try {
		storage?.setItem(guestKeysKey(origin), JSON.stringify(keys));
	} catch {
		// Quota/disabled: memory still has it.
	}
};

/** Save a new comment's token, dropping every one older than `since`. */
export const rememberGuestToken = (
	storage: AuthorStorage | null,
	origin: string,
	id: string,
	entry: [token: string, createdAt: number],
	since: number,
): void => {
	const live = Object.entries(read(storage, origin)).filter(([, e]) => usable(e, since));
	write(storage, origin, { ...Object.fromEntries(live), [id]: entry });
};

/** For "Not you?": whoever sits down next must not inherit the last reader's comments. */
export const forgetGuestTokens = (storage: AuthorStorage | null, origin: string): void =>
	write(storage, origin, {});
