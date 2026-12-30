import { createServer } from "http";
import { readFileSync, writeFileSync, watch, existsSync } from "fs";
import { join, dirname, resolve } from "path";
import { randomBytes, timingSafeEqual, createHash } from "crypto";
import { ROOT_DIR, BRIDGE_DIR, DB_PATH, VERSION, MAX_HOPS, openDb } from "./common.js";
import { connect } from "./client.js";

const PORT = parseInt(process.env.BRIDGE_DASHBOARD_PORT || "4800", 10);
const db = openDb();
const dashboardHtml = readFileSync(join(ROOT_DIR, "dashboard", "index.html"), "utf8");

// --- Access control ---
// The server listens on 127.0.0.1 only. Every request must carry a local Host
// header (blocks DNS rebinding). API calls from the dashboard page itself are
// allowed; every other API caller needs the bearer token.
const TOKEN_FILE = join(BRIDGE_DIR, ".dashboard.secret");
function loadToken() {
  const fixed = process.env.BRIDGE_API_TOKEN || process.env.BRIDGE_API_SECRET;
  if (fixed) return fixed;
  try { const t = readFileSync(TOKEN_FILE, "utf8").trim(); if (t) return t; } catch {}
  const t = randomBytes(24).toString("hex");
  writeFileSync(TOKEN_FILE, t + "\n", { mode: 0o600 });
  return t;
}
const digest = (s) => createHash("sha256").update(s).digest();
const TOKEN_HASH = digest("Bearer " + loadToken());
const HOSTS = new Set(["localhost:" + PORT, "127.0.0.1:" + PORT]);

function json(res, data, status = 200, extra = {}) {
  if (res.headersSent) { res.end(); return; }
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin", ...extra });
  res.end(JSON.stringify(data));
}

function checkAccess(req, isApi) {
  const host = String(req.headers.host || "").toLowerCase();
  if (!HOSTS.has(host)) throw new HttpError(403, "Host not allowed");
  if (!isApi) return;
  const auth = req.headers.authorization;
  if (auth && timingSafeEqual(digest(auth), TOKEN_HASH)) return;
  const origin = req.headers.origin;
  const site = req.headers["sec-fetch-site"];
  if (origin !== undefined && origin !== "http://" + host) throw new HttpError(403, "Cross-origin request rejected");
  if (site !== undefined && site !== "same-origin") throw new HttpError(403, "Cross-site request rejected");
  if (origin === undefined && site === undefined) throw new HttpError(401, "API token required");
  if (auth) throw new HttpError(401, "Invalid API token");
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (msg) => { throw new HttpError(400, msg); };

const MAX_BODY = 1024 * 1024;
const MAX_LIMIT = 500;
// Some older databases store "*" in to_agent for channel-only posts.
const CHANNEL_TARGET = "*";

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", c => {
      size += c.length;
      if (size > MAX_BODY) { chunks.length = 0; reject(new HttpError(413, "Request body too large")); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
      catch { reject(new HttpError(400, "Invalid JSON body")); }
    });
    req.on("error", reject);
    req.on("aborted", () => reject(new HttpError(400, "Request aborted")));
  });
}

function intParam(url, name, { def = null, min = 1, max = Number.MAX_SAFE_INTEGER, clamp = false } = {}) {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return def;
  if (!/^-?\d{1,15}$/.test(raw)) bad("'" + name + "' must be an integer");
  const n = Number(raw);
  if (clamp) return Math.min(max, Math.max(min, n));
  if (n < min || n > max) bad("'" + name + "' is out of range");
  return n;
}

function strParam(url, name) {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return null;
  if (raw.length > 200) bad("'" + name + "' is too long");
  return raw;
}

function strField(payload, name, max, { required = false, trim = true } = {}) {
  const v = payload[name];
  if (v === undefined || v === null || v === "") { if (required) bad("Required: from, subject, body"); return null; }
  if (typeof v !== "string") bad("'" + name + "' must be a string");
  const s = trim ? v.trim() : v;
  if (!s.trim()) { if (required) bad("Required: from, subject, body"); return null; }
  if (s.length > max) bad("'" + name + "' is too long (max " + max + ")");
  return s;
}

function nameField(payload, name, opts) {
  const s = strField(payload, name, 100, opts);
  // Names end up in wake log file names, so keep path separators out.
  if (s && /[\/\\\x00-\x1f]/.test(s)) bad("'" + name + "' contains invalid characters");
  return s;
}

