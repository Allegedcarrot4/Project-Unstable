// ─── Extension runtime storage (IndexedDB) ──────────────────────────────────
//
// Replaces the legacy fake patcher (localStorage / Supabase user_extensions).
// Extensions are stored as Unstable Extension Bundles (format 1, see
// lib/extension-core/src/types.ts): the full converted CRX/ZIP file map, the
// normalized manifest, the compiled DNR ruleset and the compatibility report.
//
// Every same-origin context (app, iframes via the shim, service workers) shares
// this single IndexedDB database, so storage, messaging and DNR rules are
// consistent across the proxy.
//
// Stores:
//   bundles   - id -> ExtensionBundle (full file map, can be large)
//   meta      - id -> ExtensionMeta (lightweight listing view)
//   storage   - "${extensionId}\0${area}\0${key}" -> { value } (chrome.storage)
//

import type {
  BundleFile,
  BundleSource,
  CompiledRuleSet,
  ExtensionBundle,
  ExtensionMeta,
  NormalizedContentScript,
  NormalizedManifest,
} from "@workspace/extension-core";
import { metaFromBundle } from "@workspace/extension-core";

const DB_NAME = "$unstable_extensions";
const DB_VERSION = 1;

type StoredBundle = Omit<ExtensionBundle, "files"> & { filesJson: string };

function bundleForStorage(bundle: ExtensionBundle): StoredBundle {
  const { files, ...rest } = bundle;
  return { ...rest, filesJson: JSON.stringify(files) };
}

