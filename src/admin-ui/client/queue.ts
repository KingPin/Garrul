/**
 * Queue, reply composer, and moderator notes Alpine components (`@alpinejs/csp`).
 */
import { applyReplyVars } from "../components/reply-vars";
import type { AlpineHost } from "./http";
import {
	apiFetch,
	ApiError,
	confirmDialog,
	dispatchToast,
	errMessage,
	parseConfig,
} from "./http";

const SAVED_REPLY_BODY_MAX = 8000;

const canUndoAction = (
	action: string,
	res: { prev_status?: string; status?: string },
): boolean =>
	action !== "delete" &&
	action !== "approve_and_dismiss" &&
	Boolean(res.prev_status) &&
	res.prev_status !== "deleted" &&
	res.prev_status !== res.status;

const actComment = async (
	ctx: Pick<AlpineHost, "$dispatch">,
	id: string,
	action: string,
	expectedStatus?: string,
): Promise<{ prev_status?: string; status?: string }> => {
	const payload = expectedStatus
		? { action, expected_status: expectedStatus }
		: { action };
	try {
		return await apiFetch<{ prev_status?: string; status?: string }>(
			ctx,
			`/admin/api/comments/${encodeURIComponent(id)}`,
			{ method: "POST", body: JSON.stringify(payload) },
		);
	} catch (e) {
		if (e instanceof ApiError && e.status === 409) {
			throw new Error("Comment changed since page load — refresh");
		}
		throw e;
	}
};

export const queueFilters = () => ({
	$root: null as unknown as HTMLElement,
	more: false,
	init() {
		const cfg = parseConfig<{ more?: boolean }>(this.$root);
		this.more = Boolean(cfg.more);
	},
	toggleMore() {
		this.more = !this.more;
	},
});

export const postLifecycle = () => ({
	$root: null as unknown as HTMLElement,
	$dispatch: (_e: string, _d?: unknown) => {},
	slug: "",
	closed: false,
	busy: false,
	init() {
		const cfg = parseConfig<{ slug?: string; closed?: boolean }>(this.$root);
		this.slug = cfg.slug ?? "";
		this.closed = Boolean(cfg.closed);
	},
	get statusClass() {
		return this.closed ? "spam" : "approved";
	},
	get statusText() {
		return this.closed ? "closed" : "open";
	},
	get buttonText() {
		return this.closed ? "Open comments" : "Close comments";
	},
	async toggle() {
		if (this.busy || !this.slug) return;
		this.busy = true;
		try {
			const j = await apiFetch<{ closed?: boolean }>(
				this,
				"/admin/api/posts/close",
				{
					method: "POST",
					body: JSON.stringify({ slug: this.slug, closed: !this.closed }),
				},
			);
			this.closed = Boolean(j.closed);
			dispatchToast(
				this,
				this.closed
					? "Comments closed for this thread"
					: "Comments reopened for this thread",
			);
		} catch (e) {
			dispatchToast(this, errMessage(e), "bad");
		} finally {
			this.busy = false;
		}
	},
});

export const queueModal = () => ({
	$root: null as unknown as HTMLElement,
	$refs: {} as Record<string, HTMLElement | undefined>,
	$nextTick: (fn: () => void) => queueMicrotask(fn),
	open: false,
	commentId: "",
	authorName: "",
	postTitle: "",
	lastTrigger: null as HTMLElement | null,
	showReply(e: CustomEvent) {
		const d = (e.detail ?? {}) as { id?: string; name?: string; post?: string };
		this.lastTrigger = document.activeElement as HTMLElement | null;
		this.commentId = d.id ?? "";
		this.authorName = d.name ?? "";
		this.postTitle = d.post ?? "";
		const dlg = this.$refs.replyDialog as HTMLDialogElement | undefined;
		if (dlg) {
			dlg.dataset.commentId = this.commentId;
			dlg.dataset.authorName = this.authorName;
			dlg.dataset.postTitle = this.postTitle;
		}
		this.open = true;
		this.$nextTick(() => {
			if (dlg && !dlg.open && typeof dlg.showModal === "function") {
				dlg.showModal();
			}
			const ta = dlg?.querySelector("textarea");
			if (ta) ta.focus();
		});
	},
	closeReply() {
		const dlg = this.$refs.replyDialog as HTMLDialogElement | undefined;
		if (dlg && dlg.open && typeof dlg.close === "function") dlg.close();
		this.open = false;
		const prev = this.lastTrigger;
		this.lastTrigger = null;
		if (prev && prev.isConnected && typeof prev.focus === "function") {
			prev.focus();
		}
	},
	onBackdropClick(e: MouseEvent) {
		if (e.target === this.$refs.replyDialog) this.closeReply();
	},
});

