import type { User, UserRole } from "../../db/queries";
import { escapeHtml, jsLiteral } from "../escape";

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
];

export const renderUsers = (
	rows: User[],
	qOrFilters: string | UsersFilters,
	nextCursor: string | null,
	viewerId = "",
	hasCursor = false,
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
				.map(
					(u) => {
						const isSelf = viewerId !== "" && u.id === viewerId;
						const banWarn =
							u.provider === "anon"
								? "Ban this anonymous user? This blocks their hashed IP (the whole network egress) — behind shared IPs/CGNAT it can also block bystanders. Continue?"
								: "Ban this user? They will no longer be able to comment. Continue?";
						const banBtn = isSelf
							? ""
							: `<template x-if="!banned">
      <button :disabled="busy" class="bad" @click="if (confirm(${jsLiteral(banWarn)})) { busy=true; setBanned(${jsLiteral(u.id)}, true).then(()=>{banned=true; $dispatch('toast',{text:'User banned'})}).catch(e=>$dispatch('toast',{text:e.message||'Action failed',kind:'bad'})).finally(()=>busy=false) }">Ban</button>
    </template>`;
						return `
<tr x-data="{ busy: false, banned: ${u.is_banned} }">
  <td>
    <div><a href="/admin/users/${escapeHtml(u.id)}">${escapeHtml(u.name)}</a> ${rolePill(u)}
      <span x-show="banned" class="pill banned">banned</span></div>
    <div class="muted">${escapeHtml(u.email ?? "—")}</div>
  </td>
  <td>${escapeHtml(u.provider)}</td>
  <td class="muted">${new Date(u.created_at).toISOString().slice(0, 10)}</td>
  <td class="actions">
    ${banBtn}
    <template x-if="banned">
      <button :disabled="busy" @click="busy=true; setBanned(${jsLiteral(u.id)}, false).then(()=>{banned=false; $dispatch('toast',{text:'User unbanned'})}).catch(e=>$dispatch('toast',{text:e.message||'Action failed',kind:'bad'})).finally(()=>busy=false)">Unban</button>
    </template>
  </td>
</tr>`;
					},
				)
				.join("")
		: `<tr><td colspan="4" class="muted">No users match.</td></tr>`;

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
<div class="card" x-data="{
  setBanned(id, banned) {
    return fetch('/admin/api/users/' + id, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ banned }),
    }).then(async r => {
      this.checkAuth(r);
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || ('action failed: ' + r.status));
    });
  }
}">
  <form class="filter-bar" method="get" action="/admin/users">
    <input type="text" name="q" placeholder="search name or email" value="${escapeHtml(f.q)}">
    <select name="role">${roleOptions}</select>
    <select name="banned">${bannedOptions}</select>
    <select name="provider">${providerOptions}</select>
    <button type="submit">Search</button>
    ${hasFilters ? '<a href="/admin/users">clear</a>' : ""}
  </form>
  <div class="table-wrap"><table>
    <thead><tr><th>User</th><th>Provider</th><th>Joined</th><th>Actions</th></tr></thead>
    <tbody>${rowsHtml}</tbody>
  </table></div>
  <div class="pager">${next}</div>
</div>`;
};
