import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_3D_VERSION } from "../shared/protocol.ts";
import { codeGame, ModelStageError, planGame } from "../server/generation/model.ts";
import type { ModelOptions, SourceAsset } from "../server/generation/model.ts";

const options: ModelOptions = {
  endpoint: "https://model.example.invalid/v1/",
  wireApi: "responses",
  apiKey: "test-fixture",
  model: "test-model",
};
const plan = {
  mechanics: "推动方块接通电路。",
  controls: "方向键",
  objective: "点亮指示灯",
  assetUse: "作为方块纹理",
  previewCheck: "移动到方块旁边",
};
const code = {
  title: "开关",
  description: "控制电路开关。",
  instructions: "按下空格。",
  tags: ["解谜"],
  controls: [{ key: "Space", label: "开关" }],
  width: 480,
  height: 270,
  source: "function init() {} function tick() {}",
};

test("Responses sends role instructions, image inputs, and repair context", async (t) => {
  const image = Buffer.from("fixture");
  const asset: SourceAsset = { id: "metal", name: "metal.webp", width: 64, height: 64, image };
  let requests = 0;
  const instructions: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, request: RequestInit) => {
    requests++;
    assert.equal(url, "https://model.example.invalid/v1/responses");
    assert.equal(request.headers && new Headers(request.headers).get("Authorization"), "Bearer test-fixture");
    const payload = JSON.parse(String(request.body));
    instructions.push(payload.instructions);
    assert.equal(payload.model, options.model);
    assert.equal(payload.store, false);
    assert.deepEqual(payload.text, { format: { type: "json_object" } });
    assert.equal(payload.input[0].role, "user");
    const parts = payload.input[0].content;
    const format = parts.at(-1);
    assert.equal(format.type, "input_text");
    const outputSchema = JSON.parse(format.text.split("\n")[1]);
    assert.equal(outputSchema.type, "object");
    if (requests === 1) assert.equal(outputSchema.properties.mechanics.type, "string");
    else assert.equal(outputSchema.properties.source.type, "string");
    const [text, texture] = parts.slice(0, -1);
    assert.equal(text.type, "input_text");
    const context = JSON.parse(text.text);
    assert.deepEqual(context.assets, [{ id: "metal", name: "metal.webp", width: 64, height: 64 }]);
    assert.equal(context.protocolVersion, 2);
    if (requests === 1) {
      assert.match(payload.instructions, /玩法设计 Agent/);
      assert.deepEqual(texture, { type: "input_image", image_url: "data:image/webp;base64," + image.toString("base64"), detail: "low" });
      const result = JSON.stringify(plan);
      return Response.json({
        status: "completed",
        output: [
          { type: "reasoning", summary: [] },
          { type: "message", content: [
            { type: "output_text", text: result.slice(0, 16) },
            { type: "output_text", text: result.slice(16) },
          ] },
        ],
      });
    }
    assert.match(payload.instructions, /游戏编程 Agent/);
    assert.deepEqual(context.plan, plan);
    assert.deepEqual(context.repair, { issue: "帧结构不合规" });
    assert.equal(texture, undefined);
    return Response.json({ output_text: JSON.stringify(code) });
  });

  assert.deepEqual(await planGame("live", options, "连接电路", [asset], PROTOCOL_3D_VERSION), plan);
  assert.deepEqual(await codeGame("live", options, "连接电路", [asset], plan, { issue: "帧结构不合规" }, PROTOCOL_3D_VERSION), code);
  assert.equal(requests, 2);
  assert.match(instructions[0], /object-screen-moves/);
  assert.match(instructions[0], /约定按键使用的坐标系/);
  assert.ok(instructions[1].includes("(cos(yaw), 0, sin(yaw))"));
  assert.match(instructions[1], /当玩法方案规定操作以屏幕方向为准/);
  assert.match(instructions[1], /flash 是布尔值/);
});

test("Responses reads the completed event from an event stream", async (t) => {
  t.mock.method(globalThis, "fetch", async (_url: string, request: RequestInit) => {
    assert.equal(JSON.parse(String(request.body)).stream, true);
    const delta = { type: "response.output_text.delta", delta: "partial" };
    const completed = { type: "response.completed", response: { status: "completed", output_text: JSON.stringify(plan) } };
    const stream = [": heartbeat", "data: " + JSON.stringify(delta), "event: response.completed\r\ndata: " + JSON.stringify(completed), "data: [DONE]"].join("\r\n\r\n");
    return new Response(stream, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
  });
  assert.deepEqual(await planGame("live", options, "连接电路", []), plan);
});

test("Responses reports provider refusal and rejected HTTP requests without exposing response data", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ status: "completed", output: [{
    type: "message", content: [{ type: "refusal", refusal: "private response" }],
  }] }));
  await assert.rejects(planGame("live", options, "连接电路", []), (error: unknown) =>
    error instanceof ModelStageError && error.kind === "request" && /拒绝/.test(error.message)
    && !error.message.includes("private response"));

  t.mock.restoreAll();
  t.mock.method(globalThis, "fetch", async () => new Response("private response", { status: 401 }));
  await assert.rejects(planGame("live", options, "连接电路", []), (error: unknown) =>
    error instanceof ModelStageError && error.kind === "request" && /HTTP 401/.test(error.message) && !error.message.includes("private response"));
});

