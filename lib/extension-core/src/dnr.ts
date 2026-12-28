// Compiles Chrome declarativeNetRequest static rulesets into the compact
// structure enforced by the service-worker matcher (extensions-sw.js).
//
// Supported: block, allow, allowAllRequests (treated as allow), urlFilter,
// regexFilter, requestDomains, excludedRequestDomains, initiatorDomains,
// excludedInitiatorDomains, resourceTypes, excludedResourceTypes, domainType,
// requestMethods, isUrlFilterCaseSensitive.
// Skipped (counted in stats + surfaced as compatibility warnings): redirect,
// modifyHeaders, upgradeScheme, per-tab rules (tabIds) and unknown conditions.

import type {
  BundleFile,
  CompiledDnrRule,
  CompiledRuleSet,
  DnrRuleStats,
  NormalizedDnrResource,
} from "./types";
import { fileText } from "./types";

export const MAX_DNR_RULES_PER_EXTENSION = 120_000;
export const MAX_DNR_REGEX_RULES = 1_000;
export const MAX_DNR_REGEX_LENGTH = 512;

const KNOWN_RESOURCE_TYPES = new Set([
  "main_frame",
  "sub_frame",
  "stylesheet",
  "script",
  "image",
  "font",
  "object",
  "xmlhttprequest",
  "ping",
  "csp_report",
  "media",
  "websocket",
  "webbrowser",
  "other",
]);

const CONDITION_KEYS = new Set([
  "urlFilter",
  "regexFilter",
  "requestDomains",
  "excludedRequestDomains",
  "initiatorDomains",
  "excludedInitiatorDomains",
  "resourceTypes",
  "excludedResourceTypes",
  "domainType",
  "requestMethods",
  "isUrlFilterCaseSensitive",
]);

function escapeRegexLiteral(ch: string): string {
  return /[\\^$.*+?()[\]{}|/]/.test(ch) ? "\\" + ch : ch;
}

/**
 * Convert a Chrome DNR `urlFilter` (without leading `||`) into a regex source
 * matching the URL (or the post-host tail when `tail` is true).
 *
 * Chrome syntax:
 *   `*`   wildcard (any characters)
 *   `^`   separator: any character except a letter, digit, `_`, `-`, `.`, `%`,
 *         or the end of the URL
 *   `|`   anchor at the start/end (handled by the caller)
 *   `\`   escapes the next character
 */
export function urlFilterBodyToRegexSource(body: string, anchoredStart: boolean, anchoredEnd: boolean): string {
  let out = anchoredStart ? "^" : "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "\\" && i + 1 < body.length) {
      out += escapeRegexLiteral(body[++i]);
      continue;
    }
    if (ch === "*") {
      out += ".*";
      continue;
    }
    if (ch === "^") {
      out += "(?:[^A-Za-z0-9_\\-.%]|$)";
      continue;
    }
    out += escapeRegexLiteral(ch);
  }
  if (anchoredEnd) out += "$";
  return out;
}

interface ParsedFilter {
  /** URL host anchor from a `||host` prefix, lowercased. */
  hostAnchor?: string;
  /** Tail matcher for host-anchored filters. */
  tail?: { t: 1 | 2; m: string };
  /** Full-URL matcher when there is no host anchor. */
  url?: { u: 1 | 2 | 3; ur: string };
}

const DOMAIN_CHAR = /[A-Za-z0-9.-]/;

