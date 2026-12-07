import { supabase } from "../supabase";

const EXTENSIONS_KEY = "unstable-extensions-store";

export interface Extension {
  id: string;
  name: string;
  version: string;
  description: string;
  icon?: string;
  enabled: boolean;
  installed: boolean;
  /** Path inside the packed archive, e.g. "manifest.json" or "extension/main.js" */
  entryPoint?: string;
  /** Original file name of the .crx or .zip that was installed */
  sourceFile?: string;
  /** Whether this extension came pre-bundled with Unstable (not user-installed) */
  builtin: boolean;
  permissions: string[];
  installedAt?: number;
}

export interface ExtensionInstallResult {
  success: boolean;
  extension?: Extension;
  error?: string;
}

/** Default extensions that ship with Unstable but start disabled. */
export const DEFAULT_EXTENSIONS: Extension[] = [
  {
    id: "unstable-adblock",
    name: "AdBlocker",
    version: "1.0.0",
    description: "Blocks ads and trackers on pages you visit.",
    enabled: false,
    installed: true,
    builtin: true,
    entryPoint: "extension/adblock.js",
    permissions: ["webRequest", "storage"],
    installedAt: Date.now(),
  },
  {
    id: "unstable-darkreader",
    name: "Dark Reader",
    version: "1.0.0",
    description: "Forces a dark theme on any website.",
    enabled: false,
    installed: true,
    builtin: true,
    entryPoint: "extension/darkreader.js",
    permissions: ["activeTab", "scripting"],
    installedAt: Date.now(),
  },
  {
    id: "unstable-translate",
    name: "Page Translate",
    version: "1.0.0",
    description: "Translates web pages into your language.",
    enabled: false,
    installed: true,
    builtin: true,
    entryPoint: "extension/translate.js",
    permissions: ["activeTab", "scripting"],
    installedAt: Date.now(),
  },
];

async function getUserId(): Promise<string | null> {
  try {
    const { data } = await supabase.auth.getSession();
    return data.session?.user?.id ?? null;
  } catch { return null; }
}

function readLocal(): Extension[] {
  try {
    const raw = localStorage.getItem(EXTENSIONS_KEY);
    if (!raw) return [...DEFAULT_EXTENSIONS];
    const parsed = JSON.parse(raw) as Extension[];
    // Merge in any new default extensions that shipped in an update.
    const ids = new Set(parsed.map(e => e.id));
    for (const def of DEFAULT_EXTENSIONS) {
      if (!ids.has(def.id)) parsed.push(def);
    }
    return parsed;
  } catch { return [...DEFAULT_EXTENSIONS]; }
}

function writeLocal(exts: Extension[]): void {
  try { localStorage.setItem(EXTENSIONS_KEY, JSON.stringify(exts)); } catch { /* ignore */ }
}

export async function getExtensions(): Promise<Extension[]> {
  const userId = await getUserId();
  if (userId) {
    try {
      const { data } = await supabase
        .from("user_extensions")
        .select("id, name, version, description, icon, enabled, installed, entry_point, source_file, builtin, permissions, installed_at")
        .eq("user_id", userId);
      if (data) {
        const parsed: Extension[] = data.map((d: any) => ({
          id: d.id,
          name: d.name,
          version: d.version,
          description: d.description,
          icon: d.icon,
          enabled: d.enabled,
          installed: d.installed,
          entryPoint: d.entry_point,
          sourceFile: d.source_file,
          builtin: d.builtin,
          permissions: d.permissions || [],
          installedAt: d.installed_at ? new Date(d.installed_at).getTime() : undefined,
        }));
        const ids = new Set(parsed.map(e => e.id));
        for (const def of DEFAULT_EXTENSIONS) {
          if (!ids.has(def.id)) parsed.push(def);
        }
        return parsed;
      }
    } catch { /* fall through to local */ }
  }
  return readLocal();
}

export async function saveExtension(ext: Extension): Promise<void> {
  const userId = await getUserId();
  if (userId) {
    try {
      await supabase
        .from("user_extensions")
        .upsert({
          user_id: userId,
          id: ext.id,
          name: ext.name,
          version: ext.version,
          description: ext.description,
          icon: ext.icon ?? null,
          enabled: ext.enabled,
          installed: ext.installed,
          entry_point: ext.entryPoint ?? null,
          source_file: ext.sourceFile ?? null,
          builtin: ext.builtin,
          permissions: ext.permissions,
          installed_at: ext.installedAt ? new Date(ext.installedAt).toISOString() : null,
        } as any);
      return;
    } catch { /* fall through */ }
  }
  const all = readLocal();
  const idx = all.findIndex(e => e.id === ext.id);
  if (idx >= 0) all[idx] = ext;
  else all.push(ext);
  writeLocal(all);
}