type RowCtx = { name: string; post: string; status: string; reported?: boolean };
type RowActionMap = Record<string, Record<string, string>>;

export type QueuePageConfig = {
	allIds?: string[];
	rowCtx?: Record<string, RowCtx>;
	rowActions?: RowActionMap;
	reportedView?: boolean;
	backQs?: string;
	pendingCount?: number;
	reportedCount?: number;
};

export const queuePage = () => ({
	$root: null as unknown as HTMLElement,
	$dispatch: (_e: string, _d?: unknown) => {},
	selected: [] as string[],
	bulkBusy: false,
	bulkReason: "",
	lastCheckedId: "",
	allIds: [] as string[],
	rowCtx: {} as Record<string, RowCtx>,
	rowActions: {} as RowActionMap,
	reportedView: false,
	backQs: "",
	pendingCount: 0,
	reportedCount: 0,
	cursor: -1,
	done: {} as Record<string, boolean>,
	countedDone: {} as Record<string, boolean>,
	countedReported: {} as Record<string, boolean>,
	init() {
		const cfg = parseConfig<QueuePageConfig>(this.$root);
		this.allIds = Array.isArray(cfg.allIds) ? cfg.allIds : [];
		this.rowCtx = cfg.rowCtx ?? {};
		this.rowActions = cfg.rowActions ?? {};
		this.reportedView = Boolean(cfg.reportedView);
		this.backQs = cfg.backQs ?? "";
		this.pendingCount = typeof cfg.pendingCount === "number" ? cfg.pendingCount : 0;
		this.reportedCount = typeof cfg.reportedCount === "number" ? cfg.reportedCount : 0;
	},
	get hasPendingCount() {
		return this.pendingCount > 0;
	},
	get pendingCountLabel() {
		return this.pendingCount >= 100 ? "99+" : String(this.pendingCount);
	},
	get hasReportedCount() {
		return this.reportedCount > 0;
	},
	get reportedCountLabel() {
		return this.reportedCount >= 100 ? "99+" : String(this.reportedCount);
	},
	adjustCounts(ids: string[], delta: -1 | 1, action?: string) {
		const resolveReports = action === "approve_and_dismiss";
		for (const id of ids) {
			const ctx = this.rowCtx[id];
			if (!ctx) continue;
			// Never decrement capped 99+ counters since the true total is unknown.
			if (delta === -1) {
				if (!this.countedDone[id]) {
					this.countedDone[id] = true;
					if (ctx.status === "pending" && this.pendingCount < 100) {
						this.pendingCount = Math.max(0, this.pendingCount - 1);
					}
				}
				if (resolveReports && ctx.reported && !this.countedReported[id]) {
					this.countedReported[id] = true;
					if (this.reportedCount < 100) {
						this.reportedCount = Math.max(0, this.reportedCount - 1);
					}
				}
			} else if (this.countedDone[id]) {
				delete this.countedDone[id];
				if (ctx.status === "pending" && this.pendingCount < 100) {
					this.pendingCount = Math.max(0, this.pendingCount + 1);
				}
			}
		}
	},
	get cursorId() {
		return this.cursor >= 0 ? (this.allIds[this.cursor] ?? "") : "";
	},
	get liveCount() {
		return this.liveIds().length;
	},
	get hasSelection() {
		return this.selected.length > 0;
	},
	get noSelection() {
		return this.selected.length === 0;
	},
	get selectLabel() {
		return this.selected.length
			? `${this.selected.length} selected`
			: "Select all";
	},
	get allSelected() {
		const live = this.liveIds();
		return live.length > 0 && this.selected.length === live.length;
	},
	get pageCleared() {
		return this.allIds.length > 0 && this.liveIds().length === 0;
	},
	liveIds(): string[] {
		return this.allIds.filter((i) => !this.done[i]);
	},
	isCursor(id: string): boolean {
		return this.cursor >= 0 && this.allIds[this.cursor] === id;
	},
	openReply(id: string) {
		const ctx = this.rowCtx[id] ?? { name: "", post: "", status: "" };
		this.$dispatch("open-reply", {
			id,
			name: ctx.name || "",
			post: ctx.post || "",
		});
	},
	nextLive(from: number, dir: number): number {
		for (let i = from; i >= 0 && i < this.allIds.length; i += dir) {
			const id = this.allIds[i];
			if (id && !this.done[id]) return i;
		}
		return -1;
	},
	move(dir: number) {
		const start =
			this.cursor < 0
				? dir > 0
					? 0
					: this.allIds.length - 1
				: this.cursor + dir;
		const next = this.nextLive(start, dir);
		if (next < 0) return;
		this.cursor = next;
		const row = this.$root.querySelectorAll(".queue-row")[next];
		if (row && typeof row.scrollIntoView === "function") {
			row.scrollIntoView({ block: "nearest" });
		}
	},
	advance() {
		const fwd = this.nextLive(this.cursor + 1, 1);
		this.cursor = fwd >= 0 ? fwd : this.nextLive(this.cursor - 1, -1);
	},
	canUndo(action: string, res: { prev_status?: string; status?: string }) {
		return canUndoAction(action, res);
	},
	resolveKeyAction(action: string, ctx: RowCtx): { action: string; label: string } | null {
		// On the Reported tab, pressing `a` on an already-approved comment
		// runs Keep & dismiss instead of failing with a no-op warning.
		if (
			action === "approve" &&
			(this.reportedView || ctx.reported) &&
			ctx.status === "approved"
		) {
			return { action: "approve_and_dismiss", label: "Kept & reports dismissed" };
		}
		const label = (this.rowActions[ctx.status] ?? {})[action];
		if (!label) return null;
		return { action, label };
	},
	async keyAct(action: string) {
		const id = this.allIds[this.cursor];
		if (!id || this.done[id]) return;
		const ctx = this.rowCtx[id] ?? { name: "", post: "", status: "" };
		const resolved = this.resolveKeyAction(action, ctx);
		if (!resolved) {
			dispatchToast(
				this,
				`Cannot ${action} a comment that is already ${ctx.status}`,
				"bad",
			);
			return;
		}
		if (resolved.action === "delete" && !(await confirmDialog("Delete this comment?"))) {
			return;
		}
		if (this.done[id]) return;
		this.done[id] = true;
		try {
			const res = await this.act(id, resolved.action);
			const undo = this.canUndo(resolved.action, res)
				? {
						label: "Undo",
						event: "undo-row",
						detail: {
							id,
							prevStatus: res.prev_status,
							expectedStatus: res.status,
						},
					}
				: undefined;
			dispatchToast(this, resolved.label, "ok", undo);
			this.$dispatch("bulk-done", { ids: [id], action: resolved.action });
			this.advance();
		} catch (e) {
			this.done[id] = false;
			dispatchToast(this, errMessage(e), "bad");
		}
	},
	async undoRow(e: CustomEvent) {
		const d = (e.detail ?? {}) as {
			id?: string;
			prevStatus?: string;
			expectedStatus?: string;
		};
		const map: Record<string, string> = {
			pending: "requeue",
			approved: "restore",
			spam: "spam",
		};
		const rev = d.prevStatus ? map[d.prevStatus] : undefined;
		if (!rev || !d.id) return;
		try {
			await this.act(d.id, rev, d.expectedStatus);
			delete this.done[d.id];
			this.adjustCounts([d.id], 1);
			this.$dispatch("restore-row", { id: d.id });
			dispatchToast(this, "Undone");
		} catch (err) {
			dispatchToast(this, errMessage(err, "Undo failed"), "bad");
		}
	},
	async undoBulk(e: CustomEvent) {
		const d = (e.detail ?? {}) as {
			ids?: string[];
			prevStatus?: string;
			expectedStatus?: string;
		};
		const map: Record<string, string> = {
			pending: "requeue",
			approved: "restore",
			spam: "spam",
		};
		const rev = d.prevStatus ? map[d.prevStatus] : undefined;
		const ids = Array.isArray(d.ids) ? d.ids : [];
		if (!rev || ids.length === 0 || this.bulkBusy) return;
		this.bulkBusy = true;
		try {
			const j = await apiFetch<{ touched?: string[]; unchanged?: string[] }>(
				this,
				"/admin/api/comments/bulk",
				{
					method: "POST",
					body: JSON.stringify({
						ids,
						action: rev,
						...(d.expectedStatus ? { expected_status: d.expectedStatus } : {}),
					}),
				},
			);
			const restored = Array.isArray(j.touched) ? j.touched : [];
			for (const id of restored) {
				delete this.done[id];
				this.$dispatch("restore-row", { id });
			}
			this.adjustCounts(restored, 1);
			const skipped = ids.length - restored.length;
			dispatchToast(
				this,
				skipped > 0
					? `Undid ${restored.length} of ${ids.length} — ${skipped} changed elsewhere`
					: `Undid ${restored.length} comment(s)`,
				skipped > 0 ? "bad" : "ok",
			);
		} catch (err) {
			dispatchToast(this, errMessage(err, "Undo failed"), "bad");
		} finally {
			this.bulkBusy = false;
		}
	},
	onBulkDone(e: CustomEvent) {
		const d = (e.detail ?? {}) as { ids?: string[]; action?: string };
		const ids = Array.isArray(d.ids) ? d.ids : [];
		const currentId = this.cursor >= 0 ? this.allIds[this.cursor] : "";
		for (const i of ids) this.done[i] = true;
		this.adjustCounts(ids, -1, d.action);
		this.selected = this.selected.filter((i) => !this.done[i]);
		if (this.selected.length === 0) this.bulkReason = "";
		if (currentId && this.done[currentId]) {
			this.advance();
		}
	},
	onRowCheckClick(e: MouseEvent) {
		const input = e.currentTarget as HTMLInputElement | null;
		const id = input?.value ?? "";
		if (!id) return;
		if (e.shiftKey && this.lastCheckedId) {
			const a = this.allIds.indexOf(this.lastCheckedId);
			const b = this.allIds.indexOf(id);
			if (a >= 0 && b >= 0) {
				const [lo, hi] = a < b ? [a, b] : [b, a];
				const range = this.allIds
					.slice(lo, hi + 1)
					.filter((i) => !this.done[i]);
				const targetChecked = Boolean(input?.checked);
				const set = new Set(this.selected);
				for (const rid of range) {
					if (targetChecked) set.add(rid);
					else set.delete(rid);
				}
				this.selected = this.allIds.filter((i) => set.has(i));
			}
		}
		this.lastCheckedId = id;
	},
	keySelect() {
		const id = this.allIds[this.cursor];
		if (!id || this.done[id]) return;
		const i = this.selected.indexOf(id);
		if (i >= 0) this.selected.splice(i, 1);
		else this.selected.push(id);
	},
	keyOpen() {
		const id = this.allIds[this.cursor];
		if (!id || this.done[id]) return;
		location.href = `/admin/comments/${encodeURIComponent(id)}${this.backQs}`;
	},
	keyReply() {
		const id = this.allIds[this.cursor];
		if (!id || this.done[id]) return;
		const ctx = this.rowCtx[id] ?? { name: "", post: "", status: "" };
		if (ctx.status === "deleted" || ctx.status === "spam") {
			dispatchToast(
				this,
				`Nothing to reply to on a ${ctx.status} comment`,
				"bad",
			);
			return;
		}
		this.openReply(id);
	},
	isOverlayOpen(): boolean {
		const dlg = document.querySelector<HTMLDialogElement>("dialog[open]");
		if (dlg) return true;
		const help = document.querySelector<HTMLElement>(".help-popover");
		if (help && help.offsetParent !== null) return true;
		if (document.querySelector(".sidebar.open")) return true;
		return false;
	},
	onKey(e: KeyboardEvent) {
		if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
		if (this.isOverlayOpen()) return;
		const t = e.target as HTMLElement | null;
		if (
			t &&
			typeof t.closest === "function" &&
			t.closest("input, textarea, select, [contenteditable]")
		) {
			return;
		}
		if (e.key === "Escape") {
			this.cursor = -1;
			return;
		}
		if (e.key === "j") {
			e.preventDefault();
			this.move(1);
			return;
		}
		if (e.key === "k") {
			e.preventDefault();
			this.move(-1);
			return;
		}
		if (this.cursor < 0) return;
		if (e.key === "a") {
			e.preventDefault();
			void this.keyAct("approve");
		} else if (e.key === "s") {
			e.preventDefault();
			void this.keyAct("spam");
		} else if (e.key === "d") {
			e.preventDefault();
			void this.keyAct("delete");
		} else if (e.key === "r") {
			e.preventDefault();
			this.keyReply();
		} else if (e.key === "x") {
			e.preventDefault();
			this.keySelect();
		} else if (e.key === "o") {
			e.preventDefault();
			this.keyOpen();
		}
	},
	toggleAll(e: Event) {
		const checked = Boolean((e.target as HTMLInputElement | null)?.checked);
		this.selected = checked ? this.liveIds() : [];
	},
	clearSelection() {
		this.selected = [];
		this.bulkReason = "";
	},
	act(
		id: string,
		action: string,
		expectedStatus?: string,
	): Promise<{ prev_status?: string; status?: string }> {
		return actComment(this, id, action, expectedStatus);
	},
	async runRowAct(ds: DOMStringMap, setBusy: (v: boolean) => void) {
		const id = ds.id ?? "";
		const action = ds.action ?? "";
		const text = ds.toast ?? "Done";
		if (!id || !action) return;
		if (action === "delete" && !(await confirmDialog("Delete this comment?"))) return;
		setBusy(true);
		try {
			const res = await this.act(id, action);
			const undo = this.canUndo(action, res)
				? {
						label: "Undo",
						event: "undo-row",
						detail: {
							id,
							prevStatus: res.prev_status,
							expectedStatus: res.status,
						},
					}
				: undefined;
			dispatchToast(this, text, "ok", undo);
			this.$dispatch("bulk-done", { ids: [id], action });
		} catch (e) {
			dispatchToast(this, errMessage(e), "bad");
		} finally {
			setBusy(false);
		}
	},
	bulkApprove() {
		return this.bulk("approve");
	},
	bulkApproveAndDismiss() {
		return this.bulk("approve_and_dismiss");
	},
	bulkRestore() {
		return this.bulk("restore");
	},
	bulkSpam() {
		return this.bulk("spam");
	},
	bulkDelete() {
		return this.bulk("delete");
	},
	async bulk(action: string) {
		const ids = this.selected.filter((i) => !this.done[i]);
		if (ids.length === 0) return;
		const verb =
			action === "approve_and_dismiss"
				? "Keep & dismiss reports for"
				: action;
		if (this.bulkBusy) return;
		if (!(await confirmDialog(`${verb} ${ids.length} comment(s)?`))) return;
		if (this.bulkBusy) return;
		const reason = this.bulkReason.trim();
		this.bulkBusy = true;
		try {
			const j = await apiFetch<{
				touched?: string[];
				status?: string;
				undo_prev_status?: string;
			}>(this, "/admin/api/comments/bulk", {
				method: "POST",
				body: JSON.stringify({
					ids,
					action,
					...(reason ? { reason } : {}),
				}),
			});
			const doneIds = Array.isArray(j.touched) ? j.touched : [];
			const skipped = ids.length - doneIds.length;
			const undo =
				j.undo_prev_status && doneIds.length > 0
					? {
							label: "Undo",
							event: "undo-bulk",
							detail: {
								ids: doneIds,
								prevStatus: j.undo_prev_status,
								expectedStatus: j.status,
							},
						}
					: undefined;
			if (skipped > 0) {
				dispatchToast(
					this,
					`${verb} ${doneIds.length} of ${ids.length} — ${skipped} unchanged or failed`,
					"bad",
					undo,
				);
			} else {
				dispatchToast(this, `${verb} ${doneIds.length} comment(s)`, "ok", undo);
			}
			this.bulkReason = "";
			this.$dispatch("bulk-done", { ids: doneIds, action });
		} catch (e) {
			dispatchToast(this, errMessage(e, "Bulk failed"), "bad");
		} finally {
			this.bulkBusy = false;
		}
	},
});