function bundleFromStorage(stored: StoredBundle): ExtensionBundle {
  const { filesJson, ...rest } = stored;
  let files: Record<string, BundleFile> = {};
  try {
    files = JSON.parse(filesJson) as Record<string, BundleFile>;
  } catch {
    files = {};
  }
  return { ...rest, files } as ExtensionBundle;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onerror = () => reject(req.error);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("bundles")) {
        const bundles = db.createObjectStore("bundles", { keyPath: "id" });
        bundles.createIndex("enabled", "enabled", { unique: false });
        bundles.createIndex("source", "source", { unique: false });
      }
      if (!db.objectStoreNames.contains("meta")) {
        db.createObjectStore("meta", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("storage")) {
        db.createObjectStore("storage", { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
  });
  return dbPromise;
}

function tx(store: string, mode: IDBTransactionMode) {
  return openDb().then((db) => db.transaction(store, mode));
}

/** All installed extensions as lightweight meta records, newest first. */
export async function getExtensionMetas(): Promise<ExtensionMeta[]> {
  const db = await openDb();
  return new Promise<ExtensionMeta[]>((resolve, reject) => {
    const tx = db.transaction("meta", "readonly");
    const store = tx.objectStore("meta");
    const req = store.getAll();
    req.onsuccess = () => {
      const metas = (req.result as ExtensionMeta[]).sort(
        (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0),
      );
      resolve(metas);
    };
    req.onerror = () => reject(req.error);
  });
}

/** Backwards-compatible alias used by the app shell. */
export async function getExtensions(): Promise<ExtensionMeta[]> {
  return getExtensionMetas();
}

/** A single full bundle by id (loads files from the bundles store). */
export async function getExtension(id: string): Promise<ExtensionBundle | null> {
  const db = await openDb();
  return new Promise<ExtensionBundle | null>((resolve, reject) => {
    const tx = db.transaction("bundles", "readonly");
    const req = tx.objectStore("bundles").get(id);
    req.onsuccess = () => {
      const stored = req.result as StoredBundle | undefined;
      resolve(stored ? bundleFromStorage(stored) : null);
    };
    req.onerror = () => reject(req.error);
  });
}

/** Persist a full bundle and its derived meta record. */
export async function saveExtension(bundle: ExtensionBundle): Promise<void> {
  const db = await openDb();
  const meta = metaFromBundle(bundle);
  const stored = bundleForStorage(bundle);
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(["bundles", "meta"], "readwrite");
    tx.objectStore("bundles").put(stored);
    tx.objectStore("meta").put(meta);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function removeExtension(id: string): Promise<void> {
  const db = await openDb();
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(["bundles", "meta", "storage"], "readwrite");
    tx.objectStore("bundles").delete(id);
    tx.objectStore("meta").delete(id);
    // Drop this extension's persisted storage area.
    const range = IDBKeyRange.bound(`${id}\0`, `${id}\0\uFFFF`);
    tx.objectStore("storage").openCursor(range).onsuccess = (event) => {
      const cursor = (event.target as IDBRequest).result;
      if (cursor) {
        cursor.delete();
        cursor.continue();
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function toggleExtension(id: string, enabled: boolean): Promise<void> {
  const bundle = await getExtension(id);
  if (!bundle) return;
  await saveExtension({ ...bundle, enabled });
}

export async function setExtensionEnabled(id: string, enabled: boolean): Promise<void> {
  await toggleExtension(id, enabled);
}

// ─── chrome.storage emulation (IndexedDB) ───────────────────────────────────

export type StorageArea = "local" | "sync" | "session";

function storageKey(extensionId: string, area: StorageArea, key: string): string {
  return `${extensionId}\0${area}\0${key}`;
}

export async function getExtensionStorage(
  extensionId: string,
  area: StorageArea,
  keys?: string[] | null,
): Promise<Record<string, unknown>> {
  const db = await openDb();
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const tx = db.transaction("storage", "readonly");
    const store = tx.objectStore("storage");
    const out: Record<string, unknown> = {};
    if (keys && keys.length > 0) {
      let pending = keys.length;
      for (const key of keys) {
        const req = store.get(storageKey(extensionId, area, key));
        req.onsuccess = () => {
          const row = req.result as { value: unknown } | undefined;
          if (row) out[key] = row.value;
          if (--pending === 0) resolve(out);
        };
        req.onerror = () => {
          if (--pending === 0) resolve(out);
        };
      }
      return;
    }
    const range = IDBKeyRange.bound(
      `${extensionId}\0${area}\0`,
      `${extensionId}\0${area}\0\uFFFF`,
    );
    const req = store.openCursor(range);
    req.onsuccess = (event) => {
      const cursor = (event.target as IDBRequest).result;
      if (cursor) {
        const row = cursor.value as { value: unknown };
        const key = cursor.primaryKey as string;
        const prefix = `${extensionId}\0${area}\0`;
        out[key.slice(prefix.length)] = row.value;
        cursor.continue();
      } else {
        resolve(out);
      }
    };
    req.onerror = () => reject(req.error);
  });
}

export async function setExtensionStorage(
  extensionId: string,
  area: StorageArea,
  items: Record<string, unknown>,
): Promise<void> {
  const db = await openDb();
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction("storage", "readwrite");
    const store = tx.objectStore("storage");
    let pending = 0;
    for (const [key, value] of Object.entries(items)) {
      pending++;
      const req = store.put({ id: storageKey(extensionId, area, key), value });
      req.onsuccess = () => { if (--pending === 0) resolve(); };
      req.onerror = () => { if (--pending === 0) resolve(); };
    }
    if (pending === 0) resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function removeExtensionStorage(
  extensionId: string,
  area: StorageArea,
  keys: string[],
): Promise<void> {
  const db = await openDb();
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction("storage", "readwrite");
    const store = tx.objectStore("storage");
    let pending = keys.length;
    for (const key of keys) {
      const req = store.delete(storageKey(extensionId, area, key));
      req.onsuccess = () => { if (--pending === 0) resolve(); };
      req.onerror = () => { if (--pending === 0) resolve(); };
    }
    tx.onerror = () => reject(tx.error);
  });
}

// ─── BroadcastChannel name used to relay storage onChanged across windows ──
export const EXTENSION_STORAGE_CHANNEL = "__unstable_ext_storage";

// Re-export core types the app shell depends on.
export type { ExtensionBundle, ExtensionMeta, NormalizedManifest, NormalizedContentScript, CompiledRuleSet, BundleSource };
export { metaFromBundle } from "@workspace/extension-core";
