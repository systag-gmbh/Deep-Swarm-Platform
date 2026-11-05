import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RUN_ID, RunStore, stripQuery } from "./runs.js";
import type { RunRequest } from "./definition.js";

const tmp = () => mkdtemp(join(tmpdir(), "runs-"));
const readRun = async (dir: string, id: string) => JSON.parse(await readFile(join(dir, id, "run.json"), "utf8"));

const req: RunRequest = {
  flow: "tender",
  steps: [
    { type: "goto", url: "https://example.com/login?session=abc#top" },
    { type: "act", id: "login", instruction: "log in with %user% and %pass%", variables: { user: "robin", pass: "s3cret-pw" } },
    { type: "wait", state: "networkidle", ms: 500 },
  ],
};

test("create writes a queued run with pending steps", async () => {
  const dir = await tmp();
  const store = new RunStore(dir, 7);
  const rec = await store.create(req, new Date("2026-10-12T09:14:03.120Z"));
  assert.match(rec.id, RUN_ID);
  assert.ok(rec.id.startsWith("2026-10-12T09-14-03Z-tender-"));
  const disk = await readRun(dir, rec.id);
  assert.equal(disk.status, "queued");
  assert.equal(disk.queuedAt, "2026-10-12T09:14:03.120Z");
  assert.deepEqual(disk.steps.map((s: { status: string }) => s.status), ["pending", "pending", "pending"]);
  assert.equal(disk.steps[0].url, "https://example.com/login");
  assert.deepEqual(disk.steps[1].variables, ["user", "pass"]);
  assert.equal(disk.steps[2].wait, "networkidle 500ms");
});

test("variable values never reach the file", async () => {
  const dir = await tmp();
  const store = new RunStore(dir, 7);
  const { id } = await store.create(req);
  store.start(id);
  store.log(id, { level: "info", message: "typed s3cret-pw into field", data: { value: "s3cret-pw" } });
  store.step(id, { index: 1, status: "failed", ms: 10, error: "could not type s3cret-pw" });
  await store.finish(id, { status: "failed", error: "step 1 failed: s3cret-pw", failedStep: 1 });
  const raw = await readFile(join(dir, id, "run.json"), "utf8");
  assert.ok(!raw.includes("s3cret-pw"));
  assert.ok(!raw.includes("robin"));
  assert.ok(raw.includes("***"));
});

test("start, step, finish update the record", async () => {
  const dir = await tmp();
  const store = new RunStore(dir, 7);
  const { id } = await store.create(req, new Date("2026-10-12T09:00:00.000Z"));
  store.start(id, new Date("2026-10-12T09:00:02.000Z"));
  store.step(id, { index: 0, status: "running" });
  store.step(id, { index: 0, status: "ok", ms: 900 });
  store.step(id, { index: 1, status: "running" });
  await store.finish(id, { status: "timeout", error: "run timed out" }, new Date("2026-10-12T09:00:12.000Z"));
  const disk = await readRun(dir, id);
  assert.equal(disk.status, "timeout");
  assert.equal(disk.durationMs, 10_000);
  assert.equal(disk.steps[0].status, "ok");
  assert.equal(disk.steps[0].ms, 900);
  assert.equal(disk.steps[1].status, "aborted");
  assert.equal(disk.steps[2].status, "pending");
});

test("logs keep info and above, capped at 500", async () => {
  const dir = await tmp();
  const store = new RunStore(dir, 7);
  const { id } = await store.create(req);
  store.log(id, { level: "debug", message: "noise", data: {} });
  for (let i = 0; i < 510; i++) store.log(id, { level: "info", message: `m${i}`, data: {} });
  await store.finish(id, { status: "ok" });
  const disk = await readRun(dir, id);
  assert.equal(disk.logs.length, 500);
  assert.equal(disk.logsDropped, 10);
  assert.equal(disk.logs[0].message, "m10");
});

test("get returns active runs from memory and finished runs from disk", async () => {
  const dir = await tmp();
  const store = new RunStore(dir, 7);
  const { id } = await store.create(req);
  store.start(id);
  assert.equal((await store.get(id))?.status, "running");
  await store.finish(id, { status: "ok", data: { a: 1 } });
  assert.deepEqual((await store.get(id))?.data, { a: 1 });
  assert.equal(await store.get("2026-01-01T00-00-00Z-none-0000"), undefined);
});

test("write failures never throw", async () => {
  const base = await tmp();
  const file = join(base, "not-a-dir");
  await writeFile(file, "x");
  const errors: string[] = [];
  const store = new RunStore(file, 7, (_err, msg) => errors.push(msg));
  const { id } = await store.create(req);
  store.start(id);
  store.step(id, { index: 0, status: "ok", ms: 1 });
  await store.saveFile(id, "failure.png", new Uint8Array([1]));
  await store.finish(id, { status: "ok" });
  assert.ok(errors.length > 0);
});

test("stripQuery drops query and fragment", () => {
  assert.equal(stripQuery("https://a.example/x?y=1#z"), "https://a.example/x");
  assert.equal(stripQuery("not a url?x"), "not a url");
});

