import assert from "node:assert/strict";
import type { GameFeelPlan, GameReview, GameUiPlan } from "../../server/generation/model.ts";

const modelRoleLabels = {
  plan: "玩法设计 Agent",
  feel: "手感设计 Agent",
  ui: "局内界面 Agent",
  code: "游戏编程 Agent",
  review: "试玩验收 Agent",
} as const;

export type ModelRole = keyof typeof modelRoleLabels;

export function modelRequestRole(request: RequestInit): ModelRole {
  const requestBody = JSON.parse(String(request.body));
  const instructions = requestBody.instructions ?? requestBody.messages?.[0]?.content;
  assert.equal(typeof instructions, "string");
  const role = (Object.keys(modelRoleLabels) as ModelRole[]).find(key => instructions.includes(modelRoleLabels[key]));
  assert.ok(role, "The Worker called an unexpected model role.");
  return role;
}

export function chatModelOutput(value: unknown) {
  return Response.json({ choices: [{ message: { content: JSON.stringify(value) } }] });
}

const feel: GameFeelPlan = {
  input: "Use an explicit key press for each action.",
  timing: "Show the effect in the frame where input is accepted.",
  feedback: [{ event: "Action accepted", response: "Show progress." }],
};
const ui: GameUiPlan = {
  layout: "Place the objective where it stays visible during play.",
  states: [{ state: "playing", display: "Show the objective." }, { state: "won", display: "Show completion." }],
  actions: "Display the controls next to the objective.",
  assets: "Use provided art where it helps recognize targets.",
  accessibility: "Support the keyboard and pair color with text.",
};
const review: GameReview = { verdict: "ready", summary: "The supplied evidence supports delivering the draft.", findings: [] };

export function specialistModelReply(role: ModelRole): Response | undefined {
  const result = { feel, ui, review };
  if (role in result) return chatModelOutput(result[role as keyof typeof result]);
}
