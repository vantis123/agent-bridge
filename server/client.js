// Minimal MCP stdio client used by the dashboard, the CLI and the Ollama wake.
import { spawn } from "child_process";
import { join } from "path";
import { SERVER_DIR, VERSION, bridgeEnv, cleanEnv } from "./common.js";

export async function connect({ env = {}, onLog = () => {}, command = process.execPath, args = [join(SERVER_DIR, "index.js")] } = {}) {
  const child = spawn(command, args, { cwd: SERVER_DIR, env: { ...cleanEnv(), ...bridgeEnv(), ...env }, stdio: ["pipe", "pipe", "pipe"] });
  const waiting = new Map();
  let buf = "", next = 1, dead = null;
  const die = (err) => { dead = err; for (const w of waiting.values()) w.fail(err); waiting.clear(); };
  const closed = new Promise(r => child.on("close", (code) => { die(new Error("bridge server exited (" + code + ")")); r(); }));
  child.on("error", (e) => die(e));
  child.stdin.on("error", () => {});
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", d => { for (const l of d.split("\n")) if (l.trim()) onLog(l); });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let m; try { m = JSON.parse(line); } catch { continue; }
      const w = waiting.get(m.id);
      if (!w) continue;
      waiting.delete(m.id);
      m.error ? w.fail(new Error(m.error.message)) : w.done(m.result);
    }
  });
  const send = (o) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
  const request = (method, params) => new Promise((done, fail) => {
    if (dead) return fail(dead);
    const id = next++;
    const t = setTimeout(() => { waiting.delete(id); fail(new Error("bridge server timed out")); }, 20000);
    waiting.set(id, { done: (v) => { clearTimeout(t); done(v); }, fail: (e) => { clearTimeout(t); fail(e); } });
    send({ id, method, params });
  });
  // Ending stdin (instead of killing) lets the server finish pending webhooks.
  const close = async () => {
    child.stdin.end();
    const t = setTimeout(() => child.kill("SIGKILL"), 15000);
    await closed;
    clearTimeout(t);
  };
  let info;
  try {
    info = await request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "agent-bridge-client", version: VERSION } });
  } catch (e) { child.kill(); throw e; }
  send({ method: "notifications/initialized" });
  return {
    info, close,
    list: async () => (await request("tools/list", {})).tools,
    call: async (name, a = {}) => {
      const r = await request("tools/call", { name, arguments: a });
      const text = (r.content || []).map(c => c.text || "").join("\n");
      if (r.isError) throw new Error(text);
      return text;
    },
  };
}
