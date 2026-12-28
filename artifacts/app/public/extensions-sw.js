// ─── extensions-sw.js ───────────────────────────────────────────────────────
// Unstable extension background host (service worker).
//
// Executes extension background/service-worker scripts, hosts chrome.runtime
// message listeners, persists DNR dynamic rules, and runs alarms.
//
// Communication with content scripts (proxied iframes) goes through the
// BroadcastChannel "__unstable_ext_ctrl", which the proxy SWs (sw.js / s_sw.js)
// also listen on. A content script posts to its controlling proxy SW, which
// forwards here; replies flow back the same way.
//
// Register this worker from the app shell (App.tsx) and post
// { type: "reload-extensions" } on __unstable_ext_ctrl whenever an extension is
// installed, enabled or disabled so backgrounds are (re)loaded from IndexedDB.

importScripts("/extensions-dnr-matcher.js");
importScripts("/extensions-shim.js");

"use strict";

const shim = self.__unstableExtensionShim;
const dnr = self.__unstableDnr;

if (!shim) {
  throw new Error("extensions-sw.js requires extensions-shim.js");
}

const {
  makeChrome,
  registerBackground,
  getBackground,
  onBackgroundMessage,
  deliverToBackground,
  readStorage,
  writeStorage,
  removeStorage,
} = shim;

const DB_NAME = "$unstable_extensions";
const CTRL_CHANNEL = "__unstable_ext_ctrl";
const EXT_MSG = "ext-msg";
const EXT_MSG_REPLY = "ext-msg-reply";

let ctrlBC = null;
function ctrlChannel() {
  if (!ctrlBC) {
    try { ctrlBC = new BroadcastChannel(CTRL_CHANNEL); } catch { ctrlBC = { postMessage: () => { }, addEventListener: () => { } }; }
  }
  return ctrlBC;
}

function postCtrl(payload) {
  try { ctrlChannel().postMessage(payload); } catch { /* ignore */ }
}

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onerror = () => reject(req.error);
    req.onupgradeneeded = () => {
      const db = req.result;
      ["bundles", "meta", "storage"].forEach((name) => {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: "id" });
      });
    };
    req.onsuccess = () => resolve(req.result);
  });
}

function getAllBundles() {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction("bundles", "readonly");
    const req = tx.objectStore("bundles").getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  }));
}

function putBundle(stored) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction("bundles", "readwrite");
    tx.objectStore("bundles").put(stored);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  }));
}