// --- Read state ---
function hasReads() {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='message_reads'").get();
}
const HAS_CH = "(m.channel IS NOT NULL AND m.channel != '')";
function unreadExpr(reads) {
  if (!reads) return "(COALESCE(m.read, 0) = 0)";
  return "(COALESCE(m.read, 0) = 0 AND (NOT " + HAS_CH + " OR " +
    "EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel = m.channel AND cm.agent != m.from_agent " +
    "AND NOT EXISTS (SELECT 1 FROM message_reads r WHERE r.message_id = m.id AND r.agent = cm.agent)) OR " +
    "(NOT EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel = m.channel AND cm.agent != m.from_agent) " +
    "AND NOT EXISTS (SELECT 1 FROM message_reads r WHERE r.message_id = m.id))))";
}
function selectMessages(reads) {
  const by = reads ? "(SELECT group_concat(agent, char(31)) FROM message_reads r WHERE r.message_id = m.id)" : "NULL";
  return "SELECT m.*, CASE WHEN " + unreadExpr(reads) + " THEN 1 ELSE 0 END AS unread, " + by + " AS read_by FROM messages m";
}
function shape(row) {
  row.unread = !!row.unread;
  row.read_by = row.read_by ? row.read_by.split("\x1f") : [];
  if (row.hop === undefined) row.hop = 0;
  return row;
}
const ORDER = " ORDER BY COALESCE(m.created_at,'') DESC, m.id DESC";

// --- Derived models and channels ---
function tsMs(s) {
  if (!s) return NaN;
  let t = String(s).replace(" ", "T");
  if (!/(Z|[+-]\d\d:?\d\d)$/i.test(t)) t += "Z";
  return Date.parse(t);
}
function presence(s) {
  const age = Date.now() - tsMs(s);
  if (!(age >= -60000)) return "offline";
  if (age <= 10 * 60000) return "online";
  if (age <= 24 * 3600000) return "idle";
  return "offline";
}
const isRealAgent = (n) => typeof n === "string" && n.trim() !== "" && n !== CHANNEL_TARGET;

function listAgents() {
  const map = new Map();
  for (const a of db.prepare("SELECT * FROM agents").all()) {
    map.set(a.name, { ...a, registered: true, sent: 0, received: 0 });
  }
  const touch = (name, last, key, n) => {
    if (!isRealAgent(name)) return;
    let a = map.get(name);
    if (!a) { a = { name, role: null, last_seen: last, registered: false, sent: 0, received: 0 }; map.set(name, a); }
    a[key] += n;
    if (last && (!a.last_seen || tsMs(last) > tsMs(a.last_seen) || isNaN(tsMs(a.last_seen)))) a.last_seen = last;
  };
  for (const r of db.prepare("SELECT from_agent AS n, MAX(created_at) AS last, COUNT(*) AS c FROM messages GROUP BY from_agent").all()) touch(r.n, r.last, "sent", r.c);
  for (const r of db.prepare("SELECT to_agent AS n, MAX(created_at) AS last, COUNT(*) AS c FROM messages GROUP BY to_agent").all()) touch(r.n, r.last, "received", r.c);
  return [...map.values()]
    .map(a => ({ ...a, status: presence(a.last_seen) }))
    .sort((a, b) => ((tsMs(b.last_seen) || 0) - (tsMs(a.last_seen) || 0)) || String(a.name).localeCompare(String(b.name)));
}

function listChannels() {
  const map = new Map();
  for (const c of db.prepare("SELECT * FROM channels").all()) {
    map.set(c.name, { ...c, registered: true, members: new Set(), message_count: 0, last_message_at: null });
  }
  for (const r of db.prepare("SELECT channel, agent FROM channel_members").all()) map.get(r.channel)?.members.add(r.agent);
  const rows = db.prepare("SELECT channel, from_agent, to_agent, COUNT(*) AS c, MIN(created_at) AS first, MAX(created_at) AS last FROM messages WHERE channel IS NOT NULL AND channel != '' GROUP BY channel, from_agent, to_agent").all();
  for (const r of rows) {
    let c = map.get(r.channel);
    if (!c) { c = { name: r.channel, description: null, type: "public", created_by: null, created_at: r.first, registered: false, members: new Set(), message_count: 0, last_message_at: null }; map.set(r.channel, c); }
    c.message_count += r.c;
    if (r.last && (!c.last_message_at || r.last > c.last_message_at)) c.last_message_at = r.last;
    if (!c.registered && r.first && r.first < c.created_at) c.created_at = r.first;
    if (isRealAgent(r.from_agent)) c.members.add(r.from_agent);
    if (isRealAgent(r.to_agent)) c.members.add(r.to_agent);
  }
  return [...map.values()].map(c => ({ ...c, members: [...c.members] })).sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

// SSE: push "refresh" to all connected dashboards when the DB file changes
const sseClients = new Set();
let debounceTimer = null;

function broadcastRefresh() {
  if (debounceTimer) return;
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    for (const client of sseClients) {
      try { client.write("data: refresh\n\n"); } catch { sseClients.delete(client); }
    }
  }, 50);
}

