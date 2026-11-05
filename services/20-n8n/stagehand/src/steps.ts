import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Action, Stagehand, Variables } from "@browserbasehq/stagehand";

const CACHE_DIR = process.env.ACTION_CACHE_DIR ?? "./action-cache";

type Entry = { instruction: string; action: Action };

// act() reports a dead selector as success: false instead of throwing.
async function run(sh: Stagehand, action: Action, opts?: { variables: Variables }) {
  const result = await sh.act(action, opts);
  if (result?.data && !result.data.success) throw new Error(result.data.message);
}

async function load(file: string, instruction: string): Promise<Action | undefined> {
  try {
    const entry = JSON.parse(await readFile(file, "utf8")) as Entry;
    return entry.instruction === instruction ? entry.action : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Replays the cached Action without an LLM call. On a miss, a changed instruction, a
 * broken selector or `refresh` it observes once, executes, and overwrites the cache entry.
 */
export async function step(
  sh: Stagehand,
  flow: string,
  key: string,
  instruction: string,
  variables?: Variables,
  refresh = false,
): Promise<"hit" | "miss"> {
  const file = join(CACHE_DIR, flow, `${key}.json`);
  const cached = refresh ? undefined : await load(file, instruction);
  const opts = variables ? { variables } : undefined;

  if (cached) {
    try {
      await run(sh, cached, opts);
      return "hit";
    } catch {
      // selector drifted, fall through to re-observe
    }
  }

  const { data: actions } = await sh.observe(instruction, opts);
  const action = actions[0];
  if (!action) throw new Error(`[${flow}/${key}] nothing found for: ${instruction}`);

  await run(sh, action, opts);
  await mkdir(dirname(file), { recursive: true });
  const entry: Entry = { instruction, action };
  await writeFile(file, JSON.stringify(entry, null, 2));
  return "miss";
}

/** Deletes every cached action of a flow, so its next run relearns each `act`. Returns the number of entries removed. */
export async function clearCache(flow: string): Promise<number> {
  const folder = join(CACHE_DIR, flow);
  const entries = await readdir(folder).catch(() => [] as string[]);
  await rm(folder, { recursive: true, force: true });
  return entries.filter((f) => f.endsWith(".json")).length;
}
