import type { FastifyPluginAsync } from "fastify";
import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";

type ReferrerPolicy = "default" | "strip" | "origin";

const router: FastifyPluginAsync = async (app) => {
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

    const agent = url.protocol === "https:" ? new https.Agent({ rejectUnauthorized: false }) : new http.Agent();

    // Referrer control: strip or rewrite the Referer header so the target
    // site cannot see where the request came from.
    const referrerPolicy = normalizeReferrerPolicy((req.query as any)?.referrerPolicy);

    const fetchOptions: Record<string, unknown> = { agent, redirect: "follow" };
    const referrer = buildReferrer(referrerPolicy, url);
    if (referrerPolicy !== "default") fetchOptions.referrer = referrer;

    try {
      const response = await fetch(url.href, fetchOptions as any);

      // Stream the origin response body to the client instead of buffering the
      // whole body in memory. Node's fetch already hands us the decoded body
      // (gzip/brotli are decompressed automatically), so drop the origin's
      // content-encoding and content-length: the byte count may change and the
      // body is no longer encoded the way those headers claim.
      const headers = new Headers(response.headers);
      headers.delete("content-length");
      headers.delete("content-encoding");

      const body = response.body
        ? Readable.fromWeb(response.body as unknown as ReadableStream<Uint8Array>)
        : Readable.from([]);

      reply.status(response.status);
      try {
        // Preserve the origin's reason phrase (statusText) best-effort.
        (reply.raw as http.ServerResponse).statusMessage = response.statusText;
      } catch {
        // statusMessage is cosmetic; Fastify/Node set the reason phrase.
      }
      reply.headers(Object.fromEntries(headers.entries()) as Record<string, string>);

      return reply.send(body);
    } catch (err) {
      return reply.status(502).send({ error: String((err as Error)?.message ?? "fetch failed") });
    }
  });
};

/**
 * Coerce an arbitrary query value into one of the supported referrer policies.
 * Anything unrecognized falls back to "default" so an invalid value never
 * changes behavior unexpectedly.
 */
function normalizeReferrerPolicy(value: unknown): ReferrerPolicy {
  if (value === "default" || value === "strip" || value === "origin") return value;
  return "default";
}

/**
 * Builds the `referrer` option for Node's fetch based on the policy:
 * - "default": empty string lets the runtime send its normal Referer.
 * - "strip": "" sends no Referer header at all.
 * - "origin": the target's own origin, so the destination learns only where
 *   the request is going, not which page linked to it.
 */
function buildReferrer(policy: ReferrerPolicy, url: URL): string {
  switch (policy) {
    case "strip":
      return "";
    case "origin":
      return url.origin;
    default:
      return "";
  }
}

export default router;
