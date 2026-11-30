#!/usr/bin/env node
/**
 * Hydrate Git LFS pointers in a build context.
 *
 * Railway (and most CI systems that clone without Git LFS) checks out
 * LFS-tracked files as tiny pointer stubs:
 *
 *   version https://git-lfs.github.com/spec/v1
 *   oid sha256:ed50...07a
 *   size 536994
 *
 * The build then ships those stubs as if they were the real assets. That is
 * not cosmetic: `artifacts/app/public/eggs/scramjet.wasm.wasm` became a text
 * file, so Scramjet could not instantiate its rewriter, and
 * `drift/drift_wasm_bg.wasm` plus every `*.png` were stubs too.
 *
 * This script finds every pointer under the working directory and replaces it
 * with the real object fetched from the GitHub LFS API. It is a no-op on a
 * normal developer checkout where LFS already smudged the files.
 *
 * Usage: node scripts/hydrate-lfs.mjs
 * Env:
 *   LFS_REPO    repository URL (default: the Project Unstable origin)
 *   LFS_STRICT  "1" to fail the build when an object cannot be fetched
 */

import { readFile, writeFile, readdir, stat } from "node:fs/promises";
import path from "node:path";

const POINTER_PREFIX = "version https://git-lfs.github.com/spec/v1";
const DEFAULT_REPO = "https://github.com/Allegedcarrot4/Project-Unstable.git";
const REPO = (process.env.LFS_REPO || DEFAULT_REPO).replace(/\.git$/, "");
const STRICT = process.env.LFS_STRICT === "1";
const MAX_POINTER_BYTES = 1024;
const CONCURRENCY = 4;

const SKIP_DIRS = new Set([
  "node_modules",
  "runtime_node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".turbo",
  ".cache",
  "coverage",
]);

async function findPointers(dir, out = []) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }

  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      await findPointers(full, out);
      continue;
    }
    if (!entry.isFile()) continue;

    try {
      const info = await stat(full);
      if (info.size > MAX_POINTER_BYTES) continue;
      const head = (await readFile(full)).subarray(0, POINTER_PREFIX.length).toString("utf8");
      if (head !== POINTER_PREFIX) continue;
      const text = await readFile(full, "utf8");
      const oid = /^oid sha256:([0-9a-f]{64})$/m.exec(text)?.[1];
      const size = Number(/^size (\d+)$/m.exec(text)?.[1]);
      if (!oid || !Number.isFinite(size) || size <= 0) continue;
      out.push({ file: full, oid, size });
    } catch {
      // Unreadable entry: leave it alone.
    }
  }
  return out;
}

async function batchDownload(objects) {
  const res = await fetch(`${REPO}.git/info/lfs/objects/batch`, {
    method: "POST",
    headers: {
      Accept: "application/vnd.git-lfs+json",
      "Content-Type": "application/vnd.git-lfs+json",
    },
    body: JSON.stringify({
      operation: "download",
      transfers: ["basic"],
      objects: objects.map(({ oid, size }) => ({ oid, size })),
    }),
  });
  if (!res.ok) {
    throw new Error(`LFS batch request failed: HTTP ${res.status} ${await res.text().catch(() => "")}`.trim());
  }
  return res.json();
}

async function hydrate(object, action) {
  const download = action?.download;
  if (!download?.href) throw new Error("no download action");

  const res = await fetch(download.href, { headers: download.header || {} });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);

  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.byteLength !== object.size) {
    throw new Error(`size mismatch: got ${buffer.byteLength}, expected ${object.size}`);
  }
  // Guard against writing a pointer over a pointer if the API ever answers
  // with the stub instead of the object.
  if (buffer.subarray(0, POINTER_PREFIX.length).toString("utf8") === POINTER_PREFIX) {
    throw new Error("downloaded content is still an LFS pointer");
  }
  await writeFile(object.file, buffer);
}

async function main() {
  const pointers = await findPointers(process.cwd());
  if (pointers.length === 0) {
    console.log("[hydrate-lfs] no LFS pointers found — nothing to do");
    return;
  }

  console.log(`[hydrate-lfs] found ${pointers.length} LFS pointer(s); fetching from ${REPO}`);
  const payload = await batchDownload(pointers);
  const actions = new Map((payload.objects || []).map((o) => [o.oid, o]));

  const failures = [];
  let cursor = 0;
  const workers = Array.from({ length: Math.min(CONCURRENCY, pointers.length) }, async () => {
    while (cursor < pointers.length) {
      const index = cursor++;
      const object = pointers[index];
      const entry = actions.get(object.oid);
      try {
        if (entry?.error) throw new Error(entry.error.message || "LFS object unavailable");
        await hydrate(object, entry?.actions);
        console.log(`[hydrate-lfs] hydrated ${path.relative(process.cwd(), object.file)} (${object.size} bytes)`);
      } catch (err) {
        failures.push({ file: object.file, error: err instanceof Error ? err.message : String(err) });
      }
    }
  });
  await Promise.all(workers);

  if (failures.length === 0) {
    console.log(`[hydrate-lfs] hydrated ${pointers.length} file(s)`);
    return;
  }

  for (const failure of failures) {
    console.error(`[hydrate-lfs] FAILED ${path.relative(process.cwd(), failure.file)}: ${failure.error}`);
  }
  if (STRICT) {
    console.error(`[hydrate-lfs] ${failures.length} file(s) could not be hydrated (LFS_STRICT=1)`);
    process.exit(1);
  }
  console.warn(
    `[hydrate-lfs] ${failures.length} file(s) could not be hydrated; they will ship as LFS pointers`
  );
}

main().catch((err) => {
  console.error("[hydrate-lfs]", err instanceof Error ? err.message : err);
  if (STRICT) process.exit(1);
});
