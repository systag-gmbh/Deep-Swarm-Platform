import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunRequest, StepDef } from "./definition.js";

export type RunStatus = "queued" | "running" | "ok" | "failed" | "timeout" | "error";

export type StepRecord = {
  index: number;
  type: StepDef["type"];
  id?: string;
  url?: string;
  instruction?: string;
  variables?: string[];
  selector?: string;
  attribute?: string;
  schema?: Record<string, unknown>;
  urlContains?: string;
  script?: string;
  wait?: string;
  status: string;
  ms?: number;
  error?: string;
};

export type StepUpdate = { index: number; status: string; ms?: number; error?: string };
export type LogRecord = { t: string; level: string; message: string; data: Record<string, unknown> };
export type RunMetrics = { promptTokens: number; completionTokens: number; inferenceMs: number };

export type RunRecord = {
  id: string;
  flow: string;
  refreshCache?: true;
  status: RunStatus;
  queuedAt: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  steps: StepRecord[];
  failedStep?: number;
  error?: string;
  finalUrl?: string;
  metrics?: RunMetrics;
  logs: LogRecord[];
  logsDropped: number;
  data?: Record<string, unknown>;
};

export type RunSummary = Pick<
  RunRecord,
  "id" | "flow" | "status" | "queuedAt" | "startedAt" | "finishedAt" | "durationMs" | "failedStep" | "error" | "metrics"
> & { stepCount: number; doneSteps: number; current?: StepRecord; cache: { hit: number; llm: number } };

export type FlowStats = {
  flow: string;
  runs: number;
  failed: number;
  promptTokens: number;
  completionTokens: number;
  inferenceMs: number;
  cachedSteps: number;
  llmSteps: number;
  lastRunAt: string;
};

export type RunResult = {
  status: Exclude<RunStatus, "queued" | "running">;
  error?: string;
  failedStep?: number;
  finalUrl?: string;
  metrics?: RunMetrics;
  data?: Record<string, unknown>;
};

export type ListQuery = { flow?: string; status?: string[]; before?: string; limit?: number };

export const RUN_ID = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z-[a-z0-9-]{1,64}-[0-9a-f]{4}$/;
const MAX_LOGS = 500;
const DAY_MS = 86_400_000;
const LOG_LEVELS = new Set(["info", "warn", "error"]);

