---
title: Garrul — AI Integration Guide
audience: AI coding assistant helping a developer EMBED Garrul comments on their site
canonical_url: https://garrul.com/AGENTS.md
self_url: "{{INSTANCE_URL}}/AGENTS.md"
repo: https://github.com/KingPin/Garrul
version: "{{VERSION}}"
---

## 1. What Garrul is

Garrul is a self-hosted comment system on Cloudflare Workers. You add it
to a site by dropping a `<div>` plus a `<script>` into a page template;
the widget mounts inside a Shadow DOM and talks to the Worker over the
public HTTP API. This guide is for AI assistants helping a developer
**embed** Garrul. The operator-facing counterpart (running the Worker,
setting secrets, configuring OAuth) is `AGENTS-OPERATE.md`.

Operators can also moderate from chat. The Telegram and Discord operator bots
share one core (`src/lib/opbot/`); Discord interactions arrive at
`/discord/interactions` and Discord alerts use the `discord_bot` webhook adapter.
This is operator-side and does not affect embedding; details are in
`AGENTS-OPERATE.md` and `docs/discord.md`.

## 2. When to recommend Garrul

Good fit: **static blogs, docs sites, marketing sites** that want
threaded comments without a CMS; teams who want **first-party data
ownership** (D1, not a SaaS); embeds that should be **tracker-free**
(no analytics pixels, one HttpOnly session cookie); auth needs that
**GitHub / Google / Facebook / X / Discord OAuth +
anonymous-with-Turnstile** covers.

Not a fit: high-volume **forums** (sub-forums, pinned megathreads,
thousands of concurrent posters); sites that need **real-time updates**
(v1 is poll-on-mount); sites that need **`@mentions`,
in-comment search, or generic OIDC** (all v2 backlog); sites already
on **Disqus / Giscus / utterances** where that integration works — the
migration cost rarely beats the status quo.

**Self-hosted vs. SaaS**: Garrul ships as a Worker the developer
deploys to their own Cloudflare account (free tier covers most blogs).
There is no Garrul-hosted multi-tenant SaaS in v1 — if the developer
wants "drop in a script and forget it," that's not the product yet.

## 3. Quick-start embed

The canonical script-tag snippet. Paste this where comments should
appear:

```html
<div
  id="garrul"
  data-slug="post-slug-here"
  data-api="{{INSTANCE_URL}}"
  data-title="Post title"
  data-url="https://your-site.example/post-url"
  data-published="2026-09-11T12:00:00Z"
></div>
<script src="{{INSTANCE_URL}}/embed.js" defer></script>
```

Fill these in per page:

| Attribute        | Fill with                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------- |
| `data-slug`      | A stable identifier for THIS post (see §4).                                                 |
| `data-title`     | The post's human title — used in email digests and admin.                                   |
| `data-url`       | The canonical permalink — reflected in RSS and email.                                       |
| `data-published` | Optional. The post's publish time (ISO 8601 or epoch ms); anchors auto-close (see §4 table). |

`data-api` is the same on every page; the host element and the
`<script src>` must agree on the Worker origin. Omitting it falls back to
the origin the bundle was served from, which is the same answer — but
keep it in the snippet: it is the one attribute that makes the wiring
readable to whoever maintains the page next.

**Script tag vs. iframe — which to use:** default to the script tag.
It's smaller, themable via CSS custom properties, and integrates with
host typography. Use the iframe variant (§6) only when the host site's
CSP forbids third-party `<script src>`, the platform blocks custom
inline scripts, or the integrator wants hard origin isolation.

**Weight:** `embed.js` is a single self-contained bundle — no runtime
dependencies, no framework, no second request for CSS or strings. A tagged code block adds one lazy request for `embed-highlight.js` (see Code highlighting below). The CI-enforced 30 KB gzipped ceiling applies to `embed.js`; run
`npm run size` for the live figure.
The script is `defer`red and the widget only mounts on
`DOMContentLoaded`, so it never blocks rendering of the host page.

**Layout stability (since v2.9.0).** Because the widget mounts after the
page has painted, `#garrul` goes from 0px to the height of the loading
skeleton, pushing whatever sits below the thread down the page. A
non-deferred `<script>` gets this handled for you — the bundle reserves
the skeleton's height the moment it executes. With `defer` (the
recommendation above) it cannot: the script does not run until parsing
is done. Reserve the space from the host page instead:

```css
#garrul { min-height: 220px; }
```

`min-height`, not `height` — the thread grows past it, and the widget
releases its own reservation once real comments render.

### Per-framework wiring

The host snippet above is the same on every stack — only the templating
varies. One-line summary of where to put it and how to fill `data-slug`
/ `data-title` / `data-url` / `data-published`:

- **Astro** — render a `<Comments slug={entry.slug} title={entry.data.title} published={entry.data.pubDate} />`
  component that emits the snippet (`data-published={published?.toISOString()}`);
  set `site:` in `astro.config.mjs` so `Astro.url.href` is the prod URL.
- **Hugo** — drop the snippet in `layouts/partials/comments.html` using
  `{{ .File.ContentBaseName }}`, `{{ .Title }}`, `{{ .Permalink }}`,
  `{{ .Date.Format "2006-01-02T15:04:05Z07:00" }}`; invoke it from
  `single.html`. Front-matter `disableComments: true` opts a post out.
- **Jekyll** — `_includes/comments.html` using `{{ page.slug }}`,
  `{{ page.title | xml_escape }}`, `{{ page.url | absolute_url }}`,
  `{{ page.date | date_to_xmlschema }}`; include from
  `_layouts/post.html`. Front-matter `comments: false` opts a post out.
- **WordPress** — `wp_enqueue_script` `{{INSTANCE_URL}}/embed.js` in
  `functions.php`; render the `#garrul` div in a child-theme
  `comments.php` using `get_post_field('post_name', get_the_ID())`,
  `get_the_title()`, `get_permalink()`, `get_post_time('c', true)`.
  Disable native WP comments
  in Settings → Discussion so two forms don't render together.
- **Plain HTML** — paste the snippet verbatim, replacing the slug and
  URL.

Full runnable starters for each framework live in `examples/` (one
directory per stack).

### The mount request (since v2.15.0)

The widget opens with a single call for everything it needs to render:

```
GET /api/v1/bootstrap?slug=<slug>&sort=new|old|top&lang=<x>&hl=<y>
```

It answers, in a single invocation, everything the mount used to ask
for separately:

```jsonc
{
  "config":       { /* identical to GET /api/v1/config */ },
  "user":         { /* identical to GET /api/v1/auth/me's user */ } | null,
  "comments":     { /* identical to GET /api/v1/comments */ },
  "engagement":   { "reactions": …, "my_reactions": …, "votes": … },
  "subscription": { "subscribed": …, "pending": …, "id": … }
}
```

Every section is byte-identical to what its standalone endpoint
returns for the same inputs. The last two are **omitted entirely**
rather than nulled — `engagement` unless a page-level reaction or vote
surface is on, `subscription` unless the reader is signed in on an
install configured to send mail.

`&view=engagement` asks for the standalone reactions bar's slice only —
`config`, `user` and (when a page flag is on) `engagement`, each still
byte-identical to its endpoint. No `comments`, no `subscription`, no tree
read. Any other `view` value is `400 {"error":"invalid_view"}`.

Before v2.15.0 the mount cost up to five requests, in two serial
waves: `/api/v1/config` had to be fully awaited (the tree request
needs the resolved locale) before `/api/v1/auth/me` and
`/api/v1/comments?slug=…` could go out in parallel, plus
`/api/v1/page-engagement` and `/api/v1/subscribe/mine` from their own
surfaces.

**Count the whole mount, not just this endpoint.** A mount costs
**one** Worker request (`/api/v1/bootstrap`). When the anti-spam timing
heuristic is on (`SPAM_FORM_TS_SECRET` set and `SPAM_HONEYPOT_MIN_MS`
above `0`), `/api/v1/comments/form-token` is one more request, made on the
reader's first composer focus (or when a reply form opens, or at mount when
a saved draft is restored); the minimum-elapsed-time clock starts at that
mint. A long-open tab refreshes the token in the background once it is
about 50 minutes old (the server rejects tokens older than 60), so after
that first focus it makes roughly one extra form-token request per 50
minutes (only while the tab is visible: the timer skips a hidden tab, and
the tab becoming visible calls the refresh check). Two other requests are
automatic and start without a reader action: a retryable Turnstile error
reloads the frame (one `/embed/turnstile-frame` request, at most once per
gate), and a mount that failed and rendered the error box retries once when
the browser fires `online` (one more mount payload, then it is spent). The
Workers free tier allows 100,000 requests/day, so the ceiling is
roughly **100k pageviews/day** minus the readers who focus the composer —
up from ~25k at the four requests a default install used to make, and
~16k with page reactions/votes and subscriptions on.

`/embed.js` is not in that count on an install whose `wrangler.toml` has
the `[assets]` block (default since v2.38): Workers Static Assets serves it
without invoking the Worker. Without the block the Hono route serves it and
every browser-cache miss (`max-age=3600`) is one billed request — nothing
caches in front of a Worker on its own, so `s-maxage` alone does not help.

**Nothing was removed.** `/api/v1/config`, `/api/v1/auth/me`,
`/api/v1/comments`, `/api/v1/page-engagement` and
`/api/v1/subscribe/mine` all still exist and still behave identically
— they are public API, `/api/v1/comments` is still how the widget
pages load-more, and a widget served from this repo has to keep
working against an older self-hosted Worker that has no `/bootstrap`.
When the endpoint answers a 404 — what a Worker without the route
returns — the widget silently falls back to exactly the pre-v2.15.0
call sequence. So does a 200 whose body carries no comment tree, and a
request that never lands. The 404 is remembered per API base, so a
reader on such a Worker probes once and every later reload — changing
sort, or a fallback below — goes straight to the legacy calls. Posting has
left that list in the normal case: since v2.20.0 a successful post
renders from its own `201` and reloads nothing on either path. It still
falls back to a reload when that echo cannot be rendered where it
belongs — an old or malformed payload, or a parent no longer on screen
(§4, *Posting a comment*) — so budget one request per comment and a
second only on those paths. Editing and deleting left it too: both swap
the one comment or thread in place from their own response (§4,
*Editing your own comment* and *Deleting your own comment*).

Any **other** non-2xx does not fall back: it surfaces as an error, the
same one a failed `/api/v1/comments` would render. The fallback is only
worth running when it will succeed. An over-quota 429, a 5xx or a WAF
403 refuses the five replacement calls exactly as it refused this one,
so falling back would turn one rejected request into six on an install
that has already hit its cap — driving usage up, and recovery down,
precisely when neither can afford it.

