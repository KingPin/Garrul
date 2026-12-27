export const ADMIN_CSP = [
	"default-src 'self'",
	// `@alpinejs/csp` evaluates directives without runtime code generation, and
	// both JS and CSS are self-hosted at content-hashed `/admin/assets/` paths.
	// static.cloudflareinsights.com is allowed because Cloudflare zones with
	// Web Analytics enabled auto-inject the RUM beacon into HTML responses.
	"script-src 'self' https://static.cloudflareinsights.com",
	"style-src 'self'",
	"img-src 'self' https:",
	"connect-src 'self' https://cloudflareinsights.com",
	"object-src 'none'",
	"base-uri 'none'",
	"form-action 'self'",
	"frame-ancestors 'none'",
].join("; ");

export const ADMIN_CSS = `
/* ── Design tokens ──────────────────────────────────────────────────────
   Light is the default (:root). Dark is opt-in via [data-theme="dark"] on
   <html>. When the operator has made no explicit choice, the OS preference
   wins via the prefers-color-scheme block below (scoped to :not([data-theme])
   so an explicit data-theme="light" always beats a dark OS). */
:root {
  color-scheme: light;
  --bg: #f6f8fa; --surface: #ffffff; --surface-2: #f0f3f6;
  --border: #e2e7ec; --border-strong: #cdd5dd;
  --text: #1b2733; --muted: #5c6b7a;
  --accent: #2563eb; --accent-fg: #ffffff; --accent-weak: #e8f0fe;
  --ok: #15803d; --ok-weak: #e7f6ec;
  --warn: #b45309; --warn-weak: #fdf2e3;
  --bad: #dc2626; --bad-weak: #fdeaea;
  --shadow: 0 1px 2px rgba(16,24,40,.06), 0 1px 3px rgba(16,24,40,.10);
  --shadow-lg: 0 8px 28px rgba(16,24,40,.16);
  --radius: 10px; --radius-sm: 7px;
  --topbar-h: 48px;
}
[data-theme="dark"] {
  color-scheme: dark;
  --bg: #0b0d10; --surface: #131820; --surface-2: #0f141b;
  --border: #1e2530; --border-strong: #2a3340;
  --text: #e7eaf0; --muted: #8a93a6;
  --accent: #6aa9ff; --accent-fg: #0b0d10; --accent-weak: #16243a;
  --ok: #4ad295; --ok-weak: #11251c;
  --warn: #f7b955; --warn-weak: #2a2113;
  --bad: #ef6a6a; --bad-weak: #2a1717;
  --shadow: 0 1px 2px rgba(0,0,0,.4);
  --shadow-lg: 0 8px 28px rgba(0,0,0,.55);
  --radius: 10px; --radius-sm: 7px;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme]) {
    color-scheme: dark;
    --bg: #0b0d10; --surface: #131820; --surface-2: #0f141b;
    --border: #1e2530; --border-strong: #2a3340;
    --text: #e7eaf0; --muted: #8a93a6;
    --accent: #6aa9ff; --accent-fg: #0b0d10; --accent-weak: #16243a;
    --ok: #4ad295; --ok-weak: #11251c;
    --warn: #f7b955; --warn-weak: #2a2113;
    --bad: #ef6a6a; --bad-weak: #2a1717;
    --shadow: 0 1px 2px rgba(0,0,0,.4);
    --shadow-lg: 0 8px 28px rgba(0,0,0,.55);
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text);
       font: 14px/1.5 system-ui, -apple-system, Segoe UI, sans-serif; }
a { color: var(--accent); text-decoration: none; }
/* Form controls don't inherit the page font or theme by default. :where()
   keeps this at zero specificity so any component rule below still wins. */
button, input, select, textarea { font-family: inherit; }
:where(select, textarea, input:not([type=checkbox], [type=radio], [type=file])) {
  background: var(--surface); color: var(--text);
  border: 1px solid var(--border-strong); border-radius: var(--radius-sm); }
a:hover { text-decoration: underline; }
/* Consistent keyboard focus ring across all interactive chrome. The switch
   input manages its own ring (it's visually hidden), so exclude it here. */
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px;
                 border-radius: var(--radius-sm); }
.switch input:focus-visible { outline: none; }
/* ── App shell: fixed sidebar + scrolling content ───────────────────────── */
.app-shell { display: flex; min-height: 100vh; }
.sidebar { position: sticky; top: 0; align-self: flex-start; flex: 0 0 240px;
           width: 240px; height: 100vh; background: var(--surface);
           border-right: 1px solid var(--border); display: flex;
           flex-direction: column; overflow-y: auto; z-index: 50; }
.brand { display: flex; align-items: center; gap: 0.5rem; padding: 1rem 1.1rem;
         font-size: 1.1rem; font-weight: 700; color: var(--text);
         text-decoration: none; }
.brand:hover { text-decoration: none; }
.brand .icon { color: var(--accent); }
.sidebar-nav { flex: 1; padding: 0.25rem 0.6rem; }
.nav-section { margin-bottom: 1rem; }
.nav-heading { margin: 0.5rem 0.6rem 0.35rem; font-size: 0.68rem; font-weight: 600;
               text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
.nav-link { display: flex; align-items: center; gap: 0.6rem; padding: 0.45rem 0.6rem;
            border-radius: var(--radius-sm); color: var(--text); font-size: 0.9rem;
            text-decoration: none; }
.nav-link .icon { color: var(--muted); transition: color 0.12s; }
.nav-link:hover { background: var(--surface-2); text-decoration: none; }
.nav-link.active { background: var(--accent-weak); color: var(--accent); font-weight: 600; }
.nav-link.active .icon { color: var(--accent); }
.sidebar-footer { display: flex; flex-direction: column; gap: 0.45rem;
                  padding: 0.75rem 1rem; border-top: 1px solid var(--border); }
.sidebar-footer .me { color: var(--muted); font-size: 0.85rem; min-width: 0;
                      display: flex; align-items: center; gap: 0.4rem; }
.sidebar-footer .me-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.footer-actions { display: flex; gap: 0.3rem; align-items: center; }
.icon-btn { display: inline-flex; align-items: center; justify-content: center;
            min-width: 30px; height: 30px; padding: 0 0.4rem; background: transparent;
            border: 1px solid transparent; border-radius: var(--radius-sm); color: var(--muted); }
.icon-btn:hover { background: var(--surface-2); color: var(--text); border-color: transparent; }
.content { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.topbar { display: flex; align-items: center; gap: 0.6rem; padding: 0 1.25rem;
          height: var(--topbar-h);
          border-bottom: 1px solid var(--border); background: var(--surface);
          position: sticky; top: 0; z-index: 40; }
.topbar h1 { font-size: 1.05rem; margin: 0; font-weight: 600; }
.hamburger { display: none; }
.scrim { display: none; }
main { width: 100%; margin: 1.5rem auto; padding: 0 1.25rem; }
.card { background: var(--surface); border: 1px solid var(--border);
        border-radius: var(--radius); padding: 1rem 1.25rem; margin-bottom: 1rem;
        box-shadow: var(--shadow); }
.card h2, .card h3 { margin-top: 0; }
.card-head { display: flex; align-items: center; justify-content: space-between;
             gap: 1rem; margin-bottom: 0.5rem; }
.card-head h2, .card-head h3 { margin: 0; }
.embed-snippet { background: var(--surface-2); border: 1px solid var(--border);
                 border-radius: var(--radius-sm); padding: 0.75rem 0.9rem; margin: 0;
                 overflow-x: auto; font-size: 0.82rem; line-height: 1.5; }
.embed-snippet code { background: transparent; padding: 0; }
.stat-grid { display: grid; gap: 0.75rem; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); }
.stat { background: var(--surface); border: 1px solid var(--border);
        border-radius: var(--radius); padding: 0.85rem 1.1rem; box-shadow: var(--shadow); }
a.stat { display: block; text-decoration: none; color: inherit;
         transition: border-color 0.12s, transform 0.12s; }
a.stat:hover { border-color: var(--border-strong); text-decoration: none; transform: translateY(-1px); }
.stat .v { font-size: 2rem; font-weight: 700; line-height: 1.1;
           font-variant-numeric: tabular-nums; color: var(--text); }
.stat .l { color: var(--muted); font-size: 0.8rem; margin-top: 0.15rem; }
/* Status variants: tinted wash + colored value. */
.stat.ok { background: var(--ok-weak); border-color: transparent; }
.stat.ok .v { color: var(--ok); }
.stat.warn { background: var(--warn-weak); border-color: transparent; }
.stat.warn .v { color: var(--warn); }
.stat.bad { background: var(--bad-weak); border-color: transparent; }
.stat.bad .v { color: var(--bad); }
.stat.accent { background: var(--accent-weak); border-color: transparent; }
.stat.accent .v { color: var(--accent); }
.table-wrap { overflow-x: auto; -webkit-overflow-scrolling: touch; }
.table-wrap th { position: static; }
table { width: 100%; border-collapse: collapse; }
th, td { padding: 0.55rem 0.5rem; border-bottom: 1px solid var(--border);
         text-align: left; vertical-align: top; }
th { color: var(--muted); font-weight: 600; font-size: 0.72rem; text-transform: uppercase;
     letter-spacing: 0.04em; position: sticky; top: var(--topbar-h);
     background: var(--surface); z-index: 1; }
tbody tr:nth-child(even) { background: var(--surface-2); }
tbody tr:hover { background: var(--accent-weak); }
.row-body { color: var(--text); width: 45%; min-width: 340px; overflow-wrap: anywhere; }
.row-body .md { font-size: 0.9rem; }
/* A fenced code block does not wrap, so one comment containing a <pre> would
   widen the whole queue table past the viewport and the auto-layout would
   collapse the meta column to one character per line. overflow-x alone does not
   help — the table sizes columns from intrinsic content, which ignores both the
   scroll container and a percentage max-width — so take the block's inline size
   out of that calculation and let it scroll in place instead. */
.md pre { contain: inline-size; overflow-x: auto; }
.md img { display: block; max-width: 100%; max-height: 480px; height: auto; }
.pill { display: inline-block; padding: 0.12rem 0.5rem; border-radius: 999px;
        font-size: 0.7rem; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em;
        border: 1px solid transparent; background: var(--surface-2); color: var(--muted); }
.pill.approved { color: var(--ok); background: var(--ok-weak); }
.pill.pending { color: var(--warn); background: var(--warn-weak); }
.pill.spam, .pill.deleted, .pill.banned { color: var(--bad); background: var(--bad-weak); }
.pill.admin { color: var(--accent); background: var(--accent-weak); }
.pill.mod { color: var(--warn); background: var(--warn-weak); }
.pill.mod-edited { color: var(--warn); background: var(--warn-weak); }
button, .btn { display: inline-flex; align-items: center; gap: 0.4rem;
               background: var(--surface); color: var(--text); border: 1px solid var(--border);
               padding: 0.35rem 0.7rem; border-radius: var(--radius-sm); cursor: pointer;
               font-size: 0.85rem; font-weight: 500; transition: background 0.12s, border-color 0.12s; }
button:hover, .btn:hover { border-color: var(--border-strong); background: var(--surface-2); }
/* Primary: filled accent. */
button.btn-primary, .btn-primary { background: var(--accent); color: var(--accent-fg);
                                   border-color: var(--accent); }
button.btn-primary:hover, .btn-primary:hover { filter: brightness(1.05);
                                               border-color: var(--accent); background: var(--accent); }
/* Secondary alias keeps existing class="secondary" markup working. */
button.btn-secondary, .btn-secondary, button.secondary, .secondary {
  background: var(--surface-2); color: var(--text); border-color: var(--border); }
/* Positive action: approve, restore. */
button.good { color: var(--ok); background: var(--ok-weak); border-color: transparent; }
button.good:hover { background: var(--ok-weak); border-color: var(--ok); }
/* Danger; .bad is the historical alias used in <td class="actions"> rows. */
button.btn-danger, .btn-danger, button.bad, .btn.bad { color: var(--bad); }
button.btn-danger:hover, .btn-danger:hover, button.bad:hover, .btn.bad:hover {
  border-color: var(--bad); background: var(--bad-weak); }
button:disabled, .btn:disabled { opacity: 0.5; cursor: not-allowed; }
.actions { display: flex; gap: 0.4rem; flex-wrap: wrap; max-width: 168px; }
.actions button { padding: 0.28rem 0.55rem; font-size: 0.8rem; }
/* A flex <td> drops out of table layout and its bottom border stops lining up
   with the rest of the row, so table cells space their buttons with margins. */
td.actions { display: table-cell; }
td.actions > button, td.actions > .btn { margin: 0 0.25rem 0.3rem 0; }
.author-cell { display: flex; gap: 0.5rem; align-items: center; color: inherit;
               text-decoration: none; max-width: 180px; }
.author-cell:hover .author-name { text-decoration: underline; }
.author-avatar { display: inline-block; width: 28px; height: 28px;
                 border-radius: 50%; overflow: hidden; flex: 0 0 auto;
                 background: var(--surface-2); }
.author-avatar img, .author-avatar svg { width: 100%; height: 100%;
                                          display: block; border-radius: 50%; }
.author-meta { display: flex; flex-direction: column; min-width: 0;
               line-height: 1.15; }
.author-name { font-size: 0.85rem; overflow: hidden; text-overflow: ellipsis;
               white-space: nowrap; }
.author-sub { font-size: 0.7rem; }
.filter-bar { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; margin-bottom: 1rem; }
.filter-bar input[type=text], .filter-bar input[type=date], .filter-bar select {
                                background: var(--surface); border: 1px solid var(--border);
                                color: var(--text); padding: 0.4rem 0.6rem;
                                border-radius: var(--radius-sm); }
.filter-bar input[type=text]:focus, .filter-bar input[type=date]:focus,
.filter-bar select:focus {
                                outline: 2px solid var(--accent); outline-offset: 1px;
                                border-color: var(--accent); }
.filter-bar input[type=text] { min-width: 200px; }
.filter-bar.queue-filter input[type=text] { min-width: 140px; }
.muted { color: var(--muted); }
.pager { display: flex; justify-content: space-between; margin-top: 1rem; }
.score { font-weight: 600; }
.score-pos { color: var(--ok); }
.score-neg { color: var(--bad); }
/* ── Moderation queue: one grid row per comment ─────────────────────────── */
.queue-filters { align-items: flex-end; }
.filter-more { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 0.5rem; }
.queue-filters label { display: grid; gap: 0.2rem; font-size: 0.75rem; color: var(--muted); }
.queue-filters input, .queue-filters select, .queue-filters button { height: 34px; }
.queue-filters input, .queue-filters select { font-size: 0.85rem; }
.queue-filters input[type=text] { min-width: 0; width: 100%; }
.queue-filters .filter-search { flex: 1 1 200px; }
.queue-filters .filter-toggle { display: none; }
.filter-more > a, .filter-more > span { align-self: center; padding-top: 1rem; }
.card.queue-card { padding: 0; }
.queue-card .pager { margin: 0; padding: 0.75rem 1rem; }
/* Select-all, then either the key hints or the bulk actions. Sticks under the
   topbar so the bulk actions stay reachable from anywhere in the list. */
.queue-bar { position: sticky; top: var(--topbar-h); z-index: 5;
             display: flex; align-items: center; justify-content: space-between;
             gap: 0.75rem; min-height: 49px; padding: 0.5rem 1rem;
             background: var(--surface); border-bottom: 1px solid var(--border);
             border-radius: var(--radius) var(--radius) 0 0; }
.queue-bar label { display: flex; align-items: center; gap: 0.75rem; white-space: nowrap; }
.shortcut-strip { display: flex; flex-wrap: wrap; justify-content: flex-end;
                  gap: 0.25rem 0.75rem; font-size: 0.8rem; margin: 0; }
.bulk-actions { display: flex; gap: 0.4rem; }
.queue-list { list-style: none; margin: 0; padding: 0; }
.queue-row { display: grid; grid-template-columns: auto minmax(0, 1fr) auto;
             gap: 0.75rem; padding: 0.75rem 1rem;
             border-bottom: 1px solid var(--border);
             /* Keeps a row clear of the topbar and the queue bar when j/k scrolls
                to it. On every row, because the scroll runs before Alpine has
                put .row-cursor on the new one. */
             scroll-margin: calc(var(--topbar-h) + 60px) 0 1rem; }
.queue-row:hover { background: var(--surface-2); }
/* The keyboard cursor. An outline and no background tint, because the tint is
   already what hover means. */
.row-cursor { outline: 2px solid var(--accent); outline-offset: -2px; }
.queue-check { padding-top: 0.35rem; }
.queue-head { display: flex; flex-wrap: wrap; align-items: center; gap: 0.3rem 0.5rem; }
.queue-author { display: inline-flex; align-items: center; gap: 0.5rem; min-width: 0;
                color: inherit; font-weight: 600; overflow-wrap: anywhere; }
.queue-when { font-size: 0.8rem; }
.queue-body { margin: 0.3rem 0 0.35rem; max-width: 80ch; font-size: 0.9rem;
              overflow-wrap: anywhere; }
.queue-body > :first-child { margin-top: 0; }
.queue-body > :last-child { margin-bottom: 0; }
/* The queue is itself a list, so a browser would draw these as nested bullets. */
.queue-body > ul { list-style-type: disc; }
.queue-body pre { margin: 0.4rem 0; padding: 0.5rem 0.7rem; background: var(--surface-2);
                  border: 1px solid var(--border); border-radius: var(--radius-sm); }
.queue-body pre code { padding: 0; background: none; }
.queue-foot { display: flex; align-items: baseline; gap: 0.25rem 1rem; font-size: 0.8rem; }
.queue-facts .score { margin-right: 0.35rem; }
.queue-foot a, .queue-foot .copy-id { color: inherit; text-decoration: underline;
                                      text-underline-offset: 2px; }
.queue-foot a:hover, .queue-foot .copy-id:hover { color: var(--text); }
.queue-post { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.queue-facts { display: flex; flex: none; align-items: baseline; gap: 0.6rem;
               font-variant-numeric: tabular-nums; }
.copy-id { padding: 0; background: none; border: 0; font-size: inherit; font-weight: inherit; }
.copy-id:hover { background: none; }
.queue-actions { display: flex; align-items: flex-start; gap: 0.35rem; }
.queue-actions button { font-size: 0.82rem; }
.queue-empty { padding: 1rem; }
/* Moderator notes. Bodies are plain text, so pre-wrap is what makes a note
   someone typed with line breaks read back the way they typed it — nothing
   else in this admin renders unparsed operator input. */
.note-list { list-style: none; margin: 0; padding: 0;
             display: flex; flex-direction: column; gap: 0.5rem; }
.note { border-left: 3px solid var(--border); padding: 0.25rem 0 0.25rem 0.6rem; }
.note-meta { font-size: 0.8rem; display: flex; align-items: center;
             gap: 0.4rem; flex-wrap: wrap; }
.note-body { white-space: pre-wrap; overflow-wrap: anywhere; }
.note-del { font-size: 0.75rem; padding: 0.05rem 0.35rem; }
/* Queue note badge. Neutral on purpose — it says "read before you act",
   not "this is bad", which is what the report and spam pills already say. */
.note-badge { background: var(--surface-2); color: var(--text);
              border: 1px solid var(--border-strong); }
[x-cloak] { display: none !important; }
.reply-modal { border: 0; padding: 0; background: transparent;
               max-width: min(560px, 92vw); width: min(560px, 92vw);
               max-height: 85vh; margin: 6vh auto auto; overflow: visible; }
.reply-modal::backdrop { background: rgba(0,0,0,0.55); }
.reply-modal-inner { background: var(--surface); border: 1px solid var(--border);
                     border-radius: var(--radius); padding: 1.25rem; width: 100%;
                     max-height: 85vh; overflow: auto; box-shadow: var(--shadow-lg); }
.confirm-modal { border: 0; padding: 0; background: transparent;
                 max-width: min(440px, 92vw); width: min(440px, 92vw);
                 margin: 18vh auto auto; overflow: visible; }
.confirm-modal::backdrop { background: rgba(0,0,0,0.55); }
.confirm-modal-inner { background: var(--surface); border: 1px solid var(--border);
                       border-radius: var(--radius); padding: 1.25rem; width: 100%;
                       box-shadow: var(--shadow-lg); }
.confirm-actions { display: flex; justify-content: flex-end; gap: 0.5rem; margin-top: 1rem; }
.reply-list { list-style: none; padding: 0; margin: 0 0 0.75rem; max-height: 30vh;
              overflow: auto; border: 1px solid var(--border); border-radius: 6px; }
.reply-list li { border-bottom: 1px solid var(--border); }
.reply-list li:last-child { border-bottom: none; }
.reply-pick { display: flex; justify-content: space-between; gap: 0.75rem;
              width: 100%; padding: 0.5rem 0.75rem; background: transparent;
              border: none; color: var(--text); text-align: left; cursor: pointer; }
.reply-pick:hover { background: var(--surface-2); }
.reply-pick.active { background: var(--accent); color: var(--accent-fg); }
.reply-pick.active .muted { color: var(--accent-fg); opacity: 0.85; }
/* Preview renders the same allowlisted HTML a posted comment would store, so it
   is boxed to read as output rather than as more of the form. */
.reply-preview { border: 1px solid var(--border); border-radius: 6px;
                 padding: 0.5rem 0.75rem; background: var(--surface-2); }
.reply-preview > div > :first-child { margin-top: 0; }
.reply-preview > div > :last-child { margin-bottom: 0; }
.comment-card { border: 1px solid var(--border); border-radius: 6px;
                padding: 0.75rem; margin: 0.5rem 0; }
.comment-card-head { display: flex; justify-content: space-between;
                     align-items: center; gap: 1rem; margin-bottom: 0.25rem; }
.comment-card .md { margin-top: 0.5rem; font-size: 0.9rem; }
.user-head { display: flex; gap: 1rem; align-items: center; }
.user-meta { flex: 1; min-width: 0; }
.user-stats { display: flex; gap: 2rem; margin-top: 1rem;
              padding-top: 1rem; border-top: 1px solid var(--border); }
code { background: var(--surface-2); padding: 0.1rem 0.3rem; border-radius: 3px;
       font-family: ui-monospace, monospace; font-size: 0.85em; }
.toast-tray { position: fixed; right: 1rem; bottom: 1rem; display: flex;
              flex-direction: column; gap: 0.5rem; z-index: 1000;
              pointer-events: none; }
.toast { background: var(--surface); border: 1px solid var(--border);
         border-left: 3px solid var(--ok); border-radius: var(--radius-sm);
         padding: 0.6rem 0.9rem; box-shadow: var(--shadow-lg);
         max-width: 340px; font-size: 0.85rem;
         display: flex; align-items: center; gap: 0.6rem; justify-content: space-between; }
.toast-has-undo { pointer-events: auto; }
.toast-undo { padding: 0.15rem 0.5rem; font-size: 0.78rem; font-weight: 600;
              color: var(--accent); background: var(--accent-weak); border-color: transparent; }
.toast-undo:hover { border-color: var(--accent); }
.tab-count { display: inline-block; margin-left: 0.3rem; padding: 0 0.38rem;
             border-radius: 999px; font-size: 0.68rem; font-weight: 600;
             font-variant-numeric: tabular-nums; background: var(--warn-weak); color: var(--warn);
             vertical-align: 1px; }
.nav-badge { margin-left: auto; padding: 0 0.4rem; border-radius: 999px;
             font-size: 0.7rem; font-weight: 600; font-variant-numeric: tabular-nums;
             background: var(--warn-weak); color: var(--warn); }
.bulk-reason { padding: 0.25rem 0.5rem; font-size: 0.8rem; max-width: 190px; }
.verdict-pill { margin-left: 0.25rem; }
.toast.bad { border-left-color: var(--bad); }
.help-popover { position: fixed; bottom: 1rem; left: 1rem;
                background: var(--surface); border: 1px solid var(--border);
                border-radius: var(--radius); padding: 1rem 1.25rem; min-width: 220px;
                z-index: 900; box-shadow: var(--shadow-lg); }
.help-popover dl { display: grid; grid-template-columns: auto 1fr;
                   gap: 0.4rem 0.8rem; margin: 0; }
.help-popover dt { font-weight: 500; }
.help-popover dd { margin: 0; color: var(--muted); }
kbd { background: var(--surface-2); border: 1px solid var(--border);
      border-radius: 4px; padding: 0.05rem 0.4rem;
      font-family: ui-monospace, monospace; font-size: 0.8em; }
.dash-cols { display: grid; gap: 1rem; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); }
.dash-list { list-style: none; margin: 0; padding: 0; }
.dash-list li { padding: 0.25rem 0; border-bottom: 1px dashed var(--border); }
.dash-list li:last-child { border-bottom: 0; }
.banner { display: flex; gap: 1rem; align-items: center; justify-content: space-between;
          padding: 0.6rem 1rem; border-bottom: 1px solid var(--border); font-size: 0.9rem; }
.banner.update { background: var(--warn-weak); color: var(--warn); border-bottom-color: var(--border-strong); }
.banner.update a { color: var(--warn); text-decoration: underline; }
.banner.update code { background: rgba(0,0,0,0.08); color: inherit; }
.banner.update button { background: transparent; color: inherit; border-color: var(--border-strong); }
.banner.update button:hover { border-color: var(--warn); }
.banner.session-expired { position: sticky; top: 0; z-index: 1200;
                          background: var(--bad-weak); color: var(--bad);
                          border-bottom-color: var(--bad); }
.banner.session-expired a { color: var(--bad); text-decoration: underline; font-weight: 600; }
.banner.session-expired button { background: transparent; color: inherit; border-color: var(--border-strong); }
.banner.session-expired button:hover { border-color: var(--bad); }
.link-list { list-style: none; padding: 0; margin: 0.5rem 0; display: grid;
             gap: 0.25rem; }
.link-list li { padding: 0.15rem 0; }
.release-card { border: 1px solid var(--border); border-radius: 6px;
                padding: 0.75rem 1rem; margin: 0.75rem 0; }
.release-card:last-child { margin-bottom: 0; }
.release-head { margin: 0 0 0.25rem; font-size: 1rem;
                display: flex; gap: 0.5rem; align-items: baseline;
                flex-wrap: wrap; }
.release-head a { font-family: ui-monospace, monospace; }
.release-name { color: var(--muted); font-weight: 400; font-size: 0.9rem; }
.release-body { font-size: 0.9rem; }
.release-body p:first-child { margin-top: 0; }
.release-body p:last-child { margin-bottom: 0; }
/* ── Shared controls (icons, switches, steppers, tabs, charts) ──────────── */
.icon { display: inline-block; vertical-align: -0.18em; flex: 0 0 auto; }
.field-row, .switch-row { display: flex; gap: 0.75rem; align-items: flex-start;
                          padding: 0.6rem 0; border-bottom: 1px solid var(--border); }
.field-row:last-child, .switch-row:last-child { border-bottom: 0; }
/* Same row rhythm as .field-row, but label above and control below, for
   controls too wide to sit in the narrow column (see renderTextarea). */
.field-stack { display: flex; flex-direction: column; gap: 0.4rem;
               padding: 0.6rem 0; border-bottom: 1px solid var(--border); }
.field-stack:last-child { border-bottom: 0; }
.kind-chips { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 0.25rem; }
.kind-chip { display: flex; align-items: center; gap: 0.5rem; }
.kind-chip label { display: flex; align-items: center; gap: 0.4rem; flex: 1; }
.kind-chip button { padding: 0.1rem 0.5rem; }
.switch-row { cursor: pointer; }
.field-text { display: flex; flex-direction: column; gap: 0.1rem; min-width: 0; }
.field-text .muted { font-size: 0.8rem; }
.switch { position: relative; display: inline-flex; flex: 0 0 auto; margin-top: 0.1rem; }
.switch input { position: absolute; inset: 0; width: 100%; height: 100%;
                margin: 0; opacity: 0; cursor: pointer; }
.switch-track { width: 38px; height: 22px; border-radius: 999px;
                background: var(--border-strong); transition: background 0.15s;
                display: inline-block; position: relative; }
.switch-thumb { position: absolute; top: 2px; left: 2px; width: 18px; height: 18px;
                border-radius: 50%; background: #fff; transition: transform 0.15s;
                box-shadow: 0 1px 2px rgba(0,0,0,0.35); }
.switch input:checked + .switch-track { background: var(--accent); }
.switch input:checked + .switch-track .switch-thumb { transform: translateX(16px); }
.switch input:focus-visible + .switch-track { outline: 2px solid var(--accent); outline-offset: 2px; }
.stepper { display: inline-flex; align-items: stretch; flex: 0 0 auto;
           border: 1px solid var(--border); border-radius: var(--radius-sm);
           overflow: hidden; background: var(--surface-2); }
.stepper-btn { background: transparent; border: 0; border-radius: 0;
               padding: 0 0.6rem; font-size: 1rem; line-height: 1; color: var(--muted); }
.stepper-btn:hover { background: var(--accent-weak); color: var(--text); border-color: transparent; }
.stepper input[type=number] { width: 3.5rem; border: 0; border-left: 1px solid var(--border);
                              border-right: 1px solid var(--border); background: var(--surface);
                              color: var(--text); text-align: center; padding: 0.35rem 0.25rem;
                              font-variant-numeric: tabular-nums; }
.tabs { display: flex; gap: 0.25rem; border-bottom: 1px solid var(--border);
        margin-bottom: 1rem; flex-wrap: wrap; }
.tab { background: transparent; border: 0; border-bottom: 2px solid transparent;
       border-radius: 0; padding: 0.5rem 0.75rem; color: var(--muted);
       font-size: 0.9rem; cursor: pointer; }
nav.tabs { flex-wrap: nowrap; overflow-x: auto; }
a.tab { white-space: nowrap; text-transform: capitalize; }
a.tab:hover { text-decoration: none; }
a.tab:focus-visible { outline-offset: -2px; }
.tab:hover { color: var(--text); border-color: transparent; }
.tab.active { color: var(--accent); border-bottom-color: var(--accent); }
.chart { display: block; width: 100%; }
.chart-wrap { display: flex; gap: 0.4rem; align-items: flex-start; }
.chart-y { position: relative; flex: 0 0 2.2rem; }
.chart-y span { position: absolute; right: 0; transform: translateY(-50%);
                font-size: 0.7rem; line-height: 1; color: var(--muted); }
.chart-plot { flex: 1 1 auto; min-width: 0; }
.chart-x { display: flex; justify-content: space-between; margin-top: 0.3rem;
           font-size: 0.7rem; color: var(--muted); }
.settings-actions { display: flex; gap: 0.5rem; align-items: center; flex-wrap: wrap; margin-top: 1rem; }
.override-pill { margin-left: 0.35rem; font-size: 0.62rem; color: var(--accent); background: var(--accent-weak); vertical-align: middle; }
.danger-card { border-color: var(--bad); margin-top: 1rem; }
/* Usage page bars (Cloudflare dashboard); the queue drops its audit note when narrow. */
.usage-row { margin: 0.75rem 0; }
.usage-row:first-of-type { margin-top: 0.25rem; }
.usage-label { display: flex; justify-content: space-between; align-items: baseline;
               gap: 0.5rem; margin-bottom: 0.3rem; font-size: 0.9rem; }
.usage-label .muted { font-variant-numeric: tabular-nums; }
@media (max-width: 1100px) { .audit-strip { display: none; } }

/* Below 880px the sidebar becomes an off-canvas drawer toggled by the
   hamburger; a scrim covers the content behind it. navOpen drives both. */
@media (max-width: 880px) {
  .sidebar { position: fixed; top: 0; left: 0; height: 100vh;
             transform: translateX(-100%); visibility: hidden;
             transition: transform 0.2s ease, visibility 0.2s; }
  /* visibility, not just the transform: it takes the closed drawer's links out
     of the tab order. The shadow goes with it, or it shows on the left edge. */
  .sidebar.open { transform: translateX(0); visibility: visible;
                  box-shadow: var(--shadow-lg); }
  .scrim { display: block; position: fixed; inset: 0; z-index: 45;
           background: rgba(0,0,0,0.45); }
  .hamburger { display: inline-flex; }
  .shortcut-strip { display: none; }
}

/* ── CSP-safe utility & component classes (replaces inline styles) ────── */
.skip-link { position: fixed; top: -100px; left: 0.75rem; z-index: 200;
             background: var(--accent); color: var(--accent-fg);
             padding: 0.5rem 0.9rem; border-radius: var(--radius-sm);
             font-weight: 600; }
.skip-link:focus { top: 0.75rem; }
.standalone-page { max-width: 480px; margin: 4rem auto; padding: 0 1rem; line-height: 1.55; }
.standalone-page h1 { margin-top: 0; font-size: 1.35rem; }
.standalone-card { max-width: 440px; margin: 4rem auto; padding: 0 1rem; }
.standalone-card .card { padding: 1.5rem; }
.standalone-card h1 { margin-top: 0; font-size: 1.35rem; }
.standalone-card button { font: inherit; font-weight: 600; padding: 0.6rem 1.2rem;
                          cursor: pointer; background: var(--accent); color: var(--accent-fg);
                          border: 0; border-radius: var(--radius-sm); }
.standalone-card button:hover { filter: brightness(1.06); }
.standalone-card button:disabled { opacity: 0.6; cursor: not-allowed; }
.mt-0 { margin-top: 0; }
.mt-1 { margin-top: 0.25rem; }
.mt-2 { margin-top: 0.5rem; }
.mt-3 { margin-top: 0.75rem; }
.mt-4 { margin-top: 1rem; }
.mb-1 { margin-bottom: 0.25rem; }
.mb-2 { margin-bottom: 0.5rem; }
.my-2 { margin: 0.5rem 0; }
.my-4 { margin: 1rem 0; }
.m-0 { margin: 0; }
.m-0-25 { margin: 0 0 0.25rem; }
.m-0-5 { margin: 0 0 0.5rem; }
.chart-lead { margin: -0.4rem 0 0.6rem; font-size: 0.8rem; }
.fs-2xs { font-size: 0.7rem; }
.fs-xs { font-size: 0.75rem; }
.fs-sm { font-size: 0.8rem; }
.fs-md { font-size: 0.85rem; }
.fs-lg { font-size: 1.1rem; }
.text-bad { color: var(--bad); }
.text-warn { color: var(--warn); }
.block { display: block; }
.flex-row { display: flex; gap: 0.5rem; align-items: center; flex-wrap: wrap; }
.flex-row-sm { display: flex; gap: 0.4rem; align-items: center; flex-wrap: wrap; }
.flex-row-plain { display: flex; gap: 0.5rem; }
.inline-check { display: inline-flex; gap: 0.3rem; align-items: center; }
.inline-check-gap { display: inline-flex; gap: 0.4rem; align-items: center; }
.inline-check-mr { display: inline-flex; gap: 0.3rem; align-items: center; margin-right: 0.8rem; }
.ml-3 { margin-left: 0.75rem; }
.fw-normal { font-weight: normal; }
.fw-bold { font-weight: 600; }
.cursor-pointer { cursor: pointer; }
.select-all { user-select: all; }
.wrap-anywhere { overflow-wrap: anywhere; }
.w-full { width: 100%; }
.max-w-none { max-width: none; }
.max-w-420 { width: 100%; max-width: 420px; }
.max-w-480 { width: 100%; max-width: 480px; }
.max-w-560 { width: 100%; max-width: 560px; }
.input-wide { width: 100%; max-width: 22rem; }
.input-compact { padding: 0.28rem 0.5rem; font-size: 0.8rem; width: 100%; max-width: 12rem; }
.input-pad { padding: 0.35rem 0.55rem; }
.input-pad-lg { padding: 0.4rem 0.6rem; }
.input-secret { flex: 1; min-width: 0; max-width: 560px; }
.input-inherit { font: inherit; }
.textarea-mono { width: 100%; font-family: ui-monospace, monospace; }
.textarea-mono-tall { width: 100%; min-height: 160px; font-family: ui-monospace, monospace; }
.textarea-plain { width: 100%; font-family: inherit; }
.pre-wrap { white-space: pre-wrap; font-size: 0.85rem; }
.pre-result { background: var(--bg); padding: 0.6rem; border-radius: 4px; font-size: 0.85rem; overflow-x: auto; }
.avatar-20 { width: 20px; height: 20px; }
.avatar-40 { width: 40px; height: 40px; }
.avatar-64 { width: 64px; height: 64px; }
.card-warn { border-left: 3px solid var(--warn); }
.card-bad { border-left: 3px solid var(--bad); }
.pill-private { border-color: var(--accent); color: var(--accent); }
.details-divider { margin-top: 1rem; border-top: 1px solid var(--border); padding-top: 0.75rem; }
.card-toggle { background: transparent; border: 0; padding: 0; margin: 0; font: inherit;
               font-size: 1.05rem; font-weight: 700; color: var(--text);
               cursor: pointer; display: inline-flex; align-items: center; gap: 0.4rem; }
.card-toggle:hover { color: var(--accent); }
.actions-wide { max-width: none; align-items: center; }
.chart-y-fixed { height: 120px; }
.chart-y-top { top: 6px; }
.chart-y-mid { top: 60px; }
.chart-y-zero { top: 114px; }
.usage-bar-svg { width: 100%; height: 14px; background: var(--surface-2); border-radius: 3px; }
.usage-bar-svg .bar-ok { fill: var(--ok); }
.usage-bar-svg .bar-warn { fill: var(--warn); }
.usage-bar-svg .bar-bad { fill: var(--bad); }
.sticky-save-bar { position: sticky; bottom: 0; z-index: 20;
                   background: var(--surface); border: 1px solid var(--border);
                   border-radius: var(--radius); padding: 0.7rem 1rem;
                   box-shadow: var(--shadow-lg); }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
           overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
.link-btn { background: transparent; border: 0; padding: 0 0.25rem; color: var(--accent);
            font: inherit; text-decoration: underline; cursor: pointer; }
.link-btn:hover { color: var(--text); background: transparent; }
.link-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.bulk-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem;
            padding: 0.55rem 0.75rem; margin-bottom: 0.6rem;
            background: var(--accent-weak); border: 1px solid var(--border);
            border-radius: var(--radius-sm); }

@media (max-width: 720px) {
  .topbar { padding: 0 0.75rem; }
  .topbar h1 { font-size: 0.95rem; }
  main { margin: 0.75rem auto; padding: 0 0.6rem; }
  .card { padding: 0.75rem 0.85rem; border-radius: 6px; }
  .card table { display: block; overflow-x: auto; }
  /* The table is its own scroll container here, so a sticky offset would push
     the header down over the first row. */
  th { position: static; }
  .author-cell { max-width: 140px; }
  .row-body { width: auto; min-width: 240px; max-width: 280px; }
  /* Tight enough that all six queue tabs fit a 390px screen unscrolled. */
  nav.tabs { gap: 0; }
  a.tab { padding: 0.7rem 0.4rem; font-size: 0.85rem; }
  .queue-filters .filter-toggle { display: inline-flex; }
  .filter-more { display: none; flex: 1 0 100%; }
  .filter-more.open { display: grid; }
  /* 16px stops iOS zooming the page when a field takes focus. */
  .queue-filters input, .queue-filters select, .queue-filters button {
    height: 44px; font-size: 16px; }
  .filter-more button { justify-content: center; }
  .filter-more > a, .filter-more > span { padding-top: 0; }
  .card.queue-card { margin-inline: -0.6rem; border-radius: 0; border-inline: 0; }
  .queue-bar { border-radius: 0; padding-inline: 0.85rem; }
  .bulk-actions button { min-height: 40px; }
  /* Unticking the box clears the selection, and four buttons don't fit. */
  .bulk-clear { display: none; }
  .queue-row { grid-template-columns: auto minmax(0, 1fr); padding: 0.85rem; }
  .queue-foot { display: block; }
  .queue-post { display: block; }
  .queue-facts { margin-top: 0.2rem; }
  .queue-actions { grid-column: 1 / -1; display: grid; grid-auto-flow: column;
                   grid-auto-columns: 1fr; }
  .queue-actions button { min-height: 44px; justify-content: center; font-size: 0.9rem; }
  .filter-bar.queue-filter { gap: 0.35rem; }
  .filter-bar.queue-filter input[type=text] { min-width: 120px; }
  .toast-tray { left: 0.5rem; right: 0.5rem; align-items: stretch; }
  .toast { max-width: none; }
}
`;
