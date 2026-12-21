// Cache-busting version: bump this whenever eggs/scramjet.all.js changes so an
// installed worker re-fetches the bundle instead of reusing its HTTP cache.
importScripts('/eggs/scramjet.all.js?v=5');
const { ScramjetServiceWorker } = $scramjetLoadWorker();

let sw = null;
let configPromise = null;
let adblockEnabled = true;
let scramjetReferrerPolicy = "default";
const adblockByHost = new Map();

importScripts('blocklist-rules.js');

// ─── Easylist-backed blocklist ──────────────────────────────────────────────
// Parsed by scripts/blocklist/build.mjs from easylist and emitted as
// blocklist-rules.js (loaded above via importScripts). Rules fall into:
//   * host rules       — block whole domain + subdomains
//   * path rules       — block domain + path prefix
//   * substring rules  — substring match against host+pathname
//   * regex rules      — regex match against the full URL
// Each has a matching EXCEPTION_* set that overrides blocks (Adblock @@ rules).
// Element hiding (## rules) is injected as a <style> tag into HTML documents.

function ruleMatches(entry, url) {
  try {
    return new RegExp(entry.reSource || "", "i").test(url);
  } catch { return false; }
}

function substringMatches(entry, u) {
  let s = u.hostname + u.pathname;
  if (entry.anchoredStart) {
    if (!s.startsWith(entry.sub)) return false;
  } else if (!s.includes(entry.sub)) return false;
  if (entry.anchoredEnd && !s.endsWith(entry.sub)) return false;
  return true;
}

function hostBlocked(host) {
  if (self.BLOCK_HOSTNAMES && self.BLOCK_HOSTNAMES.has(host)) return true;
  const parts = host.split(".");
  for (let i = 1; i < parts.length - 1; i++) {
    if (self.BLOCK_HOSTNAMES.has(parts.slice(i).join("."))) return true;
  }
  return false;
}

function hostExcepted(host) {
  if (self.EXCEPTION_HOSTNAMES && self.EXCEPTION_HOSTNAMES.has(host)) return true;
  const parts = host.split(".");
  for (let i = 1; i < parts.length - 1; i++) {
    if (self.EXCEPTION_HOSTNAMES.has(parts.slice(i).join("."))) return true;
  }
  return false;
}

function elementCssFor(host) {
  let css = "";
  if (self.ELEMENT_GLOBAL) css += self.ELEMENT_GLOBAL + "\n";
  const parts = host.split(".");
  for (let i = 1; i < parts.length; i++) {
    const d = parts.slice(i).join(".");
    if (self.ELEMENT_BY_DOMAIN && self.ELEMENT_BY_DOMAIN[d]) {
      css += self.ELEMENT_BY_DOMAIN[d] + "\n";
    }
  }
  return css;
}

function hostMatches(ruleHost, urlHost) {
  const h = urlHost.toLowerCase();
  return h === ruleHost.toLowerCase() || h.endsWith("." + ruleHost.toLowerCase());
}

function isAdRequest(url) {
  try {
    const u = new URL(url);
    const host = u.hostname;

    // Exceptions first: never block an excepted request.
    if (hostExcepted(host)) return false;
    if (self.EXCEPTION_PATH_RULES) {
      for (const e of self.EXCEPTION_PATH_RULES) {
        if (e.host && hostMatches(e.host, host) && ruleMatches(e, url)) return false;
      }
    }
    if (self.EXCEPTION_SUBSTRINGS) {
      for (const e of self.EXCEPTION_SUBSTRINGS) {
        if (substringMatches(e, u)) return false;
      }
    }
    if (self.EXCEPTION_REGEXES) {
      for (const e of self.EXCEPTION_REGEXES) {
        try { if (new RegExp(e.source, e.flags).test(url)) return false; } catch {}
      }
    }

    // Blocks.
    if (hostBlocked(host)) return true;
    if (self.BLOCK_PATH_RULES) {
      for (const e of self.BLOCK_PATH_RULES) {
        if (hostMatches(e.host, host) && ruleMatches(e, url)) return true;
      }
    }
    if (self.BLOCK_SUBSTRINGS) {
      for (const e of self.BLOCK_SUBSTRINGS) {
        if (substringMatches(e, u)) return true;
      }
    }
    if (self.BLOCK_REGEXES) {
      for (const e of self.BLOCK_REGEXES) {
        try { if (new RegExp(e.source, e.flags).test(url)) return true; } catch {}
      }
    }
    return false;
  } catch { return false; }
}

