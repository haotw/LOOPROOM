import assert from "node:assert/strict";
import { test } from "node:test";
import { ModelStageError, planGame, type ModelAttemptReport, type ModelOptions } from "../server/generation/model.ts";

const options: ModelOptions = {
  endpoint: "https://model.example.invalid/v1",
  model: "test-alias",
  apiKey: "fixture",
  wireApi: "responses",
};
const plan = {
  mechanics: "Press E to light the beacon.",
  controls: "Press E.",
  objective: "Light the beacon.",
  assetUse: "",
  previewCheck: "Confirm the beacon lights.",
};
const usage = { input_tokens: 120, output_tokens: 80, input_tokens_details: { cached_tokens: 28 } };
const billable = { inputTokens: 120, outputTokens: 80, cachedInputTokens: 28 };
function stream(events: unknown[]) {
  return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""), {
    headers: { "Content-Type": "text/event-stream" },
  });
}

test("records Responses JSON usage before checking the candidate schema", async t => {
  const calls: ModelAttemptReport[] = [];
  t.mock.method(globalThis, "fetch", async () => Response.json({
    model: "resolved-v1", status: "completed", output_text: JSON.stringify({ wrong: true }), usage,
  }));
  await assert.rejects(planGame("live", { ...options, onModelAttempt: report => calls.push(report) }, "Idea", []),
    error => error instanceof ModelStageError && error.kind === "output");
  assert.deepEqual(calls, [{ model: "resolved-v1", requestedModel: "test-alias", wireApi: "responses", usage: billable }]);
});

test("records each billed SSE attempt exactly once, including an upstream retry then an incomplete result", async t => {
  const calls: ModelAttemptReport[] = [];
  let count = 0;
  t.mock.method(globalThis, "fetch", async () => {
    count += 1;
    assert.equal(calls.length, count - 1);
    return count === 1 ? stream([
      { type: "response.output_text.delta", model: "ignore-delta", usage: { input_tokens: 1, output_tokens: 0 } },
      { type: "response.failed", response: { model: "provider-v2", usage, status: "failed", error: { code: "upstream_error" } } },
    ]) : stream([{
      type: "response.incomplete", response: {
        model: "provider-v2", usage: { input_tokens: 140, output_tokens: 100 },
        status: "incomplete", incomplete_details: { reason: "max_output_tokens" },
      },
    }]);
  });
  await assert.rejects(planGame("live", { ...options, onModelAttempt: report => calls.push(report) }, "Idea", []),
    error => error instanceof ModelStageError && error.kind === "output");
  assert.deepEqual(calls, [
    { model: "provider-v2", requestedModel: "test-alias", wireApi: "responses", usage: billable },
    { model: "provider-v2", requestedModel: "test-alias", wireApi: "responses", usage: { inputTokens: 140, outputTokens: 100, cachedInputTokens: 0 } },
  ]);
});

test("records Chat Completions usage for both JSON errors and invalid candidate text", async t => {
  const calls: ModelAttemptReport[] = [];
  const replies = [
    Response.json({ model: "error-model", error: { message: "temporary error" }, usage: { prompt_tokens: 40, completion_tokens: 1 } }, { status: 502 }),
    Response.json({ model: "resolved-chat", choices: [{ finish_reason: "stop", message: { content: "bad JSON" } }],
      usage: { prompt_tokens: 50, completion_tokens: 11, prompt_tokens_details: { cached_tokens: 12 } } }),
  ];
  t.mock.method(globalThis, "fetch", async () => replies.shift());
  await assert.rejects(planGame("live", { ...options, wireApi: "chat_completions", onModelAttempt: report => calls.push(report) }, "Idea", []),
    error => error instanceof ModelStageError && error.kind === "output");
  assert.deepEqual(calls, [
    { model: "error-model", requestedModel: "test-alias", wireApi: "chat_completions", usage: { inputTokens: 40, outputTokens: 1, cachedInputTokens: 0 } },
    { model: "resolved-chat", requestedModel: "test-alias", wireApi: "chat_completions", usage: { inputTokens: 50, outputTokens: 11, cachedInputTokens: 12 } },
  ]);
});

test("reports transport and untrustworthy usage as unavailable without changing success", async t => {
  const calls: ModelAttemptReport[] = [];
  let attempt = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (++attempt === 1) throw new TypeError("connection interrupted");
    return stream([{
      type: "response.completed", response: {
        output_text: JSON.stringify(plan), usage: { input_tokens: 10, output_tokens: 2, input_tokens_details: { cached_tokens: 11 } },
      },
    }]);
  });
  const actual = await planGame("live", { ...options, onModelAttempt: report => {
    calls.push(report);
    throw new Error("observer issue");
  } }, "Idea", []);
  assert.deepEqual(actual, plan);
  assert.deepEqual(calls, Array.from({ length: 2 }, () => ({
    model: "test-alias", requestedModel: "test-alias", wireApi: "responses", usage: null,
  })));
});

test("does not create reports without an HTTP attempt", async () => {
  const calls: ModelAttemptReport[] = [];
  const onModelAttempt = (report: ModelAttemptReport) => calls.push(report);
  await assert.rejects(planGame("live", { ...options, apiKey: undefined, onModelAttempt }, "Idea", []), ModelStageError);
  await planGame("offline", { ...options, onModelAttempt }, "Idea", []);
  assert.deepEqual(calls, []);
});