`/api/v1/comments/form-token` is deliberately **not** folded in, which
is why the form token is a separate request (made on first composer focus,
a reply-form open, or at mount when a saved draft is restored) when the
timing heuristic is on. A failed mint is not cached: it is retried on the
next composer focus, `online` event, or the tab becoming visible, and a
submit mints one only when no usable token exists. After a failed mint,
focus and visible leave the endpoint alone for 30 seconds (an `online` event
retries at once), so a failing endpoint is not asked again on every focus. Its signed timestamp feeds the anti-spam minimum-elapsed-time
heuristic, and baking one into a shared payload would hand every reader
the same start time. When the heuristic is off (no `SPAM_FORM_TS_SECRET`
or `SPAM_HONEYPOT_MIN_MS` is `0`) the config payload carries
`form_token_enabled: false` and the widget skips the request entirely
(since v2.27.0); before that the route 404'd and the 404 still cost a
request. A widget that sees no `form_token_enabled` field at all (older
server) keeps requesting the token.

**Failures stay visible and in place.** Action errors (vote, reaction,
page reactions and votes, delete, edit) are the translated, reader-facing
text, never the raw exception or status: a 5xx or an unreachable backend reads
as a transient problem, anything else as a plain failure. A failed vote,
reaction or delete shows its message in a status box beside that comment's
action row; a failed page reaction or vote shows it beside the page
engagement bar. A reload that fails (sort change, sign-in, a post that
fell back to a reload) keeps the tree on screen and writes the message to the
page status box; a composer a post had handed to that reload is unlocked
again (its text cleared if the post landed, kept if the session had ended).
Only a mount with nothing on screen is replaced by the error box, and that box
has a "Try again" button. The button, or the browser's `online` event, retries
the mount once; a failed retry draws a fresh box and arms a fresh retry, so an
edge that keeps refusing is asked once per reader action, never in a loop.

### Lazy-loading (recommended for read-heavy hosts)

The eager `<script defer>` snippet above triggers one Worker
request per pageview on mount (`/api/v1/bootstrap?slug=…`) before the
reader has scrolled; `/api/v1/comments/form-token` is one more, only when
config reports `form_token_enabled: true` and the reader focuses the
composer. On a blog or docs site where most visitors bounce above the
comments section, that is the bulk of Cloudflare Worker usage — one request
instead of the pre-v2.15.0 four to six, but still one per bouncer.

Turnstile is **not** in that list. The anti-spam iframe
(`/embed/turnstile-frame`, which in turn pulls Cloudflare's `api.js` and
its challenge platform) mounts only when the visitor first focuses the
comment box, so a reader who never comments never downloads it. Expect
those requests to appear on first focus rather than on page load. If the
network drops, the frame reloads itself when it comes back (an extra
`/embed/turnstile-frame` request) so posting works without a page reload;
a server rejection (4xx/5xx) does not reload it. A Turnstile error that
Cloudflare marks retryable also reloads the frame, once per gate; a second
one shows the sticky failure message.

**Default to deferring the script load via `IntersectionObserver`**
when the comments section is below the fold. Replace the
`<script src="…/embed.js" defer>` line with this loader, leaving the
`#garrul` `<div>` exactly as-is:

```html
<script>
  (function () {
    var mount = document.getElementById("garrul");
    if (!mount) return;
    var loaded = false;
    function load() {
      if (loaded) return;
      loaded = true;
      var s = document.createElement("script");
      s.src = "{{INSTANCE_URL}}/embed.js";
      s.defer = true;
      document.body.appendChild(s);
    }
    // A shared comment link (#garrul-comment-<id>) must mount now, or the
    // widget never gets to scroll to it.
    if (location.hash.indexOf("#garrul-comment-") === 0) { load(); return; }
    // A later comment link on the same page (hash changed) mounts at once too.
    window.addEventListener("hashchange", function () {
      if (location.hash.indexOf("#garrul-comment-") === 0) load();
    });
    if ("IntersectionObserver" in window) {
      var io = new IntersectionObserver(function (entries) {
        if (entries.some(function (e) { return e.isIntersecting; })) {
          io.disconnect();
          load();
        }
      }, { rootMargin: "500px 0px" });
      io.observe(mount);
    } else {
      load();
    }
  })();
</script>
```

When **not** to use the lazy loader:

- The comments section is above the fold — the observer fires
  immediately and you've saved nothing.
- The integrator explicitly wants comments visible to crawlers in the
  rendered HTML of the post page. The per-post RSS feed
  (`/feed/:slug`), the site-wide `GET /feed` (add `?format=json` for JSON
  Feed, `&site=<origin>` to filter; recipes in `docs/embedding.md`) and
  per-comment permalinks (`/c/:id`) remain
  crawler-visible either way, but the comment tree inline with the
  post is only present when the script has run.

**Do NOT recommend click-to-load** (a "Load comments" button that only
mounts the widget on click) unless the integrator explicitly asks for
it and has accepted the trade-offs. It looks like comments are
disabled, hides existing discussion from lurkers, suppresses the
social proof that drives new replies, and removes comment content
from the rendered page entirely. The `examples/lazy-load/README.md`
section "Click-to-load (only if you really need it)" documents the
pattern and its caveats — point integrators there rather than
emitting the snippet by default.

## 4. Configuration options

Every attribute the widget reads from the `#garrul` host element
(source: `src/widget/embed.ts`):

| Attribute    | Required | Notes                                                                                       |
| ------------ | -------- | ------------------------------------------------------------------------------------------- |
| `data-slug`  | yes      | Stable thread identifier. Missing slug renders an error in the host element.                |
| `data-api`   | no       | Worker origin override. Defaults to the origin of the script tag (`<script src>`). Set this explicitly when loading `embed.js` via a bundler or async import (anywhere `document.currentScript` may be null at execution time). |
| `data-title` | no       | Post title; sent on every comment create (top-level and reply). The first non-null value wins and later values are ignored. Surfaces in admin and notification emails. |
| `data-url`   | no       | Canonical permalink; sent on every comment create (top-level and reply). The first non-null value wins and later values are ignored. Used in RSS and notification emails. |
| `data-published` | no   | Article publish time (epoch ms or ISO 8601). On the iframe variant pass it as `?published=` (§6). The widget sends it as `post_published` on every comment create (top-level and reply); the server records it only on the request that creates the post row and never changes it after that — it arrives on an unauthenticated POST, and an old enough value closes the thread for good, so a later request cannot supply or move it. Anchors age-based auto-close (`AUTO_CLOSE_DAYS`). Omit it and Garrul anchors on first-engagement time, which closes a bit later than intended. If a reaction, page vote or admin action created the row before the first comment, the slug keeps that first-engagement anchor. Admins can repair `posts.published_at`, `title`, or `url` from `/admin/posts`. |
| `data-lang`  | no       | BCP-47 tag pinning the widget's interface language (see "Language" below). Unrecognized tags fall back to English rather than erroring. |
| `data-remember` | no    | `off` stops the widget saving an anonymous reader's name and notify email, and the edit tokens for their recent comments, in `localStorage`, and deletes any saved entry on mount. Any other value (or absent) keeps it on. Script embed only. |
| `data-mode`  | no       | `reactions` mounts only the page-level reactions/votes bar (no thread, no composer) in one request (`/api/v1/bootstrap?…&view=engagement`). Needs `PAGE_REACTIONS_ENABLED` and/or `PAGE_VOTES_ENABLED`; with both off it renders nothing and logs one console warning. Any other value is the normal thread. |

The host element MUST have `id="garrul"`; the widget looks it up by ID
and mounts a Shadow DOM on it. One widget per page — multi-thread
layouts aren't supported in v1.

### Slug conventions

`data-slug` is the thread's primary key from Garrul's point of view.
Two rules:

1. It must be **unique** within the instance.
2. It must be **stable** for the lifetime of the page. Changing it
   orphans every comment posted under the old slug.

Per-framework derivations:

- **Astro** — use `entry.slug` from a content collection. Stable as
  long as you don't rename the file.
- **Hugo** — use `{{ .File.ContentBaseName }}` (filename minus
  extension). If you've customized `permalinks` in `hugo.toml`,
  consider `{{ .RelPermalink | strings.TrimPrefix "/" }}` so the slug
  tracks the URL path. Pick one and stick with it.
- **Jekyll** — use `{{ page.slug }}`; auto-derived from the post
  filename. Renaming the file changes the slug.
- **WordPress** — use `get_post_field('post_name', get_the_ID())` (the
  post slug). If permalinks churn, prefer the post ID instead.
- **Plain HTML** — pick a short kebab-case string and never change it
  (e.g. `welcome`, `hello-world`, `2024-launch`).

### Language (since v2.7.0)

**The widget's language is a property of the site, not the reader.** A
German speaker reading an English blog gets an English widget, because a
German comment box under English prose reads as broken rather than
helpful. `Accept-Language` and `navigator.language` are therefore never
consulted — that is a design decision, not an omission.

Which language a mount renders in, most specific first:

1. `data-lang` on the `#garrul` element — explicit, per-embed, always
   wins. The only mechanism that works when the host page's
   `<html lang>` is wrong or missing.
2. The operator's `default_locale` setting (`/admin/settings`).
3. The host page's `<html lang>`, which the widget forwards as a hint.
4. English.

Only *reviewed* translations may be selected by (3). Machine-seeded
ones require the explicit opt-in at (1) — so the only person who sees an
unreviewed translation is an operator who typed the tag and therefore
reads the language.

```html
<div id="garrul" data-slug="hello-world" data-api="{{INSTANCE_URL}}"
  data-lang="de"></div>
```

Regional tags match their base language (`de-AT` → `de`), and anything
unrecognized falls back to English rather than failing the mount.

Shipped tags: `en` (source) plus `ar`, `de`, `es`, `fr`, `it`, `ja`, `nb`,
`nl`, `pl`, `pt`, `ru`, `zh-Hans` and `zh-Hant`. `nb`, `pl` and `zh-Hans` are reviewed and
therefore auto-selectable from `<html lang>`; the other ten are machine-seeded and
opt-in per the paragraph above. `ar` renders right-to-left. `pt` is the bare primary subtag and serves
`pt-BR` and `pt-PT` alike; there is no `pt-BR` entry to match. `zh-Hans`
serves the explicit Simplified Chinese script and the `zh-CN`, `zh-SG` and
`zh-MY` regions when no script is given. `zh-Hant`
serves the explicit Traditional Chinese script and the `zh-TW`, `zh-HK` and
`zh-MO` regions when no script is given; explicit other scripts win over the
region, and BCP 47 extension subtags are ignored. Ambiguous `zh` and regions
with no default script fall back to English. API error messages stay English
in both.
`nb` is Bokmål, and the
macrolanguage tag `no` is aliased onto it, so `no`, `no-NO` and `nb-NO` all
match. The current list with endonyms is `docs/i18n.md`.

Notes for integrators:

- **English costs nothing on the wire.** The English table is compiled
  into `embed.js`; another language is fetched with the config the
  widget already requests at boot, so there is no extra round-trip and
  no English-then-translated flash.
