/**
 * Typed D1 query wrappers.
 *
 * All schema access funnels through this module so columns and types stay in
 * one place. Callers get plain typed records; SQL stays here.
 *
 * Conventions:
 *   - All IDs are ULIDs (26 chars, Crockford base32, see lib/ulid.ts).
 *   - Timestamps are UNIX epoch milliseconds (INTEGER in D1).
 *   - Booleans are 0/1 INTEGER in D1; converted to JS booleans here.
 */
import { nameKey } from "../lib/display-name";
import { ulid } from "../lib/ulid";
import { hostExpr } from "./host-expr";
import { detachStmt, listCommentUploads, type UploadRow } from "./uploads";

/**
 * Max ids per `IN (...)` list. D1 caps bound parameters at 100; 90 leaves room
 * for the other binds a statement carries (user_id etc.). Same figure as
 * AUTHOR_BATCH in api.comments.ts.
 */
const IN_BATCH = 90;

/**
 * Most notification rows one digest may carry. `getCommentsByIds`,
 * `getUsersByIds` and `markNotificationsSent` each bind one placeholder per
 * id (the marker adds one for the timestamp), and D1 rejects a statement with
 * more than 100 bound parameters. 50 keeps every consumer under the cap with
 * room to spare and bounds the work one cron tick does for one subscriber;
 * rows past the cap wait for the next tick.
 */
export const MAX_NOTIFICATIONS_PER_DIGEST = 50;

const chunk = <T>(xs: readonly T[], size: number): T[][] => {
	const out: T[][] = [];
	for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
	return out;
};

// Escape SQL LIKE wildcards so admin search inputs are matched as literals.
// SQLite treats `%` and `_` as wildcards inside the pattern; without escaping
// them, searching for "50%" matches "501" too, and a string of `_` chars can
// force a full O(n*m) scan on every row. Pair every call site with an
// `ESCAPE '\\'` clause on the LIKE.
const escapeLike = (s: string): string => s.replace(/[\\%_]/g, "\\$&");

export type Post = {
	slug: string;
	title: string | null;
	url: string | null;
	created_at: number;
	/** Operator freeze for this one thread: blocks new comments/replies. */
	closed: boolean;
	/** Host page's real publish time (epoch ms), from data-published. The
	 *  anchor for age-based auto-close; NULL falls back to created_at. */
	published_at: number | null;
};

type PostRow = Omit<Post, "closed"> & { closed: number };

const toPost = (row: PostRow): Post => ({
	...row,
	closed: row.closed === 1,
});

// Every posts SELECT goes through this list so the new lifecycle columns stay
// in one place.
const POST_COLS = "slug, title, url, created_at, closed, published_at";

export type UserRole = "user" | "mod" | "admin";

export const USER_ROLES: readonly UserRole[] = ["user", "mod", "admin"] as const;

export const isUserRole = (v: unknown): v is UserRole =>
	v === "user" || v === "mod" || v === "admin";

export type User = {
	id: string;
	provider: string;
	provider_id: string | null;
	name: string;
	email: string | null;
	avatar_url: string | null;
	is_admin: boolean;
	is_banned: boolean;
	role: UserRole;
	created_at: number;
	/** When an admin erased this identity's personal data, epoch ms; NULL for a
	 *  normal account. Records only *that* it happened — see migration 0016 and
	 *  `eraseUserData` for what the action clears. */
	erased_at: number | null;
};

export type CommentStatus = "approved" | "pending" | "spam" | "deleted";

export type Comment = {
	id: string;
	post_slug: string;
	parent_id: string | null;
	user_id: string;
	body_md: string;
	body_html: string;
	renderer_version: number;
	status: CommentStatus;
	edited_at: number | null;
	/** Who last edited this comment ('author' | 'moderator'); NULL for unedited
	 *  or pre-migration edits. Once set to 'moderator', author edits are blocked. */
	edited_by: "author" | "moderator" | null;
	deleted_at: number | null;
	/** Who removed a deleted comment: 'author' (self/own-thread delete) or
	 *  'moderator' (moderation queue). NULL when not deleted. */
	deleted_by: "author" | "moderator" | null;
	ip_hash: string | null;
	user_agent: string | null;
	created_at: number;
	/** 1-based nesting depth: a top-level comment is 1, a direct reply 2.
	 *  Set on insert as parent.depth + 1 and capped at MAX_REPLY_DEPTH.
	 *  Distinct from TreeNode.depth in src/lib/tree.ts, which is the 0-based
	 *  *render* depth after flattening at MAX_DEPTH. */
	depth: number;
	score_up: number;
	score_down: number;
	/** Epoch ms this top-level comment was pinned; NULL when not pinned. At
	 *  most one per post (migration 0025's partial UNIQUE index). */
	pinned_at: number | null;
	/** 1 when the author posted this comment as staff (migration 0026). Set
	 *  only on insert, role-gated; cleared by setUserRole on demotion. */
	as_staff: number;
};

/**
 * A comment as the public read path sees it. `body_md`, `ip_hash` and
 * `user_agent` are deliberately absent: none of them is ever emitted by
 * src/lib/tree.ts, and selecting them meant every cache miss on a busy slug
 * dragged the full markdown source plus two pieces of pseudonymous PII out of
 * D1 for nothing. Editing round-trips fetch `body_md` for one comment through
 * GET /:id/source, which is author-gated.
 */
export type TreeComment = Omit<Comment, "body_md" | "ip_hash" | "user_agent">;

/** Column list backing `TreeComment`. Keep the two in sync. */
const TREE_COLUMNS = `id, post_slug, parent_id, user_id, body_html,
	        renderer_version, status, edited_at, edited_by, deleted_at, deleted_by,
	        created_at, depth, score_up, score_down, pinned_at, as_staff`;

// Every users SELECT that feeds `toUser` goes through this list. It used to be
// spelled out at six call sites, which meant a new column silently arrived as
// `undefined` on five of them — TypeScript can't see inside a SQL string.
const USER_COLS = `id, provider, provider_id, name, email, avatar_url,
	        is_admin, is_banned, role, created_at, erased_at`;

type UserRow = Omit<User, "is_admin" | "is_banned" | "role"> & {
	is_admin: number;
	is_banned: number;
	role: string;
};

const toUser = (row: UserRow): User => ({
	...row,
	is_admin: row.is_admin === 1,
	is_banned: row.is_banned === 1,
	role: isUserRole(row.role) ? row.role : "user",
});

export const upsertPostStmt = (
	db: D1Database,
	slug: string,
	title: string | null,
	url: string | null,
	publishedAt: number | null = null,
	now = Date.now(),
): D1PreparedStatement =>
	db
		.prepare(
			`INSERT INTO posts (slug, title, url, created_at, published_at)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT(slug) DO UPDATE SET
			   title        = COALESCE(posts.title, excluded.title),
			   url          = COALESCE(posts.url,   excluded.url)`,
		)
		.bind(slug, title, url, now, publishedAt);

export const upsertPost = async (
	db: D1Database,
	slug: string,
	title: string | null,
	url: string | null,
	publishedAt: number | null = null,
): Promise<Post> => {
	await upsertPostStmt(db, slug, title, url, publishedAt).run();
	const row = await db
		.prepare(`SELECT ${POST_COLS} FROM posts WHERE slug = ?`)
		.bind(slug)
		.first<PostRow>();
	if (!row) throw new Error("upsertPost: post not found after insert");
	return toPost(row);
};

export const getPost = async (
	db: D1Database,
	slug: string,
): Promise<Post | null> => {
	const row = await db
		.prepare(`SELECT ${POST_COLS} FROM posts WHERE slug = ?`)
		.bind(slug)
		.first<PostRow>();
	return row ? toPost(row) : null;
};

/** Batch-fetch posts by slug, chunked to stay below D1's 100-bind limit. */
export const getPostsBySlugs = async (
	db: D1Database,
	slugs: string[],
): Promise<Map<string, Post>> => {
	const unique = Array.from(new Set(slugs));
	const out = new Map<string, Post>();
	for (const part of chunk(unique, IN_BATCH)) {
		const placeholders = part.map(() => "?").join(",");
		const result = await db
			.prepare(`SELECT ${POST_COLS} FROM posts WHERE slug IN (${placeholders})`)
			.bind(...part)
			.all<PostRow>();
		for (const row of result.results ?? []) out.set(row.slug, toPost(row));
	}
	return out;
};

/** Operator freeze/unfreeze of a single thread. */
export const setPostClosed = async (
	db: D1Database,
	slug: string,
	closed: boolean,
): Promise<void> => {
	await db
		.prepare(`UPDATE posts SET closed = ? WHERE slug = ?`)
		.bind(closed ? 1 : 0, slug)
		.run();
};

export type AdminPostsFilter = {
	q?: string;
	closed?: "" | "yes" | "no";
	host?: string;
};

export const MAX_BULK_POST_SLUGS = 25;

/**
 * Paginated post list for `/admin/posts`, newest first (`created_at DESC, slug DESC`).
 * Uses `posts_created_slug_idx` (migration 0038). No live per-post COUNT(*).
 */
export const adminListPosts = async (
	db: D1Database,
	filter: AdminPostsFilter,
	limit: number,
	cursorTs: number | null,
	cursorSlug: string | null,
): Promise<Post[]> => {
	const where: string[] = [];
	const binds: (string | number)[] = [];
	if (filter.q) {
		const pattern = `%${escapeLike(filter.q)}%`;
		where.push(`(slug LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\')`);
		binds.push(pattern, pattern);
	}
	if (filter.closed === "yes") {
		where.push(`closed = 1`);
	} else if (filter.closed === "no") {
		where.push(`closed = 0`);
	}
	if (filter.host) {
		where.push(`${hostExpr("url")} = ?`);
		binds.push(filter.host);
	}
	if (cursorTs != null && cursorSlug != null) {
		where.push(`(created_at, slug) < (?, ?)`);
		binds.push(cursorTs, cursorSlug);
	}
	const sql = `SELECT ${POST_COLS} FROM posts${
		where.length ? ` WHERE ${where.join(" AND ")}` : ""
	} ORDER BY created_at DESC, slug DESC LIMIT ?`;
	binds.push(limit);
	const result = await db
		.prepare(sql)
		.bind(...binds)
		.all<PostRow>();
	return (result.results ?? []).map(toPost);
};

/**
 * Bounded per-post comment counts for `/admin/posts` (`LIMIT cap` -> `99+`).
 * Uses ONE query and ONE `json_each` bind (avoiding D1's compound SELECT term
 * limit on `UNION ALL`) with covering `comments_post_idx` /
 * `comments_post_status_created_id_idx`.
 */
export const adminBoundedCommentCountsByPosts = async (
	db: D1Database,
	slugs: string[],
	cap = 100,
): Promise<Map<string, number>> => {
	const out = new Map<string, number>();
	const unique = Array.from(new Set(slugs.filter(Boolean)));
	if (unique.length === 0) return out;
	const safeCap = Math.max(1, Math.min(1000, Math.trunc(cap)));
	const rs = await db
		.prepare(
			`SELECT t.value AS slug,
			        (SELECT COUNT(*) FROM (SELECT 1 FROM comments WHERE post_slug = t.value LIMIT ${safeCap})) AS n
			   FROM json_each(?1) t`,
		)
		.bind(JSON.stringify(unique))
		.all<{ slug: string; n: number }>();
	for (const row of rs.results ?? []) out.set(row.slug, row.n);
	return out;
};

/**
 * Atomically bulk-open or bulk-close existing posts.
 * Inserts audit rows first against pre-update state, then updates with
 * `RETURNING posts.slug` so `changed` reflects only actually modified rows.
 * `already_in_state` separates rows already matching `closed` from missing slugs.
 */
export const adminBulkSetPostsClosed = async (
	db: D1Database,
	slugs: string[],
	closed: boolean,
	audit: { adminId: string },
): Promise<{ changed: string[]; unchanged: string[]; already_in_state: string[] }> => {
	const unique = Array.from(new Set(slugs.filter(Boolean)));
	if (unique.length === 0) return { changed: [], unchanged: [], already_in_state: [] };
	const existing = await db
		.prepare(
			"SELECT slug, closed FROM posts WHERE slug IN (SELECT value FROM json_each(?))",
		)
		.bind(JSON.stringify(unique))
		.all<{ slug: string; closed: number }>();
	const found = new Map((existing.results ?? []).map((r) => [r.slug, r.closed === 1]));
	const eligible: string[] = [];
	const unchanged: string[] = [];
	const alreadyInState: string[] = [];
	for (const slug of unique) {
		const cur = found.get(slug);
		if (cur === undefined) unchanged.push(slug);
		else if (cur === closed) {
			unchanged.push(slug);
			alreadyInState.push(slug);
		} else eligible.push(slug);
	}
	if (eligible.length === 0) {
		return { changed: [], unchanged, already_in_state: alreadyInState };
	}
	const now = Date.now();
	const closedInt = closed ? 1 : 0;
	const action: AdminAction = closed ? "post.bulk_close" : "post.bulk_open";
	const targets = JSON.stringify(eligible.map((slug) => ({ slug, audit_id: ulid() })));
	const [, updateRes] = await db.batch([
		db
			.prepare(
				`INSERT INTO audit_log
				   (id, admin_id, action, target_kind, target_id, reason, meta, created_at)
				 SELECT t.value ->> 'audit_id', ?1, ?2, 'post', p.slug, NULL,
				        json_object('closed', CAST(?3 AS INTEGER), 'batch_size', CAST(?4 AS INTEGER)), ?5
				   FROM json_each(?6) t
				   JOIN posts p ON p.slug = t.value ->> 'slug'
				  WHERE p.closed != ?3`,
			)
			.bind(audit.adminId, action, closedInt, eligible.length, now, targets),
		db
			.prepare(
				`UPDATE posts
				    SET closed = ?1
				   FROM json_each(?2) t
				  WHERE posts.slug = t.value ->> 'slug'
				    AND posts.closed != ?1
				RETURNING posts.slug AS slug`,
			)
			.bind(closedInt, targets),
	]);
	const updatedSlugs = new Set(
		((updateRes?.results ?? []) as { slug: string }[]).map((r) => r.slug),
	);
	const changed: string[] = [];
	for (const slug of eligible) {
		if (updatedSlugs.has(slug)) changed.push(slug);
		else {
			unchanged.push(slug);
			alreadyInState.push(slug);
		}
	}
	return { changed, unchanged, already_in_state: alreadyInState };
};

export const MAX_POST_MERGE_WRITES = 20_000;

export type PostMergeMode = "rename" | "merge";

