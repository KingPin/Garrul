/**
 * IIFE entry for the lazily loaded upload bundle. The widget reads
 * window.__garrulImagePrep after this script runs. This file holds the only
 * declaration of that global.
 */
import { type PrepResult, prepareImage } from "./image-prep";

declare global {
	interface Window {
		__garrulImagePrep?: (
			file: File,
			opts: { maxEdge: number; maxBytes: number },
		) => Promise<PrepResult>;
	}
}

window.__garrulImagePrep = prepareImage;
