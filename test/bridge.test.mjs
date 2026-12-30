import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, mkdirSync, statSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const { connect } = await import(join(ROOT, "server", "client.js"));
const { openDb } = await import(join(ROOT, "server", "common.js"));
const FAKE = join(ROOT, "test", "fake-agent.mjs");
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const dirs = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "ab-")); dirs.push(d); return d; };
async function until(fn, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(100); }
  throw new Error("timed out waiting");
}
function serve(handler) {
  return new Promise(r => {
    const s = createServer((req, res) => { let b = ""; req.on("data", d => b += d); req.on("end", () => handler(req, b ? JSON.parse(b) : null, res)); });
    s.listen(0, "127.0.0.1", () => r({ url: "http://127.0.0.1:" + s.address().port, close: () => { s.closeAllConnections(); s.close(); } }));
  });
}
async function box(config, extra = {}) {
  const dir = tmp();
  writeFileSync(join(dir, "wake-config.json"), JSON.stringify(config));
  const env = { AGENT_BRIDGE_DIR: dir, AGENT_BRIDGE_DB: join(dir, "bridge.db"), AGENT_BRIDGE_WAKE_CONFIG: join(dir, "wake-config.json"), ...extra };
  const db = openDb(env.AGENT_BRIDGE_DB);
  const c = await connect({ env });
  return { dir, env, db, c,
    calls: () => existsSync(join(dir, "calls.jsonl")) ? readFileSync(join(dir, "calls.jsonl"), "utf8").trim().split("\n").map(JSON.parse) : [],
    msgs: () => db.prepare("SELECT * FROM messages ORDER BY id").all(),
    locks: () => readdirSync(dir).filter(f => f.startsWith(".wake.lock")),
    mode: (m) => writeFileSync(join(dir, "mode"), m),
    send: (a) => c.call("send_message", { subject: "s", body: "b", ...a }),
  };
}
const claude = (x = {}) => ({ type: "claude", binary: FAKE, ...x });
const codex = (x = {}) => ({ type: "codex", binary: FAKE, ...x });

before(() => chmodSync(FAKE, 0o755));
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

test("versions agree", () => {
  const v = readFileSync(join(ROOT, "VERSION"), "utf8").trim();
  assert.equal(JSON.parse(readFileSync(join(ROOT, "server/package.json"))).version, v);
  assert.equal(JSON.parse(readFileSync(join(ROOT, "package.json"))).version, v);
});

