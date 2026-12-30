// Shared paths, schema and helpers for the MCP server, dashboard, CLI and wake helpers.
import Database from "better-sqlite3";
import { fileURLToPath } from "url";
import { dirname, join, resolve, delimiter, isAbsolute } from "path";
import { readFileSync, writeFileSync, unlinkSync, existsSync, mkdirSync, readdirSync, accessSync, constants } from "fs";
import { homedir } from "os";

export const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = dirname(SERVER_DIR);
export const VERSION = JSON.parse(readFileSync(join(SERVER_DIR, "package.json"), "utf8")).version;
export const BRIDGE_DIR = resolve(process.env.AGENT_BRIDGE_DIR || SERVER_DIR);
export const DB_PATH = resolve(process.env.AGENT_BRIDGE_DB || join(BRIDGE_DIR, "bridge.db"));
export const WAKE_CFG_PATH = resolve(process.env.AGENT_BRIDGE_WAKE_CONFIG || join(BRIDGE_DIR, "wake-config.json"));
export const LOGS_DIR = join(BRIDGE_DIR, "logs");

function intEnv(name, def, min, max) {
  const n = parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
}
// Messages stored with hop >= MAX_HOPS are delivered but never trigger a wake.
export const MAX_HOPS = intEnv("BRIDGE_MAX_HOPS", 2, 1, 10);
export const KEEP_LOGS = intEnv("BRIDGE_KEEP_LOGS", 20, 1, 10000);

