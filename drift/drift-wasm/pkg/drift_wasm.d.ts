/* tslint:disable */
/* eslint-disable */

/**
 * Pull-based response body handed to the JS adapter by `fetch_stream`.
 *
 * The adapter wraps it in a `ReadableStream`, so `pull()` only runs when the
 * consumer asks for more bytes — that is what gives the whole pipeline
 * natural backpressure all the way down to the Wisp stream.
 */
export class DriftBody {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Abandon the body and close the connection.
     */
    cancel(): void;
    /**
     * Pull the next chunk, at most `max` bytes. Resolves to `undefined` at
     * end of body.
     */
    next(max?: number | null): Promise<any>;
    /**
     * `true` once the body has been fully read or cancelled.
     */
    readonly done: boolean;
}

/**
 * The libcurl.js-shaped JS class DuskJS expects.
 */
export class LibCurl {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Perform an HTTP fetch. Returns a real `Response`.
     *
     * The whole body is buffered before this resolves; prefer
     * [`LibCurlJs::fetch_stream`] for anything with a body worth streaming.
     */
    fetch(url: string, opts: any): Promise<Response>;
    /**
     * Streaming fetch: resolves as soon as the response head arrives and
     * hands back a pull-based body handle.
     *
     * Returns `{ status, statusText, headers, body }` where `body` is a
     * `DriftBody` (see `next(max)` / `cancel()`). The bytes are still
     * `content-encoding`-encoded; the JS adapter decodes them with
     * `DecompressionStream`.
     */
    fetch_stream(url: string, opts: any): Promise<any>;
    /**
     * No-op for Wisp. Kept for API compatibility with libcurl.js which
     * downloads its WASM here. Wisp's WASM is already loaded via
     * `wasm-bindgen`'s `init()` entry point.
     */
    load_wasm(_url?: string | null): Promise<void>;
    constructor();
    /**
     * Route wisp through a MoonBeam relay instead of a fresh WebSocket.
     *
     * `relay` must be a JS object with an `.attach()` method returning a
     * `MessagePort` (matches `@unstable/moonbeam` v0.2+'s
     * `MoonbeamRelay` shape). This is duck-typed to avoid a direct
     * dependency on MoonBeam's package.
     *
     * After calling this, all subsequent `fetch`/`HTTPSession`/etc. calls
     * on this LibCurl instance route through the relay.
     *
     * # Errors
     *
     * Returns a JS error if `relay.attach()` isn't callable or doesn't
     * return a `MessagePort`.
     */
    set_moonbeam_relay(relay: any): void;
    /**
     * Set the wisp server URL. Called once by DuskJS with the proxy URL.
     */
    set_websocket(url: string): void;
    /**
     * Open the Wisp connection and complete its handshake now, instead of on
     * the first proxied request.
     *
     * The transport is selected (and any wisp URL fallback happens) before
     * the user navigates, so the first page load skips the WebSocket +
     * handshake round trip. Also makes a dead wisp endpoint fail transport
     * selection instead of the first request.
     *
     * # Errors
     *
     * Returns the underlying connect/handshake error if the endpoint is
     * unreachable.
     */
    warm_mux(): Promise<void>;
    /**
     * `HTTPSession` getter. Returns a JS constructor function bound to
     * this LibCurl instance via the thread-local latch below.
     */
    readonly HTTPSession: any;
    /**
     * `TLSSocket` getter.
     *
     * Currently returns `undefined` — DuskJS's `net.ts:181` checks
     * `if (!c.TLSSocket)` and errors gracefully.
     */
    readonly TLSSocket: any;
    /**
     * The `WebSocket` class getter.
     */
    readonly WebSocket: any;
    /**
     * Currently configured transport name. Wisp only supports wisp;
     * returns the string "wisp".
     */
    readonly transport: any;
    /**
     * Version string.
     */
    readonly version: any;
}

/**
 * WebSocket-over-wisp for LibCurl. Same API surface as the browser's
 * `WebSocket` constructor: `new LibCurlWebSocket(url, protocols)`.
 * Requires a prior `LibCurl` instance to have been constructed (the
 * most-recently-created one is used).
 */
export class LibCurlWebSocket {
    free(): void;
    [Symbol.dispose](): void;
    addEventListener(event: string, cb: any): void;
    close(code: number, reason: string): void;
    constructor(url: string, protocols?: string[] | null);
    removeEventListener(event: string, cb: any): void;
    send(data: any): void;
    readonly ready_state: number;
    set onclose(value: any);
    set onerror(value: any);
    set onmessage(value: any);
    set onopen(value: any);
}

