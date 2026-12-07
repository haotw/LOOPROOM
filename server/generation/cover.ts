import sharp from "sharp";
import { chooseExample } from "./examples.ts";

type Point = [number, number];
const width = 400;
const height = 240;

function paint(palette: [number[], number[]]) {
  const pixels = Buffer.alloc(width * height * 3);
  let seed = 39;
  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const glow = Math.max(0, 1 - Math.hypot((x - 272) / 240, (y - 107) / 175));
      const grain = (random() - 0.5) * 17;
      const offset = (y * width + x) * 3;
      for (let channel = 0; channel < 3; channel++) {
        const value = palette[0][channel] * (1 - glow) + palette[1][channel] * glow + grain;
        pixels[offset + channel] = Math.max(0, Math.min(255, value));
      }
    }
  }
  function shape(points: Point[], color: string, opacity = 1) {
    const rgb = Buffer.from(color, "hex");
    const top = Math.max(0, Math.floor(Math.min(...points.map(point => point[1]))));
    const bottom = Math.min(height - 1, Math.ceil(Math.max(...points.map(point => point[1]))));
    for (let y = top; y <= bottom; y++) {
      const edges: number[] = [];
      for (let i = 0; i < points.length; i++) {
        const [x1, y1] = points[i];
        const [x2, y2] = points[(i + 1) % points.length];
        if ((y1 <= y && y2 > y) || (y2 <= y && y1 > y)) {
          edges.push(x1 + (y - y1) * (x2 - x1) / (y2 - y1));
        }
      }
      edges.sort((a, b) => a - b);
      for (let pair = 0; pair < edges.length; pair += 2) {
        for (let x = Math.max(0, Math.ceil(edges[pair])); x < Math.min(width, edges[pair + 1]); x++) {
          const offset = (y * width + x) * 3;
          for (let channel = 0; channel < 3; channel++) {
            pixels[offset + channel] = pixels[offset + channel] * (1 - opacity) + rgb[channel] * opacity;
          }
        }
      }
    }
  }
  const box = (x: number, y: number, w: number, h: number, color: string, opacity?: number) =>
    shape([[x, y], [x + w, y], [x + w, y + h], [x, y + h]], color, opacity);
  const oval = (x: number, y: number, rx: number, ry: number, color: string, opacity?: number) =>
    shape(Array.from({ length: 36 }, (_, i) => [
      x + Math.cos(i * Math.PI / 18) * rx, y + Math.sin(i * Math.PI / 18) * ry,
    ]), color, opacity);

  return { pixels, random, shape, box, oval };
}

