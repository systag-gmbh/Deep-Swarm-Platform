import { test } from "node:test";
import assert from "node:assert/strict";
import type { Page, Stagehand } from "@browserbasehq/stagehand";
import { run, StepError } from "./runner.js";
import type { StepUpdate } from "./runs.js";

const page = { url: async () => "https://example.com/a" } as unknown as Page;
const sh = {} as Stagehand;
const fmt = (u: StepUpdate) => `${u.index}:${u.status}`;

test("reports running and final status per step", async () => {
  const updates: StepUpdate[] = [];
  await run(sh, page, {
    flow: "t",
    steps: [
      { type: "wait", ms: 0 },
      { type: "assert", id: "nope", urlContains: "other", when: { urlContains: "missing" } },
      { type: "assert", id: "ok", urlContains: "example" },
    ],
  }, (u) => updates.push(u));
  assert.deepEqual(updates.map(fmt), ["0:running", "0:ok", "1:skipped", "2:running", "2:ok"]);
});

test("reports the error of a failed step", async () => {
  const updates: StepUpdate[] = [];
  await assert.rejects(
    run(sh, page, { flow: "t", steps: [{ type: "assert", id: "bad", urlContains: "other" }] }, (u) => updates.push(u)),
    StepError,
  );
  assert.deepEqual(updates.map(fmt), ["0:running", "0:failed"]);
  assert.match(updates[1]?.error ?? "", /expected url to contain "other"/);
});

test("works without a callback", async () => {
  const result = await run(sh, page, { flow: "t", steps: [{ type: "wait", ms: 0 }] });
  assert.equal(result.trace[0]?.status, "ok");
});

test("marks an extract unscoped or incomplete from its Stagehand logs", async () => {
  const logs: { message: string }[] = [];
  const tapped = {
    extract: async (instruction: string) => {
      if (instruction === "narrow") logs.push({ message: "Unable to narrow scope with locator; falling back to the full DOM" });
      if (instruction === "cut") logs.push({ message: "Extraction incomplete after processing all data" });
      return { data: {} };
    },
  } as unknown as Stagehand;
  const result = await run(tapped, page, {
    flow: "t",
    steps: ["clean", "narrow", "cut"].map((i) => ({ type: "extract" as const, id: i, instruction: i, schema: { type: "object" } })),
  }, () => {}, logs);
  assert.deepEqual(result.trace.map((t) => t.status), ["ok", "unscoped", "incomplete"]);
});