// Inject element-hiding CSS into an HTML document response.
function injectElementHiding(response, url) {
  const ct = response.headers.get("content-type") || "";
  if (!ct.includes("text/html") || !response.body) return response;
  try {
    let host = "";
    try { host = new URL(url).hostname; } catch { return response; }
    const css = elementCssFor(host);
    if (!css) return response;
    const INJECT = `<style id="unstable-element-hiding">${css}</style>`;
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let injected = false;
    let buffered = "";

    const transformed = new TransformStream({
      transform(chunk, controller) {
        const text = decoder.decode(chunk, { stream: true });
        if (!text) return;
        if (injected) { controller.enqueue(encoder.encode(text)); return; }
        buffered += text;
        const match = /<head(?:\s[^>]*)?>/i.exec(buffered);
        if (match) {
          const at = match.index + match[0].length;
          controller.enqueue(encoder.encode(buffered.slice(0, at) + INJECT + buffered.slice(at)));
          buffered = "";
          injected = true;
        } else if (buffered.length > 64 * 1024) {
          controller.enqueue(encoder.encode(buffered));
          buffered = "";
        }
      },
      flush(controller) {
        const text = decoder.decode();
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

// ─── Browser identity ────────────────────────────────────────────────────────
// Scramjet forwards the FetchEvent request headers to the target. Derive the
// identity from the real browser so the target never sees a UA/client-hint
// mismatch, and fill in headers the rewriter does not add (Accept-Language).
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

// Mutate the headers Scramjet is about to send to the target site.
function normalizeRequestHeaders(headers) {
  try {
    if (!headers) return;
    const wrapped = headers.headers && typeof headers.headers === "object";
    const bag = wrapped ? headers.headers : headers;
    const read = (key) => {
      const v = bag[key];
      if (v !== undefined) return v;
      if (typeof headers.get === "function") {
        try { return headers.get(key) ?? undefined; } catch { return undefined; }
      }
      return undefined;
    };
    const write = (key, value) => {
      if (wrapped && typeof headers.set === "function") headers.set(key, value);
      else bag[key] = value;
    };
    const remove = (key) => {
      if (wrapped && typeof headers.delete === "function") headers.delete(key);
      else delete bag[key];
    };

    if (REAL_UA && !read("user-agent")) write("user-agent", REAL_UA);
    if (!read("accept-language")) write("accept-language", ACCEPT_LANGUAGE);

    // Referrer control policy: strip removes the Referer entirely; origin
    // rewrites it to just the origin so the target can't see the linking page.
    const existingReferer = read("referer");
    if (existingReferer) {
      if (scramjetReferrerPolicy === "strip") {
        remove("referer");
      } else if (scramjetReferrerPolicy === "origin") {
        try { write("referer", new URL(existingReferer).origin); } catch { remove("referer"); }
      }
    }

    const major = chromiumMajor(REAL_UA);
    const existing = String(read("sec-ch-ua") || "");
    if (major && (!existing || !existing.includes(`v="${major}"`))) {
      write("sec-ch-ua", clientHintBrands(REAL_UA));
      if (!read("sec-ch-ua-mobile")) write("sec-ch-ua-mobile", isMobileUA(REAL_UA) ? "?1" : "?0");
      if (!read("sec-ch-ua-platform")) write("sec-ch-ua-platform", clientHintPlatform(REAL_UA));
    }
  } catch { /* never block a request on a header tweak */ }
}

function initWorker() {
  if (sw) return sw;
  sw = new ScramjetServiceWorker();
  try {
    sw.addEventListener("request", (ev) => normalizeRequestHeaders(ev.requestHeaders));
  } catch { /* older worker build without the event */ }
  configPromise = sw.loadConfig();
  return sw;
}


// Absolute URL: proxied documents often carry a <base href="https://site/">
// (Scramjet inserts one), so a root-relative "/inject.js" resolves against the
// real site and 404s instead of loading from the proxy origin.
const INJECT_SRC = new URL("inject.js?v=2", self.location.href).href;

// The Scramjet HTML rewriter keeps raw entity text (`&amp;`) in URL attributes
// and then percent-encodes it into the proxy URL (`%26amp%3B`). Google's sign-in
// form action is built this way; the malformed query makes its identifier POST
// fail with HTTP 400, which looks like the page freezing after "Next". Repair
// the double-encoded separators before the document reaches the browser.
function repairUrlEntities(text) {
  return text.replace(/%26amp%3B/gi, "%26");
}

// ─── Download interception ───────────────────────────────────────────────────
// Same contract as sw.js: attachment navigations are reported to the download
// manager and answered with 204 so the proxied page stays where it was.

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

function injectFingerprint(response) {
  const ct = response.headers.get("content-type") || "";
  if (!ct.includes("text/html") || !response.body) return response;
  try {
    const INJECT = `<script src="${INJECT_SRC}"></script>`;
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    // Inject right after `<head>` instead of appending after `</html>`.
    // Appending only worked for small documents: on large streamed pages the
    // parser has already finished the document when the trailing chunk arrives,
    // so the element is discarded (the preload scanner still fetches inject.js,
    // which makes it look like it ran) and none of the spoofing applied.
    // `<head>` is the first tag, so a small prefix buffer finds it, and running
    // before the page's own scripts means they observe the corrected values.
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

// Allow the main page to force this SW to activate immediately
self.addEventListener('message', (ev) => {
  if (ev.data?.type === 'SKIP_WAITING') self.skipWaiting();
  if (ev.data?.type === 'ADBLOCK') { adblockEnabled = !!ev.data?.data?.enabled; if (!ev.data?.data?.enabled) adblockByHost.clear(); }
  if (ev.data?.type === 'REFERRER' && typeof ev.data?.data?.policy === 'string') {
    scramjetReferrerPolicy = ev.data.data.policy;
  }
  if (ev.data?.type === 'GET_ADBLOCK_COUNT' && ev.ports?.[0]) {
    ev.ports[0].postMessage({ count: Object.fromEntries(adblockByHost) });
  }
  if (ev.data?.type === 'RESET_ADBLOCK_COUNT') adblockByHost.clear();
});

// Defer SW initialization until activate
self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      await self.clients.claim();
      initWorker();
    })()
  );
});

self.addEventListener('fetch', (ev) => {
  // Requests that are neither proxied nor blockable are left entirely to the
  // browser: no service-worker round trip and no bypass of the HTTP cache.
  //
  // The rewriter injects <script src="/eggs/scramjet.wasm.wasm"> into every
  // document. Scramjet answers that request from this worker with a JS payload
  // that sets self.WASM; if the worker ignores it, the browser executes the
  // raw wasm as a script and throws "Invalid or unexpected token".
  const reqUrl = ev.request.url;
  const isProxied = reqUrl.includes('/ham/') || reqUrl.includes('/eggs/scramjet.wasm.wasm');
  const isBlockable = adblockEnabled && (isAdRequest(reqUrl) || reqUrl.includes('/cdn-cgi/'));
  if (!isProxied && !isBlockable) return;

  ev.respondWith(
    (async () => {
      // A thrown error here rejects the respondWith promise, which the browser
      // reports as an opaque ERR_FAILED with no detail. Answer with a readable
      // 500 instead so a misconfigured proxy is diagnosable.
      try {
        // Adblock check
        if (adblockEnabled && (isAdRequest(reqUrl) || reqUrl.includes('/cdn-cgi/'))) {
          try { const h = new URL(reqUrl).hostname; adblockByHost.set(h, (adblockByHost.get(h) || 0) + 1); } catch {}
          return new Response(null, { status: 204 });
        }

        if (!sw) initWorker();
        await configPromise;
        if (sw.route(ev) || reqUrl.includes('/ham/')) {
          const response = await sw.fetch(ev);
          if (isDocumentNavigation(ev.request) && isAttachmentResponse(response)) {
            await reportDownloadToClients(ev.request.url, response);
            try { response.body?.cancel(); } catch { /* already consumed */ }
            return new Response(null, { status: 204 });
          }
          const stripped = new Headers(response.headers);
          stripped.delete('service-worker-allowed');
          stripped.delete('service-worker');
          stripped.delete('content-security-policy');
          stripped.delete('content-security-policy-report-only');
          stripped.delete('x-frame-options');
          stripped.delete('etag');
          stripped.delete('last-modified');
          // Streamed bodies may change byte count and are already decoded by
          // the transport, so the origin's content-length/content-encoding must
          // not be forwarded to the client.
          stripped.delete('content-length');
          stripped.delete('content-encoding');
          const isDocument = ev.request.mode === 'navigate' || ev.request.destination === 'document';
          if (isDocument) {
            // Only repair a missing/opaque type. Forcing every document to
            // text/html breaks XML, plain-text and PDF navigations.
            const ct = (stripped.get('content-type') || '').toLowerCase();
            if (!ct || ct === 'application/octet-stream') {
              stripped.set('content-type', 'text/html; charset=utf-8');
            }
          }
          let finalResponse = new Response(response.body, {
            status: response.status, statusText: response.statusText, headers: stripped,
          });
          // Never append the client script to an HTML fragment fetched by page
          // script; only real documents get it.
          if (isDocument) finalResponse = await injectFingerprint(finalResponse);
          if (adblockEnabled && isDocument) finalResponse = await injectElementHiding(finalResponse, reqUrl);
          return finalResponse;
        }
        return fetch(ev.request);
      } catch (err) {
        return new Response("Scramjet SW Error: " + err, {
          status: 500,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        });
      }
    })()
  );
});