export type PostMergeImpact = {
	mode: PostMergeMode;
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

export type AdminPostMergeResult =
	| { ok: true; dry_run: true; impact: PostMergeImpact }
	| {
			ok: true;
			dry_run: false;
			impact: PostMergeImpact;
			moved_comments: number;
			unpinned_source: boolean;
			moved_subscriptions: number;
			merged_subscriptions: number;
			repointed_notifications: number;
			moved_page_reactions: number;
			deduped_page_reactions: number;
			moved_page_votes: number;
			deduped_page_votes: number;
	  }
	| {
			ok: false;
			error:
				| "source_not_found"
				| "target_exists"
				| "target_not_found"
				| "write_budget_exceeded";
			estimated_writes?: number;
			max_writes?: number;
	  };

const estimatePostMergeWrites = (c: {
	comments: number;
	subscriptions: number;
	colliding_subscriptions: number;
	colliding_aliases: number;
	colliding_notifications: number;
	colliding_dst_unsent_notifications: number;
	page_reactions: number;
	page_votes: number;
}): number =>
	c.comments * 7 +
	c.subscriptions * 4 +
	c.colliding_subscriptions * 4 +
	c.colliding_aliases * 3 +
	c.colliding_notifications * 3 +
	c.colliding_dst_unsent_notifications * 2 +
	c.page_reactions * 3 +
	c.page_votes * 3 +
	10;

type PostMergeSummaryRow = {
	comments: number;
	source_has_pin: number;
	target_has_pin: number;
	subscriptions: number;
	colliding_subscriptions: number;
	colliding_aliases: number;
	colliding_notifications: number;
	colliding_dst_unsent_notifications: number;
	page_reactions: number;
	colliding_page_reactions: number;
	page_votes: number;
	colliding_page_votes: number;
};

/**
 * Atomically rename a post slug or merge one post thread into another while
 * preserving `PRAGMA foreign_keys = ON` at every statement in `db.batch`.
 * Enforces `MAX_POST_MERGE_WRITES` estimated row+index writes both pre-flight
 * and atomically inside the transaction.
 */
export const adminMergeOrRenamePost = async (args: {
	db: D1Database;
	adminId: string;
	mode: PostMergeMode;
	fromSlug: string;
	toSlug: string;
	toUrl?: string | null;
	setToUrl?: boolean;
	reason: string | null;
	dryRun: boolean;
	now?: number;
}): Promise<AdminPostMergeResult> => {
	const { db, mode, fromSlug, toSlug, dryRun } = args;
	const src = await getPost(db, fromSlug);
	if (!src) return { ok: false, error: "source_not_found" };
	const dst = await getPost(db, toSlug);
	if (mode === "rename" && dst) return { ok: false, error: "target_exists" };
	if (mode === "merge" && !dst) return { ok: false, error: "target_not_found" };

	const readSummary = () =>
		db
			.prepare(
				`SELECT
				   (SELECT COUNT(*) FROM comments WHERE post_slug = ?1) AS comments,
				   EXISTS (SELECT 1 FROM comments WHERE post_slug = ?1 AND pinned_at IS NOT NULL) AS source_has_pin,
				   EXISTS (SELECT 1 FROM comments WHERE post_slug = ?2 AND pinned_at IS NOT NULL) AS target_has_pin,
				   (SELECT COUNT(*) FROM subscriptions WHERE post_slug = ?1) AS subscriptions,
				   (SELECT COUNT(*) FROM subscriptions s
				      WHERE s.post_slug = ?1
				        AND EXISTS (SELECT 1 FROM subscriptions d WHERE d.post_slug = ?2 AND d.email = s.email)) AS colliding_subscriptions,
				   (SELECT COUNT(*) FROM subscription_aliases a
				      JOIN subscriptions s ON s.id = a.subscription_id
				      WHERE s.post_slug = ?1
				        AND EXISTS (SELECT 1 FROM subscriptions d WHERE d.post_slug = ?2 AND d.email = s.email)) AS colliding_aliases,
				   (SELECT COUNT(*) FROM notifications n
				      JOIN subscriptions s ON s.id = n.subscription_id
				      WHERE s.post_slug = ?1
				        AND EXISTS (SELECT 1 FROM subscriptions d WHERE d.post_slug = ?2 AND d.email = s.email)) AS colliding_notifications,
				   (SELECT COUNT(*) FROM notifications n
				      JOIN subscriptions d ON d.id = n.subscription_id
				      WHERE d.post_slug = ?2 AND n.sent_at IS NULL
				        AND EXISTS (SELECT 1 FROM subscriptions s WHERE s.post_slug = ?1 AND s.email = d.email)) AS colliding_dst_unsent_notifications,
				   (SELECT COUNT(*) FROM page_reactions WHERE post_slug = ?1) AS page_reactions,
				   (SELECT COUNT(*) FROM page_reactions r
				      WHERE r.post_slug = ?1
				        AND EXISTS (SELECT 1 FROM page_reactions d WHERE d.post_slug = ?2 AND d.user_id = r.user_id AND d.kind = r.kind)) AS colliding_page_reactions,
				   (SELECT COUNT(*) FROM page_votes WHERE post_slug = ?1) AS page_votes,
				   (SELECT COUNT(*) FROM page_votes v
				      WHERE v.post_slug = ?1
				        AND EXISTS (SELECT 1 FROM page_votes d WHERE d.post_slug = ?2 AND d.user_id = v.user_id)) AS colliding_page_votes`,
			)
			.bind(fromSlug, toSlug)
			.first<PostMergeSummaryRow>();
	const toCounts = (s: PostMergeSummaryRow | null) => ({
		comments: Number(s?.comments ?? 0),
		source_has_pin: Boolean(s?.source_has_pin),
		target_has_pin: Boolean(s?.target_has_pin),
		subscriptions: Number(s?.subscriptions ?? 0),
		colliding_subscriptions: Number(s?.colliding_subscriptions ?? 0),
		colliding_aliases: Number(s?.colliding_aliases ?? 0),
		colliding_notifications: Number(s?.colliding_notifications ?? 0),
		colliding_dst_unsent_notifications: Number(
			s?.colliding_dst_unsent_notifications ?? 0,
		),
		page_reactions: Number(s?.page_reactions ?? 0),
		colliding_page_reactions: Number(s?.colliding_page_reactions ?? 0),
		page_votes: Number(s?.page_votes ?? 0),
		colliding_page_votes: Number(s?.colliding_page_votes ?? 0),
	});

	const counts = toCounts(await readSummary());
	const estimatedWrites = estimatePostMergeWrites(counts);
	const impact: PostMergeImpact = {
		mode,
		from_slug: fromSlug,
		to_slug: toSlug,
		source_closed: src.closed,
		target_closed: dst ? dst.closed : src.closed,
		comments: counts.comments,
		unpinned_source:
			mode === "merge" && counts.source_has_pin && counts.target_has_pin,
		subscriptions: counts.subscriptions,
		colliding_subscriptions: counts.colliding_subscriptions,
		colliding_notifications: counts.colliding_notifications,
		page_reactions: counts.page_reactions,
		colliding_page_reactions: counts.colliding_page_reactions,
		page_votes: counts.page_votes,
		colliding_page_votes: counts.colliding_page_votes,
		estimated_writes: estimatedWrites,
		max_writes: MAX_POST_MERGE_WRITES,
		exceeds_write_budget: estimatedWrites > MAX_POST_MERGE_WRITES,
	};

	if (dryRun) return { ok: true, dry_run: true, impact };
	if (impact.exceeds_write_budget) {
		return {
			ok: false,
			error: "write_budget_exceeded",
			estimated_writes: estimatedWrites,
			max_writes: MAX_POST_MERGE_WRITES,
		};
	}

	const now = args.now ?? Date.now();
	const stmts: D1PreparedStatement[] = [];
	const queue = (stmt: D1PreparedStatement): number => stmts.push(stmt) - 1;

	// Guard 1: source post must still exist.
	queue(
		db
			.prepare(
				"SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM posts WHERE slug = ?1) THEN json('') END",
			)
			.bind(fromSlug),
	);
	// Guard 2: rename requires target absent; merge requires target present.
	queue(
		mode === "rename"
			? db
					.prepare(
						"SELECT CASE WHEN EXISTS (SELECT 1 FROM posts WHERE slug = ?1) THEN json('') END",
					)
					.bind(toSlug)
			: db
					.prepare(
						"SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM posts WHERE slug = ?1) THEN json('') END",
					)
					.bind(toSlug),
	);
	// Guard 3: enforce write budget atomically inside the transaction.
	queue(
		db
			.prepare(
				`SELECT CASE WHEN (
				   (SELECT COUNT(*) FROM comments WHERE post_slug = ?1) * 7
				   + (SELECT COUNT(*) FROM subscriptions WHERE post_slug = ?1) * 4
				   + (SELECT COUNT(*) FROM subscriptions s
				        WHERE s.post_slug = ?1
				          AND EXISTS (SELECT 1 FROM subscriptions d WHERE d.post_slug = ?2 AND d.email = s.email)) * 4
				   + (SELECT COUNT(*) FROM subscription_aliases a
				        JOIN subscriptions s ON s.id = a.subscription_id
				        WHERE s.post_slug = ?1
				          AND EXISTS (SELECT 1 FROM subscriptions d WHERE d.post_slug = ?2 AND d.email = s.email)) * 3
				   + (SELECT COUNT(*) FROM notifications n
				        JOIN subscriptions s ON s.id = n.subscription_id
				        WHERE s.post_slug = ?1
				          AND EXISTS (SELECT 1 FROM subscriptions d WHERE d.post_slug = ?2 AND d.email = s.email)) * 3
				   + (SELECT COUNT(*) FROM notifications n
				        JOIN subscriptions d ON d.id = n.subscription_id
				        WHERE d.post_slug = ?2 AND n.sent_at IS NULL
				          AND EXISTS (SELECT 1 FROM subscriptions s WHERE s.post_slug = ?1 AND s.email = d.email)) * 2
				   + (SELECT COUNT(*) FROM page_reactions WHERE post_slug = ?1) * 3
				   + (SELECT COUNT(*) FROM page_votes WHERE post_slug = ?1) * 3
				   + 10
				 ) > ?3 THEN json('') END`,
			)
			.bind(fromSlug, toSlug, MAX_POST_MERGE_WRITES),
	);

	// Step 4: rename inserts target row BEFORE repointing any FK-referencing child.
	if (mode === "rename") {
		queue(
			db
				.prepare(
					`INSERT INTO posts
					   (slug, title, url, created_at, closed, published_at, page_votes_up, page_votes_down)
					 SELECT ?2, title, CASE WHEN ?3 = 1 THEN ?4 ELSE url END,
					        created_at, closed, published_at, 0, 0
					   FROM posts WHERE slug = ?1`,
				)
				.bind(fromSlug, toSlug, args.setToUrl ? 1 : 0, args.toUrl ?? null),
		);
	}

	// Step 5: backfill NULL target metadata from source and unpin colliding source comment.
	let atUnpin: number | null = null;
	if (mode === "merge") {
		queue(
			db
				.prepare(
					`UPDATE posts
					    SET title = COALESCE(posts.title, src.title),
					        url = COALESCE(posts.url, src.url),
					        published_at = COALESCE(posts.published_at, src.published_at)
					   FROM posts AS src
					  WHERE posts.slug = ?2
					    AND src.slug = ?1`,
				)
				.bind(fromSlug, toSlug),
		);
		atUnpin = queue(
			db
				.prepare(
					`UPDATE comments
					    SET pinned_at = NULL
					  WHERE post_slug = ?1
					    AND pinned_at IS NOT NULL
					    AND EXISTS (SELECT 1 FROM comments WHERE post_slug = ?2 AND pinned_at IS NOT NULL)`,
				)
				.bind(fromSlug, toSlug),
		);
	}

	// Step 6: move comments.
	const atComments = queue(
		db
			.prepare("UPDATE comments SET post_slug = ?2 WHERE post_slug = ?1")
			.bind(fromSlug, toSlug),
	);

	// Step 7: reconcile colliding subscriptions + repoint notifications BEFORE delete.
	// Runs for both merge and rename because a destination slug may already have
	// subscriptions created before its first comment (no posts row yet).
	queue(
		db
			.prepare(
				`UPDATE subscriptions
				    SET unsubscribed_at = CASE
				          WHEN subscriptions.unsubscribed_at IS NOT NULL AND src.unsubscribed_at IS NOT NULL
				            THEN CASE WHEN src.unsubscribed_at > subscriptions.unsubscribed_at
				                      THEN src.unsubscribed_at
				                      ELSE subscriptions.unsubscribed_at END
				          WHEN subscriptions.unsubscribed_at IS NOT NULL THEN subscriptions.unsubscribed_at
				          WHEN src.unsubscribed_at IS NOT NULL
				               AND src.unsubscribed_at >= COALESCE(subscriptions.confirmed_at, subscriptions.created_at)
				            THEN src.unsubscribed_at
				          ELSE NULL
				        END,
				        confirmed_at = CASE
				          WHEN subscriptions.unsubscribed_at IS NULL AND src.unsubscribed_at IS NULL
				            THEN COALESCE(subscriptions.confirmed_at, src.confirmed_at)
				          ELSE subscriptions.confirmed_at
				        END,
				        confirm_token = CASE
				          WHEN subscriptions.unsubscribed_at IS NULL AND src.unsubscribed_at IS NULL
				               AND subscriptions.confirmed_at IS NULL AND src.confirmed_at IS NOT NULL
				            THEN NULL
				          WHEN src.unsubscribed_at IS NOT NULL
				               AND src.unsubscribed_at >= COALESCE(subscriptions.confirmed_at, subscriptions.created_at)
				            THEN NULL
				          ELSE subscriptions.confirm_token
				        END,
				        last_notified_at = CASE
				          WHEN subscriptions.last_notified_at IS NULL THEN src.last_notified_at
				          WHEN src.last_notified_at IS NULL THEN subscriptions.last_notified_at
				          WHEN src.last_notified_at > subscriptions.last_notified_at THEN src.last_notified_at
				          ELSE subscriptions.last_notified_at
				        END,
				        locale = COALESCE(subscriptions.locale, src.locale)
				   FROM subscriptions AS src
				  WHERE subscriptions.post_slug = ?2
				    AND src.post_slug = ?1
				    AND subscriptions.email = src.email`,
			)
			.bind(fromSlug, toSlug),
	);
	// Preserve unsubscribe links across single and chained (A -> B -> C) merges.
	queue(
		db
			.prepare(
				`UPDATE subscription_aliases
				    SET subscription_id = dst.id
				   FROM subscriptions AS src
				   JOIN subscriptions AS dst
				     ON dst.post_slug = ?2 AND dst.email = src.email
				  WHERE subscription_aliases.subscription_id = src.id
				    AND src.post_slug = ?1`,
			)
			.bind(fromSlug, toSlug),
	);
	queue(
		db
			.prepare(
				`INSERT OR IGNORE INTO subscription_aliases (old_token, subscription_id, created_at)
				 SELECT src.token, dst.id, ?3
				   FROM subscriptions AS src
				   JOIN subscriptions AS dst
				     ON dst.post_slug = ?2 AND dst.email = src.email
				  WHERE src.post_slug = ?1`,
			)
			.bind(fromSlug, toSlug, now),
	);
	// Drop unsent source notifications whenever either source or merged
	// destination is inactive so they cannot be delivered after resubscription.
	queue(
		db
			.prepare(
				`DELETE FROM notifications
				  WHERE sent_at IS NULL
				    AND subscription_id IN (
				      SELECT src.id
				        FROM subscriptions AS src
				        JOIN subscriptions AS dst
				          ON dst.post_slug = ?2 AND dst.email = src.email
				       WHERE src.post_slug = ?1
				         AND (src.unsubscribed_at IS NOT NULL OR src.confirmed_at IS NULL
				              OR dst.unsubscribed_at IS NOT NULL OR dst.confirmed_at IS NULL)
				    )`,
			)
			.bind(fromSlug, toSlug),
	);
	// Retire unsent destination notifications when the merged destination is
	// inactive (matching markSubscriptionUnsubscribed sentinel semantics).
	queue(
		db
			.prepare(
				`UPDATE notifications SET sent_at = ?3
				  WHERE sent_at IS NULL
				    AND subscription_id IN (
				      SELECT dst.id
				        FROM subscriptions AS dst
				        JOIN subscriptions AS src
				          ON src.post_slug = ?1 AND src.email = dst.email
				       WHERE dst.post_slug = ?2
				         AND (dst.unsubscribed_at IS NOT NULL OR dst.confirmed_at IS NULL)
				    )`,
			)
			.bind(fromSlug, toSlug, now),
	);
	const atRepointNotifs = queue(
		db
			.prepare(
				`UPDATE notifications
				    SET subscription_id = dst.id
				   FROM subscriptions AS src
				   JOIN subscriptions AS dst
				     ON dst.post_slug = ?2 AND dst.email = src.email
				  WHERE notifications.subscription_id = src.id
				    AND src.post_slug = ?1`,
			)
			.bind(fromSlug, toSlug),
	);
	const atMergedSubs = queue(
		db
			.prepare(
				`DELETE FROM subscriptions
				  WHERE post_slug = ?1
				    AND email IN (SELECT email FROM subscriptions WHERE post_slug = ?2)`,
			)
			.bind(fromSlug, toSlug),
	);

	// Step 8: move remaining non-colliding subscriptions.
	const atMovedSubs = queue(
		db
			.prepare("UPDATE subscriptions SET post_slug = ?2 WHERE post_slug = ?1")
			.bind(fromSlug, toSlug),
	);

	// Step 9: reconcile page_reactions and rebuild page_reaction_totals.
	const atMovedReactions = queue(
		db
			.prepare(
				"UPDATE OR IGNORE page_reactions SET post_slug = ?2 WHERE post_slug = ?1",
			)
			.bind(fromSlug, toSlug),
	);
	const atDedupedReactions = queue(
		db
			.prepare("DELETE FROM page_reactions WHERE post_slug = ?1")
			.bind(fromSlug),
	);
	queue(
		db
			.prepare("DELETE FROM page_reaction_totals WHERE post_slug IN (?1, ?2)")
			.bind(fromSlug, toSlug),
	);
	queue(
		db
			.prepare(
				`INSERT INTO page_reaction_totals (post_slug, kind, count)
				 SELECT post_slug, kind, COUNT(*)
				   FROM page_reactions
				  WHERE post_slug = ?1
				  GROUP BY post_slug, kind`,
			)
			.bind(toSlug),
	);

	// Step 10: reconcile page_votes and rebuild posts.page_votes_up/down.
	const atMovedVotes = queue(
		db
			.prepare(
				"UPDATE OR IGNORE page_votes SET post_slug = ?2 WHERE post_slug = ?1",
			)
			.bind(fromSlug, toSlug),
	);
	const atDedupedVotes = queue(
		db.prepare("DELETE FROM page_votes WHERE post_slug = ?1").bind(fromSlug),
	);
	queue(
		db
			.prepare(
				`UPDATE posts
				    SET page_votes_up = (SELECT COUNT(*) FROM page_votes WHERE post_slug = ?1 AND value = 1),
				        page_votes_down = (SELECT COUNT(*) FROM page_votes WHERE post_slug = ?1 AND value = -1)
				  WHERE slug = ?1`,
			)
			.bind(toSlug),
	);

	// Step 11: delete source post row (all FK children moved or cleared).
	queue(db.prepare("DELETE FROM posts WHERE slug = ?1").bind(fromSlug));

	// Step 12: audit row.
	const action: AdminAction = mode === "rename" ? "post.rename" : "post.merge";
	queue(
		db
			.prepare(
				`INSERT INTO audit_log
				   (id, admin_id, action, target_kind, target_id, reason, meta, created_at)
				 VALUES (?, ?, ?, 'post', ?, ?, ?, ?)`,
			)
			.bind(
				ulid(),
				args.adminId,
				action,
				toSlug,
				args.reason,
				JSON.stringify({
					mode,
					from_slug: fromSlug,
					to_slug: toSlug,
					...(args.setToUrl ? { to_url: args.toUrl ?? null } : {}),
					source_meta: {
						title: src.title,
						url: src.url,
						closed: src.closed,
						published_at: src.published_at,
					},
					preflight: {
						comments: impact.comments,
						unpinned_source: impact.unpinned_source,
						subscriptions: impact.subscriptions,
						colliding_subscriptions: impact.colliding_subscriptions,
						page_reactions: impact.page_reactions,
						page_votes: impact.page_votes,
					},
				}),
				now,
			),
	);

	try {
		const results = await db.batch(stmts);
		const ch = (idx: number | null): number => {
			if (idx === null) return 0;
			return (results[idx]?.meta as { changes?: number } | undefined)?.changes ?? 0;
		};
		return {
			ok: true,
			dry_run: false,
			impact,
			moved_comments: ch(atComments),
			unpinned_source: ch(atUnpin) > 0,
			moved_subscriptions: ch(atMovedSubs),
			merged_subscriptions: ch(atMergedSubs),
			repointed_notifications: ch(atRepointNotifs),
			moved_page_reactions: ch(atMovedReactions),
			deduped_page_reactions: ch(atDedupedReactions),
			moved_page_votes: ch(atMovedVotes),
			deduped_page_votes: ch(atDedupedVotes),
		};
	} catch (err) {
		if (!isBatchGuardError(err)) throw err;
		const afterSrc = await getPost(db, fromSlug);
		if (!afterSrc) return { ok: false, error: "source_not_found" };
		const afterDst = await getPost(db, toSlug);
		if (mode === "rename" && afterDst) return { ok: false, error: "target_exists" };
		if (mode === "merge" && !afterDst) return { ok: false, error: "target_not_found" };
		const liveWrites = estimatePostMergeWrites(toCounts(await readSummary()));
		return {
			ok: false,
			error: "write_budget_exceeded",
			estimated_writes: liveWrites,
			max_writes: MAX_POST_MERGE_WRITES,
		};
	}
};

/** Update admin-editable post metadata (`title`, `url`, `published_at`). */
export const adminUpdatePost = async (
	db: D1Database,
	slug: string,
	patch: {
		title?: string | null;
		url?: string | null;
		published_at?: number | null;
	},
): Promise<Post | null> => {
	const sets: string[] = [];
	const binds: (string | number | null)[] = [];
	if (patch.title !== undefined) {
		sets.push("title = ?");
		binds.push(patch.title);
	}
	if (patch.url !== undefined) {
		sets.push("url = ?");
		binds.push(patch.url);
	}
	if (patch.published_at !== undefined) {
		sets.push("published_at = ?");
		binds.push(patch.published_at);
	}
	if (sets.length > 0) {
		binds.push(slug);
		await db
			.prepare(`UPDATE posts SET ${sets.join(", ")} WHERE slug = ?`)
			.bind(...binds)
			.run();
	}
	return getPost(db, slug);
};

// ---------------------------------------------------------------------------
// Reader reports
// ---------------------------------------------------------------------------

export type Report = {
	id: string;
	comment_id: string;
	reporter_user_id: string | null;
	reporter_ip_hash: string | null;
	reason: string | null;
	status: "open" | "resolved";
	created_at: number;
};

/**
 * Record a reader's report of a comment. Returns true if a new report row was
 * created, false if this reporter (by ip_hash) had already reported this
 * comment — the UNIQUE(comment_id, reporter_ip_hash) makes the second attempt a
 * silent no-op so the caller can return the same {ok:true} either way without
 * leaking prior-report state.
 */
export const insertReport = async (
	db: D1Database,
	args: {
		comment_id: string;
		reporter_user_id?: string | null;
		reporter_ip_hash?: string | null;
		reason?: string | null;
	},
): Promise<boolean> => {
	const res = await db
		.prepare(
			// Scope the silent ignore to the intended dedup conflict only.
			// A bare INSERT OR IGNORE would also swallow e.g. a foreign-key
			// violation as a benign 0-change "duplicate"; ON CONFLICT on the
			// unique pair lets any other error throw instead.
			`INSERT INTO reports
			   (id, comment_id, reporter_user_id, reporter_ip_hash, reason, status, created_at)
			 VALUES (?, ?, ?, ?, ?, 'open', ?)
			 ON CONFLICT(comment_id, reporter_ip_hash) DO NOTHING`,
		)
		.bind(
			ulid(),
			args.comment_id,
			args.reporter_user_id ?? null,
			args.reporter_ip_hash ?? null,
			args.reason ?? null,
			Date.now(),
		)
		.run();
	// D1 surfaces the affected-row count on meta.changes; the ON CONFLICT
	// DO NOTHING path (this reporter already flagged this comment) reports 0.
	return (res.meta?.changes ?? 0) > 0;
};

/** Open-report counts for a set of comment IDs (queue badges). Empty → {}. */
export const countOpenReportsByComment = async (
	db: D1Database,
	commentIds: string[],
): Promise<Record<string, number>> => {
	if (commentIds.length === 0) return {};
	const placeholders = commentIds.map(() => "?").join(",");
	const rows = await db
		.prepare(
			`SELECT comment_id, COUNT(*) AS n
			   FROM reports
			  WHERE status = 'open' AND comment_id IN (${placeholders})
			  GROUP BY comment_id`,
		)
		.bind(...commentIds)
		.all<{ comment_id: string; n: number }>();
	const out: Record<string, number> = {};
	for (const r of rows.results ?? []) out[r.comment_id] = r.n;
	return out;
};

/** Full report list for one comment (comment-detail page). */
export const listReportsForComment = async (
	db: D1Database,
	commentId: string,
): Promise<Report[]> => {
	const rows = await db
		.prepare(
			`SELECT id, comment_id, reporter_user_id, reporter_ip_hash, reason,
			        status, created_at
			   FROM reports WHERE comment_id = ? ORDER BY created_at DESC`,
		)
		.bind(commentId)
		.all<Report>();
	return rows.results ?? [];
};

/** Resolve (dismiss) all open reports on a comment. Returns rows affected. */
export const resolveReportsForComment = async (
	db: D1Database,
	commentId: string,
): Promise<number> => {
	const res = await db
		.prepare(
			`UPDATE reports SET status = 'resolved'
			  WHERE comment_id = ? AND status = 'open'`,
		)
		.bind(commentId)
		.run();
	return res.meta?.changes ?? 0;
};

/**
 * Resolve all open reports on a comment only if the comment is currently
 * approved. Guards against a concurrent delete/spam between the status read
 * and the report update. Returns rows affected.
 */
export const resolveReportsIfApproved = async (
	db: D1Database,
	commentId: string,
): Promise<number> => {
	const res = await db
		.prepare(
			`UPDATE reports SET status = 'resolved'
			  WHERE comment_id = ? AND status = 'open'
			    AND EXISTS (SELECT 1 FROM comments WHERE id = ? AND status = 'approved')`,
		)
		.bind(commentId, commentId)
		.run();
	return res.meta?.changes ?? 0;
};

/**
 * Atomically approve a pending comment and resolve its open reports in one D1
 * batch. The second statement checks `status = 'approved'` so a zero-row CAS
 * in the first statement leaves open reports untouched when another actor
 * deleted or spammed the comment concurrently.
 */
export const approvePendingAndResolveReports = async (
	db: D1Database,
	commentId: string,
): Promise<{ approved: boolean; resolved: number }> => {
	const [approveRes, resolveRes] = await db.batch([
		db
			.prepare(
				`UPDATE comments
				    SET status = 'approved', deleted_at = NULL, deleted_by = NULL
				  WHERE id = ? AND status = 'pending'`,
			)
			.bind(commentId),
		db
			.prepare(
				`UPDATE reports SET status = 'resolved'
				  WHERE comment_id = ? AND status = 'open'
				    AND EXISTS (SELECT 1 FROM comments WHERE id = ? AND status = 'approved')`,
			)
			.bind(commentId, commentId),
	]);
	return {
		approved: (approveRes?.meta?.changes ?? 0) > 0,
		resolved: resolveRes?.meta?.changes ?? 0,
	};
};

/**
 * The ghost user for this ip_hash if one already exists, else null.
 *
 * The read half of `getOrCreateGhost`, for callers that want to know whether an
 * anonymous visitor has an identity *without* minting one — a route that only
 * needs to answer "is this ip_hash banned?" has no business creating a user row
 * as a side effect of the check.
 *
 * Hits the same (provider, provider_id) UNIQUE index the create path keys on.
 */
export const getGhostByIpHash = async (
	db: D1Database,
	ipHash: string,
): Promise<User | null> => {
	const row = await db
		.prepare(
			`SELECT ${USER_COLS}
			 FROM users WHERE provider = 'anon' AND provider_id = ?`,
		)
		.bind(ipHash)
		.first<UserRow>();
	return row ? toUser(row) : null;
};

/**
 * Returns the existing ghost user for this ip_hash, or creates one.
 *
 * Ghost users are the per-IP anonymous identity used for anonymous comments.
 * provider='anon', provider_id=ip_hash. The (provider, provider_id) UNIQUE
 * constraint means the same browser/IP always reuses the same user_id, so
 * an edit/delete on the session can still find the author.
 */
export const getOrCreateGhost = async (
	db: D1Database,
	ipHash: string,
	displayName: string,
): Promise<User> => {
	const existing = await getGhostByIpHash(db, ipHash);
	if (existing) return existing;
	return insertGhost(db, ipHash, displayName, null);
};

/**
 * Insert a ghost, or read back the one a concurrent request inserted first.
 * Two first requests from one IP both miss the lookup; a plain INSERT threw a
 * UNIQUE error on the loser, and returning the loser's own ulid would point
 * its comment at a row that doesn't exist.
 */
const insertGhost = async (
	db: D1Database,
	providerId: string,
	displayName: string,
	key: string | null,
): Promise<User> => {
	await db
		.prepare(
			`INSERT INTO users (id, provider, provider_id, name, name_key, email,
			                    avatar_url, is_admin, is_banned, created_at)
			 VALUES (?, 'anon', ?, ?, ?, NULL, NULL, 0, 0, ?)
			 ON CONFLICT(provider, provider_id) DO NOTHING`,
		)
		.bind(ulid(), providerId, displayName, key, Date.now())
		.run();
	const row = await getGhostByIpHash(db, providerId);
	if (!row) throw new Error("ghost insert returned no row");
	return row;
};

/**
 * The ghost an anonymous *comment* is attributed to: one per ip_hash **and**
 * name, `provider_id = "<ip_hash>:<nameKey(name)>"`.
 *
 * `getOrCreateGhost` keys on the ip_hash alone and keeps the first name it was
 * given, so everyone behind one office or carrier NAT posted under whichever of
 * them commented first, a reader who changed their name kept the old one, and a
 * reader who had voted first (which mints the ghost as "anon") commented as
 * "anon". The bare ip_hash ghost stays the identity for votes, reactions and
 * page engagement; only comment authorship moves here.
 *
 * A pre-existing bare ghost whose name already matches is adopted rather than
 * shadowed, so a returning commenter keeps their history (and the first-comment
 * hold's approved count) across the upgrade.
 *
 * Bans are per IP, not per ghost — see `isIpHashBarred`: a new name must not be
 * a way round one.
 */
export const getOrCreateCommentGhost = async (
	db: D1Database,
	ipHash: string,
	displayName: string,
): Promise<User> => {
	const key = nameKey(displayName) || displayName.toLowerCase();
	const providerId = `${ipHash}:${key}`;
	const { results } = await db
		.prepare(
			`SELECT ${USER_COLS}
			 FROM users WHERE provider = 'anon' AND provider_id IN (?, ?)`,
		)
		.bind(providerId, ipHash)
		.all<UserRow>();
	const keyed = results.find((r) => r.provider_id === providerId);
	if (keyed) return toUser(keyed);
	const legacy = results.find((r) => r.provider_id === ipHash);
	if (legacy && legacy.name !== "anon" && nameKey(legacy.name) === key) {
		return toUser(legacy);
	}
	// name_key lets `isNameClaimed` see who used a name first.
	return insertGhost(db, providerId, displayName, key);
};

/**
 * Whether any ghost on this ip_hash is refused — banned, or erased with its
 * provider_id somehow kept (unreachable today; see `resolveActor` on why it is
 * checked anyway): the bare ghost (votes, reactions) or any per-name comment
 * ghost. One banned name bars the whole IP, which is what a ban meant when
 * there was one ghost per IP. The range predicate is the
 * `<ip_hash>:` prefix, written so the (provider, provider_id) UNIQUE index
 * serves it (hex never contains ':' or ';').
 */
export const isIpHashBarred = async (
	db: D1Database,
	ipHash: string,
): Promise<boolean> => {
	const row = await db
		.prepare(
			`SELECT 1 AS hit FROM users
			 WHERE provider = 'anon' AND (is_banned = 1 OR erased_at IS NOT NULL)
			   AND (provider_id = ? OR (provider_id >= ? AND provider_id < ?))
			 LIMIT 1`,
		)
		.bind(ipHash, `${ipHash}:`, `${ipHash};`)
		.first<{ hit: number }>();
	return row !== null;
};

/**
 * Whether `userId` is one of this ip_hash's ghosts — the bare one or any
 * per-name comment ghost. An anonymous voter resolves to the bare ghost while
 * their comments sit on a per-name one, so `userId === comment.user_id` alone
 * no longer catches an anonymous self-vote. Keys on `provider_id`, not
 * `comments.ip_hash`, which the retention sweep clears.
 */
export const isGhostOfIpHash = async (
	db: D1Database,
	userId: string,
	ipHash: string,
): Promise<boolean> => {
	const row = await db
		.prepare(
			`SELECT 1 AS hit FROM users
			 WHERE id = ? AND provider = 'anon'
			   AND (provider_id = ? OR (provider_id >= ? AND provider_id < ?))`,
		)
		.bind(userId, ipHash, `${ipHash}:`, `${ipHash};`)
		.first<{ hit: number }>();
	return row !== null;
};

/** How long a name stays claimed after its holder's last approved comment. */
export const NAME_CLAIM_WINDOW_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * Whether a signed-in account holds this name key, so an anonymous commenter
 * may not take it. The account holds it when it has an approved comment in
 * the last `NAME_CLAIM_WINDOW_MS`, and its first approved comment predates
 * that of every anonymous author who used the name in the same window: a
 * later sign-up can't take an anonymous regular's name, and a name nobody has
 * used for a year is free again.
 *
 * The unary `+` on c.status keeps comments_status_created_idx out of index
 * selection: without it SQLite walks every approved comment on the site
 * instead of starting from idx_users_name_key.
 *
 * Only approved, live comments count, on both sides. Matching every account
 * would let anyone probe which names have signed in, and matching staff would
 * reveal who is staff; a name that shows on the page is already public, and so
 * is which use of it came first. Banned and erased rows hold nothing.
 */
export const isNameClaimed = async (
	db: D1Database,
	key: string,
	now = Date.now(),
): Promise<boolean> => {
	if (!key) return false;
	const row = await db
		.prepare(
			`SELECT MIN(CASE WHEN provider != 'anon' THEN first END) AS signed,
			        MIN(CASE WHEN provider = 'anon' THEN first END) AS anon
			 FROM (SELECT u.provider, MIN(c.created_at) AS first
			       FROM users u JOIN comments c ON c.user_id = u.id
			       WHERE u.name_key = ? AND u.erased_at IS NULL AND u.is_banned = 0
			         AND +c.status = 'approved' AND c.deleted_at IS NULL
			       GROUP BY u.id
			       HAVING MAX(c.created_at) >= ?)`,
		)
		.bind(key, now - NAME_CLAIM_WINDOW_MS)
		.first<{ signed: number | null; anon: number | null }>();
	if (row?.signed == null) return false;
	return row.anon == null || row.signed < row.anon;
};

/**
 * Upsert an OAuth user keyed on (provider, provider_id).
 *
 * On UPDATE we refresh non-security-sensitive display fields (name +
 * avatar_url) so an updated GitHub display name / avatar propagates.
 * We deliberately don't touch `email` or `is_admin` on UPDATE:
 *   - `email` is set once at create-time. Refreshing it from each token's
 *     profile means a compromised or relaxed provider can rewrite the
 *     email stored against an existing account, which has knock-on
 *     consequences (admin promotion via ADMIN_EMAILS, subscription
 *     fast-path matching).
 *   - `is_admin` is promoted only at create-time when the verified email
 *     matches ADMIN_EMAILS. Auto-promotion on every login means the
 *     operator can't safely demote an admin by editing ADMIN_EMAILS —
 *     the next login would re-promote them. Demotion (and out-of-band
 *     promotion) is now a manual SQL operation.
 */
export const upsertOauthUser = async (
	db: D1Database,
	provider: string,
	provider_id: string,
	name: string,
	email: string | null,
	avatar_url: string | null,
	adminEmails: Set<string>,
): Promise<User> => {
	const existing = await db
		.prepare(
			`SELECT ${USER_COLS}
			 FROM users WHERE provider = ? AND provider_id = ?`,
		)
		.bind(provider, provider_id)
		.first<UserRow>();

	if (existing) {
		await db
			.prepare(
				`UPDATE users
				    SET name = ?, name_key = ?, avatar_url = ?
				  WHERE id = ?`,
			)
			.bind(name, nameKey(name), avatar_url, existing.id)
			.run();
		return toUser({
			...existing,
			name,
			avatar_url,
		});
	}

	const shouldPromote = email != null && adminEmails.has(email.toLowerCase());
	const id = ulid();
	const now = Date.now();
	const is_admin = shouldPromote ? 1 : 0;
	const role: UserRole = shouldPromote ? "admin" : "user";
	await db
		.prepare(
			`INSERT INTO users (id, provider, provider_id, name, name_key, email,
			                    avatar_url, is_admin, is_banned, role, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
		)
		.bind(id, provider, provider_id, name, nameKey(name), email, avatar_url, is_admin, role, now)
		.run();
	return {
		id,
		provider,
		provider_id,
		name,
		email,
		avatar_url,
		is_admin: is_admin === 1,
		is_banned: false,
		role,
		created_at: now,
		erased_at: null,
	};
};

/** Look up a user by the identity they signed in with (e.g. discord + snowflake). */
export const getUserByProvider = async (
	db: D1Database,
	provider: string,
	providerId: string,
): Promise<User | null> => {
	const row = await db
		.prepare(
			`SELECT ${USER_COLS}
			 FROM users WHERE provider = ? AND provider_id = ?`,
		)
		.bind(provider, providerId)
		.first<UserRow>();
	return row ? toUser(row) : null;
};

export const getUser = async (
	db: D1Database,
	id: string,
): Promise<User | null> => {
	const row = await db
		.prepare(
			`SELECT ${USER_COLS}
			 FROM users WHERE id = ?`,
		)
		.bind(id)
		.first<UserRow>();
	return row ? toUser(row) : null;
};

type InsertCommentInput = {
	post_slug: string;
	parent_id: string | null;
	user_id: string;
	body_md: string;
	body_html: string;
	renderer_version: number;
	status?: CommentStatus;
	ip_hash: string | null;
	user_agent: string | null;
	/** 1-based; callers pass parent.depth + 1 (or 1 for a top-level comment).
	 *  Required, not defaulted: the caller has already loaded the parent to
	 *  validate it, and a silent default would let an unbounded reply chain
	 *  through the MAX_REPLY_DEPTH check that reads this column. */
	depth: number;
	as_staff?: boolean;
};

/**
 * The INSERT as an unrun statement plus the row it will create, so a caller can
 * put it in a batch with other writes (the image ledger) as one transaction.
 */
export const insertCommentStmt = (
	db: D1Database,
	input: InsertCommentInput,
): { stmt: D1PreparedStatement; comment: Comment } => {
	const id = ulid();
	const now = Date.now();
	const status: CommentStatus = input.status ?? "approved";
	const stmt = db
		.prepare(
			`INSERT INTO comments (
			   id, post_slug, parent_id, user_id, body_md, body_html,
			   renderer_version, status, edited_at, deleted_at, deleted_by,
			   ip_hash, user_agent, created_at, depth, as_staff)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?)`,
		)
		.bind(
			id,
			input.post_slug,
			input.parent_id,
			input.user_id,
			input.body_md,
			input.body_html,
			input.renderer_version,
			status,
			input.ip_hash,
			input.user_agent,
			now,
			input.depth,
			input.as_staff ? 1 : 0,
		);
	const comment: Comment = {
		id,
		post_slug: input.post_slug,
		parent_id: input.parent_id,
		user_id: input.user_id,
		body_md: input.body_md,
		body_html: input.body_html,
		renderer_version: input.renderer_version,
		status,
		edited_at: null,
		edited_by: null,
		deleted_at: null,
		deleted_by: null,
		ip_hash: input.ip_hash,
		user_agent: input.user_agent,
		created_at: now,
		depth: input.depth,
		score_up: 0,
		score_down: 0,
		pinned_at: null,
		as_staff: input.as_staff ? 1 : 0,
	};
	return { stmt, comment };
};

export const insertComment = async (
	db: D1Database,
	input: InsertCommentInput,
): Promise<Comment> => {
	const { stmt, comment } = insertCommentStmt(db, input);
	await stmt.run();
	return comment;
};

/** Number of direct replies to a comment, any status. */
export const countDirectReplies = async (db: D1Database, id: string): Promise<number> =>
	(
		await db
			.prepare("SELECT COUNT(*) AS n FROM comments WHERE parent_id = ?")
			.bind(id)
			.first<{ n: number }>()
	)?.n ?? 0;

export const getComment = async (
	db: D1Database,
	id: string,
): Promise<Comment | null> => {
	return await db
		.prepare(
			`SELECT id, post_slug, parent_id, user_id, body_md, body_html,
			        renderer_version, status, edited_at, edited_by, deleted_at, deleted_by,
			        ip_hash, user_agent, created_at, depth, score_up, score_down, pinned_at, as_staff
			 FROM comments WHERE id = ?`,
		)
		.bind(id)
		.first<Comment>();
};

/**
 * Batch-fetch comments by ID. Used by the digest job to avoid N+1 lookups
 * when rendering one digest with M comments.
 */
export const getCommentsByIds = async (
	db: D1Database,
	ids: string[],
): Promise<Map<string, Comment>> => {
	const unique = Array.from(new Set(ids));
	const out = new Map<string, Comment>();
	for (const part of chunk(unique, IN_BATCH)) {
		const placeholders = part.map(() => "?").join(",");
		const result = await db
			.prepare(
				`SELECT id, post_slug, parent_id, user_id, body_md, body_html,
				        renderer_version, status, edited_at, edited_by, deleted_at, deleted_by,
				        ip_hash, user_agent, created_at, depth, score_up, score_down, pinned_at, as_staff
				   FROM comments WHERE id IN (${placeholders})`,
			)
			.bind(...part)
			.all<Comment>();
		for (const row of result.results ?? []) out.set(row.id, row);
	}
	return out;
};

/**
 * Batch-fetch users by ID. Companion to getCommentsByIds for the digest job.
 */
export const getUsersByIds = async (
	db: D1Database,
	ids: string[],
): Promise<Map<string, User>> => {
	const unique = Array.from(new Set(ids));
	const out = new Map<string, User>();
	for (const part of chunk(unique, IN_BATCH)) {
		const placeholders = part.map(() => "?").join(",");
		const result = await db
			.prepare(
				`SELECT ${USER_COLS}
				   FROM users WHERE id IN (${placeholders})`,
			)
			.bind(...part)
			.all<UserRow>();
		for (const row of result.results ?? []) out.set(row.id, toUser(row));
	}
	return out;
};

/**
 * Visibility predicate for the public read path. Excludes `spam` and `pending`
 * — both are stored in D1 and visible in the admin queue, but never leak via
 * the public tree. `deleted` rows ARE returned so the tree builder can preserve
 * chain ancestry; their body_html is blanked at render time.
 *
 * When `viewer_id` is set, that one viewer additionally sees their OWN pending
 * comments, so posting into a moderated thread gives visible confirmation the
 * comment landed. Signed-in responses bypass the anonymous edge cache, so these
 * rows can never end up in a shared cached copy.
 */
const visiblePredicate = (
	viewer_id: string | null,
	alias = "",
): { sql: string; binds: string[] } => {
	const col = alias ? `${alias}.status` : "status";
	const user = alias ? `${alias}.user_id` : "user_id";
	if (!viewer_id) {
		return { sql: `${col} NOT IN ('spam', 'pending')`, binds: [] };
	}
	return {
		sql: `(${col} NOT IN ('spam', 'pending')
		       OR (${col} = 'pending' AND ${user} = ?))`,
		binds: [viewer_id],
	};
};

/**
 * Rows that render as themselves for this viewer: approved, plus the viewer's
 * own pending. Unlike visiblePredicate it excludes `deleted`, which renders
 * only as a placeholder and never justifies keeping a hidden parent.
 */
const livePredicate = (
	viewer_id: string | null,
	alias: string,
): { sql: string; binds: string[] } =>
	viewer_id
		? {
				sql: `(${alias}.status = 'approved' OR (${alias}.status = 'pending' AND ${alias}.user_id = ?))`,
				binds: [viewer_id],
			}
		: { sql: `${alias}.status = 'approved'`, binds: [] };

/**
 * Hard backstop on how many comment rows one page of a tree may pull out of D1.
 *
 * Pagination below is thread-scoped, so the normal cost of a page is "the
 * threads on it plus their replies". This bound exists for the pathological
 * shape that bounding alone doesn't cover: a single top-level comment with tens
 * of thousands of direct replies. D1's free tier allows 5M rows read per DAY
 * account-wide, so an unbounded read on one popular slug is an account-wide
 * outage primitive; truncating a freakishly large thread is strictly better,
 * and the caller logs when it happens so the operator isn't guessing.
 */
export const TREE_ROW_LIMIT = 2000;

/**
 * Cap on the tree walk, whatever the rows' status. The output LIMIT bounds
 * what is returned, not what the walk reads; this bounds the read. Each level
 * of the walk reads at most this many rows and no level starts once this many
 * have been walked, so one call walks fewer than 2 × TREE_SCAN_LIMIT rows
 * however wide or deep the threads are. Hidden LEAVES are not capped: they
 * never enter the walk, but each costs one row read plus one index probe
 * (see listCommentsForThreads).
 */
export const TREE_SCAN_LIMIT = 2 * TREE_ROW_LIMIT;

export type ThreadRef = { id: string; score: number; created_at: number };

/**
 * The sort orders a comment tree can be served in.
 *
 * Declared here, at the layer that writes the ORDER BY, and imported by
 * everything downstream (cache key, routes, settings whitelist) rather than
 * respelled as an inline union at each site — a fourth hand-written copy is a
 * fourth place to forget when a sort is added.
 *
 * The runtime array is the source of truth and the type is derived from it,
 * because two of the consumers need to *enumerate* the sorts, not just narrow
 * to one: `bustTreeCache` drops a cached first page per sort, and the
 * `default_sort` setting whitelists its options. Both would silently go stale
 * against a type-only union.
 */
export const COMMENT_SORTS = ["new", "top", "old"] as const;
export type CommentSort = (typeof COMMENT_SORTS)[number];

/**
 * The public score a thread sorts and pages on. A non-approved root (a hidden
 * root kept for its live replies, or a deleted one) renders with zero votes,
 * so it must sort and cursor as 0 too — its real score would otherwise leak
 * through its position and through the `<score>:<id>` cursor.
 */
const THREAD_SCORE =
	"(CASE WHEN status = 'approved' THEN score_up - score_down ELSE 0 END)";

/**
 * One page of top-level thread ids in the requested sort order, plus the two
 * values a keyset cursor needs: net score (for `top`) and `created_at` (for
 * `new`/`old`).
 *
 * Chronological sorts order and cursor on `(created_at, id)`, never on id
 * alone. Live writes mint time-prefixed ULIDs, so id order happens to track
 * time order for them — but imports keep the source's historical `created_at`
 * under a fresh ULID, and a bare-id cursor skips or repeats those rows. id is
 * the tiebreaker for equal timestamps; the pair is a total order because ids
 * are unique.
 *
 * `top` orders on `(THREAD_SCORE DESC, id DESC)`: the net score for an
 * approved root, 0 for any other.
 *
 * Cursors are row-value comparisons, `(created_at, id) < (?, ?)`, not the
 * expanded `a < ? OR (a = ? AND b < ?)`. D1 binds positional `?`, so SQLite
 * cannot see that the two `a` placeholders carry the same value and plans the
 * OR form as a scan plus a temp sort; the row-value form seeks on
 * comments_root_chrono_idx (migration 0030). `top` adds a redundant scalar
 * bound on THREAD_SCORE because SQLite will not seek an expression-index
 * column through a row-value comparison. tests/queries-comments-realdb.test.ts
 * pins the plans.
 *
 * A hidden root (spam, or someone else's pending) is a thread when it has a
 * live direct child, so its approved replies stay reachable under a
 * placeholder. Known ceiling: a hidden root whose live descendants all sit
 * below a non-live level (a second hidden row, or a deleted one) stays
 * unpaged. Probe with a bounded recursive EXISTS if that shape ever shows up.
 *
 * Cursor semantics: return rows strictly after the cursor position in the
 * requested order. The caller passes `limit = pageSize + 1` to learn whether a
 * next page exists.
 *
 * The approved pinned thread is excluded in every sort and on every page (a
 * dormant pin on a hidden row pages normally); the route prepends it to page
 * one (getPinnedThreadRef), so it never repeats and never moves a cursor.
 */
export const listThreadRefsForPost = async (
	db: D1Database,
	post_slug: string,
	opts: {
		sort: CommentSort;
		limit: number;
		cursor?: { score?: number; created_at?: number; id: string } | null;
		viewer_id?: string | null;
	},
): Promise<ThreadRef[]> => {
	const visible = visiblePredicate(opts.viewer_id ?? null);
	const live = livePredicate(opts.viewer_id ?? null, "ch");
	let cursorSql = "";
	const cursorBinds: (string | number)[] = [];
	if (opts.cursor) {
		if (opts.sort === "top") {
			const score = opts.cursor.score ?? 0;
			// Scalar bound first, tuple second. The tuple is the exact boundary;
			// the scalar is what SQLite actually seeks on, because it will not
			// seek an expression-index column through a row-value comparison
			// (plans as `(post_slug=?)` without it, a full scan of the slug's
			// roots). Within one score value the index is still walked from the
			// top of that score group.
			cursorSql = `AND ${THREAD_SCORE} <= ? AND (${THREAD_SCORE}, id) < (?, ?)`;
			cursorBinds.push(score, score, opts.cursor.id);
		} else if (typeof opts.cursor.created_at === "number") {
			const ts = opts.cursor.created_at;
			cursorSql =
				opts.sort === "old"
					? "AND (created_at, id) > (?, ?)"
					: "AND (created_at, id) < (?, ?)";
			cursorBinds.push(ts, opts.cursor.id);
		}
		// A chronological cursor without created_at is not a position we can
		// name; the route resolves legacy bare-id cursors before calling here
		// (see getThreadCreatedAt), so this branch only guards a programming
		// error and pages from the start.
	}
	const order =
		opts.sort === "top"
			? `${THREAD_SCORE} DESC, id DESC`
			: opts.sort === "old"
				? "created_at ASC, id ASC"
				: "created_at DESC, id DESC";
	const result = await db
		.prepare(
			`SELECT id, ${THREAD_SCORE} AS score, created_at
			   FROM comments
			  WHERE post_slug = ? AND parent_id IS NULL
			    AND (pinned_at IS NULL OR status <> 'approved')
			    AND (${visible.sql}
			         OR EXISTS (SELECT 1 FROM comments ch
			                     WHERE ch.parent_id = comments.id AND ${live.sql}))
			    ${cursorSql}
			  ORDER BY ${order}
			  LIMIT ?`,
		)
		.bind(post_slug, ...visible.binds, ...live.binds, ...cursorBinds, opts.limit)
		.all<ThreadRef>();
	return result.results ?? [];
};

/**
 * `created_at` of one top-level thread on a slug, or null when the id is not a
 * top-level thread of that post. Used once per request to upgrade a legacy
 * bare-ULID chronological cursor to the `(created_at, id)` pair. Scoped to the
 * slug so a cursor minted on one thread cannot probe another.
 */
export const getThreadCreatedAt = async (
	db: D1Database,
	post_slug: string,
	id: string,
): Promise<number | null> => {
	const row = await db
		.prepare(
			"SELECT created_at FROM comments WHERE id = ? AND post_slug = ? AND parent_id IS NULL",
		)
		.bind(id, post_slug)
		.first<{ created_at: number }>();
	return row ? row.created_at : null;
};

/**
 * The post's pinned top-level thread, as a ThreadRef, or null. At most one row
 * can match (comments_pinned_idx). `status = 'approved'` is the only thing
 * that retires a pin when the comment is hidden: no status writer clears
 * pinned_at, so a spammed or deleted pin goes dormant here and pages normally
 * in listThreadRefsForPost.
 *
 * `.first()`, not `.all()` plus LIMIT: one row by construction. The unary
 * `+` on status keeps it out of index selection, so SQLite uses
 * comments_pinned_idx instead of an approved-row scan through
 * comments_post_idx (the (post_slug, status, created_at) index from 0001).
 */
export const getPinnedThreadRef = async (
	db: D1Database,
	post_slug: string,
): Promise<ThreadRef | null> =>
	await db
		.prepare(
			`SELECT id, (score_up - score_down) AS score, created_at
			   FROM comments
			  WHERE post_slug = ? AND pinned_at IS NOT NULL
			    AND parent_id IS NULL AND +status = 'approved'`,
		)
		.bind(post_slug)
		.first<ThreadRef>();

/**
 * Pin or unpin one comment. Pinning is a two-statement batch — clear the
 * post's current pin, then set the target — in that order, because the
 * partial UNIQUE index rejects a second non-NULL pinned_at on the slug. The
 * setter repeats the pinnable predicate so a comment spammed between the
 * caller's check and this write is not pinned.
 */
export const setCommentPin = async (
	db: D1Database,
	comment: { id: string; post_slug: string },
	pinned: boolean,
): Promise<void> => {
	if (!pinned) {
		await db
			.prepare("UPDATE comments SET pinned_at = NULL WHERE id = ?")
			.bind(comment.id)
			.run();
		return;
	}
	await db.batch([
		db
			.prepare(
				"UPDATE comments SET pinned_at = NULL WHERE post_slug = ? AND pinned_at IS NOT NULL",
			)
			.bind(comment.post_slug),
		db
			.prepare(
				`UPDATE comments SET pinned_at = ?
				  WHERE id = ? AND parent_id IS NULL AND status = 'approved'`,
			)
			.bind(Date.now(), comment.id),
	]);
};

/**
 * Every comment the tree needs for the given top-level threads: live rows
 * (approved, plus the viewer's own pending), the hidden or deleted ancestors
 * that keep them reachable, and — when `keepAllDeleted` is set — deleted rows
 * with no hidden row between them and their nearest live ancestor. The
 * selection happens HERE, before the output LIMIT, so a pile of spam can't
 * fill TREE_ROW_LIMIT and push approved replies out. buildTree applies the
 * same rule again (keepableSet).
 *
 * Replaces a query that selected EVERY comment on the slug with no LIMIT at
 * all: ~5,000 rows on a busy post, multiplied by the four-to-five queries this
 * endpoint runs, put D1's 5M daily row-read cap within reach of about a
 * thousand unauthenticated requests.
 *
 * How the walk works. `thread_level` walks down from the seeds through every
 * status, one LEVEL per recursive step: each step's row holds that whole level
 * as a JSON array of nodes. Each node carries `need` — the non-live ancestors
 * between it and its nearest live ancestor — and `tainted` — whether a hidden
 * row is among them; `carry`/`ctaint` are the same two as its children inherit
 * them. `keep` is then: live rows, the `need` of live rows, and (when keeping
 * deleted) untainted deleted rows plus their `need`.
 *
 * Cost. Why levels and not one row per step: SQLite stops a row-at-a-time
 * recursive CTE at its LIMIT but keeps iterating the parent index past it, so
 * 50,000 replies under one comment cost 4.6× the VM steps of 5,000 for the
 * same 4,000 rows walked. Here each level's children come from a plain
 * `LIMIT ?3` subquery, which does stop the scan, and no level starts once ?3
 * rows have been walked: under 2 × TREE_SCAN_LIMIT rows visited whatever the
 * width or depth. Rows that enter the walk are capped; hidden LEAVES are not.
 * A hidden leaf is filtered out in the level subquery's WHERE, before its
 * LIMIT, so it never counts toward the cap and never produces a walk or output
 * row. It still costs one table-row read (for `status`) plus one probe of
 * comments_parent_idx, which is (parent_id) only: the same cost as before this
 * change. Bounding it needs a covering (parent_id, status, user_id) index or
 * counting scanned children, deliberately not done here. A child is walked
 * only from its parent's level, so the cap never orphans a row. A parent_id
 * cycle from a bad import keeps every level non-empty, so the cap is also its
 * guard.
 *
 * `truncated` reports that either cap fired; the caller logs it. The walk
 * metadata comes from a one-row LEFT JOIN, so it arrives (with a NULL comment)
 * even when the keep set is empty — a capped walk that kept nothing must still
 * warn. Rows come back created_at ASC so the builder's sibling ordering is a
 * no-op scan.
 *
 * Numbered binds, because the live test appears many times: ?1 viewer (NULL
 * for anonymous, which matches no user_id), ?2 thread ids as ONE JSON array
 * (D1 caps a query at 100 bound parameters and a page is up to 200 threads),
 * ?3 scan cap, ?4 keep-deleted flag, ?5 row cap.
 */
export const listCommentsForThreads = async (
	db: D1Database,
	threadIds: string[],
	viewer_id: string | null = null,
	keepAllDeleted = false,
): Promise<{ rows: TreeComment[]; truncated: boolean }> => {
	if (threadIds.length === 0) return { rows: [], truncated: false };
	const live = (a: string) =>
		`(${a}.status = 'approved' OR (${a}.status = 'pending' AND ${a}.user_id = ?1))`;
	const hidden = (a: string) => `${a}.status IN ('spam', 'pending')`;
	// One walked row as a JSON node; `carry`/`ctaint` are what its children
	// inherit as `need`/`tainted`.
	const node = (a: string, need: string, carry: string, tainted: string) =>
		`json_object('id', ${a}.id, 'status', ${a}.status, 'live', ${live(a)}, 'need', ${need},
		   'carry', CASE WHEN ${live(a)} THEN json('[]') ELSE ${carry} END,
		   'tainted', ${tainted},
		   'ctaint', CASE WHEN ${live(a)} THEN 0 ELSE (${tainted} OR ${hidden(a)}) END)`;
	const result = await db
		.prepare(
			`WITH RECURSIVE thread_level(nodes, before) AS (
			 	SELECT json_group_array(${node("s", "json('[]')", "json_array(s.id)", "0")}), 0
			 	  FROM comments s
			 	 WHERE s.id IN (SELECT value FROM json_each(?2))
			 	UNION ALL
			 	SELECT (SELECT json_group_array(${node("c", "json(c.pcarry)", "json_insert(c.pcarry, '$[#]', c.id)", "c.pctaint")})
			 	          FROM (SELECT c.id, c.status, c.user_id, p.value ->> 'carry' AS pcarry, p.value ->> 'ctaint' AS pctaint
			 	                  FROM json_each(l.nodes) p
			 	                  JOIN comments c ON c.parent_id = p.value ->> 'id'
			 	                 WHERE ${live("c")} OR c.status = 'deleted'
			 	                    OR EXISTS (SELECT 1 FROM comments g WHERE g.parent_id = c.id)
			 	                 LIMIT ?3) c),
			 	       l.before + json_array_length(l.nodes)
			 	  FROM thread_level l
			 	 WHERE json_array_length(l.nodes) > 0
			 	   AND l.before + json_array_length(l.nodes) < ?3
			 ),
			 thread AS (
			 	SELECT j.value ->> 'id' AS id, j.value ->> 'status' AS status,
			 	       j.value ->> 'live' AS live, j.value -> 'need' AS need,
			 	       j.value ->> 'tainted' AS tainted
			 	  FROM thread_level, json_each(thread_level.nodes) j
			 ),
			 keep(id) AS (
			 	SELECT id FROM thread WHERE live
			 	UNION SELECT j.value FROM thread t, json_each(t.need) j WHERE t.live
			 	UNION SELECT id FROM thread WHERE ?4 AND status = 'deleted' AND NOT tainted
			 	UNION SELECT j.value FROM thread t, json_each(t.need) j
			 	       WHERE ?4 AND t.status = 'deleted' AND NOT t.tainted
			 )
			 SELECT m.walked, ${TREE_COLUMNS}
			   FROM (SELECT max(before + json_array_length(nodes)) AS walked FROM thread_level) m
			   LEFT JOIN comments ON comments.id IN (SELECT id FROM keep)
			  ORDER BY comments.created_at ASC, comments.id ASC
			  LIMIT ?5`,
		)
		.bind(
			viewer_id,
			JSON.stringify(threadIds),
			TREE_SCAN_LIMIT,
			keepAllDeleted ? 1 : 0,
			TREE_ROW_LIMIT + 1,
		)
		.all<TreeComment & { walked: number }>();
	const all = result.results ?? [];
	const walked = all[0]?.walked ?? 0;
	// An empty keep set still yields the metadata row, with a NULL comment.
	const rows = all.filter((r) => r.id !== null);
	const truncated = rows.length > TREE_ROW_LIMIT || walked >= TREE_SCAN_LIMIT;
	return { rows: rows.slice(0, TREE_ROW_LIMIT), truncated };
};

/**
 * Latest N approved comments for a post, joined with author name, for the
 * per-post RSS feed. Uses comments_post_status_created_id_idx (migration 0037)
 * to seek (post_slug, status) in (created_at DESC, id DESC) order without a
 * temp B-tree or regressing to comments_created_idx under ANALYZE.
 */
export const listLatestApprovedComments = async (
	db: D1Database,
	post_slug: string,
	limit: number,
): Promise<(Comment & { author_name: string })[]> => {
	const result = await db
		.prepare(
			`SELECT c.id, c.post_slug, c.parent_id, c.user_id, c.body_md, c.body_html,
			        c.renderer_version, c.status, c.edited_at, c.edited_by, c.deleted_at, c.deleted_by,
			        c.ip_hash, c.user_agent, c.created_at, c.depth, c.score_up, c.score_down, c.pinned_at, c.as_staff,
			        u.name AS author_name
			   FROM comments c
			   JOIN users u ON u.id = c.user_id
			  WHERE c.post_slug = ? AND c.status = 'approved'
			  ORDER BY c.created_at DESC, c.id DESC
			  LIMIT ?`,
		)
		.bind(post_slug, limit)
		.all<Comment & { author_name: string }>();
	return result.results ?? [];
};

export type RecentComment = {
	id: string;
	post_slug: string;
	body_html: string;
	created_at: number;
	edited_at: number | null;
	author_name: string;
	post_title: string | null;
	post_url: string | null;
};

const RECENT_INSTALL_SQL = `SELECT c.id, c.post_slug, c.body_html, c.created_at, c.edited_at,
			        u.name AS author_name, p.title AS post_title, p.url AS post_url
			   FROM comments c
			   JOIN users u ON u.id = c.user_id
			   LEFT JOIN posts p ON p.slug = c.post_slug
			  WHERE c.status = 'approved'
			  ORDER BY c.created_at DESC, c.id DESC
			  LIMIT ?`;

/**
 * Per-site recent approved comments for the site feed. ?1 is a JSON array of
 * slugs, ?2 the limit. The unary `+` on c.status keeps SQLite on
 * comments_post_idx, as in listLatestApprovedComments. Cost: the index then
 * reads every comment row on these posts (all statuses, spam included) and
 * sorts. That is bounded by the site's total comment count, once per cache
 * miss. If this shows up in production, a future indexed `posts.origin` column
 * is the upgrade path.
 */
export const RECENT_BY_SLUGS_SQL = `SELECT c.id, c.post_slug, c.body_html, c.created_at, c.edited_at,
			        u.name AS author_name, p.title AS post_title, p.url AS post_url
			   FROM comments c
			   JOIN users u ON u.id = c.user_id
			   LEFT JOIN posts p ON p.slug = c.post_slug
			  WHERE +c.status = 'approved'
			    AND c.post_slug IN (SELECT value FROM json_each(?1))
			  ORDER BY c.created_at DESC, c.id DESC
			  LIMIT ?2`;

/**
 * Recent approved comments across the install (slugs null) or across the
 * given slugs. An empty slug list returns [] without a statement.
 */
export const listRecentApprovedComments = async (
	db: D1Database,
	limit: number,
	slugs: string[] | null,
): Promise<RecentComment[]> => {
	if (slugs !== null && slugs.length === 0) return [];
	const stmt =
		slugs === null
			? db.prepare(RECENT_INSTALL_SQL).bind(limit)
			: db.prepare(RECENT_BY_SLUGS_SQL).bind(JSON.stringify(slugs), limit);
	const result = await stmt.all<RecentComment>();
	return result.results ?? [];
};

/** Slug and public URL for every post that has one. */
export const listPostUrls = async (
	db: D1Database,
): Promise<{ slug: string; url: string }[]> => {
	const result = await db
		.prepare("SELECT slug, url FROM posts WHERE url IS NOT NULL")
		.all<{ slug: string; url: string }>();
	return result.results ?? [];
};

/**
 * Approved comment counts for multiple slugs in one round-trip.
 * Returns a Map keyed by slug; missing/zero slugs are not present.
 */
export const countApprovedCommentsBySlugs = async (
	db: D1Database,
	slugs: string[],
): Promise<Map<string, number>> => {
	if (slugs.length === 0) return new Map();
	const placeholders = slugs.map(() => "?").join(",");
	const result = await db
		.prepare(
			`SELECT post_slug, COUNT(*) AS count
			   FROM comments
			  WHERE status = 'approved' AND post_slug IN (${placeholders})
			  GROUP BY post_slug`,
		)
		.bind(...slugs)
		.all<{ post_slug: string; count: number }>();
	const out = new Map<string, number>();
	for (const row of result.results ?? []) {
		out.set(row.post_slug, row.count);
	}
	return out;
};

/**
 * Read every operator-set row from the `settings` key/value store as a plain
 * map. Absent keys mean "inherit env/default" — the resolution layer
 * (src/lib/settings.ts) decides precedence, not this function.
 */
export const getAllSettings = async (
	db: D1Database,
): Promise<Record<string, string>> => {
	const result = await db
		.prepare("SELECT key, value FROM settings")
		.all<{ key: string; value: string }>();
	const out: Record<string, string> = {};
	for (const row of result.results ?? []) {
		out[row.key] = row.value;
	}
	return out;
};

/**
 * Read a single settings row. Returns null when absent (inherit env/default).
 * Used for ad-hoc operator markers (e.g. the Telegram digest's last-sent
 * timestamp) that aren't part of the flag/number resolution layer.
 */
export const getSetting = async (
	db: D1Database,
	key: string,
): Promise<string | null> => {
	const row = await db
		.prepare("SELECT value FROM settings WHERE key = ?")
		.bind(key)
		.first<{ value: string }>();
	return row?.value ?? null;
};

/**
 * Upsert a single operator setting. Callers validate the key against the
 * known flag allowlist before writing; this wrapper does not.
 */
/**
 * Atomic batch for settings writes, per-key resets, and the corresponding
 * `settings.update` audit entry. Prevents partial applies when one write fails.
 */
export const applySettingsBatch = async (
	db: D1Database,
	args: {
		sets: Array<{ key: string; value: string }>;
		deletes: string[];
		audit: { adminId: string; meta: Record<string, unknown> };
	},
): Promise<void> => {
	const now = Date.now();
	const stmts: D1PreparedStatement[] = [];
	for (const { key, value } of args.sets) {
		stmts.push(
			db
				.prepare(
					`INSERT INTO settings (key, value, updated_at)
					 VALUES (?, ?, ?)
					 ON CONFLICT(key) DO UPDATE SET value = excluded.value,
					                               updated_at = excluded.updated_at`,
				)
				.bind(key, value, now),
		);
	}
	if (args.deletes.length > 0) {
		stmts.push(
			db
				.prepare(
					`DELETE FROM settings WHERE key IN (SELECT value FROM json_each(?))`,
				)
				.bind(JSON.stringify(args.deletes)),
		);
	}
	stmts.push(
		db
			.prepare(
				`INSERT INTO audit_log
				   (id, admin_id, action, target_kind, target_id, reason, meta, created_at)
				 VALUES (?, ?, 'settings.update', 'system', 'settings', NULL, ?, ?)`,
			)
			.bind(ulid(), args.audit.adminId, JSON.stringify(args.audit.meta), now),
	);
	await db.batch(stmts);
};

export const setSetting = async (
	db: D1Database,
	key: string,
	value: string,
): Promise<void> => {
	await db
		.prepare(
			`INSERT INTO settings (key, value, updated_at)
			 VALUES (?, ?, ?)
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value,
			                               updated_at = excluded.updated_at`,
		)
		.bind(key, value, Date.now())
		.run();
};

/**
 * Delete operator settings rows by key, restoring env/default inheritance for
 * those flags. No-op for an empty list.
 */
export const deleteSettings = async (
	db: D1Database,
	keys: string[],
): Promise<void> => {
	if (keys.length === 0) return;
	const placeholders = keys.map(() => "?").join(",");
	await db
		.prepare(`DELETE FROM settings WHERE key IN (${placeholders})`)
		.bind(...keys)
		.run();
};

/**
 * Rewrite a comment's body, optionally re-routing its moderation status in the
 * same statement.
 *
 * `status` is passed when the edit's spam re-evaluation quarantines it. Folding
 * it into this one UPDATE keeps an edit at a single D1 row-write, and leaves the
 * common case (no status change) byte-identical to before.
 */
export const updateCommentBodyStmt = (
	db: D1Database,
	id: string,
	body_md: string,
	body_html: string,
	renderer_version: number,
	status?: CommentStatus,
): D1PreparedStatement => {
	const now = Date.now();
	return status === undefined
		? db
				.prepare(
					`UPDATE comments
					    SET body_md = ?, body_html = ?, renderer_version = ?,
					        edited_at = ?, edited_by = 'author'
					  WHERE id = ? AND status IN ('approved', 'pending')
					    AND (edited_by IS NULL OR edited_by != 'moderator')`,
				)
				.bind(body_md, body_html, renderer_version, now, id)
		: db
				.prepare(
					`UPDATE comments
					    SET body_md = ?, body_html = ?, renderer_version = ?,
					        edited_at = ?, edited_by = 'author', status = ?
					  WHERE id = ? AND status IN ('approved', 'pending')
					    AND (edited_by IS NULL OR edited_by != 'moderator')`,
				)
				.bind(body_md, body_html, renderer_version, now, status, id);
};

export const updateCommentBody = async (
	db: D1Database,
	id: string,
	body_md: string,
	body_html: string,
	renderer_version: number,
	status?: CommentStatus,
): Promise<void> => {
	await updateCommentBodyStmt(db, id, body_md, body_html, renderer_version, status).run();
};

/**
 * Run first in an edit's batch. Raises "malformed JSON" (the same json('')
 * trick as attachGuardStmt) unless the comment is still approved or pending,
 * so a moderator delete or spam that lands between the edit's read and its
 * batch rolls the whole edit back instead of rewriting a removed comment.
 */
export const editGuardStmt = (db: D1Database, id: string): D1PreparedStatement =>
	db
		.prepare(
			`SELECT CASE WHEN NOT EXISTS (
			   SELECT 1 FROM comments
			    WHERE id = ?
			      AND status IN ('approved', 'pending')
			      AND (edited_by IS NULL OR edited_by != 'moderator')
			 ) THEN json('') END`,
		)
		.bind(id);

export type AdminEditCommentBodyResult =
	| {
			ok: true;
			id: string;
			postSlug: string;
			editedAt: number;
			editedBy: "moderator";
			detachedImages: number;
	  }
	| { ok: false; error: "not_found" | "comment_deleted" }
	| { ok: false; error: "edit_conflict"; editedAt: number | null };

const isBatchGuardError = (err: unknown): boolean =>
	String(err).includes("malformed JSON");

/**
 * Admin/moderator edit or redaction of a live, pending, or spam comment.
 * Atomically checks status and optional optimistic `expectedEditedAt`,
 * updates body/html/edited_at/edited_by='moderator', optionally detaches
 * removed uploads with `created_at = 0` (blocking author re-claim and making
 * them immediately eligible for R2 deletion), and records a `comment.redact`
 * audit row containing lengths and image count ONLY (never body text).
 */
export const adminEditCommentBody = async (args: {
	db: D1Database;
	id: string;
	adminId: string;
	bodyMd: string;
	bodyHtml: string;
	rendererVersion: number;
	reason: string | null;
	expectedEditedAt?: number | null;
	detachKeepKeys: string[] | null;
	now?: number;
}): Promise<AdminEditCommentBodyResult> => {
	const existing = await getComment(args.db, args.id);
	if (!existing) return { ok: false, error: "not_found" };
	if (existing.status === "deleted") return { ok: false, error: "comment_deleted" };
	if (
		args.expectedEditedAt !== undefined &&
		existing.edited_at !== args.expectedEditedAt
	) {
		return { ok: false, error: "edit_conflict", editedAt: existing.edited_at };
	}

	const now = args.now ?? Date.now();
	let expectedDetached = 0;
	if (args.detachKeepKeys !== null) {
		const keepSet = new Set(args.detachKeepKeys);
		const existingUploads = await listCommentUploads(args.db, args.id);
		expectedDetached = existingUploads.filter((u) => !keepSet.has(u.key)).length;
	}

	const hasExpected = args.expectedEditedAt !== undefined;
	const expectedClause = !hasExpected
		? ""
		: args.expectedEditedAt === null
			? " AND edited_at IS NULL"
			: " AND edited_at = ?";
	const expectedBinds: (number | string)[] =
		typeof args.expectedEditedAt === "number" ? [args.expectedEditedAt] : [];

	const guardStmt = args.db
		.prepare(
			`SELECT CASE WHEN NOT EXISTS (
			   SELECT 1 FROM comments
			    WHERE id = ?
			      AND status IN ('approved', 'pending', 'spam')${expectedClause}
			 ) THEN json('') END`,
		)
		.bind(args.id, ...expectedBinds);

	const updateStmt = args.db
		.prepare(
			`UPDATE comments
			    SET body_md = ?, body_html = ?, renderer_version = ?,
			        edited_at = ?, edited_by = 'moderator'
			  WHERE id = ? AND status IN ('approved', 'pending', 'spam')${expectedClause}`,
		)
		.bind(
			args.bodyMd,
			args.bodyHtml,
			args.rendererVersion,
			now,
			args.id,
			...expectedBinds,
		);

	const stmts: D1PreparedStatement[] = [guardStmt, updateStmt];
	let detachIdx = -1;
	if (args.detachKeepKeys !== null) {
		detachIdx = stmts.length;
		// created_at = 0 prevents author re-claim inside the 23h attach window
		// and puts detached rows at the front of releaseDeletedImages().
		stmts.push(detachStmt(args.db, args.id, args.detachKeepKeys, 0));
	}
	// Never store old or new comment text in audit_log.
	stmts.push(
		args.db
			.prepare(
				`INSERT INTO audit_log
				   (id, admin_id, action, target_kind, target_id, reason, meta, created_at)
				 VALUES (?, ?, 'comment.redact', 'comment', ?, ?, ?, ?)`,
			)
			.bind(
				ulid(),
				args.adminId,
				args.id,
				args.reason,
				JSON.stringify({
					prev_len: existing.body_md.length,
					next_len: args.bodyMd.length,
					detached_images: expectedDetached,
				}),
				now,
			),
	);

	try {
		const results = await args.db.batch(stmts);
		const actualDetached =
			detachIdx !== -1 ? (results[detachIdx]?.meta?.changes ?? 0) : 0;
		return {
			ok: true,
			id: args.id,
			postSlug: existing.post_slug,
			editedAt: now,
			editedBy: "moderator",
			detachedImages: actualDetached,
		};
	} catch (err) {
		if (!isBatchGuardError(err)) throw err;
		const after = await getComment(args.db, args.id);
		if (!after) return { ok: false, error: "not_found" };
		if (after.status === "deleted") return { ok: false, error: "comment_deleted" };
		return { ok: false, error: "edit_conflict", editedAt: after.edited_at };
	}
};

/**
 * Run first in a reply insert's batch. Raises "malformed JSON" (the same
 * json('') trick as attachGuardStmt) unless the parent comment is still live
 * for this author (approved, or the author's own pending comment). Closes the
 * TOCTOU race where a parent is deleted or spammed between the read and insert.
 */
export const parentLiveGuardStmt = (
	db: D1Database,
	parentId: string,
	authorId: string,
	postSlug: string,
): D1PreparedStatement =>
	db
		.prepare(
			`SELECT CASE WHEN NOT EXISTS (
			   SELECT 1 FROM comments
			    WHERE id = ? AND post_slug = ?
			      AND (status = 'approved' OR (status = 'pending' AND user_id = ?))
			 ) THEN json('') END`,
		)
		.bind(parentId, postSlug, authorId);

/**
 * Toggle a (comment_id, user_id, kind) reaction. Returns the new state:
 *   { added: true }  — the row was inserted (user just reacted)
 *   { added: false } — the row existed and was deleted (user un-reacted)
 *
 * One round-trip via INSERT … ON CONFLICT … DO NOTHING + a follow-up
 * delete when the conflict path fires. D1 doesn't surface ROW_CHANGED
 * reliably across versions, so we use changes() from the run() metadata.
 */
export const toggleReaction = async (
	db: D1Database,
	comment_id: string,
	user_id: string,
	kind: string,
): Promise<{ added: boolean }> => {
	const now = Date.now();
	const ins = await db
		.prepare(
			`INSERT INTO reactions (comment_id, user_id, kind, created_at)
			 VALUES (?, ?, ?, ?)
			 ON CONFLICT(comment_id, user_id, kind) DO NOTHING`,
		)
		.bind(comment_id, user_id, kind, now)
		.run();
	if (ins.meta.changes && ins.meta.changes > 0) {
		return { added: true };
	}
	await db
		.prepare(
			`DELETE FROM reactions
			 WHERE comment_id = ? AND user_id = ? AND kind = ?`,
		)
		.bind(comment_id, user_id, kind)
		.run();
	return { added: false };
};

export type ReactionSummary = {
	comment_id: string;
	kind: string;
	count: number;
};

/**
 * Aggregate reactions for a set of comments: (comment_id, kind, count).
 * Caller pivots to per-comment buckets. Scoped to the ids on the page rather
 * than the whole post so a 5,000-comment thread does not pay for every
 * reaction on every page request.
 */
export const listReactionsForComments = async (
	db: D1Database,
	comment_ids: readonly string[],
): Promise<ReactionSummary[]> => {
	const chunks = chunk(comment_ids, IN_BATCH);
	if (chunks.length === 0) return [];
	const stmts = chunks.map((batch) => {
		const placeholders = batch.map(() => "?").join(",");
		return db
			.prepare(
				`SELECT r.comment_id, r.kind, COUNT(*) AS count
				 FROM reactions r
				 WHERE r.comment_id IN (${placeholders})
				 GROUP BY r.comment_id, r.kind`,
			)
			.bind(...batch);
	});
	const results = await db.batch<ReactionSummary>(stmts);
	const out: ReactionSummary[] = [];
	for (const result of results) out.push(...(result.results ?? []));
	return out;
};

/**
 * Aggregate reactions for a single comment: (kind, count).
 *
 * The post-wide query above is what builds the tree; this one exists for the
 * toggle endpoint, which needs authoritative counts for exactly one comment so
 * the widget can patch that comment in place instead of re-fetching the thread.
 */
export const listReactionsForComment = async (
	db: D1Database,
	comment_id: string,
): Promise<{ kind: string; count: number }[]> => {
	const result = await db
		.prepare(
			`SELECT kind, COUNT(*) AS count
			   FROM reactions
			  WHERE comment_id = ?
			  GROUP BY kind`,
		)
		.bind(comment_id)
		.all<{ kind: string; count: number }>();
	return result.results ?? [];
};

/** `comment_id|kind` pairs the viewer has reacted with, over a set of comments. */
export const listUserReactionsOnComments = async (
	db: D1Database,
	comment_ids: readonly string[],
	user_id: string,
): Promise<Set<string>> => {
	const chunks = chunk(comment_ids, IN_BATCH);
	if (chunks.length === 0) return new Set<string>();
	const stmts = chunks.map((batch) => {
		const placeholders = batch.map(() => "?").join(",");
		return db
			.prepare(
				`SELECT r.comment_id, r.kind
				 FROM reactions r
				 WHERE r.comment_id IN (${placeholders}) AND r.user_id = ?`,
			)
			.bind(...batch, user_id);
	});
	const results = await db.batch<{ comment_id: string; kind: string }>(stmts);
	const out = new Set<string>();
	for (const result of results) {
		for (const row of result.results ?? []) out.add(`${row.comment_id}|${row.kind}`);
	}
	return out;
};

// -- Page-level engagement (react / vote on the article itself) -------------
//
// Mirrors the comment-level reaction/vote helpers above but keys on
// posts(slug). The caller must ensure the post row exists (upsertPost) before
// inserting, since both tables FK to posts(slug). Identity is the same
// ghost-by-ip_hash model as comments.
//
// Totals are read from posts.page_votes_up/down and page_reaction_totals
// (migration 0032), never counted at read time: bootstrap reads them on
// every pageview. Each write recounts its own slice in the same batch, the
// castVote model, so a counter is always recomputed from the source rows.

const recountPageReaction = (db: D1Database, post_slug: string, kind: string) =>
	db
		.prepare(
			`INSERT INTO page_reaction_totals (post_slug, kind, count)
			 VALUES (?1, ?2, (SELECT COUNT(*) FROM page_reactions WHERE post_slug = ?1 AND kind = ?2))
			 ON CONFLICT(post_slug, kind) DO UPDATE SET count = excluded.count`,
		)
		.bind(post_slug, kind);

const recountPageVotes = (db: D1Database, post_slug: string) =>
	db
		.prepare(
			`UPDATE posts SET
			   page_votes_up   = (SELECT COUNT(*) FROM page_votes WHERE post_slug = ?1 AND value =  1),
			   page_votes_down = (SELECT COUNT(*) FROM page_votes WHERE post_slug = ?1 AND value = -1)
			 WHERE slug = ?1`,
		)
		.bind(post_slug);

/**
 * Toggle a page reaction. Returns whether the row was added (true) or removed
 * (false) — a repeat click from the same user/kind toggles it off.
 */
export const togglePageReaction = async (
	db: D1Database,
	post_slug: string,
	user_id: string,
	kind: string,
): Promise<{ added: boolean }> => {
	const now = Date.now();
	const [ins] = await db.batch([
		db
			.prepare(
				`INSERT INTO page_reactions (post_slug, user_id, kind, created_at)
				 VALUES (?, ?, ?, ?)
				 ON CONFLICT(post_slug, user_id, kind) DO NOTHING`,
			)
			.bind(post_slug, user_id, kind, now),
		recountPageReaction(db, post_slug, kind),
	]);
	if (ins?.meta.changes && ins.meta.changes > 0) {
		return { added: true };
	}
	await db.batch([
		db
			.prepare(
				`DELETE FROM page_reactions
				 WHERE post_slug = ? AND user_id = ? AND kind = ?`,
			)
			.bind(post_slug, user_id, kind),
		recountPageReaction(db, post_slug, kind),
	]);
	return { added: false };
};

export type PageReactionSummary = { kind: string; count: number };

/** Totals per reaction kind for one post. */
export const listPageReactions = async (
	db: D1Database,
	post_slug: string,
): Promise<PageReactionSummary[]> => {
	const result = await db
		.prepare(
			`SELECT kind, count
			   FROM page_reaction_totals
			  WHERE post_slug = ? AND count > 0`,
		)
		.bind(post_slug)
		.all<{ kind: string; count: number }>();
	return result.results ?? [];
};

/** The set of reaction kinds the given user has applied to one post. */
export const listUserPageReactions = async (
	db: D1Database,
	post_slug: string,
	user_id: string,
): Promise<Set<string>> => {
	const result = await db
		.prepare(
			`SELECT kind FROM page_reactions
			  WHERE post_slug = ? AND user_id = ?`,
		)
		.bind(post_slug, user_id)
		.all<{ kind: string }>();
	const out = new Set<string>();
	for (const row of result.results ?? []) out.add(row.kind);
	return out;
};

export type PageVoteResult = {
	score_up: number;
	score_down: number;
	my_vote: -1 | 0 | 1;
};

const reselectPageVote = async (
	db: D1Database,
	post_slug: string,
	user_id: string,
): Promise<PageVoteResult> => {
	const row = await db
		.prepare(
			`SELECT
			   COALESCE((SELECT page_votes_up   FROM posts WHERE slug = ?1), 0) AS score_up,
			   COALESCE((SELECT page_votes_down FROM posts WHERE slug = ?1), 0) AS score_down,
			   COALESCE((SELECT value FROM page_votes
			              WHERE post_slug = ?1 AND user_id = ?2), 0) AS my_vote`,
		)
		.bind(post_slug, user_id)
		.first<{ score_up: number; score_down: number; my_vote: number }>();
	if (!row) return { score_up: 0, score_down: 0, my_vote: 0 };
	const mv = row.my_vote === 1 || row.my_vote === -1 ? row.my_vote : 0;
	return { score_up: row.score_up, score_down: row.score_down, my_vote: mv };
};

/**
 * Cast (value=±1) or clear (value=0) the caller's page vote, then return the
 * recomputed tally and their now-vote.
 */
export const castPageVote = async (
	db: D1Database,
	post_slug: string,
	user_id: string,
	value: VoteValue,
): Promise<PageVoteResult> => {
	const write =
		value === 0
			? db
					.prepare(`DELETE FROM page_votes WHERE post_slug = ? AND user_id = ?`)
					.bind(post_slug, user_id)
			: db
					.prepare(
						`INSERT INTO page_votes (post_slug, user_id, value, created_at)
						 VALUES (?, ?, ?, ?)
						 ON CONFLICT(post_slug, user_id) DO UPDATE SET
						   value      = excluded.value,
						   created_at = excluded.created_at`,
					)
					.bind(post_slug, user_id, value, Date.now());
	await db.batch([write, recountPageVotes(db, post_slug)]);
	return reselectPageVote(db, post_slug, user_id);
};

/** Public read of a post's vote tally + the viewer's own vote (0 if none). */
export const getPageVote = async (
	db: D1Database,
	post_slug: string,
	user_id: string | null,
): Promise<PageVoteResult> =>
	reselectPageVote(db, post_slug, user_id ?? "");

export type PageVoteTally = { score_up: number; score_down: number };

/**
 * Page-vote tallies for many slugs in one round-trip — the batch sibling of
 * getPageVote, viewer-agnostic (no my_vote). Used by /api/v1/counts. Slugs
 * with no votes are omitted; the caller defaults missing keys to a zero tally.
 */
export const countPageVotesBySlugs = async (
	db: D1Database,
	slugs: string[],
): Promise<Map<string, PageVoteTally>> => {
	if (slugs.length === 0) return new Map();
	const placeholders = slugs.map(() => "?").join(",");
	const result = await db
		.prepare(
			`SELECT slug AS post_slug,
			        page_votes_up   AS score_up,
			        page_votes_down AS score_down
			   FROM posts
			  WHERE slug IN (${placeholders})
			    AND (page_votes_up > 0 OR page_votes_down > 0)`,
		)
		.bind(...slugs)
		.all<{ post_slug: string; score_up: number; score_down: number }>();
	const out = new Map<string, PageVoteTally>();
	for (const row of result.results ?? []) {
		out.set(row.post_slug, {
			score_up: row.score_up ?? 0,
			score_down: row.score_down ?? 0,
		});
	}
	return out;
};

/**
 * Page-reaction totals (per kind) for many slugs in one round-trip — the
 * batch sibling of listPageReactions. Used by /api/v1/counts. Slugs with no
 * reactions are omitted; the caller defaults missing keys to an empty map.
 */
export const countPageReactionsBySlugs = async (
	db: D1Database,
	slugs: string[],
): Promise<Map<string, Record<string, number>>> => {
	if (slugs.length === 0) return new Map();
	const placeholders = slugs.map(() => "?").join(",");
	const result = await db
		.prepare(
			`SELECT post_slug, kind, count
			   FROM page_reaction_totals
			  WHERE post_slug IN (${placeholders}) AND count > 0`,
		)
		.bind(...slugs)
		.all<{ post_slug: string; kind: string; count: number }>();
	const out = new Map<string, Record<string, number>>();
	for (const row of result.results ?? []) {
		const byKind = out.get(row.post_slug) ?? {};
		byKind[row.kind] = row.count;
		out.set(row.post_slug, byKind);
	}
	return out;
};

/**
 * Admin: page through comments by status, newest first. Cursor is the
 * created_at,id pair of the last row from the previous page.
 */
export type AdminComment = Omit<Comment, "as_staff"> & {
	author_name: string | null;
	author_email: string | null;
	author_avatar_url: string | null;
	author_provider: string | null;
	author_is_admin: boolean;
	author_is_banned: boolean;
	host: string;
	// Optional so the other toAdminComment producers (comment-detail SELECTs)
	// that don't fetch these columns stay valid — only the queue query selects
	// them, to link a row back to the page it was posted on.
	post_url?: string | null;
	post_title?: string | null;
	// Optional for the same reason: only adminGetCommentDetail's top-level
	// `comment` query selects it — the parent/replies/ip_siblings/user_recent
	// side-queries on the same page don't.
	as_staff?: number;
	// Direct children, any status. Optional for the same reason as post_url:
	// only the queue query and the detail page's top-level query select it.
	reply_count?: number;
};

type AdminCommentRow = Omit<
	AdminComment,
	"author_is_admin" | "author_is_banned"
> & {
	author_is_admin: number | null;
	author_is_banned: number | null;
};

const toAdminComment = (row: AdminCommentRow): AdminComment => ({
	...row,
	author_is_admin: row.author_is_admin === 1,
	author_is_banned: row.author_is_banned === 1,
});

export type AdminCommentSort = "new" | "old" | "reported";

export type AdminCommentFilter = {
	status?: CommentStatus | "all";
	q?: string;
	post_slug?: string;
	user_id?: string;
	from?: number;
	to?: number;
	host?: string;
	/** Restrict to comments that have at least one OPEN reader report. */
	reported?: boolean;
	/** Sort order. `"reported"` is only honored when `reported === true`. */
	sort?: AdminCommentSort;
};

export const adminListComments = async (
	db: D1Database,
	filter: AdminCommentFilter,
	limit: number,
	cursorCreatedAt: number | null,
	cursorId: string | null,
): Promise<AdminComment[]> => {
	const where: string[] = ["1=1"];
	const binds: (number | string)[] = [];
	const sort: AdminCommentSort =
		filter.sort === "old"
			? "old"
			: filter.sort === "reported" && filter.reported
				? "reported"
				: "new";

	if (sort !== "reported" && cursorCreatedAt != null && cursorId != null) {
		where.push(
			sort === "old"
				? "(c.created_at, c.id) > (?, ?)"
				: "(c.created_at, c.id) < (?, ?)",
		);
		binds.push(cursorCreatedAt, cursorId);
	}
	const status = filter.status ?? "all";
	if (status !== "all") {
		// Scoped to one post or account, the unary + keeps SQLite on
		// comments_post_idx / comments_user_idx; given the status index it walks
		// every comment on the site with this status and filters row by row.
		where.push(filter.post_slug || filter.user_id ? "+c.status = ?" : "c.status = ?");
		binds.push(status);
	}
	if (filter.q) {
		where.push("LOWER(c.body_md) LIKE ? ESCAPE '\\'");
		binds.push(`%${escapeLike(filter.q.toLowerCase())}%`);
	}
	if (filter.post_slug) {
		where.push("c.post_slug = ?");
		binds.push(filter.post_slug);
	}
	if (filter.user_id) {
		where.push("c.user_id = ?");
		binds.push(filter.user_id);
	}
	if (filter.from != null) {
		where.push("c.created_at >= ?");
		binds.push(filter.from);
	}
	if (filter.to != null) {
		where.push("c.created_at < ?");
		binds.push(filter.to);
	}
	if (filter.host) {
		where.push(`${hostExpr("p.url")} = ?`);
		binds.push(filter.host);
	}
	const reportedSort = sort === "reported";
	if (filter.reported && !reportedSort) {
		where.push(
			"EXISTS (SELECT 1 FROM reports r WHERE r.comment_id = c.id AND r.status = 'open')",
		);
	}

	const reportedJoin = reportedSort
		? `JOIN (
		       SELECT comment_id, COUNT(*) AS open_report_count
		         FROM reports
		        WHERE status = 'open'
		        GROUP BY comment_id
		     ) rr ON rr.comment_id = c.id`
		: "";
	const orderBy =
		sort === "old"
			? "c.created_at ASC, c.id ASC"
			: reportedSort
				? "rr.open_report_count DESC, c.created_at DESC, c.id DESC"
				: "c.created_at DESC, c.id DESC";
	const sql = `
		SELECT c.id, c.post_slug, c.parent_id, c.user_id, c.body_md, c.body_html,
		       c.renderer_version, c.status, c.edited_at, c.edited_by, c.deleted_at, c.deleted_by,
		       c.ip_hash, c.user_agent, c.created_at, c.depth, c.score_up, c.score_down, c.pinned_at, c.as_staff,
		       u.name       AS author_name,
		       u.email      AS author_email,
		       u.avatar_url AS author_avatar_url,
		       u.provider   AS author_provider,
		       u.is_admin   AS author_is_admin,
		       u.is_banned  AS author_is_banned,
		       ${hostExpr("p.url")} AS host,
		       p.url        AS post_url,
		       p.title      AS post_title,
		       (SELECT COUNT(*) FROM comments r WHERE r.parent_id = c.id) AS reply_count
		  FROM comments c
		  ${reportedJoin}
		  LEFT JOIN users u ON u.id = c.user_id
		  LEFT JOIN posts p ON p.slug = c.post_slug
		 WHERE ${where.join(" AND ")}
		 ORDER BY ${orderBy}
		 LIMIT ?`;
	binds.push(limit);
	const result = await db
		.prepare(sql)
		.bind(...binds)
		.all<AdminCommentRow>();
	return (result.results ?? []).map(toAdminComment);
};

// Host lists per D1 binding, for HOSTS_MEMO_MS. Keyed on the binding so a
// test's fresh database never sees another's list.
const hostsMemo = new WeakMap<D1Database, { at: number; hosts: Promise<string[]> }>();
const HOSTS_MEMO_MS = 60_000;

/**
 * Distinct page hosts (derived from posts.url) used by every admin surface
 * that filters by domain. Includes the NO_URL_BUCKET sentinel when posts
 * without a url exist.
 *
 * The DISTINCT scans every post, and the queue, audit and subscriptions pages
 * each ask on every load, so the list is memoized per isolate for a minute. A
 * site that starts embedding Garrul shows up in the filter that much later.
 */
export const adminListHosts = (db: D1Database): Promise<string[]> => {
	const now = Date.now();
	const hit = hostsMemo.get(db);
	if (hit && now - hit.at < HOSTS_MEMO_MS) return hit.hosts;
	const sql = `SELECT DISTINCT ${hostExpr("url")} AS host FROM posts ORDER BY host`;
	const hosts = db
		.prepare(sql)
		.all<{ host: string }>()
		.then((result) => (result.results ?? []).map((r) => r.host));
	// A failed read must not stay memoized, nor evict a newer entry.
	hosts.catch(() => {
		if (hostsMemo.get(db)?.hosts === hosts) hostsMemo.delete(db);
	});
	hostsMemo.set(db, { at: now, hosts });
	return hosts;
};

export const updateCommentStatus = async (
	db: D1Database,
	id: string,
	status: CommentStatus,
	expectedStatus?: CommentStatus,
): Promise<boolean> => {
	const now = Date.now();
	// deleted_at / deleted_by are set when transitioning to 'deleted',
	// cleared otherwise. This path is the moderation queue, so attribute the
	// removal to a moderator.
	const deletedAt = status === "deleted" ? now : null;
	const deletedBy = status === "deleted" ? "moderator" : null;
	// Check `changes > 0` rather than `=== 1`: D1's `meta.changes` can include
	// trigger writes (migration 0035 detaches upload rows on status = 'deleted').
	const res =
		expectedStatus !== undefined
			? await db
					.prepare(
						`UPDATE comments
						    SET status = ?, deleted_at = ?, deleted_by = ?
						  WHERE id = ? AND status = ?`,
					)
					.bind(status, deletedAt, deletedBy, id, expectedStatus)
					.run()
			: await db
					.prepare(
						`UPDATE comments
						    SET status = ?, deleted_at = ?, deleted_by = ?
						  WHERE id = ?`,
					)
					.bind(status, deletedAt, deletedBy, id)
					.run();
	return (res.meta?.changes ?? 0) > 0;
};

export type AdminUsersFilter = {
	q?: string;
	role?: UserRole;
	banned?: boolean;
	provider?: string;
};

/**
 * Admin: page through users, newest first. Accepts either a plain search string
 * (matches name or email prefix) or structured filters.
 */
export const adminListUsers = async (
	db: D1Database,
	searchOrFilter: string | AdminUsersFilter | null,
	limit: number,
	cursorCreatedAt: number | null,
	cursorId: string | null,
): Promise<User[]> => {
	const f: AdminUsersFilter =
		typeof searchOrFilter === "string"
			? { q: searchOrFilter }
			: searchOrFilter ?? {};
	const pattern = f.q ? `${escapeLike(f.q.toLowerCase())}%` : null;
	const clauses: string[] = [];
	const binds: (string | number)[] = [];
	if (cursorCreatedAt != null && cursorId != null) {
		clauses.push("(created_at, id) < (?, ?)");
		binds.push(cursorCreatedAt, cursorId);
	}
	if (pattern) {
		clauses.push("(LOWER(name) LIKE ? ESCAPE '\\' OR LOWER(email) LIKE ? ESCAPE '\\')");
		binds.push(pattern, pattern);
	}
	if (f.role) {
		clauses.push("role = ?");
		binds.push(f.role);
	}
	if (f.banned !== undefined) {
		clauses.push("is_banned = ?");
		binds.push(f.banned ? 1 : 0);
	}
	if (f.provider) {
		clauses.push("provider = ?");
		binds.push(f.provider);
	}
	const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
	const sql = `SELECT ${USER_COLS}
	     FROM users
	    ${where}
	    ORDER BY created_at DESC, id DESC
	    LIMIT ?`;
	binds.push(limit);
	const result = await db
		.prepare(sql)
		.bind(...binds)
		.all<UserRow>();
	return (result.results ?? []).map(toUser);
};

export const setUserBanned = async (
	db: D1Database,
	id: string,
	banned: boolean,
): Promise<void> => {
	await db
		.prepare(`UPDATE users SET is_banned = ? WHERE id = ?`)
		.bind(banned ? 1 : 0, id)
		.run();
};

// Writes role and is_admin together so the invariant `is_admin=1 ⇔ role='admin'`
// is preserved while is_admin remains the public-facing column for /me.
export const setUserRole = async (
	db: D1Database,
	id: string,
	role: UserRole,
): Promise<void> => {
	const is_admin = role === "admin" ? 1 : 0;
	const setRole = db
		.prepare(`UPDATE users SET role = ?, is_admin = ? WHERE id = ?`)
		.bind(role, is_admin, id);
	if (role !== "user") {
		await setRole.run();
		return;
	}
	// A demoted account's staff marks would otherwise keep claiming a role it
	// no longer holds. Same batch so the two can't disagree. Cached tree pages
	// age out on their 60 s TTL: which posts this user touched isn't tracked
	// here, and a per-post bust for a rare admin action isn't worth a query.
	await db.batch([
		setRole,
		db
			.prepare(`UPDATE comments SET as_staff = 0 WHERE user_id = ? AND as_staff = 1`)
			.bind(id),
	]);
};

/** What an erasure touched. Counts only — never the values removed. */
export type UserErasureCounts = {
	/** Comments whose ip_hash + user_agent were cleared. */
	comments_scrubbed: number;
	/** Comments whose body was blanked and status forced to `deleted`. */
	bodies_redacted: number;
	subscriptions_deleted: number;
	reports_scrubbed: number;
	telegram_links_deleted: number;
	discord_links_deleted: number;
	/** Moderator notes *about* the subject. Notes they authored are kept. */
	moderator_notes_deleted: number;
};

/**
 * Erase one user's personal data, in place.
 *
 * Anonymize rather than DELETE — see migration 0016 for why the row has to
 * survive. What this clears, and why each one is personal data:
 *
 *   - `users.name` → `placeholderName`, `email`/`avatar_url` → NULL.
 *   - `users.provider_id` → NULL. For an OAuth account that's the provider's
 *     user id; for an anonymous ghost it is *the ip_hash itself*, so leaving it
 *     would defeat the whole action.
 *   - `comments.ip_hash` + `comments.user_agent` → NULL on every comment they
 *     wrote. A soft delete never cleared these, so they outlived the comment
 *     indefinitely and landed in every `db-export.sh` dump.
 *   - `reports.reporter_ip_hash` → NULL on reports they filed. The UNIQUE
 *     (comment_id, reporter_ip_hash) still holds: SQLite counts NULLs distinct,
 *     so this releases the dedup slot rather than colliding.
 *   - `subscriptions` rows for their address are deleted outright. The email
 *     *is* the row's identity here; there is nothing left to anonymize.
 *   - `telegram_links` rows are deleted — they carry an external chat id.
 *
 * `redactBodies` is the caller's decision, not ours. Anonymizing the author is
 * enough when the erasure is about identity, and it leaves a thread others
 * replied to intact. It is *not* enough when the person's name, address or
 * employer is written in the comment text, which no amount of author-level
 * scrubbing reaches. So the admin says which one they mean.
 *
 * Votes, reactions and page-engagement rows are left alone: they hold nothing
 * but a link to the now-anonymous user, and removing them would silently
 * restate every score the thread has been showing.
 *
 * Runs as one `db.batch`, which D1 wraps in a transaction — a half-erased user
 * is worse than an un-erased one.
 */
export const eraseUserData = async (
	db: D1Database,
	args: {
		id: string;
		/** The address to clear subscriptions for. Read before the identity
		 *  update, since that is what clears it from the users row. */
		email: string | null;
		placeholderName: string;
		redactBodies: boolean;
		now: number;
	},
): Promise<UserErasureCounts> => {
	const { id, placeholderName, redactBodies, now } = args;
	// Lowercased for the same reason as `exportUserData`: subscription rows are
	// written through `email.toLowerCase()` while `users.email` keeps the OAuth
	// provider's casing, and the column has no COLLATE NOCASE. Matching raw left
	// the subscription alive after a completed erasure — mail kept arriving and
	// the audit row reported 0 deleted, so nothing surfaced the miss.
	const email = args.email?.toLowerCase() ?? null;
	// Two statements are conditional, so each one's position in the batch is
	// captured as it's queued rather than counted out afterwards — the row counts
	// below have to survive someone inserting a statement in the middle.
	const statements: D1PreparedStatement[] = [];
	const queue = (stmt: D1PreparedStatement): number =>
		statements.push(stmt) - 1;

	queue(
		db
			.prepare(
				`UPDATE users
				    SET name = ?, email = NULL, avatar_url = NULL,
				        provider_id = NULL, name_key = NULL, erased_at = ?,
				        role = 'user', is_admin = 0
				  WHERE id = ?`,
			)
			.bind(placeholderName, now, id),
	);
	// as_staff rides along here rather than its own statement: an erased staff
	// account's surviving comments (redactBodies off) would otherwise keep
	// showing the Staff badge for an identity that no longer exists.
	const atComments = queue(
		db
			.prepare(
				`UPDATE comments SET ip_hash = NULL, user_agent = NULL, as_staff = 0
				  WHERE user_id = ?`,
			)
			.bind(id),
	);
	const atReports = queue(
		db
			.prepare(
				`UPDATE reports SET reporter_ip_hash = NULL
				  WHERE reporter_user_id = ?`,
			)
			.bind(id),
	);
	const atTelegram = queue(
		db.prepare(`DELETE FROM telegram_links WHERE user_id = ?`).bind(id),
	);
	const atDiscord = queue(
		db.prepare(`DELETE FROM discord_links WHERE user_id = ?`).bind(id),
	);
	// Free text a moderator wrote *about* this person is their personal data,
	// and unlike a comment body there is no expression interest on the other
	// side of the scale — nobody reads these but the mod team. Notes they
	// authored about someone else stay, for the same reason their audit rows
	// do: those record moderator work, not their identity.
	const atNotes = queue(
		db
			.prepare(
				`DELETE FROM moderator_notes
				  WHERE target_kind = 'user' AND target_id = ?`,
			)
			.bind(id),
	);
	// Blank both renderings, and force the comment to `deleted` so the tree
	// serves its placeholder instead of an empty bubble. deleted_at is COALESCEd:
	// an already-deleted comment keeps the timestamp of the original deletion.
	const atBodies = redactBodies
		? queue(
				db
					.prepare(
						`UPDATE comments
						    SET body_md = '', body_html = '',
						        status = 'deleted',
						        deleted_at = COALESCE(deleted_at, ?),
						        deleted_by = 'moderator'
						  WHERE user_id = ?`,
					)
					.bind(now, id),
			)
		: null;
	// Queued notifications have to go first: notifications.subscription_id is a
	// foreign key, so deleting the subscription out from under an unsent digest
	// row aborts the constraint and takes the whole transaction with it.
	let atSubs: number | null = null;
	if (email) {
		queue(
			db
				.prepare(
					`DELETE FROM notifications
					  WHERE subscription_id IN
					        (SELECT id FROM subscriptions WHERE email = ?)`,
				)
				.bind(email),
		);
		atSubs = queue(
			db.prepare(`DELETE FROM subscriptions WHERE email = ?`).bind(email),
		);
	}

	const results = await db.batch(statements);
	const changes = (i: number | null): number => {
		if (i == null) return 0;
		const meta = results[i]?.meta as { changes?: number } | undefined;
		return meta?.changes ?? 0;
	};
	return {
		comments_scrubbed: changes(atComments),
		bodies_redacted: changes(atBodies),
		subscriptions_deleted: changes(atSubs),
		reports_scrubbed: changes(atReports),
		telegram_links_deleted: changes(atTelegram),
		discord_links_deleted: changes(atDiscord),
		moderator_notes_deleted: changes(atNotes),
	};
};

/**
 * Everything the instance holds about one data subject, for a GDPR Art. 15
 * (access) / Art. 20 (portability) response. Read-only counterpart to
 * `eraseUserData` — if you add a table that stores personal data, it belongs in
 * both or the pair silently drifts apart.
 *
 * Two shaping decisions are deliberate, not oversights:
 *
 *   - **`ip_hash` and `user_agent` ARE included.** They are the subject's own
 *     data, so withholding them would make the export a lie. The hash is a
 *     pseudonym only against someone without `IP_HASH_SECRET`; see
 *     `docs/ip-hashing.md` before deciding how to transmit the file.
 *   - **`audit_log.admin_id` is NOT included.** Moderation actions taken against
 *     the subject are their data, but *which moderator* took them is a third
 *     party's, and Art. 15(4) does not require disclosing it. Only
 *     action/reason/timestamp are exported. `reason` is a free-text moderator
 *     note — an operator should skim it before releasing the file.
 *
 * Subscriptions are matched by address rather than by user id because that is
 * how the table is keyed — an anonymous subscriber has no account at all.
 */
export type UserDataExport = {
	/** Schema version of this envelope, so a consumer can tell shapes apart. */
	export_version: number;
	exported_at: number;
	user: User;
	comments: Comment[];
	reports_filed: Report[];
	subscriptions: Omit<Subscription, "token" | "confirm_token">[];
	telegram_links: TelegramLink[];
	discord_links: DiscordLink[];
	/** Image uploads the subject stored, attached or not. */
	uploads: UploadRow[];
	votes: { comment_id: string; value: number; created_at: number }[];
	reactions: { comment_id: string; kind: string; created_at: number }[];
	page_votes: { post_slug: string; value: number; created_at: number }[];
	page_reactions: { post_slug: string; kind: string; created_at: number }[];
	/** Spam classifications recorded against their comments. */
	spam_verdicts: {
		comment_id: string;
		source: string;
		verdict: string;
		score: number | null;
		created_at: number;
	}[];
	/** Moderation actions targeting them, with the acting admin omitted. */
	moderation_actions: {
		action: string;
		reason: string | null;
		created_at: number;
	}[];
	/**
	 * Internal moderator notes written about them, with the author omitted for
	 * the same reason `moderation_actions` omits the admin. Notes are not
	 * published anywhere, but they are free text about an identified person, so
	 * they are squarely the subject's data under Art. 15.
	 */
	moderator_notes: { body: string; created_at: number }[];
};

// 2: added `moderator_notes` (v2.22.0). Additive — a v1 consumer reads a v2
// envelope unchanged — but the version is here so a consumer can tell the
// shapes apart, and a new key it has never seen is a shape it has never seen.
// 3: added `uploads` (image-upload ledger rows). Additive, same reasoning as 2.
export const EXPORT_VERSION = 3;

export const exportUserData = async (
	db: D1Database,
	userId: string,
): Promise<UserDataExport | null> => {
	const user = await getUser(db, userId);
	if (!user) return null;

	const rows = async <T>(sql: string, ...binds: unknown[]): Promise<T[]> => {
		const result = await db
			.prepare(sql)
			.bind(...binds)
			.all<T>();
		return result.results ?? [];
	};

	// The subject's own address, read from the row we just fetched — an erased
	// user has email NULL, which correctly matches no subscriptions.
	//
	// Lowercased to match: `subscriptions.email` is always written through
	// `email.toLowerCase()`, while `users.email` keeps whatever casing the OAuth
	// provider sent. The column carries no COLLATE NOCASE, so a raw `=` between
	// the two silently returns nothing for anyone whose provider capitalized
	// their address — an access response short a table, with no error to notice.
	const email = user.email?.toLowerCase() ?? null;

	return {
		export_version: EXPORT_VERSION,
		exported_at: Date.now(),
		user,
		comments: await rows<Comment>(
			`SELECT * FROM comments WHERE user_id = ? ORDER BY created_at`,
			userId,
		),
		reports_filed: await rows<Report>(
			`SELECT * FROM reports WHERE reporter_user_id = ? ORDER BY created_at`,
			userId,
		),
		// Capability tokens are deliberately omitted so an exported file
		// cannot be used to confirm or unsubscribe rows out of band.
		subscriptions: email
			? await rows<Omit<Subscription, "token" | "confirm_token">>(
					`SELECT id, post_slug, email, locale, created_at,
					        confirmed_at, unsubscribed_at, last_notified_at
					   FROM subscriptions
					  WHERE email = ?
					  ORDER BY created_at`,
					email,
				)
			: [],
		telegram_links: await rows<TelegramLink>(
			`SELECT * FROM telegram_links WHERE user_id = ?`,
			userId,
		),
		discord_links: await rows<DiscordLink>(
			`SELECT * FROM discord_links WHERE user_id = ?`,
			userId,
		),
		uploads: await rows<UploadRow>(
			`SELECT * FROM uploads WHERE user_id = ? ORDER BY created_at`,
			userId,
		),
		votes: await rows(
			`SELECT comment_id, value, created_at FROM votes
			  WHERE user_id = ? ORDER BY created_at`,
			userId,
		),
		reactions: await rows(
			`SELECT comment_id, kind, created_at FROM reactions
			  WHERE user_id = ? ORDER BY created_at`,
			userId,
		),
		page_votes: await rows(
			`SELECT post_slug, value, created_at FROM page_votes
			  WHERE user_id = ? ORDER BY created_at`,
			userId,
		),
		page_reactions: await rows(
			`SELECT post_slug, kind, created_at FROM page_reactions
			  WHERE user_id = ? ORDER BY created_at`,
			userId,
		),
		spam_verdicts: await rows(
			`SELECT v.comment_id, v.source, v.verdict, v.score, v.created_at
			   FROM spam_verdicts v
			   JOIN comments c ON c.id = v.comment_id
			  WHERE c.user_id = ?
			  ORDER BY v.created_at`,
			userId,
		),
		// admin_id is deliberately absent from the projection — see the note above.
		moderation_actions: await rows(
			`SELECT action, reason, created_at FROM audit_log
			  WHERE target_kind = 'user' AND target_id = ?
			  ORDER BY created_at`,
			userId,
		),
		// author_id omitted for the same reason as admin_id above. Notes on the
		// subject's *comments* are not included: they annotate a piece of
		// content, and pulling them in would export moderator commentary on
		// every thread the subject ever appeared in.
		moderator_notes: await rows(
			`SELECT body, created_at FROM moderator_notes
			  WHERE target_kind = 'user' AND target_id = ?
			  ORDER BY created_at`,
			userId,
		),
	};
};

/**
 * Distinct post slugs a user has commented on. Used to bust the cached first
 * page of each affected thread after an erasure — the author name (and possibly
 * the bodies) just changed on pages that are served from the edge cache.
 */
export const listPostSlugsForUser = async (
	db: D1Database,
	userId: string,
): Promise<string[]> => {
	const result = await db
		.prepare(`SELECT DISTINCT post_slug FROM comments WHERE user_id = ?`)
		.bind(userId)
		.all<{ post_slug: string }>();
	return (result.results ?? []).map((r) => r.post_slug);
};

// Used by banUser to refuse a ban that would leave nobody able to sign in
// to the admin UI. Counts the admins who can still act, so an already
// banned admin does not make a second one look expendable.
export const countActiveAdmins = async (db: D1Database): Promise<number> => {
	const row = await db
		.prepare(
			`SELECT COUNT(*) AS n FROM users
			  WHERE role = 'admin' AND is_banned = 0 AND erased_at IS NULL`,
		)
		.first<{ n: number }>();
	return row?.n ?? 0;
};

export type AdminStats = {
	total_comments: number;
	pending_comments: number;
	spam_comments: number;
	total_users: number;
	banned_users: number;
};

export const adminStats = async (db: D1Database): Promise<AdminStats> => {
	const row = await db
		.prepare(
			`SELECT
			   (SELECT COUNT(*) FROM comments)                          AS total_comments,
			   (SELECT COUNT(*) FROM comments WHERE status = 'pending') AS pending_comments,
			   (SELECT COUNT(*) FROM comments WHERE status = 'spam')    AS spam_comments,
			   (SELECT COUNT(*) FROM users)                             AS total_users,
			   (SELECT COUNT(*) FROM users WHERE is_banned = 1)         AS banned_users`,
		)
		.first<AdminStats>();
	return (
		row ?? {
			total_comments: 0,
			pending_comments: 0,
			spam_comments: 0,
			total_users: 0,
			banned_users: 0,
		}
	);
};

/**
 * Bounded counts for the Queue's Pending and Reported tabs (plus Dashboard).
 * Uses `comments_status_created_idx` (covering) and `reports_status_idx` with
 * a LIMIT cap (default 100 so UI shows `99+`).
 */
export const adminBoundedQueueCounts = async (
	db: D1Database,
	cap = 100,
): Promise<{ pending: number; reported: number }> => {
	const [pendingRow, reportedRow] = await Promise.all([
		db
			.prepare(
				`SELECT COUNT(*) AS n FROM (SELECT 1 FROM comments WHERE status = 'pending' LIMIT ?)`,
			)
			.bind(cap)
			.first<{ n: number }>(),
		db
			.prepare(
				`SELECT COUNT(*) AS n FROM (SELECT DISTINCT comment_id FROM reports WHERE status = 'open' LIMIT ?)`,
			)
			.bind(cap)
			.first<{ n: number }>(),
	]);
	return {
		pending: pendingRow?.n ?? 0,
		reported: reportedRow?.n ?? 0,
	};
};

// Isolate-local memo of resolved bounded queue counts (never cache in-flight
// Promises across Workers requests to avoid cross-request I/O errors).
const QUEUE_COUNTS_MEMO_MS = 30_000;
const queueCountsMemo = new WeakMap<
	D1Database,
	{ at: number; counts: { pending: number; reported: number } }
>();

export const invalidateQueueCountsCache = (db: D1Database): void => {
	queueCountsMemo.delete(db);
};

export const peekCachedQueueCounts = async (
	db: D1Database,
	cap = 100,
): Promise<{ pending: number; reported: number }> => {
	const now = Date.now();
	const hit = queueCountsMemo.get(db);
	if (hit && now - hit.at < QUEUE_COUNTS_MEMO_MS) return hit.counts;
	const counts = await adminBoundedQueueCounts(db, cap);
	queueCountsMemo.set(db, { at: Date.now(), counts });
	return counts;
};

export type LatestSpamVerdict = {
	source: string;
	verdict: string;
	score: number | null;
};

export const adminLatestVerdictByComment = async (
	db: D1Database,
	commentIds: string[],
): Promise<Map<string, LatestSpamVerdict>> => {
	const out = new Map<string, LatestSpamVerdict>();
	if (commentIds.length === 0) return out;
	const rs = await db
		.prepare(
			`SELECT comment_id, source, verdict, score
			   FROM (
			     SELECT v.comment_id, v.source, v.verdict, v.score,
			            ROW_NUMBER() OVER (
			              PARTITION BY v.comment_id
			              ORDER BY v.created_at DESC, v.id DESC
			            ) AS rn
			       FROM spam_verdicts v
			      WHERE v.comment_id IN (SELECT value FROM json_each(?))
			   )
			  WHERE rn = 1`,
		)
		.bind(JSON.stringify(commentIds))
		.all<{
			comment_id: string;
			source: string;
			verdict: string;
			score: number | null;
		}>();
	for (const r of rs.results ?? []) {
		out.set(r.comment_id, {
			source: r.source,
			verdict: r.verdict,
			score: r.score,
		});
	}
	return out;
};

export const softDeleteComment = async (
	db: D1Database,
	id: string,
	deletedBy: "author" | "moderator" = "author",
): Promise<boolean> => {
	const now = Date.now();
	// Only live rows ('approved' / 'pending') may be soft-deleted here, so an
	// author cannot overwrite moderator spam quarantine or a 'moderator'
	// deletion tombstone, and repeat deletes are no-ops.
	const res = await db
		.prepare(
			`UPDATE comments
			    SET status = 'deleted', deleted_at = ?, deleted_by = ?
			  WHERE id = ? AND status IN ('approved', 'pending')`,
		)
		.bind(now, deletedBy, id)
		.run();
	return (res.meta?.changes ?? 0) > 0;
};

export type Subscription = {
	id: string;
	post_slug: string;
	email: string;
	token: string;
	created_at: number;
	unsubscribed_at: number | null;
	last_notified_at: number | null;
	confirm_token: string | null;
	confirmed_at: number | null;
	/**
	 * BCP-47 tag the subscriber signed up in, or NULL for rows written before
	 * the column existed. Rendered by the cron digest, which has no request to
	 * negotiate a locale from. See 0020_subscriptions_locale.sql.
	 */
	locale: string | null;
};

/**
 * Upsert a subscription for (post_slug, email).
 *
 * `auto_confirm` is passed by the route only when the caller is a logged-in
 * user submitting their own provider-verified email — that path skips the
 * email-loop because the user has already proved control of the inbox. It is
 * therefore the *only* unattended signal that whoever is POSTing owns the
 * address, and every destructive branch below hangs off it.
 *
 * POST /subscribe is unauthenticated and takes an arbitrary email, so an
 * existing row must survive a stranger naming it. This used to run
 * `token = excluded.token` and `unsubscribed_at = NULL` unconditionally, which
 * meant anyone could (a) invalidate every unsubscribe link already sitting in a
 * victim's mailbox, and (b) resurrect a subscription they had cancelled — with
 * `confirmed_at` preserved, so no confirmation mail fired and the victim was
 * never told.
 *
 * Re-subscribing the same address now:
 *   - keeps the existing unsubscribe `token`, unless `auto_confirm` proves the
 *     requester owns the inbox;
 *   - leaves `unsubscribed_at` set. A cancelled row comes back only through the
 *     confirm link (see `confirmSubscription`), or immediately on
 *     `auto_confirm`. Its `confirmed_at` is reset so that link is required;
 *   - refreshes `confirm_token` while the row is unconfirmed, so a legitimate
 *     "resend me the link" works;
 *   - is a complete no-op on a live confirmed row.
 */
export const upsertSubscription = async (
	db: D1Database,
	post_slug: string,
	email: string,
	token: string,
	confirm_token: string | null,
	auto_confirm: boolean,
	locale: string | null = null,
): Promise<Subscription> => {
	const now = Date.now();
	const id = ulid();
	const confirmed_at_on_insert = auto_confirm ? now : null;
	await db
		.prepare(
			`INSERT INTO subscriptions
			   (id, post_slug, email, token, created_at,
			    unsubscribed_at, last_notified_at,
			    confirm_token, confirmed_at, locale)
			 VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)
			 ON CONFLICT(post_slug, email) DO UPDATE SET
			   -- excluded.confirmed_at is non-NULL only on the auto_confirm path,
			   -- i.e. only when the requester has proved they own this inbox. That
			   -- is the one case allowed to rotate the token an unsubscribe link
			   -- already depends on, or to revive a cancelled row.
			   token = CASE WHEN excluded.confirmed_at IS NOT NULL
			                THEN excluded.token
			                ELSE subscriptions.token END,
			   unsubscribed_at = CASE WHEN excluded.confirmed_at IS NOT NULL
			                          THEN NULL
			                          ELSE subscriptions.unsubscribed_at END,
			   -- Refresh the link while the row can't receive digests anyway
			   -- (never confirmed, or cancelled). On a live confirmed row we keep
			   -- the existing value so re-subscribing is inert.
			   confirm_token = CASE WHEN excluded.confirmed_at IS NOT NULL
			                        THEN NULL
			                        WHEN subscriptions.confirmed_at IS NULL
			                          OR subscriptions.unsubscribed_at IS NOT NULL
			                        THEN excluded.confirm_token
			                        ELSE subscriptions.confirm_token END,
			   -- Advance created_at whenever a fresh confirmation token is issued
			   -- on a pending/cancelled row so stale-pending pruning never deletes
			   -- a newly issued public confirmation link.
			   created_at    = CASE WHEN excluded.confirmed_at IS NULL
			                         AND (subscriptions.confirmed_at IS NULL
			                           OR subscriptions.unsubscribed_at IS NOT NULL)
			                        THEN excluded.created_at
			                        ELSE subscriptions.created_at END,
			   confirmed_at  = CASE WHEN excluded.confirmed_at IS NOT NULL
			                        THEN excluded.confirmed_at
			                        -- Coming back from an unsubscribe is a fresh
			                        -- opt-in, not a restore.
			                        WHEN subscriptions.unsubscribed_at IS NOT NULL
			                        THEN NULL
			                        ELSE subscriptions.confirmed_at END,
			   -- Same ownership rule as confirm_token: this endpoint is
			   -- unauthenticated, so a stranger who guesses an address must not be
			   -- able to switch a live subscriber's digest language. Only an
			   -- inbox-proven request, or a row that can't receive digests anyway,
			   -- may set it.
			   locale        = CASE WHEN excluded.confirmed_at IS NOT NULL
			                        THEN excluded.locale
			                        WHEN subscriptions.confirmed_at IS NULL
			                          OR subscriptions.unsubscribed_at IS NOT NULL
			                        THEN excluded.locale
			                        ELSE subscriptions.locale END`,
		)
		.bind(
			id,
			post_slug,
			email.toLowerCase(),
			token,
			now,
			confirm_token,
			confirmed_at_on_insert,
			locale,
		)
		.run();
	const row = await db
		.prepare(
			`SELECT id, post_slug, email, token, created_at,
			        unsubscribed_at, last_notified_at,
			        confirm_token, confirmed_at, locale
			   FROM subscriptions
			  WHERE post_slug = ? AND email = ?`,
		)
		.bind(post_slug, email.toLowerCase())
		.first<Subscription>();
	if (!row) throw new Error("upsertSubscription: not found after insert");
	return row;
};

// The shape `randomToken()` in routes/api.subscriptions.ts has minted since
// subscriptions shipped: 32 bytes from crypto.getRandomValues, lowercase hex.
// It and its copy in routes/admin.ts (the resend-confirmation action) are the
// only writers of `token` and `confirm_token`, and no importer touches either.
const SUB_TOKEN_RE = /^[0-9a-f]{64}$/;

/**
 * Look up a subscription by its unsubscribe token.
 *
 * The shape check is free and cannot change behavior: `token` is TEXT with
 * BINARY collation, so anything failing this regex could never have equalled a
 * stored value — the query would return null after reading the table. Rejecting
 * it here means the two unauthenticated callers (the CARVE_OUT GET and the
 * RFC 8058 one-click POST, neither rate-limited) stop paying for a D1 read on
 * junk input. Same choke-point pattern as `consumeHandoff` in lib/oauth.ts.
 *
 * Well-formed random tokens still reach the query — that is what 0024's
 * `idx_subs_token` is for. The guard is the cheap half of the fix, not the fix.
 */
export const getSubscriptionByToken = async (
	db: D1Database,
	token: string,
): Promise<Subscription | null> => {
	if (!SUB_TOKEN_RE.test(token)) return null;
	const direct = await db
		.prepare(
			`SELECT id, post_slug, email, token, created_at,
			        unsubscribed_at, last_notified_at,
			        confirm_token, confirmed_at, locale
			   FROM subscriptions WHERE token = ?`,
		)
		.bind(token)
		.first<Subscription>();
	if (direct) return direct;
	return await db
		.prepare(
			`SELECT s.id, s.post_slug, s.email, s.token, s.created_at,
			        s.unsubscribed_at, s.last_notified_at,
			        s.confirm_token, s.confirmed_at, s.locale
			   FROM subscription_aliases a
			   JOIN subscriptions s ON s.id = a.subscription_id
			  WHERE a.old_token = ?`,
		)
		.bind(token)
		.first<Subscription>();
};

/**
 * Look up a subscription by its confirm token, or null when the link is dead.
 *
 * Same shape guard as `getSubscriptionByToken`, same reason: the confirm GET
 * is a CARVE_OUT path with no rate limit, and `randomToken()` mints both.
 *
 * A confirmed-then-cancelled row resolves to null. `confirmSubscription` keeps
 * the token alive so a re-click after a prefetch still lands on the success
 * page, but once the reader unsubscribes that page would tell them they are
 * subscribed when they are not. Re-subscribing clears `confirmed_at` and mints
 * a fresh token, so the row comes back through the new link, never this one.
 */
export const getSubscriptionByConfirmToken = async (
	db: D1Database,
	confirm_token: string,
): Promise<Subscription | null> => {
	if (!SUB_TOKEN_RE.test(confirm_token)) return null;
	return await db
		.prepare(
			`SELECT id, post_slug, email, token, created_at,
			        unsubscribed_at, last_notified_at,
			        confirm_token, confirmed_at, locale
			   FROM subscriptions
			  WHERE confirm_token = ?
			    AND (confirmed_at IS NULL OR unsubscribed_at IS NULL)`,
		)
		.bind(confirm_token)
		.first<Subscription>();
};

/**
 * Confirm a pending subscription. Returns whether *this* call was the one that
 * confirmed it, so a caller can tell a real confirmation from a replay.
 *
 * `confirmed_at IS NULL` is load-bearing, not just an optimisation. It is what
 * makes the call idempotent, and — since confirming also clears
 * `unsubscribed_at` — what stops a confirm link from resurrecting a
 * subscription the recipient later cancelled. A cancelled row keeps its
 * `confirmed_at`, so it is not eligible; re-subscribing resets that field and
 * issues a fresh token, which retires the old link.
 *
 * We deliberately do NOT clear `confirm_token` here. Mail clients
 * (Gmail, Outlook, corporate link-scanners) routinely prefetch every
 * URL in an inbound email — if the first GET nulled the token, the
 * human's later click would land on a 404 "link expired" page even
 * though the address was already confirmed by the bot's prefetch.
 * Leaving the token alive makes the GET handler idempotent: the
 * re-click finds the row, sees confirmed_at is set, and renders the
 * success page again. The token never grants more than the same
 * (already-exercised) confirm capability, so leaving it valid is safe.
 */
export const confirmSubscription = async (
	db: D1Database,
	id: string,
	expectedConfirmToken?: string,
): Promise<boolean> => {
	const now = Date.now();
	const res =
		expectedConfirmToken !== undefined
			? await db
					.prepare(
						`UPDATE subscriptions
						    SET confirmed_at = ?, unsubscribed_at = NULL
						  WHERE id = ? AND confirmed_at IS NULL AND confirm_token = ?`,
					)
					.bind(now, id, expectedConfirmToken)
					.run()
			: await db
					.prepare(
						`UPDATE subscriptions
						    SET confirmed_at = ?, unsubscribed_at = NULL
						  WHERE id = ? AND confirmed_at IS NULL`,
					)
					.bind(now, id)
					.run();
	return (res.meta?.changes ?? 0) > 0;
};

/**
 * Never-confirmed rows for one address created at or after `since`, for the
 * per-address pending cap on POST /subscribe.
 *
 * Without the window the cap was a permanent lockout: nothing ever deletes a
 * pending row, so one stranger naming an address on five posts left that
 * address unable to subscribe by email again. Cancelled rows are excluded for
 * the same reason — a reader who cancelled a pending row should get its slot
 * back.
 *
 * `created_at` is a sound "pending since" here only because of the
 * `unsubscribed_at IS NULL` filter: the one upsert branch that turns an old
 * confirmed row back into a pending one (re-subscribing after a cancel) leaves
 * `unsubscribed_at` set, so such a row is never counted with a stale timestamp.
 */
export const countPendingSubscriptionsForEmail = async (
	db: D1Database,
	email: string,
	since: number,
): Promise<number> => {
	const row = await db
		.prepare(
			`SELECT COUNT(*) AS n FROM subscriptions
			  WHERE email = ? AND confirmed_at IS NULL
			    AND unsubscribed_at IS NULL AND created_at >= ?`,
		)
		.bind(email.toLowerCase(), since)
		.first<{ n: number }>();
	return row?.n ?? 0;
};

export const markSubscriptionUnsubscribed = async (
	db: D1Database,
	id: string,
): Promise<void> => {
	const now = Date.now();
	await db
		.prepare(
			`UPDATE subscriptions SET unsubscribed_at = ?, confirm_token = NULL WHERE id = ?`,
		)
		.bind(now, id)
		.run();
	// Pending rows for a cancelled subscription would otherwise sit in the
	// digest's JOIN every tick forever. `sent_at` here means "nothing left to
	// do", the same sentinel the digest writes when every comment in a group
	// was moderated away. Subscriptions first, then notifications: a failure
	// in between leaves today's behavior, never an unsent notification.
	await db
		.prepare(
			`UPDATE notifications SET sent_at = ?
			  WHERE subscription_id = ? AND sent_at IS NULL`,
		)
		.bind(now, id)
		.run();
};

/**
 * Unsubscribe every still-active row for one address.
 *
 * Backs the "stop all mail for this address" button. Scoped by email and
 * nothing else, which is the point: a reader following twenty posts should not
 * have to find twenty emails.
 *
 * `unsubscribed_at IS NULL` in the WHERE, not just for efficiency — without it
 * a second click would overwrite the first cancellation's timestamp, and that
 * timestamp is the record of when the reader actually asked to stop.
 *
 * Returns how many rows it stamped, so the caller can tell "cancelled twelve"
 * from "there was nothing left".
 */
export const markAllSubscriptionsUnsubscribedForEmail = async (
	db: D1Database,
	email: string,
): Promise<number> => {
	const now = Date.now();
	// Lowercased for the same reason as everywhere else in this file:
	// `subscriptions.email` is always written through `.toLowerCase()`,
	// while `users.email` keeps whatever casing the provider returned.
	const normalized = email.toLowerCase();
	const res = await db
		.prepare(
			`UPDATE subscriptions SET unsubscribed_at = ?, confirm_token = NULL
			  WHERE email = ? AND unsubscribed_at IS NULL`,
		)
		.bind(now, normalized)
		.run();
	// No single id to bind on this path; stamp by address. Same sentinel and
	// same ordering argument as markSubscriptionUnsubscribed.
	await db
		.prepare(
			`UPDATE notifications SET sent_at = ?
			  WHERE sent_at IS NULL
			    AND subscription_id IN (SELECT id FROM subscriptions WHERE email = ?)`,
		)
		.bind(now, normalized)
		.run();
	return res.meta?.changes ?? 0;
};

/** One active subscription plus the post title, for a management list. */
export type SubscriptionListItem = {
	id: string;
	post_slug: string;
	/** NULL when the post row has no title yet — render the slug instead. */
	title: string | null;
	created_at: number;
};

/**
 * Every active subscription for one address, newest first.
 *
 * Powers both management surfaces: the signed-in reader's widget panel and the
 * emailed landing page. LEFT JOIN rather than JOIN — a subscription can exist
 * for a slug with no `posts` row (the row is created on first comment), and
 * dropping those would hide a subscription the reader cannot then cancel.
 *
 * Cancelled rows are excluded rather than flagged: a list of things you have
 * already stopped is not a management surface, and including them would mean
 * every caller has to filter.
 *
 * Served by `idx_subs_email_confirmed` (0017) — email is the index prefix.
 */
export const listActiveSubscriptionsForEmail = async (
	db: D1Database,
	email: string,
): Promise<SubscriptionListItem[]> => {
	const result = await db
		.prepare(
			`SELECT s.id, s.post_slug, p.title, s.created_at
			   FROM subscriptions s
			   LEFT JOIN posts p ON p.slug = s.post_slug
			  WHERE s.email = ?
			    AND s.unsubscribed_at IS NULL
			  ORDER BY s.created_at DESC`,
		)
		.bind(email.toLowerCase())
		.all<SubscriptionListItem>();
	return result.results ?? [];
};

/**
 * One subscription for (post_slug, email), or null.
 *
 * The bell's state read. Hits `UNIQUE (post_slug, email)` from 0001, so it is a
 * single indexed lookup — this runs on widget mount for every signed-in reader.
 *
 * Returns the row whether or not it is cancelled or unconfirmed; deciding what
 * counts as "following" is the caller's call, and the bell wants confirmed and
 * not-cancelled.
 */
export const getSubscriptionForEmailAndSlug = async (
	db: D1Database,
	email: string,
	post_slug: string,
): Promise<Subscription | null> => {
	return await db
		.prepare(
			`SELECT id, post_slug, email, token, created_at,
			        unsubscribed_at, last_notified_at,
			        confirm_token, confirmed_at, locale
			   FROM subscriptions
			  WHERE post_slug = ? AND email = ?`,
		)
		.bind(post_slug, email.toLowerCase())
		.first<Subscription>();
};

/**
 * Enqueue one notification per eligible subscriber of a post, in one
 * statement. Replaces the read-then-insert-per-row loop, which spent one D1
 * query per subscriber inside `waitUntil` and silently stopped past ~35
 * subscribers when the invocation hit D1's 50-query cap.
 *
 * `excludeEmail` is the author's lowercased address or null. The `?5 IS NULL
 * OR` guard is load-bearing: `email <> NULL` is unknown for every row, so a
 * bare `<>` would enqueue nothing for every anonymous comment.
 *
 * Ids are `<ulid>-<subscription_id>`: one ULID per fan-out keeps them
 * time-prefixed like every other id, subscription ids make them unique, and
 * nothing parses a notification id.
 *
 * Returns the number of rows inserted so the caller can log a count.
 */
export const enqueueNotificationsForPost = async (
	db: D1Database,
	post_slug: string,
	comment_id: string,
	excludeEmail: string | null,
	now: number = Date.now(),
): Promise<number> => {
	const prefix = ulid();
	const res = await db
		.prepare(
			`INSERT INTO notifications (id, subscription_id, comment_id, created_at, sent_at)
			 SELECT ?1 || '-' || s.id, s.id, ?2, ?3, NULL
			   FROM subscriptions s
			  WHERE s.post_slug = ?4
			    AND s.confirmed_at IS NOT NULL
			    AND s.unsubscribed_at IS NULL
			    AND (?5 IS NULL OR s.email <> ?5)`,
		)
		.bind(prefix, comment_id, now, post_slug, excludeEmail)
		.run();
	return res.meta?.changes ?? 0;
};

export type PendingDigest = {
	subscription_id: string;
	email: string;
	token: string;
	post_slug: string;
	/** BCP-47 tag the subscriber signed up in, or NULL for pre-column rows. */
	locale: string | null;
	notification_ids: string[];
	comment_ids: string[];
};

/**
 * Group pending notifications by subscription. Returns one digest per
 * subscriber with their queued notifications. Each digest is the
 * cron job's atomic unit: send the email, then mark the listed
 * notification_ids as sent. A subscriber's rows are never split across
 * the `limit`, and a group holds at most `MAX_NOTIFICATIONS_PER_DIGEST`
 * rows; the rest go out on the next tick.
 *
 * `older_than` filters out notifications newer than the debounce window
 * so a burst of replies coalesces into the next cron tick.
 */
export const listPendingDigests = async (
	db: D1Database,
	older_than: number,
	limit: number,
): Promise<PendingDigest[]> => {
	if (limit <= 0) return [];
	const result = await db
		.prepare(
			`WITH eligible_subs AS (
			   SELECT s.id AS subscription_id,
			          s.email,
			          s.token,
			          s.post_slug,
			          s.locale,
			          MIN(n.created_at) AS first_at,
			          MIN(n.id)         AS first_id
			     FROM notifications n
			     JOIN subscriptions s ON s.id = n.subscription_id
			    WHERE n.sent_at IS NULL
			      AND n.created_at < ?1
			      AND s.unsubscribed_at IS NULL
			      AND s.confirmed_at IS NOT NULL
			    GROUP BY s.id
			    ORDER BY first_at ASC, first_id ASC
			    LIMIT ?2
			 ),
			 ranked AS (
			   SELECT n.id AS notification_id,
			          n.comment_id,
			          e.subscription_id,
			          e.email,
			          e.token,
			          e.post_slug,
			          e.locale,
			          e.first_at,
			          e.first_id,
			          ROW_NUMBER() OVER (
			            PARTITION BY n.subscription_id
			            ORDER BY n.created_at ASC, n.id ASC
			          ) AS rn
			     FROM eligible_subs e
			     JOIN notifications n ON n.subscription_id = e.subscription_id
			    WHERE n.sent_at IS NULL
			      AND n.created_at < ?1
			 )
			 SELECT notification_id, comment_id, subscription_id, email, token, post_slug, locale
			   FROM ranked
			  WHERE rn <= ?3
			  ORDER BY first_at ASC, first_id ASC, rn ASC`,
		)
		.bind(older_than, limit, MAX_NOTIFICATIONS_PER_DIGEST)
		.all<{
			notification_id: string;
			comment_id: string;
			subscription_id: string;
			email: string;
			token: string;
			post_slug: string;
			locale: string | null;
		}>();
	const groups = new Map<string, PendingDigest>();
	for (const row of result.results ?? []) {
		let g = groups.get(row.subscription_id);
		if (!g) {
			g = {
				subscription_id: row.subscription_id,
				email: row.email,
				token: row.token,
				post_slug: row.post_slug,
				locale: row.locale,
				notification_ids: [],
				comment_ids: [],
			};
			groups.set(row.subscription_id, g);
		}
		g.notification_ids.push(row.notification_id);
		g.comment_ids.push(row.comment_id);
	}
	return Array.from(groups.values());
};

export const markNotificationsSent = async (
	db: D1Database,
	ids: string[],
	now = Date.now(),
): Promise<void> => {
	const unique = Array.from(new Set(ids));
	for (const part of chunk(unique, IN_BATCH)) {
		const placeholders = part.map(() => "?").join(",");
		await db
			.prepare(`UPDATE notifications SET sent_at = ? WHERE id IN (${placeholders})`)
			.bind(now, ...part)
			.run();
	}
};

export const updateSubscriptionLastNotified = async (
	db: D1Database,
	id: string,
	now = Date.now(),
): Promise<void> => {
	await db
		.prepare(`UPDATE subscriptions SET last_notified_at = ? WHERE id = ?`)
		.bind(now, id)
		.run();
};

/**
 * Mark a digest's notifications sent and stamp `subscriptions.last_notified_at`
 * in one D1 batch when available (falling back to sequential runs for minimal
 * test stubs).
 */
export const markDigestSent = async (
	db: D1Database,
	notificationIds: string[],
	subscriptionId: string,
	now = Date.now(),
): Promise<void> => {
	const unique = Array.from(new Set(notificationIds));
	const stmts: D1PreparedStatement[] = [];
	for (const part of chunk(unique, IN_BATCH)) {
		const placeholders = part.map(() => "?").join(",");
		stmts.push(
			db
				.prepare(`UPDATE notifications SET sent_at = ? WHERE id IN (${placeholders})`)
				.bind(now, ...part),
		);
	}
	stmts.push(
		db
			.prepare(`UPDATE subscriptions SET last_notified_at = ? WHERE id = ?`)
			.bind(now, subscriptionId),
	);
	if (typeof db.batch === "function") {
		await db.batch(stmts);
	} else {
		for (const stmt of stmts) await stmt.run();
	}
};

/** Bounded prune of delivered notifications past retention (keyed on sent_at). */
export const pruneSentNotifications = async (
	db: D1Database,
	olderThan: number,
	limit = 500,
): Promise<number> => {
	if (limit <= 0) return 0;
	const rs = await db
		.prepare(
			`DELETE FROM notifications
			  WHERE id IN (
			    SELECT id FROM notifications
			     WHERE sent_at IS NOT NULL
			       AND sent_at < ?
			     LIMIT ?
			  )`,
		)
		.bind(olderThan, limit)
		.run();
	return (rs.meta as { changes?: number }).changes ?? 0;
};

/** Bounded prune of delivered moderator notifications past retention (keyed on sent_at). */
export const pruneSentModeratorNotifications = async (
	db: D1Database,
	olderThan: number,
	limit = 500,
): Promise<number> => {
	if (limit <= 0) return 0;
	const rs = await db
		.prepare(
			`DELETE FROM moderator_notifications
			  WHERE id IN (
			    SELECT id FROM moderator_notifications
			     WHERE sent_at IS NOT NULL
			       AND sent_at < ?
			     LIMIT ?
			  )`,
		)
		.bind(olderThan, limit)
		.run();
	return (rs.meta as { changes?: number }).changes ?? 0;
};

/** Bounded prune of expired owner login tokens past retention (keyed on expires_at). */
export const pruneOwnerLoginTokens = async (
	db: D1Database,
	olderThan: number,
	limit = 500,
): Promise<number> => {
	if (limit <= 0) return 0;
	const rs = await db
		.prepare(
			`DELETE FROM owner_login_tokens
			  WHERE token_hash IN (
			    SELECT token_hash FROM owner_login_tokens
			     WHERE expires_at < ?
			     LIMIT ?
			  )`,
		)
		.bind(olderThan, limit)
		.run();
	return (rs.meta as { changes?: number }).changes ?? 0;
};

/** Why a comment is in the moderator queue. See 0021_moderator_notifications.sql. */
export type ModeratorNotifyReason = "pending" | "reported";

/**
 * Queue one moderator notification.
 *
 * `INSERT OR IGNORE` against the partial UNIQUE(comment_id, reason) index from
 * migration 0021: the report path is reader-triggered, so without the ignore a
 * brigade would be one queue row per reporting network. Losing the race is the
 * correct outcome here — the moderator only needs telling once.
 *
 * Silent on conflict by design, so callers don't have to distinguish "queued"
 * from "already queued"; neither one changes what they do next.
 */
export const enqueueModeratorNotification = async (
	db: D1Database,
	comment_id: string,
	reason: ModeratorNotifyReason,
): Promise<void> => {
	await db
		.prepare(
			`INSERT OR IGNORE INTO moderator_notifications
			   (id, comment_id, reason, created_at, sent_at)
			 VALUES (?, ?, ?, ?, NULL)`,
		)
		.bind(ulid(), comment_id, reason, Date.now())
		.run();
};

export type PendingModeratorNotification = {
	notification_id: string;
	comment_id: string;
	reason: string;
	post_slug: string;
	/** Live status, so the sender can drop rows a moderator already handled. */
	status: string;
	body_html: string;
	/** NULL when the author row is gone; the sender renders a placeholder. */
	author_name: string | null;
};

/**
 * Pending moderator notifications, oldest first, joined to everything the
 * digest renders.
 *
 * One statement rather than the batch-then-hydrate shape `listPendingDigests`
 * uses: that one groups by subscriber and needs a per-digest comment set, while
 * this is a single flat list capped at `limit`, so the join is both cheaper and
 * simpler. LEFT JOIN on users because a hard-deleted author must not silently
 * drop their comment out of the moderation queue.
 *
 * `older_than` is the debounce cutoff — a burst of spam coalesces into one
 * email on a later tick instead of one email per comment.
 */
export const listPendingModeratorNotifications = async (
	db: D1Database,
	older_than: number,
	limit: number,
): Promise<PendingModeratorNotification[]> => {
	const result = await db
		.prepare(
			`SELECT m.id         AS notification_id,
			        m.comment_id  AS comment_id,
			        m.reason      AS reason,
			        c.post_slug   AS post_slug,
			        c.status      AS status,
			        c.body_html   AS body_html,
			        u.name        AS author_name
			   FROM moderator_notifications m
			   JOIN comments c ON c.id = m.comment_id
			   LEFT JOIN users u ON u.id = c.user_id
			  WHERE m.sent_at IS NULL
			    AND m.created_at < ?
			  ORDER BY m.created_at ASC
			  LIMIT ?`,
		)
		.bind(older_than, limit)
		.all<PendingModeratorNotification>();
	return result.results ?? [];
};

export const markModeratorNotificationsSent = async (
	db: D1Database,
	ids: string[],
): Promise<void> => {
	if (ids.length === 0) return;
	const placeholders = ids.map(() => "?").join(",");
	await db
		.prepare(
			`UPDATE moderator_notifications SET sent_at = ? WHERE id IN (${placeholders})`,
		)
		.bind(Date.now(), ...ids)
		.run();
};

// ---------------------------------------------------------------------------
// Admin observability — audit log, spam verdicts, dashboard aggregates,
// detail-page rollups, subscriptions admin. Backed by migration 0004.
// ---------------------------------------------------------------------------

export const AUDIT_TARGET_KINDS = [
	"comment",
	"user",
	"subscription",
	"webhook",
	"saved_reply",
	"post",
	"system",
] as const;
export type AuditTargetKind = (typeof AUDIT_TARGET_KINDS)[number];

export const ADMIN_ACTIONS = [
	"approve",
	"spam",
	"delete",
	"restore",
	"requeue",
	"edit",
	"ban",
	"unban",
	"user.erase",
	"user.export",
	// Whole-site download. Meta is `{format, counts, complete}` — row counts
	// only, never contents, same rule as `user.export`.
	"site.export",
	"user.revoke_sessions",
	"rerender",
	"seed-demo",
	// Retention sweeps. `ip_retention.sweep` has been written to the log since
	// 2.1.0 but was never listed here, so the audit filter silently rejected it —
	// this list is the allowlist the dropdown and the `?action=` query validate
	// against (see routes/admin.ts).
	"ip_retention.sweep",
	"audit_retention.sweep",
	"sub.unsubscribe",
	"sub.resend",
	"sub.prune_unconfirmed",
	"bulk.approve",
	"bulk.spam",
	"bulk.delete",
	"bulk.restore",
	"bulk.requeue",
	// Spam-thread cascade: one row per comment it touched. meta carries
	// `{root_id, prev_status, batch_size}`; prev_status is what makes a manual
	// undo possible from the audit log.
	"thread.spam",
	"webhook.create",
	"webhook.update",
	"webhook.delete",
	"webhook.test",
	"webhook.retry",
	"role.grant_mod",
	"role.revoke_mod",
	"role.grant_admin",
	"role.revoke_admin",
	"saved_reply.create",
	"saved_reply.update",
	"saved_reply.delete",
	// Retired in favour of `comment.reply` when the moderator reply path stopped
	// being keyed on a saved reply. Nothing writes it any more, but this array is
	// the allowlist both the audit dropdown and the `?action=` query validate
	// against (see `ip_retention.sweep` above for what dropping an entry costs),
	// so removing it would make every historical row unfilterable.
	"saved_reply.post",
	// A moderator reply posted from the admin panel. Free text, optionally
	// prefilled from a saved reply — `meta.saved_reply_id` records which.
	"comment.reply",
	// Pinning a top-level comment above the sort. meta carries the slug only.
	"comment.pin",
	"comment.unpin",
	"comment.redact",
	"import.disqus",
	// Landed alongside `import.disqus` in routes/admin.ts, but never added
	// here — so rows for these three sources were audited but unfilterable
	// on the audit page or via `?action=`, unlike Disqus's own rows.
	"import.remark42",
	"import.comentario",
	"import.isso",
	"import.cusdis",
	// Moderator notes. The audit row records that a note was written or
	// removed and on what — never the body. A note is internal by design, and
	// copying it into a log that has its own retention sweep and its own
	// export path would quietly give it a second, longer life.
	"note.create",
	"note.delete",
	"settings.update",
	"ops.test_email",
	"ops.spam_test_live",
	"audit.export",
	"post.close",
	"post.open",
	"post.bulk_close",
	"post.bulk_open",
	"post.update",
	"post.rename",
	"post.merge",
	"report.resolve",
	"owner.login",
	"telegram.link_code",
	"telegram.link",
	"telegram.digest",
	"telegram.unlink",
	"discord.settings",
	"discord.link_code",
	"discord.link",
	"discord.unlink",
	"discord.commands",
] as const;
export type AdminAction = (typeof ADMIN_ACTIONS)[number];

export type AuditRow = {
	id: string;
	admin_id: string;
	action: string;
	target_kind: AuditTargetKind;
	target_id: string | null;
	reason: string | null;
	meta: string | null;
	created_at: number;
};

export type AuditRowWithAdmin = AuditRow & { admin_name: string | null };

export const adminInsertAudit = async (
	db: D1Database,
	args: {
		admin_id: string;
		action: AdminAction;
		target_kind: AuditTargetKind;
		target_id?: string | null;
		reason?: string | null;
		meta?: Record<string, unknown> | null;
	},
): Promise<void> => {
	const id = ulid();
	await db
		.prepare(
			`INSERT INTO audit_log
			   (id, admin_id, action, target_kind, target_id, reason, meta, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.bind(
			id,
			args.admin_id,
			args.action,
			args.target_kind,
			args.target_id ?? null,
			args.reason ?? null,
			args.meta ? JSON.stringify(args.meta) : null,
			Date.now(),
		)
		.run();
};

export type AdminAuditFilter = {
	admin_id?: string;
	action?: string;
	target_kind?: AuditTargetKind;
	target_id?: string;
	from?: number;
	to?: number;
	host?: string;
};

export const adminListAudit = async (
	db: D1Database,
	filter: AdminAuditFilter,
	limit: number,
	cursorCreatedAt: number | null,
	cursorId: string | null,
): Promise<AuditRowWithAdmin[]> => {
	const where: string[] = ["1=1"];
	const binds: (string | number)[] = [];
	if (cursorCreatedAt != null && cursorId != null) {
		where.push("(a.created_at, a.id) < (?, ?)");
		binds.push(cursorCreatedAt, cursorId);
	}
	if (filter.admin_id) {
		where.push("a.admin_id = ?");
		binds.push(filter.admin_id);
	}
	if (filter.action) {
		where.push("a.action = ?");
		binds.push(filter.action);
	}
	if (filter.target_kind) {
		where.push("a.target_kind = ?");
		binds.push(filter.target_kind);
	}
	if (filter.target_id) {
		where.push("a.target_id = ?");
		binds.push(filter.target_id);
	}
	if (filter.from != null) {
		where.push("a.created_at >= ?");
		binds.push(filter.from);
	}
	if (filter.to != null) {
		where.push("a.created_at < ?");
		binds.push(filter.to);
	}
	if (filter.host) {
		// Host derivation lives on posts, so the filter only narrows
		// comment-targeted audit rows. User/post/etc. action rows are
		// excluded when a host is active — the dropdown UX advertises this.
		where.push(
			`a.target_kind = 'comment' AND a.target_id IN (
				SELECT c.id FROM comments c
				LEFT JOIN posts p ON p.slug = c.post_slug
				 WHERE ${hostExpr("p.url")} = ?
			)`,
		);
		binds.push(filter.host);
	}
	const sql = `
		SELECT a.id, a.admin_id, a.action, a.target_kind, a.target_id,
		       a.reason, a.meta, a.created_at,
		       u.name AS admin_name
		  FROM audit_log a
		  LEFT JOIN users u ON u.id = a.admin_id
		 WHERE ${where.join(" AND ")}
		 ORDER BY a.created_at DESC, a.id DESC
		 LIMIT ?`;
	binds.push(limit);
	const result = await db
		.prepare(sql)
		.bind(...binds)
		.all<AuditRowWithAdmin>();
	return result.results ?? [];
};

export const adminAuditForTarget = async (
	db: D1Database,
	target_kind: AuditTargetKind,
	target_id: string,
	limit: number,
): Promise<AuditRowWithAdmin[]> => {
	const result = await db
		.prepare(
			`SELECT a.id, a.admin_id, a.action, a.target_kind, a.target_id,
			        a.reason, a.meta, a.created_at,
			        u.name AS admin_name
			   FROM audit_log a
			   LEFT JOIN users u ON u.id = a.admin_id
			  WHERE a.target_kind = ? AND a.target_id = ?
			  ORDER BY a.created_at DESC, a.id DESC
			  LIMIT ?`,
		)
		.bind(target_kind, target_id, limit)
		.all<AuditRowWithAdmin>();
	return result.results ?? [];
};

// Latest ban/unban row for a user. Filtered in SQL so unrelated audit rows can
// never push the ban out of a fixed window.
export const latestBanAudit = async (
	db: D1Database,
	user_id: string,
): Promise<{ action: string; reason: string | null } | null> =>
	db
		.prepare(
			`SELECT action, reason FROM audit_log
			  WHERE target_kind = 'user' AND target_id = ? AND action IN ('ban', 'unban')
			  ORDER BY created_at DESC, id DESC
			  LIMIT 1`,
		)
		.bind(user_id)
		.first<{ action: string; reason: string | null }>();

// Map of {target_id: latestAuditRow} for a batch of comment IDs. Used to
// render the "approved by X · 3h ago" strip under each queue row in one
// extra query rather than N. Returns only the latest row per target.
export const adminLatestAuditByTarget = async (
	db: D1Database,
	target_kind: AuditTargetKind,
	target_ids: string[],
): Promise<Map<string, AuditRowWithAdmin>> => {
	if (target_ids.length === 0) return new Map();
	const placeholders = target_ids.map(() => "?").join(",");
	const result = await db
		.prepare(
			`SELECT a.id, a.admin_id, a.action, a.target_kind, a.target_id,
			        a.reason, a.meta, a.created_at,
			        u.name AS admin_name
			   FROM audit_log a
			   LEFT JOIN users u ON u.id = a.admin_id
			  WHERE a.target_kind = ?
			    AND a.target_id IN (${placeholders})
			  ORDER BY a.created_at DESC, a.id DESC`,
		)
		.bind(target_kind, ...target_ids)
		.all<AuditRowWithAdmin>();
	const out = new Map<string, AuditRowWithAdmin>();
	for (const row of result.results ?? []) {
		if (row.target_id && !out.has(row.target_id)) {
			out.set(row.target_id, row);
		}
	}
	return out;
};

// ---------------------------------------------------------------------------
// Spam verdicts
// ---------------------------------------------------------------------------

export type SpamVerdictSource = "akismet" | "workers-ai" | "decisions" | "heuristics";
export type SpamVerdictValue = "spam" | "ham" | "uncertain";

export type SpamVerdictRow = {
	id: string;
	comment_id: string;
	source: string;
	verdict: string;
	score: number | null;
	raw: string | null;
	created_at: number;
};

export const adminInsertSpamVerdict = async (
	db: D1Database,
	args: {
		comment_id: string;
		source: SpamVerdictSource | string;
		verdict: SpamVerdictValue | string;
		score?: number | null;
		raw?: unknown;
	},
): Promise<void> => {
	const id = ulid();
	const rawJson =
		args.raw == null
			? null
			: typeof args.raw === "string"
				? args.raw
				: JSON.stringify(args.raw);
	await db
		.prepare(
			`INSERT INTO spam_verdicts
			   (id, comment_id, source, verdict, score, raw, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		)
		.bind(
			id,
			args.comment_id,
			args.source,
			args.verdict,
			args.score ?? null,
			rawJson,
			Date.now(),
		)
		.run();
};

export const adminListSpamVerdicts = async (
	db: D1Database,
	comment_id: string,
): Promise<SpamVerdictRow[]> => {
	const result = await db
		.prepare(
			`SELECT id, comment_id, source, verdict, score, raw, created_at
			   FROM spam_verdicts
			  WHERE comment_id = ?
			  ORDER BY created_at DESC, id DESC`,
		)
		.bind(comment_id)
		.all<SpamVerdictRow>();
	return result.results ?? [];
};

// ---------------------------------------------------------------------------
// Dashboard aggregates
// ---------------------------------------------------------------------------

export type TimelinePoint = { day: string; count: number };

const utcRangeStartMs = (days: number, now = Date.now()): number => {
	const d = new Date(now);
	const utcMidnight = Date.UTC(
		d.getUTCFullYear(),
		d.getUTCMonth(),
		d.getUTCDate(),
	);
	return utcMidnight - (Math.max(1, Math.trunc(days)) - 1) * 86_400_000;
};

export const adminTimeline = async (
	db: D1Database,
	days: number,
): Promise<TimelinePoint[]> => {
	const from = utcRangeStartMs(days);
	const result = await db
		.prepare(
			`SELECT strftime('%Y-%m-%d', created_at / 1000, 'unixepoch') AS day,
			        COUNT(*) AS count
			   FROM comments
			  WHERE created_at >= ?
			  GROUP BY day
			  ORDER BY day ASC`,
		)
		.bind(from)
		.all<TimelinePoint>();
	return result.results ?? [];
};

export type TopPost = {
	post_slug: string;
	count: number;
	title: string | null;
};

export const adminTopPosts = async (
	db: D1Database,
	days: number,
	limit: number,
): Promise<TopPost[]> => {
	const from = utcRangeStartMs(days);
	const result = await db
		.prepare(
			`SELECT c.post_slug AS post_slug,
			        COUNT(*)    AS count,
			        p.title     AS title
			   FROM comments c
			   LEFT JOIN posts p ON p.slug = c.post_slug
			  WHERE c.created_at >= ?
			    AND c.status = 'approved'
			  GROUP BY c.post_slug
			  ORDER BY count DESC
			  LIMIT ?`,
		)
		.bind(from, limit)
		.all<TopPost>();
	return result.results ?? [];
};

export type TopCommenter = {
	user_id: string;
	name: string;
	avatar_url: string | null;
	count: number;
};

export const adminTopCommenters = async (
	db: D1Database,
	days: number,
	limit: number,
): Promise<TopCommenter[]> => {
	const from = utcRangeStartMs(days);
	const result = await db
		.prepare(
			`SELECT c.user_id      AS user_id,
			        u.name         AS name,
			        u.avatar_url   AS avatar_url,
			        COUNT(*)       AS count
			   FROM comments c
			   JOIN users u ON u.id = c.user_id
			  WHERE c.created_at >= ?
			    AND c.status = 'approved'
			  GROUP BY c.user_id
			  ORDER BY count DESC
			  LIMIT ?`,
		)
		.bind(from, limit)
		.all<TopCommenter>();
	return result.results ?? [];
};

export const adminOldestPending = async (
	db: D1Database,
): Promise<{ id: string; created_at: number } | null> => {
	const row = await db
		.prepare(
			`SELECT id, created_at FROM comments
			  WHERE status = 'pending'
			  ORDER BY created_at ASC
			  LIMIT 1`,
		)
		.first<{ id: string; created_at: number }>();
	return row ?? null;
};

/**
 * Next pending comment after a cursor in the oldest-first queue walk.
 * The cursor need not still be pending (a mid-walk moderation must not stall
 * the walk). A null or unknown cursor starts from the oldest pending comment.
 */
export const nextPendingAfter = async (
	db: D1Database,
	afterId: string | null,
): Promise<Comment | null> => {
	const row = await db
		.prepare(
			`WITH cur AS (SELECT created_at, id FROM comments WHERE id = ?1)
			 SELECT id, post_slug, parent_id, user_id, body_md, body_html,
			        renderer_version, status, edited_at, edited_by, deleted_at, deleted_by,
			        ip_hash, user_agent, created_at, depth, score_up, score_down, pinned_at, as_staff
			   FROM comments
			  WHERE status = 'pending'
			    AND (NOT EXISTS (SELECT 1 FROM cur)
			         OR (created_at, id) > (SELECT created_at, id FROM cur))
			  ORDER BY created_at ASC, id ASC
			  LIMIT 1`,
		)
		.bind(afterId)
		.first<Comment>();
	return row ?? null;
};

export type CommentsByHostRow = {
	host: string;
	total: number;
	pending: number;
	spam: number;
};

export const adminCommentsByHost = async (
	db: D1Database,
): Promise<CommentsByHostRow[]> => {
	const sql = `
		SELECT ${hostExpr("p.url")} AS host,
		       COUNT(*)                                          AS total,
		       SUM(CASE WHEN c.status = 'pending' THEN 1 ELSE 0 END) AS pending,
		       SUM(CASE WHEN c.status = 'spam'    THEN 1 ELSE 0 END) AS spam
		  FROM comments c
		  LEFT JOIN posts p ON p.slug = c.post_slug
		 GROUP BY host
		 ORDER BY total DESC, host ASC`;
	const result = await db.prepare(sql).all<CommentsByHostRow>();
	return result.results ?? [];
};

export type SpamRate = { total: number; spam: number };

export const adminSpamRate = async (
	db: D1Database,
	days: number,
): Promise<SpamRate> => {
	const from = utcRangeStartMs(days);
	const row = await db
		.prepare(
			`SELECT COUNT(*) AS total,
			        SUM(CASE WHEN status = 'spam' THEN 1 ELSE 0 END) AS spam
			   FROM comments
			  WHERE created_at >= ?`,
		)
		.bind(from)
		.first<{ total: number; spam: number | null }>();
	return { total: row?.total ?? 0, spam: row?.spam ?? 0 };
};

export type OpenReportSummary = {
	open: number;
	top: { slug: string; count: number } | null;
};

/** Total open reports + the single most-flagged post (for the digest). */
export const adminOpenReportSummary = async (
	db: D1Database,
): Promise<OpenReportSummary> => {
	const total = await db
		.prepare(`SELECT COUNT(*) AS n FROM reports WHERE status = 'open'`)
		.first<{ n: number }>();
	const top = await db
		.prepare(
			`SELECT c.post_slug AS slug, COUNT(*) AS n
			   FROM reports r
			   JOIN comments c ON c.id = r.comment_id
			  WHERE r.status = 'open'
			  GROUP BY c.post_slug
			  ORDER BY n DESC, slug ASC
			  LIMIT 1`,
		)
		.first<{ slug: string; n: number }>();
	return {
		open: total?.n ?? 0,
		top: top ? { slug: top.slug, count: top.n } : null,
	};
};

// ---------------------------------------------------------------------------
// Detail pages
// ---------------------------------------------------------------------------

export type AdminCommentDetail = {
	comment: AdminComment;
	parent: AdminComment | null;
	replies: AdminComment[];
	ip_siblings: AdminComment[];
	user_recent: AdminComment[];
	verdicts: SpamVerdictRow[];
	reports: Report[];
	audit: AuditRowWithAdmin[];
};

export const adminGetCommentDetail = async (
	db: D1Database,
	id: string,
): Promise<AdminCommentDetail | null> => {
	const commentRow = await db
		.prepare(
			`SELECT c.id, c.post_slug, c.parent_id, c.user_id, c.body_md, c.body_html,
			        c.renderer_version, c.status, c.edited_at, c.edited_by, c.deleted_at, c.deleted_by,
			        c.ip_hash, c.user_agent, c.created_at, c.depth, c.pinned_at, c.as_staff,
			        u.name       AS author_name,
			        u.email      AS author_email,
			        u.avatar_url AS author_avatar_url,
			        u.provider   AS author_provider,
			        u.is_admin   AS author_is_admin,
			        u.is_banned  AS author_is_banned,
			        ${hostExpr("p.url")} AS host,
			        p.url        AS post_url,
			        p.title      AS post_title,
			        (SELECT COUNT(*) FROM comments r WHERE r.parent_id = c.id) AS reply_count
			   FROM comments c
			   LEFT JOIN users u ON u.id = c.user_id
			   LEFT JOIN posts p ON p.slug = c.post_slug
			  WHERE c.id = ?`,
		)
		.bind(id)
		.first<AdminCommentRow>();
	if (!commentRow) return null;
	const comment = toAdminComment(commentRow);

	const parent = comment.parent_id
		? await db
				.prepare(
					`SELECT c.id, c.post_slug, c.parent_id, c.user_id, c.body_md, c.body_html,
					        c.renderer_version, c.status, c.edited_at, c.edited_by, c.deleted_at, c.deleted_by,
					        c.ip_hash, c.user_agent, c.created_at, c.depth,
					        u.name       AS author_name,
					        u.email      AS author_email,
					        u.avatar_url AS author_avatar_url,
					        u.provider   AS author_provider,
					        u.is_admin   AS author_is_admin,
					        u.is_banned  AS author_is_banned
					   FROM comments c
					   LEFT JOIN users u ON u.id = c.user_id
					  WHERE c.id = ?`,
				)
				.bind(comment.parent_id)
				.first<AdminCommentRow>()
				.then((r) => (r ? toAdminComment(r) : null))
		: null;

	const repliesResult = await db
		.prepare(
			`SELECT c.id, c.post_slug, c.parent_id, c.user_id, c.body_md, c.body_html,
			        c.renderer_version, c.status, c.edited_at, c.edited_by, c.deleted_at, c.deleted_by,
			        c.ip_hash, c.user_agent, c.created_at, c.depth,
			        u.name       AS author_name,
			        u.email      AS author_email,
			        u.avatar_url AS author_avatar_url,
			        u.provider   AS author_provider,
			        u.is_admin   AS author_is_admin,
			        u.is_banned  AS author_is_banned,
			        ${hostExpr("p.url")} AS host
			   FROM comments c
			   LEFT JOIN users u ON u.id = c.user_id
			   LEFT JOIN posts p ON p.slug = c.post_slug
			  WHERE c.parent_id = ?
			  ORDER BY c.created_at ASC
			  LIMIT 20`,
		)
		.bind(id)
		.all<AdminCommentRow>();
	const replies = (repliesResult.results ?? []).map(toAdminComment);

	const ipSiblings = comment.ip_hash
		? await db
				.prepare(
					`SELECT c.id, c.post_slug, c.parent_id, c.user_id, c.body_md, c.body_html,
					        c.renderer_version, c.status, c.edited_at, c.edited_by, c.deleted_at, c.deleted_by,
					        c.ip_hash, c.user_agent, c.created_at, c.depth,
					        u.name       AS author_name,
					        u.email      AS author_email,
					        u.avatar_url AS author_avatar_url,
					        u.provider   AS author_provider,
					        u.is_admin   AS author_is_admin,
					        u.is_banned  AS author_is_banned
					   FROM comments c
					   LEFT JOIN users u ON u.id = c.user_id
					  WHERE c.ip_hash = ? AND c.id != ?
					  ORDER BY c.created_at DESC
					  LIMIT 10`,
				)
				.bind(comment.ip_hash, id)
				.all<AdminCommentRow>()
				.then((r) => (r.results ?? []).map(toAdminComment))
		: [];

	const userRecent = await db
		.prepare(
			`SELECT c.id, c.post_slug, c.parent_id, c.user_id, c.body_md, c.body_html,
			        c.renderer_version, c.status, c.edited_at, c.edited_by, c.deleted_at, c.deleted_by,
			        c.ip_hash, c.user_agent, c.created_at, c.depth,
			        u.name       AS author_name,
			        u.email      AS author_email,
			        u.avatar_url AS author_avatar_url,
			        u.provider   AS author_provider,
			        u.is_admin   AS author_is_admin,
			        u.is_banned  AS author_is_banned,
			        ${hostExpr("p.url")} AS host
			   FROM comments c
			   LEFT JOIN users u ON u.id = c.user_id
			   LEFT JOIN posts p ON p.slug = c.post_slug
			  WHERE c.user_id = ? AND c.id != ?
			  ORDER BY c.created_at DESC
			  LIMIT 5`,
		)
		.bind(comment.user_id, id)
		.all<AdminCommentRow>()
		.then((r) => (r.results ?? []).map(toAdminComment));

	const verdicts = await adminListSpamVerdicts(db, id);
	const reports = await listReportsForComment(db, id);
	const audit = await adminAuditForTarget(db, "comment", id, 50);

	return {
		comment,
		parent,
		replies,
		ip_siblings: ipSiblings,
		user_recent: userRecent,
		verdicts,
		reports,
		audit,
	};
};

/**
 * Bounded per-user comment counts for `/admin/users` (`LIMIT cap` -> `99+`).
 * Uses ONE query and ONE `json_each` bind (avoiding D1's compound SELECT term
 * limit on `UNION ALL`) with covering `comments_user_idx`.
 */
export const adminBoundedCommentCountsByUsers = async (
	db: D1Database,
	userIds: string[],
	cap = 100,
): Promise<Map<string, number>> => {
	const out = new Map<string, number>();
	const unique = Array.from(new Set(userIds.filter(Boolean)));
	if (unique.length === 0) return out;
	const safeCap = Math.max(1, Math.min(1000, Math.trunc(cap)));
	const rs = await db
		.prepare(
			`SELECT t.value AS uid,
			        (SELECT COUNT(*) FROM (SELECT 1 FROM comments WHERE user_id = t.value LIMIT ${safeCap})) AS n
			   FROM json_each(?1) t`,
		)
		.bind(JSON.stringify(unique))
		.all<{ uid: string; n: number }>();
	for (const row of rs.results ?? []) out.set(row.uid, row.n);
	return out;
};

export type UserCommentStatusCounts = {
	approved: number;
	pending: number;
	spam: number;
	deleted: number;
	total: number;
	capped?: boolean;
};

export type AdminUserDetail = {
	user: User;
	comments: AdminComment[];
	next_cursor: string | null;
	reactions_received: number;
	audit: AuditRowWithAdmin[];
	comment_counts?: UserCommentStatusCounts;
};

export const adminGetUserDetail = async (
	db: D1Database,
	id: string,
	limit: number,
	cursorCreatedAt: number | null,
	cursorId: string | null,
): Promise<AdminUserDetail | null> => {
	const user = await getUser(db, id);
	if (!user) return null;

	const rows = await adminListComments(
		db,
		{ user_id: id },
		limit + 1,
		cursorCreatedAt,
		cursorId,
	);
	const trimmed = rows.slice(0, limit);
	const last = trimmed[trimmed.length - 1];
	const next_cursor =
		rows.length > limit && last ? `${last.created_at}|${last.id}` : null;

	const [reactionsRow, statusRows, audit] = await Promise.all([
		db
			.prepare(
				`SELECT COUNT(*) AS n FROM reactions r
				   JOIN comments c ON c.id = r.comment_id
				  WHERE c.user_id = ?`,
			)
			.bind(id)
			.first<{ n: number }>(),
		db
			.prepare(
				`SELECT status, COUNT(*) AS n
				   FROM (SELECT status FROM comments WHERE user_id = ? LIMIT 1001)
				  GROUP BY status`,
			)
			.bind(id)
			.all<{ status: CommentStatus; n: number }>(),
		adminAuditForTarget(db, "user", id, 50),
	]);

	const comment_counts: UserCommentStatusCounts = {
		approved: 0,
		pending: 0,
		spam: 0,
		deleted: 0,
		total: 0,
	};
	for (const r of statusRows.results ?? []) {
		if (
			r.status === "approved" ||
			r.status === "pending" ||
			r.status === "spam" ||
			r.status === "deleted"
		) {
			comment_counts[r.status] = r.n;
			comment_counts.total += r.n;
		}
	}
	if (comment_counts.total >= 1001) {
		comment_counts.capped = true;
		comment_counts.total = 1000;
	}

	return {
		user,
		comments: trimmed,
		next_cursor,
		reactions_received: reactionsRow?.n ?? 0,
		audit,
		comment_counts,
	};
};

/**
 * Spam-thread write: the audit rows and the status update in ONE `db.batch`,
 * which D1 runs as a single transaction. Split, a failed audit insert after a
 * committed update would leave the rows spam with no `prev_status` to undo
 * from, and a retry would skip them as already spam.
 *
 * The audit INSERT goes first and reads `prev_status` from the row itself, so
 * it records exactly what the UPDATE then changes, both under the same
 * `status NOT IN ('spam', 'deleted')` filter. Deleted rows are left alone:
 * softDeleteComment keeps the body, so spamming one (deleted_at cleared,
 * deleted_by kept) would let an approve from the spam queue republish it. One statement each, whatever the row count: D1
 * allows 50 queries per Worker invocation on the Free plan. Ids travel as ONE
 * JSON bind (`[{id, audit_id}]`) under D1's 100-parameter cap.
 */
export const adminSpamThread = async (
	db: D1Database,
	args: { ids: string[]; adminId: string; rootId: string; reason: string | null },
): Promise<number> => {
	if (args.ids.length === 0) return 0;
	const targets = JSON.stringify(args.ids.map((id) => ({ id, audit_id: ulid() })));
	const [, update] = await db.batch([
		db
			.prepare(
				`INSERT INTO audit_log
				   (id, admin_id, action, target_kind, target_id, reason, meta, created_at)
				 SELECT t.value ->> 'audit_id', ?1, 'thread.spam', 'comment', c.id, ?2,
				        json_object('root_id', ?3, 'prev_status', c.status,
				                    'batch_size', (SELECT count(*) FROM comments c2
				                                    WHERE c2.id IN (SELECT value ->> 'id' FROM json_each(?4))
				                                      AND c2.status NOT IN ('spam', 'deleted'))),
				        ?5
				   FROM json_each(?4) t JOIN comments c ON c.id = t.value ->> 'id'
				  WHERE c.status NOT IN ('spam', 'deleted')`,
			)
			.bind(args.adminId, args.reason, args.rootId, targets, Date.now()),
		db
			.prepare(
				`UPDATE comments SET status = 'spam', deleted_at = NULL
				  WHERE id IN (SELECT value ->> 'id' FROM json_each(?1)) AND status NOT IN ('spam', 'deleted')`,
			)
			.bind(targets),
	]);
	return update?.meta.changes ?? 0;
};

/**
 * The top-level ancestor of comment `id`, or null when there is none within
 * `maxHops` steps up `parent_id` (missing row, or a malformed chain). The hop
 * cap is what stops a parent cycle from looping; callers pass the reply-depth
 * cap, which every stored chain satisfies.
 */
export const getThreadRootId = async (
	db: D1Database,
	id: string,
	maxHops: number,
): Promise<string | null> => {
	const row = await db
		.prepare(
			`WITH RECURSIVE up(id, parent_id, hops) AS (
			   SELECT id, parent_id, 0 FROM comments WHERE id = ?1
			   UNION ALL
			   SELECT c.id, c.parent_id, up.hops + 1
			     FROM comments c JOIN up ON c.id = up.parent_id
			    WHERE up.hops < ?2
			 )
			 SELECT id FROM up WHERE parent_id IS NULL LIMIT 1`,
		)
		.bind(id, maxHops)
		.first<{ id: string }>();
	return row?.id ?? null;
};

/**
 * A comment plus every descendant, any status, for the spam-thread cascade.
 * The LIMIT inside the CTE bounds the rows returned, so a caller that passes
 * cap + 1 learns "too big". It does not bound the read: SQLite keeps
 * iterating the parent index past a recursive LIMIT, so the cost still
 * scales with the root's fan-out. Acceptable on this admin-only, capped path.
 */
export const listSubtreeForCascade = async (
	db: D1Database,
	rootId: string,
	limit: number,
): Promise<{ id: string; status: CommentStatus }[]> => {
	const result = await db
		.prepare(
			`WITH RECURSIVE sub(id) AS (
			   SELECT ?1
			   UNION
			   SELECT c.id FROM comments c JOIN sub s ON c.parent_id = s.id
			   LIMIT ?2
			 )
			 SELECT id, status FROM comments WHERE id IN (SELECT id FROM sub)`,
		)
		.bind(rootId, limit)
		.all<{ id: string; status: CommentStatus }>();
	return result.results ?? [];
};

// ---------------------------------------------------------------------------
// Bulk comment status update (used by the queue's bulk-actions bar)
// ---------------------------------------------------------------------------

/**
 * Bulk status change plus one audit row per touched comment, in three
 * queries whatever the id count: D1 allows 50 per Worker invocation on the
 * Free plan, and BULK_ACTION_LIMIT is 100. One read of the rows that exist
 * (the caller needs post_slug/user_id for cache busts and webhooks), then the
 * UPDATE and the audit INSERT in ONE `db.batch`, which D1 runs as a single
 * transaction — a failed audit insert leaves no unaudited status change.
 *
 * Ids travel as ONE JSON-array bind read through json_each, not one `?` per
 * id: D1 caps a query at 100 bound parameters.
 */
export type BulkStatusResult = {
	changed: {
		id: string;
		post_slug: string;
		user_id: string;
		prev_status: CommentStatus;
	}[];
	unchanged: string[];
};

export const adminBulkUpdateCommentStatus = async (
	db: D1Database,
	ids: string[],
	status: CommentStatus,
	audit: {
		adminId: string;
		action: AdminAction;
		reason?: string | null;
		expectedStatus?: CommentStatus;
		allowReviveAuthorDeleted?: boolean;
	},
): Promise<BulkStatusResult> => {
	if (ids.length === 0) return { changed: [], unchanged: [] };
	const existing = await db
		.prepare(
			"SELECT id, post_slug, user_id, status, deleted_by FROM comments WHERE id IN (SELECT value FROM json_each(?))",
		)
		.bind(JSON.stringify(ids))
		.all<{
			id: string;
			post_slug: string;
			user_id: string;
			status: CommentStatus;
			deleted_by: string | null;
		}>();
	const rows = existing.results ?? [];
	if (rows.length === 0) return { changed: [], unchanged: [] };
	const allowRevive = audit.allowReviveAuthorDeleted === true;
	const eligible: typeof rows = [];
	const unchanged: string[] = [];
	for (const r of rows) {
		const isAuthorDeleted = r.status === "deleted" && r.deleted_by === "author";
		const statusMismatch =
			audit.expectedStatus !== undefined && r.status !== audit.expectedStatus;
		if (r.status === status || statusMismatch || (isAuthorDeleted && !allowRevive)) {
			unchanged.push(r.id);
		} else {
			eligible.push(r);
		}
	}
	if (eligible.length === 0) return { changed: [], unchanged };
	const now = Date.now();
	const targets = JSON.stringify(
		eligible.map((r) => ({ id: r.id, audit_id: ulid(), prev_status: r.status })),
	);
	// Same attribution as updateCommentStatus: a bulk delete is a moderator
	// removal, which the tree renders with the author masked.
	const deleted = status === "deleted";
	const reviveFlag = allowRevive ? 1 : 0;
	const reason = audit.reason ?? null;
	const expected = audit.expectedStatus ?? null;
	const [, updateRes] = await db.batch([
		// Insert audit rows FIRST while comments still hold their pre-update
		// status so we only record rows that match prev_status and pass every
		// guard the UPDATE enforces (preventing phantom credits on races).
		db
			.prepare(
				`INSERT INTO audit_log
				   (id, admin_id, action, target_kind, target_id, reason, meta, created_at)
				 SELECT t.value ->> 'audit_id', ?1, ?2, 'comment', c.id, ?3,
				        json_object('batch_size', CAST(?4 AS INTEGER), 'new_status', ?5, 'prev_status', t.value ->> 'prev_status'), ?6
				   FROM json_each(?7) t JOIN comments c ON c.id = t.value ->> 'id'
				  WHERE c.status = t.value ->> 'prev_status'
				    AND c.status != ?5
				    AND (?8 IS NULL OR c.status = ?8)
				    AND (?9 = 1 OR NOT (c.status = 'deleted' AND c.deleted_by IS 'author'))`,
			)
			.bind(
				audit.adminId,
				audit.action,
				reason,
				eligible.length,
				status,
				now,
				targets,
				expected,
				reviveFlag,
			),
		db
			.prepare(
				`UPDATE comments
				    SET status = ?1, deleted_at = ?2, deleted_by = ?3
				   FROM json_each(?4) t
				  WHERE comments.id = t.value ->> 'id'
				    AND comments.status = t.value ->> 'prev_status'
				    AND comments.status != ?1
				    AND (?5 IS NULL OR comments.status = ?5)
				    AND (?6 = 1 OR NOT (comments.status = 'deleted' AND comments.deleted_by IS 'author'))
				RETURNING comments.id AS id`,
			)
			.bind(
				status,
				deleted ? now : null,
				deleted ? "moderator" : null,
				targets,
				expected,
				reviveFlag,
			),
	]);
	const updatedIds = new Set(
		((updateRes?.results ?? []) as { id: string }[]).map((r) => r.id),
	);
	const changed: BulkStatusResult["changed"] = [];
	for (const r of eligible) {
		if (updatedIds.has(r.id)) {
			changed.push({
				id: r.id,
				post_slug: r.post_slug,
				user_id: r.user_id,
				prev_status: r.status,
			});
		} else {
			unchanged.push(r.id);
		}
	}
	return { changed, unchanged };
};

export type BulkApproveAndDismissResult = {
	changed: { id: string; post_slug: string; user_id: string }[];
	resolvedReports: string[];
	unchanged: string[];
};

/**
 * Bulk "Keep & dismiss" for the Reported tab: matches single-item
 * `keepAndResolveReports` semantics — approves only `pending` comments (never
 * republishing spam or deleted comments) AND resolves open reports on
 * `pending`/`approved` comments whose final status inside the batch is
 * `approved`. Fixed D1 query count at any batch size (1 read + 1 db.batch).
 */
export const adminBulkApproveAndDismiss = async (
	db: D1Database,
	ids: string[],
	audit: { adminId: string; reason?: string | null },
): Promise<BulkApproveAndDismissResult> => {
	if (ids.length === 0) {
		return { changed: [], resolvedReports: [], unchanged: [] };
	}
	const existing = await db
		.prepare(
			`SELECT c.id, c.post_slug, c.user_id, c.status, c.deleted_by,
			        EXISTS (
			          SELECT 1 FROM reports r
			           WHERE r.comment_id = c.id AND r.status = 'open'
			        ) AS has_open_reports
			   FROM comments c
			  WHERE c.id IN (SELECT value FROM json_each(?))`,
		)
		.bind(JSON.stringify(ids))
		.all<{
			id: string;
			post_slug: string;
			user_id: string;
			status: CommentStatus;
			deleted_by: string | null;
			has_open_reports: number;
		}>();
	const rows = existing.results ?? [];
	if (rows.length === 0) {
		return { changed: [], resolvedReports: [], unchanged: [] };
	}
	const toApprove: typeof rows = [];
	const toResolve: typeof rows = [];
	for (const r of rows) {
		const willApprove = r.status === "pending";
		const willResolve =
			r.has_open_reports === 1 &&
			(r.status === "pending" || r.status === "approved");
		if (willApprove) toApprove.push(r);
		if (willResolve) toResolve.push(r);
	}
	if (toApprove.length === 0 && toResolve.length === 0) {
		return {
			changed: [],
			resolvedReports: [],
			unchanged: rows.map((r) => r.id),
		};
	}
	const now = Date.now();
	const reason = audit.reason ?? null;
	const stmts: D1PreparedStatement[] = [];
	let approveUpdateIdx = -1;
	let resolveUpdateIdx = -1;
	if (toApprove.length > 0) {
		const approveTargets = JSON.stringify(
			toApprove.map((r) => ({ id: r.id, audit_id: ulid() })),
		);
		stmts.push(
			// Audit FIRST while comments are still 'pending' so a concurrent
			// delete/spam transition never leaves a phantom approve audit row.
			db
				.prepare(
					`INSERT INTO audit_log
					   (id, admin_id, action, target_kind, target_id, reason, meta, created_at)
					 SELECT t.value ->> 'audit_id', ?1, 'bulk.approve', 'comment', c.id, ?2,
					        json_object('batch_size', CAST(?3 AS INTEGER), 'new_status', 'approved'), ?4
					   FROM json_each(?5) t JOIN comments c ON c.id = t.value ->> 'id'
					  WHERE c.status = 'pending'`,
				)
				.bind(audit.adminId, reason, toApprove.length, now, approveTargets),
			db
				.prepare(
					`UPDATE comments SET status = 'approved', deleted_at = NULL, deleted_by = NULL
					  WHERE id IN (SELECT value ->> 'id' FROM json_each(?1))
					    AND status = 'pending'
					RETURNING id`,
				)
				.bind(approveTargets),
		);
		approveUpdateIdx = stmts.length - 1;
	}
	if (toResolve.length > 0) {
		const resolveTargets = JSON.stringify(
			toResolve.map((r) => ({ id: r.id, audit_id: ulid() })),
		);
		stmts.push(
			// Runs after the approval UPDATE, so newly approved rows now have
			// status = 'approved' while concurrently deleted/spammed rows do not.
			db
				.prepare(
					`INSERT INTO audit_log
					   (id, admin_id, action, target_kind, target_id, reason, meta, created_at)
					 SELECT t.value ->> 'audit_id', ?1, 'report.resolve', 'comment', c.id, ?2,
					        json_object('batch', 1), ?3
					   FROM json_each(?4) t JOIN comments c ON c.id = t.value ->> 'id'
					  WHERE c.status = 'approved'
					    AND EXISTS (
					      SELECT 1 FROM reports r
					       WHERE r.comment_id = c.id AND r.status = 'open'
					    )`,
				)
				.bind(audit.adminId, reason, now, resolveTargets),
			db
				.prepare(
					`UPDATE reports SET status = 'resolved'
					  WHERE comment_id IN (SELECT value ->> 'id' FROM json_each(?1))
					    AND status = 'open'
					    AND EXISTS (
					      SELECT 1 FROM comments c
					       WHERE c.id = reports.comment_id AND c.status = 'approved'
					    )
					RETURNING comment_id`,
				)
				.bind(resolveTargets),
		);
		resolveUpdateIdx = stmts.length - 1;
	}
	const results = await db.batch(stmts);
	const approvedIds = new Set(
		approveUpdateIdx >= 0
			? ((results[approveUpdateIdx]?.results ?? []) as { id: string }[]).map(
					(r) => r.id,
				)
			: [],
	);
	const resolvedSet = new Set(
		resolveUpdateIdx >= 0
			? (
					(results[resolveUpdateIdx]?.results ?? []) as { comment_id: string }[]
				).map((r) => r.comment_id)
			: [],
	);
	const changed = toApprove
		.filter((r) => approvedIds.has(r.id))
		.map(({ id, post_slug, user_id }) => ({ id, post_slug, user_id }));
	const resolvedReports = toResolve
		.filter((r) => resolvedSet.has(r.id))
		.map((r) => r.id);
	const unchanged = rows
		.filter((r) => !approvedIds.has(r.id) && !resolvedSet.has(r.id))
		.map((r) => r.id);
	return { changed, resolvedReports, unchanged };
};

// ---------------------------------------------------------------------------
// Subscriptions admin
// ---------------------------------------------------------------------------

export type AdminSubscriptionFilter = {
	q?: string;
	post_slug?: string;
	confirmed?: boolean;
	unsubscribed?: boolean;
	host?: string;
};

export const adminListSubscriptions = async (
	db: D1Database,
	filter: AdminSubscriptionFilter,
	limit: number,
	cursorCreatedAt: number | null,
	cursorId: string | null,
): Promise<Subscription[]> => {
	const where: string[] = ["1=1"];
	const binds: (string | number)[] = [];
	if (cursorCreatedAt != null && cursorId != null) {
		where.push("(created_at, id) < (?, ?)");
		binds.push(cursorCreatedAt, cursorId);
	}
	if (filter.q) {
		where.push("LOWER(email) LIKE ? ESCAPE '\\'");
		binds.push(`%${escapeLike(filter.q.toLowerCase())}%`);
	}
	if (filter.post_slug) {
		where.push("post_slug = ?");
		binds.push(filter.post_slug);
	}
	if (filter.confirmed === true) where.push("confirmed_at IS NOT NULL");
	if (filter.confirmed === false) where.push("confirmed_at IS NULL");
	if (filter.unsubscribed === true) where.push("unsubscribed_at IS NOT NULL");
	if (filter.unsubscribed === false) where.push("unsubscribed_at IS NULL");
	if (filter.host) {
		where.push(
			`post_slug IN (SELECT slug FROM posts WHERE ${hostExpr("url")} = ?)`,
		);
		binds.push(filter.host);
	}

	const sql = `
		SELECT id, post_slug, email, token, created_at,
		       unsubscribed_at, last_notified_at,
		       confirm_token, confirmed_at, locale
		  FROM subscriptions
		 WHERE ${where.join(" AND ")}
		 ORDER BY created_at DESC, id DESC
		 LIMIT ?`;
	binds.push(limit);
	const result = await db
		.prepare(sql)
		.bind(...binds)
		.all<Subscription>();
	return result.results ?? [];
};

export const adminGetSubscription = async (
	db: D1Database,
	id: string,
): Promise<Subscription | null> => {
	return await db
		.prepare(
			`SELECT id, post_slug, email, token, created_at,
			        unsubscribed_at, last_notified_at,
			        confirm_token, confirmed_at, locale
			   FROM subscriptions WHERE id = ?`,
		)
		.bind(id)
		.first<Subscription>();
};

export const adminRotateSubscriptionConfirmToken = async (
	db: D1Database,
	id: string,
	new_token: string,
): Promise<void> => {
	await db
		.prepare(
			`UPDATE subscriptions
			    SET confirm_token = ?, confirmed_at = NULL
			  WHERE id = ?`,
		)
		.bind(new_token, id)
		.run();
};

export const MAX_PRUNE_UNCONFIRMED_SUBS = 500;
export const PRUNE_UNCONFIRMED_AGE_DAYS = 7;

/**
 * Prune up to `limit` stale unconfirmed, non-unsubscribed subscriptions older
 * than `olderThanMs`, excluding any subscription that received a recent
 * `sub.resend` audit entry since `olderThanMs` (so a rotated confirmation link
 * is never killed). Deletes referencing `notifications` rows (indexed by
 * `notifications_sub_pending_idx`) and writes the `sub.prune_unconfirmed` audit
 * row inside the same atomic `db.batch`.
 */
export const adminPruneUnconfirmedSubscriptions = async (
	db: D1Database,
	olderThanMs: number,
	limit = MAX_PRUNE_UNCONFIRMED_SUBS,
	audit?: { adminId: string; now?: number },
): Promise<number> => {
	const safeLimit = Math.max(1, Math.min(MAX_PRUNE_UNCONFIRMED_SUBS, Math.trunc(limit)));
	const notRecentlyResent = `AND NOT EXISTS (
		SELECT 1 FROM audit_log a
		 WHERE a.target_kind = 'subscription'
		   AND a.target_id = subscriptions.id
		   AND a.action = 'sub.resend'
		   AND a.created_at >= ?2
	)`;
	const rows = await db
		.prepare(
			`SELECT id FROM subscriptions
			  WHERE confirmed_at IS NULL
			    AND unsubscribed_at IS NULL
			    AND created_at < ?1
			    AND NOT EXISTS (
			      SELECT 1 FROM audit_log a
			       WHERE a.target_kind = 'subscription'
			         AND a.target_id = subscriptions.id
			         AND a.action = 'sub.resend'
			         AND a.created_at >= ?1
			    )
			  ORDER BY created_at ASC, id ASC
			  LIMIT ?2`,
		)
		.bind(olderThanMs, safeLimit)
		.all<{ id: string }>();
	const ids = (rows.results ?? []).map((r) => r.id);
	if (ids.length === 0) return 0;
	const idsJson = JSON.stringify(ids);
	const now = audit?.now ?? Date.now();
	const stmts: D1PreparedStatement[] = [];
	if (audit) {
		stmts.push(
			db
				.prepare(
					`INSERT INTO audit_log
					   (id, admin_id, action, target_kind, target_id, reason, meta, created_at)
					 SELECT ?3, ?4, 'sub.prune_unconfirmed', 'system', 'subscriptions', NULL,
					        json_object('deleted', COUNT(*), 'older_than_days', CAST(?5 AS INTEGER)), ?6
					   FROM subscriptions
					  WHERE id IN (SELECT value FROM json_each(?1))
					    AND confirmed_at IS NULL
					    AND unsubscribed_at IS NULL
					    AND created_at < ?2
					    ${notRecentlyResent}
					 HAVING COUNT(*) > 0`,
				)
				.bind(
					idsJson,
					olderThanMs,
					ulid(),
					audit.adminId,
					PRUNE_UNCONFIRMED_AGE_DAYS,
					now,
				),
		);
	}
	stmts.push(
		db
			.prepare(
				`DELETE FROM notifications
				  WHERE subscription_id IN (
				    SELECT id FROM subscriptions
				     WHERE id IN (SELECT value FROM json_each(?1))
				       AND confirmed_at IS NULL
				       AND unsubscribed_at IS NULL
				       AND created_at < ?2
				       ${notRecentlyResent}
				  )`,
			)
			.bind(idsJson, olderThanMs),
		db
			.prepare(
				`DELETE FROM subscriptions
				  WHERE id IN (SELECT value FROM json_each(?1))
				    AND confirmed_at IS NULL
				    AND unsubscribed_at IS NULL
				    AND created_at < ?2
				    ${notRecentlyResent}
				RETURNING id`,
			)
			.bind(idsJson, olderThanMs),
	);
	const results = await db.batch(stmts);
	const delRes = results[results.length - 1];
	return ((delRes?.results ?? []) as { id: string }[]).length;
};

// -----------------------------------------------------------------------------
// Webhook endpoints + deliveries (migration 0006).
// -----------------------------------------------------------------------------

export type WebhookAdapter = "generic" | "slack" | "discord" | "telegram" | "discord_bot";

export const isWebhookAdapter = (v: unknown): v is WebhookAdapter =>
	v === "generic" || v === "slack" || v === "discord" || v === "telegram" || v === "discord_bot";

export type WebhookEndpoint = {
	id: string;
	url: string;
	secret: string | null;
	events: string[] | null; // null = all events
	adapter: WebhookAdapter;
	enabled: boolean;
	fail_count: number;
	disabled_at: number | null;
	created_at: number;
	updated_at: number;
};

type WebhookEndpointRow = {
	id: string;
	url: string;
	secret: string | null;
	events: string | null;
	adapter: string;
	enabled: number;
	fail_count: number;
	disabled_at: number | null;
	created_at: number;
	updated_at: number;
};

const toWebhookEndpoint = (row: WebhookEndpointRow): WebhookEndpoint => ({
	id: row.id,
	url: row.url,
	secret: row.secret,
	events:
		row.events == null || row.events === ""
			? null
			: row.events
					.split(",")
					.map((s) => s.trim())
					.filter(Boolean),
	adapter: isWebhookAdapter(row.adapter) ? row.adapter : "generic",
	enabled: row.enabled === 1,
	fail_count: row.fail_count,
	disabled_at: row.disabled_at,
	created_at: row.created_at,
	updated_at: row.updated_at,
});

export const listWebhookEndpoints = async (
	db: D1Database,
): Promise<WebhookEndpoint[]> => {
	const rs = await db
		.prepare(
			`SELECT id, url, secret, events, adapter, enabled, fail_count,
			        disabled_at, created_at, updated_at
			   FROM webhook_endpoints
			  ORDER BY created_at ASC`,
		)
		.all<WebhookEndpointRow>();
	return (rs.results ?? []).map(toWebhookEndpoint);
};

export const listEnabledWebhookEndpoints = async (
	db: D1Database,
): Promise<WebhookEndpoint[]> => {
	const rs = await db
		.prepare(
			`SELECT id, url, secret, events, adapter, enabled, fail_count,
			        disabled_at, created_at, updated_at
			   FROM webhook_endpoints
			  WHERE enabled = 1
			  ORDER BY created_at ASC`,
		)
		.all<WebhookEndpointRow>();
	return (rs.results ?? []).map(toWebhookEndpoint);
};

export const getWebhookEndpoint = async (
	db: D1Database,
	id: string,
): Promise<WebhookEndpoint | null> => {
	const row = await db
		.prepare(
			`SELECT id, url, secret, events, adapter, enabled, fail_count,
			        disabled_at, created_at, updated_at
			   FROM webhook_endpoints WHERE id = ?`,
		)
		.bind(id)
		.first<WebhookEndpointRow>();
	return row ? toWebhookEndpoint(row) : null;
};

export type WebhookEndpointInput = {
	url: string;
	secret: string | null;
	events: string[] | null;
	adapter: WebhookAdapter;
	enabled: boolean;
};

/**
 * A patch for updateWebhookEndpoint. Not `Partial<WebhookEndpointInput>`:
 * under exactOptionalPropertyTypes that type forbids an *explicit* undefined,
 * and callers rely on passing one — the admin webhook form sends
 * `secret: undefined` to mean "keep the stored secret" (it is write-only and
 * can't round-trip the value) versus `null` for "remove signing".
 */
export type WebhookEndpointPatch = {
	[K in keyof WebhookEndpointInput]?: WebhookEndpointInput[K] | undefined;
};

const serializeEvents = (events: string[] | null): string | null =>
	events == null || events.length === 0 ? null : events.join(",");

export const MAX_WEBHOOK_ENDPOINTS = 10;

export const createWebhookEndpoint = async (
	db: D1Database,
	input: WebhookEndpointInput,
): Promise<WebhookEndpoint | null> => {
	const id = ulid();
	const now = Date.now();
	// Enforce the endpoint cap atomically inside the INSERT so concurrent
	// requests cannot exceed MAX_WEBHOOK_ENDPOINTS. Existing installs above
	// the cap can still edit and delete rows.
	const res = await db
		.prepare(
			`INSERT INTO webhook_endpoints
			   (id, url, secret, events, adapter, enabled, fail_count,
			    disabled_at, created_at, updated_at)
			 SELECT ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?
			  WHERE (SELECT COUNT(*) FROM webhook_endpoints) < ?`,
		)
		.bind(
			id,
			input.url,
			input.secret,
			serializeEvents(input.events),
			input.adapter,
			input.enabled ? 1 : 0,
			now,
			now,
			MAX_WEBHOOK_ENDPOINTS,
		)
		.run();
	if ((res.meta?.changes ?? 0) === 0) return null;
	const created = await getWebhookEndpoint(db, id);
	if (!created) throw new Error("webhook endpoint vanished after insert");
	return created;
};

export const updateWebhookEndpoint = async (
	db: D1Database,
	id: string,
	input: WebhookEndpointPatch,
): Promise<void> => {
	// Build the SET clause dynamically so callers can patch one field
	// (e.g. just enabled, just secret) without overwriting siblings.
	const sets: string[] = ["updated_at = ?"];
	const values: (string | number | null)[] = [Date.now()];
	if (input.url !== undefined) {
		sets.push("url = ?");
		values.push(input.url);
	}
	if (input.secret !== undefined) {
		sets.push("secret = ?");
		values.push(input.secret);
	}
	if (input.events !== undefined) {
		sets.push("events = ?");
		values.push(serializeEvents(input.events));
	}
	if (input.adapter !== undefined) {
		sets.push("adapter = ?");
		values.push(input.adapter);
	}
	if (input.enabled !== undefined) {
		sets.push("enabled = ?");
		values.push(input.enabled ? 1 : 0);
		// Re-enabling clears the auto-disable marker + counter so the next
		// failure cycle starts fresh, not from wherever it was paused.
		if (input.enabled) {
			sets.push("disabled_at = NULL");
			sets.push("fail_count = 0");
		}
	}
	values.push(id);
	await db
		.prepare(`UPDATE webhook_endpoints SET ${sets.join(", ")} WHERE id = ?`)
		.bind(...values)
		.run();
};

export const deleteWebhookEndpoint = async (
	db: D1Database,
	id: string,
): Promise<void> => {
	// ON DELETE CASCADE on webhook_deliveries.endpoint_id wipes the queue.
	await db
		.prepare(`DELETE FROM webhook_endpoints WHERE id = ?`)
		.bind(id)
		.run();
};

export const incrementWebhookFailCount = async (
	db: D1Database,
	id: string,
	autoDisableAt: number | null,
): Promise<void> => {
	await db
		.prepare(
			`UPDATE webhook_endpoints
			    SET fail_count = fail_count + 1,
			        disabled_at = COALESCE(disabled_at, ?),
			        enabled = CASE WHEN ? IS NULL THEN enabled ELSE 0 END,
			        updated_at = ?
			  WHERE id = ?`,
		)
		.bind(autoDisableAt, autoDisableAt, Date.now(), id)
		.run();
};

export const resetWebhookFailCount = async (
	db: D1Database,
	id: string,
): Promise<void> => {
	await db
		.prepare(
			`UPDATE webhook_endpoints
			    SET fail_count = 0, disabled_at = NULL, updated_at = ?
			  WHERE id = ?`,
		)
		.bind(Date.now(), id)
		.run();
};

export type WebhookDeliveryStatus = "pending" | "delivered" | "giveup";

export type WebhookDelivery = {
	id: string;
	endpoint_id: string;
	event: string;
	payload: string;
	status: WebhookDeliveryStatus;
	attempts: number;
	last_error: string | null;
	next_attempt_at: number;
	created_at: number;
	delivered_at: number | null;
};

type WebhookDeliveryRow = Omit<WebhookDelivery, "status"> & { status: string };

const toWebhookDelivery = (row: WebhookDeliveryRow): WebhookDelivery => {
	const status: WebhookDeliveryStatus =
		row.status === "delivered" || row.status === "giveup"
			? row.status
			: "pending";
	return { ...row, status };
};

export const enqueueWebhookDelivery = async (
	db: D1Database,
	endpoint_id: string,
	event: string,
	payload: string,
	next_attempt_at: number,
): Promise<string> => {
	const id = ulid();
	await db
		.prepare(
			`INSERT INTO webhook_deliveries
			   (id, endpoint_id, event, payload, status, attempts,
			    last_error, next_attempt_at, created_at, delivered_at)
			 VALUES (?, ?, ?, ?, 'pending', 0, NULL, ?, ?, NULL)`,
		)
		.bind(id, endpoint_id, event, payload, next_attempt_at, Date.now())
		.run();
	return id;
};

export type WebhookDeliveryWithEndpoint = WebhookDelivery & {
	endpoint_url: string;
	endpoint_adapter: WebhookAdapter;
};

export type WebhookDeliveryFilter = {
	endpoint_id?: string;
	status?: WebhookDeliveryStatus;
};

export const listRecentWebhookDeliveries = async (
	db: D1Database,
	limit = 50,
	filter: WebhookDeliveryFilter = {},
): Promise<WebhookDeliveryWithEndpoint[]> => {
	const where: string[] = [];
	const binds: (string | number)[] = [];
	if (filter.endpoint_id) {
		where.push("d.endpoint_id = ?");
		binds.push(filter.endpoint_id);
	}
	if (filter.status) {
		where.push("d.status = ?");
		binds.push(filter.status);
	}
	binds.push(limit);
	const rs = await db
		.prepare(
			`SELECT d.id, d.endpoint_id, d.event, d.payload, d.status, d.attempts,
			        d.last_error, d.next_attempt_at, d.created_at, d.delivered_at,
			        e.url AS endpoint_url, e.adapter AS endpoint_adapter
			   FROM webhook_deliveries d
			   JOIN webhook_endpoints e ON e.id = d.endpoint_id
			  ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
			  ORDER BY d.created_at DESC, d.id DESC
			  LIMIT ?`,
		)
		.bind(...binds)
		.all<WebhookDeliveryRow & { endpoint_url: string; endpoint_adapter: string }>();
	return (rs.results ?? []).map((row) => ({
		...toWebhookDelivery(row),
		endpoint_url: row.endpoint_url,
		endpoint_adapter: isWebhookAdapter(row.endpoint_adapter)
			? row.endpoint_adapter
			: "generic",
	}));
};

export type RetryWebhookDeliveryResult =
	| { ok: true; prev_attempts: number; endpoint_id: string }
	| { ok: false; error: "not_found" | "endpoint_disabled" | "not_giveup" };

export const retryWebhookDelivery = async (
	db: D1Database,
	id: string,
	now = Date.now(),
	audit?: { adminId: string },
): Promise<RetryWebhookDeliveryResult> => {
	const row = await db
		.prepare(
			`SELECT d.id, d.endpoint_id, d.status, d.attempts, e.enabled AS endpoint_enabled
			   FROM webhook_deliveries d
			   LEFT JOIN webhook_endpoints e ON e.id = d.endpoint_id
			  WHERE d.id = ?`,
		)
		.bind(id)
		.first<{
			id: string;
			endpoint_id: string;
			status: string;
			attempts: number;
			endpoint_enabled: number | null;
		}>();
	if (!row) return { ok: false, error: "not_found" };
	if (row.endpoint_enabled !== 1) return { ok: false, error: "endpoint_disabled" };
	if (row.status !== "giveup") return { ok: false, error: "not_giveup" };
	const updateStmt = db
		.prepare(
			`UPDATE webhook_deliveries
			    SET status = 'pending', attempts = 0, next_attempt_at = ?
			  WHERE id = ? AND status = 'giveup'
			    AND EXISTS (SELECT 1 FROM webhook_endpoints e
			                 WHERE e.id = webhook_deliveries.endpoint_id AND e.enabled = 1)`,
		)
		.bind(now, id);
	let changes = 0;
	if (audit) {
		const [, updateRes] = await db.batch([
			db
				.prepare(
					`INSERT INTO audit_log
					   (id, admin_id, action, target_kind, target_id, reason, meta, created_at)
					 SELECT ?, ?, 'webhook.retry', 'webhook', d.endpoint_id, NULL,
					        json_object('delivery_id', d.id, 'prev_attempts', d.attempts, 'endpoint_id', d.endpoint_id), ?
					   FROM webhook_deliveries d
					   JOIN webhook_endpoints e ON e.id = d.endpoint_id
					  WHERE d.id = ? AND d.status = 'giveup' AND e.enabled = 1`,
				)
				.bind(ulid(), audit.adminId, now, id),
			updateStmt,
		]);
		changes = updateRes?.meta?.changes ?? 0;
	} else {
		const res = await updateStmt.run();
		changes = res.meta?.changes ?? 0;
	}
	if (changes === 0) return { ok: false, error: "not_giveup" };
	return { ok: true, prev_attempts: row.attempts, endpoint_id: row.endpoint_id };
};

export const listPendingWebhookDeliveries = async (
	db: D1Database,
	now: number,
	limit: number,
): Promise<WebhookDelivery[]> => {
	const rs = await db
		.prepare(
			`SELECT id, endpoint_id, event, payload, status, attempts,
			        last_error, next_attempt_at, created_at, delivered_at
			   FROM webhook_deliveries
			  WHERE status = 'pending' AND next_attempt_at <= ?
			  ORDER BY next_attempt_at ASC
			  LIMIT ?`,
		)
		.bind(now, limit)
		.all<WebhookDeliveryRow>();
	return (rs.results ?? []).map(toWebhookDelivery);
};

export const markWebhookDelivered = async (
	db: D1Database,
	id: string,
): Promise<void> => {
	await db
		.prepare(
			`UPDATE webhook_deliveries
			    SET status = 'delivered',
			        attempts = attempts + 1,
			        delivered_at = ?,
			        last_error = NULL
			  WHERE id = ?`,
		)
		.bind(Date.now(), id)
		.run();
};

export const markWebhookFailed = async (
	db: D1Database,
	id: string,
	next_attempt_at: number | null, // null → giveup
	last_error: string,
): Promise<void> => {
	const status = next_attempt_at == null ? "giveup" : "pending";
	const nextTs = next_attempt_at ?? 0;
	await db
		.prepare(
			`UPDATE webhook_deliveries
			    SET status = ?,
			        attempts = attempts + 1,
			        last_error = ?,
			        next_attempt_at = ?
			  WHERE id = ?`,
		)
		.bind(status, last_error, nextTs, id)
		.run();
};

export const pruneWebhookDeliveries = async (
	db: D1Database,
	olderThan: number,
	limit = 500,
): Promise<number> => {
	if (limit <= 0) return 0;
	// Keep the deliveries table from growing unbounded — delivered + giveup
	// rows older than the threshold are removed in bounded batches. Pending
	// rows are always kept so a long backoff schedule can't be silently dropped.
	const rs = await db
		.prepare(
			`DELETE FROM webhook_deliveries
			  WHERE id IN (
			    SELECT id FROM webhook_deliveries
			     WHERE status IN ('delivered', 'giveup')
			       AND created_at < ?
			     LIMIT ?
			  )`,
		)
		.bind(olderThan, limit)
		.run();
	return (rs.meta as { changes?: number }).changes ?? 0;
};

// -- votes -------------------------------------------------------------------
//
// Voting is exclusive: at most one row per (comment_id, user_id) with value
// -1 or 1. The reactions table is the wrong shape (multi-emoji per user)
// because a malicious client could send both up and down — see the
// votes migration for the full rationale.

export type Vote = {
	comment_id: string;
	user_id: string;
	value: -1 | 1;
	created_at: number;
};

export type VoteValue = -1 | 0 | 1;

export type VoteResult = {
	score_up: number;
	score_down: number;
	my_vote: -1 | 0 | 1;
};

const reselectScores = async (
	db: D1Database,
	comment_id: string,
	user_id: string,
): Promise<VoteResult> => {
	const row = await db
		.prepare(
			`SELECT c.score_up, c.score_down,
			        COALESCE((SELECT value FROM votes
			                   WHERE comment_id = c.id AND user_id = ?), 0) AS my_vote
			   FROM comments c WHERE c.id = ?`,
		)
		.bind(user_id, comment_id)
		.first<{ score_up: number; score_down: number; my_vote: number }>();
	if (!row) return { score_up: 0, score_down: 0, my_vote: 0 };
	const mv = row.my_vote === 1 || row.my_vote === -1 ? row.my_vote : 0;
	return { score_up: row.score_up, score_down: row.score_down, my_vote: mv };
};

/**
 * Atomically upsert a vote and recompute the denormalized counters on the
 * parent comment. value=0 means "clear my vote". The denormalization keeps
 * the public list query as a single SELECT against `comments` — no JOIN to
 * an aggregation against `votes` per page load.
 *
 * Returns the post-write counters and the requester's now-vote so the
 * widget can patch the DOM without busting the per-post tree cache.
 *
 * Perf note (issue #12): the two `(SELECT COUNT(*) …)` subqueries scan
 * the comment's full vote set on every cast — a PK-index range scan on
 * comment_id plus a row fetch per vote to read `value`, so O(N) per
 * write. That's deliberate:
 * recomputing from the source of truth means the denormalized counters
 * can never drift, and there's no read-modify-write race surface like
 * delta updates (`score_up = score_up + ?`) would introduce. For the
 * target audience (small self-hosted instances) N stays in the hundreds
 * and this is noise. It would only matter under brigade load — thousands
 * of votes/min serializing on ONE hot comment — at which point switch to
 * deltas computed from the prior vote value read inside the batch.
 */
export const castVote = async (
	db: D1Database,
	comment_id: string,
	user_id: string,
	value: VoteValue,
): Promise<VoteResult> => {
	const now = Date.now();
	if (value === 0) {
		await db.batch([
			db
				.prepare(`DELETE FROM votes WHERE comment_id = ? AND user_id = ?`)
				.bind(comment_id, user_id),
			db
				.prepare(
					`UPDATE comments SET
					   score_up   = (SELECT COUNT(*) FROM votes WHERE comment_id = ? AND value =  1),
					   score_down = (SELECT COUNT(*) FROM votes WHERE comment_id = ? AND value = -1)
					 WHERE id = ?`,
				)
				.bind(comment_id, comment_id, comment_id),
		]);
	} else {
		await db.batch([
			db
				.prepare(
					`INSERT INTO votes (comment_id, user_id, value, created_at)
					 VALUES (?, ?, ?, ?)
					 ON CONFLICT(comment_id, user_id) DO UPDATE SET
					   value      = excluded.value,
					   created_at = excluded.created_at`,
				)
				.bind(comment_id, user_id, value, now),
			db
				.prepare(
					`UPDATE comments SET
					   score_up   = (SELECT COUNT(*) FROM votes WHERE comment_id = ? AND value =  1),
					   score_down = (SELECT COUNT(*) FROM votes WHERE comment_id = ? AND value = -1)
					 WHERE id = ?`,
				)
				.bind(comment_id, comment_id, comment_id),
		]);
	}
	return reselectScores(db, comment_id, user_id);
};

/** The viewer's vote per comment, over a set of comments. */
export const getUserVotesOnComments = async (
	db: D1Database,
	comment_ids: readonly string[],
	user_id: string,
): Promise<Map<string, -1 | 1>> => {
	const chunks = chunk(comment_ids, IN_BATCH);
	if (chunks.length === 0) return new Map<string, -1 | 1>();
	const stmts = chunks.map((batch) => {
		const placeholders = batch.map(() => "?").join(",");
		return db
			.prepare(
				`SELECT v.comment_id, v.value
				   FROM votes v
				  WHERE v.comment_id IN (${placeholders}) AND v.user_id = ?`,
			)
			.bind(...batch, user_id);
	});
	const results = await db.batch<{ comment_id: string; value: number }>(stmts);
	const out = new Map<string, -1 | 1>();
	for (const result of results) {
		for (const r of result.results ?? []) {
			if (r.value === 1 || r.value === -1) out.set(r.comment_id, r.value);
		}
	}
	return out;
};

// -- saved replies ----------------------------------------------------------
//
// Canned moderator responses. The picker fetches the visible-to-me set
// (`listSavedRepliesForUser`) which is `OWNER = me OR scope = 'shared'`.
// Mutations are owner-only: even an admin should not be able to silently
// edit a different mod's private reply through the API (we audit-log the
// post action separately).

export type SavedReplyScope = "private" | "shared";

export type SavedReply = {
	id: string;
	owner_id: string;
	title: string;
	body_md: string;
	scope: SavedReplyScope;
	created_at: number;
	updated_at: number;
};

export const isSavedReplyScope = (v: unknown): v is SavedReplyScope =>
	v === "private" || v === "shared";

export const listSavedRepliesForUser = async (
	db: D1Database,
	user_id: string,
): Promise<SavedReply[]> => {
	const result = await db
		.prepare(
			`SELECT id, owner_id, title, body_md, scope, created_at, updated_at
			   FROM saved_replies
			  WHERE owner_id = ? OR scope = 'shared'
			  ORDER BY created_at DESC`,
		)
		.bind(user_id)
		.all<SavedReply>();
	return result.results ?? [];
};

export const getSavedReply = async (
	db: D1Database,
	id: string,
): Promise<SavedReply | null> => {
	return await db
		.prepare(
			`SELECT id, owner_id, title, body_md, scope, created_at, updated_at
			   FROM saved_replies WHERE id = ?`,
		)
		.bind(id)
		.first<SavedReply>();
};

export const insertSavedReply = async (
	db: D1Database,
	input: {
		owner_id: string;
		title: string;
		body_md: string;
		scope: SavedReplyScope;
	},
): Promise<SavedReply> => {
	const id = ulid();
	const now = Date.now();
	await db
		.prepare(
			`INSERT INTO saved_replies
			   (id, owner_id, title, body_md, scope, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		)
		.bind(id, input.owner_id, input.title, input.body_md, input.scope, now, now)
		.run();
	return {
		id,
		owner_id: input.owner_id,
		title: input.title,
		body_md: input.body_md,
		scope: input.scope,
		created_at: now,
		updated_at: now,
	};
};

export const updateSavedReply = async (
	db: D1Database,
	id: string,
	owner_id: string,
	patch: { title: string; body_md: string; scope: SavedReplyScope },
	opts?: { allowAdminShared?: boolean },
): Promise<boolean> => {
	const now = Date.now();
	const where = opts?.allowAdminShared
		? `WHERE id = ? AND (owner_id = ? OR scope = 'shared')`
		: `WHERE id = ? AND owner_id = ?`;
	const result = await db
		.prepare(
			`UPDATE saved_replies
			    SET title = ?, body_md = ?, scope = ?, updated_at = ?
			  ${where}`,
		)
		.bind(patch.title, patch.body_md, patch.scope, now, id, owner_id)
		.run();
	return (result.meta?.changes ?? 0) > 0;
};

export const deleteSavedReply = async (
	db: D1Database,
	id: string,
	owner_id: string,
	opts?: { allowAdminShared?: boolean },
): Promise<boolean> => {
	const where = opts?.allowAdminShared
		? `WHERE id = ? AND (owner_id = ? OR scope = 'shared')`
		: `WHERE id = ? AND owner_id = ?`;
	const result = await db
		.prepare(`DELETE FROM saved_replies ${where}`)
		.bind(id, owner_id)
		.run();
	return (result.meta?.changes ?? 0) > 0;
};

// -- moderator notes --------------------------------------------------------
//
// Internal annotations on a comment or a user, visible to every mod and
// admin and to nobody else. See 0023_moderator_notes.sql for why they are
// separate from audit_log.reason and why the body is plain text.
//
// Reads always join the author's current display name; a note whose author
// row somehow went missing still lists, with the raw id standing in — the
// same fallback the audit view uses. Losing the note because we can't name
// its author would be the wrong trade.

export type ModeratorNoteTarget = "comment" | "user";

export type ModeratorNote = {
	id: string;
	target_kind: ModeratorNoteTarget;
	target_id: string;
	author_id: string;
	body: string;
	created_at: number;
};

export type ModeratorNoteWithAuthor = ModeratorNote & {
	author_name: string | null;
};

export const isModeratorNoteTarget = (
	v: unknown,
): v is ModeratorNoteTarget => v === "comment" || v === "user";

export const listModeratorNotes = async (
	db: D1Database,
	target_kind: ModeratorNoteTarget,
	target_id: string,
): Promise<ModeratorNoteWithAuthor[]> => {
	const rows = await db
		.prepare(
			`SELECT n.id, n.target_kind, n.target_id, n.author_id, n.body,
			        n.created_at, u.name AS author_name
			   FROM moderator_notes n
			   LEFT JOIN users u ON u.id = n.author_id
			  WHERE n.target_kind = ? AND n.target_id = ?
			  ORDER BY n.created_at DESC`,
		)
		.bind(target_kind, target_id)
		.all<ModeratorNoteWithAuthor>();
	return rows.results ?? [];
};

export const getModeratorNote = async (
	db: D1Database,
	id: string,
): Promise<ModeratorNote | null> => {
	return await db
		.prepare(
			`SELECT id, target_kind, target_id, author_id, body, created_at
			   FROM moderator_notes WHERE id = ?`,
		)
		.bind(id)
		.first<ModeratorNote>();
};

export const insertModeratorNote = async (
	db: D1Database,
	input: {
		target_kind: ModeratorNoteTarget;
		target_id: string;
		author_id: string;
		body: string;
	},
): Promise<ModeratorNote> => {
	const id = ulid();
	const now = Date.now();
	await db
		.prepare(
			`INSERT INTO moderator_notes
			   (id, target_kind, target_id, author_id, body, created_at)
			 VALUES (?, ?, ?, ?, ?, ?)`,
		)
		.bind(
			id,
			input.target_kind,
			input.target_id,
			input.author_id,
			input.body,
			now,
		)
		.run();
	return { id, ...input, created_at: now };
};

/**
 * Delete one note. Authorization is the caller's: the route allows the
 * note's author or any admin, which it can only decide after reading the
 * row, so this takes the id alone rather than an owner predicate the way
 * `deleteSavedReply` does.
 */
export const deleteModeratorNote = async (
	db: D1Database,
	id: string,
): Promise<boolean> => {
	const result = await db
		.prepare(`DELETE FROM moderator_notes WHERE id = ?`)
		.bind(id)
		.run();
	return (result.meta?.changes ?? 0) > 0;
};

/**
 * Note counts for a page of queue rows, in one query per kind.
 *
 * The queue badge answers "is there context on this row" — a comment's own
 * notes and any notes on its author both count, so the caller asks twice and
 * merges. Returns only non-zero entries.
 */
export const countModeratorNotesByTarget = async (
	db: D1Database,
	target_kind: ModeratorNoteTarget,
	target_ids: string[],
): Promise<Record<string, number>> => {
	if (target_ids.length === 0) return {};
	const placeholders = target_ids.map(() => "?").join(",");
	const rows = await db
		.prepare(
			`SELECT target_id, COUNT(*) AS n
			   FROM moderator_notes
			  WHERE target_kind = ? AND target_id IN (${placeholders})
			  GROUP BY target_id`,
		)
		.bind(target_kind, ...target_ids)
		.all<{ target_id: string; n: number }>();
	const out: Record<string, number> = {};
	for (const r of rows.results ?? []) out[r.target_id] = r.n;
	return out;
};

// --- Telegram links (operator bot identity) -----------------------------
//
// Maps a Telegram account to a Garrul user. See 0014_telegram.sql for the
// schema rationale. The link is identity only — callers re-check the linked
// user's current role before every action, so a stored link is never
// standing authorization.

export type TelegramLink = {
	tg_user_id: string;
	tg_chat_id: string;
	user_id: string;
	digest: boolean;
	linked_at: number;
};

type TelegramLinkRow = {
	tg_user_id: string;
	tg_chat_id: string;
	user_id: string;
	digest: number;
	linked_at: number;
};

const toTelegramLink = (row: TelegramLinkRow): TelegramLink => ({
	tg_user_id: row.tg_user_id,
	tg_chat_id: row.tg_chat_id,
	user_id: row.user_id,
	digest: row.digest === 1,
	linked_at: row.linked_at,
});

export const getTelegramLinkByTgUser = async (
	db: D1Database,
	tg_user_id: string,
): Promise<TelegramLink | null> => {
	const row = await db
		.prepare(
			`SELECT tg_user_id, tg_chat_id, user_id, digest, linked_at
			   FROM telegram_links WHERE tg_user_id = ?`,
		)
		.bind(tg_user_id)
		.first<TelegramLinkRow>();
	return row ? toTelegramLink(row) : null;
};

export const getTelegramLinkByUser = async (
	db: D1Database,
	user_id: string,
): Promise<TelegramLink | null> => {
	const row = await db
		.prepare(
			`SELECT tg_user_id, tg_chat_id, user_id, digest, linked_at
			   FROM telegram_links WHERE user_id = ?`,
		)
		.bind(user_id)
		.first<TelegramLinkRow>();
	return row ? toTelegramLink(row) : null;
};

/**
 * Link a Telegram account to a Garrul user. Replaces any prior link on either
 * side: a Garrul user re-linking from a different Telegram account, or a
 * Telegram account that was previously linked elsewhere. Run as a batch so the
 * delete + insert apply atomically (D1 wraps a batch in a transaction).
 * Preserves the existing digest opt-in when the same user re-links.
 */
export const upsertTelegramLink = async (
	db: D1Database,
	input: { tg_user_id: string; tg_chat_id: string; user_id: string },
): Promise<void> => {
	const prior = await getTelegramLinkByUser(db, input.user_id);
	const digest = prior?.digest ? 1 : 0;
	await db.batch([
		db
			.prepare(
				`DELETE FROM telegram_links WHERE tg_user_id = ? OR user_id = ?`,
			)
			.bind(input.tg_user_id, input.user_id),
		db
			.prepare(
				`INSERT INTO telegram_links
				   (tg_user_id, tg_chat_id, user_id, digest, linked_at)
				 VALUES (?, ?, ?, ?, ?)`,
			)
			.bind(
				input.tg_user_id,
				input.tg_chat_id,
				input.user_id,
				digest,
				Date.now(),
			),
	]);
};

export const deleteTelegramLinkByUser = async (
	db: D1Database,
	user_id: string,
): Promise<boolean> => {
	const result = await db
		.prepare(`DELETE FROM telegram_links WHERE user_id = ?`)
		.bind(user_id)
		.run();
	return (result.meta?.changes ?? 0) > 0;
};

// --- Discord links (moderation bot identity) -----------------------------
// See 0033_discord_links.sql. Same identity-not-permission contract as above.

export type DiscordLink = {
	discord_user_id: string;
	user_id: string;
	linked_at: number;
};

export const getDiscordLinkByDiscordUser = async (
	db: D1Database,
	discord_user_id: string,
): Promise<DiscordLink | null> =>
	db
		.prepare(
			`SELECT discord_user_id, user_id, linked_at
			   FROM discord_links WHERE discord_user_id = ?`,
		)
		.bind(discord_user_id)
		.first<DiscordLink>();

export const getDiscordLinkByUser = async (
	db: D1Database,
	user_id: string,
): Promise<DiscordLink | null> =>
	db
		.prepare(
			`SELECT discord_user_id, user_id, linked_at
			   FROM discord_links WHERE user_id = ?`,
		)
		.bind(user_id)
		.first<DiscordLink>();

/** Replaces any prior link on either side, atomically (batch = transaction). */
export const upsertDiscordLink = async (
	db: D1Database,
	input: { discord_user_id: string; user_id: string },
): Promise<void> => {
	await db.batch([
		db
			.prepare(
				`DELETE FROM discord_links WHERE discord_user_id = ? OR user_id = ?`,
			)
			.bind(input.discord_user_id, input.user_id),
		db
			.prepare(
				`INSERT INTO discord_links (discord_user_id, user_id, linked_at)
				 VALUES (?, ?, ?)`,
			)
			.bind(input.discord_user_id, input.user_id, Date.now()),
	]);
};

export const deleteDiscordLinkByUser = async (
	db: D1Database,
	user_id: string,
): Promise<boolean> => {
	const result = await db
		.prepare(`DELETE FROM discord_links WHERE user_id = ?`)
		.bind(user_id)
		.run();
	return (result.meta?.changes ?? 0) > 0;
};

export const setTelegramDigest = async (
	db: D1Database,
	user_id: string,
	digest: boolean,
): Promise<boolean> => {
	const result = await db
		.prepare(`UPDATE telegram_links SET digest = ? WHERE user_id = ?`)
		.bind(digest ? 1 : 0, user_id)
		.run();
	return (result.meta?.changes ?? 0) > 0;
};

/** Links that opted into the daily operator digest (Phase 4). */
export const listTelegramDigestLinks = async (
	db: D1Database,
): Promise<TelegramLink[]> => {
	const rs = await db
		.prepare(
			`SELECT tg_user_id, tg_chat_id, user_id, digest, linked_at
			   FROM telegram_links WHERE digest = 1`,
		)
		.all<TelegramLinkRow>();
	return (rs.results ?? []).map(toTelegramLink);
};
