/**
 * /api/v1/comments — anonymous comment CRUD.
 *
 * M2 scope: anonymous-only path. OAuth (M5) will add a branch that skips
 * Turnstile + uses the session user_id instead of a ghost user.
 *
 * Routes:
 *   POST   /api/v1/comments              create
 *   GET    /api/v1/comments?slug=<slug>  list (flat; tree assembled M4)
 *   PATCH  /api/v1/comments/:id          edit (within edit_window_minutes)
 *   DELETE /api/v1/comments/:id          soft-delete (anonymous: same window)
 *
 * Auth:
 *   - Anonymous identity = ghost user keyed on hashed-IP (lib/db/queries.ts).
 *   - Session cookie holds user_id; cookie ⇒ KV-resolved ⇒ user_id check.
 *   - An anonymous author edits or deletes with the token their POST returned
 *     (lib/guest-edit.ts), never on the strength of the ghost's IP hash.
 *   - Anonymous POST requires Turnstile; rate-limited per-IP-hash. A signed-in
 *     POST is challenged too when the operator sets `turnstile_always`.
 *
 * Body is sanitized to HTML and stored alongside the raw markdown so the
 * sanitizer can be re-run via scripts/rerender.ts (renderer_version bump).
 */
import { type Context, Hono } from "hono";
import type { Bindings } from "../index";
import {
	adminInsertSpamVerdict,
	countDirectReplies,
	enqueueModeratorNotification,
	enqueueNotificationsForPost,
	getComment,
	getOrCreateCommentGhost,
	getPinnedThreadRef,
	getPost,
	getThreadCreatedAt,
	getThreadRootId,
	getUser,
	getUserVotesOnComments,
	editGuardStmt,
	insertCommentStmt,
	isIpHashBarred,
	isNameClaimed,
	isUserRole,
	listCommentsForThreads,
	listReactionsForComments,
	listThreadRefsForPost,
	listUserReactionsOnComments,
	parentLiveGuardStmt,
	softDeleteComment,
	TREE_ROW_LIMIT,
	TREE_SCAN_LIMIT,
	updateCommentBodyStmt,
	upsertPostStmt,
	COMMENT_SORTS,
	type Comment,
	type CommentSort,
	type SpamVerdictSource,
	type SpamVerdictValue,
	type TreeComment,
	type User,
} from "../db/queries";
import {
	attachGuardStmt,
	attachStmts,
	detachStmt,
	findOwnedAttachable,
	listCommentUploads,
} from "../db/uploads";
import { allowedPostUrl } from "../lib/cors";
import { isReservedName, MAX_NAME, nameKey, sanitizeDisplayName } from "../lib/display-name";
import { GUEST_EDIT_HEADER, signGuestEdit, verifyGuestEdit } from "../lib/guest-edit";
import { identiconSvg } from "../lib/identicon";
import { sanitizePostTitle } from "../lib/post-title";
import { clientIp, requireIpHash } from "../lib/ip-hash";
import { CURRENT_RENDERER_VERSION, renderMarkdownWithImages, validateBody } from "../lib/markdown";
import { checkRateLimit } from "../lib/ratelimit";
import { isActiveUser, requireActiveUser } from "../lib/active-user";
import { readSession } from "../lib/session";
import { turnstileAlwaysOn, verifyTurnstile } from "../lib/turnstile";
import { writeEvent } from "../lib/analytics";
import { fireWebhook } from "../lib/webhook";
import { imageOriginFor, MAX_IMAGES_PER_COMMENT } from "../lib/uploads";
import {
	loadNumbers,
	loadSettings,
	type ResolvedFlags,
	type ResolvedNumbers,
	type ResolvedStrings,
	type ResolvedTexts,
} from "../lib/settings";
import { compileBlocklist } from "../lib/spam/blocklist";
import { parsePublishedAt, resolveThreadOpen } from "../lib/thread";
import { bustTreeCache, TREE_CACHE_TTL, treeCacheKey } from "../lib/tree-cache";
import {
	cacheJson,
	jsonResponse,
	matchCache,
	tryWaitUntil,
} from "../lib/response-cache";
import { releaseDeletedImages } from "../lib/image-sweep";
import { log } from "../lib/log";
import {
	evaluateLocalHeuristics,
	isFirstComment,
	signFormTimestamp,
	verifyFormTimestamp,
} from "../lib/spam/heuristics";
import { checkSpam } from "../lib/spam";
import type { ClefModel } from "../lib/spam/workers-ai";
import type { CommentStatus } from "../db/queries";
import {
	buildTree,
	MAX_REPLY_DEPTH,
	type ReactionCount,
	type TreeAuthor,
	type TreeNode,
} from "../lib/tree";
import { FALLBACK_LOCALE, type Translator, tFor } from "../i18n";
import type { LocaleVars } from "../lib/locale";

type SessionVars = {
	userId: string | null;
	sessionId: string | null;
};

// D1 stores booleans as 0/1 INTEGER; we widen to a row type for `.first<…>()`
// and `.all<…>()` callsites that hit the users table directly, then convert
// at the boundary. (db/queries.ts has its own copy for its internal use.)
// `role` is widened to `string` because D1 returns the raw column value;
// we re-narrow at the boundary via isUserRole, falling back to "user" so a
// stale row with an unknown role can't crash the request.
type UserRow = Omit<User, "is_admin" | "is_banned" | "role"> & {
	is_admin: number;
	is_banned: number;
	role: string;
};

const rowToUser = (row: UserRow): User => ({
	...row,
	is_admin: row.is_admin === 1,
	is_banned: row.is_banned === 1,
	role: isUserRole(row.role) ? row.role : "user",
});

type Env = {
	Bindings: Bindings;
	Variables: SessionVars & LocaleVars;
};

const comments = new Hono<Env>();

/**
 * Exported for `GET /api/v1/bootstrap`, which embeds this route's tree and so
 * has to accept and reject exactly the same slugs — a divergence there would
 * mean the two boot paths disagree about which posts exist.
 */
export const SLUG_RE = /^[a-zA-Z0-9_\-./]{1,200}$/;
const HONEYPOT_FIELD = "website";

// Signed-in writes get their own, looser budget. Signing in is a real cost to
// an attacker and a real signal about a reader, so the anonymous 1-per-10s
// floor would be a usability tax on the people most likely to be having an
// actual conversation. It is still a ceiling: unthrottled is what let one
// throwaway OAuth account drain D1's daily write quota.
//
// Own `scope` per the limiter's contract — a config only applies to the bucket
// it is passed with, so sharing "comment" would mean these caps were enforced
// against stamps written under the anonymous budget.
const AUTHED_COMMENT_LIMITS = {
	short: { max: 3, windowSec: 10 },
	long: { max: 60, windowSec: 600 },
};

// Edits and deletes are cheaper than a post (no spam evaluation, no
// notification fan-out) but still cost a D1 write plus a cache bust and an
// outbound webhook each, and neither had any limit at all.
const MUTATE_COMMENT_LIMITS = {
	short: { max: 5, windowSec: 10 },
	long: { max: 100, windowSec: 600 },
};

/**
 * Who is asking to change comment `id`: a session, or the holder of the token
 * its anonymous POST returned. Returns the refusal when it is neither.
 *
 * Costs no D1 read, so an unauthenticated caller can't spend one and can't
 * probe which ids exist. No credential at all answers 401, not 403: a widget
 * that still shows the reader signed in reads it as a session lost elsewhere
 * and reloads, where a 403 reads as "not the author".
 *
 * A valid token wins over a session. Tokens are only ever minted for ghosts, so
 * the two can't both own the comment, and a reader who signs in a minute after
 * posting should still be able to fix what they posted before.
 */
type Editor = { guest: true } | { guest: false; userId: string };

const resolveEditor = async (
	c: Context<Env>,
	id: string,
	t: Translator,
): Promise<Editor | Response> => {
	const token = c.req.header(GUEST_EDIT_HEADER);
	if (token && (await verifyGuestEdit(c.env.JWT_SECRET, id, token))) return { guest: true };
	const session = await readSession(c);
	if (session) return { guest: false, userId: session.user_id };
	return token
		? c.json({ error: t("err.edit.not_author") }, 403)
		: c.json({ error: t("err.session.expired") }, 401);
};

/** Spend the shared edit/delete budget, per user or per ip_hash; refuse a banned guest. */
const mutateBudget = async (
	c: Context<Env>,
	editor: Editor,
	t: Translator,
): Promise<Response | null> => {
	let key = "";
	if (editor.guest) {
		const ipHash = await requireIpHash(c);
		if (ipHash instanceof Response) return ipHash;
		key = ipHash;
	}
	const rl = await checkRateLimit(c.req.url, editor.guest ? key : `user:${editor.userId}`, {
		scope: "comment-mutate",
		config: MUTATE_COMMENT_LIMITS,
		env: c.env,
	});
	if (!rl.ok) return c.json({ error: t("err.ratelimit") }, 429);
	// A ban covers the whole ip_hash, so it has to hold here as it does on POST.
	if (editor.guest && (await isIpHashBarred(c.env.DB, key))) {
		return c.json({ error: t("err.banned") }, 403);
	}
	return null;
};

