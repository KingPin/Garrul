import type { RerenderStats } from "../../db/rerender";
import type { RetentionStats } from "../../db/ip-retention";
import { MIN_RETENTION_DAYS } from "../../db/ip-retention";
import type { AuditRetentionStats } from "../../db/audit-retention";
import { MIN_AUDIT_RETENTION_DAYS } from "../../db/audit-retention";
import { MAX_IMPORT_BYTES } from "../../lib/import/core";
import { dataConfig, escapeHtml, formatTime } from "../escape";

export type EmailDiagnosticInfo = {
	configured: boolean;
	provider: string | null;
	from: string | null;
	admin_email: string | null;
};

export type OperatorData = {
	rerender: RerenderStats;
	retention: RetentionStats;
	audit_retention: AuditRetentionStats;
	seed_demo_allowed: boolean;
	email_diagnostic?: EmailDiagnosticInfo;
};

const MAX_IMPORT_MB = Math.floor(MAX_IMPORT_BYTES / (1024 * 1024));

const ghostNote = (ghosts: number): string => `
  <p class="muted">Anonymous ghost identities: <strong>${ghosts}</strong>.
    These are <em>never</em> swept — for a signed-out visitor the hashed IP
    <em>is</em> the account (it's how a returning visitor finds their own
    comments, and how a ghost ban keeps applying), so expiring it would delete
    accounts rather than hashes. Clear them per-person from a user's page
    ("Erase personal data"), or all at once with the purge runbook in
    <code>AGENTS-OPERATE.md</code> §11 if the hashing secret ever leaks.</p>`;

const retentionCard = (r: RetentionStats): string => {
	if (!r.enabled) {
		const reason =
			r.retention_days === 0
				? `Off. Stored hashes are kept for the life of the row.`
				: `Set to <code>${r.retention_days}</code> day(s), which is below the
	     ${MIN_RETENTION_DAYS}-day floor — the sweep refuses to run rather than
	     purge nearly everything on a typo. Raise it to ${MIN_RETENTION_DAYS} or
	     more, or set it to 0 to turn retention off deliberately.`;
		return `
<div class="card">
  <h3>IP-hash retention</h3>
  <p class="muted">${reason}
    Change it on <a href="/admin/settings#moderation">Settings</a> (or via
    <code>IP_HASH_RETENTION_DAYS</code>).</p>
  <p class="muted">Comments currently holding a hashed IP:
    <strong>${r.comments_total}</strong>.</p>
  ${ghostNote(r.ghosts_total)}
</div>`;
	}

	const pending = r.comments_pending + r.reports_pending;
	const cfg = dataConfig({ retentionDays: r.retention_days });
	return `
<div class="card" x-data="operatorIpRetention" data-config="${cfg}">
  <h3>IP-hash retention</h3>
  <p class="muted">Window: <strong>${r.retention_days}</strong> days. The cron
    sweeps automatically; this button just drains the backlog now instead of
    over the next few ticks. <strong>Irreversible</strong> — nothing
    reconstructs a cleared hash.</p>
  <p class="muted">Past the window right now — comments:
    <strong>${r.comments_pending}</strong> · reports:
    <strong>${r.reports_pending}</strong>.</p>
  ${
		pending > 0
			? `<button type="button" :disabled="busy" @click="start">
    <span x-show="showIdle">Sweep now</span>
    <span x-show="busy" x-cloak>Sweeping…</span>
    <span x-show="showDone" x-cloak>Done</span>
  </button>
  <div class="muted mt-2" x-show="hasCounts" x-cloak>
    Cleared <span x-text="comments"></span> comment(s) ·
    <span x-text="reports"></span> report(s)
  </div>
  <p class="text-bad" x-show="hasError" x-cloak x-text="error"></p>`
			: `<p class="muted">Nothing to do — the cron has already swept everything
    past the window.</p>`
	}
  ${ghostNote(r.ghosts_total)}
</div>`;
};

