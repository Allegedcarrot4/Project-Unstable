// Validation for Forge-generated extension file maps (path -> content).
// Shared so the API server can validate before storing and the browser can
// re-validate drafts before installing. Also usable for ZIP/file uploads.

import { analyzeExtension } from "./analyze";
import {
  getPermissionCapability,
  isFatalPermission,
  isKnownNamespace,
  isForgeAllowedNamespace,
} from "./capabilities";
import { compileDnrRules } from "./dnr";
import { normalizeManifest } from "./manifest";
import { parseMatchPattern } from "./match";
import type { NormalizedManifest } from "./types";
import { bytesToBundleFile } from "./types";
import { sanitizeArchivePath } from "./zip";

export interface ValidationIssue {
  severity: "error" | "warning";
  path?: string;
  message: string;
}

export interface ForgeValidationResult {
  ok: boolean;
  issues: ValidationIssue[];
  manifest?: NormalizedManifest;
  files?: Record<string, Uint8Array>;
  warnings: string[];
  stats: {
    fileCount: number;
    totalBytes: number;
    dnrRules: number;
    dnrRulesSkipped: number;
  };
}

export const FORGE_LIMITS = {
  maxFiles: 300,
  maxTotalBytes: 8 * 1024 * 1024,
  maxFileBytes: 2 * 1024 * 1024,
};

export interface ValidateFilesOptions {
  requireManifestVersion3?: boolean;
  maxFiles?: number;
  maxTotalBytes?: number;
  maxFileBytes?: number;
}