/** The user an editor acts as on `comment`: a guest is the ghost that wrote it. */
const editorId = (editor: Editor, comment: Comment): string =>
	editor.guest ? comment.user_id : editor.userId;

type CreateBody = {
	slug?: string;
	parent_id?: string | null;
	name?: string;
	body?: string;
	turnstile_token?: string;
	post_title?: string | null;
	post_url?: string | null;
	/** Host page's real publish time (epoch ms or ISO), from data-published. */
	post_published?: number | string | null;
	form_ts?: string;
	[HONEYPOT_FIELD]?: string;
	/** Only a strict `true` counts; role-checked below. */
	as_staff?: unknown;
};

// Resolved edit window in ms. 0 minutes = editing disabled, and every caller
// compares an elapsed time against this, so a 0 window rejects unconditionally.
const editWindowMs = (numbers: ResolvedNumbers): number =>
	numbers.edit_window_minutes * 60_000;

const validName = (raw: string | undefined): { ok: true; name: string } | { ok: false; key: "err.name.required" | "err.name.too_long"; max?: number } => {
	// See src/lib/display-name.ts for what is stripped and why; a name that is
	// nothing but controls or invisible formatting comes back "" and is refused
	// as empty.
	const name = sanitizeDisplayName(raw ?? "");
	if (!name) return { ok: false, key: "err.name.required" };
	if (name.length > MAX_NAME) return { ok: false, key: "err.name.too_long", max: MAX_NAME };
	return { ok: true, name };
};

const serializeComment = (c: Comment, author: User) => {
	const isDeleted = c.status === "deleted";
	return {
		id: c.id,
		post_slug: c.post_slug,
		parent_id: c.parent_id,
		body_html: isDeleted ? "" : c.body_html,
		status: c.status,
		edited_at: c.edited_at,
		...(c.edited_by && !isDeleted ? { edited_by: c.edited_by } : {}),
		deleted_at: c.deleted_at,
		deleted_by: isDeleted ? c.deleted_by : null,
		created_at: c.created_at,
		...(c.as_staff === 1 && !isDeleted ? { staff: true as const } : {}),
		// No `is_admin` here either — see the TreeAuthor comment in lib/tree.ts.
		// This is the POST/PATCH echo of a single comment, but it's the same
		// public surface and the widget renders both through one code path.
		author: {
			id: author.id,
			name: author.name,
			provider: author.provider,
			avatar_svg: author.avatar_url ? null : identiconSvg(author.id),
			avatar_url: author.avatar_url,
		},
	};
};

/**
 * Mint a signed HMAC timestamp so the widget can prove how long the form was
 * displayed before submission. Verified server-side when both the resolved
 * `spam_honeypot_min_ms` setting is positive and `SPAM_FORM_TS_SECRET` is set.
 *
 * 404s when either is missing — the widget always asks for a token but
 * tolerates a missing one (the existing field-honeypot still applies),
 * and we don't want to expose an endpoint that signs tokens nothing
 * will ever check.
 */
comments.get("/form-token", async (c) => {
	const secret = c.env.SPAM_FORM_TS_SECRET;
	// Resolved, not raw env: an admin who turns honeypot timing on from the
	// Settings page needs this endpoint to start minting tokens immediately,
	// otherwise every submission arrives unsigned and the check it just enabled
	// flags nothing.
	const { spam_honeypot_min_ms: minMs } = await loadNumbers(c.env);
	if (!secret || minMs <= 0) {
		return c.json({ error: "not_found" }, 404);
	}
	const token = await signFormTimestamp(Date.now(), secret);
	return c.json({ token });
});

type PendingVerdict = {
	source: SpamVerdictSource;
	verdict: SpamVerdictValue;
	score: number | null;
	raw: Record<string, unknown> | null;
};

type SpamEvaluation = {
	status: CommentStatus;
	reasons: string[];
	verdicts: PendingVerdict[];
};

/**
 * Run the configured anti-spam signals against a candidate comment and
 * decide whether it goes in as `approved` or `pending`. The heuristic dials —
 * honeypot timing, link count, muted words, first-comment — are all runtime
 * settings (DB override > env > default) so an operator can
 * retune them from the Settings page while watching the queue; `SPAM_PROVIDER`
 * and the credentials stay deploy-time, and the `spam_provider_enabled` setting
 * can only pause that provider. Admins skip the check entirely.
 * Heuristics run first and short-circuit the (potentially paid) classifier call.
 *
 * Per-source verdicts are surfaced alongside the routing decision so the
 * caller can persist them to spam_verdicts once the comment id is known
 * (see persistVerdicts).
 */
const evaluateSpam = async (
	env: Bindings,
	flags: ResolvedFlags,
	numbers: ResolvedNumbers,
	texts: ResolvedTexts,
	strings: ResolvedStrings,
	author: User,
	bodyMd: string,
	postUrl: string | null,
	userAgent: string | null,
	formTs: string | undefined,
	// The form-timing heuristic is a submission-time signal. An edit has no
	// freshly-rendered form and therefore no token to verify, and a *missing*
	// token flags — so on that path the check has to be skipped rather than
	// silently marking every edit as a bot.
	opts: { skipFormTs?: boolean } = {},
): Promise<SpamEvaluation> => {
	if (author.is_admin) return { status: "approved", reasons: [], verdicts: [] };
	const reasons: string[] = [];
	const verdicts: PendingVerdict[] = [];
	const heuristicsRaw: Record<string, unknown> = {};
	const provider = flags.spam_provider_enabled ? env.SPAM_PROVIDER : undefined;

	const minMs = numbers.spam_honeypot_min_ms;
	if (minMs > 0 && env.SPAM_FORM_TS_SECRET && !opts.skipFormTs) {
		const v = await verifyFormTimestamp(
			formTs,
			env.SPAM_FORM_TS_SECRET,
			Date.now(),
			minMs,
		);
		heuristicsRaw.form_ts = { flag: v.flag, reason: v.reason ?? null };
		if (v.flag) reasons.push(v.reason ?? "form_ts");
	}

	// -1 = disabled; 0 flags any comment carrying a link.
	const linkThreshold = numbers.spam_link_threshold;
	const terms = compileBlocklist(texts.spam_blocklist);
	// Compute is_first_comment if either the moderate-on-first heuristic
	// or the classifier is enabled — classifiers use it as a feature even
	// when the operator hasn't asked us to auto-moderate on it.
	const moderateFirst = flags.spam_first_comment_moderate;
	const isFirst =
		moderateFirst || provider ? await isFirstComment(env.DB, author.id) : false;
	const local = evaluateLocalHeuristics({
		bodyMd,
		authorName: author.name,
		postUrl,
		isFirstComment: isFirst,
		linkThreshold,
		blocklistTerms: terms,
		firstCommentModerate: moderateFirst,
	});
	Object.assign(heuristicsRaw, local.heuristicsRaw);
	reasons.push(...local.reasons);

	if (Object.keys(heuristicsRaw).length > 0) {
		verdicts.push({
			source: "heuristics",
			verdict: reasons.length > 0 ? "spam" : "ham",
			score: null,
			raw: heuristicsRaw,
		});
	}

	// Skip the classifier call when a heuristic already flagged — the
	// outcome is already `pending` and the call may cost money/latency.
	if (reasons.length === 0 && provider) {
		const classifierVerdict = await checkSpam(
			env,
			{
				body_md: bodyMd,
				author_name: author.name,
				author_email: author.email,
				user_agent: userAgent,
				post_url: postUrl,
				is_first_comment: isFirst,
			},
			numbers.spam_ai_threshold,
			// parseStringSetting only ever returns a CLEF_MODELS entry.
			strings.spam_ai_model as ClefModel,
			texts.spam_decisions_model,
		);
		if (classifierVerdict) {
			// checkSpam returns a verdict only for a provider it knows.
			const source: SpamVerdictSource =
				provider === "akismet" || provider === "decisions"
					? provider
					: "workers-ai";
			verdicts.push({
				source,
				verdict: classifierVerdict.spam ? "spam" : "ham",
				score: classifierVerdict.score ?? null,
				raw: classifierVerdict.raw ?? null,
			});
			if (classifierVerdict.spam) {
				reasons.push(classifierVerdict.reason ?? "classifier");
			}
		}
	}

	return reasons.length > 0
		? { status: "pending", reasons, verdicts }
		: { status: "approved", reasons: [], verdicts };
};

/**
 * Fire-and-forget verdict persistence. Each row is independently swallowed
 * on error — a slow or broken D1 must never crash comment submission.
 */
const persistVerdicts = async (
	db: D1Database,
	commentId: string,
	verdicts: PendingVerdict[],
): Promise<void> => {
	for (const v of verdicts) {
		try {
			await adminInsertSpamVerdict(db, {
				comment_id: commentId,
				source: v.source,
				verdict: v.verdict,
				score: v.score,
				raw: v.raw,
			});
		} catch (err) {
			log.warn("spam.verdict.persist_failed", {
				source: v.source,
				error: String(err),
			});
		}
	}
};

/** A D1 batch aborted by one of the json('') guard statements. */
const isGuardError = (err: unknown): boolean => String(err).includes("malformed JSON");

type ImageCheck =
	| { error: null; body_html: string; keys: string[] }
	| { error: "err.images.too_many" | "err.images.not_yours"; args?: { max: number } };

