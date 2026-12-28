// Assertion tests for @workspace/extension-core.
// Run with: pnpm --filter @workspace/extension-core test
import assert from "node:assert/strict";
import { zipSync, strToU8 } from "fflate";
import {
  base64ToBytes,
  bytesToBase64,
  bytesToBundleFile,
  buildExtensionBundle,
  compileDnrRules,
  contentScriptMatches,
  crxToZip,
  fileText,
  findManifestRoot,
  hostMatchesDomain,
  isCrx,
  isZip,
  looksLikeText,
  matchPattern,
  normalizeManifest,
  parseMatchPattern,
  parseUrlFilter,
  readCrxInfo,
  sanitizeArchivePath,
  siteOfHost,
  unpackExtensionArchive,
  unzipArchive,
  validateForgeFiles,
  type CompiledDnrRule,
  type CompiledRuleSet,
  type NormalizedDnrResource,
  type BundleFile,
} from "../src/index.ts";
import { hostMatchesAnyDomain } from "../src/match.ts";

let passed = 0;
function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log(`  ok - ${name}`);
    })
    .catch((err) => {
      console.error(`  FAIL - ${name}`);
      console.error(err);
      process.exitCode = 1;
    });
}

function makeZip(files: Record<string, string | Uint8Array>): Uint8Array {
  const input: Record<string, Uint8Array> = {};
  for (const [name, content] of Object.entries(files)) {
    input[name] = typeof content === "string" ? strToU8(content) : content;
  }
  return zipSync(input);
}

function makeCrx(version: 2 | 3, zip: Uint8Array): Uint8Array {
  if (version === 2) {
    const key = new Uint8Array([1, 2, 3, 4]);
    const sig = new Uint8Array([5, 6, 7]);
    const out = new Uint8Array(16 + key.length + sig.length + zip.length);
    const view = new DataView(out.buffer);
    out.set([0x43, 0x72, 0x32, 0x34], 0);
    view.setUint32(4, 2, true);
    view.setUint32(8, key.length, true);
    view.setUint32(12, sig.length, true);
    out.set(key, 16);
    out.set(sig, 16 + key.length);
    out.set(zip, 16 + key.length + sig.length);
    return out;
  }
  const header = new Uint8Array([0x0a, 0x02, 0x08, 0x03]);
  const out = new Uint8Array(12 + header.length + zip.length);
  const view = new DataView(out.buffer);
  out.set([0x43, 0x72, 0x32, 0x34], 0);
  view.setUint32(4, 3, true);
  view.setUint32(8, header.length, true);
  out.set(header, 12);
  out.set(zip, 12 + header.length);
  return out;
}

// ── Reference DNR matcher (mirrors the service worker matcher contract) ─────
interface MatchCtx {
  url: string;
  host: string;
  tail: string;
  initiatorHost: string | null;
  resourceType: string;
  method: string;
  firstParty: boolean;
}

function ruleMatches(rule: CompiledDnrRule, ctx: MatchCtx): boolean {
  if (rule.i && (!ctx.initiatorHost || !hostMatchesAnyDomain(ctx.initiatorHost, rule.i))) return false;
  if (rule.xi && ctx.initiatorHost && hostMatchesAnyDomain(ctx.initiatorHost, rule.xi)) return false;
  if (rule.d && !hostMatchesAnyDomain(ctx.host, rule.d)) return false;
  if (rule.xd && hostMatchesAnyDomain(ctx.host, rule.xd)) return false;
  if (rule.h) {
    if (!hostMatchesDomain(ctx.host, rule.h)) return false;
    if (rule.m !== undefined) {
      if (rule.t === 2) {
        const hay = rule.cs ? ctx.tail : ctx.tail.toLowerCase();
        if (!hay.includes(rule.m)) return false;
      } else {
        const re = new RegExp(rule.m, rule.cs ? "" : "i");
        if (!re.test(ctx.tail)) return false;
      }
    }
  }
  if (rule.u !== undefined) {
    if (rule.u === 1) {
      const hay = rule.cs ? ctx.url : ctx.url.toLowerCase();
      if (!hay.includes(rule.ur ?? "")) return false;
    } else if (rule.u === 2) {
      const re = new RegExp(rule.ur ?? "", rule.cs ? "" : "i");
      if (!re.test(ctx.url)) return false;
    }
  }
  if (rule.r && !rule.r.includes(ctx.resourceType)) return false;
  if (rule.xr && rule.xr.includes(ctx.resourceType)) return false;
  if (rule.dt === 1 && !ctx.firstParty) return false;
  if (rule.dt === 2 && ctx.firstParty) return false;
  if (rule.meth && !(rule.meth as string[]).includes(ctx.method.toLowerCase())) return false;
  return true;
}

