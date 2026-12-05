import init, { LibCurl, LibCurlWebSocket, WispHTTPSession } from "./drift_wasm_browser.mjs";

// `LibCurl`'s WebSocket/HTTPSession getters look these up on globalThis.
globalThis.__drift_LibCurlWebSocket = LibCurlWebSocket;
globalThis.__drift_HTTPSession = WispHTTPSession;

var driftWasmUrl = new URL("./drift_wasm_bg.wasm", import.meta.url).href;

var wasmInitPromise = null;

function ensureWasmReady() {
  if (!wasmInitPromise) {
    wasmInitPromise = init(driftWasmUrl);
  }
  return wasmInitPromise;
}

// Hop-by-hop headers belong to the Wisp/TLS hop, not the response the page
// receives. `content-encoding` is stripped because drift already hands us the
// decoded body (and `content-length` then no longer describes it).
const STRIPPED_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-encoding",
  "content-length",
]);

function headerValue(value) {
  if (Array.isArray(value)) return value.join(", ");
  return value == null ? "" : String(value);
}

function normalizeHeaders(headers) {
  const out = {};
  if (!headers) return out;
  if (typeof headers.forEach === "function" && typeof headers.get === "function") {
    // Headers / Map-like
    headers.forEach((value, key) => {
      out[key] = headerValue(value);
    });
    return out;
  }
  for (const key of Object.keys(headers)) {
    out[key] = headerValue(headers[key]);
  }
  return out;
}

const DECODABLE_ENCODINGS = new Set(["gzip", "x-gzip", "deflate"]);

// `DecompressionStream` handles gzip/deflate natively; brotli/zstd do not
// exist there, so drift is asked for gzip and anything unexpected falls back
// to the buffered (Rust-decoded) path.
function canDecode(encoding) {
  return DECODABLE_ENCODINGS.has(encoding) && typeof DecompressionStream !== "undefined";
}

function toReadable(body, signal) {
  if (body == null) return null;
  if (typeof ReadableStream !== "undefined" && body instanceof ReadableStream) return body;
  if (typeof body.next === "function") {
    // wasm `DriftBody`: pull exactly one chunk per ReadableStream pull, so the
    // page's read pace becomes the origin's read pace (end-to-end backpressure).
    let settled = false;
    return new ReadableStream(
      {
        start(controller) {
          if (!signal) return;
          const onAbort = () => {
            if (settled) return;
            settled = true;
            // Error the reader (so the page sees AbortError, not a short
            // body) and drop the wasm handle, which closes the origin
            // connection instead of reading it to completion.
            try {
              controller.error(abortError());
            } catch {
              /* already closed */
            }
            cancelBody(body);
          };
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        },
        async pull(controller) {
          if (settled) return;
          try {
            const chunk = await body.next(65536);
            if (chunk) controller.enqueue(chunk);
            else {
              settled = true;
              controller.close();
            }
          } catch (err) {
            settled = true;
            controller.error(err);
          }
        },
        cancel() {
          settled = true;
          if (typeof body.cancel === "function") body.cancel();
        },
      },
      { highWaterMark: 4 }
    );
  }
  return null;
}

function cancelBody(body) {
  try {
    if (body && typeof body.cancel === "function") body.cancel();
  } catch {
    /* already closed */
  }
}

// A passthrough for `rest` that first re-emits `chunk` (the peeked one).
function prepend(chunk, rest) {
  const reader = rest.getReader();
  let sent = false;
  return new ReadableStream(
    {
      async pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(chunk);
          return;
        }
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 }
  );
}

// Peek one chunk so an empty body never reaches `DecompressionStream`
// (which rejects on a gzip stream with no bytes, e.g. 204/304 responses).
async function decodeStream(stream, encoding) {
  const reader = stream.getReader();
  const first = await reader.read();
  const rest = new ReadableStream(
    {
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 }
  );
  if (first.done) {
    return new ReadableStream({
      start(controller) {
        controller.close();
      },
    });
  }
  const format = encoding === "x-gzip" ? "gzip" : encoding;
  return prepend(first.value, rest).pipeThrough(new DecompressionStream(format));
}

async function readStream(stream) {
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk =
      value instanceof Uint8Array
        ? value
        : new Uint8Array(value.buffer ?? value, value.byteOffset ?? 0, value.byteLength ?? value.length);
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function normalizeBody(body) {
  if (body == null) return undefined;
  if (typeof body === "string") return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    return new Uint8Array(await body.arrayBuffer());
  }
  if (typeof ReadableStream !== "undefined" && body instanceof ReadableStream) {
    return readStream(body);
  }
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) {
    return body.toString();
  }
  return String(body);
}

function abortError() {
  return new DOMException("The operation was aborted.", "AbortError");
}

