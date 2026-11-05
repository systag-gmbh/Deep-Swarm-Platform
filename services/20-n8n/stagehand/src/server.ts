import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { localBrowser, Stagehand, type Page } from "@browserbasehq/stagehand";
import { generate } from "./llm.js";
import { requireEnv } from "./env.js";
import { RunRequest } from "./definition.js";
import { run, StepError } from "./runner.js";
import { clearCache } from "./steps.js";
import { RunStore, stripQuery, type RunResult } from "./runs.js";
import { LiveFrames } from "./live.js";
import { buildDashboard } from "./dashboard.js";

const app = Fastify({ logger: true, bodyLimit: 1024 * 1024 });
const TOKEN = requireEnv("API_TOKEN");
const PROFILE_DIR = process.env.PROFILE_DIR ?? "./profiles";
const MAX_BROWSERS = Number(process.env.MAX_BROWSERS ?? 2);
const MAX_QUEUED = Number(process.env.MAX_QUEUED ?? 10);
const RUN_TIMEOUT_MS = Number(process.env.RUN_TIMEOUT_MS ?? 300_000);
const DASHBOARD_TOKEN = requireEnv("DASHBOARD_TOKEN");
const DASHBOARD_PORT = Number(process.env.DASHBOARD_PORT ?? 3001);
const store = new RunStore(
  process.env.RUNS_DIR ?? "./runs",
  Number(process.env.RUN_RETENTION_DAYS ?? 7),
  (err, msg) => app.log.warn({ err }, msg),
);
const live = new LiveFrames(Number(process.env.LIVE_FRAME_MS ?? 1000));

// A crashed browser can leave page.url() or metrics() hanging; the run result must not wait on them.
function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  return Promise.race([work, sleep(ms, undefined, { ref: false })]).catch(() => undefined);
}

async function snapshot(page: Page | undefined, sh: Stagehand | undefined): Promise<Pick<RunResult, "finalUrl" | "metrics">> {
  const url = page && (await within(page.url(), 2000));
  const m = sh && (await within(sh.metrics(), 2000));
  return {
    ...(url && { finalUrl: stripQuery(url) }),
    ...(m && { metrics: { promptTokens: m.totalPromptTokens, completionTokens: m.totalCompletionTokens, inferenceMs: m.totalInferenceTimeMs } }),
  };
}

type Browser = Awaited<ReturnType<typeof localBrowser.launch>>;
const openBrowsers = new Set<Browser>();

// One Chrome per profile dir at a time, Chrome locks the directory otherwise.
const locks = new Map<string, Promise<unknown>>();
function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (locks.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  locks.set(key, next);
  next.catch(() => {}).finally(() => {
    if (locks.get(key) === next) locks.delete(key);
  });
  return next;
}

// Each Chromium needs several hundred MB, so different flows must not all launch at once.
let active = 0;
const waiting: (() => void)[] = [];
async function withBrowserSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (active < MAX_BROWSERS) active++;
  else await new Promise<void>((resolve) => waiting.push(resolve));
  try {
    return await fn();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}

class RunTimeout extends Error {}

async function withTimeout<T>(work: Promise<T>, ms: number, onTimeout: () => Promise<unknown>): Promise<T> {
  // The losing promise rejects once the browser is closed; unhandled, that would crash the process.
  work.catch(() => {});
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout().catch(() => {});
      reject(new RunTimeout(`run timed out after ${ms} ms`));
    }, ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

let pending = 0;

app.addHook("onRequest", async (req, reply) => {
  if (req.url === "/health") return;
  if (req.headers.authorization !== `Bearer ${TOKEN}`) {
    return reply.code(401).send({ error: "unauthorized" });
  }
});

// Docker healthcheck polls this; info-level request logs would drown the rest.
app.get("/health", { logLevel: "warn" }, async () => ({ ok: true }));

app.post("/run", async (req, reply) => {
  const parsed = RunRequest.safeParse(req.body);
  if (!parsed.success) return reply.code(400).send({ ok: false, error: parsed.error.issues });
  const def = parsed.data;

  if (pending >= MAX_BROWSERS + MAX_QUEUED) return reply.code(503).send({ ok: false, error: "too many queued runs" });
  pending++;
  try {
    const { id } = await store.create(def);
    return await serialized(def.flow, () => withBrowserSlot(() => execute(def, id, req, reply)));
  } finally {
    pending--;
  }
});

