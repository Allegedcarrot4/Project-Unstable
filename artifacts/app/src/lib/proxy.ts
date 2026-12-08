// ─── Proxy utility functions extracted from App.tsx ───────────────────────────

export const UV_PREFIX = "/service/";
export const SCRAMJET_PREFIX = "/ham/";
export const NOVA_PREFIX = "/nova/";
export const MOONBEAM_PREFIX = "/mb/";

export type ProxyEngine = "auto" | "uv" | "scramjet" | "scramjet-v3";
export type TransportMode = "auto" | "wisp" | "bare" | "epoxy" | "drift" | "nova" | "moonbeam";

// Nova Transport Mode - uses @nightnetwork/nova WASM LibCurl
// MoonBeam Transport Mode - uses @nightnetwork/moonbeam relay for multiplexed Wisp

// ScrController type for Scramjet integration (supports both v2 and v3).
//
// v2 ScramjetController has encodeUrl/decodeUrl/init/modifyConfig.
// v3 Controller has no encodeUrl/decodeUrl — URL encoding is done through
// controller.config.codec.encode/decode with the prefix prepended manually.
// v3 also requires awaiting controller.wait() before createFrame.
export interface ScramjetCtrl {
  init(): Promise<void>;
  encodeUrl(url: string | URL): string;
  decodeUrl(url: string | URL): string;
  createFrame(frame?: HTMLIFrameElement): any;
  /**
   * Patches the controller's stored config, rewrites it to IndexedDB and pushes
   * it to the Scramjet service worker. The constructor only applies its config
   * once per page load, so this is the only way to make a Settings change to
   * the codec or transport take effect without a reload.
   */
  modifyConfig?(patch: Record<string, unknown>): Promise<void> | void;
  /** v3: must be awaited before createFrame. No-op on v2. */
  wait?(): Promise<void>;
  /** v3: exposes prefix + codec for encode/decode when encodeUrl/decodeUrl are absent. */
  config?: {
    prefix: string;
    codec: { encode: (s: string) => string; decode: (s: string) => string };
  };
}

/** v3 adapter: wraps a v3 Controller to match the ScramjetCtrl interface. */
export class ScramjetV3Ctrl implements ScramjetCtrl {
  config: { prefix: string; codec: { encode: (s: string) => string; decode: (s: string) => string } };
  constructor(private controller: any) {
    this.config = {
      prefix: controller.config.prefix,
      codec: controller.config.codec,
    };
  }
  async init(): Promise<void> {
    await this.controller.wait();
  }
  encodeUrl(url: string | URL): string {
    const u = typeof url === "string" ? url : url.href;
    return this.config.prefix + this.config.codec.encode(u);
  }
  decodeUrl(url: string | URL): string {
    const u = typeof url === "string" ? url : url.href;
    if (u.startsWith(this.config.prefix)) {
      return this.config.codec.decode(u.slice(this.config.prefix.length));
    }
    return this.config.codec.decode(u);
  }
  createFrame(frame?: HTMLIFrameElement): any {
    return this.controller.createFrame(frame);
  }
  async wait(): Promise<void> {
    await this.controller.wait();
  }
}

// Settings subset needed for proxy decisions
export interface ProxySettings {
  proxyEngine: ProxyEngine;
  siteEngineOverrides: Record<string, ProxyEngine>;
  searchEngine: string;
}

function searchUrl(query: string, engine: string) {
  const SEARCH_ENGINES: Record<string, { name: string; url: string }> = {
    duckduckgo: { name: "DuckDuckGo", url: "https://duckduckgo.com/?q=" },
    google: { name: "Google", url: "https://www.google.com/search?q=" },
    brave: { name: "Brave", url: "https://search.brave.com/search?q=" },
    bing: { name: "Bing", url: "https://www.bing.com/search?q=" },
    yahoo: { name: "Yahoo", url: "https://search.yahoo.com/search?p=" },
    qwant: { name: "Qwant", url: "https://www.qwant.com/?q=" },
    startpage: { name: "Startpage", url: "https://www.startpage.com/do/dsearch?query=" },
    ecosia: { name: "Ecosia", url: "https://www.ecosia.org/search?q=" },
  };
  const e = SEARCH_ENGINES[engine] ?? SEARCH_ENGINES.duckduckgo;
  return e.url + encodeURIComponent(query);
}

export function faviconUrl(domain: string) {
  return `https://www.google.com/s2/favicons?domain=${domain}&sz=32`;
}

