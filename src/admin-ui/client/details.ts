/**
 * Comment-detail and user-detail Alpine components (`@alpinejs/csp`).
 *
 * Each page owns a single self-contained scope — zero detached cross-scope
 * callbacks (prevents `this === undefined` in strict mode).
 */
import {
	apiFetch,
	apiFetchBlob,
	confirmDialog,
	dispatchToast,
	downloadBlob,
	errMessage,
	parseConfig,
} from "./http";

const COMMENT_ACTION_TOASTS: Record<string, string> = {
	approve: "Approved",
	approve_and_dismiss: "Kept & reports dismissed",
	spam: "Marked as spam",
	delete: "Deleted",
	pin: "Pinned",
	unpin: "Unpinned",
	spam_thread: "Thread marked spam",
};

export const commentDetail = () => ({
	$root: null as unknown as HTMLElement,
	$dispatch: (_e: string, _d?: unknown) => {},
	id: "",
	authorId: "",
	banWarning: "Ban this author? Continue?",
	reason: "",
	busy: false,
	reportsBusy: false,
	banBusy: false,
	initialBodyMd: "",
	editedAt: null as number | null,
	canEdit: false,
	hasImages: false,
	redactOpen: false,
	redactBody: "",
	redactReason: "",
	detachRemovedImages: true,
	redactBusy: false,
	redactError: "",
	init() {
		const cfg = parseConfig<{
			id?: string;
			authorId?: string;
			banWarning?: string;
			bodyMd?: string;
			editedAt?: number | null;
			canEdit?: boolean;
			hasImages?: boolean;
		}>(this.$root);
		this.id = cfg.id ?? "";
		this.authorId = cfg.authorId ?? "";
		if (cfg.banWarning) this.banWarning = cfg.banWarning;
		this.initialBodyMd = typeof cfg.bodyMd === "string" ? cfg.bodyMd : "";
		this.redactBody = this.initialBodyMd;
		this.editedAt = typeof cfg.editedAt === "number" ? cfg.editedAt : null;
		this.canEdit = Boolean(cfg.canEdit);
		this.hasImages = Boolean(cfg.hasImages);
	},
	get hasRedactError() {
		return this.redactError !== "";
	},
	get redactSaveDisabled() {
		return this.redactBusy || !this.redactBody.trim();
	},
	toggleRedact() {
		if (!this.canEdit) return;
		this.redactOpen = !this.redactOpen;
		if (this.redactOpen) {
			this.redactError = "";
		}
	},
	cancelRedact() {
		this.redactOpen = false;
		this.redactBody = this.initialBodyMd;
		this.redactReason = "";
		this.redactError = "";
		this.detachRemovedImages = true;
	},
	insertRedactedMarker() {
		const marker = "[redacted by moderator]";
		const cur = this.redactBody.trimEnd();
		this.redactBody = cur ? `${cur}\n${marker}` : marker;
	},
	async saveRedact() {
		if (this.redactBusy || !this.id || !this.canEdit) return;
		if (!this.redactBody.trim()) {
			this.redactError = "Comment body cannot be empty.";
			return;
		}
		this.redactBusy = true;
		this.redactError = "";
		const trimmedReason = this.redactReason.trim();
		const payload: Record<string, unknown> = {
			body_md: this.redactBody,
			expected_edited_at: this.editedAt,
			detach_removed_images: this.detachRemovedImages,
		};
		if (trimmedReason) payload.reason = trimmedReason;
		try {
			await apiFetch(
				this,
				`/admin/api/comments/${encodeURIComponent(this.id)}/body`,
				{ method: "PATCH", body: JSON.stringify(payload) },
			);
			dispatchToast(this, "Comment updated");
			setTimeout(() => location.reload(), 600);
		} catch (e) {
			const code = e instanceof Error ? e.message : "";
			if (code === "edit_conflict") {
				this.redactError =
					"This comment was edited elsewhere. Reload the page to review the latest text before saving.";
			} else if (code === "comment_deleted") {
				this.redactError = "This comment was deleted and cannot be edited.";
			} else if (code === "cannot_edit_admin_comment") {
				this.redactError = "Moderators cannot edit administrator or staff comments.";
			} else if (code === "foreign_image_key") {
				this.redactError =
					"You cannot attach uploaded images from other comments. Remove new image URLs and try again.";
			} else {
				this.redactError = errMessage(e, "Failed to update comment");
			}
			dispatchToast(this, this.redactError, "bad");
			this.redactBusy = false;
		}
	},
	async act(action: string) {
		if (this.busy || !this.id || !action) return;
		if (
			action === "spam_thread" &&
			!(await confirmDialog("Mark this comment and every reply below it as spam?"))
		) {
			return;
		}
		if (action === "delete" && !(await confirmDialog("Delete this comment?"))) {
			return;
		}
		if (this.busy) return;
		this.busy = true;
		const trimmed = this.reason.trim();
		const payload = trimmed ? { action, reason: trimmed } : { action };
		try {
			await apiFetch(
				this,
				`/admin/api/comments/${encodeURIComponent(this.id)}`,
				{ method: "POST", body: JSON.stringify(payload) },
			);
			dispatchToast(this, COMMENT_ACTION_TOASTS[action] ?? `${action}d`);
			setTimeout(() => location.reload(), 600);
		} catch (e) {
			const msg =
				e instanceof Error && e.message === "too_many"
					? "Thread too large (over 100 comments). Use bulk spam."
					: errMessage(e);
			dispatchToast(this, msg, "bad");
		} finally {
			this.busy = false;
		}
	},
	actFromEl(e: Event) {
		const btn = e.currentTarget as HTMLElement | null;
		return this.act(btn?.dataset?.action ?? "");
	},
	async resolveReports() {
		if (this.reportsBusy || !this.id) return;
		this.reportsBusy = true;
		const trimmed = this.reason.trim();
		const payload = trimmed ? { reason: trimmed } : {};
		try {
			await apiFetch(
				this,
				`/admin/api/comments/${encodeURIComponent(this.id)}/reports/resolve`,
				{ method: "POST", body: JSON.stringify(payload) },
			);
			dispatchToast(this, "Reports dismissed");
			setTimeout(() => location.reload(), 600);
		} catch (e) {
			dispatchToast(this, errMessage(e), "bad");
		} finally {
			this.reportsBusy = false;
		}
	},
	async banAuthor() {
		if (this.banBusy || !this.authorId) return;
		const trimmed = this.reason.trim();
		const authorId = this.authorId;
		const commentId = this.id;
		if (!(await confirmDialog(this.banWarning))) return;
		if (this.banBusy) return;
		this.banBusy = true;
		try {
			await apiFetch(
				this,
				`/admin/api/users/${encodeURIComponent(authorId)}`,
				{
					method: "POST",
					body: JSON.stringify({
						banned: true,
						from_comment: commentId,
						...(trimmed ? { reason: trimmed } : {}),
					}),
				},
			);
			dispatchToast(this, "Author banned");
			setTimeout(() => location.reload(), 600);
		} catch (e) {
			dispatchToast(this, errMessage(e, "Ban failed"), "bad");
		} finally {
			this.banBusy = false;
		}
	},
	async unbanAuthor() {
		if (this.banBusy || !this.authorId) return;
		const authorId = this.authorId;
		if (!(await confirmDialog("Unban this author? They will be able to comment again."))) {
			return;
		}
		if (this.banBusy) return;
		this.banBusy = true;
		try {
			await apiFetch(
				this,
				`/admin/api/users/${encodeURIComponent(authorId)}`,
				{ method: "POST", body: JSON.stringify({ banned: false }) },
			);
			dispatchToast(this, "Author unbanned");
			setTimeout(() => location.reload(), 600);
		} catch (e) {
			dispatchToast(this, errMessage(e, "Unban failed"), "bad");
		} finally {
			this.banBusy = false;
		}
	},
});