async function execute(def: RunRequest, runId: string, req: FastifyRequest, reply: FastifyReply) {
  const userDataDir = join(PROFILE_DIR, def.flow);
  // Stale locks survive container restarts and make Chrome refuse the profile.
  for (const f of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
    await rm(join(userDataDir, f), { force: true });
  }
  // Chrome keeps the Stagehand extension's service worker cached across SDK upgrades, which breaks the protocol handshake.
  await rm(join(userDataDir, "Default", "Service Worker"), { recursive: true, force: true });

  store.start(runId);
  const started = Date.now();
  let browser: Browser | undefined;
  let sh: Stagehand | undefined;
  let page: Page | undefined;
  let stopLive: (() => void) | undefined;
  let done = false;
  const logs: { message: string }[] = [];

  try {
    browser = await localBrowser.launch({
      headless: true,
      chromiumSandbox: false,
      executablePath: process.env.CHROME_PATH,
      userDataDir,
      preserveUserDataDir: true,
      viewport: { width: 1280, height: 720 },
      locale: "de-DE",
    });
    openBrowsers.add(browser);
    const b = browser;
    sh = await Stagehand.create({
      browser: b,
      model: { generate },
      logging: {
        level: "info",
        onLog: (log) => {
          store.log(runId, log);
          logs.push(log);
        },
      },
    });
    const s = sh;
    const result = await withTimeout(
      (async () => {
        const p = await b.context.activePage();
        if (!p) throw new Error("no active page after launch");
        if (done) throw new Error("run ended before live capture started");
        page = p;
        stopLive = live.start(runId, p);
        return run(s, p, def, (u) => store.step(runId, u), logs);
      })(),
      RUN_TIMEOUT_MS,
      () => b.close(),
    );
    await store.finish(runId, { status: "ok", data: result.data, ...(await snapshot(page, sh)) });
    return { ok: true, flow: def.flow, durationMs: Date.now() - started, ...result };
  } catch (err) {
    req.log.error({ err, flow: def.flow, runId }, "run failed");
    const error = String(err instanceof Error ? err.message : err);
    const status: RunResult["status"] = err instanceof StepError ? "failed" : err instanceof RunTimeout ? "timeout" : "error";
    if (status !== "timeout" && page) {
      const png = await within(page.screenshot({ type: "png", caret: "initial" }), 5000);
      if (png) await store.saveFile(runId, "failure.png", png);
    }
    await store.finish(runId, {
      status,
      error,
      ...(err instanceof StepError && { failedStep: err.index }),
      ...(status !== "timeout" && (await snapshot(page, sh))),
    });
    const body = { ok: false, flow: def.flow, durationMs: Date.now() - started, error };
    if (err instanceof StepError) return reply.code(422).send({ ...body, failedStep: err.index, trace: err.trace });
    if (err instanceof RunTimeout) return reply.code(504).send(body);
    return reply.code(500).send(body);
  } finally {
    done = true;
    stopLive?.();
    await sh?.close().catch(() => {});
    if (browser) {
      openBrowsers.delete(browser);
      await browser.close().catch(() => {});
    }
  }
}

await store.recover();
await store.sweep();
setInterval(() => void store.sweep(), 3_600_000).unref();

const html = await readFile(new URL("./dashboard.html", import.meta.url), "utf8");
// Polling every second would flood info-level request logs.
const dashboard = buildDashboard({ store, live, token: DASHBOARD_TOKEN, html, logger: { level: "warn" }, clearCache });

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, async () => {
    app.log.info({ signal }, "shutting down");
    // Closing the browsers fails in-flight runs fast, so app.close() does not wait out RUN_TIMEOUT_MS.
    await Promise.allSettled([...openBrowsers].map((b) => b.close()));
    await Promise.allSettled([app.close(), dashboard.close()]);
    process.exit(0);
  });
}

await dashboard.listen({ host: "0.0.0.0", port: DASHBOARD_PORT });
await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? 3000) });