// fs.watch uses native OS events (kqueue on macOS, inotify on Linux) — no polling
function safeWatch(p, fn) {
  try { watch(p, fn).on("error", (e) => console.error("[dashboard] watch error: " + e.message)); }
  catch (e) { console.error("[dashboard] watch failed: " + e.message); }
}
if (existsSync(DB_PATH)) safeWatch(DB_PATH, broadcastRefresh);
const walPath = DB_PATH + "-wal";
if (existsSync(walPath)) safeWatch(walPath, broadcastRefresh);
safeWatch(dirname(resolve(DB_PATH)), (_, filename) => {
  if (filename && (String(filename).endsWith(".db-wal") || String(filename).endsWith(".db"))) broadcastRefresh();
});

async function handleSend(req, res) {
  if (req.method !== "POST") return json(res, { error: "Method not allowed" }, 405, { Allow: "POST" });
  if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) throw new HttpError(415, "Content-Type must be application/json");
  const payload = await readBody(req);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) bad("JSON body must be an object");

  const from = nameField(payload, "from", { required: true });
  const subject = strField(payload, "subject", 1000, { required: true });
  const body = strField(payload, "body", 500000, { required: true, trim: false });
  const to = nameField(payload, "to");
  const channel = nameField(payload, "channel");
  if (!to && !channel) bad("Provide either 'to' or 'channel'");
  const priority = payload.priority ?? "normal";
  if (!["urgent", "normal", "info"].includes(priority)) bad("'priority' must be urgent, normal or info");
  const args = { from, subject, body, priority };
  if (to) args.to = to;
  if (channel) args.channel = channel;
  if (payload.reply_to != null) {
    if (!Number.isInteger(payload.reply_to) || payload.reply_to < 1) bad("'reply_to' must be a message id");
    args.reply_to = payload.reply_to;
  }
  // HTTP senders start a new chain at hop 0 unless they pass the hop they were woken with.
  const hop = payload.hop ?? 0;
  if (!Number.isInteger(hop) || hop < 0 || hop > MAX_HOPS + 10) bad("'hop' must be a non-negative integer");

  // Sends go through the MCP server so wake rules live in one place.
  let c;
  try { c = await connect({ env: { BRIDGE_WAKE_HOP: String(hop) }, onLog: (l) => console.error("[dashboard] " + l) }); }
  catch (e) { throw new HttpError(503, "Bridge server unavailable: " + e.message); }
  let out;
  try { out = await c.call("send_message", args); }
  catch (e) { throw new HttpError(502, "Bridge rejected the message: " + e.message.slice(0, 300)); }
  finally { c.close(); }
  const hit = /^Message #(\d+) sent/.exec(out);
  if (!hit) bad(out.replace(/^Error:\s*/, ""));
  broadcastRefresh();
  json(res, { id: Number(hit[1]), status: "sent" });
}

function handleMessages(url, res) {
  const limit = intParam(url, "limit", { def: 50, min: 1, max: MAX_LIMIT, clamp: true });
  const beforeId = intParam(url, "before_id");
  const afterId = intParam(url, "after_id", { min: 0 });
  const channel = strParam(url, "channel");
  const agent = strParam(url, "agent");
  const unread = url.searchParams.get("unread");
  if (unread !== null && !["", "0", "1", "true", "false"].includes(unread)) bad("'unread' must be 0 or 1");
  const reads = hasReads();

  const where = [], args = [];
  if (channel) { where.push("m.channel = ?"); args.push(channel); }
  if (agent) { where.push("(m.to_agent = ? OR m.from_agent = ?)"); args.push(agent, agent); }
  if (unread === "1" || unread === "true") where.push(unreadExpr(reads));
  const clause = (w) => w.length ? " WHERE " + w.join(" AND ") : "";
  const total = db.prepare("SELECT COUNT(*) AS n FROM messages m" + clause(where)).get(...args).n;

  if (beforeId !== null) {
    const cur = db.prepare("SELECT COALESCE(created_at,'') AS t FROM messages WHERE id = ?").get(beforeId);
    if (cur) { where.push("(COALESCE(m.created_at,''), m.id) < (?, ?)"); args.push(cur.t, beforeId); }
    else { where.push("m.id < ?"); args.push(beforeId); }
  }
  if (afterId !== null) { where.push("m.id > ?"); args.push(afterId); }

  const rows = db.prepare(selectMessages(reads) + clause(where) + ORDER + " LIMIT ?").all(...args, limit + 1);
  const more = rows.length > limit;
  json(res, rows.slice(0, limit).map(shape), 200, { "X-Has-More": more ? "1" : "0", "X-Total-Count": String(total) });
}

