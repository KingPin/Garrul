/** In-memory R2 bucket stub: put/head/get/delete over a Map. Cast through unknown like asD1. */
type Stored = { body: Uint8Array; httpMetadata?: R2HTTPMetadata | undefined };

export const makeR2 = (): {
	bucket: R2Bucket;
	objects: Map<string, Stored>;
	failDeletes(on: boolean): void;
} => {
	const objects = new Map<string, Stored>();
	let failing = false;
	const toBytes = async (v: unknown): Promise<Uint8Array> => {
		if (v instanceof Uint8Array) return v;
		if (v instanceof ArrayBuffer) return new Uint8Array(v);
		if (typeof v === "string") return new TextEncoder().encode(v);
		return new Uint8Array(await new Response(v as BodyInit).arrayBuffer());
	};
	const bucket = {
		async put(key: string, value: unknown, opts?: { httpMetadata?: R2HTTPMetadata }) {
			objects.set(key, { body: await toBytes(value), httpMetadata: opts?.httpMetadata });
			return { key };
		},
		async head(key: string) {
			const o = objects.get(key);
			return o ? { key, size: o.body.byteLength, httpMetadata: o.httpMetadata } : null;
		},
		async get(key: string) {
			const o = objects.get(key);
			if (!o) return null;
			return {
				key,
				size: o.body.byteLength,
				httpMetadata: o.httpMetadata,
				body: new Response(o.body).body,
				arrayBuffer: async () => o.body.slice().buffer,
			};
		},
		async delete(keys: string | string[]) {
			if (failing) throw new Error("R2 delete failed");
			for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
		},
	};
	return {
		bucket: bucket as unknown as R2Bucket,
		objects,
		failDeletes: (on) => {
			failing = on;
		},
	};
};
