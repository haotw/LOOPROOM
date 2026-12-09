import { z } from "zod";

const text = (max: number) => z.string().trim().min(1).max(max);
const evidenceId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/);

export const gameFeelSchema = z.strictObject({
  input: text(220),
  timing: text(180),
  feedback: z.array(z.strictObject({ event: text(64), response: text(140) })).min(1).max(4),
});

export const gameUiSchema = z.strictObject({
  layout: text(220),
  states: z.array(z.strictObject({
    state: z.enum(["start", "playing", "won", "lost"]),
    display: text(120),
  })).min(2).max(4).refine(states => new Set(states.map(item => item.state)).size === states.length),
  actions: text(180),
  assets: z.string().trim().max(180),
  accessibility: text(180),
});

const artColor = z.string().length(7).regex(/^#[0-9A-Fa-f]{6}$/);
const artSubject = z.strictObject({ name: text(60), appearance: text(220) });

export const gameArtSchema = z.strictObject({
  direction: text(320),
  palette: z.strictObject({ background: artColor, primary: artColor, accent: artColor, hazard: artColor }),
  characters: z.array(artSubject).max(4),
  scenery: z.array(artSubject).min(1).max(5),
  textureBindings: z.array(z.strictObject({
    assetId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}(?![\s\S])/),
    target: text(120),
  })).max(4).refine(bindings => new Set(bindings.map(binding => binding.assetId)).size === bindings.length),
  visualChecks: z.array(text(160)).min(1).max(3),
});

export const specialistPlansSchema = z.strictObject({ feel: gameFeelSchema, ui: gameUiSchema, art: gameArtSchema });
export const gameReviewSchema = z.strictObject({
  verdict: z.enum(["ready", "needs_repair"]),
  summary: text(180),
  findings: z.array(z.strictObject({
    severity: z.enum(["blocking", "advisory"]),
    issue: text(180),
    evidenceId,
  })).max(6),
}).refine(review => (review.verdict === "needs_repair") === review.findings.some(finding => finding.severity === "blocking"), {
  path: ["verdict"],
});

export const reviewEvidenceSchema = z.strictObject({
  checks: z.array(z.strictObject({
    id: evidenceId,
    outcome: z.enum(["passed", "failed", "not_run"]),
    detail: text(360),
  })).min(1).max(12).refine(checks => new Set(checks.map(check => check.id)).size === checks.length),
});

export const reviewViewportsSchema = z.array(z.strictObject({
  id: evidenceId,
  image: z.instanceof(Buffer).refine(image => image.length > 0 && image.length <= 512 * 1024),
})).max(4);

export type GameFeelPlan = z.infer<typeof gameFeelSchema>;
export type GameUiPlan = z.infer<typeof gameUiSchema>;
export type GameArtPlan = z.infer<typeof gameArtSchema>;
export type SpecialistPlans = z.infer<typeof specialistPlansSchema>;
export type GameReview = z.infer<typeof gameReviewSchema>;
export type ReviewEvidence = z.infer<typeof reviewEvidenceSchema>;
export type ReviewViewport = z.infer<typeof reviewViewportsSchema>[number];
