// ─── extensions-shim.js ─────────────────────────────────────────────────────
// Unstable chrome.* API emulation.
//
// Runs in two contexts:
//   * proxied iframes (content-script host): each content script gets a
//     `chrome` object scoped to its own extension id via `wrapContentScript`.
//   * extensions-sw.js background host: a single background `chrome` per
//     extension, registered through `registerBackground`.
//
// Content-script ↔ background messaging goes:
//   content script → shim → navigator.serviceWorker.controller.postMessage
//   (the proxy SW, sw.js/s_sw.js) → extensions-sw.js → back the same way.
//
// All persistence (bundles, meta, chrome.storage) lives in the shared
// IndexedDB database "$unstable_extensions" (see lib/extensions.ts).

(function () {
  "use strict";

  const GLOBAL = (typeof globalThis !== "undefined")
    ? globalThis
    : (typeof self !== "undefined" ? self : window);
  const IS_WINDOW = typeof window !== "undefined" && !!window.document;
  const IS_WORKER = typeof self !== "undefined" && typeof importScripts !== "undefined" && !IS_WINDOW;
  const scope = IS_WINDOW ? window : self;

  const DB_NAME = "$unstable_extensions";
  const STORAGE_CHANNEL = "__unstable_ext_storage";
  const EXT_MSG = "ext-msg";
  const EXT_MSG_REPLY = "ext-msg-reply";

  // ─── Minimal IndexedDB helpers (mirror lib/extensions.ts) ─────────────────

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

  function getBundle(extensionId) {
    return openDb().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction("bundles", "readonly");
      const req = tx.objectStore("bundles").get(extensionId);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }));
  }

  function getMeta(extensionId) {
    return openDb().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction("meta", "readonly");
      const req = tx.objectStore("meta").get(extensionId);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }));
  }

  function storageKey(extensionId, area, key) {
    return `${extensionId}\0${area}\0${key}`;
  }

  function storageRange(extensionId, area) {
    return IDBKeyRange.bound(
      `${extensionId}\0${area}\0`,
      `${extensionId}\0${area}\0\uFFFF`,
    );
  }

  function readStorage(extensionId, area, keys) {
    return openDb().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction("storage", "readonly");
      const store = tx.objectStore("storage");
      const out = {};
      if (keys && keys.length) {
        let pending = keys.length;
        const done = () => { if (--pending === 0) resolve(out); };
        keys.forEach((key) => {
          const req = store.get(storageKey(extensionId, area, key));
          req.onsuccess = () => { const row = req.result; if (row) out[key] = row.value; done(); };
          req.onerror = done;
        });
        return;
      }
      const req = store.openCursor(storageRange(extensionId, area));
      req.onsuccess = (event) => {
        const cursor = event.target.result;
        if (cursor) {
          const row = cursor.value;
          const prefix = `${extensionId}\0${area}\0`;
          const pk = cursor.primaryKey;
          out[pk.slice(prefix.length)] = row && row.value;
          cursor.continue();
        } else {
          resolve(out);
        }
      };
      req.onerror = () => reject(req.error);
    }));
  }

  function writeStorage(extensionId, area, items) {
    return openDb().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction("storage", "readwrite");
      const store = tx.objectStore("storage");
      let pending = Object.keys(items).length;
      if (pending === 0) { resolve(); return; }
      const done = () => { if (--pending === 0) resolve(); };
      tx.onerror = () => reject(tx.error);
      for (const [key, value] of Object.entries(items)) {
        const req = store.put({ id: storageKey(extensionId, area, key), value });
        req.onsuccess = done;
        req.onerror = done;
      }
    }));
  }

  function removeStorage(extensionId, area, keys) {
    return openDb().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction("storage", "readwrite");
      const store = tx.objectStore("storage");
      let pending = keys.length;
      if (pending === 0) { resolve(); return; }
      const done = () => { if (--pending === 0) resolve(); };
      tx.onerror = () => reject(tx.error);
      keys.forEach((key) => {
        const req = store.delete(storageKey(extensionId, area, key));
        req.onsuccess = done;
        req.onerror = done;
      });
    }));
  }

  // ─── BroadcastChannel relay for storage.onChanged across windows ──────────

  let storageBC = null;
  function storageBroadcast(extensionId, area, changes) {
    try {
      if (!storageBC) storageBC = new BroadcastChannel(STORAGE_CHANNEL);
      storageBC.postMessage({ type: "ext-storage-changed", extensionId, area, changes });
    } catch { /* BroadcastChannel unavailable */ }
  }

  // ─── Service-worker messaging (content ↔ background) ──────────────────────

  // In a window context, talks to the controlling proxy SW (sw.js/s_sw.js),
  // which forwards to extensions-sw.js. In the worker context, talks directly
  // to other window clients / the proxy SW.
  let swController = null;
  function getSwController() {
    if (!IS_WINDOW || !navigator.serviceWorker) return null;
    if (swController) return swController;
    const controller = navigator.serviceWorker.controller;
    if (!controller) return null;
    swController = controller;
    return controller;
  }

  // Pending outgoing messages (window context) keyed by a random id, resolved
  // when the proxy SW / background posts back an ext-msg-reply.
  const pendingMessages = new Map();
  let nextMsgId = 0;

  function postExtMessage(extensionId, message, tabId, frameId) {
    return new Promise((resolve, reject) => {
      const id = (++nextMsgId).toString(36) + "-" + Date.now();
      const payload = {
        type: EXT_MSG,
        to: "background",
        id,
        extensionId,
        message,
        tabId: tabId || null,
        frameId: frameId || null,
        origin: IS_WINDOW ? location.origin : null,
      };
      const controller = getSwController();
      if (!controller) {
        reject(new Error("No service worker controller (extension runtime unavailable)."));
        return;
      }
      pendingMessages.set(id, { resolve, reject });
      setTimeout(() => {
        if (pendingMessages.has(id)) {
          pendingMessages.delete(id);
          reject(new Error("Extension message timed out."));
        }
      }, 10000);
      try { controller.postMessage(payload); } catch (err) { pendingMessages.delete(id); reject(err); }
    });
  }

  function handleExtMessageReply(data) {
    const entry = pendingMessages && pendingMessages.get(data.id);
    if (!entry) return;
    pendingMessages.delete(data.id);
    if (data.error) entry.reject(new Error(data.error));
    else entry.resolve(data.message);
  }

  // Incoming ext-msg from a content script (received by the proxy SW, forwarded
  // here from extensions-sw.js, or handled directly). Handled by the background
  // host via registerBackgroundMessageHandler.
  const backgroundMessageHandlers = new Map(); // extensionId -> Set<handler>

  function handleIncomingExtMessage(data) {
    const extensionId = data.extensionId;
    const handlers = backgroundMessageHandlers.get(extensionId);
    if (!handlers || handlers.size === 0) return;
    const sender = { tabId: data.tabId, frameId: data.frameId, url: null, origin: data.origin };
    const handlersCopy = [...handlers];
    const sendReply = (reply) => {
      // Reply path depends on context: worker posts to the proxy SW which
      // relays to the originating client; window posts to controller directly.
      const replyPayload = { type: EXT_MSG_REPLY, id: data.id, message: reply };
      try {
        if (IS_WORKER) {
          const controller = scope.navigator && scope.navigator.serviceWorker && scope.navigator.serviceWorker.controller;
          if (controller) controller.postMessage(replyPayload);
          else scope.postMessage(replyPayload);
        } else {
          const c = getSwController();
          if (c) c.postMessage(replyPayload);
        }
      } catch { /* ignore */ }
    };
    for (const handler of handlersCopy) {
      try { handler(data.message, sender, sendReply); } catch { /* one handler must not break others */ }
    }
  }

  // ─── chrome API factory ──────────────────────────────────────────────────

  // Per-extension runtime state kept in memory (window and worker contexts are
  // separate; persistence goes through IndexedDB + service worker messages).
  const runtimeState = new Map(); // extensionId -> { id, manifest, tabs, storageListeners, ... }

  function ensureRuntime(extensionId, manifest) {
    let state = runtimeState.get(extensionId);
    if (!state) {
      state = {
        id: extensionId,
        manifest: manifest || {},
        badges: new Map(), // tabId -> { text, color }
        titles: new Map(), // tabId -> title
        icons: new Map(),  // tabId -> imageData
        storageListeners: new Map(), // area -> Set<listener>
        messageListeners: new Set(),
        alarms: new Map(), // name -> { when, delay, period }
        alarmTimers: new Map(),
        contextMenus: new Map(), // id -> item
        notifications: new Map(), // id -> notification
        dynamicRules: [], // DNR dynamic rules
      };
      runtimeState.set(extensionId, state);
    }
    if (manifest) state.manifest = manifest;
    return state;
  }

  function makeChrome(extensionId, options = {}) {
    const { context = "content", tabId = null, frameId = null } = options;
    const manifestPromise = getMeta(extensionId).then((meta) => {
      const state = ensureRuntime(extensionId, meta && meta.manifest ? {} : null);
      if (meta && meta.manifest) state.manifest = meta.manifest;
      return state.manifest;
    });

    const manifestSync = () => {
      const state = runtimeState.get(extensionId);
      return (state && state.manifest) || {};
    };

    // ── runtime ──
    const runtime = {
      id: extensionId,
      getManifest: () => manifestSync(),
      getURL: (path) => {
        if (!path) return "";
        try {
          if (IS_WINDOW) return new URL(path, location.origin).href;
          return path;
        } catch { return path; }
      },
      sendMessage: (message, cb) => {
        postExtMessage(extensionId, message, tabId, frameId)
          .then((reply) => { if (cb) cb(reply); })
          .catch((err) => { if (cb) cb(undefined, { error: err.message }); else console.error(err); });
        return true;
      },
      onMessage: {
        addListener: (listener) => {
          runtimeState.get(extensionId).messageListeners.add(listener);
          return () => { runtimeState.get(extensionId).messageListeners.delete(listener); };
        },
        hasListener: (listener) => runtimeState.get(extensionId).messageListeners.has(listener),
        removeListener: (listener) => runtimeState.get(extensionId).messageListeners.delete(listener),
      },
      onConnect: {
        addListener: () => { /* no-op v1 */ },
        hasListener: () => false,
        removeListener: () => { /* no-op v1 */ },
      },
      connect: () => ({ postMessage: () => { }, onMessage: { addListener: () => { } }, disconnect: () => { } }),
      getBackgroundPage: () => null,
      reload: () => { /* no-op; extensions restart when the app reloads */ },
      setUninstallURL: () => { /* accepted no-op */ },
      getPackageDirectoryEntry: () => { throw new Error("Not available in a web proxy."); },
      lastError: null,
    };

    // ── storage ──
    const makeStorageArea = (area) => ({
      get: (keys, cb) => {
        readStorage(extensionId, area, Array.isArray(keys) ? keys : (keys ? [keys] : null))
          .then((items) => { if (cb) cb(items); })
          .catch((err) => { if (cb) cb(undefined, err); else console.error(err); });
      },
      set: (items, cb) => {
        writeStorage(extensionId, area, items)
          .then(() => {
            const changes = {};
            for (const [key, value] of Object.entries(items)) changes[key] = { newValue: value, oldValue: undefined };
            storageBroadcast(extensionId, area, changes);
            const state = runtimeState.get(extensionId);
            const listeners = state && state.storageListeners.get(area);
            if (listeners) for (const l of [...listeners]) try { l(changes, area); } catch { }
            if (cb) cb();
          })
          .catch((err) => { if (cb) cb(undefined, err); else console.error(err); });
      },
      remove: (keys, cb) => {
        const keyList = Array.isArray(keys) ? keys : [keys];
        removeStorage(extensionId, area, keyList)
          .then(() => {
            const changes = {};
            for (const key of keyList) changes[key] = { newValue: null, oldValue: undefined };
            storageBroadcast(extensionId, area, changes);
            const state = runtimeState.get(extensionId);
            const listeners = state && state.storageListeners.get(area);
            if (listeners) for (const l of [...listeners]) try { l(changes, area); } catch { }
            if (cb) cb();
          })
          .catch((err) => { if (cb) cb(undefined, err); else console.error(err); });
      },
      clear: (cb) => {
        readStorage(extensionId, area, null).then((all) => {
          removeStorage(extensionId, area, Object.keys(all))
            .then(() => {
              const changes = {};
              for (const key of Object.keys(all)) changes[key] = { newValue: null, oldValue: all[key] };
              storageBroadcast(extensionId, area, changes);
              const state = runtimeState.get(extensionId);
              const listeners = state && state.storageListeners.get(area);
              if (listeners) for (const l of [...listeners]) try { l(changes, area); } catch { }
              if (cb) cb();
            })
            .catch((err) => { if (cb) cb(undefined, err); else console.error(err); });
        }).catch((err) => { if (cb) cb(undefined, err); else console.error(err); });
      },
    });

    const storage = {
      local: makeStorageArea("local"),
      sync: makeStorageArea("sync"),
      session: makeStorageArea("session"),
      onChanged: {
        addListener: (listener) => {
          const state = runtimeState.get(extensionId);
          let byArea = state.storageListeners.get("local");
          if (!byArea) { byArea = new Set(); state.storageListeners.set("local", byArea); }
          byArea.add(listener);
          // also listen cross-window
          return () => { byArea.delete(listener); };
        },
        hasListener: (listener) => false,
        removeListener: () => { },
      },
      getBytesInUse: () => 0,
    };

    // ── tabs (v1: emulated around the current proxied tab) ──
    const tabs = {
      query: (info, cb) => {
        // Return a synthetic single tab representing the proxied page this
        // content script runs in. Real multi-tab orchestration lives in the
        // app shell (App.tsx) and is surfaced via chrome.tabs on the host.
        const result = tabId != null ? [{ id: tabId, windowId: 1, active: true, url: IS_WINDOW ? location.href : "", title: IS_WINDOW ? document.title : "" }] : [];
        if (cb) cb(result);
        return result;
      },
      getCurrent: (cb) => {
        const t = tabId != null ? { id: tabId, windowId: 1, active: true, url: IS_WINDOW ? location.href : "", title: IS_WINDOW ? document.title : "" } : null;
        if (cb) cb(t);
        return t;
      },
      sendMessage: (tabId, message, cb) => {
        postExtMessage(extensionId, message, tabId, frameId)
          .then((reply) => { if (cb) cb(reply); })
          .catch((err) => { if (cb) cb(undefined, { error: err.message }); });
        return true;
      },
      executeScript: (details, cb) => { if (cb) cb(undefined, { error: "Use scripting.executeScript." }); return null; },
      insertCSS: () => { /* no-op v1 */ },
      removeCSS: () => { /* no-op v1 */ },
      onCreated: { addListener: () => { }, hasListener: () => false, removeListener: () => { } },
      onUpdated: { addListener: () => { }, hasListener: () => false, removeListener: () => { } },
      onRemoved: { addListener: () => { }, hasListener: () => false, removeListener: () => { } },
      onActivated: { addListener: () => { }, hasListener: () => false, removeListener: () => { } },
      TAB_ID_NONE: -1,
      TAB_STATUS_LOADING: "loading",
      TAB_STATUS_COMPLETE: "complete",
    };

    // ── scripting ──
    const scripting = {
      executeScript: (details, cb) => {
        if (!IS_WINDOW) { if (cb) cb(undefined); return; }
        try {
          if (details.code) {
            const s = document.createElement("script");
            s.textContent = details.code;
            (document.head || document.documentElement).appendChild(s);
            s.remove();
          }
          if (cb) cb([]);
        } catch (err) { if (cb) cb(undefined, { error: err.message }); }
      },
      insertCSS: (details, cb) => {
        if (!IS_WINDOW) { if (cb) cb(undefined); return; }
        try {
          const css = details.css || "";
          const s = document.createElement("style");
          s.textContent = css;
          (document.head || document.documentElement).appendChild(s);
          if (cb) cb([]);
        } catch (err) { if (cb) cb(undefined, { error: err.message }); }
      },
      removeCSS: () => { /* no-op v1 */ },
      registerContentScripts: (scripts, cb) => { if (cb) cb([]); return []; },
      updateContentScripts: (scripts, cb) => { if (cb) cb([]); return []; },
      unregisterContentScripts: (ids, cb) => { if (cb) cb(); return true; },
      getRegisteredContentScripts: (cb) => { if (cb) cb([]); },
      ExecutionWorld: { MAIN: "MAIN", ISOLATED: "ISOLATED" },
    };

    // ── i18n ──
    const i18n = {
      getMessage: (key, options) => {
        const manifest = manifestSync();
        const messages = manifest.messages || {};
        const entry = messages[key] || (messages[key.toLowerCase()] ? messages[Object.keys(messages).find((k) => k.toLowerCase() === key.toLowerCase())] : undefined);
        if (!entry) return "";
        let text = entry.message || "";
        if (entry.placeholders && options) {
          for (const [name, ph] of Object.entries(entry.placeholders)) {
            const re = new RegExp("\\$" + String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\$", "gi");
            text = text.replace(re, (options[name] && options[name].content) ? options[name].content : "");
          }
        }
        return text;
      },
      getAcceptLanguages: () => (IS_WINDOW && navigator.languages ? navigator.languages : ["en-US", "en"]),
      detectLanguage: () => { throw new Error("Not available in a web proxy."); },
      getSystemUILanguage: () => (IS_WINDOW && navigator.language ? navigator.language : "en-US"),
    };

    // ── declarativeNetRequest ──
    const dnr = {
      getEnabledRulesets: () => [],
      updateEnabledRulesets: (ruleSetIds, cb) => {
        // Delegated to the background host which recompiles & persists.
        postExtMessage(extensionId, { type: "dnr-update-enabled-rulesets", ruleSetIds }, tabId, frameId)
          .then(() => { if (cb) cb(); })
          .catch((err) => { if (cb) cb({ error: err.message }); });
      },
      updateDynamicRules: (ruleInfo, cb) => {
        const state = runtimeState.get(extensionId);
        const add = (ruleInfo.add || []).slice();
        const remove = (ruleInfo.removeRuleIds || []).slice();
        state.dynamicRules = state.dynamicRules.filter((r) => !remove.includes(r.id));
        for (const r of add) state.dynamicRules.push(r);
        postExtMessage(extensionId, { type: "dnr-update-dynamic-rules", add, remove }, tabId, frameId)
          .then(() => { if (cb) cb(); })
          .catch((err) => { if (cb) cb({ error: err.message }); });
      },
      getDynamicRules: (cb) => {
        const state = runtimeState.get(extensionId);
        if (cb) cb(state.dynamicRules);
      },
      getSessionRules: (cb) => { if (cb) cb(stateDynamicRules()); },
      updateSessionRules: (ruleInfo, cb) => { dnr.updateDynamicRules(ruleInfo, cb); },
      getDisabledRuleIds: (cb) => { if (cb) cb([]); },
      getMatchedRules: () => [],
      testMatchOutcome: () => { throw new Error("Not implemented."); },
      onRuleMatchedDebug: { addListener: () => { }, hasListener: () => false, removeListener: () => { } },
    };
    function stateDynamicRules() { return (runtimeState.get(extensionId) || {}).dynamicRules || []; }

    // ── action ──
    const action = {
      setBadgeText: (details, cb) => {
        const state = runtimeState.get(extensionId);
        if (details.text !== undefined) state.badges.set(details.tabId || 0, { text: details.text, color: state.badges.get(details.tabId || 0) && state.badges.get(details.tabId || 0).color });
        postExtMessage(extensionId, { type: "action-set-badge-text", details }, tabId, frameId).then(() => { if (cb) cb(); }).catch(() => { if (cb) cb(); });
        return true;
      },
      getBadgeText: (details, cb) => {
        const state = runtimeState.get(extensionId);
        const b = state && state.badges.get(details.tabId || 0);
        const text = b ? b.text : "";
        if (cb) cb(text);
        return text;
      },
      setBadgeBackgroundColor: (details, cb) => { if (cb) cb(); return true; },
      setTitle: (details, cb) => {
        const state = runtimeState.get(extensionId);
        if (details.title !== undefined) state.titles.set(details.tabId || 0, details.title);
        postExtMessage(extensionId, { type: "action-set-title", details }, tabId, frameId).then(() => { if (cb) cb(); }).catch(() => { if (cb) cb(); });
        return true;
      },
      setIcon: (details, cb) => { if (cb) cb(); return true; },
      enable: (cb) => { if (cb) cb(); return true; },
      disable: (cb) => { if (cb) cb(); return true; },
      isEnabled: (cb) => { if (cb) cb(true); return true; },
      onClicked: { addListener: () => { }, hasListener: () => false, removeListener: () => { } },
      setPopup: (details, cb) => { if (cb) cb(); return true; },
      getPopup: (details, cb) => {
        const manifest = manifestSync();
        if (cb) cb(manifest.action && manifest.action.defaultPopup ? manifest.action.defaultPopup : "");
        return manifest.action && manifest.action.defaultPopup ? manifest.action.defaultPopup : "";
      },
      openPopup: () => { /* driven by user */ },
    };

    // ── alarms ──
    const alarms = {
      create: (name, alarmInfo, cb) => {
        const state = runtimeState.get(extensionId);
        const when = alarmInfo && (alarmInfo.when || (alarmInfo.delayInMinutes != null ? Date.now() + alarmInfo.delayInMinutes * 60000 : null));
        const period = alarmInfo && alarmInfo.periodInMinutes != null ? alarmInfo.periodInMinutes * 60000 : null;
        state.alarms.set(name, { name, when, period });
        scheduleAlarm(extensionId, name, when, period);
        if (cb) cb();
      },
      clear: (name, cb) => {
        const state = runtimeState.get(extensionId);
        state.alarms.delete(name);
        const t = state.alarmTimers.get(name);
        if (t) { clearTimeout(t); state.alarmTimers.delete(name); }
        if (cb) cb(true);
      },
      clearAll: (cb) => {
        const state = runtimeState.get(extensionId);
        for (const [name, t] of state.alarmTimers) { clearTimeout(t); }
        state.alarmTimers.clear();
        state.alarms.clear();
        if (cb) cb(true);
      },
      get: (name, cb) => { const a = runtimeState.get(extensionId).alarms.get(name); if (cb) cb(a || null); },
      getAll: (cb) => { if (cb) cb([...runtimeState.get(extensionId).alarms.values()]); },
      onAlarm: { addListener: () => { }, hasListener: () => false, removeListener: () => { } },
    };
    function scheduleAlarm(extensionId, name, when, period) {
      const delay = Math.max(0, when - Date.now());
      const t = setTimeout(() => {
        stateAlarmFired(extensionId, name);
        if (period) scheduleAlarm(extensionId, name, Date.now() + period, period);
      }, delay);
      runtimeState.get(extensionId).alarmTimers.set(name, t);
    }
    function stateAlarmFired(extensionId, name) {
      const state = runtimeState.get(extensionId);
      const listeners = state && state.onAlarmListeners;
      if (!listeners) return;
      for (const l of [...listeners]) try { l({ name }); } catch { }
    }
    // ensure onAlarmListeners exists
    (() => { const s = runtimeState.get(extensionId); if (s && !s.onAlarmListeners) s.onAlarmListeners = new Set(); })();
    alarms.onAlarm.addListener = (listener) => { const s = runtimeState.get(extensionId); if (!s.onAlarmListeners) s.onAlarmListeners = new Set(); s.onAlarmListeners.add(listener); return () => { s.onAlarmListeners.delete(listener); }; };
    alarms.onAlarm.hasListener = () => false;
    alarms.onAlarm.removeListener = () => { };

    // ── commands ──
    const commands = {
      getAll: (cb) => {
        const manifest = manifestSync();
        const cmds = (manifest.commands || []).map((c) => ({ name: c.name, description: c.description, shortcut: c.shortcut }));
        if (cb) cb(cmds);
        return cmds;
      },
    };

    // ── extension (MV2 alias) ──
    const extension = {
      getURL: runtime.getURL,
      sendMessage: runtime.sendMessage,
      onMessage: runtime.onMessage,
      onConnect: runtime.onConnect,
      inIncognitoContext: false,
      getViews: () => [],
      getBackgroundPage: () => null,
      isAllowedFileSchemeAccess: () => false,
      isAllowedIncognitoAccess: () => false,
      setUpdateUrlData: () => { },
    };

    // ── contextMenus ──
    const contextMenus = {
      create: (item, cb) => {
        const state = runtimeState.get(extensionId);
        const id = item.id || ("cm-" + Math.random().toString(36).slice(2));
        state.contextMenus.set(id, item);
        postExtMessage(extensionId, { type: "contextMenus-create", item }, tabId, frameId).then(() => { if (cb) cb(id); }).catch(() => { if (cb) cb(id); });
        return id;
      },
      update: (id, item, cb) => { const state = runtimeState.get(extensionId); if (state.contextMenus.has(id)) state.contextMenus.set(id, { ...state.contextMenus.get(id), ...item }); if (cb) cb(); return true; },
      remove: (id, cb) => { const state = runtimeState.get(extensionId); state.contextMenus.delete(id); if (cb) cb(); return true; },
      removeAll: (cb) => { const state = runtimeState.get(extensionId); state.contextMenus.clear(); if (cb) cb(); return true; },
      refresh: () => { },
      onClicked: { addListener: () => { }, hasListener: () => false, removeListener: () => { } },
      ACTION_MENU_TOP_LEVEL_LIMIT: 6,
      onShown: { addListener: () => { }, hasListener: () => false, removeListener: () => { } },
      onHidden: { addListener: () => { }, hasListener: () => false, removeListener: () => { } },
    };

    // ── notifications ──
    const notifications = {
      create: (id, options, cb) => {
        const state = runtimeState.get(extensionId);
        const nId = id || ("nt-" + Math.random().toString(36).slice(2));
        state.notifications.set(nId, { id: nId, ...options });
        postExtMessage(extensionId, { type: "notifications-create", notification: state.notifications.get(nId) }, tabId, frameId).then(() => { if (cb) cb(nId); }).catch(() => { if (cb) cb(nId); });
        return nId;
      },
      clear: (id, cb) => { const state = runtimeState.get(extensionId); state.notifications.delete(id); if (cb) cb(true); },
      getAll: (cb) => { if (cb) cb([...runtimeState.get(extensionId).notifications.values()]); },
      get: (id, cb) => { const n = runtimeState.get(extensionId).notifications.get(id); if (cb) cb(n || null); },
      onClicked: { addListener: () => { }, hasListener: () => false, removeListener: () => { } },
      onClosed: { addListener: () => { }, hasListener: () => false, removeListener: () => { } },
      onButtonClicked: { addListener: () => { }, hasListener: () => false, removeListener: () => { } },
    };

    // ── downloads ──
    const downloads = {
      download: (options, cb) => {
        if (!IS_WINDOW) { if (cb) cb(undefined); return undefined; }
        const url = options.url;
        const filename = options.filename || "download";
        try {
          if (/^data:/i.test(url)) {
            const a = document.createElement("a");
            a.href = url; a.download = filename; document.body.appendChild(a); a.click(); document.body.removeChild(a);
            if (cb) cb(0);
            return 0;
          }
          fetch(url, { credentials: "include" }).then((r) => r.blob()).then((blob) => {
            const blobUrl = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = blobUrl; a.download = filename; document.body.appendChild(a); a.click(); document.body.removeChild(a); URL.revokeObjectURL(blobUrl);
            if (cb) cb(0);
          }).catch((err) => { if (cb) cb(undefined, { error: err.message }); });
          return 0;
        } catch (err) { if (cb) cb(undefined, { error: err.message }); return undefined; }
      },
      search: () => { throw new Error("Not available in a web proxy."); },
      onChanged: { addListener: () => { }, hasListener: () => false, removeListener: () => { } },
      onCreated: { addListener: () => { }, hasListener: () => false, removeListener: () => { } },
    };

    // ── webNavigation ──
    const webNavigation = {
      onCompleted: { addListener: () => { }, hasListener: () => false, removeListener: () => { } },
      onBeforeNavigate: { addListener: () => { }, hasListener: () => false, removeListener: () => { } },
      onErrorOccurred: { addListener: () => { }, hasListener: () => false, removeListener: () => { } },
    };

    const api = {
      runtime,
      storage,
      tabs,
      scripting,
      i18n,
      declarativeNetRequest: dnr,
      action,
      alarms,
      commands,
      extension,
      contextMenus,
      notifications,
      downloads,
      webNavigation,
      // Mirrors for MV2 aliases (may be overwritten by registerBackground)
      browserAction: { ...action },
      pageAction: { ...action },
    };

    // Cross-window storage listener relay.
    if (IS_WINDOW) {
      try {
        const bc = new BroadcastChannel(STORAGE_CHANNEL);
        bc.onmessage = (event) => {
          const d = event.data || {};
          if (d.type !== "ext-storage-changed" || d.extensionId !== extensionId) return;
          const state = runtimeState.get(extensionId);
          if (!state) return;
          for (const [area, changes] of Object.entries(d.changes || {})) {
            const listeners = state.storageListeners.get(area);
            if (listeners) for (const l of [...listeners]) try { l(changes, area); } catch { }
          }
        };
      } catch { /* no BroadcastChannel */ }
    }

    return api;
  }

  // ─── Background-host registration (used by extensions-sw.js) ──────────────

  const backgroundExtensions = new Map(); // extensionId -> chrome api

  function registerBackground(extensionId, manifest) {
    const api = makeChrome(extensionId, { context: "background" });
    ensureRuntime(extensionId, manifest);
    backgroundExtensions.set(extensionId, api);
    return api;
  }

  function getBackground(extensionId) {
    return backgroundExtensions.get(extensionId);
  }

  function onBackgroundMessage(extensionId, handler) {
    let set = backgroundMessageHandlers.get(extensionId);
    if (!set) { set = new Set(); backgroundMessageHandlers.set(extensionId, set); }
    set.add(handler);
    return () => { set.delete(handler); };
  }

  // Deliver an incoming message to a background extension's onMessage listeners.
  function deliverToBackground(data) {
    const extensionId = data.extensionId;
    const api = backgroundExtensions.get(extensionId);
    if (!api) return;
    const state = runtimeState.get(extensionId);
    const listeners = state && state.messageListeners;
    if (!listeners || listeners.size === 0) return;
    const sender = { tabId: data.tabId, frameId: data.frameId, url: null, origin: data.origin };
    const sendReply = (reply) => {
      const payload = { type: EXT_MSG_REPLY, id: data.id, message: reply };
      try {
        if (IS_WORKER) {
          const controller = scope.navigator && scope.navigator.serviceWorker && scope.navigator.serviceWorker.controller;
          if (controller) controller.postMessage(payload);
          else scope.postMessage(payload);
        } else {
          const c = getSwController();
          if (c) c.postMessage(payload);
        }
      } catch { /* ignore */ }
    };
    for (const l of [...listeners]) try { l(data.message, sender, sendReply); } catch { }
  }

  // ─── Content-script wrapping & injection ──────────────────────────────────

  // Wrap a content-script source so every `chrome.` reference resolves to the
  // extension-scoped API object. Safe for scripts that never reference chrome
  // (the wrapper is a no-op around them).
  function wrapContentScript(source, extensionId, tabId = null) {
    const apiVar = "__unstable_chrome_" + extensionId.replace(/[^a-zA-Z0-9_]/g, "_");
    return `((function(){var ${apiVar}=__unstableExtensionShim.makeChrome("${extensionId}",{context:"content",tabId:${tabId == null ? "null" : tabId},frameId:null});(function(chrome){${source}})(${apiVar});})());`;
  }

  // ─── Exports ──────────────────────────────────────────────────────────────

  const exports = {
    makeChrome,
    registerBackground,
    getBackground,
    onBackgroundMessage,
    deliverToBackground,
    wrapContentScript,
    handleExtMessageReply,
    handleIncomingExtMessage,
    postExtMessage,
    getSwController,
    readStorage,
    writeStorage,
    removeStorage,
    storageBroadcast,
    runtimeState,
    resetRuntime,
    isWorker: IS_WORKER,
    isWindow: IS_WINDOW,
  };

  function resetRuntime() {
    runtimeState.clear();
  }

  if (IS_WINDOW) {
    scope.__unstableExtensionShim = exports;
    // Convenience: expose a raw (unscoped) chrome for the extension host page
    // itself (unstable://extensions) if it ever needs it.
  } else if (IS_WORKER) {
    scope.__unstableExtensionShim = exports;
  }

  // Handle incoming ext-msg-reply in window context (replies to content scripts).
  if (IS_WINDOW) {
    const controller = navigator.serviceWorker && navigator.serviceWorker.controller;
    if (controller) {
      // Replies arrive on the controller message channel; the proxy SW relays
      // them back through the same channel it received them on.
      navigator.serviceWorker.addEventListener("message", (event) => {
        const d = event.data || {};
        if (d.type === EXT_MSG_REPLY) handleExtMessageReply(d);
        if (d.type === EXT_MSG && d.to === "content") {
          // A background-initiated message to a content script.
          const api = makeChrome(d.extensionId, { context: "content", tabId: d.tabId, frameId: d.frameId });
          const listeners = (runtimeState.get(d.extensionId) || {}).messageListeners;
          if (listeners) for (const l of [...listeners]) try { l(d.message, { tabId: d.tabId, frameId: d.frameId, url: null, origin: d.origin }, () => { }); } catch { }
        }
      });
    }
  }

})();