const auditRetentionCard = (r: AuditRetentionStats): string => {
	const oldest =
		r.oldest === null
			? `<p class="muted">The audit log is empty.</p>`
			: `<p class="muted">Rows: <strong>${r.total}</strong>, oldest dated
	     <strong>${formatTime(r.oldest)}</strong>.</p>`;

	if (!r.enabled) {
		const reason =
			r.retention_days === 0
				? `Off. Moderation history is kept indefinitely.`
				: `Set to <code>${r.retention_days}</code> day(s), which is below the
	     ${MIN_AUDIT_RETENTION_DAYS}-day floor — the sweep refuses to run rather
	     than shred months of moderation history on a typo. Raise it to
	     ${MIN_AUDIT_RETENTION_DAYS} or more, or set it to 0 to keep everything
	     deliberately.`;
		return `
<div class="card">
  <h3>Audit-log retention</h3>
  <p class="muted">${reason}
    Change it on <a href="/admin/settings#moderation">Settings</a> (or via
    <code>AUDIT_LOG_RETENTION_DAYS</code>).</p>
  ${oldest}
</div>`;
	}

	const cfg = dataConfig({ retentionDays: r.retention_days });
	return `
<div class="card" x-data="operatorAuditRetention" data-config="${cfg}">
  <h3>Audit-log retention</h3>
  <p class="muted">Window: <strong>${r.retention_days}</strong> days. The cron
    prunes automatically; this button just drains the backlog now instead of
    over the next few ticks. <strong>Irreversible</strong> — a pruned row is
    gone, and with it the record of why an action was taken.</p>
  ${oldest}
  <p class="muted">Past the window right now: <strong>${r.pending}</strong>.</p>
  ${
		r.pending > 0
			? `<button type="button" :disabled="busy" @click="start">
    <span x-show="showIdle">Prune now</span>
    <span x-show="busy" x-cloak>Pruning…</span>
    <span x-show="showDone" x-cloak>Done</span>
  </button>
  <div class="muted mt-2" x-show="hasDeleted" x-cloak>
    Deleted <span x-text="deleted"></span> row(s)
  </div>
  <p class="text-bad" x-show="hasError" x-cloak x-text="error"></p>`
			: `<p class="muted">Nothing to do — the cron has already pruned everything
    past the window.</p>`
	}
</div>`;
};

const exportCard = `
<div class="card" x-data="operatorExport">
  <h3>Export site data</h3>
  <p class="muted">Every post, comment (all statuses), user, vote, reaction,
    page vote/reaction and confirmed subscription. JSON is the full backup;
    CSV is the comments alone, for a spreadsheet — cells that a spreadsheet
    would run as a formula get a leading <code>'</code>. Hashed IPs, user
    agents and subscription tokens are never included; user emails are.</p>
  <p class="muted">One export reads every row, which counts against the D1
    free-tier daily read quota. Each download is recorded in the audit log.
    A site past roughly 20,000 rows is refused — one Worker request can't
    page that far — so use <code>npm run db:export</code> instead.</p>
  <p class="flex-row">
    <button type="button" class="btn" :disabled="busy" @click="downloadJson">Download JSON</button>
    <button type="button" class="btn" :disabled="busy" @click="downloadCsv">Download CSV</button>
  </p>
  <p class="text-bad" x-show="hasError" x-cloak x-text="error"></p>
</div>`;

const emailDiagnosticCard = (info: EmailDiagnosticInfo | undefined): string => {
	if (!info) return "";
	if (!info.configured) {
		return `
<div class="card">
  <h3>Email diagnostics</h3>
  <p class="muted">Email is not configured. Set <code>EMAIL_PROVIDER</code> (<code>resend</code>, <code>brevo</code> or <code>cloudflare</code>), its API key or binding, and <code>EMAIL_FROM</code> to enable delivery checks.</p>
</div>`;
	}
	if (!info.admin_email || !info.admin_email.includes("@")) {
		return `
<div class="card">
  <h3>Email diagnostics</h3>
  <p class="muted">Provider: <code>${escapeHtml(info.provider ?? "unknown")}</code> · From: <code>${escapeHtml(info.from ?? "—")}</code>.</p>
  <p class="muted">Your admin account has no email address on file, so a test email cannot be sent (recipients are always locked to your signed-in admin email).</p>
</div>`;
	}
	return `
<div class="card" x-data="operatorTestEmail">
  <h3>Email diagnostics</h3>
  <p class="muted">Provider: <code>${escapeHtml(info.provider ?? "unknown")}</code> · From: <code>${escapeHtml(info.from ?? "—")}</code> · To: <code>${escapeHtml(info.admin_email)}</code></p>
  <p class="muted">Sends one diagnostic message strictly to your signed-in admin email (rate-limited: 3/min, 10/hr).</p>
  <button type="button" class="btn" :disabled="busy" @click="send">
    <span x-show="notBusy">Send test email</span>
    <span x-show="busy" x-cloak>Sending…</span>
  </button>
  <p class="muted mt-2" role="status" x-show="hasStatus" x-cloak x-text="statusText"></p>
  <p class="text-bad mt-2" role="alert" x-show="hasError" x-cloak x-text="error"></p>
</div>`;
};

