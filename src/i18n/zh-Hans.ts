/**
 * Simplified Chinese server strings. **Reviewed by @hotbob011, a native speaker, in PR #286; maintained by @hotbob011.**
 *
 * Reader-facing subscription pages, mail and feed entries are translated.
 * `err.*` is deliberately omitted so API errors continue to use the English
 * source strings, matching zh-Hant. Telegram and admin surfaces are
 * operator-facing and remain English by design.
 */
import type { LocaleTable } from "./index";

export const zhHans = {
	// Server-rendered UI strings
	"ui.deleted": "[已删除]",
	"ui.comment_count": { other: "{count} 条评论" },
	"ui.subscribe.pending": "请查收邮件以确认订阅。",
	"ui.subscribe.confirmed": "订阅已确认。",

	// Subscription confirmation and unsubscribe pages
	"ui.subscribe.link_expired": "链接已过期或已被使用。",
	"ui.subscribe.confirmed_page": "你已确认订阅“{title}”的评论通知。",
	"ui.subscribe.already_unsubscribed": "你已取消订阅“{title}”的评论通知。",
	"ui.subscribe.unsubscribed": "你已取消订阅“{title}”的评论通知。",
	"ui.subscribe.unsubscribe_confirm": "要取消订阅“{title}”的评论通知吗？",
	"ui.subscribe.unsubscribe_cta": "是，取消订阅",
	"ui.subscribe.unsubscribe_note": "尚未更改；确认之前你仍会收到通知。",
	"ui.subscribe.confirm_prompt": "要开启“{title}”的评论通知吗？",
	"ui.subscribe.confirm_cta": "是，通知我",
	"ui.subscribe.confirm_note": "尚未更改；确认之前你不会收到通知。",
	"ui.subscribe.manage_others": "此邮箱地址还订阅了以下讨论串的通知：",
	"ui.subscribe.unsubscribe_row_cta": "取消订阅",
	"ui.subscribe.unsubscribe_all_cta": "取消所有讨论串的订阅",
	"ui.subscribe.unsubscribed_all": "你已取消所有讨论串的评论通知。",

	// Transactional email
	"email.confirm.subject": "请确认订阅“{title}”的评论",
	"email.confirm.heading": "确认订阅",
	"email.confirm.intro": "有人请求订阅“{title}”的新评论通知，请确认此订阅。",
	"email.confirm.ignore":
		"如果这不是你本人的请求，请忽略这封邮件。除非点击下方的确认链接，否则我们不会再发送此讨论串的通知。",
	"email.confirm.cta": "确认订阅",
	"email.confirm.paste": "或者将此链接粘贴到浏览器中：",
	"email.digest.subject": "“{title}”有新评论",
	"email.digest.heading": { other: "“{title}”有 {count} 条新评论" },
	"email.digest.permalink": "永久链接",
	"email.digest.unsubscribe": "取消订阅此讨论串",

	// Atom feed
	"feed.title": "“{title}”的评论",
	"feed.entry_title": "{author} 发表了评论",
	"feed.site_title": "最新评论",
} satisfies LocaleTable;
