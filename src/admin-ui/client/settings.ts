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
	spamProvider?: string;
};

type SpamTestResponse = {
	ok: boolean;
	verdict: "pending" | "approved";
	reasons: string[];
	using_draft: boolean;
	checks: {
		form_ts: { status: string; reason: string; active: boolean; min_ms: number };
		link_count: { count: number; threshold: number; flagged: boolean } | null;
		blocklist: { term: string | null; field: string | null; flagged: boolean } | null;
		first_comment: { is_first: boolean; flagged: boolean } | null;
	};
	classifier: {
		ran: boolean;
		provider: string | null;
		skipped_reason?: string;
		verdict?: "spam" | "ham" | "no_opinion";
		score?: number | null;
		reason?: string | null;
		would_be_skipped_in_prod?: boolean;
	};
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
	spamProvider: "",
	spamTestBody: "",
	spamTestAuthor: "Test Author",
	spamTestUrl: "",
	spamTestFirstComment: false,
	spamTestRunClassifier: false,
	spamTestBusy: false,
	spamTestError: "",
	spamTestResult: null as SpamTestResponse | null,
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
		this.spamProvider = typeof cfg.spamProvider === "string" ? cfg.spamProvider : "";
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
	get hasSpamProvider() {
		return this.spamProvider !== "";
	},
	get spamProviderDisabled() {
		return !this.hasSpamProvider || !this.flags.spam_provider_enabled;
	},
	get spamTestDisabled() {
		return this.spamTestBusy || !this.spamTestBody.trim();
	},
	get hasSpamTestError() {
		return this.spamTestError !== "";
	},
	get hasSpamTestResult() {
		return this.spamTestResult !== null;
	},
	get spamTestUsedDraft() {
		return Boolean(this.spamTestResult?.using_draft);
	},
	get spamTestVerdictClass() {
		return this.spamTestResult?.verdict === "pending" ? "pending" : "approved";
	},
	get spamTestVerdictLabel() {
		if (!this.spamTestResult) return "";
		return this.spamTestResult.verdict === "pending"
			? "Would queue (pending)"
			: "Would approve";
	},
	get spamTestFormTsText() {
		const f = this.spamTestResult?.checks?.form_ts;
		if (!f) return "—";
		return f.active
			? `Skipped (submission-time only; active at ${f.min_ms} ms)`
			: "Skipped (submission-time only; inactive)";
	},
	get spamTestLinkText() {
		const l = this.spamTestResult?.checks?.link_count;
		if (!l) return "Disabled";
		return l.flagged
			? `Flagged (${l.count} > threshold ${l.threshold})`
			: `OK (${l.count} / threshold ${l.threshold})`;
	},
	get spamTestBlocklistText() {
		const b = this.spamTestResult?.checks?.blocklist;
		if (!b) return "No terms configured";
		return b.flagged && b.term
			? `Flagged ("${b.term}" in ${b.field ?? "body"})`
			: "OK (no match)";
	},
	get spamTestFirstText() {
		const f = this.spamTestResult?.checks?.first_comment;
		if (!f) return "Disabled";
		return f.flagged ? "Flagged (first comment)" : "OK (returning author)";
	},
	get spamTestClassifierText() {
		const cl = this.spamTestResult?.classifier;
		if (!cl) return "—";
		if (!cl.ran) {
			if (cl.skipped_reason === "no_provider") return "Disabled / not configured";
			return `Skipped (${cl.provider ?? "provider"} not requested)`;
		}
		const score = cl.score != null ? ` score ${cl.score.toFixed(2)}` : "";
		const skipNote = cl.would_be_skipped_in_prod
			? " (would be skipped in prod — heuristic flagged)"
			: "";
		return `${cl.provider ?? "classifier"}: ${cl.verdict ?? "no_opinion"}${score}${skipNote}`;
	},
	clearSpamTestResult() {
		this.spamTestResult = null;
		this.spamTestError = "";
	},
	async runSpamTest() {
		if (this.spamTestBusy) return;
		if (!this.spamTestBody.trim()) {
			this.spamTestError = "Enter sample comment text to test.";
			return;
		}
		const parseOptionalInt = (raw: unknown): number | null | "invalid" => {
			if (raw === undefined || raw === null) return null;
			const s = String(raw).trim();
			if (s === "") return null;
			const n = Number(s);
			return Number.isInteger(n) ? n : "invalid";
		};
		const linkThreshold = parseOptionalInt(this.nums.spam_link_threshold);
		const aiThreshold = parseOptionalInt(this.nums.spam_ai_threshold);
		const honeypotMinMs = parseOptionalInt(this.nums.spam_honeypot_min_ms);
		if (
			linkThreshold === "invalid" ||
			aiThreshold === "invalid" ||
			honeypotMinMs === "invalid"
		) {
			this.spamTestError =
				"Enter valid whole numbers for spam thresholds before testing.";
			return;
		}
		this.spamTestBusy = true;
		this.spamTestError = "";
		this.spamTestResult = null;
		const payload: Record<string, unknown> = {
			body_md: this.spamTestBody,
			author_name: this.spamTestAuthor.trim() || "Test Author",
			post_url: this.spamTestUrl.trim(),
			is_first_comment: Boolean(this.spamTestFirstComment),
			run_classifier: Boolean(
				this.spamTestRunClassifier && !this.spamProviderDisabled,
			),
			blocklist: this.texts.spam_blocklist ?? "",
			...(linkThreshold !== null ? { link_threshold: linkThreshold } : {}),
			first_comment_moderate: Boolean(this.flags.spam_first_comment_moderate),
			provider_enabled: Boolean(this.flags.spam_provider_enabled),
			...(aiThreshold !== null ? { ai_threshold: aiThreshold } : {}),
			...(honeypotMinMs !== null ? { honeypot_min_ms: honeypotMinMs } : {}),
			ai_model: this.strs.spam_ai_model ?? "clef-flash",
			decisions_model: this.texts.spam_decisions_model ?? "",
		};
		try {
			this.spamTestResult = await apiFetch<SpamTestResponse>(
				this,
				"/admin/api/ops/spam-test",
				{ method: "POST", body: JSON.stringify(payload) },
			);
		} catch (err) {
			const code = err instanceof Error ? err.message : "";
			if (code === "classifier_rate_limited") {
				this.spamTestError =
					"Live classifier test limit reached (5/min, 50/day). Uncheck live classifier to test local rules.";
			} else if (code === "rate_limited") {
				this.spamTestError = "Too many test requests. Please wait a moment.";
			} else {
				this.spamTestError = errMessage(err, "Spam test failed");
			}
		} finally {
			this.spamTestBusy = false;
		}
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
