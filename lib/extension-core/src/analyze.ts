// Static compatibility analysis: scans bundled scripts for chrome.* API usage
// and combines it with manifest permissions, DNR compilation stats and
// manifest-level features to produce an honest compatibility report.

import {
  FATAL_NAMESPACES,
  getApiCapability,
  getPermissionCapability,
  isFatalPermission,
  isKnownNamespace,
} from "./capabilities";
import type { BundleFile, CompatReport, DnrRuleStats, NormalizedManifest } from "./types";
import { fileText } from "./types";

export interface AnalyzeInput {
  manifest: NormalizedManifest;
  files: Record<string, BundleFile>;
  totalBytes: number;
  dnrStats: DnrRuleStats;
  warnings: string[];
  errors: string[];
}

const MAX_FILE_SCAN_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_SCAN_BYTES = 64 * 1024 * 1024;
const MAX_MATCHES = 500_000;
const MAX_LIST_ENTRIES = 100;

const API_USAGE_RE = /(^|[^A-Za-z0-9_$.])(?:chrome|browser)\.([A-Za-z_][A-Za-z0-9_]*)(?:\.([A-Za-z_][A-Za-z0-9_]*))?/g;

function isScriptPath(path: string): boolean {
  return /\.(js|mjs|cjs)$/i.test(path);
}

function isHtmlPath(path: string): boolean {
  return /\.(html?|xhtml)$/i.test(path);
}

function isCssPath(path: string): boolean {
  return /\.css$/i.test(path);
}

function addLimited(list: string[], value: string): boolean {
  if (list.includes(value)) return false;
  if (list.length < MAX_LIST_ENTRIES) list.push(value);
  return true;
}

