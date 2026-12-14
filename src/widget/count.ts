/**
 * /count.js — writes localized "N comments" labels into a host page's post
 * list, so an index or archive page needs no plural rules of its own.
 *
 *   <a href="/my-post/#garrul" data-garrul-count="my-post">Comments</a>
 *   <script src="https://comments.example.com/count.js" async></script>
 *
 * Every element with `data-garrul-count` (the same slug as the widget's
 * `data-slug`) gets its text replaced by the server's label for that slug,
 * zero included: "5 comments", or "5 комментариев" on a Russian site. One
 * request per 100 slugs (the API's cap). The text in the markup stays when the
 * request fails, so it doubles as the no-JS fallback.
 *
 * Attributes on the script tag, both optional:
 *   - `data-api`  — the Worker origin; defaults to the origin of this script.
 *   - `data-lang` — explicit locale, the widget's `data-lang`. Without it the
 *     server uses the operator's default, then `<html lang>` (reviewed
 *     locales only), then English — the widget's own negotiation.
 *
 * Kept separate from embed.js: a post list mounts no widget, and the widget's
 * 30 KB budget should not carry this.
 */
// Read at module scope: `currentScript` is null once an async script yields.
const script = document.currentScript as HTMLScriptElement | null;
const MAX_SLUGS = 100;

const run = async (): Promise<void> => {
	const api = (script?.dataset.api?.trim() || (script?.src ? new URL(script.src).origin : location.origin)).replace(/\/+$/, "");
	const els = [...document.querySelectorAll<HTMLElement>("[data-garrul-count]")];
	const slugOf = (el: HTMLElement): string => (el.dataset.garrulCount ?? "").trim();
	const slugs = [...new Set(els.map(slugOf).filter(Boolean))];
	for (let i = 0; i < slugs.length; i += MAX_SLUGS) {
		const q = new URLSearchParams({ slugs: slugs.slice(i, i + MAX_SLUGS).join(","), include: "labels" });
		if (script?.dataset.lang) q.set("lang", script.dataset.lang);
		if (document.documentElement.lang) q.set("hl", document.documentElement.lang);
		try {
			const res = await fetch(`${api}/api/v1/counts?${q}`, { credentials: "omit" });
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const { labels } = (await res.json()) as { labels?: Record<string, string> };
			for (const el of els) {
				const slug = slugOf(el);
				const label =
					labels && typeof labels === "object"
						? Object.getOwnPropertyDescriptor(labels, slug)?.value
						: null;
				if (typeof label === "string") el.textContent = label;
			}
		} catch (err) {
			// The markup's own text stays; say why for whoever is debugging the page.
			console.warn("[garrul] count.js:", err);
		}
	}
};

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => void run());
else void run();
