import type { User, UserRole } from "../../db/queries";
import { dataConfig, escapeHtml, formatTime } from "../escape";

export type UsersFilters = {
	q: string;
	role: "" | UserRole;
	banned: "" | "yes" | "no";
	provider: string;
};

const usersQueryString = (f: UsersFilters): string => {
	const params = new URLSearchParams();
	if (f.q) params.set("q", f.q);
	if (f.role) params.set("role", f.role);
	if (f.banned) params.set("banned", f.banned);
	if (f.provider) params.set("provider", f.provider);
	const s = params.toString();
	return s ? `?${s}` : "";
};

const USER_ROLES: ReadonlyArray<{ value: "" | UserRole; label: string }> = [
	{ value: "", label: "any role" },
	{ value: "admin", label: "admin" },
	{ value: "mod", label: "mod" },
	{ value: "user", label: "user" },
];

const USER_PROVIDERS: ReadonlyArray<{ value: string; label: string }> = [
	{ value: "", label: "any provider" },
	{ value: "github", label: "github" },
	{ value: "google", label: "google" },
	{ value: "facebook", label: "facebook" },
	{ value: "x", label: "x" },
	{ value: "discord", label: "discord" },
	{ value: "anon", label: "anon" },
	{ value: "owner", label: "owner" },
];

export const renderUsers = (
	rows: User[],
	qOrFilters: string | UsersFilters,
	nextCursor: string | null,
	viewerId = "",
	hasCursor = false,
	commentCounts: Map<string, number> = new Map(),
): string => {
	const f: UsersFilters =
		typeof qOrFilters === "string"
			? { q: qOrFilters, role: "", banned: "", provider: "" }
			: qOrFilters;
	const rolePill = (u: User): string => {
		if (u.role === "admin") return '<span class="pill admin">admin</span>';
		if (u.role === "mod") return '<span class="pill mod">mod</span>';
		return "";
	};
	const rowsHtml = rows.length
		? rows
				.map((u) => {
					const isSelf = viewerId !== "" && u.id === viewerId;
					const banWarn =
						u.provider === "anon"
							? "Ban this anonymous user? This blocks their hashed IP (the whole network egress) — behind shared IPs/CGNAT it can also block bystanders. Continue?"
							: "Ban this user? They will no longer be able to comment. Continue?";
					const cfg = dataConfig({
						id: u.id,
						banned: Boolean(u.is_banned),
						warning: banWarn,
					});
					const banBtn = isSelf
						? ""
						: `<template x-if="notBanned">
      <button type="button" :disabled="busy" class="bad" @click="ban">Ban</button>
    </template>`;
					const count = commentCounts.get(u.id) ?? 0;
					const countLabel = count >= 100 ? "99+" : String(count);
					return `
<tr x-data="userRow" data-config="${cfg}">
  <td>
    <div><a href="/admin/users/${escapeHtml(u.id)}">${escapeHtml(u.name)}</a> ${rolePill(u)}
      <span x-show="banned"${u.is_banned ? "" : " x-cloak"} class="pill banned">banned</span></div>
    <div class="muted">${escapeHtml(u.email ?? "—")}</div>
  </td>
  <td>${escapeHtml(u.provider)}</td>
  <td><a href="/admin/queue?status=all&user_id=${encodeURIComponent(u.id)}">${countLabel}</a></td>
  <td class="muted">${formatTime(u.created_at)}</td>
  <td class="actions">
    ${banBtn}
    <template x-if="banned">
      <button type="button" :disabled="busy" @click="unban">Unban</button>
    </template>
  </td>
</tr>`;
				})
				.join("")
		: `<tr><td colspan="5" class="muted">No users match.</td></tr>`;

	const qs = usersQueryString(f);
	const firstLink = hasCursor ? `<a href="/admin/users${qs}">← First</a> ` : "";
	const nextHref = nextCursor
		? `/admin/users${qs}${qs ? "&" : "?"}before=${encodeURIComponent(nextCursor)}`
		: null;
	const next = nextHref
		? `${firstLink}<a href="${nextHref}">Next →</a>`
		: `${firstLink}<span class="muted">end</span>`;

	const roleOptions = USER_ROLES.map(
		(o) =>
			`<option value="${escapeHtml(o.value)}"${o.value === f.role ? " selected" : ""}>${escapeHtml(o.label)}</option>`,
	).join("");
	const bannedOptions = [
		{ value: "", label: "any ban status" },
		{ value: "yes", label: "banned only" },
		{ value: "no", label: "active only" },
	]
		.map(
			(o) =>
				`<option value="${o.value}"${o.value === f.banned ? " selected" : ""}>${o.label}</option>`,
		)
		.join("");
	const providerOptions = USER_PROVIDERS.map(
		(o) =>
			`<option value="${escapeHtml(o.value)}"${o.value === f.provider ? " selected" : ""}>${escapeHtml(o.label)}</option>`,
	).join("");
	const hasFilters = Boolean(f.q || f.role || f.banned || f.provider);

	return `
<div class="card">
  <form class="filter-bar queue-filters" method="get" action="/admin/users">
    <label class="filter-search">Search name or email
      <input type="text" name="q" placeholder="search name or email" value="${escapeHtml(f.q)}"></label>
    <label>Role
      <select name="role">${roleOptions}</select></label>
    <label>Ban status
      <select name="banned">${bannedOptions}</select></label>
    <label>Provider
      <select name="provider">${providerOptions}</select></label>
    <button type="submit">Search</button>
    ${hasFilters ? '<a href="/admin/users">clear</a>' : ""}
  </form>
  <div class="table-wrap"><table>
    <thead><tr><th>User</th><th>Provider</th><th>Comments</th><th>Joined</th><th>Actions</th></tr></thead>
    <tbody>${rowsHtml}</tbody>
  </table></div>
  <div class="pager">${next}</div>
</div>`;
};
