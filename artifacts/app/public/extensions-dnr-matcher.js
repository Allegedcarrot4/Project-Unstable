// ─── extensions-dnr-matcher.js ──────────────────────────────────────────────
// Declarative Net Request matcher for Unstable extensions.
//
// Mirrors the compiled rule shape in lib/extension-core/src/types.ts
// (CompiledDnrRule / CompiledRuleSet) and the reference matcher in
// lib/extension-core/test/core.test.mts. Imported by sw.js, s_sw.js and
// extensions-sw.js via importScripts.
//
// CompiledDnrRule fields:
//   a: 0=block, 1=allow   p: priority (higher wins; allow wins ties)
//   h: host anchor (from ||host urlFilter or requestDomains)
//   t: 1 regex / 2 substring   m: remainder pattern (path+search)
//   u: 1 substring / 2 regex / 3 glob   ur: full-URL pattern
//   cs: 1 case-sensitive   i/xi: initiator domains    d/xd: request domains
//   r/xr: resource types   dt: 1 firstParty / 2 thirdParty   meth: methods
//
// CompiledRuleSet: { v, rules, hostIndex, initiatorIndex, generic, stats }

(function () {
  "use strict";

  const scope = typeof self !== "undefined" ? self : window;

  function hostMatchesDomain(host, domain) {
    const h = String(host).toLowerCase();
    let d = String(domain).toLowerCase()
      .replace(/^\*\./, "")
      .replace(/^\.+/, "")
      .replace(/\.+$/, "");
    if (!d) return false;
    if (d === "*") return true;
    return h === d || h.endsWith("." + d);
  }

  function hostMatchesAnyDomain(host, domains) {
    if (!domains) return false;
    for (const raw of domains) {
      const d = String(raw).toLowerCase().replace(/^\*\./, "").replace(/^\.+/, "");
      if (!d) continue;
      if (hostMatchesDomain(host, d)) return true;
    }
    return false;
  }

  const TWO_LEVEL_SUFFIXES = new Set([
    "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "net.uk", "ltd.uk", "plc.uk",
    "com.au", "net.au", "org.au", "edu.au", "gov.au",
    "co.jp", "ne.jp", "or.jp", "ac.jp", "go.jp", "ed.jp",
    "com.br", "net.br", "org.br", "gov.br",
    "co.in", "net.in", "org.in", "gov.in", "ac.in",
    "com.cn", "net.cn", "org.cn", "gov.cn",
    "com.tw", "org.tw", "gov.tw",
    "co.kr", "or.kr", "go.kr",
    "co.nz", "org.nz", "net.nz", "govt.nz",
    "co.za", "org.za", "gov.za",
    "com.mx", "org.mx", "gob.mx",
    "com.tr", "com.ar", "com.sg", "com.hk", "com.my", "com.ph", "com.pk", "com.ua", "com.vn",
    "co.il", "co.id", "co.th", "co.ke", "com.eg", "com.ng",
    "com.co", "com.pe", "com.ve", "com.uy",
    "org.es", "com.es", "nom.es",
    "github.io", "pages.dev", "vercel.app", "netlify.app", "blogspot.com",
  ]);

  function siteOfHost(host) {
    const h = String(host).toLowerCase().replace(/\.+$/, "");
    const parts = h.split(".");
    if (parts.length <= 2) return h;
    const lastTwo = parts.slice(-2).join(".");
    if (TWO_LEVEL_SUFFIXES.has(lastTwo) && parts.length >= 3) {
      return parts.slice(-3).join(".");
    }
    return lastTwo;
  }

  function parseUrl(url) {
    try {
      const u = new URL(url);
      return { host: u.hostname.toLowerCase(), pathname: u.pathname, search: u.search, protocol: u.protocol };
    } catch { return null; }
  }

  // Test a single compiled rule against a request context.
  function ruleMatches(rule, ctx) {
    if (rule.i && (!ctx.initiatorHost || !hostMatchesAnyDomain(ctx.initiatorHost, rule.i))) return false;
    if (rule.xi && ctx.initiatorHost && hostMatchesAnyDomain(ctx.initiatorHost, rule.xi)) return false;
    if (rule.d && !hostMatchesAnyDomain(ctx.host, rule.d)) return false;
    if (rule.xd && hostMatchesAnyDomain(ctx.host, rule.xd)) return false;
    if (rule.h) {
      if (!hostMatchesDomain(ctx.host, rule.h)) return false;
      if (rule.m !== undefined) {
        const hay = rule.cs ? ctx.tail : ctx.tail.toLowerCase();
        const needle = rule.cs ? rule.m : rule.m.toLowerCase();
        if (rule.t === 2) {
          if (!hay.includes(needle)) return false;
        } else {
          // t === 1: regex
          try {
            const re = new RegExp(rule.m, rule.cs ? "" : "i");
            if (!re.test(hay)) return false;
          } catch { return false; }
        }
      }
    }
    if (rule.u !== undefined) {
      const full = (ctx.protocol || "https:") + "//" + ctx.host + ctx.tail;
      let matched = false;
      try {
        if (rule.u === 1) {
          const hay = rule.cs ? full : full.toLowerCase();
          const needle = rule.cs ? rule.ur : rule.ur.toLowerCase();
          matched = hay.includes(needle);
        } else if (rule.u === 2) {
          matched = new RegExp(rule.ur, rule.cs ? "" : "i").test(full);
        } else if (rule.u === 3) {
          // glob: * wildcards
          const re = new RegExp("^" + String(rule.ur)
            .split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$",
            rule.cs ? "" : "i");
          matched = re.test(full);
        }
      } catch { matched = false; }
      if (!matched) return false;
    }
    if (rule.r && ctx.resourceType && !rule.r.includes(ctx.resourceType)) return false;
    if (rule.xr && ctx.resourceType && rule.xr.includes(ctx.resourceType)) return false;
    if (rule.dt === 1) { if (ctx.firstParty !== true) return false; }
    if (rule.dt === 2) { if (ctx.firstParty === true) return false; }
    if (rule.meth && ctx.method && !rule.meth.includes(String(ctx.method).toLowerCase())) return false;
    return true;
  }

  // Build a combined CompiledRuleSet from an array of CompiledDnrRule (already
  // sorted by priority desc, allow-wins-ties handled by the caller).
  function buildRuleSet(rules, stats) {
    const hostIndex = {};
    const initiatorIndex = {};
    const generic = [];
    const addIndex = (index, host, idx) => {
      const key = String(host).toLowerCase();
      if (!index[key]) index[key] = [];
      index[key].push(idx);
    };
    rules.forEach((rule, idx) => {
      if (rule.h) addIndex(hostIndex, rule.h, idx);
      else if (rule.d && rule.d.length) for (const d of rule.d) addIndex(hostIndex, d, idx);
      else if (rule.i && rule.i.length) for (const d of rule.i) addIndex(initiatorIndex, d, idx);
      else generic.push(idx);
    });
    return { v: 1, rules, hostIndex, initiatorIndex, generic, stats: stats || { total: 0, compiled: 0, skipped: 0, skippedByAction: {}, skippedByCondition: {} } };
  }

  // Match a request against a compiled ruleset. Returns { action, rule } or null.
  // action: "block" | "allow"
  function matchRules(ruleset, ctx) {
    if (!ruleset) return null;
    const { rules, hostIndex, initiatorIndex, generic } = ruleset;
    const candidates = new Set();
    const host = ctx.host;
    const initiatorHost = ctx.initiatorHost || null;

    // host-indexed rules (h or d)
    const byHost = hostIndex[host] || [];
    for (const idx of byHost) candidates.add(idx);
    // subdomain hosts: check each parent domain
    const parts = host.split(".");
    for (let i = 1; i < parts.length - 1; i++) {
      const parent = parts.slice(i).join(".");
      const byParent = hostIndex[parent] || [];
      for (const idx of byParent) candidates.add(idx);
    }
    // initiator-indexed rules
    if (initiatorHost) {
      const byInitiator = initiatorIndex[initiatorHost] || [];
      for (const idx of byInitiator) candidates.add(idx);
      const iparts = initiatorHost.split(".");
      for (let i = 1; i < iparts.length - 1; i++) {
        const parent = iparts.slice(i).join(".");
        const byP = initiatorIndex[parent] || [];
        for (const idx of byP) candidates.add(idx);
      }
    }
    // generic rules always apply
    for (const idx of generic) candidates.add(idx);

    let best = null; // { priority, action, ruleIndex }
    for (const idx of candidates) {
      const rule = rules[idx];
      if (!rule || !ruleMatches(rule, ctx)) continue;
      const priority = rule.p !== undefined ? rule.p : 1;
      const action = rule.a === 1 ? "allow" : "block";
      if (!best) { best = { priority, action, ruleIndex: idx }; continue; }
      if (priority > best.priority) { best = { priority, action, ruleIndex: idx }; }
      else if (priority === best.priority && action === "allow") { best = { priority, action: "allow", ruleIndex: idx }; }
    }
    if (!best) return null;
    return { action: best.action, rule: rules[best.ruleIndex] };
  }

  // Exports.
  const exports = {
    hostMatchesDomain,
    hostMatchesAnyDomain,
    siteOfHost,
    parseUrl,
    ruleMatches,
    buildRuleSet,
    matchRules,
  };

  if (typeof scope.__unstableDnr === "undefined") scope.__unstableDnr = exports;
  else Object.assign(scope.__unstableDnr, exports);

})();
