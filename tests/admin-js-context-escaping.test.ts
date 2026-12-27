/**
 * Admin UI: hostile IDs and user-authored strings interpolated into
 * `data-config` JSON attributes must round-trip cleanly through
 * HTML entity decode + JSON.parse without ever breaking out of the attribute
 * or injecting markup.
 */
import { describe, it, expect } from "vitest";
import type {
	AdminComment,
	SavedReply,
	User,
	WebhookEndpoint,
} from "../src/db/queries";
import { renderUsers } from "../src/admin-ui/pages/users";
import { renderQueue, type QueueFilters } from "../src/admin-ui/pages/queue";
import {
	renderWebhooksList,
	renderWebhookForm,
} from "../src/admin-ui/pages/webhooks";
import { renderSavedReplyForm } from "../src/admin-ui/pages/saved-replies";
import { renderCommentDetail } from "../src/admin-ui/pages/comment-detail";
import { renderUserDetail } from "../src/admin-ui/pages/user-detail";
import { renderDiscord } from "../src/admin-ui/pages/discord";
import { renderTelegram } from "../src/admin-ui/pages/telegram";
import { moderatorNotes } from "../src/admin-ui/components/moderator-notes";
import { replyComposer } from "../src/admin-ui/components/reply-composer";

const HOSTILE = `01H'+alert(1)+'<script>&"\\u2028\\u2029`;

const decodeEntities = (s: string): string =>
	s
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&");

const extractConfigs = (html: string): Record<string, unknown>[] => {
	const out: Record<string, unknown>[] = [];
	const re = /data-config="([^"]*)"/g;
	for (let m = re.exec(html); m !== null; m = re.exec(html)) {
		out.push(JSON.parse(decodeEntities(m[1] ?? "{}")) as Record<string, unknown>);
	}
	return out;
};

const mkUser = (over: Partial<User> = {}): User => ({
	id: HOSTILE,
	provider: "github",
	provider_id: "1",
	name: HOSTILE,
	email: "m@example.com",
	avatar_url: null,
	is_admin: false,
	is_banned: false,
	role: "user",
	created_at: 1_700_000_000_000,
	erased_at: null,
	...over,
});

const mkEndpoint = (over: Partial<WebhookEndpoint> = {}): WebhookEndpoint => ({
	id: HOSTILE,
	url: "https://example.com/hook",
	secret: null,
	events: null,
	adapter: "generic",
	enabled: true,
	fail_count: 0,
	disabled_at: null,
	created_at: 1_700_000_000_000,
	updated_at: 1_700_000_000_000,
	...over,
});

const mkReply = (over: Partial<SavedReply> = {}): SavedReply => ({
	id: HOSTILE,
	owner_id: "01HOWNER0000000000000000AB",
	title: "Welcome",
	body_md: "Thanks for commenting.",
	scope: "private",
	created_at: 1_700_000_000_000,
	updated_at: 1_700_000_000_000,
	...over,
});

const mkComment = (over: Partial<AdminComment> = {}): AdminComment => ({
	id: HOSTILE,
	post_slug: "hello",
	parent_id: null,
	user_id: HOSTILE,
	body_md: "hi",
	body_html: "<p>hi</p>",
	renderer_version: 1,
	status: "pending",
	ip_hash: null,
	user_agent: null,
	created_at: 1_700_000_000_000,
	edited_at: null,
	deleted_at: null,
	deleted_by: null,
	score_up: 0,
	score_down: 0,
	depth: 1,
	reply_count: 0,
	author_name: HOSTILE,
	author_email: null,
	author_avatar_url: null,
	author_provider: "github",
	author_is_admin: false,
	author_is_banned: false,
	pinned_at: null,
	as_staff: 0,
	post_title: HOSTILE,
	post_url: "https://example.com/hello",
	host: "example.com",
	...over,
} as AdminComment);

const expectNoRawMarkup = (html: string): void => {
	expect(html).not.toContain("<script>");
	expect(html).not.toContain("+alert(1)+'");
};

