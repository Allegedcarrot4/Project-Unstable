// Shared types for the Unstable Extension Package (UEP) format.
// This module is deliberately free of browser/Node APIs so it can be imported
// by the React app, the API server, and Node test scripts alike.

export type CompatLevel = "full" | "partial" | "unsupported";

export interface CompatReport {
  level: CompatLevel;
  /** Namespaces / manifest capabilities that work as expected. */
  supported: string[];
  /** Capabilities that work with limitations (documented in the notes). */
  partial: string[];
  /** Capabilities that are not emulated at all. */
  unsupported: string[];
  warnings: string[];
  stats: {
    totalBytes: number;
    fileCount: number;
    jsFiles: number;
    cssFiles: number;
    contentScripts: number;
    dnrRules: number;
    dnrRulesSkipped: number;
  };
}

/** A file inside a bundle. Binary files use standard base64 (not data URLs). */
export interface BundleFile {
  enc: "text" | "base64";
  data: string;
}

export type RunAt = "document_start" | "document_end" | "document_idle";

export interface NormalizedContentScript {
  matches: string[];
  excludeMatches: string[];
  includeGlobs: string[];
  excludeGlobs: string[];
  js: string[];
  css: string[];
  runAt: RunAt;
  allFrames: boolean;
  matchAboutBlank: boolean;
  /** Present for content scripts registered at runtime via scripting.registerContentScripts. */
  origin?: "manifest" | "dynamic";
}

export interface MessageEntry {
  message: string;
  description?: string;
  placeholders?: Record<string, { content: string }>;
}

export interface NormalizedDnrResource {
  id: string;
  path: string;
  enabled: boolean;
}

export interface NormalizedBackground {
  kind: "service_worker" | "scripts";
  /** Entry script (first script for MV2, the service worker for MV3). */
  entry: string;
  /** All classic scripts in evaluation order (MV2). For MV3 this is [entry]. */
  scripts: string[];
  module: boolean;
}

export interface NormalizedAction {
  defaultTitle?: string;
  defaultPopup?: string;
}

export interface NormalizedCommand {
  name: string;
  description?: string;
  shortcut?: string;
}

export interface NormalizedManifest {
  manifestVersion: 2 | 3;
  name: string;
  shortName?: string;
  version: string;
  description: string;
  defaultLocale?: string;
  /** size (as a string key) -> file path, sorted ascending by size. */
  icons: Record<string, string>;
  permissions: string[];
  optionalPermissions: string[];
  hostPermissions: string[];
  optionalHostPermissions: string[];
  contentScripts: NormalizedContentScript[];
  background?: NormalizedBackground;
  popup?: string;
  optionsPage?: string;
  action?: NormalizedAction;
  webAccessibleResources: Array<{ resources: string[]; matches: string[] }>;
  declarativeNetRequest: { ruleResources: NormalizedDnrResource[] };
  /** Manifest keyboard commands (listed by chrome.commands.getAll; no shortcuts are bound). */
  commands: NormalizedCommand[];
  messages: Record<string, MessageEntry>;
  minimumChromeVersion?: string;
  homepageUrl?: string;
  /** Original manifest_version as found on disk (2 or 3). */
  originalManifestVersion: number;
}

export type BundleSource = "store" | "file" | "forge" | "builtin" | "catalog";

export interface DnrRuleStats {
  total: number;
  compiled: number;
  skipped: number;
  skippedByAction: Record<string, number>;
  skippedByCondition: Record<string, number>;
}

/**
 * Compact rule representation consumed by the service-worker matcher
 * (`artifacts/app/public/extensions-sw.js`). Keep this shape in sync with the
 * plain-JS matcher.
 */
