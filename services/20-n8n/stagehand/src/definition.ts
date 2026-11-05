import { z } from "zod";

const Slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "lowercase slug");

const When = z.object({ urlContains: z.string() }).optional();

export const Step = z.discriminatedUnion("type", [
  z.object({ type: z.literal("goto"), url: z.url().refine((u) => /^https?:\/\//i.test(u), "http(s) only"), when: When }),
  z.object({
    type: z.literal("act"),
    id: Slug,
    instruction: z.string().min(1),
    variables: z.record(z.string(), z.string()).optional(),
    when: When,
  }),
  z.object({
    type: z.literal("extract"),
    id: Slug,
    instruction: z.string().min(1),
    schema: z.record(z.string(), z.unknown()),
    selector: z.string().min(1).optional(),
    screenshot: z.boolean().optional(),
    optional: z.boolean().optional(),
    when: When,
  }),
  z.object({
    type: z.literal("wait"),
    state: z.enum(["load", "domcontentloaded", "networkidle"]).optional(),
    ms: z.number().int().min(0).max(60_000).optional(),
    when: When,
  }),
  z.object({ type: z.literal("assert"), id: Slug, urlContains: z.string(), when: When }),
  z.object({ type: z.literal("eval"), id: Slug, script: z.string().min(1), when: When }),
  z.object({
    type: z.literal("attribute"),
    id: Slug,
    instruction: z.string().min(1),
    attribute: z.string().regex(/^[a-zA-Z_][\w.:-]*$/, "html attribute name"),
    selector: z.string().min(1).optional(),
    optional: z.boolean().optional(),
    when: When,
  }),
]);

export const RunRequest = z.object({
  flow: Slug,
  steps: z.array(Step).min(1).max(100),
  refreshCache: z.boolean().optional(),
});

export type RunRequest = z.infer<typeof RunRequest>;
export type StepDef = z.infer<typeof Step>;
