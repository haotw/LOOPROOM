const ruinParts = [
  box("pillar-west", -5.2, 2.9, 1, 1.9, 5.8, 2.1, "#BC886A"),
  box("pillar-east", 5.2, 2.9, 1, 1.9, 5.8, 2.1, "#BC886A"),
  box("wall-northwest", -9, 1.75, -11, 11, 3.5, 1.35, "#AB755A"),
  box("wall-center", 1.5, 2.1, -8, 1.6, 4.2, 7.4, "#B47E62"),
  box("wall-east", 12.3, 2.5, -2.3, 1.3, 5, 6, "#A7735B"),
  box("wall-northeast", 13.5, 1.85, -14, 8.5, 3.7, 1.7, "#B58264"),
  box("pillar-outer", -15.2, 1.6, 4.7, 2.7, 3.2, 2.5, "#B47F63"),
];

const extraction = { x: 0, z: 19.5 };
const gateParts = [
  box("gate-left", -2.45, 2.75, extraction.z, 1.35, 5.5, 2.6, "#6D6D79"),
  box("gate-right", 2.45, 2.75, extraction.z, 1.35, 5.5, 2.6, "#6D6D79"),
];
const terrain = [
  box("sand", 0, -0.23, 0, 86, 0.45, 86, "#D5A16D"),
  shape("sun", "sphere", -17, 17, -66, 8.4, 8.4, 8.4, "#FFE6A7"),
  shape("mesa-west", "sphere", -39, 0, -36, 30, 16, 16, "#AF6F63"),
  shape("mesa-north", "sphere", 2, 0, -41, 30, 13, 13, "#B97F67"),
  shape("mesa-east", "sphere", 38, 0, -35, 33, 15, 16, "#AD7567"),
  shape("mesa-south", "sphere", 13, 0, 41, 31, 12, 15, "#B07864"),
  ...ruinParts,
  ...gateParts,
  box("arch-cap", 0, 6.02, 1, 12.5, 0.77, 2.35, "#C48E6B"),
  box("arch-course", 0, 6.53, 1, 13.3, 0.27, 2.75, "#E7AD79"),
  texture(box("arch-inlay", 0, 6.05, 2.18, 3.4, 0.77, 0.096, "#51C4B4")),
  box("gate-top", 0, 5.61, extraction.z, 6.24, 0.59, 2.68, "#6D6D79"),
  box("gate-step", 0, 0.10, extraction.z, 6.35, 0.18, 3.4, "#A88B74"),
];

const solid = ruinParts.concat(gateParts);
for (const [index, x] of [-24, -12, 0, 12, 24].entries()) {
  for (const [side, z] of [["north", -24], ["south", 24]]) {
    terrain.push(box(side + "-marker-" + index, x, 0.56, z, 1.15, 1.12, 0.8, "#AC7B61"));
  }
  for (const [side, wallX] of [["west", -24], ["east", 24]]) {
    terrain.push(box(side + "-marker-" + index, wallX, 0.56, x + 0.7, 0.8, 1.12, 1.15, "#AC7B61"));
  }
}

for (const [index, [x, z]] of [[-2, 8], [2, 6], [-2, 3.5], [1.2, 10], [-12, -15], [9, -11], [14, 5], [-16, -7], [3, -16], [18, -18]].entries()) {
  terrain.push(box("tile-" + index, x, 0.04, z, 0.95, 0.095, 1.1, "#BC916B"));
}
for (const [index, wall] of ruinParts.entries()) {
  terrain.push(box("wall-cap-" + index, wall.x, wall.h + 0.1, wall.z, wall.w + 0.4, 0.2,
    wall.d + 0.35, "#E0A677"));
}

const corePositions = [[-8.5, 4], [16.5, -7], [-16.5, -17]];
const duration = 100;
const daylight = ["#E5B28F", "#DC997C", "#C98076", "#A36C77", "#75627D"];
let player;
let cores;
let elapsed;
let outcome;
let flash;

