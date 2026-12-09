import { z } from "zod";
import type { ModelAttemptReport } from "./model-metering.ts";

const price = z.number().min(0).max(1_000_000);
const rates = z.strictObject({
  inputUsdPerMillion: price,
  cachedInputUsdPerMillion: price.optional(),
  outputUsdPerMillion: price,
});
const pricingSchema = z.record(z.string().min(1).max(256), rates);

export type ModelPricing = ReadonlyMap<string, z.infer<typeof rates>>;

export function parseModelPricing(raw?: string): ModelPricing | undefined {
  if (!raw?.trim()) return undefined;
  const message = "AI_MODEL_PRICING_JSON 应按模型名配置非负的每百万 token 美元单价。";
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(message);
  }
  const result = pricingSchema.safeParse(value);
  if (!result.success) throw new Error(message);
  return new Map(Object.entries(result.data));
}

export function estimateModelCostUsd(report: ModelAttemptReport, pricing?: ModelPricing): number | null {
  const rate = pricing?.get(report.requestedModel) ?? pricing?.get(report.model);
  if (!report.usage || !rate) return null;
  const { inputTokens, cachedInputTokens, outputTokens } = report.usage;
  const ordinary = (inputTokens - cachedInputTokens) * rate.inputUsdPerMillion;
  const cached = cachedInputTokens * (rate.cachedInputUsdPerMillion ?? rate.inputUsdPerMillion);
  const output = outputTokens * rate.outputUsdPerMillion;
  return (ordinary + cached + output) / 1_000_000;
}
