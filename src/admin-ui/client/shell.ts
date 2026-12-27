/**
 * Shell & lightweight page Alpine components (`@alpinejs/csp`).
 */
import { SLUG_RE } from "../../lib/slug";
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

const readStorage = (key: string): string | null => {
	try {
		return localStorage.getItem(key);
	} catch {
		return null;
	}
};

const writeStorage = (key: string, value: string): void => {
	try {
		localStorage.setItem(key, value);
	} catch {
		// Private browsing / blocked storage must not break the admin shell.
	}
};

export const adminLogin = () => {
	// Keep the cross-origin Window handle and timers in closure scope so Alpine's
	// reactivity Proxy never probes `__v_isRef` / `__v_raw` on a cross-origin popup.
	let popup: Window | null = null;
	let pollTimer: number | null = null;
	let graceTimer: number | null = null;
	const clearTimers = () => {
		if (pollTimer !== null) {
			clearInterval(pollTimer);
			pollTimer = null;
		}
		if (graceTimer !== null) {
			clearTimeout(graceTimer);
			graceTimer = null;
		}
	};
	return {
		busy: false,
		statusText: "",
		get hasStatus() {
			return Boolean(this.statusText);
		},
		openProvider(e: Event) {
			const provider =
				(e.currentTarget as HTMLElement | null)?.dataset?.provider ?? "";
			if (!provider || this.busy) return;
			clearTimers();
			const url = `/api/v1/auth/${encodeURIComponent(provider)}/start?return=${encodeURIComponent(location.origin)}`;
			const w = window.open(url, "garrul_admin_auth", "width=520,height=640,popup=yes");
			if (!w) {
				this.statusText =
					"Popup blocked — allow popups or sign in via the widget, then click Reload.";
				return;
			}
			popup = w;
			this.busy = true;
			this.statusText = "Completing sign-in in popup…";
			pollTimer = window.setInterval(() => {
				let isClosed = false;
				try {
					isClosed = !popup || popup.closed;
				} catch {
					isClosed = true;
				}
				if (isClosed) {
					if (pollTimer !== null) {
						clearInterval(pollTimer);
						pollTimer = null;
					}
					// Keep the popup reference for a short grace window so a
					// postMessage fired right before window.close() is still accepted.
					graceTimer = window.setTimeout(() => {
						graceTimer = null;
						popup = null;
						this.busy = false;
						this.statusText =
							"Sign-in window closed. Click Reload if you completed sign-in.";
					}, 1000);
				}
			}, 500);
		},
		onAuthMessage(e: MessageEvent) {
			if (e.origin !== location.origin) return;
			if (!popup || e.source !== popup) return;
			const d = e.data as { type?: unknown; ok?: unknown } | null;
			if (!d || typeof d !== "object" || d.type !== "garrul:auth") return;
			clearTimers();
			popup = null;
			if (d.ok === true) {
				this.statusText = "Signed in — reloading…";
				location.reload();
			} else {
				this.busy = false;
				this.statusText = "Sign-in failed — try again.";
			}
		},
		reload() {
			location.reload();
		},
	};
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
		const stored = readStorage("garrul.theme");
		const prefersDark =
			typeof window.matchMedia === "function" &&
			window.matchMedia("(prefers-color-scheme: dark)").matches;
		this.theme = stored || (prefersDark ? "dark" : "light");
		document.documentElement.setAttribute("data-theme", this.theme);
	},
	setTheme(t: string) {
		this.theme = t;
		writeStorage("garrul.theme", t);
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
		if (e.isComposing) return;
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
		this.shown = this.key ? readStorage(this.key) !== "1" : false;
	},
	dismiss() {
		if (this.key) writeStorage(this.key, "1");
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
	origin: "",
	slug: "YOUR_PAGE_SLUG",
	mode: "thread",
	lang: "",
	lazy: false,
	init() {
		const cfg = parseConfig<{ origin?: string }>(this.$root);
		this.origin = typeof cfg.origin === "string" ? cfg.origin : "";
	},
	get trimmedSlug(): string {
		return this.slug.trim();
	},
	get hasSlugError(): boolean {
		return this.trimmedSlug.length > 0 && !SLUG_RE.test(this.trimmedSlug);
	},
	get slugError(): string {
		return this.hasSlugError
			? "Slug may only use letters, numbers, _, -, ., and / (max 200 chars)."
			: "";
	},
	get snippet(): string {
		if (!this.origin) return this.$refs.embed?.textContent ?? "";
		const cleanSlug = this.hasSlugError
			? "YOUR_PAGE_SLUG"
			: this.trimmedSlug || "YOUR_PAGE_SLUG";
		const attrs = [
			'id="garrul"',
			`data-slug="${cleanSlug}"`,
			`data-api="${this.origin}"`,
		];
		if (this.lang) attrs.push(`data-lang="${this.lang}"`);
		if (this.mode === "reactions") attrs.push('data-mode="reactions"');
		const div = `<div ${attrs.join(" ")}></div>`;
		if (!this.lazy) {
			return `${div}\n<script src="${this.origin}/embed.js" defer></script>`;
		}
		return `${div}
<script>
  (function () {
    var mount = document.getElementById("garrul");
    if (!mount) return;
    var loaded = false;
    function load() {
      if (loaded) return;
      loaded = true;
      var s = document.createElement("script");
      s.src = ${JSON.stringify(`${this.origin}/embed.js`)};
      s.defer = true;
      document.body.appendChild(s);
    }
    if (location.hash.indexOf("#garrul-comment-") === 0) { load(); return; }
    window.addEventListener("hashchange", function () {
      if (location.hash.indexOf("#garrul-comment-") === 0) load();
    });
    if ("IntersectionObserver" in window) {
      var io = new IntersectionObserver(function (entries) {
        if (entries.some(function (e) { return e.isIntersecting; })) {
          io.disconnect();
          load();
        }
      }, { rootMargin: "500px 0px" });
      io.observe(mount);
    } else {
      load();
    }
  })();
</script>`;
	},
	async copy() {
		if (this.hasSlugError) {
			dispatchToast(this, this.slugError, "bad");
			return;
		}
		const text = this.origin ? this.snippet : (this.$refs.embed?.textContent ?? "");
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
		const toast = this.$root.dataset.toast || "ID copied";
		await copyText(this, id, toast);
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