export async function buildCover(prompt: string, source?: Buffer) {
  if (source) return sharp(source).resize(1000, 600, { fit: "cover" }).webp({ quality: 84 }).toBuffer();
  const theme = chooseExample(prompt);
  const palette: [number[], number[]] = theme === "echo"
    ? [[8, 18, 18], [46, 79, 58]]
    : theme === "orbit" ? [[13, 15, 30], [52, 48, 96]] : [[6, 23, 26], [31, 94, 87]];
  const { pixels, random, shape, box, oval } = paint(palette);

  if (theme === "echo") {
    shape([[0, 202], [193, 110], [385, 121], [400, 240], [0, 240]], "314037");
    for (let start = -180; start < 620; start += 24) {
      shape([[start, 240], [247 + start / 5, 112], [249 + start / 5, 112], [start + 3, 240]], "77906d", 0.45);
    }
    for (let y = 125; y < 240; y += Math.floor((y - 99) / 8)) box(0, y, width, 1, "8eab7c", 0.34);
    shape([[181, 153], [181, 53], [214, 34], [214, 146]], "26392e");
    shape([[208, 141], [208, 42], [274, 28], [274, 131]], "98aa71");
    shape([[219, 135], [219, 51], [267, 40], [267, 126]], "171f18");
    shape([[224, 130], [224, 57], [262, 48], [262, 122]], "e5b468");
    shape([[229, 128], [229, 61], [258, 54], [258, 122]], "29302a");
    shape([[268, 126], [268, 36], [280, 33], [280, 125]], "6f8460");
    oval(247, 152, 59, 22, "fdb369", 0.16);
    for (let i = 0; i < 32; i++) box(226 + random() * 37, 59 + random() * 61, 2, 1, "ffdb93", 0.55);
    for (const [x, y, color] of [[155, 171, "f8a85c"], [321, 186, "bfff80"]] as const) {
      oval(x, y, 46, 16, color, 0.17);
      oval(x, y, 26, 9, "0c1b14", 0.86);
      oval(x, y - 3, 24, 8, color);
      oval(x, y - 3, 17, 5, "172f21");
      box(x - 7, y - 43, 14, 20, color, 0.8);
      box(x - 5, y - 51, 10, 10, color);
      box(x + 2, y - 47, 4, 3, "1a3227");
    }
    for (let i = 0; i < 70; i++) box(110 + random() * 280, 30 + random() * 170, 1, 1, "e6d7a3", random() * 0.55);
  } else if (theme === "orbit") {
    for (let i = 0; i < 210; i++) {
      const size = random() < 0.91 ? 1 : 2;
      box(random() * width, random() * height, size, size, "efdbde", random() * 0.72);
    }
    oval(305, 237, 141, 101, "8079be", 0.48);
    oval(305, 245, 136, 103, "60598e");
    oval(324, 257, 123, 100, "4a5079");
    for (let i = 0; i < 11; i++) {
      const radius = random() * 11 + 7;
      oval(182 + random() * 215, 174 + random() * 72, radius, radius * 0.47, "393b5d", 0.65);
    }
    shape([[196, 142], [239, 101], [304, 75], [282, 104], [230, 141]], "ecdece");
    shape([[204, 142], [232, 137], [282, 104], [275, 120], [232, 155]], "787997");
    shape([[222, 136], [191, 141], [164, 166], [202, 153]], "e0a165");
    shape([[258, 108], [269, 99], [282, 96], [272, 105]], "3f5675");
    for (let i = 0; i < 6; i++) {
      shape([[192 - i * 9, 149 + i * 6], [202 - i * 9, 145 + i * 6], [181 - i * 13, 160 + i * 8]], "ffb27a", 1 - i * 0.14);
    }
    for (const [x, y] of [[143, 90], [333, 121], [337, 52], [119, 183]]) {
      oval(x, y, 10, 10, "f3c789", 0.22);
      box(x - 3, y - 3, 6, 6, "f3c789");
    }
  } else {
    for (let i = 0; i < 11; i++) {
      const x = i * 50 - 28;
      shape([[x, 240], [x + 23, 240], [x + 88, 0], [x + 77, 0]], "94a968", 0.16);
    }
    for (let i = 0; i < 11; i++) {
      const x = i * 43 - 8;
      box(x, 86 + (i % 3) * 15, 10, 145, "1d4848");
      box(x + 3, 100 + (i % 3) * 15, 2, 130, "388071");
    }
    shape([[85, 209], [130, 166], [298, 163], [391, 213], [390, 232], [96, 232]], "274444");
    box(153, 124, 141, 65, "31595a");
    box(176, 91, 78, 48, "416969");
    oval(245, 156, 38, 38, "1a373a");
    oval(245, 156, 32, 32, "d58b5f");
    oval(245, 156, 25, 25, "603d3c");
    box(240, 131, 10, 48, "e4ac78");
    box(221, 150, 46, 10, "e4ac78");
    oval(347, 133, 23, 26, "5cccb1", 0.16);
    oval(347, 135, 15, 17, "e7c28c");
    oval(350, 134, 11, 12, "286859");
    for (let i = 0; i < 110; i++) {
      const x = 55 + random() * 345;
      const y = 12 + random() * 221;
      oval(x, y, 1 + random() * 2, 2, "aff3d8", random() * 0.48);
    }
  }

  return sharp(pixels, { raw: { width, height, channels: 3 } })
    .resize(1200, 720, { kernel: "nearest" }).webp({ quality: 89 }).toBuffer();
}
