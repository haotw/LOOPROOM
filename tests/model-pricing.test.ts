import assert from "node:assert/strict";
import { test } from "node:test";
import { estimateModelCostUsd, parseModelPricing } from "../server/generation/model-pricing.ts";

const report = {
  requestedModel: "alias",
  model: "model-release",
  wireApi: "responses" as const,
  usage: { inputTokens: 1200, cachedInputTokens: 1000, outputTokens: 200 },
};

test("estimates USD using uncached input, cached input and output rates from the configured request model", () => {
  const pricing = parseModelPricing(JSON.stringify({
    alias: { inputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.5, outputUsdPerMillion: 5 },
    "model-release": { inputUsdPerMillion: 10, outputUsdPerMillion: 10 },
  }));
  assert.equal(estimateModelCostUsd(report, pricing), 0.0019);
});

test("uses the standard input rate when a cache rate is omitted and supports explicit free pricing", () => {
  const standard = parseModelPricing('{"model-release":{"inputUsdPerMillion":2,"outputUsdPerMillion":5}}');
  assert.equal(estimateModelCostUsd(report, standard), 0.0034);
  const free = parseModelPricing('{"alias":{"inputUsdPerMillion":0,"outputUsdPerMillion":0}}');
  assert.equal(estimateModelCostUsd(report, free), 0);
  assert.equal(estimateModelCostUsd({ ...report, usage: null }, free), null);
});

test("keeps unknown prices unavailable and rejects invalid rate configuration", () => {
  assert.equal(estimateModelCostUsd(report), null);
  const other = parseModelPricing('{"unrelated":{"inputUsdPerMillion":1,"outputUsdPerMillion":1}}');
  assert.equal(estimateModelCostUsd(report, other), null);
  assert.throws(() => parseModelPricing('{"alias":{"inputUsdPerMillion":-1,"outputUsdPerMillion":1}}'), /AI_MODEL_PRICING_JSON/);
  assert.throws(() => parseModelPricing('["wrong"]'), /AI_MODEL_PRICING_JSON/);
});
