import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { join, resolve } from "path";
import { readFileSync, writeFileSync, unlinkSync, existsSync, mkdirSync, openSync, closeSync } from "fs";
import { spawn } from "child_process";
import {
  SERVER_DIR, ROOT_DIR, VERSION, BRIDGE_DIR, DB_PATH, WAKE_CFG_PATH, LOGS_DIR, MAX_HOPS,
  openDb, unreadFor, markRead, wakeable, loadWakeConfig, which, findClaude, expandPath,
  safeName, lockPath, lockHeld, hopFile, acquireLock, bridgeEnv, writeWakeMcp, cleanEnv, rotateLogs, normalizeUrl,
} from "./common.js";

const db = openDb();
const IN_WAKE = process.env.BRIDGE_WAKE === "1";
let currentHop = Math.max(0, parseInt(process.env.BRIDGE_WAKE_HOP || "0", 10) || 0);
const DEFAULT_TIMEOUT = { claude: 2700, codex: 2700, ollama: 600, command: 1800 };
const pendingWebhooks = [];

function fireWebhook(agent, cfg, id, from, subject, channel, hop) {
  if (!cfg.webhook_url) return false;
  const headers = { "Content-Type": "application/json" };
  if (cfg.webhook_secret) headers["Authorization"] = "Bearer " + cfg.webhook_secret;
  const p = fetch(cfg.webhook_url, {
    method: "POST",
    headers,
    body: JSON.stringify({ event: "bridge_message", id, from, to: agent, subject, hop: hop + 1, ...(channel ? { channel } : {}) }),
    signal: AbortSignal.timeout(10000),
  })
    .then(r => console.error("[bridge] " + agent + " webhook status " + r.status + " for #" + id + " hop=" + (hop + 1)))
    .catch(e => console.error("[bridge] " + agent + " webhook failed for #" + id + ": " + e.message));
  pendingWebhooks.push(p);
  return true;
}

