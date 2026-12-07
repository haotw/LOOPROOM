let arena;
let ship;
let cargo;
let rocks;
let score;
let status;

function init(options) {
  arena = options;
  ship = { x: 400, y: 380 };
  cargo = [
    { x: 120, y: 120 }, { x: 270, y: 240 }, { x: 415, y: 90 },
    { x: 580, y: 290 }, { x: 690, y: 120 },
  ];
  rocks = [
    { x: 210, y: 175, speed: 94 }, { x: 640, y: 330, speed: -118 },
    { x: 500, y: 220, speed: -80 },
  ];
  score = 0;
  status = "playing";
  return frame();
}

function tick({ keys, dt }) {
  const x = Number(keys.includes("ArrowRight")) - Number(keys.includes("ArrowLeft"));
  const y = Number(keys.includes("ArrowDown")) - Number(keys.includes("ArrowUp"));
  ship.x = Math.max(22, Math.min(778, ship.x + x * 235 * dt));
  ship.y = Math.max(55, Math.min(425, ship.y + y * 235 * dt));
  const remaining = cargo.filter(point => Math.hypot(point.x - ship.x, point.y - ship.y) > 24);
  score += cargo.length - remaining.length;
  cargo = remaining;
  for (const rock of rocks) {
    rock.x = (rock.x + rock.speed * dt + 800) % 800;
    if (Math.hypot(rock.x - ship.x, rock.y - ship.y) < 28) status = "lost";
  }
  if (score === 5 && status === "playing") status = "won";
  return frame();
}

function frame() {
  const draw = [];
  const rect = (x, y, w, h, color) => draw.push({ op: "rect", x, y, w, h, color });
  const circle = (x, y, r, color) => draw.push({ op: "circle", x, y, r, color });
  rect(0, 0, arena.width, arena.height, "#13192e");
  circle(735, 455, 185, "#25375b");
  circle(735, 455, 147, "#33496e");
  for (let index = 0; index < 85; index++) {
    const x = (index * 151 + 21) % 800;
    const y = (index * 189 + 81) % 450;
    rect(x, y, 2, 2, index % 6 === 0 ? "#ffe4ba" : "#6579a5");
  }
  for (const point of cargo) {
    circle(point.x, point.y, 16, "#efbd6860");
    rect(point.x - 8, point.y - 8, 16, 16, "#f6cb78");
  }
  for (const rock of rocks) {
    circle(rock.x, rock.y, 19, "#c16e67");
    circle(rock.x - 5, rock.y - 4, 7, "#885762");
  }
  circle(ship.x, ship.y, 13, "#effaff");
  rect(ship.x - 4, ship.y + 8, 8, 13, "#71d0d1");
  draw.push({ op: "text", x: 34, y: 42, text: "ORBITAL MAIL   " + score + "/5", size: 21, color: "#d8e3ff" });
  return JSON.stringify({ status, draw });
}
