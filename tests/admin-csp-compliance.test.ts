/**
 * Strict CSP & `@alpinejs/csp` compliance suite for every admin HTML page.
 *
 * Ensures no rendered admin document reintroduces inline styles, inline
 * executable scripts, inline DOM event handlers, `x-html`, unregistered
 * `x-data` names, CSP-incompatible Alpine expressions, or non-https avatars.
 */
import { describe, expect, it } from "vitest";
import type { Bindings } from "../src";
import { REGISTERED_ALPINE_NAMES } from "../src/admin-ui/alpine-names";
import { isHttpsUrl } from "../src/admin-ui/escape";
import { accessDeniedHtml, layout } from "../src/admin-ui/layout";
import { renderAbout } from "../src/admin-ui/pages/about";
import { renderAudit } from "../src/admin-ui/pages/audit";
import { renderCommentDetail } from "../src/admin-ui/pages/comment-detail";
import { renderDashboard } from "../src/admin-ui/pages/dashboard";
import { renderDiscord } from "../src/admin-ui/pages/discord";
import { renderOperator } from "../src/admin-ui/pages/operator";
import { renderPosts } from "../src/admin-ui/pages/posts";
import { renderQueue } from "../src/admin-ui/pages/queue";
import {
	renderSavedRepliesList,
	renderSavedReplyForm,
} from "../src/admin-ui/pages/saved-replies";
import { renderSettings } from "../src/admin-ui/pages/settings";
import { renderSubscriptions } from "../src/admin-ui/pages/subscriptions";
import { renderTelegram } from "../src/admin-ui/pages/telegram";
import {
	renderUsageDashboard,
	renderUsageSetup,
	renderUsageTokenError,
} from "../src/admin-ui/pages/usage";
import { renderUserDetail } from "../src/admin-ui/pages/user-detail";
import { renderUsers } from "../src/admin-ui/pages/users";
import {
	renderWebhookForm,
	renderWebhooksList,
} from "../src/admin-ui/pages/webhooks";
import { ADMIN_CSP } from "../src/admin-ui/styles";
import type { AdminComment, User } from "../src/db/queries";
import {
	FLAG_KEYS,
	NUMBER_KEYS,
	STRING_KEYS,
	TEXT_KEYS,
	type ResolvedFlags,
	type ResolvedNumbers,
	type ResolvedStrings,
	type ResolvedTexts,
	stringDefault,
} from "../src/lib/settings";
import { ownerLogin } from "../src/routes/admin-owner";

const REGISTERED = new Set<string>(REGISTERED_ALPINE_NAMES);

const adminUser: User = {
	id: "01HADMIN000000000000000000",
	provider: "github",
	provider_id: "adm1",
	name: "Admin User",
	email: "admin@example.com",
	avatar_url: "https://avatars.example.com/admin.png",
	is_admin: true,
	is_banned: false,
	role: "admin",
	created_at: 1_700_000_000_000,
	erased_at: null,
};

const sampleComment = (over: Partial<AdminComment> = {}): AdminComment => ({
	id: "01HCOM00000000000000000001",
	post_slug: "hello-world",
	post_title: "Hello World",
	post_url: "https://blog.example.com/hello-world",
	host: "blog.example.com",
	parent_id: null,
	user_id: "01HUSR00000000000000000001",
	body_md: "Hello **world**",
	body_html: "<p>Hello <strong>world</strong></p>",
	renderer_version: 1,
	status: "pending",
	as_staff: 0,
	ip_hash: null,
	user_agent: null,
	pinned_at: null,
	created_at: 1_700_000_000_000,
	edited_at: null,
	edited_by: null,
	deleted_at: null,
	deleted_by: null,
	score_up: 2,
	score_down: 1,
	depth: 0,
	reply_count: 1,
	author_name: "Alice",
	author_email: null,
	author_provider: "github",
	author_avatar_url: "https://avatars.example.com/alice.png",
	author_is_admin: false,
	author_is_banned: false,
	...over,
} as AdminComment);

const emptyFlags = Object.fromEntries(
	FLAG_KEYS.map((k) => [k, false]),
) as ResolvedFlags;
const emptyNumbers = Object.fromEntries(
	NUMBER_KEYS.map((k) => [k, 10]),
) as ResolvedNumbers;
const emptyStrings = Object.fromEntries(
	STRING_KEYS.map((k) => [k, stringDefault(k)]),
) as ResolvedStrings;
const emptyTexts = Object.fromEntries(
	TEXT_KEYS.map((k) => [k, ""]),
) as ResolvedTexts;
const sampleEnv = {
	ALLOWED_ORIGINS: "https://blog.example.com",
	PUBLIC_BASE_URL: "https://comments.example.com",
} as unknown as Bindings;