export const queueRow = () => ({
	$root: null as unknown as HTMLElement,
	$dispatch: (_e: string, _d?: unknown) => {},
	id: "",
	busy: false,
	gone: false,
	init() {
		this.id = this.$root.dataset.id ?? "";
	},
	onBulkDone(e: CustomEvent) {
		const ids = (e.detail as { ids?: string[] } | undefined)?.ids;
		if (Array.isArray(ids) && ids.includes(this.id)) this.gone = true;
	},
	onRestoreRow(e: CustomEvent) {
		const id = (e.detail as { id?: string } | undefined)?.id;
		if (id === this.id) this.gone = false;
	},
	async runAction(e: Event) {
		const btn = e.currentTarget as HTMLElement | null;
		const ds = btn?.dataset;
		const id = ds?.id || this.id;
		const action = ds?.action ?? "";
		const text = ds?.toast ?? "Done";
		if (!id || !action || this.busy) return;
		if (action === "delete" && !(await confirmDialog("Delete this comment?"))) return;
		if (this.busy) return;
		this.busy = true;
		try {
			const res = await actComment(this, id, action);
			const undo = canUndoAction(action, res)
				? {
						label: "Undo",
						event: "undo-row",
						detail: {
							id,
							prevStatus: res.prev_status,
							expectedStatus: res.status,
						},
					}
				: undefined;
			dispatchToast(this, text, "ok", undo);
			this.$dispatch("bulk-done", { ids: [id], action });
		} catch (err) {
			dispatchToast(this, errMessage(err), "bad");
		} finally {
			this.busy = false;
		}
	},
	async togglePin(e: Event) {
		const btn = e.currentTarget as HTMLElement | null;
		const id = btn?.dataset?.id || this.id;
		const action = btn?.dataset?.action ?? "";
		if (!id || (action !== "pin" && action !== "unpin") || this.busy) return;
		this.busy = true;
		try {
			await actComment(this, id, action);
			location.reload();
		} catch (err) {
			dispatchToast(this, errMessage(err), "bad");
		} finally {
			this.busy = false;
		}
	},
	replyFromRow() {
		if (!this.id) return;
		const name = this.$root.dataset.authorName ?? "";
		const post = this.$root.dataset.postTitle ?? "";
		this.$dispatch("open-reply", { id: this.id, name, post });
	},
});