const one = (flow: string): RunRequest => ({ flow, steps: [{ type: "wait", ms: 0 }] });

test("list splits active and recent, filters, paginates", async () => {
  const dir = await tmp();
  const store = new RunStore(dir, 7);
  const a = await store.create(one("alpha"), new Date("2026-10-12T09:00:00Z"));
  await store.finish(a.id, { status: "ok" });
  const b = await store.create(one("beta"), new Date("2026-10-12T09:01:00Z"));
  await store.finish(b.id, { status: "failed", failedStep: 0, error: "x" });
  const c = await store.create(one("alpha"), new Date("2026-10-12T09:02:00Z"));
  store.start(c.id);

  const all = await store.list();
  assert.deepEqual(all.active.map((r) => r.id), [c.id]);
  assert.deepEqual(all.recent.map((r) => r.id), [b.id, a.id]);
  assert.equal(all.recent[0]?.stepCount, 1);

  assert.deepEqual((await store.list({ flow: "alpha" })).recent.map((r) => r.id), [a.id]);
  assert.deepEqual((await store.list({ status: ["failed", "error"] })).recent.map((r) => r.id), [b.id]);

  const page1 = await store.list({ limit: 1 });
  assert.deepEqual(page1.recent.map((r) => r.id), [b.id]);
  assert.equal(page1.next, b.id);
  const page2 = await store.list({ limit: 1, before: page1.next });
  assert.deepEqual(page2.recent.map((r) => r.id), [a.id]);
  assert.equal(page2.next, undefined);
});

test("skips unreadable run.json", async () => {
  const dir = await tmp();
  const store = new RunStore(dir, 7);
  const bad = "2026-10-12T08-00-00Z-broken-abcd";
  await mkdir(join(dir, bad));
  await writeFile(join(dir, bad, "run.json"), "{ not json");
  const ok = await store.create(one("alpha"));
  await store.finish(ok.id, { status: "ok" });
  assert.deepEqual((await store.list()).recent.map((r) => r.id), [ok.id]);
  assert.equal(await store.recover(), 0);
});

test("sweep deletes old finished runs and keeps recent and active ones", async () => {
  const dir = await tmp();
  const store = new RunStore(dir, 7);
  const now = new Date("2026-10-20T00:00:00Z");
  const old = await store.create(one("alpha"), new Date("2026-10-01T00:00:00Z"));
  await store.finish(old.id, { status: "ok" }, new Date("2026-10-01T00:01:00Z"));
  const recent = await store.create(one("alpha"), new Date("2026-10-19T00:00:00Z"));
  await store.finish(recent.id, { status: "ok" }, new Date("2026-10-19T00:01:00Z"));
  const active = await store.create(one("alpha"), new Date("2026-10-01T00:00:00Z"));
  store.start(active.id);
  await store.flush(active.id);
  const orphan = "2026-10-01T00-00-00Z-orphan-0000";
  await mkdir(join(dir, orphan));
  const longAgo = new Date("2026-10-01T00:00:00Z");
  await utimes(join(dir, orphan), longAgo, longAgo);

  assert.equal(await store.sweep(now), 2);
  await assert.rejects(stat(join(dir, old.id)));
  await assert.rejects(stat(join(dir, orphan)));
  await stat(join(dir, recent.id));
  await stat(join(dir, active.id));
});

test("recover marks queued and running runs from a previous process as error", async () => {
  const dir = await tmp();
  const first = new RunStore(dir, 7);
  const q = await first.create(one("alpha"));
  const r = await first.create(one("beta"));
  first.start(r.id);
  first.step(r.id, { index: 0, status: "running" });
  await first.flush(r.id);

  const second = new RunStore(dir, 7);
  assert.equal(await second.recover(new Date("2026-10-12T10:00:00Z")), 2);
  for (const id of [q.id, r.id]) {
    const rec = await second.get(id);
    assert.equal(rec?.status, "error");
    assert.equal(rec?.error, "service restarted");
    assert.equal(rec?.finishedAt, "2026-10-12T10:00:00.000Z");
    assert.equal(rec?.durationMs, Date.parse("2026-10-12T10:00:00Z") - Date.parse(rec?.startedAt ?? rec?.queuedAt ?? ""));
    assert.ok(rec?.steps.every((s) => s.status !== "running"));
  }
  assert.equal((await second.get(r.id))?.steps[0]?.status, "aborted");
});

test("redaction replaces the longest secret first so overlapping secrets do not leak", async () => {
  const dir = await tmp();
  const store = new RunStore(dir, 7);
  const rec = await store.create({
    flow: "tender",
    steps: [{ type: "act", id: "login", instruction: "x", variables: { user: "robin", pass: "robin2024!" } }],
  });
  store.log(rec.id, { level: "info", message: "typed robin2024! for robin", data: {} });
  await store.finish(rec.id, { status: "ok" });
  const raw = await readFile(join(dir, rec.id, "run.json"), "utf8");
  assert.ok(!raw.includes("robin"));
  assert.ok(!raw.includes("2024!"));
});

