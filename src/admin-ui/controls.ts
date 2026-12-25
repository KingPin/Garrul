import { escapeHtml } from "./escape";

// Shared form-control renderers for the admin UI. They keep the underlying
// native inputs (`name`, `x-model`) byte-identical to the old markup so the
// settings POST contract is unchanged — only the surrounding chrome changes.

// A dot-separated identifier path (e.g. "tab", "flags.comments_enabled"): every
// segment must itself be a valid identifier. A looser `[\w$.]*` body would also
// admit malformed paths like `a..b`, `a.`, or `.a`, which defeat the point.
const SAFE_STATE_VAR = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;
const SAFE_TAB_ID = /^[A-Za-z0-9_-]+$/;

// `model`/`stateVar`/`t.id` are interpolated raw into Alpine *expression*
// strings (x-model / :class / @click), not just HTML text. HTML-escaping them
// is NOT sufficient: the HTML parser decodes entities before Alpine evaluates,
// so an encoded quote would decode back to a real quote and could break out of
// the JS string into an Alpine expression (which runs under script-src
// 'unsafe-eval'). These are always developer-defined constants, so enforce that
// with a strict identifier allowlist — a stray or user-derived value fails
// loudly here instead of injecting silently.
const assertSafeExpr = (label: string, value: string): void => {
	if (!SAFE_STATE_VAR.test(value)) {
		throw new Error(`${label}: unsafe expression ${JSON.stringify(value)}`);
	}
};

export type SwitchOpts = {
	/** Native input `name` (also the settings key). */
	name: string;
	/** Alpine x-model expression, e.g. "flags.comments_enabled". */
	model: string;
	label: string;
	help: string;
	/** Optional settings key to display an "overridden" badge when present in D1. */
	overrideKey?: string;
};

const overrideBadge = (key?: string): string => {
	if (!key) return "";
	if (!SAFE_TAB_ID.test(key)) {
		throw new Error(`overrideBadge: unsafe key ${JSON.stringify(key)}`);
	}
	return ` <span class="pill override-pill" x-show="overridden['${key}']" x-cloak title="Overridden in database (takes precedence over env/default)">overridden</span>`;
};

/**
 * A label + help row with a CSS-only toggle switch. The native checkbox is
 * visually hidden but still drives `name`/`x-model`, so form submission and
 * Alpine state work exactly as a bare checkbox would.
 */
export const renderSwitch = ({ name, model, label, help, overrideKey }: SwitchOpts): string => {
	assertSafeExpr("renderSwitch", model);
	return `
<label class="switch-row">
  <span class="switch">
    <input type="checkbox" name="${escapeHtml(name)}" x-model="${model}">
    <span class="switch-track"><span class="switch-thumb"></span></span>
  </span>
  <span class="field-text">
    <strong>${escapeHtml(label)}${overrideBadge(overrideKey)}</strong>
    <span class="muted">${escapeHtml(help)}</span>
  </span>
</label>`;
};

export type StepperOpts = {
	name: string;
	/** Alpine x-model expression, e.g. "nums.comments_per_page". */
	model: string;
	min: number;
	max: number;
	label: string;
	help: string;
	overrideKey?: string;
};

/**
 * A label + help row with a numeric stepper (− / value / +). The − and +
 * buttons clamp to [min, max] in Alpine; the input keeps the same `name` and
 * `x-model.number` binding as the old bare number input. `model` is interpolated
 * raw into the @click expressions, so it is held to the same identifier
 * allowlist as `renderTabs` (`min`/`max` are numbers and need no guard).
 */
export const renderStepper = ({ name, model, min, max, label, help, overrideKey }: StepperOpts): string => {
	assertSafeExpr("renderStepper", model);
	return `
<div class="field-row">
  <span class="stepper">
    <button type="button" class="stepper-btn" aria-label="Decrease ${escapeHtml(label)}"
            @click="${model} = Math.max(${min}, (Number(${model}) || 0) - 1)">−</button>
    <input type="number" name="${escapeHtml(name)}" min="${min}" max="${max}" step="1"
           x-model.number="${model}">
    <button type="button" class="stepper-btn" aria-label="Increase ${escapeHtml(label)}"
            @click="${model} = Math.min(${max}, (Number(${model}) || 0) + 1)">+</button>
  </span>
  <span class="field-text">
    <strong>${escapeHtml(label)}${overrideBadge(overrideKey)}</strong>
    <span class="muted">${escapeHtml(help)}</span>
  </span>
</div>`;
};

export type SelectOption = { value: string; label: string };

export type SelectOpts = {
	name: string;
	/** Alpine x-model expression, e.g. "strs.default_locale". */
	model: string;
	options: SelectOption[];
	label: string;
	help: string;
	overrideKey?: string;
};

