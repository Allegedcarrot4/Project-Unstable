import { unzipSync } from "fflate";

export interface UnzipLimits {
  maxFiles: number;
  maxTotalBytes: number;
  maxFileBytes: number;
  /** Longest allowed path, guards against pathological names. */
  maxPathLength: number;
}

export const DEFAULT_UNZIP_LIMITS: UnzipLimits = {
  maxFiles: 20_000,
  maxTotalBytes: 160 * 1024 * 1024,
  maxFileBytes: 80 * 1024 * 1024,
  maxPathLength: 1024,
};

/**
 * Normalize a path from a ZIP/extension into a safe root-relative form.
 * Returns null when the path escapes the extension root or is otherwise
 * unusable (absolute paths, drive letters, NUL bytes, directories).
 */
export function sanitizeArchivePath(raw: string): string | null {
  if (typeof raw !== "string" || !raw || raw.length > 1024) return null;
  if (raw.includes("\u0000")) return null;
  let p = raw.replace(/\\/g, "/");
  if (p.endsWith("/")) return null; // directory entry
  if (p.startsWith("/")) return null;
  if (/^[a-zA-Z]:/.test(p)) return null;
  const out: string[] = [];
  for (const segment of p.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") return null;
    // Chrome rejects a few characters in extension paths; we keep them out of
    // our lookup maps to stay consistent with chrome.runtime.getURL().
    if (/[\u0000-\u001f<>:"|?*]/.test(segment)) return null;
    out.push(segment);
  }
  if (out.length === 0) return null;
  const normalized = out.join("/");
  return normalized.length > 1024 ? null : normalized;
}

export interface UnzippedArchive {
  files: Record<string, Uint8Array>;
  warnings: string[];
}

/**
 * Unzip an archive (a raw ZIP payload, CRX headers already stripped) using
 * fflate, enforcing limits before inflating anything.
 */
export function unzipArchive(zip: Uint8Array, limits: Partial<UnzipLimits> = {}): UnzippedArchive {
  const lim: UnzipLimits = { ...DEFAULT_UNZIP_LIMITS, ...limits };
  const warnings: string[] = [];
  let count = 0;
  let total = 0;
  const files: Record<string, Uint8Array> = {};
  let skippedSize = 0;
  let skippedUnsafe = 0;

  const unzipped = unzipSync(zip, {
    filter(file) {
      const name = file.name;
      if (name.endsWith("/")) return false;
      if (name === "__MACOSX/" || name.startsWith("__MACOSX/")) return false;
      const safe = sanitizeArchivePath(name);
      if (!safe) {
        skippedUnsafe++;
        return false;
      }
      if (file.originalSize > lim.maxFileBytes) {
        skippedSize++;
        warnings.push(`Skipped oversized file: ${safe}`);
        return false;
      }
      if (++count > lim.maxFiles) {
        throw new Error(`Archive contains more than ${lim.maxFiles} files.`);
      }
      total += file.originalSize;
      if (total > lim.maxTotalBytes) {
        throw new Error(`Archive expands to more than ${Math.round(lim.maxTotalBytes / 1024 / 1024)} MB.`);
      }
      return true;
    },
  });

  for (const [rawName, data] of Object.entries(unzipped)) {
    const safe = sanitizeArchivePath(rawName);
    if (!safe) continue;
    if (data.byteLength > lim.maxFileBytes) {
      skippedSize++;
      warnings.push(`Skipped oversized file: ${safe}`);
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(files, safe)) {
      // Duplicate entries: last one wins, matching common unzip behavior.
      warnings.push(`Duplicate archive entry replaced: ${safe}`);
    }
    files[safe] = data;
  }

  if (skippedUnsafe > 0) warnings.push(`Ignored ${skippedUnsafe} unsafe archive path(s).`);
  if (Object.keys(files).length === 0) {
    throw new Error("Archive contains no usable files.");
  }
  return { files, warnings };
}

/**
 * If manifest.json lives inside a single wrapper folder (e.g. "extension/manifest.json"),
 * re-root the file map so everything is relative to that folder.
 */
export function findManifestRoot(files: Record<string, Uint8Array>): {
  files: Record<string, Uint8Array>;
  manifestPath: string;
  warnings: string[];
} {
  const warnings: string[] = [];
  if (files["manifest.json"]) return { files, manifestPath: "manifest.json", warnings };

  const candidates = Object.keys(files).filter((name) => /^[^/]+\/manifest\.json$/i.test(name));
  if (candidates.length === 1) {
    const prefix = candidates[0].slice(0, -"manifest.json".length);
    const reRooted: Record<string, Uint8Array> = {};
    for (const [name, data] of Object.entries(files)) {
      if (name === prefix.slice(0, -1)) continue;
      if (name.startsWith(prefix)) reRooted[name.slice(prefix.length)] = data;
    }
    warnings.push(`Archive root folder "${prefix.slice(0, -1)}/" stripped.`);
    return { files: reRooted, manifestPath: "manifest.json", warnings };
  }
  if (candidates.length > 1) {
    throw new Error("Archive contains multiple manifest.json files.");
  }
  const caseInsensitive = Object.keys(files).find((name) => name.toLowerCase() === "manifest.json");
  if (caseInsensitive) {
    warnings.push("manifest.json was not lowercase; renamed to manifest.json.");
    const copy: Record<string, Uint8Array> = { ...files };
    copy["manifest.json"] = files[caseInsensitive];
    delete copy[caseInsensitive];
    return { files: copy, manifestPath: "manifest.json", warnings };
  }
  throw new Error("Archive does not contain a manifest.json.");
}