function init() {
  player = playerAt(0, 14, 0, 76);
  cores = corePositions.map(([x, z], index) => ({ x, z, id: "core-" + index, collected: false }));
  elapsed = 0;
  outcome = "playing";
  flash = 0;
  return render();
}

function tick(input) {
  if (outcome !== "playing") return render();
  elapsed += input.dt;
  flash = Math.max(0, flash - input.dt);
  travel(player, input, 7.1, (x, z) => (
    Math.abs(x) < 23.3 && Math.abs(z) < 23.3 && !solid.some((block) => overlaps(x, z, block))
  ));
  for (const core of cores) {
    if (!core.collected && distanceTo(core) < 1.42) {
      core.collected = true;
      flash = 0.25;
    }
  }
  if (cores.every((core) => core.collected) && distanceTo(extraction) < 1.75) outcome = "won";
  else if (elapsed >= duration) outcome = "lost";
  return render();
}

function distanceTo(point) {
  return Math.hypot(point.x - player.x, point.z - player.z);
}

function directionTo(point) {
  const offset = Math.atan2(point.x - player.x, player.z - point.z) - player.yaw;
  const bearing = Math.atan2(Math.sin(offset), Math.cos(offset));
  const directions = ["正前", "右前", "右侧", "右后", "正后", "左后", "左侧", "左前"];
  return directions[(Math.round(bearing * 4 / Math.PI) + 8) % 8];
}

function coreObjects(core) {
  const { x, z, id } = core;
  const hover = 1.45 + Math.sin(elapsed * 3.2 + x) * 0.19;
  const gem = { ...box(id + "-gem", x, hover, z, 0.79, 0.93, 0.79, "#65FFE2"), yaw: elapsed * 1.4 + x };
  return [
    shape(id + "-plinth", "cylinder", x, 0.23, z, 1.68, 0.45, 1.68, "#766D63"),
    shape(id + "-band", "cylinder", x, 0.49, z, 1.45, 0.12, 1.45, "#4CBEAB"),
    shape(id + "-beam", "cylinder", x, 3.2, z, 0.14, 5.4, 0.14, "#4FDCCA"),
    gem,
  ];
}

function render() {
  const pending = cores.filter((core) => !core.collected);
  const open = pending.length === 0;
  const gateColor = open ? "#78F8CA" : "#EFA17C";
  const signal = open ? extraction : pending.reduce((best, core) => distanceTo(core) < distanceTo(best) ? core : best);
  const objective = outcome === "won" ? "撤离成功 · 遗迹恢复供电"
    : outcome === "lost" ? "夜幕降临 · 撤离窗口已关闭"
    : open ? "回到撤离门 · " + countdown(duration - elapsed)
    : "回收核心 " + (cores.length - pending.length) + " / " + cores.length + " · " + countdown(duration - elapsed);
  const signalLabel = open ? "撤离门" : "最近的信号";
  const detail = outcome === "playing" ? signalLabel + "在" + directionTo(signal) + "方 · " + Math.ceil(distanceTo(signal)) + " 米"
    : "靠近发光核心即可拾取，集齐后回到撤离门。";
  return JSON.stringify({
    status: outcome,
    camera: player,
    sky: daylight[Math.min(daylight.length - 1, Math.floor(elapsed / 21))],
    objects: terrain.concat(pending.flatMap(coreObjects), [
      box("gate-light-left", -1.72, 2.65, extraction.z - 1.1, 0.15, 4.74, 0.16, gateColor),
      box("gate-light-right", 1.72, 2.65, extraction.z - 1.1, 0.15, 4.74, 0.16, gateColor),
      box("gate-light-top", 0, 5.27, extraction.z - 1.28, 3.5, 0.19, 0.16, gateColor),
    ]),
    hud: { objective, detail, flash: flash > 0 },
  });
}
