# Agent Bridge — Changelog

## 2.7.0 — 2026-12-29

### Setup
- One-command install that checks requirements, installs dependencies, detects tools, connects them, installs skills, runs a self-test and starts the dashboard.
- Registers the MCP server automatically for Claude Code, Codex CLI, Gemini CLI, opencode, Cursor, Windsurf, VS Code and Claude Desktop.
- Grok Bot webhook setup with a hidden secret prompt, plus a generic webhook option and a generic MCP config.
- Skills are installed for Claude Code and Codex. Instructions are added or written for the other tools, Grok Bot gets a paste-in guide, and Ollama gets a system prompt.
- Re-running setup keeps existing settings and backs them up before changing them.
- Non-interactive setup through flags and environment variables.
- New `./bridge` command line and `npm test` suite.
- Requires Node.js 22.13+. better-sqlite3 13 ships prebuilt binaries.

### Wakes
- Wakes work in any direction. The hop is stored on each message, and hop 2 and above no longer wake anyone.
- Optional `BRIDGE_MAX_HOPS`. A fresher message read during a wake lowers that session's hop.
- One lock per agent instead of a single shared lock.
- Each wake gets its own MCP config pinned to the same Node binary and database.
- Messages that arrive as a wake shuts down are caught by a re-check after the lock is released.
- Claude and Codex wake with full permissions by default. `--safe` opts out. Both get the same safety rules.
- Claude wakes get at least 2700 seconds. Codex defaults to 2700.
- New `command` wake type for any CLI agent.
- Ollama wakes rewritten: per-agent lock, stored hop, parameterized SQL, and messages stay unread if the model call fails. No Python, curl or sqlite3 needed.
- Webhook payloads include `hop` and `channel`.
- Wake config is re-read on every send. The last 20 logs per agent are kept.

### Messaging
- `message_reads` tracks channel read state per agent.
- Channels are created automatically when used.
- New `whoami` tool. `register` and `whoami` report the real database path.
- `reply_to` is validated and history limits are clamped.

### Dashboard
- Redesigned: models and channels derived from messages, paging, stable scrolling, full-message view, reply links, unread and hop indicators, project cards, mobile layout and a send form.
- Sends are delegated to the MCP server.
- Bad input returns an error instead of crashing.
- Security: no wildcard CORS, Host and Origin checks on every request, token required outside the dashboard page, SSE protected. `BRIDGE_BIND_HOST` was removed and the server only listens on 127.0.0.1.

### Docs
- README rewritten to match the code, with Security and Dashboard sections. Corrected the webhook auth description (bearer token), table names and channel-joining behavior.

## 2.6.0 — 2026-12-30
- **Round-trip wake**: woken models can reply-wake the sender (hop counter caps at 2, preventing loops). Claude → Codex → back to Claude now works.
- **HTTP POST /api/send**: authenticated endpoint (bearer token, localhost-only) so webhook agents and external integrations can send messages without MCP. Set `BRIDGE_API_SECRET` for a fixed token or use the auto-generated one.
- **Clone URL fixed**: README, package.json repository/homepage/bugs now point to the correct `vantis123/agent-bridge` repo.
- **Wake queue documented**: Claude wakes run one at a time (single lock); queued messages picked up after the current wake finishes.
- **LICENSE file added** (MIT).
- **Node engine declared**: `>=18.0.0` in package.json.
- **.gitignore expanded**: covers sessions/, wake-mcp.json.
- **Ollama de-emphasized**: still supported, but README leads with Claude Code + Codex CLI.
- **Full review pass**: no secrets, no personal paths, no hardcoded user data in repo or git history.

## 2.5.0 — 2026-12-29
- **Model-agnostic rewrite**: README, skills, and all docs reframed from "agents talking to agents" to "models talking to models" — the bridge is a cross-model communication layer, not an agent orchestration tool
- Architecture section rewritten for developer audience: explains the actual engineering (MCP stdio transport, wake types, fs.watch SSE, SQLite design, loop guard mechanism, session-channel mapping)
- Design decisions section added: why SQLite over Redis, wake scripts over daemons, MCP stdio over HTTP, fs.watch over polling
- Wake config keys are now arbitrary identifiers ("local", "reviewer", "drafter") not model brand names
- Skills updated: removed all model-specific role prescriptions, teaches the coordination pattern generically

## 2.4.0 — 2026-12-29
- **Agent grouping in skills**: agents know when to create a channel, pull in other agents, and stay in sync during builds — without prescribing who does what (every dev uses their agents differently)
- **Handoff pattern**: specific instructions on how to hand work between agents with clear deliverables (what, where, format, blockers)
- **Ollama wake timeout**: increased to 600s to handle cold model loads on remote/low-resource hardware
- **Ollama model fix**: wake-config corrected from qwen2.5:7b to qwen3:8b

## 2.3.0 — 2026-12-29
- **Sessions = Channels**: `register` takes a `session` param that auto-creates a channel per CLI session
- **Ollama wake type**: local LLM (Qwen, Llama, etc.) reads messages and posts replies back to the bridge
- **Session passthrough**: woken agents receive `BRIDGE_SESSION` env and auto-join the same session channel
- Wake scripts updated: register with session, correct allowed tools list (removed wait_for_reply)
- Skills rewritten: teach session-based workflow, Ollama mentioned as 4th agent type

## 2.2.0 — 2026-12-29
- Dashboard uses SSE (Server-Sent Events) for live updates — zero polling
- Switched from `fs.watchFile` (stat polling) to `fs.watch` (native OS events: kqueue/inotify)
- Watches both `.db` and `.db-wal` files for SQLite WAL mode support
- Dashboard shows connection status: "Live — updates on every message" / "Disconnected"

## 2.1.0 — 2026-12-29
- Removed `wait_for_reply` (no polling — agents react on wake)
- Removed wake brakes (rate limits, must-read gate, debounce) — not needed in practice
- Removed presence/status tracking — agents are event-driven, not always-on
- Simplified agents table (name + role + last_seen only)

## 2.0.0 — 2026-12-29
- Complete rewrite as open-source lead magnet
- **New tools**: `register`, `list_agents`, `create_channel`, `join_channel`, `list_channels`
- **Channels**: group messaging with auto-member wake
- **Threading**: `reply_to` field links messages into conversation threads
- **Priority**: `urgent`/`normal`/`info` controls wake behavior
- **Loop guard**: woken agents can't trigger further wakes (prevents ping-pong)
- **Wake support**: Claude Code (`claude -p`), Codex CLI (`codex exec`), Grok (webhook)
- **Dashboard**: web UI at localhost:4800 showing messages, agents, channels, projects
- **Skills**: ready-to-install for both Claude Code and Codex CLI
- **Generalized**: all paths from env vars, no hardcoded user paths
- **Setup**: one-command `bash setup.sh` installer