export interface CompiledDnrRule {
  /** 0 = block, 1 = allow (allowAllRequests is treated as allow). */
  a: 0 | 1;
  /** Chrome DNR priority; higher wins, allow wins ties. */
  p: number;
  /** Host anchor derived from `||host` urlFilter or requestDomains indexing. */
  h?: string;
  /** Remainder match mode for host-anchored urlFilter: 1 = regex, 2 = substring. */
  t?: 1 | 2;
  /** Remainder pattern (matched against port + pathname + search). */
  m?: string;
  /** Full-URL match mode when no host anchor: 1 = substring, 2 = regex, 3 = glob. */
  u?: 1 | 2 | 3;
  /** Full-URL pattern/regex/substring. */
  ur?: string;
  /** 1 when matching is case sensitive. */
  cs?: 1;
  /** Initiator (page/frame) hostname rules: must match one if present. */
  i?: string[];
  /** Excluded initiator hostnames. */
  xi?: string[];
  /** Request hostname rules: must match one if present. */
  d?: string[];
  /** Excluded request hostnames. */
  xd?: string[];
  /** Allowed resource types; absent = all types. */
  r?: string[];
  /** Excluded resource types. */
  xr?: string[];
  /** 1 = firstParty only, 2 = thirdParty only. */
  dt?: 1 | 2;
  /** Allowed lowercase HTTP methods. */
  meth?: string[];
}

export interface CompiledRuleSet {
  v: 1;
  rules: CompiledDnrRule[];
  /** request hostname (lowercase) -> rule indices (rules with h or requestDomains) */
  hostIndex: Record<string, number[]>;
  /** initiator hostname (lowercase) -> rule indices (rules with initiatorDomains only) */
  initiatorIndex: Record<string, number[]>;
  /** rule indices that must be checked for every request */
  generic: number[];
  stats: DnrRuleStats;
}

export interface ExtensionBundle {
  format: 1;
  id: string;
  storeId?: string;
  source: BundleSource;
  name: string;
  version: string;
  description: string;
  /** Path of the chosen icon inside `files`. */
  icon?: string;
  /** Small resolved data URL used by the UI so listing does not load the bundle. */
  iconDataUrl?: string;
  homepageUrl?: string;
  manifest: NormalizedManifest;
  files: Record<string, BundleFile>;
  rules?: CompiledRuleSet;
  compat: CompatReport;
  /** API permission names plus host permission patterns for UI display. */
  permissions: string[];
  sourceFile?: string;
  sourceUrl?: string;
  createdAt: number;
  installedAt?: number;
  enabled?: boolean;
}

/** Metadata kept in IndexedDB `meta` store for fast listing without loading files. */
export interface ExtensionMeta {
  id: string;
  storeId?: string;
  source: BundleSource;
  name: string;
  version: string;
  description: string;
  iconDataUrl?: string;
  manifestVersion: number;
  permissions: string[];
  compat: CompatReport;
  hasBackground: boolean;
  hasPopup: boolean;
  contentScriptCount: number;
  /** Normalized content-script declarations, used by the service worker for
   *  document injection without loading the full bundle file map. */
  contentScripts?: NormalizedContentScript[];
  dnrRuleCount: number;
  sourceFile?: string;
  sourceUrl?: string;
  createdAt: number;
  installedAt?: number;
  enabled: boolean;
}

export function metaFromBundle(bundle: ExtensionBundle): ExtensionMeta {
  return {
    id: bundle.id,
    storeId: bundle.storeId,
    source: bundle.source,
    name: bundle.name,
    version: bundle.version,
    description: bundle.description,
    iconDataUrl: bundle.iconDataUrl,
    manifestVersion: bundle.manifest.manifestVersion,
    permissions: bundle.permissions,
    compat: bundle.compat,
    hasBackground: Boolean(bundle.manifest.background),
    hasPopup: Boolean(bundle.manifest.popup),
    contentScriptCount: bundle.manifest.contentScripts.length,
    contentScripts: bundle.manifest.contentScripts,
    dnrRuleCount: bundle.rules?.stats.compiled ?? 0,
    sourceFile: bundle.sourceFile,
    sourceUrl: bundle.sourceUrl,
    createdAt: bundle.createdAt,
    installedAt: bundle.installedAt,
    enabled: bundle.enabled ?? true,
  };
}

