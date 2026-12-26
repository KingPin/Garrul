/**
 * Settings page Alpine component (`@alpinejs/csp`).
 */
import {
	apiFetch,
	confirmDialog,
	dispatchToast,
	errMessage,
	parseConfig,
} from "./http";

type SettingsConfig = {
	validTabs?: string[];
	flags?: Record<string, boolean>;
	nums?: Record<string, number>;
	strs?: Record<string, string>;
	texts?: Record<string, string>;
	overridden?: Record<string, boolean>;
	vocab?: Record<string, { emoji: string; label: string }>;
	hasFormTsSecret?: boolean;
	maxBlocklistTerms?: number;
};

export const settingsPage = () => ({
	$root: null as unknown as HTMLElement,
	$watch: (_prop: string, _cb: (v: string) => void) => {},
	$dispatch: (_e: string, _d?: unknown) => {},
	validTabs: ["features", "display", "moderation", "config"] as string[],
	tab: "features",
	busy: false,
	flags: {} as Record<string, boolean>,
	nums: {} as Record<string, number>,
	strs: {} as Record<string, string>,
	texts: {} as Record<string, string>,
	initialFlags: {} as Record<string, boolean>,
	initialNums: {} as Record<string, number>,
	initialStrs: {} as Record<string, string>,
	initialTexts: {} as Record<string, string>,
	overridden: {} as Record<string, boolean>,
	vocab: {} as Record<string, { emoji: string; label: string }>,
	hasFormTsSecret: false,
	maxBlocklistTerms: 200,
	init() {
		const cfg = parseConfig<SettingsConfig>(this.$root);
		this.validTabs = Array.isArray(cfg.validTabs)
			? cfg.validTabs
			: ["features", "display", "moderation", "config"];
		this.flags = { ...(cfg.flags ?? {}) };
		this.nums = { ...(cfg.nums ?? {}) };
		this.strs = { ...(cfg.strs ?? {}) };
		this.texts = { ...(cfg.texts ?? {}) };
		this.initialFlags = { ...this.flags };
		this.initialNums = { ...this.nums };
		this.initialStrs = { ...this.strs };
		this.initialTexts = { ...this.texts };
		this.overridden = { ...(cfg.overridden ?? {}) };
		this.vocab = { ...(cfg.vocab ?? {}) };
		this.hasFormTsSecret = Boolean(cfg.hasFormTsSecret);
		if (typeof cfg.maxBlocklistTerms === "number") {
			this.maxBlocklistTerms = cfg.maxBlocklistTerms;
		}
		this.syncTabFromHash();
		this.$watch("tab", (v: string) => {
			if (location.hash.slice(1) !== v) {
				history.replaceState(null, "", `#${v}`);
			}
		});
	},
	syncTabFromHash() {
		const h = (location.hash || "").slice(1);
		if (this.validTabs.includes(h)) this.tab = h;
	},
	onBeforeUnload(e: BeforeUnloadEvent) {
		if (this.dirty) {
			e.preventDefault();
			e.returnValue = "";
		}
	},
	get isFeatures() {
		return this.tab === "features";
	},
	get isDisplay() {
		return this.tab === "display";
	},
	get isModeration() {
		return this.tab === "moderation";
	},
	get isConfig() {
		return this.tab === "config";
	},
	get notConfig() {
		return this.tab !== "config";
	},
	selectTabFromEl(e: Event) {
		const id = (e.currentTarget as HTMLElement | null)?.dataset?.tab ?? "";
		if (this.validTabs.includes(id)) this.tab = id;
	},
	onTabKeydown(e: KeyboardEvent) {
		const btn = e.currentTarget as HTMLElement | null;
		if (!btn) return;
		let targetId = "";
		if (e.key === "ArrowRight") targetId = btn.dataset.next ?? "";
		else if (e.key === "ArrowLeft") targetId = btn.dataset.prev ?? "";
		else if (e.key === "Home") targetId = btn.dataset.first ?? "";
		else if (e.key === "End") targetId = btn.dataset.last ?? "";
		if (!targetId) return;
		e.preventDefault();
		if (this.validTabs.includes(targetId)) {
			this.tab = targetId;
			document.getElementById(`tab-${targetId}`)?.focus();
		}
	},
	isTabActive(id: string) {
		return this.tab === id;
	},
	stepDown(e: Event) {
		const btn = e.currentTarget as HTMLElement | null;
		const key = btn?.dataset?.key ?? "";
		const min = Number(btn?.dataset?.min ?? 0);
		if (!key) return;
		this.nums[key] = Math.max(min, (Number(this.nums[key]) || 0) - 1);
	},
	stepUp(e: Event) {
		const btn = e.currentTarget as HTMLElement | null;
		const key = btn?.dataset?.key ?? "";
		const max = Number(btn?.dataset?.max ?? 0);
		if (!key) return;
		this.nums[key] = Math.min(max, (Number(this.nums[key]) || 0) + 1);
	},
	isOverridden(key: string) {
		return Boolean(this.overridden[key]);
	},
	diffGroup<T extends Record<string, unknown>>(cur: T, init: T): Partial<T> {
		const out: Partial<T> = {};
		for (const k of Object.keys(cur) as Array<keyof T>) {
			if (cur[k] !== init[k]) out[k] = cur[k];
		}
		return out;
	},
	changedPayload(): Record<string, Record<string, unknown>> {
		const payload: Record<string, Record<string, unknown>> = {};
		const f = this.diffGroup(this.flags, this.initialFlags);
		const n = this.diffGroup(this.nums, this.initialNums);
		const s = this.diffGroup(this.strs, this.initialStrs);
		const t = this.diffGroup(this.texts, this.initialTexts);
		if (Object.keys(f).length) payload.flags = f;
		if (Object.keys(n).length) payload.numbers = n;
		if (Object.keys(s).length) payload.strings = s;
		if (Object.keys(t).length) payload.texts = t;
		return payload;
	},
	get dirty() {
		return Object.keys(this.changedPayload()).length > 0;
	},
	get saveDisabled() {
		return this.busy || !this.dirty;
	},
	get hasAutoCloseAt() {
		return Boolean(this.nums.auto_close_at);
	},
	get showHoneypotInactive() {
		return (this.nums.spam_honeypot_min_ms ?? 0) > 0 && !this.hasFormTsSecret;
	},
	get blocklistTermCount() {
		const raw = this.texts.spam_blocklist ?? "";
		return raw
			.split("\n")
			.filter((l) => l.trim() !== "" && !l.trim().startsWith("#")).length;
	},
	get hasBlocklistTerms() {
		return this.blocklistTermCount > 0;
	},
	get blocklistOverCap() {
		return this.blocklistTermCount > this.maxBlocklistTerms;
	},
	get autoCloseDate() {
		const v = this.nums.auto_close_at;
		return v ? new Date(v).toISOString().slice(0, 10) : "";
	},
	set autoCloseDate(v: string) {
		this.nums.auto_close_at = v ? Date.parse(`${v}T23:59:59Z`) : 0;
	},
	clearAutoClose() {
		this.autoCloseDate = "";
	},
	kindsOf(key: string): string[] {
		const raw = this.texts[key] ?? "";
		return raw
			.split(",")
			.map((k) => k.trim())
			.filter(
				(k, i, a) => Object.hasOwn(this.vocab, k) && a.indexOf(k) === i,
			);
	},
	kindOn(key: string, kind: string): boolean {
		return this.kindsOf(key).includes(kind);
	},
	kindDisabled(key: string, kind: string): boolean {
		return this.kindOn(key, kind) && this.kindsOf(key).length === 1;
	},
	kindIsFirst(key: string, kind: string): boolean {
		return this.kindsOf(key).indexOf(kind) === 0;
	},
	kindIsLast(key: string, kind: string): boolean {
		const l = this.kindsOf(key);
		return l.indexOf(kind) === l.length - 1;
	},
	kindEmoji(kind: string): string {
		return this.vocab[kind]?.emoji ?? "";
	},
	kindLabel(kind: string): string {
		return this.vocab[kind]?.label ?? kind;
	},
	kindEarlierLabel(kind: string): string {
		return `Move ${this.kindLabel(kind)} earlier`;
	},
	kindLaterLabel(kind: string): string {
		return `Move ${this.kindLabel(kind)} later`;
	},
	chipOrder(key: string): string[] {
		const on = this.kindsOf(key);
		return [...on, ...Object.keys(this.vocab).filter((k) => !on.includes(k))];
	},
	toggleKind(key: string, kind: string) {
		const l = this.kindsOf(key);
		const i = l.indexOf(kind);
		if (i === -1) l.push(kind);
		else if (l.length > 1) l.splice(i, 1);
		this.texts[key] = l.join(",");
	},
	moveKind(key: string, kind: string, d: number) {
		const l = this.kindsOf(key);
		const i = l.indexOf(kind);
		const j = i + d;
		if (i === -1 || j < 0 || j >= l.length) return;
		const a = l[i]!;
		l[i] = l[j]!;
		l[j] = a;
		this.texts[key] = l.join(",");
	},
	async save() {
		if (this.busy) return;
		const payload = this.changedPayload();
		if (Object.keys(payload).length === 0) return;
		this.busy = true;
		try {
			const saved = await apiFetch<Record<string, Record<string, unknown>>>(
				this,
				"/admin/settings",
				{ method: "POST", body: JSON.stringify(payload) },
			);
			const apply = (
				group: string,
				cur: Record<string, unknown>,
				init: Record<string, unknown>,
			) => {
				const sent = payload[group] ?? {};
				const got = saved[group] ?? {};
				for (const k of Object.keys(sent)) {
					const v = Object.hasOwn(got, k) ? got[k] : sent[k];
					if (cur[k] === sent[k]) cur[k] = v;
					init[k] = v;
					this.overridden[k] = true;
				}
			};
			apply("flags", this.flags, this.initialFlags);
			apply("numbers", this.nums, this.initialNums);
			apply("strings", this.strs, this.initialStrs);
			apply("texts", this.texts, this.initialTexts);
			dispatchToast(this, "Settings saved");
		} catch (err) {
			dispatchToast(this, errMessage(err, "Save failed"), "bad");
		} finally {
			this.busy = false;
		}
	},
	discard() {
		this.flags = { ...this.initialFlags };
		this.nums = { ...this.initialNums };
		this.strs = { ...this.initialStrs };
		this.texts = { ...this.initialTexts };
		dispatchToast(this, "Changes discarded");
	},
	async resetOne(e: Event) {
		e.preventDefault();
		e.stopPropagation();
		const key =
			(e.currentTarget as HTMLElement | null)?.dataset?.resetKey ?? "";
		if (!key || this.busy) return;
		if (
			!(await confirmDialog(`Reset "${key}" to its env / default value?`))
		) {
			return;
		}
		if (this.busy) return;
		this.busy = true;
		try {
			const res = await apiFetch<{
				reset_keys?: string[];
				resolved?: {
					flags?: Record<string, boolean>;
					numbers?: Record<string, number>;
					strings?: Record<string, string>;
					texts?: Record<string, string>;
				};
			}>(this, "/admin/settings", {
				method: "POST",
				body: JSON.stringify({ reset_keys: [key] }),
			});
			const r = res.resolved ?? {};
			if (r.flags && Object.hasOwn(r.flags, key)) {
				this.flags[key] = Boolean(r.flags[key]);
				this.initialFlags[key] = Boolean(r.flags[key]);
			}
			if (r.numbers && Object.hasOwn(r.numbers, key)) {
				this.nums[key] = Number(r.numbers[key]);
				this.initialNums[key] = Number(r.numbers[key]);
			}
			if (r.strings && Object.hasOwn(r.strings, key)) {
				this.strs[key] = String(r.strings[key]);
				this.initialStrs[key] = String(r.strings[key]);
			}
			if (r.texts && Object.hasOwn(r.texts, key)) {
				this.texts[key] = String(r.texts[key]);
				this.initialTexts[key] = String(r.texts[key]);
			}
			delete this.overridden[key];
			dispatchToast(this, "Reset to default");
		} catch (err) {
			dispatchToast(this, errMessage(err, "Reset failed"), "bad");
		} finally {
			this.busy = false;
		}
	},
	async reset() {
		if (
			this.busy ||
			!(await confirmDialog(
				"Clear all runtime overrides and fall back to env vars / defaults?",
			))
		) {
			return;
		}
		if (this.busy) return;
		this.busy = true;
		try {
			await apiFetch(this, "/admin/settings", {
				method: "POST",
				body: JSON.stringify({ reset: true }),
			});
			this.initialFlags = { ...this.flags };
			this.initialNums = { ...this.nums };
			this.initialStrs = { ...this.strs };
			this.initialTexts = { ...this.texts };
			dispatchToast(this, "Reset to defaults");
			setTimeout(() => location.reload(), 300);
		} catch (err) {
			dispatchToast(this, errMessage(err, "Reset failed"), "bad");
			this.busy = false;
		}
	},
});
