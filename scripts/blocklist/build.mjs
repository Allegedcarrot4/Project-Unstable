// Builds the easylist-backed blocklist rules used by the service workers.
//
//   node scripts/blocklist/build.mjs
//   EASYLIST_URL=https://... node scripts/blocklist/build.mjs
//
// Fetches an Adblock-Plus-format blocklist (default: easylist), parses it, and
// emits `artifacts/app/public/blocklist-rules.js`. The service workers load
// that file via importScripts and replace their hardcoded AD_HOST_SET /
// AD_PATH_REGEXES with the parsed rules.
//
// Supported (subset of Adblock Plus filter syntax):
//   ||example.com^             block domain + subdomains
//   ||example.com/foo^         block domain + path prefix
//   /regex/                    regex match against the full URL
//   plain text                 substring match against host + path
//   @@||example.com^           exception (never block)
//   @@/regex/                  exception regex
//   example.com##.ad-banner    element hiding (domain-scoped)
//   ##.ad-banner               element hiding (global)
//   $domain=...|~...           domain restriction (include / ~exclude)
// Unsupported rules (regex with :has/:contains, $type, $third-party, ...) are
// skipped so the parser never crashes on a malformed line.

import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const outFile = path.join(repoRoot, "artifacts", "app", "public", "blocklist-rules.js");
const EASYLIST_URL = process.env.EASYLIST_URL || "https://easylist.to/easylist/easylist.txt";

const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;

function escapeRegExp(s) {
  return s.replace(/[.\\+*?[^]$(){}=!<>|:-]/g, "\\$&");
}

// Parse the `$option1,key=val,~flag` portion of a filter.
// Returns { rest: filterWithoutOptions, options } or { rest: null } on garbage.
function splitOptions(rule) {
  const dollar = rule.lastIndexOf("$");
  if (dollar === -1) return { rest: rule, options: {} };
  const rest = rule.slice(0, dollar);
  const opts = {};
  for (const part of rule.slice(dollar + 1).split(",")) {
    if (!part) continue;
    if (part.startsWith("~")) {
      opts[part.slice(1)] = false;
    } else if (part.includes("=")) {
      const [k, ...v] = part.split("=");
      opts[k] = v.join("=");
    } else {
      opts[part] = true;
    }
  }
  return { rest, options: opts };
}

// Parse a `domain=a.com|~b.com|c.com` option into include/exclude hostname sets.
function parseDomainOption(value) {
  const include = new Set();
  const exclude = new Set();
  if (!value) return { include, exclude };
  for (const token of String(value).split("|")) {
    const t = token.trim().toLowerCase();
    if (!t) continue;
    if (t.startsWith("~")) exclude.add(t.slice(1));
    else include.add(t);
  }
  return { include, exclude };
}

// Does the URL hostname satisfy a domain option? (undefined option = always true)
function domainAllowed(hostname, options) {
  const d = options.domain;
  if (!d) return true;
  const h = hostname.toLowerCase();
  const matches = (doms) => {
    for (const d2 of doms) {
      if (h === d2 || h.endsWith("." + d2)) return true;
    }
    return false;
  };
  if (d.exclude && matches(d.exclude)) return false;
  if (d.include && !matches(d.include)) return false;
  return true;
}

// Convert an element-hiding selector (the part after ##) into plain CSS.
// Returns null for selectors Adblock Plus extends beyond CSS (:has, :contains,
// :xpath, :matches, :abp-properties, ...) since we inject a <style> tag.
function selectorToCss(selector) {
  const s = selector.trim();
  if (!s) return null;
  // Reject selectors that need JS evaluation.
  if (/:(has|contains|xpath|matches|abp-properties|-abp-has|-abp-contains)/i.test(s)) return null;
  // `###id`  ->  #[id]
  // `##.class` is already handled by split; here s starts right after ## or ###
  let css = s;
  if (css.startsWith("#")) {
    // `###foo` means id=foo; a single leading # was already consumed as part of `##`
    css = "#" + css.slice(1);
  }
  return css + " { display: none !important; }";
}

function hostRegexSource(host) {
  return "^(?:https?:\\/\\/)?" + "(?:[^\\/]+\\.)?" + escapeRegExp(host) + "(?:\\/|$)";
}

function pathRuleSource(host, pathPrefix) {
  return "^(?:https?:\\/\\/)?(?:[^\\/]+\\.)?" + escapeRegExp(host) + "\\/" +
    escapeRegExp(pathPrefix.slice(1)) + "(?:[/?#]|$)";
}

