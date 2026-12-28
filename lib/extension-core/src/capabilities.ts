// Single source of truth for what the Unstable extension runtime supports.
//
// Used by:
//   - analyze.ts (compatibility report + level)
//   - validate.ts (forge safety checks)
//   - the Forge system prompt (so generated extensions stay inside the shim)
//   - the runtime shim in artifacts/app/public/extensions-shim.js, which
//     implements the surface documented here
//
// `level` on a namespace is both the capability of the namespace itself and
// the fallback for methods that are not listed in `methods`. Method entries can
// either upgrade (e.g. chrome.tabs.query is fully supported inside a partial
// namespace) or downgrade (e.g. chrome.runtime.sendNativeMessage).

export type CapabilityLevel = "supported" | "partial" | "unsupported";

export interface MethodCapability {
  level: CapabilityLevel;
  note?: string;
}

export interface NamespaceCapability {
  level: CapabilityLevel;
  note?: string;
  /** Per-method overrides of the namespace level. */
  methods?: Record<string, MethodCapability>;
}

const supported = (note?: string): MethodCapability => (note ? { level: "supported", note } : { level: "supported" });
const partial = (note?: string): MethodCapability => (note ? { level: "partial", note } : { level: "partial" });
const unsupported = (note?: string): MethodCapability => (note ? { level: "unsupported", note } : { level: "unsupported" });

const ACTION_METHODS: Record<string, MethodCapability> = {
  setBadgeText: supported(),
  getBadgeText: supported(),
  setBadgeBackgroundColor: supported(),
  getBadgeBackgroundColor: supported(),
  setBadgeTextColor: supported(),
  getBadgeTextColor: supported(),
  setTitle: supported(),
  getTitle: supported(),
  setIcon: supported(),
  enable: supported(),
  disable: supported(),
  isEnabled: supported(),
  onClicked: supported(),
  onEnabled: supported(),
  onDisabled: supported(),
  getUserSettings: supported(),
  setPopup: partial("Accepted; the manifest popup is used."),
  getPopup: partial(),
  openPopup: unsupported("Popup opening is driven by the user from the toolbar."),
};