export function parseUrlFilter(raw: string, caseSensitive: boolean): ParsedFilter | null {
  let s = raw;
  if (typeof s !== "string" || s.length === 0) return null;
  if (s.length > 2000) return null;

  let domainAnchor = false;
  let startAnchor = false;
  let endAnchor = false;

  // Trailing unescaped `|` is an end anchor.
  if (s.endsWith("|")) {
    let backslashes = 0;
    for (let i = s.length - 2; i >= 0 && s[i] === "\\"; i--) backslashes++;
    if (backslashes % 2 === 0) {
      endAnchor = true;
      s = s.slice(0, -1);
    }
  }
  if (s.startsWith("||")) {
    domainAnchor = true;
    s = s.slice(2);
  } else if (s.startsWith("|")) {
    startAnchor = true;
    s = s.slice(1);
  }
  if (!s) return null;

  if (domainAnchor) {
    let hostEnd = 0;
    while (hostEnd < s.length && DOMAIN_CHAR.test(s[hostEnd])) hostEnd++;
    const hostPart = s.slice(0, hostEnd);
    const hostValid =
      hostPart.length > 0 && !hostPart.startsWith(".") && !hostPart.endsWith(".") && !hostPart.includes("..");
    const next = s[hostEnd] ?? "";
    if (
      hostValid &&
      (next === "" || next === "^" || next === "/" || next === "?" || next === "#" || next === ":" || next === "%")
    ) {
      const host = hostPart.toLowerCase();
      const rest = s.slice(hostEnd);
      if (rest === "") {
        if (endAnchor) return { hostAnchor: host, tail: { t: 1, m: "^$" } };
        return { hostAnchor: host };
      }
      if (rest === "^" && !endAnchor) return { hostAnchor: host };
      // The domain anchor forces the match to start right after the hostname,
      // so the tail is always anchored at its start. `^` stays in the pattern
      // so the host/path separator is verified against the actual URL tail.
      const regex = urlFilterBodyToRegexSource(rest, true, endAnchor);
      return { hostAnchor: host, tail: { t: 1, m: regex } };
    }
    // Wildcard or unusual host after `||` (e.g. `||estaticos.*/path`,
    // `||cdn.*.example.com/x`, `||viafoura.`): compile the whole body into a
    // full-URL regex anchored at a domain-label boundary.
    const body = urlFilterBodyToRegexSource(s, false, endAnchor);
    return { url: { u: 2, ur: "^(?:[a-z][a-z0-9+.\\-]*:)?//(?:[^/?#]*\\.)?" + body } };
  }

  const hasSpecial = /[*^]/.test(s.replace(/\\./g, ""));
  if (!hasSpecial && !startAnchor && !endAnchor) {
    return { url: { u: 1, ur: caseSensitive ? s : s.toLowerCase() } };
  }
  const regex = urlFilterBodyToRegexSource(s, startAnchor, endAnchor);
  return { url: { u: 2, ur: regex } };
}

function asStringArray(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !item) return null;
    out.push(item);
  }
  return out;
}

function normalizeDomains(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) return null;
    let d = item.trim().toLowerCase();
    if (d.startsWith("*.")) d = d.slice(2);
    d = d.replace(/^\.+/, "").replace(/\.+$/, "");
    if (!d || /[\s/\\]/.test(d)) return null;
    if (!seen.has(d)) {
      seen.add(d);
      out.push(d);
    }
  }
  return out;
}

interface RuleCompileResult {
  rule?: CompiledDnrRule;
  skipReason?: { kind: "action" | "condition"; detail: string };
  /** True when the rule's URL matcher came from `regexFilter` (counts against the regex cap). */
  isRegexFilter?: boolean;
}