function domainsOf(host: string): string[] {
  const parts = host.split(".");
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) out.push(parts.slice(i).join("."));
  return out;
}

function matchRequest(rs: CompiledRuleSet, req: { url: string; initiatorHost?: string | null; resourceType?: string; method?: string }): "block" | "allow" {
  const u = new URL(req.url);
  const ctx: MatchCtx = {
    url: req.url,
    host: u.hostname.toLowerCase(),
    tail: (u.port ? ":" + u.port : "") + u.pathname + u.search,
    initiatorHost: req.initiatorHost ?? null,
    resourceType: req.resourceType ?? "other",
    method: (req.method ?? "get").toLowerCase(),
    firstParty: siteOfHost(u.hostname.toLowerCase()) === siteOfHost((req.initiatorHost ?? u.hostname).toLowerCase()),
  };
  const candidates = new Set<number>(rs.generic);
  for (const d of domainsOf(ctx.host)) {
    const list = rs.hostIndex[d];
    if (list) for (const i of list) candidates.add(i);
  }
  if (ctx.initiatorHost) {
    for (const d of domainsOf(ctx.initiatorHost)) {
      const list = rs.initiatorIndex?.[d];
      if (list) for (const i of list) candidates.add(i);
    }
  }
  let best: CompiledDnrRule | null = null;
  for (const idx of candidates) {
    const rule = rs.rules[idx];
    if (!ruleMatches(rule, ctx)) continue;
    if (!best || rule.p > best.p || (rule.p === best.p && rule.a === 1 && best.a === 0)) best = rule;
  }
  return best && best.a === 0 ? "block" : "allow";
}

