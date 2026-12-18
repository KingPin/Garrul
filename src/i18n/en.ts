export const en = {
	// Validation / API errors
	"err.body.required": "Comment body is required.",
	"err.body.too_long": "Comment is too long (max {max} characters).",
	"err.post.required": "Missing post identifier.",
	"err.post.invalid": "Invalid post identifier.",
	"err.parent.not_found": "Parent comment not found.",
	"err.parent.different_post": "Parent comment belongs to a different post.",
	"err.parent.too_deep":
		"This thread is nested too deeply. Reply further up the thread instead.",
	"err.name.required": "A display name is required.",
	"err.name.too_long": "Display name is too long (max {max} characters).",
	"err.name.reserved": "This name is not available for anonymous comments. Choose another name, or sign in.",
	"err.turnstile.required": "Spam check failed. Refresh and try again.",
	"err.turnstile.invalid": "Spam check failed. Refresh and try again.",
	"err.ratelimit": "Too many comments — slow down and try again in a moment.",
	"err.honeypot": "Comment rejected.",
	"err.origin.forbidden": "Request blocked: origin not allowed.",
	"err.session.expired": "Your session expired. Refresh and try again.",
	"err.edit.window_expired": "Edit window has expired.",
	"err.edit.not_author": "You can only edit your own comments.",
	"err.delete.not_author": "You can only delete your own comments.",
	"err.not_found": "Not found.",
	"err.banned": "Your account is banned.",
	"err.staff.forbidden": "Only signed-in staff can mark a comment as staff.",
	"err.thread_closed": "Comments are closed on this post.",
	"err.images.too_many": "A comment can include at most {max} images.",
	"err.images.not_yours": "An image in this comment isn't one of your uploads, or it has expired. Upload it again.",
	"err.images.conflict": "An image in this comment was just used in another comment. Upload it again.",
	"err.internal": "Something went wrong. Try again.",

	// Server-rendered UI strings.
	//
	// This block is deliberately small. Widget copy lives in
	// src/widget/strings.ts, not here — tsconfig.widget.json cannot import
	// this module, so the dependency is inverted and the server reads the
	// widget's table instead. A previous version of this file carried 14
	// `ui.*` keys "for widget templates" that the widget never imported while
	// it kept its own hardcoded twins; they were pure decoys and are gone.
	"ui.deleted": "[deleted]",
	// The "N comments" label /count.js writes into a host page's post list.
	"ui.comment_count": { one: "{count} comment", other: "{count} comments" },
	"ui.subscribe.pending": "Check your inbox to confirm your subscription.",
	"ui.subscribe.confirmed": "Subscription confirmed.",

	// The pages an emailed confirm/unsubscribe link lands on. Rendered in the
	// locale stored on the subscription — the reader arrived from a German mail,
	// so an English page here would be the same break the mail avoided. When no
	// row matches (expired or already-used token) there is nothing to read a
	// locale off, so those fall back to the request's.
	"ui.subscribe.link_expired": "Link expired or already used.",
	"ui.subscribe.confirmed_page":
		'You\'re confirmed for comment notifications on "{title}".',
	"ui.subscribe.already_unsubscribed":
		'You\'re already unsubscribed from comment notifications for "{title}".',
	"ui.subscribe.unsubscribed":
		'You\'re unsubscribed from comment notifications for "{title}".',
	"ui.subscribe.unsubscribe_confirm":
		'Unsubscribe from comment notifications for "{title}"?',
	"ui.subscribe.unsubscribe_cta": "Yes, unsubscribe me",
	"ui.subscribe.unsubscribe_note":
		"Nothing has changed yet — you stay subscribed until you confirm.",
	// The confirm link is POST-confirmed for the same reason unsubscribe is:
	// mail scanners prefetch every URL, and a GET that wrote confirmed
	// subscriptions nobody asked for.
	"ui.subscribe.confirm_prompt":
		'Turn on comment notifications for "{title}"?',
	"ui.subscribe.confirm_cta": "Yes, notify me",
	"ui.subscribe.confirm_note":
		"Nothing has changed yet — you won't get notifications until you confirm.",
	// The rest of the same page: everything else this address follows, so a
	// reader with twenty threads doesn't have to hunt down twenty emails.
	"ui.subscribe.manage_others":
		"This address also gets notifications for these threads:",
	"ui.subscribe.unsubscribe_row_cta": "Unsubscribe",
	"ui.subscribe.unsubscribe_all_cta": "Unsubscribe from all threads",
	"ui.subscribe.unsubscribed_all":
		"You're unsubscribed from comment notifications on every thread.",

	// Transactional email.
	//
	// Rendered in the locale the subscriber signed up in (subscriptions.locale),
	// not the operator default and not the locale of whoever triggered the send:
	// the reader chose a German page, so the mail that page produces is German.
	// Rows predating that column have no locale and render English.
	//
	// No markup in these values. The `{title}` var arrives at the render site
	// already HTML-escaped and already wrapped in whatever emphasis the layout
	// wants, so a translation cannot open a tag it fails to close.
	"email.confirm.subject": "Confirm your subscription to comments on {title}",
	"email.confirm.heading": "Confirm your subscription",
	"email.confirm.intro":
		"You're being asked to confirm a subscription to reply notifications for {title}.",
	"email.confirm.ignore":
		"If this wasn't you, ignore this email — without the confirmation click below, no further messages will be sent to this address for this thread.",
	"email.confirm.cta": "Confirm subscription",
	"email.confirm.paste": "Or paste this link into your browser:",
	"email.digest.subject": 'New replies on "{title}"',
	"email.digest.heading": {
		one: '{count} new comment on "{title}"',
		other: '{count} new comments on "{title}"',
	},
	"email.digest.permalink": "permalink",
	"email.digest.unsubscribe": "Unsubscribe from this thread",

	// Atom feed. Rendered with the operator's default locale, never the
	// requester's — the feed response is publicly cached (max-age=300), so
	// varying it per request would serve one reader's language to the next.
	"feed.title": "Comments on {title}",
	"feed.entry_title": "{author} commented",
	"feed.site_title": "Recent comments",

	// Telegram operator bot (admin-facing; shown in the bot chat, not in logs)
	"telegram.not_linked":
		"This Telegram account isn't linked. Open the admin panel → Telegram to link it.",
	"telegram.not_authorized": "Your account doesn't have moderation access.",
	"telegram.unknown_action": "Unknown or expired action.",
	"telegram.comment_not_found": "That comment no longer exists.",
	"telegram.action_applied": "✓ {action} applied",
	"telegram.reports_resolved": "✓ Resolved {count} report(s)",
	"telegram.author_banned": "✓ Banned the comment author",
	"telegram.ban_refused":
		"Not banned: that is you, or the last admin who can still sign in.",
	"telegram.link_ok":
		"✅ Linked to {name}. You'll get operator notifications and can moderate from here.",
	"telegram.link_invalid":
		"That link code is invalid or expired. Generate a fresh one in the admin panel.",
	"telegram.link_user_missing": "Linking failed: that operator account no longer exists.",
	"telegram.ratelimited": "Slow down a moment and try again.",
	"telegram.start_help":
		"Send /start &lt;code&gt; with a code from the admin Telegram page to link your operator account.",
} as const;

export type StringKey = keyof typeof en;