function compileRule(raw: unknown): RuleCompileResult {
  if (!raw || typeof raw !== "object") {
    return { skipReason: { kind: "condition", detail: "malformed" } };
  }
  const r = raw as {
    priority?: unknown;
    action?: { type?: unknown };
    condition?: Record<string, unknown>;
  };
  const actionType = r.action && typeof r.action.type === "string" ? r.action.type : "";
  let allow: 0 | 1;
  if (actionType === "block") allow = 0;
  else if (actionType === "allow" || actionType === "allowAllRequests") allow = 1;
  else return { skipReason: { kind: "action", detail: actionType || "missing" } };

  const cond = r.condition;
  if (!cond || typeof cond !== "object" || Array.isArray(cond)) {
    return { skipReason: { kind: "condition", detail: "missing_condition" } };
  }

  for (const key of Object.keys(cond)) {
    if (!CONDITION_KEYS.has(key)) {
      return { skipReason: { kind: "condition", detail: key } };
    }
  }

  const urlFilter = cond.urlFilter;
  const regexFilter = cond.regexFilter;
  if (urlFilter !== undefined && typeof urlFilter !== "string") {
    return { skipReason: { kind: "condition", detail: "invalid_urlFilter" } };
  }
  if (regexFilter !== undefined && typeof regexFilter !== "string") {
    return { skipReason: { kind: "condition", detail: "invalid_regexFilter" } };
  }
  if (urlFilter !== undefined && regexFilter !== undefined) {
    return { skipReason: { kind: "condition", detail: "both_filters" } };
  }

  const caseSensitive = cond.isUrlFilterCaseSensitive === true;

  const requestDomains = normalizeDomains(cond.requestDomains);
  const excludedRequestDomains = normalizeDomains(cond.excludedRequestDomains);
  const initiatorDomains = normalizeDomains(cond.initiatorDomains);
  const excludedInitiatorDomains = normalizeDomains(cond.excludedInitiatorDomains);
  if (!requestDomains || !excludedRequestDomains || !initiatorDomains || !excludedInitiatorDomains) {
    return { skipReason: { kind: "condition", detail: "invalid_domains" } };
  }
  if (cond.requestDomains !== undefined && requestDomains.length === 0) {
    return { skipReason: { kind: "condition", detail: "empty_requestDomains" } };
  }

  const resourceTypes = asStringArray(cond.resourceTypes);
  const excludedResourceTypes = asStringArray(cond.excludedResourceTypes);
  if (!resourceTypes || !excludedResourceTypes) {
    return { skipReason: { kind: "condition", detail: "invalid_resourceTypes" } };
  }
  let resourceList: string[] | undefined;
  if (cond.resourceTypes !== undefined) {
    resourceList = resourceTypes.filter((t) => KNOWN_RESOURCE_TYPES.has(t));
    if (resourceList.length === 0) {
      return { skipReason: { kind: "condition", detail: "empty_resourceTypes" } };
    }
  }
  let excludedResourceList: string[] | undefined;
  if (cond.excludedResourceTypes !== undefined) {
    excludedResourceList = excludedResourceTypes.filter((t) => KNOWN_RESOURCE_TYPES.has(t));
    if (excludedResourceList.length === 0) excludedResourceList = undefined;
  }

  let dt: 1 | 2 | undefined;
  if (cond.domainType !== undefined) {
    if (cond.domainType === "firstParty") dt = 1;
    else if (cond.domainType === "thirdParty") dt = 2;
    else return { skipReason: { kind: "condition", detail: "invalid_domainType" } };
  }

  let methods: string[] | undefined;
  if (cond.requestMethods !== undefined) {
    const rawMethods = asStringArray(cond.requestMethods);
    if (!rawMethods || rawMethods.length === 0) {
      return { skipReason: { kind: "condition", detail: "invalid_requestMethods" } };
    }
    methods = rawMethods.map((m) => m.toLowerCase());
  }

  const rule: CompiledDnrRule = { a: allow, p: 1 };
  const priority = typeof r.priority === "number" && Number.isFinite(r.priority) ? Math.floor(r.priority) : 1;
  rule.p = Math.max(1, Math.min(2_147_483_647, priority));
  if (caseSensitive) rule.cs = 1;
  if (initiatorDomains.length > 0) rule.i = initiatorDomains;
  if (excludedInitiatorDomains.length > 0) rule.xi = excludedInitiatorDomains;
  if (requestDomains.length > 0) rule.d = requestDomains;
  if (excludedRequestDomains.length > 0) rule.xd = excludedRequestDomains;
  if (resourceList) rule.r = resourceList;
  if (excludedResourceList) rule.xr = excludedResourceList;
  if (dt) rule.dt = dt;
  if (methods) rule.meth = methods;

  if (typeof regexFilter === "string") {
    if (regexFilter.length === 0 || regexFilter.length > MAX_DNR_REGEX_LENGTH) {
      return { skipReason: { kind: "condition", detail: "regexFilter_too_long" } };
    }
    try {
      new RegExp(regexFilter, caseSensitive ? "" : "i");
    } catch {
      return { skipReason: { kind: "condition", detail: "invalid_regexFilter" } };
    }
    rule.u = 2;
    rule.ur = regexFilter;
    return { rule, isRegexFilter: true };
  }

  if (typeof urlFilter === "string") {
    const parsed = parseUrlFilter(urlFilter, caseSensitive);
    if (!parsed) return { skipReason: { kind: "condition", detail: "invalid_urlFilter" } };
    if (parsed.hostAnchor) {
      rule.h = parsed.hostAnchor;
      if (parsed.tail) {
        rule.t = parsed.tail.t;
        rule.m = parsed.tail.m;
      }
      return { rule };
    }
    if (parsed.url) {
      rule.u = parsed.url.u;
      rule.ur = parsed.url.ur;
      return { rule };
    }
    return { skipReason: { kind: "condition", detail: "invalid_urlFilter" } };
  }

  // No URL filter: requestDomains (validated above) or generic (initiator-only).
  return { rule };
}

