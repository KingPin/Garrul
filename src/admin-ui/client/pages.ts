/**
 * Users, Posts, Subscriptions, Saved Replies, Webhooks, Telegram, Discord,
 * and Operator Alpine components (`@alpinejs/csp`).
 */
import {
	apiFetch,
	apiFetchBlob,
	confirmDialog,
	copyText,
	dispatchToast,
	downloadBlob,
	errMessage,
	parseConfig,
} from "./http";

export const csvEscapeCell = (v: unknown): string => {
	if (v === null || v === undefined) return "";
	let s = typeof v === "string" ? v : String(v);
	// Neutralize spreadsheet formula injection (=, +, -, @, leading whitespace/tab/CR/LF).
	if (/^(?:[\t\r\n]|\s*[=+\-@])/.test(s)) s = `'${s}`;
	if (/[",\r\n]/.test(s)) return `"${s.replaceAll('"', '""')}"`;
	return s;
};

type AuditExportRow = {
	created_at?: number;
	action?: string;
	admin_id?: string;
	admin_name?: string | null;
	target_kind?: string;
	target_id?: string | null;
	reason?: string | null;
	meta?: string | null;
};

export const auditExport = () => ({
	$root: null as unknown as HTMLElement,
	$dispatch: (_e: string, _d?: unknown) => {},
	filters: {} as Record<string, string>,
	maxPages: 5,
	busy: false,
	statusText: "",
	init() {
		const cfg = parseConfig<{
			filters?: Record<string, string>;
			maxPages?: number;
		}>(this.$root);
		this.filters = cfg.filters ?? {};
		if (typeof cfg.maxPages === "number" && cfg.maxPages > 0) {
			this.maxPages = cfg.maxPages;
		}
	},
	get hasStatus() {
		return Boolean(this.statusText);
	},
	exportCsv() {
		return this.run("csv");
	},
	exportJson() {
		return this.run("json");
	},
	async run(format: "csv" | "json") {
		if (this.busy) return;
		this.busy = true;
		this.statusText = "Exporting… 0 rows";
		const collected: AuditExportRow[] = [];
		try {
			let cursor: string | null = null;
			let capped = false;
			for (let page = 0; page < this.maxPages; page++) {
				const j: { rows?: AuditExportRow[]; next_cursor?: string | null } =
					await apiFetch(this, "/admin/api/audit/export", {
						method: "POST",
						body: JSON.stringify({
							...this.filters,
							...(cursor ? { cursor } : {}),
							format,
						}),
					});
				const batch = Array.isArray(j.rows) ? j.rows : [];
				collected.push(...batch);
				this.statusText = `Exporting… ${collected.length} rows`;
				cursor = j.next_cursor ?? null;
				if (!cursor || batch.length === 0) break;
				if (page === this.maxPages - 1 && cursor) capped = true;
			}
			const day = new Date().toISOString().slice(0, 10);
			if (format === "json") {
				const blob = new Blob([JSON.stringify(collected, null, 2)], {
					type: "application/json",
				});
				downloadBlob(blob, `garrul-audit-${day}.json`);
			} else {
				const header =
					"created_at,action,admin_id,admin_name,target_kind,target_id,reason,meta\r\n";
				const lines = collected.map((r) =>
					[
						r.created_at != null ? new Date(r.created_at).toISOString() : "",
						r.action ?? "",
						r.admin_id ?? "",
						r.admin_name ?? "",
						r.target_kind ?? "",
						r.target_id ?? "",
						r.reason ?? "",
						r.meta ?? "",
					]
						.map(csvEscapeCell)
						.join(","),
				);
				const blob = new Blob([header + lines.join("\r\n") + (lines.length ? "\r\n" : "")], {
					type: "text/csv;charset=utf-8",
				});
				downloadBlob(blob, `garrul-audit-${day}.csv`);
			}
			const capNote = capped
				? " (capped at 2,500 — narrow filters for more)"
				: "";
			this.statusText = `Exported ${collected.length} row(s)${capNote}`;
			dispatchToast(this, `Exported ${collected.length} audit row(s)${capNote}`);
		} catch (e) {
			const msg = errMessage(e, "Export failed");
			this.statusText =
				collected.length > 0
					? `Export interrupted after ${collected.length} rows: ${msg}`
					: "";
			dispatchToast(this, this.statusText || msg, "bad");
		} finally {
			this.busy = false;
		}
	},
});

// ── Users ───────────────────────────────────────────────────────────────────

export const userRow = () => ({
	$root: null as unknown as HTMLElement,
	$dispatch: (_e: string, _d?: unknown) => {},
	id: "",
	warning: "Ban this user? Continue?",
	busy: false,
	banned: false,
	init() {
		const cfg = parseConfig<{
			id?: string;
			banned?: boolean;
			warning?: string;
		}>(this.$root);
		this.id = cfg.id ?? "";
		this.banned = Boolean(cfg.banned);
		if (cfg.warning) this.warning = cfg.warning;
	},
	get notBanned() {
		return !this.banned;
	},
	async ban() {
		if (this.busy || !this.id) return;
		if (!(await confirmDialog(this.warning))) return;
		if (this.busy) return;
		this.busy = true;
		try {
			await apiFetch(this, `/admin/api/users/${encodeURIComponent(this.id)}`, {
				method: "POST",
				body: JSON.stringify({ banned: true }),
			});
			this.banned = true;
			dispatchToast(this, "User banned");
		} catch (e) {
			dispatchToast(this, errMessage(e), "bad");
		} finally {
			this.busy = false;
		}
	},
	async unban() {
		if (this.busy || !this.id) return;
		this.busy = true;
		try {
			await apiFetch(this, `/admin/api/users/${encodeURIComponent(this.id)}`, {
				method: "POST",
				body: JSON.stringify({ banned: false }),
			});
			this.banned = false;
			dispatchToast(this, "User unbanned");
		} catch (e) {
			dispatchToast(this, errMessage(e), "bad");
		} finally {
			this.busy = false;
		}
	},
});

// ── Posts ───────────────────────────────────────────────────────────────────

type MigratePreview = {
	mode: "rename" | "merge";
	from_slug: string;
	to_slug: string;
	source_closed: boolean;
	target_closed: boolean;
	comments: number;
	unpinned_source: boolean;
	subscriptions: number;
	colliding_subscriptions: number;
	colliding_notifications: number;
	page_reactions: number;
	colliding_page_reactions: number;
	page_votes: number;
	colliding_page_votes: number;
	estimated_writes: number;
	max_writes: number;
	exceeds_write_budget: boolean;
};

export const postsPage = () => ({
	$root: null as unknown as HTMLElement,
	$refs: {} as Record<string, HTMLElement | undefined>,
	$dispatch: (_e: string, _d?: unknown) => {},
	allSlugs: [] as string[],
	maxBulk: 25,
	selected: [] as string[],
	bulkBusy: false,
	edit: { slug: "", title: "", url: "", published_at: "" },
	initialEdit: { title: "", url: "", published_at: "" },
	saving: false,
	editError: "",
	lastTrigger: null as HTMLElement | null,
	migrate: {
		from_slug: "",
		mode: "rename" as "rename" | "merge",
		to_slug: "",
		update_url: false,
		to_url: "",
		reason: "",
		confirmText: "",
	},
	migratePreview: null as MigratePreview | null,
	migrateBusy: false,
	migrateError: "",
	migrateReqSeq: 0,
	migrateTrigger: null as HTMLElement | null,
	init() {
		const cfg = parseConfig<{ allSlugs?: string[]; maxBulk?: number }>(
			this.$root,
		);
		this.allSlugs = Array.isArray(cfg.allSlugs) ? cfg.allSlugs : [];
		if (typeof cfg.maxBulk === "number" && cfg.maxBulk > 0) {
			this.maxBulk = cfg.maxBulk;
		}
	},
	get hasSelection() {
		return this.selected.length > 0;
	},
	get selectionLabel() {
		return `${this.selected.length} selected`;
	},
	get overLimit() {
		return this.selected.length > this.maxBulk;
	},
	get bulkDisabled() {
		return this.bulkBusy || this.selected.length === 0 || this.overLimit;
	},
	get allSelected() {
		return (
			this.allSlugs.length > 0 && this.selected.length === this.allSlugs.length
		);
	},
	toggleAll(e: Event) {
		const checked = Boolean((e.target as HTMLInputElement | null)?.checked);
		if (!checked) {
			this.selected = [];
			return;
		}
		if (this.allSlugs.length > this.maxBulk) {
			this.selected = this.allSlugs.slice(0, this.maxBulk);
			dispatchToast(this, `Selected first ${this.maxBulk} posts (batch limit)`);
		} else {
			this.selected = [...this.allSlugs];
		}
	},
	clearSelection() {
		this.selected = [];
	},
	bulkCloseSelected() {
		return this.bulkClose(true);
	},
	bulkOpenSelected() {
		return this.bulkClose(false);
	},
	async bulkClose(closed: boolean) {
		const slugs = [...this.selected];
		if (this.bulkBusy || slugs.length === 0 || slugs.length > this.maxBulk) {
			return;
		}
		const verb = closed ? "Close" : "Open";
		if (!(await confirmDialog(`${verb} ${slugs.length} post(s)?`))) return;
		if (this.bulkBusy) return;
		this.bulkBusy = true;
		try {
			const j = await apiFetch<{
				touched?: string[];
				already_in_state?: string[];
				closed?: boolean;
			}>(
				this,
				"/admin/api/posts/bulk-close",
				{
					method: "POST",
					body: JSON.stringify({ slugs, closed }),
				},
			);
			const touched = Array.isArray(j.touched) ? j.touched : [];
			const alreadyInState = Array.isArray(j.already_in_state)
				? j.already_in_state
				: [];
			this.$dispatch("posts-closed-updated", {
				slugs: [...touched, ...alreadyInState],
				closed,
			});
			this.selected = [];
			dispatchToast(
				this,
				touched.length === 0
					? "No posts changed"
					: `${verb === "Close" ? "Closed" : "Opened"} ${touched.length} post(s)`,
			);
		} catch (e) {
			dispatchToast(this, errMessage(e, "Bulk update failed"), "bad");
		} finally {
			this.bulkBusy = false;
		}
	},
	openEditFromEl(e: Event) {
		const btn = e.currentTarget as HTMLElement | null;
		const ds = btn?.dataset ?? {};
		this.openEdit(
			ds.slug ?? "",
			ds.title ?? "",
			ds.url ?? "",
			ds.publishedAt ?? "",
		);
	},
	openEdit(slug: string, title: string, url: string, published_at: string) {
		this.lastTrigger = document.activeElement as HTMLElement | null;
		this.edit = { slug, title, url, published_at };
		this.initialEdit = { title, url, published_at };
		this.editError = "";
		const dlg = this.$refs.editDialog as HTMLDialogElement | undefined;
		if (dlg && !dlg.open && typeof dlg.showModal === "function") dlg.showModal();
	},
	closeEdit() {
		if (this.saving) return;
		const dlg = this.$refs.editDialog as HTMLDialogElement | undefined;
		if (dlg && dlg.open && typeof dlg.close === "function") dlg.close();
		const prev = this.lastTrigger;
		this.lastTrigger = null;
		if (prev && prev.isConnected && typeof prev.focus === "function") {
			prev.focus();
		}
	},
	onBackdropClick(e: MouseEvent) {
		if (e.target === this.$refs.editDialog) this.closeEdit();
	},
	clearPublished() {
		this.edit.published_at = "";
	},
	get notSaving() {
		return !this.saving;
	},
	get hasPublished() {
		return Boolean(this.edit.published_at);
	},
	get hasError() {
		return Boolean(this.editError);
	},
	async saveEdit() {
		if (this.saving) return;
		const body: Record<string, string | null> = { slug: this.edit.slug };
		if (this.edit.title !== this.initialEdit.title) body.title = this.edit.title;
		if (this.edit.url !== this.initialEdit.url) body.url = this.edit.url;
		if (this.edit.published_at !== this.initialEdit.published_at) {
			body.published_at = this.edit.published_at || null;
		}
		if (Object.keys(body).length === 1) {
			this.closeEdit();
			return;
		}
		this.saving = true;
		this.editError = "";
		try {
			await apiFetch(this, "/admin/api/posts", {
				method: "PATCH",
				body: JSON.stringify(body),
			});
			dispatchToast(this, "Post updated");
			this.closeEdit();
			setTimeout(() => location.reload(), 300);
		} catch (e) {
			const msg =
				e instanceof Error && e.message === "url_origin_not_allowed"
					? "URL origin must be in ALLOWED_ORIGINS"
					: errMessage(e, "Save failed");
			this.editError = msg;
		} finally {
			this.saving = false;
		}
	},
	openMigrateFromEl(e: Event) {
		const btn = e.currentTarget as HTMLElement | null;
		const ds = btn?.dataset ?? {};
		this.openMigrate(ds.slug ?? "", ds.url ?? "");
	},
	openMigrate(slug: string, url: string) {
		this.migrateReqSeq++;
		this.migrateTrigger = document.activeElement as HTMLElement | null;
		this.migrate = {
			from_slug: slug,
			mode: "rename",
			to_slug: "",
			update_url: false,
			to_url: url,
			reason: "",
			confirmText: "",
		};
		this.migratePreview = null;
		this.migrateError = "";
		this.migrateBusy = false;
		const dlg = this.$refs.migrateDialog as HTMLDialogElement | undefined;
		if (dlg && !dlg.open && typeof dlg.showModal === "function") dlg.showModal();
	},
	closeMigrate(force?: unknown) {
		const forced = force === true;
		if (this.migrateBusy && !forced) return;
		this.migrateReqSeq++;
		const dlg = this.$refs.migrateDialog as HTMLDialogElement | undefined;
		if (dlg && dlg.open && typeof dlg.close === "function") dlg.close();
		const prev = this.migrateTrigger;
		this.migrateTrigger = null;
		if (prev && prev.isConnected && typeof prev.focus === "function") {
			prev.focus();
		}
	},
	onMigrateBackdropClick(e: MouseEvent) {
		if (e.target === this.$refs.migrateDialog) this.closeMigrate();
	},
	clearMigratePreview() {
		this.migrateReqSeq++;
		this.migratePreview = null;
		this.migrate.confirmText = "";
		this.migrateError = "";
	},
	get isMigrateRename() {
		return this.migrate.mode === "rename";
	},
	get showMigrateUrlInput() {
		return this.migrate.mode === "rename" && this.migrate.update_url;
	},
	get hasMigratePreview() {
		return this.migratePreview !== null;
	},
	get migrateClosedMismatch() {
		const p = this.migratePreview;
		return Boolean(p && p.mode === "merge" && p.source_closed !== p.target_closed);
	},
	get migrateUnpinsSource() {
		return Boolean(this.migratePreview?.unpinned_source);
	},
	get migrateHasSubCollisions() {
		return (this.migratePreview?.colliding_subscriptions ?? 0) > 0;
	},
	get migrateOverBudget() {
		return Boolean(this.migratePreview?.exceeds_write_budget);
	},
	get canConfirmMigrate() {
		return this.migratePreview !== null && !this.migratePreview.exceeds_write_budget;
	},
	get migratePreviewDisabled() {
		const dst = this.migrate.to_slug.trim();
		return this.migrateBusy || !dst || dst === this.migrate.from_slug;
	},
	get migrateExecuteDisabled() {
		const p = this.migratePreview;
		if (this.migrateBusy || !p) return true;
		if (p.exceeds_write_budget) return true;
		if (
			p.mode !== this.migrate.mode ||
			p.from_slug !== this.migrate.from_slug ||
			p.to_slug !== this.migrate.to_slug.trim()
		) {
			return true;
		}
		return this.migrate.confirmText.trim() !== p.to_slug;
	},
	get migrateExecuteLabel() {
		return this.migrate.mode === "rename" ? "Rename post" : "Merge posts";
	},
	get hasMigrateError() {
		return this.migrateError !== "";
	},
	get migrateCommentsText() {
		const n = this.migratePreview?.comments ?? 0;
		return `Comments to move: ${n}`;
	},
	get migrateSubsText() {
		const p = this.migratePreview;
		if (!p) return "";
		return `Subscriptions: ${p.subscriptions} (${p.colliding_subscriptions} colliding, ${p.colliding_notifications} notifications repointed)`;
	},
	get migrateEngagementText() {
		const p = this.migratePreview;
		if (!p) return "";
		return `Page reactions: ${p.page_reactions} (${p.colliding_page_reactions} dupes) · Page votes: ${p.page_votes} (${p.colliding_page_votes} dupes)`;
	},
	get migrateWriteBudgetText() {
		const p = this.migratePreview;
		if (!p) return "";
		return `Estimated D1 writes: ${p.estimated_writes.toLocaleString()} / ${p.max_writes.toLocaleString()}`;
	},
	migratePayload(
		dryRun: boolean,
		preview?: MigratePreview | null,
	): Record<string, unknown> {
		const mode = preview ? preview.mode : this.migrate.mode;
		const payload: Record<string, unknown> = {
			mode,
			from_slug: preview ? preview.from_slug : this.migrate.from_slug,
			to_slug: preview ? preview.to_slug : this.migrate.to_slug.trim(),
			dry_run: dryRun,
		};
		const reason = this.migrate.reason.trim();
		if (reason) payload.reason = reason;
		if (mode === "rename" && this.migrate.update_url) {
			payload.to_url = this.migrate.to_url.trim();
		}
		return payload;
	},
	migrateErrText(err: unknown): string {
		const code = err instanceof Error ? err.message : "";
		if (code === "target_exists") {
			return "Destination slug already exists. Switch mode to Merge or pick a new slug.";
		}
		if (code === "target_not_found") {
			return "Destination post not found. Switch mode to Rename or check the slug.";
		}
		if (code === "url_origin_not_allowed") {
			return "URL origin must be in ALLOWED_ORIGINS.";
		}
		if (code === "write_budget_exceeded") {
			return "Estimated D1 writes exceed the safety cap for a single merge.";
		}
		if (code === "same_slug") {
			return "Destination slug must differ from source slug.";
		}
		if (code === "rate_limited") {
			return "Too many merge operations. Wait a moment and retry.";
		}
		return errMessage(err, "Operation failed");
	},
	async previewMigrate() {
		if (this.migratePreviewDisabled) return;
		const seq = ++this.migrateReqSeq;
		this.migrateBusy = true;
		this.migrateError = "";
		this.migratePreview = null;
		this.migrate.confirmText = "";
		try {
			const j = await apiFetch<{
				impact: MigratePreview;
			}>(this, "/admin/api/posts/merge", {
				method: "POST",
				body: JSON.stringify(this.migratePayload(true)),
			});
			if (seq !== this.migrateReqSeq) return;
			this.migratePreview = j.impact;
		} catch (e) {
			if (seq !== this.migrateReqSeq) return;
			this.migrateError = this.migrateErrText(e);
		} finally {
			if (seq === this.migrateReqSeq) this.migrateBusy = false;
		}
	},
	async executeMigrate() {
		if (this.migrateExecuteDisabled || !this.migratePreview) return;
		const target = this.migratePreview;
		this.migrateBusy = true;
		this.migrateError = "";
		try {
			await apiFetch(this, "/admin/api/posts/merge", {
				method: "POST",
				body: JSON.stringify(this.migratePayload(false, target)),
			});
			dispatchToast(
				this,
				target.mode === "rename" ? "Post renamed" : "Posts merged",
			);
			this.closeMigrate(true);
			setTimeout(() => location.reload(), 600);
		} catch (e) {
			this.migrateError = this.migrateErrText(e);
			this.migrateBusy = false;
		}
	},
});

export const postRow = () => ({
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
	get toggleText() {
		return this.closed ? "Open" : "Close";
	},
	onBulkClosed(e: CustomEvent) {
		const d = (e.detail ?? {}) as { slugs?: string[]; closed?: boolean };
		if (Array.isArray(d.slugs) && d.slugs.includes(this.slug) && typeof d.closed === "boolean") {
			this.closed = d.closed;
		}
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
				this.closed ? "Comments closed" : "Comments reopened",
			);
		} catch (e) {
			dispatchToast(this, errMessage(e), "bad");
		} finally {
			this.busy = false;
		}
	},
});