/**
 * Render a comment body and check the bucket images it carries: at most
 * MAX_IMAGES_PER_COMMENT, each one the author's own and claimable for
 * `commentId` (null for a new comment). Rendering and ownership depend on the
 * env's image origin only, never on the upload flag.
 */
const checkImages = async (
	env: Bindings,
	userId: string,
	body: string,
	commentId: string | null,
	now: number,
): Promise<ImageCheck> => {
	const { html, keys } = renderMarkdownWithImages(body, { imageOrigin: imageOriginFor(env) });
	// Before the lookup, which would otherwise overrun D1's bound-parameter cap.
	if (keys.length > MAX_IMAGES_PER_COMMENT) {
		return { error: "err.images.too_many", args: { max: MAX_IMAGES_PER_COMMENT } };
	}
	if (
		keys.length > 0 &&
		(await findOwnedAttachable(env.DB, userId, keys, commentId, now)).length !== keys.length
	) {
		return { error: "err.images.not_yours" };
	}
	return { error: null, body_html: html, keys };
};

comments.post("/", async (c) => {
	// Shadows the module-level English `t` for the whole handler. Every error
	// below is rendered verbatim by the widget, so without this a German reader
	// gets a German widget and an English "comment is too long".
	const t = c.get("t") ?? tFor(FALLBACK_LOCALE);
	// One resolved-settings object for all three groups this handler needs;
	// the per-group helpers are thin views over the same memoized load.
	const { flags, numbers, strings, texts } = await loadSettings(c.env);
	if (!flags.comments_enabled) {
		return c.json({ error: "comments_disabled" }, 403);
	}

	const body = await c.req.json<CreateBody>().catch(() => null);
	if (!body) return c.json({ error: t("err.internal") }, 400);

	if (body[HONEYPOT_FIELD]) {
		return c.json({ error: t("err.honeypot") }, 400);
	}

	const slug = (body.slug ?? "").trim();
	if (!slug) return c.json({ error: t("err.post.required") }, 400);
	if (!SLUG_RE.test(slug)) return c.json({ error: t("err.post.invalid") }, 400);

	const bodyCheck = validateBody(body.body ?? "");
	if (!bodyCheck.ok) {
		const args = bodyCheck.max != null ? { max: bodyCheck.max } : undefined;
		return c.json({ error: t(bodyCheck.key, args) }, 400);
	}

	const session = await readSession(c);

	// Only a strict `true` asks for the staff marker — `"true"` or `1` from a
	// sloppy client is not a request. A caller with no session is refused here,
	// before any budget, siteverify or ghost upsert: a ghost row is keyed on the
	// IP hash alone, so if one were ever promoted, every anonymous poster behind
	// that address would inherit its role.
	const asStaff = body.as_staff === true;
	if (asStaff && !session) return c.json({ error: t("err.staff.forbidden") }, 403);

	// Anonymous path: name + Turnstile required on top of the rate limit.
	let author: User;
	const ipHash = await requireIpHash(c);
	if (ipHash instanceof Response) return ipHash;

	// Both identities get metered, and on each path the budget is spent AFTER
	// the free local validation but BEFORE anything that costs a quota — the
	// Turnstile siteverify fetch, the ghost upsert, the insert.
	//
	// The check used to live inside the `!session` branch below, and *after* the
	// siteverify call. Two consequences: a signed-in caller fell straight
	// through to the insert unthrottled, so one throwaway OAuth account could
	// burn D1's 100k daily row-writes in minutes (every accepted comment costs
	// upsertPost + insertComment + bustTreeCache plus one notification
	// row *per confirmed subscriber*); and the unauthenticated siteverify was
	// an unmetered outbound-fetch amplifier. Authentication raises the cost of
	// an attack; it doesn't remove the need for a ceiling.
	const enforceWriteBudget = async (): Promise<Response | null> => {
		const rl = await checkRateLimit(
			c.req.url,
			session ? `user:${session.user_id}` : ipHash,
			session
				? {
						scope: "comment-authed",
						config: AUTHED_COMMENT_LIMITS,
						env: c.env,
					}
				: { scope: "comment", env: c.env },
		);
		if (rl.ok) return null;
		writeEvent(c.env.ANALYTICS, "ratelimit.hit", {
			outcome: rl.reason ?? null,
			post_slug: slug,
		});
		return c.json({ error: t("err.ratelimit") }, 429);
	};

	// Siteverify for the token on this request. Returns an error response to
	// hand back, or null when the token checks out. Shared by both identity
	// paths: anonymous posts always come through here, signed-in ones only when
	// the operator opted into `turnstile_always`. Callers check token
	// *presence* themselves, before spending the write budget — see below.
	const verifyChallenge = async (): Promise<Response | null> => {
		// Turnstile binds the token to the hostname where the widget was
		// SOLVED. The widget renders inside our same-origin iframe at
		// GET /embed/turnstile-frame (the Shadow-DOM-dodging fix), so the
		// hostname Cloudflare stamps on the token is *this Worker's own
		// hostname* — not the embedding host page. Deriving expectedHostname
		// from the request URL is therefore correct here.
		let expectedHostname = new URL(c.req.url).hostname;
		// Cloudflare's "always passes" dev test keys return a fixed
		// data.hostname of "example.com" regardless of where the widget
		// actually rendered. Override under ENV=dev so local wrangler dev
		// (hostname=localhost) keeps exercising the hostname check.
		if (c.env.ENV === "dev") {
			expectedHostname = "example.com";
		}
		const rawClientIp = clientIp(c.req.raw);
		const ts = await verifyTurnstile(
			body.turnstile_token ?? "",
			c.env.TURNSTILE_SECRET,
			{
				// `remoteip` is optional to siteverify, and requireIpHash above
				// already refused the request if the edge header was missing
				// outside dev — so this only omits it on the local-dev path.
				...(rawClientIp ? { clientIp: rawClientIp } : {}),
				expectedHostname,
			},
		);
		if (!ts) return c.json({ error: t("err.turnstile.invalid") }, 400);
		return null;
	};

	if (!session) {
		// Name and token *presence* are checked first and deliberately cost
		// nothing: at 1 request per 10s, making a typo spend the caller's slot
		// would lock a legitimate reader out of their own retry.
		const nameCheck = validName(body.name);
		if (!nameCheck.ok) {
			const args = nameCheck.max != null ? { max: nameCheck.max } : undefined;
			// Only the empty-name refusal carries a code: a signed-in widget sends no
			// name, so this 400 is how it learns its session is gone.
			const code = nameCheck.key === "err.name.required" ? { code: "name_required" } : {};
			return c.json({ error: t(nameCheck.key, args), ...code }, 400);
		}

		if (!body.turnstile_token) {
			return c.json({ error: t("err.turnstile.required") }, 400);
		}

		const denied = await enforceWriteBudget();
		if (denied) return denied;

		// Before the challenge and the ghost insert: a banned IP typing a new
		// name would otherwise spend a siteverify call and add a users row on
		// every refused attempt. One banned name bars the whole IP.
		if (await isIpHashBarred(c.env.DB, ipHash)) {
			return c.json({ error: t("err.banned") }, 403);
		}

		// After the budget, so the account lookup can't be driven faster than
		// one post attempt per window; before the challenge, so a refused name
		// doesn't spend a siteverify call.
		if (
			isReservedName(texts.reserved_names, nameCheck.name) ||
			(await isNameClaimed(c.env.DB, nameKey(nameCheck.name)))
		) {
			return c.json({ error: t("err.name.reserved") }, 400);
		}

		const bad = await verifyChallenge();
		if (bad) return bad;

		author = await getOrCreateCommentGhost(c.env.DB, ipHash, nameCheck.name);
		// Same predicate as the signed-in branch below, so a ghost can't be
		// gated on a narrower rule than a session user. `resolveActor` documents
		// why the erased half can't currently fire on a ghost, and why running it
		// anyway is what keeps that true.
		if (!isActiveUser(author)) {
			return c.json({ error: t("err.banned") }, 403);
		}
	} else {
		// Signed-in posts skip the challenge by default. `turnstile_always`
		// opts out of that: the operator has decided an OAuth account is not
		// enough of a cost by itself. Presence is checked here, before the
		// budget, for the same reason as the anonymous path — a submit that
		// raced its own token shouldn't also cost the reader their next slot.
		const challenge = turnstileAlwaysOn(
			flags.turnstile_always,
			c.env.TURNSTILE_SITE_KEY,
			c.env.TURNSTILE_SECRET,
		);
		if (challenge && !body.turnstile_token) {
			return c.json({ error: t("err.turnstile.required") }, 400);
		}

		// Nothing else free to reject on this path — the session cookie is
		// already verified — so the budget gates the user lookup too.
		const denied = await enforceWriteBudget();
		if (denied) return denied;

		// The shared active-user gate, split so a session pointing at a row that
		// is simply gone still reports "session expired" rather than a ban
		// notice. This used to be an inline SELECT that listed its own columns
		// and only checked `is_banned` — it omitted `erased_at`, so an erased
		// user could keep posting for the up-to-a-minute it takes the session
		// revocation stamp to reach every colo, attributing new comments to an
		// identity whose name is now a placeholder. `getUser` selects the full
		// column set, and `isActiveUser` is the same predicate PATCH and DELETE
		// reach through `requireActiveUser`.
		const u = await getUser(c.env.DB, session.user_id);
		if (!u) return c.json({ error: t("err.session.expired") }, 401);
		if (!isActiveUser(u)) return c.json({ error: t("err.banned") }, 403);

		// Last, so a banned or vanished session doesn't spend an outbound
		// siteverify call on its way to a rejection.
		if (challenge) {
			const bad = await verifyChallenge();
			if (bad) return bad;
		}

		author = u;
	}

	// The staff marker is a claim about the author, so it is checked against
	// the resolved author row and never trusted from the body.
	if (asStaff && author.role !== "mod" && author.role !== "admin") {
		return c.json({ error: t("err.staff.forbidden") }, 403);
	}

	// Validate the supplied post_url: http(s) and on an ALLOWED_ORIGINS origin,
	// else null. Anything else (`javascript:`, `data:`, scheme-relative, an
	// unrelated host) is dropped so the permalink redirect cannot be used as
	// an open-redirect gadget. See allowedPostUrl for the reasoning.
	const postUrl = allowedPostUrl(body.post_url, c.env.ALLOWED_ORIGINS);
	// Thread acceptance gate. The global comments_enabled switch was checked at
	// the top; this also enforces the per-post manual close and the lazy
	// auto-close rules (sunset date / age). It runs before the parent lookup and
	// insert, so it covers replies as well as top-level comments. The widget's
	// closed-state UI is cosmetic — this is the authoritative gate.
	//
	// Crucially it runs against the EXISTING stored post BEFORE upsertPost, so a
	// crafted request that fails the gate can't mutate the post row as a side
	// effect (e.g. persist a bogus published_at to poison the close-anchor and
	// then 403). A post with no row yet is open unless a global/sunset rule says
	// otherwise, so synthesize a default-open post for the resolver in that case.
	const existing = await getPost(c.env.DB, slug);
	const threadState = resolveThreadOpen(
		existing ?? { closed: false, published_at: null, created_at: Date.now() },
		flags,
		numbers,
		Date.now(),
	);
	if (!threadState.open) {
		return c.json({ error: t("err.thread_closed") }, 403);
	}

	// Parent must exist, live on the same post, and leave room under the
	// nesting cap. Without the depth check an unbounded reply chain is
	// insertable, which makes the slug's comment tree permanently
	// un-renderable — see MAX_REPLY_DEPTH in src/lib/tree.ts.
	//
	// This runs BEFORE upsertPost for the same reason the thread gate above
	// does: everything upsertPost writes is caller-supplied and permanent, so a
	// request that is going to be rejected must not leave a trace. With the
	// upsert first, a reply naming a nonexistent (or foreign, or too-deep)
	// parent still got a 400 *and* stamped the post's title, url and
	// published_at — the write survived its own rejection, which also meant an
	// attacker could reach the upsert on any slug without ever passing the
	// checks that gate a real comment.
	let parent_id: string | null = null;
	let depth = 1;
	if (body.parent_id) {
		const parent = await getComment(c.env.DB, body.parent_id);
		if (!parent) return c.json({ error: t("err.parent.not_found") }, 400);
		// A hidden or deleted parent answers exactly like a missing one, so the
		// response is no oracle for moderation state. Without this a stale page
		// could reply under spam or a deleted comment, and the live reply would
		// keep the hidden/pruned row visible as a placeholder. The author of a
		// pending parent can see it, so they may.
		if (
			parent.status === "spam" ||
			parent.status === "deleted" ||
			(parent.status === "pending" && parent.user_id !== author.id)
		) {
			return c.json({ error: t("err.parent.not_found") }, 400);
		}
		if (parent.post_slug !== slug) {
			return c.json({ error: t("err.parent.different_post") }, 400);
		}
		parent_id = parent.id;
		depth = parent.depth + 1;
		if (depth > MAX_REPLY_DEPTH) {
			return c.json({ error: t("err.parent.too_deep") }, 400);
		}
	}

	// Rendered before upsertPost so a body refused for its images leaves no
	// trace, like the parent checks above. Ownership is checked on the keys the
	// renderer emitted, never a separate scan of the markdown.
	const now = Date.now();
	const images = await checkImages(c.env, author.id, bodyCheck.body, null, now);
	if (images.error) return c.json({ error: t(images.error, images.args) }, 400);
	const { body_html, keys } = images;

	const userAgent = c.req.header("user-agent") ?? null;
	const verdict = await evaluateSpam(
		c.env,
		flags,
		numbers,
		texts,
		strings,
		author,
		bodyCheck.body,
		postUrl,
		userAgent,
		body.form_ts,
	);
	if (verdict.reasons.length > 0) {
		log.info("spam.flagged", {
			reasons: verdict.reasons,
			post_slug: slug,
			provider: author.provider,
		});
	}

	// The one status every branch below keys on (notifications, analytics,
	// response), so nothing downstream can drift back to the verdict's.
	const finalStatus: CommentStatus =
		keys.length > 0 && flags.hold_image_comments && !author.is_admin ? "pending" : verdict.status;

	const insert = insertCommentStmt(c.env.DB, {
		post_slug: slug,
		parent_id,
		user_id: author.id,
		body_md: bodyCheck.body,
		body_html,
		renderer_version: CURRENT_RENDERER_VERSION,
		status: finalStatus,
		ip_hash: ipHash,
		user_agent: userAgent,
		depth,
		as_staff: asStaff,
	});
	const inserted = insert.comment;
	// The parent-live + slug guard, post upsert, comment insert, image attach,
	// and image guard all run in one atomic transaction: a deleted or moved
	// parent (e.g. concurrent post merge) rolls everything back without
	// recreating the old post row or detaching the reply.
	const guard = attachGuardStmt(c.env.DB, inserted.id, keys);
	const parentGuard = parent_id
		? parentLiveGuardStmt(c.env.DB, parent_id, author.id, slug)
		: null;
	const postStmt = upsertPostStmt(
		c.env.DB,
		slug,
		sanitizePostTitle(body.post_title),
		postUrl,
		parsePublishedAt(body.post_published),
		now,
	);
	if (!parentGuard && !guard) {
		await postStmt.run();
		await insert.stmt.run();
	} else {
		try {
			if (!parentGuard) {
				await postStmt.run();
			}
			await c.env.DB.batch([
				...(parentGuard ? [parentGuard, postStmt] : []),
				insert.stmt,
				...attachStmts(c.env.DB, author.id, inserted.id, keys, now),
				...(guard ? [guard] : []),
			]);
		} catch (err) {
			if (!isGuardError(err)) throw err;
			if (parent_id) {
				const latestParent = await getComment(c.env.DB, parent_id);
				if (
					!latestParent ||
					latestParent.status === "spam" ||
					latestParent.status === "deleted" ||
					(latestParent.status === "pending" && latestParent.user_id !== author.id)
				) {
					return c.json({ error: t("err.parent.not_found") }, 400);
				}
				if (latestParent.post_slug !== slug) {
					return c.json({ error: t("err.parent.different_post") }, 400);
				}
			}
			log.info("comment.images.conflict", { post_slug: slug, images: keys.length });
			return c.json({ error: t("err.images.conflict") }, 409);
		}
	}

	// Bust the cached first page. Older pages bypass cache, so there's
	// nothing else to invalidate. Pending comments don't appear in the
	// public tree but the cache key is the same; busting is still correct.
	// Hand over the settings resolved at the top rather than letting it read them
	// again — this runs after the insert, with the user waiting on the response.
	await bustTreeCache(c.env, c.req.url, slug, numbers);

	// Persist whichever spam signals ran. Fire-and-forget so a slow D1
	// write never adds latency to the user-visible POST. Mirror the
	// fanout pattern: without executionCtx (non-HTTP entry points), the
	// runtime can cancel orphan promises after the response settles, so
	// we await synchronously rather than lose verdict rows.
	if (verdict.verdicts.length > 0) {
		const persist = persistVerdicts(c.env.DB, inserted.id, verdict.verdicts);
		if (c.executionCtx) c.executionCtx.waitUntil(persist);
		else await persist;
	}

	writeEvent(c.env.ANALYTICS, "comment.posted", {
		post_slug: slug,
		provider: author.provider,
		outcome: finalStatus,
	});
	fireWebhook(c.env, c.executionCtx, {
		event: "comment.posted",
		comment_id: inserted.id,
		post_slug: slug,
		user_id: author.id,
		ts: inserted.created_at,
	});

	// Pending comments don't notify subscribers — admins approve first.
	if (finalStatus === "approved") {
		const fanout = (async () => {
			const count = await enqueueNotificationsForPost(
				c.env.DB,
				slug,
				inserted.id,
				author.email?.toLowerCase() ?? null,
			);
			log.info("notify.enqueued", { count, post_slug: slug });
		})();
		// Always wait for the enqueue to finish. With executionCtx, it
		// runs after the response is sent; without (vanishingly rare —
		// only non-HTTP entry points lack one), we'd otherwise lose
		// notification rows on cold isolates because the runtime can
		// cancel orphan promises after the response settles. A few
		// extra ms beats silent data loss.
		if (c.executionCtx) c.executionCtx.waitUntil(fanout);
		else await fanout;
	} else if (flags.moderator_email_enabled) {
		// The exact inverse of the branch above, and that is the whole design:
		// a comment either reaches readers or reaches the queue, so subscribers
		// and moderators are never notified about the same event. Gated on the
		// flag so an instance with moderator email off writes no rows at all
		// rather than filling a queue nothing drains.
		//
		// Same waitUntil-or-await reasoning as the fan-out: without an
		// executionCtx the runtime may cancel the promise once the response
		// settles, and a lost row here means a spam comment sits in the queue
		// with nobody told about it.
		const notify = enqueueModeratorNotification(c.env.DB, inserted.id, "pending");
		if (c.executionCtx) c.executionCtx.waitUntil(notify);
		else await notify;
	}

	// Beside the comment, not inside it: `comment` is the public shape every
	// reader gets, and this is for the browser that posted alone.
	const editToken =
		!session && numbers.edit_window_minutes > 0 && c.env.JWT_SECRET
			? { edit_token: await signGuestEdit(c.env.JWT_SECRET, inserted.id) }
			: {};
	return c.json({ comment: serializeComment(inserted, author), ...editToken }, 201);
});