test("MCP tools", async () => {
  const b = await box({});
  assert.equal((await b.c.list()).length, 12);
  assert.equal(b.c.info.serverInfo.version, readFileSync(join(ROOT, "VERSION"), "utf8").trim());
  assert.match(await b.c.call("register", { name: "a", session: "proj" }), /Session channel: #proj/);
  assert.ok((await b.c.call("whoami")).includes(b.env.AGENT_BRIDGE_DB));
  assert.match(await b.send({ from: "a", to: "b" }), /Message #1 sent/);
  assert.match(await b.c.call("read_messages", { agent: "b" }), /1 unread/);
  assert.equal(await b.c.call("read_messages", { agent: "b" }), "No unread messages.");
  assert.match(await b.send({ from: "a", to: "b", reply_to: 99 }), /^Error/);
  await b.c.call("create_channel", { name: "team", agent: "a" });
  await b.c.call("join_channel", { channel: "team", agent: "b" });
  await b.c.call("join_channel", { channel: "team", agent: "c" });
  await b.send({ from: "a", channel: "team" });
  assert.match(await b.c.call("read_messages", { agent: "b" }), /#team/);
  assert.match(await b.c.call("read_messages", { agent: "c" }), /#team/);
  assert.match(await b.c.call("list_channels"), /#team/);
  assert.match(await b.c.call("list_agents"), /- a/);
  assert.match(await b.c.call("message_history", { agent: "a" }), /Messages:/);
  await b.c.call("update_project", { name: "p", data: "{}", agent: "a" });
  assert.match(await b.c.call("get_project", { name: "p" }), /Project: p/);
  assert.match(await b.c.call("list_projects"), /- p/);
  await b.c.close();
});

test("hop chain stops at 2 and a hop-0 post restarts it", async () => {
  const b = await box({ a: claude(), b: codex() });
  await b.send({ from: "a", to: "b" });
  await until(() => b.msgs().length === 3 && !b.locks().length);
  await sleep(500);
  assert.deepEqual(b.msgs().map(m => m.hop), [0, 1, 2]);
  assert.deepEqual(b.calls().map(c => [c.me, c.hop]), [["b", "1"], ["a", "2"]]);
  const [cx, cl] = b.calls();
  assert.ok(cx.args.includes("--dangerously-bypass-approvals-and-sandbox"));
  assert.ok(cl.args.includes("--dangerously-skip-permissions") || process.getuid() === 0);
  const rules = (c) => c.args.find(a => a.includes("SAFETY RULES")).match(/SAFETY RULES:.*?instead of doing it\./)[0];
  assert.equal(rules(cx), rules(cl));
  b.mode("read");
  assert.match(await b.send({ from: "human", to: "b" }), /Woke: b/);
  await until(() => b.calls().length === 3 && !b.locks().length);
  await b.c.close();
});

test("a fresh message lowers a woken session's hop", async () => {
  const b = await box({});
  await b.send({ from: "human", channel: "ch", to: "a" });
  const w = await connect({ env: { ...b.env, BRIDGE_WAKE: "1", BRIDGE_WAKE_HOP: "2" } });
  assert.match(await w.call("send_message", { from: "a", channel: "ch", subject: "s", body: "b" }), /hop=2/);
  await w.call("read_messages", { agent: "a" });
  assert.match(await w.call("send_message", { from: "a", channel: "ch", subject: "s", body: "b" }), /hop=1/);
  await w.close(); await b.c.close();
});

test("safe mode, timeout floor, manual fallback config", async () => {
  const b = await box({ a: claude({ permissions: "safe", timeout: 60 }), b: codex({ sandbox: "safe" }) });
  b.mode("read");
  await b.send({ from: "h", to: "a" }); await b.send({ from: "h", to: "b" });
  await until(() => b.calls().length === 2 && !b.locks().length);
  const all = b.calls().flatMap(c => c.args);
  assert.ok(all.includes("--approve-for-me") && all.includes("--allowedTools"));
  assert.ok(!all.some(a => a.includes("dangerously")));
  const log = readdirSync(join(b.dir, "logs")).find(f => f.startsWith("wake-a-"));
  assert.match(readFileSync(join(b.dir, "logs", log), "utf8"), /timeout=2700s/);
  rmSync(join(b.dir, "wake-mcp-a.json"));
  const r = spawnSync("bash", [join(ROOT, "wake/wake-claude.sh"), FAKE, "/dev/null"], { env: { ...process.env, ...b.env, BRIDGE_AGENT_NAME: "a" }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(readFileSync(join(b.dir, "wake-mcp-a.json"))).mcpServers["agent-bridge"].env.BRIDGE_WAKE, "1");
  await b.c.close();
});

test("per-agent locks and log rotation", async () => {
  const b = await box({ a: claude(), b: codex() }, { BRIDGE_KEEP_LOGS: "2" });
  mkdirSync(join(b.dir, "logs"));
  for (const d of [1, 2, 3]) writeFileSync(join(b.dir, "logs", "wake-a-2020-01-0" + d + "T00-00-00-000Z.log"), "");
  b.mode("slow");
  await b.send({ from: "h", to: "a" });
  await b.send({ from: "h", to: "b" });
  assert.equal(b.locks().length, 2);
  await b.send({ from: "h", to: "a" });
  await until(() => !b.locks().length);
  assert.equal(b.calls().filter(c => c.me === "a").length, 1);
  assert.equal(readdirSync(join(b.dir, "logs")).filter(f => f.startsWith("wake-a-")).length, 2);
  await b.c.close();
});

test("message arriving during shutdown is not missed", async () => {
  const b = await box({ a: claude() });
  b.mode("read");
  const lock = join(b.dir, ".wake.lock.a");
  await b.send({ from: "h", to: "a", priority: "info" });
  const child = spawn("bash", [join(ROOT, "wake/wake-claude.sh"), FAKE, "/dev/null"], { env: { ...process.env, ...b.env, BRIDGE_AGENT_NAME: "a", BRIDGE_TEST_RELEASE_DELAY_MS: "1500" } });
  let out = ""; child.stdout.on("data", d => out += d);
  const done = new Promise(r => child.on("close", r));
  await until(() => out.includes("test delay"));
  assert.ok(existsSync(lock));
  assert.doesNotMatch(await b.send({ from: "h", to: "a" }), /Woke/);
  await done;
  assert.match(out, /arrived during shutdown/);
  assert.equal(b.calls().length, 2);
  assert.equal(b.msgs()[1].read, 1);
  await b.c.close();
});

test("webhook with bearer auth", async () => {
  const got = [];
  const s = await serve((req, body, res) => { got.push({ auth: req.headers.authorization, body }); res.end("ok"); });
  const b = await box({ g: { type: "webhook", webhook_url: s.url, webhook_secret: "abc" } });
  await b.send({ from: "a", to: "g", channel: "c1" });
  await b.c.close(); s.close();
  assert.equal(got[0].auth, "Bearer abc");
  assert.equal(got[0].body.hop, 1);
  assert.equal(got[0].body.channel, "c1");
});

test("ollama: failure keeps unread, success replies with hop+1 and wakes sender", async () => {
  let fail = true, sys = "";
  const s = await serve((req, body, res) => {
    if (fail) { res.statusCode = 500; return res.end("no"); }
    sys = body.messages[0].content;
    res.end(JSON.stringify({ message: { content: "it's \"quoted\" '''; DROP TABLE messages;--" } }));
  });
  const b = await box({ o: { type: "ollama", model: "m", api_url: s.url }, a: claude() });
  b.mode("read");
  await b.send({ from: "a", to: "o", subject: "it's" });
  await until(() => !b.locks().length);
  assert.equal(b.msgs()[0].read, 0);
  fail = false;
  await b.send({ from: "a", to: "o" });
  await until(() => b.calls().length >= 1 && !b.locks().length);
  const replies = b.msgs().filter(m => m.from_agent === "o");
  assert.equal(replies.length, 2);
  assert.ok(replies.every(m => m.hop === 1 && m.to_agent === "a"));
  assert.match(sys, /Agent Bridge/);
  assert.equal(b.calls()[0].hop, "2");
  await b.c.close(); s.close();
});

test("generic command wake keeps the hop without env", async () => {
  const cli = join(ROOT, "bridge");
  const b = await box({ x: { type: "command", command: cli + " read --agent x && env -u BRIDGE_WAKE -u BRIDGE_WAKE_HOP " + cli + " send --from x --to h --subject r --body r" } });
  await b.send({ from: "h", to: "x" });
  await until(() => b.msgs().length === 2 && !b.locks().length);
  assert.equal(b.msgs()[1].hop, 1);
  await b.c.close();
});

function http(port, path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((res, rej) => {
    const r = request({ host: "127.0.0.1", port, path, method, headers }, (resp) => {
      if (resp.headers["content-type"] === "text/event-stream") { resp.destroy(); return res({ status: resp.statusCode, headers: resp.headers }); }
      let d = ""; resp.on("data", c => d += c); resp.on("end", () => res({ status: resp.statusCode, headers: resp.headers, body: d }));
    });
    r.on("error", rej); r.end(body);
  });
}

test("dashboard", async () => {
  const b = await box({});
  const port = 20000 + Math.floor(Math.random() * 20000);
  const p = spawn(process.execPath, [join(ROOT, "server/dashboard.js")], { env: { ...process.env, ...b.env, BRIDGE_DASHBOARD_PORT: String(port), BRIDGE_API_TOKEN: "tok" }, stdio: "ignore" });
  try {
    await until(() => http(port, "/").catch(() => null));
    const same = { Origin: "http://127.0.0.1:" + port, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" };
    const post = (body, headers = same) => http(port, "/api/send", { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
    const msg = { from: "human", to: "a", subject: "s", body: "b" };
    const sent = await post(msg);
    assert.equal(sent.status, 200, sent.body);
    for (const e of ["/", "/api/agents", "/api/messages", "/api/messages/1", "/api/channels", "/api/projects", "/api/stats", "/api/events"]) {
      const r = await http(port, e, { headers: { "Sec-Fetch-Site": "same-origin" } });
      assert.equal(r.status, 200, e);
      assert.equal(r.headers["access-control-allow-origin"], undefined);
      if (e === "/") continue;
      assert.equal((await http(port, e, { headers: { Origin: "https://evil.example" } })).status, 403, e);
      assert.equal((await http(port, e, { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403, e);
      assert.equal((await http(port, e)).status, 401, e);
      assert.equal((await http(port, e, { headers: { Authorization: "Bearer tok" } })).status, 200, e);
    }
    assert.equal((await http(port, "/", { headers: { Host: "evil.example:" + port } })).status, 403);
    assert.equal((await post(msg, { ...same, Origin: "https://evil.example" })).status, 403);
    assert.equal((await post(msg, { ...same, "Content-Type": "text/plain" })).status, 415);
    for (const bad of ["{", "[]", {}, { ...msg, reply_to: 999 }, { ...msg, priority: "x" }]) assert.equal((await post(bad)).status, 400);
    for (const q of ["/api/messages?limit=abc", "/api/messages/abc"]) assert.equal((await http(port, q, { headers: same })).status, 400);
    assert.equal((await post({ ...msg, hop: 1 }, { Authorization: "Bearer tok", "Content-Type": "application/json" })).status, 200);
    assert.equal(b.msgs()[1].hop, 1);
  } finally { p.kill(); await b.c.close(); }
});

test("setup: detection, skills, idempotency, safe mode", async () => {
  const home = tmp(), bin = join(home, "bin"), data = join(home, "data");
  mkdirSync(bin); mkdirSync(data); mkdirSync(join(home, ".cursor")); mkdirSync(join(home, ".codex"));
  writeFileSync(join(home, ".codex", "AGENTS.md"), "my own rules\n");
  for (const n of ["claude", "codex"]) { writeFileSync(join(bin, n), '#!/bin/sh\nexec "' + process.execPath + '" "' + FAKE + '" "$@"\n'); chmodSync(join(bin, n), 0o755); }
  const s = await serve((req, body, res) => res.end(JSON.stringify({ models: [{ name: "fake:1b" }] })));
  const base = { HOME: home, PATH: bin + ":" + dirname(process.execPath) + ":/usr/bin:/bin", AGENT_BRIDGE_DIR: data, OLLAMA_HOST: s.url };
  const setup = (args = [], extra = {}) => new Promise((res) => {
    const c = spawn(process.execPath, [join(ROOT, "server/setup.js"), "--no-dashboard", ...args], { env: { ...base, ...extra }, stdio: ["ignore", "pipe", "pipe"] });
    let out = ""; c.stdout.on("data", d => out += d); c.stderr.on("data", d => out += d);
    c.on("close", code => res({ code, out }));
  });
  try {
    const r = await setup(["--webhook", "other=https://example.com/h"], { GROK_WEBHOOK_URL: "https://example.com/g", GROK_WEBHOOK_SECRET: "s3cr3t-value" });
    assert.equal(r.code, 0, r.out);
    assert.ok(!r.out.includes("s3cr3t-value"));
    assert.match(r.out, /FULL permissions/);
    const f = join(data, "wake-config.json");
    assert.equal(statSync(f).mode & 0o777, 0o600);
    let cfg = JSON.parse(readFileSync(f));
    assert.deepEqual(Object.keys(cfg).sort(), ["claude", "codex", "grok", "ollama", "other"]);
    assert.equal(cfg.claude.timeout, 2700); assert.equal(cfg.codex.timeout, 2700);
    assert.equal(cfg.codex.sandbox, "full"); assert.equal(cfg.grok.webhook_secret, "s3cr3t-value");
    for (const p of [".claude/skills/agent-bridge/SKILL.md", ".agents/skills/agent-bridge/SKILL.md", ".cursor/mcp.json", "data/local/grok-setup.md"]) assert.ok(existsSync(join(home, p)), p);
    const agents = readFileSync(join(home, ".codex/AGENTS.md"), "utf8");
    assert.ok(agents.startsWith("my own rules"));
    const before = readFileSync(f, "utf8");
    assert.equal((await setup()).code, 0);
    assert.equal(readFileSync(f, "utf8"), before);
    assert.equal(readFileSync(join(home, ".codex/AGENTS.md"), "utf8"), agents);
    assert.equal((await setup([], { BRIDGE_SAFE_MODE: "1" })).code, 0);
    cfg = JSON.parse(readFileSync(f));
    assert.equal(cfg.claude.permissions, "safe"); assert.equal(cfg.codex.sandbox, "safe");
    assert.equal(cfg.grok.webhook_secret, "s3cr3t-value");
    assert.ok(readdirSync(data).some(n => n.startsWith("wake-config.json.bak-")));
  } finally { s.close(); }
});