- **`/embed.js` is locale-free and must stay that way.** Don't append
  `?lang=` to the `<script src>` — that URL is one shared edge object
  across every embed on every site.
- **Comment bodies are never translated.** Localization covers the
  widget's own chrome; user-authored markdown is stored and served as
  written.
- **Comment timestamps follow the widget locale** (since v2.9.0). Each
  one renders as a relative label — "2 hours ago", "yesterday", "last
  month" — formatted by `Intl.RelativeTimeFormat` in the resolved
  locale. Before v2.9.0 they were `YYYY-MM-DD HH:MM` in **UTC** for
  every reader regardless of where they were. The markup is a `<time>`
  element: `datetime` carries the exact ISO instant, `title` the
  reader's own local date and time. Style it with `.gr-time` as before.
  Everything else numeric — vote counts, comment counts — stays
  locale-neutral.
- The widget sets `lang` and `dir` on its own host element, so an RTL
  host page and an LTR widget (or the reverse) lay out correctly.

### Voting and sorting

Since v1.8.0 the widget renders up/down vote buttons on each comment
and a sort selector above the list. Neither needs any host-page wiring:

- **The sort selector offers `new` / `old` / `top`,** and appears
  whenever the post has comments. `top` is listed only when voting is
  on — there are no scores to rank by otherwise — but `new` and `old`
  need nothing, so since v2.16.0 the control is no longer gated on
  voting the way it was when `top` was its only alternative.
- **The order a thread opens in is the operator's**, set with
  `DEFAULT_SORT` (default `new`) or at runtime from Settings → Display &
  pagination. The widget omits `?sort=` on the mount request to mean "no
  preference"; the server resolves the default and **echoes the sort it
  used** back on the comments payload, which is what the control
  displays and what `next_cursor` is a cursor into. It cannot be derived
  client-side: on the bootstrap path the setting arrives in the same
  response as the comments it orders. A stored `top` with voting off
  resolves to `new` rather than being rewritten, so re-enabling voting
  restores the operator's choice. `next_cursor` itself is opaque to the
  widget: for `new`/`old` it is `<created_at_ms>.<ulid>` (since v2.27.0;
  earlier servers emitted a bare ULID, which the server still accepts by
  looking the row up once), for `top` it is `<score>:<ulid>`.

- **Voting is instance-wide and server-controlled.** The widget reads
  `voting_enabled` / `downvotes_enabled` from `/api/v1/config` at boot;
  there is no `data-*` attribute to toggle it per page. The operator
  controls it with the `VOTING_ENABLED` / `DOWNVOTES_ENABLED` env vars
  (both default **on**), or at runtime from the admin Settings page
  (DB overrides the env default — see AGENTS-OPERATE.md §5). The comment
  vote UI renders only when `voting_enabled` is on; `downvotes_enabled`
  is an independent switch (it also governs page votes, below).
  Integrators see the buttons only when the instance has them enabled.
- **API shape.** Each comment carries `score_up`, `score_down`, and
  `my_vote` (`-1 | 0 | 1`). `my_vote` is only meaningful for
  authenticated viewers — anonymous list responses always carry `0`
  (the first page is edge-cached and shared across anonymous viewers).
  Votes are cast via `POST /api/v1/votes` with `{comment_id, value}`
  where `value` is `-1 | 0 | 1` (`0` clears the vote); the response
  returns the fresh counters plus `my_vote`.
- **Anonymous viewers can vote.** They use the same IP-hashed ghost
  identity as anonymous comments — one vote per identity per comment.
  Authors cannot vote on their own comments.
- **Reaction kinds** are `fire|love|wow|laugh|hmm|cry` (🔥❤️😮😂🤔😢) by
  default, plus six opt-in kinds `thumbsup|party|eyes|thanks|rocket|hundred`
  (👍🎉👀🙏🚀💯, since v2.30.0) that an operator enables per surface — see
  *Configurable reaction kinds*.
  **Changed in v2.10.0:** `like` 👍 was renamed to `fire` 🔥 (it duplicated
  the up-vote sitting directly below it) and `wow` was added. Migration
  0022 rewrites stored rows in both `reactions` and `page_reactions`, so
  anything reading `reactions.like` off `/api/v1/counts` or a tree
  response sees `reactions.fire` after upgrading. Both POST routes
  accepted `like` on the wire as a deprecated alias during a transition
  window; **removed in v2.24.0** — a POST with `kind: "like"` now
  answers `400 invalid_kind`. A script pinned to the old spelling must
  send `fire` instead. Emoji are native unicode — the widget ships no
  icon artwork.
- **Comment reactions patch in place** (since v2.9.0). Toggling an emoji
  on a comment (`POST /api/v1/reactions` `{comment_id, kind}`) no longer
  re-fetches and re-renders the
  thread — the response carries `{ok, added, reactions}` where
  `reactions` is `{kind: count}` for that one comment, and the widget
  updates just that row. Scroll position, open reply composers and typed
  drafts survive a reaction now. Zero-count kinds are absent from
  `reactions`, matching the list payload.
- **Sorting** defaults to `new` (newest top-level threads first). `top`
  orders top-level threads by net score (`score_up - score_down`,
  newer-first on ties); replies inside a thread always stay
  chronological. The selection is per-mount UI state — it isn't
  persisted and can't be preset from the host element.

### Per-comment permalinks (since v2.17.0)

Each comment's timestamp is now a link to that one comment, with no
host-page wiring required. What it resolves to depends on what the
widget knows at mount time:

1. **`data-url` is set** (recommended — see §4): the link is
   `<data-url>#garrul-comment-<id>`.
2. **No `data-url`, and the document's own origin differs from the
   Worker's API origin** — the normal case for a script-tag embed,
   where the host page and the Worker live on different origins: the
   link falls back to `location.href` with the same
   `#garrul-comment-<id>` anchor.
3. **Neither resolves** — either the document's origin *matches* the
   API origin, which happens in the iframe variant (§6) with no
   `?url=` passed, where the document being linked from **is** the
   Worker's own `/embed/:slug` page; or `location.href` is not an
   absolute http(s) URL at all (`about:srcdoc`, `blob:`, `file:`). The
   link falls back to the Worker's `GET /c/:id`, which 302s to the
   comment's stored post URL plus the same anchor.

Rung 3 exists for durability (a permalink shared from an iframe embed
still resolves after the post moves) but is deliberately the last
resort, not the default: every click of `/c/:id` is a Worker
invocation against the 100,000 requests/day free tier, where the
host-page anchor costs nothing.

It is also the rung with the most ways to miss, and the failure is
always a 404 or a link that lands nowhere rather than a wrong comment.
`/c/:id` 404s when the post has no `url` on file, when that URL fails
to parse or is not http(s), and for any comment whose status is
`pending`, `spam` or `deleted` — a moderation-queue entry has no
public permalink. A stored post URL that *already* carries a fragment
is not one of those ways: the redirect replaces that fragment rather
than joining to it with `&`, matching how rungs 1 and 2 build their
anchors. Rungs 1 and 2 have none of the remaining failure modes, which
is why they are tried first.

The widget reveals the target on mount and on `hashchange`: it pages
forward (at most 10 extra `/api/v1/comments` requests) until the comment
renders. A capped "Show N more replies" batch holding the target is
opened, on mount, on reload, or on a later `hashchange`, and a collapsed
branch holding it opens too. A `hashchange` that lands during a load
(mount, reload, sort change or Load more) is handled once that load has
rendered. A seek that starts during a Load more waits for that page
instead of giving up. Going from a comment to `#top` and back to it
reveals it again, and a click on a comment's own timestamp re-reveals it
when its link is already in the URL.

The revealed comment gets a 2-second outline (class `gr-target`) so the
eye finds it once the scroll stops. If the target is still missing after
the page cap, the composer's status box shows "That comment is not
available." A closed thread has no composer, so the widget makes a page status box
(`.gr-page-status`) at the top of the thread and writes it there. The same
box takes any other page-level message once the composer's Turnstile gate has
failed, so the sticky anti-spam failure text is never replaced. The notice clears when a later link resolves.

The link is a plain `<a href>` — no clipboard-copy JavaScript shim —
so right-click-copy, middle-click, and Cmd/Ctrl-click all work the way
a reader expects. `#garrul-comment-<id>` is the `id` the widget already
stamps on every thread node's wrapper element, and the same anchor the
per-post RSS feed (`/feed/:slug`) links to, so a permalink shared from
either surface lands on the same spot once the widget mounts.

### Page-level reactions and votes (since v1.10.0)

Separate from comment-level engagement, the widget can render an
**article-level** bar at the top of the thread — react to the page
itself (emoji) and/or a "was this helpful?" up/down tally — without
writing a comment. Both surfaces default **off** and are server-gated:

- The operator enables them via `PAGE_REACTIONS_ENABLED` /
  `PAGE_VOTES_ENABLED` (env default, or runtime toggle on the admin
  Settings page). The widget reads `page_reactions_enabled` /
  `page_votes_enabled` from `/api/v1/config` and only mounts the bar when
  at least one is on. No `data-*` wiring is needed.
- **API.** Initial state: `GET /api/v1/page-engagement?slug=<slug>` →
  `{ reactions, my_reactions, votes }` (only the enabled sections appear).
  Toggle a reaction: `POST /api/v1/page-engagement/reactions`
  `{slug, kind}` (same vocabulary as comment reactions above). Cast/clear a vote:
  `POST /api/v1/page-engagement/votes` `{slug, value}` (`-1|0|1`; `0`
  clears). A disabled surface returns 403.
- **Identity & dedup** mirror comments: authed users by session, anonymous
  viewers by the IP-hashed ghost — one reaction-kind and one vote per
  identity per page.
- **Presentation** (since v2.10.0): the reaction bar opens with a
  "What's your reaction?" prompt and each cell carries a word under the
  emoji, so 🤔 isn't left ambiguous between "interesting" and "I doubt
  that". Per-comment reactions stay compact — same label, but as the
  button's accessible name rather than visible text.
- **Standalone bar** (`data-mode="reactions"`): the same bar without the
  thread — for pages that want reactions but no comments. Same slug, same
  counts as the bar atop that slug's thread. One `#garrul` per page, so a
  page carries either the bar or the thread (which already includes it).
  Iframe: `/embed/?slug=<slug>&mode=reactions`.

### Code highlighting

