import Fastify from "fastify";
import fastifyCompress from "@fastify/compress";
import fastifyStatic from "@fastify/static";
import fastifyCors from "@fastify/cors";
import fastifyFormbody from "@fastify/formbody";
import { createBareServer } from "@tomphttp/bare-server-node";
import path from "path";
import { fileURLToPath } from "url";
import { createRequire } from "module";
import http from "http";
import https from "https";
import zlib from "node:zlib";
import { createServer } from "http";
import router from "./routes";
import { logger } from "./lib/logger";
import type { IncomingMessage } from "http";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

const httpAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 128,
  maxFreeSockets: 32,
  keepAliveMsecs: 30000,
  timeout: 30000,
});
const httpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 128,
  maxFreeSockets: 32,
  keepAliveMsecs: 30000,
  timeout: 30000,
});

export const bare1 = createBareServer("/api/cdn/",  { logErrors: false, blockLocal: true, httpAgent, httpsAgent, connectionLimiter: { maxConnectionsPerIP: 200 } });
export const bare2 = createBareServer("/api/cdn2/", { logErrors: false, blockLocal: true, httpAgent, httpsAgent, connectionLimiter: { maxConnectionsPerIP: 200 } });
export const bare3 = createBareServer("/api/cdn3/", { logErrors: false, blockLocal: true, httpAgent, httpsAgent, connectionLimiter: { maxConnectionsPerIP: 200 } });
export const bare4 = createBareServer("/api/cdn4/", { logErrors: false, blockLocal: true, httpAgent, httpsAgent, connectionLimiter: { maxConnectionsPerIP: 200 } });
export const bare5 = createBareServer("/api/cdn5/", { logErrors: false, blockLocal: true, httpAgent, httpsAgent, connectionLimiter: { maxConnectionsPerIP: 200 } });
export const bares = [bare1, bare2, bare3, bare4, bare5];

type WispHandler = (req: IncomingMessage, socket: any, head?: Buffer) => void;
export let wispHandler: WispHandler | null = null;

try {
  const { server: wisp, logging } = await import("@mercuryworkshop/wisp-js/server");
  Object.assign(wisp.options, {
    dns_method: "resolve",
    dns_servers: ["1.1.1.3", "1.0.0.3"],
    dns_result_order: "ipv4first",
    wisp_motd: "Unstable Node",
    // MoonBeam-compatible extensions
    extensions: {
      // Extension 0x04: MOTD (Message of the Day)
      motd: "Unstable Node - MoonBeam Compatible",
      // Extension 0x05: Stream Open Confirmation
      stream_open_confirmation: true,
      // Extension 0x01: UDP support
      udp: true,
    },
  });
  wispHandler = wisp.routeRequest as WispHandler;
  logger.info("Wisp protocol enabled at /api/wisp/ (MoonBeam compatible)");
} catch (err) {
  logger.warn({ err }, "wisp-js not available — Wisp disabled");
}

function resolvePkgDist(pkg: string): string {
  const mainPath = require.resolve(pkg);
  const pkgRoot = path.dirname(path.dirname(mainPath));
  return path.join(pkgRoot, "dist");
}

const app = Fastify({
  logger: false,
  serverFactory: (handler) => {
    const server = createServer();

    server.on("request", (req, res) => {
      try {
        for (const bare of bares) {
          if (bare.shouldRoute(req)) { bare.routeRequest(req, res); return; }
        }
      } catch (e) {
        logger.error({ err: e, url: req.url }, "Bare server routing error — falling back to Fastify");
      }
      handler(req, res);
    });

    server.on("upgrade", (req, socket, head) => {
      try {
        if (req.url?.startsWith("/api/wisp/") && wispHandler) {
          wispHandler(req, socket, head);
          return;
        }
        for (const bare of bares) {
          if (bare.shouldRoute(req)) { bare.routeUpgrade(req, socket, head); return; }
        }
      } catch (e) {
        logger.error({ err: e, url: req.url }, "Upgrade handler error");
      }
      socket.destroy();
    });

    return server;
  },
});

await app.register(fastifyCompress, {
  // Brotli is the right codec here: it is the strongest option every browser
  // accepts, and there is no lz4/zstd Content-Encoding in browsers. The default
  // brotli level (11) is far too slow for per-response work though — quality 4
  // lands near gzip -9 size at a fraction of the CPU, which is what a
  // latency-bound API wants. gzip stays as the fallback for old clients.
  encodings: ["br", "gzip", "deflate"],
  threshold: 512,
  brotliOptions: {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
      [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
    },
  },
  zlibOptions: { level: 6 },
});

await app.register(fastifyCors, {
  origin: (origin, callback) => {
    const allowed = (process.env.CORS_ORIGINS || "").split(",").map((s: string) => s.trim()).filter(Boolean);
    // No Origin header: same-origin request or direct API call — CORS not
    // needed, don't error. The browser enforces CORS on cross-origin reads.
    if (!origin) return callback(null, true);

    // Explicit allowlist always wins.
    if (allowed.length > 0) {
      if (allowed.some((o: string) => origin === o || origin.endsWith("." + o.replace(/^https?:\/\//, "")))) {
        return callback(null, true);
      }
      // Deny without erroring: the browser blocks cross-origin reads itself.
      return callback(null, false);
    }

    // No CORS_ORIGINS set: default-deny except localhost dev origins. This
    // lets the Vite dev server (default port 5173) proxy to the API without
    // requiring CORS_ORIGINS, while blocking arbitrary cross-origin callers.
    try {
      const parsed = new URL(origin);
      const isLocalhost =
        parsed.hostname === "localhost" ||
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "::1";
      if (isLocalhost) return callback(null, true);
    } catch {}
    // Deny without erroring: the browser blocks cross-origin reads itself.
    return callback(null, false);
  },
  credentials: true,
});

await app.register(fastifyFormbody);

// ─── Bare-as-module3 static ───────────────────────────────────────────────────
const bareModDist = resolvePkgDist("@mercuryworkshop/bare-as-module3");
await app.register(fastifyStatic, {
  root: bareModDist,
  prefix: "/api/baremod/",
  decorateReply: false,
});

app.get("/", async (_req, reply) => {
  return reply.send({ status: "ok", service: "api-server" });
});

// ─── API routes ───────────────────────────────────────────────────────────────
app.register(router, { prefix: "/api" });

// ─── DuckDuckGo search suggestions ───────────────────────────────────────────
app.get("/return", async (req, reply) => {
  const q = (req.query as any)?.q;

  if (!q || typeof q !== "string") {
    return reply.status(401).send({ error: "query parameter?" });
  }

  try {
    const response = await fetch(`https://duckduckgo.com/ac/?q=${encodeURIComponent(q)}`);
    if (!response.ok) {
      return reply.status(response.status).send();
    }
    return reply.send(await response.json());
  } catch {
    return reply.status(500).send({ error: "request failed" });
  }
});

export default app;