export function extractDomain(url: string) {
  try { return new URL(url).hostname; } catch { return ""; }
}

export function stripTrackingParams(url: string): string {
  try {
    const u = new URL(url);
    const params = ["utm_source","utm_medium","utm_campaign","utm_term","utm_content","gclid","fbclid","mc_cid","mc_eid","_hsenc","_hsmi","hsCtaTracking"];
    let changed = false;
    for (const p of params) { if (u.searchParams.has(p)) { u.searchParams.delete(p); changed = true; } }
    return changed ? u.toString() : url;
  } catch { return url; }
}

export function getEffectiveEngine(url: string, settings: ProxySettings): ProxyEngine {
  try {
    const host = new URL(url).hostname;
    if (settings.siteEngineOverrides[host]) return settings.siteEngineOverrides[host];
  } catch {}
  return settings.proxyEngine;
}

export function encodeProxyUrl(
  url: string,
  engine: ProxyEngine = "auto",
  settings?: ProxySettings,
  scrController?: ScramjetCtrl | null,
): string {
  const cleaned = stripTrackingParams(url);
  const effEngine = settings ? getEffectiveEngine(cleaned, settings) : engine;
  const useScramjet = (effEngine === "auto" || effEngine === "scramjet" || effEngine === "scramjet-v3") && scrController !== null;
  if (useScramjet) {
    // v3 requires a v3 controller (has .config). If we only have a v2
    // controller, use v2 encoding instead of falling through to UV — v3's
    // init unregisters uv.sw.js so /service/ URLs would 404 on the server.
    if (effEngine === "scramjet-v3" && !(scrController as any)?.config) {
      try { return scrController!.encodeUrl(cleaned); } catch { /* fall through to UV */ }
    } else {
      try { return scrController!.encodeUrl(cleaned); } catch { /* fall through */ }
    }
  }
  if ((effEngine === "scramjet" || effEngine === "scramjet-v3") && !scrController) {
    throw new Error("Scramjet controller not ready");
  }
  if (window.Ultraviolet && window.__uv$config) return UV_PREFIX + window.__uv$config.encodeUrl(cleaned);
  return UV_PREFIX + encodeURIComponent(cleaned);
}

export function decodeProxyUrl(url: string, scrController?: ScramjetCtrl | null): string {
  try {
    if (url.startsWith(SCRAMJET_PREFIX)) {
      if (scrController) {
        try { return scrController.decodeUrl(location.origin + url); } catch { }
      }
      // Controller not ready yet (e.g. session restore on first paint) — the
      // default scramjet codec is plain encodeURIComponent, so decode directly
      // instead of leaking the raw /ham/... path into the URL bar.
      const encoded = url.slice(SCRAMJET_PREFIX.length);
      return decodeURIComponent(encoded);
    }
    if (url.startsWith(UV_PREFIX)) {
      const enc = url.slice(UV_PREFIX.length);
      if (window.__uv$config) return window.__uv$config.decodeUrl(enc);
      return decodeURIComponent(enc);
    }
  } catch { }
  return url;
}

const PROXY_PREFIXES = [SCRAMJET_PREFIX, UV_PREFIX, NOVA_PREFIX, MOONBEAM_PREFIX];

/**
 * True when a same-origin path is a proxied navigation (any engine). Proxied
 * tabs only ever have documents under these prefixes, so anything else (e.g. a
 * page's `history.replaceState("/")` leaking onto our origin) must not be
 * treated as the tab's live URL.
 */
export function isProxyPath(path: string): boolean {
  return PROXY_PREFIXES.some(prefix => path.startsWith(prefix));
}

export function hostnameFromTabUrl(tabUrl: string, scrController?: ScramjetCtrl | null): string | null {
  if (!tabUrl || tabUrl.startsWith("unstable://")) return null;
  try {
    return new URL(decodeProxyUrl(tabUrl, scrController)).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return null;
  }
}

export function getDomainFromProxyUrl(url: string, scrController?: ScramjetCtrl | null): string {
  try { return new URL(decodeProxyUrl(url, scrController)).hostname; } catch { return ""; }
}

export function barePathForNum(n: number): string {
  return n === 1 ? "/api/cdn/" : `/api/cdn${n}/`;
}

export function normalizeUrl(input: string, searchEngine?: string): string {
  const t = input.trim();
  if (!t) return "";
  if (t.startsWith("unstable://")) return t;
  if (t.startsWith("http://") || t.startsWith("https://")) return t;
  if (t.includes(".") && !t.includes(" ")) return "https://" + t;
  return searchUrl(t, searchEngine ?? "duckduckgo");
}