/**
 * Builds a TreeAuthor map by loading every user referenced by `rows` in
 * one batch SELECT. Anonymous ghosts have no avatar_url, so the route
 * also fills in an inline identicon SVG so the widget doesn't need to
 * make a per-author request.
 */
/**
 * Chunk size for the author lookup. The `IN (…)` list scales with the number of
 * DISTINCT authors on a page, and D1 caps bound parameters per statement — one
 * busy thread of individually-named anonymous ghosts was enough to blow that
 * ceiling and 500 the whole comment list. Well under any plausible cap while
 * still keeping the round-trip count at one for an ordinary page.
 */
const AUTHOR_BATCH = 90;

const loadAuthors = async (
	db: D1Database,
	rows: TreeComment[],
): Promise<Map<string, TreeAuthor>> => {
	if (rows.length === 0) return new Map();
	const userIds = Array.from(new Set(rows.map((r) => r.user_id)));
	const stmts: D1PreparedStatement[] = [];
	for (let i = 0; i < userIds.length; i += AUTHOR_BATCH) {
		const batch = userIds.slice(i, i + AUTHOR_BATCH);
		const placeholders = batch.map(() => "?").join(",");
		stmts.push(
			db
				.prepare(
					// erased_at is selected because `.all<UserRow>()` is an unchecked
					// cast and UserRow declares it: omitting the column hands
					// `rowToUser` an undefined and produces a User that lies about its
					// own type. Nothing here reads it — TreeAuthor takes four fields —
					// but the next caller to reuse this row would get a value the
					// active-user gate reads as erased.
					`SELECT id, provider, provider_id, name, email, avatar_url,
					        is_admin, is_banned, role, created_at, erased_at
					 FROM users WHERE id IN (${placeholders})`,
				)
				.bind(...batch),
		);
	}
	const results =
		stmts.length === 1
			? [await stmts[0]!.all<UserRow>()]
			: await db.batch<UserRow>(stmts);
	const out = new Map<string, TreeAuthor>();
	for (const result of results) {
		for (const u of result.results ?? []) {
			const user = rowToUser(u);
			out.set(user.id, {
				id: user.id,
				name: user.name,
				provider: user.provider,
				avatar_url: user.avatar_url,
				avatar_svg: user.avatar_url ? null : identiconSvg(user.id),
			});
		}
	}
	return out;
};