// ── Subscriptions ───────────────────────────────────────────────────────────

export const subscriptionRow = () => ({
	$root: null as unknown as HTMLElement,
	$dispatch: (_e: string, _d?: unknown) => {},
	id: "",
	status: "pending" as "pending" | "confirmed" | "unsubscribed",
	busy: false,
	init() {
		const cfg = parseConfig<{ id?: string; status?: string }>(this.$root);
		this.id = cfg.id ?? this.$root.dataset.id ?? "";
		if (
			cfg.status === "pending" ||
			cfg.status === "confirmed" ||
			cfg.status === "unsubscribed"
		) {
			this.status = cfg.status;
		}
	},
	get pillClass() {
		if (this.status === "unsubscribed") return "banned";
		if (this.status === "confirmed") return "approved";
		return "pending";
	},
	get canUnsubscribe() {
		return this.status !== "unsubscribed";
	},
	get canResend() {
		return this.status === "pending";
	},
	async run(action: "unsubscribe" | "resend") {
		if (this.busy || !this.id) return;
		if (
			action === "unsubscribe" &&
			!(await confirmDialog("Unsubscribe this email from this post?"))
		) {
			return;
		}
		if (this.busy) return;
		this.busy = true;
		try {
			await apiFetch(
				this,
				`/admin/api/subscriptions/${encodeURIComponent(this.id)}`,
				{ method: "POST", body: JSON.stringify({ action }) },
			);
			if (action === "unsubscribe") {
				this.status = "unsubscribed";
				dispatchToast(this, "Unsubscribed");
			} else {
				dispatchToast(this, "Confirmation resent");
			}
		} catch (e) {
			dispatchToast(this, errMessage(e), "bad");
		} finally {
			this.busy = false;
		}
	},
	unsubscribe() {
		return this.run("unsubscribe");
	},
	resend() {
		return this.run("resend");
	},
});