export function openDb(file = DB_PATH) {
  mkdirSync(dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma("busy_timeout = 5000");
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      from_agent TEXT NOT NULL,
      to_agent TEXT,
      channel TEXT,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      priority TEXT DEFAULT 'normal',
      reply_to INTEGER,
      hop INTEGER DEFAULT 0,
      read INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS agents (
      name TEXT PRIMARY KEY,
      role TEXT,
      last_seen TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS channels (
      name TEXT PRIMARY KEY,
      description TEXT,
      type TEXT DEFAULT 'public',
      created_by TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS channel_members (
      channel TEXT NOT NULL,
      agent TEXT NOT NULL,
      joined_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (channel, agent)
    );
    CREATE TABLE IF NOT EXISTS projects (
      name TEXT PRIMARY KEY,
      data TEXT NOT NULL DEFAULT '{}',
      updated_by TEXT,
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS message_reads (
      message_id INTEGER NOT NULL,
      agent TEXT NOT NULL,
      read_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (message_id, agent)
    );
    CREATE INDEX IF NOT EXISTS idx_msg_to ON messages(to_agent, read);
    CREATE INDEX IF NOT EXISTS idx_msg_channel ON messages(channel);
    CREATE INDEX IF NOT EXISTS idx_msg_reply ON messages(reply_to);
  `);
  if (!db.prepare("PRAGMA table_info(messages)").all().some(c => c.name === "hop")) {
    try { db.exec("ALTER TABLE messages ADD COLUMN hop INTEGER DEFAULT 0;"); }
    catch (e) { if (!e.message.includes("duplicate column")) throw e; }
  }
  return db;
}

// Unread messages for one agent: DMs plus channel messages it has not read.
export function unreadFor(db, agent) {
  return db.prepare(`
    SELECT m.id, m.from_agent, m.to_agent, m.channel, m.subject, m.body, m.priority, m.reply_to, COALESCE(m.hop, 0) AS hop, m.created_at
    FROM messages m
    WHERE (COALESCE(m.channel, '') = '' AND m.to_agent = @a AND COALESCE(m.read, 0) = 0)
       OR (COALESCE(m.channel, '') != ''
           AND ((m.to_agent = @a AND (m.from_agent != @a OR m.read = 0))
                OR (m.from_agent != @a AND m.channel IN (SELECT channel FROM channel_members WHERE agent = @a)))
           AND NOT EXISTS (SELECT 1 FROM message_reads r WHERE r.message_id = m.id AND r.agent = @a))
    ORDER BY m.created_at ASC, m.id ASC`).all({ a: agent });
}

export function markRead(db, agent, msgs) {
  const dm = db.prepare("UPDATE messages SET read = 1 WHERE id = ?");
  const ch = db.prepare("INSERT OR IGNORE INTO message_reads (message_id, agent) VALUES (?, ?)");
  db.transaction(() => {
    for (const m of msgs) {
      if (m.channel) { ch.run(m.id, agent); if (m.to_agent === agent) dm.run(m.id); }
      else dm.run(m.id);
    }
  })();
}

export const wakeable = (m) => m.priority !== "info" && (m.hop || 0) < MAX_HOPS;

export function loadWakeConfig() {
  if (!existsSync(WAKE_CFG_PATH)) return {};
  try {
    const c = JSON.parse(readFileSync(WAKE_CFG_PATH, "utf8"));
    return c && typeof c === "object" && !Array.isArray(c) ? c : {};
  } catch {
    // Never echo the parser message: it can quote part of the file.
    console.error("[bridge] wake config could not be parsed: " + WAKE_CFG_PATH);
    return {};
  }
}

export function which(name) {
  for (const d of (process.env.PATH || "").split(delimiter)) {
    if (!d) continue;
    const p = resolve(d, name);
    try { accessSync(p, constants.X_OK); return p; } catch {}
  }
  return null;
}

export function findClaude() {
  const p = which("claude");
  if (p) return p;
  const home = homedir();
  const local = join(home, ".claude", "local", "claude");
  if (existsSync(local)) return local;
  for (const dir of [".vscode", ".vscode-insiders", ".cursor", ".windsurf"]) {
    const ext = join(home, dir, "extensions");
    try {
      const hits = readdirSync(ext).filter(e => e.startsWith("anthropic.claude-code-"))
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const h of hits) {
        const bin = join(ext, h, "resources", "native-binary", "claude");
        if (existsSync(bin)) return bin;
      }
    } catch {}
  }
  return null;
}

export function expandPath(p, base = BRIDGE_DIR) {
  if (!p) return p;
  if (p === "~" || p.startsWith("~/")) return join(homedir(), p.slice(1));
  return isAbsolute(p) ? p : resolve(base, p);
}

export const safeName = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, "_");

// --- Per-agent locks ---
export const lockPath = (agent, cfg = {}) => cfg.lock_file ? expandPath(cfg.lock_file) : join(BRIDGE_DIR, ".wake.lock." + safeName(agent));

function lockStale(file) {
  let content;
  try { content = readFileSync(file, "utf8").trim(); } catch { return false; }
  const [pidStr, tsStr] = content.split("\n");
  const pid = parseInt(pidStr, 10), ts = parseInt(tsStr, 10);
  if (pidStr === "pending") return isNaN(ts) || Date.now() - ts > 10000;
  if (isNaN(pid) || isNaN(ts)) return true;
  if (Date.now() - ts > 12 * 3600 * 1000) return true; // guard against pid reuse
  try { process.kill(pid, 0); return false; } catch (e) { return e.code !== "EPERM"; }
}

export function acquireLock(file, owner = "pending") {
  for (let i = 0; i < 2; i++) {
    try { writeFileSync(file, owner + "\n" + Date.now(), { flag: "wx", mode: 0o600 }); return true; }
    catch (e) {
      if (e.code !== "EEXIST") throw e;
      if (!lockStale(file)) return false;
      try { unlinkSync(file); } catch {}
    }
  }
  return false;
}

export function lockHeld(file) { return existsSync(file) && !lockStale(file); }

// Some clients do not pass environment variables to MCP servers. For "command"
// wakes the hop is also kept in a file while that agent's lock is held.
export const hopFile = (agent) => join(BRIDGE_DIR, ".wake.hop." + safeName(agent));

export function releaseLock(file, owner) {
  try {
    const cur = readFileSync(file, "utf8").split("\n")[0];
    if (cur === String(owner) || cur === "pending") unlinkSync(file);
  } catch {}
}

export function rotateLogs(agent) {
  const prefix = "wake-" + safeName(agent) + "-";
  try {
    const logs = readdirSync(LOGS_DIR)
      .filter(f => f.startsWith(prefix) && /^\d{4}-\d\d-\d\dT.*\.log$/.test(f.slice(prefix.length)))
      .sort();
    for (const f of logs.slice(0, Math.max(0, logs.length - KEEP_LOGS))) unlinkSync(join(LOGS_DIR, f));
  } catch {}
}

// Environment that pins a child process to this exact bridge.
export function bridgeEnv() {
  const env = { AGENT_BRIDGE_DB: DB_PATH, AGENT_BRIDGE_WAKE_CONFIG: WAKE_CFG_PATH, BRIDGE_NODE_BIN: process.execPath };
  if (process.env.AGENT_BRIDGE_DIR) env.AGENT_BRIDGE_DIR = BRIDGE_DIR;
  for (const k of ["BRIDGE_MAX_HOPS", "BRIDGE_KEEP_LOGS", "BRIDGE_SAFE_MODE"]) if (process.env[k]) env[k] = process.env[k];
  return env;
}

export function writeWakeMcp(agent, hop, session) {
  const file = join(BRIDGE_DIR, "wake-mcp-" + safeName(agent) + ".json");
  const env = { BRIDGE_WAKE: "1", BRIDGE_WAKE_HOP: String(hop), ...bridgeEnv() };
  if (session) env.BRIDGE_SESSION = session;
  writeFileSync(file, JSON.stringify({ mcpServers: { "agent-bridge": { command: process.execPath, args: [join(SERVER_DIR, "index.js")], env } } }, null, 2), { mode: 0o600 });
  return file;
}

export function cleanEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^BRIDGE_(WAKE|MCP_CONFIG|SESSION|AGENT_NAME|API_|DASHBOARD|CODEX|CLAUDE|EXTRA|SERVER|TEST)/.test(k)) delete env[k];
  const parts = (env.PATH || "/usr/bin:/bin").split(delimiter).filter(p => p && p !== dirname(process.execPath));
  env.PATH = [dirname(process.execPath), ...parts].join(delimiter);
  return env;
}

export function normalizeUrl(u, def = "http://127.0.0.1:11434") {
  let s = (u || def).trim().replace(/\/+$/, "");
  if (!/^https?:\/\//.test(s)) s = "http://" + s;
  return s.replace("://0.0.0.0", "://127.0.0.1");
}
