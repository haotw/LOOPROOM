const cover = [
  box("cover-left", -6, 1.6, 5, 4.5, 3.2, 3.2, "#385266"),
  box("cover-right", 6, 1.6, 2, 4.5, 3.2, 3.2, "#385266"),
  box("cover-center", 0, 1.35, -5, 7.8, 2.7, 2.5, "#314759"),
  box("cover-far-left", -9, 1.25, -12, 3, 2.5, 5.5, "#385266"),
  box("cover-far-right", 9, 1.25, -12, 3, 2.5, 5.5, "#385266"),
];

const barrier = [
  box("wall-back", 0, 2.2, -22, 44, 4.4, 0.7, "#283749"),
  box("wall-front", 0, 2.2, 22, 44, 4.4, 0.7, "#283749"),
  box("wall-west", -22, 2.2, 0, 0.7, 4.4, 44, "#283749"),
  box("wall-east", 22, 2.2, 0, 0.7, 4.4, 44, "#283749"),
];

const arena = [
  box("slab", 0, -0.24, 0, 46, 0.48, 46, "#334457"),
  box("center-lane", 0, 0.012, 0, 4.2, 0.018, 43, "#425C72"),
  box("side-lane-west", -15.2, 0.013, 0, 3.6, 0.02, 43, "#405569"),
  box("side-lane-east", 15.2, 0.013, 0, 3.6, 0.02, 43, "#405569"),
  ...barrier,
  ...cover,
  texture(box("scoreboard", 0, 5.25, -21.7, 9, 3.4, 0.5, "#72C9D7")),
  box("scoreboard-frame", 0, 5.25, -21.95, 9.7, 4.1, 0.6, "#212F3B"),
  box("west-rail", -21.6, 3.65, 0, 0.11, 0.14, 43.5, "#53CAEB"),
  box("east-rail", 21.6, 3.65, 0, 0.11, 0.14, 43.5, "#FF8D63"),
  box("back-rail", 0, 3.65, -21.6, 43.5, 0.14, 0.11, "#53CAEB"),
  box("front-rail", 0, 3.65, 21.6, 43.5, 0.14, 0.11, "#FF8D63"),
];

for (const [index, obstacle] of cover.entries()) {
  arena.push(box("cover-rail-" + index, obstacle.x, obstacle.h - 0.16,
    obstacle.z + obstacle.d / 2 + 0.025, obstacle.w - 0.3, 0.13, 0.055, "#FBAB70"));
}

for (let index = 0; index < 9; index++) {
  const z = (index - 4) * 4.8;
  arena.push(box("center-mark-" + index, 0, 0.026, z, 0.12, 0.018, 1.5, "#7599AC"));
  arena.push(box("west-mark-" + index, -13.35, 0.026, z, 0.12, 0.018, 1.5, "#58D4EC"));
  arena.push(box("east-mark-" + index, 13.35, 0.026, z, 0.12, 0.018, 1.5, "#FF946A"));
}

for (const [index, [x, z]] of [[-18, -20], [18, -20], [-18, 20], [18, 20]].entries()) {
  arena.push(box("tower-" + index, x, 3.6, z, 0.74, 7.2, 0.74, "#3B5369"));
  arena.push(box("lamp-" + index, x, 7.05, z, 2.55, 0.55, 1.2, "#C7F5FD"));
  arena.push(box("tower-cap-" + index, x, 7.5, z, 2.85, 0.32, 1.42, "#2D4B5E"));
}

// Each bot oscillates along its own patrol lane in the fixed map.
const patrols = [
  [[0, 8], [2.1, 0.6], 1.7, 0],
  [[-13, 9], [2.7, 2.4], 1.25, 0.5],
  [[13, 8], [2.4, 2.6], 1.4, 1.9],
  [[-14.5, -6], [2, 3.7], 1.1, 1.2],
  [[15, -7], [2.1, 3.6], 1.2, 2.8],
  [[0, -16], [5.2, 2.5], 1.3, 2.2],
];

const duration = 85;
let player;
let targets;
let elapsed;
let cooldown;
let flash;
let outcome;

function init({ seed }) {
  player = playerAt(0, 16, 0, 74);
  // Leave the closest robot in sight, and stagger the more distant patrols.
  const seedOffset = (Math.abs(seed) % 997) / 997;
  targets = patrols.map(([[x, z], [rangeX, rangeZ], speed, phase], index) => ({
    id: "bot-" + index,
    x,
    z,
    rangeX,
    rangeZ,
    speed,
    phase: phase + (index === 0 ? 0 : seedOffset),
    tagged: false,
  }));
  elapsed = 0;
  cooldown = 0;
  flash = 0;
  outcome = "playing";
  return render();
}