export const subscriptionsPrune = () => ({
	$root: null as unknown as HTMLElement,
	$dispatch: (_e: string, _d?: unknown) => {},
	busy: false,
	async prune() {
		if (
			this.busy ||
			!(await confirmDialog(
				"Delete up to 500 unconfirmed subscriptions older than 7 days?",
			))
		) {
			return;
		}
		if (this.busy) return;
		this.busy = true;
		try {
			const j = await apiFetch<{ deleted?: number; has_more?: boolean }>(
				this,
				"/admin/api/subscriptions/prune-unconfirmed",
				{ method: "POST", body: "{}" },
			);
			const deleted = typeof j.deleted === "number" ? j.deleted : 0;
			if (deleted === 0) {
				dispatchToast(this, "No stale pending subscriptions to prune");
				this.busy = false;
				return;
			}
			dispatchToast(
				this,
				j.has_more
					? `Pruned ${deleted} stale pending subscription(s) — more remain`
					: `Pruned ${deleted} stale pending subscription(s)`,
			);
			setTimeout(() => location.reload(), 400);
		} catch (e) {
			dispatchToast(this, errMessage(e, "Prune failed"), "bad");
			this.busy = false;
		}
	},
});

// ── Saved Replies ───────────────────────────────────────────────────────────

export const savedReplyForm = () => ({
	$root: null as unknown as HTMLElement,
	$refs: {} as Record<string, HTMLElement | undefined>,
	$dispatch: (_e: string, _d?: unknown) => {},
	action: "/admin/api/saved-replies",
	method: "POST",
	replyId: "",
	busy: false,
	previewing: false,
	init() {
		const cfg = parseConfig<{
			action?: string;
			method?: string;
			id?: string;
		}>(this.$root);
		this.action = cfg.action ?? "/admin/api/saved-replies";
		this.method = cfg.method ?? "POST";
		this.replyId = cfg.id ?? "";
	},
	get previewLabel() {
		return this.previewing ? "Hide preview" : "Preview";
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
		const field = this.$refs.bodyField as HTMLTextAreaElement | undefined;
		const md = field?.value ?? "";
		if (!md.trim()) return;
		this.busy = true;
		try {
			const j = await apiFetch<{ html?: string }>(this, "/admin/api/preview", {
				method: "POST",
				body: JSON.stringify({ body_md: md }),
			});
			const host = this.$refs.preview?.firstElementChild;
			if (host) host.innerHTML = j.html ?? "";
			this.previewing = true;
		} catch (err) {
			dispatchToast(this, errMessage(err, "Preview failed"), "bad");
		} finally {
			this.busy = false;
		}
	},
	async submit(e: Event) {
		if (this.busy) return;
		const form = e.target as HTMLFormElement | null;
		if (!form) return;
		this.busy = true;
		try {
			const fd = new FormData(form);
			await apiFetch(this, this.action, {
				method: this.method,
				body: JSON.stringify({
					title: String(fd.get("title") ?? ""),
					body_md: String(fd.get("body_md") ?? ""),
					scope: String(fd.get("scope") ?? "private"),
				}),
			});
			dispatchToast(this, "Saved");
			setTimeout(() => {
				location.href = "/admin/saved-replies";
			}, 300);
		} catch (err) {
			dispatchToast(this, errMessage(err, "Save failed"), "bad");
			this.busy = false;
		}
	},
	async del() {
		if (this.busy || !this.replyId) return;
		if (!(await confirmDialog("Delete this saved reply?"))) return;
		if (this.busy) return;
		this.busy = true;
		try {
			await apiFetch(
				this,
				`/admin/api/saved-replies/${encodeURIComponent(this.replyId)}`,
				{ method: "DELETE", body: "{}" },
			);
			dispatchToast(this, "Deleted");
			setTimeout(() => {
				location.href = "/admin/saved-replies";
			}, 300);
		} catch (err) {
			dispatchToast(this, errMessage(err, "Delete failed"), "bad");
			this.busy = false;
		}
	},
});