// A Wisp endpoint can accept the WebSocket and then never answer the
// handshake (or the request can be queued behind a cold relay). Bound the wait
// so transport selection falls through instead of hanging the app.
const WARM_MUX_TIMEOUT_MS = 8000;

async function warmMux(client) {
  let timer;
  try {
    await Promise.race([
      client.warm_mux(),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Wisp handshake timed out after ${WARM_MUX_TIMEOUT_MS} ms`)),
          WARM_MUX_TIMEOUT_MS
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

class DriftClient {
  ready = false;
  wisp;
  proxy;
  transport;
  connections;
  client;

  constructor(options) {
    this.wisp = options.wisp ?? options.websocket;
    this.transport = options.transport;
    this.proxy = options.proxy;
    this.connections = options.connections;
    if (!this.wisp.startsWith("ws://") && !this.wisp.startsWith("wss://")) {
      throw new TypeError("The Websocket URL must use the ws:// or wss:// protocols.");
    }
  }

  async init() {
    await ensureWasmReady();
    this.client = new LibCurl();
    this.client.set_websocket(this.wisp);
    // The WebSocket/HTTPSession constructors read the most recent LibCurl
    // instance from a thread-local latch. Touching the getter populates it
    // before anything tries `new LibCurlWebSocket(...)`.
    void this.client.WebSocket;

    // Finish the Wisp handshake before the transport is handed to bare-mux.
    // Two reasons: the first proxied request no longer pays for the WebSocket
    // connect + Wisp INFO/CONTINUE exchange, and a dead endpoint fails here —
    // where `useWisp` can move on to the next URL — instead of on the first
    // navigation. The latch above also needs a mux for `LibCurlWebSocket`.
    if (typeof this.client.warm_mux === "function") {
      await warmMux(this.client);
    }
    this.ready = true;
  }

  async meta() {
    return {};
  }

  async request(remote, method, body, headers, signal) {
    if (signal && signal.aborted) throw abortError();

    const opts = {
      method,
      headers: normalizeHeaders(headers),
      body: await normalizeBody(body),
      redirect: "manual",
    };

    const withAbort = (promise) => {
      if (!signal) return promise;
      let onAbort;
      const aborted = new Promise((_, reject) => {
        onAbort = () => reject(abortError());
        signal.addEventListener("abort", onAbort, { once: true });
      });
      return Promise.race([promise, aborted]).finally(() => {
        signal.removeEventListener("abort", onAbort);
      });
    };

    // Streaming path: resolves at the response head and yields body bytes as
    // the origin sends them. Falls back to the buffered path if the WASM
    // build predates `fetch_stream`.
    const canStream = typeof this.client.fetch_stream === "function";
    const pending = canStream
      ? this.client.fetch_stream(remote.href, opts)
      : this.client.fetch(remote.href, opts);
    let payload;
    try {
      payload = await withAbort(pending);
    } catch (err) {
      // Aborting only stops waiting for the response head; the wasm request
      // itself keeps running. Cancel whatever body it eventually produces so
      // the origin connection is closed (or pooled) instead of being read to
      // completion in the background.
      pending.then((late) => cancelBody(late && late.body)).catch(() => {});
      throw err;
    }

    let stream = toReadable(payload.body, signal);
    const encoding = headerValue(payload.headers.get("content-encoding"))
      .trim()
      .toLowerCase();

    if (stream && encoding) {
      if (canDecode(encoding)) {
        stream = await decodeStream(stream, encoding);
      } else {
        // We asked for gzip, but the origin (or a middlebox) sent something
        // else. Re-fetch buffered so Rust decodes it instead of handing the
        // page encoded bytes with the header stripped.
        cancelBody(payload.body);
        payload = await withAbort(this.client.fetch(remote.href, opts));
        stream = toReadable(payload.body);
      }
    }

    const respheaders = {};
    for (const [key, value] of payload.headers) {
      const name = key.toLowerCase();
      if (STRIPPED_RESPONSE_HEADERS.has(name)) continue;
      if (!respheaders[name]) {
        respheaders[name] = [value];
      } else {
        respheaders[name].push(value);
      }
    }

    return {
      body: stream,
      headers: respheaders,
      status: payload.status,
      statusText: payload.statusText,
    };
  }

  connect(url, protocols, requestHeaders, onopen, onmessage, onclose, onerror) {
    const socket = new LibCurlWebSocket(url.toString(), protocols);
    socket.binaryType = "arraybuffer";
    socket.onopen = () => onopen("");
    socket.onclose = (event) => onclose(event.code, event.reason);
    socket.onerror = () => onerror("");
    socket.onmessage = (event) => onmessage(event.data);
    return [
      (data) => { socket.send(data); },
      (code, reason) => { socket.close(code, reason); },
    ];
  }
}

export { DriftClient as default };
