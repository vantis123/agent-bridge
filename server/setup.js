// Interactive part of setup.sh.
import { parseArgs } from "util";
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, chmodSync, renameSync, statSync } from "fs";
import { homedir } from "os";
import { dirname, join, resolve } from "path";
import { openDb, SERVER_DIR, ROOT_DIR, BRIDGE_DIR, WAKE_CFG_PATH, which, findClaude, normalizeUrl } from "./common.js";
import { selftest } from "./selftest.js";
import { startDashboard, stopDashboard } from "./dashctl.js";

let o;
try {
  ({ values: o } = parseArgs({ options: {
    safe: { type: "boolean" }, full: { type: "boolean" }, yes: { type: "boolean", short: "y" },
    cwd: { type: "string" }, "grok-url": { type: "string" }, webhook: { type: "string" }, "ollama-model": { type: "string" },
    "no-dashboard": { type: "boolean" }, "no-skills": { type: "boolean" } } }));
} catch (e) { console.error("  ✗ " + e.message + "\n  Run: bash setup.sh --help"); process.exit(2); }

const env = process.env;
const truthy = (v) => /^(1|true|yes)$/i.test(v || "");
const HOME = homedir();
const NODE = process.execPath;
const ENTRY = join(SERVER_DIR, "index.js");
const CLI = join(ROOT_DIR, "bridge");
const LOCAL = join(BRIDGE_DIR, "local");
const interactive = !o.yes && process.stdin.isTTY && process.stdout.isTTY;
const safe = o.safe || truthy(env.BRIDGE_SAFE_MODE);
const forceMode = safe || o.full;
const mode = safe ? "safe" : "full";
const mac = process.platform === "darwin";

const say = (s = "") => console.log(s);
const ok = (s) => say("  ✓ " + s);
const warn = (s) => say("  ! " + s);
const step = (n, s) => say("\n[" + n + "/6] " + s);
const tilde = (p) => p.startsWith(HOME + "/") ? "~" + p.slice(HOME.length) : p;
const shq = (s) => /^[\w@%+=:,./-]+$/.test(s) ? s : "'" + s.replace(/'/g, "'\\''") + "'";
const readJson = (f) => JSON.parse(readFileSync(f, "utf8"));
const stamp = () => new Date().toISOString().replace(/[:.]/g, "-");

function ask(q, hidden = false) {
  if (!interactive) return Promise.resolve("");
  return new Promise((done) => {
    process.stdout.write("  " + q);
    const inp = process.stdin;
    let buf = "";
    inp.setRawMode(true); inp.setEncoding("utf8"); inp.resume();
    const finish = () => { inp.off("data", onData); inp.setRawMode(false); inp.pause(); process.stdout.write("\n"); done(buf.trim()); };
    const onData = (chunk) => {
      if (chunk.startsWith("\x1b")) return;
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return finish();
        if (ch === "\x03") { inp.setRawMode(false); process.stdout.write("\n  Setup cancelled.\n"); process.exit(130); }
        if (ch === "\x04") return finish();
        if (ch === "\x7f" || ch === "\b") { if (buf) { buf = buf.slice(0, -1); if (!hidden) process.stdout.write("\b \b"); } continue; }
        if (ch < " ") continue;
        buf += ch;
        if (!hidden) process.stdout.write(ch);
      }
    };
    inp.on("data", onData);
  });
}

function run(bin, args) {
  const r = spawnSync(bin, args, { encoding: "utf8", timeout: 60000, stdio: ["ignore", "pipe", "pipe"], cwd: ROOT_DIR,
    env: { ...env, PATH: dirname(NODE) + ":" + env.PATH } });
  return { ok: r.status === 0, out: ((r.stdout || "") + (r.stderr || "") + (r.error ? r.error.message : "")).trim() };
}

function validUrl(u) { try { return /^https?:$/.test(new URL(u).protocol); } catch { return false; } }
const cleanSecret = (s) => (s || "").trim().replace(/^(authorization:\s*)?bearer\s+/i, "");

async function askUrl(q, given) {
  let u = (given || "").trim();
  if (u && !validUrl(u)) { console.error("  ✗ Not a valid http(s) URL for: " + q.trim()); process.exit(2); }
  while (!u && interactive) {
    u = await ask(q);
    if (!u || validUrl(u)) break;
    warn("That doesn't look like a URL. It should start with https://");
    u = "";
  }
  return u;
}

