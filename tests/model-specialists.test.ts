import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION, PROTOCOL_3D_VERSION } from "../shared/protocol.ts";
import {
  codeGame, designFeel, designGameUi, ModelStageError, reviewGame,
  type GameUiPlan, type ModelOptions, type ReviewEvidence, type SourceAsset,
} from "../server/generation/model.ts";

const options: ModelOptions = {
  endpoint: "https://model.example.invalid/v1",
  wireApi: "responses",
  apiKey: "fixture",
  model: "fixture",
};
const idea = "Make a short switch puzzle.";
const plan = {
  mechanics: "Press two switches to light a beacon.",
  controls: "Press E to activate a switch.",
  objective: "Light the beacon.",
  assetUse: "Use the supplied texture for the beacon.",
  previewCheck: "Check that the beacon lights after both presses.",
};
const feel = {
  input: "Use a fresh KeyE press for each activation.",
  timing: "Show feedback during the activation frame.",
  feedback: [{ event: "Switch activated", response: "Fill its indicator." }],
};
const ui: GameUiPlan = {
  layout: "Show the objective above the two targets.",
  states: [{ state: "playing", display: "Progress 0/2." }, { state: "won", display: "Beacon lit." }],
  actions: "Label KeyE near the targets.",
  assets: "Apply the uploaded texture to the beacon.",
  accessibility: "Pair light and dark states with text.",
};
const game = {
  title: "Switch puzzle", description: "Light a beacon.", instructions: "Press E.",
  tags: ["puzzle"], controls: [{ key: "KeyE", label: "Activate" }],
  width: 480, height: 270, source: "function init() {} function tick() {}",
};
const asset: SourceAsset = { id: "beacon", name: "beacon.webp", width: 96, height: 64, image: Buffer.from("private asset") };
const evidence: ReviewEvidence = {
  checks: [{ id: "quickjs-core", outcome: "passed", detail: "Reached won after the supplied input." },
    { id: "browser", outcome: "not_run", detail: "No browser capture was collected." }],
};
const ready = {
  verdict: "ready", summary: "Core playtest reached the stated ending.",
  findings: [{ severity: "advisory", issue: "Browser layout remains unverified.", evidenceId: "browser" }],
};
const result = (value: unknown) => Response.json({ status: "completed", output_text: JSON.stringify(value) });

test("feel and UI specialists make distinct bounded calls and coding consumes their deliveries", async t => {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, request: RequestInit) => {
    requests++;
    const body = JSON.parse(String(request.body));
    const parts = body.input[0].content;
    const context = JSON.parse(parts[0].text);
    assert.equal(context.idea, idea);
    assert.deepEqual(context.plan, plan);
    assert.equal(context.protocolVersion, PROTOCOL_3D_VERSION);
    assert.equal(parts.length, 2);
    assert.ok(Object.hasOwn(JSON.parse(parts[1].text.split("\n")[1]), "properties"));
    if (body.instructions.includes("\u624b\u611f\u8bbe\u8ba1 Agent")) {
      assert.match(body.instructions, /game-feel/);
      assert.equal(context.assets, undefined);
      return result(feel);
    }
    if (body.instructions.includes("\u5c40\u5185\u754c\u9762 Agent")) {
      assert.match(body.instructions, /game-ui-design/);
      assert.deepEqual(context.assets, [{ id: "beacon", name: "beacon.webp", width: 96, height: 64 }]);
      assert.equal(context.feel, undefined);
      return result(ui);
    }
    assert.match(body.instructions, /game-engine/);
    assert.deepEqual(context.specialists, { feel, ui });
    return result(game);
  });

  assert.deepEqual(await Promise.all([
    designFeel(options, idea, plan, PROTOCOL_3D_VERSION),
    designGameUi(options, idea, plan, [asset], PROTOCOL_3D_VERSION),
  ]), [feel, ui]);
  assert.deepEqual(await codeGame("live", options, idea, [asset], plan, undefined, PROTOCOL_3D_VERSION, undefined,
    { feel, ui }), game);
  assert.equal(requests, 3);
});

test("specialists reject unknown output fields and duplicate UI states", async t => {
  const responses = [{ ...feel, subagent: "invented" }, { ...ui, states: [ui.states[0], ui.states[0]] }];
  t.mock.method(globalThis, "fetch", async () => result(responses.shift()));
  const outputError = (error: unknown) => error instanceof ModelStageError && error.kind === "output";
  await assert.rejects(designFeel(options, idea, plan, PROTOCOL_VERSION), outputError);
  await assert.rejects(designGameUi(options, idea, plan, [], PROTOCOL_VERSION), outputError);
});

test("the playtest reviewer receives bounded evidence and separately labeled viewport captures", async t => {
  const image = Buffer.from("fixture screenshot");
  t.mock.method(globalThis, "fetch", async (_url: string, request: RequestInit) => {
    const body = JSON.parse(String(request.body));
    assert.match(body.instructions, /\u8bd5\u73a9\u9a8c\u6536 Agent/);
    assert.match(body.instructions, /develop-web-design/);
    const parts = body.input[0].content;
    const context = JSON.parse(parts[0].text);
    assert.deepEqual(context, { idea, protocolVersion: 1, plan, specialists: { feel, ui }, evidence });
    assert.deepEqual(JSON.parse(parts[1].text), { viewportEvidenceId: "viewport-opening" });
    assert.deepEqual(parts[2], { type: "input_image", image_url: "data:image/webp;base64," + image.toString("base64"), detail: "low" });
    return result(ready);
  });
  assert.deepEqual(await reviewGame(options, idea, plan, { feel, ui },
    evidence, PROTOCOL_VERSION, [{ id: "viewport-opening", image }]), ready);
});

test("review rejects fabricated evidence, unsupported blocking findings and mismatched verdicts", async t => {
  const responses = [
    { ...ready, findings: [{ severity: "advisory", issue: "Imaginary screenshot.", evidenceId: "not-supplied" }] },
    { ...ready, verdict: "needs_repair", findings: [{ severity: "blocking", issue: "Browser failed.", evidenceId: "browser" }] },
    { ...ready, verdict: "needs_repair", findings: [] },
  ];
  t.mock.method(globalThis, "fetch", async () => result(responses.shift()));
  for (let i = 0; i < 3; i++) await assert.rejects(reviewGame(options, idea, plan,
    { feel, ui }, evidence, PROTOCOL_VERSION),
  (error: unknown) => error instanceof ModelStageError && error.kind === "output");
});
