import { escapeHtml } from "./escape";

const SAFE_STATE_VAR = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;
const SAFE_TAB_ID = /^[A-Za-z0-9_-]+$/;

const assertSafeExpr = (label: string, value: string): void => {
	if (!SAFE_STATE_VAR.test(value)) {
		throw new Error(`${label}: unsafe expression ${JSON.stringify(value)}`);
	}
};

const fieldIdFor = (name: string): string =>
	`setting-${name.replace(/[^A-Za-z0-9_-]/g, "-")}`;

export type SwitchOpts = {
	name: string;
	model: string;
	label: string;
	help: string;
	overrideKey?: string;
};

const overrideBadge = (key?: string, label?: string): string => {
	if (!key) return "";
	if (!SAFE_TAB_ID.test(key)) {
		throw new Error(`overrideBadge: unsafe key ${JSON.stringify(key)}`);
	}
	const aria = label ? ` aria-label="Reset ${escapeHtml(label)}"` : "";
	return ` <span class="pill override-pill" x-show="isOverridden('${key}')" x-cloak title="Overridden in database (takes precedence over env/default)">overridden</span> <button type="button" class="link-btn fs-xs" x-show="isOverridden('${key}')" x-cloak :disabled="busy" data-reset-key="${key}"${aria} @click="resetOne">reset</button>`;
};

export const renderSwitch = ({ name, model, label, help, overrideKey }: SwitchOpts): string => {
	assertSafeExpr("renderSwitch", model);
	return `
<label class="switch-row">
  <span class="switch">
    <input type="checkbox" name="${escapeHtml(name)}" x-model="${model}">
    <span class="switch-track"><span class="switch-thumb"></span></span>
  </span>
  <span class="field-text">
    <strong>${escapeHtml(label)}${overrideBadge(overrideKey, label)}</strong>
    <span class="muted">${escapeHtml(help)}</span>
  </span>
</label>`;
};

export type StepperOpts = {
	name: string;
	model: string;
	min: number;
	max: number;
	label: string;
	help: string;
	overrideKey?: string;
};

export const renderStepper = ({ name, model, min, max, label, help, overrideKey }: StepperOpts): string => {
	assertSafeExpr("renderStepper", model);
	const key = escapeHtml(name);
	const id = fieldIdFor(name);
	return `
<div class="field-row">
  <span class="stepper">
    <button type="button" class="stepper-btn" aria-label="Decrease ${escapeHtml(label)}"
            data-key="${key}" data-min="${min}" @click="stepDown">−</button>
    <input id="${id}" type="number" name="${key}" min="${min}" max="${max}" step="1"
           x-model.number="${model}">
    <button type="button" class="stepper-btn" aria-label="Increase ${escapeHtml(label)}"
            data-key="${key}" data-max="${max}" @click="stepUp">+</button>
  </span>
  <span class="field-text">
    <label for="${id}"><strong>${escapeHtml(label)}${overrideBadge(overrideKey, label)}</strong></label>
    <span class="muted">${escapeHtml(help)}</span>
  </span>
</div>`;
};

export type SelectOption = { value: string; label: string };

export type SelectOpts = {
	name: string;
	model: string;
	options: SelectOption[];
	label: string;
	help: string;
	overrideKey?: string;
};

export const renderSelect = ({
	name,
	model,
	options,
	label,
	help,
	overrideKey,
}: SelectOpts): string => {
	assertSafeExpr("renderSelect", model);
	const id = fieldIdFor(name);
	const opts = options
		.map(
			(o) =>
				`<option value="${escapeHtml(o.value)}">${escapeHtml(o.label)}</option>`,
		)
		.join("");
	return `
<div class="field-row">
  <span class="field-control">
    <select id="${id}" name="${escapeHtml(name)}" x-model="${model}">${opts}</select>
  </span>
  <span class="field-text">
    <label for="${id}"><strong>${escapeHtml(label)}${overrideBadge(overrideKey, label)}</strong></label>
    <span class="muted">${escapeHtml(help)}</span>
  </span>
</div>`;
};

export type TextareaOpts = {
	name: string;
	model: string;
	label: string;
	help: string;
	rows: number;
	maxlength: number;
	placeholder?: string;
	overrideKey?: string;
};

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
	const id = fieldIdFor(name);
	const ph = placeholder ? ` placeholder="${escapeHtml(placeholder)}"` : "";
	return `
<div class="field-stack">
  <span class="field-text">
    <label for="${id}"><strong>${escapeHtml(label)}${overrideBadge(overrideKey, label)}</strong></label>
    <span class="muted">${help}</span>
  </span>
  <textarea id="${id}" name="${escapeHtml(name)}" x-model="${model}" rows="${rows}"
            maxlength="${maxlength}" spellcheck="false"${ph}
            class="textarea-mono"></textarea>
</div>`;
};

export type TabDef = { id: string; label: string };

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
          data-tab="${t.id}" data-next="${nextId}" data-prev="${prevId}"
          data-first="${firstId}" data-last="${lastId}"
          :class="${stateVar} === '${t.id}' && 'active'"
          :aria-selected="${stateVar} === '${t.id}'"
          :tabindex="${stateVar} === '${t.id}' ? 0 : -1"
          @keydown="onTabKeydown"
          @click="selectTabFromEl">${escapeHtml(t.label)}</button>`;
		})
		.join("");
	return `<div class="tabs" role="tablist">${buttons}</div>`;
};