export type ListPayload = {
	post: Awaited<ReturnType<typeof getPost>>;
	threads: TreeNode[];
	next_cursor: string | null;
	/**
	 * The sort this page was actually built in.
	 *
	 * The widget cannot work this out for itself on the first request: when it
	 * omits `?sort=`, the answer is the operator's `default_sort`, and on the
	 * bootstrap path the config section that would carry that setting arrives in
	 * the *same* response. Echoing the resolved sort lets the widget seed its
	 * selector and its load-more cursor from the reply it already has, instead of
	 * mounting in one order and correcting to another.
	 */
	sort: CommentSort;
	/** Whether the widget should show the composer (vs. a closed notice). */
	accepting_comments: boolean;
	/** Why the thread is closed, for the closed-notice copy; null if open. */
	closed_reason: string | null;
};

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * Chronological-sort cursor: `<created_at_ms>.<ulid>` of the last top-level
 * thread on the current page. The pair is the position; id alone is not,
 * because imported threads carry a fresh ULID over a historical created_at,
 * so id order and time order disagree for them (see listThreadRefsForPost).
 *
 * Shared by `new` and `old`, which differ only in which direction the query
 * reads it. The separator is `.` so it cannot be confused with the `top`
 * cursor's `:`.
 *
 * Re-encoded from the decoded value before use (page cursor and cache key), so
 * `0001003.X` and `1003.X` name one cache entry.
 */
type ChronoCursor = { created_at: number; id: string };
const CHRONO_CURSOR_RE = /^(-?\d{1,13})\.([0-9A-HJKMNP-TV-Z]{26})$/;
const decodeChronoCursor = (raw: string | null): ChronoCursor | null => {
	if (!raw) return null;
	const m = CHRONO_CURSOR_RE.exec(raw);
	if (!m || m[1] === undefined || m[2] === undefined) return null;
	const created_at = Number.parseInt(m[1], 10);
	if (!Number.isSafeInteger(created_at)) return null;
	return { created_at, id: m[2] };
};
const encodeChronoCursor = (c: ChronoCursor): string => `${c.created_at}.${c.id}`;

/**
 * Pre-2.27.0 chronological cursor: a bare ULID. Widgets loaded before the
 * server upgraded may still hold one. The route resolves it to the pair with
 * one PK lookup (getThreadCreatedAt) before touching the cache.
 */
const decodeLegacyCursor = (raw: string | null): string | null => {
	if (!raw) return null;
	return ULID_RE.test(raw) ? raw : null;
};

/**
 * `top`-sort cursor: `<score>:<ulid>` of the last thread on the current page.
 * `top` is ordered by (score DESC, id DESC) — a total order, since ULIDs are
 * unique — so the next page is everything ranked strictly after the cursor:
 * `score < cur.score || (score === cur.score && id < cur.id)`. Tie-breaking on
 * id (rather than created_at) keeps the cursor stable against ms collisions.
 *
 * Both cursors are re-encoded from the decoded value before use — as the page
 * cursor and as part of the cache key — so a cosmetically different spelling of
 * the same position can't mint a second cache entry.
 */
type TopCursor = { score: number; id: string };
const decodeTopCursor = (raw: string | null): TopCursor | null => {
	if (!raw) return null;
	const sep = raw.indexOf(":");
	if (sep <= 0) return null;
	const score = Number.parseInt(raw.slice(0, sep), 10);
	const id = raw.slice(sep + 1);
	if (!Number.isFinite(score) || !ULID_RE.test(id)) return null;
	return { score, id };
};

/**
 * Narrow a raw `?sort=` value to a known sort, or null when it names none.
 *
 * Null rather than a baked-in `"new"` because the caller — not this parser —
 * owns what "unspecified" means, and the answer is the operator's `default_sort`
 * setting. Shared by `/comments` and `/bootstrap` so the two cannot drift: they
 * must resolve the same request to the same sort, or bootstrap's tree stops
 * being byte-identical to the endpoint it composes.
 *
 * An *unknown* value collapses into the same null as an absent one, so a typo'd
 * `?sort=oldd` serves the operator's default rather than `new`. That is the
 * intent, not an oversight: the alternative renders the thread in an order the
 * operator explicitly didn't choose, which is exactly the hardcoded default
 * `default_sort` exists to remove. Nothing about it is hidden — the resolved
 * sort is echoed in the response and is what keys the cache entry, so a caller
 * can always see which order it actually got. Rejecting with a 400 would be the
 * other defensible answer; it is not taken because every other query parameter
 * on this route parses leniently, and a reader following a mangled link should
 * still see the thread.
 */
export const parseSortParam = (
	raw: string | null | undefined,
): CommentSort | null => {
	const value = (raw ?? "").trim();
	return (COMMENT_SORTS as readonly string[]).includes(value)
		? (value as CommentSort)
		: null;
};

/**
 * The sort to serve when the request didn't name one: the operator's
 * `default_sort` setting, with `top` coerced away when voting is off.
 *
 * The coercion is here rather than in the settings whitelist so the preference
 * survives the round trip — an operator who turns voting off temporarily gets
 * their chosen `top` back when they turn it on again, instead of finding the
 * setting silently rewritten to `new`. Without it, a `top` default on a
 * voting-off install orders every thread by a score column that is always zero,
 * which reads as "sorted at random" to the operator and has no visible cause.
 *
 * An *explicit* `?sort=top` is deliberately left alone: it is a deliberate act
 * by a caller who can see what they asked for, and the API has no reason to
 * second-guess it. This only decides what "no preference" means.
 */
export const resolveDefaultSort = (
	strings: ResolvedStrings,
	flags: ResolvedFlags,
): CommentSort => {
	const configured = parseSortParam(strings.default_sort) ?? "new";
	return configured === "top" && !flags.votes_enabled ? "new" : configured;
};

