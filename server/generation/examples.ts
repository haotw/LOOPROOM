import { readFile } from "node:fs/promises";
import type { KeyCode } from "../../shared/protocol.ts";

const movement = [
  { key: "ArrowUp", label: "上移" },
  { key: "ArrowDown", label: "下移" },
  { key: "ArrowLeft", label: "左移" },
  { key: "ArrowRight", label: "右移" },
] satisfies Array<{ key: KeyCode; label: string }>;

export const examples = {
  echo: {
    title: "回声开关",
    description: "复制三秒前的自己，让两个时刻在同一座实验室相遇。",
    instructions: "方向键移动。站在橙色机关上片刻，再按空格回放最近三秒，同时移动到另一个机关。开门后去右侧出口。",
    tags: ["解谜", "回放", "原创机制"],
    controls: [...movement, { key: "Space", label: "回放轨迹" }],
  },
  orbit: {
    title: "深空邮差",
    description: "穿过小行星航道，取回五件等你签收的包裹。",
    instructions: "方向键驾驶飞船。避开移动的岩块，收集地图上的五件金色包裹。",
    tags: ["街机", "太空"],
    controls: movement,
  },
  forge: {
    title: "伏流工坊",
    description: "进入沉没的工坊，赶在氧气耗尽前重启三枚阀门。",
    instructions: "方向键游动，靠近橙色阀门按空格。蓝色气泡可以补氧。打开全部阀门后到达右侧出口。",
    tags: ["探索", "生存"],
    controls: [...movement, { key: "Space", label: "开阀" }],
  },
} satisfies Record<string, {
  title: string;
  description: string;
  instructions: string;
  tags: string[];
  controls: Array<{ key: KeyCode; label: string }>;
}>;

export type ExampleId = keyof typeof examples;

export async function exampleCode(id: ExampleId, assetId?: string) {
  const url = new URL("./examples/" + id + ".js", import.meta.url);
  let source = await readFile(url, "utf8");
  if (assetId) {
    const sprite = JSON.stringify({ op: "image", assetId, x: 704, y: 15, w: 72, h: 72 });
    source = source.replace("return JSON.stringify({ status", "draw.push(" + sprite + ");\n  return JSON.stringify({ status");
  }
  return source;
}

export function chooseExample(prompt: string): ExampleId {
  if (/深空|星球|太空|陨石|orbit|space|飞船/i.test(prompt)) return "orbit";
  if (/工坊|水下|氧气|潜水|underwater|ocean/i.test(prompt)) return "forge";
  return "echo";
}
