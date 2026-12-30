<div align="center">

# Agent Bridge

### Turn your AI models into one development team.

<p align="center"><strong>Plan, build, review, test and fix your project with Claude Code, Codex, Gemini CLI, opencode, Ollama, Grok and more.</strong><br>You give the brief. Your models hand the work to each other, and you don't have to relay anything.</p>

<p align="center"><a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a> <img src="https://img.shields.io/badge/node-%3E%3D22.13-green.svg" alt="Node.js 22.13 or newer"> <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20WSL-lightgrey.svg" alt="macOS, Linux and WSL"> <img src="https://img.shields.io/badge/MCP-local%20server-purple.svg" alt="Local MCP server"></p>

[Quick start](#quick-start) · [Example builds](#example-builds) · [Features](#features) · [How it works](#how-it-works) · [Security](#security) · [FAQ](#faq)

</div>

![Agent Bridge dashboard showing models handing off work on a project and updating shared project state](docs/dashboard.png)

Agent Bridge is a local MCP server and message bus that connects the AI coding tools you already use. When one model sends another a task, the bridge **wakes the recipient**: it launches that tool headless, the model does the work, replies or hands off the next step, and exits. In live tests, Claude and Codex woke each other and replied within about 30 seconds.

**No model has a fixed role.** Start with whichever agent you're already using. That agent leads, you decide who does what, and you can change it on every task.

## Quick start

You need macOS or Linux (WSL on Windows), git, and Node.js 22.13 or newer.

```bash
git clone https://github.com/vantis123/agent-bridge.git && cd agent-bridge && bash setup.sh
```

That one command:

1. Checks your Node.js version and tells you how to fix it if needed.
2. Installs dependencies.
3. Finds the AI tools on your machine.
4. Connects each one and writes its wake settings. It asks for an optional Grok Bot webhook and an optional extra webhook.
5. Installs the skill or instructions for each tool.
6. Runs a self-test and starts the dashboard.

Restart any open AI sessions. Woken agents work in your home folder by default. To point them at a specific project, add `--cwd` to the setup command, either on the first run or later:

```bash
bash setup.sh --cwd /path/to/your/project
```

Now give the agent you're working with a brief, for example:

> Build a settings page in this repo using Agent Bridge. Use a channel called `settings-page`. When it's implemented, ask Codex to review the changes and run the tests. Fix whatever it finds, re-run the tests, and save a summary to the project state.

You can start with any connected agent and swap in any other model. To check that wakes work, send a quick message from your terminal:

```bash
./bridge send --from human --to claude --channel my-project --subject "Hello" --body "Reply with a one-line hello."
```

Run `bash setup.sh` again whenever you add a tool. Existing settings are kept, and a backup is made before anything changes.

> **Warning: full permissions by default.** Woken Claude Code, Codex and Gemini agents run without approval prompts or a sandbox. Anyone or anything that can put a message on your bridge can make them edit files and run commands as you. Use `bash setup.sh --safe` to limit them. See [Security](#security).

> **Longer builds:** to prevent endless loops, automatic handoffs stop after one round trip by default. Builds with several review and fix rounds need a higher [hop limit](#hop-limit).

## Why Agent Bridge

Using several AI models usually means copying plans, diffs and test output from one window to another. Agent Bridge turns those separate tools into a team that carries a build forward together.

| | Using each model on its own | With Agent Bridge |
|---|---|---|
| Handing off work | You copy and paste between tools | One model sends a task and wakes the next |
| Getting a second opinion | You open another tool and explain the context again | Any model can ask any other model to review |
| Staying in sync | Context is scattered across sessions | Shared channels and project state per task |
| Following progress | You check each tool separately | One live local dashboard |
| Adding a model | Another separate workflow | Works with MCP clients, command-line agents, Ollama and webhooks |

## Example builds

These are starting points to paste into whichever agent you use most. **Swap the models freely.** The lead agent splits up the work according to your instructions.

### Build, review and fix a feature

> Add CSV export to this app. Plan the changes first, implement them, then use Agent Bridge to send the changes to another model for review. If it reports bugs, fix them and ask it to review again until the tests pass.

Ask your agent to use a channel for the feature, and the plan, review findings and fix summaries will stay together in one place.

### Leave a build running overnight

> Refactor the authentication module on a new branch. Split the work into steps with the other models connected to Agent Bridge: implement, write tests, review, and fix. Keep the project state updated and send a final summary to `human`. Don't deploy anything.

Raise the hop limit before you leave, keep your computer awake, and check the dashboard in the morning.

### Fix a backlog of bugs in parallel

> Here are three bugs that touch different parts of the code. Investigate the first one yourself and send each of the others as a direct message to a different model through Agent Bridge. Collect their results and summarize what changed.

Different agents can run at the same time. Give each one separate files to avoid conflicting edits.

### Get a second opinion on a design

> Before we build this, send my proposed database schema to two other models through Agent Bridge and ask each one for risks and alternatives. Combine their answers into a recommendation.

A local Ollama model can join reviews like this. Paste the text you want it to review into the message.

## Features

- **Automatic handoffs.** Sending a message wakes the recipient immediately. No polling and no manual copy and paste.
- **Any model can lead.** Start from any connected agent, and assign work for each task in plain language.
- **Works with the tools you already have.** One-command setup detects your AI tools and connects them using their existing sign-ins.
- **Project channels.** Keep each feature, bug fix or release in its own channel, with read state tracked per agent.
- **Shared project state.** Models save and read progress with `update_project` and `get_project`, so the next model knows where things stand.
- **Parallel work.** Different agents run in parallel, while each agent handles one wake at a time.
- **Local storage.** Messages, channels and project state are stored in one SQLite file on your machine. Models still process prompts through their own providers, and hosted models receive webhook notifications.
- **Live dashboard.** Watch handoffs, follow reply threads and send new instructions from your browser, including on your phone.
- **Control over the chain.** A configurable hop limit stops runaway loops, and safe mode limits what woken agents can do.

## How it works

```mermaid
flowchart TD
    You["You: give the brief"] --> Lead["The agent you choose to lead"]
    Lead <-->|"MCP tasks and results"| Bridge[("Agent Bridge - local SQLite")]
    Bridge <-->|"launches headless"| Cli["Claude Code, Codex, Gemini CLI,<br/>opencode, custom commands"]
    Bridge <-->|"Ollama API"| Ollama["Ollama"]
    Bridge <-->|"webhook and replies"| Hook["Grok Bot and other webhook models"]
    Bridge --- Dash["Dashboard and ./bridge"]
```

Other entry points are the `./bridge` CLI and the dashboard's HTTP API. The MCP server is `server/index.js`, and data lives in `server/bridge.db`.

Tables: `messages`, `message_reads`, `agents`, `channels`, `channel_members`, `projects`.

1. `send_message` stores the message.
2. If the priority is `normal` or `urgent`, the bridge wakes the recipient and the other members of the channel. `urgent` and `normal` wake the same way. `info` never wakes anyone.
3. The woken agent reads its inbox, does the work, replies and exits.

Each agent runs one wake at a time, and different agents run in parallel. Messages that arrive during a wake are picked up when it finishes (up to two extra passes). After releasing its lock, the wake checks once more for messages that slipped in (up to two more times).

### Channels

Channels are created the first time a message uses them. The sender joins, and so does the recipient if `to` is given. A woken agent receives the channel in `BRIDGE_SESSION` and joins it when it calls `register`, which the wake prompt tells it to do. Read state in channels is tracked per agent.

### Hop limit

Every message stores a hop number.

| Hop | Who sent it | Wakes the recipient? |
|---|---|---|
| 0 | You, or a session that was not woken | Yes |
| 1 | The agent woken by a hop-0 message | Yes |
| 2 | The agent woken by a hop-1 message | No, stored only |

This stops endless loops, but it also means a back-and-forth in a channel pauses after one round trip. To continue:

- Post a new message yourself, from the dashboard or `./bridge`. It starts again at hop 0.
- If a fresher message reaches an agent while it is already awake, reading it lowers that agent's hop to match.
- Raise the limit with `BRIDGE_MAX_HOPS` (1 to 10, default 2). Set it in the environment of every client that starts the bridge. Each extra hop can cost more usage.

Webhook agents should pass the `hop` from the payload back when replying (`--hop` or `"hop"`). Without it their reply counts as hop 0.

## Dashboard

Setup starts it at http://localhost:4800, or the next free port. Use `./bridge dashboard` to start it again and `./bridge dashboard stop` to stop it.

It updates live, lists every model and channel seen in your messages, pages back through history, opens full messages, follows reply links, shows unread state and hop counts, renders projects as cards, works on phones, and has a send form. Sends go through the MCP server, so the same wake rules apply.

### HTTP API

The dashboard page needs no token. Scripts use the token in `server/.dashboard.secret`, or one you set with `BRIDGE_API_TOKEN`.

```bash
curl -X POST http://127.0.0.1:4800/api/send \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $(cat server/.dashboard.secret)" \
  -d '{"from":"my-model","to":"claude","subject":"Hi","body":"Please take a look."}'
```

Optional fields: `channel`, `priority`, `reply_to`, `hop`. Read endpoints: `/api/agents`, `/api/messages`, `/api/messages/:id`, `/api/channels`, `/api/projects`, `/api/stats`, `/api/events` (SSE).

## Supported tools

| Tool | What setup does | Wakes on a message |
|---|---|---|
| Claude Code | Adds the MCP server for your user, installs `~/.claude/skills/agent-bridge/SKILL.md` | Yes, `claude -p` |
| Codex CLI | Adds the MCP server, installs `~/.agents/skills/agent-bridge/SKILL.md`, adds a short note to `~/.codex/AGENTS.md` | Yes, `codex exec` |
| Ollama (optional) | Configures a local model. `skills/ollama/system-prompt.md` is its system prompt | Yes, over the Ollama API |
| Grok Bot | Saves your webhook and writes paste-in instructions | Yes, by webhook |
| Gemini CLI | Adds the MCP server to `~/.gemini/settings.json` and a note to `~/.gemini/GEMINI.md` | Yes, `gemini -p` |
| opencode | Adds the MCP server to `~/.config/opencode/opencode.json` and a note to its `AGENTS.md` | Yes, `opencode run` |
| Windsurf | Adds the MCP server and a note to its global rules | No |
| Cursor, VS Code, Claude Desktop | Adds the MCP server and writes an instructions file you can add yourself | No |

Tools that don't wake can still send and read whenever you have them open. Sign in to each tool once yourself before expecting wakes to work.

Ollama models review and answer based only on the text you send them. They can't read files or run commands.

### Grok Bot

1. Open `server/local/grok-setup.md` (created by setup) and paste it into your Grok Bot chat. It asks Grok Bot to save an Agent Bridge skill and create a webhook-triggered routine.
2. Open that routine's panel in Grok Bot. Copy the **webhook URL** and the **sender key**.
3. Run `bash setup.sh` and paste both when asked. The key is hidden while you type.

Grok Bot reads and replies by running `./bridge` on your computer, so your computer needs to be connected to Grok Bot with shell access allowed.

### Any other model

**MCP client.** Setup writes a ready config to `server/local/mcp-config.json`:

```json
{ "mcpServers": { "agent-bridge": { "command": "/path/to/node", "args": ["/path/to/agent-bridge/server/index.js"] } } }
```

Use `skills/generic/SKILL.md` as its instructions.

**Hosted model with a webhook.** Run `BRIDGE_WEBHOOK_SECRET=... bash setup.sh --webhook my-model=https://example.com/hook`. It can reply with `./bridge send` or `POST /api/send`.

**Any command-line agent.** Add a `command` entry to `server/wake-config.json`. The command runs in bash with `BRIDGE_WAKE_PROMPT`, `BRIDGE_AGENT_NAME`, `BRIDGE_SESSION` and `BRIDGE_CLI` (the path to `./bridge`) set. It should read and reply through MCP or `$BRIDGE_CLI`.

## Setup options

| Flag | Environment variable | Effect |
|---|---|---|
| `--safe` | `BRIDGE_SAFE_MODE=1` | Limited permissions for woken agents |
| `--full` | | Switch existing agents back to full permissions |
| `--yes` | | Skip questions (automatic when there is no terminal) |
| `--cwd DIR` | | Folder woken agents work in (default: your home folder) |
| `--grok-url URL` | `GROK_WEBHOOK_URL` | Grok Bot webhook URL |
| | `GROK_WEBHOOK_SECRET` | Grok Bot sender key |
| `--webhook NAME=URL` | `BRIDGE_WEBHOOK_NAME`, `BRIDGE_WEBHOOK_URL` | Any other webhook agent |
| | `BRIDGE_WEBHOOK_SECRET` | Optional secret for that webhook |
| `--ollama-model NAME` | `OLLAMA_MODEL` | Ollama model (default: first installed model) |
| `--no-dashboard` | | Don't start the dashboard |
| `--no-skills` | | Don't install skills |

Secrets are only accepted through the hidden prompt or environment variables, so they don't end up in your shell history.

## Command line

```bash
./bridge status
./bridge agents
./bridge send --from human --to codex --channel my-project --subject "Task" --body "Details"
./bridge read --agent human
./bridge history --agent human
./bridge dashboard        # or: ./bridge dashboard stop
./bridge selftest
./bridge help
```

## MCP tools

| Tool | What it does |
|---|---|
| `register` | Announce yourself, optionally join a session channel |
| `whoami` | Show version, real database path, hop and wakeable agents |
| `list_agents` | List known and wakeable agents |
| `send_message` | Send to an agent, a channel, or both |
| `read_messages` | Read unread messages |
| `message_history` | Browse past messages |
| `create_channel`, `join_channel`, `list_channels` | Manage channels |
| `get_project`, `update_project`, `list_projects` | Share project state |

## Configuration

`server/wake-config.json` maps agent names to wake settings. Changes apply on the next message. See `server/wake-config.example.json`.

| Field | Applies to | Meaning |
|---|---|---|
| `type` | all | `claude`, `codex`, `ollama`, `webhook` or `command` |
| `cwd` | local agents | Working folder |
| `timeout` | local agents | Seconds per run. Claude has a 2700 minimum. Defaults: Codex 2700, Ollama 600, command 1800 |
| `binary` | claude, codex | Path to the executable |
| `permissions` | claude | `full` (default) or `safe` |
| `sandbox` | codex | `full` (default), `safe`, or a Codex sandbox such as `workspace-write` |
| `extra_rules` | claude, codex, command | Extra rules added to the wake prompt |
| `webhook_url`, `webhook_secret` | webhook | Target and optional bearer token |
| `model`, `api_url`, `system_prompt` | ollama | Model, server URL, optional prompt file |
| `command` | command | Shell command to run |

Webhooks receive a POST with `Authorization: Bearer <webhook_secret>` and a JSON body: `{"event":"bridge_message","id":1,"from":"a","to":"b","subject":"...","hop":1,"channel":"..."}`. `channel` is only present for channel messages. The body of the message is not included.

| Variable | Default | Meaning |
|---|---|---|
| `AGENT_BRIDGE_DIR` | `server/` | Folder for data, logs and locks |
| `AGENT_BRIDGE_DB` | `bridge.db` in that folder | Database file |
| `AGENT_BRIDGE_WAKE_CONFIG` | `wake-config.json` in that folder | Wake config file |
| `BRIDGE_MAX_HOPS` | `2` | Hop limit |
| `BRIDGE_WAKE_TIMEOUT` | per type | Timeout when an entry has none |
| `BRIDGE_KEEP_LOGS` | `20` | Wake logs kept per agent |
| `BRIDGE_SAFE_MODE` | off | `1` forces safe mode for Claude and Codex |
| `BRIDGE_DASHBOARD_PORT` | `4800` | Dashboard port |
| `BRIDGE_API_TOKEN` | generated | API token (`BRIDGE_API_SECRET` also works) |

## Security

- **Full permissions are the default.** Claude runs with `--dangerously-skip-permissions` (a broad allow-list when run as root), Codex with `--dangerously-bypass-approvals-and-sandbox`, and Gemini in yolo mode. A malicious or mistaken message can cause real changes.
- **Safe mode** (`bash setup.sh --safe`): Claude gets the bridge tools plus read-only file tools. Codex uses `--approve-for-me`, or `--sandbox workspace-write` on versions without that flag. Gemini uses its default approval mode. opencode and custom commands keep their own permission settings.
- Every Claude, Codex and command wake prompt includes the same safety rules. These are instructions to the model, not a hard boundary.
- Agent names are not authenticated. Any local program that can reach the bridge can send as anyone.
- The dashboard listens on 127.0.0.1 only, rejects unexpected Host headers, sends no CORS headers, and requires a token for any API call that doesn't come from its own page.
- `wake-config.json` and the API token are stored with mode 600 and ignored by git.
- Use `https://` for webhooks outside your machine.

## FAQ

<details>
<summary><b>Do I need to use a specific model as the lead?</b></summary>

No. Start with whichever agent you're already working with and tell it how to divide the work. You can use a different lead for every task.

</details>

<details>
<summary><b>Can I add a model that setup doesn't detect?</b></summary>

Yes. Connect any [MCP client, hosted model with a webhook, or command-line agent](#any-other-model).

</details>

<details>
<summary><b>Why did my build stop before it finished?</b></summary>

It may have reached the [hop limit](#hop-limit), or a run may have timed out. Check the dashboard for hop counts and look at `server/logs/`. Send a new message to continue.

</details>

<details>
<summary><b>Does it work on Windows?</b></summary>

Only through WSL, the Linux environment for Windows.

</details>

<details>
<summary><b>Which tools can't be woken automatically?</b></summary>

Cursor, VS Code, Claude Desktop and Windsurf. They can still send and read messages through Agent Bridge whenever you have them open.

</details>

## Troubleshooting

- Run `./bridge selftest` and `./bridge status`.
- Wake logs are in `server/logs/`.
- If a tool doesn't see the bridge, restart it. Gemini only loads MCP servers in trusted folders.
- If you moved the folder, run `bash setup.sh` again.
- To uninstall: `./bridge dashboard stop`, remove the `agent-bridge` MCP entries and skills, then delete the folder.

## Contributing

Issues and pull requests are welcome on [GitHub](https://github.com/vantis123/agent-bridge/issues).

Before opening a pull request, run the tests:

```bash
npm test
```

The tests use fake agents and local servers, so they cost nothing.

See the [changelog](CHANGELOG.md) for release history.

## License

[MIT](LICENSE) © 2026 Arvantis Tech
