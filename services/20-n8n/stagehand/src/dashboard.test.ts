import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDashboard } from "./dashboard.js";
import { LiveFrames } from "./live.js";
import { RunStore } from "./runs.js";

const auth = { authorization: "Bearer t0ken" };

async function setup() {
  const store = new RunStore(await mkdtemp(join(tmpdir(), "dash-")), 7);
  const live = new LiveFrames(1000);
  const app = buildDashboard({ store, live, token: "t0ken", html: "<!doctype html><title>x</title>" });
  return { store, live, app };
}

test("rejects requests without the token", async () => {
  const { app } = await setup();
  assert.equal((await app.inject({ url: "/api/runs" })).statusCode, 401);
  assert.equal((await app.inject({ url: "/", headers: { authorization: "Bearer wrong" } })).statusCode, 401);
});

test("serves the html page", async () => {
  const { app } = await setup();
  const res = await app.inject({ url: "/", headers: auth });
  assert.equal(res.statusCode, 200);
  assert.match(String(res.headers["content-type"]), /text\/html/);
});

test("lists runs filtered by flow and status", async () => {
  const { app, store } = await setup();
  const a = await store.create({ flow: "alpha", steps: [{ type: "wait", ms: 0 }] });
  await store.finish(a.id, { status: "ok" });
  const b = await store.create({ flow: "beta", steps: [{ type: "wait", ms: 0 }] });
  await store.finish(b.id, { status: "failed", failedStep: 0 });

  const byFlow = (await app.inject({ url: "/api/runs?flow=alpha", headers: auth })).json();
  assert.deepEqual(byFlow.recent.map((r: { id: string }) => r.id), [a.id]);
  const failed = (await app.inject({ url: "/api/runs?status=failed,timeout,error", headers: auth })).json();
  assert.deepEqual(failed.recent.map((r: { id: string }) => r.id), [b.id]);
});

test("returns run detail and live frame", async () => {
  const { app, store, live } = await setup();
  const r = await store.create({ flow: "alpha", steps: [{ type: "wait", ms: 0 }] });
  store.start(r.id);
  const stop = live.start(r.id, { screenshot: async () => new Uint8Array([0xff, 0xd8]) });
  await new Promise((res) => setTimeout(res, 20));
  const detail = await app.inject({ url: `/api/runs/${r.id}`, headers: auth });
  assert.equal(detail.json().status, "running");
  const frame = await app.inject({ url: `/api/runs/${r.id}/live.jpg`, headers: auth });
  assert.equal(frame.statusCode, 200);
  assert.equal(frame.headers["content-type"], "image/jpeg");
  stop();
});

test("unknown id returns 404 on every run route", async () => {
  const { app } = await setup();
  const id = "2026-01-01T00-00-00Z-gone-0000";
  for (const url of [`/api/runs/${id}`, `/api/runs/${id}/live.jpg`, `/api/runs/${id}/failure.png`]) {
    assert.equal((await app.inject({ url, headers: auth })).statusCode, 404, url);
  }
});

test("invalid id never reaches the filesystem", async () => {
  const { app } = await setup();
  for (const url of ["/api/runs/..%2F..%2Fetc%2Fpasswd", "/api/runs/abc/failure.png", "/api/runs/%2e%2e/live.jpg"]) {
    const res = await app.inject({ url, headers: auth });
    assert.ok([400, 404].includes(res.statusCode), `${url} -> ${res.statusCode}`);
  }
  assert.equal((await app.inject({ url: "/api/runs/abc", headers: auth })).statusCode, 400);
});

test("serves per-flow stats", async () => {
  const { app, store } = await setup();
  const r = await store.create({ flow: "alpha", steps: [{ type: "wait", ms: 0 }] });
  await store.finish(r.id, { status: "ok", metrics: { promptTokens: 5, completionTokens: 1, inferenceMs: 10 } });
  assert.equal((await app.inject({ url: "/api/flows" })).statusCode, 401);
  const res = await app.inject({ url: "/api/flows", headers: auth });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json()[0].promptTokens, 5);
});

test("clears the action cache of one flow", async () => {
  const cleared: string[] = [];
  const store = new RunStore(await mkdtemp(join(tmpdir(), "dash-")), 7);
  const app = buildDashboard({
    store, live: new LiveFrames(1000), token: "t0ken", html: "",
    clearCache: async (flow) => (cleared.push(flow), 3),
  });
  assert.equal((await app.inject({ method: "DELETE", url: "/api/flows/alpha/cache" })).statusCode, 401);
  const res = await app.inject({ method: "DELETE", url: "/api/flows/alpha/cache", headers: auth });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { flow: "alpha", removed: 3 });
  for (const bad of ["..%2Fruns", "UPPER", "a%20b"]) {
    assert.equal((await app.inject({ method: "DELETE", url: `/api/flows/${bad}/cache`, headers: auth })).statusCode, 400, bad);
  }
  assert.deepEqual(cleared, ["alpha"]);
});