// --- Existing config ---
let config = {};
let original = null;
if (existsSync(WAKE_CFG_PATH)) {
  original = readFileSync(WAKE_CFG_PATH, "utf8");
  try {
    config = JSON.parse(original);
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error();
  } catch {
    console.error("  ✗ " + WAKE_CFG_PATH + " is not valid JSON. Fix it or move it aside, then run setup again. Nothing was changed.");
    process.exit(1);
  }
}

const cwd = o.cwd ? resolve(o.cwd.replace(/^~(?=$|\/)/, HOME)) : HOME;
if (!existsSync(cwd) || !statSync(cwd).isDirectory()) { console.error("  ✗ Folder not found: " + cwd); process.exit(2); }

// --- Detection ---
step(3, "Looking for AI tools");
const claude = findClaude();
const codex = which("codex");
const ollamaBin = which("ollama");
const ollamaUrl = normalizeUrl(env.OLLAMA_HOST);
let ollamaModels = null;
try {
  const r = await fetch(ollamaUrl + "/api/tags", { signal: AbortSignal.timeout(2000) });
  const tags = r.ok ? await r.json() : null;
  if (Array.isArray(tags?.models)) ollamaModels = tags.models.map(m => m.name).filter(n => n && !/embed/i.test(n));
} catch {}

const appData = mac ? join(HOME, "Library", "Application Support") : (env.XDG_CONFIG_HOME || join(HOME, ".config"));
const xdg = env.XDG_CONFIG_HOME || join(HOME, ".config");
const has = (...ps) => ps.some(p => p && existsSync(p));
const app = (n) => mac ? (has("/Applications/" + n + ".app") ? "/Applications/" + n + ".app" : join(HOME, "Applications", n + ".app")) : null;

const others = [
  { id: "gemini", label: "Gemini CLI", bin: which("gemini"), found: !!which("gemini"), file: join(HOME, ".gemini", "settings.json"), key: "mcpServers", rules: join(HOME, ".gemini", "GEMINI.md") },
  { id: "opencode", label: "opencode", bin: which("opencode"), found: !!which("opencode"), file: join(xdg, "opencode", "opencode.json"), key: "mcp", rules: join(xdg, "opencode", "AGENTS.md") },
  { id: "cursor", label: "Cursor", found: !!which("cursor") || has(join(HOME, ".cursor"), app("Cursor")), file: join(HOME, ".cursor", "mcp.json"), key: "mcpServers" },
  { id: "windsurf", label: "Windsurf", found: !!which("windsurf") || has(join(HOME, ".codeium", "windsurf"), app("Windsurf")), file: join(HOME, ".codeium", "windsurf", "mcp_config.json"), key: "mcpServers", rules: join(HOME, ".codeium", "windsurf", "memories", "global_rules.md") },
  { id: "vscode", label: "VS Code", bin: which("code"), found: !!which("code") || has(join(appData, "Code", "User")), file: join(appData, "Code", "User", "mcp.json"), key: "servers" },
  { id: "claude-desktop", label: "Claude Desktop", found: has(join(appData, "Claude")), file: join(appData, "Claude", "claude_desktop_config.json"), key: "mcpServers" },
].filter(t => t.found);

claude ? ok("Claude Code: " + tilde(claude)) : say("  - Claude Code not found");
codex ? ok("Codex CLI: " + tilde(codex)) : say("  - Codex CLI not found");
if (ollamaModels) ok("Ollama is running" + (ollamaModels.length ? " (" + ollamaModels.join(", ") + ")" : " with no models pulled"));
else if (ollamaBin) ok("Ollama is installed but not running");
else say("  - Ollama not found (optional)");
for (const t of others) ok(t.label);

// --- Wake config ---
step(4, "Connecting your tools");
if (original !== null) say("  Keeping your existing wake settings.");

function upsert(name, entry) {
  const cur = config[name];
  if (!cur) { config[name] = entry; return; }
  if (cur.type !== entry.type) return;
  for (const [k, v] of Object.entries(entry)) if (cur[k] === undefined) cur[k] = v;
  if (entry.binary && cur.binary && !existsSync(cur.binary)) cur.binary = entry.binary;
  if (o.cwd && entry.cwd) cur.cwd = cwd;
  if (forceMode) for (const k of ["permissions", "sandbox", "command"]) if (entry[k]) cur[k] = entry[k];
  if (cur.type === "claude" && Number(cur.timeout) < 2700) cur.timeout = 2700;
}

