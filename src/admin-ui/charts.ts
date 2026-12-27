import type { TimelinePoint } from "../db/queries";
import { escapeHtml } from "./escape";

// Server-rendered inline SVG charts. No JS charting library and no external
// origin, so the strict admin CSP is unaffected. Colors use CSS variables so
// charts re-theme with light/dark automatically.

/** `2026-01-05` → `Jan 5`. Falls back to the raw (escaped) string. */
const tickLabel = (day: string): string => {
	const d = new Date(`${day}T00:00:00Z`);
	return Number.isNaN(d.getTime())
		? escapeHtml(day)
		: d.toLocaleDateString("en-US", {
				month: "short",
				day: "numeric",
				timeZone: "UTC",
			});
};

const axisValue = (v: number): string =>
	Number.isInteger(v) ? String(v) : v.toFixed(1);

/**
 * A responsive bar chart of comments per day. The SVG fills its container
 * width (`preserveAspectRatio="none"`); each bar carries a `<title>` for a
 * native hover tooltip. Axis labels live in HTML around the SVG, not inside
 * the stretched SVG, so text never distorts — the y labels are positioned at
 * the same pixel offsets as the baseline, midline and peak they annotate.
 */
export const barChartSvg = (
	points: TimelinePoint[],
	barHref?: (day: string) => string,
): string => {
	if (points.length === 0)
		return '<div class="muted">No activity in this range.</div>';
	const h = 120;
	const pad = 6;
	const gap = 2;
	const barW = 10;
	const n = points.length;
	const max = Math.max(1, ...points.map((p) => p.count));
	const innerH = h - pad * 2;
	const w = n * barW + (n - 1) * gap;
	const bars = points
		.map((p, i) => {
			const bh = (innerH * p.count) / max;
			const x = i * (barW + gap);
			// Keep a 1px stub for zero days so the baseline reads as data, not a gap.
			const drawn = p.count > 0 ? Math.max(2, bh) : 1;
			const rect = `<rect x="${x.toFixed(1)}" y="${(h - pad - drawn).toFixed(1)}" width="${barW}" height="${drawn.toFixed(1)}" rx="1.5" fill="var(--accent)"${p.count === 0 ? ' opacity="0.25"' : ""}><title>${escapeHtml(p.day)} · ${p.count}</title></rect>`;
			if (barHref && /^\d{4}-\d{2}-\d{2}$/.test(p.day)) {
				const href = escapeHtml(barHref(p.day));
				const label = `${escapeHtml(p.day)}: ${p.count} comment${p.count === 1 ? "" : "s"}`;
				const hit = `<rect x="${x.toFixed(1)}" y="${pad}" width="${barW}" height="${innerH}" fill="transparent"/>`;
				return `<a href="${href}" aria-label="${label}">${hit}${rect}</a>`;
			}
			return rect;
		})
		.join("");
	const midY = pad + innerH / 2;
	const first = points[0];
	const last = points[points.length - 1];
	// Start, middle and end only: more ticks collide once the card narrows.
	const tickIdx = n === 1 ? [0] : n < 5 ? [0, n - 1] : [0, (n - 1) >> 1, n - 1];
	const xTicks = tickIdx
		.map((i) => `<span>${tickLabel(points[i]?.day ?? "")}</span>`)
		.join("");
	return `
<div class="chart-wrap">
  <div class="chart-y chart-y-fixed">
    <span class="chart-y-top">${axisValue(max)}</span>
    <span class="chart-y-mid">${axisValue(max / 2)}</span>
    <span class="chart-y-zero">0</span>
  </div>
  <div class="chart-plot">
    <svg class="chart" viewBox="0 0 ${w} ${h}" width="100%" height="${h}" preserveAspectRatio="none"${barHref ? "" : ' role="img"'} aria-label="Comments per day, ${escapeHtml(first?.day ?? "")} to ${escapeHtml(last?.day ?? "")}, peak ${max} per day">
      <line x1="0" y1="${midY}" x2="${w}" y2="${midY}" stroke="var(--border)" stroke-width="1" stroke-dasharray="3 3"/>
      <line x1="0" y1="${h - pad}" x2="${w}" y2="${h - pad}" stroke="var(--border)" stroke-width="1"/>
      ${bars}
    </svg>
    <div class="chart-x">${xTicks}</div>
  </div>
</div>`;
};
