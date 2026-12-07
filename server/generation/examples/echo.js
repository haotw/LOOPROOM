let arena;
let pilot;
let trail;
let echo;
let echoIndex;
let open;
let wasSpace;
let state;

const amber = { x: 245, y: 274 };
const mint = { x: 385, y: 274 };

function init(options) {
  arena = options;
  pilot = { x: 110, y: 260 };
  trail = [];
  echo = [];
  echoIndex = 0;
  open = false;
  wasSpace = false;
  state = "playing";
  return frame();
}

function near(a, b, distance = 24) {
  return Math.hypot(a.x - b.x, a.y - b.y) < distance;
}

function tick({ keys, dt }) {
  const space = keys.includes("Space");
  if (space && !wasSpace && trail.length) {
    echo = trail.slice();
    echoIndex = 0;
  }
  wasSpace = space;
  const xDirection = Number(keys.includes("ArrowRight")) - Number(keys.includes("ArrowLeft"));
  const yDirection = Number(keys.includes("ArrowDown")) - Number(keys.includes("ArrowUp"));
  const speed = 205 * dt;
  pilot = {
    x: Math.min(open ? 727 : 498, Math.max(65, pilot.x + speed * xDirection)),
    y: Math.min(368, Math.max(152, pilot.y + speed * yDirection)),
  };
  const ghost = echo[echoIndex];
  if (ghost && ((near(ghost, amber) && near(pilot, mint)) || (near(ghost, mint) && near(pilot, amber)))) {
    open = true;
  }
  if (open && pilot.x >= 705) state = "won";
  trail.push(pilot);
  if (trail.length > 180) trail.shift();
  const next = frame();
  if (echo.length) echoIndex = (echoIndex + 1) % echo.length;
  return next;
}

function frame() {
  const draw = [];
  const rect = (x, y, w, h, color) => draw.push({ op: "rect", x, y, w, h, color });
  const text = (x, y, text, size, color) => draw.push({ op: "text", x, y, text, size, color });
  const circle = (x, y, r, color) => draw.push({ op: "circle", x, y, r, color });
  rect(0, 0, arena.width, arena.height, "#101b19");
  rect(38, 122, 724, 268, "#273f37");
  rect(51, 136, 698, 240, "#142b26");
  for (let x = 64; x < 746; x += 30) rect(x, 140, 1, 232, "#234339");
  for (let y = 152; y < 369; y += 30) rect(54, y, 691, 1, "#234339");
  for (const [pad, color] of [[amber, "#f5ae69"], [mint, "#b5e49e"]]) {
    circle(pad.x, pad.y, 26, color + "40");
    circle(pad.x, pad.y, 19, color);
    circle(pad.x, pad.y, 11, "#1b3832");
  }
  rect(519, 137, 15, 237, open ? "#528464" : "#f29656");
  rect(675, 210, 55, 110, "#274a3d");
  rect(691, 226, 25, 78, "#80a57c");
  const ghost = echo[echoIndex];
  if (ghost) {
    circle(ghost.x, ghost.y, 20, "#8ce5da54");
    circle(ghost.x, ghost.y, 12, "#8ce5da");
  }
  circle(pilot.x, pilot.y, 18, "#fcf2c738");
  circle(pilot.x, pilot.y, 11, "#fcf2c7");
  circle(pilot.x + 3, pilot.y - 2, 3, "#293d30");
  text(55, 72, "ECHO SWITCH", 25, "#e3f0d4");
  text(55, 107, open ? "EXIT OPEN" : "TWO SIGNALS REQUIRED", 14, "#9ab7a4");
  text(55, 422, "ARROWS  MOVE     SPACE  LOOP LAST 3 SECONDS", 16, "#91ad9b");
  return JSON.stringify({ status: state, draw });
}