const wrap = (title: string, body: string): string =>
	layout(title, body, adminUser, {
		current: "v1.0.0",
		latest: "v1.1.0",
		behind: true,
		url: "https://example.com/release",
	}, { usage_link: true, telegram_link: true, activePath: "/admin" });

const renderAllPages = async (): Promise<Array<{ name: string; html: string }>> => {
	const ownerRes = await ownerLogin.request("/admin/owner", {}, sampleEnv);
	const ownerHtml = await ownerRes.text();
	const comment = sampleComment();
	const webhookEndpoint = {
		id: "wh1",
		url: "https://hooks.example.com/garrul",
		adapter: "generic" as const,
		events: ["comment.posted"],
		secret: "enc",
		enabled: true,
		fail_count: 3,
		disabled_at: 1_700_000_000_000,
		created_at: 1_700_000_000_000,
		updated_at: 1_700_000_000_000,
	};
	const savedReply = {
		id: "sr1",
		title: "Welcome",
		body_md: "Thanks {name}!",
		scope: "shared" as const,
		owner_id: adminUser.id,
		created_at: 1_700_000_000_000,
		updated_at: 1_700_000_000_000,
	};

	return [
		{
			name: "dashboard",
			html: wrap(
				"Dashboard",
				renderDashboard(
					{
						stats: {
							total_comments: 10,
							pending_comments: 2,
							spam_comments: 1,
							total_users: 5,
							banned_users: 1,
						},
						timeline: [{ day: "2026-05-01", count: 3 }],
						top_posts: [{ post_slug: "hello-world", title: "Hello", count: 3 }],
						top_commenters: [{ user_id: adminUser.id, name: "Admin", avatar_url: null, count: 3 }],
						oldest_pending: { id: comment.id, created_at: 1_700_000_000_000 },
						spam_rate: { total: 10, spam: 1 },
						by_host: [{ host: "blog.example.com", total: 10, pending: 2, spam: 1 }],
					},
					sampleEnv,
					emptyFlags,
					emptyNumbers,
					emptyStrings,
					emptyTexts,
				),
			),
		},
		{
			name: "queue",
			html: wrap(
				"Queue",
				renderQueue(
					[comment],
					{
						status: "pending",
						q: "",
						post_slug: "",
						user_id: "",
						from: "",
						to: "",
						host: "",
						reported: true,
					},
					"1700000000000|01HXX0",
					new Map(),
					["blog.example.com"],
					{ slug: "hello-world", closed: false },
					{ [comment.id]: 2 },
					"Admin User",
					{ comment: { [comment.id]: 1 }, user: { [comment.user_id]: 1 } },
					undefined,
					true,
					true,
					{ pending: 4, reported: 120 },
				),
			),
		},
		{
			name: "comment-detail",
			html: wrap(
				"Comment",
				renderCommentDetail(
					{
						comment,
						parent: sampleComment({ id: "01HPARENT", status: "approved" }),
						replies: [sampleComment({ id: "01HREPLY", parent_id: comment.id })],
						ip_siblings: [sampleComment({ id: "01HSIB" })],
						user_recent: [sampleComment({ id: "01HREC" })],
						verdicts: [{ id: "v1", comment_id: comment.id, source: "ai", verdict: "ham", score: 0.1, raw: "{}", created_at: 1_700_000_000_000 }],
						reports: [{ id: "r1", comment_id: comment.id, reporter_user_id: null, reporter_ip_hash: "ip", reason: "spam", status: "open", created_at: 1_700_000_000_000 }],
						audit: [{ id: "a1", admin_id: adminUser.id, admin_name: "Admin", action: "approve", target_kind: "comment", target_id: comment.id, reason: "ok", meta: null, created_at: 1_700_000_000_000 }],
					},
					true,
					"Admin User",
					[{ id: "n1", target_kind: "comment", target_id: comment.id, author_id: adminUser.id, author_name: "Admin", body: "Watch this", created_at: 1_700_000_000_000 }],
					adminUser.id,
				),
			),
		},
		{
			name: "users",
			html: wrap(
				"Users",
				renderUsers([adminUser], { q: "", role: "", banned: "", provider: "" }, "cursor", "other"),
			),
		},
		{
			name: "user-detail",
			html: wrap(
				"User",
				renderUserDetail(
					{
						user: { ...adminUser, id: "01HOTHER", role: "user", is_admin: false },
						comments: [comment],
						audit: [],
						reactions_received: 0,
						next_cursor: null,
					},
					adminUser,
					[],
				),
			),
		},
		{
			name: "posts",
			html: wrap(
				"Posts",
				renderPosts(
					[{ slug: "hello-world", title: "Hello", url: "https://blog.example.com/hello", closed: false, published_at: 1_700_000_000_000, created_at: 1_700_000_000_000 }],
					{ q: "", closed: "" },
					null,
					true,
				),
			),
		},
		{
			name: "subscriptions",
			html: wrap(
				"Subscriptions",
				renderSubscriptions(
					[{ id: "s1", post_slug: "hello-world", email: "a@example.com", token: "tok", confirm_token: null, confirmed_at: null, unsubscribed_at: null, last_notified_at: null, locale: "en", created_at: 1_700_000_000_000 }],
					{ q: "", post_slug: "", confirmed: "", unsubscribed: "", host: "" },
					null,
					["blog.example.com"],
				),
			),
		},
		{
			name: "audit",
			html: wrap(
				"Audit",
				renderAudit(
					[{ id: "a1", admin_id: adminUser.id, admin_name: "Admin", action: "approve", target_kind: "comment", target_id: comment.id, reason: "ok", meta: null, created_at: 1_700_000_000_000 }],
					{ admin_id: "", action: "", target_kind: "", target_id: "", from: "", to: "", host: "" },
					null,
					["approve"],
					["blog.example.com"],
				),
			),
		},
		{
			name: "webhooks-list",
			html: wrap(
				"Webhooks",
				renderWebhooksList([webhookEndpoint], { active: false, url: "" }, [{ id: "d1", endpoint_id: "wh1", endpoint_url: webhookEndpoint.url, endpoint_adapter: "generic", event: "comment.posted", payload: "{}", status: "pending", attempts: 2, last_error: "timeout", created_at: 1_700_000_000_000, delivered_at: null, next_attempt_at: 1_700_000_000_000 }]),
			),
		},
		{
			name: "webhooks-form",
			html: wrap("Edit webhook", renderWebhookForm({ endpoint: webhookEndpoint, error: null })),
		},
		{
			name: "saved-replies-list",
			html: wrap("Replies", renderSavedRepliesList([savedReply], adminUser, new Map())),
		},
		{
			name: "saved-replies-form",
			html: wrap("Edit reply", renderSavedReplyForm({ existing: savedReply, error: null, canChangeScope: true })),
		},
		{
			name: "settings",
			html: wrap("Settings", renderSettings(sampleEnv, emptyFlags, emptyNumbers, emptyStrings, emptyTexts)),
		},
		{
			name: "operator",
			html: wrap(
				"Operator",
				renderOperator({
					rerender: { current_version: 2, up_to_date: 10, stale: 3, oldest_version: 1 },
					retention: { retention_days: 90, enabled: true, comments_pending: 2, reports_pending: 1, comments_total: 10, ghosts_total: 0 },
					audit_retention: { retention_days: 180, enabled: true, pending: 5, total: 20, oldest: 1_700_000_000_000 },
					seed_demo_allowed: true,
				}),
			),
		},
		{
			name: "telegram",
			html: wrap(
				"Telegram",
				renderTelegram({
					configured: true,
					webhookSecretSet: true,
					botUsername: "garrul_bot",
					link: { linked_at: 1_700_000_000_000, digest: true },
					isAdmin: true,
				}),
			),
		},
		{
			name: "discord",
			html: wrap(
				"Discord",
				renderDiscord({
					configured: true,
					botTokenSet: true,
					publicKeySet: true,
					clientIdSet: true,
					endpointUrl: "https://comments.example.com/discord/interactions",
					settings: { guildId: "1", modRoleId: "2", adminRoleId: "3", digestChannelId: "4" },
					link: { linked_at: 1_700_000_000_000 },
				}),
			),
		},
		{
			name: "usage-dashboard",
			html: wrap(
				"Usage",
				renderUsageDashboard({
					asOf: 1_700_000_000_000,
					workers: { ok: true, data: { today: 100, last30d: 1000 } },
					d1: { ok: true, data: { reads_today: 500, writes_today: 10, storage_bytes: 4096 } },
					kv: { ok: true, data: { reads_today: 20, writes_today: 2, storage_bytes: 1024 } },
					ai: { ok: true, data: { neurons_today: 10, inferences_today: 5 } },
				}, [{ host: "blog.example.com", total: 10, pending: 2, spam: 1 }]),
			),
		},
		{
			name: "usage-setup",
			html: wrap("Usage", renderUsageSetup([{ host: "blog.example.com", total: 10, pending: 2, spam: 1 }])),
		},
		{
			name: "usage-token-error",
			html: wrap("Usage", renderUsageTokenError("invalid token", [])),
		},
		{
			name: "about",
			html: wrap("About", renderAbout([{ tag: "v1.0.0", name: "1.0.0", url: "https://example.com", publishedAt: "2026-01-01", bodyHtml: "<p>notes</p>" }])),
		},
		{
			name: "access-denied",
			html: accessDeniedHtml(403, "Forbidden"),
		},
		{
			name: "owner-login",
			html: ownerHtml,
		},
	];
};

