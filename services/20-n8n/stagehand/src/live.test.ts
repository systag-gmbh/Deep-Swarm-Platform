import { test } from "node:test";
import assert from "node:assert/strict";
import { LiveFrames } from "./live.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("keeps the latest frame and survives screenshot errors", async () => {
  let calls = 0;
  const page = {
    screenshot: async () => {
      calls++;
      if (calls === 2) throw new Error("navigating");
      return new Uint8Array([calls]);
    },
  };
  const live = new LiveFrames(5);
  const stop = live.start("r1", page);
  await sleep(60);
  assert.ok(calls >= 3, `expected >= 3 screenshots, got ${calls}`);
  assert.ok(live.get("r1")?.length);
  stop();
  assert.equal(live.get("r1"), undefined);
  const after = calls;
  await sleep(30);
  assert.equal(calls, after);
});

test("unknown run has no frame", () => {
  assert.equal(new LiveFrames(1000).get("nope"), undefined);
});

test("leaves the caret alone so screenshots do not evaluate in every frame", async () => {
  const seen: unknown[] = [];
  const live = new LiveFrames(1000);
  const stop = live.start("r2", { screenshot: async (o) => { seen.push(o); return new Uint8Array([1]); } });
  await sleep(10);
  stop();
  assert.deepEqual(seen[0], { type: "jpeg", quality: 60, caret: "initial" });
});