// ── Webhooks ────────────────────────────────────────────────────────────────

const WEBHOOK_EVENTS = [
	"comment.posted",
	"comment.edited",
	"comment.deleted",
	"comment.approved",
	"comment.spam",
	"comment.reported",
] as const;

export const webhookRow = () => ({
	$root: null as unknown as HTMLElement,
	$dispatch: (_e: string, _d?: unknown) => {},
	id: "",
	busy: false,
	enabled: true,
	init() {
		const cfg = parseConfig<{ id?: string; enabled?: boolean }>(this.$root);
		this.id = cfg.id ?? "";
		this.enabled = Boolean(cfg.enabled);
	},
	get disabled() {
		return !this.enabled;
	},
	get statusClass() {
		return this.enabled ? "approved" : "spam";
	},
	get statusText() {
		return this.enabled ? "enabled" : "disabled";
	},
	get toggleText() {
		return this.enabled ? "Disable" : "Enable";
	},
	async toggle() {
		if (this.busy || !this.id) return;
		const next = !this.enabled;
		this.busy = true;
		try {
			const j = await apiFetch<{ enabled?: boolean }>(
				this,
				`/admin/api/webhooks/${encodeURIComponent(this.id)}`,
				{ method: "PATCH", body: JSON.stringify({ enabled: next }) },
			);
			this.enabled = Boolean(j.enabled);
			dispatchToast(this, next ? "Endpoint enabled" : "Endpoint disabled");
		} catch (e) {
			dispatchToast(this, errMessage(e, "Toggle failed"), "bad");
		} finally {
			this.busy = false;
		}
	},
	async test() {
		if (this.busy || !this.id) return;
		this.busy = true;
		try {
			const j = await apiFetch<{
				ok?: boolean;
				status?: number;
				error?: string;
			}>(this, `/admin/api/webhooks/${encodeURIComponent(this.id)}/test`, {
				method: "POST",
				body: "{}",
			});
			if (j.ok) {
				dispatchToast(this, `Test delivered (HTTP ${j.status ?? 200})`);
			} else {
				const detail =
					j.error || (j.status ? `HTTP ${j.status}` : "delivery failed");
				dispatchToast(this, `Test failed: ${detail}`, "bad");
			}
		} catch (e) {
			dispatchToast(this, errMessage(e, "Test failed"), "bad");
		} finally {
			this.busy = false;
		}
	},
	async remove() {
		if (
			this.busy ||
			!this.id ||
			!(await confirmDialog(
				"Delete this webhook endpoint? Pending retries will be cancelled.",
			))
		) {
			return;
		}
		if (this.busy) return;
		this.busy = true;
		try {
			await apiFetch(
				this,
				`/admin/api/webhooks/${encodeURIComponent(this.id)}`,
				{ method: "DELETE", body: "{}" },
			);
			dispatchToast(this, "Endpoint deleted");
			setTimeout(() => location.reload(), 300);
		} catch (e) {
			dispatchToast(this, errMessage(e, "Delete failed"), "bad");
		} finally {
			this.busy = false;
		}
	},
});