const ALPINE_EXPR_ATTR_RE =
	/\s((?:x-(?:on:[^=\s>]+|bind:[^=\s>]+|show|text|model(?:\.[a-z]+)?|if|for|init)|[@:][a-zA-Z0-9._:-]+))="([^"]*)"/g;

const FORBIDDEN_EXPR_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
	{ label: "arrow function", re: /=>/ },
	{ label: "document global", re: /\bdocument\./ },
	{ label: "window global", re: /\bwindow\./ },
	{ label: "localStorage global", re: /\blocalStorage\b/ },
	{ label: "confirm()", re: /\bconfirm\s*\(/ },
	{ label: "fetch()", re: /\bfetch\s*\(/ },
	{ label: "JSON global", re: /\bJSON\./ },
	{ label: "template literal", re: /`/ },
	{ label: "spread operator", re: /\.\.\./ },
	{ label: "inline object literal", re: /\{[^}]*:[^}]*\}/ },
	{ label: "function keyword", re: /\bfunction\s*\(/ },
];

describe("ADMIN_CSP header", () => {
	it("forbids unsafe-eval, unsafe-inline, and data: images", () => {
		expect(ADMIN_CSP).toContain("script-src 'self' https://static.cloudflareinsights.com");
		expect(ADMIN_CSP).toContain("style-src 'self'");
		expect(ADMIN_CSP).toContain("img-src 'self' https:");
		expect(ADMIN_CSP).toContain("object-src 'none'");
		expect(ADMIN_CSP).not.toContain("'unsafe-eval'");
		expect(ADMIN_CSP).not.toContain("'unsafe-inline'");
		expect(ADMIN_CSP).not.toContain("data:");
	});
});

describe("isHttpsUrl avatar guard", () => {
	it("accepts only https:// URLs", () => {
		expect(isHttpsUrl("https://avatars.example.com/a.png")).toBe(true);
		expect(isHttpsUrl("HTTPS://avatars.example.com/a.png")).toBe(true);
		expect(isHttpsUrl("http://avatars.example.com/a.png")).toBe(false);
		expect(isHttpsUrl("javascript:alert(1)")).toBe(false);
		expect(isHttpsUrl("data:image/svg+xml,<svg/>")).toBe(false);
		expect(isHttpsUrl("//avatars.example.com/a.png")).toBe(false);
		expect(isHttpsUrl("")).toBe(false);
		expect(isHttpsUrl(null)).toBe(false);
	});

	it("omits non-https author avatars on queue, comment-detail, and user-detail", () => {
		const badAvatars = [
			"javascript:alert(1)",
			"data:image/png;base64,AAAA",
			"http://insecure.example.com/a.png",
		];
		for (const url of badAvatars) {
			const c = sampleComment({ author_avatar_url: url });
			const q = renderQueue(
				[c],
				{ status: "pending", q: "", post_slug: "", user_id: "", from: "", to: "", host: "", reported: false },
				null,
			);
			const cd = renderCommentDetail({
				comment: c,
				parent: null,
				replies: [],
				ip_siblings: [],
				user_recent: [],
				verdicts: [],
				reports: [],
				audit: [],
			});
			const ud = renderUserDetail(
				{ user: { ...adminUser, avatar_url: url }, comments: [], audit: [], reactions_received: 0, next_cursor: null },
				adminUser,
			);
			for (const html of [q, cd, ud]) {
				expect(html).not.toContain(`src="${url}"`);
			}
		}
	});
});

describe("every rendered admin page complies with strict CSP and @alpinejs/csp", () => {
	it("passes structural and directive checks on every page", async () => {
		const pages = await renderAllPages();
		expect(pages.length).toBeGreaterThanOrEqual(20);

		for (const { name, html } of pages) {
			// Strip HTML comments and raw markdown preview bodies shouldn't contain scripts
			expect(html, `${name}: inline style=`).not.toMatch(/\sstyle=/i);
			expect(html, `${name}: <style tag`).not.toMatch(/<style\b/i);
			expect(html, `${name}: x-html`).not.toMatch(/\bx-html\b/i);
			expect(html, `${name}: :style / x-bind:style`).not.toMatch(/(?:x-bind:|:)style\s*=/i);

			// No inline DOM event handlers (on*="...") outside data-* / x-on:* / @*
			const rawOnHandlers = [...html.matchAll(/(?<=\s)on[a-z]+\s*=/gi)].map((m) => m[0]);
			expect(rawOnHandlers, `${name}: inline event handlers`).toEqual([]);

			// Every <script> must be an external self-hosted asset or non-executable JSON
			const lowerHtml = html.toLowerCase();
			let scan = 0;
			while (scan < lowerHtml.length) {
				const openStart = lowerHtml.indexOf("<script", scan);
				if (openStart === -1) break;
				const nextChar = lowerHtml[openStart + 7] ?? "";
				if (nextChar !== ">" && !/\s/.test(nextChar)) {
					scan = openStart + 7;
					continue;
				}
				const openEnd = lowerHtml.indexOf(">", openStart + 7);
				if (openEnd === -1) throw new Error(`${name}: unterminated <script> open tag`);
				let closeStart = lowerHtml.indexOf("</script", openEnd + 1);
				while (closeStart !== -1) {
					const afterClose = lowerHtml[closeStart + 8] ?? "";
					if (afterClose === ">" || /\s/.test(afterClose)) break;
					closeStart = lowerHtml.indexOf("</script", closeStart + 8);
				}
				if (closeStart === -1) throw new Error(`${name}: missing </script> closing tag`);
				const closeEnd = lowerHtml.indexOf(">", closeStart + 8);
				if (closeEnd === -1) throw new Error(`${name}: unterminated </script> closing tag`);
				const attrs = html.slice(openStart + 7, openEnd);
				const body = html.slice(openEnd + 1, closeStart).trim();
				const isJson = /type="application\/json"/i.test(attrs);
				const hasAllowedSrc = /src="(?:\/admin\/assets\/admin-[a-f0-9]+\.js|\/admin\/owner\/app\.js)"/.test(attrs);
				expect(isJson || hasAllowedSrc, `${name}: disallowed <script${attrs}>`).toBe(true);
				if (hasAllowedSrc) {
					expect(body, `${name}: external script must have empty body`).toBe("");
				}
				scan = closeEnd + 1;
			}

			// Every x-data must be a bare registered identifier
			for (const m of html.matchAll(/\bx-data="([^"]*)"/g)) {
				const expr = m[1] ?? "";
				expect(
					/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(expr) && REGISTERED.has(expr),
					`${name}: unregistered or inline x-data="${expr}"`,
				).toBe(true);
			}

			// Scan Alpine directive expressions for CSP-incompatible JS constructs
			const htmlEntities: Record<string, string> = {
				"&amp;": "&",
				"&lt;": "<",
				"&gt;": ">",
				"&quot;": '"',
				"&#39;": "'",
			};
			for (const m of html.matchAll(ALPINE_EXPR_ATTR_RE)) {
				const attr = m[1] ?? "";
				const expr = (m[2] ?? "").replace(
					/&(?:amp|lt|gt|quot|#39);/g,
					(entity) => htmlEntities[entity] ?? entity,
				);
				for (const { label, re } of FORBIDDEN_EXPR_PATTERNS) {
					expect(
						re.test(expr),
						`${name}: forbidden ${label} in ${attr}="${expr}"`,
					).toBe(false);
				}
			}
		}
	});
});