// fileText: decode a BundleFile to text.
function fileText(file) {
  if (!file) return "";
  if (file.enc === "text") return file.data;
  try {
    // base64 decode
    const clean = String(file.data).replace(/[\r\n\t ]+/g, "");
    const bin = atob(clean);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch { return ""; }
}

// Compile + store the DNR ruleset for an extension (static rule resources).
async function compileExtensionDnr(bundle) {
  const manifest = bundle.manifest;
  const resources = (manifest.declarativeNetRequest && manifest.declarativeNetRequest.ruleResources) || [];
  // Gather rule JSON from enabled static rule resources.
  const rawRules = [];
  for (const res of resources) {
    if (!res.enabled) continue;
    const file = bundle.files[res.path];
    if (!file) continue;
    try {
      const json = JSON.parse(fileText(file));
      if (Array.isArray(json)) rawRules.push(...json);
      else if (json && json.rules && Array.isArray(json.rules)) rawRules.push(...json.rules);
    } catch { /* ignore malformed ruleset */ }
  }
  // Compile using the same compiler as the app (dynamic-rule subset). We import
  // the compiler logic by mirroring: build a CompiledRuleSet from raw rules.
  // To avoid duplicating the TS compiler, use a lightweight port here: we only
  // need block/allow urlFilter/domain rules for static sets. Reuse the matcher
  // builder by compiling each raw rule into CompiledDnrShape.
  const rules = compileRawRules(rawRules);
  const ruleset = dnr.buildRuleSet(rules, { total: rawRules.length, compiled: rules.length, skipped: rawRules.length - rules.length, skippedByAction: {}, skippedByCondition: {} });
  bundle.rules = ruleset;
  await putBundle(bundleForStorage(bundle));
  return ruleset;
}

// Very lightweight raw-rule -> CompiledDnrRule compiler for static rulesets.
// Supports action:block/allow, urlFilter (incl. ||host), domain exclusion,
// resourceTypes, requestDomains, methods. Skips redirect/modifyHeaders/etc.
function compileRawRules(rawRules) {
  const rules = [];
  let idCounter = 0;
  for (const raw of rawRules) {
    if (!raw || typeof raw !== "object") continue;
    const id = raw.id != null ? raw.id : (++idCounter);
    const action = raw.action || {};
    let type = null;
    if (action.type === "block") type = 0;
    else if (action.type === "allow") type = 1;
    if (type === null) continue;
    const priority = typeof raw.priority === "number" ? raw.priority : 1;
    const condition = raw.condition || {};
    const rule = { a: type, p: priority };
    const urlFilter = condition.urlFilter;
    if (typeof urlFilter === "string" && urlFilter) {
      if (urlFilter.startsWith("||")) {
        // wildcard host anchor: ||host/path → host + remainder
        const rest = urlFilter.slice(2);
        const slash = rest.indexOf("/");
        if (slash >= 0) {
          rule.h = rest.slice(0, slash);
          const remainder = rest.slice(slash);
          rule.t = 2;
          rule.m = remainder;
          rule.cs = 0;
        } else {
          rule.h = rest;
        }
      } else {
        // plain urlFilter: full-url substring (case-insensitive)
        rule.u = 1;
        rule.ur = urlFilter;
        rule.cs = 0;
      }
    }
    const domains = condition.requestDomains;
    if (domains && domains.length) rule.d = domains.map(String).map((d) => d.toLowerCase());
    const exclDomains = condition.excludedRequestDomains;
    if (exclDomains && exclDomains.length) rule.xd = exclDomains.map(String).map((d) => d.toLowerCase());
    const resourceTypes = condition.resourceTypes;
    if (resourceTypes && resourceTypes.length) rule.r = resourceTypes.map(String);
    const exclTypes = condition.excludedResourceTypes;
    if (exclTypes && exclTypes.length) rule.xr = exclTypes.map(String);
    const methods = condition.requestMethods;
    if (methods && methods.length) rule.meth = methods.map(String).map((m) => m.toLowerCase());
    rule.id = id;
    rules.push(rule);
  }
  // Sort: priority desc, allow wins ties.
  rules.sort((a, b) => {
    if (b.p !== a.p) return b.p - a.p;
    if (a.a !== b.a) return a.a === 1 ? -1 : 1;
    return 0;
  });
  return rules;
}

function bundleForStorage(bundle) {
  const filesJson = JSON.stringify(bundle.files);
  const { files, ...rest } = bundle;
  return { ...rest, filesJson };
}

// Register (or re-register) an extension's background scripts in this worker.
function registerExtension(extensionId, bundle) {
  const manifest = bundle.manifest;
  const api = registerBackground(extensionId, manifest);
  // Expose `chrome` global so background scripts can call chrome.* directly.
  const prevChrome = self.chrome;
  self.chrome = api;
  if (manifest.background) {
    const scripts = manifest.background.scripts || [];
    const isModule = Boolean(manifest.background.module);
    for (const scriptPath of scripts) {
      const file = bundle.files[scriptPath];
      if (!file) continue;
      const text = fileText(file);
      if (!text) continue;
      try {
        if (isModule) {
          // Modules cannot be eval'd directly; create a blob URL and importScripts.
          const blob = new Blob([text], { type: "application/javascript" });
          const url = URL.createObjectURL(blob);
          try { importScripts(url); } catch (e) { console.error("[extensions-sw] background module error", scriptPath, e); }
          URL.revokeObjectURL(url);
        } else {
          eval(text);
        }
      } catch (e) {
        console.error("[extensions-sw] background script error", scriptPath, e);
      }
    }
  }
  self.chrome = prevChrome;
  return api;
}

// Load every enabled extension from IndexedDB and register its background.
async function loadAllExtensions() {
  const bundles = await getAllBundles();
  for (const stored of bundles) {
    try {
      const bundle = bundleFromStorage(stored);
      if (bundle.enabled !== false) {
        registerExtension(bundle.id, bundle);
        // Ensure static DNR ruleset is compiled.
        if (bundle.manifest.declarativeNetRequest && bundle.manifest.declarativeNetRequest.ruleResources.length) {
          await compileExtensionDnr(bundle);
        }
      }
    } catch (e) {
      console.error("[extensions-sw] failed to load extension", stored && stored.id, e);
    }
  }
}

function bundleFromStorage(stored) {
  let files = {};
  try { files = JSON.parse(stored.filesJson || "{}"); } catch { files = {}; }
  const { filesJson, ...rest } = stored;
  return { ...rest, files };
}

// Deliver an incoming message to background onMessage listeners and send a
// reply back on the control channel for the proxy SW to relay to the client.
function handleExtMsg(data) {
  const extensionId = data.extensionId;
  const api = getBackground(extensionId);
  if (!api) {
    // No background loaded for this extension; still acknowledge so callers
    // don't hang. Content scripts can still use storage/tabs/etc.
    return;
  }
  const state = (self.__unstableExtensionShim && self.__unstableExtensionShim.runtimeState) ? self.__unstableExtensionShim.runtimeState.get(extensionId) : null;
  const listeners = state && state.messageListeners;
  if (!listeners || listeners.size === 0) return;
  const sender = { tabId: data.tabId, frameId: data.frameId, url: null, origin: data.origin };
  const sendReply = (reply) => {
    postCtrl({ type: EXT_MSG_REPLY, id: data.id, message: reply });
  };
  for (const l of [...listeners]) {
    try { l(data.message, sender, sendReply); } catch { /* one listener must not break others */ }
  }
}

// ── Service worker lifecycle ──────────────────────────────────────────────

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    await self.clients.claim();
    await loadAllExtensions();
  })());
});

