import type { User } from "../db/queries";
import type { UpdateInfo } from "../lib/version-check";
import { ADMIN_CSS_PATH, ADMIN_JS_PATH } from "./alpine.bundled";
import { dataConfig, escapeHtml } from "./escape";
import { icon } from "./icons";

type NavLink = { href: string; label: string; icon: string; badge?: string };
type NavSection = { heading: string; links: NavLink[] };

const renderNavSection = (
	section: NavSection,
	activePath: string | undefined,
): string => {
	if (section.links.length === 0) return "";
	const links = section.links
		.map((l) => {
			const isActive =
				activePath !== undefined &&
				(l.href === "/admin"
					? activePath === "/admin"
					: activePath === l.href || activePath.startsWith(`${l.href}/`));
			const badge = l.badge
				? ` <span class="nav-badge">${escapeHtml(l.badge)}<span class="sr-only"> pending</span></span>`
				: "";
			return `<a href="${l.href}" class="nav-link${isActive ? " active" : ""}"
       ${isActive ? 'aria-current="page"' : ""}
       @click="closeNav">${icon(l.icon)}<span>${escapeHtml(l.label)}</span>${badge}</a>`;
		})
		.join("");
	return `<div class="nav-section">
  <p class="nav-heading">${escapeHtml(section.heading)}</p>
  ${links}
</div>`;
};

const statusTitle = (status: 401 | 403 | 404): string => {
	if (status === 401) return "Sign in required";
	if (status === 403) return "Forbidden";
	return "Not found";
};

export type AccessDeniedOpts = {
	providers?: ReadonlyArray<{ id: string; label: string }>;
};

export const accessDeniedHtml = (
	status: 401 | 403 | 404,
	message: string,
	opts: AccessDeniedOpts = {},
): string => {
	const providers = status === 401 ? (opts.providers ?? []) : [];
	const hasProviders = providers.length > 0;
	const authBox = hasProviders
		? `
<div class="card" x-data="adminLogin" @message.window="onAuthMessage">
  <p class="flex-row">
    ${providers
			.map(
				(p) =>
					`<button type="button" class="btn" :disabled="busy" data-provider="${escapeHtml(p.id)}" @click="openProvider">Sign in with ${escapeHtml(p.label)}</button>`,
			)
			.join("\n    ")}
    <button type="button" class="secondary" @click="reload">I've signed in — Reload</button>
  </p>
  <p class="muted" role="status" x-show="hasStatus" x-cloak x-text="statusText"></p>
</div>`
		: "";
	const hint =
		status === 403
			? `<p class="muted">You are signed in, but this account does not have permission to view this page. Admins are auto-promoted on sign-in if their email is in <code>ADMIN_EMAILS</code>.</p>`
			: `<p class="muted">${hasProviders ? "Or sign in through the comments widget on any page first, then refresh." : "Sign in through the comments widget on any page first, then refresh."} Admins are auto-promoted on sign-in if their email is in <code>ADMIN_EMAILS</code>.</p>`;
	return `
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${statusTitle(status)} — Garrul Admin</title>
<link rel="stylesheet" href="${ADMIN_CSS_PATH}">
${hasProviders ? `<script src="${ADMIN_JS_PATH}" defer></script>` : ""}
</head>
<body class="standalone-page">
<h1>${statusTitle(status)}</h1>
<p>${escapeHtml(message)}</p>
${authBox}
${hint}
</body>
</html>`;
};

export const renderUpdateBanner = (info: UpdateInfo | null): string => {
	if (!info || !info.behind) return "";
	const tag = escapeHtml(info.latest);
	const url = escapeHtml(info.url);
	const key = `garrul.dismissed.update.${info.latest}`;
	return `
<div x-data="updateBanner"
     data-config="${dataConfig({ key })}"
     x-show="shown"
     x-cloak
     class="banner update">
  <span>Update available: <strong>${tag}</strong> —
    <a href="${url}" target="_blank" rel="noopener">release notes</a>.
    Run <code>npm run upgrade</code>.</span>
  <button type="button" @click="dismiss"
          aria-label="Dismiss update notice">Dismiss</button>
</div>`;
};

export type LayoutOpts = {
	usage_link?: boolean;
	telegram_link?: boolean;
	/** Bounded pending-comment count for the sidebar Queue badge (0/absent hides it). */
	queuePending?: number;
	/** Request path of the current page, used to highlight the active nav link. */
	activePath?: string;
	/**
	 * Page-local keyboard shortcuts, `[keys, description]`, listed in the help
	 * popover under the three global ones.
	 */
	shortcuts?: ReadonlyArray<readonly [string, string]>;
};

export const kbdKeys = (keys: string): string =>
	keys
		.split("/")
		.map((k) => `<kbd>${escapeHtml(k.trim())}</kbd>`)
		.join(" ");

