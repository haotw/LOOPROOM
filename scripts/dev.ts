import { spawn } from "node:child_process";
import { resolve } from "node:path";

if (process.argv.includes("--offline")) process.env.AI_MODE = "offline";
const webEnvironment = { ...process.env };
delete webEnvironment.AI_API_KEY;
delete webEnvironment.YAHAAHA_API_KEY;
if (process.env.AI_API_KEY_ENV) delete webEnvironment[process.env.AI_API_KEY_ENV];
delete webEnvironment.AI_API_KEY_ENV;
delete webEnvironment.AI_BASE_URL;
delete webEnvironment.AI_MODEL;
const children = [
  spawn(process.execPath, [resolve("server/main.ts")], { stdio: "inherit", windowsHide: true }),
  spawn(process.execPath, [resolve("node_modules/vite/bin/vite.js")], {
    stdio: "inherit", windowsHide: true, env: webEnvironment,
  }),
];

let stopping = false;
function stop(code: number) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill();
  process.exitCode = code;
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop(0));
for (const child of children) {
  child.once("error", error => {
    console.error(error.message);
    stop(1);
  });
  child.once("exit", code => stop(code ?? 1));
}
