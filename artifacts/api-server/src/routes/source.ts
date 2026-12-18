import type { FastifyPluginAsync } from "fastify";
import http from "node:http";
import https from "node:https";

// Default browser user-agent used when the client doesn't send one, so proxied
// sites don't block or degrade requests coming from the proxy.
const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/** Minify HTML on the fly: collapse whitespace outside tags, strip comments. */
function minifyHtml(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/>\s+</g, "><")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** Minify CSS: strip comments and unnecessary whitespace. */
function minifyCss(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, " ")
    .replace(/;\s*/g, ";")
    .replace(/{\s*/g, "{")
    .replace(/}\s*/g, "}")
    .replace(/:\s*/g, ":")
    .trim();
}

/** Minify JS: strip single-line and block comments, collapse whitespace. */
function minifyJs(text: string): string {
  // Strip block comments /* ... */ (but not URLs like http://)
  let result = text.replace(/\/\*[\s\S]*?\*\//g, "");
  // Strip line comments // ... (but not https:// or http://)
  result = result.replace(/([^:])(\/\/.*$)/gm, "$1");
  // Collapse whitespace
  result = result.replace(/\s+/g, " ");
  return result.trim();
}

function contentTypeFor(ct: string | undefined): string | undefined {
  if (!ct) return undefined;
  const lower = ct.toLowerCase();
  if (lower.includes("text/html")) return "html";
  if (lower.includes("text/css")) return "css";
  if (lower.includes("javascript") || lower.includes("ecmascript")) return "js";
  return undefined;
}

const router: FastifyPluginAsync = async (app) => {
  // ─── Generic proxy fetch with UA spoofing + referrer control + minify ───
  app.get("/fetch", async (req, reply) => {
    const target = (req.query as any)?.url;
    if (!target || typeof target !== "string") {
      return reply.status(400).send({ error: "url query parameter required" });
    }

    let url: URL;
    try {
      url = new URL(target);
    } catch {
      return reply.status(400).send({ error: "invalid url" });
    }

    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return reply.status(400).send({ error: "only http(s) urls are supported" });
    }

    const minify = (req.query as any)?.minify !== "false";
    const agent = url.protocol === "https:" ? new https.Agent({ rejectUnauthorized: false }) : new http.Agent();

    // Build outgoing headers: spoof UA, strip/control Referer.
    const headers: Record<string, string> = {};
    const incomingUa = (req.headers as any)["user-agent"];
    headers["user-agent"] = incomingUa || DEFAULT_UA;

    // Referrer control: never forward the proxy's own Referer to the target site.
    // If the client explicitly sends a referrer we pass it through, otherwise omit.
    const incomingRef = (req.headers as any)["referer"];
    if (incomingRef) headers["referer"] = incomingRef;

    try {
      const response = await fetch(url.href, {
        agent,
        redirect: "follow",
        headers,
      } as any);

      const contentType = response.headers.get("content-type");
      const kind = contentType ? contentTypeFor(contentType) : undefined;

      // Stream binary/octet content as-is (downloads, images, etc.)
      if (
        kind === undefined &&
        (!contentType ||
          contentType.startsWith("image/") ||
          contentType.startsWith("audio/") ||
          contentType.startsWith("video/") ||
          contentType.includes("octet-stream"))
      ) {
        const buffer = Buffer.from(await response.arrayBuffer());
        reply
          .status(response.status)
          .headers({ "content-type": contentType || "application/octet-stream" })
          .send(buffer);
        return;
      }

      const text = await response.text();
      let body = text;

      // Minify HTML/CSS/JS on the fly when requested.
      if (minify && kind) {
        try {
          if (kind === "html") body = minifyHtml(text);
          else if (kind === "css") body = minifyCss(text);
          else if (kind === "js") body = minifyJs(text);
        } catch {
          // If minification fails, fall back to unminified text.
        }
      }

      reply.status(response.status);
      if (contentType) reply.header("content-type", contentType);
      return reply.send(body);
    } catch (err) {
      return reply.status(502).send({ error: String((err as Error)?.message ?? "fetch failed") });
    }
  });

  // ─── Binary download endpoint: streams proxied files with proper headers ───
  app.get("/download", async (req, reply) => {
    const target = (req.query as any)?.url;
    const filename = (req.query as any)?.filename;
    if (!target || typeof target !== "string") {
      return reply.status(400).send({ error: "url query parameter required" });
    }

    let url: URL;
    try {
      url = new URL(target);
    } catch {
      return reply.status(400).send({ error: "invalid url" });
    }

    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return reply.status(400).send({ error: "only http(s) urls are supported" });
    }

    const headers: Record<string, string> = {};
    const incomingUa = (req.headers as any)["user-agent"];
    headers["user-agent"] = incomingUa || DEFAULT_UA;

    try {
      const response = await fetch(url.href, { agent: undefined, redirect: "follow", headers } as any);

      const contentType = response.headers.get("content-type");
      const disposition = response.headers.get("content-disposition");
      const suggestedFilename = filename || disposition ? (disposition || "").replace(/^.*filename="?([^"]*)"?.*$/, "$1") : "";

      reply.status(response.status);
      if (contentType) reply.header("content-type", contentType);
      if (disposition) reply.header("content-disposition", disposition);
      if (suggestedFilename) reply.header("x-suggested-filename", suggestedFilename);
      if (response.headers.get("content-length")) {
        reply.header("content-length", response.headers.get("content-length")!);
      }

      const body = await response.arrayBuffer();
      return reply.send(Buffer.from(body));
    } catch (err) {
      return reply.status(502).send({ error: String((err as Error)?.message ?? "download failed") });
    }
  });
};

export default router;
