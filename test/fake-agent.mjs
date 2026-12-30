#!/usr/bin/env node
// Stand-in for the claude and codex binaries. Records its arguments and,
// unless FAKE_MODE says otherwise, reads its inbox and replies.
import { appendFileSync, readFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
const here = dirname(fileURLToPath(import.meta.url));
const { connect } = await import(join(here, "..", "server", "client.js"));

const args = process.argv.slice(2);
if (args.includes("--help")) { console.log("--approve-for-me"); process.exit(0); }
if (args[0] === "mcp") { appendFileSync(join(process.env.HOME, "mcp-calls.log"), args.join(" ") + "\n"); process.exit(0); }

const dir = process.env.AGENT_BRIDGE_DIR;
const me = process.env.BRIDGE_AGENT_NAME;
let env;
const i = args.indexOf("--mcp-config");
if (i >= 0) env = JSON.parse(readFileSync(args[i + 1], "utf8")).mcpServers["agent-bridge"].env;
else {
  const t = args.find(a => a.startsWith("mcp_servers.agent-bridge.env="));
  env = Object.fromEntries([...t.matchAll(/(\w+)=("(?:[^"\\]|\\.)*")/g)].map(m => [m[1], JSON.parse(m[2])]));
}
appendFileSync(join(dir, "calls.jsonl"), JSON.stringify({ me, hop: env.BRIDGE_WAKE_HOP, args, t: Date.now() }) + "\n");
let mode = "reply";
try { mode = readFileSync(join(dir, "mode"), "utf8").trim(); } catch {}
if (mode === "slow") await new Promise(r => setTimeout(r, 1500));
if (mode === "ignore") process.exit(0);
const c = await connect({ env });
await c.call("register", { name: me });
const inbox = await c.call("read_messages", { agent: me });
if (mode === "reply") for (const m of inbox.matchAll(/--- #(\d+) \[\w+\] (\S+) from (\S+)/g)) {
  await c.call("send_message", { from: me, ...(m[2] === "DM" ? { to: m[3] } : { channel: m[2].slice(1) }), subject: "re", body: "pong", reply_to: Number(m[1]) });
}
await c.close();
