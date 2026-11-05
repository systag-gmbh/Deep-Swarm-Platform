import { z } from "zod";
import type { Page, Stagehand, Variables } from "@browserbasehq/stagehand";
import type { RunRequest, StepDef } from "./definition.js";
import { step } from "./steps.js";
import type { StepUpdate } from "./runs.js";

export type TraceEntry = { index: number; type: string; id?: string; status: string; ms: number; error?: string };

export class StepError extends Error {
  constructor(readonly index: number, readonly trace: TraceEntry[], cause: unknown) {
    super(`step ${index} failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

// Runs in the page: resolves an observe() selector and reads the attribute from the element, an ancestor or a descendant.
const READ_ATTRIBUTE = `({ selector, attribute }) => {
  const el = selector.startsWith("xpath=")
    ? document.evaluate(selector.slice(6), document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue
    : document.querySelector(selector);
  const target = el?.closest("[" + attribute + "]") ?? el?.querySelector("[" + attribute + "]") ?? null;
  return { value: target?.getAttribute(attribute) ?? null, text: (target ?? el)?.innerText?.trim() ?? null };
}`;

async function scope(page: Page, selector?: string) {
  if (!selector) return { options: {}, status: "ok" };
  const locator = page.locator(selector);
  // A drifted selector falls back to the whole page so the LLM can still find the data.
  return (await locator.count()) > 0 ? { options: { locator }, status: "ok" } : { options: {}, status: "unscoped" };
}

async function runStep(sh: Stagehand, page: Page, flow: string, s: StepDef, data: Record<string, unknown>, refresh: boolean) {
  switch (s.type) {
    case "goto":
      await page.goto(s.url);
      return "ok";
    case "act":
      return step(sh, flow, s.id, s.instruction, s.variables as Variables | undefined, refresh);
    case "extract": {
      const schema = z.fromJSONSchema(s.schema as Parameters<typeof z.fromJSONSchema>[0]);
      const { options, status } = await scope(page, s.selector);
      const { data: result } = await sh.extract(s.instruction, schema, {
        ...options,
        ...(s.screenshot ? { screenshot: true } : {}),
      });
      data[s.id] = result;
      return status;
    }
    case "attribute": {
      const { options, status } = await scope(page, s.selector);
      const { data: found } = await sh.observe(s.instruction, options);
      if (!found.length) throw new Error(`[${s.id}] nothing found for: ${s.instruction}`);
      const values = [];
      for (const action of found) {
        values.push(await page.evaluate(`(${READ_ATTRIBUTE})(${JSON.stringify({ selector: action.selector, attribute: s.attribute })})`));
      }
      data[s.id] = values;
      return status;
    }
    case "wait":
      if (s.state) await page.waitForLoadState(s.state);
      if (s.ms) await new Promise((r) => setTimeout(r, s.ms));
      return "ok";
    case "assert": {
      const url = await page.url();
      if (!url.includes(s.urlContains)) throw new Error(`[${s.id}] expected url to contain "${s.urlContains}", got ${url.split("?")[0]}`);
      return "ok";
    }
    case "eval":
      data[s.id] = await page.evaluate(s.script);
      return "ok";
  }
}

// Stagehand reports both only as log lines, the extract result looks complete either way.
const LOG_STATUS: [RegExp, string][] = [
  [/^Extraction incomplete/, "incomplete"],
  [/^Unable to narrow scope/, "unscoped"],
];

function fromLogs(status: string, logs: readonly { message: string }[]) {
  if (status !== "ok") return status;
  for (const [pattern, flagged] of LOG_STATUS) if (logs.some((l) => pattern.test(l.message))) return flagged;
  return status;
}

export async function run(
  sh: Stagehand,
  page: Page,
  req: RunRequest,
  onStep: (u: StepUpdate) => void = () => {},
  logs: readonly { message: string }[] = [],
) {
  const data: Record<string, unknown> = {};
  const trace: TraceEntry[] = [];
  const record = (entry: TraceEntry) => {
    trace.push(entry);
    onStep(entry);
  };

  for (const [index, s] of req.steps.entries()) {
    const started = Date.now();
    const id = "id" in s ? s.id : undefined;

    if (s.when && !(await page.url()).includes(s.when.urlContains)) {
      record({ index, type: s.type, id, status: "skipped", ms: 0 });
      continue;
    }

    onStep({ index, status: "running" });
    try {
      const seen = logs.length;
      const status = fromLogs(await runStep(sh, page, req.flow, s, data, req.refreshCache ?? false), logs.slice(seen));
      record({ index, type: s.type, id, status, ms: Date.now() - started });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      if ("optional" in s && s.optional) {
        data[s.id] = null;
        record({ index, type: s.type, id, status: "ignored", ms: Date.now() - started, error });
        continue;
      }
      record({ index, type: s.type, id, status: "failed", ms: Date.now() - started, error });
      throw new StepError(index, trace, err);
    }
  }

  return { data, trace };
}