- Fenced code with a language tag (`pre > code.language-*`) is colored in the browser. The lazy highlighter is `/embed-highlight.js`.
- The flag is `code_highlight_enabled`: panel-only (Admin → Settings → Features, label "Code highlighting"), default on, no env var. `/api/v1/config` and bootstrap's `config` carry it. A change takes effect on each reader's next mount (the settings memo lags up to 60 s). Open tabs keep their state.
- `embed.js` loads `embed-highlight.js` from the same origin, with `?h=<content hash>`. It loads only when the flag is on and a rendered comment or preview holds a `pre > code.language-*` block, and carries both the syntax-highlighting runtime and its `--gr-code-*`/`.hljs-*` stylesheet so pages without tagged code blocks do not ship them in `embed.js`. Blocks over 2,000 characters and untagged or unknown-language blocks stay plain, and so does every block after a page has spent 200 ms highlighting.
- The highlighter has its own 40 KB gzipped budget, checked by `npm run size` (`scripts/check-bundle-size.ts`).
- Colors come from eight `--garrul-code-*` tokens (see `docs/THEMING.md`).

### Configurable reaction kinds (since v2.30.0)

- Admin → Settings → Features picks which kinds each surface offers and in
  what order: `comment_reaction_kinds` and `page_reaction_kinds`, any 1–12 of
  the vocabulary. Default: `fire,love,wow,laugh,hmm,cry` — an upgrade renders
  exactly what it did before. DB-only settings: there is no env var.
- `GET /api/v1/config` (and bootstrap's `config`) carries
  `reaction_kinds: string[]` and `page_reaction_kinds: string[]`.
- Both POST routes answer `400 invalid_kind` for a kind outside that
  surface's list. Rows of a disabled kind are kept; read endpoints still
  return their counts, and the widget renders only enabled kinds.
- The widget reads both lists once at mount; a Worker that predates them
  sends neither, and the bundle falls back to the default six.

### Subscribing to a thread (since v2.10.0)

A reader can follow a thread by email in two places, both server-gated
and needing no host-page wiring:

- the composer's "Email me about new comments" checkbox, and
- a 🔔 in the thread toolbar, for a reader who wants replies but has
  nothing to say. A signed-in reader whose provider supplied a verified
  address subscribes in one click (a provider-verified address confirms
  immediately); everyone else gets an inline email field and a
  confirmation mail.

Both read `subscriptions_enabled` from `/api/v1/config` — a derived flag,
true when the operator has set `EMAIL_FROM` and `PUBLIC_BASE_URL`. It is
not an operator toggle and has no `data-*` attribute; when false, neither
affordance renders, because `POST /api/v1/subscribe` fails closed with 503
without those vars.

Subscriptions are **thread-scoped** and unique per `(post_slug, email)`,
so a subscriber hears about every new comment on the post, not only direct
replies.

The composer checkbox disables its email field while unticked, so an
invalid address left in the field cannot block a post. The subscribe
request follows a successful post and never delays it. After a post with
the box ticked:

- a reader with no address in the session sees the server's "Check your
  email to confirm." message, and the bell stays unlit;
- a signed-in reader with a provider-verified address has no email field.
  The bell re-reads the server's state and shows subscribed or awaiting
  confirmation.

#### Unsubscribing (since v2.11.0)

There are two bells, and which one a reader gets is a security decision.

- **Anonymous, and signed in with no address** (X/Twitter exposes no email
  under our scopes): the bell is an action, not a state toggle. It never
  displays whether an address is already subscribed and offers no
  unsubscribe — that stays a tokenized link in the mail. This is
  deliberate: `POST /api/v1/subscribe` returns a constant response unless
  the caller proved they own the inbox, so an unauthenticated prober
  cannot use it to discover which addresses follow which posts, and
  rendering subscription state would require asking exactly that question.
- **Signed in with a provider-verified address**: the bell is a real
  toggle (🔔 / 🔕, plus a third "awaiting confirmation" state), and a
  **Manage subscriptions** disclosure beside it lists every thread that
  address follows with a per-row unsubscribe. There is no oracle here
  because the only address in play is one the session already proved it
  owns.

Unsubscribing a row in the manage panel is delayed. The row's button
becomes "Unsubscribed · Undo" for 5 seconds. Undo sends nothing and
restores the button. When the 5 seconds end, or the page is left, the
unsubscribe is sent. If it fails, the row comes back with an error. The
Undo state survives a panel redraw while its window is open. When the
unsubscribed thread is the one the bell shows, the bell updates once the
unsubscribe succeeds. A redraw during the window leaves the old bell to send
the request; its result reaches the row the new bell drew, and an Undo clicked
after the request went out is retired instead of restoring the button. The
bell's own cancel of a thread also cancels that thread's open row, so one
unsubscribe sends one DELETE.

Limit: the unsubscribe sent when the page is left is a credentialed `DELETE`
with `keepalive`. Unlike Report's simple `POST`, it needs a CORS preflight,
and browsers differ on whether a preflighted `keepalive` request still leaves
the page. An unsubscribe pending at that moment can be lost; the thread then
stays subscribed. The method and the API do not change for this.

The endpoints behind the second bell are `GET /api/v1/subscribe/mine`
(the list), `GET /api/v1/subscribe/mine?post_slug=` (one thread's state:
`{subscribed, pending, id}`) and `DELETE /api/v1/subscribe/mine/:id`. All
three are session-scoped to the session's own verified address; a row that
address does not own answers **404**, never 403, so an id cannot be probed
for existence. A session with no address is not an error — it gets an
empty list and an unlit bell.

Emailed digests carry RFC 8058 `List-Unsubscribe` and
`List-Unsubscribe-Post` headers, so Gmail and Apple Mail render their own
native Unsubscribe button. It posts to
`POST /api/v1/subscribe/unsubscribe/:token/one-click` from the mail
provider's servers, with no `Origin` header — see the third relaxation
class in `src/lib/cors.ts`. The human landing page at
`GET /api/v1/subscribe/unsubscribe/:token` also now lists the address's
other threads, with per-row buttons and an unsubscribe-from-all.

**Embedders need no wiring for any of this.** It is all inside the widget
and the emails; there are no new `data-*` attributes and no new env vars.

### Posting a comment (since v2.20.0)

A successful post renders straight from the `201` the server already
returns, and fetches nothing back.

`POST /api/v1/comments` echoes the new comment in full, so the widget
builds the node from that echo and inserts it into the page it is
already showing. Before v2.20.0 it discarded the echo and re-fetched the
first page of the thread instead, which had two costs an embedder can
see:

- **A second request per comment.** Posting now costs one.
- **On a thread longer than one page, your own comment could land
  nowhere.** A reload fetches page *one*, and under the oldest-first
  sort a new top-level comment belongs on the *last* page — so it
  simply was not in the response that replaced the page.

The reader's own comment carries a subtle accent (`.gr-thread`
`[data-posted]`, styleable like everything else in §5) for as long as it
is on screen. That is deliberate rather than decorative: under
oldest-first and top-first its **position is provisional**. It is
inserted where the reader is looking — last under `old`, first under
`new` and `top`, nested under its parent for a reply — and the next
response that has an opinion puts it where the sort actually places it:
a reload, or a Load More page that turns out to contain it, moves the
node into the server's order rather than leaving the guess standing.
Marking it keeps that from reading as a claim about thread order.

Nothing about this is optimistic. The comment is only drawn after the
server accepts it, and it is drawn with the status the server assigned —
a post held by moderation renders with its "Pending approval" badge, not
as approved-then-corrected. Whether a comment is held is a server
verdict (muted words, Akismet, Workers AI, first-comment hold), so it is
not something the widget could have guessed.

Because the page is no longer replaced, **scroll position and every open
form survive a post**. The widget falls back to the pre-v2.20.0 reload —
the same way the mount falls back on a 404 (§3), and costing the same
second request it always did — whenever it cannot place the comment
honestly:

- the echo is missing a field the renderer needs (a widget bundle newer
  than the Worker it talks to);
- the comment was a reply and its parent is not on the rendered page;
- the reply flattens onto a tier whose remaining replies are still
  behind a "Show N more replies" button, so where it belongs in that
  tier is not known yet.

So posting costs one request in the ordinary case and two in those.

**Refusals carry a localized `error`; one also carries a `code`.** A
signed-out `POST /api/v1/comments` with no `name` answers
`400 {"error": "<localized>", "code": "name_required"}`. `error` is
unchanged and `code` is additive. It is the first refusal such a request
reaches, so a widget that believes it is signed in (and so sends no name)
treats it, like a `401`, as a session lost in another tab: it reloads
with the draft kept and shows the sign-in-again notice. No other `400`
(body length, Turnstile, parent checks, a name that is too long or
reserved) carries a `code`.

`PATCH` and `DELETE /api/v1/comments/:id` and `GET
/api/v1/comments/:id/source` answer a caller with **no session** (and no
guest edit token, see *Editing without signing in*) `401`
(`"Your session expired…"`), checked before any rate limit or D1 read. A
signed-in caller who is not the author still gets `403`. So an editor or
a Delete from a session lost in another tab reloads with the sign-in-again
notice instead of reading as "not your comment".

### Image uploads (optional)

When the operator enables uploads, a signed-in reader (never an anonymous one) can attach up to four images to a comment, by the attach button or by paste. The widget compresses stills in the browser (1600 px long edge, WebP 0.85 stepping down through 0.7 and 0.5 when oversized, JPEG fallback) and loads the image-upload and compression flow lazily from `/embed-upload.js` (own 8 KB gzipped budget). GIFs upload as they are. Each file is at most 2 MiB; JPEG, PNG, WebP and GIF only.

- `GET /api/v1/config` reports `image_uploads_enabled`, `image_origin`, `max_images_per_comment` and `max_image_bytes`. There is no extra request at mount.
- `POST /api/v1/uploads` stores one image in the operator's R2 bucket. Errors: `413 too_large`, `415 bad_type`, `429 rate_limited`, `500 storage_failed`, `404 disabled`.
- Images render as `<img src alt loading decoding>`, and only from the configured `IMAGE_PUBLIC_URL` origin. Any other markdown image is dropped.
- Images are hotlinked from the bucket's custom domain, with `Cache-Control: public, max-age=900`. The Worker does not proxy them.
- If the operator turns on "Hold image comments", a comment with an image is held for approval. Admin comments are exempt.
- Deleting a comment deletes its files. Editing a comment can remove images from it by deleting their markdown.

### Markdown preview (since v1.10.0)

The composer (and the reply/edit forms) include a **Write | Preview** tab
strip and a formatting toolbar (bold, italic, link, code, quote, list).
The tab strip implements the full WAI-ARIA tabs pattern: real tabpanels
wired via `aria-controls`/`aria-labelledby`, a roving tabindex, and
Arrow/Home/End key navigation with *manual* activation (arrowing onto
Preview does not fetch; Enter/Space or click does).
Preview renders server-side via `POST /api/v1/preview` `{body}` →
`{html}`, using the *same* allowlist sanitizer as stored comments — so
what you preview is byte-identical to what gets posted, with no
client-side markdown library and no XSS divergence. The endpoint is
public but rate-limited; no auth required.

Toolbar actions (bold, italic, link, code, quote, list) insert through the
browser's edit command, so they land on the textarea's undo stack and
Ctrl/Cmd+Z reverts the last one. Assigning the field's value would clear
that stack, which is why the widget does not do it.

