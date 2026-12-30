// Start and stop the dashboard in the background.
import { spawn, spawnSync } from "child_process";
import { randomUUID } from "crypto";
import { createServer } from "net";
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, writeFileSync, unlinkSync } from "fs";
import { join } from "path";
import { SERVER_DIR, BRIDGE_DIR, LOGS_DIR, cleanEnv, bridgeEnv } from "./common.js";

const STATE = join(BRIDGE_DIR, ".dashboard.json");
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
function state() { try { return JSON.parse(readFileSync(STATE, "utf8")); } catch { return null; } }

async function isOurs(port, id) {
  try {
    const r = await fetch("http://127.0.0.1:" + port + "/", { signal: AbortSignal.timeout(1500) });
    await r.arrayBuffer();
    return !!id && r.headers.get("x-agent-bridge") === id;
  } catch { return false; }
}
const free = (port) => new Promise(r => {
  const s = createServer();
  s.once("error", () => r(false));
  s.listen(port, "127.0.0.1", () => s.close(() => r(true)));
});

export async function startDashboard() {
  const s = state();
  if (s && alive(s.pid) && await isOurs(s.port, s.id)) return { ...s, url: "http://localhost:" + s.port };
  let port = parseInt(process.env.BRIDGE_DASHBOARD_PORT || "4800", 10);
  mkdirSync(LOGS_DIR, { recursive: true });
  const logFile = join(LOGS_DIR, "dashboard.log");
  for (let attempt = 0; attempt < 20; attempt++, port++) {
  if (!(await free(port))) continue;
  const id = randomUUID();
  const fd = openSync(logFile, "a", 0o600);
  const env = { ...cleanEnv(), ...bridgeEnv(), BRIDGE_DASHBOARD_PORT: String(port), BRIDGE_DASHBOARD_ID: id };
  for (const k of ["BRIDGE_API_TOKEN", "BRIDGE_API_SECRET"]) if (process.env[k]) env[k] = process.env[k];
  const child = spawn(process.execPath, [join(SERVER_DIR, "dashboard.js")], { cwd: SERVER_DIR, detached: true, stdio: ["ignore", fd, fd], env });
  closeSync(fd);
  child.unref();
  for (let i = 0; i < 80 && child.exitCode === null; i++) {
    if (await isOurs(port, id)) {
      writeFileSync(STATE, JSON.stringify({ pid: child.pid, port, id }));
      return { pid: child.pid, port, url: "http://localhost:" + port };
    }
    await sleep(100);
  }
  child.kill();
  if (await free(port)) break; // failed for a reason other than a busy port
  }
  throw new Error("dashboard did not start, see " + logFile);
}

export function stopDashboard() {
  const s = state();
  if (existsSync(STATE)) unlinkSync(STATE);
  if (!s || !alive(s.pid)) return "Dashboard is not running.";
  const ps = spawnSync("ps", ["-p", String(s.pid), "-o", "command="], { encoding: "utf8" }).stdout || "";
  if (!ps.includes("dashboard.js")) return "Dashboard is not running.";
  process.kill(s.pid, "SIGTERM");
  return "Dashboard stopped.";
}