const VERSION_RE = /^(0|[1-9]\d*)(\.(0|[1-9]\d*)){0,3}$/;
const REMOTE_SCRIPT_RE = /<script\b[^>]*\bsrc\s*=\s*["']\s*(?:https?:)?\/\//i;
const REMOTE_STYLESHEET_RE = /<link\b[^>]*\bhref\s*=\s*["']\s*(?:https?:)?\/\/[^>]*>/i;
const REMOTE_CSS_IMPORT_RE = /@import\s+(?:url\(\s*)?["']?\s*(?:https?:)?\/\//i;
const REMOTE_ESM_IMPORT_RE = /(?:^|[;\s])(?:import|export)\s[^;]*?\bfrom\s*["']\s*(?:https?:)?\/\//;
const REMOTE_DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*["']\s*(?:https?:)?\/\//;
const REMOTE_IMPORT_SCRIPTS_RE = /\bimportScripts\s*\(\s*["']\s*(?:https?:)?\/\//;

function stripHtmlComments(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, "");
}

function stripJsCommentsForRemoteCheck(source: string): string {
  // Light comment stripping so commented-out imports don't trigger errors.
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
}

export function validateForgeFiles(
  input: Record<string, string | Uint8Array>,
  options: ValidateFilesOptions = {},
): ForgeValidationResult {
  const issues: ValidationIssue[] = [];
  const error = (message: string, path?: string) => issues.push({ severity: "error", path, message });
  const warn = (message: string, path?: string) => issues.push({ severity: "warning", path, message });

  const limits = {
    maxFiles: options.maxFiles ?? FORGE_LIMITS.maxFiles,
    maxTotalBytes: options.maxTotalBytes ?? FORGE_LIMITS.maxTotalBytes,
    maxFileBytes: options.maxFileBytes ?? FORGE_LIMITS.maxFileBytes,
  };
  const requireMv3 = options.requireManifestVersion3 !== false;

  const files: Record<string, Uint8Array> = {};
  const encoder = new TextEncoder();
  let totalBytes = 0;

  const entries = Object.entries(input);
  if (entries.length === 0) {
    error("Extension contains no files.");
    return { ok: false, issues, warnings: [], stats: { fileCount: 0, totalBytes: 0, dnrRules: 0, dnrRulesSkipped: 0 } };
  }
  if (entries.length > limits.maxFiles) {
    error(`Too many files (${entries.length}); limit is ${limits.maxFiles}.`);
  }

  for (const [rawPath, content] of entries) {
    const safe = sanitizeArchivePath(rawPath);
    if (!safe) {
      error(`Unsafe or invalid file path: ${String(rawPath)}`);
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(files, safe)) {
      error("Duplicate file path.", safe);
      continue;
    }
    let bytes: Uint8Array;
    if (typeof content === "string") {
      bytes = encoder.encode(content);
    } else if (content instanceof Uint8Array) {
      bytes = content;
    } else {
      error("File content must be a string or Uint8Array.", safe);
      continue;
    }
    if (bytes.byteLength > limits.maxFileBytes) {
      error(`File is too large (${bytes.byteLength} bytes); per-file limit is ${limits.maxFileBytes} bytes.`, safe);
      continue;
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > limits.maxTotalBytes) {
      error(`Extension is too large; total limit is ${limits.maxTotalBytes} bytes.`);
      break;
    }
    files[safe] = bytes;
  }

  const manifestBytes = files["manifest.json"];
  if (!manifestBytes) {
    error("manifest.json is required.");
    return { ok: false, issues, warnings: [], stats: { fileCount: Object.keys(files).length, totalBytes, dnrRules: 0, dnrRulesSkipped: 0 } };
  }

  let rawManifest: Record<string, unknown>;
  try {
    let manifestText = new TextDecoder("utf-8").decode(manifestBytes);
    if (manifestText.charCodeAt(0) === 0xfeff) manifestText = manifestText.slice(1);
    const parsed = JSON.parse(manifestText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      error("manifest.json must contain a JSON object.", "manifest.json");
      throw new Error("not an object");
    }
    rawManifest = parsed as Record<string, unknown>;
  } catch (err) {
    if (!issues.some((i) => i.path === "manifest.json")) {
      error(`manifest.json is not valid JSON: ${(err as Error).message}`, "manifest.json");
    }
    return { ok: false, issues, warnings: [], stats: { fileCount: Object.keys(files).length, totalBytes, dnrRules: 0, dnrRulesSkipped: 0 } };
  }

  const manifestVersion = Number(rawManifest.manifest_version);
  if (requireMv3 && manifestVersion !== 3) {
    error("manifest_version must be 3.", "manifest.json");
  }
  if (manifestVersion !== 2 && manifestVersion !== 3) {
    error("manifest_version must be 2 or 3.", "manifest.json");
  }

  const rawName = typeof rawManifest.name === "string" ? rawManifest.name : "";
  if (!rawName || rawName.startsWith("__MSG_")) {
    error("manifest.json must define a literal name (no __MSG_ placeholders required).", "manifest.json");
  } else if (rawName.length > 75) {
    error("Extension name must be 75 characters or fewer.", "manifest.json");
  }
  const rawVersion = rawManifest.version;
  const versionStr = typeof rawVersion === "string" ? rawVersion : typeof rawVersion === "number" ? String(rawVersion) : "";
  if (!VERSION_RE.test(versionStr)) {
    error('manifest.json "version" must be 1-4 dot-separated integers (e.g. "1.0.0").', "manifest.json");
  } else {
    for (const part of versionStr.split(".")) {
      if (Number(part) > 65535) error('Each "version" component must be 65535 or less.', "manifest.json");
    }
  }
  const rawDescription = typeof rawManifest.description === "string" ? rawManifest.description : "";
  if (!rawDescription.trim()) warn("manifest.json has no description.", "manifest.json");
  else if (rawDescription.length > 300) warn("Description is longer than 300 characters.", "manifest.json");

  // CSP must not allow remote code.
  const csp = rawManifest.content_security_policy;
  if (csp && typeof csp === "object") {
    const extPages = (csp as { extension_pages?: unknown }).extension_pages;
    if (typeof extPages === "string" && /https?:\/\//i.test(extPages)) {
      error("content_security_policy.extension_pages must not reference remote URLs.", "manifest.json");
    }
  } else if (typeof csp === "string" && /https?:\/\//i.test(csp)) {
    error("content_security_policy must not reference remote URLs.", "manifest.json");
  }

  const normalized = normalizeManifest(rawManifest, files);
  for (const e of normalized.errors) error(e, "manifest.json");
  for (const w of normalized.warnings) {
    // Broken references to packaged files are hard errors for generated code.
    if (/not found|does not exist|skipped/i.test(w)) error(w, "manifest.json");
    else warn(w, "manifest.json");
  }
  const manifest = normalized.manifest;

  // Permissions.
  for (const perm of manifest.permissions) {
    const cap = getPermissionCapability(perm);
    if (cap.level === "unsupported") {
      error(`Unsupported permission "${perm}"${cap.note ? `: ${cap.note}` : "."}`, "manifest.json");
    } else if (cap.level === "partial") {
      warn(`Permission "${perm}" is only partially emulated.`, "manifest.json");
    }
  }
  for (const perm of manifest.optionalPermissions) {
    if (isFatalPermission(perm) || getPermissionCapability(perm).level === "unsupported") {
      error(`Optional permission "${perm}" is not supported by Unstable.`, "manifest.json");
    }
  }
  for (const host of [...manifest.hostPermissions, ...manifest.optionalHostPermissions]) {
    if (host === "<all_urls>") continue;
    const parsed = parseMatchPattern(host);
    if (!parsed) {
      error(`Invalid host permission pattern: "${host}".`, "manifest.json");
    } else if (!parsed.allUrls && parsed.schemes.some((s) => s !== "http" && s !== "https")) {
      error(`Host permission "${host}" must use http/https patterns.`, "manifest.json");
    }
  }
  for (const [index, cs] of manifest.contentScripts.entries()) {
    for (const pattern of [...cs.matches, ...cs.excludeMatches]) {
      if (!parseMatchPattern(pattern)) {
        error(`content_scripts[${index}] has an invalid match pattern: "${pattern}".`, "manifest.json");
      }
    }
  }

  // DNR compilation.
  const fileTexts: Record<string, string> = {};
  for (const [path, bytes] of Object.entries(files)) {
    if (/\.(json|js|mjs|cjs|css|html?|txt|xml|svg)$/i.test(path)) {
      try {
        fileTexts[path] = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        /* binary */
      }
    }
  }
  const dnr = compileDnrRules(
    manifest.declarativeNetRequest.ruleResources,
    Object.fromEntries(Object.entries(files).map(([p, b]) => [p, bytesToBundleFile(b, p)])),
  );
  for (const w of dnr.warnings) {
    if (/missing|not valid JSON|not an array/i.test(w)) error(w, "manifest.json");
    else warn(w, "manifest.json");
  }

  // Static scans for remote code and unsupported APIs.
  for (const [path, text] of Object.entries(fileTexts)) {
    if (/\.html?$/i.test(path)) {
      const stripped = stripHtmlComments(text);
      if (REMOTE_SCRIPT_RE.test(stripped)) error("Remote <script src> is not allowed in extensions.", path);
      if (REMOTE_STYLESHEET_RE.test(stripped)) {
        const linkMatch = REMOTE_STYLESHEET_RE.exec(stripped);
        if (linkMatch && /rel\s*=\s*["']?stylesheet/i.test(linkMatch[0])) {
          error("Remote stylesheets are not allowed in extensions.", path);
        }
      }
    } else if (/\.css$/i.test(path)) {
      if (REMOTE_CSS_IMPORT_RE.test(text)) warn("Remote @import in CSS may be blocked at runtime.", path);
    } else if (/\.(js|mjs|cjs)$/i.test(path)) {
      const stripped = stripJsCommentsForRemoteCheck(text);
      if (REMOTE_IMPORT_SCRIPTS_RE.test(stripped)) error("Remote importScripts() is not allowed.", path);
      if (REMOTE_ESM_IMPORT_RE.test(stripped) || REMOTE_DYNAMIC_IMPORT_RE.test(stripped)) {
        error("Remote ES module imports are not allowed.", path);
      }
      // Detect API calls to namespaces/methods that are not emulated.
      const apiRe = /(^|[^A-Za-z0-9_$.])(?:chrome|browser)\.([A-Za-z_][A-Za-z0-9_]*)(?:\.([A-Za-z_][A-Za-z0-9_]*))?/g;
      let m: RegExpExecArray | null;
      while ((m = apiRe.exec(stripped))) {
        const ns = m[2];
        const method = m[3];
        if (!isKnownNamespace(ns)) {
          if (isFatalNamespaceName(ns)) {
            error(`Uses unsupported API chrome.${ns}.`, path);
          } else if (method) {
            warn(`Uses unrecognized API chrome.${ns}${method ? "." + method : ""}.`, path);
          }
          continue;
        }
        if (!isForgeAllowedNamespace(ns)) {
          error(`Uses unsupported API chrome.${ns}${method ? "." + method : ""}.`, path);
        }
      }
    }
  }

  // Executable surface.
  const hasExecutable =
    manifest.contentScripts.some((cs) => cs.js.length > 0 || cs.css.length > 0) ||
    Boolean(manifest.background) ||
    Boolean(manifest.popup) ||
    Boolean(manifest.optionsPage) ||
    dnr.stats.compiled > 0;
  if (!hasExecutable) {
    error("Extension has no executable components (content scripts, background, popup, options page or DNR rules).");
  }

  // Full compatibility analysis (also catches fatal API usage).
  const bundleFiles = Object.fromEntries(Object.entries(files).map(([p, b]) => [p, bytesToBundleFile(b, p)]));
  const compat = analyzeExtension({
    manifest,
    files: bundleFiles,
    totalBytes,
    dnrStats: dnr.stats,
    warnings: normalized.warnings,
    errors: normalized.errors,
  });
  for (const w of compat.warnings) {
    if (!issues.some((i) => i.message === w)) warn(w);
  }
  if (compat.level === "unsupported") {
    for (const item of compat.unsupported) {
      if (item.startsWith("chrome.")) error(`Generated extension is not runnable: uses ${item}.`);
    }
    if (!compat.unsupported.some((i) => i.startsWith("chrome."))) {
      // Fatal reasons without API entries (e.g. capture APIs) are in warnings.
      const fatalWarn = compat.warnings.find((w) => /cannot|not available|no executable/i.test(w));
      if (fatalWarn) error(`Generated extension is not runnable: ${fatalWarn}`);
    }
  }

  const warnings = [...new Set(issues.filter((i) => i.severity === "warning").map((i) => i.message))];
  return {
    ok: !issues.some((i) => i.severity === "error"),
    issues,
    manifest,
    files,
    warnings,
    stats: {
      fileCount: Object.keys(files).length,
      totalBytes,
      dnrRules: dnr.stats.compiled,
      dnrRulesSkipped: dnr.stats.skipped,
    },
  };
}

function isFatalNamespaceName(ns: string): boolean {
  return (
    ns === "proxy" ||
    ns === "debugger" ||
    ns === "tabCapture" ||
    ns === "desktopCapture" ||
    ns === "pageCapture" ||
    ns === "nativeMessaging" ||
    ns === "platformKeys" ||
    ns === "certificateProvider" ||
    ns === "printerProvider" ||
    ns === "documentScan" ||
    ns === "loginState" ||
    ns === "wallpaper" ||
    ns === "enterprise" ||
    ns === "system" ||
    ns === "instanceID" ||
    ns === "gcm" ||
    ns === "webAuthenticationProxy"
  );
}