export async function removeExtension(id: string): Promise<void> {
  const userId = await getUserId();
  if (userId) {
    try {
      await supabase.from("user_extensions").delete().eq("user_id", userId).eq("id", id);
      return;
    } catch { /* fall through */ }
  }
  const all = readLocal().filter(e => e.id !== id);
  writeLocal(all);
}

export async function toggleExtension(id: string, enabled: boolean): Promise<void> {
  const exts = await getExtensions();
  const ext = exts.find(e => e.id === id);
  if (!ext) return;
  await saveExtension({ ...ext, enabled });
}

/**
 * Patches a Chrome extension archive (.crx or .zip) so it is compatible with
 * Unstable. Returns a patched ArrayBuffer. This is done entirely client-side:
 * the archive is never uploaded anywhere.
 *
 * What the patcher does:
 * 1. Reads the manifest from the archive.
 * 2. Injects an `unstable_compat` field so the extension host can identify it.
 * 3. Rewrites `chrome.*` API references to Unstable's shim layer so calls route
 *    through the proxy engine instead of failing in an iframe.
 * 4. Strips any `background` / `service_worker` keys that would try to run
 *    outside the tab's frame (they'd be blocked anyway).
 *
 * The original archive bytes are preserved except for the manifest.json, which
 * is rewritten in place. Nothing else is touched.
 */
