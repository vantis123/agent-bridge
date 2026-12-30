// Command-line access to the bridge for people, scripts and webhook agents.
import { parseArgs } from "util";
import { readFileSync } from "fs";
import { connect } from "./client.js";
import { startDashboard, stopDashboard } from "./dashctl.js";

const HELP = `Agent Bridge CLI

  ./bridge status                                   version, database path, wakeable agents
  ./bridge agents                                   list agents
  ./bridge send --from A --to B --subject S --body T [--channel C] [--priority urgent|normal|info] [--reply-to N] [--hop N]
  ./bridge read --agent A [--peek]                  read (and mark read) unread messages
  ./bridge history --agent A [--channel C] [--limit N]
  ./bridge register --agent A [--session S]
  ./bridge call <tool> '<json args>'                any MCP tool
  ./bridge dashboard [start|stop]                   start or stop the dashboard
  ./bridge selftest                                 run the built-in self-test

Use --body - to read the body from stdin. Webhook agents replying to a wake
should pass --hop with the "hop" value from the webhook payload.`;

const [cmd = "help", ...rest] = process.argv.slice(2);
const str = { type: "string" };
let o, pos;
try {
  ({ values: o, positionals: pos } = parseArgs({ args: rest, allowPositionals: true, options: {
    from: str, to: str, channel: str, subject: str, body: str, priority: str, "reply-to": str, hop: str,
    agent: str, limit: str, session: str, peek: { type: "boolean" }, quiet: { type: "boolean" } } }));
} catch (e) { console.error(e.message + "\n\n" + HELP); process.exit(2); }

const need = (...ks) => { for (const k of ks) if (!o[k]) { console.error("Missing --" + k + "\n\n" + HELP); process.exit(2); } };
const opt = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));

async function tool(name, args) {
  const env = {};
  if (o.hop !== undefined) {
    if (!/^\d+$/.test(o.hop)) { console.error("--hop must be a whole number"); process.exit(2); }
    env.BRIDGE_WAKE_HOP = o.hop;
  } else if (process.env.BRIDGE_WAKE === "1") {
    env.BRIDGE_WAKE = "1";
    env.BRIDGE_WAKE_HOP = process.env.BRIDGE_WAKE_HOP || "1";
    if (process.env.BRIDGE_SESSION) env.BRIDGE_SESSION = process.env.BRIDGE_SESSION;
  }
  const c = await connect({ env, onLog: (l) => { if (!o.quiet) console.error(l); } });
  try {
    const out = await c.call(name, args);
    if (out.startsWith("Error:")) { console.error(out); process.exitCode = 1; } else console.log(out);
  } finally { await c.close(); }
}

try {
  switch (cmd) {
    case "status": await tool("whoami", {}); break;
    case "agents": await tool("list_agents", {}); break;
    case "send": {
      need("from", "subject", "body");
      const body = o.body === "-" ? readFileSync(0, "utf8") : o.body;
      await tool("send_message", opt({ from: o.from, to: o.to, channel: o.channel, subject: o.subject, body, priority: o.priority,
        reply_to: o["reply-to"] ? Number(o["reply-to"]) : undefined }));
      break;
    }
    case "read": need("agent"); await tool("read_messages", { agent: o.agent, mark_read: !o.peek }); break;
    case "history": need("agent"); await tool("message_history", opt({ agent: o.agent, channel: o.channel, limit: o.limit ? Number(o.limit) : undefined })); break;
    case "register": need("agent"); await tool("register", opt({ name: o.agent, session: o.session })); break;
    case "call": await tool(pos[0], JSON.parse(pos[1] || "{}")); break;
    case "dashboard":
      if (pos[0] === "stop") console.log(stopDashboard());
      else { const d = await startDashboard(); console.log("Dashboard: " + d.url); }
      break;
    case "selftest": { const { selftest } = await import("./selftest.js"); process.exitCode = (await selftest()) ? 0 : 1; break; }
    case "help": case "--help": case "-h": console.log(HELP); break;
    default: console.error(HELP); process.exitCode = 2;
  }
} catch (e) { console.error("Error: " + e.message); process.exitCode = 1; }