export const webhookDeliveryRow = () => ({
	$root: null as unknown as HTMLElement,
	$dispatch: (_e: string, _d?: unknown) => {},
	id: "",
	status: "giveup",
	busy: false,
	init() {
		const cfg = parseConfig<{ id?: string; status?: string }>(this.$root);
		this.id = cfg.id ?? "";
		this.status = cfg.status ?? "giveup";
	},
	get isGiveup() {
		return this.status === "giveup";
	},
	get statusClass() {
		if (this.status === "delivered") return "approved";
		if (this.status === "giveup") return "spam";
		return "pending";
	},
	async retry() {
		if (this.busy || !this.id || this.status !== "giveup") return;
		this.busy = true;
		try {
			await apiFetch(
				this,
				`/admin/api/webhooks/deliveries/${encodeURIComponent(this.id)}/retry`,
				{ method: "POST", body: "{}" },
			);
			this.status = "pending";
			dispatchToast(this, "Queued for next cron run");
		} catch (e) {
			dispatchToast(this, errMessage(e, "Retry failed"), "bad");
		} finally {
			this.busy = false;
		}
	},
});

export const webhookForm = () => ({
	$root: null as unknown as HTMLElement,
	$dispatch: (_e: string, _d?: unknown) => {},
	action: "/admin/api/webhooks",
	method: "POST",
	adapter: "generic",
	busy: false,
	rotate: false,
	clearSecret: false,
	showSecret: false,
	secretInput: "",
	error: "",
	init() {
		const cfg = parseConfig<{
			action?: string;
			method?: string;
			adapter?: string;
			error?: string | null;
		}>(this.$root);
		this.action = cfg.action ?? "/admin/api/webhooks";
		this.method = cfg.method ?? "POST";
		this.adapter = cfg.adapter ?? "generic";
		this.error = cfg.error ?? "";
	},
	get urlLabel() {
		if (this.adapter === "telegram") return "Telegram chat ID";
		if (this.adapter === "discord_bot") return "Discord channel ID";
		return "Endpoint URL";
	},
	get urlPlaceholder() {
		if (this.adapter === "telegram") return "-1001234567890 or @yourchannel";
		if (this.adapter === "discord_bot") return "123456789012345678";
		if (this.adapter === "slack") return "https://hooks.slack.com/services/...";
		if (this.adapter === "discord") return "https://discord.com/api/webhooks/...";
		return "https://example.com/webhooks/garrul";
	},
	get notBusy() {
		return !this.busy;
	},
	get notRotate() {
		return !this.rotate;
	},
	get hasError() {
		return Boolean(this.error);
	},
	get hasSecretInput() {
		return Boolean(this.secretInput);
	},
	get rotateLabel() {
		return this.rotate ? "cancel rotation" : "rotate…";
	},
	get secretFieldType() {
		return this.showSecret ? "text" : "password";
	},
	get showSecretLabel() {
		return this.showSecret ? "Hide" : "Show";
	},
	toggleRotate() {
		this.rotate = !this.rotate;
		if (this.rotate) {
			this.clearSecret = false;
		} else {
			this.secretInput = "";
			this.showSecret = false;
		}
	},
	onClearSecretChange() {
		if (this.clearSecret) {
			this.rotate = false;
			this.secretInput = "";
			this.showSecret = false;
		}
	},
	toggleShowSecret() {
		this.showSecret = !this.showSecret;
	},
	genSecret() {
		const bytes = new Uint8Array(24);
		crypto.getRandomValues(bytes);
		const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
			"",
		);
		this.secretInput = `whsec_${hex}`;
		this.showSecret = true;
		this.clearSecret = false;
	},
	copySecret() {
		if (!this.secretInput) return;
		void copyText(this, this.secretInput, "Secret copied");
	},
	async submit(e: Event) {
		e.preventDefault();
		if (this.busy) return;
		const formEl = e.target as HTMLFormElement | null;
		if (!formEl) return;
		this.busy = true;
		this.error = "";
		const form = new FormData(formEl);
		const events = WEBHOOK_EVENTS.filter((ev) => form.get(`event_${ev}`));
		const body: Record<string, unknown> = {
			url: form.get("url"),
			events: events.length === WEBHOOK_EVENTS.length ? null : events,
			adapter: form.get("adapter"),
			enabled: form.get("enabled") === "on",
		};
		const typed = form.get("secret");
		if (this.clearSecret || form.get("clear_secret")) body.secret = null;
		else if (typed) body.secret = typed;
		try {
			await apiFetch(this, this.action, {
				method: this.method,
				body: JSON.stringify(body),
			});
			dispatchToast(this, "Endpoint saved");
			setTimeout(() => {
				location.href = "/admin/webhooks";
			}, 300);
		} catch (err) {
			this.error = errMessage(err, "Save failed");
		} finally {
			this.busy = false;
		}
	},
});

