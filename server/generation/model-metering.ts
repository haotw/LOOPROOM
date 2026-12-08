export type ModelAttemptReport = {
  model: string;
  requestedModel: string;
  wireApi: "responses" | "chat_completions";
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number } | null;
};

const maxModelLength = 256;
const maxTokensPerAttempt = 10_000_000;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function usageFor(envelope: Record<string, unknown> | undefined, wireApi: ModelAttemptReport["wireApi"]): ModelAttemptReport["usage"] {
  const usage = record(envelope?.usage);
  if (!usage) return null;
  const input = wireApi === "responses" ? "input_tokens" : "prompt_tokens";
  const output = wireApi === "responses" ? "output_tokens" : "completion_tokens";
  const inputTokens = usage[input];
  const outputTokens = usage[output];
  const cachedInputTokens = record(usage[input + "_details"])?.cached_tokens ?? 0;
  if (!count(inputTokens) || !count(outputTokens) || !count(cachedInputTokens) || cachedInputTokens > inputTokens) return null;
  if (inputTokens + outputTokens > maxTokensPerAttempt) return null;
  return { inputTokens, outputTokens, cachedInputTokens };
}

export function readModelAttemptReport(
  requestedModel: string,
  wireApi: ModelAttemptReport["wireApi"],
  envelope?: unknown,
  terminalEvent = false,
): ModelAttemptReport {
  const main = record(envelope);
  const response = terminalEvent ? record(main?.response) : undefined;
  const candidates = [response, main, record(main?.error), record(response?.error)];
  const model = candidates.map(candidate => typeof candidate?.model === "string" ? candidate.model.trim() : "")
    .find(value => value.length > 0 && value.length <= maxModelLength && !/[\u0000-\u001f\u007f]/.test(value)) ?? requestedModel;
  for (const candidate of candidates) {
    const usage = usageFor(candidate, wireApi);
    if (usage) return { model, requestedModel, wireApi, usage };
  }
  return { model, requestedModel, wireApi, usage: null };
}