if (claude) upsert("claude", { type: "claude", binary: claude, cwd, timeout: 2700, permissions: mode });
if (codex) upsert("codex", { type: "codex", binary: codex, cwd, timeout: 2700, sandbox: mode });
for (const t of others) {
  if (t.id === "gemini") upsert("gemini", { type: "command", cwd, timeout: 2700,
    command: shq(t.bin) + " --skip-trust --allowed-mcp-server-names agent-bridge --approval-mode " + (safe ? "default" : "yolo") + ' -p "$BRIDGE_WAKE_PROMPT"' });
  if (t.id === "opencode") upsert("opencode", { type: "command", cwd, timeout: 2700, command: shq(t.bin) + ' run "$BRIDGE_WAKE_PROMPT"' });
}
if (forceMode) for (const c of Object.values(config)) {
  if (c?.type === "claude") c.permissions = mode;
  if (c?.type === "codex") c.sandbox = mode;
}

let model = o["ollama-model"] || env.OLLAMA_MODEL || "";
if (ollamaModels || ollamaBin || model) {
  if (!model && !config.ollama) {
    model = ollamaModels?.[0] || "";
    if (interactive) model = (await ask(model ? "Ollama model [" + model + "]: " : "Ollama model name, e.g. qwen3:8b (Enter to skip): ")) || model;
  }
  if (model) {
    upsert("ollama", { type: "ollama", model, api_url: ollamaUrl, timeout: 600 });
    if ((o["ollama-model"] || env.OLLAMA_MODEL) && config.ollama.type === "ollama") config.ollama.model = model;
  } else if (!config.ollama) warn("Ollama skipped: no model chosen. Later run: bash setup.sh --ollama-model <name>");
}

// Grok
let grokUrl = o["grok-url"] || env.GROK_WEBHOOK_URL || "";
let grokSecret = cleanSecret(env.GROK_WEBHOOK_SECRET);
if (interactive && !grokUrl) {
  say("\n  Grok Bot (optional). To get a webhook URL and key:");
  say("    1. Paste the text in " + tilde(writeGrokGuide()) + " into Grok Bot.");
  say("    2. Open the routine panel it links to and copy the webhook URL and sender key.");
}
grokUrl = await askUrl(config.grok ? "New Grok webhook URL (Enter keeps the current one): " : "Grok webhook URL (Enter to skip): ", grokUrl);
if (grokUrl) {
  if (!grokSecret) grokSecret = cleanSecret(await ask("Grok sender key / secret (hidden while typing): ", true));
  if (!grokSecret) warn("No Grok secret given. Grok Bot webhooks need the sender key.");
  config.grok = { type: "webhook", webhook_url: grokUrl, webhook_secret: grokSecret };
} else if (grokSecret) {
  if (config.grok?.type === "webhook") config.grok.webhook_secret = grokSecret;
  else warn("GROK_WEBHOOK_SECRET ignored because no Grok webhook URL was given.");
}

// Generic webhook
let hookName = env.BRIDGE_WEBHOOK_NAME || "", hookUrl = env.BRIDGE_WEBHOOK_URL || "", hookSecret = cleanSecret(env.BRIDGE_WEBHOOK_SECRET);
if (o.webhook) {
  const i = o.webhook.indexOf("=");
  if (i < 1) { console.error("  ✗ Use --webhook NAME=URL"); process.exit(2); }
  hookName = o.webhook.slice(0, i); hookUrl = o.webhook.slice(i + 1);
}
if (interactive && !hookUrl) say("\n  Any other hosted model can be woken through a webhook (optional).");
hookUrl = await askUrl("Other webhook URL (Enter to skip): ", hookUrl);
if (hookUrl) {
  hookName = (hookName || (await ask("Name for this agent [webhook]: ")) || "webhook").trim();
  if (!/^[A-Za-z0-9._-]+$/.test(hookName)) { console.error("  ✗ Agent names may only use letters, numbers, dots, dashes and underscores."); process.exit(2); }
  if (config[hookName] && config[hookName].type !== "webhook") { console.error('  ✗ The name "' + hookName + '" is already used.'); process.exit(2); }
  if (!hookSecret) hookSecret = cleanSecret(await ask("Secret for " + hookName + " (hidden, Enter for none): ", true));
  config[hookName] = { type: "webhook", webhook_url: hookUrl, webhook_secret: hookSecret };
}

const next = JSON.stringify(config, null, 2) + "\n";
mkdirSync(dirname(WAKE_CFG_PATH), { recursive: true });
if (original !== next) {
  if (original !== null) { const b = WAKE_CFG_PATH + ".bak-" + stamp(); copyFileSync(WAKE_CFG_PATH, b); chmodSync(b, 0o600); say("  Previous settings backed up to " + tilde(b)); }
  const tmp = WAKE_CFG_PATH + ".tmp.secret";
  writeFileSync(tmp, next, { mode: 0o600 });
  renameSync(tmp, WAKE_CFG_PATH);
}
chmodSync(WAKE_CFG_PATH, 0o600);
// List configured agents so they can be picked in the dashboard right away.
{ const db = openDb(); const ins = db.prepare("INSERT OR IGNORE INTO agents (name, last_seen) VALUES (?, datetime('now'))"); for (const n of Object.keys(config)) ins.run(n); db.close(); }
ok("Wake settings saved to " + tilde(WAKE_CFG_PATH) + " (private, mode 600)");