// ── Telegram & Discord ──────────────────────────────────────────────────────

export const telegramLinked = () => ({
	$root: null as unknown as HTMLElement,
	$dispatch: (_e: string, _d?: unknown) => {},
	busy: false,
	digest: false,
	init() {
		const cfg = parseConfig<{ digest?: boolean }>(this.$root);
		this.digest = Boolean(cfg.digest);
	},
	async toggleDigest() {
		if (this.busy) return;
		this.busy = true;
		const next = !this.digest;
		try {
			await apiFetch(this, "/admin/api/telegram/digest", {
				method: "POST",
				body: JSON.stringify({ digest: next }),
			});
			this.digest = next;
			dispatchToast(this, next ? "Daily digest on" : "Daily digest off");
		} catch (e) {
			dispatchToast(this, errMessage(e), "bad");
		} finally {
			this.busy = false;
		}
	},
	async unlink() {
		if (this.busy) return;
		if (
			!(await confirmDialog(
				"Unlink this Telegram account? You will stop receiving operator messages and can no longer moderate from Telegram.",
			))
		) {
			return;
		}
		if (this.busy) return;
		this.busy = true;
		try {
			await apiFetch(this, "/admin/api/telegram/link", {
				method: "DELETE",
				body: "{}",
			});
			dispatchToast(this, "Telegram account unlinked");
			setTimeout(() => location.reload(), 300);
		} catch (e) {
			dispatchToast(this, errMessage(e), "bad");
		} finally {
			this.busy = false;
		}
	},
});

export const telegramLink = () => ({
	$root: null as unknown as HTMLElement,
	$dispatch: (_e: string, _d?: unknown) => {},
	botUsername: "",
	busy: false,
	code: "",
	deepLink: "",
	init() {
		const cfg = parseConfig<{ botUsername?: string }>(this.$root);
		this.botUsername = cfg.botUsername ?? "";
	},
	get notBusy() {
		return !this.busy;
	},
	get hasCode() {
		return Boolean(this.code);
	},
	get hasDeepLink() {
		return Boolean(this.deepLink);
	},
	async copyCode() {
		if (!this.code) return;
		await copyText(this, this.code, "Link code copied");
	},
	async generate() {
		if (this.busy) return;
		this.busy = true;
		this.code = "";
		this.deepLink = "";
		try {
			const j = await apiFetch<{ code?: string }>(
				this,
				"/admin/api/telegram/link",
				{ method: "POST", body: "{}" },
			);
			const code = j.code ?? "";
			this.code = code;
			this.deepLink =
				this.botUsername && code
					? `https://t.me/${encodeURIComponent(this.botUsername)}?start=${encodeURIComponent(code)}`
					: "";
		} catch (e) {
			dispatchToast(this, errMessage(e), "bad");
		} finally {
			this.busy = false;
		}
	},
});

export const discordSettings = () => ({
	$root: null as unknown as HTMLElement,
	$dispatch: (_e: string, _d?: unknown) => {},
	busy: false,
	f: {
		guild_id: "",
		mod_role_id: "",
		admin_role_id: "",
		digest_channel_id: "",
	},
	init() {
		const cfg = parseConfig<{
			f?: {
				guild_id?: string;
				mod_role_id?: string;
				admin_role_id?: string;
				digest_channel_id?: string;
			};
		}>(this.$root);
		if (cfg.f) {
			this.f = {
				guild_id: cfg.f.guild_id ?? "",
				mod_role_id: cfg.f.mod_role_id ?? "",
				admin_role_id: cfg.f.admin_role_id ?? "",
				digest_channel_id: cfg.f.digest_channel_id ?? "",
			};
		}
	},
	async save() {
		if (this.busy) return;
		this.busy = true;
		try {
			await apiFetch(this, "/admin/api/discord/settings", {
				method: "POST",
				body: JSON.stringify(this.f),
			});
			dispatchToast(this, "Discord settings saved");
		} catch (e) {
			dispatchToast(this, errMessage(e), "bad");
		} finally {
			this.busy = false;
		}
	},
	async register() {
		if (this.busy) return;
		this.busy = true;
		try {
			await apiFetch(this, "/admin/api/discord/commands", {
				method: "POST",
				body: "{}",
			});
			dispatchToast(this, "Slash commands registered");
		} catch (e) {
			dispatchToast(this, errMessage(e), "bad");
		} finally {
			this.busy = false;
		}
	},
});

export const discordLinked = () => ({
	$dispatch: (_e: string, _d?: unknown) => {},
	busy: false,
	async unlink() {
		if (this.busy) return;
		if (
			!(await confirmDialog(
				"Unlink this Discord account? You can no longer moderate from Discord.",
			))
		) {
			return;
		}
		if (this.busy) return;
		this.busy = true;
		try {
			await apiFetch(this, "/admin/api/discord/link", {
				method: "DELETE",
				body: "{}",
			});
			dispatchToast(this, "Discord account unlinked");
			setTimeout(() => location.reload(), 300);
		} catch (e) {
			dispatchToast(this, errMessage(e), "bad");
		} finally {
			this.busy = false;
		}
	},
});

export const discordLink = () => ({
	$dispatch: (_e: string, _d?: unknown) => {},
	busy: false,
	code: "",
	get notBusy() {
		return !this.busy;
	},
	get hasCode() {
		return Boolean(this.code);
	},
	async copyCode() {
		if (!this.code) return;
		await copyText(this, this.code, "Link code copied");
	},
	async generate() {
		if (this.busy) return;
		this.busy = true;
		this.code = "";
		try {
			const j = await apiFetch<{ code?: string }>(
				this,
				"/admin/api/discord/link",
				{ method: "POST", body: "{}" },
			);
			this.code = j.code ?? "";
		} catch (e) {
			dispatchToast(this, errMessage(e), "bad");
		} finally {
			this.busy = false;
		}
	},
});

