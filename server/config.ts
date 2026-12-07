import { resolve } from "node:path";

export type GenerationMode = "live" | "offline";

const mode = process.env.AI_MODE ?? "live";
if (mode !== "live" && mode !== "offline") throw new Error("AI_MODE 应为 live 或 offline");

export const config = {
  mode: mode as GenerationMode,
  dataDir: resolve(process.env.DATA_DIR ?? ".data"),
  port: Number(process.env.PORT ?? 4173),
  live: {
    endpoint: process.env.AI_BASE_URL ?? "https://api.openai.com/v1",
    apiKey: process.env.AI_API_KEY,
    model: process.env.AI_MODEL,
  },
};