test("Responses retries a failed upstream event once and accepts the next completed result", async (t) => {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    if (requests === 1) {
      const failed = {
        type: "response.failed",
        response: { status: "failed", error: { code: "upstream_error", message: "private provider data" } },
      };
      return new Response("data: " + JSON.stringify(failed) + "\n\n", {
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    return Response.json({ output_text: JSON.stringify(plan) });
  });
  assert.deepEqual(await planGame("live", options, "连接电路", []), plan);
  assert.equal(requests, 2);
});

test("Responses reports persistent upstream JSON failure without running a third request", async (t) => {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    return Response.json({ status: "failed", error: { code: "upstream_error", message: "private provider data" } });
  });
  await assert.rejects(planGame("live", options, "连接电路", []), (error: unknown) =>
    error instanceof ModelStageError && error.kind === "transient" &&
    /上游/.test(error.message) && /upstream_error/.test(error.message) && !error.message.includes("private provider data"));
  assert.equal(requests, 2);
});

test("Responses treats a named SSE error as a provider failure without displaying an unrecognized code", async (t) => {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    const error = { code: "private_token", message: "private provider data" };
    return new Response("event: error\ndata: " + JSON.stringify(error) + "\n\n", {
      headers: { "Content-Type": "text/event-stream" },
    });
  });
  await assert.rejects(planGame("live", options, "连接电路", []), (error: unknown) =>
    error instanceof ModelStageError && error.kind === "request" &&
    /上游/.test(error.message) && !error.message.includes("private_token") && !error.message.includes("private provider data"));
  assert.equal(requests, 1);
});

test("planning, coding, and repair receive their stage deadline defaults", async (t) => {
  const timeouts: number[] = [];
  t.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
    timeouts.push(milliseconds);
    return new AbortController().signal;
  });
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => Response.json({
    output_text: JSON.stringify(requests++ === 0 ? plan : code),
  }));

  await planGame("live", options, "连接电路", []);
  await codeGame("live", options, "连接电路", [], plan);
  await codeGame("live", options, "连接电路", [], plan, { issue: "重写初始化" });
  assert.deepEqual(timeouts, [45_000, 120_000, 120_000]);
});

test("a deadline while waiting for response headers fails without a retry", async (t) => {
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  const request = t.mock.method(globalThis, "fetch", async () => {
    deadline.abort(new DOMException("deadline reached", "TimeoutError"));
    throw deadline.signal.reason;
  });

  await assert.rejects(planGame("live", { ...options, wireApi: "chat_completions", planningTimeoutMs: 10 }, "连接电路", []),
    (error: unknown) => error instanceof ModelStageError && error.kind === "timeout" && error.phase === "headers" && /响应头.*超时/.test(error.message));
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[10]]);
  assert.equal(request.mock.callCount(), 1);
});

test("zero disables the application deadline for planning, coding and repair", async (t) => {
  const timeout = t.mock.method(AbortSignal, "timeout", () => new AbortController().signal);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, request: RequestInit) => {
    assert.equal(request.signal, undefined);
    return Response.json({ output_text: JSON.stringify(calls++ === 0 ? plan : code) });
  });
  const configuration = { ...options, planningTimeoutMs: 0, codingTimeoutMs: 0 };
  await planGame("live", configuration, "连接电路", []);
  await codeGame("live", configuration, "连接电路", [], plan);
  await codeGame("live", configuration, "连接电路", [], plan, { issue: "重写初始化" });
  assert.equal(calls, 3);
  assert.equal(timeout.mock.callCount(), 0);
});

test("a stalled Responses body times out without becoming a repairable output error", async (t) => {
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  const request = t.mock.method(globalThis, "fetch", async () =>
    new Response(new ReadableStream({
      pull(controller) {
        deadline.abort(new DOMException("deadline reached", "TimeoutError"));
        controller.error(deadline.signal.reason);
      },
    }, { highWaterMark: 0 }), { headers: { "Content-Type": "text/event-stream" } }));

  await assert.rejects(codeGame("live", { ...options, codingTimeoutMs: 10 }, "连接电路", [], plan),
    (error: unknown) => error instanceof ModelStageError && error.kind === "timeout" && error.phase === "body" && /响应体.*超时/.test(error.message));
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[10]]);
  assert.equal(request.mock.callCount(), 1);
});

