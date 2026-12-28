importScripts("uv.bundle.js");
importScripts("uv.config.js");
importScripts(__uv$config.sw || "uv.sw.js");
importScripts("cookie-store.js");
importScripts("/extensions-dnr-matcher.js");

const uv = new UVServiceWorker();
const COOKIE_CHANNEL = "__unstable_cookie_sync";
// Single long-lived BroadcastChannel — no per-response construction/teardown cost
const cookieBC = new BroadcastChannel(COOKIE_CHANNEL);
let adblockEnabled = true;
let adblockCount = 0;

// ─── Extension runtime (DNR + messaging) ────────────────────────────────────
// This worker is the extension background's fetch enforcer: compiled DNR rules
// from IndexedDB are applied here before adblock. Extension runtime messages
// (content script <-> background) are relayed on __unstable_ext_ctrl to/from
// extensions-sw.js.

const EXT_CTRL_CHANNEL = "__unstable_ext_ctrl";
const extCtrlBC = new BroadcastChannel(EXT_CTRL_CHANNEL);
// Pending content-script -> background replies: message id -> client (ServiceWorker)
const extPending = new Map();
let extDnrRuleset = null;
let extDnrLoaded = false;
const dnrMatcher = self.__unstableDnr;

async function loadExtDnrRuleset() {
  if (extDnrLoaded) return extDnrRuleset;
  extDnrLoaded = true;
  try {
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open("$unstable_extensions", 1);
      r.onerror = () => rej(r.error);
      r.onsuccess = () => res(r.result);
    });
    const all = await new Promise((res) => {
      const tx = db.transaction("bundles", "readonly");
      const req = tx.objectStore("bundles").getAll();
      req.onsuccess = () => res(req.result || []);
    });
    const rules = [];
    for (const stored of all) {
      let bundle = stored;
      if (bundle && bundle.enabled === false) continue;
      const ruleset = bundle && bundle.rules;
      if (ruleset && Array.isArray(ruleset.rules)) {
        for (const r of ruleset.rules) rules.push(r);
      }
    }
    rules.sort((a, b) => {
      const pb = (b && b.p !== undefined ? b.p : 1);
      const pa = (a && a.p !== undefined ? a.p : 1);
      if (pb !== pa) return pb - pa;
      return (b && b.a === 1 ? -1 : 1) - (a && a.a === 1 ? -1 : 1);
    });
    extDnrRuleset = dnrMatcher.buildRuleSet(rules, {
      total: rules.length, compiled: rules.length, skipped: 0, skippedByAction: {}, skippedByCondition: {},
    });
  } catch (e) {
    console.warn("[extensions-sw] DNR ruleset load failed:", e);
    extDnrRuleset = null;
  }
  return extDnrRuleset;
}
function invalidateExtDnr() { extDnrLoaded = false; extDnrRuleset = null; }

function destToResourceType(destination) {
  const d = String(destination || "").toLowerCase();
  const map = {
    script: "script", images: "image", image: "image", style: "stylesheet",
    stylesheet: "stylesheet", font: "font", fetch: "xmlhttprequest", xhr: "xmlhttprequest",
    media: "media", object: "object", beacon: "beacon", "csp-report": "csp_report",
    navigation: "main_frame", "navigate": "main_frame",
  };
  return map[d] || null;
}

async function dnrShouldBlock(request) {
  try {
    const ruleset = await loadExtDnrRuleset();
    if (!ruleset) return null;
    // Resolve the real target URL: bare requests carry it in x-bare-url.
    let effectiveUrl = request.url;
    try {
      const bare = request.headers.get("x-bare-url");
      if (bare) effectiveUrl = bare;
    } catch { /* ignore */ }
    const u = new URL(effectiveUrl);
    const tail = u.pathname + u.search;
    const ctx = {
      host: u.hostname.toLowerCase(),
      tail,
      protocol: u.protocol,
      initiatorHost: null,
      resourceType: destToResourceType(request.destination),
      method: request.method ? request.method.toLowerCase() : null,
      firstParty: undefined,
    };
    const m = dnrMatcher.matchRules(ruleset, ctx);
    if (!m) return null;
    return m.action === "block" ? "block" : "allow";
  } catch { return null; }
}