function location(target) {
  const cycle = target.phase + elapsed * target.speed;
  return {
    x: target.x + target.rangeX * Math.sin(cycle),
    y: 2.1 + 0.18 * Math.sin(cycle * 2),
    z: target.z + target.rangeZ * Math.sin(cycle * 1.2),
  };
}

function tick(input) {
  if (outcome !== "playing") return render();
  elapsed += input.dt;
  cooldown -= input.dt;
  flash = Math.max(0, flash - input.dt);
  travel(player, input, 8.2, (x, z) => (
    Math.abs(x) < 21.2 && Math.abs(z) < 21.2 && !cover.some((block) => overlaps(x, z, block))
  ));

  if (cooldown <= 0 && (input.pointer.primary || input.keys.includes("Space"))) {
    tagTarget();
    cooldown = 0.19;
  }
  if (targets.every((target) => target.tagged)) outcome = "won";
  else if (elapsed >= duration) outcome = "lost";
  return render();
}

function hitCover(direction, distance) {
  return cover.some((block) => {
    let near = 0;
    let far = distance;
    for (const [axis, extent] of [["x", "w"], ["y", "h"], ["z", "d"]]) {
      const offset = block[axis] - player[axis];
      const halfSize = block[extent] / 2;
      const component = direction[axis];
      if (Math.abs(component) < 0.00001) {
        if (Math.abs(offset) > halfSize) return false;
        continue;
      }
      const first = (offset - halfSize) / component;
      const second = (offset + halfSize) / component;
      near = Math.max(near, Math.min(first, second));
      far = Math.min(far, Math.max(first, second));
      if (near > far) return false;
    }
    return true;
  });
}

function tagTarget() {
  const direction = {
    x: Math.cos(player.pitch) * Math.sin(player.yaw),
    y: Math.sin(player.pitch),
    z: -Math.cos(player.pitch) * Math.cos(player.yaw),
  };
  let closest = 60;
  let chosen;
  for (const target of targets) {
    if (target.tagged) continue;
    const center = location(target);
    const x = center.x - player.x;
    const y = center.y - player.y;
    const z = center.z - player.z;
    const along = x * direction.x + y * direction.y + z * direction.z;
    const missSquared = x * x + y * y + z * z - along * along;
    const radius = 0.92;
    if (along < 0 || missSquared > radius * radius) continue;
    const distance = along - Math.sqrt(radius * radius - missSquared);
    if (distance < closest && !hitCover(direction, distance)) {
      closest = distance;
      chosen = target;
    }
  }
  if (chosen) {
    chosen.tagged = true;
    flash = 0.15;
  }
}

function robot(target) {
  const { x, y, z } = location(target);
  const { id } = target;
  return [
    shape(id + "-body", "sphere", x, y, z, 1.8, 1.25, 1.55, "#FF865D"),
    box(id + "-visor", x, y + 0.07, z + 0.7, 1.05, 0.29, 0.22, "#FFF0AF"),
    box(id + "-shell", x, y - 0.48, z, 1.22, 0.49, 1.32, "#283C4C"),
    shape(id + "-ring", "cylinder", x, y - 0.72, z, 1.16, 0.14, 1.16, "#71E4F0"),
    shape(id + "-antenna", "sphere", x, y + 0.77, z, 0.33, 0.48, 0.33, "#FFF0AF"),
  ];
}

function render() {
  const remaining = targets.filter((target) => !target.tagged);
  const objective = outcome === "won" ? "训练完成 · 六台机器人已标记"
    : outcome === "lost" ? "时间到 · 还剩 " + remaining.length + " 台机器人"
    : "标记机器人 " + (targets.length - remaining.length) + " / " + targets.length + " · " + countdown(duration - elapsed);
  return JSON.stringify({
    status: outcome,
    camera: player,
    sky: "#65829B",
    objects: arena.concat(remaining.flatMap(robot)),
    hud: {
      objective,
      detail: "WASD 移动 · 鼠标或左右方向键瞄准 · 单击或空格标记",
      crosshair: outcome === "playing",
      flash: flash > 0,
    },
  });
}