test("list serves finished runs from the cache until sweep evicts them", async () => {
  const dir = await tmp();
  const store = new RunStore(dir, 7);
  const rec = await store.create(one("alpha"), new Date("2026-10-01T00:00:00Z"));
  await store.finish(rec.id, { status: "ok" }, new Date("2026-10-01T00:01:00Z"));
  await rm(join(dir, rec.id, "run.json"));
  assert.deepEqual((await store.list({ flow: "alpha", status: ["ok"] })).recent.map((r) => r.id), [rec.id]);
  assert.equal(await store.sweep(new Date("2026-10-20T00:00:00Z")), 1);
  assert.deepEqual((await store.list()).recent, []);
});

test("list summaries carry token metrics", async () => {
  const store = new RunStore(await tmp(), 7);
  const r = await store.create(one("alpha"));
  await store.finish(r.id, { status: "ok", metrics: { promptTokens: 19040, completionTokens: 2701, inferenceMs: 16200 } });
  assert.deepEqual((await store.list()).recent[0]?.metrics, { promptTokens: 19040, completionTokens: 2701, inferenceMs: 16200 });
});

test("query strings in errors and logs are dropped", async () => {
  const dir = await tmp();
  const store = new RunStore(dir, 7);
  const { id } = await store.create(one("alpha"));
  store.log(id, { level: "warn", message: "navigated to https://a.example/cb?token=abc123#x", data: { url: "https://a.example/cb?token=abc123" } });
  store.step(id, { index: 0, status: "failed", ms: 1, error: "net::ERR at https://a.example/cb?token=abc123 (retry)" });
  await store.finish(id, { status: "failed", failedStep: 0, error: "step 0 failed: https://a.example/cb?token=abc123" });
  const raw = await readFile(join(dir, id, "run.json"), "utf8");
  assert.ok(!raw.includes("abc123"));
  const rec = JSON.parse(raw);
  assert.equal(rec.steps[0].error, "net::ERR at https://a.example/cb (retry)");
  assert.equal(rec.logs[0].message, "navigated to https://a.example/cb");
});

test("summaries count cached steps and every step that called the llm", async () => {
  const store = new RunStore(await tmp(), 7);
  const schema = { type: "object" };
  const r = await store.create({ flow: "alpha", steps: [
    { type: "act", id: "a", instruction: "x" },
    { type: "act", id: "b", instruction: "y" },
    { type: "act", id: "c", instruction: "z" },
    { type: "extract", id: "d", instruction: "e", schema },
    { type: "extract", id: "f", instruction: "g", schema },
    { type: "attribute", id: "h", instruction: "i", attribute: "href" },
    { type: "goto", url: "https://a.example" },
  ] });
  store.step(r.id, { index: 0, status: "hit", ms: 1 });
  store.step(r.id, { index: 1, status: "hit", ms: 1 });
  store.step(r.id, { index: 2, status: "miss", ms: 1 });
  store.step(r.id, { index: 3, status: "ok", ms: 1 });
  store.step(r.id, { index: 4, status: "skipped", ms: 0 });
  store.step(r.id, { index: 5, status: "unscoped", ms: 1 });
  store.step(r.id, { index: 6, status: "ok", ms: 1 });
  await store.finish(r.id, { status: "ok" });
  assert.deepEqual((await store.list()).recent[0]?.cache, { hit: 2, llm: 3 });
});

test("flowStats aggregates finished runs per flow", async () => {
  const store = new RunStore(await tmp(), 7);
  const m = (p: number) => ({ promptTokens: p, completionTokens: 10, inferenceMs: 1000 });
  const a1 = await store.create(one("alpha"), new Date("2026-10-12T09:00:00Z"));
  await store.finish(a1.id, { status: "ok", metrics: m(100) });
  const a2 = await store.create(one("alpha"), new Date("2026-10-12T10:00:00Z"));
  await store.finish(a2.id, { status: "timeout" });
  const b1 = await store.create(one("beta"), new Date("2026-10-12T09:30:00Z"));
  await store.finish(b1.id, { status: "ok", metrics: m(50) });
  const running = await store.create(one("alpha"));
  store.start(running.id);

  const stats = await store.flowStats();
  assert.deepEqual(stats.map((s) => s.flow), ["alpha", "beta"]);
  assert.deepEqual(stats[0], {
    flow: "alpha", runs: 2, failed: 1, promptTokens: 100, completionTokens: 10, inferenceMs: 1000,
    cachedSteps: 0, llmSteps: 0, lastRunAt: "2026-10-12T10:00:00.000Z",
  });
  assert.equal(stats[1]?.runs, 1);
});

test("create records a cache refresh", async () => {
  const dir = await tmp();
  const store = new RunStore(dir, 7);
  const refreshed = await store.create({ ...req, refreshCache: true });
  assert.equal((await readRun(dir, refreshed.id)).refreshCache, true);
  const plain = await store.create(req);
  assert.equal((await readRun(dir, plain.id)).refreshCache, undefined);
});