function domainOptJs(value) {
  const d = parseDomainOption(value);
  if (!d.include.size && !d.exclude.size) return "";
  const inc = [...d.include].map((h) => "'" + h.replace(/'/g, "\\'") + "'").join(",");
  const exc = [...d.exclude].map((h) => "'" + h.replace(/'/g, "\\'") + "'").join(",");
  return ",{domain:{include:[" + inc + "],exclude:[" + exc + "]}}";
}

function entryToJs(entry) {
  return `{host:${JSON.stringify(entry.host)},re:${JSON.stringify(entry.reSource)}}` + domainOptJs(entry.options.domain);
}

function substringEntryToJs(entry) {
  return `{sub:${JSON.stringify(entry.sub)},anchoredStart:${entry.anchoredStart},anchoredEnd:${entry.anchoredEnd}}` + domainOptJs(entry.options.domain);
}

function regexEntryToJs(entry) {
  return `{source:${JSON.stringify(entry.source)},flags:${JSON.stringify(entry.flags)}}` + domainOptJs(entry.options.domain);
}

function generateRulesJs(r) {
  const lines = [];
  lines.push("// AUTO-GENERATED by scripts/blocklist/build.mjs — do not edit by hand.");
  lines.push("// Regenerates on every deploy to track easylist updates.");
  lines.push("// Loaded by service workers via importScripts(); assigns to self.*");
  lines.push("");
  lines.push("self.BLOCK_HOSTNAMES = new Set([" + r.blockHostnames.map((h) => JSON.stringify(h)).join(",") + "]);");
  lines.push("");
  lines.push("self.BLOCK_PATH_RULES = [" + r.blockPathRules.map(entryToJs).join(",") + "];");
  lines.push("");
  lines.push("self.BLOCK_SUBSTRINGS = [" + r.blockSubstrings.map(substringEntryToJs).join(",") + "];");
  lines.push("");
  lines.push("self.BLOCK_REGEXES = [" + r.blockRegexes.map(regexEntryToJs).join(",") + "];");
  lines.push("");
  lines.push("self.EXCEPTION_HOSTNAMES = new Set([" + r.exceptionHostnames.map((h) => JSON.stringify(h)).join(",") + "]);");
  lines.push("");
  lines.push("self.EXCEPTION_PATH_RULES = [" + r.exceptionPathRules.map(entryToJs).join(",") + "];");
  lines.push("");
  lines.push("self.EXCEPTION_REGEXES = [" + r.exceptionRegexes.map(regexEntryToJs).join(",") + "];");
  lines.push("");
  lines.push("self.EXCEPTION_SUBSTRINGS = [" + r.exceptionSubstrings.map(substringEntryToJs).join(",") + "];");
  lines.push("");
  lines.push("self.ELEMENT_GLOBAL = " + JSON.stringify(r.elementGlobal) + ";");
  lines.push("");
  const domains = Object.keys(r.elementByDomain).sort();
  const domainEntries = domains.map((d) => {
    const css = r.elementByDomain[d].join("\n");
    return JSON.stringify(d) + ":" + JSON.stringify(css);
  });
  lines.push("self.ELEMENT_BY_DOMAIN = {" + domainEntries.join(",") + "};");
  lines.push("");
  return lines.join("\n") + "\n";
}

async function main() {
  console.log(`Fetching blocklist from ${EASYLIST_URL}`);
  const res = await fetch(EASYLIST_URL, { headers: { "user-agent": "Unstable/blocklist-builder" } });
  if (!res.ok) throw new Error(`Failed to fetch blocklist: ${res.status} ${res.statusText}`);
  const text = await res.text();

  const blockHostnames = new Set();
  const blockPathRules = [];   // { host, reSource: string, options }
  const blockSubstrings = [];
  const blockRegexes = [];
  const exceptionHostnames = new Set();
  const exceptionPathRules = [];  // { host, reSource: string, options } (from ||host/path^)
  const exceptionRegexes = [];
  const exceptionSubstrings = []; // { sub, anchoredStart, anchoredEnd, options } (from @@plain)
  const elementGlobal = [];
  const elementByDomain = {};

  let total = 0;
  let parsed = 0;
  let skipped = 0;

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("!") || line.startsWith("[")) continue;
    total++;

    let rule = line;
    let isException = false;
    if (rule.startsWith("@@")) {
      isException = true;
      rule = rule.slice(2).trim();
      if (!rule) { skipped++; continue; }
    }

    const { rest, options } = splitOptions(rule);
    rule = rest;
    if (!rule) { skipped++; continue; }

    // Element hiding: ...##selector or ##selector
    const elemIdx = rule.indexOf("##");
    if (elemIdx !== -1) {
      let domainPart = "";
      let selector = "";
      if (elemIdx === 0) {
        selector = rule.slice(2);
      } else {
        domainPart = rule.slice(0, elemIdx);
        selector = rule.slice(elemIdx + 2);
      }
      const css = selectorToCss(selector);
      if (!css) { skipped++; continue; }
      if (isException) { skipped++; continue; } // element-hiding exceptions: ignore
      if (domainPart) {
        const domains = domainPart.split("|");
        for (const d of domains) {
          const dh = d.trim().toLowerCase();
          if (!dh || !DOMAIN_RE.test(dh)) continue;
          (elementByDomain[dh] = elementByDomain[dh] || []).push(css);
        }
      } else {
        elementGlobal.push(css);
      }
      parsed++;
      continue;
    }

    // Regex rule: /body/ (options already stripped)
    if (rule.startsWith("/") && rule.length > 1 && rule.endsWith("/")) {
      const body = rule.slice(1, -1);
      try {
        const re = new RegExp(body);
        const entry = { source: body, flags: re.flags, options };
        if (isException) exceptionRegexes.push(entry);
        else blockRegexes.push(entry);
      } catch { skipped++; }
      parsed++;
      continue;
    }

    // Anchor to start of host: ||host^  or  ||host/path^
    if (rule.startsWith("||")) {
      let body = rule.slice(2);
      const caret = body.indexOf("^");
      const anchored = caret === -1 ? body : body.slice(0, caret);
      if (!anchored) { skipped++; continue; }

      const slash = anchored.indexOf("/");
      if (slash === -1) {
        const host = anchored.toLowerCase();
        if (!DOMAIN_RE.test(host)) { skipped++; continue; }
        const target = isException ? exceptionHostnames : blockHostnames;
        target.add(host);
      } else {
        const host = anchored.slice(0, slash).toLowerCase();
        const pathPrefix = anchored.slice(slash); // includes leading /
        if (!host || !DOMAIN_RE.test(host)) { skipped++; continue; }
        const entry = {
          host,
          reSource: pathRuleSource(host, pathPrefix),
          options,
        };
        if (isException) exceptionPathRules.push(entry);
        else blockPathRules.push(entry);
      }
      parsed++;
      continue;
    }

    // Leading `|` anchors to start of URL; trailing `|` anchors to end.
    let anchoredStart = false;
    if (rule.startsWith("|")) { anchoredStart = true; rule = rule.slice(1); }
    let anchoredEnd = false;
    if (rule.endsWith("|")) { anchoredEnd = true; rule = rule.slice(0, -1); }
    if (!rule) { skipped++; continue; }

    // Substring rule: match against hostname + pathname.
    const entry = { sub: rule.toLowerCase(), anchoredStart, anchoredEnd, options };
    if (isException) exceptionSubstrings.push(entry);
    else blockSubstrings.push(entry);
    parsed++;
  }

  const rulesJs = generateRulesJs({
    blockHostnames: [...blockHostnames].sort(),
    blockPathRules,
    blockSubstrings,
    blockRegexes,
    exceptionHostnames: [...exceptionHostnames].sort(),
    exceptionPathRules,
    exceptionRegexes,
    exceptionSubstrings,
    elementGlobal: elementGlobal.join("\n"),
    elementByDomain,
  });

  await mkdir(path.dirname(outFile), { recursive: true });
  await writeFile(outFile, rulesJs);
  const hash = createHash("sha256").update(rulesJs).digest("hex").slice(0, 12);

  console.log(`Blocklist built:`);
  console.log(`  total lines considered: ${total}`);
  console.log(`  parsed: ${parsed}  skipped: ${skipped}`);
  console.log(`  block hostnames: ${blockHostnames.size}`);
  console.log(`  block path rules: ${blockPathRules.length}`);
  console.log(`  block substrings: ${blockSubstrings.length}`);
  console.log(`  block regexes: ${blockRegexes.length}`);
  console.log(`  exception hostnames: ${exceptionHostnames.size}`);
  console.log(`  exception path rules: ${exceptionPathRules.length}`);
  console.log(`  exception regexes: ${exceptionRegexes.length}`);
  console.log(`  element-hiding global: ${elementGlobal.length} rules`);
  console.log(`  element-hiding domains: ${Object.keys(elementByDomain).length}`);
  console.log(`  written: ${path.relative(repoRoot, outFile)} (sha256 ${hash})`);
}

main().catch((err) => {
  console.error("blocklist build failed:", err);
  process.exit(1);
});
