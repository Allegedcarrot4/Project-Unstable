importScripts('/eggs/scramjet.all.js');
const { ScramjetServiceWorker } = $scramjetLoadWorker();

let sw = null;
let configPromise = null;
let adblockEnabled = true;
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

function injectFingerprint(response) {
  const ct = response.headers.get("content-type") || "";
  if (!ct.includes("text/html") || !response.body) return response;
  try {
    const INJECT = '<script src="/inject.js"></script></body>';
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let injected = false;
    let tail = "";

    const transformed = new TransformStream({
      transform(chunk, controller) {
        let text = tail + decoder.decode(chunk, { stream: true });
        const idx = text.lastIndexOf("</body>");
        if (!injected && idx !== -1) {
          injected = true;
          text = text.slice(0, idx) + INJECT + text.slice(idx + 7);
          tail = "";
        } else {
          tail = text.slice(-14);
          text = text.slice(0, -14);
        }
        if (text) controller.enqueue(encoder.encode(text));
      },
      flush(controller) {
        let text = tail;
        if (!injected) text += INJECT;
        if (text) controller.enqueue(encoder.encode(text));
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
      sw = new ScramjetServiceWorker();
      configPromise = sw.loadConfig();
    })()
  );
});

self.addEventListener('fetch', (ev) => {
  ev.respondWith(
    (async () => {
      const reqUrl = ev.request.url;

      // Adblock check
      if (adblockEnabled && (isAdRequest(reqUrl) || reqUrl.includes('/cdn-cgi/'))) {
        try { const h = new URL(reqUrl).hostname; adblockByHost.set(h, (adblockByHost.get(h) || 0) + 1); } catch {}
        return new Response(null, { status: 204 });
      }

      if (!sw) { sw = new ScramjetServiceWorker(); configPromise = sw.loadConfig(); }
      await configPromise;
      if (sw.route(ev) || ev.request.url.includes('/ham/')) {
        try {
          const response = await sw.fetch(ev);
          const stripped = new Headers(response.headers);
          stripped.delete('service-worker-allowed');
          stripped.delete('service-worker');
          stripped.delete('content-security-policy');
          stripped.delete('content-security-policy-report-only');
          stripped.delete('x-frame-options');
          stripped.delete('etag');
          stripped.delete('last-modified');
          if (ev.request.mode === 'navigate' || ev.request.destination === 'document') {
            stripped.set('content-type', 'text/html; charset=utf-8');
          }
          let finalResponse = new Response(response.body, {
            status: response.status, statusText: response.statusText, headers: stripped,
          });
          finalResponse = await injectFingerprint(finalResponse);
          if (adblockEnabled) finalResponse = await injectElementHiding(finalResponse, ev.request.url);
          return finalResponse;
        } catch (err) {
          return new Response("Scramjet SW Error: " + err, { status: 500 });
        }
      }
      return fetch(ev.request);
    })()
  );
});