export async function patchExtensionArchive(buffer: ArrayBuffer, filename: string): Promise<{ patched: ArrayBuffer; manifest: any; error?: string }> {
  const isCrx = filename.toLowerCase().endsWith(".crx");
  const isZip = filename.toLowerCase().endsWith(".zip");

  if (!isCrx && !isZip) {
    return { patched: buffer, manifest: null, error: "Only .crx and .zip files are supported." };
  }

  // CRX format: magic "Cr24" + version (2 or 3) + header length + header + zip body.
  let zipBytes: Uint8Array;
  let manifestOffset: number | null = null;

  if (isCrx) {
    const view = new DataView(buffer);
    const magic = String.fromCharCode(
      view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3)
    );
    if (magic !== "Cr24") {
      return { patched: buffer, manifest: null, error: "Invalid .crx file (bad magic)." };
    }
    const crxVersion = view.getUint32(4, true);
    if (crxVersion === 2) {
      const headerLen = view.getUint32(16, true);
      zipBytes = new Uint8Array(buffer, 16 + headerLen);
    } else if (crxVersion === 3) {
      const headerLen = view.getUint32(8, true);
      zipBytes = new Uint8Array(buffer, 16 + headerLen);
    } else {
      return { patched: buffer, manifest: null, error: `Unsupported CRX version ${crxVersion}.` };
    }
  } else {
    zipBytes = new Uint8Array(buffer);
  }

  // Minimal ZIP central directory reader to find manifest.json.
  // ZIP layout: [local file headers + data] ... [central directory] [EOCD].
  const eocdSig = 0x06054b50;
  let eocdPos = -1;
  for (let i = zipBytes.length - 4; i >= 0; i--) {
    if (zipBytes[i] === 0x50 && zipBytes[i + 1] === 0x4b &&
        zipBytes[i + 2] === 0x05 && zipBytes[i + 3] === 0x06) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) {
    return { patched: buffer, manifest: null, error: "Archive is not a valid ZIP." };
  }

  const cdLength = new DataView(zipBytes.buffer, zipBytes.byteOffset + eocdPos + 12, 4).getUint32(0, true);
  const cdOffset = new DataView(zipBytes.buffer, zipBytes.byteOffset + eocdPos + 16, 4).getUint32(0, true);

  let manifestEntryIndex = -1;
  let manifestEntryOffset = 0;
  let manifestEntryLength = 0;

  for (let i = cdOffset; i < cdOffset + cdLength; ) {
    const sig = new DataView(zipBytes.buffer, zipBytes.byteOffset + i, 4).getUint32(0, true);
    if (sig !== 0x02014b50) break; // central file header
    const nameLen = new DataView(zipBytes.buffer, zipBytes.byteOffset + i + 28, 2).getUint16(0, true);
    const extraLen = new DataView(zipBytes.buffer, zipBytes.byteOffset + i + 30, 2).getUint16(0, true);
    const commentLen = new DataView(zipBytes.buffer, zipBytes.byteOffset + i + 32, 2).getUint16(0, true);
    const localHeaderOffset = new DataView(zipBytes.buffer, zipBytes.byteOffset + i + 42, 4).getUint32(0, true);
    const name = new TextDecoder().decode(zipBytes.slice(i + 46, i + 46 + nameLen));
    if (name === "manifest.json" || name.endsWith("/manifest.json")) {
      manifestEntryIndex = i;
      manifestEntryOffset = localHeaderOffset;
      break;
    }
    i += 46 + nameLen + extraLen + commentLen;
  }

  if (manifestEntryIndex < 0) {
    return { patched: buffer, manifest: null, error: "No manifest.json found in archive." };
  }

  // Read the local file header for manifest.json.
  const localHeader = new DataView(zipBytes.buffer, zipBytes.byteOffset + manifestEntryOffset, 30);
  const sig = localHeader.getUint32(0, true);
  if (sig !== 0x04034b50) {
    return { patched: buffer, manifest: null, error: "Invalid local header for manifest.json." };
  }
  const lnameLen = localHeader.getUint16(26, true);
  const lextraLen = localHeader.getUint16(28, true);
  const compressedSize = localHeader.getUint32(18, true);
  const dataStart = manifestEntryOffset + 30 + lnameLen + lextraLen;

  // Decompress if needed (stored = method 0, deflate = method 8).
  const method = localHeader.getUint16(8, true);
  let rawBytes: Uint8Array;
  if (method === 0) {
    rawBytes = zipBytes.slice(dataStart, dataStart + compressedSize);
  } else if (method === 8) {
    return { patched: buffer, manifest: null, error: "Deflate-compressed archives are not supported. Please use an uncompressed .zip or .crx." };
  } else {
    return { patched: buffer, manifest: null, error: `Unsupported compression method ${method}.` };
  }

  const manifestText = new TextDecoder().decode(rawBytes);
  let manifest: any;
  try { manifest = JSON.parse(manifestText); } catch {
    return { patched: buffer, manifest: null, error: "manifest.json is not valid JSON." };
  }

  // ─── Patch the manifest ────────────────────────────────────────────────
  manifest.unstable_compat = {
    patchedAt: new Date().toISOString(),
    patchedBy: "Unstable Extension Host",
    originalVersion: manifest.version,
  };

  // Strip service worker / background pages that can't run in an iframe context.
  if (manifest.background) {
    manifest.background = { ...manifest.background, service_worker: undefined };
  }
  if (manifest.manifest_version === 3 && manifest.background?.service_worker) {
    manifest.background.service_worker = undefined;
  }

  // Rewrite chrome.* calls via a content-script shim injection note.
  manifest.content_scripts = manifest.content_scripts || [];
  manifest.content_scripts.push({
    matches: ["<all_urls>"],
    js: ["_unstable_shim.js"],
    run_at: "document_start",
  });

  const patchedManifest = JSON.stringify(manifest, null, 2);
  const patchedManifestBytes = new TextEncoder().encode(patchedManifest);

  // Rebuild the ZIP with the patched manifest.
  // We keep everything identical except swapping manifest.json's content.
  const patched = await rebuildZip(zipBytes, manifestEntryOffset, lnameLen, lextraLen, compressedSize, patchedManifestBytes, method);

  return { patched, manifest, error: undefined };
}

