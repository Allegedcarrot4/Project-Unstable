// High-level pipeline: CRX/ZIP bytes -> UnpackedExtension -> ExtensionBundle.

import { analyzeExtension } from "./analyze";
import { crxToZip, isCrx, isZip } from "./crx";
import { compileDnrRules } from "./dnr";
import { normalizeManifest, pickIconPath } from "./manifest";
import type { BundleFile, BundleSource, ExtensionBundle } from "./types";
import { bytesToBase64, bytesToBundleFile, isValidCwsId, isValidExtensionId } from "./types";
import { findManifestRoot, unzipArchive, type UnzipLimits } from "./zip";

export interface UnpackedExtension {
  files: Record<string, Uint8Array>;
  rawManifest: Record<string, unknown>;
  warnings: string[];
  container: "crx2" | "crx3" | "zip";
}

export function unpackExtensionArchive(bytes: Uint8Array, limits: Partial<UnzipLimits> = {}): UnpackedExtension {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new Error("Extension archive is empty.");
  }
  let container: UnpackedExtension["container"];
  let zip: Uint8Array;
  if (isCrx(bytes)) {
    const { zip: payload, version } = crxToZip(bytes);
    zip = payload;
    container = version === 2 ? "crx2" : "crx3";
  } else if (isZip(bytes)) {
    zip = bytes;
    container = "zip";
  } else {
    throw new Error("File is neither a CRX nor a ZIP archive.");
  }

  const { files: rawFiles, warnings: unzipWarnings } = unzipArchive(zip, limits);
  const { files, warnings: rootWarnings } = findManifestRoot(rawFiles);
  const warnings = [...unzipWarnings, ...rootWarnings];

  const manifestBytes = files["manifest.json"];
  if (!manifestBytes) throw new Error("Archive does not contain a manifest.json.");
  let manifestText = new TextDecoder("utf-8").decode(manifestBytes);
  if (manifestText.charCodeAt(0) === 0xfeff) manifestText = manifestText.slice(1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestText);
  } catch (err) {
    throw new Error(`manifest.json is not valid JSON: ${(err as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("manifest.json must contain a JSON object.");
  }
  return { files, rawManifest: parsed as Record<string, unknown>, warnings, container };
}

export interface BuildBundleOptions {
  /** Explicit bundle id. When omitted, valid storeId or a content hash is used. */
  id?: string;
  storeId?: string;
  source?: BundleSource;
  sourceFile?: string;
  sourceUrl?: string;
  now?: number;
  limits?: Partial<UnzipLimits>;
}

function detectImageMime(bytes: Uint8Array, path: string): string {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return "image/gif";
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (bytes.length >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) {
    return "image/x-icon";
  }
  const lower = path.toLowerCase();
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".ico")) return "image/x-icon";
  return "application/octet-stream";
}

function makeIconDataUrl(bytes: Uint8Array, path: string): string | undefined {
  if (bytes.length === 0 || bytes.length > 512 * 1024) return undefined;
  const mime = detectImageMime(bytes, path);
  return `data:${mime};base64,${bytesToBase64(bytes)}`;
}

async function deriveLocalId(bytes: Uint8Array): Promise<string> {
  const clean = new Uint8Array(bytes.byteLength);
  clean.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", clean);
  const arr = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < 8; i++) hex += arr[i].toString(16).padStart(2, "0");
  return `ext-${hex}`;
}

export async function buildExtensionBundle(
  bytes: Uint8Array,
  options: BuildBundleOptions = {},
): Promise<{ bundle: ExtensionBundle; warnings: string[] }> {
  const unpacked = unpackExtensionArchive(bytes, options.limits);
  const warnings: string[] = [...unpacked.warnings];
  const normalized = normalizeManifest(unpacked.rawManifest, unpacked.files);
  warnings.push(...normalized.warnings);
  if (normalized.errors.length > 0) {
    throw new Error(`Invalid manifest: ${normalized.errors.join(" ")}`);
  }
  const manifest = normalized.manifest;

  const bundleFiles: Record<string, BundleFile> = {};
  let totalBytes = 0;
  for (const [path, data] of Object.entries(unpacked.files)) {
    bundleFiles[path] = bytesToBundleFile(data, path);
    totalBytes += data.byteLength;
  }

  const dnr = compileDnrRules(manifest.declarativeNetRequest.ruleResources, bundleFiles);
  warnings.push(...dnr.warnings);

  const compat = analyzeExtension({
    manifest,
    files: bundleFiles,
    totalBytes,
    dnrStats: dnr.stats,
    warnings,
    errors: normalized.errors,
  });

  const iconPath = pickIconPath(manifest);
  const iconBytes = iconPath ? unpacked.files[iconPath] : undefined;
  const iconDataUrl = iconPath && iconBytes ? makeIconDataUrl(iconBytes, iconPath) : undefined;

  let id: string;
  if (options.id) {
    if (!isValidExtensionId(options.id)) throw new Error(`Invalid extension id: ${options.id}`);
    id = options.id;
  } else if (options.storeId && isValidCwsId(options.storeId)) {
    id = options.storeId;
  } else {
    id = await deriveLocalId(bytes);
  }

  const permissions: string[] = [];
  for (const p of [...manifest.permissions, ...manifest.hostPermissions]) {
    if (!permissions.includes(p)) permissions.push(p);
  }

  const bundle: ExtensionBundle = {
    format: 1,
    id,
    storeId: options.storeId,
    source: options.source ?? "file",
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    icon: iconPath,
    iconDataUrl,
    homepageUrl: manifest.homepageUrl,
    manifest,
    files: bundleFiles,
    rules: dnr.ruleSet,
    compat,
    permissions,
    sourceFile: options.sourceFile,
    sourceUrl: options.sourceUrl,
    createdAt: options.now ?? Date.now(),
    enabled: true,
  };

  return { bundle, warnings: compat.warnings };
}
