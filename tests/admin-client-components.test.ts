/**
 * Direct unit tests for the `@alpinejs/csp` admin client component factories
 * in `src/admin-ui/client/*`. Exercises behavior directly instead of regex-
 * matching HTML-embedded script strings.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commentDetail, userDetail } from "../src/admin-ui/client/details";
import { confirmDialog } from "../src/admin-ui/client/http";
import {
	auditExport,
	csvEscapeCell,
	discordLink,
	operatorImport,
	operatorTestEmail,
	postRow,
	postsPage,
	subscriptionRow,
	subscriptionsPrune,
	telegramLink,
	webhookDeliveryRow,
	webhookForm,
} from "../src/admin-ui/client/pages";
import {
	queueModal,
	queuePage,
	replyComposer,
} from "../src/admin-ui/client/queue";
import { settingsPage } from "../src/admin-ui/client/settings";
import { adminLogin, adminShell, copyIdBtn, embedCopy } from "../src/admin-ui/client/shell";

const makeRoot = (config?: unknown, extra: Partial<HTMLElement> = {}): HTMLElement =>
	({
		dataset: config !== undefined ? { config: JSON.stringify(config) } : {},
		closest: () => null,
		querySelectorAll: () => [],
		querySelector: () => null,
		...extra,
	}) as unknown as HTMLElement;

const okJson = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

const makeKeyEvent = (
	key: string,
	over: Partial<KeyboardEvent> = {},
): KeyboardEvent & { prevented: boolean } => {
	const ev = {
		key,
		ctrlKey: false,
		metaKey: false,
		altKey: false,
		target: { closest: () => null },
		prevented: false,
		preventDefault() {
			this.prevented = true;
		},
		...over,
	};
	return ev as unknown as KeyboardEvent & { prevented: boolean };
};

const origFetch = globalThis.fetch;
const origConfirm = globalThis.confirm;
const origDocument = globalThis.document;
const origWindow = globalThis.window;
const origLocalStorage = globalThis.localStorage;
const origLocation = globalThis.location;
const origFormData = globalThis.FormData;

beforeEach(() => {
	vi.restoreAllMocks();
	globalThis.confirm = (() => true) as typeof confirm;
	globalThis.document = {
		activeElement: null,
		documentElement: { setAttribute: vi.fn() },
		getElementById: () => null,
		querySelector: () => null,
		querySelectorAll: () => [],
	} as unknown as Document;
	globalThis.window = {
		matchMedia: () => ({ matches: false }),
		confirm: () => true,
	} as unknown as Window & typeof globalThis;
	globalThis.location = { href: "/admin", hash: "" } as Location;
	const store = new Map<string, string>();
	globalThis.localStorage = {
		getItem: (k: string) => store.get(k) ?? null,
		setItem: (k: string, v: string) => {
			store.set(k, v);
		},
		removeItem: (k: string) => {
			store.delete(k);
		},
		clear: () => store.clear(),
		key: () => null,
		length: 0,
	} as Storage;
});

afterEach(() => {
	globalThis.fetch = origFetch;
	globalThis.confirm = origConfirm;
	globalThis.document = origDocument;
	globalThis.window = origWindow;
	globalThis.localStorage = origLocalStorage;
	globalThis.location = origLocation;
	globalThis.FormData = origFormData;
});

describe("queuePage", () => {
	const makeQueue = (cfg: Record<string, unknown>) => {
		const dispatched: Array<{ event: string; detail: unknown }> = [];
		const q = queuePage();
		q.$root = makeRoot(cfg);
		q.$dispatch = (event: string, detail?: unknown) => {
			dispatched.push({ event, detail });
		};
		q.init();
		return { q, dispatched };
	};

	it("prunes done IDs on select-all / bulk-done and advances cursor off hidden rows", () => {
		const { q } = makeQueue({
			allIds: ["c1", "c2", "c3"],
			rowCtx: {
				c1: { name: "A", post: "P", status: "pending" },
				c2: { name: "B", post: "P", status: "pending" },
				c3: { name: "C", post: "P", status: "pending" },
			},
			rowActions: { pending: { approve: "Approved", delete: "Deleted" } },
		});
		q.selected = ["c1", "c2"];
		q.cursor = 1;
		q.onBulkDone({ detail: { ids: ["c2"] } } as CustomEvent);
		expect(q.done.c2).toBe(true);
		expect(q.selected).toEqual(["c1"]);
		expect(q.cursor).toBe(2);
		expect(q.liveIds()).toEqual(["c1", "c3"]);
	});

	it("treats o and r shortcuts as no-ops when the cursor row is done", () => {
		const { q, dispatched } = makeQueue({
			allIds: ["c1"],
			rowCtx: { c1: { name: "A", post: "P", status: "pending" } },
			rowActions: {},
		});
		q.cursor = 0;
		q.done.c1 = true;
		globalThis.location = { href: "/admin/queue" } as Location;
		q.keyOpen();
		expect(globalThis.location.href).toBe("/admin/queue");
		q.keyReply();
		expect(dispatched).toEqual([]);
	});

	it("maps shortcut 'a' on an already-approved reported comment to approve_and_dismiss", async () => {
		const calls: Array<{ url: string; body: string }> = [];
		globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
			calls.push({ url: String(url), body: String(init?.body ?? "") });
			return okJson({ prev_status: "approved", status: "approved" });
		}) as typeof fetch;

		const { q, dispatched } = makeQueue({
			allIds: ["c1"],
			rowCtx: { c1: { name: "A", post: "P", status: "approved", reported: true } },
			rowActions: { approved: { spam: "Marked as spam", delete: "Deleted" } },
			reportedView: true,
		});
		q.cursor = 0;
		await q.keyAct("approve");
		expect(calls).toHaveLength(1);
		expect(JSON.parse(calls[0]!.body)).toEqual({ action: "approve_and_dismiss" });
		const toast = dispatched.find((d) => d.event === "toast");
		expect(toast).toBeDefined();
		expect((toast!.detail as { undo?: unknown }).undo).toBeUndefined();
	});

	it("ignores keys when a dialog/overlay is open or focus is in a field, except Escape closes cursor", () => {
		const { q } = makeQueue({
			allIds: ["c1", "c2"],
			rowCtx: {
				c1: { name: "A", post: "P", status: "pending" },
				c2: { name: "B", post: "P", status: "pending" },
			},
			rowActions: {},
		});
		q.cursor = 0;

		// Typing in input ignores 'j'
		const fieldEv = makeKeyEvent("j", {
			target: { closest: () => ({}) } as unknown as EventTarget,
		});
		q.onKey(fieldEv);
		expect(q.cursor).toBe(0);

		// Open dialog blocks 'j'
		globalThis.document = {
			...globalThis.document,
			querySelector: (sel: string) =>
				sel === "dialog[open]" ? ({} as Element) : null,
		} as unknown as Document;
		q.onKey(makeKeyEvent("j"));
		expect(q.cursor).toBe(0);

		// No overlay: Escape clears cursor
		globalThis.document = {
			...globalThis.document,
			querySelector: () => null,
		} as unknown as Document;
		q.onKey(makeKeyEvent("Escape"));
		expect(q.cursor).toBe(-1);
	});

	it("confirms delete but not approve or spam", async () => {
		const confirmSpy = vi.fn(() => false);
		globalThis.window.confirm = confirmSpy as typeof confirm;
		const fetchSpy = vi.fn(async () =>
			okJson({ prev_status: "pending", status: "approved" }),
		);
		globalThis.fetch = fetchSpy as typeof fetch;

		const { q } = makeQueue({
			allIds: ["c1", "c2"],
			rowCtx: {
				c1: { name: "A", post: "P", status: "pending" },
				c2: { name: "B", post: "P", status: "pending" },
			},
			rowActions: { pending: { approve: "Approved", spam: "Spam", delete: "Deleted" } },
		});
		q.cursor = 0;
		await q.keyAct("delete");
		expect(confirmSpy).toHaveBeenCalledTimes(1);
		expect(fetchSpy).not.toHaveBeenCalled();

		await q.keyAct("approve");
		expect(confirmSpy).toHaveBeenCalledTimes(1);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
	});

	it("omits Undo for delete / deleted prev_status and forwards expected_status on undo", async () => {
		const { q } = makeQueue({ allIds: [], rowCtx: {}, rowActions: {} });
		expect(q.canUndo("delete", { prev_status: "pending", status: "deleted" })).toBe(false);
		expect(q.canUndo("approve", { prev_status: "deleted", status: "approved" })).toBe(false);
		expect(q.canUndo("approve", { prev_status: "pending", status: "approved" })).toBe(true);

		const bodies: unknown[] = [];
		globalThis.fetch = vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
			bodies.push(JSON.parse(String(init?.body ?? "{}")));
			return okJson({ ok: true });
		}) as typeof fetch;
		q.done.c1 = true;
		await q.undoRow({
			detail: { id: "c1", prevStatus: "pending", expectedStatus: "approved" },
		} as CustomEvent);
		expect(bodies).toEqual([{ action: "requeue", expected_status: "approved" }]);
		expect(q.done.c1).toBeUndefined();
	});

	it("supports Shift+click range select across live rows", () => {
		const { q } = makeQueue({
			allIds: ["c1", "c2", "c3", "c4"],
			rowCtx: {},
			rowActions: {},
		});
		q.done.c2 = true;
		q.onRowCheckClick({
			shiftKey: false,
			currentTarget: { value: "c1", checked: true },
		} as unknown as MouseEvent);
		q.onRowCheckClick({
			shiftKey: true,
			currentTarget: { value: "c4", checked: true },
		} as unknown as MouseEvent);
		expect(q.selected).toEqual(["c1", "c3", "c4"]);
	});

	it("decrements live tab counts below 100 and never decrements capped 99+ counts", () => {
		const { q } = makeQueue({
			allIds: ["c1", "c2"],
			rowCtx: {
				c1: { name: "A", post: "P", status: "pending", reported: true },
				c2: { name: "B", post: "P", status: "pending", reported: false },
			},
			rowActions: {},
			pendingCount: 5,
			reportedCount: 100,
		});
		q.onBulkDone({ detail: { ids: ["c1"] } } as CustomEvent);
		expect(q.pendingCount).toBe(4);
		expect(q.pendingCountLabel).toBe("4");
		expect(q.reportedCount).toBe(100);
		expect(q.reportedCountLabel).toBe("99+");
	});

	it("sends bulk reason and offers conditional bulk undo toast", async () => {
		const bodies: unknown[] = [];
		globalThis.fetch = vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
			bodies.push(JSON.parse(String(init?.body ?? "{}")));
			return okJson({
				ok: true,
				status: "approved",
				touched: ["c1"],
				unchanged: [],
				undo_prev_status: "pending",
			});
		}) as typeof fetch;
		const { q, dispatched } = makeQueue({
			allIds: ["c1"],
			rowCtx: { c1: { name: "A", post: "P", status: "pending" } },
			rowActions: {},
		});
		q.selected = ["c1"];
		q.bulkReason = "Verified";
		await q.bulk("approve");
		expect(bodies).toEqual([{ ids: ["c1"], action: "approve", reason: "Verified" }]);
		expect(q.bulkReason).toBe("");
		const toast = dispatched.find((d) => d.event === "toast");
		expect(toast).toBeDefined();
		expect((toast!.detail as { undo?: { event: string } }).undo?.event).toBe("undo-bulk");
	});

	it("tracks keyboard action + undo counts accurately without corrupting totals", async () => {
		globalThis.fetch = vi.fn(async () =>
			okJson({ prev_status: "pending", status: "approved" }),
		) as typeof fetch;
		const { q, dispatched } = makeQueue({
			allIds: ["c1"],
			rowCtx: { c1: { name: "A", post: "P", status: "pending", reported: true } },
			rowActions: { pending: { approve: "Approved" } },
			pendingCount: 5,
			reportedCount: 3,
		});
		q.cursor = 0;
		await q.keyAct("approve");
		// Simulate Alpine receiving the dispatched bulk-done event.
		const doneEv = dispatched.find((d) => d.event === "bulk-done");
		expect(doneEv).toBeDefined();
		q.onBulkDone({ detail: doneEv!.detail } as CustomEvent);
		expect(q.pendingCount).toBe(4);
		// Plain approve does NOT resolve reports.
		expect(q.reportedCount).toBe(3);

		await q.undoRow({
			detail: { id: "c1", prevStatus: "pending", expectedStatus: "approved" },
		} as CustomEvent);
		expect(q.pendingCount).toBe(5);
		expect(q.reportedCount).toBe(3);
	});

	it("decrements reportedCount only on approve_and_dismiss and clears bulkReason on clearSelection", () => {
		const { q } = makeQueue({
			allIds: ["c1", "c2"],
			rowCtx: {
				c1: { name: "A", post: "P", status: "approved", reported: true },
				c2: { name: "B", post: "P", status: "pending", reported: true },
			},
			rowActions: {},
			pendingCount: 4,
			reportedCount: 6,
		});
		q.selected = ["c1"];
		q.bulkReason = "old note";
		q.clearSelection();
		expect(q.selected).toEqual([]);
		expect(q.bulkReason).toBe("");

		q.onBulkDone({ detail: { ids: ["c1"], action: "spam" } } as CustomEvent);
		expect(q.reportedCount).toBe(6);

		q.onBulkDone({
			detail: { ids: ["c2"], action: "approve_and_dismiss" },
		} as CustomEvent);
		expect(q.reportedCount).toBe(5);
		expect(q.pendingCount).toBe(3);
	});

	it("guards undoBulk against concurrent double-submit", async () => {
		let resolveFetch!: () => void;
		const fetchSpy = vi.fn(
			() =>
				new Promise<Response>((r) => {
					resolveFetch = () => r(okJson({ touched: ["c1"], unchanged: [] }));
				}),
		);
		globalThis.fetch = fetchSpy as typeof fetch;
		const { q } = makeQueue({
			allIds: ["c1"],
			rowCtx: { c1: { name: "A", post: "P", status: "pending" } },
			rowActions: {},
		});
		const ev = {
			detail: { ids: ["c1"], prevStatus: "pending", expectedStatus: "approved" },
		} as CustomEvent;
		const p1 = q.undoBulk(ev);
		const p2 = q.undoBulk(ev);
		resolveFetch();
		await Promise.all([p1, p2]);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(q.bulkBusy).toBe(false);
	});
});

describe("commentDetail.unbanAuthor", () => {
	it("POSTs banned: false after confirmation", async () => {
		const bodies: Array<{ url: string; body: unknown }> = [];
		globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
			bodies.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
			return okJson({ ok: true, banned: false });
		}) as typeof fetch;
		const cd = commentDetail();
		cd.$root = makeRoot({ id: "c1", authorId: "u42" });
		cd.init();
		await cd.unbanAuthor();
		expect(bodies).toEqual([{ url: "/admin/api/users/u42", body: { banned: false } }]);
	});

	it("toggles redaction panel, inserts marker, saves with expected_edited_at, and surfaces edit_conflict", async () => {
		const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
		let nextStatus = 200;
		let nextPayload: Record<string, unknown> = { ok: true };
		globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
			calls.push({
				url: String(url),
				method: String(init?.method ?? "GET"),
				body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
			});
			return new Response(JSON.stringify(nextPayload), {
				status: nextStatus,
				headers: { "content-type": "application/json" },
			});
		}) as typeof fetch;

		const cd = commentDetail();
		const toasts: Array<{ text: string; kind?: string }> = [];
		cd.$dispatch = (_ev: string, d?: unknown) => {
			toasts.push(d as { text: string; kind?: string });
		};
		cd.$root = makeRoot({
			id: "c1",
			authorId: "u42",
			bodyMd: "Original body",
			editedAt: 12345,
			canEdit: true,
			hasImages: true,
		});
		cd.init();
		expect(cd.redactOpen).toBe(false);
		expect(cd.detachRemovedImages).toBe(true);

		cd.toggleRedact();
		expect(cd.redactOpen).toBe(true);
		cd.insertRedactedMarker();
		expect(cd.redactBody).toBe("Original body\n[redacted by moderator]");
		cd.redactReason = "  Removed PII  ";

		nextStatus = 409;
		nextPayload = { error: "edit_conflict", edited_at: 99999 };
		await cd.saveRedact();
		expect(cd.redactError).toContain("edited elsewhere");
		expect(calls[0]).toEqual({
			url: "/admin/api/comments/c1/body",
			method: "PATCH",
			body: {
				body_md: "Original body\n[redacted by moderator]",
				expected_edited_at: 12345,
				detach_removed_images: true,
				reason: "Removed PII",
			},
		});

		nextStatus = 200;
		nextPayload = { ok: true };
		await cd.saveRedact();
		expect(cd.redactError).toBe("");
		expect(cd.redactBusy).toBe(true);
		expect(toasts.at(-1)?.text).toBe("Comment updated");

		cd.cancelRedact();
		expect(cd.redactOpen).toBe(false);
		expect(cd.redactBody).toBe("Original body");
		expect(cd.redactReason).toBe("");
	});
});

describe("queueModal + replyComposer", () => {
	it("hands row context via dialog.dataset and substitutes {name}/{post} with asStaff true", () => {
		const dlgDataset: Record<string, string> = {};
		const dlgObj = {
			dataset: dlgDataset,
			open: false,
			showModal() {
				dlgObj.open = true;
			},
			close() {
				dlgObj.open = false;
			},
			querySelector: () => null,
		};
		const dlg = dlgObj as unknown as HTMLDialogElement;

		const modal = queueModal();
		modal.$root = makeRoot();
		modal.$refs = { replyDialog: dlg };
		modal.showReply({
			detail: { id: "c42", name: "Ada", post: "Rolling Oasis" },
		} as CustomEvent);

		expect(dlgDataset).toEqual({
			commentId: "c42",
			authorName: "Ada",
			postTitle: "Rolling Oasis",
		});

		const composer = replyComposer();
		composer.$root = makeRoot(
			{ modName: "Mod", reloadOnPost: false, closeModalOnPost: true },
			{ closest: () => dlg } as unknown as Partial<HTMLElement>,
		);
		composer.init();
		expect(composer.commentId).toBe("c42");
		expect(composer.authorName).toBe("Ada");
		expect(composer.postTitle).toBe("Rolling Oasis");
		expect(composer.asStaff).toBe(true);

		composer.pick({ id: "sr1", title: "Hi", body_md: "Hello {name} on {post}!", scope: "shared" });
		expect(composer.body).toBe("Hello Ada on Rolling Oasis!");
	});
});

describe("userDetail", () => {
	it("tracks canErase off savedRole, not unsaved role selection", () => {
		const u = userDetail();
		u.$root = makeRoot({
			userId: "u1",
			banned: false,
			role: "admin",
			viewerCanErase: true,
		});
		u.init();
		expect(u.canErase).toBe(false);
		u.role = "user"; // unsaved change in UI
		expect(u.canErase).toBe(false);
		u.savedRole = "user"; // after server confirms
		expect(u.canErase).toBe(true);
	});
});

describe("operatorImport", () => {
	it("populates selectedFile without auto-submitting and confirms live imports", async () => {
		const fetchSpy = vi.fn(async () => okJson({ imported: 1 }));
		globalThis.fetch = fetchSpy as typeof fetch;
		const confirmSpy = vi.fn(() => false);
		globalThis.window.confirm = confirmSpy as typeof confirm;

		const op = operatorImport();
		op.$root = makeRoot({ maxImportBytes: 1024, maxImportMb: 1 });
		op.init();

		const file = {
			name: "backup.xml",
			size: 100,
			arrayBuffer: async () => new ArrayBuffer(10),
		} as unknown as File;
		const input = { files: [file], value: "C:\\fakepath\\backup.xml" };
		op.onFileChange({ target: input } as unknown as Event);
		expect(op.selectedFileName).toBe("backup.xml");
		expect(fetchSpy).not.toHaveBeenCalled();

		// Live import requires confirm()
		op.dryRun = false;
		await op.runSelected();
		expect(confirmSpy).toHaveBeenCalledTimes(1);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("resolves endpoint, accept, contentType, and flags for every offered source", () => {
		const op = operatorImport();
		op.$root = makeRoot();
		op.init();
		for (const source of ["disqus", "remark42", "comentario", "isso", "cusdis"]) {
			op.source = source;
			expect(op.endpoint).toBe(`/admin/api/ops/import-${source}`);
			expect(op.contentType).toMatch(/^[a-z]+\/[a-z0-9.+-]+$/);
			expect(op.accept.length).toBeGreaterThan(0);
			expect(op.spec.cli).toContain(`npm run import-${source}`);
		}
		op.source = "remark42";
		expect(op.cli).toContain("userbackup");
		op.source = "comentario";
		expect(op.showDomainFlag).toBe(true);
		expect(op.showSiteFlag).toBe(false);
		op.source = "isso";
		expect(op.showDomainFlag).toBe(false);
		expect(op.showSiteFlag).toBe(true);
		op.source = "cusdis";
		expect(op.showDomainFlag).toBe(true);
		expect(op.showSiteFlag).toBe(true);
	});
});

describe("settingsPage", () => {
	it("sends diff-only payload, blocks overlapping saves, and preserves in-flight edits", async () => {
		let resolveFetch!: (res: Response) => void;
		const bodies: Array<Record<string, unknown>> = [];
		globalThis.fetch = vi.fn((_u: string | URL | Request, init?: RequestInit) => {
			bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
			return new Promise<Response>((r) => {
				resolveFetch = r;
			});
		}) as typeof fetch;

		const s = settingsPage();
		s.$root = makeRoot({
			flags: { comments_enabled: true },
			nums: { comments_per_page: 10 },
			strs: { default_sort: "new" },
			texts: { spam_blocklist: "" },
			overridden: {},
			vocab: {},
			hasFormTsSecret: false,
			maxBlocklistTerms: 200,
		});
		s.init();

		s.nums.comments_per_page = 20;
		const savePromise = s.save();
		expect(s.busy).toBe(true);
		await s.save();
		expect(bodies).toHaveLength(1);
		expect(bodies[0]).toEqual({ numbers: { comments_per_page: 20 } });

		// Edit the same field while the save is in flight.
		s.nums.comments_per_page = 35;
		resolveFetch(okJson({ numbers: { comments_per_page: 20 } }));
		await savePromise;

		expect(s.nums.comments_per_page).toBe(35);
		expect(s.initialNums.comments_per_page).toBe(20);
		expect(s.overridden.comments_per_page).toBe(true);
		expect(s.dirty).toBe(true);
		expect(s.busy).toBe(false);
	});

	it("discards unsaved changes and resets a single override without losing unrelated dirty edits", async () => {
		const bodies: Array<Record<string, unknown>> = [];
		globalThis.fetch = vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
			bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
			return okJson({
				ok: true,
				reset_keys: ["comments_enabled"],
				resolved: {
					flags: { comments_enabled: true },
					numbers: {},
					strings: {},
					texts: {},
				},
			});
		}) as typeof fetch;
		globalThis.window.confirm = vi.fn(() => true) as typeof confirm;

		const s = settingsPage();
		const dispatched: string[] = [];
		s.$dispatch = (ev: string) => {
			dispatched.push(ev);
		};
		s.$root = makeRoot({
			flags: { comments_enabled: false },
			nums: { comments_per_page: 25 },
			strs: { default_sort: "new" },
			texts: { spam_blocklist: "" },
			overridden: { comments_enabled: true, comments_per_page: true },
			vocab: {},
			hasFormTsSecret: false,
			maxBlocklistTerms: 200,
		});
		s.init();

		// Make unrelated dirty edit.
		s.nums.comments_per_page = 40;
		const preventDefault = vi.fn();
		const stopPropagation = vi.fn();
		await s.resetOne({
			preventDefault,
			stopPropagation,
			currentTarget: { dataset: { resetKey: "comments_enabled" } },
		} as unknown as Event);

		expect(preventDefault).toHaveBeenCalledTimes(1);
		expect(stopPropagation).toHaveBeenCalledTimes(1);
		expect(bodies).toEqual([{ reset_keys: ["comments_enabled"] }]);
		expect(s.flags.comments_enabled).toBe(true);
		expect(s.initialFlags.comments_enabled).toBe(true);
		expect(s.overridden.comments_enabled).toBeUndefined();
		// Unrelated dirty edit preserved!
		expect(s.nums.comments_per_page).toBe(40);
		expect(s.dirty).toBe(true);

		s.discard();
		expect(s.nums.comments_per_page).toBe(25);
		expect(s.dirty).toBe(false);
		expect(dispatched).toContain("toast");
	});

	it("runs dry-run spam tester with unsaved draft rules without marking settings dirty", async () => {
		const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
		let nextStatus = 200;
		let nextPayload: Record<string, unknown> = {
			ok: true,
			verdict: "pending",
			reasons: ["blocklist:body:spamword"],
			using_draft: true,
			checks: {
				form_ts: { status: "skipped", reason: "submission_only", active: true, min_ms: 1500 },
				link_count: { count: 1, threshold: 2, flagged: false },
				blocklist: { term: "spamword", field: "body", flagged: true },
				first_comment: { is_first: true, flagged: true },
			},
			classifier: {
				ran: false,
				provider: "akismet",
				skipped_reason: "not_requested",
			},
		};
		globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
			calls.push({
				url: String(url),
				body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
			});
			return new Response(JSON.stringify(nextPayload), {
				status: nextStatus,
				headers: { "content-type": "application/json" },
			});
		}) as typeof fetch;

		const s = settingsPage();
		s.$root = makeRoot({
			flags: { spam_first_comment_moderate: false, spam_provider_enabled: true },
			nums: { spam_link_threshold: 2, spam_ai_threshold: 70 },
			strs: { spam_ai_model: "clef-flash" },
			texts: { spam_blocklist: "", spam_decisions_model: "" },
			overridden: {},
			vocab: {},
			hasFormTsSecret: true,
			maxBlocklistTerms: 200,
			spamProvider: "akismet",
		});
		s.init();

		// Typing in tester fields never marks settings dirty.
		s.spamTestBody = "Check spamword https://a.example";
		s.spamTestAuthor = "Bob";
		s.spamTestUrl = "https://example.com/p";
		s.spamTestFirstComment = true;
		expect(s.dirty).toBe(false);

		// Draft rule edits are forwarded without saving.
		s.texts.spam_blocklist = "spamword";
		s.flags.spam_first_comment_moderate = true;
		await s.runSpamTest();
		expect(calls[0]).toEqual({
			url: "/admin/api/ops/spam-test",
			body: {
				body_md: "Check spamword https://a.example",
				author_name: "Bob",
				post_url: "https://example.com/p",
				is_first_comment: true,
				run_classifier: false,
				blocklist: "spamword",
				link_threshold: 2,
				first_comment_moderate: true,
				provider_enabled: true,
				ai_threshold: 70,
				ai_model: "clef-flash",
				decisions_model: "",
			},
		});
		expect(s.spamTestVerdictLabel).toBe("Would queue (pending)");
		expect(s.spamTestUsedDraft).toBe(true);
		expect(s.spamTestBlocklistText).toBe('Flagged ("spamword" in body)');
		expect(s.spamTestFormTsText).toContain("1500 ms");
		expect(s.spamTestClassifierText).toContain("not requested");

		// 429 classifier_rate_limited shows helpful message.
		nextStatus = 429;
		nextPayload = { error: "classifier_rate_limited" };
		s.spamTestRunClassifier = true;
		await s.runSpamTest();
		expect(s.spamTestError).toContain("5/min, 50/day");
		expect(s.spamTestResult).toBeNull();
	});
});

describe("webhookForm", () => {
	it("keeps clearSecret and rotate mutually exclusive and omits blank secret on PATCH", async () => {
		const w = webhookForm();
		w.$root = makeRoot({ action: "/admin/api/webhooks/w1", method: "PATCH" });
		w.init();

		w.clearSecret = true;
		w.toggleRotate();
		expect(w.rotate).toBe(true);
		expect(w.clearSecret).toBe(false);

		w.clearSecret = true;
		w.onClearSecretChange();
		expect(w.rotate).toBe(false);
		expect(w.secretInput).toBe("");

		const bodies: Array<Record<string, unknown>> = [];
		globalThis.fetch = vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
			bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
			return okJson({ ok: true });
		}) as typeof fetch;
		globalThis.location = { href: "/admin/webhooks/w1" } as Location;
		const fields = new Map<string, string>([
			["url", "https://hooks.example.com"],
			["adapter", "generic"],
			["enabled", "on"],
			["secret", ""],
		]);
		globalThis.FormData = class {
			get(k: string) {
				return fields.get(k) ?? null;
			}
		} as unknown as typeof FormData;

		w.clearSecret = false;
		await w.submit({ preventDefault() {}, target: {} } as unknown as Event);
		expect(bodies).toHaveLength(1);
		expect("secret" in bodies[0]!).toBe(false);
	});

	it("updates URL label and placeholder per selected adapter", () => {
		const w = webhookForm();
		w.$root = makeRoot({ adapter: "generic" });
		w.init();
		expect(w.urlLabel).toBe("Endpoint URL");
		w.adapter = "telegram";
		expect(w.urlLabel).toBe("Telegram chat ID");
		expect(w.urlPlaceholder).toContain("-100");
		w.adapter = "discord_bot";
		expect(w.urlLabel).toBe("Discord channel ID");
		w.adapter = "slack";
		expect(w.urlPlaceholder).toContain("hooks.slack.com");
	});
});

describe("webhookDeliveryRow", () => {
	it("retries giveup rows and flips status reactively to pending", async () => {
		const dispatched: Array<{ event: string; detail: unknown }> = [];
		globalThis.fetch = vi.fn(async () => okJson({ ok: true, id: "d1", status: "pending" })) as typeof fetch;
		const row = webhookDeliveryRow();
		row.$root = makeRoot({ id: "d1", status: "giveup" });
		row.$dispatch = (event, detail) => dispatched.push({ event, detail });
		row.init();
		expect(row.isGiveup).toBe(true);
		await row.retry();
		expect(row.status).toBe("pending");
		expect(row.isGiveup).toBe(false);
		expect((dispatched[0]?.detail as { text?: string })?.text).toBe("Queued for next cron run");
	});
});

describe("adminShell", () => {
	it("handles ?, /, and Escape while ignoring modifiers and field typing (never Escape)", () => {
		const shell = adminShell();
		shell.$root = makeRoot();
		shell.init();

		const focus = vi.fn();
		globalThis.document = {
			...globalThis.document,
			querySelectorAll: () => [{ offsetParent: {}, focus }],
		} as unknown as Document;

		// '?' toggles help and prevents default
		const qEv = makeKeyEvent("?");
		shell.onKey(qEv);
		expect(shell.helpOpen).toBe(true);
		expect(qEv.prevented).toBe(true);

		// Typing in a field blocks '?' but NOT Escape
		const fieldQ = makeKeyEvent("?", {
			target: { closest: () => ({}) } as unknown as EventTarget,
		});
		shell.onKey(fieldQ);
		expect(shell.helpOpen).toBe(true);
		const fieldEsc = makeKeyEvent("Escape", {
			target: { closest: () => ({}) } as unknown as EventTarget,
		});
		shell.onKey(fieldEsc);
		expect(shell.helpOpen).toBe(false);

		// Modifier blocks '/'
		const modSlash = makeKeyEvent("/", { ctrlKey: true });
		shell.onKey(modSlash);
		expect(modSlash.prevented).toBe(false);
		expect(focus).not.toHaveBeenCalled();

		// Visible input gets focused and prevents default
		const slash = makeKeyEvent("/");
		shell.onKey(slash);
		expect(slash.prevented).toBe(true);
		expect(focus).toHaveBeenCalledTimes(1);

		// No visible input: '/' is NOT swallowed
		globalThis.document = {
			...globalThis.document,
			querySelectorAll: () => [{ offsetParent: null, focus }],
		} as unknown as Document;
		const deadSlash = makeKeyEvent("/");
		shell.onKey(deadSlash);
		expect(deadSlash.prevented).toBe(false);

		// IME composition ignores Escape and shortcuts
		shell.helpOpen = true;
		shell.onKey(makeKeyEvent("Escape", { isComposing: true }));
		expect(shell.helpOpen).toBe(true);
	});

	it("survives blocked localStorage on init and setTheme", () => {
		globalThis.localStorage = {
			getItem: () => {
				throw new Error("SecurityError");
			},
			setItem: () => {
				throw new Error("SecurityError");
			},
			removeItem: () => {},
			clear: () => {},
			key: () => null,
			length: 0,
		} as Storage;
		const shell = adminShell();
		shell.$root = makeRoot();
		expect(() => shell.init()).not.toThrow();
		expect(() => shell.setTheme("dark")).not.toThrow();
		expect(shell.theme).toBe("dark");
	});
});

describe("replyComposer", () => {
	it("ignores a DOM click Event passed by @click='send' and posts to commentId", async () => {
		const calls: string[] = [];
		globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
			calls.push(String(url));
			return okJson({ ok: true });
		}) as typeof fetch;

		const rc = replyComposer();
		rc.$root = makeRoot({ commentId: "01HCOMMENT123", presets: {} });
		rc.$dispatch = () => {};
		rc.init();
		rc.body = "Moderator reply";
		await (rc.send as unknown as (e: unknown) => Promise<void>)({
			type: "click",
			toString: () => "[object PointerEvent]",
		});
		expect(calls).toEqual(["/admin/api/comments/01HCOMMENT123/reply"]);
	});
});

describe("confirmDialog", () => {
	const makeMockDialog = (nextReturn: string, initiallyOpen = false) => {
		let closeHandler: (() => void) | null = null;
		const msgEl = { textContent: "" };
		const dlg = {
			open: initiallyOpen,
			returnValue: "ok", // stale value from a previous confirm
			querySelector: (sel: string) => (sel === "#confirm-dialog-msg" ? msgEl : null),
			addEventListener: (ev: string, fn: () => void) => {
				if (ev === "close") closeHandler = fn;
			},
			showModal: () => {
				dlg.open = true;
				dlg.returnValue = nextReturn;
				dlg.open = false;
				closeHandler?.();
			},
		};
		return { dlg, msgEl };
	};

	it("resolves true on ok, false on cancel, false on Escape, and false when already open", async () => {
		const okMock = makeMockDialog("ok");
		globalThis.document = {
			...globalThis.document,
			getElementById: (id: string) => (id === "confirm-dialog" ? okMock.dlg : null),
		} as unknown as Document;
		expect(await confirmDialog("Delete?")).toBe(true);
		expect(okMock.msgEl.textContent).toBe("Delete?");

		const cancelMock = makeMockDialog("cancel");
		globalThis.document = {
			...globalThis.document,
			getElementById: () => cancelMock.dlg,
		} as unknown as Document;
		expect(await confirmDialog("Cancel me?")).toBe(false);

		// Simulate Escape closing dialog without touching returnValue after reset.
		let escClose: (() => void) | null = null;
		const escDlg = {
			open: false,
			returnValue: "ok",
			querySelector: () => ({ textContent: "" }),
			addEventListener: (ev: string, fn: () => void) => {
				if (ev === "close") escClose = fn;
			},
			showModal: () => {
				// returnValue was already cleared to "" by confirmDialog before showModal
				escClose?.();
			},
		};
		globalThis.document = {
			...globalThis.document,
			getElementById: () => escDlg,
		} as unknown as Document;
		expect(await confirmDialog("Press Esc")).toBe(false);
		expect(escDlg.returnValue).toBe("");

		const openMock = makeMockDialog("ok", true);
		globalThis.document = {
			...globalThis.document,
			getElementById: () => openMock.dlg,
		} as unknown as Document;
		expect(await confirmDialog("Already open")).toBe(false);
	});
});

describe("postsPage bulk open/close + postRow", () => {
	it("selects all, enforces maxBulk, dispatches posts-closed-updated, and updates rows reactively", async () => {
		const bodies: Array<Record<string, unknown>> = [];
		globalThis.fetch = vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
			bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
			return okJson({ ok: true, closed: true, touched: ["p1"], unchanged: ["p2"] });
		}) as typeof fetch;
		globalThis.window.confirm = vi.fn(() => true) as typeof confirm;

		const page = postsPage();
		const dispatched: Array<{ event: string; detail: unknown }> = [];
		page.$dispatch = (event: string, detail?: unknown) => {
			dispatched.push({ event, detail });
		};
		page.$root = makeRoot({ allSlugs: ["p1", "p2"], maxBulk: 2 });
		page.init();

		page.toggleAll({ target: { checked: true } } as unknown as Event);
		expect(page.selected).toEqual(["p1", "p2"]);
		expect(page.allSelected).toBe(true);
		expect(page.overLimit).toBe(false);

		// When allSlugs exceeds maxBulk, toggleAll caps at maxBulk.
		page.allSlugs = ["p1", "p2", "p3"];
		page.toggleAll({ target: { checked: true } } as unknown as Event);
		expect(page.selected).toEqual(["p1", "p2"]);
		page.allSlugs = ["p1", "p2"];

		page.selected = ["p1", "p2", "p3"];
		expect(page.overLimit).toBe(true);
		expect(page.bulkDisabled).toBe(true);

		page.selected = ["p1", "p2"];
		await page.bulkCloseSelected();
		expect(bodies).toEqual([{ slugs: ["p1", "p2"], closed: true }]);
		expect(page.selected).toEqual([]);
		const updatedEv = dispatched.find((d) => d.event === "posts-closed-updated");
		expect(updatedEv?.detail).toEqual({ slugs: ["p1"], closed: true });

		const row = postRow();
		row.$root = makeRoot({ slug: "p1", closed: false });
		row.init();
		row.onBulkClosed({ detail: updatedEv!.detail } as CustomEvent);
		expect(row.closed).toBe(true);
	});

	it("previews post migration, gates execute on typed destination slug, invalidates on edit, and keeps busy on success", async () => {
		const bodies: Array<Record<string, unknown>> = [];
		globalThis.fetch = vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
			const b = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			bodies.push(b);
			if (b.dry_run) {
				return okJson({
					ok: true,
					dry_run: true,
					impact: {
						mode: b.mode,
						from_slug: b.from_slug,
						to_slug: b.to_slug,
						source_closed: false,
						target_closed: true,
						comments: 3,
						unpinned_source: true,
						subscriptions: 2,
						colliding_subscriptions: 1,
						colliding_notifications: 1,
						page_reactions: 4,
						colliding_page_reactions: 1,
						page_votes: 2,
						colliding_page_votes: 0,
						estimated_writes: 55,
						max_writes: 20000,
						exceeds_write_budget: false,
					},
				});
			}
			return okJson({ ok: true, dry_run: false });
		}) as typeof fetch;

		const page = postsPage();
		const dlg = { open: false, showModal() { this.open = true; }, close() { this.open = false; } };
		page.$refs = { migrateDialog: dlg as unknown as HTMLElement };
		page.openMigrate("old-post", "https://blog.example.com/old");
		expect(dlg.open).toBe(true);
		expect(page.migratePreviewDisabled).toBe(true);
		expect(page.migrateExecuteDisabled).toBe(true);

		page.migrate.mode = "merge";
		page.migrate.to_slug = "new-post";
		await page.previewMigrate();
		expect(page.hasMigratePreview).toBe(true);
		expect(page.migrateUnpinsSource).toBe(true);
		expect(page.migrateHasSubCollisions).toBe(true);
		expect(page.migrateExecuteDisabled).toBe(true);

		// Typing wrong slug keeps Execute disabled.
		page.migrate.confirmText = "wrong";
		expect(page.migrateExecuteDisabled).toBe(true);

		// Exact slug enables Execute.
		page.migrate.confirmText = "new-post";
		expect(page.migrateExecuteDisabled).toBe(false);
		await page.executeMigrate();
		expect(bodies).toEqual([
			{ mode: "merge", from_slug: "old-post", to_slug: "new-post", dry_run: true },
			{ mode: "merge", from_slug: "old-post", to_slug: "new-post", dry_run: false },
		]);
		expect(page.migrateBusy).toBe(true);
		expect(dlg.open).toBe(false);

		// Clearing invalidates preview.
		page.clearMigratePreview();
		expect(page.hasMigratePreview).toBe(false);
		expect(page.migrate.confirmText).toBe("");
	});

	it("ignores stale preview responses and blocks closing while busy", async () => {
		let resolveFirst!: (res: Response) => void;
		let resolveSecond!: (res: Response) => void;
		let n = 0;
		globalThis.fetch = vi.fn(() => {
			n++;
			return new Promise<Response>((r) => {
				if (n === 1) resolveFirst = r;
				else resolveSecond = r;
			});
		}) as typeof fetch;

		const page = postsPage();
		const dlg = { open: false, showModal() { this.open = true; }, close() { this.open = false; } };
		page.$refs = { migrateDialog: dlg as unknown as HTMLElement };

		// Start preview X -> C
		page.openMigrate("post-x", "");
		page.migrate.mode = "merge";
		page.migrate.to_slug = "post-c";
		const p1 = page.previewMigrate();
		expect(page.migrateBusy).toBe(true);
		// Closing while busy is blocked — including when Escape/cancel passes a truthy Event.
		const seqBefore = page.migrateReqSeq;
		page.closeMigrate();
		expect(dlg.open).toBe(true);
		expect(page.migrateReqSeq).toBe(seqBefore);
		page.closeMigrate(new Event("cancel"));
		expect(dlg.open).toBe(true);
		expect(page.migrateReqSeq).toBe(seqBefore);

		// Open Y -> C (invalidates X -> C sequence)
		page.openMigrate("post-y", "");
		page.migrate.mode = "merge";
		page.migrate.to_slug = "post-c";
		const p2 = page.previewMigrate();

		// Resolve stale X -> C first: must be ignored!
		resolveFirst(
			okJson({
				ok: true,
				dry_run: true,
				impact: {
					mode: "merge",
					from_slug: "post-x",
					to_slug: "post-c",
					source_closed: false,
					target_closed: false,
					comments: 99,
					unpinned_source: false,
					subscriptions: 0,
					colliding_subscriptions: 0,
					colliding_notifications: 0,
					page_reactions: 0,
					colliding_page_reactions: 0,
					page_votes: 0,
					colliding_page_votes: 0,
					estimated_writes: 700,
					max_writes: 20000,
					exceeds_write_budget: false,
				},
			}),
		);
		await p1;
		expect(page.migratePreview).toBeNull();
		expect(page.migrateBusy).toBe(true);

		// Resolve current Y -> C: populates dialog.
		resolveSecond(
			okJson({
				ok: true,
				dry_run: true,
				impact: {
					mode: "merge",
					from_slug: "post-y",
					to_slug: "post-c",
					source_closed: false,
					target_closed: false,
					comments: 2,
					unpinned_source: false,
					subscriptions: 0,
					colliding_subscriptions: 0,
					colliding_notifications: 0,
					page_reactions: 0,
					colliding_page_reactions: 0,
					page_votes: 0,
					colliding_page_votes: 0,
					estimated_writes: 24,
					max_writes: 20000,
					exceeds_write_budget: false,
				},
			}),
		);
		await p2;
		expect(page.migratePreview?.from_slug).toBe("post-y");
		expect(page.migratePreview?.comments).toBe(2);
		expect(page.migrateBusy).toBe(false);
		page.migrate.confirmText = "post-c";
		expect(page.migrateExecuteDisabled).toBe(false);
		// Editing to_slug mismatches preview and disables execute.
		page.migrate.to_slug = "post-d";
		expect(page.migrateExecuteDisabled).toBe(true);
	});
});

describe("subscriptionRow + subscriptionsPrune", () => {
	it("confirms unsubscribe, updates status reactively, and runs prune-unconfirmed", async () => {
		const confirmSpy = vi.fn(() => true);
		globalThis.window.confirm = confirmSpy as typeof confirm;
		const calls: Array<{ url: string; body: string }> = [];
		globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
			calls.push({ url: String(url), body: String(init?.body ?? "") });
			if (String(url).includes("prune-unconfirmed")) {
				return okJson({ ok: true, deleted: 0, has_more: false });
			}
			return okJson({ ok: true, status: "unsubscribed" });
		}) as typeof fetch;

		const row = subscriptionRow();
		row.$root = makeRoot({ id: "sub1", status: "pending" });
		row.init();
		expect(row.canUnsubscribe).toBe(true);
		expect(row.canResend).toBe(true);

		await row.unsubscribe();
		expect(confirmSpy).toHaveBeenCalledTimes(1);
		expect(row.status).toBe("unsubscribed");
		expect(row.canUnsubscribe).toBe(false);
		expect(row.canResend).toBe(false);

		const prune = subscriptionsPrune();
		await prune.prune();
		expect(calls.some((c) => c.url === "/admin/api/subscriptions/prune-unconfirmed")).toBe(true);
		expect(prune.busy).toBe(false);
	});
});

describe("operatorTestEmail", () => {
	it("POSTs empty body and displays success or error state", async () => {
		globalThis.fetch = vi.fn(async () =>
			okJson({ ok: true, provider: "resend" }),
		) as typeof fetch;
		const comp = operatorTestEmail();
		await comp.send();
		expect(comp.statusText).toBe("Test email sent via resend.");
		expect(comp.hasStatus).toBe(true);
		expect(comp.hasError).toBe(false);
		expect(comp.busy).toBe(false);

		globalThis.fetch = vi.fn(async () =>
			new Response(JSON.stringify({ error: "email_send_failed", code: "unauthorized" }), {
				status: 502,
				headers: { "content-type": "application/json" },
			}),
		) as typeof fetch;
		await comp.send();
		expect(comp.hasError).toBe(true);
		expect(comp.statusText).toBe("");
		expect(comp.busy).toBe(false);
	});
});

describe("auditExport + csvEscapeCell", () => {
	it("neutralizes spreadsheet formulas and paginates multi-page exports", async () => {
		expect(csvEscapeCell("=CMD()")).toBe("'=CMD()");
		expect(csvEscapeCell("+1")).toBe("'+1");
		expect(csvEscapeCell("-1")).toBe("'-1");
		expect(csvEscapeCell("@SUM(A1)")).toBe("'@SUM(A1)");
		expect(csvEscapeCell("  =SUM(A1)")).toBe("'  =SUM(A1)");
		expect(csvEscapeCell("\nhello")).toBe('"\'\nhello"');
		expect(csvEscapeCell('a, "b"')).toBe('"a, ""b"""');
		expect(csvEscapeCell("plain")).toBe("plain");

		const cursors: Array<string | undefined> = [];
		globalThis.fetch = vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
			const b = JSON.parse(String(init?.body ?? "{}")) as { cursor?: string };
			cursors.push(b.cursor);
			if (!b.cursor) {
				return okJson({
					rows: [{ created_at: 1_700_000_000_000, action: "approve", reason: "=evil" }],
					next_cursor: "1700000000000|a1",
				});
			}
			return okJson({
				rows: [{ created_at: 1_700_000_001_000, action: "spam", reason: "ok" }],
				next_cursor: null,
			});
		}) as typeof fetch;

		const createdUrls: string[] = [];
		const origUrl = globalThis.URL;
		let capturedBlob: Blob | null = null;
		globalThis.URL = Object.assign(origUrl, {
			createObjectURL: (b: Blob) => {
				capturedBlob = b;
				createdUrls.push("blob:mock");
				return "blob:mock";
			},
			revokeObjectURL: () => {},
		});
		const origDoc = globalThis.document;
		globalThis.document = {
			...origDoc,
			createElement: () =>
				({
					href: "",
					download: "",
					click: () => {},
					remove: () => {},
				}) as unknown as HTMLElement,
			body: { appendChild: () => {} } as unknown as HTMLElement,
		} as unknown as Document;

		try {
			const comp = auditExport();
			comp.$root = makeRoot({ filters: { action: "approve" }, maxPages: 5 });
			comp.init();
			await comp.exportCsv();
			expect(cursors).toEqual([undefined, "1700000000000|a1"]);
			expect(comp.statusText).toBe("Exported 2 row(s)");
			expect(createdUrls).toHaveLength(1);
			const text = await (capturedBlob as unknown as Blob).text();
			expect(text).toContain("'=evil");
		} finally {
			globalThis.URL = origUrl;
			globalThis.document = origDoc;
		}
	});
});

describe("adminLogin", () => {
	it("verifies both event.origin and event.source === popup before reloading (closure handle)", () => {
		const reload = vi.fn();
		const popup = { closed: false } as unknown as Window;
		const other = { closed: false } as unknown as Window;
		const origLoc = globalThis.location;
		const origOpen = globalThis.window.open;
		const origSetInterval = globalThis.window.setInterval;
		const origSetTimeout = globalThis.window.setTimeout;
		globalThis.location = {
			origin: "https://comments.example.com",
			reload,
		} as unknown as Location;
		globalThis.window.open = vi.fn(() => popup) as typeof window.open;
		globalThis.window.setInterval = globalThis.setInterval;
		globalThis.window.setTimeout = globalThis.setTimeout;
		try {
			const comp = adminLogin();
			const openEv = {
				currentTarget: { dataset: { provider: "github" } },
			} as unknown as Event;
			comp.openProvider(openEv);
			expect(comp.busy).toBe(true);
			// Cross-origin popup must NOT live on reactive component state.
			expect("popup" in comp).toBe(false);

			// Wrong origin ignored
			comp.onAuthMessage({
				origin: "https://evil.example",
				source: popup,
				data: { type: "garrul:auth", ok: true },
			} as unknown as MessageEvent);
			expect(reload).not.toHaveBeenCalled();

			// Wrong source ignored
			comp.onAuthMessage({
				origin: "https://comments.example.com",
				source: other,
				data: { type: "garrul:auth", ok: true },
			} as unknown as MessageEvent);
			expect(reload).not.toHaveBeenCalled();

			// ok: false resets busy without reloading
			comp.onAuthMessage({
				origin: "https://comments.example.com",
				source: popup,
				data: { type: "garrul:auth", ok: false },
			} as unknown as MessageEvent);
			expect(reload).not.toHaveBeenCalled();
			expect(comp.busy).toBe(false);

			// Matching origin + source + ok: true reloads
			comp.openProvider(openEv);
			comp.onAuthMessage({
				origin: "https://comments.example.com",
				source: popup,
				data: { type: "garrul:auth", ok: true },
			} as unknown as MessageEvent);
			expect(reload).toHaveBeenCalledTimes(1);
		} finally {
			globalThis.location = origLoc;
			globalThis.window.open = origOpen;
			globalThis.window.setInterval = origSetInterval;
			globalThis.window.setTimeout = origSetTimeout;
		}
	});
});

describe("replyComposer polish + opbot copy buttons", () => {
	it("submits on Ctrl/Cmd+Enter, ignores IME composition, formats char count, and filters saved replies", () => {
		const comp = replyComposer();
		const sendSpy = vi.spyOn(comp, "send").mockResolvedValue(undefined);

		comp.body = "hello";
		expect(comp.charCountLabel).toBe("5 / 10,000");

		// IME composing must be ignored
		comp.onComposerKeydown({
			isComposing: true,
			ctrlKey: true,
			metaKey: false,
			key: "Enter",
			preventDefault: vi.fn(),
		} as unknown as KeyboardEvent);
		expect(sendSpy).not.toHaveBeenCalled();

		// Ctrl+Enter posts
		const prevent = vi.fn();
		comp.onComposerKeydown({
			isComposing: false,
			ctrlKey: true,
			metaKey: false,
			key: "Enter",
			preventDefault: prevent,
		} as unknown as KeyboardEvent);
		expect(prevent).toHaveBeenCalledTimes(1);
		expect(sendSpy).toHaveBeenCalledTimes(1);

		// Saved-reply search filters by title and body_md
		comp.replies = [
			{ id: "r1", title: "Welcome", body_md: "Hello friend", scope: "shared" },
			{ id: "r2", title: "Spam", body_md: "Removed for promo links", scope: "private" },
		];
		comp.replyQuery = "promo";
		expect(comp.filteredReplies.map((r) => r.id)).toEqual(["r2"]);
		comp.replyQuery = "nonexistent";
		expect(comp.emptyFilteredReplies).toBe(true);
	});

	it("copies custom toast text on copyIdBtn and link codes on telegramLink/discordLink", async () => {
		const writeText = vi.fn(async () => undefined);
		const origNav = globalThis.navigator;
		Object.defineProperty(globalThis, "navigator", {
			configurable: true,
			value: { clipboard: { writeText } },
		});
		try {
			const toasts: string[] = [];
			const btn = copyIdBtn();
			btn.$root = {
				dataset: { copy: "https://example.com/discord/interactions", toast: "Endpoint URL copied" },
			} as unknown as HTMLElement;
			btn.$dispatch = (_ev: string, d?: unknown) => {
				toasts.push((d as { text: string }).text);
			};
			await btn.copy();
			expect(writeText).toHaveBeenCalledWith("https://example.com/discord/interactions");
			expect(toasts).toContain("Endpoint URL copied");

			const tg = telegramLink();
			tg.code = "TG1234";
			await tg.copyCode();
			expect(writeText).toHaveBeenCalledWith("TG1234");

			const dc = discordLink();
			dc.code = "DC5678";
			await dc.copyCode();
			expect(writeText).toHaveBeenCalledWith("DC5678");
		} finally {
			Object.defineProperty(globalThis, "navigator", {
				configurable: true,
				value: origNav,
			});
		}
	});
});

describe("embedCopy inline snippet builder", () => {
	it("validates slugs against SLUG_RE, refuses invalid copies, and builds canonical/lazy snippets", async () => {
		const dispatched: Array<{ event: string; detail: unknown }> = [];
		const writeText = vi.fn(async () => {});
		const origNav = globalThis.navigator;
		Object.defineProperty(globalThis, "navigator", {
			configurable: true,
			value: { clipboard: { writeText } },
		});
		try {
			const comp = embedCopy();
			comp.$root = makeRoot({ origin: "https://comments.example.com" });
			comp.$dispatch = (event: string, detail?: unknown) => {
				dispatched.push({ event, detail });
			};
			comp.init();

			expect(comp.hasSlugError).toBe(false);
			expect(comp.snippet).toBe(
				'<div id="garrul" data-slug="YOUR_PAGE_SLUG" data-api="https://comments.example.com"></div>\n<script src="https://comments.example.com/embed.js" defer></script>',
			);

			// Invalid slugs (spaces, HTML chars, >200 chars) are rejected before copy.
			for (const bad of ["new post", 'my-post"><script>', "a".repeat(201)]) {
				comp.slug = bad;
				expect(comp.hasSlugError).toBe(true);
				expect(comp.slugError).toContain("Slug may only use");
				expect(comp.snippet).toContain('data-slug="YOUR_PAGE_SLUG"');
				expect(comp.snippet).not.toContain(bad);
				await comp.copy();
			}
			expect(writeText).not.toHaveBeenCalled();
			expect(dispatched).toHaveLength(3);
			expect((dispatched[0]!.detail as { kind: string }).kind).toBe("bad");

			comp.slug = "my-post/2026";
			comp.mode = "reactions";
			comp.lang = "de";
			comp.lazy = true;
			expect(comp.hasSlugError).toBe(false);
			const s = comp.snippet;
			expect(s).toContain('data-slug="my-post/2026"');
			expect(s).toContain('data-lang="de"');
			expect(s).toContain('data-mode="reactions"');
			expect(s).toContain("IntersectionObserver");
			expect(s).toContain('"https://comments.example.com/embed.js"');
			await comp.copy();
			expect(writeText).toHaveBeenCalledWith(s);
		} finally {
			Object.defineProperty(globalThis, "navigator", {
				configurable: true,
				value: origNav,
			});
		}
	});
});