/**
 * The outcome of building one page of the comment tree.
 *
 * `cached` is a ready-to-send JSON body that came straight from the edge: no D1
 * read happened and there is nothing to store. Otherwise the caller gets the
 * assembled payload plus `store` — the cache key to write it under, or null when
 * this page must not be stored at all (see the invariants in `buildTreePage`).
 */
export type TreePageResult =
	| { cached: string }
	| { payload: ListPayload; store: Request | null };

/**
 * Render the given top-level threads as the list serves them: subtrees, authors,
 * reactions, the viewer's votes, then `buildTree`. Threads come back in the
 * builder's order (created_at ASC), and a thread pruned whole is simply absent.
 *
 * Shared by the list (via `buildTreePage`) and by DELETE, which answers with the
 * deleted comment's re-rendered thread so the widget can swap it in place. One
 * function is what keeps the two byte-identical.
 */
export const renderThreads = async (
	env: Bindings,
	rootIds: string[],
	viewerId: string | null,
	/** `show_deleted_placeholders`: keep every deleted comment as a placeholder
	 *  (leaf deletions included) rather than pruning it. */
	keepAllDeleted: boolean,
): Promise<{ threads: TreeNode[]; truncated: boolean }> => {
	const { rows, truncated } = await listCommentsForThreads(
		env.DB,
		rootIds,
		viewerId,
		keepAllDeleted,
	);
	// Engagement is loaded for these threads only. `rows` is every comment
	// listCommentsForThreads returned for them (top-level and replies), so ids
	// here are exactly what buildTree will render.
	const pageIds = rows.map((r) => r.id);
	const [authors, reactionRows, mineSet, myVotes] = await Promise.all([
		loadAuthors(env.DB, rows),
		listReactionsForComments(env.DB, pageIds),
		viewerId
			? listUserReactionsOnComments(env.DB, pageIds, viewerId)
			: Promise.resolve(new Set<string>()),
		viewerId
			? getUserVotesOnComments(env.DB, pageIds, viewerId)
			: Promise.resolve(new Map<string, -1 | 1>()),
	]);
	const reactionsById = new Map<string, ReactionCount[]>();
	for (const r of reactionRows) {
		const list = reactionsById.get(r.comment_id) ?? [];
		list.push({
			kind: r.kind,
			count: r.count,
			mine: mineSet.has(`${r.comment_id}|${r.kind}`),
		});
		reactionsById.set(r.comment_id, list);
	}

	const { threads } = buildTree(rows, authors, reactionsById, myVotes, {
		keepAllDeleted,
		viewerId,
	});
	return { threads, truncated };
};

/**
 * Build one page of the comment tree, including the edge-cache read and the
 * decision about whether the result may be written back.
 *
 * Shared by `GET /api/v1/comments` and `GET /api/v1/bootstrap` so both serve a
 * byte-identical tree from the SAME cache entry: bootstrap introduces no second
 * key, and `bustTreeCache` keeps covering both paths without knowing they exist.
 * Two invariants live here rather than in the callers, because a caller that
 * forgot either one would leak data or hand an attacker a cache amplifier:
 *
 *   - a signed-in viewer neither reads nor writes the shared entry (the payload
 *     carries their `my_vote`, reaction `mine` flags and own `pending` comments);
 *   - an empty non-first page is never stored.
 *
 * What the routes resolve differently — slug validation, locale, and *how* the
 * session and settings were obtained — stays with the routes.
 */
export const buildTreePage = async (
	env: Bindings,
	/** `c.req.url`; only its origin is used, to build the cache key. */
	reqUrl: string,
	opts: {
		slug: string;
		sort: CommentSort;
		/** Raw `?before=` value, decoded here so every sort normalizes alike. */
		beforeRaw: string | null;
		session: { sid: string; user_id: string } | null;
		flags: ResolvedFlags;
		numbers: ResolvedNumbers;
		/**
		 * Build from D1 and ignore any edge copy. Only `/bootstrap` sets it, and
		 * only on the second attempt: it has to *parse* the cached body to nest it
		 * in the envelope, so unlike `/comments` — which re-emits the bytes
		 * verbatim and never looks inside — it can discover an entry is corrupt.
		 * This is how it treats that as a miss rather than 500ing the mount.
		 */
		skipCache?: boolean;
	},
): Promise<TreePageResult> => {
	const { slug, sort, beforeRaw, session, flags, numbers } = opts;

	const topCursor = sort === "top" ? decodeTopCursor(beforeRaw) : null;
	// Chronological cursor: composite first; else a legacy bare ULID upgraded
	// with one PK lookup. This runs before the cache key is built so the key is
	// always the canonical composite spelling — a legacy spelling must not mint
	// a second entry for the same page. The lookup filters on slug and
	// top-level only, not status: a soft-deleted thread keeps its row, so its
	// id still resolves and the reader keeps their place. An unresolvable id
	// (wrong slug, a reply id, random probe) falls through to the first page,
	// which is one fixed key rather than one key per probe.
	let chrono: ChronoCursor | null = null;
	if (sort !== "top" && beforeRaw) {
		chrono = decodeChronoCursor(beforeRaw);
		if (!chrono) {
			const legacyId = decodeLegacyCursor(beforeRaw);
			if (legacyId) {
				const createdAt = await getThreadCreatedAt(env.DB, slug, legacyId);
				if (createdAt !== null) chrono = { created_at: createdAt, id: legacyId };
			}
		}
	}

	// Top-level threads per page, operator-tunable (DB > env > default 25),
	// clamped to [1,200] in the settings layer. `numbers` is also used below to
	// resolve the thread's accepting-comments state, and `flags` gates
	// deleted-comment placeholders — the caller reads both groups in one
	// `loadSettings`, since the per-group helpers would each `get` the same KV
	// entry.
	const pageSize = numbers.comments_per_page;

	// Cached at the edge (Cache API, not KV — see response-cache.ts) for
	// anonymous viewers only, keyed by sort AND page size so `top`/`new` and a
	// changed page size don't serve each other's slices. Signed-in viewers see
	// per-user my_vote / mine flags so they bypass the cache. Hit-rate stays
	// high on the public reader path, which dominates traffic.
	//
	// The cursor is part of the key rather than a reason to skip caching. It
	// used to be the latter, and because the old decoder only checked ULID
	// *shape*, ANY well-formed ULID in `?before=` disabled the cache and sent
	// the request to D1 — an unauthenticated, cache-bypassing read amplifier in
	// front of an unbounded query. Only the canonically re-encoded cursor goes
	// into the key, so garbage normalizes to the first page instead of minting a
	// key of its own.
	const cursorKey = topCursor
		? `${topCursor.score}:${topCursor.id}`
		: chrono
			? encodeChronoCursor(chrono)
			: null;
	const cacheReq = treeCacheKey(reqUrl, slug, sort, pageSize, cursorKey);
	const cacheable = !session;
	if (cacheable && !opts.skipCache) {
		const hit = await matchCache(cacheReq);
		// The caller re-emits this body WITHOUT the edge copy's public
		// Cache-Control: the widget fetches credentialed, and a browser-cached
		// anonymous page must never be reused for the same user after they sign in.
		if (hit) return { cached: await hit.text() };
	}

	// Pagination happens in SQL. One query picks this page's top-level threads
	// in the sort's own order; a second pulls just those threads' subtrees. The
	// old shape loaded EVERY comment on the slug — no LIMIT, full markdown
	// source and ip_hash included — built the whole tree, then sliced 25 threads
	// off the top in memory.
	//
	// A signed-in viewer additionally sees their own `pending` comments (so a
	// moderated post visibly landed); that predicate is pushed into both queries
	// rather than merged from a third, and those responses are uncached.
	// The pinned thread rides on the first page only (`cursorKey === null`).
	const viewerId = session?.user_id ?? null;
	const [post, refs, pinnedRef] = await Promise.all([
		getPost(env.DB, slug),
		listThreadRefsForPost(env.DB, slug, {
			sort,
			// One extra row, purely to learn whether a further page exists. Its
			// subtree is deliberately NOT fetched.
			limit: pageSize + 1,
			cursor: topCursor ?? chrono,
			viewer_id: viewerId,
		}),
		cursorKey === null
			? getPinnedThreadRef(env.DB, slug)
			: Promise.resolve(null),
	]);
	const pageRefs = refs.slice(0, pageSize);
	const more = refs.length > pageSize;
	const shownRefs = pinnedRef ? [pinnedRef, ...pageRefs] : pageRefs;

	// When the operator opts in, keep every deleted comment as a placeholder
	// (leaf deletions included) rather than pruning them. A toggle change is
	// reflected for anonymous viewers within the tree-cache TTL.
	const { threads: allThreads, truncated } = await renderThreads(
		env,
		shownRefs.map((r) => r.id),
		viewerId,
		flags.show_deleted_placeholders,
	);
	if (truncated) {
		log.warn("comments.page_truncated", {
			post_slug: slug,
			sort,
			threads: shownRefs.length,
			limit: TREE_ROW_LIMIT,
			scan_limit: TREE_SCAN_LIMIT,
		});
	}

	// SQL already ordered and sliced the threads; restore that order over the
	// builder's output, which always comes back created_at ASC. Replies stay
	// created_at ASC either way so threaded conversation reads top-down.
	const rank = new Map(shownRefs.map((r, i) => [r.id, i]));
	const page = allThreads.sort(
		(a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0),
	);

	// Cursor comes from the last thread SQL *selected*, not the last one
	// rendered. They differ when the builder pruned a tail thread (a deleted
	// comment whose whole subtree is also deleted), and using the rendered one
	// would re-scan the pruned thread on every subsequent page.
	const lastRef = pageRefs[pageRefs.length - 1];
	const next_cursor = more && lastRef
		? sort === "top"
			? `${lastRef.score}:${lastRef.id}`
			: encodeChronoCursor({ created_at: lastRef.created_at, id: lastRef.id })
		: null;

	// Whether new comments are accepted, so the widget can show the composer or a
	// closed notice. A post with no row yet (no comments posted) is open unless a
	// global/sunset rule says otherwise, so synthesize a default-open post for
	// the resolver in that case. Anonymous viewers may see this lag a sunset/age
	// flip by up to the tree-cache TTL — acceptable (the POST gate is exact).
	const threadState = resolveThreadOpen(
		post ?? { closed: false, published_at: null, created_at: Date.now() },
		flags,
		numbers,
		Date.now(),
	);
	const payload: ListPayload = {
		post,
		threads: page,
		next_cursor,
		sort,
		accepting_comments: threadState.open,
		closed_reason: threadState.reason ?? null,
	};

	// An empty cursor page is deliberately NOT stored. A well-formed composite
	// cursor (or a legacy ULID that resolves to one) is unvalidated against the
	// data and can simply match no thread, so caching those would let one
	// client mint unlimited distinct cache entries from a random-cursor loop.
	// An unresolvable legacy ULID never reaches this branch as a cursor page at
	// all: it fell through to `chrono === null` above, so `cursorKey` is null
	// and it is treated (and cached) as the first page instead. Real cursor
	// pages are bounded by the thread count.
	const storable = cacheable && (cursorKey === null || page.length > 0);
	return { payload, store: storable ? cacheReq : null };
};