// ─── Browser identity ────────────────────────────────────────────────────────
// The proxy must look like the browser that is actually running it. Hardcoding
// Chrome/125 made every request disagree with navigator.userAgent (Chrome/158
// on this machine), which is exactly the mismatch bot checks look for. Read the
// real UA from the worker, derive the client hints from it, and only fill in
// headers the rewriter left out.
const REAL_UA = (self.navigator && self.navigator.userAgent) || "";
const REAL_LANGS = (self.navigator && self.navigator.languages && self.navigator.languages.length)
  ? Array.from(self.navigator.languages)
  : ["en-US", "en"];

function acceptLanguageHeader() {
  return REAL_LANGS.map((lang, i) => {
    if (i === 0) return lang;
    const q = Math.max(0.1, 1 - i * 0.1).toFixed(1);
    return `${lang};q=${q}`;
  }).join(",");
}

const ACCEPT_LANGUAGE = acceptLanguageHeader();

function chromiumMajor(ua) {
  const m = /(?:Chrome|Chromium)\/(\d+)/.exec(ua || "");
  return m ? m[1] : "";
}

function clientHintBrands(ua) {
  const major = chromiumMajor(ua);
  if (!major) return "";
  return `"Chromium";v="${major}", "Google Chrome";v="${major}", "Not?A_Brand";v="24"`;
}

function clientHintPlatform(ua) {
  if (/Windows/i.test(ua)) return '"Windows"';
  if (/Mac OS X|Macintosh/i.test(ua)) return '"macOS"';
  if (/Android/i.test(ua)) return '"Android"';
  if (/CrOS/i.test(ua)) return '"Chrome OS"';
  if (/Linux/i.test(ua)) return '"Linux"';
  return '""';
}

function isMobileUA(ua) {
  return /Mobile|Android|iPhone|iPad/i.test(ua || "");
}


// ─── Adblock rules ──────────────────────────────────────────────────────────
// Fast O(1) hostname Set for whole-domain blocks. Regexes only for path-specific
// rules where the parent domain (e.g. yahoo.com, facebook.com) must stay unblocked.

const AD_HOST_SET = new Set([
  "doubleclick.net", "googlesyndication.com", "googleadservices.com", "google-analytics.com",
  "pagead2.googlesyndication.com", "adservice.google.com", "adsrvr.org", "adnxs.com",
  "ads.pubmatic.com", "adzerk.net", "advertising.com", "media.net", "amazon-adsystem.com",
  "casalemedia.com", "criteo.com", "criteo.net", "contextweb.com", "indexww.com",
  "openx.net", "pubmatic.com", "rubiconproject.com", "sharethrough.com", "sovrn.com",
  "taboola.com", "teads.tv", "thetradedesk.com", "tremorhub.com", "tribalfusion.com",
  "triplelift.com", "yieldmo.com", "yieldmanager.com", "yieldoptimizer.com",
  "yieldtraffic.com", "serving-sys.com", "adition.com", "admicro.vn",
  "adscale.de", "adform.net", "adfox.ru", "adriver.ru", "adspirit.de",
  "adsafeprotected.com", "adsafemedia.com",
  "facebook.net", "connect.facebook.net", "analytics.twitter.com",
  "ads.linkedin.com", "bat.bing.com", "ct.pinterest.com",
  "ads.tiktok.com", "ads.reddit.com",
  "hotjar.com", "mouseflow.com", "fullstory.com", "sentry.io", "bugsnag.com",
  "scorecardresearch.com", "quantserve.com", "comscore.com", "outbrain.com",
  "js.hs-analytics.net", "ads.yahoo.com", "analytics.yahoo.com", "gemini.yahoo.com",
  "adserver.yahoo.com", "securepubads.g.doubleclick.net",
  "exelator.com", "moatads.com", "moat.com",
  "adsymptotic.com", "bluekai.com", "demdex.net", "krxd.net",
  "rlcdn.com", "turn.com",
]);

// Only path-specific rules where the parent domain must stay accessible
const AD_PATH_REGEXES = [
  /googletagmanager\.com\/(gtm\.js|gtag\/|ns\.html)/i,
  /yahoo\.com\/(ssp|adserver)\//i,
  /facebook\.com\/tr\//i,
  /pinterest\.com\/ct\//i,
  /tiktok\.com\/analytics\//i,
  /redditstatic\.com\/ads\//i,
  /amazon-adsystem\.com\/aax2\//i,
  /cdn\.onesignal\.com\/sdks\//i,
  /onesignal\.com\/api\//i,
];

