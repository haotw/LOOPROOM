import { resolve } from "node:path";
import type { ModelOptions } from "./generation/model.ts";
import { parseModelPricing } from "./generation/model-pricing.ts";

export type GenerationMode = "live" | "offline";

function modelTimeoutMs(name: "AI_PLANNING_TIMEOUT_MS" | "AI_CODING_TIMEOUT_MS") {
  const raw = process.env[name]?.trim();
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value > 2_147_483_647) {
    throw new Error(name + " 应为 0 到 2147483647 之间的整数毫秒数，0 表示不设应用层时限");
  }
  return value;
}

const mode = process.env.AI_MODE ?? "live";
if (mode !== "live" && mode !== "offline") throw new Error("AI_MODE 应为 live 或 offline");
const wireApi = process.env.AI_WIRE_API ?? "chat_completions";
if (wireApi !== "chat_completions" && wireApi !== "responses") {
  throw new Error("AI_WIRE_API 应为 chat_completions 或 responses");
}
const codingReasoningEffort = process.env.AI_CODING_REASONING_EFFORT?.trim() || undefined;
if (codingReasoningEffort !== undefined && codingReasoningEffort !== "low" && codingReasoningEffort !== "medium" && codingReasoningEffort !== "high") {
  throw new Error("AI_CODING_REASONING_EFFORT 应为 low、medium 或 high");
}
const keyVariable = process.env.AI_API_KEY_ENV?.trim() || "AI_API_KEY";
if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyVariable)) {
  throw new Error("AI_API_KEY_ENV 应为环境变量名");
}

export const config = {
  mode: mode as GenerationMode,
  dataDir: resolve(process.env.DATA_DIR ?? ".data"),
  host: process.env.HOST ?? "127.0.0.1",
  port: Number(process.env.PORT ?? 4173),
  live: {
    endpoint: process.env.AI_BASE_URL ?? "https://api.openai.com/v1",
    apiKey: process.env[keyVariable],
    model: process.env.AI_MODEL,
    wireApi,
    planningTimeoutMs: modelTimeoutMs("AI_PLANNING_TIMEOUT_MS"),
    codingTimeoutMs: modelTimeoutMs("AI_CODING_TIMEOUT_MS"),
    pricing: parseModelPricing(process.env.AI_MODEL_PRICING_JSON),
    codingReasoningEffort,
  } satisfies ModelOptions,
};
