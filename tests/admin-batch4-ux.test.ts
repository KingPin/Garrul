/**
 * Batch 4 regression tests (#14 Admin UX, #15 Operator Workflows, Webhook test & delivery log).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { AdminComment, User } from "../src/db/queries";
import { admin } from "../src/routes/admin";
import { renderCommentDetail } from "../src/admin-ui/pages/comment-detail";
import { renderDashboard, type DashboardData } from "../src/admin-ui/pages/dashboard";
import { renderQueue, type QueueFilters } from "../src/admin-ui/pages/queue";
import { renderUserDetail } from "../src/admin-ui/pages/user-detail";
import { renderUsers } from "../src/admin-ui/pages/users";
import { renderWebhooksList } from "../src/admin-ui/pages/webhooks";
import {
	FLAG_KEYS,
	NUMBER_KEYS,
	STRING_KEYS,
	TEXT_KEYS,
	stringDefault,
	type ResolvedFlags,
	type ResolvedNumbers,
	type ResolvedStrings,
	type ResolvedTexts,
} from "../src/lib/settings";
import { siteFeedCacheKey, treeCacheKey } from "../src/lib/tree-cache";
import type { Bindings } from "../src/index";
import { ADMIN_ID, ADMIN_SID, MOD_SID, adminHarness } from "./helpers/admin-sqlite";
import { installMockCaches, uninstallMockCaches } from "./helpers/mock-caches";

const mkUser = (over: Partial<User> = {}): User => ({
	id: "01HUSER0000000000000000001",
	provider: "github",
	provider_id: "1",
	name: "Reader",
	email: "r@example.com",
	avatar_url: null,
	is_admin: false,
	role: "user",
	is_banned: false,
	created_at: 1_700_000_000_000,
	erased_at: null,
	...over,
});

const mkComment = (over: Partial<AdminComment> = {}): AdminComment => ({
	id: "01HC0000000000000000000001",
	post_slug: "hello-world",
	parent_id: null,
	user_id: "01HUSER0000000000000000001",
	body_md: "Hello",
	body_html: "<p>Hello</p>",
	renderer_version: 3,
	status: "pending",
	ip_hash: "iphash",
	user_agent: "ua",
	created_at: 1_700_000_000_000,
	edited_at: null,
	deleted_at: null,
	deleted_by: null,
	as_staff: 0,
	pinned_at: null,
	depth: 0,
	author_name: "Reader",
	author_email: "r@example.com",
	author_provider: "github",
	author_avatar_url: null,
	author_is_admin: false,
	author_is_banned: false,
	post_title: "Hello World",
	post_url: "https://example.com/hello-world",
	host: "example.com",
	reply_count: 0,
	score_up: 1,
	score_down: 0,
	...over,
});

const emptyQueueFilters: QueueFilters = {
	status: "pending",
	q: "",
	post_slug: "",
	user_id: "",
	from: "",
	to: "",
	host: "",
	reported: false,
};

afterEach(() => {
	vi.unstubAllGlobals();
	uninstallMockCaches();
});

describe("#14 Admin UX", () => {
	it("renders Details -> link on every queue row and single Delete confirmation via data attributes", () => {
		const html = renderQueue([mkComment({ id: "c/special" })], emptyQueueFilters, null);
		expect(html).toContain('href="/admin/comments/c%2Fspecial">Details</a>');
		expect(html).toContain(
			'data-id="c/special" data-action="delete" data-toast="Deleted" @click="runRowAct($el.dataset, v => { busy = v; })"',
		);
		expect(html).toContain("confirm('Delete this comment?')");
	});

	it("filters done rows out of queue select-all and prunes completed ids from selected before bulk submit", () => {
		const html = renderQueue(
			[mkComment({ id: "c1" }), mkComment({ id: "c2" })],
			emptyQueueFilters,
			null,
		);
		const m = html.match(/<div class="card queue-card" x-data="([^"]+)"/);
		const rawAttr = m?.[1];
		if (!rawAttr) throw new Error("missing x-data");
		const decoded = rawAttr
			.replace(/&quot;/g, '"')
			.replace(/&#39;/g, "'")
			.replace(/&lt;/g, "<")
			.replace(/&gt;/g, ">")
			.replace(/&amp;/g, "&");

		let postedIds: string[] = [];
		const fn = new Function(
			"fetch",
			"confirm",
			`const self = Object.assign(${decoded}, {
				$dispatch(ev, detail) {
					if (ev === 'bulk-done') {
						detail.ids.forEach(i => { this.done[i] = true; });
						this.selected = this.selected.filter(i => !this.done[i]);
					}
				}
			});
			return self;`,
		);
		const scope = fn(
			(_url: string, init: { body: string }) => {
				postedIds = (JSON.parse(init.body) as { ids: string[] }).ids;
				return Promise.resolve({
					ok: true,
					json: async () => ({ touched: postedIds }),
				});
			},
			() => true,
		) as {
			selected: string[];
			done: Record<string, boolean>;
			liveIds(): string[];
			toggleAll(e: { target: { checked: boolean } }): void;
			$dispatch(ev: string, detail: { ids: string[] }): void;
			bulk(action: string): Promise<void>;
		};

		// Select all visible (2 rows)
		scope.toggleAll({ target: { checked: true } });
		expect(scope.selected).toEqual(["c1", "c2"]);
		expect(scope.liveIds()).toEqual(["c1", "c2"]);

		// Moderate c1 individually -> bulk-done fires -> c1 pruned from selected
		scope.$dispatch("bulk-done", { ids: ["c1"] });
		expect(scope.liveIds()).toEqual(["c2"]);
		expect(scope.selected).toEqual(["c2"]);

		// Select-all toggle after c1 is gone selects only remaining visible ID
		scope.toggleAll({ target: { checked: true } });
		expect(scope.selected).toEqual(["c2"]);

		return scope.bulk("approve").then(() => {
			expect(postedIds).toEqual(["c2"]);
		});
	});

	it("adds confirmations, error toasts, j.error surfacing, and hides self-Ban on users, user-detail, and comment-detail", () => {
		const viewer = mkUser({ id: ADMIN_ID, role: "admin", is_admin: true });
		const oauthTarget = mkUser({ id: "u-oauth", provider: "github", name: "OAuthUser" });
		const anonTarget = mkUser({ id: "u-anon", provider: "anon", name: "AnonUser" });

		const usersHtml = renderUsers([viewer, oauthTarget, anonTarget], "", null, viewer.id);
		expect(usersHtml).toContain("throw new Error(j.error || ('action failed: ' + r.status))");
		expect(usersHtml).toContain("$dispatch('toast',{text:e.message||'Action failed',kind:'bad'})");
		expect(usersHtml).toContain("CGNAT");
		// Self row must not emit a Ban button
		const selfRow = usersHtml.match(/<tr[\s\S]*?<\/tr>/g)?.[0] ?? "";
		expect(selfRow).not.toContain(">Ban<");

		const detailSelfHtml = renderUserDetail(
			{ user: viewer, comments: [], audit: [], next_cursor: null, reactions_received: 0 },
			viewer,
		);
		expect(detailSelfHtml).not.toContain(">Ban<");

		const detailOtherHtml = renderUserDetail(
			{ user: anonTarget, comments: [], audit: [], next_cursor: null, reactions_received: 0 },
			viewer,
		);
		expect(detailOtherHtml).toContain("CGNAT");
		expect(detailOtherHtml).toContain("Grant full admin role to this user?");
		expect(detailOtherHtml).toContain("throw new Error(j.error || ('action failed: ' + r.status))");

		const selfCommentDetail = renderCommentDetail(
			{
				comment: mkComment({ user_id: ADMIN_ID }),
				parent: null,
				replies: [],
				ip_siblings: [],
				user_recent: [],
				verdicts: [],
				reports: [],
				audit: [],
			},
			true,
			"Admin",
			[],
			ADMIN_ID,
		);
		expect(selfCommentDetail).not.toContain("Ban author");

		const otherCommentDetail = renderCommentDetail(
			{
				comment: mkComment({ user_id: "u-anon", author_provider: "anon", status: "spam" }),
				parent: null,
				replies: [],
				ip_siblings: [],
				user_recent: [],
				verdicts: [],
				reports: [],
				audit: [],
			},
			true,
			"Admin",
			[],
			ADMIN_ID,
		);
		expect(otherCommentDetail).toContain("Ban author");
		expect(otherCommentDetail).toContain("if (confirm('Delete this comment?'))");
		expect(otherCommentDetail).toContain("j.error || ('ban failed: ' + r.status)");
		// #15 fixes: reply composer hidden on spam + no "spamd" typo
		expect(otherCommentDetail).not.toContain("<h3>Reply</h3>");
		expect(otherCommentDetail).toContain("Marked as spam");
		expect(otherCommentDetail).not.toContain("spamd");
	});
});

describe("#15 Operator workflows", () => {
	it("gates admin-only links from moderators on dashboard, queue, and comment-detail", async () => {
		const dashData: DashboardData = {
			stats: {
				total_comments: 1,
				pending_comments: 0,
				spam_comments: 0,
				total_users: 1,
				banned_users: 0,
			},
			timeline: [],
			top_posts: [],
			top_commenters: [{ user_id: "u1", name: "TopUser", avatar_url: null, count: 3 }],
			oldest_pending: null,
			spam_rate: { total: 1, spam: 0 },
			by_host: [],
		};
		const env = {} as Bindings;
		const flags = Object.fromEntries(FLAG_KEYS.map((k) => [k, false])) as ResolvedFlags;
		const numbers = Object.fromEntries(NUMBER_KEYS.map((k) => [k, 0])) as ResolvedNumbers;
		const strings = Object.fromEntries(
			STRING_KEYS.map((k) => [k, stringDefault(k)]),
		) as ResolvedStrings;
		const texts = Object.fromEntries(TEXT_KEYS.map((k) => [k, ""])) as ResolvedTexts;

		const dashMod = renderDashboard(dashData, env, flags, numbers, strings, texts, false);
		expect(dashMod).not.toContain("/admin/settings");
		expect(dashMod).not.toContain("/admin/audit");
		expect(dashMod).not.toContain("/admin/users");
		const dashAdmin = renderDashboard(dashData, env, flags, numbers, strings, texts, true);
		expect(dashAdmin).toContain("/admin/settings");
		expect(dashAdmin).toContain("/admin/audit");
		expect(dashAdmin).toContain("/admin/users/u1");

		const qMod = renderQueue([mkComment()], emptyQueueFilters, null, new Map(), [], null, {}, "", { comment: {}, user: {} }, undefined, false, false);
		expect(qMod).not.toContain("/admin/users/");

		const cdMod = renderCommentDetail(
			{
				comment: mkComment(),
				parent: null,
				replies: [],
				ip_siblings: [],
				user_recent: [],
				verdicts: [],
				reports: [],
				audit: [],
			},
			false,
		);
		expect(cdMod).not.toContain("/admin/users/");
	});

	it("filters /admin/users by role, banned, and provider and preserves filters in pagers", async () => {
		const h = adminHarness();
		const run = (sql: string, ...args: unknown[]) =>
			h.sqlite.prepare(sql).run(...(args as never[]));
		for (let i = 1; i <= 55; i++) {
			const pad = String(i).padStart(2, "0");
			run(
				`INSERT INTO users (id, provider, provider_id, name, is_admin, role, is_banned, created_at)
				 VALUES (?, ?, ?, ?, 0, 'mod', ?, ?)`,
				`01HUFLT00000000000000000${pad}`,
				i % 2 === 0 ? "google" : "github",
				`pid-${i}`,
				`FilteredMod-${pad}`,
				i <= 52 ? 1 : 0,
				1000 + i,
			);
		}
		const page1 = await (
			await h.request("/admin/users?role=mod&banned=yes&provider=github")
		).text();
		expect(page1).toContain("FilteredMod-");
		expect(page1).not.toContain('selected>google<');
		const html = await (
			await h.request("/admin/users?role=mod&banned=yes")
		).text();
		expect(html).toContain('value="mod" selected');
		expect(html).toContain('value="yes" selected');
		expect(html).toContain("Next →");
		const nextHref = html.match(/href="([^"]*before=[^"]+)"/)?.[1]?.replace(/&amp;/g, "&");
		expect(nextHref).toContain("role=mod");
		expect(nextHref).toContain("banned=yes");
		const page2 = await (await h.request(nextHref!)).text();
		expect(page2).toContain("← First");
		expect(page2).toContain("role=mod&banned=yes");
	});

	it("renders <- First pager on cursor pages across queue, audit, subscriptions, and user-detail", async () => {
		const h = adminHarness();
		const run = (sql: string, ...args: unknown[]) =>
			h.sqlite.prepare(sql).run(...(args as never[]));
		run("INSERT INTO posts (slug, title, url, created_at) VALUES ('p', 'P', NULL, 1)");
		for (let i = 1; i <= 52; i++) {
			const n = String(i).padStart(2, "0");
			run(
				`INSERT INTO comments (id, post_slug, parent_id, user_id, body_md, body_html, renderer_version, status, created_at, depth)
				 VALUES (?, 'p', NULL, ?, 'body', '<p>b</p>', 3, 'pending', ?, 0)`,
				`01HC${n}`,
				ADMIN_ID,
				1000 + i,
			);
			run(
				`INSERT INTO subscriptions (id, post_slug, email, token, created_at, confirmed_at)
				 VALUES (?, 'p', ?, ?, ?, 1)`,
				`01HS${n}`,
				`s${n}@example.com`,
				`tok-${n}`,
				1000 + i,
			);
			run(
				`INSERT INTO audit_log (id, admin_id, action, target_kind, target_id, created_at)
				 VALUES (?, ?, 'approve', 'comment', ?, ?)`,
				`01HA${n}`,
				ADMIN_ID,
				`01HC${n}`,
				1000 + i,
			);
		}
		for (const path of ["/admin/queue", "/admin/audit", "/admin/subscriptions", `/admin/users/${ADMIN_ID}`]) {
			const p1 = await (await h.request(path)).text();
			expect(p1).not.toContain("← First");
			const nextHref = p1.match(/href="([^"]*before=[^"]+)"/)?.[1]?.replace(/&amp;/g, "&");
			expect(nextHref).toBeTruthy();
			const p2 = await (await h.request(nextHref!)).text();
			expect(p2).toContain("← First");
		}
	});

	it("resets import file input, offers Run import button, and busts tree + site feeds only on non-dry-run imports", async () => {
		const cache = installMockCaches();
		const h = adminHarness({ IP_HASH_SECRET: "test-import-secret" });
		const opHtml = await (await h.request("/admin/operator")).text();
		expect(opHtml).toContain("$event.target.value = ''");
		expect(opHtml).toContain("Run import");
		const xml = `<disqus>
  <thread dsq:id="t1"><link>https://example.com/imported-post</link><title>Imported</title></thread>
  <post dsq:id="p1">
    <message><![CDATA[<p>hello</p>]]></message>
    <createdAt>2026-01-01T00:00:00Z</createdAt>
    <isDeleted>false</isDeleted><isSpam>false</isSpam>
    <author><name>Ada</name><isAnonymous>true</isAnonymous></author>
    <thread dsq:id="t1" />
  </post>
</disqus>`;

		const treeKey = treeCacheKey("http://localhost/", "imported-post", "new", 25);
		const feedKey = siteFeedCacheKey("http://localhost/", "atom", "");
		await cache.put(treeKey, new Response("cached-tree"));
		await cache.put(feedKey, new Response("cached-feed"));

		const postXml = (dryRunFlag: string) =>
			new Hono<{ Bindings: Bindings }>()
				.route("/admin", admin)
				.request(
					"/admin/api/ops/import-disqus",
					{
						method: "POST",
						headers: {
							cookie: `__Host-garrul_sess=${ADMIN_SID}`,
							origin: "http://localhost",
							"content-type": "application/xml",
							"x-dry-run": dryRunFlag,
						},
						body: xml,
					},
					h.env as unknown as Record<string, unknown>,
					{ waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext,
				);

		// Dry run keeps caches intact
		const dryRes = await postXml("1");
		expect(dryRes.status).toBe(200);
		expect(await cache.match(treeKey)).toBeDefined();
		expect(await cache.match(feedKey)).toBeDefined();

		// Real import busts both tree cache and site feeds
		const realRes = await postXml("0");
		expect(realRes.status).toBe(200);
		expect(((await realRes.json()) as { plan: { new_comments: number } }).plan.new_comments).toBe(1);
		expect(await cache.match(treeKey)).toBeUndefined();
		expect(await cache.match(feedKey)).toBeUndefined();
	});

	it("clears site feeds first and caps per-slug cache busts at 25 on large imports", async () => {
		const cache = installMockCaches();
		const deletedUrls: string[] = [];
		const origDelete = cache.delete.bind(cache);
		cache.delete = async (req) => {
			deletedUrls.push(typeof req === "string" ? req : req.url);
			return origDelete(req);
		};

		const h = adminHarness({ IP_HASH_SECRET: "test-import-secret" });
		const threads = Array.from({ length: 30 }, (_, i) =>
			`<thread dsq:id="t${i}"><link>https://example.com/bulk-post-${i}</link><title>Post ${i}</title></thread>`,
		).join("\n");
		const posts = Array.from({ length: 30 }, (_, i) => `<post dsq:id="p${i}">
    <message><![CDATA[<p>hello ${i}</p>]]></message>
    <createdAt>2026-01-01T00:00:00Z</createdAt>
    <isDeleted>false</isDeleted><isSpam>false</isSpam>
    <author><name>Ada</name><isAnonymous>true</isAnonymous></author>
    <thread dsq:id="t${i}" />
  </post>`).join("\n");
		const xml = `<disqus>\n${threads}\n${posts}\n</disqus>`;

		const res = await new Hono<{ Bindings: Bindings }>()
			.route("/admin", admin)
			.request(
				"/admin/api/ops/import-disqus",
				{
					method: "POST",
					headers: {
						cookie: `__Host-garrul_sess=${ADMIN_SID}`,
						origin: "http://localhost",
						"content-type": "application/xml",
					},
					body: xml,
				},
				h.env as unknown as Record<string, unknown>,
				{ waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext,
			);
		expect(res.status).toBe(200);
		expect(((await res.json()) as { plan: { new_comments: number } }).plan.new_comments).toBe(30);

		const isSiteFeed = (u: string) => new URL(u).pathname.includes("/feed-site");
		const firstPerSlugIdx = deletedUrls.findIndex((u) => !isSiteFeed(u));
		const lastSiteFeedIdx = deletedUrls.reduce(
			(last, u, idx) => (isSiteFeed(u) ? idx : last),
			-1,
		);
		expect(lastSiteFeedIdx).toBeGreaterThanOrEqual(0);
		expect(firstPerSlugIdx).toBeGreaterThan(lastSiteFeedIdx);

		const bustedSlugs = new Set(
			deletedUrls
				.filter((u) => !isSiteFeed(u))
				.map((u) => new URL(u).searchParams.get("slug")),
		);
		expect(bustedSlugs.size).toBe(25);
		expect(deletedUrls.filter((u) => !isSiteFeed(u)).length).toBeLessThanOrEqual(25 * 4);
	});

	it("skips /tokens/verify on cached /admin/usage load and refreshes via ?refresh=1", async () => {
		const fetchSpy = vi.fn(async (url: string) => {
			if (url.includes("/tokens/verify")) {
				return new Response(JSON.stringify({ success: true, result: { status: "active" } }), { status: 200 });
			}
			return new Response(
				JSON.stringify({
					data: {
						viewer: {
							accounts: [
								{
									today: [],
									last30d: [],
									d1AnalyticsAdaptiveGroups: [],
									kvOperationsAdaptiveGroups: [],
									aiInferenceAdaptiveGroups: [],
								},
							],
						},
					},
				}),
				{ status: 200 },
			);
		});
		vi.stubGlobal("fetch", fetchSpy);

		const h = adminHarness({
			CF_API_TOKEN: "tok",
			CF_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
		});
		(h.env.TREE_CACHE as unknown as { store: Map<string, string> }).store.set(
			"cfusage:snapshot",
			JSON.stringify({
				asOf: Date.UTC(2026, 0, 2, 3, 4),
				workers: { ok: true, data: { today: 1, last30d: 2 } },
				d1: { ok: true, data: { reads_today: 3, writes_today: 4, storage_bytes: null } },
				kv: { ok: true, data: { reads_today: 5, writes_today: 6, storage_bytes: null } },
			}),
		);

		const cachedRes = await h.request("/admin/usage");
		expect(cachedRes.status).toBe(200);
		const cachedHtml = await cachedRes.text();
		expect(cachedHtml).toContain("/admin/api/usage/refresh");
		expect(cachedHtml).not.toContain('href="/admin/usage?refresh=1"');
		expect(fetchSpy).not.toHaveBeenCalled();

		// GET ?refresh=1 must NOT bypass the cached snapshot.
		const getRefreshRes = await h.request("/admin/usage?refresh=1");
		expect(getRefreshRes.status).toBe(200);
		expect(fetchSpy).not.toHaveBeenCalled();

		// Cross-origin POST must be rejected before hitting Cloudflare.
		const badOriginRes = await h.request("/admin/api/usage/refresh", {
			method: "POST",
			headers: { origin: "https://evil.example" },
		});
		expect(badOriginRes.status).toBe(403);
		expect(fetchSpy).not.toHaveBeenCalled();

		const refreshRes = await h.request("/admin/api/usage/refresh", {
			method: "POST",
			body: {},
		});
		expect(refreshRes.status).toBe(200);
		expect(await refreshRes.json()).toEqual({ ok: true });
		expect(fetchSpy).toHaveBeenCalled();

		// When KV put fails (e.g. daily write quota exhausted), return 503 instead
		// of claiming success and reloading a stale snapshot.
		const origPut = h.env.TREE_CACHE.put.bind(h.env.TREE_CACHE);
		h.env.TREE_CACHE.put = async () => {
			throw new Error("KV write limit exceeded");
		};
		const failRes = await h.request("/admin/api/usage/refresh", {
			method: "POST",
			body: {},
		});
		h.env.TREE_CACHE.put = origPut;
		expect(failRes.status).toBe(503);
		expect(await failRes.json()).toMatchObject({
			error: "cache_write_failed",
			message: expect.stringContaining("5 minutes"),
		});
	});

	it("renders webhook deliveries table and enforces admin gate, rate limit, stored URL, and audit on POST /api/webhooks/:id/test", async () => {
		installMockCaches();
		const targets: string[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) => {
				targets.push(url);
				return new Response("ok", { status: 202 });
			}),
		);

		const h = adminHarness();
		h.sqlite
			.prepare(
				`INSERT INTO webhook_endpoints (id, url, secret, events, adapter, enabled, created_at, updated_at)
				 VALUES ('w1', 'https://hooks.example.com/stored', 'whsec_0123456789abcdef', NULL, 'generic', 1, 1, 1)`,
			)
			.run();
		h.sqlite
			.prepare(
				`INSERT INTO webhook_deliveries (id, endpoint_id, event, payload, status, attempts, last_error, next_attempt_at, created_at, delivered_at)
				 VALUES ('d1', 'w1', 'comment.posted', '{}', 'giveup', 5, 'http_502', 0, 1000, NULL)`,
			)
			.run();

		const page = await (await h.request("/admin/webhooks")).text();
		expect(page).toContain("Send test");
		expect(page).toContain("Recent deliveries");
		expect(page).toContain("https://hooks.example.com/stored");
		expect(page).toContain("http_502");
		expect(page).toContain("giveup");

		// Ensure renderWebhooksList escapes delivery errors cleanly
		const escapedHtml = renderWebhooksList(
			[],
			{ active: false, url: "" },
			[
				{
					id: "d-xss",
					endpoint_id: "w1",
					endpoint_url: "https://hooks.example.com/stored",
					endpoint_adapter: "generic",
					event: "comment.posted",
					payload: "{}",
					status: "giveup",
					attempts: 2,
					last_error: "<script>alert(1)</script>",
					next_attempt_at: 0,
					created_at: 1000,
					delivered_at: null,
				},
			],
		);
		expect(escapedHtml).not.toContain("<script>alert(1)</script>");
		expect(escapedHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");

		// Mod blocked
		const modRes = await h.request("/admin/api/webhooks/w1/test", {
			method: "POST",
			body: { url: "https://evil.example/ssrf" },
			sid: MOD_SID,
		});
		expect(modRes.status).toBe(403);

		// Missing endpoint
		const missRes = await h.request("/admin/api/webhooks/nope/test", {
			method: "POST",
			body: {},
		});
		expect(missRes.status).toBe(404);

		// Admin test ignores any request URL and uses stored URL only; writes webhook.test audit row
		const okRes = await h.request("/admin/api/webhooks/w1/test", {
			method: "POST",
			body: { url: "https://evil.example/ssrf" },
		});
		expect(okRes.status).toBe(200);
		expect(await okRes.json()).toEqual({ ok: true, status: 202 });
		expect(targets).toEqual(["https://hooks.example.com/stored"]);

		const audit = h.sqlite
			.prepare("SELECT action, target_kind, target_id FROM audit_log WHERE action = 'webhook.test'")
			.get() as { action: string; target_kind: string; target_id: string } | undefined;
		expect(audit).toEqual({
			action: "webhook.test",
			target_kind: "webhook",
			target_id: "w1",
		});

		// Rate limit: 3 allowed per 30s -> 4th is 429 (1 miss + 1 ok = 2 consumed, 3rd ok, 4th 429)
		const r3 = await h.request("/admin/api/webhooks/w1/test", { method: "POST", body: {} });
		expect(r3.status).toBe(200);
		const r4 = await h.request("/admin/api/webhooks/w1/test", { method: "POST", body: {} });
		expect(r4.status).toBe(429);
	});
});
