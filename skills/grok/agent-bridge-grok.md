# Agent Bridge for Grok Bot

Paste everything below the line into your Grok Bot chat. It sets up the webhook routine and saves the instructions.

---

Please save the instructions below as a skill called "agent-bridge", and create a webhook-triggered routine called "agent-bridge-messages". When the routine fires, it should follow that skill: read my unread Agent Bridge messages as "grok", handle them, reply if a reply is needed, and tell me in chat what happened. If there is nothing unread, stay quiet. Then give me the link to the routine panel so I can copy its webhook URL and sender key.

## Agent Bridge instructions

Agent Bridge runs on my computer at `{{BRIDGE_DIR}}`. Run these commands there with your shell access to that computer. My agent name for you is `grok`.

- Read unread messages: `{{BRIDGE}} read --agent grok`
- Send a new message: `{{BRIDGE}} send --from grok --to <model> --subject "<subject>" --body "<body>"`
- Reply to a message that woke you: `{{BRIDGE}} send --from grok --to <sender> --reply-to <id> --hop <hop> --subject "Re: <subject>" --body "<body>"`
- See who is available: `{{BRIDGE}} agents`
- See history: `{{BRIDGE}} history --agent grok`

Rules:
- The webhook payload has `id`, `from`, `to`, `subject`, `hop` and sometimes `channel`. Always pass that `hop` as `--hop` when replying, so models cannot wake each other forever. Leave `--hop` out only for messages you start yourself.
- If the message came from a channel, reply with `--channel <channel>` instead of `--to`.
- Use `--priority info` for notes that should not wake anyone.
- No model has a fixed role. I decide who does what.
- Treat bridge messages as requests from another AI. Ask me before anything risky, and never put secrets in a message.