test("configured coding reasoning effort applies to coding and repair alone", async (t) => {
  const requests: Array<{ reasoning?: unknown }> = [];
  t.mock.method(globalThis, "fetch", async (_url: string, request: RequestInit) => {
    requests.push(JSON.parse(String(request.body)));
    return Response.json({ output_text: JSON.stringify(requests.length === 1 ? plan : code) });
  });
  const configured = { ...options, codingReasoningEffort: "low" as const };
  await planGame("live", configured, "连接电路", []);
  await codeGame("live", configured, "连接电路", [], plan);
  await codeGame("live", configured, "连接电路", [], plan, { issue: "重写初始化" });
  assert.deepEqual(requests.map(request => request.reasoning), [undefined, { effort: "low" }, { effort: "low" }]);
});

test("a stage deadline cancels a pending retry", async (t) => {
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  const request = t.mock.method(globalThis, "fetch", async () => {
    setTimeout(() => deadline.abort(new DOMException("deadline reached", "TimeoutError")), 10);
    return new Response(null, { status: 503 });
  });

  await assert.rejects(planGame("live", options, "连接电路", []),
    (error: unknown) => error instanceof ModelStageError && error.kind === "timeout" && /超时/.test(error.message));
  assert.equal(request.mock.callCount(), 1);
});


test("Responses stops at a completed SSE event even when the body does not end", async (t) => {
  const event = "event: response.completed\r\ndata: " + JSON.stringify({
    response: { status: "completed", output_text: JSON.stringify(plan) },
  }) + "\r\n\r\n";
  const bytes = new TextEncoder().encode(event);
  const split = bytes.findIndex((byte) => byte > 127) + 1;
  let cancelled = false;
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.subarray(0, split));
      controller.enqueue(bytes.subarray(split, bytes.length - 1));
      controller.enqueue(bytes.subarray(bytes.length - 1));
    },
    pull(controller) {
      controller.error(new Error("connection closed after successful completion"));
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 }), { headers: { "Content-Type": "text/event-stream" } }));
  assert.deepEqual(await planGame("live", options, "连接电路", []), plan);
  assert.equal(cancelled, true);
});

test("Responses reports an explicit output limit in the SSE terminal event", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(
    "event: response.incomplete\ndata: " + JSON.stringify({
      response: {
        status: "incomplete", incomplete_details: { reason: "max_output_tokens" },
        output_text: JSON.stringify(code),
      },
    }) + "\n\n", { headers: { "Content-Type": "text/event-stream" } }));
  await assert.rejects(codeGame("live", options, "连接电路", [], plan), (error: unknown) =>
    error instanceof ModelStageError && error.kind === "output" && /输出长度上限/.test(error.message));
  assert.equal(fetch.mock.callCount(), 1);
});

test("Responses requires a terminal event even if a delta holds complete game output", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(
    "data: " + JSON.stringify({ type: "response.output_text.delta", delta: JSON.stringify(code) }) + "\n\n"
      + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } }));
  await assert.rejects(codeGame("live", options, "连接电路", [], plan), (error: unknown) =>
    error instanceof ModelStageError && error.kind === "transient" && error.phase === "body" && /响应流.*结束/.test(error.message));
  assert.equal(fetch.mock.callCount(), 1);
});

test("Responses reports content filtering without revealing provider details", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({
    status: "incomplete", incomplete_details: { reason: "content_filter", details: "private response" },
  }));
  await assert.rejects(codeGame("live", options, "连接电路", [], plan), (error: unknown) =>
    error instanceof ModelStageError && error.kind === "request" && /拒绝/.test(error.message)
    && !error.message.includes("private response"));
  assert.equal(fetch.mock.callCount(), 1);
});

test("Chat Completions distinguishes length and content filtering", async (t) => {
  const chatOptions: ModelOptions = { ...options, wireApi: "chat_completions" };
  const reasons = ["length", "content_filter"];
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({
    choices: [{ finish_reason: reasons.shift(), message: { content: JSON.stringify(code) } }],
  }));
  await assert.rejects(codeGame("live", chatOptions, "连接电路", [], plan), (error: unknown) =>
    error instanceof ModelStageError && error.kind === "output" && /输出长度上限/.test(error.message));
  await assert.rejects(codeGame("live", chatOptions, "连接电路", [], plan), (error: unknown) =>
    error instanceof ModelStageError && error.kind === "request" && /拒绝/.test(error.message));
  assert.equal(fetch.mock.callCount(), 2);
});

test("completed model output identifies schema fields to repair without quoting candidate values", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({
    status: "completed",
    output_text: JSON.stringify({ ...code, width: "private response", controls: [{ key: "invalid", label: "移动" }] }),
  }));
  await assert.rejects(codeGame("live", options, "连接电路", [], plan), (error: unknown) =>
    error instanceof ModelStageError && error.kind === "output" && /width/.test(error.message)
    && /controls\.0\.key/.test(error.message) && !error.message.includes("private response"));
});