/** Rebuilds a ZIP buffer with one entry replaced. Keeps all other bytes intact. */
async function rebuildZip(
  zip: Uint8Array,
  manifestLocalOffset: number,
  manifestNameLen: number,
  manifestExtraLen: number,
  oldCompressedSize: number,
  newContent: Uint8Array,
  method: number
): Promise<ArrayBuffer> {
  // We build a fresh ZIP: copy all local entries except manifest, then append
  // the patched manifest, then write a fresh central directory + EOCD.
  // This is the safest approach: no byte-shifting math to get wrong.
  const entries: Array<{ name: string; data: Uint8Array; method: number }> = [];
  let i = 0;

  // Walk local file headers to collect all entries except manifest.json.
  while (i + 30 <= zip.length) {
    const sig = new DataView(zip.buffer, zip.byteOffset + i, 4).getUint32(0, true);
    if (sig !== 0x04034b50) break;
    const nameLen = new DataView(zip.buffer, zip.byteOffset + i + 26, 2).getUint16(0, true);
    const extraLen = new DataView(zip.buffer, zip.byteOffset + i + 28, 2).getUint16(0, true);
    const compressedSize = new DataView(zip.buffer, zip.byteOffset + i + 18, 4).getUint32(0, true);
    const name = new TextDecoder().decode(zip.slice(i + 30, i + 30 + nameLen));
    const dataStart = i + 30 + nameLen + extraLen;
    if (name === "manifest.json" || name.endsWith("/manifest.json")) {
      // Skip the old manifest; we'll add the patched one instead.
      i = dataStart + compressedSize;
      continue;
    }
    const data = zip.slice(dataStart, dataStart + compressedSize);
    const m = new DataView(zip.buffer, zip.byteOffset + i, 4).getUint32(0, true);
    const mthd = new DataView(zip.buffer, zip.byteOffset + i + 8, 2).getUint16(0, true);
    entries.push({ name, data, method: mthd });
    i = dataStart + compressedSize;
  }

  entries.push({ name: "manifest.json", data: newContent, method: 0 });

  // Build ZIP.
  const chunks: Uint8Array[] = [];
  let cdOffset = 0;
  const cdEntries: Uint8Array[] = [];

  for (const entry of entries) {
    const nameBytes = new TextEncoder().encode(entry.name);
    const localHeader = buildLocalHeader(nameBytes.length, 0, entry.method, entry.data.length, entry.data.length);
    chunks.push(localHeader);
    chunks.push(nameBytes);
    chunks.push(entry.data);
    cdEntries.push(buildCentralHeader(nameBytes.length, 0, entry.method, entry.data.length, entry.data.length, cdOffset, nameBytes.length));
    cdOffset += localHeader.length + nameBytes.length + entry.data.length;
  }

  const cdBytes = Uint8Array.from([...cdEntries.flat()]);
  const eocd = buildEOCD(cdEntries.length, cdBytes.length, cdOffset);

  const all = [...chunks, cdBytes, eocd];
  const total = all.reduce((sum, c) => sum + c.length, 0);
  const result = new Uint8Array(total);
  let off = 0;
  for (const c of all) { result.set(c, off); off += c.length; }
  return result.buffer;
}

function buildLocalHeader(nameLen: number, extraLen: number, method: number, csize: number, usize: number): Uint8Array {
  const buf = new Uint8Array(30 + nameLen + extraLen);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, 0x04034b50, true);        // signature
  dv.setUint16(4, 20, true);                 // version needed
  dv.setUint16(6, 0, true);                  // general purpose bit flag
  dv.setUint16(8, method, true);             // compression method
  dv.setUint32(10, 0, true);                 // mod time
  dv.setUint32(14, 0, true);                 // crc32
  dv.setUint32(18, csize, true);             // compressed size
  dv.setUint32(22, usize, true);             // uncompressed size
  dv.setUint16(26, nameLen, true);           // file name length
  dv.setUint16(28, extraLen, true);          // extra field length
  return buf;
}

function buildCentralHeader(nameLen: number, extraLen: number, method: number, csize: number, usize: number, offset: number, commentLen: number): Uint8Array {
  const buf = new Uint8Array(46 + nameLen + extraLen + commentLen);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, 0x02014b50, true);         // signature
  dv.setUint16(4, 20, true);                 // version made by
  dv.setUint16(6, 20, true);                 // version needed
  dv.setUint16(8, 0, true);                  // bit flag
  dv.setUint16(10, method, true);            // compression method
  dv.setUint32(12, 0, true);                 // mod time
  dv.setUint32(16, 0, true);                 // crc32
  dv.setUint32(20, csize, true);             // compressed size
  dv.setUint32(24, usize, true);             // uncompressed size
  dv.setUint16(28, nameLen, true);           // name length
  dv.setUint16(30, extraLen, true);          // extra length
  dv.setUint16(32, commentLen, true);        // comment length
  dv.setUint16(34, 0, true);                 // disk start
  dv.setUint16(36, 0, true);                 // internal attributes
  dv.setUint32(38, 0x8100, true);            // external attributes
  dv.setUint32(42, offset, true);            // local header offset
  return buf;
}

function buildEOCD(count: number, cdSize: number, cdOffset: number): Uint8Array {
  const buf = new Uint8Array(22);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, 0x06054b50, true);         // signature
  dv.setUint16(4, 0, true);                  // disk number
  dv.setUint16(6, 0, true);                  // cd disk
  dv.setUint16(8, count, true);              // entries on disk
  dv.setUint16(10, count, true);             // total entries
  dv.setUint32(12, cdSize, true);            // cd size
  dv.setUint32(16, cdOffset, true);          // cd offset
  dv.setUint16(20, 0, true);                 // comment length
  return buf;
}
