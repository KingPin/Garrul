import { dataConfig, formatTime } from "../escape";

export type TelegramPageData = {
	configured: boolean;
	webhookSecretSet: boolean;
	botUsername: string | null;
	link: { linked_at: number; digest: boolean } | null;
	isAdmin?: boolean;
};

const setupCard = (data: TelegramPageData): string => {
	const tokenPill = data.configured
		? '<span class="pill approved">set</span>'
		: '<span class="pill spam">missing</span>';
	const secretPill = data.webhookSecretSet
		? '<span class="pill approved">set</span>'
		: '<span class="pill pending">missing</span>';
	return `
<div class="card">
  <h3 class="mt-0">Bot configuration</h3>
  <p class="muted">
    The Telegram operator bot is configured with Worker secrets, not in this
    panel. See <code>docs/telegram.md</code> for BotFather setup and the
    <code>setWebhook</code> call.
  </p>
  <div class="table-wrap"><table>
    <tbody>
      <tr><td><code>TELEGRAM_BOT_TOKEN</code></td><td>${tokenPill}</td>
          <td class="muted">Sends notifications + powers buttons and commands.</td></tr>
      <tr><td><code>TELEGRAM_WEBHOOK_SECRET</code></td><td>${secretPill}</td>
          <td class="muted">Required for inbound buttons / slash commands.</td></tr>
    </tbody>
  </table></div>
  ${
		data.configured
			? ""
			: `<p class="text-warn">Set <code>TELEGRAM_BOT_TOKEN</code> via
         <code>wrangler secret put</code> before linking — linking is useless
         until the bot can message you.</p>`
	}
</div>`;
};

const linkedCard = (data: TelegramPageData): string => {
	const link = data.link as { linked_at: number; digest: boolean };
	const cfg = dataConfig({ digest: link.digest });
	return `
<div class="card" x-data="telegramLinked" data-config="${cfg}">
  <h3 class="mt-0">Your linked account</h3>
  <p class="muted">Linked ${formatTime(link.linked_at)}. Notification buttons and
    slash commands run under your account, with your current role.</p>
  <p>
    <label class="inline-check-gap">
      <input type="checkbox" :checked="digest" :disabled="busy" @change="toggleDigest">
      Send me the daily operator digest
    </label>
  </p>
  <p><button type="button" class="bad" :disabled="busy" @click="unlink">Unlink Telegram</button></p>
</div>`;
};

const linkCard = (data: TelegramPageData): string => {
	const cfg = dataConfig({ botUsername: data.botUsername ?? "" });
	const instruction = data.botUsername
		? `Tap the link below (or send <code>/start &lt;code&gt;</code> to the bot manually).`
		: `Send <code>/start &lt;code&gt;</code> to your bot in Telegram. The code expires in 10 minutes.`;
	return `
<div class="card" x-data="telegramLink" data-config="${cfg}">
  <h3 class="mt-0">Link your Telegram account</h3>
  <p class="muted">${instruction}</p>
  <p><button type="button" :disabled="busy" @click="generate">
    <span x-show="notBusy">Generate link code</span>
    <span x-show="busy" x-cloak>Generating…</span>
  </button></p>
  <template x-if="hasCode">
    <div>
      <p>Your one-time code:
        <code x-text="code" class="select-all fs-lg"></code>
        <button type="button" class="btn btn-secondary" @click="copyCode">Copy</button>
      </p>
      <p x-show="hasDeepLink" x-cloak>
        <a class="btn" :href="deepLink" target="_blank" rel="noopener">Open in Telegram</a>
      </p>
    </div>
  </template>
</div>`;
};

export const renderTelegram = (data: TelegramPageData): string => {
	const isAdmin = data.isAdmin ?? true;
	const linkSection = data.link ? linkedCard(data) : linkCard(data);
	const configSection = isAdmin
		? setupCard(data)
		: data.configured
			? ""
			: `<div class="card"><p class="muted">The Telegram operator bot is not configured yet. Ask an admin to set it up.</p></div>`;
	const intro = isAdmin
		? `<p class="muted mt-0">
  Connect a Telegram account to receive operator notifications and moderate
  comments from your phone. Notifications are configured as a
  <a href="/admin/webhooks">webhook endpoint</a> with the Telegram adapter;
  this page links your personal account for interactive buttons, slash
  commands, and the optional daily digest.
</p>`
		: `<p class="muted mt-0">
  Link your personal Telegram account to receive the optional daily digest and
  moderate comments from your phone using your current moderator role.
</p>`;
	return `
${intro}
${configSection}
${linkSection}`;
};