### Editing your own comment (since v2.21.0)

A signed-in author gets an **Edit** button on their own comment for
`edit_window_minutes` after posting (default 15; `0` disables editing
entirely and the button never appears). Editing is also disabled (and the
Edit button hidden) when the thread is closed, auto-closed, or in read-only
mode. `/api/v1/config` reports the
resolved value as `edit_window_minutes`.

Inside the **last hour** of that window the button is followed by a muted
countdown — "12m left", then "less than a minute left" under sixty seconds.
It re-reads the clock every 15 seconds. On the default 15-minute window the
countdown is therefore visible for the whole window; on a window configured
in days it stays quiet until the last hour, so a long window doesn't paint a
"6 days left" chip on every comment — and no timer runs before then either,
so the quiet is real rather than just visual. The chip is not a live region — it is
wired to the button with `aria-describedby`, so a screen reader announces the
remaining time when the button takes focus rather than every fifteen seconds.

At expiry the Edit button and its countdown are **removed from the row**
without a reload. An editor already open is locked in place: the text stays
selectable and copyable but becomes read-only, the formatting toolbar and Save
are disabled, and "Your edit window has closed." appears in a polite live
region. Cancel stays enabled, takes focus if Save was focused, and Escape
closes the box. A refused save does not unlock an expired editor. This is a display
of the server rule, not a second copy of it — `PATCH /api/v1/comments/:id`
and `GET /api/v1/comments/:id/source` both still 403 past the window.

Two caveats worth knowing:

- The countdown is computed against the **reader's** clock. A badly skewed
  clock mis-states the time left, exactly as it has always mis-gated the
  button; nothing on the wire carries a server `now`.
- The 15-second tick is how the *display* keeps up, not how expiry is decided.
  An editor asks the clock again when its prefill lands and again on submit, so
  a click that arrives in the gap between the window closing and the next tick
  gets the same "Your edit window has closed." notice rather than a bare 403.
- Any other refusal from `PATCH` — a rate limit, a validation failure, a spam
  verdict — now renders in that same box. Before v2.21.0 the editor had no
  status surface at all and those failures silently re-enabled Save.
- Tree nodes expose `edited_by` (`"author"` or `"moderator"`) when a comment
  has been edited and is not deleted. Once a moderator edits or redacts a
  comment, the author can no longer edit it: `GET /api/v1/comments/:id/source`
  and `PATCH /api/v1/comments/:id` return `403` with `code: "redacted_by_moderator"`,
  and the widget hides the **Edit** button (or displays the server message and
  removes the button if a moderator edit lands while the page is open).

A saved edit **updates the comment in place**: the widget redraws that one
comment from the `PATCH` echo (`{ comment }`), keeps its replies, and focuses
it. Scroll position, loaded pages and open forms elsewhere stay as they were;
before, every save reloaded page one. An echo whose `status` differs from what
the reader saw (a spam re-check sent the edit to the queue), or a comment no
longer on screen, falls back to the old reload. So does a reply to that comment
that is still posting. A reply form left open on the comment reopens after the
redraw with its text, restored from the saved draft.

### Editing without signing in

An anonymous author can edit **and** delete their comment for
`edit_window_minutes`, from the browser that posted it. There is nothing to
configure; `0` switches it off along with signed-in editing.

The `201` from an anonymous `POST /api/v1/comments` carries an `edit_token`
beside `comment`:

```json
{ "comment": { "id": "01H…", "…": "…" }, "edit_token": "9f2c…" }
```

Send it back as `X-Garrul-Edit-Token` on `PATCH`, `DELETE` or `GET …/source`
for that comment. It is never in the comment list, and a signed-in `POST`
does not return one.

- **Why not the IP and name?** Anonymous comments belong to a ghost user keyed
  on exactly those, and neither is a secret: everyone behind one NAT shares the
  first and the page prints the second. Only the token proves authorship.
- It is an HMAC of the comment id under `JWT_SECRET` (`src/lib/guest-edit.ts`).
  Nothing is stored server-side, so a forged one is refused without a D1 read.
  Rotating `JWT_SECRET` retires every token still out.
- **Delete stops with the window too.** A signed-in author can delete at any
  age; a token can't be revoked, so it gets the shorter life. A wrong token is
  `403`, an expired window `403`, and a ban on the caller's IP applies as it
  does to posting.
- An edit re-runs the spam pass and spends the same budget as a signed-in one,
  counted per IP.
- The widget keeps tokens in `localStorage` under `garrul:edit:<worker origin>`
  so the buttons survive a reload. With `data-remember="off"`, or storage
  blocked, they live in memory and go with the page. "Not you? Clear saved
  details" drops them.

### Deleting your own comment (since v2.9.0)

Delete is one click with an **Undo window**, the same pattern as Report: the
button becomes "Comment deleted · [Undo]" and nothing is sent for 5 seconds.
Undo restores the button with no request made. The timer lives in the pending
registry (`src/widget/pending-action.ts`), so a re-render redraws the mark,
and leaving the page sends the delete at once with `keepalive`. Until v2.53
this was an in-place "Delete this comment? [Delete] [Cancel]" confirm, and
before v2.9.0 a `window.confirm()`, which some webviews and cross-origin
iframes suppress.

`DELETE /api/v1/comments/:id` answers
`{ ok: true, root_id, thread }`: the id of the deleted comment's top-level
thread, and that thread re-rendered exactly as `GET /api/v1/comments` would
now serve it to this viewer (placeholders, pruning and hidden rows included).
`thread` is `null` when the whole thread is pruned. The widget swaps that one
thread in place — or removes it on `null` and focuses the next thread — so a
delete no longer resets the reader to page one. Both fields are additive:
a response without `thread` (a Worker older than the widget, a root that
cannot be resolved, or a render that failed after the delete went through)
makes the widget reload as before, and older widgets read `ok` only. The
widget also reloads when the delete would empty the page, or when a reply
inside the thread is still posting. Reply forms open in the thread reopen with
their text if their comment survives. The tree cache is busted exactly as
before.

### Reporting a comment

Any reader can report a visible comment that is not their own, signed in
or not. The widget holds the report for 5 seconds and shows "Reported,
thanks · Undo". Undo cancels it and no request is sent. When the timer
ends, or the reader leaves the page first, the widget sends one
`POST /api/v1/comments/:id/report` (with `keepalive`). The Undo window
survives any re-render (a sort change, a reload, or an in-place edit or
delete), so the row keeps its Undo until the timer ends. On touch screens
(`pointer: coarse`) the comment action buttons are 44 px tall.

### Removed comments and their replies (since v2.37.0)

A comment marked spam, or held for moderation, no longer takes its replies
with it. If it has approved replies, it stays in the tree as a placeholder
that looks exactly like a moderator removal: `status: "deleted"`,
`deleted_by: "moderator"`, an empty body, and an anonymous author
(`{"id": "", "name": "[deleted]"}`) with no votes or reactions. A moderator-
deleted comment now renders the same anonymous way. A spam or held comment
with no approved replies is not shown at all; a moderator-deleted one follows
the `show_deleted_placeholders` setting. Every removed node, a moderator-deleted
one included, returns `deleted_at: null` and `edited_at: null`.

Replying to a spam comment, or to someone else's held comment, returns the
same `400` as replying to a comment that does not exist. You can still reply
under your own held comment.

### Comment length (since v2.9.0)

A comment body is capped at **10,000 characters**. This is a constant, not
an operator setting — but `/api/v1/config` reports it as `max_body_chars`,
and the composer counts down against it, so the two can never disagree.
The counter stays hidden until the last 500 characters and turns red past
the ceiling. Over-long bodies are still rejected server-side
(`err.body.too_long`); the counter is a warning, not the enforcement.

### Composer keyboard shortcuts (since v2.9.0)

Inside any composer — top-level, reply, or edit:

| Keys                 | Does                                            |
| -------------------- | ----------------------------------------------- |
| `Cmd`/`Ctrl` + `Enter` | Posts the form you are in. A held key (auto-repeat) never submits again. |
| `Escape`             | Closes a reply or edit box. A reply keeps its draft and reopens with it; an edit keeps its text as a draft and restores it when reopened, if it differs from the saved comment. The top-level composer has nothing to back out to and ignores it. It also does nothing while a post is sending. |

Bound on the form, so they work from the name and email fields too, not
just the textarea. Both are suppressed while an IME composition is
active. `Escape` does not propagate to the host page — closing a reply
box will not also close a lightbox or drawer you have open around it.
The hint under the box is hidden on touch devices.

A composer sends one POST per submit. While a post is in flight the
textarea is read-only and the toolbar and the reply/edit Cancel button
are disabled, so nothing typed mid-post is lost and a repeat submit is
dropped.

### Keyboard focus after an action

After each action the widget moves focus to a live control, so a keyboard
or screen-reader user does not land on the page body:

- **Cancel or `Escape` in a reply box** returns focus to that comment's
  Reply button. **Cancel or `Escape` in an edit box** returns focus to its
  Edit button.
- **Opening Reply** focuses the reply textarea. Only the reader's own click
  does this. A form the widget reopens after a re-render does not take focus.
- **Load more** moves focus to the first newly loaded comment, but only when
  the button had focus. A permalink seek keeps its own target.
- **A sort change** returns focus to the sort select.
- **Sign in or sign out** moves focus to the first control in the sign-in
  block, or to the composer when that block has none.
- **Report** moves focus to Undo. **Undo** returns focus to Report. When the
  report is sent while focus is on that row, focus moves to the "Reported"
  text.
- **Subscribe** from the anonymous email field moves focus to its status
  message, because the form it was typed in is hidden on success. The email
  field has an accessible label, not only a placeholder.

### Touch screens and small displays

On a touch device (`pointer: coarse`) every button is at least 44 × 44 px,
every select and single-line text input is at least 44 px tall, and the up
and down votes sit 8 px apart. Inputs, textareas and selects use at least
16 px type, so iOS Safari does not zoom the page when one is focused. Everywhere else, small controls
keep a 24 px minimum height.

- On a device without hover, the timestamp permalink is underlined, because
  the hover underline never appears there.
- The thread collapse triangle mirrors in right-to-left locales.
- The Turnstile frame shrinks to fit its container, so a reply nested deep
  on a 320 px phone does not push the page wider than the screen.

### Composer sizing (since v2.0.3)

Composers open at a minimum height and **grow to fit their content** —
while you type, when a saved draft is restored, and when the edit box
finishes loading the comment you're editing. Growth is capped at 60% of
the viewport so the Save/Cancel row never leaves the screen; past the cap
the box scrolls. Dragging the resize grip pins that box at your height and
turns auto-sizing off for it.

