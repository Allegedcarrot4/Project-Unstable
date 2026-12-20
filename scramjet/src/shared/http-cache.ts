// @fileoverview RFC 9111-ish HTTP cache for the Scramjet proxy engine.
//
// Stores upstream (pre-rewrite) responses in the browser's Cache API so that
// repeat requests for proxied assets skip the upstream network fetch. The
// cached bytes are the raw upstream response, before `rewriteResponseHeaders`
// / `rewriteBody` run, so the normal rewriter pipeline is still applied on
// cache hits and URLs get re-prefixed for the current frame.
//
// Modelled on scramjet v3's `packages/utils/src/http-cache-plugin.ts`.

const CACHE_NAME = "scramjet-http-cache-v2";

// Statuses that are cacheable per RFC 9111 §4.2.2. 206 is intentionally
// excluded because the Cache API rejects partial (Content-Range) responses.
const CACHEABLE_STATUSES = new Set([
	200, 203, 204, 300, 301, 308, 404, 405, 410, 414, 501,
]);

// Statuses with no entity body; the Response constructor rejects a body for
// these, so we store/return `null` body instead.
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

/**
 * Headers attached to every stored response so age can be recomputed on hit.
 */
const STORED_AT_HEADER = "x-sj-cached-at";

/**
 * Build a `Response` suitable for `cache.put()` from pre-rewrite upstream
 * bytes. The response carries `x-sj-cached-at` for age computation.
 */
function buildStoredResponse(
	response: Response,
	body: ArrayBuffer | null
): Response {
	const headers = new Headers();
	for (const [key, value] of response.headers.entries()) {
		headers.set(key, value);
	}
	headers.set(STORED_AT_HEADER, String(Date.now()));

	const init: ResponseInit = {
		status: response.status,
		statusText: response.statusText,
		headers,
	};

	const isNullBody = body === null || NULL_BODY_STATUSES.has(response.status);
	if (isNullBody) {
		return new Response(null, init);
	}
	return new Response(body.slice(0), init);
}

/**
 * Rebuild a `BareResponseFetch`-compatible response around a buffered body so
 * the rest of the pipeline can still read it after `arrayBuffer()` consumed
 * the original stream.
 */
export function rebuildBareResponse(
	response: Response,
	buf: ArrayBuffer | null,
	url: URL
): Response & {
	rawHeaders: Record<string, string | string[]>;
	finalURL: string;
	rawResponse: {
		body: string | ArrayBuffer | Blob | ReadableStream<any> | null;
		headers: Record<string, string | string[]>;
		status: number;
		statusText: string;
	};
} {
	const isNullBody =
		buf === null || NULL_BODY_STATUSES.has(response.status);

	const init: ResponseInit = {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	};

	const res: Response & {
		rawHeaders: Record<string, string | string[]>;
		finalURL: string;
		rawResponse: {
			body: string | ArrayBuffer | Blob | ReadableStream<any> | null;
			headers: Record<string, string | string[]>;
			status: number;
			statusText: string;
		};
	} = (isNullBody
		? new Response(null, init)
		: new Response(buf, init)) as Response & {
			rawHeaders: Record<string, string | string[]>;
			finalURL: string;
			rawResponse: {
				body: string | ArrayBuffer | Blob | ReadableStream<any> | null;
				headers: Record<string, string | string[]>;
				status: number;
				statusText: string;
			};
		};

	const rawHeaders: Record<string, string | string[]> = {};
	for (const [key, value] of response.headers.entries()) {
		rawHeaders[key] = value;
	}
	res.rawHeaders = rawHeaders;
	res.finalURL = url.href;
	res.rawResponse = {
		body: isNullBody ? null : buf,
		headers: rawHeaders,
		status: response.status,
		statusText: response.statusText,
	};
	return res;
}

/**
 * Build a `BareResponseFetch`-compatible response from a cached entry. Sets
 * the `age` header from the stored `x-sj-cached-at` timestamp and attaches
 * `rawHeaders` / `finalURL` so the response-processing pipeline works.
 */
export async function buildResponseFromCached(
	cached: Response,
	url: URL
): Promise<Response & {
	rawHeaders: Record<string, string | string[]>;
	finalURL: string;
	rawResponse: {
		body: string | ArrayBuffer | Blob | ReadableStream<any> | null;
		headers: Record<string, string | string[]>;
		status: number;
		statusText: string;
	};
}> {
	const isNullBody = NULL_BODY_STATUSES.has(cached.status);

	const init: ResponseInit = {
		status: cached.status,
		statusText: cached.statusText,
		headers: cached.headers,
	};

	const body = isNullBody ? null : await cached.arrayBuffer();

	const res: Response & {
		rawHeaders: Record<string, string | string[]>;
		finalURL: string;
		rawResponse: {
			body: string | ArrayBuffer | Blob | ReadableStream<any> | null;
			headers: Record<string, string | string[]>;
			status: number;
			statusText: string;
		};
	} = new Response(body, init) as Response & {
		rawHeaders: Record<string, string | string[]>;
		finalURL: string;
		rawResponse: {
			body: string | ArrayBuffer | Blob | ReadableStream<any> | null;
			headers: Record<string, string | string[]>;
			status: number;
			statusText: string;
		};
	};

	const rawHeaders: Record<string, string | string[]> = {};
	for (const [key, value] of cached.headers.entries()) {
		rawHeaders[key] = value;
	}

	const storedAt = cached.headers.get(STORED_AT_HEADER);
	if (storedAt) {
		const ageSeconds = Math.floor(
			(Date.now() - parseInt(storedAt, 10)) / 1000
		);
		rawHeaders["age"] = String(ageSeconds);
		res.headers.set("age", String(ageSeconds));
	}

	res.rawHeaders = rawHeaders;
	res.finalURL = url.href;
	res.rawResponse = {
		body,
		headers: rawHeaders,
		status: cached.status,
		statusText: cached.statusText,
	};
	return res;
}