type SavedReplyItem = { id: string; title: string; body_md: string; scope: string };

export const replyComposer = () => ({
	$root: null as unknown as HTMLElement,
	$refs: {} as Record<string, HTMLElement | undefined>,
	$dispatch: (_e: string, _d?: unknown) => {},
	commentId: "",
	modName: "",
	authorName: "",
	postTitle: "",
	reloadOnPost: false,
	closeModalOnPost: false,
	body: "",
	notify: true,
	asStaff: true,
	busy: false,
	previewing: false,
	savedReplyId: null as string | null,
	pickedBody: "",
	pickerOpen: false,
	replyQuery: "",
	replies: [] as SavedReplyItem[],
	loadedReplies: false,
	saveOpen: false,
	saveTitle: "",
	saveScope: "private",
	saving: false,
	init() {
		const cfg = parseConfig<{
			commentId?: string;
			modName?: string;
			authorName?: string;
			postTitle?: string;
			reloadOnPost?: boolean;
			closeModalOnPost?: boolean;
		}>(this.$root);
		const dlgDs = this.$root.closest("dialog")?.dataset;
		this.commentId = cfg.commentId || dlgDs?.commentId || "";
		this.modName = cfg.modName ?? "";
		this.authorName = cfg.authorName || dlgDs?.authorName || "";
		this.postTitle = cfg.postTitle || dlgDs?.postTitle || "";
		this.reloadOnPost = Boolean(cfg.reloadOnPost);
		this.closeModalOnPost = Boolean(cfg.closeModalOnPost);
	},
	get tooLongToSave() {
		return this.body.length > SAVED_REPLY_BODY_MAX;
	},
	get bodyEmpty() {
		return !this.body.trim();
	},
	get sendDisabled() {
		return this.busy || !this.body.trim();
	},
	get saveDisabled() {
		return (
			this.saving ||
			!this.saveTitle.trim() ||
			!this.body.trim() ||
			this.tooLongToSave
		);
	},
	get emptyReplies() {
		return this.loadedReplies && this.replies.length === 0;
	},
	get hasReplies() {
		return this.replies.length > 0;
	},
	get filteredReplies() {
		const q = this.replyQuery.trim().toLowerCase();
		if (!q) return this.replies;
		return this.replies.filter(
			(r) =>
				r.title.toLowerCase().includes(q) ||
				r.body_md.toLowerCase().includes(q),
		);
	},
	get emptyFilteredReplies() {
		return this.replies.length > 0 && this.filteredReplies.length === 0;
	},
	get charCountLabel() {
		return `${this.body.length.toLocaleString()} / 10,000`;
	},
	onComposerKeydown(e: KeyboardEvent) {
		if (e.isComposing) return;
		if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
			e.preventDefault();
			void this.send();
		}
	},
	get pickerLabel() {
		return this.pickerOpen ? "Hide saved replies" : "Insert a saved reply";
	},
	get previewLabel() {
		return this.previewing ? "Hide preview" : "Preview";
	},
	onEdit(e: Event) {
		const v = (e.target as HTMLTextAreaElement | null)?.value ?? "";
		this.body = v;
		if (this.savedReplyId && v !== this.pickedBody) this.savedReplyId = null;
		if (this.previewing) this.clearPreview();
	},
	togglePicker() {
		this.pickerOpen = !this.pickerOpen;
		if (this.pickerOpen) void this.loadReplies();
		else this.replyQuery = "";
	},
	toggleSave() {
		this.saveOpen = !this.saveOpen;
	},
	closeSave() {
		this.saveOpen = false;
	},
	async loadReplies() {
		if (this.loadedReplies) return;
		try {
			const j = await apiFetch<{ replies?: SavedReplyItem[] }>(
				this,
				"/admin/api/saved-replies",
				{ headers: { accept: "application/json" } },
			);
			this.replies = Array.isArray(j.replies) ? j.replies : [];
			this.loadedReplies = true;
		} catch (e) {
			dispatchToast(this, errMessage(e, "Load failed"), "bad");
		}
	},
	pick(r: SavedReplyItem) {
		const filled = applyReplyVars(r.body_md, {
			name: this.authorName,
			post: this.postTitle,
			mod: this.modName,
		});
		this.body = filled;
		this.pickedBody = filled;
		this.savedReplyId = r.id;
		this.pickerOpen = false;
		this.replyQuery = "";
		this.clearPreview();
	},
	clearPreview() {
		this.previewing = false;
		const host = this.$refs.preview?.firstElementChild;
		if (host) host.innerHTML = "";
	},
	async togglePreview() {
		if (this.previewing) {
			this.clearPreview();
			return;
		}
		if (!this.body.trim()) return;
		this.busy = true;
		try {
			const j = await apiFetch<{ html?: string }>(this, "/admin/api/preview", {
				method: "POST",
				body: JSON.stringify({ body_md: this.body }),
			});
			const host = this.$refs.preview?.firstElementChild;
			if (host) host.innerHTML = j.html ?? "";
			this.previewing = true;
		} catch (e) {
			dispatchToast(this, errMessage(e, "Preview failed"), "bad");
		} finally {
			this.busy = false;
		}
	},
	async send() {
		const id = this.commentId;
		if (this.busy || !this.body.trim() || !id) return;
		this.busy = true;
		try {
			await apiFetch(this, `/admin/api/comments/${encodeURIComponent(id)}/reply`, {
				method: "POST",
				body: JSON.stringify({
					body_md: this.body,
					saved_reply_id: this.savedReplyId,
					notify: this.notify,
					as_staff: this.asStaff,
				}),
			});
			dispatchToast(
				this,
				this.notify ? "Reply posted — subscribers notified" : "Reply posted",
			);
			this.body = "";
			this.savedReplyId = null;
			this.clearPreview();
			if (this.closeModalOnPost) this.$dispatch("reply-posted");
			if (this.reloadOnPost) setTimeout(() => location.reload(), 600);
		} catch (e) {
			dispatchToast(this, errMessage(e, "Post failed"), "bad");
		} finally {
			this.busy = false;
		}
	},
	async saveForReuse() {
		if (
			this.saving ||
			!this.saveTitle.trim() ||
			!this.body.trim() ||
			this.tooLongToSave
		) {
			return;
		}
		this.saving = true;
		try {
			await apiFetch(this, "/admin/api/saved-replies", {
				method: "POST",
				body: JSON.stringify({
					title: this.saveTitle,
					body_md: this.body,
					scope: this.saveScope,
				}),
			});
			dispatchToast(this, "Saved for reuse");
			this.saveOpen = false;
			this.saveTitle = "";
			this.loadedReplies = false;
			this.replies = [];
		} catch (e) {
			dispatchToast(this, errMessage(e, "Save failed"), "bad");
		} finally {
			this.saving = false;
		}
	},
});

