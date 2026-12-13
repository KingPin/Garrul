/**
 * IIFE entry for the lazily loaded highlighter bundle. The widget loader reads
 * window.__garrulHighlight after this script runs. This file holds the only
 * declaration of that global.
 */
import { HIGHLIGHT_CSS } from "./highlight-styles.gen";
import { highlight } from "./highlighter";

declare global {
	interface Window {
		__garrulHighlight?: (code: string, lang: string) => string | null;
		__garrulHighlightCss?: string;
	}
}

window.__garrulHighlightCss = HIGHLIGHT_CSS;
window.__garrulHighlight = highlight;
