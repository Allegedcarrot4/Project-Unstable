/* @ts-self-types="./drift_wasm.d.ts" */

/**
 * Pull-based response body handed to the JS adapter by `fetch_stream`.
 *
 * The adapter wraps it in a `ReadableStream`, so `pull()` only runs when the
 * consumer asks for more bytes — that is what gives the whole pipeline
 * natural backpressure all the way down to the Wisp stream.
 */
export class DriftBody {
    static __wrap(ptr) {
        const obj = Object.create(DriftBody.prototype);
        obj.__wbg_ptr = ptr;
        DriftBodyFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        DriftBodyFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_driftbody_free(ptr, 0);
    }
    /**
     * Abandon the body and close the connection.
     */
    cancel() {
        wasm.driftbody_cancel(this.__wbg_ptr);
    }
    /**
     * `true` once the body has been fully read or cancelled.
     * @returns {boolean}
     */
    get done() {
        const ret = wasm.driftbody_done(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * Pull the next chunk, at most `max` bytes. Resolves to `undefined` at
     * end of body.
     * @param {number | null} [max]
     * @returns {Promise<any>}
     */
    next(max) {
        const ret = wasm.driftbody_next(this.__wbg_ptr, isLikeNone(max) ? Number.MAX_SAFE_INTEGER : (max) >>> 0);
        return ret;
    }
}
if (Symbol.dispose) DriftBody.prototype[Symbol.dispose] = DriftBody.prototype.free;

/**
 * The libcurl.js-shaped JS class DuskJS expects.
 */
export class LibCurl {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        LibCurlFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_libcurl_free(ptr, 0);
    }
    /**
     * `HTTPSession` getter. Returns a JS constructor function bound to
     * this LibCurl instance via the thread-local latch below.
     * @returns {any}
     */
    get HTTPSession() {
        const ret = wasm.libcurl_HTTPSession(this.__wbg_ptr);
        return ret;
    }
    /**
     * `TLSSocket` getter.
     *
     * Currently returns `undefined` — DuskJS's `net.ts:181` checks
     * `if (!c.TLSSocket)` and errors gracefully.
     * @returns {any}
     */
    get TLSSocket() {
        const ret = wasm.libcurl_TLSSocket(this.__wbg_ptr);
        return ret;
    }
    /**
     * The `WebSocket` class getter.
     * @returns {any}
     */
    get WebSocket() {
        const ret = wasm.libcurl_WebSocket(this.__wbg_ptr);
        return ret;
    }
    /**
     * Perform an HTTP fetch. Returns a real `Response`.
     *
     * The whole body is buffered before this resolves; prefer
     * [`LibCurlJs::fetch_stream`] for anything with a body worth streaming.
     * @param {string} url
     * @param {any} opts
     * @returns {Promise<Response>}
     */
    fetch(url, opts) {
        const ptr0 = passStringToWasm0(url, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.libcurl_fetch(this.__wbg_ptr, ptr0, len0, opts);
        return ret;
    }
    /**
     * Streaming fetch: resolves as soon as the response head arrives and
     * hands back a pull-based body handle.
     *
     * Returns `{ status, statusText, headers, body }` where `body` is a
     * `DriftBody` (see `next(max)` / `cancel()`). The bytes are still
     * `content-encoding`-encoded; the JS adapter decodes them with
     * `DecompressionStream`.
     * @param {string} url
     * @param {any} opts
     * @returns {Promise<any>}
     */
    fetch_stream(url, opts) {
        const ptr0 = passStringToWasm0(url, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.libcurl_fetch_stream(this.__wbg_ptr, ptr0, len0, opts);
        return ret;
    }
    /**
     * No-op for Wisp. Kept for API compatibility with libcurl.js which
     * downloads its WASM here. Wisp's WASM is already loaded via
     * `wasm-bindgen`'s `init()` entry point.
     * @param {string | null} [_url]
     * @returns {Promise<void>}
     */
    load_wasm(_url) {
        var ptr0 = isLikeNone(_url) ? 0 : passStringToWasm0(_url, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len0 = WASM_VECTOR_LEN;
        const ret = wasm.libcurl_load_wasm(this.__wbg_ptr, ptr0, len0);
        return ret;
    }
    constructor() {
        const ret = wasm.libcurl_new();
        this.__wbg_ptr = ret;
        LibCurlFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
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
     * @param {any} relay
     */
    set_moonbeam_relay(relay) {
        const ret = wasm.libcurl_set_moonbeam_relay(this.__wbg_ptr, relay);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Set the wisp server URL. Called once by DuskJS with the proxy URL.
     * @param {string} url
     */
    set_websocket(url) {
        const ptr0 = passStringToWasm0(url, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.libcurl_set_websocket(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * Currently configured transport name. Wisp only supports wisp;
     * returns the string "wisp".
     * @returns {any}
     */
    get transport() {
        const ret = wasm.libcurl_transport(this.__wbg_ptr);
        return ret;
    }
    /**
     * Version string.
     * @returns {any}
     */
    get version() {
        const ret = wasm.libcurl_version(this.__wbg_ptr);
        return ret;
    }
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
     * @returns {Promise<void>}
     */
    warm_mux() {
        const ret = wasm.libcurl_warm_mux(this.__wbg_ptr);
        return ret;
    }
}
if (Symbol.dispose) LibCurl.prototype[Symbol.dispose] = LibCurl.prototype.free;

/**
 * WebSocket-over-wisp for LibCurl. Same API surface as the browser's
 * `WebSocket` constructor: `new LibCurlWebSocket(url, protocols)`.
 * Requires a prior `LibCurl` instance to have been constructed (the
 * most-recently-created one is used).
 */
export class LibCurlWebSocket {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        LibCurlWebSocketFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_libcurlwebsocket_free(ptr, 0);
    }
    /**
     * @param {string} event
     * @param {any} cb
     */
    addEventListener(event, cb) {
        const ptr0 = passStringToWasm0(event, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.libcurlwebsocket_addEventListener(this.__wbg_ptr, ptr0, len0, cb);
    }
    /**
     * @param {number} code
     * @param {string} reason
     */
    close(code, reason) {
        const ptr0 = passStringToWasm0(reason, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.libcurlwebsocket_close(this.__wbg_ptr, code, ptr0, len0);
    }
    /**
     * @param {string} url
     * @param {string[] | null} [protocols]
     */
    constructor(url, protocols) {
        const ptr0 = passStringToWasm0(url, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        var ptr1 = isLikeNone(protocols) ? 0 : passArrayJsValueToWasm0(protocols, wasm.__wbindgen_malloc);
        var len1 = WASM_VECTOR_LEN;
        const ret = wasm.libcurlwebsocket_new(ptr0, len0, ptr1, len1);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        this.__wbg_ptr = ret[0];
        LibCurlWebSocketFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * @returns {number}
     */
    get ready_state() {
        const ret = wasm.libcurlwebsocket_ready_state(this.__wbg_ptr);
        return ret;
    }
    /**
     * @param {string} event
     * @param {any} cb
     */
    removeEventListener(event, cb) {
        const ptr0 = passStringToWasm0(event, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.libcurlwebsocket_removeEventListener(this.__wbg_ptr, ptr0, len0, cb);
    }
    /**
     * @param {any} data
     */
    send(data) {
        wasm.libcurlwebsocket_send(this.__wbg_ptr, data);
    }
    /**
     * @param {any} cb
     */
    set onclose(cb) {
        wasm.libcurlwebsocket_set_onclose(this.__wbg_ptr, cb);
    }
    /**
     * @param {any} cb
     */
    set onerror(cb) {
        wasm.libcurlwebsocket_set_onerror(this.__wbg_ptr, cb);
    }
    /**
     * @param {any} cb
     */
    set onmessage(cb) {
        wasm.libcurlwebsocket_set_onmessage(this.__wbg_ptr, cb);
    }
    /**
     * @param {any} cb
     */
    set onopen(cb) {
        wasm.libcurlwebsocket_set_onopen(this.__wbg_ptr, cb);
    }
}
if (Symbol.dispose) LibCurlWebSocket.prototype[Symbol.dispose] = LibCurlWebSocket.prototype.free;

/**
 * The libcurl-shaped low-level handle. Configure with `setopt(key, value)`
 * then call `perform()`.
 */
export class Wisp {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        WispFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_wisp_free(ptr, 0);
    }
    /**
     * Construct a new handle.
     */
    constructor() {
        const ret = wasm.wisp_new();
        this.__wbg_ptr = ret;
        WispFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * Perform the configured request. Returns Promise<{status, body}>.
     * @returns {Promise<any>}
     */
    perform() {
        const ret = wasm.wisp_perform(this.__wbg_ptr);
        return ret;
    }
    /**
     * Set a table-driven option.
     *
     * Supported keys today (string form): "url", "method", "header",
     * "user-agent", "verbose", "insecure".
     *
     * Real libcurl-parity setopt maps onto `drift_core::Opt` and covers
     * ~15 options; more will land as consumers ask.
     * @param {string} key
     * @param {any} value
     */
    setopt(key, value) {
        const ptr0 = passStringToWasm0(key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wisp_setopt(this.__wbg_ptr, ptr0, len0, value);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
}
if (Symbol.dispose) Wisp.prototype[Symbol.dispose] = Wisp.prototype.free;

/**
 * The high-level Wisp client.
 */
export class WispClient {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        WispClientFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_wispclient_free(ptr, 0);
    }
    /**
     * Connect a WebSocket over the wisp tunnel.
     *
     * `url` — a `ws://` or `wss://` URL for the destination WebSocket server.
     * `protocols` — optional JS array of sub-protocol strings, or null/undefined.
     * `_headers` — not yet supported (reserved for future use).
     *
     * Returns a `WispWebSocket` object with `send(data)`, `close(code, reason)`,
     * `readyState` getter, and settable `onmessage`, `onclose`, `onerror` callbacks.
     * @param {string} url
     * @param {any} protocols
     * @param {any} _headers
     * @returns {Promise<WispWebSocket>}
     */
    connectWebSocket(url, protocols, _headers) {
        const ptr0 = passStringToWasm0(url, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wispclient_connectWebSocket(this.__wbg_ptr, ptr0, len0, protocols, _headers);
        return ret;
    }
    /**
     * Perform a fetch. Returns a Promise<Response>.
     * `init` can contain `method`, `headers` (object), and `body` (string or Uint8Array).
     * @param {string} url
     * @param {any} init
     * @returns {Promise<Response>}
     */
    fetch(url, init) {
        const ptr0 = passStringToWasm0(url, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wispclient_fetch(this.__wbg_ptr, ptr0, len0, init);
        return ret;
    }
    /**
     * Construct a new WispClient. The transport is not connected until the
     * first `fetch()` call, so construction is synchronous.
     * @param {WispClientOptions} opts
     */
    constructor(opts) {
        _assertClass(opts, WispClientOptions);
        var ptr0 = opts.__destroy_into_raw();
        const ret = wasm.wispclient_new(ptr0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        this.__wbg_ptr = ret[0];
        WispClientFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
}
if (Symbol.dispose) WispClient.prototype[Symbol.dispose] = WispClient.prototype.free;

/**
 * Options for constructing a `WispClient`. Passed as a JS object.
 */
export class WispClientOptions {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        WispClientOptionsFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_wispclientoptions_free(ptr, 0);
    }
    /**
     * Either a wisp WebSocket URL (string) or a MoonbeamRelay object.
     * If a string: Wisp will open a WebSocket to that URL.
     * If an object with an `.attach()` method returning a MessagePort:
     * Wisp will attach and use the MessagePort as its transport.
     * @returns {any}
     */
    get transport() {
        const ret = wasm.__wbg_get_wispclientoptions_transport(this.__wbg_ptr);
        return ret;
    }
    /**
     * Either a wisp WebSocket URL (string) or a MoonbeamRelay object.
     * If a string: Wisp will open a WebSocket to that URL.
     * If an object with an `.attach()` method returning a MessagePort:
     * Wisp will attach and use the MessagePort as its transport.
     * @param {any} arg0
     */
    set transport(arg0) {
        wasm.__wbg_set_wispclientoptions_transport(this.__wbg_ptr, arg0);
    }
    /**
     * @param {any} transport
     */
    constructor(transport) {
        const ret = wasm.wispclientoptions_new(transport);
        this.__wbg_ptr = ret;
        WispClientOptionsFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
}
if (Symbol.dispose) WispClientOptions.prototype[Symbol.dispose] = WispClientOptions.prototype.free;

/**
 * HTTP session — reuses the connection state across fetches. Same as
 * calling `LibCurl.fetch` repeatedly; sessions are just a facade for
 * libcurl.js API compatibility.
 */
export class WispHTTPSession {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        WispHTTPSessionFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_wisphttpsession_free(ptr, 0);
    }
    close() {
        wasm.wisphttpsession_close(this.__wbg_ptr);
    }
    /**
     * @param {string} url
     * @param {any} opts
     * @returns {Promise<Response>}
     */
    fetch(url, opts) {
        const ptr0 = passStringToWasm0(url, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wisphttpsession_fetch(this.__wbg_ptr, ptr0, len0, opts);
        return ret;
    }
    /**
     * @param {any} _opts
     */
    constructor(_opts) {
        const ret = wasm.wisphttpsession_new(_opts);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        this.__wbg_ptr = ret[0];
        WispHTTPSessionFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
}
if (Symbol.dispose) WispHTTPSession.prototype[Symbol.dispose] = WispHTTPSession.prototype.free;

export class WispWebSocket {
    static __wrap(ptr) {
        const obj = Object.create(WispWebSocket.prototype);
        obj.__wbg_ptr = ptr;
        WispWebSocketFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        WispWebSocketFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_wispwebsocket_free(ptr, 0);
    }
    /**
     * @param {string} event
     * @param {any} cb
     */
    addEventListener(event, cb) {
        const ptr0 = passStringToWasm0(event, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.wispwebsocket_addEventListener(this.__wbg_ptr, ptr0, len0, cb);
    }
    /**
     * @param {number} code
     * @param {string} reason
     */
    close(code, reason) {
        const ptr0 = passStringToWasm0(reason, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.wispwebsocket_close(this.__wbg_ptr, code, ptr0, len0);
    }
    /**
     * @returns {number}
     */
    get ready_state() {
        const ret = wasm.wispwebsocket_ready_state(this.__wbg_ptr);
        return ret;
    }
    /**
     * @param {string} event
     * @param {any} cb
     */
    removeEventListener(event, cb) {
        const ptr0 = passStringToWasm0(event, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.wispwebsocket_removeEventListener(this.__wbg_ptr, ptr0, len0, cb);
    }
    /**
     * @param {any} data
     */
    send(data) {
        wasm.wispwebsocket_send(this.__wbg_ptr, data);
    }
    /**
     * @param {any} cb
     */
    set onclose(cb) {
        wasm.wispwebsocket_set_onclose(this.__wbg_ptr, cb);
    }
    /**
     * @param {any} cb
     */
    set onerror(cb) {
        wasm.wispwebsocket_set_onerror(this.__wbg_ptr, cb);
    }
    /**
     * @param {any} cb
     */
    set onmessage(cb) {
        wasm.wispwebsocket_set_onmessage(this.__wbg_ptr, cb);
    }
    /**
     * @param {any} cb
     */
    set onopen(cb) {
        wasm.wispwebsocket_set_onopen(this.__wbg_ptr, cb);
    }
}
if (Symbol.dispose) WispWebSocket.prototype[Symbol.dispose] = WispWebSocket.prototype.free;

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
 * @param {any} obj
 * @returns {MessagePort}
 */
export function attachMoonbeam(obj) {
    const ret = wasm.attachMoonbeam(obj);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return takeFromExternrefTable0(ret[0]);
}

export function init() {
    wasm.init();
}
function __wbg_get_imports() {
    const import0 = {
        __proto__: null,
        __wbg___wbindgen_debug_string_c25d447a39f5578f: function(arg0, arg1) {
            const ret = debugString(arg1);
            const ptr1 = passStringToWasm0(ret, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            getDataViewMemory0().setInt32(arg0 + 4 * 1, len1, true);
            getDataViewMemory0().setInt32(arg0 + 4 * 0, ptr1, true);
        },
        __wbg___wbindgen_is_function_1ff95bcc5517c252: function(arg0) {
            const ret = typeof(arg0) === 'function';
            return ret;
        },
        __wbg___wbindgen_is_null_ea9085d691f535d3: function(arg0) {
            const ret = arg0 === null;
            return ret;
        },
        __wbg___wbindgen_is_object_a27215656b807791: function(arg0) {
            const val = arg0;
            const ret = typeof(val) === 'object' && val !== null;
            return ret;
        },
        __wbg___wbindgen_is_string_ea5e6cc2e4141dfe: function(arg0) {
            const ret = typeof(arg0) === 'string';
            return ret;
        },
        __wbg___wbindgen_is_undefined_c05833b95a3cf397: function(arg0) {
            const ret = arg0 === undefined;
            return ret;
        },
        __wbg___wbindgen_string_get_b0ca35b86a603356: function(arg0, arg1) {
            const obj = arg1;
            const ret = typeof(obj) === 'string' ? obj : undefined;
            var ptr1 = isLikeNone(ret) ? 0 : passStringToWasm0(ret, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len1 = WASM_VECTOR_LEN;
            getDataViewMemory0().setInt32(arg0 + 4 * 1, len1, true);
            getDataViewMemory0().setInt32(arg0 + 4 * 0, ptr1, true);
        },
        __wbg___wbindgen_throw_344f42d3211c4765: function(arg0, arg1) {
            throw new Error(getStringFromWasm0(arg0, arg1));
        },
        __wbg__wbg_cb_unref_fffb441def202758: function(arg0) {
            arg0._wbg_cb_unref();
        },
        __wbg_append_01c74e5c6b58aa64: function() { return handleError(function (arg0, arg1, arg2, arg3, arg4) {
            arg0.append(getStringFromWasm0(arg1, arg2), getStringFromWasm0(arg3, arg4));
        }, arguments); },
        __wbg_buffer_54b87055582c8a81: function(arg0) {
            const ret = arg0.buffer;
            return ret;
        },
        __wbg_call_8a2dd23819f8a60a: function() { return handleError(function (arg0, arg1) {
            const ret = arg0.call(arg1);
            return ret;
        }, arguments); },
        __wbg_call_a6e5c5dce5018821: function() { return handleError(function (arg0, arg1, arg2) {
            const ret = arg0.call(arg1, arg2);
            return ret;
        }, arguments); },
        __wbg_close_3423cc7dafc477bb: function(arg0) {
            arg0.close();
        },
        __wbg_close_c65ca0257e895318: function() { return handleError(function (arg0) {
            arg0.close();
        }, arguments); },
        __wbg_crypto_38df2bab126b63dc: function(arg0) {
            const ret = arg0.crypto;
            return ret;
        },
        __wbg_data_328de4280640da92: function(arg0) {
            const ret = arg0.data;
            return ret;
        },
        __wbg_driftbody_new: function(arg0) {
            const ret = DriftBody.__wrap(arg0);
            return ret;
        },
        __wbg_entries_015dc610cd81ede0: function(arg0) {
            const ret = Object.entries(arg0);
            return ret;
        },
        __wbg_error_744744ff0c9861e6: function(arg0) {
            console.error(arg0);
        },
        __wbg_getRandomValues_c44a50d8cfdaebeb: function() { return handleError(function (arg0, arg1) {
            arg0.getRandomValues(arg1);
        }, arguments); },
        __wbg_get_507a50627bffa49b: function(arg0, arg1) {
            const ret = arg0[arg1 >>> 0];
            return ret;
        },
        __wbg_get_78f252d074a84d0b: function() { return handleError(function (arg0, arg1) {
            const ret = Reflect.get(arg0, arg1);
            return ret;
        }, arguments); },
        __wbg_instanceof_ArrayBuffer_4480b9e0068a8adb: function(arg0) {
            let result;
            try {
                result = arg0 instanceof ArrayBuffer;
            } catch (_) {
                result = false;
            }
            const ret = result;
            return ret;
        },
        __wbg_instanceof_MessagePort_b17bf77c564b57da: function(arg0) {
            let result;
            try {
                result = arg0 instanceof MessagePort;
            } catch (_) {
                result = false;
            }
            const ret = result;
            return ret;
        },
        __wbg_instanceof_Object_33f20e6f12439f3e: function(arg0) {
            let result;
            try {
                result = arg0 instanceof Object;
            } catch (_) {
                result = false;
            }
            const ret = result;
            return ret;
        },
        __wbg_instanceof_Uint8Array_309b927aaf7a3fc7: function(arg0) {
            let result;
            try {
                result = arg0 instanceof Uint8Array;
            } catch (_) {
                result = false;
            }
            const ret = result;
            return ret;
        },
        __wbg_isArray_0677c962b281d01a: function(arg0) {
            const ret = Array.isArray(arg0);
            return ret;
        },
        __wbg_is_7b9d0b289033c7de: function(arg0, arg1) {
            const ret = Object.is(arg0, arg1);
            return ret;
        },
        __wbg_length_1f0964f4a5e2c6d8: function(arg0) {
            const ret = arg0.length;
            return ret;
        },
        __wbg_length_370319915dc99107: function(arg0) {
            const ret = arg0.length;
            return ret;
        },
        __wbg_msCrypto_bd5a034af96bcba6: function(arg0) {
            const ret = arg0.msCrypto;
            return ret;
        },
        __wbg_new_0d809930cd1354c6: function() { return handleError(function () {
            const ret = new Headers();
            return ret;
        }, arguments); },
        __wbg_new_bf8729ffe10e9ee7: function() { return handleError(function (arg0, arg1) {
            const ret = new WebSocket(getStringFromWasm0(arg0, arg1));
            return ret;
        }, arguments); },
        __wbg_new_cd45aabdf6073e84: function(arg0) {
            const ret = new Uint8Array(arg0);
            return ret;
        },
        __wbg_new_da52cf8fe3429cb2: function() {
            const ret = new Object();
            return ret;
        },
        __wbg_new_from_slice_77cdfb7977362f3c: function(arg0, arg1) {
            const ret = new Uint8Array(getArrayU8FromWasm0(arg0, arg1));
            return ret;
        },
        __wbg_new_typed_1824d93f294193e5: function(arg0, arg1) {
            try {
                var state0 = {a: arg0, b: arg1};
                var cb0 = (arg0, arg1) => {
                    const a = state0.a;
                    state0.a = 0;
                    try {
                        return wasm_bindgen_3ba650b14aa59c48___convert__closures_____invoke___js_sys_4832ca667775ce09___Function_fn_wasm_bindgen_3ba650b14aa59c48___JsValue_____wasm_bindgen_3ba650b14aa59c48___sys__Undefined___js_sys_4832ca667775ce09___Function_fn_wasm_bindgen_3ba650b14aa59c48___JsValue_____wasm_bindgen_3ba650b14aa59c48___sys__Undefined_______true_(a, state0.b, arg0, arg1);
                    } finally {
                        state0.a = a;
                    }
                };
                const ret = new Promise(cb0);
                return ret;
            } finally {
                state0.a = 0;
            }
        },
        __wbg_new_with_length_e6785c33c8e4cce8: function(arg0) {
            const ret = new Uint8Array(arg0 >>> 0);
            return ret;
        },
        __wbg_new_with_opt_buffer_source_and_init_c8d6537f14c8efb5: function() { return handleError(function (arg0, arg1) {
            const ret = new Response(arg0, arg1);
            return ret;
        }, arguments); },
        __wbg_node_84ea875411254db1: function(arg0) {
            const ret = arg0.node;
            return ret;
        },
        __wbg_now_390768da5ee9e776: function(arg0) {
            const ret = arg0.now();
            return ret;
        },
        __wbg_now_86c0d4ba3fa605b8: function() {
            const ret = Date.now();
            return ret;
        },
        __wbg_postMessage_b80f20949a4b4f55: function() { return handleError(function (arg0, arg1) {
            arg0.postMessage(arg1);
        }, arguments); },
        __wbg_process_44c7a14e11e9f69e: function(arg0) {
            const ret = arg0.process;
            return ret;
        },
        __wbg_prototypesetcall_4770620bbe4688a0: function(arg0, arg1, arg2) {
            Uint8Array.prototype.set.call(getArrayU8FromWasm0(arg0, arg1), arg2);
        },
        __wbg_queueMicrotask_0ab5b2d2393e99b9: function(arg0) {
            const ret = arg0.queueMicrotask;
            return ret;
        },
        __wbg_queueMicrotask_6a09b7bc46549209: function(arg0) {
            queueMicrotask(arg0);
        },
        __wbg_randomFillSync_6c25eac9869eb53c: function() { return handleError(function (arg0, arg1) {
            arg0.randomFillSync(arg1);
        }, arguments); },
        __wbg_require_b4edbdcf3e2a1ef0: function() { return handleError(function () {
            const ret = module.require;
            return ret;
        }, arguments); },
        __wbg_resolve_2191a4dfe481c25b: function(arg0) {
            const ret = Promise.resolve(arg0);
            return ret;
        },
        __wbg_send_a321b376d40ec867: function() { return handleError(function (arg0, arg1, arg2) {
            arg0.send(getArrayU8FromWasm0(arg1, arg2));
        }, arguments); },
        __wbg_set_0de9c62c23d04ad5: function() { return handleError(function (arg0, arg1, arg2, arg3, arg4) {
            arg0.set(getStringFromWasm0(arg1, arg2), getStringFromWasm0(arg3, arg4));
        }, arguments); },
        __wbg_set_8535240470bf2500: function() { return handleError(function (arg0, arg1, arg2) {
            const ret = Reflect.set(arg0, arg1, arg2);
            return ret;
        }, arguments); },
        __wbg_set_binaryType_a37b086c78ca7c29: function(arg0, arg1) {
            arg0.binaryType = __wbindgen_enum_BinaryType[arg1];
        },
        __wbg_set_headers_4be66d6f175ce615: function(arg0, arg1) {
            arg0.headers = arg1;
        },
        __wbg_set_onclose_f706475385ecce07: function(arg0, arg1) {
            arg0.onclose = arg1;
        },
        __wbg_set_onerror_9f5773fd31512333: function(arg0, arg1) {
            arg0.onerror = arg1;
        },
        __wbg_set_onmessage_836d2f72130b4706: function(arg0, arg1) {
            arg0.onmessage = arg1;
        },
        __wbg_set_onmessage_d511b70365304094: function(arg0, arg1) {
            arg0.onmessage = arg1;
        },
        __wbg_set_onopen_4f65470ae522a61a: function(arg0, arg1) {
            arg0.onopen = arg1;
        },
        __wbg_set_status_3593dfcb55e7ee3c: function(arg0, arg1) {
            arg0.status = arg1;
        },
        __wbg_start_d0cdf16ff965b3f3: function(arg0) {
            arg0.start();
        },
        __wbg_static_accessor_GLOBAL_4ef717fb391d88b7: function() {
            const ret = typeof global === 'undefined' ? null : global;
            return isLikeNone(ret) ? 0 : addToExternrefTable0(ret);
        },
        __wbg_static_accessor_GLOBAL_THIS_8d1badc68b5a74f4: function() {
            const ret = typeof globalThis === 'undefined' ? null : globalThis;
            return isLikeNone(ret) ? 0 : addToExternrefTable0(ret);
        },
        __wbg_static_accessor_SELF_146583524fe1469b: function() {
            const ret = typeof self === 'undefined' ? null : self;
            return isLikeNone(ret) ? 0 : addToExternrefTable0(ret);
        },
        __wbg_static_accessor_WINDOW_f2829a2234d7819e: function() {
            const ret = typeof window === 'undefined' ? null : window;
            return isLikeNone(ret) ? 0 : addToExternrefTable0(ret);
        },
        __wbg_subarray_3ed232c8a6baee09: function(arg0, arg1, arg2) {
            const ret = arg0.subarray(arg1 >>> 0, arg2 >>> 0);
            return ret;
        },
        __wbg_then_6ec10ae38b3e92f7: function(arg0, arg1) {
            const ret = arg0.then(arg1);
            return ret;
        },
        __wbg_versions_276b2795b1c6a219: function(arg0) {
            const ret = arg0.versions;
            return ret;
        },
        __wbg_wispwebsocket_new: function(arg0) {
            const ret = WispWebSocket.__wrap(arg0);
            return ret;
        },
        __wbindgen_cast_0000000000000001: function(arg0, arg1) {
            // Cast intrinsic for `Closure(Closure { owned: true, function: Function { arguments: [Externref], shim_idx: 1156, ret: Result(Unit), inner_ret: Some(Result(Unit)) }, mutable: true }) -> Externref`.
            const ret = makeMutClosure(arg0, arg1, wasm_bindgen_3ba650b14aa59c48___convert__closures_____invoke___wasm_bindgen_3ba650b14aa59c48___JsValue__core_6a51abefd5362b2___result__Result_____wasm_bindgen_3ba650b14aa59c48___JsError___true_);
            return ret;
        },
        __wbindgen_cast_0000000000000002: function(arg0, arg1) {
            // Cast intrinsic for `Closure(Closure { owned: true, function: Function { arguments: [Externref], shim_idx: 13, ret: Unit, inner_ret: Some(Unit) }, mutable: true }) -> Externref`.
            const ret = makeMutClosure(arg0, arg1, wasm_bindgen_3ba650b14aa59c48___convert__closures_____invoke___wasm_bindgen_3ba650b14aa59c48___JsValue______true_);
            return ret;
        },
        __wbindgen_cast_0000000000000003: function(arg0, arg1) {
            // Cast intrinsic for `Closure(Closure { owned: true, function: Function { arguments: [NamedExternref("CloseEvent")], shim_idx: 13, ret: Unit, inner_ret: Some(Unit) }, mutable: true }) -> Externref`.
            const ret = makeMutClosure(arg0, arg1, wasm_bindgen_3ba650b14aa59c48___convert__closures_____invoke___wasm_bindgen_3ba650b14aa59c48___JsValue______true__2);
            return ret;
        },
        __wbindgen_cast_0000000000000004: function(arg0, arg1) {
            // Cast intrinsic for `Closure(Closure { owned: true, function: Function { arguments: [NamedExternref("Event")], shim_idx: 13, ret: Unit, inner_ret: Some(Unit) }, mutable: true }) -> Externref`.
            const ret = makeMutClosure(arg0, arg1, wasm_bindgen_3ba650b14aa59c48___convert__closures_____invoke___wasm_bindgen_3ba650b14aa59c48___JsValue______true__3);
            return ret;
        },
        __wbindgen_cast_0000000000000005: function(arg0, arg1) {
            // Cast intrinsic for `Closure(Closure { owned: true, function: Function { arguments: [NamedExternref("MessageEvent")], shim_idx: 314, ret: Unit, inner_ret: Some(Unit) }, mutable: true }) -> Externref`.
            const ret = makeMutClosure(arg0, arg1, wasm_bindgen_3ba650b14aa59c48___convert__closures_____invoke___web_sys_561802c179f6cbfd___features__gen_MessageEvent__MessageEvent______true_);
            return ret;
        },
        __wbindgen_cast_0000000000000006: function(arg0) {
            // Cast intrinsic for `F64 -> Externref`.
            const ret = arg0;
            return ret;
        },
        __wbindgen_cast_0000000000000007: function(arg0, arg1) {
            // Cast intrinsic for `Ref(Slice(U8)) -> NamedExternref("Uint8Array")`.
            const ret = getArrayU8FromWasm0(arg0, arg1);
            return ret;
        },
        __wbindgen_cast_0000000000000008: function(arg0, arg1) {
            // Cast intrinsic for `Ref(String) -> Externref`.
            const ret = getStringFromWasm0(arg0, arg1);
            return ret;
        },
        __wbindgen_init_externref_table: function() {
            const table = wasm.__wbindgen_externrefs;
            const offset = table.grow(4);
            table.set(0, undefined);
            table.set(offset + 0, undefined);
            table.set(offset + 1, null);
            table.set(offset + 2, true);
            table.set(offset + 3, false);
        },
    };
    return {
        __proto__: null,
        "./drift_wasm_bg.js": import0,
    };
}

function wasm_bindgen_3ba650b14aa59c48___convert__closures_____invoke___wasm_bindgen_3ba650b14aa59c48___JsValue______true_(arg0, arg1, arg2) {
    wasm.wasm_bindgen_3ba650b14aa59c48___convert__closures_____invoke___wasm_bindgen_3ba650b14aa59c48___JsValue______true_(arg0, arg1, arg2);
}

function wasm_bindgen_3ba650b14aa59c48___convert__closures_____invoke___wasm_bindgen_3ba650b14aa59c48___JsValue______true__2(arg0, arg1, arg2) {
    wasm.wasm_bindgen_3ba650b14aa59c48___convert__closures_____invoke___wasm_bindgen_3ba650b14aa59c48___JsValue______true__2(arg0, arg1, arg2);
}

function wasm_bindgen_3ba650b14aa59c48___convert__closures_____invoke___wasm_bindgen_3ba650b14aa59c48___JsValue______true__3(arg0, arg1, arg2) {
    wasm.wasm_bindgen_3ba650b14aa59c48___convert__closures_____invoke___wasm_bindgen_3ba650b14aa59c48___JsValue______true__3(arg0, arg1, arg2);
}

function wasm_bindgen_3ba650b14aa59c48___convert__closures_____invoke___web_sys_561802c179f6cbfd___features__gen_MessageEvent__MessageEvent______true_(arg0, arg1, arg2) {
    wasm.wasm_bindgen_3ba650b14aa59c48___convert__closures_____invoke___web_sys_561802c179f6cbfd___features__gen_MessageEvent__MessageEvent______true_(arg0, arg1, arg2);
}

function wasm_bindgen_3ba650b14aa59c48___convert__closures_____invoke___wasm_bindgen_3ba650b14aa59c48___JsValue__core_6a51abefd5362b2___result__Result_____wasm_bindgen_3ba650b14aa59c48___JsError___true_(arg0, arg1, arg2) {
    const ret = wasm.wasm_bindgen_3ba650b14aa59c48___convert__closures_____invoke___wasm_bindgen_3ba650b14aa59c48___JsValue__core_6a51abefd5362b2___result__Result_____wasm_bindgen_3ba650b14aa59c48___JsError___true_(arg0, arg1, arg2);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

function wasm_bindgen_3ba650b14aa59c48___convert__closures_____invoke___js_sys_4832ca667775ce09___Function_fn_wasm_bindgen_3ba650b14aa59c48___JsValue_____wasm_bindgen_3ba650b14aa59c48___sys__Undefined___js_sys_4832ca667775ce09___Function_fn_wasm_bindgen_3ba650b14aa59c48___JsValue_____wasm_bindgen_3ba650b14aa59c48___sys__Undefined_______true_(arg0, arg1, arg2, arg3) {
    wasm.wasm_bindgen_3ba650b14aa59c48___convert__closures_____invoke___js_sys_4832ca667775ce09___Function_fn_wasm_bindgen_3ba650b14aa59c48___JsValue_____wasm_bindgen_3ba650b14aa59c48___sys__Undefined___js_sys_4832ca667775ce09___Function_fn_wasm_bindgen_3ba650b14aa59c48___JsValue_____wasm_bindgen_3ba650b14aa59c48___sys__Undefined_______true_(arg0, arg1, arg2, arg3);
}


const __wbindgen_enum_BinaryType = ["blob", "arraybuffer"];
const DriftBodyFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_driftbody_free(ptr, 1));
const LibCurlFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_libcurl_free(ptr, 1));
const LibCurlWebSocketFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_libcurlwebsocket_free(ptr, 1));
const WispFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_wisp_free(ptr, 1));
const WispClientFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_wispclient_free(ptr, 1));
const WispClientOptionsFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_wispclientoptions_free(ptr, 1));
const WispHTTPSessionFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_wisphttpsession_free(ptr, 1));
const WispWebSocketFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_wispwebsocket_free(ptr, 1));

function addToExternrefTable0(obj) {
    const idx = wasm.__externref_table_alloc();
    wasm.__wbindgen_externrefs.set(idx, obj);
    return idx;
}

function _assertClass(instance, klass) {
    if (!(instance instanceof klass)) {
        throw new Error(`expected instance of ${klass.name}`);
    }
}

const CLOSURE_DTORS = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(state => wasm.__wbindgen_destroy_closure(state.a, state.b));

function debugString(val) {
    // primitive types
    const type = typeof val;
    if (type == 'number' || type == 'boolean' || val == null) {
        return  `${val}`;
    }
    if (type == 'string') {
        return `"${val}"`;
    }
    if (type == 'symbol') {
        const description = val.description;
        if (description == null) {
            return 'Symbol';
        } else {
            return `Symbol(${description})`;
        }
    }
    if (type == 'function') {
        const name = val.name;
        if (typeof name == 'string' && name.length > 0) {
            return `Function(${name})`;
        } else {
            return 'Function';
        }
    }
    // objects
    if (Array.isArray(val)) {
        const length = val.length;
        let debug = '[';
        if (length > 0) {
            debug += debugString(val[0]);
        }
        for(let i = 1; i < length; i++) {
            debug += ', ' + debugString(val[i]);
        }
        debug += ']';
        return debug;
    }
    // Test for built-in
    const builtInMatches = /\[object ([^\]]+)\]/.exec(toString.call(val));
    let className;
    if (builtInMatches && builtInMatches.length > 1) {
        className = builtInMatches[1];
    } else {
        // Failed to match the standard '[object ClassName]'
        return toString.call(val);
    }
    if (className == 'Object') {
        // we're a user defined class or Object
        // JSON.stringify avoids problems with cycles, and is generally much
        // easier than looping through ownProperties of `val`.
        try {
            return 'Object(' + JSON.stringify(val) + ')';
        } catch (_) {
            return 'Object';
        }
    }
    // errors
    if (val instanceof Error) {
        return `${val.name}: ${val.message}\n${val.stack}`;
    }
    // TODO we could test for more things here, like `Set`s and `Map`s.
    return className;
}

function getArrayU8FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getUint8ArrayMemory0().subarray(ptr / 1, ptr / 1 + len);
}

let cachedDataViewMemory0 = null;
function getDataViewMemory0() {
    if (cachedDataViewMemory0 === null || cachedDataViewMemory0.buffer.detached === true || (cachedDataViewMemory0.buffer.detached === undefined && cachedDataViewMemory0.buffer !== wasm.memory.buffer)) {
        cachedDataViewMemory0 = new DataView(wasm.memory.buffer);
    }
    return cachedDataViewMemory0;
}

function getStringFromWasm0(ptr, len) {
    return decodeText(ptr >>> 0, len);
}

let cachedUint8ArrayMemory0 = null;
function getUint8ArrayMemory0() {
    if (cachedUint8ArrayMemory0 === null || cachedUint8ArrayMemory0.byteLength === 0) {
        cachedUint8ArrayMemory0 = new Uint8Array(wasm.memory.buffer);
    }
    return cachedUint8ArrayMemory0;
}

function handleError(f, args) {
    try {
        return f.apply(this, args);
    } catch (e) {
        const idx = addToExternrefTable0(e);
        wasm.__wbindgen_exn_store(idx);
    }
}

function isLikeNone(x) {
    return x === undefined || x === null;
}

function makeMutClosure(arg0, arg1, f) {
    const state = { a: arg0, b: arg1, cnt: 1 };
    const real = (...args) => {

        // First up with a closure we increment the internal reference
        // count. This ensures that the Rust closure environment won't
        // be deallocated while we're invoking it.
        state.cnt++;
        const a = state.a;
        state.a = 0;
        try {
            return f(a, state.b, ...args);
        } finally {
            state.a = a;
            real._wbg_cb_unref();
        }
    };
    real._wbg_cb_unref = () => {
        if (--state.cnt === 0) {
            wasm.__wbindgen_destroy_closure(state.a, state.b);
            state.a = 0;
            CLOSURE_DTORS.unregister(state);
        }
    };
    CLOSURE_DTORS.register(real, state, state);
    return real;
}

function passArrayJsValueToWasm0(array, malloc) {
    const ptr = malloc(array.length * 4, 4) >>> 0;
    for (let i = 0; i < array.length; i++) {
        const add = addToExternrefTable0(array[i]);
        getDataViewMemory0().setUint32(ptr + 4 * i, add, true);
    }
    WASM_VECTOR_LEN = array.length;
    return ptr;
}

function passStringToWasm0(arg, malloc, realloc) {
    if (realloc === undefined) {
        const buf = cachedTextEncoder.encode(arg);
        const ptr = malloc(buf.length, 1) >>> 0;
        getUint8ArrayMemory0().subarray(ptr, ptr + buf.length).set(buf);
        WASM_VECTOR_LEN = buf.length;
        return ptr;
    }

    let len = arg.length;
    let ptr = malloc(len, 1) >>> 0;

    const mem = getUint8ArrayMemory0();

    let offset = 0;

    for (; offset < len; offset++) {
        const code = arg.charCodeAt(offset);
        if (code > 0x7F) break;
        mem[ptr + offset] = code;
    }
    if (offset !== len) {
        if (offset !== 0) {
            arg = arg.slice(offset);
        }
        ptr = realloc(ptr, len, len = offset + arg.length * 3, 1) >>> 0;
        const view = getUint8ArrayMemory0().subarray(ptr + offset, ptr + len);
        const ret = cachedTextEncoder.encodeInto(arg, view);

        offset += ret.written;
        ptr = realloc(ptr, len, offset, 1) >>> 0;
    }

    WASM_VECTOR_LEN = offset;
    return ptr;
}

function takeFromExternrefTable0(idx) {
    const value = wasm.__wbindgen_externrefs.get(idx);
    wasm.__externref_table_dealloc(idx);
    return value;
}

let cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
cachedTextDecoder.decode();
const MAX_SAFARI_DECODE_BYTES = 2146435072;
let numBytesDecoded = 0;
function decodeText(ptr, len) {
    numBytesDecoded += len;
    if (numBytesDecoded >= MAX_SAFARI_DECODE_BYTES) {
        cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
        cachedTextDecoder.decode();
        numBytesDecoded = len;
    }
    return cachedTextDecoder.decode(getUint8ArrayMemory0().subarray(ptr, ptr + len));
}

const cachedTextEncoder = new TextEncoder();

if (!('encodeInto' in cachedTextEncoder)) {
    cachedTextEncoder.encodeInto = function (arg, view) {
        const buf = cachedTextEncoder.encode(arg);
        view.set(buf);
        return {
            read: arg.length,
            written: buf.length
        };
    };
}

let WASM_VECTOR_LEN = 0;

let wasmModule, wasmInstance, wasm;
function __wbg_finalize_init(instance, module) {
    wasmInstance = instance;
    wasm = instance.exports;
    wasmModule = module;
    cachedDataViewMemory0 = null;
    cachedUint8ArrayMemory0 = null;
    wasm.__wbindgen_start();
    return wasm;
}

async function __wbg_load(module, imports) {
    if (typeof Response === 'function' && module instanceof Response) {
        if (typeof WebAssembly.instantiateStreaming === 'function') {
            try {
                return await WebAssembly.instantiateStreaming(module, imports);
            } catch (e) {
                const validResponse = module.ok && expectedResponseType(module.type);

                if (validResponse && module.headers.get('Content-Type') !== 'application/wasm') {
                    console.warn("`WebAssembly.instantiateStreaming` failed because your server does not serve Wasm with `application/wasm` MIME type. Falling back to `WebAssembly.instantiate` which is slower. Original error:\n", e);

                } else { throw e; }
            }
        }

        const bytes = await module.arrayBuffer();
        return await WebAssembly.instantiate(bytes, imports);
    } else {
        const instance = await WebAssembly.instantiate(module, imports);

        if (instance instanceof WebAssembly.Instance) {
            return { instance, module };
        } else {
            return instance;
        }
    }

    function expectedResponseType(type) {
        switch (type) {
            case 'basic': case 'cors': case 'default': return true;
        }
        return false;
    }
}

function initSync(module) {
    if (wasm !== undefined) return wasm;


    if (module !== undefined) {
        if (Object.getPrototypeOf(module) === Object.prototype) {
            ({module} = module)
        } else {
            console.warn('using deprecated parameters for `initSync()`; pass a single object instead')
        }
    }

    const imports = __wbg_get_imports();
    if (!(module instanceof WebAssembly.Module)) {
        module = new WebAssembly.Module(module);
    }
    const instance = new WebAssembly.Instance(module, imports);
    return __wbg_finalize_init(instance, module);
}

async function __wbg_init(module_or_path) {
    if (wasm !== undefined) return wasm;


    if (module_or_path !== undefined) {
        if (Object.getPrototypeOf(module_or_path) === Object.prototype) {
            ({module_or_path} = module_or_path)
        } else {
            console.warn('using deprecated parameters for the initialization function; pass a single object instead')
        }
    }

    if (module_or_path === undefined) {
        module_or_path = new URL('drift_wasm_bg.wasm', import.meta.url);
    }
    const imports = __wbg_get_imports();

    if (typeof module_or_path === 'string' || (typeof Request === 'function' && module_or_path instanceof Request) || (typeof URL === 'function' && module_or_path instanceof URL)) {
        module_or_path = fetch(module_or_path);
    }

    const { instance, module } = await __wbg_load(await module_or_path, imports);

    return __wbg_finalize_init(instance, module);
}

export { initSync, __wbg_init as default };
