/**
 * Shell & lightweight page Alpine components (`@alpinejs/csp`).
 */
import type { AlpineHost } from "./http";
import { apiFetch, copyText, dispatchToast, errMessage, parseConfig } from "./http";

type UpdateBannerConfig = { key?: string };
type ToastUndo = { label?: string; event: string; detail: unknown };
type ToastItem = { id: number; text: string; kind: "ok" | "bad"; undo: ToastUndo | null };

export type AdminShellData = AlpineHost & {
	theme: string;
	helpOpen: boolean;
	navOpen: boolean;
	sessionExpired: boolean;
	signingOut: boolean;
	init(): void;
	setTheme(t: string): void;
	toggleTheme(): void;
	toggleHelp(): void;
	closeHelp(): void;
	toggleNav(): void;
	closeNav(): void;
	dismissSessionExpired(): void;
	markSessionExpired(): void;
	signOut(): Promise<void>;
	typing(e: Event): boolean;
	onKey(e: KeyboardEvent): void;
};

export const adminShell = (): AdminShellData => ({
	$root: null as unknown as HTMLElement,
	$dispatch: () => {},
	theme: "light",
	helpOpen: false,
	navOpen: false,
	sessionExpired: false,
	signingOut: false,
	init() {
		const stored = localStorage.getItem("garrul.theme");
		const prefersDark =
			typeof window.matchMedia === "function" &&
			window.matchMedia("(prefers-color-scheme: dark)").matches;
		this.theme = stored || (prefersDark ? "dark" : "light");
		document.documentElement.setAttribute("data-theme", this.theme);
	},
	setTheme(t: string) {
		this.theme = t;
		localStorage.setItem("garrul.theme", t);
		document.documentElement.setAttribute("data-theme", t);
	},
	toggleTheme() {
		this.setTheme(this.theme === "dark" ? "light" : "dark");
	},
	toggleHelp() {
		this.helpOpen = !this.helpOpen;
	},
	closeHelp() {
		this.helpOpen = false;
	},
	toggleNav() {
		this.navOpen = !this.navOpen;
	},
	closeNav() {
		this.navOpen = false;
	},
	dismissSessionExpired() {
		this.sessionExpired = false;
	},
	markSessionExpired() {
		this.sessionExpired = true;
	},
	async signOut() {
		if (this.signingOut) return;
		this.signingOut = true;
		try {
			const r = await fetch("/api/v1/auth/signout", {
				method: "POST",
				credentials: "same-origin",
			});
			if (!r.ok && r.status !== 401) {
				throw new Error(`Sign out failed: ${r.status}`);
			}
			location.replace("/admin");
		} catch (e) {
			dispatchToast(this, errMessage(e, "Sign out failed"), "bad");
			this.signingOut = false;
		}
	},
	typing(e: Event) {
		const t = e.target as HTMLElement | null;
		return Boolean(
			t &&
				typeof t.closest === "function" &&
				t.closest("input, textarea, select, [contenteditable]"),
		);
	},
	onKey(e: KeyboardEvent) {
		if (e.key === "Escape") {
			this.helpOpen = false;
			this.navOpen = false;
			return;
		}
		if (e.ctrlKey || e.metaKey || e.altKey) return;
		if (this.typing(e)) return;
		if (e.key === "?") {
			e.preventDefault();
			this.helpOpen = !this.helpOpen;
			return;
		}
		if (e.key === "/") {
			const fields = Array.from(
				document.querySelectorAll<HTMLInputElement>(
					"input[type=text],input[type=search]",
				),
			);
			const el = fields.find((n) => n.offsetParent !== null);
			if (el) {
				e.preventDefault();
				el.focus();
			}
		}
	},
});

export const updateBanner = () => ({
	$root: null as unknown as HTMLElement,
	key: "",
	shown: false,
	init() {
		const cfg = parseConfig<UpdateBannerConfig>(this.$root);
		this.key = cfg.key ?? "";
		this.shown = this.key ? localStorage.getItem(this.key) !== "1" : false;
	},
	dismiss() {
		if (this.key) localStorage.setItem(this.key, "1");
		this.shown = false;
	},
});

export const toastTray = () => ({
	$dispatch: (_e: string, _d?: unknown) => {},
	items: [] as ToastItem[],
	push(d: { text?: string; kind?: "ok" | "bad"; undo?: ToastUndo | null } | undefined) {
		if (!d || !d.text) return;
		const id = Date.now() + Math.random();
		const item: ToastItem = {
			id,
			text: d.text,
			kind: d.kind === "bad" ? "bad" : "ok",
			undo: d.undo ?? null,
		};
		this.items.push(item);
		const ttl = item.undo ? 5000 : 4000;
		setTimeout(() => {
			this.items = this.items.filter((x) => x.id !== id);
		}, ttl);
	},
	onToast(e: CustomEvent) {
		this.push(e.detail as { text?: string; kind?: "ok" | "bad"; undo?: ToastUndo | null });
	},
	runUndo(t: ToastItem) {
		if (!t.undo) return;
		this.$dispatch(t.undo.event, t.undo.detail);
		this.items = this.items.filter((x) => x.id !== t.id);
	},
});

export const embedCopy = () => ({
	$root: null as unknown as HTMLElement,
	$refs: {} as Record<string, HTMLElement | undefined>,
	$dispatch: (_e: string, _d?: unknown) => {},
	async copy() {
		const text = this.$refs.embed?.textContent ?? "";
		if (!text) return;
		await copyText(this, text, "Embed code copied");
	},
});

export const copyIdBtn = () => ({
	$root: null as unknown as HTMLElement,
	$dispatch: (_e: string, _d?: unknown) => {},
	async copy() {
		const id = this.$root.dataset.copy ?? "";
		if (!id) return;
		await copyText(this, id, "ID copied");
	},
});

export const usageRefresh = () => ({
	$root: null as unknown as HTMLElement,
	$dispatch: (_e: string, _d?: unknown) => {},
	busy: false,
	async refresh() {
		if (this.busy) return;
		this.busy = true;
		try {
			await apiFetch(this, "/admin/api/usage/refresh", {
				method: "POST",
				body: "{}",
			});
			location.reload();
		} catch (e) {
			dispatchToast(this, errMessage(e, "Refresh failed"), "bad");
			this.busy = false;
		}
	},
});