export const API_CAPABILITIES: Record<string, NamespaceCapability> = {
  runtime: {
    level: "supported",
    note: "Messaging, manifest, URL resolution and lifecycle events are emulated in the background/popup/content hosts.",
    methods: {
      connectNative: unsupported("Native messaging hosts are not available in a web proxy."),
      sendNativeMessage: unsupported("Native messaging hosts are not available in a web proxy."),
      onMessageExternal: unsupported("External messaging is not bridged."),
      onConnectExternal: unsupported("External messaging is not bridged."),
      onSuspendExternal: unsupported(),
      getContexts: partial("Reports the emulated background and popup hosts."),
      getBackgroundPage: partial("MV2 helper; resolves to the emulated background host when present."),
      reload: partial("Reload is a no-op; extensions restart when the app reloads."),
      openOptionsPage: partial("Opens the options page in a sandboxed window."),
      setUninstallURL: partial("Accepted as a no-op."),
      getPackageDirectoryEntry: unsupported(),
    },
  },
  storage: {
    level: "supported",
    note: "local/sync/session areas persist in IndexedDB and fire onChanged across contexts.",
    methods: {
      getKeys: supported(),
      getBytesInUse: partial("Approximate UTF-8 byte count."),
      setAccessLevel: partial("Accepted as a no-op."),
    },
  },
  i18n: {
    level: "supported",
    note: "Messages from the default locale are bundled and resolved at runtime.",
    methods: {
      detectLanguage: unsupported("Language detection requires a network service."),
      getSystemUILanguage: partial("Falls back to the browser UI language."),
    },
  },
  tabs: {
    level: "partial",
    note: "Mapped to Unstable in-app tabs (query/get/create/update/remove/sendMessage and lifecycle events).",
    methods: {
      query: supported(),
      get: supported(),
      getCurrent: supported(),
      create: supported(),
      update: supported(),
      remove: supported(),
      reload: supported(),
      sendMessage: supported(),
      connect: supported(),
      insertCSS: supported(),
      removeCSS: supported(),
      executeScript: partial("Supports files/code injection into proxied tabs; func serialization is limited."),
      move: partial(),
      duplicate: partial(),
      detectLanguage: partial("Approximated from the document language."),
      captureVisibleTab: unsupported("Screenshot capture is not available inside the proxy."),
      getZoom: unsupported(),
      setZoom: unsupported(),
      onZoomChange: unsupported(),
      discard: unsupported(),
      highlight: unsupported(),
      group: unsupported(),
      ungroup: unsupported(),
      toggleReaderMode: unsupported(),
      print: unsupported(),
      onCreated: supported(),
      onUpdated: supported(),
      onActivated: supported(),
      onDeactivated: supported(),
      onRemoved: supported(),
      onReplaced: supported(),
      onAttached: supported(),
      onDetached: supported(),
      onMoved: supported(),
      onHighlighted: supported(),
      TAB_ID_NONE: supported(),
      TAB_STATUS_LOADING: supported(),
      TAB_STATUS_COMPLETE: supported(),
    },
  },
  scripting: {
    level: "partial",
    note: "executeScript/insertCSS/removeCSS into proxied tabs; dynamic scripts persist for the session.",
    methods: {
      executeScript: partial("Files are injected; func is supported through serialization."),
      insertCSS: supported(),
      removeCSS: supported(),
      registerContentScripts: partial("Registered for the current session."),
      updateContentScripts: partial("Registered for the current session."),
      unregisterContentScripts: supported(),
      getRegisteredContentScripts: supported(),
      ExecutionWorld: supported(),
    },
  },
  action: {
    level: "partial",
    note: "Popup HTML opens in a sandboxed host; badge/title/icon state is maintained by the broker.",
    methods: ACTION_METHODS,
  },
  browserAction: {
    level: "partial",
    note: "MV2 alias of the action API.",
    methods: ACTION_METHODS,
  },
  pageAction: {
    level: "partial",
    note: "MV2 alias of the action API (treated as a toolbar action).",
    methods: ACTION_METHODS,
  },
  alarms: {
    level: "partial",
    note: "Timers run inside the background host; pending alarms are not restored after a full app reload.",
    methods: {
      create: supported(),
      clear: supported(),
      clearAll: supported(),
      get: supported(),
      getAll: supported(),
      onAlarm: supported(),
    },
  },
  permissions: {
    level: "partial",
    note: "contains() reports manifest permissions; request/remove are accepted as no-ops.",
    methods: {
      contains: supported(),
      getAll: supported(),
      request: partial("Optional permissions declared in the manifest are granted automatically."),
      remove: partial("Accepted as a no-op."),
      onAdded: partial(),
      onRemoved: partial(),
    },
  },
  declarativeNetRequest: {
    level: "partial",
    note: "Enabled static rulesets are compiled and enforced by the service worker for block/allow rules.",
    methods: {
      getEnabledRulesets: supported(),
      updateEnabledRulesets: partial("Packaged rulesets are compiled on demand; external rulesets are unavailable."),
      updateDynamicRules: partial("Session rules are accepted in memory (block/allow subset)."),
      updateSessionRules: partial("Session rules are accepted in memory (block/allow subset)."),
      getDynamicRules: partial(),
      getSessionRules: partial(),
      getDisabledRuleIds: partial(),
      getMatchedRules: partial("Matched-rule reporting is limited."),
      onRuleMatchedDebug: partial(),
      testMatchOutcome: partial(),
    },
  },
  declarativeNetRequestWithHostAccess: {
    level: "partial",
    note: "Same compiled static rulesets as declarativeNetRequest.",
  },
  declarativeNetRequestFeedback: {
    level: "partial",
    note: "Limited matched-rule feedback.",
  },
  contextMenus: {
    level: "partial",
    note: "Items are registered and shown in the Unstable right-click menu on proxied pages.",
    methods: {
      create: supported(),
      update: supported(),
      remove: supported(),
      removeAll: supported(),
      refresh: supported(),
      onClicked: supported(),
      ContextType: supported(),
      ACTION_MENU_TOP_LEVEL_LIMIT: supported(),
      onShown: partial(),
      onHidden: partial(),
    },
  },
  notifications: {
    level: "partial",
    note: "Notifications are surfaced as in-app toasts.",
    methods: {
      create: supported(),
      clear: supported(),
      getAll: supported(),
      get: partial(),
      onClicked: supported(),
      onClosed: partial(),
      onButtonClicked: partial(),
    },
  },
  webRequest: {
    level: "partial",
    note: "Listener registration is accepted, but network events are not delivered. Use declarativeNetRequest for blocking.",
  },
  webRequestBlocking: {
    level: "unsupported",
    note: "Blocking webRequest is superseded by compiled DNR rules.",
  },
  webRequestAuthProvider: { level: "unsupported" },
  webNavigation: {
    level: "partial",
    note: "Basic navigation events are synthesized from tab updates.",
  },
  windows: {
    level: "partial",
    note: "A single Unstable window is reported; create/update map to Unstable tabs.",
    methods: {
      getCurrent: supported(),
      getAll: supported(),
      create: supported(),
      update: supported(),
      remove: supported(),
      WINDOW_ID_CURRENT: supported(),
      WINDOW_ID_NONE: supported(),
      onFocusChanged: partial(),
      onCreated: partial(),
      onRemoved: partial(),
    },
  },
  commands: {
    level: "partial",
    note: "Manifest commands are listed; no keyboard shortcuts are bound.",
    methods: {
      getAll: supported(),
    },
  },
  extension: {
    level: "partial",
    note: "MV2 chrome.extension compatibility layer.",
    methods: {
      getURL: supported(),
      sendMessage: supported(),
      connect: supported(),
      onMessage: supported(),
      onConnect: supported(),
      onRequest: unsupported(),
      onRequestExternal: unsupported(),
      sendRequest: unsupported(),
      inIncognitoContext: supported("Always false."),
      getViews: partial(),
      getBackgroundPage: partial(),
      isAllowedFileSchemeAccess: partial("Always reports false."),
      isAllowedIncognitoAccess: partial("Always reports false."),
      setUpdateUrlData: partial("Accepted as a no-op."),
    },
  },
  downloads: {
    level: "partial",
    note: "download() triggers a regular browser download; search and change events are limited.",
    methods: {
      download: supported("Triggers a browser download for http(s) and data URLs."),
      search: partial(),
      cancel: unsupported(),
      pause: unsupported(),
      resume: unsupported(),
      show: unsupported(),
      open: unsupported(),
      removeFile: unsupported(),
      erase: unsupported(),
      onChanged: partial(),
      onCreated: partial(),
      onErased: unsupported(),
      onDeterminingFilename: unsupported(),
      acceptDanger: unsupported(),
    },
  },
  idle: {
    level: "partial",
    note: "queryState() always reports active.",
    methods: {
      queryState: supported(),
      setDetectionInterval: partial(),
      onStateChanged: partial(),
    },
  },
  // ── Namespaces present in Chrome but intentionally not emulated ───────────
  cookies: { level: "unsupported", note: "The proxy keeps its own cookie jar and does not expose it." },
  identity: { level: "unsupported", note: "OAuth / identity flows are not available in a web proxy." },
  management: { level: "unsupported", note: "Extension management APIs are not available." },
  bookmarks: { level: "unsupported", note: "Browser bookmarks are not exposed." },
  history: { level: "unsupported", note: "Browser history is not exposed." },
  sessions: { level: "unsupported", note: "Browser sessions are not exposed." },
  browsingData: { level: "unsupported", note: "Browser data clearing is not exposed." },
  privacy: { level: "unsupported", note: "Browser privacy settings are not exposed." },
  topSites: { level: "unsupported" },
  readingList: { level: "unsupported" },
  tabGroups: { level: "unsupported" },
  fontSettings: { level: "unsupported", note: "Browser font settings are not exposed." },
  tts: { level: "unsupported", note: "Text-to-speech is not bridged." },
  ttsEngine: { level: "unsupported", note: "TTS engines are not bridged." },
  contentSettings: { level: "unsupported" },
  power: { level: "unsupported" },
  processes: { level: "unsupported" },
  search: { level: "unsupported" },
  autofill: { level: "unsupported" },
  offscreen: { level: "unsupported", note: "Offscreen documents are not available; use the emulated background host." },
  sidePanel: { level: "unsupported", note: "Side panels are not available; use the action popup instead." },
  userScripts: { level: "unsupported", note: "Dynamic userScripts worlds are not available; use content scripts." },
  proxy: { level: "unsupported", note: "Proxy configuration is managed by Unstable." },
  debugger: { level: "unsupported", note: "The debugger API is not available." },
  nativeMessaging: { level: "unsupported", note: "Native messaging is not available." },
  tabCapture: { level: "unsupported", note: "Tab capture is not available." },
  desktopCapture: { level: "unsupported", note: "Desktop capture is not available." },
  pageCapture: { level: "unsupported", note: "Page capture is not available." },
  wallpaper: { level: "unsupported" },
  loginState: { level: "unsupported" },
  webAuthenticationProxy: { level: "unsupported", note: "Web authentication proxies are not available." },
  dom: { level: "partial", note: "openOrClosedShadowRoot is emulated where the page allows it." },
};