export const ipSiblings = () => ({
	open: false,
	get chevron() {
		return this.open ? "▼" : "▶";
	},
	toggle() {
		this.open = !this.open;
	},
});

export const userDetail = () => ({
	$root: null as unknown as HTMLElement,
	$dispatch: (_e: string, _d?: unknown) => {},
	userId: "",
	banned: false,
	role: "user",
	savedRole: "user",
	viewerCanErase: false,
	roleBusy: false,
	banBusy: false,
	banReason: "",
	banWarning: "Ban this user? They will no longer be able to comment. Continue?",
	eraseBusy: false,
	eraseTyped: "",
	eraseBodies: false,
	eraseDone: false,
	init() {
		const cfg = parseConfig<{
			userId?: string;
			banned?: boolean;
			role?: string;
			viewerCanErase?: boolean;
			banWarning?: string;
		}>(this.$root);
		this.userId = cfg.userId ?? "";
		this.banned = Boolean(cfg.banned);
		this.role = cfg.role ?? "user";
		this.savedRole = this.role;
		this.viewerCanErase = Boolean(cfg.viewerCanErase);
		if (cfg.banWarning) this.banWarning = cfg.banWarning;
	},
	// Reactive to the server-persisted role (savedRole), not an unsaved choice.
	get canErase() {
		return this.viewerCanErase && this.savedRole !== "admin";
	},
	get isAdmin() {
		return this.role === "admin";
	},
	get isMod() {
		return this.role === "mod";
	},
	get isUser() {
		return this.role === "user";
	},
	get notAdmin() {
		return this.role !== "admin";
	},
	get notMod() {
		return this.role !== "mod";
	},
	get notUser() {
		return this.role !== "user";
	},
	get notBanned() {
		return !this.banned;
	},
	get eraseInputDisabled() {
		return this.eraseBusy || this.eraseDone;
	},
	get eraseConfirmDisabled() {
		return this.eraseBusy || this.eraseDone || this.eraseTyped !== "ERASE";
	},
	async setBanned(banned: boolean, reason = "") {
		if (this.banBusy || !this.userId) return;
		this.banBusy = true;
		try {
			const j = await apiFetch<{ banned?: boolean }>(
				this,
				`/admin/api/users/${encodeURIComponent(this.userId)}`,
				{
					method: "POST",
					body: JSON.stringify(reason ? { banned, reason } : { banned }),
				},
			);
			this.banned = j.banned ?? banned;
			if (this.banned) this.banReason = "";
			dispatchToast(this, this.banned ? "User banned" : "User unbanned");
		} catch (e) {
			dispatchToast(this, errMessage(e), "bad");
		} finally {
			this.banBusy = false;
		}
	},
	async ban() {
		const reason = this.banReason.trim();
		if (this.banBusy || !(await confirmDialog(this.banWarning))) return;
		if (this.banBusy) return;
		return this.setBanned(true, reason);
	},
	unban() {
		return this.setBanned(false, "");
	},
	async revokeSessions() {
		if (this.banBusy || !this.userId) return;
		this.banBusy = true;
		try {
			const j = await apiFetch<{ self?: boolean }>(
				this,
				`/admin/api/users/${encodeURIComponent(this.userId)}/revoke-sessions`,
				{ method: "POST", body: "{}" },
			);
			dispatchToast(
				this,
				j.self
					? "Signed out everywhere else — this session stays"
					: "Signed out on every device",
			);
		} catch (e) {
			dispatchToast(this, errMessage(e), "bad");
		} finally {
			this.banBusy = false;
		}
	},
	async setRole(nextRole: string) {
		if (this.roleBusy || !this.userId) return;
		this.roleBusy = true;
		try {
			const j = await apiFetch<{ role?: string }>(
				this,
				`/admin/api/users/${encodeURIComponent(this.userId)}/role`,
				{ method: "POST", body: JSON.stringify({ role: nextRole }) },
			);
			const persisted = j.role ?? nextRole;
			this.role = persisted;
			this.savedRole = persisted;
			dispatchToast(this, `Role updated to ${persisted}`);
		} catch (e) {
			dispatchToast(this, errMessage(e), "bad");
		} finally {
			this.roleBusy = false;
		}
	},
	demote() {
		return this.setRole("user");
	},
	makeMod() {
		return this.setRole("mod");
	},
	async makeAdmin() {
		if (
			this.roleBusy ||
			!(await confirmDialog(
				"Grant full admin role to this user? They will have access to settings, users, and erasure.",
			))
		) {
			return;
		}
		if (this.roleBusy) return;
		return this.setRole("admin");
	},
	async runErase() {
		if (this.eraseConfirmDisabled || !this.userId) return;
		this.eraseBusy = true;
		try {
			await apiFetch(
				this,
				`/admin/api/users/${encodeURIComponent(this.userId)}/erase`,
				{
					method: "POST",
					body: JSON.stringify({
						confirm: "ERASE",
						redact_bodies: this.eraseBodies,
					}),
				},
			);
			this.eraseDone = true;
			dispatchToast(this, "Personal data erased");
		} catch (e) {
			dispatchToast(this, errMessage(e), "bad");
		} finally {
			this.eraseBusy = false;
		}
	},
});

export const userExport = () => ({
	$root: null as unknown as HTMLElement,
	$dispatch: (_e: string, _d?: unknown) => {},
	userId: "",
	filename: "garrul-export-user.json",
	busy: false,
	init() {
		const cfg = parseConfig<{ userId?: string; filename?: string }>(this.$root);
		this.userId = cfg.userId ?? "";
		this.filename = cfg.filename ?? "garrul-export-user.json";
	},
	async download() {
		if (this.busy || !this.userId) return;
		this.busy = true;
		try {
			const blob = await apiFetchBlob(
				this,
				`/admin/api/users/${encodeURIComponent(this.userId)}/export`,
				{ method: "POST", body: "{}" },
			);
			downloadBlob(blob, this.filename);
		} catch (e) {
			dispatchToast(this, errMessage(e, "Export failed"), "bad");
		} finally {
			this.busy = false;
		}
	},
});