comments.get("/", async (c) => {
	const t = c.get("t") ?? tFor(FALLBACK_LOCALE);
	const slug = (c.req.query("slug") ?? "").trim();
	if (!slug) return c.json({ error: t("err.post.required") }, 400);
	if (!SLUG_RE.test(slug)) return c.json({ error: t("err.post.invalid") }, 400);

	const session = await readSession(c);
	// One read rather than three per-group ones: this route needs flags, numbers
	// and strings, and they share one memoized load.
	const { flags, numbers, strings } = await loadSettings(c.env);

	// Settings first, then the sort — an absent `?sort=` means "whatever the
	// operator configured", which isn't known until they're resolved.
	const sort =
		parseSortParam(c.req.query("sort")) ?? resolveDefaultSort(strings, flags);

	const built = await buildTreePage(c.env, c.req.url, {
		slug,
		sort,
		beforeRaw: c.req.query("before") ?? null,
		session,
		flags,
		numbers,
	});
	// Re-emit an edge hit WITHOUT its public Cache-Control — see buildTreePage.
	if ("cached" in built) return jsonResponse(built.cached);

	// Write-through to the edge cache; the put runs after the response when an
	// ExecutionContext is available (real requests), else inline.
	if (built.store) {
		return cacheJson(
			built.store,
			JSON.stringify(built.payload),
			TREE_CACHE_TTL,
			tryWaitUntil(c),
		);
	}

	return c.json(built.payload);
});

/**
 * Return the raw markdown source of a comment so the widget's edit form can
 * prefill with what the author originally typed. The tree endpoint only ships
 * `body_html`; round-tripping an edit needs `body_md`. Gated identically to the
 * PATCH below (author-only, within the edit window) since it's the same
 * authorization surface — only the author, only while still editable.
 */
comments.get("/:id/source", async (c) => {
	const t = c.get("t") ?? tFor(FALLBACK_LOCALE);
	const id = c.req.param("id");

	// Session before the lookup, matching PATCH. The other order answered 404
	// for an unknown id and 403 for a real one, so an unauthenticated caller
	// could probe which comment ids exist. A signed-in caller can still tell
	// "someone else's comment" (403) from "no such comment" (404), which is the
	// same shape PATCH has and a far weaker signal: it costs a session and a
	// guess at a 128-bit ULID.
	const editor = await resolveEditor(c, id, t);
	if (editor instanceof Response) return editor;

	const existing = await getComment(c.env.DB, id);
	if (!existing) return c.json({ error: t("err.not_found") }, 404);
	if (editorId(editor, existing) !== existing.user_id) {
		return c.json({ error: t("err.edit.not_author") }, 403);
	}

	// Only what PATCH would accept an edit to. Without this the form could
	// prefill from a comment the author can no longer edit — and, for `spam`,
	// the 200 disclosed the quarantine that PATCH deliberately hides behind 404.
	if (existing.status !== "approved" && existing.status !== "pending") {
		return c.json({ error: t("err.not_found") }, 404);
	}
	if (existing.edited_by === "moderator") {
		return c.json(
			{
				error: "This comment was edited by a moderator and cannot be modified.",
				code: "redacted_by_moderator",
			},
			403,
		);
	}

	const numbers = await loadNumbers(c.env);
	if (Date.now() - existing.created_at > editWindowMs(numbers)) {
		return c.json({ error: t("err.edit.window_expired") }, 403);
	}

	return c.json({ body_md: existing.body_md });
});

