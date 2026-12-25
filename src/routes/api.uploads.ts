/**
 * POST /api/v1/uploads — one image per request, raw bytes in the body.
 *
 * Signed-in, active users only. The type is decided by magic bytes, never by
 * the Content-Type header. The route caps its own body with `readCapped`
 * (it is exempt from the JSON body limit), so a lying or missing
 * Content-Length cannot get past MAX_IMAGE_BYTES.
 *
 * The ledger row is written before the R2 put. A failed put keeps the row:
 * the bytes may have landed, and the sweep removes object and row after 24 h.
 */
import { Hono } from "hono";
import type { Bindings } from "../index";
import { insertUploadIfUnderCap } from "../db/uploads";
import { requireActiveUser } from "../lib/active-user";
import { log } from "../lib/log";
import { checkRateLimit } from "../lib/ratelimit";
import { readSession } from "../lib/session";
import { loadFlags } from "../lib/settings";
import { ulid } from "../lib/ulid";
import {
	IMAGE_CACHE_CONTROL,
	MAX_IMAGE_BYTES,
	MAX_PENDING_UPLOADS_PER_USER,
	imageOriginFor,
	newImageKey,
	sniffImage,
} from "../lib/uploads";

const uploads = new Hono<{ Bindings: Bindings }>();

/** Read a body, counting bytes; cancel the stream and return "too_large" past `max`. */
export const readCapped = async (
	stream: ReadableStream<Uint8Array> | null,
	max: number,
): Promise<Uint8Array | "too_large"> => {
	if (!stream) return new Uint8Array(0);
	const reader = stream.getReader();
	const parts: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > max) {
			await reader.cancel().catch(() => {});
			return "too_large";
		}
		parts.push(value);
	}
	const out = new Uint8Array(total);
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.byteLength;
	}
	return out;
};

uploads.post("/", async (c) => {
	const bucket = c.env.IMAGES;
	if (!bucket || !imageOriginFor(c.env) || !(await loadFlags(c.env)).image_uploads_enabled) {
		return c.json({ error: "disabled" }, 404);
	}

	const session = await readSession(c);
	if (!session) return c.json({ error: "unauthorized" }, 401);
	const user = await requireActiveUser(c.env.DB, session.user_id);
	if (!user) return c.json({ error: "forbidden" }, 403);

	const rl = await checkRateLimit(c.req.url, `user:${user.id}`, {
		scope: "upload",
		env: c.env,
		config: {
			short: { max: 3, windowSec: 10 },
			long: { max: 20, windowSec: 3600 },
		},
	});
	if (!rl.ok) return c.json({ error: "rate_limited" }, 429);

	const bytes = await readCapped(c.req.raw.body, MAX_IMAGE_BYTES);
	if (bytes === "too_large") return c.json({ error: "too_large" }, 413);

	const sniffed = sniffImage(bytes);
	if (!sniffed) return c.json({ error: "bad_type" }, 415);

	const key = newImageKey(sniffed.ext);
	const reserved = await insertUploadIfUnderCap(
		c.env.DB,
		{
			id: ulid(),
			key,
			user_id: user.id,
			content_type: sniffed.type,
			bytes: bytes.byteLength,
			created_at: Date.now(),
		},
		MAX_PENDING_UPLOADS_PER_USER,
	);
	if (!reserved) return c.json({ error: "rate_limited" }, 429);
	try {
		await bucket.put(key, bytes, {
			httpMetadata: { contentType: sniffed.type, cacheControl: IMAGE_CACHE_CONTROL },
		});
	} catch {
		log.error("upload.put_failed", { user_id: user.id, bytes: bytes.byteLength });
		return c.json({ error: "storage_failed" }, 500);
	}

	log.info("upload.stored", { user_id: user.id, bytes: bytes.byteLength, type: sniffed.type });
	return c.json({ url: `${imageOriginFor(c.env)}/${key}`, key }, 201);
});

export { uploads };
