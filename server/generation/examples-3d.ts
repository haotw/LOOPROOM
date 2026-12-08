import { readFile } from "node:fs/promises";
import type { KeyCode } from "../../shared/protocol.ts";

const movement = [
  { key: "KeyW", label: "前进" },
  { key: "KeyS", label: "后退" },
  { key: "KeyA", label: "向左横移" },
  { key: "KeyD", label: "向右横移" },
  { key: "ArrowUp", label: "前进" },
  { key: "ArrowDown", label: "后退" },
  { key: "ArrowLeft", label: "向左转" },
  { key: "ArrowRight", label: "向右转" },
] satisfies Array<{ key: KeyCode; label: string }>;

export const examples3d = {
  "relay-arena": {
    title: "Relay Arena",
    prompt:
      "Build Relay Arena, an original first-person 3D training arena with a fixed sci-fi map, cover, and moving robot targets. Move with WASD, aim with the mouse, and tag every robot before time runs out.",
    description: "穿过探照灯照亮的训练场，在倒计时结束前标记六台移动机器人。",
    instructions: "用 WASD 移动，鼠标或左右方向键瞄准。单击或按空格标记机器人，绕开挡住视线的掩体。",
    tags: ["3D", "第一人称", "竞技场"],
    controls: [...movement, { key: "Space", label: "标记目标" }],
  },
  "amber-relay": {
    title: "Amber Relay",
    prompt:
      "Build Amber Relay, a 3D exploration game set among desert ruins. Find three lost power cores, then return through the illuminated extraction gate before nightfall.",
    description: "探索砂岩遗迹，找回三枚青色能量核心，为撤离门恢复供电。",
    instructions: "用 WASD 移动，鼠标或左右方向键转向。靠近发光核心即可拾取，集齐后回到起点的撤离门。",
    tags: ["3D", "探索", "收集"],
    controls: movement,
  },
  "prism-maze": {
    title: "Prism Maze",
    prompt:
      "Build Prism Maze, a first-person 3D maze with crystal corridors. Collect the access prism and navigate to the exit before the countdown ends.",
    description: "循着水晶走廊中的指示灯找到通行棱镜，打开迷宫深处的出口。",
    instructions: "用 WASD 移动，鼠标或左右方向键转向。靠近琥珀色棱镜拾取它，再去绿色出口。",
    tags: ["3D", "迷宫", "解谜"],
    controls: movement,
  },
} satisfies Record<string, {
  title: string;
  prompt: string;
  description: string;
  instructions: string;
  tags: string[];
  controls: Array<{ key: KeyCode; label: string }>;
}>;

export type Example3dId = keyof typeof examples3d;

export function choose3dExample(prompt: string): Example3dId | undefined {
  const normalizedPrompt = prompt.trim().toLowerCase();
  for (const id of Object.keys(examples3d) as Example3dId[]) {
    const { title, prompt: seedPrompt } = examples3d[id];
    if (normalizedPrompt === title.toLowerCase() || normalizedPrompt === seedPrompt.toLowerCase()) return id;
  }
  if (/maze|labyrinth|迷宫/u.test(normalizedPrompt)) return "prism-maze";
  if (/\b(?:arena|fps|shoot\w*)\b|竞技场|射击|练枪|靶场|训练场|巡逻机器人/u.test(normalizedPrompt)) {
    return "relay-arena";
  }
  if (/沙漠遗迹|砂岩遗迹|能量核心|撤离门|desert ruins|power cores?|extraction gate/u.test(normalizedPrompt)) return "amber-relay";
  return undefined;
}

export async function read3dExample(id: Example3dId, assetId?: string): Promise<string> {
  const [common, game] = await Promise.all([
    readFile(new URL("./examples/scene-common.js", import.meta.url), "utf8"),
    readFile(new URL(`./examples/${id}.js`, import.meta.url), "utf8"),
  ]);
  const setup = common.replace('"__EXAMPLE_TEXTURE__"', () => JSON.stringify(assetId ?? null));
  return setup + "\n" + game;
}
