import OpenAI from "openai";
import type { ChatCompletionContentPart, ChatCompletionMessageParam } from "openai/resources/chat/completions";
import type { CompletionUsage } from "openai/resources/completions";
import type { ClientLLM } from "@browserbasehq/stagehand";
import { requireEnv } from "./env.js";

// Stagehand v4 has no baseURL option, so LiteLLM is wired in via the client-side callback.
const litellm = new OpenAI({
  baseURL: requireEnv("LITELLM_BASE_URL"),
  apiKey: requireEnv("LITELLM_API_KEY"),
  timeout: Number(process.env.LLM_TIMEOUT_MS ?? 60_000),
  maxRetries: 2,
});
const model = process.env.LITELLM_MODEL ?? "claude-sonnet-5";

type Generate = ClientLLM["generate"];
type Params = Parameters<Generate>[0];
type Message = Params["messages"][number];

function toParts(content: Message["content"]): ChatCompletionContentPart[] {
  const blocks = Array.isArray(content) ? content : [content];
  const parts: ChatCompletionContentPart[] = [];
  for (const b of blocks) {
    if (b.type === "text") parts.push({ type: "text", text: b.text });
    if (b.type === "image") parts.push({ type: "image_url", image_url: { url: `data:${b.mimeType};base64,${b.data}` } });
  }
  return parts;
}

function toMessage(m: Message): ChatCompletionMessageParam {
  const parts = toParts(m.content);
  if (m.role === "user") return { role: "user", content: parts };
  return { role: "assistant", content: parts.map((p) => (p.type === "text" ? p.text : "")).join("\n") };
}

export const generate: Generate = async (params) => {
  if (params.responseFormat?.type !== "json_schema") {
    throw new TypeError("Stagehand only issues structured generations");
  }
  const format = params.responseFormat;

  const res = await litellm.chat.completions.create({
    model,
    temperature: params.temperature,
    messages: [
      ...(params.systemPrompt ? [{ role: "system", content: params.systemPrompt } as const] : []),
      ...params.messages.map(toMessage),
    ],
    response_format: {
      type: "json_schema",
      json_schema: { name: format.name, schema: format.schema as Record<string, unknown>, strict: true },
    },
  });

  const text = res.choices[0]?.message?.content ?? "";
  return {
    role: "assistant",
    content: { type: "text", text },
    outputFormat: "json_schema",
    structuredContent: JSON.parse(text),
    ...(res.usage && { usage: toUsage(res.usage) }),
  };
};

// Stagehand's usage schema is strict: no extra keys, non-negative integers only.
function toUsage(u: CompletionUsage): NonNullable<Awaited<ReturnType<Generate>>["usage"]> {
  const reasoning = u.completion_tokens_details?.reasoning_tokens;
  const cached = u.prompt_tokens_details?.cached_tokens;
  return {
    inputTokens: u.prompt_tokens ?? 0,
    outputTokens: u.completion_tokens ?? 0,
    totalTokens: u.total_tokens ?? 0,
    ...(reasoning != null && { reasoningTokens: reasoning }),
    ...(cached != null && { cachedInputTokens: cached }),
  };
}
