/**
 * Shared client utilities for the `@alpinejs/csp` admin UI bundle.
 *
 * Centralizes:
 * - `parseConfig<T>(el)` reading JSON from `data-config` once in `init()`
 *   (always via `$root` rather than `$el`, which can be a clicked child)
 * - `apiFetch(ctx, url, init)` handling `credentials: "same-origin"`,
 *   401 session-expired dispatch, safe JSON parsing on HTML edge errors,
 *   and clean Error messages
 * - `copyText(ctx, text, okText)` guarding `navigator.clipboard?.writeText`
 */

export type AlpineHost = {
	$root: HTMLElement;
	$dispatch: (event: string, detail?: unknown) => void;
};

export const parseConfig = <T extends Record<string, unknown>>(
	el: HTMLElement | null | undefined,
): T => {
	const raw = el?.dataset?.config;
	if (!raw) return {} as T;
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as T;
		}
	} catch {
		// Malformed data-config falls through to empty defaults.
	}
	return {} as T;
};

export const dispatchToast = (
	ctx: Pick<AlpineHost, "$dispatch">,
	text: string,
	kind: "ok" | "bad" = "ok",
	undo?: { label?: string; event: string; detail: unknown },
): void => {
	const detail: Record<string, unknown> = { text, kind };
	if (undo) detail.undo = undo;
	ctx.$dispatch("toast", detail);
};

export class ApiError extends Error {
	status: number;
	code: string;
	body: Record<string, unknown>;

	constructor(status: number, code: string, message: string, body: Record<string, unknown>) {
		super(message);
		this.name = "ApiError";
		this.status = status;
		this.code = code;
		this.body = body;
	}
}

export const apiFetch = async <T = Record<string, unknown>>(
	ctx: Pick<AlpineHost, "$dispatch">,
	url: string,
	init: RequestInit = {},
): Promise<T> => {
	const headers = new Headers(init.headers);
	if (init.body != null && !headers.has("content-type")) {
		headers.set("content-type", "application/json");
	}
	const r = await fetch(url, {
		credentials: "same-origin",
		...init,
		headers,
	});
	if (r.status === 401) {
		ctx.$dispatch("session-expired");
		throw new ApiError(401, "session_expired", "Session expired — sign in again", {});
	}
	const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
	if (!r.ok) {
		const code = typeof j.error === "string" ? j.error : `http_${r.status}`;
		const msg =
			typeof j.message === "string" && j.message
				? j.message
				: typeof j.error === "string" && j.error
					? j.error
					: `Request failed: ${r.status}`;
		throw new ApiError(r.status, code, msg, j);
	}
	return j as T;
};

export const apiFetchBlob = async (
	ctx: Pick<AlpineHost, "$dispatch">,
	url: string,
	init: RequestInit = {},
): Promise<Blob> => {
	const headers = new Headers(init.headers);
	if (init.body != null && !headers.has("content-type")) {
		headers.set("content-type", "application/json");
	}
	const r = await fetch(url, {
		credentials: "same-origin",
		...init,
		headers,
	});
	if (r.status === 401) {
		ctx.$dispatch("session-expired");
		throw new ApiError(401, "session_expired", "Session expired — sign in again", {});
	}
	if (!r.ok) {
		const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
		const code = typeof j.error === "string" ? j.error : `http_${r.status}`;
		const msg =
			typeof j.message === "string" && j.message
				? j.message
				: typeof j.error === "string" && j.error
					? j.error
					: `Export failed: ${r.status}`;
		throw new ApiError(r.status, code, msg, j);
	}
	return r.blob();
};

export const downloadBlob = (blob: Blob, filename: string): void => {
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = filename;
	document.body.appendChild(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
};

export const copyText = async (
	ctx: Pick<AlpineHost, "$dispatch">,
	text: string,
	okText = "Copied",
): Promise<boolean> => {
	if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
		dispatchToast(ctx, "Clipboard unavailable", "bad");
		return false;
	}
	try {
		await navigator.clipboard.writeText(text);
		dispatchToast(ctx, okText);
		return true;
	} catch {
		dispatchToast(ctx, "Copy failed", "bad");
		return false;
	}
};

export const confirmDialog = (message: string): Promise<boolean> => {
	const dlg =
		typeof document !== "undefined"
			? (document.getElementById("confirm-dialog") as HTMLDialogElement | null)
			: null;
	if (dlg && typeof dlg.showModal === "function") {
		if (dlg.open) return Promise.resolve(false);
		const msgEl = dlg.querySelector("#confirm-dialog-msg");
		if (msgEl) msgEl.textContent = message;
		// Clear returnValue before opening so Esc never reuses a prior "ok".
		dlg.returnValue = "";
		return new Promise((resolve) => {
			dlg.addEventListener("close", () => resolve(dlg.returnValue === "ok"), {
				once: true,
			});
			dlg.showModal();
		});
	}
	return typeof window !== "undefined" && typeof window.confirm === "function"
		? Promise.resolve(window.confirm(message))
		: Promise.resolve(false);
};

export const errMessage = (err: unknown, fallback = "Action failed"): string => {
	if (err instanceof Error && err.message) return err.message;
	if (typeof err === "string" && err) return err;
	return fallback;
};