// ── Operator ────────────────────────────────────────────────────────────────

export const operatorRerender = () => ({
	$root: null as unknown as HTMLElement,
	$dispatch: (_e: string, _d?: unknown) => {},
	busy: false,
	processed: 0,
	remaining: 0,
	cursor: null as { created_at: number; id: string } | null,
	error: "",
	init() {
		const cfg = parseConfig<{ remaining?: number }>(this.$root);
		this.remaining = Number(cfg.remaining ?? 0);
	},
	get showIdle() {
		return !this.busy && this.remaining > 0;
	},
	get showDone() {
		return !this.busy && this.remaining === 0;
	},
	get hasError() {
		return Boolean(this.error);
	},
	async step() {
		if (this.busy) return;
		this.busy = true;
		this.error = "";
		const body = this.cursor
			? JSON.stringify({ cursor: this.cursor, batch: 50 })
			: JSON.stringify({ batch: 50 });
		try {
			const j = await apiFetch<{
				processed: number;
				next_cursor: { created_at: number; id: string } | null;
			}>(this, "/admin/api/ops/rerender", { method: "POST", body });
			this.processed += j.processed;
			this.remaining = Math.max(0, this.remaining - j.processed);
			this.cursor = j.next_cursor;
			this.busy = false;
			if (j.next_cursor) {
				await this.step();
			}
		} catch (e) {
			this.error = errMessage(e);
			this.busy = false;
		}
	},
});

export const operatorIpRetention = () => ({
	$root: null as unknown as HTMLElement,
	$dispatch: (_e: string, _d?: unknown) => {},
	retentionDays: 0,
	busy: false,
	comments: 0,
	reports: 0,
	done: false,
	error: "",
	init() {
		const cfg = parseConfig<{ retentionDays?: number }>(this.$root);
		this.retentionDays = Number(cfg.retentionDays ?? 0);
	},
	get showIdle() {
		return !this.busy && !this.done;
	},
	get showDone() {
		return !this.busy && this.done;
	},
	get hasCounts() {
		return this.comments > 0 || this.reports > 0;
	},
	get hasError() {
		return Boolean(this.error);
	},
	start() {
		return this.step(true);
	},
	async step(first: boolean) {
		if (this.busy) return;
		if (
			first &&
			!(await confirmDialog(
				`Clear stored IP hashes older than ${this.retentionDays} days? This cannot be undone.`,
			))
		) {
			return;
		}
		if (this.busy) return;
		this.busy = true;
		this.error = "";
		try {
			const j = await apiFetch<{
				comments: number;
				reports: number;
				more: boolean;
			}>(this, "/admin/api/ops/ip-retention", { method: "POST", body: "{}" });
			this.comments += j.comments;
			this.reports += j.reports;
			this.busy = false;
			if (j.more) {
				await this.step(false);
				return;
			}
			this.done = true;
		} catch (e) {
			this.error = errMessage(e);
			this.busy = false;
		}
	},
});

export const operatorAuditRetention = () => ({
	$root: null as unknown as HTMLElement,
	$dispatch: (_e: string, _d?: unknown) => {},
	retentionDays: 0,
	busy: false,
	deleted: 0,
	done: false,
	error: "",
	init() {
		const cfg = parseConfig<{ retentionDays?: number }>(this.$root);
		this.retentionDays = Number(cfg.retentionDays ?? 0);
	},
	get showIdle() {
		return !this.busy && !this.done;
	},
	get showDone() {
		return !this.busy && this.done;
	},
	get hasDeleted() {
		return this.deleted > 0;
	},
	get hasError() {
		return Boolean(this.error);
	},
	start() {
		return this.step(true);
	},
	async step(first: boolean) {
		if (this.busy) return;
		if (
			first &&
			!(await confirmDialog(
				`Delete audit-log rows older than ${this.retentionDays} days? This cannot be undone.`,
			))
		) {
			return;
		}
		if (this.busy) return;
		this.busy = true;
		this.error = "";
		try {
			const j = await apiFetch<{ deleted: number; more: boolean }>(
				this,
				"/admin/api/ops/audit-retention",
				{ method: "POST", body: "{}" },
			);
			this.deleted += j.deleted;
			this.busy = false;
			if (j.more) {
				await this.step(false);
				return;
			}
			this.done = true;
		} catch (e) {
			this.error = errMessage(e);
			this.busy = false;
		}
	},
});

export const operatorExport = () => ({
	$dispatch: (_e: string, _d?: unknown) => {},
	busy: false,
	error: "",
	get hasError() {
		return Boolean(this.error);
	},
	downloadJson() {
		return this.download("json");
	},
	downloadCsv() {
		return this.download("csv");
	},
	async download(fmt: "json" | "csv") {
		if (this.busy) return;
		this.busy = true;
		this.error = "";
		try {
			const r = await fetch(
				`/admin/api/export?format=${encodeURIComponent(fmt)}`,
				{
					method: "POST",
					credentials: "same-origin",
					headers: { "content-type": "application/json" },
					body: "{}",
				},
			);
			if (r.status === 401) {
				this.$dispatch("session-expired");
				throw new Error("Session expired — sign in again");
			}
			if (!r.ok) {
				const j = (await r.json().catch(() => ({}))) as { error?: string };
				throw new Error(j.error || `Export failed: ${r.status}`);
			}
			const cd = r.headers.get("content-disposition") || "";
			const m = /filename="([^"]+)"/.exec(cd);
			const filename = m?.[1] ? m[1] : `garrul-export.${fmt}`;
			const blob = await r.blob();
			downloadBlob(blob, filename);
			dispatchToast(this, `Exported ${filename}`);
		} catch (e) {
			this.error = errMessage(e, "Export failed");
		} finally {
			this.busy = false;
		}
	},
});

export const operatorTestEmail = () => ({
	$dispatch: (_e: string, _d?: unknown) => {},
	busy: false,
	statusText: "",
	error: "",
	get notBusy() {
		return !this.busy;
	},
	get hasStatus() {
		return Boolean(this.statusText);
	},
	get hasError() {
		return Boolean(this.error);
	},
	async send() {
		if (this.busy) return;
		this.busy = true;
		this.statusText = "";
		this.error = "";
		try {
			const j = await apiFetch<{ provider?: string }>(
				this,
				"/admin/api/ops/test-email",
				{ method: "POST", body: "{}" },
			);
			const provider = j.provider ? ` via ${j.provider}` : "";
			this.statusText = `Test email sent${provider}.`;
			dispatchToast(this, this.statusText);
		} catch (e) {
			this.error = errMessage(e, "Test email failed");
			dispatchToast(this, this.error, "bad");
		} finally {
			this.busy = false;
		}
	},
});