function handleMessage(idStr, res) {
  if (!/^\d{1,15}$/.test(idStr)) bad("Message id must be an integer");
  const id = Number(idStr);
  const reads = hasReads();
  const row = db.prepare(selectMessages(reads) + " WHERE m.id = ?").get(id);
  if (!row) throw new HttpError(404, "Message #" + id + " not found");
  const msg = shape(row);
  msg.replies = db.prepare("SELECT id, from_agent, subject, created_at FROM messages WHERE reply_to = ? ORDER BY id").all(id);
  json(res, msg);
}

async function route(req, res) {
  let url;
  try { url = new URL(req.url, "http://localhost:" + PORT); } catch { bad("Invalid URL"); }
  const p = url.pathname;
  checkAccess(req, p.startsWith("/api/"));
  if (p === "/api/send") return handleSend(req, res);
  if (req.method !== "GET" && req.method !== "HEAD") return json(res, { error: "Method not allowed" }, 405, { Allow: "GET, HEAD" });

  if (p === "/" || p === "/index.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache", "X-Frame-Options": "DENY",
      "Content-Security-Policy": "frame-ancestors 'none'", "X-Content-Type-Options": "nosniff", "X-Agent-Bridge": process.env.BRIDGE_DASHBOARD_ID || VERSION });
    return res.end(dashboardHtml);
  }
  if (p === "/favicon.ico") { res.writeHead(204); return res.end(); }

  if (p === "/api/events") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Connection": "keep-alive", "Cross-Origin-Resource-Policy": "same-origin" });
    res.write("data: connected\n\n");
    sseClients.add(res);
    res.on("error", () => sseClients.delete(res));
    res.on("close", () => sseClients.delete(res));
    return;
  }
  if (p === "/api/agents") return json(res, listAgents());
  if (p === "/api/messages") return handleMessages(url, res);
  if (p.startsWith("/api/messages/")) return handleMessage(p.slice("/api/messages/".length), res);
  if (p === "/api/channels") return json(res, listChannels());
  if (p === "/api/projects") return json(res, db.prepare("SELECT * FROM projects ORDER BY updated_at DESC").all());
  if (p === "/api/stats") {
    return json(res, {
      totalMessages: db.prepare("SELECT COUNT(*) as n FROM messages").get().n,
      unreadMessages: db.prepare("SELECT COUNT(*) as n FROM messages m WHERE " + unreadExpr(hasReads())).get().n,
      activeAgents: listAgents().length,
      totalChannels: listChannels().length,
    });
  }
  json(res, { error: "Not found" }, 404);
}

const httpServer = createServer((req, res) => {
  route(req, res).catch((e) => {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error("[dashboard] " + req.method + " " + req.url + ": " + (e && e.stack || e));
    try {
      if (res.headersSent) res.end();
      else json(res, { error: status === 500 ? "Internal server error" : e.message }, status);
    } catch { res.destroy(); }
  });
});

// A bad request or stray async error must never take the dashboard down.
process.on("uncaughtException", (e) => console.error("[dashboard] uncaught: " + (e && e.stack || e)));
process.on("unhandledRejection", (e) => console.error("[dashboard] unhandled rejection: " + (e && e.stack || e)));

httpServer.on("error", (e) => {
  console.error("[dashboard] server error: " + e.message);
  if (!httpServer.listening) process.exit(1);
});

httpServer.listen(PORT, "127.0.0.1", () => {
  console.log("Agent Bridge Dashboard running at http://localhost:" + PORT);
  console.log("[dashboard] db=" + DB_PATH);
  if (!process.env.BRIDGE_API_TOKEN && !process.env.BRIDGE_API_SECRET) console.log("[dashboard] API token for scripts is in " + TOKEN_FILE);
});