/** Permissions that make an extension fundamentally non-portable to a web proxy. */
export const HARD_UNSUPPORTED_PERMISSIONS = new Set([
  "proxy",
  "tabCapture",
  "desktopCapture",
  "pageCapture",
  "nativeMessaging",
  "debugger",
  "platformKeys",
  "certificateProvider",
  "printerProvider",
  "documentScan",
  "loginState",
  "wallpaper",
  "vpnProvider",
  "network",
  "bluetooth",
  "bluetoothLowEnergy",
  "bluetoothSocket",
  "socket",
]);

/** Prefixes of permissions that are always browser-internal / unsupported. */
export const HARD_UNSUPPORTED_PERMISSION_PREFIXES = ["enterprise.", "system.", "accessibilityFeatures.", "enterprise."];

/** Permissions we understand but cannot fully provide. */
export const PARTIAL_PERMISSIONS = new Set([
  "tabs",
  "webRequest",
  "webNavigation",
  "contextMenus",
  "notifications",
  "alarms",
  "clipboardWrite",
  "idle",
  "commands",
  "windows",
  "declarativeNetRequestFeedback",
  "scripting",
  "declarativeNetRequest",
  "declarativeNetRequestWithHostAccess",
]);

/** Non-fatal permissions that are declared in manifests but not emulated. */
export const UNSUPPORTED_PERMISSIONS = new Set([
  "cookies",
  "downloads",
  "sidePanel",
  "offscreen",
  "userScripts",
  "webRequestBlocking",
  "webRequestAuthProvider",
  "management",
  "privacy",
  "browsingData",
  "sessions",
  "history",
  "bookmarks",
  "identity",
  "fontSettings",
  "contentSettings",
  "topSites",
  "tts",
  "ttsEngine",
  "power",
  "processes",
  "readingList",
  "tabGroups",
  "search",
  "autofill",
]);

