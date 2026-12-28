// ─── lib/forge.ts ───────────────────────────────────────────────────────────
// Builds an Unstable Extension Bundle from Forge-generated files (manifest +
// file sources). Reuses the core pipeline (normalize, DNR compile, analyze)
// so generated extensions get the same compatibility reporting as installed
// CRX/ZIP bundles.

import {
  analyzeExtension,
  compileDnrRules,
  normalizeManifest,
  pickIconPath,
} from "@workspace/extension-core";
import type { BundleFile, ExtensionBundle, NormalizedManifest } from "@workspace/extension-core";

export interface ForgeBundleOptions {
  source?: ExtensionBundle["source"];
  sourceFile?: string;
  now?: number;
}

export function bundleFromForgeFiles(
  files: Record<string, string>,
  options: ForgeBundleOptions = {}
): ExtensionBundle {
  const filesBytes: Record<string, Uint8Array> = {};
  let totalBytes = 0;
  for (const [path, content] of Object.entries(files)) {
    const bytes = new TextEncoder().encode(content);
    filesBytes[path] = bytes;
    totalBytes += bytes.byteLength;
  }

  const rawManifest = JSON.parse(
    new TextDecoder().decode(filesBytes["manifest.json"] || "{}")
  ) as Record<string, unknown>;
  const normalized = normalizeManifest(rawManifest, filesBytes);
  const manifest: NormalizedManifest = normalized.manifest;

  const bundleFiles: Record<string, BundleFile> = {};
  for (const [path, content] of Object.entries(files)) {
    bundleFiles[path] = { enc: "text", data: content };
  }

  const dnr = compileDnrRules(manifest.declarativeNetRequest.ruleResources, bundleFiles);

  const compat = analyzeExtension({
    manifest,
    files: bundleFiles,
    totalBytes,
    dnrStats: dnr.stats,
    warnings: dnr.warnings,
    errors: normalized.errors,
  });

  const id = `forge-${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const bundle: ExtensionBundle = {
    format: 1,
    id,
    source: options.source ?? "forge",
    sourceFile: options.sourceFile,
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    icon: pickIconPath(manifest),
    iconDataUrl: undefined,
    homepageUrl: manifest.homepageUrl,
    manifest,
    files: bundleFiles,
    rules: dnr.ruleSet,
    compat,
    permissions: [...manifest.permissions, ...manifest.hostPermissions],
    createdAt: options.now ?? Date.now(),
    enabled: true,
  };
  return bundle;
}
