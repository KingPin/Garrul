import { describe, expect, it } from "vitest";
import {
	forgetGuestTokens,
	guestKeysKey,
	guestToken,
	rememberGuestToken,
} from "../src/widget/guest-keys";

const store = () => {
	const m = new Map<string, string>();
	return {
		m,
		getItem: (k: string) => m.get(k) ?? null,
		setItem: (k: string, v: string) => void m.set(k, v),
	};
};
// Each test gets its own origin: the in-memory copy is module state.
let n = 0;
const origin = () => `https://c${n++}.example`;

describe("guest edit tokens", () => {
	it("returns a token only for its own comment, and only inside the window", () => {
		const s = store();
		const o = origin();
		rememberGuestToken(s, o, "a", ["tok", 1000], 0);
		expect(guestToken(s, o, "a", 999)).toBe("tok");
		expect(guestToken(s, o, "a", 1000)).toBeNull();
		expect(guestToken(s, o, "b", 0)).toBeNull();
	});

	it("is there after a reload, which only has storage", () => {
		const s = store();
		const o = origin();
		s.setItem(guestKeysKey(o), JSON.stringify({ a: ["tok", 1000] }));
		expect(guestToken(s, o, "a", 0)).toBe("tok");
	});

	it("drops expired tokens when it saves the next one", () => {
		const s = store();
		const o = origin();
		rememberGuestToken(s, o, "old", ["t1", 1000], 0);
		rememberGuestToken(s, o, "new", ["t2", 5000], 2000);
		expect(Object.keys(JSON.parse(s.m.get(guestKeysKey(o)) ?? "{}"))).toEqual(["new"]);
	});

	it("falls back to memory when storage is missing or throws", () => {
		const o = origin();
		rememberGuestToken(null, o, "a", ["tok", 1000], 0);
		expect(guestToken(null, o, "a", 0)).toBe("tok");
		const full = {
			getItem: () => {
				throw new Error("blocked");
			},
			setItem: () => {
				throw new Error("full");
			},
		};
		rememberGuestToken(full, o, "b", ["tok2", 1000], 0);
		expect(guestToken(full, o, "b", 0)).toBe("tok2");
	});

	it("survives a tampered entry", () => {
		const s = store();
		for (const raw of ["{", "null", "7", '{"a":5}', '{"a":[1,9999]}']) {
			const o = origin();
			s.setItem(guestKeysKey(o), raw);
			expect(guestToken(s, o, "a", 0)).toBeNull();
		}
	});

	it("forgets everything for the next reader", () => {
		const s = store();
		const o = origin();
		rememberGuestToken(s, o, "a", ["tok", 1000], 0);
		forgetGuestTokens(s, o);
		expect(guestToken(s, o, "a", 0)).toBeNull();
	});
});