/**
 * Namespaces whose API use means the extension's core functionality depends on
 * browser internals that cannot be emulated (used for "Won't work" decisions).
 */
export const FATAL_NAMESPACES = new Set([
  "proxy",
  "debugger",
  "tabCapture",
  "desktopCapture",
  "pageCapture",
  "nativeMessaging",
  "platformKeys",
  "certificateProvider",
  "printerProvider",
  "documentScan",
  "loginState",
  "wallpaper",
  "enterprise",
  "system",
  "instanceID",
  "gcm",
  "webAuthenticationProxy",
  "bluetooth",
  "bluetoothLowEnergy",
  "bluetoothSocket",
  "socket",
  "vpnProvider",
  "network",
]);

export function isFatalPermission(permission: string): boolean {
  if (HARD_UNSUPPORTED_PERMISSIONS.has(permission)) return true;
  for (const prefix of HARD_UNSUPPORTED_PERMISSION_PREFIXES) {
    if (permission.startsWith(prefix)) return true;
  }
  return false;
}

export function getPermissionCapability(permission: string): MethodCapability {
  if (isFatalPermission(permission)) {
    return { level: "unsupported", note: `${permission} is not available in a web-based proxy browser.` };
  }
  if (UNSUPPORTED_PERMISSIONS.has(permission)) {
    return { level: "unsupported", note: `${permission} is not emulated by Unstable.` };
  }
  if (PARTIAL_PERMISSIONS.has(permission)) {
    return { level: "partial", note: `${permission} has limited emulation.` };
  }
  if (permission === "storage" || permission === "unlimitedStorage" || permission === "activeTab") {
    return { level: "supported" };
  }
  if (permission.startsWith("experimental") || permission.startsWith("enterprise") || permission.endsWith("Private")) {
    return { level: "unsupported", note: `${permission} is a browser-internal permission.` };
  }
  return { level: "partial", note: `${permission} is not explicitly emulated.` };
}