function isAdRequest(url) {
  try {
    const u = new URL(url);
    const host = u.hostname;
    // O(1) exact-host check
    if (AD_HOST_SET.has(host)) return true;
    // Subdomain check: sub.doubleclick.net → doubleclick.net
    const parts = host.split(".");
    for (let i = 1; i < parts.length - 1; i++) {
      if (AD_HOST_SET.has(parts.slice(i).join("."))) return true;
    }
    // Path-specific rules (small set, only runs when host didn't match)
    return AD_PATH_REGEXES.some(r => r.test(host + u.pathname));
  } catch { return false; }
}

function isTrackingUrl(url) {
  try {
    const trackingKeywords = ["utm_", "gclid=", "fbclid=", "mc_cid=", "mc_eid=", "_hsenc=", "_hsmi=", "hsCtaTracking="];
    return trackingKeywords.some(k => url.includes(k));
  } catch { return false; }
}

function stripTrackingParams(url) {
  try {
    const u = new URL(url);
    const params = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "gclid", "fbclid", "mc_cid", "mc_eid", "_hsenc", "_hsmi", "hsCtaTracking"];
    let changed = false;
    for (const p of params) { if (u.searchParams.has(p)) { u.searchParams.delete(p); changed = true; } }
    return changed ? u.toString() : url;
  } catch { return url; }
}

// ─── Download interception ───────────────────────────────────────────────────
// A proxied page can start a download without an `<a download>` anchor: links
// and redirects that answer with `Content-Disposition: attachment` are plain
// navigations. Those are handed to the download manager instead of letting the
// iframe render or save binary data, so the file is streamed through the proxy
// and saved by the browser Unstable runs in.

function isDocumentNavigation(request) {
  return request.mode === "navigate" || request.destination === "document";
}

function isAttachmentResponse(response) {
  try { return /attachment/i.test(response.headers.get("content-disposition") || ""); }
  catch { return false; }
}

