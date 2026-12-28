// ─── routes/extensions.ts ───────────────────────────────────────────────────
// Chrome Web Store proxy for the Unstable extensions store.
//
// The server only proxies public CWS metadata and CRX bytes. Conversion to an
// Unstable Extension Bundle happens client-side (buildExtensionBundle) so
// third-party extensions are converted locally per browser, never republished.
// All endpoints are rate-limited per IP.

import type { FastifyPluginAsync } from "fastify";
import { logger } from "../lib/logger";

const CWS_BASE = "https://chromewebstore.google.com";
// Identify as a real Chrome browser so CWS serves the normal store pages.
const CWS_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36";
const UPDATE_ENDPOINT =
  "https://clients2.google.com/service/update2/crx";

// ─── Curated Top 10 seed catalog (Chrome Web Store ids, verified) ───────────

export interface CatalogExtension {
  storeId: string;
  name: string;
  description: string;
}

export const TOP_10_CATALOG: CatalogExtension[] = [
  {
    storeId: "eimadpbcbfnmbkopoojfekhnkhdbieeh",
    name: "Dark Reader",
    description: "Forces a dark theme on any website.",
  },
  {
    storeId: "ddkjiahejlhfcafbddmgiahcphecmpfh",
    name: "uBlock Origin Lite",
    description: "Lightweight ad and tracker blocker (MV3).",
  },
  {
    storeId: "mnjggcdmjocbbbhaepdhchncahnbgone",
    name: "SponsorBlock",
    description: "Skip sponsorship segments in YouTube videos.",
  },
  {
    storeId: "gebbhagfogifgggkldgodflihgfeippi",
    name: "Return YouTube Dislike",
    description: "Shows dislike ratings on YouTube videos.",
  },
  {
    storeId: "hbkpclpemjeibhioopcebchdmohaieln",
    name: "BTRoblox",
    description: "Customizes the Roblox website.",
  },
  {
    storeId: "aapbdbdomjkkjkaonfhkkikfgjllcleb",
    name: "Google Translate",
    description: "Translate text and pages with Google Translate.",
  },
  {
    storeId: "clngdbkpkpeebahjckkjfobafhncgmne",
    name: "Stylus",
    description: "User styles manager for websites.",
  },
  {
    storeId: "fihnjjcciajhdojfnbdddfaoknhalnja",
    name: "I Don't Care About Cookies",
    description: "Hides cookie consent pop-ups.",
  },
  {
    storeId: "bpoadfkcbjbfhfodiogcnhhhpibjhbnh",
    name: "Immersive Translate",
    description: "Translate web pages side by side.",
  },
  {
    storeId: "mpiodijhokgodhhofbcjdecpffjipkle",
    name: "SingleFile",
    description: "Save a complete page as a single HTML file.",
  },
];

function isValidCwsId(id: string): boolean {
  return /^[a-p]{32}$/.test(id);
}

// ─── Rate limiting (per IP, mirrors ai.ts) ──────────────────────────────────

const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 20;
const rateLimitMap = new Map<string, { count: number; resetAt: number }>();

function checkRateLimit(ip: string): { allowed: boolean; remaining: number; resetIn: number } {
  const now = Date.now();
  const entry = rateLimitMap.get(ip);
  if (!entry || now >= entry.resetAt) {
    rateLimitMap.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return { allowed: true, remaining: RATE_LIMIT_MAX - 1, resetIn: RATE_LIMIT_WINDOW_MS };
  }
  if (entry.count >= RATE_LIMIT_MAX) {
    return { allowed: false, remaining: 0, resetIn: entry.resetAt - now };
  }
  entry.count++;
  return { allowed: true, remaining: RATE_LIMIT_MAX - entry.count, resetIn: entry.resetAt - now };
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of rateLimitMap) {
    if (now >= entry.resetAt) rateLimitMap.delete(ip);
  }
}, RATE_LIMIT_WINDOW_MS * 2);

// ─── CWS fetch helpers ──────────────────────────────────────────────────────