export const renderOperator = (data: OperatorData): string => {
	const { rerender, retention, audit_retention, seed_demo_allowed, email_diagnostic } = data;
	const seedCard = seed_demo_allowed
		? `
<div class="card" x-data="operatorSeed">
  <h3>Seed demo post</h3>
  <p class="muted">Inserts the <code>welcome</code> post + a small comment thread.
    Skipped when the welcome post already has comments.</p>
  <button type="button" :disabled="busy" @click="run">
    <span x-show="notBusy">Seed demo</span>
    <span x-show="busy" x-cloak>Seeding…</span>
  </button>
  <p class="muted" x-show="hasResult" x-cloak x-text="resultText"></p>
  <p class="text-bad" x-show="hasError" x-cloak x-text="error"></p>
</div>`
		: `
<div class="card">
  <h3>Seed demo post</h3>
  <p class="muted">Disabled in production. Set <code>ENV=dev</code> on this
    instance to enable.</p>
</div>`;

	const rerenderCfg = dataConfig({ remaining: rerender.stale });
	const importCfg = dataConfig({
		maxImportBytes: MAX_IMPORT_BYTES,
		maxImportMb: MAX_IMPORT_MB,
	});
	return `
<div class="card" x-data="operatorRerender" data-config="${rerenderCfg}">
  <h3>Rerender comments</h3>
  <p class="muted">Current renderer version: <code>${rerender.current_version}</code>.
    Up to date: <strong>${rerender.up_to_date}</strong> ·
    Stale: <strong>${rerender.stale}</strong>
    ${rerender.oldest_version != null ? `· oldest stale at v${rerender.oldest_version}` : ""}.</p>
  ${
		rerender.stale > 0
			? `<button type="button" :disabled="busy" @click="step">
    <span x-show="showIdle">Run rerender</span>
    <span x-show="busy" x-cloak>Working…</span>
    <span x-show="showDone" x-cloak>Done</span>
  </button>
  <div class="muted mt-2">
    Processed <span x-text="processed"></span> · remaining <span x-text="remaining"></span>
  </div>
  <p class="text-bad" x-show="hasError" x-cloak x-text="error"></p>`
			: `<p class="muted">Nothing to do — all comments are at the current version.</p>`
	}
</div>

${retentionCard(retention)}
${emailDiagnosticCard(email_diagnostic)}
${auditRetentionCard(audit_retention)}
${exportCard}

${seedCard}

<div class="card" x-data="operatorImport" data-config="${importCfg}">
  <h3>Import comments</h3>
  <p>
    <label class="inline-check">
      Source
      <select x-model="source" :disabled="busy">
        <option value="disqus">Disqus</option>
        <option value="remark42">Remark42</option>
        <option value="comentario">Comentario / Commento</option>
        <option value="isso">isso</option>
        <option value="cusdis">Cusdis</option>
      </select>
    </label>
  </p>
  <p class="muted" x-show="isDisqus">Uploads a Disqus
    comment-export XML file — gzipped (<code>.xml.gz</code>) or not — and
    ingests it into D1. Idempotent: re-running the same file is a no-op
    (deduplicated by Disqus comment ID). Imported HTML is stripped and
    re-rendered through the standard markdown allowlist.</p>
  <p class="muted" x-show="isRemark42" x-cloak>Uploads a Remark42
    backup — the <code>.gz</code> that <code>backup</code> writes nightly,
    or the plain JSONL the export API streams. Idempotent, deduplicated by
    Remark42 comment ID. Bodies come from the markdown the author typed
    where Remark42 kept it, and from its rendered HTML where it did not.
    Pages are reconstructed from comment URLs, because a Remark42 export
    carries no page records.</p>
  <p class="muted" x-show="isComentario" x-cloak>Uploads a Comentario
    export — the single JSON document its admin UI writes, gzipped or not
    — or a legacy Commento one. The document's own <code>version</code>
    field picks the reader, so both go here. Idempotent, deduplicated by
    the source's comment ID. Comentario stores markdown, so bodies come
    across as the author typed them. What is marked spam is a comment a
    human moderator rejected; neither product has a spam classifier.</p>
  <p class="muted" x-show="isIsso" x-cloak>isso ships no export at
    all — <code>comments.db</code> is its data store, read directly by
    the isso server itself. Run <code>npm run dump-isso</code> against
    that file on the machine that has it, then upload the JSON it
    writes here. Idempotent, deduplicated by isso's own comment id.
    isso stores markdown, so bodies pass through unchanged. Pending
    comments land in the moderation queue. Tick "include deleted" to
    keep isso's tombstones — it only retains one while it still has
    replies, so dropping it leaves those replies with no parent.</p>
  <p class="muted" x-show="isCusdis" x-cloak>Cusdis is deprecated
    upstream and ships no export — <code>db.sqlite</code> is its data
    store. Run <code>npm run dump-cusdis</code> against that file on the
    machine that has it, then upload the JSON it writes here. Idempotent,
    deduplicated by Cusdis' own comment id. Cusdis stores markdown, so
    bodies pass through unchanged. Unapproved comments land in the
    moderation queue. Tick "include deleted" to keep soft-deleted
    comments — Cusdis keeps their author and text, and a deleted parent's
    replies otherwise become top-level. A project you deleted in Cusdis is
    left out unless you name its id below.</p>
  <p x-show="showDomainFlag" x-cloak>
    <label class="inline-check">
      <span x-text="domainLabel">Domain (optional)</span>
      <input type="text" x-model="domain" :disabled="busy"
             :placeholder="domainPlaceholder"
             class="input-wide">
    </label>
  </p>
  <p class="muted" x-show="showDomainHelp" x-cloak>Both
    products are multi-site and neither namespaces page paths by site, so
    an export carrying two domains is refused rather than flattened — two
    sites' <code>/about</code> would silently become one page here. Leave
    this blank for a single-domain export; if the import is refused, the
    error names the domains it found, and you run it once per domain.</p>
  <p class="muted" x-show="isCusdis" x-cloak>One Cusdis database holds
    every project (site) you created, and pages on two projects can share
    a path, so a dump carrying two projects is refused rather than
    flattened. Leave this blank for a single-project dump; if the import
    is refused, the error names each project's id and title, and you run
    it once per project — by id, since Cusdis does not keep titles
    unique.</p>
  <p x-show="showSiteFlag" x-cloak>
    <label class="inline-check">
      Site origin (optional)
      <input type="url" x-model="site" :disabled="busy"
             placeholder="https://blog.example.com"
             class="input-wide">
    </label>
  </p>
  <p class="muted" x-show="isIsso" x-cloak>isso stores paths, not URLs
    — <code>threads.uri</code> has no host of its own. Without an
    origin here, imported pages have no permalink URL until you set one
    by hand; with it, each thread's link is resolved against this
    origin.</p>
  <p class="muted" x-show="isCusdis" x-cloak>A Cusdis page's URL is
    whatever the host page passed as <code>data-page-url</code>, and it
    is often empty. Pages that have one keep it; for the rest, an origin
    here resolves the page's path into a permalink, and without one they
    have no URL until you set one by hand.</p>
  <p>
    <label class="inline-check-mr">
      <input type="checkbox" x-model="dryRun"> Dry run (parse + plan only)
    </label>
    <label class="inline-check-mr">
      <input type="checkbox" x-model="includeDeleted"> Include deleted
    </label>
    <label class="inline-check">
      <input type="checkbox" x-model="includeSpam"> Include spam
    </label>
  </p>
  <p class="flex-row">
    <input type="file" aria-label="Import archive file" :accept="accept"
           :disabled="busy"
           @change="onFileChange">
    <button type="button" class="btn" :disabled="runDisabled" @click="runSelected">Run import</button>
    <span class="muted" x-show="hasSelectedFile" x-cloak x-text="selectedFileName"></span>
  </p>
  <p class="muted" x-show="busy" x-cloak>Importing… don't navigate away.</p>
  <pre class="pre-result" x-show="hasResult" x-cloak x-text="resultJson"></pre>
  <p class="text-bad" x-show="hasError" x-cloak x-text="error"></p>
  <p class="muted">Max upload: ${MAX_IMPORT_MB} MB, and a gzipped file must
    also stay under ${MAX_IMPORT_MB} MB once expanded. For larger exports use
    the CLI: <code x-text="cli"></code>.</p>
</div>
`;
};