/**
 * A label + help row with a native `<select>`, for settings whose value is one
 * of a fixed set rather than a boolean or a number.
 *
 * Option *values* are escaped as HTML text, not held to the identifier
 * allowlist: unlike `model`, they land in an attribute the browser reads as
 * data, never in an Alpine expression. The server re-checks the submitted value
 * against the same whitelist anyway — a `<select>` constrains a cooperating
 * browser, not the request.
 */
export const renderSelect = ({
	name,
	model,
	options,
	label,
	help,
	overrideKey,
}: SelectOpts): string => {
	assertSafeExpr("renderSelect", model);
	const opts = options
		.map(
			(o) =>
				`<option value="${escapeHtml(o.value)}">${escapeHtml(o.label)}</option>`,
		)
		.join("");
	return `
<div class="field-row">
  <span class="field-control">
    <select name="${escapeHtml(name)}" x-model="${model}">${opts}</select>
  </span>
  <span class="field-text">
    <strong>${escapeHtml(label)}${overrideBadge(overrideKey)}</strong>
    <span class="muted">${escapeHtml(help)}</span>
  </span>
</div>`;
};

export type TextareaOpts = {
	name: string;
	/** Alpine x-model expression, e.g. "texts.spam_blocklist". */
	model: string;
	label: string;
	/** Help copy, rendered as HTML — callers pass their own escaped markup. */
	help: string;
	rows: number;
	maxlength: number;
	placeholder?: string;
	overrideKey?: string;
};

/**
 * A label + help block with a full-width monospace textarea beneath it, for
 * settings whose value is free-form multi-line text.
 *
 * Stacked rather than laid out as a `field-row` like the other controls: the
 * values here run to thousands of characters, and a box squeezed into the
 * narrow control column would show about one line of it.
 *
 * `help` is interpolated as raw HTML so callers can mark up terms and examples
 * (`<code>`), which is most of what makes this kind of setting legible; every
 * caller is a developer-authored constant in this directory. `maxlength` is a
 * courtesy stop for a cooperating browser — the server re-checks the length.
 */
export const renderTextarea = ({
	name,
	model,
	label,
	help,
	rows,
	maxlength,
	placeholder,
	overrideKey,
}: TextareaOpts): string => {
	assertSafeExpr("renderTextarea", model);
	const ph = placeholder ? ` placeholder="${escapeHtml(placeholder)}"` : "";
	return `
<div class="field-stack">
  <span class="field-text">
    <strong>${escapeHtml(label)}${overrideBadge(overrideKey)}</strong>
    <span class="muted">${help}</span>
  </span>
  <textarea name="${escapeHtml(name)}" x-model="${model}" rows="${rows}"
            maxlength="${maxlength}" spellcheck="false"${ph}
            style="width:100%;font-family:ui-monospace,monospace"></textarea>
</div>`;
};

export type TabDef = { id: string; label: string };

/**
 * A tab strip bound to an Alpine state property. `stateVar` is the property on
 * the surrounding x-data scope that holds the active tab id (e.g. "tab").
 */
export const renderTabs = (stateVar: string, tabs: TabDef[]): string => {
	assertSafeExpr("renderTabs", stateVar);
	const ids = tabs.map((t) => {
		if (!SAFE_TAB_ID.test(t.id)) {
			throw new Error(`renderTabs: unsafe tab id ${JSON.stringify(t.id)}`);
		}
		return t.id;
	});
	const buttons = tabs
		.map((t, i) => {
			const nextId = ids[(i + 1) % ids.length] as string;
			const prevId = ids[(i - 1 + ids.length) % ids.length] as string;
			const firstId = ids[0] as string;
			const lastId = ids[ids.length - 1] as string;
			return `
  <button type="button" class="tab" role="tab"
          id="tab-${t.id}" aria-controls="panel-${t.id}"
          :class="${stateVar} === '${t.id}' && 'active'"
          :aria-selected="${stateVar} === '${t.id}'"
          :tabindex="${stateVar} === '${t.id}' ? 0 : -1"
          @keydown.arrow-right.prevent="${stateVar} = '${nextId}'; document.getElementById('tab-${nextId}')?.focus()"
          @keydown.arrow-left.prevent="${stateVar} = '${prevId}'; document.getElementById('tab-${prevId}')?.focus()"
          @keydown.home.prevent="${stateVar} = '${firstId}'; document.getElementById('tab-${firstId}')?.focus()"
          @keydown.end.prevent="${stateVar} = '${lastId}'; document.getElementById('tab-${lastId}')?.focus()"
          @click="${stateVar} = '${t.id}'">${escapeHtml(t.label)}</button>`;
		})
		.join("");
	return `<div class="tabs" role="tablist">${buttons}</div>`;
};
