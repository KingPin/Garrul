import { dataConfig, escapeHtml, formatTime } from "../escape";

export type DiscordPageData = {
	configured: boolean;
	botTokenSet: boolean;
	publicKeySet: boolean;
	clientIdSet: boolean;
	endpointUrl: string | null;
	settings: { guildId: string; modRoleId: string; adminRoleId: string; digestChannelId: string };
	link: { linked_at: number } | null;
};

const pill = (set: boolean, missing = "spam"): string =>
	set ? '<span class="pill approved">set</span>' : `<span class="pill ${missing}">missing</span>`;

const setupCard = (d: DiscordPageData): string => `
<div class="card">
  <h3 class="mt-0">Bot configuration</h3>
  <p class="muted">
    The Discord bot is configured via Worker environment bindings
    (<code>DISCORD_BOT_TOKEN</code> as a secret; <code>DISCORD_PUBLIC_KEY</code>
    and <code>DISCORD_CLIENT_ID</code> in <code>wrangler.toml [vars]</code>),
    not in this panel. Paste the endpoint URL below into the Discord developer
    portal as the <em>Interactions Endpoint URL</em>.
  </p>
  <div class="table-wrap"><table>
    <tbody>
      <tr><td><code>DISCORD_BOT_TOKEN</code></td><td>${pill(d.botTokenSet)}</td>
          <td class="muted">Worker secret (<code>wrangler secret put</code>).</td></tr>
      <tr><td><code>DISCORD_PUBLIC_KEY</code></td><td>${pill(d.publicKeySet)}</td>
          <td class="muted">Worker var (<code>wrangler.toml [vars]</code>).</td></tr>
      <tr><td><code>DISCORD_CLIENT_ID</code></td><td>${pill(d.clientIdSet, "pending")}</td>
          <td class="muted">Worker var (<code>wrangler.toml [vars]</code>); application id needed to register commands.</td></tr>
    </tbody>
  </table></div>
  <p>Interactions endpoint URL:
    ${
			d.endpointUrl
				? `<code class="select-all">${escapeHtml(d.endpointUrl)}</code> <button type="button" class="btn btn-secondary" x-data="copyIdBtn" data-copy="${escapeHtml(d.endpointUrl)}" data-toast="Endpoint URL copied" @click="copy">Copy</button>`
				: `<span class="text-warn">Set <code>PUBLIC_BASE_URL</code> to see the endpoint URL.</span>`
		}
  </p>
  ${
		d.configured
			? ""
			: `<p class="text-warn">Set <code>DISCORD_BOT_TOKEN</code> via
         <code>wrangler secret put</code> and <code>DISCORD_PUBLIC_KEY</code> in
         <code>wrangler.toml [vars]</code> to enable the bot.</p>`
	}
</div>`;

const settingsCard = (d: DiscordPageData): string => {
	const s = d.settings;
	const cfg = dataConfig({
		f: {
			guild_id: s.guildId,
			mod_role_id: s.modRoleId,
			admin_role_id: s.adminRoleId,
			digest_channel_id: s.digestChannelId,
		},
	});
	const field = (key: string, label: string, hint: string): string => `
    <p><label>${label}<br>
      <input type="text" x-model="f.${key}" inputmode="numeric" pattern="[0-9]*" placeholder="snowflake id" class="input-wide">
      <span class="muted">${hint}</span></label></p>`;
	return `
<div class="card" x-data="discordSettings" data-config="${cfg}">
  <h3 class="mt-0">Server settings</h3>
  <p class="muted">Discord ids (enable Developer Mode, then right-click to copy an id). Leave a field empty to clear it.</p>
  <form @submit.prevent="save">
    ${field("guild_id", "Server (guild) id", "Required for commands and the digest.")}
    ${field("mod_role_id", "Moderator role id", "Members with this role act as moderators.")}
    ${field("admin_role_id", "Admin role id", "Members with this role act as admins.")}
    ${field("digest_channel_id", "Digest channel id", "Daily digest goes here. Checked against Discord on save.")}
    <p><button type="submit" :disabled="busy">Save settings</button></p>
  </form>
  <h3>Slash commands</h3>
  <p class="muted">Registers <code>/queue</code>, <code>/stats</code>, <code>/comment</code>, <code>/user</code>, <code>/unban</code> and <code>/link</code> in your server. Save the server id first.</p>
  <p><button type="button" :disabled="busy" @click="register">Register commands</button></p>
</div>`;
};

const linkedCard = (d: DiscordPageData): string => {
	const link = d.link as { linked_at: number };
	return `
<div class="card" x-data="discordLinked">
  <h3 class="mt-0">Your linked account</h3>
  <p class="muted">Linked ${formatTime(link.linked_at)}. Buttons and slash commands run under your account, with your current role.</p>
  <p><button type="button" class="bad" :disabled="busy" @click="unlink">Unlink Discord</button></p>
</div>`;
};

const linkCard = (): string => `
<div class="card" x-data="discordLink">
  <h3 class="mt-0">Link your Discord account</h3>
  <p class="muted">Generate a code, then run <code>/link code:&lt;code&gt;</code> in your server. The code expires in 10 minutes.</p>
  <p><button type="button" :disabled="busy" @click="generate">
    <span x-show="notBusy">Generate link code</span>
    <span x-show="busy" x-cloak>Generating…</span>
  </button></p>
  <template x-if="hasCode">
    <p>Your one-time code: <code x-text="code" class="select-all fs-lg"></code> <button type="button" class="btn btn-secondary" @click="copyCode">Copy</button></p>
  </template>
</div>`;

export const renderDiscord = (d: DiscordPageData): string => `
<p class="muted mt-0">
  Connect Discord to moderate comments from your server. Alerts are posted by
  a <a href="/admin/webhooks">webhook endpoint</a> with the Discord bot adapter;
  this page sets up the server, links your account and registers slash commands.
</p>
${setupCard(d)}
${settingsCard(d)}
${d.link ? linkedCard(d) : linkCard()}`;