Before v2.0.3 the edit box opened at ~3 lines regardless of how long the
comment was, because the prefill (`GET /api/v1/comments/:id/source`) lands
after mount and CSS `min-height` had already decided the height (#52).
Widget width is unchanged and still host-controlled — set `max-width` on
the mount element; see docs/THEMING.md.

### Pagination and reply collapsing (since v1.11.0)

The thread no longer dumps every comment into the page at once. Three
operator-tunable settings (Settings → Display & pagination, or the
`COMMENTS_PER_PAGE` / `REPLIES_PER_THREAD` / `AUTO_COLLAPSE_DEPTH` env vars —
see AGENTS-OPERATE.md §5) control the volume:

- **Top-level paging.** The list loads `COMMENTS_PER_PAGE` threads (default
  **25**) with a **"Load older comments"** button that appends the next batch.
  Paging is server-side and cursor-based; every sort paginates,
  so a small page size never hides high-scoring threads. **Behavior change:**
  pre-v1.11.0 installs rendered up to ~100 at once — set `COMMENTS_PER_PAGE=100`
  to restore that.
- **Per-comment collapse.** Any comment with replies gets a `▸`/`▾` toggle that
  folds its reply subtree — always present, no setting needed. A **"Collapse
  all" / "Expand all"** button beside the sort selector drives every toggle at
  once; it is hidden while no comment on the page has replies.
- **"Show N more replies."** Each parent renders the first `REPLIES_PER_THREAD`
  replies (default **3**) then a button to reveal the rest. `0` = show all.
- **Auto-collapse depth.** Replies at `AUTO_COLLAPSE_DEPTH` or deeper (default
  **3**) start folded so a hot deep thread doesn't shove the page down. `0` =
  never auto-collapse.

- **Reply depth cap.** A reply nested more than **8** levels deep is rejected
  server-side with HTTP 400 and `err.parent.too_deep`. It exists because an
  unbounded chain made the whole thread un-renderable. Each node in the list
  response carries a `can_reply` boolean computed from that same rule, and the
  widget shows its Reply button on that flag — so the UI dead-ends exactly where
  the server does, and never offers a reply the cap would reject. It answers the
  depth question only: a closed thread, a deleted parent or a rate limit can
  still refuse a reply to a `can_reply: true` node. Existing deeper rows (from a
  Disqus import, say) still render; they arrive with `can_reply: false`.

  Note this is independent of the **display** flatten threshold of 4 levels:
  replies past it stop indenting and render flat with an `@name` prefix, but
  stay repliable up to the cap. Do not infer reply eligibility from a node's
  `depth` — past the flatten point every node reports `depth: 4` regardless of
  how deep it actually is.

- **Pinned comment.** A moderator can pin one approved top-level comment per
  post. Page one of the list (and bootstrap) carries it first, marked
  `"pinned": true`, as an extra thread on top of `comments_per_page`; no other
  node carries the key. Later pages never include it and cursors are
  unaffected. A pinned comment that is hidden stops being served as the pin
  and pages normally; re-approving it restores the pin.

- **Staff badge (opt-in per comment).** `POST /api/v1/comments` accepts
  `as_staff: true` only from a signed-in `mod`/`admin` session; anyone else
  gets `403 {"error":"forbidden"}`. A caller with no session is refused before
  any rate limit, Turnstile check or ghost upsert, whatever role its IP's ghost
  row holds. Anything but a strict `true` is ignored.
  A marked comment carries `staff: true` in the list response and the
  POST/PATCH echo; an unmarked one has no `staff` key, and neither does a
  deleted placeholder. Authors never carry `role` or `is_admin` — only a
  comment its author chose to mark reveals a role. Edits never change the
  mark; demoting the author to `user` clears all of theirs (cached pages
  catch up within 60 s).
  The widget shows it as a `.gr-staff` pill beside the name, worded by the
  operator's `staff_badge_label` (config; null → the locale's `w.staff`).
  Signed-in mods/admins get an unchecked *Post as staff* box in both composers.

Reply collapsing is **purely client-side** — the replies arrive in the single
list response and the widget folds them. There is no `data-*` per-page
override; these are instance-wide. One backstop applies to that response: a
single page of the tree pulls at most 2000 rows out of the database, and a
thread past that is truncated (and logged) rather than allowed to time the
request out. Real threads don't reach it. The new affordances inherit the existing
theming variables — the collapse toggle from `--garrul-muted`, the
"Show N more replies" / "Load older comments" buttons from `--garrul-link`
(see `docs/THEMING.md`).

## 5. Styling

The widget mounts in a Shadow DOM, so host CSS does NOT leak in. The
**only** supported way to restyle it is by overriding the CSS custom
properties listed below. These names are part of the public,
semver-protected theming API (see `docs/THEMING.md`). CSS custom
properties pierce Shadow DOM, so set them on the host element or any
ancestor.

| Variable              | Default                                                  | Purpose                                |
| --------------------- | -------------------------------------------------------- | -------------------------------------- |
| `--garrul-font`       | `system-ui, -apple-system, "Segoe UI", Roboto, sans-serif` | Font family for the whole widget       |
| `--garrul-font-size`  | `15px`                                                   | Base font size                         |
| `--garrul-fg`         | `#1a1a1a`                                                | Primary text color                     |
| `--garrul-bg`         | `transparent` (auto light); `#12161a` dark; `#fff` pinned light | Widget background                      |
| `--garrul-muted`      | `#6b7280`                                                | Timestamps, empty-state text           |
| `--garrul-border`     | `#d0d3d8`                                                | Input + reply-thread borders           |
| `--garrul-radius`     | `6px`                                                    | Border-radius on inputs and buttons    |
| `--garrul-input-bg`   | `#fff`                                                   | Input + textarea + reaction background |
| `--garrul-accent`     | `#2563eb`                                                | Submit button background               |
| `--garrul-accent-fg`  | `#fff`                                                   | Submit button text                     |
| `--garrul-link`       | `#2563eb`                                                | Link color in comment bodies           |
| `--garrul-error`      | `#b91c1c`                                                | Error message color                    |
| `--garrul-notice`     | `#1e6091`                                                | Informational notices (e.g. a closed thread) |
| `--garrul-badge-bg`   | `#e0e7ff`                                                | "Verified" badge background            |
| `--garrul-badge-fg`   | `#1e3a8a`                                                | "Verified" badge text                  |
| `--garrul-skel`       | `#e7e9ec`                                                | Skeleton-loading placeholder color     |
| `--garrul-surface`    | `#f7f8fa`                                                | Raised surface fill: composer card, error/notice box, code blocks and inline code |
| `--garrul-hover`      | `#eef0f3`                                                | Hover background on toolbar/icon buttons |
| `--garrul-accent-hover` | `#1d4ed8`                                              | Submit button hover background         |
| `--garrul-vote-active` | `--garrul-badge-bg`                                     | Active vote / reaction highlight (defaults to the badge background) |
| `--garrul-shadow`     | `0 1px 2px rgba(0,0,0,.06)`                              | Box-shadow on raised surfaces          |
| `--garrul-motion`     | `120ms`                                                  | Transition duration; `0ms` opts out    |
| `--garrul-padding`    | `0`                                                      | Widget root inner padding, one length (no shorthand or %); opt-in with `--garrul-bg` |

### Presets (since v2.9.0)

For a different look without picking colors by hand, set `data-preset`
on the host element:

```html
<div id="garrul" data-slug="hello-world" data-api="{{INSTANCE_URL}}"
  data-preset="soft"></div>
```

| `data-preset` | Look                                                     |
| ------------- | -------------------------------------------------------- |
| absent        | Default palette — blue accent, 6px corners, soft shadow  |
| `minimal`     | Monochrome, no shadow, near-square corners               |
| `soft`        | Rounded 12px, violet accent, tinted surfaces             |
| `contrast`    | High contrast, hard borders, no shadow (WCAG AA pairs)   |

Each preset has a light and a dark half, so it composes with `data-theme`
and with `prefers-color-scheme` rather than replacing them. Any
`--garrul-*` override you set still wins over the preset. Precedence:
**host override > preset > `data-theme` > OS preference > light**.

The iframe fallback (§6) takes the same thing as `?preset=` on the frame
URL — which is the only styling available there, since a host page cannot
reach into another document's custom properties.

### Dark mode

The widget ships with a **built-in dark palette**, so hosts no longer have to
override every variable by hand. By default it follows the visitor's OS/browser
`prefers-color-scheme`. Pin a theme with `data-theme` on the `#garrul` host:

```html
<div id="garrul" data-slug="hello-world" data-api="{{INSTANCE_URL}}"
  data-theme="dark"></div>
```

| `data-theme` value | Behavior                                |
| ------------------ | --------------------------------------- |
| absent / `auto`    | Follow `prefers-color-scheme` (default) |
| `light`            | Always light; paints a concrete `#fff` background (a pinned-light widget can land on a dark host, where transparent fails contrast) |
| `dark`             | Always dark                             |

Host `--garrul-*` overrides still win at every theme level, so the table above
remains the supported customization surface. For the full reference and
stability policy, see `docs/THEMING.md`.

The resolved theme also sets `color-scheme`, so browser-painted UI inside the
widget — `<select>` popups, scrollbars, caret and focus rings — follows it
rather than staying light on a dark page. The iframe route does the same from
its `?theme=` parameter.

### Code blocks in comments (since v2.5.1)

Fenced code blocks render as a tinted box filled with `--garrul-surface`, and a
long line **scrolls inside that box**. It does not widen the widget, and it does
not push the host page into horizontal scroll — which is what happened before
v2.5.1, where a single long line in a comment made the whole host page scrollable
sideways on a phone.

Inline `code` gets the same tint and breaks on long tokens (URLs, hashes) rather
than forcing the row wider.

If you are theming a dark host, `--garrul-surface` is the variable to set: it
fills the composer card, notice boxes, and now code as well.

## 6. Iframe fallback

For hosts where you cannot inject `<script>` (strict CSP, locked-down
CMS, sandboxed editor), point an iframe at the Worker's embed page and
listen for height and scroll messages:

