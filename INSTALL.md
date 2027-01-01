# Installing Garrul

End-to-end guide to deploying Garrul to production on Cloudflare
Workers. If you just want to poke at it locally, see the
[local development](#local-development) section at the bottom.

Estimated time: **a few minutes** to get a live instance on
`*.workers.dev`, or **20–30 minutes** for the full production setup —
most of that spent waiting on DNS and clicking through OAuth consent
screens.

You don't have to decide up front. `*.workers.dev` is a real
deployment on the same free tier, not a sandbox, and moving to a
custom domain later is one config block and a redeploy — no data
migration. Every step below works on both paths; only
[step 5](#5-configure-wranglertoml) differs.

> **Using an AI assistant for install?** `AGENTS-OPERATE.md` at the
> repo root is purpose-built for AI coding assistants helping you
> stand up a Garrul Worker — point your AI at it.

## Prerequisites

- A **Cloudflare account** (free plan is fine for small operators).
- **Node.js ≥ 24**, `npm` and `git`. The repo's `.nvmrc` pins the Node version.
- **Optional: a domain on Cloudflare DNS.** Only the custom-domain
  route needs it, and only because `custom_domain = true` requires the
  zone to be on Cloudflare. Skip it and you deploy to `*.workers.dev`
  instead — see [step 5](#5-configure-wranglertoml) for what that
  costs you.
- A few external credentials, gathered as you go:
  - OAuth apps for whichever sign-in providers you want (all
    optional): GitHub, Google, Facebook, X, Discord
  - Cloudflare Turnstile site + secret keys (required for anonymous
    commenting)
  - Resend or Brevo API key, or Cloudflare Email Sending (optional, for
    notifications by email)

## 1. Authenticate `wrangler`

Log in once per machine. This works before you clone the repo:
`npx` fetches wrangler on demand, and `npm install` in step 4 installs
the pinned copy.

```bash
npx wrangler login
```

A browser tab opens; approve the OAuth scope. If your Cloudflare login
can use several accounts, setup asks which one to use.

**On a server with no browser** (an SSH session, say), `wrangler login`
cannot finish. Create an API token at
<https://dash.cloudflare.com/profile/api-tokens> that can edit Workers,
KV and D1, and export it before running setup:

```bash
export CLOUDFLARE_API_TOKEN=...
```

## 2. Register OAuth apps (optional, after install)

Skip this step if you only want anonymous commenting. You can add any
provider later (see "Add keys later" in step 5).

Decide your worker's public URL first — typically
`https://comments.<yourdomain>`. On `*.workers.dev` you only learn the
URL at the first deploy, so register the apps after step 7 instead and
set the secrets then (`wrangler secret put NAME`). The callback URL
pattern is:

```
<OAUTH_CALLBACK_BASE>/api/v1/auth/<provider>/callback
```

So for `comments.example.com`:

- GitHub callback: `https://comments.example.com/api/v1/auth/github/callback`
- Google callback: `https://comments.example.com/api/v1/auth/google/callback`

**GitHub.** Create an OAuth app at
<https://github.com/settings/developers> → New OAuth App. Use the
callback URL above. Save the Client ID and generate a Client
Secret — you'll set both in step 4.

GitHub apps allow exactly one callback URL. If you need staging +
production, register two apps.

**Google.** Create OAuth credentials at
<https://console.cloud.google.com/apis/credentials> → Create
Credentials → OAuth client ID → Web application. Add the callback
URL under "Authorized redirect URIs."

Until you publish the app for verification, only test users on the
consent screen can sign in. For public deployments, complete
Google's OAuth verification (7–10 business days).

## 3. Create a Turnstile widget

Required for anonymous commenting. Signed-in users skip Turnstile — set
`TURNSTILE_ALWAYS = "true"` (or **Settings → Moderation → "Challenge
signed-in commenters too"**) if you want them challenged as well.

1. Open <https://dash.cloudflare.com/?to=/:account/turnstile>.
2. Add a site. Hostname is your **blog**'s domain (the page that
   embeds the widget), not the worker.
3. Copy the **Site Key** and **Secret Key**. Setup asks for them in
   step 4, after it prints the hostname to enter here, so you can also
   run setup first and create the widget when it asks.

## 4. Clone, install, run setup

```bash
git clone https://github.com/KingPin/Garrul.git
cd Garrul
git checkout "$(git describe --tags --abbrev=0)"   # latest release, not main
npm install
npm run setup
```

The `git checkout` line puts you on the latest tagged release.
`main` can carry changes that have not shipped yet, and a release is
what `npm run upgrade` expects to start from. Git warns about a
"detached HEAD"; that is expected, and `npm run upgrade` leaves you in
the same state.

`npm run setup` takes a fresh clone to a live Worker. It asks for two
things: the site that embeds the widget, and (once the Worker has a
hostname) your Turnstile keys. Everything else is automatic. Re-running
it is safe: it keeps the secrets, vars and resources already in place. In
order, it:

1. copies `wrangler.example.toml` to `wrangler.toml` (an existing
   `wrangler.toml` is kept), and asks which Cloudflare account to use if
   your login can reach several,
2. creates the D1 database (`garrul-db`) and three KV namespaces and
   writes their IDs into `wrangler.toml`. A resource of that name that
   already exists is reused,
3. generates `JWT_SECRET` and `IP_HASH_SECRET` and streams them
   straight into Cloudflare. The values are never written to disk, and
   a secret that is already set is never replaced,
4. finds your `*.workers.dev` subdomain, or registers the one you name
   if the account has none, and sets `PUBLIC_BASE_URL` and
   `OAUTH_CALLBACK_BASE` from it (pass `--domain comments.example.com`
   to use a custom domain instead),
5. asks for `ALLOWED_ORIGINS`, the site that embeds the widget,
6. prints the hostname to give Turnstile, then takes the two keys,
7. applies migrations to the production D1, deploys, and checks
   `/api/v1/health`,
8. prints the embed snippet and a single-use owner sign-in link.

### Optional integrations

Sign-in providers (GitHub, Google, Facebook, X, Discord), email,
Telegram and spam services are not part of the first run. Commenting
works without them. Add them when you want them:

```bash
npm run setup -- --secrets    # bulk file or one prompt per key
npm run setup -- --vars       # admin emails, URLs and the other [vars]
```

or run `wrangler secret put NAME` for a single value. A new secret takes
effect as soon as it is stored; no redeploy is needed. A new OAuth
provider appears in the widget once both its client ID and client secret
are set.

### Image uploads (optional)

Signed-in commenters can attach images, stored in an R2 bucket you own. It
needs the `IMAGES` R2 binding, a custom domain on the bucket, the
`IMAGE_PUBLIC_URL` var set to that domain, and the **Image uploads**
setting turned on. The steps are in [`docs/images.md`](docs/images.md).
Pick the domain once. After you enable uploads, `npm run rerender` stops before it writes unless
`IMAGE_PUBLIC_URL` is exported in the shell, or you pass
`--image-origin <url>` or `--no-images`. `npm run upgrade` takes neither flag. It runs
the rerender only when the release marks the renderer `eagerRerender` or you pass
`--rerender`; if that step fails, it warns and carries on. Export `IMAGE_PUBLIC_URL`
before `npm run upgrade` to avoid the warning, or run the rerender yourself
afterwards.

### Bulk or one at a time

`npm run setup -- --secrets` offers both. Nothing is lost by picking
either; you can re-run it, or set any secret later with
`wrangler secret put NAME`.

**Bulk** (fewer keystrokes — one file, one upload):

```bash
install -m 600 secrets.example.env secrets.env   # then edit it
npx wrangler secret bulk secrets.env
rm secrets.env
```

`secrets.example.env` lists every secret Garrul reads, grouped by
feature, with a one-line note on where each value comes from.

> **Leave the lines you aren't using commented out.** Wrangler treats
> an empty value as a real, empty secret — an uncommented
> `RESEND_API_KEY=` overwrites your live key with nothing rather than
> skipping it. An unedited file is rejected outright, which is
> deliberate.

`secrets.env` holds plaintext credentials. It is gitignored; delete it
once the upload succeeds.

**One at a time**: `npm run setup -- --secrets` asks about each secret in turn and runs
`wrangler secret put` for the ones you say yes to. Skip anything you
don't have yet. For Turnstile and each OAuth provider it names the
two values in order (for Turnstile, Site Key then Secret Key) before
each paste, because wrangler's own prompt does not.

Have these handy either way:

| Secret                | Where it comes from                                |
| --------------------- | -------------------------------------------------- |
| `TURNSTILE_SITE_KEY`  | From step 3                                        |
| `TURNSTILE_SECRET`    | From step 3                                        |
| `GH_CLIENT_ID`        | From step 2 (GitHub)                               |
| `GH_CLIENT_SECRET`    | From step 2 (GitHub)                               |
| `GOOGLE_CLIENT_ID`    | From step 2 (Google)                               |
| `GOOGLE_CLIENT_SECRET`| From step 2 (Google)                               |
| `RESEND_API_KEY`      | <https://resend.com/api-keys> (only for email notifications) |
| `BREVO_API_KEY`       | app.brevo.com → SMTP & API → API keys (instead of Resend) |
| `WEBHOOK_URL`         | Optional — fire-and-forget POST on comment events  |

Those are the common ones; `secrets.example.env` has the full set,
including the Facebook / X / Discord providers, Telegram, Akismet and
the Cloudflare usage dashboard.

The Discord operator bot turns on when both `DISCORD_BOT_TOKEN` (secret) and
`DISCORD_PUBLIC_KEY` (plain var) are set. Setup is in
[`docs/discord.md`](docs/discord.md).

Tip for generating a secret by hand:
`openssl rand -base64 32 | npx wrangler secret put NAME` — that keeps
the value off disk and out of your shell history.

## 5. Configure `wrangler.toml`

Setup fills `PUBLIC_BASE_URL`, `OAUTH_CALLBACK_BASE` and
`ALLOWED_ORIGINS` for you. To change them later, or to set the optional
ones, run `npm run setup -- --vars` or edit `[vars]` in `wrangler.toml`:

```toml
[vars]
ALLOWED_ORIGINS = "https://yourblog.example.com"   # comma-separated
ADMIN_EMAILS    = "you@example.com"                # comma-separated
PUBLIC_BASE_URL     = "https://comments.example.com"
OAUTH_CALLBACK_BASE = "https://comments.example.com"
EMAIL_PROVIDER = "resend"                          # remove if you don't want email
EMAIL_FROM     = "Garrul <comments@example.com>"   # ships empty (email off); must be a sender verified in your provider
```

`wrangler.example.toml` also carries an `[assets]` block:

```toml
[assets]
directory = "./public"
```

It goes after the top-level keys (`name`, `main`, `routes`, …) and before
`[vars]`, as in `wrangler.example.toml`. It serves `/embed.js` from Workers
Static Assets, so the script tag on your pages is not a billed Worker
request. `npm run deploy` runs `predeploy`, which fills `public/`; nothing
else to do. An existing `wrangler.toml` from before v2.38 does not have the
block — `npm run upgrade` prints it — and keeps working without it at one
Worker request per browser-cache miss of the script.

Then pick where the Worker answers requests. Both options are real
deployments on the same free tier; the only difference is sign-in.

**Trying it out — `*.workers.dev`.** Leave the `routes` block
commented out and deploy. Cloudflare hands you a
`garrul.<your-subdomain>.workers.dev` URL, which `wrangler deploy`
prints in step 7. Setup looks up your workers.dev subdomain (and registers one if the
account has none) and fills `PUBLIC_BASE_URL` and `OAUTH_CALLBACK_BASE`
before the deploy. `ALLOWED_ORIGINS` is still the site that
embeds the widget.

**Running it for real — a custom subdomain.** Uncomment the `routes`
block and point it at your subdomain:

```toml
routes = [
  { pattern = "comments.example.com", custom_domain = true }
]
```

`custom_domain = true` requires the apex zone (`example.com`) to be
on Cloudflare DNS. Wrangler creates the proxied subdomain record
for you on first deploy.

**Why production wants the subdomain.** The embed's session cookie is
set from wherever the Worker lives, so on `*.workers.dev` it is a
third-party cookie for every host page — and Safari and Brave block
those, so sign-in silently fails for those readers. Anonymous
commenting, moderation and the admin UI are unaffected.

Switching from the first to the second is this config block plus a
redeploy. The D1 database, KV namespaces and every comment in them
stay exactly where they are.

## 6. Apply migrations to the production D1

Setup runs this for you. To run it by hand:

```bash
npm run migrate -- --remote
```

Without `-- --remote`, migrations run against the local Miniflare
DB only — your deployed worker would 500 on the first request.

## 7. Deploy

Setup runs this for you. To run it by hand:

```bash
npm run deploy
```

Wrangler uploads the worker, builds the embed bundle, and (if a
custom domain is configured) provisions the DNS record. The first
deploy can take ~30 seconds while the certificate is issued.

Wrangler prints the live URL when it finishes. By hand, put the URL
into `PUBLIC_BASE_URL` and `OAUTH_CALLBACK_BASE` before deploying.
(`ALLOWED_ORIGINS` is unaffected: it lists the sites that embed the
widget, not the Worker itself.)

## 8. Verify

Below, `comments.example.com` stands for your Worker's URL — your
`*.workers.dev` address if you haven't set up a custom domain. Setup
runs this health check for you. To repeat it:

```bash
curl -fsS https://comments.example.com/api/v1/health
# → {"status":"ok","service":"garrul",...}
```

Tail logs while you exercise it:

```bash
npm run tail
```

Open the owner sign-in link setup printed to reach
`https://comments.example.com/admin`. It is single use and expires in
10 minutes; `npm run owner-link` issues a new one (see
[docs/owner-access.md](docs/owner-access.md)). Admins can also sign in
with OAuth using an address listed in `ADMIN_EMAILS`.

Drop the widget into a page on your blog:

```html
<div id="garrul" data-slug="hello-world" data-api="https://comments.example.com"></div>
<script src="https://comments.example.com/embed.js" defer></script>
```

Post a comment as a signed-in user and as a guest (the guest path
exercises Turnstile + rate-limit + sanitizer).

## Cron / reply notification emails

`wrangler.example.toml` ships with a cron trigger that runs every
15 minutes and delivers reply notifications to readers who subscribed
to a thread. It fires automatically on deploy. The cron is what
*debounces* the sends — a burst of replies coalesces into one email per
subscriber instead of N — not what schedules them; the send is caused by
the comment. If `EMAIL_PROVIDER` or its API key (or binding) is unset, the job
no-ops cleanly. Remove the `[triggers]` block if you don't want the cron
registered at all.

Full picture — reader flow, the other notification channels, and what to
check when mail doesn't arrive: [`docs/notifications.md`](docs/notifications.md).

## Configuration reference

Non-secret values live in `wrangler.toml` under `[vars]`. Secrets go
through `wrangler secret put NAME`, or `wrangler secret bulk` for a
whole file at once. Never check secrets into the repo.

The table below is the shortlist most instances need. The **complete**
reference — every setting, whether it's a var or a secret, and where it
goes — is section 5 of `AGENTS-OPERATE.md`, generated from
`scripts/config-registry.ts` so it cannot drift from the code.

| Variable                       | Required             | Notes |
| ------------------------------ | -------------------- | ----- |
| `ALLOWED_ORIGINS`              | yes                  | Comma-separated origins allowed to embed and POST, each as `https://host`. No path, no trailing slash; matched by exact string. |
| `ADMIN_EMAILS`                 | no (ships empty)     | Comma-separated; matching OAuth signups auto-admin. |
| `PUBLIC_BASE_URL`              | yes                  | Public URL of this worker; used in permalinks and notification emails. |
| `OAUTH_CALLBACK_BASE`          | if OAuth enabled     | Same value as `PUBLIC_BASE_URL` in most setups. |
| `IP_HASH_SECRET`               | yes                  | HMAC-SHA-256 pepper. Never store raw IPs. |
| `TURNSTILE_SITE_KEY` / `_SECRET` | for anon commenting | From the Turnstile dashboard. |
| `TURNSTILE_ALWAYS`             | optional             | `true` challenges signed-in commenters too, not just anonymous ones. Default off; needs the keys above. Overridable at runtime from Admin → Settings. |
| `GH_CLIENT_ID` / `_SECRET`     | for GitHub sign-in   | From your GitHub OAuth app. |
| `GOOGLE_CLIENT_ID` / `_SECRET` | for Google sign-in   | From your Google OAuth client. |
| `FACEBOOK_CLIENT_ID` / `_SECRET` | for Facebook sign-in | From your Facebook app (developers.facebook.com). |
| `TWITTER_CLIENT_ID` / `_SECRET` | for X sign-in        | X OAuth 2.0 credentials; provider slug is `twitter`. X returns no email. |
| `DISCORD_CLIENT_ID` / `_SECRET` | for Discord sign-in  | From discord.com/developers → OAuth2. |
| `EMAIL_PROVIDER`               | for reply notifications | `resend`, `brevo` or `cloudflare`. |
| `RESEND_API_KEY`               | with `resend`        | Sender domain must be verified in Resend. |
| `BREVO_API_KEY`                | with `brevo`         | Sender domain verified in Brevo; turn off Brevo's Authorised IPs. |
| `[[send_email]]` binding `EMAIL` | with `cloudflare`   | No key. Email Sending must be on for the sender domain. Reaching readers needs Workers Paid; see [`docs/notifications.md`](docs/notifications.md#cloudflare-email-sending). |
| `EMAIL_FROM`                   | for reply notifications | e.g. `Garrul <comments@example.com>`. |
| `WEBHOOK_URL`                  | optional             | Fire-and-forget POST on comment events. |
| `EDIT_WINDOW_MINUTES`          | optional             | Default 15; `0` disables editing. Overridable at runtime from Admin → Settings. |
| `DEFAULT_SORT`                 | optional             | Order a thread opens in: `new` (default), `old`, or `top`. Readers can still switch; `top` falls back to `new` while voting is off. Overridable at runtime from Admin → Settings. |
| `SECURITY_CONTACT`             | optional             | Vulnerability-disclosure contact (email or `https://`/`mailto:` URI). When set, published at `/.well-known/security.txt` (RFC 9116); unset, that route is a 404. Overridable at runtime from Admin → Settings. |
| `JWT_SECRET`                   | required             | HMAC key for the signed OAuth state cookie. Sign-in fails without it. Generated by `setup.sh`. |

See `wrangler.example.toml` for the `[vars]` template with inline
comments, and `secrets.example.env` for the secrets.

## Updating

The one-liner:

```bash
npm run upgrade
```

That command pulls the latest tag, compares your live Worker against
the target version's `release-manifest.json`, prints a plan, asks you
to confirm, then applies it: create any missing KV/D1 bindings,
prompt for new secrets, run forward-only migrations, deploy.

Before the plan it prints the release notes for every release since the
version you run, not just the target: the newest three in full, older
ones as one line each, and a GitHub compare link for the whole span.

Useful flags:

| Flag                    | Effect                                                        |
| ----------------------- | ------------------------------------------------------------- |
| `--dry-run`             | Print the plan only. No git, wrangler, or deploy side effects. |
| `--version vX.Y.Z`      | Target a specific tag instead of "latest release."            |
| `--from vX.Y.Z`         | The version the Worker runs, when this checkout is already newer (after a `git pull`). |
| `--yes`                 | Non-interactive (CI). Refuses if any secret is missing — they need a value you must type. |
| `--allow-dirty`         | Proceed even if `git status` is non-empty.                    |
| `--skip-migrations`     | Skip `npm run migrate -- --remote`.                           |
| `--skip-deploy`         | Stop after migrations. Useful when staging a deploy by hand.  |
| `--rerender`            | Run `npm run rerender -- --remote` after deploy (if the renderer version bumped). |

The release lookups use the GitHub API, which allows 60 unauthenticated
requests per hour per IP. If it fails with a rate-limit 403, either wait
for the reset time it prints or export a token for the run — both
`GITHUB_TOKEN` and `GH_TOKEN` are honored, and neither is required:

```bash
GH_TOKEN=$(gh auth token) npm run upgrade
```

The admin UI (`/admin`) shows a dismissible banner when a newer
release is available; the check is cached in KV for 1h and only fires
on admin requests.

**If you prefer to step through manually:**

```bash
git fetch --tags
git checkout vX.Y.Z
npm ci
npm run migrate -- --remote   # only if new migrations landed
npm run deploy -- --tag vX.Y.Z
npm run rerender -- --remote  # only if the renderer version bumped
```

**Failure modes worth knowing:**

- Migration applied, deploy failed → migrations are forward-only and
  already committed; the previous Worker keeps serving traffic. Fix
  the deploy issue and re-run `npm run deploy -- --tag vX.Y.Z`, or
  `wrangler rollback` to the prior deployment. Do **not** hand-revert
  the schema — Garrul migrations are additive.
- Missing secret with `--yes` → the orchestrator refuses, because a
  non-interactive value would have to be inlined (and that leaks via
  shell history / CI logs). Run interactively or set the secret first
  with `wrangler secret put NAME`.

## Troubleshooting

See [`docs/troubleshooting.md`](docs/troubleshooting.md) for the
common failure modes: OAuth redirect mismatch, CORS errors,
Safari ITP + sign-in, Resend domain verification, etc.

## Local development

For a no-Cloudflare local loop after the initial install:

```bash
cp .dev.vars.example .dev.vars   # local-only secrets; gitignored
npm run migrate                  # local Miniflare DB
npm run dev                      # http://localhost:8787
```

`.dev.vars` holds local-only secrets. For OAuth or cross-origin
embed testing locally, see the troubleshooting doc's "Cookies and
sessions" section.