// --- MCP registration ---
const snippet = { mcpServers: { "agent-bridge": { command: NODE, args: [ENTRY] } } };
const connected = [];
const manual = (label, why) => warn(label + ": could not register automatically (" + why.split("\n")[0].slice(0, 120) + "). Use the generic config below.");

if (claude) {
  const f = env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, ".claude.json") : join(HOME, ".claude.json");
  let cur; try { cur = readJson(f).mcpServers?.["agent-bridge"]; } catch {}
  let r = { ok: true };
  if (!(cur && cur.command === NODE && cur.args?.[0] === ENTRY)) {
    run(claude, ["mcp", "remove", "--scope", "user", "agent-bridge"]);
    r = run(claude, ["mcp", "add", "--scope", "user", "agent-bridge", "--", NODE, ENTRY]);
  }
  if (r.ok) { ok("Claude Code connected"); connected.push("claude"); } else manual("Claude Code", r.out);
}
if (codex) {
  const r = run(codex, ["mcp", "add", "agent-bridge", "--", NODE, ENTRY]);
  if (r.ok) { ok("Codex CLI connected"); connected.push("codex"); } else manual("Codex CLI", r.out);
}

function patchJson(t) {
  let file = t.file;
  if (t.id === "opencode" && !existsSync(file) && existsSync(file + "c")) file += "c";
  const raw = existsSync(file) ? readFileSync(file, "utf8") : "";
  const data = raw.trim() ? JSON.parse(raw) : {};
  let entry = { command: NODE, args: [ENTRY] };
  if (t.key === "servers") entry = { type: "stdio", ...entry };
  if (t.key === "mcp") entry = { type: "local", command: [NODE, ENTRY], enabled: true };
  if (t.id === "gemini") entry.trust = true;
  data[t.key] = data[t.key] || {};
  const merged = { ...data[t.key]["agent-bridge"], ...entry };
  if (JSON.stringify(merged) === JSON.stringify(data[t.key]["agent-bridge"])) return;
  data[t.key]["agent-bridge"] = merged;
  mkdirSync(dirname(file), { recursive: true });
  if (raw && !existsSync(file + ".agent-bridge.bak")) copyFileSync(file, file + ".agent-bridge.bak");
  writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
}
for (const t of others) {
  try { patchJson(t); t.ok = true; }
  catch (e) {
    if (t.id === "vscode" && t.bin) t.ok = run(t.bin, ["--add-mcp", JSON.stringify({ name: "agent-bridge", command: NODE, args: [ENTRY] })]).ok;
    if (!t.ok) manual(t.label, "could not edit " + tilde(t.file));
  }
  if (t.ok) { ok(t.label + " connected"); connected.push(t.id); }
}

// --- Skills ---
function writeGrokGuide() {
  mkdirSync(LOCAL, { recursive: true });
  const f = join(LOCAL, "grok-setup.md");
  writeFileSync(f, readFileSync(join(ROOT_DIR, "skills", "grok", "agent-bridge-grok.md"), "utf8").replaceAll("{{BRIDGE_DIR}}", ROOT_DIR).replaceAll("{{BRIDGE}}", shq(CLI)));
  return f;
}
function put(file, content) {
  mkdirSync(dirname(file), { recursive: true });
  if (!existsSync(file) || readFileSync(file, "utf8") !== content) writeFileSync(file, content);
}
function putBlock(file, name) {
  const B = "<!-- agent-bridge:start -->", E = "<!-- agent-bridge:end -->";
  const block = B + "\n## Agent Bridge\nThe agent-bridge MCP server connects you to other AI models. Your name there is \"" + name +
    "\". Call register, then read_messages. Reply with send_message and set reply_to. Use priority info for notes that should not wake anyone. " +
    "No model has a fixed role. Never put secrets in messages. Full guide: " + join(LOCAL, "skill-" + name + ".md") + "\n" + E;
  const cur = existsSync(file) ? readFileSync(file, "utf8") : "";
  const i = cur.indexOf(B), j = cur.indexOf(E);
  put(file, i >= 0 && j > i ? cur.slice(0, i) + block + cur.slice(j + E.length) : (cur ? cur.replace(/\s*$/, "\n\n") : "") + block + "\n");
}

