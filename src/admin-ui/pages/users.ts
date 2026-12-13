import type { User } from "../../db/queries";
import { escapeHtml, jsLiteral } from "../escape";

export const renderUsers = (
	rows: User[],
	q: string,
	nextCursor: string | null,
	viewerId = "",
): string => {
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

	const queryStr = q ? `&q=${encodeURIComponent(q)}` : "";
	const next = nextCursor
		? `<a href="/admin/users?before=${encodeURIComponent(nextCursor)}${queryStr}">Next →</a>`
		: '<span class="muted">end</span>';

	return `
<div class="card" x-data="{
  setBanned(id, banned) {
    return fetch('/admin/api/users/' + id, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ banned }),
    }).then(async r => {
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || ('action failed: ' + r.status));
    });
  }
}">
  <form class="filter-bar" method="get" action="/admin/users">
    <input type="text" name="q" placeholder="search name or email" value="${escapeHtml(q)}">
    <button type="submit">Search</button>
    ${q ? '<a href="/admin/users">clear</a>' : ""}
  </form>
  <table>
    <thead><tr><th>User</th><th>Provider</th><th>Joined</th><th>Actions</th></tr></thead>
    <tbody>${rowsHtml}</tbody>
  </table>
  <div class="pager">${next}</div>
</div>`;
};