// Wisp transport encoding/decoding
export async function encodeWispUrl(url: string): Promise<string> {
  const cleaned = stripTrackingParams(url);
  if (window.__wispLibCurl) {
    try {
      const encoded = await window.__wispLibCurl.encodeUrl(cleaned);
      return NOVA_PREFIX + encoded;
    } catch {}
  }
  return NOVA_PREFIX + encodeURIComponent(cleaned);
}

export async function decodeWispUrl(url: string): Promise<string> {
  try {
    if (url.startsWith(NOVA_PREFIX)) {
      const enc = url.slice(NOVA_PREFIX.length);
      if (window.__wispLibCurl) return await window.__wispLibCurl.decodeUrl(enc);
      return decodeURIComponent(enc);
    }
  } catch {}
  return url;
}

// Wisp Relay transport encoding/decoding
export async function encodeRelayUrl(url: string, relay?: MessagePort | null): Promise<string> {
  const cleaned = stripTrackingParams(url);
  if (relay && window.__wispRelay) {
    try {
      const encoded = await window.__wispRelay.encodeUrl(cleaned);
      return MOONBEAM_PREFIX + encoded;
    } catch {}
  }
  return MOONBEAM_PREFIX + encodeURIComponent(cleaned);
}

export async function decodeRelayUrl(url: string): Promise<string> {
  try {
    if (url.startsWith(MOONBEAM_PREFIX)) {
      const enc = url.slice(MOONBEAM_PREFIX.length);
      if (window.__wispRelay) return await window.__wispRelay.decodeUrl(enc);
      return decodeURIComponent(enc);
    }
  } catch {}
  return url;
}

// Generic proxy URL encoding that supports all transport modes
export async function encodeProxyUrlAdvanced(
  url: string,
  transport: TransportMode = "auto",
  settings?: ProxySettings,
  scrController?: ScramjetCtrl | null,
  wispLibCurl?: any,
  wispRelay?: MessagePort | null,
): Promise<string> {
  const cleaned = stripTrackingParams(url);
  
  switch (transport) {
    case "drift":
      if (wispLibCurl) {
        try { return await wispLibCurl.encodeUrl(cleaned); } catch {}
      }
      return NOVA_PREFIX + encodeURIComponent(cleaned);
      
    case "wisp":
      if (wispRelay && window.__wispRelay) {
        try { return await window.__wispRelay.encodeUrl(cleaned); } catch {}
      }
      return MOONBEAM_PREFIX + encodeURIComponent(cleaned);
      
    case "auto":
      // For auto, try scramjet first if available
      if (scrController != null) {
        try { return await scrController.encodeUrl(cleaned); } catch { /* falls through */ }
      }
      // falls through to default - handle UV
      if (window.Ultraviolet && window.__uv$config) return UV_PREFIX + window.__uv$config.encodeUrl(cleaned);
      return UV_PREFIX + encodeURIComponent(cleaned);
    
    default:
      if (window.Ultraviolet && window.__uv$config) return UV_PREFIX + window.__uv$config.encodeUrl(cleaned);
      return UV_PREFIX + encodeURIComponent(cleaned);
  }
}

export async function decodeProxyUrlAdvanced(url: string, scrController?: ScramjetCtrl | null, wispLibCurl?: any, wispRelay?: MessagePort | null): Promise<string> {
  try {
    if (url.startsWith(SCRAMJET_PREFIX) && scrController) {
      try { return await scrController.decodeUrl(location.origin + url); } catch { }
      const encoded = url.slice(SCRAMJET_PREFIX.length);
      return decodeURIComponent(encoded);
    }
    if (url.startsWith(NOVA_PREFIX) && wispLibCurl) {
      const enc = url.slice(NOVA_PREFIX.length);
      return await wispLibCurl.decodeUrl(enc);
    }
    if (url.startsWith(MOONBEAM_PREFIX) && wispRelay && window.__wispRelay) {
      const enc = url.slice(MOONBEAM_PREFIX.length);
      return await window.__wispRelay.decodeUrl(enc);
    }
    if (url.startsWith(UV_PREFIX)) {
      const enc = url.slice(UV_PREFIX.length);
      if (window.__uv$config) return window.__uv$config.decodeUrl(enc);
      return decodeURIComponent(enc);
    }
  } catch { }
  return url;
}