async function main() {
  console.log("extension-core tests");

  await test("base64 roundtrip matches Buffer for many lengths", () => {
    for (let len = 0; len <= 300; len++) {
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) bytes[i] = (i * 37 + len * 11) & 255;
      const b64 = bytesToBase64(bytes);
      assert.equal(b64, Buffer.from(bytes).toString("base64"), `len ${len}`);
      const back = base64ToBytes(b64);
      assert.deepEqual(Array.from(back), Array.from(bytes), `roundtrip len ${len}`);
    }
    assert.throws(() => base64ToBytes("abcde"));
    assert.throws(() => base64ToBytes("!!!!"));
  });

  await test("bundle file text/binary classification", () => {
    assert.equal(looksLikeText("a/b.js"), true);
    assert.equal(looksLikeText("a/icon.png"), false);
    const js = bytesToBundleFile(strToU8("console.log('hi')"), "x.js");
    assert.equal(js.enc, "text");
    assert.equal(fileText(js), "console.log('hi')");
    const png = bytesToBundleFile(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]), "x.png");
    assert.equal(png.enc, "base64");
    const fakeText = bytesToBundleFile(new Uint8Array([0xff, 0xfe, 0x00]), "x.js");
    assert.equal(fakeText.enc, "base64");
  });

  await test("CRX2/CRX3 headers parse and strip correctly", () => {
    const zip = makeZip({ "manifest.json": "{}" });
    for (const version of [2, 3] as const) {
      const crx = makeCrx(version, zip);
      assert.equal(isCrx(crx), true);
      const info = readCrxInfo(crx);
      assert.equal(info.version, version);
      const { zip: payload, version: v } = crxToZip(crx);
      assert.equal(v, version);
      assert.deepEqual(Array.from(payload), Array.from(zip));
      assert.equal(unpackExtensionArchive(crx).container, version === 2 ? "crx2" : "crx3");
    }
    assert.throws(() => readCrxInfo(new Uint8Array([1, 2, 3])), /too small/i);
    assert.throws(() => readCrxInfo(new Uint8Array(20)), /Cr24/);
    const badVersion = makeCrx(3, zip);
    new DataView(badVersion.buffer).setUint32(4, 4, true);
    assert.throws(() => readCrxInfo(badVersion), /Unsupported CRX version 4/);
    const badZip = new Uint8Array(12 + 4 + 10);
    badZip.set([0x43, 0x72, 0x32, 0x34], 0);
    const view = new DataView(badZip.buffer);
    view.setUint32(4, 3, true);
    view.setUint32(8, 4, true);
    assert.throws(() => crxToZip(badZip), /not a ZIP/);
    const truncated = makeCrx(3, zip);
    view; // silence unused
    assert.throws(() => readCrxInfo(truncated.subarray(0, 14)), /exceeds/);
  });

  await test("zip sanitization rejects unsafe paths", () => {
    assert.equal(sanitizeArchivePath("a/b.js"), "a/b.js");
    assert.equal(sanitizeArchivePath("./a//b.js"), "a/b.js");
    assert.equal(sanitizeArchivePath("a\\b.js"), "a/b.js");
    assert.equal(sanitizeArchivePath("../evil.js"), null);
    assert.equal(sanitizeArchivePath("a/../../evil.js"), null);
    assert.equal(sanitizeArchivePath("/abs.js"), null);
    assert.equal(sanitizeArchivePath("C:/x.js"), null);
    assert.equal(sanitizeArchivePath("dir/"), null);
    assert.equal(sanitizeArchivePath("a\u0000b.js"), null);
    assert.equal(sanitizeArchivePath("a/b:c.js"), null);
  });

  await test("unzipArchive enforces limits and ignores unsafe entries", () => {
    const zip = zipSync({
      "manifest.json": strToU8("{}"),
      "../evil.js": strToU8("x"),
      "__MACOSX/foo": strToU8("x"),
      "dir/": new Uint8Array(0),
      "dir/a.js": strToU8("a"),
    });
    const { files, warnings } = unzipArchive(zip);
    assert.deepEqual(Object.keys(files).sort(), ["dir/a.js", "manifest.json"]);
    assert.ok(warnings.some((w) => w.includes("unsafe")));
    assert.throws(() => unzipArchive(zip, { maxFiles: 1 }), /more than 1 files/);
    assert.throws(() => unzipArchive(zip, { maxTotalBytes: 2 }), /expands to more/);
    const skipped = unzipArchive(zip, { maxFileBytes: 1 });
    assert.ok(!skipped.files["manifest.json"]);
    assert.ok(skipped.warnings.some((w) => w.includes("oversized")));
  });

  await test("findManifestRoot strips single wrapper folder", () => {
    const data = strToU8("x");
    const wrapped = findManifestRoot({ "ext/manifest.json": data, "ext/a.js": data });
    assert.equal(wrapped.manifestPath, "manifest.json");
    assert.deepEqual(Object.keys(wrapped.files).sort(), ["a.js", "manifest.json"]);
    assert.throws(() => findManifestRoot({ "a.js": data }), /does not contain/);
    assert.throws(
      () => findManifestRoot({ "a/manifest.json": data, "b/manifest.json": data }),
      /multiple manifest/,
    );
    const cased = findManifestRoot({ "Manifest.json": data, "a.js": data });
    assert.ok(cased.files["manifest.json"]);
    assert.ok(!cased.files["Manifest.json"]);
  });

  await test("match patterns follow Chrome semantics", () => {
    assert.equal(matchPattern("<all_urls>", "https://example.com/x"), true);
    assert.equal(matchPattern("<all_urls>", "http://example.com/x"), true);
    assert.equal(matchPattern("<all_urls>", "ftp://example.com/x"), true);
    assert.equal(matchPattern("<all_urls>", "ws://example.com/x"), false);
    assert.equal(matchPattern("*://*.example.com/*", "https://example.com/"), true);
    assert.equal(matchPattern("*://*.example.com/*", "https://a.b.example.com/"), true);
    assert.equal(matchPattern("*://*.example.com/*", "https://badexample.com/"), false);
    assert.equal(matchPattern("https://example.com/foo*", "https://example.com/foobar"), true);
    assert.equal(matchPattern("https://example.com/foo*", "http://example.com/foobar"), false);
    assert.equal(matchPattern("https://example.com/", "https://example.com/?q=1"), false);
    assert.equal(matchPattern("https://example.com/*", "https://example.com/?q=1"), true);
    assert.equal(matchPattern("file:///*", "file:///C:/test.html"), true);
    assert.equal(parseMatchPattern("https://example.com:8080/*"), null);
    assert.equal(parseMatchPattern("not a pattern"), null);
    assert.equal(parseMatchPattern("ftp://example.com/*")?.schemes[0], "ftp");
    assert.equal(parseMatchPattern("ws://example.com/*"), null);
    assert.equal(parseMatchPattern("file://example.com/*"), null);
    const cs = { matches: ["*://*.example.com/*"], excludeMatches: ["*://*.example.com/private*"], includeGlobs: [], excludeGlobs: [], allFrames: false };
    assert.equal(contentScriptMatches(cs, "https://example.com/page", true), true);
    assert.equal(contentScriptMatches(cs, "https://example.com/private/x", true), false);
    assert.equal(contentScriptMatches(cs, "https://example.com/page", false), false);
    assert.equal(contentScriptMatches({ ...cs, allFrames: true }, "https://example.com/page", false), true);
    assert.equal(contentScriptMatches({ ...cs, includeGlobs: ["*page*"] }, "https://example.com/other", true), false);
    assert.equal(contentScriptMatches({ ...cs, excludeGlobs: ["*private*"] }, "https://example.com/private2", true), false);
    assert.equal(hostMatchesDomain("a.b.example.com", "example.com"), true);
    assert.equal(hostMatchesDomain("badexample.com", "example.com"), false);
    assert.equal(siteOfHost("a.b.example.co.uk"), "example.co.uk");
    assert.equal(siteOfHost("a.b.example.com"), "example.com");
  });

  await test("urlFilter parsing covers wildcards, separators and anchors", () => {
    assert.deepEqual(parseUrlFilter("||example.com^", false), { hostAnchor: "example.com" });
    assert.deepEqual(parseUrlFilter("||example.com", false), { hostAnchor: "example.com" });
    assert.deepEqual(parseUrlFilter("||example.com^|", false), { hostAnchor: "example.com", tail: { t: 1, m: "^(?:[^A-Za-z0-9_\\-.%]|$)$" } });
    const path = parseUrlFilter("||example.com/ads", false);
    assert.equal(path?.hostAnchor, "example.com");
    assert.equal(path?.tail?.t, 1);
    assert.ok(path?.tail?.m);
    const wildcardHost = parseUrlFilter("||cdn.*.example.com/x", false);
    assert.equal(wildcardHost?.hostAnchor, undefined);
    assert.equal(wildcardHost?.url?.u, 2);
    assert.match(wildcardHost?.url?.ur ?? "", /^[\^]/);
    const wild = parseUrlFilter("||estaticos.*/player.js", false);
    assert.equal(wild?.url?.u, 2);
    assert.equal(parseUrlFilter("/banner/*", false)?.url?.u, 2);
    assert.equal(parseUrlFilter("ads.banner", false)?.url?.u, 1);
    assert.equal(parseUrlFilter("|https://example.com/|", false)?.url?.u, 2);
    assert.equal(parseUrlFilter("", false), null);
    assert.equal(parseUrlFilter("||", false), null);
    assert.equal(parseUrlFilter("||example.com^", false)?.hostAnchor, "example.com");
  });

  await test("DNR compiler aligns with reference matcher", () => {
    const rules = [
      { id: 1, priority: 1, action: { type: "block" }, condition: { urlFilter: "||ads.example.com^" } },
      { id: 2, priority: 2, action: { type: "allow" }, condition: { urlFilter: "||ads.example.com/allowed.js" } },
      { id: 3, action: { type: "block" }, condition: { urlFilter: "/tracker", resourceTypes: ["script", "xmlhttprequest"] } },
      { id: 4, action: { type: "block" }, condition: { initiatorDomains: ["news.test"], urlFilter: "/pixel" } },
      { id: 5, action: { type: "block" }, condition: { urlFilter: "||cdn.*.vendor.test/lib.js" } },
      { id: 6, action: { type: "block" }, condition: { requestDomains: ["evil.test"], excludedRequestDomains: ["safe.evil.test"], resourceTypes: ["image"] } },
      { id: 7, action: { type: "block" }, condition: { regexFilter: "^https://re\\.test/ads/[0-9]+", isUrlFilterCaseSensitive: true } },
      { id: 8, action: { type: "block" }, condition: { domainType: "thirdParty", urlFilter: ".doubleclick" } },
      { id: 9, action: { type: "block" }, condition: { urlFilter: "||case.test/Path", isUrlFilterCaseSensitive: true } },
      { id: 10, action: { type: "block" }, condition: { requestMethods: ["post"], urlFilter: "||post.test/submit" } },
      { id: 11, action: { type: "block" }, condition: { urlFilter: "||news.test/script.js", excludedResourceTypes: ["script"] } },
      { id: 12, action: { type: "redirect", redirect: { url: "https://x" } }, condition: { urlFilter: "||redir.test^" } },
      { id: 13, action: { type: "modifyHeaders" }, condition: { urlFilter: "||hdr.test^" } },
      { id: 14, action: { type: "block" }, condition: { urlFilter: "||example.com^$third-party" } },
    ];
    const files: Record<string, BundleFile> = {
      "rules.json": { enc: "text", data: JSON.stringify(rules.slice(0, 13)) },
    };
    const resources: NormalizedDnrResource[] = [{ id: "r1", path: "rules.json", enabled: true }];
    const { ruleSet, stats, warnings } = compileDnrRules(resources, files);
    assert.ok(ruleSet);
    assert.equal(stats.total, 13);
    assert.equal(stats.compiled, 11);
    assert.equal(stats.skipped, 2);
    assert.equal(stats.skippedByAction.redirect, 1);
    assert.equal(stats.skippedByAction.modifyHeaders, 1);
    assert.ok(warnings.some((w) => w.includes("redirect")));
    const m = (url: string, opts: { initiatorHost?: string | null; resourceType?: string; method?: string } = {}) =>
      matchRequest(ruleSet, { url, ...opts });
    assert.equal(m("https://ads.example.com/banner.js", { initiatorHost: "news.test", resourceType: "script" }), "block");
    assert.equal(m("https://sub.ads.example.com/banner.js", { initiatorHost: "news.test" }), "block");
    assert.equal(m("https://ads.example.com/allowed.js", { initiatorHost: "news.test" }), "allow");
    assert.equal(m("https://ads.example.com.evil.org/x"), "allow");
    assert.equal(m("https://notads.example.com/x"), "allow");
    assert.equal(m("https://site.test/js/tracker.js", { initiatorHost: "site.test", resourceType: "script" }), "block");
    assert.equal(m("https://site.test/js/tracker.js", { initiatorHost: "site.test", resourceType: "image" }), "allow");
    assert.equal(m("https://cdn.other.test/pixel", { initiatorHost: "news.test" }), "block");
    assert.equal(m("https://cdn.other.test/pixel", { initiatorHost: "other.test" }), "allow");
    assert.equal(m("https://cdn.other.test/pixel", { initiatorHost: null }), "allow");
    assert.equal(m("https://x.vendor.test/lib.js", { initiatorHost: "a.test" }), "allow");
    assert.equal(m("https://cdn.foo.vendor.test/lib.js", { initiatorHost: "a.test" }), "block");
    assert.equal(m("https://cdn.vendor.test/lib.js", { initiatorHost: "a.test" }), "allow");
    assert.equal(m("https://evil.test/pic.png", { initiatorHost: "a.test", resourceType: "image" }), "block");
    assert.equal(m("https://safe.evil.test/pic.png", { initiatorHost: "a.test", resourceType: "image" }), "allow");
    assert.equal(m("https://evil.test/pic.png", { initiatorHost: "a.test", resourceType: "script" }), "allow");
    assert.equal(m("https://re.test/ads/123", { initiatorHost: "a.test" }), "block");
    assert.equal(m("https://re.test/Ads/123", { initiatorHost: "a.test" }), "allow");
    assert.equal(m("https://tracker.doubleclick.net/x", { initiatorHost: "a.test" }), "block");
    assert.equal(m("https://tracker.doubleclick.net/x", { initiatorHost: "doubleclick.net" }), "allow");
    assert.equal(m("https://case.test/Path", { initiatorHost: "a.test" }), "block");
    assert.equal(m("https://case.test/path", { initiatorHost: "a.test" }), "allow");
    assert.equal(m("https://post.test/submit", { initiatorHost: "a.test", method: "POST" }), "block");
    assert.equal(m("https://post.test/submit", { initiatorHost: "a.test", method: "GET" }), "allow");
    assert.equal(m("https://news.test/script.js", { initiatorHost: "news.test", resourceType: "script" }), "allow");
    assert.equal(m("https://news.test/script.js", { initiatorHost: "news.test", resourceType: "image" }), "block");
    // Index layout checks.
    assert.ok(ruleSet.hostIndex["ads.example.com"]);
    assert.ok(ruleSet.initiatorIndex["news.test"]);
    assert.ok(ruleSet.generic.length > 0);
  });

  await test("DNR regexFilter rules are capped but urlFilter wildcards are not", () => {
    const rules: unknown[] = [];
    for (let i = 0; i < 1005; i++) {
      rules.push({ id: i + 1, action: { type: "block" }, condition: { regexFilter: "^https://r" + i + "\\.test/" } });
    }
    for (let i = 0; i < 50; i++) {
      rules.push({ id: 2000 + i, action: { type: "block" }, condition: { urlFilter: `||w${i}.*.test/x` } });
    }
    const files: Record<string, BundleFile> = { "r.json": { enc: "text", data: JSON.stringify(rules) } };
    const { stats } = compileDnrRules([{ id: "r", path: "r.json", enabled: true }], files);
    assert.equal(stats.compiled, 1000 + 50);
    assert.equal(stats.skippedByCondition.too_many_regex, 5);
  });

  await test("disabled DNR rulesets are preserved but not compiled", () => {
    const files = {
      "manifest.json": new TextEncoder().encode(
        JSON.stringify({
          manifest_version: 3,
          name: "DNR test",
          version: "1.0",
          permissions: ["declarativeNetRequest"],
          declarative_net_request: {
            rule_resources: [
              { id: "on", enabled: true, path: "on.json" },
              { id: "off", enabled: false, path: "off.json" },
            ],
          },
          content_scripts: [{ matches: ["<all_urls>"], js: ["content.js"], css: ["content.css"] }],
        }),
      ),
      "on.json": new TextEncoder().encode(JSON.stringify([{ id: 1, action: { type: "block" }, condition: { urlFilter: "||on.test^" } }])),
      "off.json": new TextEncoder().encode(JSON.stringify([{ id: 1, action: { type: "block" }, condition: { urlFilter: "||off.test^" } }])),
      "content.js": new TextEncoder().encode("document.documentElement.dataset.x = '1';"),
      "content.css": new TextEncoder().encode("body { color: red; }"),
    };
    const { manifest } = normalizeManifest(JSON.parse(new TextDecoder().decode(files["manifest.json"])), files);
    assert.equal(manifest.declarativeNetRequest.ruleResources.length, 2);
    assert.equal(manifest.declarativeNetRequest.ruleResources.find((r) => r.id === "off")?.enabled, false);
    const bundleFiles: Record<string, BundleFile> = Object.fromEntries(
      Object.entries(files).map(([p, b]) => [p, bytesToBundleFile(b, p)]),
    );
    const { stats, ruleSet } = compileDnrRules(manifest.declarativeNetRequest.ruleResources, bundleFiles);
    assert.equal(stats.compiled, 1);
    assert.ok(ruleSet?.hostIndex["on.test"]);
    assert.equal(ruleSet?.hostIndex["off.test"], undefined);
  });

  await test("manifest normalization resolves locales, MV2/MV3 and web resources", () => {
    const enc = new TextEncoder();
    const files = {
      "manifest.json": enc.encode("{}"),
      "_locales/en/messages.json": enc.encode(
        JSON.stringify({
          extName: { message: "My $thing$", placeholders: { thing: { content: "Ext" } } },
          extDesc: { message: "Does things" },
        }),
      ),
      "bg.js": enc.encode("1"),
      "bg2.js": enc.encode("2"),
      "content.js": enc.encode("3"),
      "icon16.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      "popup.html": enc.encode("<html></html>"),
      "options.html": enc.encode("<html></html>"),
    };
    const raw = {
      manifest_version: 2,
      name: "__MSG_extName__",
      description: "__MSG_extDesc__",
      version: "1.2.3",
      default_locale: "en",
      permissions: ["storage", "tabs", "<all_urls>", "https://api.test/*"],
      optional_permissions: ["contextMenus", "downloads"],
      icons: { "16": "icon16.png", "128": "missing.png" },
      browser_action: { default_popup: "popup.html", default_title: "__MSG_extName__" },
      options_page: "options.html",
      background: { scripts: ["bg.js", "bg2.js"] },
      content_scripts: [
        { matches: ["https://example.com/*"], js: ["content.js", "missing.js"], run_at: "document_end", all_frames: true },
      ],
      web_accessible_resources: ["icon16.png"],
      declarative_net_request: { rule_resources: [{ id: "x", enabled: true, path: "missing.json" }] },
      commands: {
        "toggle-thing": { suggested_key: { default: "Ctrl+Shift+Y" }, description: "__MSG_extDesc__" },
        _execute_action: { suggested_key: { default: "Alt+Shift+X" } },
      },
    };
    const { manifest, warnings, errors } = normalizeManifest(raw, files);
    assert.deepEqual(errors, []);
    assert.equal(manifest.name, "My Ext");
    assert.equal(manifest.description, "Does things");
    assert.equal(manifest.manifestVersion, 2);
    assert.equal(manifest.background?.kind, "scripts");
    assert.deepEqual(manifest.background?.scripts, ["bg.js", "bg2.js"]);
    assert.equal(manifest.popup, "popup.html");
    assert.equal(manifest.optionsPage, "options.html");
    assert.deepEqual(manifest.permissions, ["storage", "tabs"]);
    assert.ok(manifest.hostPermissions.includes("<all_urls>"));
    assert.ok(manifest.optionalPermissions.includes("downloads"));
    assert.equal(manifest.contentScripts.length, 1);
    assert.deepEqual(manifest.contentScripts[0].js, ["content.js"]);
    assert.equal(manifest.contentScripts[0].runAt, "document_end");
    assert.equal(manifest.contentScripts[0].allFrames, true);
    assert.equal(manifest.icons["16"], "icon16.png");
    assert.equal(manifest.icons["128"], undefined);
    assert.ok(warnings.some((w) => w.includes("missing.png")));
    assert.ok(warnings.some((w) => w.includes("missing.js")));
    assert.ok(warnings.some((w) => w.includes("missing.json")));
    assert.equal(manifest.webAccessibleResources[0].matches[0], "<all_urls>");
    assert.deepEqual(manifest.commands, [
      { name: "toggle-thing", description: "Does things", shortcut: "Ctrl+Shift+Y" },
      { name: "_execute_action", shortcut: "Alt+Shift+X" },
    ]);
    const bad = normalizeManifest({ manifest_version: 4, name: "", version: "" }, files);
    assert.ok(bad.errors.length >= 3);
  });

  await test("buildExtensionBundle classifies synthetic CRX extensions", async () => {
    const base = {
      manifest_version: 3,
      name: "CSS Only",
      version: "1.0.0",
      content_scripts: [{ matches: ["<all_urls>"], css: ["style.css"] }],
    };
    const cssOnly = makeCrx(3, makeZip({ "manifest.json": JSON.stringify(base), "style.css": "body{}" }));
    const built = await buildExtensionBundle(cssOnly, { source: "forge", now: 123 });
    assert.equal(built.bundle.compat.level, "full");
    assert.equal(built.bundle.id.startsWith("ext-"), true);
    assert.equal(built.bundle.createdAt, 123);
    assert.equal(built.bundle.compat.stats.contentScripts, 1);

    const storageBg = {
      manifest_version: 3,
      name: "Storage BG",
      version: "1.0.0",
      permissions: ["storage"],
      background: { service_worker: "sw.js" },
    };
    const full = await buildExtensionBundle(
      makeZip({ "manifest.json": JSON.stringify(storageBg), "sw.js": "chrome.storage.local.get('x', () => {}); chrome.runtime.onMessage.addListener(() => {});" }),
      { id: "forge-abc123", storeId: "abcdefghijklmnopabcdefghijklmnop", source: "file" },
    );
    assert.equal(full.bundle.id, "forge-abc123");
    assert.equal(full.bundle.compat.level, "full");

    const partial = await buildExtensionBundle(
      makeZip({ "manifest.json": JSON.stringify(storageBg), "sw.js": "chrome.alarms.create('a', { periodInMinutes: 1 }); chrome.offscreen.createDocument({});" }),
      { source: "file" },
    );
    assert.equal(partial.bundle.compat.level, "partial");
    assert.ok(partial.bundle.compat.unsupported.includes("chrome.offscreen.createDocument"));

    const proxy = await buildExtensionBundle(
      makeZip({
        "manifest.json": JSON.stringify({ ...storageBg, permissions: ["storage", "proxy"] }),
        "sw.js": "chrome.storage.local.get('x', () => {});",
      }),
      { source: "file" },
    );
    assert.equal(proxy.bundle.compat.level, "unsupported");

    const nothing = await buildExtensionBundle(
      makeZip({ "manifest.json": JSON.stringify({ manifest_version: 3, name: "Empty", version: "1.0" }) }),
      { source: "file" },
    );
    assert.equal(nothing.bundle.compat.level, "unsupported");

    await assert.rejects(() => buildExtensionBundle(new Uint8Array([1, 2, 3]), {}), /neither a CRX nor a ZIP/);
    await assert.rejects(
      () => buildExtensionBundle(makeZip({ "manifest.json": "{not json" }), {}),
      /not valid JSON/,
    );
    await assert.rejects(
      () => buildExtensionBundle(makeZip({ "readme.txt": "hi" }), {}),
      /does not contain a manifest/,
    );
  });

  await test("validateForgeFiles accepts good extensions and rejects unsafe ones", () => {
    const good = {
      "manifest.json": JSON.stringify({
        manifest_version: 3,
        name: "Good Ext",
        version: "1.0.0",
        description: "A valid extension",
        permissions: ["storage", "contextMenus"],
        host_permissions: ["https://example.com/*"],
        background: { service_worker: "background.js" },
        action: { default_popup: "popup.html", default_title: "Good" },
        content_scripts: [{ matches: ["https://example.com/*"], js: ["content.js"], css: ["content.css"] }],
      }),
      "background.js": "chrome.runtime.onInstalled.addListener(() => chrome.storage.local.set({ installed: true }));",
      "content.js": "chrome.runtime.sendMessage({ type: 'ping' });",
      "content.css": "body { outline: 0; }",
      "popup.html": '<!doctype html><html><body><button id="b">Hi</button><script src="popup.js"></script></body></html>',
      "popup.js": "document.getElementById('b').addEventListener('click', () => chrome.storage.local.get('installed'));",
    };
    const ok = validateForgeFiles(good);
    assert.equal(ok.ok, true, JSON.stringify(ok.issues));
    assert.equal(ok.manifest?.name, "Good Ext");
    assert.equal(ok.stats.dnrRules, 0);

    const cases: Array<[string, Record<string, string>, RegExp]> = [
      ["missing manifest", { "a.js": "1" }, /manifest\.json is required/],
      ["bad JSON", { "manifest.json": "{bad" }, /not valid JSON/],
      ["mv2", { ...good, "manifest.json": JSON.stringify({ manifest_version: 2, name: "X", version: "1.0", background: { scripts: ["background.js"] } }) }, /manifest_version must be 3/],
      ["proxy permission", { ...good, "manifest.json": JSON.stringify({ ...JSON.parse(good["manifest.json"]), permissions: ["proxy"] }) }, /Unsupported permission "proxy"/],
      ["missing file", { ...good, "manifest.json": JSON.stringify({ ...JSON.parse(good["manifest.json"]), background: { service_worker: "nope.js" } }) }, /not found/i],
      ["remote script", { ...good, "popup.html": '<html><body><script src="https://cdn.evil/x.js"></script></body></html>' }, /Remote <script src>/],
      ["remote import", { ...good, "background.js": 'importScripts("https://cdn.evil/x.js");' }, /Remote importScripts/],
      ["remote esm", { ...good, "background.js": 'import x from "https://cdn.evil/x.js";' }, /Remote ES module imports/],
      ["unsupported API", { ...good, "content.js": "chrome.cookies.getAll({}, () => {});" }, /unsupported API chrome\.cookies/],
      ["unsupported method", { ...good, "background.js": "chrome.runtime.sendNativeMessage('host', {}, () => {});" }, /unsupported API chrome\.runtime\.sendNativeMessage/],
      ["unsupported action method", { ...good, "background.js": "chrome.action.openPopup();" }, /unsupported API chrome\.action\.openPopup/],
      ["unsafe path", { ...good, "../evil.js": "x" }, /Unsafe or invalid file path/],
      ["bad match", { ...good, "manifest.json": JSON.stringify({ ...JSON.parse(good["manifest.json"]), content_scripts: [{ matches: ["not-a-pattern"], js: ["content.js"] }] }) }, /invalid match pattern/],
      ["bad version", { ...good, "manifest.json": JSON.stringify({ ...JSON.parse(good["manifest.json"]), version: "1.a" }) }, /dot-separated integers/],
      ["no executable", { "manifest.json": JSON.stringify({ manifest_version: 3, name: "Empty", version: "1.0" }) }, /no executable components/],
      ["host scheme", { ...good, "manifest.json": JSON.stringify({ ...JSON.parse(good["manifest.json"]), host_permissions: ["ftp://example.com/*"] }) }, /must use http\/https/],
      ["optional unsupported perm", { ...good, "manifest.json": JSON.stringify({ ...JSON.parse(good["manifest.json"]), optional_permissions: ["nativeMessaging"] }) }, /Optional permission "nativeMessaging"/],
    ];
    for (const [name, files, pattern] of cases) {
      const result = validateForgeFiles(files);
      assert.equal(result.ok, false, `expected failure for ${name}`);
      assert.ok(
        result.issues.some((i) => i.severity === "error" && pattern.test(i.message)),
        `expected ${pattern} in ${JSON.stringify(result.issues.map((i) => i.message))} for ${name}`,
      );
    }

    const withRules: Record<string, string> = {
      ...good,
      "manifest.json": JSON.stringify({
        manifest_version: 3,
        name: "Blocker",
        version: "1.0.0",
        permissions: ["declarativeNetRequest"],
        declarative_net_request: { rule_resources: [{ id: "main", enabled: true, path: "rules.json" }] },
        content_scripts: [{ matches: ["<all_urls>"], js: ["content.js"] }],
      }),
      "rules.json": JSON.stringify([{ id: 1, action: { type: "block" }, condition: { urlFilter: "||ads.test^" } }]),
    };
    const ruleResult = validateForgeFiles(withRules);
    assert.equal(ruleResult.ok, true, JSON.stringify(ruleResult.issues));
    assert.equal(ruleResult.stats.dnrRules, 1);
  });

  console.log(passed > 0 && process.exitCode !== 1 ? `\nAll ${passed} core tests passed.` : `\nTests failed.`);
}

void main();
