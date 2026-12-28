// Chrome match-pattern and domain matching helpers shared by the analyzer,
// the broker (content-script matching) and the service-worker DNR matcher.

import type { NormalizedContentScript } from "./types";

/** True if `host` equals `domain` or is a subdomain of it. */
export function hostMatchesDomain(host: string, domain: string): boolean {
  const h = host.toLowerCase();
  const d = domain.toLowerCase().replace(/^\*\./, "").replace(/^\.+/, "").replace(/\.+$/, "");
  if (!d) return false;
  if (d === "*") return true;
  return h === d || h.endsWith("." + d);
}

/** True if host matches any domain in a DNR domain list. */
export function hostMatchesAnyDomain(host: string, domains: readonly string[]): boolean {
  for (const raw of domains) {
    const d = String(raw).toLowerCase();
    if (!d) continue;
    // DNR lists are plain domains, but tolerate a leading wildcard/dot.
    const clean = d.replace(/^\*\./, "").replace(/^\.+/, "");
    if (hostMatchesDomain(host, clean)) return true;
  }
  return false;
}

const HOST_RE = /^(?:\*|\*\.[^/*:]+|[^/*:]+)$/;

export interface ParsedMatchPattern {
  allUrls: boolean;
  schemes: string[];
  host: string;
  path: string;
}

export function parseMatchPattern(pattern: string): ParsedMatchPattern | null {
  const trimmed = String(pattern || "").trim();
  if (trimmed === "<all_urls>") {
    return { allUrls: true, schemes: ["http", "https", "file", "ftp"], host: "*", path: "/*" };
  }
  const idx = trimmed.indexOf("://");
  if (idx <= 0) return null;
  const schemePart = trimmed.slice(0, idx).toLowerCase();
  const rest = trimmed.slice(idx + 3);
  const slash = rest.indexOf("/");
  if (slash < 0) return null;
  const hostPort = rest.slice(0, slash);
  const path = rest.slice(slash);
  if (!path.startsWith("/")) return null;
  const schemes: string[] = [];
  for (const s of schemePart.split("|")) {
    if (s === "*") schemes.push("http", "https");
    else if (s === "http" || s === "https" || s === "file" || s === "ftp") schemes.push(s);
    else return null;
  }
  // `file:///*` has an empty host; every other scheme requires a host.
  if (!hostPort || schemes.every((s) => s === "file")) {
    if (!hostPort && schemes.every((s) => s === "file")) {
      return { allUrls: false, schemes, host: "", path };
    }
    return null;
  }
  // Reject ports and userinfo; Chrome match patterns do not allow them.
  if (hostPort.includes("@") || hostPort.includes(":")) return null;
  if (!HOST_RE.test(hostPort)) return null;
  return { allUrls: false, schemes, host: hostPort.toLowerCase(), path };
}

/** Convert a Chrome match-pattern path (with `*` wildcards) to a RegExp. */
export function matchPatternPathToRegExp(path: string): RegExp {
  const escaped = path
    .split("*")
    .map((piece) => piece.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp("^" + escaped + "$");
}

const pathRegexCache = new Map<string, RegExp>();
function cachedPathRegex(path: string): RegExp {
  let re = pathRegexCache.get(path);
  if (!re) {
    re = matchPatternPathToRegExp(path);
    if (pathRegexCache.size > 512) pathRegexCache.clear();
    pathRegexCache.set(path, re);
  }
  return re;
}

export interface ParsedUrl {
  scheme: string;
  host: string;
  pathname: string;
  search: string;
}

export function safeParseUrl(url: string): ParsedUrl | null {
  try {
    const u = new URL(url);
    return {
      scheme: u.protocol.replace(/:$/, "").toLowerCase(),
      host: u.hostname.toLowerCase(),
      pathname: u.pathname,
      search: u.search,
    };
  } catch {
    return null;
  }
}

/** Test a URL against a single Chrome match pattern. */
export function matchPattern(pattern: string, url: string): boolean {
  const parsedPattern = parseMatchPattern(pattern);
  if (!parsedPattern) return false;
  const parsedUrl = safeParseUrl(url);
  if (!parsedUrl) return false;
  if (!parsedPattern.allUrls) {
    if (!parsedPattern.schemes.includes(parsedUrl.scheme)) return false;
    if (parsedUrl.scheme === "file") {
      // file match patterns ignore the host component.
    } else if (parsedPattern.host === "*") {
      // any host
    } else if (parsedPattern.host.startsWith("*.")) {
      // *.example.com matches subdomains and example.com itself in Chrome.
      if (!hostMatchesDomain(parsedUrl.host, parsedPattern.host.slice(2))) return false;
    } else if (parsedPattern.host !== parsedUrl.host) {
      return false;
    }
  } else if (parsedUrl.scheme !== "http" && parsedUrl.scheme !== "https" && parsedUrl.scheme !== "ftp" && parsedUrl.scheme !== "file") {
    return false;
  }
  if (parsedUrl.scheme === "file") {
    return cachedPathRegex(parsedPattern.path).test(parsedUrl.pathname);
  }
  const path = parsedUrl.pathname + parsedUrl.search;
  return cachedPathRegex(parsedPattern.path).test(path);
}

export function globToRegExp(glob: string): RegExp {
  // Chrome globs use `*` wildcards, same as match patterns.
  return matchPatternPathToRegExp(glob);
}

/** Match include_globs / exclude_globs against the full URL. */
export function matchesGlobs(globs: readonly string[], url: string): boolean {
  for (const g of globs) {
    try {
      if (globToRegExp(g).test(url)) return true;
    } catch {
      /* invalid glob: ignore */
    }
  }
  return false;
}

/**
 * Whether a content script declaration applies to a URL. `isTopFrame` guards
 * all_frames: scripts without all_frames only run in the top frame.
 */
export function contentScriptMatches(
  cs: Pick<NormalizedContentScript, "matches" | "excludeMatches" | "includeGlobs" | "excludeGlobs" | "allFrames">,
  url: string,
  isTopFrame: boolean,
): boolean {
  if (!isTopFrame && !cs.allFrames) return false;
  let included = false;
  for (const pattern of cs.matches) {
    if (matchPattern(pattern, url)) {
      included = true;
      break;
    }
  }
  if (!included) return false;
  for (const pattern of cs.excludeMatches) {
    if (matchPattern(pattern, url)) return false;
  }
  if (cs.includeGlobs.length > 0 && !matchesGlobs(cs.includeGlobs, url)) return false;
  if (cs.excludeGlobs.length > 0 && matchesGlobs(cs.excludeGlobs, url)) return false;
  return true;
}

/** Registrable-site approximation used for DNR firstParty/thirdParty checks. */
const TWO_LEVEL_SUFFIXES = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "net.uk", "ltd.uk", "plc.uk",
  "com.au", "net.au", "org.au", "edu.au", "gov.au",
  "co.jp", "ne.jp", "or.jp", "ac.jp", "go.jp", "ed.jp",
  "com.br", "net.br", "org.br", "gov.br",
  "co.in", "net.in", "org.in", "gov.in", "ac.in",
  "com.cn", "net.cn", "org.cn", "gov.cn",
  "com.tw", "org.tw", "gov.tw",
  "co.kr", "or.kr", "go.kr",
  "co.nz", "org.nz", "net.nz", "govt.nz",
  "co.za", "org.za", "gov.za",
  "com.mx", "org.mx", "gob.mx",
  "com.tr", "com.ar", "com.sg", "com.hk", "com.my", "com.ph", "com.pk", "com.ua", "com.vn",
  "co.il", "co.id", "co.th", "co.ke", "com.eg", "com.ng",
  "com.co", "com.pe", "com.ve", "com.uy",
  "org.es", "com.es", "nom.es",
  "github.io", "pages.dev", "vercel.app", "netlify.app", "blogspot.com",
]);

export function siteOfHost(host: string): string {
  const h = host.toLowerCase().replace(/\.+$/, "");
  const parts = h.split(".");
  if (parts.length <= 2) return h;
  const lastTwo = parts.slice(-2).join(".");
  if (TWO_LEVEL_SUFFIXES.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join(".");
  }
  return lastTwo;
}
