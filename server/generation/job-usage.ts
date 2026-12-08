import type { DatabaseSync } from "node:sqlite";
import type { ModelAttemptReport } from "./model.ts";

type UsageTotals = {
  attempts: number;
  reportedAttempts: number;
  pricedAttempts: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  estimatedCostUsd: number | null;
};

type UsageBreakdown = UsageTotals & { model: string; role: string };

export type JobUsage = UsageTotals & { currency: "USD"; breakdown: UsageBreakdown[] };

export function recordModelAttempt(
  db: DatabaseSync,
  job: { id: string; attempt: number },
  role: string,
  step: string,
  report: ModelAttemptReport,
  estimatedCostUsd: number | null,
) {
  const at = Date.now();
  const usage = report.usage;
  // A replaced worker may receive billable usage for its original attempt.
  db.prepare(
    "INSERT INTO model_attempts (job_id, job_attempt, role, step, requested_model, model, wire_api," +
    " input_tokens, output_tokens, cached_input_tokens, estimated_cost_usd, created_at)" +
    " SELECT id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM generation_jobs WHERE id = ? AND attempt >= ?",
  ).run(job.attempt, role, step, report.requestedModel, report.model, report.wireApi,
    usage?.inputTokens ?? null, usage?.outputTokens ?? null, usage?.cachedInputTokens ?? null,
    usage ? estimatedCostUsd : null, new Date(at).toISOString(), job.id, job.attempt);
}

export function readJobUsage(db: DatabaseSync, ownerId: string, jobId?: string): JobUsage {
  const scope = jobId === undefined ? "" : " AND j.id = ?";
  const parameters = jobId === undefined ? [ownerId] : [ownerId, jobId];
  const breakdown = db.prepare(
    "SELECT a.model, a.role, COUNT(*) AS attempts, COUNT(input_tokens) AS reportedAttempts," +
    " COUNT(estimated_cost_usd) AS pricedAttempts, COALESCE(SUM(input_tokens), 0) AS inputTokens," +
    " COALESCE(SUM(output_tokens), 0) AS outputTokens, COALESCE(SUM(cached_input_tokens), 0) AS cachedInputTokens," +
    " SUM(estimated_cost_usd) AS estimatedCostUsd" +
    " FROM model_attempts a JOIN generation_jobs j ON j.id = a.job_id" +
    " WHERE j.owner_id = ?" + scope + " GROUP BY a.model, a.role ORDER BY a.role, a.model",
  ).all(...parameters) as UsageBreakdown[];

  const result: JobUsage = {
    currency: "USD", breakdown, attempts: 0, reportedAttempts: 0, pricedAttempts: 0,
    inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, estimatedCostUsd: null,
  };
  for (const row of breakdown) {
    result.attempts += row.attempts;
    result.reportedAttempts += row.reportedAttempts;
    result.pricedAttempts += row.pricedAttempts;
    result.inputTokens += row.inputTokens;
    result.outputTokens += row.outputTokens;
    result.cachedInputTokens += row.cachedInputTokens;
    if (row.estimatedCostUsd !== null) result.estimatedCostUsd = (result.estimatedCostUsd ?? 0) + row.estimatedCostUsd;
  }
  return result;
}