export function getNamespaceCapability(namespace: string): NamespaceCapability {
  const direct = API_CAPABILITIES[namespace];
  if (!direct) {
    return { level: "unsupported", note: `chrome.${namespace} is not emulated by Unstable.` };
  }
  return direct;
}

export function getApiCapability(namespace: string, method?: string): MethodCapability {
  const ns = getNamespaceCapability(namespace);
  if (method && ns.methods && Object.prototype.hasOwnProperty.call(ns.methods, method)) {
    const m = ns.methods[method];
    return { level: m.level, note: m.note ?? ns.note };
  }
  return { level: ns.level, note: ns.note };
}

/** True when the namespace exists in the capability table (supported or not). */
export function isKnownNamespace(namespace: string): boolean {
  return Object.prototype.hasOwnProperty.call(API_CAPABILITIES, namespace);
}

/** Namespaces that are safe for Forge-generated extensions to use. */
export function isForgeAllowedNamespace(namespace: string): boolean {
  const cap = API_CAPABILITIES[namespace];
  return Boolean(cap) && cap.level !== "unsupported";
}

export function describeCapabilitiesForPrompt(): string {
  const lines: string[] = [];
  for (const [name, cap] of Object.entries(API_CAPABILITIES)) {
    if (cap.level === "unsupported") continue;
    const methods = cap.methods
      ? Object.entries(cap.methods)
          .filter(([, m]) => m.level !== "unsupported")
          .map(([m, c]) => (c.level === "partial" ? `${m} (partial)` : m))
      : [];
    const detail = methods.length > 0 ? ` Methods: ${methods.join(", ")}.` : "";
    const tag = cap.level === "partial" ? " (partial)" : "";
    lines.push(`- chrome.${name}${tag}: ${cap.note ?? ""}${detail}`.trim());
  }
  const unsupported = Object.entries(API_CAPABILITIES)
    .filter(([, cap]) => cap.level === "unsupported")
    .map(([name]) => name)
    .concat([...FATAL_NAMESPACES].filter((n) => !API_CAPABILITIES[n]));
  lines.push("");
  lines.push(`UNSUPPORTED namespaces (never use): ${[...new Set(unsupported)].sort().join(", ")}`);
  return lines.join("\n");
}