export function stripQuery(url: string): string {
  try {
    const u = new URL(url);
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    return url.split(/[?#]/)[0] ?? url;
  }
}

function newId(flow: string, now: Date): string {
  const stamp = now.toISOString().slice(0, 19).replaceAll(":", "-");
  return `${stamp}Z-${flow}-${randomBytes(2).toString("hex")}`;
}

function describe(s: StepDef, index: number): StepRecord {
  const r: StepRecord = { index, type: s.type, status: "pending" };
  switch (s.type) {
    case "goto":
      return { ...r, url: stripQuery(s.url) };
    case "act":
      return { ...r, id: s.id, instruction: s.instruction, ...(s.variables && { variables: Object.keys(s.variables) }) };
    case "extract":
      return { ...r, id: s.id, instruction: s.instruction, schema: s.schema, ...(s.selector && { selector: s.selector }) };
    case "attribute":
      return { ...r, id: s.id, instruction: s.instruction, attribute: s.attribute, ...(s.selector && { selector: s.selector }) };
    case "wait":
      return { ...r, wait: [s.state, s.ms != null ? `${s.ms}ms` : undefined].filter(Boolean).join(" ") };
    case "assert":
      return { ...r, id: s.id, urlContains: s.urlContains };
    case "eval":
      return { ...r, id: s.id, script: s.script };
  }
}

// Navigation errors carry full URLs, and their query strings often hold session tokens.
const URL_QUERY = /(https?:\/\/[^\s?#"'<>]+)[?#][^\s"'<>]*/g;

function redact(text: string, secrets: string[]): string {
  let out = text.replace(URL_QUERY, "$1");
  for (const s of secrets) {
    out = out.replaceAll(s, "***");
    const escaped = JSON.stringify(s).slice(1, -1);
    if (escaped !== s) out = out.replaceAll(escaped, "***");
  }
  return out;
}

function redactData(data: Record<string, unknown>, secrets: string[]): Record<string, unknown> {
  let json = JSON.stringify(data).replace(URL_QUERY, "$1");
  // Only the escaped form: raw replacement could hit JSON punctuation.
  for (const s of secrets) json = json.replaceAll(JSON.stringify(s).slice(1, -1), "***");
  try {
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return { redacted: true };
  }
}

// act only reaches the LLM on a cache miss (a failed act tried observe); extract and attribute always do.
export function calledLlm(s: StepRecord): boolean {
  if (s.type === "act") return s.status === "miss" || s.status === "failed";
  return (s.type === "extract" || s.type === "attribute") && ["ok", "unscoped", "incomplete", "ignored", "failed"].includes(s.status);
}

export function summarize(r: RunRecord): RunSummary {
  const doneSteps = r.steps.filter((s) => s.status !== "pending" && s.status !== "running").length;
  const current = r.steps.find((s) => s.status === "running") ?? (r.failedStep != null ? r.steps[r.failedStep] : undefined);
  return {
    id: r.id,
    flow: r.flow,
    status: r.status,
    queuedAt: r.queuedAt,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    durationMs: r.durationMs,
    failedStep: r.failedStep,
    error: r.error,
    metrics: r.metrics,
    stepCount: r.steps.length,
    doneSteps,
    ...(current && { current }),
    cache: {
      hit: r.steps.filter((s) => s.status === "hit").length,
      llm: r.steps.filter(calledLlm).length,
    },
  };
}

type Active = { rec: RunRecord; secrets: string[] };

export class RunStore {
  protected readonly active = new Map<string, Active>();
  private readonly writes = new Map<string, Promise<void>>();
  private readonly queued = new Set<string>();
  private readonly summaries = new Map<string, RunSummary>();

  constructor(
    readonly dir: string,
    protected readonly retentionDays: number,
    protected readonly onError: (err: unknown, msg: string) => void = () => {},
  ) {}

  async create(req: RunRequest, now = new Date()): Promise<RunRecord> {
    const rec: RunRecord = {
      id: newId(req.flow, now),
      flow: req.flow,
      ...(req.refreshCache && { refreshCache: true as const }),
      status: "queued",
      queuedAt: now.toISOString(),
      steps: req.steps.map(describe),
      logs: [],
      logsDropped: 0,
    };
    const secrets = req.steps
      .flatMap((s) => (s.type === "act" && s.variables ? Object.values(s.variables) : []))
      .filter((v) => v.length >= 3)
      .sort((x, y) => y.length - x.length);
    this.active.set(rec.id, { rec, secrets });
    await this.persist(rec);
    return rec;
  }

  start(id: string, now = new Date()): void {
    const a = this.active.get(id);
    if (!a) return;
    a.rec.status = "running";
    a.rec.startedAt = now.toISOString();
    void this.persist(a.rec);
  }

  step(id: string, u: StepUpdate): void {
    const a = this.active.get(id);
    const s = a?.rec.steps[u.index];
    if (!a || !s) return;
    s.status = u.status;
    if (u.ms != null) s.ms = u.ms;
    if (u.error) s.error = redact(u.error, a.secrets);
    void this.persist(a.rec);
  }

  log(id: string, log: { level: string; message: string; data: Record<string, unknown> }, now = new Date()): void {
    const a = this.active.get(id);
    if (!a || !LOG_LEVELS.has(log.level)) return;
    a.rec.logs.push({ t: now.toISOString(), level: log.level, message: redact(log.message, a.secrets), data: redactData(log.data ?? {}, a.secrets) });
    if (a.rec.logs.length > MAX_LOGS) {
      a.rec.logs.shift();
      a.rec.logsDropped++;
    }
    void this.persist(a.rec);
  }

  async finish(id: string, result: RunResult, now = new Date()): Promise<void> {
    const a = this.active.get(id);
    if (!a) return;
    const rec = a.rec;
    rec.status = result.status;
    rec.finishedAt = now.toISOString();
    rec.durationMs = now.getTime() - Date.parse(rec.startedAt ?? rec.queuedAt);
    if (result.error) rec.error = redact(result.error, a.secrets);
    if (result.failedStep != null) rec.failedStep = result.failedStep;
    if (result.finalUrl) rec.finalUrl = stripQuery(result.finalUrl);
    if (result.metrics) rec.metrics = result.metrics;
    if (result.data) rec.data = result.data;
    for (const s of rec.steps) if (s.status === "running") s.status = "aborted";
    await this.persist(rec);
    this.summaries.set(id, summarize(rec));
    this.active.delete(id);
  }

  async get(id: string): Promise<RunRecord | undefined> {
    return this.active.get(id)?.rec ?? (await this.read(id));
  }

  async list(q: ListQuery = {}): Promise<{ active: RunSummary[]; recent: RunSummary[]; next?: string }> {
    const match = (r: RunSummary) => (!q.flow || r.flow === q.flow) && (!q.status?.length || q.status.includes(r.status));
    const active = [...this.active.values()]
      .map((a) => a.rec)
      .map(summarize)
      .filter(match)
      .sort((x, y) => y.id.localeCompare(x.id));
    const limit = q.limit ?? 50;
    const recent: RunSummary[] = [];
    let next: string | undefined;
    for (const id of await this.ids()) {
      if (this.active.has(id) || (q.before && id >= q.before)) continue;
      const sum = await this.summary(id);
      if (!sum || !match(sum)) continue;
      if (recent.length === limit) {
        next = recent.at(-1)?.id;
        break;
      }
      recent.push(sum);
    }
    return { active, recent, ...(next && { next }) };
  }

  async flowStats(): Promise<FlowStats[]> {
    const byFlow = new Map<string, FlowStats>();
    for (const id of await this.ids()) {
      if (this.active.has(id)) continue;
      const sum = await this.summary(id);
      if (!sum) continue;
      const f = byFlow.get(sum.flow) ?? {
        flow: sum.flow, runs: 0, failed: 0, promptTokens: 0, completionTokens: 0, inferenceMs: 0, cachedSteps: 0, llmSteps: 0, lastRunAt: sum.queuedAt,
      };
      f.runs++;
      if (sum.status !== "ok") f.failed++;
      f.promptTokens += sum.metrics?.promptTokens ?? 0;
      f.completionTokens += sum.metrics?.completionTokens ?? 0;
      f.inferenceMs += sum.metrics?.inferenceMs ?? 0;
      f.cachedSteps += sum.cache.hit;
      f.llmSteps += sum.cache.llm;
      if (sum.queuedAt > f.lastRunAt) f.lastRunAt = sum.queuedAt;
      byFlow.set(sum.flow, f);
    }
    return [...byFlow.values()].sort((x, y) => y.lastRunAt.localeCompare(x.lastRunAt));
  }

  async sweep(now = new Date()): Promise<number> {
    const cutoff = now.getTime() - this.retentionDays * DAY_MS;
    let removed = 0;
    for (const id of await this.ids()) {
      if (this.active.has(id)) continue;
      try {
        const rec = await this.read(id);
        const finishedAt = this.summaries.get(id)?.finishedAt ?? rec?.finishedAt;
        const at = finishedAt ? Date.parse(finishedAt) : (await stat(join(this.dir, id))).mtimeMs;
        if (at >= cutoff) continue;
        await rm(join(this.dir, id), { recursive: true, force: true });
        this.summaries.delete(id);
        removed++;
      } catch (err) {
        this.onError(err, `sweep ${id} failed`);
      }
    }
    return removed;
  }

  async recover(now = new Date()): Promise<number> {
    let recovered = 0;
    for (const id of await this.ids()) {
      if (this.active.has(id)) continue;
      const rec = await this.read(id);
      if (!rec || (rec.status !== "queued" && rec.status !== "running")) continue;
      rec.status = "error";
      rec.error = "service restarted";
      rec.finishedAt = now.toISOString();
      rec.durationMs = now.getTime() - Date.parse(rec.startedAt ?? rec.queuedAt);
      for (const s of rec.steps) if (s.status === "running") s.status = "aborted";
      await this.persist(rec);
      this.summaries.set(id, summarize(rec));
      recovered++;
    }
    return recovered;
  }

  private async summary(id: string): Promise<RunSummary | undefined> {
    const cached = this.summaries.get(id);
    if (cached) return cached;
    const rec = await this.read(id);
    if (!rec) return undefined;
    const sum = summarize(rec);
    if (rec.status !== "queued" && rec.status !== "running") this.summaries.set(id, sum);
    return sum;
  }

  private async ids(): Promise<string[]> {
    try {
      return (await readdir(this.dir)).filter((n) => RUN_ID.test(n)).sort().reverse();
    } catch {
      return [];
    }
  }

  filePath(id: string, name: string): string {
    return join(this.dir, id, name);
  }

  async saveFile(id: string, name: string, content: Uint8Array): Promise<void> {
    try {
      await mkdir(join(this.dir, id), { recursive: true });
      await writeFile(this.filePath(id, name), content);
    } catch (err) {
      this.onError(err, `run ${id}: saving ${name} failed`);
    }
  }

  flush(id: string): Promise<void> {
    return this.writes.get(id) ?? Promise.resolve();
  }

  protected async read(id: string): Promise<RunRecord | undefined> {
    try {
      return JSON.parse(await readFile(this.filePath(id, "run.json"), "utf8")) as RunRecord;
    } catch {
      return undefined;
    }
  }

  // Coalesces bursts (logs) into one write; rec is mutable, so the queued write sees the latest state.
  protected persist(rec: RunRecord): Promise<void> {
    if (this.queued.has(rec.id)) return this.writes.get(rec.id)!;
    const prev = this.writes.get(rec.id) ?? Promise.resolve();
    this.queued.add(rec.id);
    const next = prev.then(async () => {
      this.queued.delete(rec.id);
      const tmp = this.filePath(rec.id, "run.json.tmp");
      try {
        await mkdir(join(this.dir, rec.id), { recursive: true });
        await writeFile(tmp, JSON.stringify(rec, null, 2));
        await rename(tmp, this.filePath(rec.id, "run.json"));
      } catch (err) {
        this.onError(err, `run ${rec.id}: write failed`);
      }
    });
    this.writes.set(rec.id, next);
    void next.then(() => {
      if (this.writes.get(rec.id) === next) this.writes.delete(rec.id);
    });
    return next;
  }
}