async function cwsFetch(url: string): Promise<Response> {
  const res = await fetch(url, {
    headers: { "user-agent": CWS_UA, "accept-language": "en-US,en;q=0.9" },
    redirect: "follow",
  });
  return res;
}

function stripTags(html: string): string {
  return html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

function attr(html: string, name: string): string | null {
  const m = new RegExp(`\\s${name}=["']([^"']*)["']`, "i").exec(html);
  return m ? m[1] : null;
}

// ─── Search result parsing ─────────────────────────────────────────────────

interface SearchResult {
  storeId: string;
  name: string;
  description?: string;
  icon?: string;
  rating?: number;
  users?: string;
}

function parseSearch(html: string): SearchResult[] {
  const results: SearchResult[] = [];
  // Each result card is anchored by data-item-id="<32-char id>".
  const itemRe = /data-item-id="([a-p]{32})"[\s\S]*?<a[^>]*href="([^"]*detail[^"]*)"[\s\S]*?/gi;
  let m: RegExpExecArray | null;
  while ((m = itemRe.exec(html)) && results.length < 25) {
    const storeId = m[1];
    let href = m[2];
    const detailMatch = /detail\/[^\/]+\/([a-p]{32})/.exec(href);
    if (detailMatch) {
      // Prefer the id embedded in the canonical detail URL.
      const detailId = detailMatch[1];
      if (detailId !== storeId) continue; // only trust canonical ids
    } else if (!isValidCwsId(storeId)) {
      continue;
    }
    const cardStart = html.lastIndexOf("<div", m.index);
    const card = cardStart >= 0 ? html.slice(cardStart, m.index + 2000) : "";
    const name = attr(card, "data-item-name") || "";
    const description = stripTags(card).slice(0, 220);
    const icon = attr(card, "src") || undefined;
    results.push({ storeId, name: name || storeId, description, icon });
  }
  return results;
}

// ─── Detail page parsing ───────────────────────────────────────────────────

interface DetailResult {
  storeId: string;
  name: string;
  description?: string;
  icon?: string;
  rating?: number;
  users?: string;
  category?: string;
}

function parseDetail(html: string, storeId: string): DetailResult | null {
  if (!html || !isValidCwsId(storeId)) return null;
  // Meta title: <title>Extension Name - Chrome Web Store</title>
  const titleM = /<title>([^<]*)<\/title>/i.exec(html);
  let name = "";
  if (titleM) {
    name = titleM[1].replace(/\s*-\s*Chrome Web Store\s*$/i, "").trim();
  }
  if (!name) name = storeId;
  // Description from meta description tag.
  const descM = /<meta[^>]*name=["']description["'][^>]*content=["']([^"']*)["']/i.exec(html);
  const description = descM ? descM[1] : undefined;
  // Icon: a square icon URL on the page.
  const iconM = /(https?:\/\/[^"']*\/icon\/[^"']*)/i.exec(html);
  const icon = iconM ? iconM[1] : undefined;
  return { storeId, name, description, icon };
}

// ─── Routes ─────────────────────────────────────────────────────────────────

const extensionsRoute: FastifyPluginAsync = async (app) => {
  // Seed catalog: the curated Top 10 supportable extensions.
  app.get("/extensions/catalog", async (_req, reply) => {
    return reply.send({ catalog: TOP_10_CATALOG });
  });

  // Live CWS search.
  app.get("/extensions/search", async (req, reply) => {
    const clientIp =
      (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() ||
      req.ip ||
      "unknown";
    const limit = checkRateLimit(clientIp);
    reply.header("X-RateLimit-Limit", RATE_LIMIT_MAX);
    reply.header("X-RateLimit-Remaining", limit.remaining);
    reply.header("X-RateLimit-Reset", Math.ceil(limit.resetIn / 1000));
    if (!limit.allowed) {
      return reply.status(429).send({
        error: `Rate limit exceeded. Try again in ${Math.ceil(limit.resetIn / 1000)} seconds.`,
        retryAfter: Math.ceil(limit.resetIn / 1000),
      });
    }

    const q = String((req.query as any)?.q ?? "").trim();
    if (!q) {
      return reply.status(400).send({ error: "query parameter 'q' is required." });
    }

    try {
      const res = await cwsFetch(`${CWS_BASE}/search?q=${encodeURIComponent(q)}`);
      if (!res.ok) {
        logger.warn({ status: res.status, q }, "CWS search failed");
        return reply.status(502).send({ error: "Chrome Web Store search unavailable." });
      }
      const html = await res.text();
      const results = parseSearch(html);
      return reply.send({ query: q, results });
    } catch (err) {
      logger.error({ err, q }, "CWS search request failed");
      return reply.status(502).send({ error: "Unable to reach Chrome Web Store." });
    }
  });

  // CWS extension detail (metadata only).
  app.get("/extensions/detail/:storeId", async (req, reply) => {
    const storeId = String((req.params as any)?.storeId);
    if (!isValidCwsId(storeId)) {
      return reply.status(400).send({ error: "Invalid Chrome Web Store id." });
    }

    try {
      // /detail/<id> redirects to /detail/<slug>/<id>; follow it and parse.
      const res = await cwsFetch(`${CWS_BASE}/detail/${storeId}`);
      if (!res.ok) {
        if (res.status === 204 || res.status === 404) {
          return reply.status(404).send({ error: "Extension not found in the Chrome Web Store." });
        }
        logger.warn({ status: res.status, storeId }, "CWS detail failed");
        return reply.status(502).send({ error: "Chrome Web Store detail unavailable." });
      }
      const html = await res.text();
      const detail = parseDetail(html, storeId);
      if (!detail) {
        return reply.status(404).send({ error: "Extension not found in the Chrome Web Store." });
      }
      return reply.send(detail);
    } catch (err) {
      logger.error({ err, storeId }, "CWS detail request failed");
      return reply.status(502).send({ error: "Unable to reach Chrome Web Store." });
    }
  });

  // Download a CWS extension CRX by store id. Returns the raw CRX bytes so the
  // client can convert it to an Unstable bundle locally (never republished).
  app.get("/extensions/download/:storeId", async (req, reply) => {
    const storeId = String((req.params as any)?.storeId);
    if (!isValidCwsId(storeId)) {
      return reply.status(400).send({ error: "Invalid Chrome Web Store id." });
    }

    const clientIp =
      (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() ||
      req.ip ||
      "unknown";
    const limit = checkRateLimit(clientIp);
    if (!limit.allowed) {
      return reply.status(429).send({
        error: `Rate limit exceeded. Try again in ${Math.ceil(limit.resetIn / 1000)} seconds.`,
        retryAfter: Math.ceil(limit.resetIn / 1000),
      });
    }

    const params = new URLSearchParams();
    params.set("response", "redirect");
    params.set("prodversion", "145.0.0.0");
    params.set("acceptformat", "crx2,crx3");
    params.set("x", `id=${storeId}&uc`);

    try {
      const res = await cwsFetch(`${UPDATE_ENDPOINT}?${params.toString()}`);
      if (res.status === 204) {
        return reply.status(404).send({ error: "Extension not available for download." });
      }
      if (!res.ok) {
        logger.warn({ status: res.status, storeId }, "CWS download failed");
        return reply.status(502).send({ error: "Unable to download extension from Chrome Web Store." });
      }
      const buffer = Buffer.from(await res.arrayBuffer());
      if (buffer.length === 0) {
        return reply.status(404).send({ error: "Empty CRX payload from Chrome Web Store." });
      }
      // Detect CRX magic; if it's not a CRX, something went wrong.
      const magic = buffer.slice(0, 4).toString("latin1");
      if (magic !== "Cr24") {
        logger.warn({ magic, storeId, size: buffer.length }, "CWS download returned non-CRX");
        return reply.status(502).send({ error: "Chrome Web Store did not return a CRX archive." });
      }
      reply.header("content-type", "application/octet-stream");
      reply.header("content-length", String(buffer.length));
      return reply.send(buffer);
    } catch (err) {
      logger.error({ err, storeId }, "CWS download request failed");
      return reply.status(502).send({ error: "Unable to download extension from Chrome Web Store." });
    }
  });
};

export default extensionsRoute;
