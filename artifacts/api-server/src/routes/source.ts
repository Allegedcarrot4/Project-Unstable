import type { FastifyPluginAsync } from "fastify";
import http from "node:http";
import https from "node:https";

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

    try {
      const response = await fetch(url.href, { agent, redirect: "follow" } as any);
      const text = await response.text();
      return reply.status(200).send({ url: url.href, status: response.status, content: text });
    } catch (err) {
      return reply.status(502).send({ error: String((err as Error)?.message ?? "fetch failed") });
    }
  });
};

export default router;