export function analyzeExtension(input: AnalyzeInput): CompatReport {
  const { manifest, files, dnrStats } = input;
  const warnings: string[] = [...input.warnings];
  const errors: string[] = [...input.errors];

  let jsFiles = 0;
  let cssFiles = 0;
  let scannedBytes = 0;
  const usage = new Map<string, number>();
  const usageNamespaces = new Set<string>();
  let totalMatches = 0;
  let scanTruncated = false;

  for (const [path, file] of Object.entries(files)) {
    if (isScriptPath(path)) jsFiles++;
    else if (isCssPath(path)) cssFiles++;

    const script = isScriptPath(path);
    const html = isHtmlPath(path);
    if (!script && !html) continue;

    let text: string;
    if (file.enc === "text") {
      if (file.data.length > MAX_FILE_SCAN_BYTES) {
        warnings.push(`Skipped API scan for large file: ${path}`);
        continue;
      }
      text = file.data;
    } else {
      if (file.data.length > MAX_FILE_SCAN_BYTES * 1.37) {
        warnings.push(`Skipped API scan for large file: ${path}`);
        continue;
      }
      try {
        text = fileText(file);
      } catch {
        continue;
      }
    }
    if (scannedBytes + text.length > MAX_TOTAL_SCAN_BYTES) {
      scanTruncated = true;
      warnings.push("API scan budget exceeded; remaining files were not scanned.");
      break;
    }
    scannedBytes += text.length;

    API_USAGE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = API_USAGE_RE.exec(text))) {
      const ns = m[2];
      const method = m[3];
      // Only known Chrome namespaces (and fatal ones) are counted. This avoids
      // matching hostnames such as `chrome.google.com` or Firefox-only
      // namespaces referenced in feature-detection code.
      if (!isKnownNamespace(ns) && !FATAL_NAMESPACES.has(ns)) continue;
      const key = `${ns}.${method ?? "?"}`;
      usage.set(key, (usage.get(key) ?? 0) + 1);
      usageNamespaces.add(ns);
      if (++totalMatches >= MAX_MATCHES) {
        scanTruncated = true;
        warnings.push("API scan match cap reached; results may be incomplete.");
        break;
      }
    }
    if (totalMatches >= MAX_MATCHES) break;
  }
  void scanTruncated;

  const supportedSet = new Set<string>();
  const partialList: string[] = [];
  const unsupportedList: string[] = [];
  const fatalReasons: string[] = [];
  const seenUnsupported = new Set<string>();

  const pushUnsupported = (label: string) => {
    if (seenUnsupported.has(label)) return;
    seenUnsupported.add(label);
    addLimited(unsupportedList, label);
  };

  // ── Feature surface from the manifest ────────────────────────────────────
  const contentScriptJs = manifest.contentScripts.reduce((n, cs) => n + cs.js.length, 0);
  const contentScriptCss = manifest.contentScripts.reduce((n, cs) => n + cs.css.length, 0);
  if (manifest.contentScripts.length > 0) {
    supportedSet.add(
      `content scripts (${manifest.contentScripts.length} rule group${manifest.contentScripts.length === 1 ? "" : "s"})`,
    );
  }
  if (manifest.background) {
    supportedSet.add(
      manifest.background.kind === "service_worker" ? "background service worker" : "background scripts",
    );
  }
  if (manifest.popup) supportedSet.add("action popup");
  if (manifest.optionsPage) supportedSet.add("options page");
  if (dnrStats.compiled > 0) supportedSet.add("declarativeNetRequest blocking");

  // ── API usage ────────────────────────────────────────────────────────────
  let userScriptsCalls = 0;
  let captureCalls = 0;
  const warnedUnsupportedNs = new Set<string>();
  const sortedUsage = [...usage.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  for (const [key, count] of sortedUsage) {
    const dot = key.indexOf(".");
    const ns = key.slice(0, dot);
    const rawMethod = key.slice(dot + 1);
    const method = rawMethod === "?" ? undefined : rawMethod;
    const cap = getApiCapability(ns, method);
    const label = method ? `chrome.${ns}.${method}` : `chrome.${ns}`;
    if (cap.level === "supported") {
      supportedSet.add(`chrome.${ns}`);
    } else if (cap.level === "partial") {
      addLimited(partialList, label);
    } else {
      pushUnsupported(label);
      if (cap.note && !warnedUnsupportedNs.has(ns)) {
        warnedUnsupportedNs.add(ns);
        addNoteWarning(warnings, `chrome.${ns}`, cap.note);
      }
    }
    if (FATAL_NAMESPACES.has(ns)) {
      const reason = `Uses chrome.${ns}, which cannot be emulated in a web proxy browser.`;
      if (!fatalReasons.includes(reason)) fatalReasons.push(reason);
    }
    if (ns === "userScripts") userScriptsCalls += count;
    if (ns === "tabs" && method === "captureVisibleTab") captureCalls += count;
  }
  // Screenshot capture is only fatal when the extension has no other way to
  // do its work (e.g. a full-page screenshot tool); some otherwise working
  // extensions reference captureVisibleTab for an optional fallback feature.
  if (captureCalls > 0 && contentScriptJs === 0 && dnrStats.compiled === 0) {
    fatalReasons.push("Uses screenshot capture (chrome.tabs.captureVisibleTab), which cannot work inside the proxy.");
  }
  if (
    (userScriptsCalls > 0 || manifest.permissions.includes("userScripts")) &&
    contentScriptJs === 0 &&
    dnrStats.compiled === 0
  ) {
    fatalReasons.push(
      "Relies on the userScripts API without manifest content scripts; dynamic userscript worlds are not emulated.",
    );
  }

  // ── Declared permissions ─────────────────────────────────────────────────
  let unsupportedDeclared = false;
  for (const perm of manifest.permissions) {
    const cap = getPermissionCapability(perm);
    if (cap.level === "unsupported") {
      if (isFatalPermission(perm)) {
        const reason = `Requires the "${perm}" permission, which is not available in a web proxy browser.`;
        if (!fatalReasons.includes(reason)) fatalReasons.push(reason);
      } else {
        unsupportedDeclared = true;
      }
      pushUnsupported(`permission: ${perm}`);
    } else if (cap.level === "partial") {
      // Only surface the permission itself when its namespace is not already
      // covered by API usage (keeps the report readable).
      if (!usageNamespaces.has(perm)) addLimited(partialList, `permission: ${perm}`);
    }
  }
  for (const perm of manifest.optionalPermissions) {
    const cap = getPermissionCapability(perm);
    if (cap.level !== "supported") {
      addLimited(partialList, `optional permission: ${perm}`);
    }
  }

  // ── Executable surface check ─────────────────────────────────────────────
  const hasExecutable =
    contentScriptJs > 0 ||
    contentScriptCss > 0 ||
    Boolean(manifest.background) ||
    Boolean(manifest.popup) ||
    Boolean(manifest.optionsPage) ||
    dnrStats.compiled > 0;
  if (!hasExecutable) {
    fatalReasons.push("Extension has no executable components that Unstable can run.");
  }
  for (const e of errors) {
    if (!fatalReasons.includes(e)) fatalReasons.push(e);
  }
  for (const reason of fatalReasons) {
    if (!warnings.includes(reason)) warnings.push(reason);
  }

  // ── Level decision ───────────────────────────────────────────────────────
  let level: CompatReport["level"];
  if (fatalReasons.length > 0) {
    level = "unsupported";
  } else if (
    unsupportedList.length > 0 ||
    partialList.length > 0 ||
    unsupportedDeclared ||
    dnrStats.skipped > 0
  ) {
    level = "partial";
  } else {
    level = "full";
  }

  const supported = [...supportedSet].sort();
  partialList.sort();
  unsupportedList.sort();

  return {
    level,
    supported,
    partial: partialList,
    unsupported: unsupportedList,
    warnings,
    stats: {
      totalBytes: input.totalBytes,
      fileCount: Object.keys(files).length,
      jsFiles,
      cssFiles,
      contentScripts: manifest.contentScripts.length,
      dnrRules: dnrStats.compiled,
      dnrRulesSkipped: dnrStats.skipped,
    },
  };
}

function addNoteWarning(warnings: string[], label: string, note: string): void {
  const line = `${label}: ${note}`;
  if (!warnings.includes(line)) {
    if (warnings.length < 60) warnings.push(line);
  }
}
