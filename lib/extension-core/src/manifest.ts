// Manifest normalization: locale resolution, MV2/MV3 unification and
// validation of referenced files. Pure functions over the unpacked file map.

import type {
  MessageEntry,
  NormalizedAction,
  NormalizedBackground,
  NormalizedCommand,
  NormalizedContentScript,
  NormalizedDnrResource,
  NormalizedManifest,
  RunAt,
} from "./types";
import { sanitizeArchivePath } from "./zip";

export type FileLookup = Map<string, string>;

export function buildFileLookup(files: Record<string, Uint8Array> | Record<string, unknown>): FileLookup {
  const map: FileLookup = new Map();
  for (const key of Object.keys(files)) {
    map.set(key.toLowerCase(), key);
  }
  return map;
}

/** Look up a manifest-referenced path tolerantly (case + ./ + leading /). */
export function resolveFilePath(raw: string, lookup: FileLookup, allowWildcards = false): string | null {
  if (typeof raw !== "string") return null;
  let cleaned = raw.trim();
  if (!cleaned) return null;
  cleaned = cleaned.replace(/\\/g, "/");
  // Wildcards are allowed for web_accessible_resources; strip them for lookup.
  const wildcard = allowWildcards && cleaned.includes("*");
  let probe = cleaned;
  if (wildcard) probe = probe.replace(/\*/g, "x");
  // Query/hash are not valid in extension-relative paths; ignore them.
  probe = probe.split(/[?#]/)[0];
  probe = probe.replace(/^\.\//, "").replace(/^\/+/, "");
  const safe = sanitizeArchivePath(probe);
  if (!safe) return null;
  const exact = lookup.get(safe.toLowerCase());
  return exact ?? null;
}

export function normalizeManifestPath(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  if (!cleaned) return null;
  return sanitizeArchivePath(cleaned);
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function asStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v) {
    if (typeof item === "string" && item.trim()) out.push(item);
  }
  return out;
}

/** Substitute `$placeholder$` references and `__MSG_key__` in a manifest string. */
export function resolveMessageText(input: string, messages: Record<string, MessageEntry>): string {
  if (typeof input !== "string" || !input.includes("__MSG_")) return input;
  return input.replace(/__MSG_([A-Za-z0-9_@]+?)__/g, (whole, key: string) => {
    const entry = findMessage(messages, key);
    if (!entry) return whole;
    let text = entry.message;
    if (entry.placeholders) {
      for (const [name, ph] of Object.entries(entry.placeholders)) {
        const re = new RegExp("\\$" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\$", "gi");
        text = text.replace(re, resolveMessageText(ph.content ?? "", messages));
      }
    }
    return text;
  });
}

export function findMessage(messages: Record<string, MessageEntry>, key: string): MessageEntry | undefined {
  if (Object.prototype.hasOwnProperty.call(messages, key)) return messages[key];
  const lower = key.toLowerCase();
  for (const k of Object.keys(messages)) {
    if (k.toLowerCase() === lower) return messages[k];
  }
  return undefined;
}

export interface LoadedMessages {
  locale?: string;
  messages: Record<string, MessageEntry>;
  warnings: string[];
}

/** Load `_locales/<default_locale>/messages.json` (with sensible fallbacks). */
export function loadMessages(files: Record<string, Uint8Array>, defaultLocale?: string): LoadedMessages {
  const warnings: string[] = [];
  const lookup = buildFileLookup(files);
  const localeDirs: string[] = [];
  for (const path of Object.keys(files)) {
    const m = /^_locales\/([^/]+)\/messages\.json$/i.exec(path);
    if (m && !localeDirs.includes(m[1])) localeDirs.push(m[1]);
  }
  if (localeDirs.length === 0) return { messages: {}, warnings };

  const candidates: string[] = [];
  if (defaultLocale) candidates.push(defaultLocale);
  candidates.push("en", "en_US", "en_GB");
  const lowerDirs = new Map(localeDirs.map((d) => [d.toLowerCase(), d]));
  let chosen: string | undefined;
  for (const cand of candidates) {
    const dir = lowerDirs.get(cand.toLowerCase());
    if (dir) {
      chosen = dir;
      break;
    }
  }
  if (!chosen) {
    // Prefer any English locale before falling back to whatever sorts first.
    chosen = localeDirs.find((d) => /^en([_-]|$)/i.test(d)) ?? [...localeDirs].sort()[0];
  }
  if (!chosen) return { messages: {}, warnings };
  const actual = lookup.get(`_locales/${chosen}/messages.json`.toLowerCase());
  if (!actual) return { messages: {}, warnings };
  try {
    const text = new TextDecoder().decode(files[actual]);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const messages: Record<string, MessageEntry> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (!value || typeof value !== "object") continue;
      const entry = value as { message?: unknown; description?: unknown; placeholders?: unknown };
      if (typeof entry.message !== "string") continue;
      const normalized: MessageEntry = { message: entry.message };
      if (typeof entry.description === "string") normalized.description = entry.description;
      if (entry.placeholders && typeof entry.placeholders === "object") {
        const placeholders: Record<string, { content: string }> = {};
        for (const [pname, pval] of Object.entries(entry.placeholders as Record<string, unknown>)) {
          if (pval && typeof pval === "object" && typeof (pval as { content?: unknown }).content === "string") {
            placeholders[pname] = { content: (pval as { content: string }).content };
          }
        }
        if (Object.keys(placeholders).length > 0) normalized.placeholders = placeholders;
      }
      messages[key] = normalized;
    }
    return { locale: chosen, messages, warnings };
  } catch {
    warnings.push(`Could not parse _locales/${chosen}/messages.json.`);
    return { messages: {}, warnings };
  }
}

function isHostPattern(permission: string): boolean {
  return permission === "<all_urls>" || /^[a-z*]+:\/\//i.test(permission) || permission === "file:///*";
}

function normalizeIconMap(
  raw: unknown,
  lookup: FileLookup,
  warnings: string[],
  label: string,
): Record<string, string> {
  const icons: Record<string, string> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return icons;
  const entries = Object.entries(raw as Record<string, unknown>)
    .map(([size, p]) => [Number(size), p] as const)
    .filter(([size, p]) => Number.isFinite(size) && typeof p === "string");
  entries.sort((a, b) => a[0] - b[0]);
  for (const [size, p] of entries) {
    const resolved = resolveFilePath(p as string, lookup);
    if (resolved) icons[String(size)] = resolved;
    else warnings.push(`${label}: icon "${p}" not found in archive.`);
  }
  return icons;
}

function normalizeAction(
  raw: unknown,
  lookup: FileLookup,
  messages: Record<string, MessageEntry>,
  warnings: string[],
  label: string,
): NormalizedAction | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const a = raw as { default_popup?: unknown; default_title?: unknown };
  const popupRaw = asString(a.default_popup);
  let popup: string | undefined;
  if (popupRaw) {
    popup = normalizeManifestPath(resolveMessageText(popupRaw, messages)) ?? undefined;
    if (popup) {
      const resolved = resolveFilePath(popup, lookup);
      if (resolved) popup = resolved;
      else {
        warnings.push(`${label}: default_popup "${popupRaw}" not found in archive.`);
        popup = undefined;
      }
    }
  }
  const titleRaw = asString(a.default_title);
  const action: NormalizedAction = {};
  if (popup) action.defaultPopup = popup;
  if (titleRaw) action.defaultTitle = resolveMessageText(titleRaw, messages);
  return Object.keys(action).length > 0 ? action : undefined;
}

export function normalizeManifest(
  rawManifest: Record<string, unknown>,
  files: Record<string, Uint8Array>,
): { manifest: NormalizedManifest; warnings: string[]; errors: string[]; defaultLocale?: string } {
  const warnings: string[] = [];
  const errors: string[] = [];
  const lookup = buildFileLookup(files);

  const originalManifestVersion = Number(rawManifest.manifest_version);
  const manifestVersion: 2 | 3 | null =
    originalManifestVersion === 2 ? 2 : originalManifestVersion === 3 ? 3 : null;
  if (!manifestVersion) {
    errors.push(`Unsupported manifest_version: ${String(rawManifest.manifest_version)}`);
  }

  const defaultLocale = asString(rawManifest.default_locale)?.trim() || undefined;
  const loaded = loadMessages(files, defaultLocale);
  warnings.push(...loaded.warnings);
  const messages = loaded.messages;

  const rawName = asString(rawManifest.name);
  const resolvedName = rawName ? resolveMessageText(rawName, messages).trim() : "";
  if (!resolvedName) errors.push("manifest.json is missing a name.");
  const rawVersion = rawManifest.version;
  const version =
    typeof rawVersion === "string" ? rawVersion.trim() : typeof rawVersion === "number" ? String(rawVersion) : "";
  if (!version) errors.push("manifest.json is missing a version.");
  const descriptionRaw = asString(rawManifest.description) ?? "";
  const description = resolveMessageText(descriptionRaw, messages);
  const shortNameRaw = asString(rawManifest.short_name);
  const shortName = shortNameRaw ? resolveMessageText(shortNameRaw, messages) : undefined;

  // ─── Permissions ──────────────────────────────────────────────────────────
  const apiPermissions: string[] = [];
  const hostPermissions: string[] = [];
  const addPermission = (list: string[], value: string) => {
    if (!list.includes(value)) list.push(value);
  };
  for (const p of asStringArray(rawManifest.permissions)) {
    if (isHostPattern(p)) addPermission(hostPermissions, p);
    else addPermission(apiPermissions, p);
  }
  for (const p of asStringArray(rawManifest.host_permissions)) addPermission(hostPermissions, p);
  const optionalPermissions: string[] = [];
  const optionalHostPermissions: string[] = [];
  for (const p of asStringArray(rawManifest.optional_permissions)) {
    if (isHostPattern(p)) addPermission(optionalHostPermissions, p);
    else addPermission(optionalPermissions, p);
  }
  for (const p of asStringArray(rawManifest.optional_host_permissions)) addPermission(optionalHostPermissions, p);

  // ─── Icons (merge manifest icons with action default icons) ───────────────
  const icons = normalizeIconMap(rawManifest.icons, lookup, warnings, "icons");
  const actionRaw = rawManifest.action ?? rawManifest.browser_action ?? rawManifest.page_action;
  const actionIconRaw =
    actionRaw && typeof actionRaw === "object" ? (actionRaw as { default_icon?: unknown }).default_icon : undefined;
  const actionIcons =
    typeof actionIconRaw === "string"
      ? normalizeIconMap({ "16": actionIconRaw }, lookup, warnings, "action.default_icon")
      : normalizeIconMap(actionIconRaw, lookup, warnings, "action.default_icon");
  for (const [size, path] of Object.entries(actionIcons)) {
    if (!icons[size]) icons[size] = path;
  }

  // ─── Content scripts ──────────────────────────────────────────────────────
  const contentScripts: NormalizedContentScript[] = [];
  if (Array.isArray(rawManifest.content_scripts)) {
    rawManifest.content_scripts.forEach((entry, index) => {
      if (!entry || typeof entry !== "object") return;
      const e = entry as Record<string, unknown>;
      const matches = asStringArray(e.matches);
      const excludeMatches = asStringArray(e.exclude_matches);
      const includeGlobs = asStringArray(e.include_globs);
      const excludeGlobs = asStringArray(e.exclude_globs);
      const js: string[] = [];
      for (const rawPath of asStringArray(e.js)) {
        const resolved = resolveFilePath(rawPath, lookup);
        if (resolved) js.push(resolved);
        else warnings.push(`content_scripts[${index}]: js file "${rawPath}" not found.`);
      }
      const css: string[] = [];
      for (const rawPath of asStringArray(e.css)) {
        const resolved = resolveFilePath(rawPath, lookup);
        if (resolved) css.push(resolved);
        else warnings.push(`content_scripts[${index}]: css file "${rawPath}" not found.`);
      }
      if (js.length === 0 && css.length === 0) return;
      if (matches.length === 0) {
        warnings.push(`content_scripts[${index}] has no match patterns; skipped.`);
        return;
      }
      const runAtRaw = asString(e.run_at) ?? "document_idle";
      const runAt: RunAt =
        runAtRaw === "document_start" || runAtRaw === "document_end" || runAtRaw === "document_idle"
          ? runAtRaw
          : "document_idle";
      contentScripts.push({
        matches,
        excludeMatches,
        includeGlobs,
        excludeGlobs,
        js,
        css,
        runAt,
        allFrames: e.all_frames === true,
        matchAboutBlank: e.match_about_blank === true,
        origin: "manifest",
      });
    });
  }

  // ─── Background ───────────────────────────────────────────────────────────
  let background: NormalizedBackground | undefined;
  const bgRaw = rawManifest.background;
  if (bgRaw && typeof bgRaw === "object" && !Array.isArray(bgRaw)) {
    const bg = bgRaw as { service_worker?: unknown; scripts?: unknown; page?: unknown; type?: unknown };
    if (typeof bg.service_worker === "string") {
      const resolved = resolveFilePath(bg.service_worker, lookup);
      if (resolved) {
        background = {
          kind: "service_worker",
          entry: resolved,
          scripts: [resolved],
          module: bg.type === "module",
        };
      } else {
        warnings.push(`background.service_worker "${bg.service_worker}" not found.`);
      }
    } else if (Array.isArray(bg.scripts)) {
      const scripts: string[] = [];
      for (const rawPath of asStringArray(bg.scripts)) {
        const resolved = resolveFilePath(rawPath, lookup);
        if (resolved) scripts.push(resolved);
        else warnings.push(`background script "${rawPath}" not found.`);
      }
      if (scripts.length > 0) {
        background = { kind: "scripts", entry: scripts[0], scripts, module: false };
      }
    } else if (typeof bg.page === "string") {
      const page = resolveFilePath(bg.page, lookup);
      if (page && files[page]) {
        const html = new TextDecoder().decode(files[page]);
        const baseDir = page.includes("/") ? page.slice(0, page.lastIndexOf("/") + 1) : "";
        const scripts: string[] = [];
        const re = /<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi;
        let m: RegExpExecArray | null;
        while ((m = re.exec(html))) {
          const src = m[1].split(/[?#]/)[0];
          if (/^[a-z]+:\/\//i.test(src) || src.startsWith("//")) continue;
          const relative = src.startsWith("/") ? src.slice(1) : baseDir + src;
          const resolved = resolveFilePath(relative, lookup);
          if (resolved) scripts.push(resolved);
        }
        if (scripts.length > 0) {
          background = { kind: "scripts", entry: scripts[0], scripts, module: false };
        } else {
          warnings.push(`background.page "${bg.page}" has no local scripts.`);
        }
      } else {
        warnings.push(`background.page "${bg.page}" not found.`);
      }
    }
  }

  // ─── Action / popup ───────────────────────────────────────────────────────
  const action = normalizeAction(actionRaw, lookup, messages, warnings, "action");
  const popup = action?.defaultPopup;

  // ─── Options ──────────────────────────────────────────────────────────────
  let optionsPage: string | undefined;
  const optionsUi = rawManifest.options_ui;
  const optionsRaw =
    optionsUi && typeof optionsUi === "object" ? asString((optionsUi as { page?: unknown }).page) : undefined;
  const optionsCandidate = optionsRaw ?? asString(rawManifest.options_page);
  if (optionsCandidate) {
    const resolved = resolveFilePath(resolveMessageText(optionsCandidate, messages), lookup);
    if (resolved) optionsPage = resolved;
    else warnings.push(`options page "${optionsCandidate}" not found.`);
  }

  // ─── Web accessible resources ─────────────────────────────────────────────
  const webAccessibleResources: NormalizedManifest["webAccessibleResources"] = [];
  if (Array.isArray(rawManifest.web_accessible_resources)) {
    for (const entry of rawManifest.web_accessible_resources) {
      if (typeof entry === "string") {
        webAccessibleResources.push({ resources: [entry], matches: ["<all_urls>"] });
      } else if (entry && typeof entry === "object") {
        const e = entry as { resources?: unknown; matches?: unknown };
        const resources = asStringArray(e.resources);
        if (resources.length > 0) {
          webAccessibleResources.push({ resources, matches: asStringArray(e.matches) });
        }
      }
    }
  }

  // ─── Declarative net request ──────────────────────────────────────────────
  const dnrResources: NormalizedDnrResource[] = [];
  const dnrRaw = rawManifest.declarative_net_request;
  if (dnrRaw && typeof dnrRaw === "object") {
    const list = (dnrRaw as { rule_resources?: unknown }).rule_resources;
    if (Array.isArray(list)) {
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const it = item as { id?: unknown; path?: unknown; enabled?: unknown };
        if (typeof it.id !== "string" || typeof it.path !== "string") continue;
        const resolved = resolveFilePath(it.path, lookup);
        if (!resolved) {
          warnings.push(`DNR ruleset "${it.path}" not found.`);
          continue;
        }
        // Keep disabled rulesets in the manifest (their files stay in the
        // bundle too) so the runtime can compile them on demand when the
        // extension enables them via declarativeNetRequest.updateEnabledRulesets.
        dnrResources.push({ id: it.id, path: resolved, enabled: it.enabled !== false });
      }
    }
  }

  // ─── Keyboard commands ────────────────────────────────────────────────────
  const commands: NormalizedCommand[] = [];
  const commandsRaw = rawManifest.commands;
  if (commandsRaw && typeof commandsRaw === "object" && !Array.isArray(commandsRaw)) {
    for (const [cmdName, cmdValue] of Object.entries(commandsRaw as Record<string, unknown>)) {
      if (!cmdName.trim() || commands.length >= 64) continue;
      const cmd: NormalizedCommand = { name: cmdName };
      if (cmdValue && typeof cmdValue === "object") {
        const c = cmdValue as { description?: unknown; suggested_key?: unknown };
        if (typeof c.description === "string") cmd.description = resolveMessageText(c.description, messages);
        if (c.suggested_key && typeof c.suggested_key === "object") {
          const sk = c.suggested_key as Record<string, unknown>;
          const shortcut = asString(sk.default) ?? asString(sk.mac) ?? asString(sk.linux) ?? asString(sk.chromeos);
          if (shortcut && shortcut.toLowerCase() !== "mediaplaypause") cmd.shortcut = shortcut;
        }
      }
      commands.push(cmd);
    }
  }

  const manifest: NormalizedManifest = {
    manifestVersion: manifestVersion ?? 3,
    name: resolvedName || "Unnamed extension",
    shortName,
    version,
    description,
    defaultLocale: loaded.locale ?? defaultLocale,
    icons,
    permissions: apiPermissions,
    optionalPermissions,
    hostPermissions,
    optionalHostPermissions,
    contentScripts,
    background,
    popup,
    optionsPage,
    action,
    webAccessibleResources,
    declarativeNetRequest: { ruleResources: dnrResources },
    commands,
    messages,
    minimumChromeVersion: asString(rawManifest.minimum_chrome_version),
    homepageUrl: asString(rawManifest.homepage_url),
    originalManifestVersion: Number.isFinite(originalManifestVersion) ? originalManifestVersion : 0,
  };

  return { manifest, warnings, errors, defaultLocale: loaded.locale ?? defaultLocale };
}

/** Choose the best icon path from a normalized manifest (largest available). */
export function pickIconPath(manifest: Pick<NormalizedManifest, "icons">): string | undefined {
  const sizes = Object.keys(manifest.icons)
    .map((s) => Number(s))
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => a - b);
  // Prefer 128, then 48, then the largest <= 128, then the largest overall.
  const bySize = (n: number) => manifest.icons[String(n)];
  return bySize(128) ?? bySize(48) ?? bySize(32) ?? bySize(16) ?? (sizes.length ? manifest.icons[String(sizes[sizes.length - 1])] : undefined);
}
