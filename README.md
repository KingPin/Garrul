# Garrul

[![CI](https://github.com/KingPin/Garrul/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/KingPin/Garrul/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/KingPin/Garrul)](https://github.com/KingPin/Garrul/releases/latest)
[![Sponsor](https://img.shields.io/badge/Sponsor-%E2%9D%A4-db61a2?logo=github)](https://github.com/sponsors/KingPin)
[![Ko-fi](https://img.shields.io/badge/Ko--fi-Buy_me_a_coffee-FF5E5B?logo=ko-fi&logoColor=white)](https://ko-fi.com/kingpinx)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

Most comment options force a bad trade-off: ad- and tracker-heavy SaaS
(Disqus), GitHub-account-only widgets that lock out non-developer readers
(Giscus), or engines that need a VPS, container, and database server to
patch and monitor (Remark42, Isso). **Garrul** is self-hosted comments
for static sites and blogs running as a single Cloudflare Worker (D1 + KV +
Turnstile) — no server to maintain, no per-comment billing, and your
comment database stays in your Cloudflare account. Two Turnstile
credentials get you started; every other integration is optional. Fits
Cloudflare's free tier for most blogs: one Worker request per widget
mount (`/api/v1/bootstrap`) with `embed.js` served free via Workers
Static Assets — roughly 100k pageviews/day before composer interactions,
D1, and KV limits.

**[Try the live demo →](https://garrul.com/#comments)** · **[Install guide →](INSTALL.md)** · **[All docs →](docs/README.md)**

- **Drop-in widget, <30 KB gzipped**: Shadow-DOM isolated so host CSS
  never collides, light/dark/custom themes
  ([visual theme builder](https://garrul.com/theme)), 14 languages
  including RTL Arabic ([`docs/i18n.md`](docs/i18n.md)), lazy syntax
  highlighting for fenced code blocks (zero extra bytes unless a comment
  contains code), iframe fallback, and a reactions-only mode
  (`data-mode="reactions"`).
- **Threaded comments & flexible sign-in**: Markdown, emoji reactions,
  votes, edit/delete window, pinned comments, staff badges, and OAuth
  (GitHub, Google, Facebook, X, Discord) plus Turnstile-gated anonymous
  posting.
- **Layered anti-spam**: Turnstile, edge rate limiting, a strict markdown
  sanitizer, and a hidden-field honeypot reject bots up front; tunable
  heuristics (fill time, link count, first-comment hold, muted words) and
  optional Akismet / Workers AI classifiers route flagged comments to your
  moderation queue — never silently dropped
  ([`docs/ANTISPAM.md`](docs/ANTISPAM.md)).
- **Built-in moderation & notifications**: Web admin UI (queue, moderator
  edit/redaction, post slug rename/thread merge, dry-run spam tester),
  email reply and moderator digests (Resend, Brevo or Cloudflare,
  [`docs/notifications.md`](docs/notifications.md)), outbound webhooks
  (generic, Slack, Discord, Telegram), and interactive Telegram &
  Discord moderation bots ([`docs/discord.md`](docs/discord.md)).
- **Migrate in, export out**: Idempotent importers for Disqus, Remark42,
  Comentario/Commento, isso, and Cusdis
  ([`docs/importing.md`](docs/importing.md)), optional R2 image uploads
  ([`docs/images.md`](docs/images.md)), Atom/JSON feeds, and full
  JSON/CSV site export.
- **Low-friction ops**: `npm run setup` provisions resources, secrets,
  and hostname with two Turnstile credentials (everything else
  optional); `npm run upgrade` keeps releases current with `--dry-run`
  planning and Cloudflare point-in-time D1 backups.

<details>
<summary>More features</summary>

- **Sorting, counts & permalinks** — newest/oldest/top sort switcher,
  per-comment permalinks, and embeddable comment counts (`count.js`).
- **Customizable reactions** — pick which of 12 reaction emoji appear on
  comments and the page bar, in any order.
- **Email digest ergonomics** — double opt-in subscriptions, debounced
  reply digests, and one-click Gmail unsubscribe.
- **Site-wide recent comments** — `GET /feed` (Atom or JSON Feed) for
  build-time recent-comment lists.
- **Saved replies** — canned moderator responses usable from the web
  queue and the Telegram/Discord bots.
- **Thread auto-close** — anchor age-based auto-close to `data-published`
  (`AUTO_CLOSE_DAYS`), or close individual threads manually.
- **Passwordless owner access** — `npm run owner-link` grants a
  single-use `/admin` login with no OAuth provider configured
  ([`docs/owner-access.md`](docs/owner-access.md)).
- **AI-ready integration guide** — your instance serves
  [`AGENTS.md`](AGENTS.md) live at `/AGENTS.md` with your host pre-filled.

</details>

## Screenshots

What your readers see:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/widget-dark.png">
  <img alt="Garrul comment widget on a host page, showing the page reaction bar, the markdown composer, and a threaded discussion" src="docs/screenshots/widget-light.png">
</picture>

The admin dashboard, with counts at a glance, your embed snippet ready to
copy, and 30-day comment volume:

![Admin dashboard showing comment and user counts, the embed snippet, and a comments-per-day chart](docs/screenshots/admin-dashboard.png)

The moderation queue, where comments are approved, marked spam or deleted
inline:

![Moderation queue listing pending comments, each with its author, the post it is on and action buttons](docs/screenshots/admin-queue-pending.png)

More, including dark mode, mobile, and the rest of the admin UI:
[`docs/screenshots.md`](docs/screenshots.md).

## Architecture

One Worker serves the widget, the API and the admin UI; a cron pass on the
same Worker sends notifications:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/architecture-dark.webp">
  <img alt="Garrul architecture: the reader's page loads the widget, which calls the Garrul Worker; the Worker uses D1, KV and the edge cache, verifies Turnstile, exchanges OAuth codes and optionally classifies spam; a cron handler reads the D1 notification queue and sends email via Resend or Brevo and handles webhook retries" src="docs/screenshots/architecture-light.webp">
</picture>

The Worker, cron handler, D1, KV and edge cache run in your Cloudflare
account; everything else is an outside service. Component-by-component notes:
[`docs/architecture.md`](docs/architecture.md).

## Install

Deploying takes a few minutes on `*.workers.dev` to evaluate, or 20–30
minutes for a full custom-domain and OAuth setup, and then
`npm run upgrade` per release: one command with a `--dry-run` that prints
its plan before touching anything. That is the whole maintenance story;
there is no OS to patch and no service to restart.

The step-by-step guide covers prerequisites, OAuth setup, Turnstile,
custom domain, remote migrations, deploy and smoke test:
[`INSTALL.md`](INSTALL.md). Upgrades are in
[`INSTALL.md#updating`](INSTALL.md#updating).

**Want to try it first? No Cloudflare account needed.**
`.dev.vars.example` ships working dev defaults, including Cloudflare's
"always passes" Turnstile test keys, so this runs with zero edits and
zero credentials:

```bash
git clone https://github.com/KingPin/Garrul.git
cd Garrul
npm install
cp wrangler.example.toml wrangler.toml
cp .dev.vars.example .dev.vars
npm run migrate           # local Miniflare DB
npm run dev               # http://localhost:8787
```

## Embedding

Drop the widget into any page:

```html
<div
  id="garrul"
  data-slug="my-post-slug"
  data-api="https://comments.example.com"
  data-title="My post title"
  data-url="https://example.com/my-post/"
  data-published="2026-09-11T12:00:00Z"
></div>
<script src="https://comments.example.com/embed.js" defer></script>
```

Add your site's origin to `ALLOWED_ORIGINS` in `wrangler.toml` first, or
the widget's API calls will return `403`.

Copy-paste recipes for Astro, Hugo, Jekyll, WordPress, plain HTML and the
iframe variant, plus what each attribute does:
[`examples/README.md`](examples/README.md).

Host Content-Security-Policy, the iframe fallback, `data-lang`,
lazy-loading to cut the mount requests bouncers cost you, and pointing
an AI assistant at your instance:
[`docs/embedding.md`](docs/embedding.md).

## Running it

- **Theming**: restyle the Shadow-DOM widget by overriding CSS custom
  properties on the host element; those names are part of the public,
  semver-protected API ([`docs/THEMING.md`](docs/THEMING.md)).
- **Admin UI**: `/admin` — sign in via OAuth with an email in
  `ADMIN_EMAILS`, or run `npm run owner-link` for a single-use
  passwordless owner login with no OAuth provider needed
  ([`docs/owner-access.md`](docs/owner-access.md)).
- **Logs**: `wrangler tail`. Every request emits a JSON line with a
  request id. No PII (names, emails, comment bodies) is logged.
- **Metrics** (optional; uncomment the `ANALYTICS` block in `wrangler.toml`): Workers Analytics Engine writes `comment.posted`,
  `oauth.complete`, `ratelimit.hit` and friends; read them in the
  Cloudflare dashboard under your Worker.
- **Backups**: `npm run db:export` writes a `.sql` dump for your local archive.
  Cloudflare keeps point-in-time backups of D1 as well.
  `/admin/operator` → **Export site data** downloads a portable JSON backup
  or a comments CSV.
- **Image backups**: the dump has no image files; back up the R2 bucket too
  ([`docs/images.md`](docs/images.md)).
- **Re-render**: bumped the markdown sanitizer? `npm run rerender`
  rewrites stored comment HTML in place.
- **Security contact**: set `SECURITY_CONTACT` (or Admin → Settings) to
  publish `/.well-known/security.txt`
  ([RFC 9116](https://www.rfc-editor.org/rfc/rfc9116)); until then it
  returns 404.

Day-to-day operation in full: [`AGENTS-OPERATE.md`](AGENTS-OPERATE.md).

## Anti-spam

Always-on protections reject bad traffic up front: sliding-window rate
limits on the edge Cache API (`429`), a strict markdown sanitizer (no raw
HTML, no images except uploads from your own bucket, every link
`nofollow ugc noopener`), a hidden-field honeypot (`400`), and Turnstile
on anonymous posts (plus signed-in posts when `TURNSTILE_ALWAYS` is set),
rejecting missing or invalid tokens. On top of those sit four optional,
runtime-tunable heuristics in **Settings → Moderation** (minimum fill
time, link count, first-comment hold, and a muted-words list) and an
optional classifier (Akismet, Workers AI, or your own decision model),
which can be paused or resumed without a redeploy. **Heuristic and
classifier flags are never silently dropped** — they route to
`/admin/queue?status=pending` for review. Details, env vars, and
Turnstile mount timing: [`docs/ANTISPAM.md`](docs/ANTISPAM.md).

## Access control

`ALLOWED_ORIGINS` (comma-separated, no wildcards, set in `wrangler.toml`)
gates `/api/*` reads and writes; requests without a matching `Origin`
header return `403 err.origin.forbidden`. This is a browser CORS/CSRF
gate, not authentication — non-browser clients can forge an `Origin`
header. Uptime probes, OAuth callbacks, Atom/JSON feeds, permalinks, and
`embed.js` remain reachable without one. Matching rules, exemptions, and
build-time fetch alternatives:
[`AGENTS-OPERATE.md`](AGENTS-OPERATE.md#6-allowed_origins-deep-dive).

## Privacy

Garrul stores:

- Comment bodies + author names
- Email addresses (OAuth users, and subscribers who opted in to digests)
- HMAC-SHA-256 hashed IP addresses (never the raw IP)
- Raw user-agent strings (pruned on `IP_HASH_RETENTION_DAYS` when configured)
- Provider IDs and avatar URLs for OAuth users
- Uploaded images, if you enable them: files in your R2 bucket plus an `uploads` ledger row per image

No reader-tracking analytics, no tracking pixels, no advertising, no
Gravatar (optional first-party operational metrics via Workers Analytics
Engine are off by default). One strictly-necessary cookie. Optional
integrations (email digests, webhooks, Telegram/Discord bots, external
spam classifiers) send only the relevant payload to providers you enable —
see [`docs/compliance/subprocessors.md`](docs/compliance/subprocessors.md).
Data-subject requests are served by a per-user JSON export and an admin
erase panel, both on `/admin/users/<id>`.

Running an instance that European or Californian readers comment on makes
**you** the controller of that data, not this project.
[`docs/privacy-policy.template.md`](docs/privacy-policy.template.md) and
[`docs/tos.template.md`](docs/tos.template.md) are yours to fill in and
link from your footer, and
[`docs/compliance/`](docs/compliance/) has the paperwork that follows: a
personal-data inventory, the data-subject rights mapped to the mechanisms
that serve them, CCPA/CPRA categories, a subprocessor register, and a DSAR
runbook. Not legal advice, and it does not claim Garrul "is GDPR
compliant": compliance is a property of a deployment.

## Troubleshooting

[`docs/troubleshooting.md`](docs/troubleshooting.md) is symptom-by-symptom
across setup, embedding, OAuth, cookies and sessions, notification email,
and performance. The two that bite most often: Safari readers can't sign
in unless you serve over HTTPS, because cookies are
`SameSite=None; Secure; Partitioned`; and `*.workers.dev` shouldn't be
used in production, so map a custom subdomain.

## Contributing

Bug reports and PRs welcome. See
[`CONTRIBUTING.md`](CONTRIBUTING.md). Project conventions and code
layout are documented in [`CLAUDE.md`](CLAUDE.md).

If Garrul is useful to you, a star on GitHub helps other people find it.

## License

Apache 2.0. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).
