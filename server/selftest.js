// Self-test: exercises send, read and wake in a throwaway sandbox, then
// validates the real wake config without starting any paid model session.
import { createServer } from "http";
import { mkdtempSync, writeFileSync, rmSync, existsSync, accessSync, constants } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { connect } from "./client.js";
import { ROOT_DIR, BRIDGE_DIR, loadWakeConfig, which, findClaude, expandPath, normalizeUrl } from "./common.js";

const ok = (s) => console.log("  ✓ " + s);
const warn = (s) => console.log("  ! " + s);
const check = (c, s) => { if (!c) throw new Error(s); ok(s); };

export async function selftest() {
  const dir = mkdtempSync(join(tmpdir(), "agent-bridge-test-"));
  let got = null;
  const hook = createServer((req, res) => {
    let b = ""; req.on("data", d => b += d);
    req.on("end", () => { got = { auth: req.headers.authorization, body: JSON.parse(b) }; res.end("ok"); });
  });
  await new Promise(r => hook.listen(0, "127.0.0.1", r));
  let passed = true;
  try {
    const cfgFile = join(dir, "wake-config.json");
    writeFileSync(cfgFile, JSON.stringify({ "test-b": { type: "webhook", webhook_url: "http://127.0.0.1:" + hook.address().port, webhook_secret: "selftest" } }));
    const c = await connect({ env: { AGENT_BRIDGE_DIR: dir, AGENT_BRIDGE_DB: join(dir, "bridge.db"), AGENT_BRIDGE_WAKE_CONFIG: cfgFile } });
    try {
      check((await c.list()).length >= 12, "MCP server starts and lists its tools");
      check((await c.call("send_message", { from: "test-a", to: "test-b", subject: "ping", body: "hello" })).startsWith("Message #1"), "Test message sent");
      check((await c.call("read_messages", { agent: "test-b" })).includes("hello"), "Test message read back");
    } finally { await c.close(); }
    check(got && got.auth === "Bearer selftest" && got.body.hop === 1, "Wake delivery works (sandboxed test receiver)");

    const real = await connect();
    try { await real.call("whoami"); ok("Your bridge database is ready"); } finally { await real.close(); }

    for (const [name, cfg] of Object.entries(loadWakeConfig())) {
      const t = cfg?.type;
      if (t === "claude" || t === "codex") {
        const bin = cfg.binary ? expandPath(cfg.binary) : (t === "claude" ? findClaude() : which("codex"));
        const script = cfg.wake_script ? resolve(BRIDGE_DIR, cfg.wake_script) : join(ROOT_DIR, "wake", "wake-" + t + ".sh");
        let runnable = false;
        try { accessSync(bin, constants.X_OK); runnable = existsSync(script); } catch {}
        if (runnable) ok('"' + name + '" wake config is valid (no paid session started)');
        else warn('"' + name + '" cannot be woken: ' + (bin || t) + " was not found");
      } else if (t === "webhook") {
        let valid = false; try { valid = /^https?:$/.test(new URL(cfg.webhook_url).protocol); } catch {}
        if (valid) ok('"' + name + '" webhook is configured (not called during setup)');
        else warn('"' + name + '" has no valid webhook URL');
      } else if (t === "ollama") {
        try { const r = await fetch(normalizeUrl(cfg.api_url) + "/api/tags", { signal: AbortSignal.timeout(2000) }); if (!r.ok || !Array.isArray((await r.json()).models)) throw 0; ok('"' + name + '" Ollama server is reachable (model ' + cfg.model + ")"); }
        catch { warn('"' + name + '" is configured, but Ollama is not running. Start it with: ollama serve'); }
      } else if (t === "command") {
        cfg.command ? ok('"' + name + '" command wake is configured') : warn('"' + name + '" has no command');
      } else warn('"' + name + '" has unknown wake type "' + t + '"');
    }
  } catch (e) {
    console.log("  ✗ Self-test failed: " + e.message);
    passed = false;
  } finally {
    hook.closeAllConnections(); hook.close();
    rmSync(dir, { recursive: true, force: true });
  }
  return passed;
}