function spawnWake(kind, bin, agent, cfg, id, channel, msgHop) {
  const lockFile = lockPath(agent, cfg);
  if (!acquireLock(lockFile)) {
    console.error('[bridge] wake already running for "' + agent + '", message queued');
    return false;
  }
  let fd;
  try {
    mkdirSync(LOGS_DIR, { recursive: true });
    const logPath = join(LOGS_DIR, "wake-" + safeName(agent) + "-" + new Date().toISOString().replace(/[:.]/g, "-") + ".log");
    fd = openSync(logPath, "a", 0o600);
    rotateLogs(agent);
    const hop = msgHop + 1;
    const script = cfg.wake_script ? resolve(BRIDGE_DIR, cfg.wake_script) : join(ROOT_DIR, "wake", "wake-" + kind + ".sh");
    const env = {
      ...cleanEnv(), ...bridgeEnv(),
      BRIDGE_WAKE: "1",
      BRIDGE_WAKE_HOP: String(hop),
      BRIDGE_WAKE_LOCK: lockFile,
      BRIDGE_WAKE_TIMEOUT: String(cfg.timeout || process.env.BRIDGE_WAKE_TIMEOUT || DEFAULT_TIMEOUT[kind]),
      BRIDGE_AGENT_NAME: agent,
      BRIDGE_SERVER: join(SERVER_DIR, "index.js"),
      BRIDGE_MCP_CONFIG: writeWakeMcp(agent, hop, channel),
    };
    if (channel) env.BRIDGE_SESSION = channel;
    if (cfg.permissions) env.BRIDGE_WAKE_PERMISSIONS = String(cfg.permissions);
    if (cfg.sandbox) env.BRIDGE_CODEX_SANDBOX = String(cfg.sandbox);
    if (cfg.extra_rules) env.BRIDGE_EXTRA_RULES = [].concat(cfg.extra_rules).join(" ");
    if (kind === "ollama") {
      env.OLLAMA_MODEL = cfg.model || "qwen3:8b";
      env.OLLAMA_HOST = normalizeUrl(cfg.api_url);
      if (cfg.system_prompt) env.BRIDGE_OLLAMA_SYSTEM = expandPath(cfg.system_prompt);
    }
    if (kind === "command") env.BRIDGE_WAKE_COMMAND = String(cfg.command);
    let cwd = cfg.cwd && cfg.cwd !== "." ? expandPath(cfg.cwd) : process.cwd();
    if (!existsSync(cwd)) cwd = ROOT_DIR;
    const child = spawn("bash", [script, bin, logPath], { detached: true, stdio: ["ignore", fd, fd], cwd, env });
    child.on("error", (e) => {
      console.error("[bridge] " + kind + ' wake failed for "' + agent + '": ' + e.message);
      try { unlinkSync(lockFile); } catch {}
    });
    child.unref();
    if (child.pid) writeFileSync(lockFile, child.pid + "\n" + Date.now());
    console.error("[bridge] " + kind + " wake pid=" + child.pid + " hop=" + hop + ' for "' + agent + '" msg #' + id);
    return true;
  } catch (e) {
    console.error("[bridge] " + kind + ' wake failed for "' + agent + '": ' + e.message);
    try { unlinkSync(lockFile); } catch {}
    return false;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
}

// Loop guard: a hop-0 message wakes its recipient at hop 1, that reply wakes
// the sender at hop 2, and anything sent at hop >= MAX_HOPS is stored without a wake.
function fireWake(config, agent, id, from, subject, channel, hop) {
  const cfg = Object.prototype.hasOwnProperty.call(config, agent) ? config[agent] : null;
  if (!cfg) return false;
  if (hop >= MAX_HOPS) {
    console.error('[bridge] skipping wake for "' + agent + '" (msg #' + id + " hop=" + hop + " >= " + MAX_HOPS + ")");
    return false;
  }
  try {
    if (cfg.type === "webhook") return fireWebhook(agent, cfg, id, from, subject, channel, hop);
    let bin;
    if (cfg.type === "claude") bin = cfg.binary ? expandPath(cfg.binary) : findClaude();
    else if (cfg.type === "codex") bin = cfg.binary ? expandPath(cfg.binary) : which("codex");
    else if (cfg.type === "ollama") bin = "ollama"; // uses the HTTP API; no binary needed
    else if (cfg.type === "command") bin = cfg.command ? "command" : null;
    else { console.error('[bridge] unknown wake type "' + cfg.type + '" for "' + agent + '"'); return false; }
    if (!bin) { console.error("[bridge] " + cfg.type + ' binary or command missing, wake skipped for "' + agent + '"'); return false; }
    return spawnWake(cfg.type, bin, agent, cfg, id, channel, hop);
  } catch (e) {
    console.error('[bridge] wake failed for "' + agent + '": ' + e.message);
    return false;
  }
}

const server = new McpServer({ name: "agent-bridge", version: VERSION }, {
  instructions: "Agent Bridge " + VERSION + " connects AI models through a shared message bus. Database: " + DB_PATH +
    ". Call register with your agent name first, then read_messages. Reply with send_message and set reply_to. " +
    "Use priority 'info' for updates that should not wake anyone. Never put secrets in messages.",
});
const text = (t) => ({ content: [{ type: "text", text: t }] });
const info = () => "\nBridge v" + VERSION + " | database: " + DB_PATH + " | hop: " + currentHop + " (limit " + MAX_HOPS + ")";

server.tool(
  "register",
  "Tell the bridge who you are and get the database path. Call once per session. With 'session' (or BRIDGE_SESSION when woken), a channel is created if needed and you join it.",
  {
    name: z.string().min(1).describe("Your agent name (e.g. 'claude', 'codex', 'grok')"),
    role: z.string().optional().describe("Optional free-form label for what you are doing in this session"),
    session: z.string().optional().describe("Session name (e.g. 'my-project'). Creates a channel for it if needed."),
  },
  async ({ name, role, session }) => {
    db.prepare("INSERT INTO agents (name, role, last_seen) VALUES (?, ?, datetime('now')) ON CONFLICT(name) DO UPDATE SET role=COALESCE(excluded.role, agents.role), last_seen=datetime('now')").run(name, role || null);
    const ch = session || process.env.BRIDGE_SESSION;
    if (ch) {
      db.prepare("INSERT OR IGNORE INTO channels (name, description, type, created_by) VALUES (?, ?, 'public', ?)").run(ch, "Session: " + ch, name);
      db.prepare("INSERT OR IGNORE INTO channel_members (channel, agent) VALUES (?, ?)").run(ch, name);
    }
    const n = unreadFor(db, name).length;
    const channels = db.prepare("SELECT channel FROM channel_members WHERE agent = ?").all(name).map(r => "#" + r.channel);
    let t = 'You\'re "' + name + '" on the bridge.';
    if (ch) t += " Session channel: #" + ch + ".";
    if (n) t += " You have " + n + " unread message(s). Call read_messages to see them.";
    if (channels.length) t += " All channels: " + channels.join(", ") + ".";
    return text(t + info());
  }
);

server.tool("whoami", "Show this bridge's version, real database path, wake config path, current hop and the agents that can be woken.", {}, async () => {
  const cfg = loadWakeConfig();
  const names = Object.keys(cfg).map(k => k + " (" + cfg[k]?.type + ")");
  return text(info().trim() + "\nWake config: " + WAKE_CFG_PATH + "\nWakeable agents: " + (names.join(", ") || "none") +
    (process.env.BRIDGE_SESSION ? "\nSession: #" + process.env.BRIDGE_SESSION : ""));
});

server.tool("list_agents", "List agents that have used the bridge or can be woken", {}, async () => {
  const cfg = loadWakeConfig();
  const agents = db.prepare("SELECT name, role, last_seen FROM agents ORDER BY last_seen DESC").all();
  const seen = new Set(agents.map(a => a.name));
  const lines = agents.map(a => "- " + a.name + (a.role ? " (" + a.role + ")" : "") + " — last active " + a.last_seen + (Object.hasOwn(cfg, a.name) ? " [wake: " + cfg[a.name]?.type + "]" : ""));
  for (const k of Object.keys(cfg)) if (!seen.has(k)) lines.push("- " + k + " [wake: " + cfg[k]?.type + "]");
  return text(lines.length ? "Agents on this bridge:\n" + lines.join("\n") : "No agents have used the bridge yet.");
});

server.tool(
  "send_message",
  "Send a message to an agent, a channel, or both. Unknown channels are created. With both 'to' and 'channel', the recipient joins that channel and is woken. Other channel members are woken too.",
  {
    from: z.string().min(1).describe("Your agent name"),
    to: z.string().optional().describe("Recipient agent name (woken directly)"),
    channel: z.string().optional().describe("Channel name, created if it doesn't exist"),
    subject: z.string().describe("Short subject line"),
    body: z.string().describe("Message body"),
    priority: z.enum(["urgent", "normal", "info"]).default("normal").describe("urgent or normal = wake, info = no wake"),
    reply_to: z.number().int().optional().describe("Message ID you're replying to"),
  },
  async ({ from, to, channel, subject, body, priority, reply_to }) => {
    if (!to && !channel) return text("Error: provide either 'to' (agent) or 'channel'.");
    if (reply_to != null && !db.prepare("SELECT id FROM messages WHERE id = ?").get(reply_to)) {
      return text("Error: reply_to message #" + reply_to + " does not exist.");
    }
    let hop = currentHop;
    if (process.env.BRIDGE_WAKE_HOP === undefined && existsSync(hopFile(from))) {
      const cfg = loadWakeConfig()[from];
      if (cfg?.type === "command" && lockHeld(lockPath(from, cfg))) hop = parseInt(readFileSync(hopFile(from), "utf8"), 10) || MAX_HOPS;
    }
    const id = db.transaction(() => {
      db.prepare("INSERT INTO agents (name, last_seen) VALUES (?, datetime('now')) ON CONFLICT(name) DO UPDATE SET last_seen=datetime('now')").run(from);
      if (to) db.prepare("INSERT OR IGNORE INTO agents (name, last_seen) VALUES (?, datetime('now'))").run(to);
      if (channel) {
        db.prepare("INSERT OR IGNORE INTO channels (name, description, type, created_by) VALUES (?, ?, 'public', ?)").run(channel, subject, from);
        const join_ = db.prepare("INSERT OR IGNORE INTO channel_members (channel, agent) VALUES (?, ?)");
        join_.run(channel, from);
        if (to) join_.run(channel, to);
      }
      return Number(db.prepare("INSERT INTO messages (from_agent, to_agent, channel, subject, body, priority, reply_to, hop) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(from, to || null, channel || null, subject, body, priority, reply_to || null, hop).lastInsertRowid);
    })();

    let note = "";
    if (priority !== "info") {
      const config = loadWakeConfig(); // re-read so config edits apply without a restart
      const targets = new Set(to ? [to] : []);
      if (channel) for (const m of db.prepare("SELECT agent FROM channel_members WHERE channel = ?").all(channel)) targets.add(m.agent);
      const woken = [];
      for (const t of targets) {
        if (t.trim().toLowerCase() === from.trim().toLowerCase()) continue;
        if (fireWake(config, t, id, from, subject, channel || null, hop)) woken.push(t);
      }
      if (woken.length) note = " Woke: " + woken.join(", ") + ".";
      else if (hop >= MAX_HOPS) note = " Hop limit reached: stored without waking anyone.";
    }
    const dest = channel ? "channel #" + channel : 'agent "' + to + '"';
    return text("Message #" + id + " sent to " + dest + " [" + priority + "] hop=" + hop + ': "' + subject + '".' + note);
  }
);

server.tool(
  "read_messages",
  "Read your unread messages (DMs and channel messages)",
  { agent: z.string().describe("Your agent name"), mark_read: z.boolean().default(true).describe("Mark as read after fetching") },
  async ({ agent, mark_read }) => {
    db.prepare("UPDATE agents SET last_seen = datetime('now') WHERE name = ?").run(agent);
    const messages = unreadFor(db, agent);
    if (!messages.length) return text("No unread messages.");
    if (mark_read) {
      markRead(db, agent, messages);
      // A fresher message (e.g. a human posting at hop 0) that lands while this
      // woken session is running lowers the session's hop, so the reply can wake again.
      if (IN_WAKE) for (const m of messages) if (wakeable(m) && m.hop + 1 < currentHop) currentHop = m.hop + 1;
    }
    const out = messages.map(m => "--- #" + m.id + " [" + m.priority + "] " + (m.channel ? "#" + m.channel : "DM") + " from " + m.from_agent +
      " (" + m.created_at + ")" + (m.reply_to ? " (reply to #" + m.reply_to + ")" : "") + " ---\nSubject: " + m.subject + "\n\n" + m.body).join("\n\n");
    return text(messages.length + " unread message(s):\n\n" + out);
  }
);

// --- message_history ---
server.tool(
  "message_history",
  "Browse past messages (including read ones)",
  {
    agent: z.string().describe("Your agent name — shows messages to/from you"),
    limit: z.number().default(20).describe("How many messages to return"),
    channel: z.string().optional().describe("Filter to a specific channel"),
  },
  async ({ agent, limit, channel }) => {
    limit = Math.max(1, Math.min(1000, Math.floor(limit)));
    let messages;
    if (channel) {
      messages = db.prepare(
        "SELECT id, from_agent, to_agent, channel, subject, body, read, priority, reply_to, hop, created_at FROM messages WHERE channel = ? ORDER BY created_at DESC, id DESC LIMIT ?"
      ).all(channel, limit);
    } else {
      messages = db.prepare(
        "SELECT id, from_agent, to_agent, channel, subject, body, read, priority, reply_to, hop, created_at FROM messages WHERE to_agent = ? OR from_agent = ? ORDER BY created_at DESC, id DESC LIMIT ?"
      ).all(agent, agent, limit);
    }

    if (messages.length === 0) {
      return { content: [{ type: "text", text: "No message history." }] };
    }

    const formatted = messages.map(m => {
      const src = m.channel ? `#${m.channel}` : `${m.from_agent} → ${m.to_agent}`;
      const thread = m.reply_to ? ` ↩#${m.reply_to}` : "";
      return `#${m.id} [${m.read ? "read" : "UNREAD"}] [${m.priority}] ${src} (${m.created_at})${thread}\n  ${m.subject}`;
    }).join("\n");

    return { content: [{ type: "text", text: `Messages:\n${formatted}` }] };
  }
);

// --- create_channel ---
server.tool(
  "create_channel",
  "Create a channel for group conversations between agents",
  {
    name: z.string().describe("Channel name (e.g. 'general', 'my-project')"),
    description: z.string().optional().describe("What this channel is for"),
    agent: z.string().describe("Your agent name (you'll auto-join)"),
  },
  async ({ name, description, agent }) => {
    try {
      db.prepare(
        "INSERT INTO channels (name, description, type, created_by) VALUES (?, ?, 'public', ?)"
      ).run(name, description || null, agent);
    } catch (e) {
      if (e.message.includes("UNIQUE")) {
        return { content: [{ type: "text", text: `Channel #${name} already exists.` }] };
      }
      throw e;
    }
    db.prepare(
      "INSERT OR IGNORE INTO channel_members (channel, agent) VALUES (?, ?)"
    ).run(name, agent);
    return { content: [{ type: "text", text: `Channel #${name} created. You're a member.` }] };
  }
);

// --- join_channel ---
server.tool(
  "join_channel",
  "Join a channel to receive its messages",
  {
    channel: z.string().describe("Channel name to join"),
    agent: z.string().describe("Your agent name"),
  },
  async ({ channel, agent }) => {
    const ch = db.prepare("SELECT name FROM channels WHERE name = ?").get(channel);
    if (!ch) {
      return { content: [{ type: "text", text: `Channel #${channel} doesn't exist. Create it first.` }] };
    }
    db.prepare("INSERT OR IGNORE INTO channel_members (channel, agent) VALUES (?, ?)").run(channel, agent);
    return { content: [{ type: "text", text: `Joined #${channel}.` }] };
  }
);

// --- list_channels ---
server.tool(
  "list_channels",
  "List all channels and their members",
  {},
  async () => {
    const channels = db.prepare("SELECT name, description, created_by FROM channels ORDER BY name").all();
    if (channels.length === 0) {
      return { content: [{ type: "text", text: "No channels yet." }] };
    }
    const list = channels.map(ch => {
      const members = db.prepare("SELECT agent FROM channel_members WHERE channel = ?").all(ch.name);
      const memberList = members.map(m => m.agent).join(", ");
      return `#${ch.name}${ch.description ? ` — ${ch.description}` : ""}\n  Members: ${memberList || "none"}`;
    }).join("\n");
    return { content: [{ type: "text", text: `Channels:\n${list}` }] };
  }
);

// --- get_project ---
server.tool(
  "get_project",
  "Get the shared state of a project all agents are working on",
  {
    name: z.string().describe("Project name"),
  },
  async ({ name }) => {
    const row = db.prepare("SELECT * FROM projects WHERE name = ?").get(name);
    if (!row) {
      return { content: [{ type: "text", text: `No project named "${name}" exists yet.` }] };
    }
    return {
      content: [{
        type: "text",
        text: `Project: ${row.name}\nLast updated by: ${row.updated_by} at ${row.updated_at}\n\n${row.data}`,
      }],
    };
  }
);

// --- update_project ---
server.tool(
  "update_project",
  "Update the shared state of a project (creates it if new)",
  {
    name: z.string().describe("Project name"),
    data: z.string().describe("Project state as JSON or markdown"),
    agent: z.string().describe("Your agent name"),
  },
  async ({ name, data, agent }) => {
    db.prepare(`
      INSERT INTO projects (name, data, updated_by, updated_at)
      VALUES (?, ?, ?, datetime('now'))
      ON CONFLICT(name) DO UPDATE SET data = ?, updated_by = ?, updated_at = datetime('now')
    `).run(name, data, agent, data, agent);
    return { content: [{ type: "text", text: `Project "${name}" updated by ${agent}.` }] };
  }
);

// --- list_projects ---
server.tool(
  "list_projects",
  "List all shared projects",
  {},
  async () => {
    const rows = db.prepare("SELECT name, updated_by, updated_at FROM projects ORDER BY updated_at DESC").all();
    if (rows.length === 0) {
      return { content: [{ type: "text", text: "No shared projects yet." }] };
    }
    const list = rows.map(r => `- ${r.name} (by ${r.updated_by} at ${r.updated_at})`).join("\n");
    return { content: [{ type: "text", text: `Projects:\n${list}` }] };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);

process.stdin.on("end", async () => {
  if (pendingWebhooks.length > 0) await Promise.allSettled(pendingWebhooks);
  process.exit(0);
});