export const moderatorNotes = (): AlpineHost & {
	targetKind: string;
	targetId: string;
	body: string;
	busy: boolean;
	init(): void;
	readonly addDisabled: boolean;
	add(): Promise<void>;
	remove(id: string): Promise<void>;
	removeFromEl(e: Event): Promise<void>;
} => ({
	$root: null as unknown as HTMLElement,
	$dispatch: () => {},
	targetKind: "",
	targetId: "",
	body: "",
	busy: false,
	init() {
		const cfg = parseConfig<{ target_kind?: string; target_id?: string }>(
			this.$root,
		);
		this.targetKind = cfg.target_kind ?? "";
		this.targetId = cfg.target_id ?? "";
	},
	get addDisabled() {
		return this.busy || !this.body.trim();
	},
	async add() {
		if (this.busy || !this.body.trim()) return;
		this.busy = true;
		try {
			await apiFetch(this, "/admin/api/notes", {
				method: "POST",
				body: JSON.stringify({
					target_kind: this.targetKind,
					target_id: this.targetId,
					body: this.body,
				}),
			});
			dispatchToast(this, "Note added");
			setTimeout(() => location.reload(), 600);
		} catch (e) {
			this.busy = false;
			dispatchToast(this, errMessage(e, "Could not save the note"), "bad");
		}
	},
	async remove(id: string) {
		if (this.busy || !id || !(await confirmDialog("Delete this note?"))) return;
		if (this.busy) return;
		this.busy = true;
		try {
			await apiFetch(this, `/admin/api/notes/${encodeURIComponent(id)}`, {
				method: "DELETE",
			});
			dispatchToast(this, "Note deleted");
			setTimeout(() => location.reload(), 600);
		} catch (e) {
			this.busy = false;
			dispatchToast(this, errMessage(e, "Could not delete the note"), "bad");
		}
	},
	removeFromEl(e: Event) {
		const btn = e.currentTarget as HTMLElement | null;
		return this.remove(btn?.dataset?.id ?? "");
	},
});
