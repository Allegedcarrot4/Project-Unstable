import type { FastifyPluginAsync } from "fastify";
import healthRouter from "./health";
import authRouter from "./auth";
import aiRouter from "./ai";
import extensionsRouter from "./extensions";
import forgeRouter from "./forge";
import releasesRouter from "./releases";
import sourceRouter from "./source";

const router: FastifyPluginAsync = async (app) => {
  await app.register(healthRouter);
  await app.register(authRouter);
  await app.register(aiRouter);
  await app.register(extensionsRouter);
  await app.register(forgeRouter);
  await app.register(releasesRouter);
  await app.register(sourceRouter, { prefix: "/source" });
};

export default router;