comments.patch("/:id", async (c) => {
	const t = c.get("t") ?? tFor(FALLBACK_LOCALE);
	const id = c.req.param("id");

	// Credential and rate limit before the comment lookup, so an
	// unauthenticated or over-budget caller can't spend a D1 read per request.
	// (This also stops the handler answering 404-vs-403 to callers who aren't
	// signed in at all, which leaked whether a given comment id exists.)
	const editor = await resolveEditor(c, id, t);
	if (editor instanceof Response) return editor;
	const denied = await mutateBudget(c, editor, t);
	if (denied) return denied;

	// Editing was the one write path a banned user kept: POST checks is_banned,
	// this didn't, so anything already inside the edit window could be rewritten
	// into whatever they liked. The row doubles as the author for the spam pass
	// and the response below — same user, since only the author may edit.
	// A guest's row is the comment's own, so it can only be read after it.
	let author = editor.guest ? null : await requireActiveUser(c.env.DB, editor.userId);
	if (!editor.guest && !author) return c.json({ error: t("err.banned") }, 403);

	const existing = await getComment(c.env.DB, id);
	if (!existing) return c.json({ error: t("err.not_found") }, 404);

	if (editor.guest) author = await requireActiveUser(c.env.DB, existing.user_id);
	if (!author) return c.json({ error: t("err.banned") }, 403);
	if (author.id !== existing.user_id) {
		return c.json({ error: t("err.edit.not_author") }, 403);
	}

	// Only a live comment is editable. `deleted` and `spam` answer 404 like a
	// missing row rather than confirming what a moderator did with it.
	if (existing.status !== "approved" && existing.status !== "pending") {
		return c.json({ error: t("err.not_found") }, 404);
	}
	if (existing.edited_by === "moderator") {
		return c.json(
			{
				error: "This comment was edited by a moderator and cannot be modified.",
				code: "redacted_by_moderator",
			},
			403,
		);
	}

	// Same single read as the POST path: the edit window needs `numbers`, and the
	// spam re-run below needs `flags` and `texts`, all from one KV entry.
	const { flags, numbers, strings, texts } = await loadSettings(c.env);
	if (!flags.comments_enabled) {
		return c.json({ error: "comments_disabled" }, 403);
	}
	if (Date.now() - existing.created_at > editWindowMs(numbers)) {
		return c.json({ error: t("err.edit.window_expired") }, 403);
	}

	const now = Date.now();
	const post = await getPost(c.env.DB, existing.post_slug);
	const threadState = resolveThreadOpen(
		post ?? { closed: false, published_at: null, created_at: now },
		flags,
		numbers,
		now,
	);
	if (!threadState.open) {
		return c.json({ error: t("err.thread_closed") }, 403);
	}

	const body = await c.req.json<{ body?: string }>().catch(() => null);
	if (!body) return c.json({ error: t("err.internal") }, 400);
	const bodyCheck = validateBody(body.body ?? "");
	if (!bodyCheck.ok) {
		const args = bodyCheck.max != null ? { max: bodyCheck.max } : undefined;
		return c.json({ error: t(bodyCheck.key, args) }, 400);
	}

	// Same checks as POST, with this comment's own attachments claimable. With
	// no origin the renderer emits no images and the edit does no ledger work:
	// rows stay attached rather than being detached by a missing binding.
	const images = await checkImages(c.env, author.id, bodyCheck.body, id, now);
	if (images.error) return c.json({ error: t(images.error, images.args) }, 400);
	const { body_html, keys } = images;
	const current = imageOriginFor(c.env)
		? (await listCommentUploads(c.env.DB, id)).map((u) => u.key)
		: [];
	const addsImage = keys.some((k) => !current.includes(k));

	// Re-run the spam pass on the new text. Without this, "post something benign,
	// get approved, then rewrite it inside the edit window" published arbitrary
	// content straight past moderation — bustTreeCache below makes it live
	// immediately.
	const verdict = await evaluateSpam(
		c.env,
		flags,
		numbers,
		texts,
		strings,
		author,
		bodyCheck.body,
		post?.url ?? null,
		c.req.header("user-agent") ?? null,
		undefined,
		{ skipFormTs: true },
	);
	// An edit can send a comment back to the queue but never pull one out of it:
	// approving is a moderator's call.
	// A new image goes back to the queue under the hold; keeping or removing
	// one changes nothing. Admins are exempt, as in evaluateSpam.
	const holds = verdict.status === "pending" || (addsImage && flags.hold_image_comments && !author.is_admin);
	const nextStatus: CommentStatus = holds || existing.status === "pending" ? "pending" : "approved";
	if (verdict.reasons.length > 0) {
		log.info("spam.flagged", {
			reasons: verdict.reasons,
			post_slug: existing.post_slug,
			provider: author.provider,
			on: "edit",
		});
	}

	const update = updateCommentBodyStmt(
		c.env.DB,
		id,
		bodyCheck.body,
		body_html,
		CURRENT_RENDERER_VERSION,
		// Written whenever this edit holds, even if the read saw `pending`: a
		// moderator may have approved the old text since, and that approval
		// must not carry over to new content. An edit that doesn't hold leaves
		// the status as it is in the row.
		holds ? "pending" : undefined,
	);
	if (!imageOriginFor(c.env)) {
		// No origin, no ledger work: today's single UPDATE. With an origin even a
		// text-only edit takes the batch, because `current` may be stale: a
		// concurrent edit can attach a key after the read, and only detachStmt
		// in the same transaction releases it.
		const res = await update.run();
		if (!res.meta?.changes) {
			const after = await getComment(c.env.DB, id);
			if (
				after &&
				(after.status === "approved" || after.status === "pending") &&
				after.edited_by === "moderator"
			) {
				return c.json(
					{
						error: "This comment was edited by a moderator and cannot be modified.",
						code: "redacted_by_moderator",
					},
					403,
				);
			}
			return c.json({ error: t("err.not_found") }, 404);
		}
	} else {
		// One transaction. The status guard rolls the edit back if a moderator
		// deleted or spammed the comment since the read above; the attach guard
		// does the same when another comment claimed one of the keys first.
		const guard = attachGuardStmt(c.env.DB, id, keys);
		try {
			await c.env.DB.batch([
				editGuardStmt(c.env.DB, id),
				update,
				...attachStmts(c.env.DB, author.id, id, keys, now),
				detachStmt(c.env.DB, id, keys, now),
				...(guard ? [guard] : []),
			]);
		} catch (err) {
			const after = await getComment(c.env.DB, id);
			if (!after || (after.status !== "approved" && after.status !== "pending")) {
				return c.json({ error: t("err.not_found") }, 404);
			}
			if (after.edited_by === "moderator") {
				return c.json(
					{
						error: "This comment was edited by a moderator and cannot be modified.",
						code: "redacted_by_moderator",
					},
					403,
				);
			}
			if (!isGuardError(err)) throw err;
			log.info("comment.images.conflict", { comment_id: id, images: keys.length });
			return c.json({ error: t("err.images.conflict") }, 409);
		}
	}
	await bustTreeCache(c.env, c.req.url, existing.post_slug, numbers);

	// An edit that sends a comment back to the queue hides it, and its replies
	// now hang under a placeholder. Logged so an operator can see why a thread
	// suddenly shows a removed comment. Ids and a count only, no PII. The count
	// query runs only on this transition, which is rare.
	if (nextStatus !== existing.status) {
		log.info("comment.requarantined", {
			comment_id: id,
			post_slug: existing.post_slug,
			replies: await countDirectReplies(c.env.DB, id),
		});
		// An edit only ever moves a comment into the queue, so tell moderators the
		// same way POST does for a pending comment.
		if (flags.moderator_email_enabled) {
			const notify = enqueueModeratorNotification(c.env.DB, id, "pending");
			if (c.executionCtx) c.executionCtx.waitUntil(notify);
			else await notify;
		}
	}

	// Same fire-and-forget shape as POST, so the moderator sees why the edit was
	// held.
	if (verdict.verdicts.length > 0) {
		const persist = persistVerdicts(c.env.DB, id, verdict.verdicts);
		if (c.executionCtx) c.executionCtx.waitUntil(persist);
		else await persist;
	}

	writeEvent(c.env.ANALYTICS, "comment.edited", {
		post_slug: existing.post_slug,
		outcome: nextStatus,
	});
	fireWebhook(c.env, c.executionCtx, {
		event: "comment.edited",
		comment_id: id,
		post_slug: existing.post_slug,
		user_id: existing.user_id,
		ts: Date.now(),
	});
	const updated = await getComment(c.env.DB, id);
	if (!updated) return c.json({ error: t("err.internal") }, 500);
	return c.json({ comment: serializeComment(updated, author) });
});

comments.delete("/:id", async (c) => {
	const t = c.get("t") ?? tFor(FALLBACK_LOCALE);
	const id = c.req.param("id");

	// Same ordering as PATCH above: credential, then budget, then the D1 read.
	const editor = await resolveEditor(c, id, t);
	if (editor instanceof Response) return editor;
	const denied = await mutateBudget(c, editor, t);
	if (denied) return denied;

	// Also the caller row for the admin-override branch below, which used to run
	// its own `SELECT is_admin` — a second D1 read that saw neither `is_banned`
	// nor `role`. `is_admin` is a legacy mirror of `role` (migration 0005 says
	// the column is going away), so authorize on `role` and keep the two in one
	// place.
	const caller = editor.guest ? null : await requireActiveUser(c.env.DB, editor.userId);
	if (!editor.guest && !caller) return c.json({ error: t("err.banned") }, 403);

	const existing = await getComment(c.env.DB, id);
	if (!existing) return c.json({ error: t("err.not_found") }, 404);

	// Authorization BEFORE status: returning 404 before 403 would let
	// non-authors distinguish live vs moderated/deleted comment IDs.
	const isAuthor = editorId(editor, existing) === existing.user_id;
	if (!isAuthor) {
		// Admin override: allow admins to delete any comment via the public
		// API, mirroring the moderation queue's delete action. Editing
		// other users' comments is intentionally still author-only. Mods are
		// deliberately not included — this stays exactly as narrow as the
		// is_admin check it replaces.
		if (caller?.role !== "admin") {
			return c.json({ error: t("err.delete.not_author") }, 403);
		}
	}

	// A session can delete at any age. A token can't be revoked the way a session
	// can, so it stops working when the edit window does.
	if (editor.guest) {
		const numbers = await loadNumbers(c.env);
		if (Date.now() - existing.created_at > editWindowMs(numbers)) {
			return c.json({ error: t("err.edit.window_expired") }, 403);
		}
	}

	if (existing.status === "spam") {
		return c.json({ error: t("err.not_found") }, 404);
	}

	let didDelete = false;
	if (existing.status === "approved" || existing.status === "pending") {
		const deletedBy = isAuthor ? "author" : "moderator";
		didDelete = await softDeleteComment(c.env.DB, id, deletedBy);
		if (!didDelete) {
			// Lost a race: succeed idempotently only if another delete won;
			// keep 404 if the row was concurrently quarantined as spam or gone.
			const current = await getComment(c.env.DB, id);
			if (current?.status !== "deleted") {
				return c.json({ error: t("err.not_found") }, 404);
			}
		}
	} else if (existing.status !== "deleted") {
		return c.json({ error: t("err.not_found") }, 404);
	}

	// Cache busting and image release are idempotent, so running them on an
	// authorized retry repairs state if the first request died after commit.
	await bustTreeCache(c.env, c.req.url, existing.post_slug);
	const release = releaseDeletedImages(c.env);
	if (c.executionCtx) c.executionCtx.waitUntil(release);
	else await release;

	// One-shot side effects run only when this request flipped a live row.
	if (didDelete) {
		writeEvent(c.env.ANALYTICS, "comment.deleted", { post_slug: existing.post_slug });
		fireWebhook(c.env, c.executionCtx, {
			event: "comment.deleted",
			comment_id: id,
			post_slug: existing.post_slug,
			user_id: existing.user_id,
			ts: Date.now(),
		});
	}

	// Answer with the deleted comment's re-rendered thread, so the widget swaps
	// that one thread in place instead of reloading page one. The widget cannot
	// work the row's fate out itself: it hinges on the placeholder flag, on
	// ancestry pruning and on rows the reader never sees. `thread: null` means
	// the whole thread is pruned. Both fields are additive (older widgets read
	// `ok` only), and an unresolvable root omits them, which the widget reads
	// as "reload". So does a render that throws: the delete already happened, and
	// a 5xx here would have the widget put the Delete button back on it.
	try {
		const rootId = await getThreadRootId(c.env.DB, id, MAX_REPLY_DEPTH);
		if (!rootId) return c.json({ ok: true });
		const { flags } = await loadSettings(c.env);
		const { threads } = await renderThreads(
			c.env,
			[rootId],
			editor.guest ? null : editor.userId,
			flags.show_deleted_placeholders,
		);
		return c.json({ ok: true, root_id: rootId, thread: threads[0] ?? null });
	} catch (err) {
		log.warn("comment.delete_render_failed", {
			comment_id: id,
			error: err instanceof Error ? err.name : "unknown",
		});
		return c.json({ ok: true });
	}
});

export { comments };