export const layout = (
	title: string,
	body: string,
	currentUser: User,
	updateInfo: UpdateInfo | null,
	opts: LayoutOpts = {},
): string => {
	const isAdmin = currentUser.role === "admin";
	const rolePill =
		currentUser.role === "admin"
			? '<span class="pill admin">admin</span>'
			: currentUser.role === "mod"
				? '<span class="pill mod">mod</span>'
				: "";
	const manageLinks: NavLink[] = isAdmin
		? [
				{ href: "/admin/users", label: "Users", icon: "users" },
				{
					href: "/admin/subscriptions",
					label: "Subscriptions",
					icon: "subscriptions",
				},
				{ href: "/admin/webhooks", label: "Webhooks", icon: "webhook" },
			]
		: [];
	const systemLinks: NavLink[] = isAdmin
		? [
				{ href: "/admin/audit", label: "Audit", icon: "audit" },
				...(opts.usage_link
					? [{ href: "/admin/usage", label: "Usage", icon: "usage" }]
					: []),
				{ href: "/admin/operator", label: "Operator", icon: "operator" },
				{ href: "/admin/telegram", label: "Telegram", icon: "telegram" },
				{ href: "/admin/discord", label: "Discord", icon: "discord" },
				{ href: "/admin/settings", label: "Settings", icon: "settings" },
			]
		: [];
	const queueBadge =
		opts.queuePending && opts.queuePending > 0
			? opts.queuePending >= 100
				? "99+"
				: String(opts.queuePending)
			: undefined;
	const queueLink: NavLink = queueBadge
		? { href: "/admin/queue", label: "Queue", icon: "queue", badge: queueBadge }
		: { href: "/admin/queue", label: "Queue", icon: "queue" };
	const navSections: NavSection[] = [
		{
			heading: "Moderation",
			links: [
				{ href: "/admin", label: "Dashboard", icon: "dashboard" },
				queueLink,
				{ href: "/admin/posts", label: "Posts", icon: "posts" },
				{ href: "/admin/saved-replies", label: "Replies", icon: "reply" },
				...(!isAdmin && opts.telegram_link
					? [{ href: "/admin/telegram", label: "Telegram", icon: "telegram" }]
					: []),
			],
		},
		{ heading: "Manage", links: manageLinks },
		{ heading: "System", links: systemLinks },
		{
			heading: "Help",
			links: [{ href: "/admin/about", label: "About", icon: "about" }],
		},
	];
	const navHtml = navSections
		.map((s) => renderNavSection(s, opts.activePath))
		.join("\n");
	const pageShortcuts = opts.shortcuts?.length
		? `<h4>This page</h4>
  <dl>
    ${opts.shortcuts
			.map(([keys, desc]) => `<dt>${kbdKeys(keys)}</dt><dd>${escapeHtml(desc)}</dd>`)
			.join("\n    ")}
  </dl>`
		: "";
	return `
<!doctype html>
<html lang="en"
      x-data="adminShell"
      @session-expired.window="markSessionExpired"
      @keydown.window="onKey">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} — Garrul Admin</title>
<link rel="stylesheet" href="${ADMIN_CSS_PATH}">
</head>
<body>
<a class="skip-link" href="#main">Skip to main content</a>
${renderUpdateBanner(updateInfo)}
<div class="banner session-expired" role="alert" x-show="sessionExpired" x-cloak>
  <span>Your session has expired. Unsaved edits stay on this page — <a href="/admin" target="_blank" rel="noopener">sign in again in a new tab</a>, then retry.</span>
  <button type="button" @click="dismissSessionExpired" aria-label="Dismiss session expired notice">Dismiss</button>
</div>
<div class="app-shell">
  <div class="scrim" x-show="navOpen" x-cloak @click="closeNav"></div>
  <aside class="sidebar" :class="navOpen && 'open'">
    <a href="/admin" class="brand" @click="closeNav">${icon("queue", 22)}<span>Garrul</span></a>
    <nav class="sidebar-nav" aria-label="Admin navigation">
${navHtml}
    </nav>
    <div class="sidebar-footer">
      <div class="me"><span class="me-name">${escapeHtml(currentUser.name)}</span> ${rolePill}</div>
      <div class="footer-actions">
        <button type="button" class="icon-btn" @click="toggleTheme"
                aria-label="Toggle theme"
                :aria-label="theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'">
          <span x-show="theme === 'dark'" x-cloak>${icon("sun")}</span>
          <span x-show="theme !== 'dark'" x-cloak>${icon("moon")}</span>
        </button>
        <button type="button" class="icon-btn" @click="toggleHelp" aria-label="Keyboard shortcuts">?</button>
        <button type="button" class="icon-btn" :disabled="signingOut" @click="signOut" aria-label="Sign out" title="Sign out">${icon("logout")}</button>
      </div>
    </div>
  </aside>
  <div class="content">
    <div class="topbar">
      <button type="button" class="icon-btn hamburger" @click="toggleNav" aria-label="Toggle navigation" :aria-expanded="navOpen">${icon("menu")}</button>
      <h1>${escapeHtml(title)}</h1>
    </div>
    <main id="main">
${body}
    </main>
  </div>
</div>
<div class="toast-tray" role="status" aria-live="polite" aria-atomic="true"
     x-data="toastTray"
     @toast.window="onToast">
  <template x-for="t in items" :key="t.id">
    <div :class="'toast ' + t.kind + (t.undo ? ' toast-has-undo' : '')">
      <span x-text="t.text"></span>
      <template x-if="t.undo">
        <button type="button" class="toast-undo" @click="runUndo(t)" x-text="t.undo.label || 'Undo'"></button>
      </template>
    </div>
  </template>
</div>
<div class="help-popover" x-show="helpOpen" x-cloak @click.away="closeHelp" role="dialog" aria-label="Keyboard shortcuts">
  <h4 class="mt-0">Shortcuts</h4>
  <dl>
    <dt><kbd>/</kbd></dt><dd>Focus search</dd>
    <dt><kbd>?</kbd></dt><dd>Toggle this help</dd>
    <dt><kbd>Esc</kbd></dt><dd>Close help</dd>
  </dl>
  ${pageShortcuts}
</div>
<dialog id="confirm-dialog" class="confirm-modal" aria-labelledby="confirm-dialog-msg">
  <form method="dialog" class="confirm-modal-inner">
    <p id="confirm-dialog-msg" class="mt-0"></p>
    <div class="confirm-actions">
      <button type="submit" value="cancel" class="btn" autofocus>Cancel</button>
      <button type="submit" value="ok" class="bad">Confirm</button>
    </div>
  </form>
</dialog>
<script src="${ADMIN_JS_PATH}" defer></script>
</body>
</html>`;
};
