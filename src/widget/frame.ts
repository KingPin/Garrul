/**
 * The static iframe shell's script: public/embed/frame.js, loaded by
 * public/embed/index.html at `/embed/?slug=…`. Static Assets serves both
 * without running the Worker, so an iframe pageview costs only the widget's
 * own API calls.
 *
 * It does in the browser what src/routes/embed-iframe.ts does on the server
 * for `/embed/<slug>`: resolve the query through frameConfig, write the mount
 * element, load embed.js, and report the content height to the parent. The
 * allowlist and locale list are baked in at build time (scripts/build-embed.ts);
 * the page's CSP, from the same build, is what actually pins who may frame it.
 */
import { frameConfig } from "./frame-config";

declare const __GARRUL_FRAME_ENV__: {
	allowed: string[];
	locales: string[];
	dev: boolean;
};

const q = new URLSearchParams(location.search);
const cfg = frameConfig(q.get("slug") ?? "", q, location.origin, __GARRUL_FRAME_ENV__);

if (!cfg) {
	document.body.textContent = "invalid slug";
} else {
	const root = document.documentElement;
	root.lang = cfg.docLang;
	root.style.colorScheme = cfg.theme === "auto" ? "light dark" : cfg.theme;

	const host = document.createElement("div");
	host.id = "garrul";
	for (const [k, v] of cfg.data) host.setAttribute(`data-${k}`, v);
	document.body.append(host);

	const script = document.createElement("script");
	script.src = `${location.origin}/embed.js`;
	document.body.append(script);

	const parentOrigin = cfg.parentOrigin;
	if (window.parent !== window && parentOrigin) {
		let lastHeight = 0;
		const post = () => {
			// Measure document.body rather than documentElement: documentElement.scrollHeight
			// floors at the current iframe viewport height, blocking shrink-back when
			// threads or panels collapse.
			const h = document.body.scrollHeight;
			if (h === lastHeight) return;
			lastHeight = h;
			window.parent.postMessage({ type: "garrul:height", height: h }, parentOrigin);
		};
		// ResizeObserver on document.body tracks widget growth and shrink-back inside
		// the host element; a light-DOM MutationObserver cannot observe Shadow DOM.
		new ResizeObserver(post).observe(document.body);
		window.addEventListener("load", post);
		setTimeout(post, 100);
		// The frame is as tall as its content, so the widget's scrollIntoView on
		// a permalink target moves nothing: the host page does the scrolling.
		// Report the target's offset (after the final height, so the host can
		// reach it).
		const scrollIntoView = Element.prototype.scrollIntoView;
		Element.prototype.scrollIntoView = function (...args) {
			scrollIntoView.apply(this, args);
			post();
			window.parent.postMessage(
				{ type: "garrul:scroll", top: this.getBoundingClientRect().top + window.scrollY },
				parentOrigin,
			);
		};
	}
}
