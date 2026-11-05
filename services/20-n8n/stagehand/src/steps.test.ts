import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Action, Stagehand } from "@browserbasehq/stagehand";

const dir = await mkdtemp(join(tmpdir(), "cache-"));
process.env.ACTION_CACHE_DIR = dir;
const { step } = await import("./steps.js");

const stale = { selector: "xpath=/old", description: "old button", method: "click", arguments: [] } as Action;
const fresh = { selector: "xpath=/new", description: "new button", method: "click", arguments: [] } as Action;

function fake() {
  const acted: Action[] = [];
  let observed = 0;
  const sh = {
    act: async (a: Action) => void acted.push(a),
    observe: async () => {
      observed++;
      return { data: [fresh] };
    },
  } as unknown as Stagehand;
  return { sh, acted, observed: () => observed };
}

async function seed(key: string) {
  await mkdir(join(dir, "t"), { recursive: true });
  await writeFile(join(dir, "t", `${key}.json`), JSON.stringify({ instruction: "click next", action: stale }));
}

const entry = async (key: string) => JSON.parse(await readFile(join(dir, "t", `${key}.json`), "utf8"));

test("replays the cached action without refresh", async () => {
  await seed("a");
  const f = fake();
  assert.equal(await step(f.sh, "t", "a", "click next"), "hit");
  assert.deepEqual(f.acted, [stale]);
  assert.equal(f.observed(), 0);
});

test("refresh skips the cached action and rewrites the entry", async () => {
  await seed("b");
  const f = fake();
  assert.equal(await step(f.sh, "t", "b", "click next", undefined, true), "miss");
  assert.deepEqual(f.acted, [fresh]);
  assert.deepEqual((await entry("b")).action, fresh);
});

test("a failed refresh keeps the old entry", async () => {
  await seed("c");
  const sh = {
    act: async () => {
      throw new Error("click failed");
    },
    observe: async () => ({ data: [fresh] }),
  } as unknown as Stagehand;
  await assert.rejects(step(sh, "t", "c", "click next", undefined, true), /click failed/);
  assert.deepEqual((await entry("c")).action, stale);
});

test("a cached action that reports success false is relearned", async () => {
  await seed("d");
  const acted: Action[] = [];
  const sh = {
    act: async (a: Action) => {
      acted.push(a);
      return { data: { success: a.selector !== stale.selector, message: "Could not find an element" } };
    },
    observe: async () => ({ data: [fresh] }),
  } as unknown as Stagehand;
  assert.equal(await step(sh, "t", "d", "click next"), "miss");
  assert.deepEqual(acted, [stale, fresh]);
  assert.deepEqual((await entry("d")).action, fresh);
});

test("an observed action that reports success false throws and keeps the old entry", async () => {
  await seed("e");
  const sh = {
    act: async () => ({ data: { success: false, message: "Could not find an element" } }),
    observe: async () => ({ data: [fresh] }),
  } as unknown as Stagehand;
  await assert.rejects(step(sh, "t", "e", "click next", undefined, true), /Could not find an element/);
  assert.deepEqual((await entry("e")).action, stale);
});

test("clearCache removes every entry of one flow and leaves other flows alone", async () => {
  const { clearCache } = await import("./steps.js");
  for (const [flow, key] of [["u", "x"], ["u", "y"], ["v", "z"]]) {
    await mkdir(join(dir, flow), { recursive: true });
    await writeFile(join(dir, flow, `${key}.json`), "{}");
  }
  assert.equal(await clearCache("u"), 2);
  assert.deepEqual(await readdir(join(dir, "v")), ["z.json"]);
  assert.equal(await clearCache("u"), 0);
  assert.equal(await clearCache("never-ran"), 0);
});