/**
 * The libcurl-shaped low-level handle. Configure with `setopt(key, value)`
 * then call `perform()`.
 */
export class Wisp {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Construct a new handle.
     */
    constructor();
    /**
     * Perform the configured request. Returns Promise<{status, body}>.
     */
    perform(): Promise<any>;
    /**
     * Set a table-driven option.
     *
     * Supported keys today (string form): "url", "method", "header",
     * "user-agent", "verbose", "insecure".
     *
     * Real libcurl-parity setopt maps onto `drift_core::Opt` and covers
     * ~15 options; more will land as consumers ask.
     */
    setopt(key: string, value: any): void;
}

/**
 * The high-level Wisp client.
 */
export class WispClient {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Connect a WebSocket over the wisp tunnel.
     *
     * `url` — a `ws://` or `wss://` URL for the destination WebSocket server.
     * `protocols` — optional JS array of sub-protocol strings, or null/undefined.
     * `_headers` — not yet supported (reserved for future use).
     *
     * Returns a `WispWebSocket` object with `send(data)`, `close(code, reason)`,
     * `readyState` getter, and settable `onmessage`, `onclose`, `onerror` callbacks.
     */
    connectWebSocket(url: string, protocols: any, _headers: any): Promise<WispWebSocket>;
    /**
     * Perform a fetch. Returns a Promise<Response>.
     * `init` can contain `method`, `headers` (object), and `body` (string or Uint8Array).
     */
    fetch(url: string, init: any): Promise<Response>;
    /**
     * Construct a new WispClient. The transport is not connected until the
     * first `fetch()` call, so construction is synchronous.
     */
    constructor(opts: WispClientOptions);
}

/**
 * Options for constructing a `WispClient`. Passed as a JS object.
 */
export class WispClientOptions {
    free(): void;
    [Symbol.dispose](): void;
    constructor(transport: any);
    /**
     * Either a wisp WebSocket URL (string) or a MoonbeamRelay object.
     * If a string: Wisp will open a WebSocket to that URL.
     * If an object with an `.attach()` method returning a MessagePort:
     * Wisp will attach and use the MessagePort as its transport.
     */
    transport: any;
}

/**
 * HTTP session — reuses the connection state across fetches. Same as
 * calling `LibCurl.fetch` repeatedly; sessions are just a facade for
 * libcurl.js API compatibility.
 */
export class WispHTTPSession {
    free(): void;
    [Symbol.dispose](): void;
    close(): void;
    fetch(url: string, opts: any): Promise<Response>;
    constructor(_opts: any);
}

export class WispWebSocket {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    addEventListener(event: string, cb: any): void;
    close(code: number, reason: string): void;
    removeEventListener(event: string, cb: any): void;
    send(data: any): void;
    readonly ready_state: number;
    set onclose(value: any);
    set onerror(value: any);
    set onmessage(value: any);
    set onopen(value: any);
}

/**
 * Extract a MessagePort from a MoonBeam relay-like JS object.
 *
 * Duck-typing: any JS object with an `attach()` method that returns a
 * `MessagePort` is accepted. The MoonBeam TS relay from v0.2 matches
 * this shape.
 *
 * # Errors
 *
 * Returns a JS error if `obj.attach` isn't callable or the return value
 * isn't a `MessagePort`.
 */
export function attachMoonbeam(obj: any): MessagePort;