export class HttpCache {
	private cachePromise: Promise<Cache> | null = null;

	/**
	 * Lazily open (and memoize) the Cache API storage for the service
	 * worker's lifetime.
	 */
	private async getCache(): Promise<Cache> {
		if (!this.cachePromise) {
			this.cachePromise = caches.open(CACHE_NAME);
		}
		return this.cachePromise;
	}

	/**
	 * Whether a request is eligible to be served from the cache. Non-GET /
	 * HEAD methods and `no-store` / `reload` / `no-cache` request cache modes
	 * fall through to the network.
	 */
	canServeFromCache(request: Request): boolean {
		if (request.method !== "GET" && request.method !== "HEAD") {
			return false;
		}
		if (
			request.cache === "no-store" ||
			request.cache === "reload" ||
			request.cache === "no-cache"
		) {
			return false;
		}
		const pragma = request.headers.get("pragma");
		if (pragma && /\bno-cache\b/i.test(pragma)) {
			return false;
		}
		return true;
	}

	/**
	 * Look up a cached entry for the upstream URL. Returns a rebuild response
	 * if a fresh entry exists, otherwise `null` (stale entries are evicted).
	 */
	async match(
		url: URL,
		request: Request
	): Promise<
		| (Response & {
				rawHeaders: Record<string, string | string[]>;
				finalURL: string;
				rawResponse: {
					body: string | ArrayBuffer | Blob | ReadableStream<any> | null;
					headers: Record<string, string | string[]>;
					status: number;
					statusText: string;
				};
		  })
		| null
	> {
		if (!this.canServeFromCache(request)) {
			return null;
		}

		const cache = await this.getCache();
		const cached = await cache.match(url.href);
		if (!cached) {
			return null;
		}

		if (!(await this.isFresh(cached))) {
			try {
				await cache.delete(url.href);
			} catch {
				// Ignore eviction failures; a stale entry falling through to
				// the network is harmless.
			}
			return null;
		}

		return buildResponseFromCached(cached, url);
	}

	/**
	 * Determine whether a cached response is still fresh per RFC 9111:
	 *
	 * - `Cache-Control: immutable` → fresh (unless client asked for reload /
	 *   no-cache, handled at the request level).
	 * - `Cache-Control: s-maxage` → `max-age` → `Expires` → heuristic
	 *   10% × (now − `Last-Modified`).
	 * - `Cache-Control: no-cache` → not fresh.
	 * - No freshness information → not fresh (fall through to network).
	 */
	private async isFresh(response: Response): Promise<boolean> {
		const cc = response.headers.get("cache-control");

		if (cc && /\bimmutable\b/i.test(cc)) {
			return true;
		}
		if (cc && /\bno-cache\b/i.test(cc)) {
			return false;
		}

		let maxAge: number | null = null;
		if (cc) {
			const sMaxage = cc.match(/\bs-maxage=(\d+)/i);
			if (sMaxage) {
				maxAge = parseInt(sMaxage[1], 10);
			} else {
				const ma = cc.match(/\bmax-age=(\d+)/i);
				if (ma) {
					maxAge = parseInt(ma[1], 10);
				}
			}
		}

		const now = Date.now();

		if (maxAge !== null && maxAge >= 0) {
			const storedAt = response.headers.get(STORED_AT_HEADER);
			const ageSeconds = storedAt
				? (now - parseInt(storedAt, 10)) / 1000
				: 0;
			return ageSeconds < maxAge;
		}

		const expires = response.headers.get("expires");
		if (expires) {
			return now < new Date(expires).getTime();
		}

		const lastModified = response.headers.get("last-modified");
		if (lastModified) {
			const lm = new Date(lastModified).getTime();
			if (now > lm) {
				const heuristic = (now - lm) * 0.1;
				const storedAt = response.headers.get(STORED_AT_HEADER);
				const ageSeconds = storedAt
					? now - parseInt(storedAt, 10)
					: 0;
				return ageSeconds < heuristic;
			}
		}

		return false;
	}

	/**
	 * Whether an upstream response is eligible for storage. GET/HEAD only,
	 * cacheable status, no `Cache-Control: no-store`, no `Vary: *`.
	 */
	isCacheable(response: Response, requestMethod: string): boolean {
		if (requestMethod !== "GET" && requestMethod !== "HEAD") {
			return false;
		}
		if (!CACHEABLE_STATUSES.has(response.status)) {
			return false;
		}
		const cc = response.headers.get("cache-control");
		if (cc && /\bno-store\b/i.test(cc)) {
			return false;
		}
		if (response.headers.get("vary") === "*") {
			return false;
		}
		return true;
	}

	/**
	 * Store a pre-rewrite upstream response in the cache. A cache write
	 * failure never breaks the actual fetch (wrapped in try/catch).
	 */
	async put(
		url: URL,
		response: Response,
		body: ArrayBuffer | null
	): Promise<void> {
		try {
			const cache = await this.getCache();
			const request = new Request(url.href, { method: "GET" });
			const stored = buildStoredResponse(response, body);
			await cache.put(request, stored);
		} catch (err) {
			dbg.warn("HttpCache: failed to store response", err);
		}
	}
}