export const operatorSeed = () => ({
	$dispatch: (_e: string, _d?: unknown) => {},
	busy: false,
	resultText: "",
	error: "",
	get notBusy() {
		return !this.busy;
	},
	get hasResult() {
		return Boolean(this.resultText);
	},
	get hasError() {
		return Boolean(this.error);
	},
	async run() {
		if (this.busy) return;
		this.busy = true;
		this.error = "";
		this.resultText = "";
		try {
			const j = await apiFetch<{
				skipped?: boolean;
				comments_inserted?: number;
				users_inserted?: number;
			}>(this, "/admin/api/ops/seed-demo", { method: "POST", body: "{}" });
			this.resultText = j.skipped
				? "Already seeded — nothing changed."
				: `Inserted ${j.comments_inserted ?? 0} comments, ${j.users_inserted ?? 0} users.`;
		} catch (e) {
			this.error = errMessage(e);
		} finally {
			this.busy = false;
		}
	},
});

type ImportSourceSpec = {
	contentType: string;
	accept: string;
	cli: string;
	domainFlag: boolean;
	siteFlag: boolean;
};

const IMPORT_SOURCES: Record<string, ImportSourceSpec> = {
	disqus: {
		contentType: "application/xml",
		accept: ".xml,.gz,application/xml,text/xml,application/gzip",
		cli: "npm run import-disqus -- ./export.xml --dry-run",
		domainFlag: false,
		siteFlag: false,
	},
	remark42: {
		contentType: "application/x-ndjson",
		accept: ".json,.jsonl,.gz,application/json,application/gzip",
		cli: "npm run import-remark42 -- ./userbackup.gz --dry-run",
		domainFlag: false,
		siteFlag: false,
	},
	comentario: {
		contentType: "application/json",
		accept: ".json,.gz,application/json,application/gzip",
		cli: "npm run import-comentario -- ./export.json --dry-run",
		domainFlag: true,
		siteFlag: false,
	},
	isso: {
		contentType: "application/json",
		accept: ".json,.gz,application/json,application/gzip",
		cli: "npm run import-isso -- ./isso-dump.json --dry-run",
		domainFlag: false,
		siteFlag: true,
	},
	cusdis: {
		contentType: "application/json",
		accept: ".json,.gz,application/json,application/gzip",
		cli: "npm run import-cusdis -- ./cusdis-dump.json --dry-run",
		domainFlag: true,
		siteFlag: true,
	},
};

export const operatorImport = () => ({
	$root: null as unknown as HTMLElement,
	$dispatch: (_e: string, _d?: unknown) => {},
	maxImportBytes: 50 * 1024 * 1024,
	maxImportMb: 50,
	busy: false,
	resultJson: "",
	error: "",
	selectedFile: null as File | null,
	selectedFileName: "",
	source: "disqus",
	dryRun: true,
	includeDeleted: false,
	includeSpam: false,
	domain: "",
	site: "",
	sources: IMPORT_SOURCES,
	init() {
		const cfg = parseConfig<{ maxImportBytes?: number; maxImportMb?: number }>(
			this.$root,
		);
		if (cfg.maxImportBytes) this.maxImportBytes = cfg.maxImportBytes;
		if (cfg.maxImportMb) this.maxImportMb = cfg.maxImportMb;
	},
	get spec(): ImportSourceSpec {
		return this.sources[this.source] ?? IMPORT_SOURCES.disqus!;
	},
	get endpoint() {
		return `/admin/api/ops/import-${this.source}`;
	},
	get contentType() {
		return this.spec.contentType;
	},
	get accept() {
		return this.spec.accept;
	},
	get cli() {
		return this.spec.cli;
	},
	get isDisqus() {
		return this.source === "disqus";
	},
	get isRemark42() {
		return this.source === "remark42";
	},
	get isComentario() {
		return this.source === "comentario";
	},
	get isIsso() {
		return this.source === "isso";
	},
	get isCusdis() {
		return this.source === "cusdis";
	},
	get showDomainFlag() {
		return this.spec.domainFlag;
	},
	get showDomainHelp() {
		return this.spec.domainFlag && this.source !== "cusdis";
	},
	get domainLabel() {
		return this.source === "cusdis" ? "Project (optional)" : "Domain (optional)";
	},
	get domainPlaceholder() {
		return this.source === "cusdis"
			? "project id UUID"
			: "domainId UUID, or a host for Commento v1";
	},
	get showSiteFlag() {
		return this.spec.siteFlag;
	},
	get runDisabled() {
		return this.busy || !this.selectedFile;
	},
	get hasSelectedFile() {
		return Boolean(this.selectedFileName);
	},
	get hasResult() {
		return Boolean(this.resultJson);
	},
	get hasError() {
		return Boolean(this.error);
	},
	// Deliberately does NOT auto-run on file selection: operators must click
	// "Run import", and live imports (dryRun off) require confirmation.
	onFileChange(e: Event) {
		const input = e.target as HTMLInputElement | null;
		const f = input?.files?.[0] ?? null;
		this.selectedFile = f;
		this.selectedFileName = f ? f.name : "";
		this.error = "";
		if (input) input.value = "";
	},
	async runSelected() {
		if (!this.selectedFile) return;
		await this.run(this.selectedFile);
	},
	async run(file: File | null) {
		if (!file || this.busy) return;
		if (file.size > this.maxImportBytes) {
			this.error = `file too large (max ${this.maxImportMb} MB)`;
			return;
		}
		if (
			!this.dryRun &&
			!(await confirmDialog(
				`Run a LIVE ${this.source} import from "${file.name}"? This writes directly to the database.`,
			))
		) {
			return;
		}
		if (this.busy) return;
		this.busy = true;
		this.error = "";
		this.resultJson = "";
		try {
			const body = await file.arrayBuffer();
			const headers: Record<string, string> = {
				"content-type": this.contentType,
				"x-dry-run": this.dryRun ? "1" : "0",
				"x-include-deleted": this.includeDeleted ? "1" : "0",
				"x-include-spam": this.includeSpam ? "1" : "0",
			};
			if (this.spec.domainFlag && this.domain.trim()) {
				headers["x-import-domain"] = this.domain.trim();
			}
			if (this.spec.siteFlag && this.site.trim()) {
				headers["x-import-site"] = this.site.trim();
			}
			const j = await apiFetch<Record<string, unknown>>(this, this.endpoint, {
				method: "POST",
				headers,
				body,
			});
			this.resultJson = JSON.stringify(j, null, 2);
		} catch (e) {
			this.error = errMessage(e, "import failed");
		} finally {
			this.busy = false;
		}
	},
});

// Unused import suppression check for apiFetchBlob (kept in http.ts for userExport).
void apiFetchBlob;
