
import { LibCurlWebSocket, WispHTTPSession } from "./drift_wasm.js";
const g = typeof globalThis !== "undefined" ? globalThis : window;
if (g) {
    g.__drift_LibCurlWebSocket = LibCurlWebSocket;
    g.__drift_HTTPSession = WispHTTPSession;
}
