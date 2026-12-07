const layout = [
  "#########",
  "#...#..E#",
  "#.#.#.#.#",
  "#.#...#.#",
  "#.###.#.#",
  "#...#...#",
  "###.###.#",
  "#S....#P#",
  "#########",
];

const cellSize = 4.5;
const wallColors = ["#463A71", "#514881", "#3E4579", "#474278"];
const elements = [box("foundation", 0, -0.31, 0, 44, 0.62, 44, "#222847")];
const walls = [];
let start;
let exit;
let prism;
for (const [row, line] of layout.entries()) {
  for (const [column, tile] of [...line].entries()) {
    const point = { x: (column - 4) * cellSize, z: (row - 4) * cellSize };
    const id = column + "-" + row;
    const { x, z } = point;
    if (tile === "#") {
      const tint = (column * 7 + row * 3) % wallColors.length;
      const height = 4.4 + tint * 0.24;
      walls.push(box("wall-" + id, x, height / 2, z, cellSize, height, cellSize, wallColors[tint]));
      if ((row + column) % 3 === 0) {
        elements.push(box("rim-" + id, x, height + 0.10, z, cellSize + 0.032, 0.2, cellSize + 0.032, "#7D6FC3"));
      }
      continue;
    }
    if (tile === "S") start = point;
    if (tile === "E") exit = point;
    if (tile === "P") prism = point;

    const color = row >= 5 && column >= 5 ? "#B98263" : row <= 2 && column >= 5 ? "#478B8C" : "#474876";
    elements.push(box("inlay-" + id, x, 0.015, z, 1.18, 0.035, 1.18, color));
  }
}

elements.push(...walls,
  shape("sky-prism-west", "cylinder", -31, 1.5, -25, 6, 23, 6, "#625589"),
  shape("sky-prism-north", "cylinder", 8, 1, -33, 7.8, 28, 7.8, "#594E82"),
  shape("sky-prism-east", "cylinder", 28, 1, -15, 7.5, 24, 7.5, "#6A588E"),
  shape("sky-moon", "sphere", 36, 22, -48, 8, 8, 8, "#CEB9F7"),
  texture(box("entrance-panel", start.x + 2.1, 2.43, start.z + 2.30, 2.2, 1.7, 0.11, "#B1A2ED")),
  box("junction-guide-amber", 4.5, 0.09, -2.35, 1.65, 0.17, 0.21, "#F4B36C"),
  box("junction-guide-green", 4.5, 0.09, -6.65, 1.65, 0.17, 0.21, "#7BE0B4"),
  box("prism-post", prism.x, 0.55, prism.z, 1.65, 1.1, 1.65, "#6C528B"),
  box("exit-post-left", exit.x - 1.28, 1.7, exit.z, 0.41, 3.4, 0.41, "#8072B0"),
  box("exit-post-right", exit.x + 1.28, 1.7, exit.z, 0.41, 3.4, 0.41, "#8072B0"));

const duration = 125;
let player;
let hasPrism;
let elapsed;
let outcome;
let flash;

function init() {
  player = playerAt(start.x, start.z, Math.PI / 2, 77);
  hasPrism = false;
  elapsed = 0;
  outcome = "playing";
  flash = 0;
  return render();
}

function tick(input) {
  if (outcome !== "playing") return render();
  elapsed += input.dt;
  flash = Math.max(0, flash - input.dt);
  travel(player, input, 6.8, (x, z) => !walls.some((wall) => overlaps(x, z, wall)));
  if (!hasPrism && Math.hypot(prism.x - player.x, prism.z - player.z) < 1.25) {
    hasPrism = true;
    flash = 0.25;
  }
  if (hasPrism && Math.hypot(exit.x - player.x, exit.z - player.z) < 1.4) outcome = "won";
  else if (elapsed >= duration) outcome = "lost";
  return render();
}

function render() {
  const objective = outcome === "won" ? "迷宫已解锁 · 成功离开"
    : outcome === "lost" ? "时间到 · 迷宫关闭"
    : (hasPrism ? "找到绿色出口" : "找到琥珀棱镜") + " · " + countdown(duration - elapsed);
  const detail = hasPrism ? "绿色导光砖通往出口。" : "琥珀色导光砖通往棱镜，绿色导光砖通往出口。";
  const portalColor = hasPrism ? "#78F5BC" : "#F0AF72";
  const objects = elements.concat([
    box("exit-top", exit.x, 3.46, exit.z, 3, 0.27, 0.43, portalColor),
    box("exit-threshold", exit.x, 0.065, exit.z, 3.15, 0.12, 1.1, portalColor),
  ]);
  if (!hasPrism) {
    const gem = box("prism", prism.x, 1.58 + Math.sin(elapsed * 2.6) * 0.16, prism.z, 0.84, 1.02, 0.84, "#FFD88C");
    objects.push({ ...gem, yaw: elapsed * 1.45 + 0.5 });
    objects.push(box("exit-lock", exit.x, 1.62, exit.z, 2.7, 0.15, 0.15, "#F3AA78"));
  }
  return JSON.stringify({
    status: outcome,
    camera: player,
    sky: "#31284F",
    objects,
    hud: { objective, detail, flash: flash > 0 },
  });
}
