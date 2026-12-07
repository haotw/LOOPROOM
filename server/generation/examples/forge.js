let arena;
let diver;
let air;
let switches;
let vents;
let status;

function init(options) {
  arena = options;
  diver = { x: 96, y: 218 };
  air = 30;
  switches = [{ x: 248, y: 110 }, { x: 438, y: 340 }, { x: 570, y: 126 }];
  vents = [{ x: 172, y: 324 }, { x: 632, y: 270 }];
  status = "playing";
  return frame();
}

function tick({ keys, dt }) {
  const x = Number(keys.includes("ArrowRight")) - Number(keys.includes("ArrowLeft"));
  const y = Number(keys.includes("ArrowDown")) - Number(keys.includes("ArrowUp"));
  diver.x = Math.max(20, Math.min(780, diver.x + x * 185 * dt));
  diver.y = Math.max(56, Math.min(425, diver.y + (y * 170 + 14) * dt));
  air = Math.max(0, air - dt);
  if (vents.some(vent => Math.hypot(vent.x - diver.x, vent.y - diver.y) < 30)) air = 30;
  if (keys.includes("Space")) {
    switches = switches.filter(mark => Math.hypot(mark.x - diver.x, mark.y - diver.y) > 34);
  }
  if (air === 0) status = "lost";
  if (switches.length === 0 && diver.x > 726 && Math.abs(diver.y - 213) < 45) status = "won";
  return frame();
}

function frame() {
  const draw = [];
  const rect = (x, y, w, h, color) => draw.push({ op: "rect", x, y, w, h, color });
  const circle = (x, y, r, color) => draw.push({ op: "circle", x, y, r, color });
  rect(0, 0, arena.width, arena.height, "#102629");
  for (let i = 0; i < 15; i++) {
    const x = i * 57;
    rect(x, 64, 16, 350, "#1b3b3e");
    rect(x + 4, 82, 3, 312, "#305451");
  }
  rect(30, 41, 740, 15, "#44655b");
  rect(30, 402, 740, 18, "#44655b");
  for (const mark of switches) {
    circle(mark.x, mark.y, 24, "#f38d6550");
    rect(mark.x - 13, mark.y - 13, 26, 26, "#f38d65");
    rect(mark.x - 5, mark.y - 5, 10, 10, "#783c39");
  }
  for (const vent of vents) {
    for (let i = 0; i < 5; i++) circle(vent.x + i * 6 - 12, vent.y - i * 8, 5, "#8ee9f0");
    rect(vent.x - 18, vent.y + 8, 36, 7, "#8bb3aa");
  }
  rect(726, 165, 52, 98, switches.length ? "#44655b" : "#90d495");
  circle(diver.x, diver.y, 16, "#ebd3a2");
  circle(diver.x + 3, diver.y - 2, 9, "#afd2bd");
  draw.push({ op: "text", x: 34, y: 30, text: "UNDERCURRENT    O2 " + Math.ceil(air) + "    VALVES " + switches.length, size: 19, color: "#c0e1d9" });
  return JSON.stringify({ status, draw });
}