/** Base64 helpers that work in browsers and Node without Buffer/btoa. */
const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  const len = bytes.length;
  const main = len - (len % 3);
  // Process complete 3-byte groups in chunks whose size is a multiple of 3 so
  // a group is never split across chunks.
  const STEP = 3 * 8192;
  let i = 0;
  while (i < main) {
    const end = Math.min(main, i + STEP);
    let chunk = "";
    for (let j = i; j < end; j += 3) {
      const n = (bytes[j] << 16) | (bytes[j + 1] << 8) | bytes[j + 2];
      chunk += B64_ALPHABET[(n >> 18) & 63] + B64_ALPHABET[(n >> 12) & 63] + B64_ALPHABET[(n >> 6) & 63] + B64_ALPHABET[n & 63];
    }
    parts.push(chunk);
    i = end;
  }
  if (i < len) {
    const b0 = bytes[i];
    const b1 = i + 1 < len ? bytes[i + 1] : 0;
    const n = (b0 << 16) | (b1 << 8);
    parts.push(
      B64_ALPHABET[(n >> 18) & 63] +
        B64_ALPHABET[(n >> 12) & 63] +
        (i + 1 < len ? B64_ALPHABET[(n >> 6) & 63] + "=" : "=="),
    );
  }
  return parts.join("");
}

const B64_LOOKUP: Int16Array = (() => {
  const table = new Int16Array(256).fill(-1);
  for (let i = 0; i < B64_ALPHABET.length; i++) table[B64_ALPHABET.charCodeAt(i)] = i;
  // Accept URL-safe base64 as a convenience.
  table["-".charCodeAt(0)] = 62;
  table["_".charCodeAt(0)] = 63;
  return table;
})();

export function base64ToBytes(input: string): Uint8Array {
  if (typeof input !== "string") throw new Error("Invalid base64 input");
  const clean = input.replace(/[\r\n\t ]+/g, "");
  const len = clean.length;
  if (len === 0) return new Uint8Array(0);
  if (len % 4 === 1) throw new Error("Invalid base64 length");
  // Count trailing padding and validate placement.
  let padding = 0;
  if (clean[len - 1] === "=") padding++;
  if (len >= 2 && clean[len - 2] === "=" && padding === 1) padding++;
  if (padding > 0 && len % 4 !== 0) throw new Error("Invalid base64 padding");
  if (padding > 2) throw new Error("Invalid base64 padding");
  const dataLen = len - padding;
  const outLen = (dataLen * 6) >> 3;
  const out = new Uint8Array(outLen);
  let outPos = 0;
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < dataLen; i++) {
    const code = clean.charCodeAt(i);
    if (code > 255) throw new Error("Invalid base64 character");
    const v = B64_LOOKUP[code];
    if (v < 0) throw new Error("Invalid base64 character");
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[outPos++] = (acc >> bits) & 255;
    }
  }
  // Remaining bits must be zero for canonical base64; reject non-zero
  // trailing bits (but allow valid unpadded input).
  if (bits > 0 && (acc & ((1 << bits) - 1)) !== 0) throw new Error("Invalid base64 trailing bits");
  // A single leftover character can never encode a byte.
  if (dataLen % 4 === 1) throw new Error("Invalid base64 length");
  return outPos === outLen ? out : out.slice(0, outPos);
}

export function fileBytes(file: BundleFile): Uint8Array {
  return file.enc === "text" ? new TextEncoder().encode(file.data) : base64ToBytes(file.data);
}

export function fileText(file: BundleFile): string {
  if (file.enc === "text") return file.data;
  return new TextDecoder().decode(base64ToBytes(file.data));
}

export function bytesToBundleFile(bytes: Uint8Array, path: string): BundleFile {
  if (looksLikeText(path)) {
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      // A NUL byte strongly suggests binary even if it happened to decode.
      if (!text.includes("\u0000")) return { enc: "text", data: text };
    } catch {
      /* fall through to base64 */
    }
  }
  return { enc: "base64", data: bytesToBase64(bytes) };
}

const TEXT_EXTENSIONS = new Set([
  "json", "js", "mjs", "cjs", "css", "html", "htm", "txt", "xml", "svg", "map", "md", "ts", "tsx", "webmanifest",
]);

export function looksLikeText(path: string): boolean {
  const dot = path.lastIndexOf(".");
  if (dot < 0) return false;
  return TEXT_EXTENSIONS.has(path.slice(dot + 1).toLowerCase());
}

/** Valid Unstable bundle ids (store ids are Chrome Web Store a-p ids). */
export function isValidExtensionId(id: string): boolean {
  return /^[a-p]{32}$/.test(id) || /^ext-[a-zA-Z0-9-]{4,64}$/.test(id) || /^forge-[a-zA-Z0-9-]{4,64}$/.test(id);
}

export function isValidCwsId(id: string): boolean {
  return /^[a-p]{32}$/.test(id);
}