function parseDispositionFilename(header) {
  if (!header) return "";
  const extended = /filename\*\s*=\s*([^;]+)/i.exec(header);
  if (extended) {
    const raw = extended[1].trim().replace(/^["']|["']$/g, "");
    const encoded = /^[^']*'[^']*'(.*)$/.exec(raw);
    const value = encoded ? encoded[1] : raw;
    try { return decodeURIComponent(value); } catch { return value; }
  }
  const plain = /filename\s*=\s*("([^"]*)"|([^;]+))/i.exec(header);
  if (plain) return (plain[2] ?? plain[3] ?? "").trim();
  return "";
}

async function reportDownloadToClients(url, response) {
  const info = {
    type: "unstable-download-detected",
    url,
    filename: parseDispositionFilename(response.headers.get("content-disposition") || ""),
    size: Number(response.headers.get("content-length")) || 0,
    mimeType: response.headers.get("content-type") || "",
  };
  try {
    const clientList = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of clientList) {
      try { client.postMessage(info); } catch { /* client gone */ }
    }
  } catch { /* ignore */ }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function isBareRequest(url) { return url.includes("/api/cdn"); }

function isUvRequest(url) { return url.includes("/service/"); }

async function attachCookiesToBareRequest(request) {
  const bareUrl = request.headers.get("x-bare-url");
  if (!bareUrl) return request;
  const cookies = await self.__unstableCookieStore.getCookiesForUrl(bareUrl);
  const bareHeadersRaw = request.headers.get("x-bare-headers");
  let bareHeaders = {};
  try { bareHeaders = JSON.parse(bareHeadersRaw || "{}"); } catch {}
  if (cookies) bareHeaders["cookie"] = cookies;

  // Keep the target request's identity identical to the real browser.
  if (REAL_UA) bareHeaders["user-agent"] = REAL_UA;
  if (!bareHeaders["accept-language"]) bareHeaders["accept-language"] = ACCEPT_LANGUAGE;
  const existingCh = bareHeaders["sec-ch-ua"] || "";
  const major = chromiumMajor(REAL_UA);
  if (major && (!existingCh || !existingCh.includes(`v="${major}"`))) {
    bareHeaders["sec-ch-ua"] = clientHintBrands(REAL_UA);
    bareHeaders["sec-ch-ua-mobile"] = isMobileUA(REAL_UA) ? "?1" : "?0";
    bareHeaders["sec-ch-ua-platform"] = clientHintPlatform(REAL_UA);
  }
  // Only rewrite a referer that would leak the proxy origin; a referer that
  // already points at the target site is legitimate.
  for (const key of ["referer", "Referer"]) {
    const value = bareHeaders[key];
    if (value && String(value).includes(self.location.origin)) bareHeaders[key] = bareUrl;
  }
  if (isTrackingUrl(bareUrl)) { bareHeaders["x-unstable-strip-tracking"] = "1"; }
  const newHeaders = new Headers(request.headers);
  newHeaders.set("x-bare-headers", JSON.stringify(bareHeaders));
  return new Request(request, { headers: newHeaders });
}

async function processBareResponseCookies(response, requestUrl) {
  const xBareHeaders = response.headers.get("x-bare-headers");
  // Fast exit: no bare headers or no set-cookie indicator at all
  if (!xBareHeaders || !xBareHeaders.includes("set-cookie")) return response;
  let parsed;
  try { parsed = JSON.parse(xBareHeaders); } catch { return response; }
  const setCookie = parsed["set-cookie"] || parsed["Set-Cookie"];
  if (!setCookie) return response;
  const setCookieArr = Array.isArray(setCookie) ? setCookie : [setCookie];
  const sourceUrl = requestUrl;
  let changed = false;
  for (const raw of setCookieArr) {
    await self.__unstableCookieStore.setCookie(raw, sourceUrl);
    changed = true;
  }
  delete parsed["set-cookie"];
  delete parsed["Set-Cookie"];
  if (changed) {
    try { cookieBC.postMessage({ type: "cookie-changed", sourceUrl }); } catch {}
  }
  const newHeaders = new Headers(response.headers);
  newHeaders.set("x-bare-headers", JSON.stringify(parsed));
  newHeaders.delete("set-cookie");
  return new Response(response.body, {
    status: response.status, statusText: response.statusText, headers: newHeaders,
  });
}

async function stripResponseHeaders(response) {
  try {
    const stripped = new Headers(response.headers);
    stripped.delete("service-worker-allowed");
    stripped.delete("service-worker");
    stripped.delete("content-security-policy");
    stripped.delete("content-security-policy-report-only");
    stripped.delete("x-frame-options");
    stripped.delete("etag");
    stripped.delete("last-modified");
    // Streamed bodies may change byte count and are already decoded by the
    // transport, so the origin's content-length/content-encoding must not be
    // forwarded to the client.
    stripped.delete("content-length");
    stripped.delete("content-encoding");
    return new Response(response.body, {
      status: response.status, statusText: response.statusText, headers: stripped,
    });
  } catch { return response; }
}

// Absolute URL: proxied documents often carry a <base href="https://site/">
// (Scramjet/UV insert one), so a root-relative "/inject.js" resolves against
// the real site and 404s instead of loading from the proxy origin.
const INJECT_SRC = new URL("inject.js?v=2", self.location.href).href;
const EXTENSIONS_SHIM_SRC = new URL("extensions-shim.js?v=1", self.location.href).href;

// Repair double-encoded URL separators left by the rewriter (see s_sw.js).
function repairUrlEntities(text) {
  return text.replace(/%26amp%3B/gi, "%26");
}

function injectFingerprint(response) {
  const ct = response.headers.get("content-type") || "";
  if (!ct.includes("text/html") || !response.body) return response;
  try {
    const INJECT = `<script src="${INJECT_SRC}"></script><script src="${EXTENSIONS_SHIM_SRC}"></script>`;
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    // Inject right after `<head>` instead of appending after `</html>`.
    //
    // Appending only worked for small documents: on large streamed pages the
    // parser has already finished the document when the trailing chunk arrives,
    // so the element is discarded (the preload scanner still fetches inject.js,
    // which is why it looked like it ran) and none of the spoofing applied.
    // Splicing before `</body>` is also unsafe — that string occurs inside
    // inline scripts and comments (Google's installer page embeds
    // `"</body></html>"` in its DOMPurify bundle) and a chunked transform only
    // sees the current chunk.
    //
    // `<head>` is the first tag in the document, so a small prefix buffer is
    // enough to find it, and running before the page's own scripts means they
    // observe the corrected values.
    const HEAD_SCAN_LIMIT = 64 * 1024;
    let injected = false;
    let buffered = "";

    const transformed = new TransformStream({
      transform(chunk, controller) {
        const text = repairUrlEntities(decoder.decode(chunk, { stream: true }));
        if (!text) return;
        if (injected) { controller.enqueue(encoder.encode(text)); return; }

        buffered += text;
        const match = /<head(?:\s[^>]*)?>/i.exec(buffered);
        if (match) {
          const at = match.index + match[0].length;
          controller.enqueue(encoder.encode(buffered.slice(0, at) + INJECT + buffered.slice(at)));
          buffered = "";
          injected = true;
        } else if (buffered.length > HEAD_SCAN_LIMIT) {
          // No head in sight: emit what we have and fall back to the tail.
          controller.enqueue(encoder.encode(buffered));
          buffered = "";
        }
      },
      flush(controller) {
        const text = repairUrlEntities(decoder.decode());
        controller.enqueue(encoder.encode(buffered + text + (injected ? "" : INJECT)));
        buffered = "";
      },
    });

    const headers = new Headers(response.headers);
    headers.delete("content-length");
    return new Response(response.body.pipeThrough(transformed), {
      status: response.status, statusText: response.statusText, headers,
    });
  } catch { return response; }
}

function isLocalApiOrNavigationRequest(url) {
  try {
    const u = new URL(url);
    const p = u.pathname;
    // Only intercept same-origin requests
    if (u.origin !== self.location.origin) {
      return false;
    }
    return (
      p.startsWith("/api/") ||
      p.startsWith("/baremux/") ||
      p.startsWith("/return") ||
      p.startsWith("/eggs/") ||
      p.startsWith("/sw.js") ||
      p.startsWith("/uv.sw.js") ||
      p.startsWith("/s_sw.js") ||
      p.startsWith("/inject.js") ||
      p.startsWith("/manifest.json") ||
      p.startsWith("/extensions-shim.js") ||
      p.startsWith("/extensions-sw.js") ||
      p.startsWith("/extensions-dnr-matcher.js") ||
      p.startsWith("/extensions-inject.js")
    );
  } catch {
    return false;
  }
}

async function handleRequest(event) {
  const reqUrl = event.request.url;
  let request = event.request;

  if (isLocalApiOrNavigationRequest(reqUrl)) {
    try {
      return await fetch(request, { cache: "no-store" });
    } catch (err) {
      console.warn("Bypassed service worker fetch failed:", reqUrl, err);
      return new Response("Network error", { status: 502 });
    }
  }

  // Extension declarativeNetRequest rules (enforced before adblock).
  const dnrVerdict = await dnrShouldBlock(event.request);
  if (dnrVerdict === "block") return new Response(null, { status: 204 });
  const skipAdblock = dnrVerdict === "allow";

  // Adblock: block known ad/tracker requests
  if (!skipAdblock && adblockEnabled && (isAdRequest(reqUrl) || reqUrl.includes("/cdn-cgi/"))) {
    adblockCount++;
    return new Response(null, { status: 204 });
  }

  // Attach cookies + custom UA to bare requests
  if (isBareRequest(reqUrl)) request = await attachCookiesToBareRequest(request);

  let response;
  if (uv.route(event)) {
    response = await uv.fetch(event);
    response = await stripResponseHeaders(response);
    // Only real documents get the injected client script. HTML fragments
    // fetched by page script must not have a <script> appended.
    if (isDocumentNavigation(event.request)) response = await injectFingerprint(response);
  } else {
    try {
      response = await fetch(request);
    } catch {
      // A subresource that the network cannot reach must not reject
      // respondWith: the browser turns that into an opaque ERR_FAILED with no
      // detail (and a page error). Answer with a plain 502 instead.
      return new Response("Network error", { status: 502, headers: { "content-type": "text/plain; charset=utf-8" } });
    }
  }

  if (isBareRequest(reqUrl)) {
    const bareUrl = event.request.headers.get("x-bare-url");
    response = await processBareResponseCookies(response, bareUrl || reqUrl);
  }

  // Hand attachment navigations to the manager and keep the current page: a 204
  // leaves the document in place, whereas returning the body would either save
  // the file natively (no progress, no entry) or render binary garbage.
  if (isDocumentNavigation(event.request) && isAttachmentResponse(response)) {
    await reportDownloadToClients(event.request.url, response);
    try { response.body?.cancel(); } catch { /* already consumed */ }
    return new Response(null, { status: 204 });
  }

  return response;
}

self.addEventListener("fetch", (event) => {
  // Service workers only receive http(s) requests from the page, but browser
  // extensions can inject requests with other schemes; `fetch()` rejects those
  // with "Failed to fetch" and the rejection surfaces as a page error.
  if (!/^https?:/i.test(event.request.url)) return;
  event.respondWith(handleRequest(event));
});

// Take over as soon as a new worker installs: otherwise the previous build keeps
// proxying (and keeps its bugs) until every tab of the app is closed.
self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("message", async (event) => {
  const { type, data } = event.data || {};
  if (type === "SKIP_WAITING") { self.skipWaiting(); return; }
  if (type === "ADBLOCK") { adblockEnabled = !!data?.enabled; if (!data?.enabled) adblockCount = 0; }
  if (type === "GET_ADBLOCK_COUNT" && event.ports?.[0]) {
    event.ports[0].postMessage({ count: adblockCount });
  }
  if (type === "RESET_ADBLOCK_COUNT") { adblockCount = 0; }
  if (type === "CODEC" && data?.type && self.__uv$setCodec) {
    self.__uv$setCodec(data.type);
    // Re-register the UV config functions
    self.__uv$config.encodeUrl = function(s) { return self.__uv$codecs[data.type].encode(s); };
    self.__uv$config.decodeUrl = function(s) { return self.__uv$codecs[data.type].decode(s); };
  }
  // Referrer control policy: default | strip | origin
  if (type === "REFERRER" && typeof data?.policy === "string") {
    self.__uvReferrerPolicy = data.policy;
  }
  // Extension runtime: content script -> background (forward to extensions-sw.js)
  if (type === EXT_MSG && data?.to === "background" && data?.id && data?.extensionId) {
    extPending.set(data.id, event.source);
    try { extCtrlBC.postMessage({ type: EXT_MSG, to: "background", id: data.id, extensionId: data.extensionId, message: data.message, tabId: data.tabId, frameId: data.frameId, origin: data.origin }); }
    catch { extPending.delete(data.id); }
    return;
  }
  // Extension runtime: background -> content-script reply, relay to the origin client
  if (type === EXT_MSG_REPLY && data?.id) {
    const client = extPending.get(data.id);
    extPending.delete(data.id);
    if (client) { try { client.postMessage({ type: EXT_MSG_REPLY, id: data.id, message: data.message }); } catch { /* client gone */ } }
    return;
  }
  // Extension runtime: background -> content-script message (broadcast to clients)
  if (type === EXT_MSG && data?.to === "content" && data?.extensionId) {
    try {
      const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of clients) {
        try { client.postMessage({ type: EXT_MSG, to: "content", id: data.id, extensionId: data.extensionId, message: data.message, tabId: data.tabId, frameId: data.frameId, origin: data.origin }); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    return;
  }
  // bare-mux getPort: the requester expects a real bare-mux SharedWorker
  // MessagePort transferred back on the port it sent (not a plain object —
  // that yields "Illegal invocation" / "invalid MessagePort").
  if (type === "getPort" && event.ports?.[0]) {
    const replyPort = event.ports[0];
    let answered = false;
    try {
      const worker = new SharedWorker("/baremux/worker.js", "bare-mux-worker");
      replyPort.postMessage(worker.port, [worker.port]);
      answered = true;
    } catch (err) {
      // SharedWorker is not available in some service worker contexts —
      // fall through and forward to a window client instead.
    }
    if (!answered) {
      // Forward to exactly ONE window (a port can only be transferred once).
      // The window's getPort responder replies on it with a SharedWorker port.
      const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const target = clients[0];
      if (target) {
        target.postMessage({ type: "getPort", port: replyPort }, [replyPort]);
      }
    }
  }
});

// Extension control channel: replies from extensions-sw.js and background-initiated
// messages are relayed to the appropriate controlled clients.
extCtrlBC.onmessage = (event) => {
  const d = event.data || {};
  if (d.type === EXT_MSG_REPLY && d.id) {
    const client = extPending.get(d.id);
    extPending.delete(d.id);
    if (client) { try { client.postMessage({ type: EXT_MSG_REPLY, id: d.id, message: d.message }); } catch { /* client gone */ } }
    return;
  }
  if (d.type === EXT_MSG && d.to === "content" && d.extensionId) {
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        try { client.postMessage(d); } catch { /* ignore */ }
      }
    });
    return;
  }
  if (d.type === "reload-extensions" || d.type === "dnr-updated") {
    invalidateExtDnr();
  }
  if (d.type === "extensions-reloaded") {
    invalidateExtDnr();
  }
};

// Invalidate cached DNR ruleset whenever an extension is toggled/reloaded from
// the app page (BroadcastChannel reaches this worker too).
self.addEventListener("message", (event) => {
  const d = event.data || {};
  if (d.type === "reload-extensions" || d.type === "dnr-updated" || d.type === "extensions-reloaded") invalidateExtDnr();
});