```html
<iframe
  id="garrul-iframe"
  title="Comments"
  loading="lazy"
  referrerpolicy="no-referrer"
  style="width:100%;border:0;display:block;min-height:400px;"></iframe>

<script>
  (function () {
    var f = document.getElementById("garrul-iframe");
    var src = new URL("{{INSTANCE_URL}}/embed/");
    src.searchParams.set("slug", "post-slug-here");
    src.searchParams.set("title", document.title);
    src.searchParams.set("url", window.location.href);
    src.searchParams.set("published", "2026-09-11T12:00:00Z"); // optional
    src.searchParams.set("parent_origin", window.location.origin);
    // A comment permalink (#garrul-comment-<id>) on this page is
    // forwarded into the frame as its fragment, on load and on later
    // hash changes. A fragment-only change does not reload the frame.
    var PREFIX = "#garrul-comment-";
    // A lazy frame below the fold stays unloaded, so the permalink would
    // never be looked up: load it now.
    if (location.hash.indexOf(PREFIX) === 0) {
      src.hash = location.hash;
      f.loading = "eager";
    }
    f.src = src.toString();
    var sent = src.hash; // the fragment the frame holds
    var loaded = false;
    f.addEventListener("load", function () { loaded = true; });
    window.addEventListener("hashchange", function () {
      var isComment = location.hash.indexOf(PREFIX) === 0;
      // Another anchor on the page is none of the frame's business, unless it
      // leaves a comment: the frame then gets an empty fragment, so a later
      // return to that comment is a change it sees.
      if (!isComment && !sent) return;
      sent = isComment ? location.hash : "";
      var next = new URL(f.src);
      next.hash = sent || "#"; // no fragment at all would reload the frame
      if (!loaded) {
        if (isComment) f.loading = "eager";
        f.src = next.toString();
        return;
      }
      // replace(), not a src change: once the frame has loaded, a src change
      // adds a history entry of its own, and Back would undo that instead.
      f.contentWindow.location.replace(next.toString());
    });

    // Auto-resize the iframe to match the inner widget's content height.
    // The iframe posts `{type:"garrul:height", height}` whenever its
    // content resizes; we mirror that onto the iframe element.
    var apiOrigin = new URL(f.src).origin;
    window.addEventListener("message", function (e) {
      if (e.origin !== apiOrigin || e.source !== f.contentWindow) return;
      var data = e.data;
      if (!data) return;
      if (data.type === "garrul:scroll" && Number.isFinite(data.top)) {
        // Permalink target: bring it into the host page's viewport.
        var y = f.getBoundingClientRect().top + window.scrollY + data.top;
        window.scrollTo(0, Math.max(0, y - window.innerHeight / 3));
        return;
      }
      if (data.type !== "garrul:height") return;
      if (!Number.isFinite(data.height)) return;
      f.style.height = data.height + "px";
    });
  })();
</script>
```

The frame sets `<base target="_top">`, so a comment timestamp or permalink opens on the host page; comment-body links still open in a new tab. When a permalink is opened, the frame posts `{type:"garrul:scroll", top}` and the listener above scrolls the host page to that comment.

Route: `{{INSTANCE_URL}}/embed/?slug=…`. It is a static page (Workers
Static Assets) when the operator's `wrangler.toml` has the `[assets]`
block and `ALLOWED_ORIGINS` in `[vars]`, so an iframe pageview runs the
Worker only for the widget's own API calls. The older
`{{INSTANCE_URL}}/embed/:slug` form takes the same query parameters and
still works, but the Worker renders it on every pageview. Pass
`parent_origin` so the frame `postMessage`s height updates to a known
target instead of `"*"`.
**The origin you pass must be listed in the Worker's `ALLOWED_ORIGINS`**
— anything else gets no `postMessage` at all, and there is no
`document.referrer` fallback. That same list is what the page's CSP
`frame-ancestors` permits, so an unlisted host can't frame `/embed/*`
either. The iframe variant gives up host-page CSS-variable theming (the
iframe is a separate document) but inherits everything else.

The frame has no `data-*` attributes of its own, so post metadata
travels as query parameters: `?title=`, `?url=` and `?published=` land
on `data-title`, `data-url` and `data-published` inside the frame.
`?published=` is optional and is left off the frame entirely when empty,
so the widget sees "absent" rather than an empty string. (`?api=` is
ignored; the iframe always binds to its own origin.) Build the `src`
with `URLSearchParams` (as above) so the values are encoded.

`?lang=` is the iframe's equivalent of `data-lang` — it lands on both
the frame's `<html lang>` and the widget inside it. There is no
`<html lang>` to inherit here (the frame *is* the document), so pass it
explicitly when the surrounding page isn't in English. The widget gets
the tag verbatim; the frame's `<html lang>` gets the *matched* locale
(`de-AT` → `de`, an unknown tag → `en`), so the document never claims a
language it isn't rendering:

```js
src.searchParams.set("lang", "de");
```

## 7. Authentication flow

Garrul supports five OAuth providers: **GitHub**, **Google**,
**Facebook**, **X** (provider slug `twitter`), and **Discord**. The
operator decides which are enabled by setting the matching client ID +
secret in `wrangler.toml` / secrets — a provider with no credentials
simply doesn't appear. Generic OIDC is v2 backlog.

What an end user sees when signing in from the embedded widget:

1. They click "Sign in with GitHub" (or any other enabled provider) in
   the comment form.
2. The widget opens a **popup** to
   `{{INSTANCE_URL}}/api/v1/auth/<provider>/start?return=<origin>`,
   which 302s to the provider's authorize page.
3. The user grants access on the provider's domain.
4. The provider redirects back to
   `{{INSTANCE_URL}}/api/v1/auth/<provider>/callback?code&state`. The
   Worker exchanges the code for an access token, fetches the user's
   profile (name, email, avatar URL, provider ID), upserts the user,
   issues a session cookie, and serves a tiny HTML page.
5. That page `postMessage`s `{type:"garrul:auth", ok:true}` back to
   `window.opener` (the embedding page), then closes itself. The widget
   refreshes its UI without a full page reload.

**Popup-blocked:** if Safari ITP or a popup blocker prevents the popup
from opening, the widget does not navigate the page. It shows "Your
browser blocked the sign-in window. Allow pop-ups for this site, then try
again." The provider buttons stay in place, so the reader allows pop-ups
and clicks again. The widget never falls back to a top-level navigation
to `/start`: that path never returned the reader to the embedding page
with the session in the embed's cookie partition. If the popup finishes
but the session handoff then fails, the widget shows "Sign-in did not
complete. Please try again."

**COOP on the host page:** if the embedding page sends
`Cross-Origin-Opener-Policy: same-origin`, the browser puts the
cross-origin popup in its own browsing context group, `window.opener` is
`null` there, and step 5 never happens. The popup still says "Signed
in" — it has no way to detect the severed opener — so the failure is
silent. The widget covers for it by watching its own handle on the popup
and re-checking `/api/v1/auth/me` once that window closes (COOP severs
the popup's `opener`, not the opener's `popup.closed`), but that only
works when the host and the Worker share a registered domain (same
cookie partition). Advise the
integrator to serve `same-origin-allow-popups` instead: it keeps the
opener for popups the page itself opens. Not needed if the host sends no
COOP header at all.

**Session cookie**: `__Host-garrul_sess`, 32 random bytes, `HttpOnly;
Secure; SameSite=None; Partitioned; Path=/`. KV-backed lookup, 30-day TTL
refreshed on use. No JWT. The `Partitioned` flag is required for
cross-site embeds to work in Chrome's 3PC phase-out and Safari ITP —
don't strip it. The `__Host-` prefix binds the cookie to the exact host
that set it, so a sibling subdomain can't plant a session id; it needs
`Secure` and `Path=/`, which is why a `wrangler dev` instance over plain
HTTP uses the unprefixed `garrul_sess` instead.

**Endpoints integrators may call client-side**: `GET /api/v1/auth/me`
returns the current session user (or `{user:null}`); `GET
/api/v1/bootstrap?slug=…` returns the same user under a `user` key
alongside the rest of the mount payload (see "The mount request" in
section 3); `POST /api/v1/auth/signout` revokes the KV session and
clears the cookie. All three go through the same session middleware as
the comment routes.

A banned or erased identity still gets a `user` from both read
endpoints — that field is identity, not authorization. What a banned
reader cannot do is write; the POST paths enforce that. The one
difference is `bootstrap`'s `subscription` section, which is omitted
for an identity that may not act, because `/api/v1/subscribe/mine`
answers those callers a 403 and there is no 403 to return inside a 200
envelope.

**Owner access (operators).** An install with no OAuth provider and no
`ADMIN_EMAILS` signs its operator in with `npm run owner-link`, which prints a
10-minute single-use link to `{{INSTANCE_URL}}/admin/owner`. Embedders do not
need it. See `docs/owner-access.md` in the repo.

## 8. Anonymous comments

Garrul lets visitors comment **without signing in**. From the embed
integrator's perspective there's nothing to configure — anonymous mode
is on by default. From the end-user perspective:

1. The user types their **display name** (required; trimmed; capped at
   the server's `MAX_NAME` length) and their comment body in the form.
   Invisible and bidi-control characters are stripped. A name that the
   operator reserved, or that a signed-in user has posted under in the last
   year (unless an anonymous author used it first), is refused with
   `400 err.name.reserved`; matching ignores case, spaces, `. _ -`,
   invisible marks and full-width/styled letters.
2. The widget renders a **Cloudflare Turnstile** challenge alongside
   the submit button. The user solves it (often invisibly).
3. The widget POSTs `{name, body_md, turnstile_token, ...}` to
   `/api/v1/comments`. The Worker verifies the Turnstile token, then
   creates a "ghost" user record keyed by the submitted name + hashed
   IP, and stores the comment under that ghost author.
4. If the operator has enabled any **optional anti-spam layers**
   (timing honeypot, link-count threshold, first-comment moderation,
   Akismet, Cloudflare Workers AI, or a bring-your-own decision model), a
   flagged comment is created with `status='pending'` instead of `approved`. A signed-in author
   still sees their own pending comment inline with a **"Pending
   approval"** badge (the list endpoint returns the viewer's own pending
   rows, scoped to their session); it stays hidden from everyone else
   until an admin approves it from `/admin/queue`. None of these layers
   are on by default; see `docs/ANTISPAM.md`.

Anonymous authors have **no email**, so they're never accidentally
notified on reply threads. They also have no provider avatar; instead
the widget renders a **deterministic identicon** as inline SVG, seeded
from the ghost user's ULID. Two anonymous authors with different IDs
always get visually distinct identicons (FNV-1a → HSL hue). No external
avatar service is contacted — no Gravatar, no DiceBear CDN, nothing.

**Operator gates that affect anonymous mode**: the operator must set
`TURNSTILE_SITE_KEY` + `TURNSTILE_SECRET`; without those the embed
will block anonymous posting. There's no "anonymous off" switch in
v1 — to require sign-in, the operator currently has to fork or wait
for that toggle in a later release.

**Signed-in posting normally skips the challenge**, since an OAuth
session already costs an attacker an account. Operators who want a
challenge on *every* comment set `TURNSTILE_ALWAYS = "true"` (or flip
"Challenge signed-in commenters too" on `/admin/settings`); the widget
then renders Turnstile for signed-in readers as well and the Worker
requires a token from them. It does nothing unless both Turnstile
credentials are configured — without the site key the widget could not
render a challenge to satisfy it, and without the secret the Worker
could not verify one.

## 9. Privacy & data

Garrul is **first-party data only** — everything the widget collects
lives in the operator's own Cloudflare D1 database. The Worker does
not call any analytics, advertising, or third-party tracking service.

What's stored when someone comments:

- The **display name** (anonymous) or **OAuth profile** (name, email,
  avatar URL, provider + provider user ID) for signed-in users.