export interface DnrCompileResult {
  ruleSet: CompiledRuleSet | undefined;
  warnings: string[];
  stats: DnrRuleStats;
}

function emptyStats(): DnrRuleStats {
  return {
    total: 0,
    compiled: 0,
    skipped: 0,
    skippedByAction: {},
    skippedByCondition: {},
  };
}

function recordSkip(stats: DnrRuleStats, result: RuleCompileResult): void {
  stats.skipped++;
  const reason = result.skipReason ?? { kind: "condition", detail: "unknown" };
  if (reason.kind === "action") {
    stats.skippedByAction[reason.detail] = (stats.skippedByAction[reason.detail] ?? 0) + 1;
  } else {
    stats.skippedByCondition[reason.detail] = (stats.skippedByCondition[reason.detail] ?? 0) + 1;
  }
}

/** Build the indexable rule set consumed by the service-worker matcher. */
export function buildCompiledRuleSet(rules: CompiledDnrRule[], stats: DnrRuleStats): CompiledRuleSet | undefined {
  if (rules.length === 0) return undefined;
  const hostIndex: Record<string, number[]> = Object.create(null) as Record<string, number[]>;
  const initiatorIndex: Record<string, number[]> = Object.create(null) as Record<string, number[]>;
  const generic: number[] = [];
  const addIndex = (index: Record<string, number[]>, host: string, idx: number) => {
    const key = host.toLowerCase();
    let list = index[key];
    if (!list) {
      list = [];
      index[key] = list;
    }
    list.push(idx);
  };
  rules.forEach((rule, idx) => {
    if (rule.h) {
      addIndex(hostIndex, rule.h, idx);
    } else if (rule.d && rule.d.length > 0) {
      for (const domain of rule.d) addIndex(hostIndex, domain, idx);
    } else if (rule.i && rule.i.length > 0) {
      for (const domain of rule.i) addIndex(initiatorIndex, domain, idx);
    } else {
      generic.push(idx);
    }
  });
  return { v: 1, rules, hostIndex, initiatorIndex, generic, stats };
}

/**
 * Compile an in-memory list of Chrome DNR rule objects (for example
 * `chrome.declarativeNetRequest.updateDynamicRules`). Uses the same rule
 * compiler and caps as packaged rulesets.
 */
export function compileDnrRuleList(rawRules: unknown[]): DnrCompileResult {
  const stats = emptyStats();
  const rules: CompiledDnrRule[] = [];
  let regexRules = 0;
  let timedOut = false;
  for (const rawRule of rawRules) {
    if (rules.length >= MAX_DNR_RULES_PER_EXTENSION) {
      timedOut = true;
      break;
    }
    stats.total++;
    const result = compileRule(rawRule);
    if (!result.rule) {
      recordSkip(stats, result);
      continue;
    }
    if (result.isRegexFilter) {
      if (regexRules >= MAX_DNR_REGEX_RULES) {
        stats.skipped++;
        stats.skippedByCondition.too_many_regex = (stats.skippedByCondition.too_many_regex ?? 0) + 1;
        continue;
      }
      regexRules++;
    }
    rules.push(result.rule);
    stats.compiled++;
  }
  const warnings: string[] = [];
  if (timedOut) {
    warnings.push(`DNR rule cap reached (${MAX_DNR_RULES_PER_EXTENSION} rules); remaining rules were ignored.`);
  }
  const skippedActions = Object.entries(stats.skippedByAction)
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1]);
  if (skippedActions.length > 0) {
    warnings.push(
      `Unsupported DNR actions skipped: ${skippedActions.map(([type, count]) => `${type} (${count})`).join(", ")}.`,
    );
  }
  const skippedConditions = Object.entries(stats.skippedByCondition)
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1]);
  if (skippedConditions.length > 0) {
    warnings.push(
      `Unsupported DNR conditions skipped: ${skippedConditions.map(([type, count]) => `${type} (${count})`).join(", ")}.`,
    );
  }
  return { ruleSet: buildCompiledRuleSet(rules, stats), warnings, stats };
}