step(5, "Installing skills");
mkdirSync(LOCAL, { recursive: true });
put(join(LOCAL, "mcp-config.json"), JSON.stringify(snippet, null, 2) + "\n");
const grokGuide = writeGrokGuide();
const skill = (d) => readFileSync(join(ROOT_DIR, "skills", d, "SKILL.md"), "utf8");
const pointerOnly = [];
if (o["no-skills"]) say("  Skipped (--no-skills).");
else {
  if (claude) { const f = join(env.CLAUDE_CONFIG_DIR || join(HOME, ".claude"), "skills", "agent-bridge", "SKILL.md"); put(f, skill("claude")); ok("Claude Code skill: " + tilde(f)); }
  if (codex) {
    const f = join(HOME, ".agents", "skills", "agent-bridge", "SKILL.md");
    put(f, skill("codex"));
    put(join(LOCAL, "skill-codex.md"), skill("codex"));
    const a = join(env.CODEX_HOME || join(HOME, ".codex"), "AGENTS.md");
    putBlock(a, "codex");
    ok("Codex skill: " + tilde(f) + " and a note in " + tilde(a));
  }
  for (const t of others) {
    const f = join(LOCAL, "skill-" + t.id + ".md");
    put(f, skill("generic").replaceAll("<your-agent-name>", t.id));
    if (t.rules) { putBlock(t.rules, t.id); ok(t.label + " instructions: " + tilde(t.rules)); }
    else { pointerOnly.push(t); ok(t.label + " instructions: " + tilde(f)); }
  }
  if (config.ollama) ok("Ollama system prompt is applied automatically (skills/ollama/system-prompt.md)");
  ok("Grok instructions to paste: " + tilde(grokGuide));
}

// --- Self-test ---
step(6, "Running self-test");
if (!(await selftest())) { say("\n  Setup did not finish. Fix the problem above and run: bash setup.sh"); process.exit(1); }
let dash = null;
if (!o["no-dashboard"]) {
  try { stopDashboard(); dash = await startDashboard(); ok("Dashboard is running"); }
  catch (e) { warn(e.message); }
}

// --- Summary ---
const names = Object.keys(config);
const full = names.filter(n => {
  const c = config[n];
  return (c.type === "claude" && (c.permissions || "full") === "full") || (c.type === "codex" && (c.sandbox || "full") === "full") || (c.type === "command" && /yolo/.test(c.command || ""));
});
say("\n────────────────────────────────────────");
say("  You're done. Agent Bridge is ready.");
say("────────────────────────────────────────");
if (names.length) say("  Agents that wake on a message: " + names.join(", "));
else say("  No wakeable agents yet. Install Claude Code, Codex CLI or Ollama, or add a webhook, then run: bash setup.sh");
if (connected.length) say("  Restart any open " + connected.join(", ") + " session so it picks up the bridge.");
if (full.length) {
  say("\n  ⚠ WARNING: " + full.join(", ") + " wake with FULL permissions.");
  say("    A bridge message can make them edit files and run commands as you, without asking.");
  say("    To limit them, run: bash setup.sh --safe");
} else if (safe) say("  Safe mode is on: woken agents have limited permissions.");
const work = names.map(n => config[n].cwd).find(Boolean);
if (work) say("  Woken agents work in " + work + " (change with: bash setup.sh --cwd <folder>)");

const c = shq(CLI);
say("\n  Try it:");
if (names[0]) say("    " + c + " send --from human --to " + names[0] + ' --subject "Hello" --body "Reply with a one-line hello."');
if (connected[0]) say("    Or tell " + connected[0] + ': "Check the agent bridge and tell me who is on it."');
say("    " + c + " help");
say("\n  Dashboard: " + (dash ? dash.url + "   (stop: " + c + " dashboard stop)" : c + " dashboard"));
say("\n  Grok Bot: paste " + grokGuide + " into Grok Bot" + (config.grok ? "." : ", then run setup again with its webhook URL and key."));
for (const t of pointerOnly) say("  " + t.label + ": for best results add " + join(LOCAL, "skill-" + t.id + ".md") + " to its custom instructions.");
say("\n  Any other MCP client can use this config (" + join(LOCAL, "mcp-config.json") + "):");
say("    " + JSON.stringify(snippet));
say("  Any hosted model: bash setup.sh --webhook my-model=https://example.com/hook");
say("  More help: " + join(ROOT_DIR, "README.md") + "\n");
process.exit(0);