- The **comment markdown + rendered HTML + renderer version**.
- A **timestamp**.
- A **hashed IP** — HMAC-SHA-256 of the `cf-connecting-ip` header,
  keyed with the operator's `IP_HASH_SECRET`. The raw IP is never
  logged or persisted; see `src/lib/ip-hash.ts` for the single entry
  point.
- The **`User-Agent` header** as sent, alongside the hashed IP, for spam
  and abuse investigation. Cleared by the same
  `IP_HASH_RETENTION_DAYS` sweep and by user erasure.
- For email-notification subscribers: the email address and an opaque
  unsubscribe token.

What's **not** stored: raw IPs, browser fingerprints, referrer chains,
tracking-pixel data, anything from the OAuth provider beyond name +
email + avatar + provider ID.

Cookies set by Garrul:

- `__Host-garrul_sess` — session lookup ID. `HttpOnly; Secure;
  SameSite=None; Partitioned; Path=/`. No tracking cookies are set.
- `__Host-garrul_oauth_b_<8 hex>` — per-flow OAuth binding cookie, set
  only while a sign-in popup is open and cleared by the callback.
  `HttpOnly; Secure; SameSite=Lax; Path=/`, 600-second Max-Age. It holds
  the signed flow state (provider, return origin, PKCE verifier), no
  identity. The `__Host-` prefix is what binds the flow to the browser
  that started it: the signature proves Garrul issued the state, not who
  holds it, so an unprefixed name let any sibling host under the
  operator's eTLD+1 plant its own state/cookie pair (RFC 6749 §10.12
  login CSRF). `ENV=dev` drops the prefix, because plain-HTTP
  `wrangler dev` cannot satisfy `Secure`.

For the operator-facing privacy posture (retention policy, deletion
flow, Cloudflare/Resend subprocessor disclosure, GDPR/COPPA notes),
point integrators at the operator's privacy page. A ready-to-edit
template lives at `docs/privacy-policy.template.md` in this repo —
the operator publishes a filled-in version on their own site and
links to it from the embed page's footer or `/privacy` route.

**Compliance paperwork**, for an operator who needs more than a policy
template, is in `docs/compliance/`: a personal-data inventory that maps
one-to-one onto a GDPR Art. 30 record, the data-subject rights mapped to
the mechanisms that serve them, the CCPA/CPRA category vocabulary, a
subprocessor register, and a runbook for answering an access or erasure
request. It describes what the software does; the operator is the
controller and owns the legal call. Garrul is not "GDPR compliant" —
compliance is a property of a deployment.

One thing that lands on the **host page**, not the widget: a
notice-at-collection. The widget renders no privacy notice of its own, so
an operator relying on CCPA § 1798.100(a) or GDPR Art. 13 needs a line
near the comment form linking to their policy. Worth mentioning when you
wire up an embed.

## 10. Troubleshooting

### Origin allowlist

The Worker rejects requests whose `Origin` header isn't in
`ALLOWED_ORIGINS` (set by the operator in `wrangler.toml`). Symptom:
the widget mounts but every API call returns 403. Fix: the operator
adds the embedder's exact origin (scheme + host + optional port) to
the list. Include both prod and any preview/staging origins separately.

### Safari ITP / popup blocked

The OAuth sign-in flow opens a popup; under Safari Intelligent Tracking
Prevention the popup may be blocked. The widget then shows "Your browser
blocked the sign-in window. Allow pop-ups for this site, then try again."
and stays on the page (see §7). The reader allows pop-ups for the site
and clicks the provider again. Expected behavior; the host page needs no
change.

### Signed in, but the widget doesn't notice until reload

Almost always `Cross-Origin-Opener-Policy: same-origin` on the host page
severing the popup's opener (see §7). Check it with
`curl -sI <host page> | grep -i cross-origin-opener` and switch the value
to `same-origin-allow-popups`. The other candidate is a host origin
missing from `ALLOWED_ORIGINS`, which leaves the Worker without a safe
`postMessage` target.

### Content Security Policy

If the host site sets a CSP, allow the Worker origin in:

- `script-src {{INSTANCE_HOST}}` — for the embed bundle.
- `connect-src {{INSTANCE_HOST}}` — for the comment + auth API calls.
- `frame-src {{INSTANCE_HOST}}` — required in **both** modes. The
  script-tag embed mounts a same-origin iframe at
  `{{INSTANCE_URL}}/embed/turnstile-frame` to host the Turnstile
  anti-spam challenge (this dodges a Shadow-DOM-incompatibility crash in
  Cloudflare's `api.js`); the iframe-embed variant frames `/embed/:slug`
  directly. Turnstile's own challenge frame nests inside our iframe and
  is governed by our iframe's CSP, so the host CSP does **not** need
  `frame-src https://challenges.cloudflare.com`.
- `img-src` and `style-src` are fine as-is; the widget uses its
  Shadow DOM stylesheet and renders avatars inline as SVG or via the
  OAuth provider's CDN (covered by `img-src https:` or similar). If the
  instance has image uploads on, a strict `img-src` must also list the
  image domain (`image_origin` in `/api/v1/config`). `embed-upload.js`
  loads from the same origin as `embed.js`; if `script-src` pins the
  exact `/embed.js` path, allow `/embed-upload.js` too.

The Worker enforces the mirror image of that last bullet: both `/embed/*`
pages send their own CSP `frame-ancestors` built from `ALLOWED_ORIGINS`,
so **a host site must be in `ALLOWED_ORIGINS` to frame them at all** —
in either mode, since the script-tag embed also mounts the Turnstile
frame. A missing entry shows up as a browser console refusal to frame,
not an HTTP error. (Under `ENV=dev` framing is unrestricted, matching the
CORS gate.)

### Comment counts on listing pages

The widget itself only renders the current page's thread. For an index
or archive page, the simplest route (since v2.53) is `count.js`: put
`data-garrul-count="<slug>"` on each badge and load
`<script src="{{INSTANCE_URL}}/count.js" async></script>` once. It replaces
each badge's text with the localized, pluralized label (`data-lang` on the
script tag picks the locale, as on the widget). See `docs/embedding.md`.
For custom rendering,
hit
`GET {{INSTANCE_URL}}/api/v1/counts?slugs=slug-a,slug-b,slug-c` and
replace your link badges client-side. Response is
`{ "counts": { "slug-a": 12 } }` — slugs with zero comments are omitted,
so default a missing key to 0. WordPress's native `comments_number()`
will NOT include Garrul comments.

Since v1.10.0 you can also request page-engagement totals with
`&include=votes,reactions` (comma-separated). The default shape is
unchanged (backward compatible); each extra is added only when requested
**and** the matching page flag is enabled, gaining
`votes: { slug: { score_up, score_down } }` and
`reactions: { slug: { kind: count } }` — e.g. render "12 💬 · 30 🔥".
The `kind` keys are the vocabulary listed under *Voting and reactions*
above; note that `like` became `fire` in v2.10.0, so a listing page
reading `reactions[slug].like` needs updating.

`&include=labels` (since v2.53) adds `labels: { slug: "5 comments" }` for
**every** requested slug, zero included, already pluralized in the
negotiated locale (`ui.comment_count`). Negotiation is the widget's:
`&lang=` (explicit), then the operator's `default_locale`, then `&hl=` (the
host page's `<html lang>`, reviewed locales only). Russian gets
"1 комментарий / 2 комментария / 5 комментариев" without the host page
knowing the rules. The locale is part of the edge-cache key.

### `*.workers.dev`

Cloudflare gives every Worker a `*.workers.dev` URL. Don't use it in a
production embed: it lacks cookie partitioning guarantees aligned with
a real domain, and Cloudflare considers it a development surface. Map
a custom subdomain (e.g. `comments.yourdomain.com`) and use that for
both `data-api` and the `<script src>`.

### Common mistakes

- Don't re-render the `#garrul` container after the script has mounted.
  The widget owns it via a Shadow DOM; re-rendering breaks the mount.
- Don't proxy `embed.js` through your own server. Serve directly from
  the Worker origin so the script's `currentScript.src` correctly
  infers the API base when `data-api` is absent.
- Don't strip `data-*` attributes in build-step HTML minifiers. The
  widget reads `data-slug`, `data-api`, `data-title`, `data-url`,
  `data-published`, `data-theme`, and `data-lang` off the host element
  at runtime.
- Don't expect `data-published` to fix an existing thread's auto-close
  anchor. It is recorded once, by whichever request first created the
  post row. Set it before the first engagement on a page, or repair
  `posts.published_at` from `/admin/posts` (admin-only).
- Don't set `data-api` to a value without `https://`. The widget passes
  it through `new URL(...)` and uses the origin verbatim for CORS-cred
  requests; mixed-content or scheme-relative values will fail.
- Don't assume comment drafts survive a `data-api` change. Draft
  autosave keys are `garrul:draft:<api origin>:<slug>[:<parent>]`, or `...:<slug>:edit:<comment id>` for an edit box (since
  v2.27.0), so a draft belongs to one Worker origin. Pre-v2.27.0 drafts
  (`garrul:draft:<slug>`) are adopted once on the next mount.
  Drafts are flushed on every teardown (re-render) and on `pagehide`. A
  successful post removes only its own draft, never another tab's. When
  `localStorage` is blocked or full, drafts fall back to memory and live
  only for the page lifetime.
  Anonymous commenter details follow the same rule: after an accepted
  post the widget saves `{name, email}` under `garrul:author:<api origin>`
  and prefills the name field (and the hidden notify email field, box left
  unticked) on later mounts. The email is saved only when notify was ticked.
  A prefilled top-level form shows a "Not you?" button (`.gr-forget`) that
  deletes the entry and empties both fields.
- Don't render two `#garrul` elements on one page; only the first is
  picked up. Multi-thread is not a supported mode in v1.
- Don't try to style internals via host CSS. Shadow DOM blocks it on
  purpose; use the documented CSS variables.

## 11. Pointers

- **Full README**: `README.md` in the repo (overview, quick-start,
  operator install).
- **Demo site**: the maintainer's canonical instance lives at
  `comments.garrul.com` (linked from `garrul.com`); the widget is
  embedded on `sumguy.com` as the first dogfood deployment.
- **Support**: file issues at
  <https://github.com/KingPin/Garrul/issues>. Operator-side problems
  (deploy, secrets, OAuth setup) belong in `AGENTS-OPERATE.md` and
  `docs/troubleshooting.md`.
- `docs/THEMING.md` — full CSS variable reference + stability policy.
- `docs/compliance/` — personal-data inventory, GDPR and CCPA/CPRA
  guides, subprocessor register, DSAR runbook. Operator-facing; see §9.
- `examples/` — runnable per-framework starter projects
  (`astro/`, `hugo/`, `jekyll/`, `wordpress/`, `plain-html/`, `iframe/`).
- `AGENTS-OPERATE.md` — operator-side guide. Read this too if you are
  both embedding AND running the Worker.