export function init(): void;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_driftbody_free: (a: number, b: number) => void;
    readonly __wbg_get_wispclientoptions_transport: (a: number) => any;
    readonly __wbg_libcurl_free: (a: number, b: number) => void;
    readonly __wbg_libcurlwebsocket_free: (a: number, b: number) => void;
    readonly __wbg_set_wispclientoptions_transport: (a: number, b: any) => void;
    readonly __wbg_wisp_free: (a: number, b: number) => void;
    readonly __wbg_wispclient_free: (a: number, b: number) => void;
    readonly __wbg_wispclientoptions_free: (a: number, b: number) => void;
    readonly __wbg_wispwebsocket_free: (a: number, b: number) => void;
    readonly attachMoonbeam: (a: any) => [number, number, number];
    readonly driftbody_cancel: (a: number) => void;
    readonly driftbody_done: (a: number) => number;
    readonly driftbody_next: (a: number, b: number) => any;
    readonly libcurl_HTTPSession: (a: number) => any;
    readonly libcurl_TLSSocket: (a: number) => any;
    readonly libcurl_WebSocket: (a: number) => any;
    readonly libcurl_fetch: (a: number, b: number, c: number, d: any) => any;
    readonly libcurl_fetch_stream: (a: number, b: number, c: number, d: any) => any;
    readonly libcurl_load_wasm: (a: number, b: number, c: number) => any;
    readonly libcurl_new: () => number;
    readonly libcurl_set_moonbeam_relay: (a: number, b: any) => [number, number];
    readonly libcurl_set_websocket: (a: number, b: number, c: number) => void;
    readonly libcurl_transport: (a: number) => any;
    readonly libcurl_version: (a: number) => any;
    readonly libcurl_warm_mux: (a: number) => any;
    readonly libcurlwebsocket_addEventListener: (a: number, b: number, c: number, d: any) => void;
    readonly libcurlwebsocket_close: (a: number, b: number, c: number, d: number) => void;
    readonly libcurlwebsocket_new: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly libcurlwebsocket_ready_state: (a: number) => number;
    readonly libcurlwebsocket_removeEventListener: (a: number, b: number, c: number, d: any) => void;
    readonly libcurlwebsocket_send: (a: number, b: any) => void;
    readonly libcurlwebsocket_set_onclose: (a: number, b: any) => void;
    readonly libcurlwebsocket_set_onerror: (a: number, b: any) => void;
    readonly libcurlwebsocket_set_onmessage: (a: number, b: any) => void;
    readonly libcurlwebsocket_set_onopen: (a: number, b: any) => void;
    readonly wisp_new: () => number;
    readonly wisp_perform: (a: number) => any;
    readonly wisp_setopt: (a: number, b: number, c: number, d: any) => [number, number];
    readonly wispclient_connectWebSocket: (a: number, b: number, c: number, d: any, e: any) => any;
    readonly wispclient_fetch: (a: number, b: number, c: number, d: any) => any;
    readonly wispclient_new: (a: number) => [number, number, number];
    readonly wisphttpsession_close: (a: number) => void;
    readonly wisphttpsession_fetch: (a: number, b: number, c: number, d: any) => any;
    readonly wisphttpsession_new: (a: any) => [number, number, number];
    readonly wispwebsocket_addEventListener: (a: number, b: number, c: number, d: any) => void;
    readonly wispwebsocket_close: (a: number, b: number, c: number, d: number) => void;
    readonly wispwebsocket_ready_state: (a: number) => number;
    readonly wispwebsocket_removeEventListener: (a: number, b: number, c: number, d: any) => void;
    readonly wispwebsocket_send: (a: number, b: any) => void;
    readonly wispwebsocket_set_onclose: (a: number, b: any) => void;
    readonly wispwebsocket_set_onerror: (a: number, b: any) => void;
    readonly wispwebsocket_set_onmessage: (a: number, b: any) => void;
    readonly wispwebsocket_set_onopen: (a: number, b: any) => void;
    readonly wispclientoptions_new: (a: any) => number;
    readonly __wbg_wisphttpsession_free: (a: number, b: number) => void;
    readonly init: () => void;
    readonly ring_core_0_17_14__bn_mul_mont: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly wasm_bindgen_3ba650b14aa59c48___convert__closures_____invoke___wasm_bindgen_3ba650b14aa59c48___JsValue__core_6a51abefd5362b2___result__Result_____wasm_bindgen_3ba650b14aa59c48___JsError___true_: (a: number, b: number, c: any) => [number, number];
    readonly wasm_bindgen_3ba650b14aa59c48___convert__closures_____invoke___js_sys_4832ca667775ce09___Function_fn_wasm_bindgen_3ba650b14aa59c48___JsValue_____wasm_bindgen_3ba650b14aa59c48___sys__Undefined___js_sys_4832ca667775ce09___Function_fn_wasm_bindgen_3ba650b14aa59c48___JsValue_____wasm_bindgen_3ba650b14aa59c48___sys__Undefined_______true_: (a: number, b: number, c: any, d: any) => void;
    readonly wasm_bindgen_3ba650b14aa59c48___convert__closures_____invoke___wasm_bindgen_3ba650b14aa59c48___JsValue______true_: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_3ba650b14aa59c48___convert__closures_____invoke___wasm_bindgen_3ba650b14aa59c48___JsValue______true__2: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_3ba650b14aa59c48___convert__closures_____invoke___wasm_bindgen_3ba650b14aa59c48___JsValue______true__3: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_3ba650b14aa59c48___convert__closures_____invoke___web_sys_561802c179f6cbfd___features__gen_MessageEvent__MessageEvent______true_: (a: number, b: number, c: any) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_destroy_closure: (a: number, b: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