// Forward extension runtime messages between content scripts and backgrounds.
// Messages arrive on the __unstable_ext_ctrl BroadcastChannel (proxy SWs forward
// content-script messages here; the app shell posts reload/dnr updates here).
ctrlChannel().onmessage = (event) => {
  const d = event.data || {};
  if (d.type === EXT_MSG && d.to === "background") {
    handleExtMsg(d);
    return;
  }
  if (d.type === "bg-register") {
    try {
      const bundle = d.bundle;
      if (bundle && bundle.id) registerExtension(bundle.id, bundle);
      postCtrl({ type: "bg-registered", extensionId: bundle.id });
    } catch (e) { console.error("[extensions-sw] bg-register error", e); }
    return;
  }
  if (d.type === "reload-extensions") {
    // Rebuild runtime from IndexedDB (called by the app shell after install/toggle).
    (async () => {
      try { shim.resetRuntime(); } catch { }
      await loadAllExtensions();
      postCtrl({ type: "extensions-reloaded" });
    })();
    return;
  }
  if (d.type === "dnr-update-dynamic-rules") {
    (async () => {
      const bundle = await getBundleFromId(d.extensionId);
      if (!bundle) return;
      const state = shim.runtimeState ? shim.runtimeState.get(d.extensionId) : null;
      if (state) {
        const add = d.add || [];
        const remove = d.remove || [];
        state.dynamicRules = (state.dynamicRules || []).filter((r) => !remove.includes(r.id));
        for (const r of add) state.dynamicRules.push(r);
      }
      postCtrl({ type: "dnr-updated", extensionId: d.extensionId });
    })();
    return;
  }
};

async function getBundleFromId(extensionId) {
  return openDb().then((db) => new Promise((resolve) => {
    const tx = db.transaction("bundles", "readonly");
    const req = tx.objectStore("bundles").get(extensionId);
    req.onsuccess = () => resolve(req.result ? bundleFromStorage(req.result) : null);
    req.onerror = () => resolve(null);
  }));
}

// Expose a hook for tests / the app to trigger a reload.
self.__unstableExtensionSW = { loadAllExtensions, registerExtension, shim, dnr };
