const exampleTexture = "__EXAMPLE_TEXTURE__";
const eyeLevel = 2;
const playerRadius = 0.45;

function shape(id, kind, x, y, z, w, h, d, color) {
  return { id, kind, x, y, z, w, h, d, color };
}

function box(id, x, y, z, w, h, d, color) {
  return shape(id, "box", x, y, z, w, h, d, color);
}

function texture(object) {
  return exampleTexture ? { ...object, assetId: exampleTexture } : object;
}

function playerAt(x, z, yaw, fov) {
  return { x, y: eyeLevel, z, yaw, pitch: 0, fov };
}

function travel(player, { dt, keys, pointer }, speed, canWalk) {
  const horizontal = Number(keys.includes("ArrowRight")) - Number(keys.includes("ArrowLeft"));
  player.yaw += pointer.dx * 0.0035 + horizontal * dt * 2.1;
  player.yaw = Math.atan2(Math.sin(player.yaw), Math.cos(player.yaw));
  player.pitch = Math.max(-1.15, Math.min(1.15, player.pitch - pointer.dy * 0.0035));

  const forward = Number(keys.includes("KeyW") || keys.includes("ArrowUp"))
    - Number(keys.includes("KeyS") || keys.includes("ArrowDown"));
  const strafe = Number(keys.includes("KeyD")) - Number(keys.includes("KeyA"));
  const length = Math.hypot(forward, strafe);
  if (length === 0) return;

  const distance = speed * dt / length;
  const nextX = player.x + distance * (Math.sin(player.yaw) * forward + Math.cos(player.yaw) * strafe);
  const nextZ = player.z + distance * (-Math.cos(player.yaw) * forward + Math.sin(player.yaw) * strafe);
  if (canWalk(nextX, player.z)) player.x = nextX;
  if (canWalk(player.x, nextZ)) player.z = nextZ;
}

function overlaps(x, z, object) {
  return Math.abs(x - object.x) < object.w / 2 + playerRadius
    && Math.abs(z - object.z) < object.d / 2 + playerRadius;
}

function countdown(seconds) {
  return Math.max(0, Math.ceil(seconds)) + " 秒";
}