test("slow optional accounting preserves a known non-retryable HTTP error", async t => {
  const deadline = new AbortController();
  const makeTimeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (milliseconds: number) =>
    milliseconds === 20 ? deadline.signal : makeTimeout(milliseconds));
  const reports: ModelAttemptReport[] = [];
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(controller) {
      const abort = setTimeout(() => deadline.abort(), 5);
      const close = setTimeout(() => controller.close(), 80);
      t.after(() => { clearTimeout(abort); clearTimeout(close); });
    },
  }), { status: 401, headers: { "Content-Type": "application/json" } }));

  await assert.rejects(planGame("live", { ...options, planningTimeoutMs: 20, onModelAttempt: report => reports.push(report) },
    "Idea", []), error => error instanceof ModelStageError && error.kind === "request" && /HTTP 401/.test(error.message));
  assert.equal(reports.length, 1);
  assert.equal(reports[0].usage, null);
});

test("usage and model labels respect per-attempt persistence bounds", async t => {
  const reports: ModelAttemptReport[] = [];
  const onModelAttempt = (report: ModelAttemptReport) => reports.push(report);
  const replies = [
    { model: "x".repeat(257), usage: { input_tokens: 9_999_990, output_tokens: 10 } },
    { model: "valid-variant", usage: { input_tokens: 9_999_991, output_tokens: 10 } },
    { model: "bad\u0000label", usage: { input_tokens: 120, output_tokens: -2 } },
  ];
  t.mock.method(globalThis, "fetch", async () => Response.json({ output_text: JSON.stringify(plan), ...replies.shift() }));

  for (let i = 0; i < 3; i++) {
    assert.deepEqual(await planGame("live", { ...options, onModelAttempt }, "Idea", []), plan);
  }
  const base = { model: "test-alias", requestedModel: "test-alias", wireApi: "responses" };
  assert.deepEqual(reports, [
    { ...base, usage: { inputTokens: 9_999_990, outputTokens: 10, cachedInputTokens: 0 } },
    { ...base, model: "valid-variant", usage: null },
    { ...base, usage: null },
  ]);
});

test("records a pending write before each fetch and settles the matching callback", async t => {
  const order: string[] = [];
  const initialized: ModelAttemptReport[] = [];
  const completed: ModelAttemptReport[] = [];
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    order.push("fetch");
    if (++requests === 1) throw new TypeError("temporary DNS issue");
    return Response.json({ output_text: JSON.stringify(plan), model: "provider-v2", usage });
  });
  const configured: ModelOptions = { ...options, onModelAttemptStart: pending => {
    initialized.push(pending);
    order.push("start");
    return report => { completed.push(report); order.push("finish"); };
  } };

  assert.deepEqual(await planGame("live", configured, "Idea", []), plan);
  const pending = { model: "test-alias", requestedModel: "test-alias", wireApi: "responses", usage: null };
  assert.deepEqual(initialized, [pending, pending]);
  assert.deepEqual(completed, [pending, { ...pending, model: "provider-v2", usage: billable }]);
  assert.deepEqual(order, ["start", "fetch", "finish", "start", "fetch", "finish"]);
});

test("start and finish observer errors cannot block the request or the legacy observer", async t => {
  const seen: ModelAttemptReport[] = [];
  let starts = 0;
  let attempts = 0;
  let finishes = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (++attempts === 1) throw new TypeError("temporary DNS issue");
    return Response.json({ output_text: JSON.stringify(plan), usage });
  });

  const configured: ModelOptions = {
    ...options,
    onModelAttemptStart: () => {
      if (++starts === 1) throw new Error("pending write failure");
      return () => { finishes++; throw new Error("completion write failure"); };
    },
    onModelAttempt: report => seen.push(report),
  };
  assert.deepEqual(await planGame("live", configured, "Idea", []), plan);
  assert.equal(starts, 2);
  assert.equal(finishes, 1);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].usage, null);
  assert.deepEqual(seen[1].usage, billable);
});

test("metering a stalled 503 body does not push the 500ms retry past a tight deadline", async t => {
  const stage = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (milliseconds: number) =>
    milliseconds === 575 ? stage.signal : timeout(milliseconds));
  let requests = 0;
  let cancelled = false;
  const reports: ModelAttemptReport[] = [];
  t.mock.method(globalThis, "fetch", async () => {
    if (++requests > 1) return Response.json({ output_text: JSON.stringify(plan), usage });
    const cutoff = setTimeout(() => stage.abort(), 575);
    t.after(() => clearTimeout(cutoff));
    return new Response(new ReadableStream({
      cancel() { cancelled = true; },
    }), { status: 503, headers: { "Content-Type": "application/json" } });
  });

  const result = await planGame("live", { ...options, planningTimeoutMs: 575, onModelAttempt: report => reports.push(report) },
    "Idea", []);
  assert.deepEqual(result, plan);
  assert.equal(requests, 2);
  assert.equal(cancelled, true);
  assert.deepEqual(reports.map(report => report.usage), [null, billable]);
});