describe("data-config escaping across admin pages and components", () => {
	it("renderUsers round-trips a hostile id intact", () => {
		const html = renderUsers([mkUser()], "", null);
		expectNoRawMarkup(html);
		expect(extractConfigs(html)[0]?.id).toBe(HOSTILE);
	});

	it("renderWebhooksList and renderWebhookForm round-trip a hostile id intact", () => {
		const list = renderWebhooksList([mkEndpoint()], { active: false, url: "" });
		expectNoRawMarkup(list);
		expect(extractConfigs(list)[0]?.id).toBe(HOSTILE);

		const form = renderWebhookForm({ endpoint: mkEndpoint(), error: HOSTILE });
		expectNoRawMarkup(form);
		const cfg = extractConfigs(form)[0];
		expect(cfg?.action).toBe(`/admin/api/webhooks/${encodeURIComponent(HOSTILE)}`);
		expect(cfg?.error).toBe(HOSTILE);
	});

	it("renderSavedReplyForm round-trips a hostile id intact", () => {
		const html = renderSavedReplyForm({ existing: mkReply(), error: null });
		expectNoRawMarkup(html);
		const cfg = extractConfigs(html)[0];
		expect(cfg?.id).toBe(HOSTILE);
		expect(cfg?.action).toBe(`/admin/api/saved-replies/${encodeURIComponent(HOSTILE)}`);
	});

	it("moderatorNotes round-trips hostile target_id intact", () => {
		const html = moderatorNotes({
			target_kind: "user",
			target_id: HOSTILE,
			notes: [
				{
					id: HOSTILE,
					target_kind: "user",
					target_id: HOSTILE,
					author_id: "01HAUTHOR",
					author_name: "Mallory",
					body: "just a note",
					created_at: 1_700_000_000_000,
				},
			],
			viewerId: "01HAUTHOR",
			viewerIsAdmin: true,
		});
		expectNoRawMarkup(html);
		expect(extractConfigs(html)[0]?.target_id).toBe(HOSTILE);
	});

	it("replyComposer round-trips hostile commentId/authorName/postTitle intact", () => {
		const html = replyComposer({
			commentId: HOSTILE,
			modName: HOSTILE,
			authorName: HOSTILE,
			postTitle: HOSTILE,
		});
		expectNoRawMarkup(html);
		const cfg = extractConfigs(html)[0];
		expect(cfg?.commentId).toBe(HOSTILE);
		expect(cfg?.modName).toBe(HOSTILE);
		expect(cfg?.authorName).toBe(HOSTILE);
		expect(cfg?.postTitle).toBe(HOSTILE);
	});

	it("renderQueue, renderCommentDetail, renderUserDetail, renderDiscord, and renderTelegram round-trip hostile payloads", () => {
		const filters: QueueFilters = {
			status: "pending",
			q: "",
			post_slug: "",
			user_id: "",
			from: "",
			to: "",
			host: "",
			reported: false,
		};
		const queueHtml = renderQueue([mkComment()], filters, null);
		expectNoRawMarkup(queueHtml);
		const qCfg = extractConfigs(queueHtml).find((c) => Array.isArray(c.allIds)) as {
			allIds: string[];
			rowCtx: Record<string, { name: string; post: string }>;
		};
		expect(qCfg.allIds).toEqual([HOSTILE]);
		expect(qCfg.rowCtx[HOSTILE]?.name).toBe(HOSTILE);
		expect(qCfg.rowCtx[HOSTILE]?.post).toBe(HOSTILE);

		const cdHtml = renderCommentDetail(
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
			true,
			"Mod",
		);
		expectNoRawMarkup(cdHtml);
		expect(extractConfigs(cdHtml)[0]?.id).toBe(HOSTILE);
		expect(extractConfigs(cdHtml)[0]?.authorId).toBe(HOSTILE);

		const udHtml = renderUserDetail(
			{ user: mkUser(), comments: [], audit: [], next_cursor: null, reactions_received: 0 },
			mkUser({ id: "viewer", role: "admin", is_admin: true }),
		);
		expectNoRawMarkup(udHtml);
		expect(extractConfigs(udHtml)[0]?.userId).toBe(HOSTILE);

		const dcHtml = renderDiscord({
			configured: true,
			botTokenSet: true,
			publicKeySet: true,
			clientIdSet: true,
			endpointUrl: "https://example.com/discord/interactions",
			settings: {
				guildId: HOSTILE,
				modRoleId: "",
				adminRoleId: "",
				digestChannelId: "",
			},
			link: null,
		});
		expectNoRawMarkup(dcHtml);
		expect(((extractConfigs(dcHtml)[0]?.f ?? {}) as { guild_id?: string }).guild_id).toBe(HOSTILE);

		const tgHtml = renderTelegram({
			configured: true,
			webhookSecretSet: true,
			botUsername: HOSTILE,
			link: null,
		});
		expectNoRawMarkup(tgHtml);
		expect(extractConfigs(tgHtml)[0]?.botUsername).toBe(HOSTILE);
	});
});