export function compileDnrRules(
  resources: NormalizedDnrResource[],
  files: Record<string, BundleFile>,
): DnrCompileResult {
  const stats: DnrRuleStats = {
    total: 0,
    compiled: 0,
    skipped: 0,
    skippedByAction: {},
    skippedByCondition: {},
  };
  const warnings: string[] = [];
  const rules: CompiledDnrRule[] = [];
  const hostIndex: Record<string, number[]> = Object.create(null) as Record<string, number[]>;
  const initiatorIndex: Record<string, number[]> = Object.create(null) as Record<string, number[]>;
  const generic: number[] = [];
  let regexRules = 0;
  let timedOut = false;

  const addIndex = (index: Record<string, number[]>, host: string, idx: number) => {
    const key = host.toLowerCase();
    let list = index[key];
    if (!list) {
      list = [];
      index[key] = list;
    }
    list.push(idx);
  };

  for (const resource of resources) {
    if (!resource.enabled) continue;
    const file = files[resource.path];
    if (!file) {
      warnings.push(`DNR ruleset file is missing: ${resource.path}`);
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(fileText(file));
    } catch {
      warnings.push(`DNR ruleset is not valid JSON: ${resource.path}`);
      continue;
    }
    if (!Array.isArray(parsed)) {
      warnings.push(`DNR ruleset is not an array: ${resource.path}`);
      continue;
    }
    for (const rawRule of parsed) {
      if (rules.length >= MAX_DNR_RULES_PER_EXTENSION) {
        timedOut = true;
        break;
      }
      stats.total++;
      const result = compileRule(rawRule);
      if (!result.rule) {
        stats.skipped++;
        const reason = result.skipReason ?? { kind: "condition", detail: "unknown" };
        if (reason.kind === "action") {
          stats.skippedByAction[reason.detail] = (stats.skippedByAction[reason.detail] ?? 0) + 1;
        } else {
          stats.skippedByCondition[reason.detail] = (stats.skippedByCondition[reason.detail] ?? 0) + 1;
        }
        continue;
      }
      const rule = result.rule;
      // Only regexFilter rules count against Chrome's regex rule cap; urlFilter
      // patterns containing wildcards are compiled to regexes internally but
      // are not limited by MAX_DNR_REGEX_RULES.
      if (result.isRegexFilter) {
        if (regexRules >= MAX_DNR_REGEX_RULES) {
          stats.skipped++;
          stats.skippedByCondition.too_many_regex = (stats.skippedByCondition.too_many_regex ?? 0) + 1;
          continue;
        }
        regexRules++;
      }

      const idx = rules.length;
      rules.push(rule);
      stats.compiled++;
      if (rule.h) {
        addIndex(hostIndex, rule.h, idx);
      } else if (rule.d && rule.d.length > 0) {
        // requestDomains constrains the request host, so the rule can be looked
        // up through the request hostname index regardless of its URL matcher.
        for (const domain of rule.d) addIndex(hostIndex, domain, idx);
      } else if (rule.i && rule.i.length > 0) {
        // Initiator-only rules are looked up through the initiating page's host.
        for (const domain of rule.i) addIndex(initiatorIndex, domain, idx);
      } else {
        generic.push(idx);
      }
    }
    if (timedOut) break;
  }

  if (timedOut) {
    warnings.push(`DNR rule cap reached (${MAX_DNR_RULES_PER_EXTENSION} rules); remaining rules were ignored.`);
  }
  const skippedActions = Object.entries(stats.skippedByAction)
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1]);
  if (skippedActions.length > 0) {
    warnings.push(
      `Unsupported DNR actions skipped: ${skippedActions.map(([type, count]) => `${type} (${count})`).join(", ")}.`,
    );
  }
  const skippedConditions = Object.entries(stats.skippedByCondition)
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1]);
  if (skippedConditions.length > 0) {
    warnings.push(
      `Unsupported DNR conditions skipped: ${skippedConditions.map(([type, count]) => `${type} (${count})`).join(", ")}.`,
    );
  }
  return {
    ruleSet: buildCompiledRuleSet(rules, stats),
    warnings,
    stats,
  };
}
