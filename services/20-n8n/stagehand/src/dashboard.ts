import { readFile } from "node:fs/promises";
import Fastify, { type FastifyServerOptions } from "fastify";
import type { LiveFrames } from "./live.js";
import { RUN_ID, type RunStore } from "./runs.js";

export type DashboardOptions = {
  store: RunStore;
  live: LiveFrames;
  token: string;
  html: string;
  logger?: FastifyServerOptions["logger"];
  clearCache?: (flow: string) => Promise<number>;
};

type IdParams = { Params: { id: string } };
type FlowParams = { Params: { flow: string } };
const flowSchema = {
  params: { type: "object", properties: { flow: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,63}$" } }, required: ["flow"] },
};
const idSchema = {
  params: { type: "object", properties: { id: { type: "string", pattern: RUN_ID.source } }, required: ["id"] },
};

export function buildDashboard({ store, live, token, html, logger = false, clearCache = async () => 0 }: DashboardOptions) {
  const app = Fastify({ logger });

  app.addHook("onRequest", async (req, reply) => {
    if (req.headers.authorization !== `Bearer ${token}`) return reply.code(401).send({ error: "unauthorized" });
  });

  app.get("/", async (_req, reply) => reply.type("text/html; charset=utf-8").header("cache-control", "no-store").send(html));

  app.get("/api/runs", async (req) => {
    const q = req.query as Record<string, string | undefined>;
    return store.list({
      flow: q.flow || undefined,
      status: q.status ? q.status.split(",") : undefined,
      before: q.before || undefined,
      limit: Math.min(Math.max(Number(q.limit) || 50, 1), 1000),
    });
  });

  app.get("/api/flows", async () => store.flowStats());

  // DELETE needs a CORS preflight, so other sites cannot trigger it through the proxy's credentials.
  app.delete<FlowParams>("/api/flows/:flow/cache", { schema: flowSchema }, async (req) => ({
    flow: req.params.flow,
    removed: await clearCache(req.params.flow),
  }));

  app.get<IdParams>("/api/runs/:id", { schema: idSchema }, async (req, reply) => {
    const rec = await store.get(req.params.id);
    return rec ?? reply.code(404).send({ error: "not found" });
  });

  app.get<IdParams>("/api/runs/:id/live.jpg", { schema: idSchema }, async (req, reply) => {
    const frame = live.get(req.params.id);
    if (!frame) return reply.code(404).send({ error: "no live frame" });
    return reply.type("image/jpeg").header("cache-control", "no-store").send(frame);
  });

  app.get<IdParams>("/api/runs/:id/failure.png", { schema: idSchema }, async (req, reply) => {
    try {
      const png = await readFile(store.filePath(req.params.id, "failure.png"));
      return reply.type("image/png").send(png);
    } catch {
      return reply.code(404).send({ error: "no failure screenshot" });
    }
  });

  return app;
}
