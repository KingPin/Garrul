import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	buildSecretsEnv,
	buildDevVars,
	buildSecretsRequired,
	buildSecretsPointer,
	buildMustEditBanner,
	buildSetupPrompts,
	buildSetupGenerated,
	buildSetupVarPrompts,
	buildKvNamespaceBlocks,
	buildSetupKvCreates,
	buildD1Blocks,
	buildSetupD1Creates,
	buildAnalyticsBlocks,
	buildConfigTable,
	checkVarCoverage,
	checkMustEditVars,
} from "../scripts/build-config";
import { diffKv } from "../scripts/upgrade/drift";
import { loadLocal } from "../scripts/upgrade/manifest";
import { parseBindings, readBindingsSource } from "../scripts/bindings";
import {
	SECRETS,
	VARS,
	MUST_EDIT_VARS,
	REQUIRED_SECRET_NAMES,
	GENERATED_SECRET_NAMES,
	type ConfigEntry,
} from "../scripts/config-registry";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string): string => readFileSync(join(REPO_ROOT, rel), "utf8");

describe("secrets.example.env safety", () => {
	// The reason the template is dotenv rather than JSON. `wrangler secret
	// bulk` accepts an empty string as a real value, so an uncommented
	// `TURNSTILE_SECRET=` would overwrite a live secret with "". With every
	// line commented, an unedited copy parses to {} and wrangler refuses the
	// file outright — verified against wrangler 4.115.0.
	it("emits no uncommented assignment", () => {
		const offenders = buildSecretsEnv()
			.split("\n")
			.filter((line) => /^[^#]*=/.test(line));
		expect(offenders).toEqual([]);
	});

	it("keeps the committed template in that state", () => {
		const offenders = read("secrets.example.env")
			.split("\n")
			.filter((line) => /^[^#]*=/.test(line));
		expect(offenders).toEqual([]);
	});

	// setup.sh pipes `openssl rand` straight into `wrangler secret put` for
	// these, so they never touch disk. Listing them would invite an operator
	// to undo that.
	it("omits the secrets setup.sh generates in-stream", () => {
		const env = buildSecretsEnv();
		for (const name of GENERATED_SECRET_NAMES) {
			expect(env).not.toMatch(new RegExp(`^#\\s*${name}=`, "m"));
		}
		expect(GENERATED_SECRET_NAMES.length).toBeGreaterThan(0);
	});

	it("lists every other secret exactly once", () => {
		const env = buildSecretsEnv();
		for (const e of SECRETS) {
			if (e.generate) continue;
			const hits = env.match(new RegExp(`^# ${e.name}=$`, "gm")) ?? [];
			expect(hits, e.name).toHaveLength(1);
		}
	});

	it("never lists a var", () => {
		const env = buildSecretsEnv();
		for (const e of VARS) {
			expect(env, e.name).not.toMatch(new RegExp(`\\b${e.name}=`));
		}
	});
});

describe(".dev.vars.example", () => {
	// Inverse of the rule above: `.dev.vars` is read wholesale by
	// `wrangler dev`, so blanking a local placeholder costs nothing and
	// uncommented lines save the operator a step.
	it("assigns every secret, including the generated pair", () => {
		const devVars = buildDevVars();
		for (const e of SECRETS) {
			expect(devVars, e.name).toMatch(new RegExp(`^${e.name}="`, "m"));
		}
	});

	// A var's home is wrangler.toml, so one reaching this file is normally a
	// generator bug. The exception is deliberate and narrow: a var whose
	// shipped production default makes a local clone non-functional gets a
	// `devPlaceholder`, and `.dev.vars` beating `[vars]` under `wrangler dev`
	// is what lets the override work. Opt-in only — the rule still holds for
	// every var that has not declared one.
	it("assigns only the vars that declare a devPlaceholder", () => {
		const devVars = buildDevVars();
		for (const e of VARS) {
			const assigned = new RegExp(`^${e.name}=`, "m");
			if (e.devPlaceholder != null) {
				expect(devVars, e.name).toMatch(assigned);
			} else {
				expect(devVars, e.name).not.toMatch(assigned);
			}
		}
	});

	// The override is a local-only lie about a production setting, so it has
	// to say why it is here — otherwise the next reader deletes it, or worse,
	// copies it to a deployed instance.
	it("explains every var override", () => {
		const devVars = buildDevVars();
		for (const e of VARS) {
			if (e.devPlaceholder == null) continue;
			expect(e.devHint, e.name).toBeTruthy();
			for (const line of (e.devHint ?? "").split("\n")) {
				expect(devVars, e.name).toContain(`# ${line}`);
			}
		}
	});

	// ENV specifically: without it, `wrangler.example.toml`'s ENV =
	// "production" plus its placeholder ALLOWED_ORIGINS make src/lib/cors.ts
	// reject every /api/* call from localhost, so the quickstart in README.md
	// boots a server whose widget can never load.
	it('ships ENV="dev" so the local quickstart actually serves the widget', () => {
		expect(buildDevVars()).toMatch(/^ENV="dev"$/m);
	});

	// `hint` answers "where do I get the real credential", which is the wrong
	// instruction for an entry whose devPlaceholder is a purpose-built test
	// value. Turnstile is the case that motivated devHint: the file ships
	// Cloudflare's "always passes" keys, so pointing local dev at the dashboard
	// invites someone to paste production keys over them.
	it("prefers devHint over hint where one is set", () => {
		const devVars = buildDevVars();
		for (const e of SECRETS) {
			if (!e.devHint) continue;
			for (const line of e.devHint.split("\n")) {
				expect(devVars, e.name).toContain(`# ${line}`);
			}
			expect(devVars, e.name).not.toContain(`# ${e.hint}\n${e.name}=`);
		}
	});

	it("keeps the Turnstile testing-key guidance", () => {
		const devVars = buildDevVars();
		expect(devVars).toContain(
			"https://developers.cloudflare.com/turnstile/troubleshooting/testing/",
		);
		expect(devVars).not.toMatch(
			/dash\.cloudflare\.com.*\nTURNSTILE_SITE_KEY=/,
		);
	});
});

describe("wrangler.example.toml regions", () => {
	it("names only the always-required secrets", () => {
		const block = buildSecretsRequired();
		const list = /required = \[(.*)\]/.exec(block)?.[1] ?? "";
		const names = list.split(", ").map((s) => s.replaceAll('"', ""));
		expect(names).toEqual(REQUIRED_SECRET_NAMES);
		// Listing the optional per-provider credentials would hard-fail the
		// deploy of every install that deliberately doesn't set them.
		expect(names).not.toContain("GH_CLIENT_ID");
	});

	// The block must ship inert. Declaring a `[secrets]` table makes
	// `wrangler dev` bind only `required` + [vars] out of .dev.vars and drop
	// the rest with no warning (getVarsForDev, wrangler 4.115.0), which would
	// cost local dev all 19 optional secrets. Uncommenting is an opt-in for
	// deploy-only configs, so nothing generated may leave TOML at column 0.
	it("emits the table commented out", () => {
		const active = buildSecretsRequired()
			.split("\n")
			.filter((line) => !line.startsWith("#"));
		expect(active).toEqual([]);
	});

	it("keeps the committed template in that state", () => {
		const toml = read("wrangler.example.toml");
		expect(toml).not.toMatch(/^\[secrets\]$/m);
		expect(toml).not.toMatch(/^required = \[/m);
	});

	it("points at both the bulk and one-at-a-time paths", () => {
		const pointer = buildSecretsPointer();
		expect(pointer).toContain("wrangler secret bulk secrets.env");
		expect(pointer).toContain("wrangler secret put <NAME>");
	});

	it("is the state the committed file is in", () => {
		const toml = read("wrangler.example.toml");
		expect(toml).toContain(buildSecretsRequired());
		expect(toml).toContain(buildSecretsPointer());
	});
});

describe("setup.sh prompt lists", () => {
	// The gap that motivated generating these: setup.sh hand-listed 16 of the
	// 23 secrets, so CF_API_TOKEN, SPAM_FORM_TS_SECRET, AKISMET_*, TELEGRAM_*
	// and GITHUB_TOKEN were never prompted for on a fresh install.
	it("covers every secret across both regions", () => {
		const both = `${buildSetupGenerated()}\n${buildSetupPrompts()}`;
		for (const e of SECRETS) {
			expect(both, e.name).toMatch(new RegExp(`\\b${e.name}\\b`));
		}
	});

	it("streams the generated secrets and prompts for nothing else", () => {
		const generated = buildSetupGenerated();
		expect(
			generated.match(/^put_random_secret /gm) ?? [],
		).toHaveLength(GENERATED_SECRET_NAMES.length);
		expect(generated).not.toMatch(/put_secret\b/);
	});

	it("never asks for a generated secret in the interactive branch", () => {
		const prompts = buildSetupPrompts();
		for (const name of GENERATED_SECRET_NAMES) {
			expect(prompts, name).not.toMatch(new RegExp(`\\b${name}\\b`));
		}
	});

	it("collapses a declared pair into a single prompt", () => {
		const prompts = buildSetupPrompts();
		expect(prompts).toContain('put_secret_pair "GitHub OAuth" ');
		expect(prompts).toMatch(
			/GH_CLIENT_ID "Client ID" GH_CLIENT_SECRET "Client secret"$/m,
		);
		expect(prompts).toMatch(/^\tput_secret AKISMET_API_KEY /m);
	});

	// wrangler's own prompt never names the field, so setup.sh has to. An
	// unlabelled half would fall back to the bare env name, which a reader
	// cannot map to the provider's dashboard.
	it("labels both halves of every pair", () => {
		for (const e of SECRETS) {
			if (!e.pairWith) continue;
			const partner = SECRETS.find((p) => p.name === e.pairWith);
			expect(e.field, e.name).toBeTruthy();
			expect(partner?.field, e.pairWith).toBeTruthy();
		}
	});

	// Group size used to stand in for `pairWith`, which got Telegram wrong:
	// the two are independently useful (bot token alone enables outbound
	// notifications; the webhook secret is only for inbound commands), so
	// answering yes forced both `wrangler secret put` prompts with no way to
	// skip one, and only the first hint was ever shown.
	it("does not pair a two-entry group that declares no pairing", () => {
		const prompts = buildSetupPrompts();
		expect(prompts).not.toContain('put_secret_pair "Telegram operator bot"');
		expect(prompts).toMatch(/^\tput_secret TELEGRAM_BOT_TOKEN /m);
		expect(prompts).toMatch(/^\tput_secret TELEGRAM_WEBHOOK_SECRET /m);
	});

	it("shows each unpaired secret its own hint", () => {
		const prompts = buildSetupPrompts();
		for (const e of SECRETS) {
			if (e.generate || e.pairWith) continue;
			const paired = SECRETS.some((p) => p.pairWith === e.name);
			if (paired) continue;
			expect(prompts, e.name).toContain(`put_secret ${e.name} `);
		}
	});

	it("rejects a pairWith that names no secret in the group", () => {
		// A typo here would silently drop the partner's prompt, so it has to be
		// a build-time failure rather than a quietly shorter setup.sh.
		const broken: ConfigEntry[] = [
			{
				name: "A_ID",
				kind: "secret",
				required: false,
				group: "Example",
				hint: "h",
				description: "d",
				pairWith: "A_SECRET_TYPO",
				addedIn: "1.0.0",
			},
			{
				name: "A_SECRET",
				kind: "secret",
				required: false,
				group: "Example",
				hint: "h",
				description: "d",
				addedIn: "1.0.0",
			},
		];
		expect(() => buildSetupPrompts("\t", broken)).toThrow(
			/not a secret in group/,
		);
	});

	it("escapes quotes in hints so the script still parses", () => {
		// AKISMET_API_KEY's hint contains a literal `"akismet"`.
		expect(buildSetupPrompts()).toContain('\\"akismet\\"');
	});

	it("is the state the committed script is in", () => {
		const setup = read("scripts/setup.sh");
		expect(setup).toContain(buildSetupPrompts());
		expect(setup).toContain(buildSetupGenerated());
	});
});

describe("mustEdit vars in the template banner", () => {
	// This list was hardcoded ("ALLOWED_ORIGINS, ADMIN_EMAILS, route pattern")
	// with no flag to generate it from, so a newly added placeholder var would
	// go unmentioned with config:check green — the drift #42 set out to close.
	it("names every mustEdit var with its hint, in registry order", () => {
		const banner = buildMustEditBanner();
		const order = MUST_EDIT_VARS.map((e) => banner.indexOf(e.name));
		for (const [i, at] of order.entries()) {
			expect(at, MUST_EDIT_VARS[i]?.name).toBeGreaterThan(-1);
		}
		expect(order).toEqual([...order].sort((a, b) => a - b));
	});

	it("mentions no var that isn't flagged mustEdit", () => {
		const banner = buildMustEditBanner();
		for (const e of VARS) {
			if (e.mustEdit) continue;
			expect(banner, e.name).not.toMatch(new RegExp(`\\b${e.name}\\b`));
		}
	});

	// A `mustEdit` var that ships commented out leaves the operator's copied
	// wrangler.toml without the setting at all — no ALLOWED_ORIGINS means every
	// embed and every state-changing POST is rejected, with nothing in the file
	// to suggest why.
	it("requires an uncommented assignment in the template", () => {
		expect(checkMustEditVars(read("wrangler.example.toml"))).toEqual([]);
	});

	it("flags a mustEdit var the template only mentions in a comment", () => {
		const lines = MUST_EDIT_VARS.map((e) => `${e.name} = "x"`).join("\n");
		expect(checkMustEditVars(`[vars]\n${lines}\n`)).toEqual([]);
		const commented = lines
			.split("\n")
			.map((l, i) => (i === 0 ? `# ${l}` : l))
			.join("\n");
		const problems = checkMustEditVars(`[vars]\n${commented}\n`);
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain(MUST_EDIT_VARS[0]?.name as string);
	});

	// Both checks are about the base config an operator deploys. An assignment
	// under a per-environment override does not put the var in the wrangler.toml
	// they copy, so it must not satisfy either check.
	it("ignores an assignment outside the [vars] table", () => {
		const [first, ...rest] = MUST_EDIT_VARS;
		const inVars = rest.map((e) => `${e.name} = "x"`).join("\n");
		const toml = [
			"[vars]",
			inVars,
			"",
			"[env.staging.vars]",
			`${first?.name} = "x"`,
		].join("\n");
		const problems = checkMustEditVars(toml);
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain(first?.name as string);
		// checkVarCoverage reads the same slice, so it agrees.
		expect(checkVarCoverage(toml).some((p) => p.includes(first?.name as string))).toBe(true);
	});

	it("refuses a template with no [vars] table rather than passing it", () => {
		// Silently returning "no problems" for a file it could not find the
		// table in is how a check stops checking.
		expect(() => checkMustEditVars("[triggers]\ncrons = []\n")).toThrow(
			/no \[vars\] table/,
		);
	});
});

describe("setup.sh var prompts", () => {
	it("prompts for every mustEdit var and nothing else", () => {
		const named = [...buildSetupVarPrompts().matchAll(/^\tprompt_var (\w+) /gm)].map(
			(m) => m[1],
		);
		expect(named).toEqual(MUST_EDIT_VARS.map((e) => e.name));
	});

	// prompt_var defaults OAUTH_CALLBACK_BASE to the PUBLIC_BASE_URL answer, so
	// a registry reshuffle that asked for it first would default to nothing.
	it("asks for PUBLIC_BASE_URL before OAUTH_CALLBACK_BASE", () => {
		const prompts = buildSetupVarPrompts();
		expect(prompts.indexOf("prompt_var PUBLIC_BASE_URL ")).toBeLessThan(
			prompts.indexOf("prompt_var OAUTH_CALLBACK_BASE "),
		);
	});

	it("emits nothing executable but prompt_var", () => {
		const offenders = buildSetupVarPrompts()
			.split("\n")
			.filter((line) => !/^\t(#|prompt_var )/.test(line));
		expect(offenders).toEqual([]);
	});

	it("is the state the committed script is in", () => {
		expect(read("scripts/setup.sh")).toContain(buildSetupVarPrompts());
	});
});

describe("KV binding lists", () => {
	// KV fields are typed `KVNamespace`, not `string`, so they are deliberately
	// NOT registry entries — the parity assertion requires the registry to be
	// exactly the `string` fields. src/index.ts is their source of truth.
	const kv = parseBindings(readBindingsSource(REPO_ROOT)).kv;
	const requiredKv = kv.filter((k) => k.required);

	it("has a binding to generate from", () => {
		// Guards the tests below: a parser that silently returned [] would make
		// every "one per binding" assertion vacuously true.
		expect(kv.length).toBeGreaterThan(0);
		expect(requiredKv.length).toBeGreaterThan(0);
	});

	it("calls create_kv once per required KVNamespace field", () => {
		const calls = buildSetupKvCreates("", kv)
			.split("\n")
			.filter((l) => l.startsWith("create_kv "))
			.map((l) => l.replace("create_kv ", ""));
		expect(calls).toEqual(requiredKv.map((k) => k.binding));
	});

	it("leaves no create_kv call outside the generated region", () => {
		const setup = read("scripts/setup.sh");
		const region = setup.slice(
			setup.indexOf("# BEGIN:kv-bindings"),
			setup.indexOf("# END:kv-bindings"),
		);
		// The two in create_kv's own body are the definition and its error
		// message, not calls — count call sites at column 0 instead.
		const callSites = (setup.match(/^create_kv .*/gm) ?? []).length;
		expect(callSites).toBe(requiredKv.length);
		expect((region.match(/^create_kv .*/gm) ?? []).length).toBe(callSites);
	});

	it("emits one TOML block per required binding, each with the placeholder", () => {
		const toml = buildKvNamespaceBlocks(kv);
		expect((toml.match(/^\[\[kv_namespaces\]\]$/gm) ?? []).length).toBe(
			requiredKv.length,
		);
		// One placeholder per block — a stray extra would be picked up by
		// whichever set_kv_id call ran last and look like success.
		expect(
			(toml.match(/PASTE_FROM_WRANGLER_KV_CREATE/g) ?? []).length,
		).toBe(requiredKv.length);
		for (const { binding } of requiredKv) {
			expect(toml, binding).toContain(`binding = "${binding}"`);
		}
	});

	it("omits optional KV bindings (RATE_LIMITS) from setup.sh and wrangler.example.toml while keeping them non-required in the manifest", () => {
		const optional = kv.filter((k) => !k.required).map((k) => k.binding);
		expect(optional).toContain("RATE_LIMITS");
		const setup = read("scripts/setup.sh");
		const toml = read("wrangler.example.toml");
		for (const binding of optional) {
			expect(setup).not.toContain(`create_kv ${binding}`);
			expect(toml).not.toContain(`binding = "${binding}"`);
		}
		const manifest = loadLocal(REPO_ROOT);
		if (!manifest) throw new Error("expected release-manifest.json");
		for (const binding of optional) {
			expect(manifest.kvNamespaces.find((k) => k.binding === binding)).toMatchObject({
				binding,
				required: false,
			});
		}
		// Fresh setup (3 required KVs) and existing upgrade (with RATE_LIMITS) both pass drift checks.
		const fresh = requiredKv.map((k) => k.binding);
		expect(diffKv(fresh, manifest.kvNamespaces)).toEqual({ missing: [], extra: [] });
		expect(diffKv([...fresh, ...optional], manifest.kvNamespaces)).toEqual({
			missing: [],
			extra: [],
		});
	});

	it("emits the blocks as live TOML, not commented out", () => {
		// Unlike the secrets-required region, which must stay commented.
		for (const line of buildKvNamespaceBlocks(kv).split("\n")) {
			if (line === "" || line.startsWith("#")) continue;
			expect(line).toMatch(/^(\[\[kv_namespaces\]\]|binding = |id = )/);
		}
	});

	it("is the state the committed files are in", () => {
		expect(read("scripts/setup.sh")).toContain(buildSetupKvCreates("", kv));
		expect(read("wrangler.example.toml")).toContain(
			buildKvNamespaceBlocks(kv),
		);
	});

	it("grows both lists when a required namespace is added to Bindings", () => {
		const grown = [...kv, { binding: "FUTURE_CACHE", required: true }];
		expect(buildSetupKvCreates("", grown)).toContain("create_kv FUTURE_CACHE");
		expect(buildKvNamespaceBlocks(grown)).toContain(
			'binding = "FUTURE_CACHE"',
		);
	});
});

describe("D1 and Analytics binding lists", () => {
	// Same reasoning as the KV lists: `D1Database` and `AnalyticsEngineDataset`
	// are not `string`, so they are not registry entries. These two were left
	// hand-maintained when the KV lists were generated — `garrul-db` was spelled
	// out in setup.sh and in the template, against a type nothing checked.
	const { d1, analytics } = parseBindings(readBindingsSource(REPO_ROOT));

	it("has bindings to generate from", () => {
		expect(d1.length).toBeGreaterThan(0);
		expect(analytics.length).toBeGreaterThan(0);
	});

	it("calls create_d1 once per D1Database field, with its database name", () => {
		const calls = buildSetupD1Creates("", d1)
			.split("\n")
			.filter((l) => l.startsWith("create_d1 "));
		expect(calls).toEqual(
			d1.map((e) => `create_d1 ${e.binding} ${e.databaseName}`),
		);
	});

	it("leaves no create_d1 call outside the generated region", () => {
		const setup = read("scripts/setup.sh");
		const region = setup.slice(
			setup.indexOf("# BEGIN:d1-bindings"),
			setup.indexOf("# END:d1-bindings"),
		);
		const callSites = (setup.match(/^create_d1 .*/gm) ?? []).length;
		expect(callSites).toBe(d1.length);
		expect((region.match(/^create_d1 .*/gm) ?? []).length).toBe(callSites);
	});

	it("emits one TOML block per D1 binding, each with the placeholder", () => {
		const toml = buildD1Blocks(d1);
		expect((toml.match(/^\[\[d1_databases\]\]$/gm) ?? []).length).toBe(
			d1.length,
		);
		expect((toml.match(/PASTE_FROM_WRANGLER_D1_CREATE/g) ?? []).length).toBe(
			d1.length,
		);
		for (const e of d1) {
			expect(toml, e.binding).toContain(`binding = "${e.binding}"`);
			expect(toml, e.binding).toContain(
				`database_name = "${e.databaseName}"`,
			);
		}
	});

	it("emits one commented-out block per Analytics binding, with its dataset", () => {
		const toml = buildAnalyticsBlocks(analytics);
		expect(
			(toml.match(/^# \[\[analytics_engine_datasets\]\]$/gm) ?? []).length,
		).toBe(analytics.length);
		for (const e of analytics) {
			expect(toml, e.binding).toContain(`# binding = "${e.binding}"`);
			expect(toml, e.binding).toContain(`# dataset = "${e.dataset}"`);
		}
	});

	// Opt-in: a live block makes a fresh account's first deploy fail with 10089.
	it("ships the analytics blocks commented out", () => {
		expect(
			buildAnalyticsBlocks(analytics)
				.split("\n")
				.filter((l) => l.startsWith("[[")),
		).toEqual([]);
	});

	// A dataset is created implicitly on first write, so there is nothing for
	// setup.sh to create and no id to paste — the region must not imply one.
	it("promises no setup.sh id for the analytics blocks", () => {
		expect(buildAnalyticsBlocks(analytics)).not.toContain("setup.sh");
		expect(buildAnalyticsBlocks(analytics)).not.toContain("PASTE_FROM");
	});

	it("emits the D1 blocks as live TOML, not commented out", () => {
		for (const line of buildD1Blocks(d1).split("\n")) {
			if (line === "" || line.startsWith("#")) continue;
			expect(line).toMatch(
				/^(\[\[d1_databases\]\]|\[\[analytics_engine_datasets\]\]|binding = |database_name = |database_id = |dataset = )/,
			);
		}
	});

	it("is the state the committed files are in", () => {
		expect(read("scripts/setup.sh")).toContain(buildSetupD1Creates("", d1));
		expect(read("wrangler.example.toml")).toContain(buildD1Blocks(d1));
		expect(read("wrangler.example.toml")).toContain(
			buildAnalyticsBlocks(analytics),
		);
	});

	// The drift this closes: `garrul-db` used to be typed by hand into
	// create_d1's body and the template, so a rename reached neither.
	it("carries a renamed database through to both files", () => {
		const renamed = [{ binding: "DB", databaseName: "garrul-prod" }];
		expect(buildSetupD1Creates("", renamed)).toContain("create_d1 DB garrul-prod");
		expect(buildD1Blocks(renamed)).toContain('database_name = "garrul-prod"');
	});

	it("grows every list when a binding is added to Bindings", () => {
		expect(
			buildSetupD1Creates("", [
				...d1,
				{ binding: "ARCHIVE", databaseName: "archive" },
			]),
		).toContain("create_d1 ARCHIVE archive");
		expect(
			buildAnalyticsBlocks([
				...analytics,
				{ binding: "SLOW_LOG", dataset: "garrul_slow" },
			]),
		).toContain('binding = "SLOW_LOG"');
	});
});

describe("AGENTS-OPERATE §5 table", () => {
	it("has one row per registry entry", () => {
		const table = buildConfigTable();
		for (const e of [...SECRETS, ...VARS]) {
			expect(table, e.name).toContain(`| \`${e.name}\` | ${e.kind} |`);
		}
	});

	it("is the state the committed file is in", () => {
		expect(read("AGENTS-OPERATE.md")).toContain(buildConfigTable());
	});
});

describe("wrangler.example.toml [vars] coverage", () => {
	// That block stays hand-written — it carries multi-paragraph operator
	// prose a one-line hint can't reproduce — so coverage is all we enforce.
	it("mentions every registry var", () => {
		expect(checkVarCoverage(read("wrangler.example.toml"))).toEqual([]);
	});

	it("flags a var the template forgot", () => {
		const problems = checkVarCoverage("[vars]\nENV = \"production\"\n");
		expect(problems.length).toBe(VARS.length - 1);
		expect(problems.join("\n")).toContain("VOTING_ENABLED");
		expect(problems.join("\n")).not.toContain("ENV never mentions");
	});

	it("accepts a commented-out var", () => {
		const lines = VARS.map((e) => `# ${e.name} = "x"`).join("\n");
		expect(checkVarCoverage(`[vars]\n${lines}\n`)).toEqual([]);
	});
});
