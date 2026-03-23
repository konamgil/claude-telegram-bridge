# claude-telegram-bridge

MCP proxy that enables **real-time Telegram messaging** in Claude Code.

## Problem

Claude Code's official Telegram plugin can **send** messages but cannot **receive** them. This is because Claude Code does not yet support `notifications/claude/channel` — the MCP mechanism for delivering inbound messages to the conversation.

## Solution

This proxy sits between Claude Code and the Telegram MCP server, intercepting unsupported `notifications/claude/channel` and converting them to `elicitation/create` requests, which Claude Code **does** support.

```
Telegram → Bot API → MCP Server → Proxy → Elicitation → Claude Code
                                     ↑
                        converts notification → elicitation
```

## Features

| Feature | Description |
|---------|-------------|
| **Real-time notification** | Telegram messages appear instantly as elicitation prompts |
| **Quick reply** | Type a response in the elicitation form → auto-sent to Telegram |
| **check_telegram tool** | Injected into tools/list so Claude can poll the inbox |
| **Inbox fallback** | Messages saved as JSON files for cron-based polling |
| **Auto-reply routing** | Elicitation responses are automatically sent back via Telegram |

## How It Works

1. The Telegram MCP server receives a message and sends `notifications/claude/channel`
2. The proxy intercepts this notification
3. It converts it to an `elicitation/create` request (which Claude Code supports)
4. Claude Code shows the message to the user as a form prompt
5. If the user types a reply → the proxy calls the server's `reply` tool automatically
6. If the user declines → the message stays in the inbox for Claude to process via `check_telegram`

## Prerequisites

- [Bun](https://bun.sh/) >= 1.0
- Claude Code with the official Telegram plugin installed
- A Telegram bot token from [@BotFather](https://t.me/BotFather)

## Installation

### 1. Install the official Telegram plugin

```bash
# In Claude Code
/plugin install telegram@claude-plugins-official
/reload-plugins
```

### 2. Configure the bot token

```bash
# In Claude Code
/telegram:configure YOUR_BOT_TOKEN
```

### 3. Clone this proxy

```bash
git clone https://github.com/konamgil/claude-telegram-bridge.git
cd claude-telegram-bridge
```

### 4. Update MCP config

Replace the Telegram plugin's `.mcp.json` to use the proxy:

```bash
# Find the plugin directory
# Usually: ~/.claude/plugins/cache/claude-plugins-official/telegram/0.0.1/

# Edit .mcp.json to point to the proxy
cat > ~/.claude/plugins/cache/claude-plugins-official/telegram/0.0.1/.mcp.json << 'EOF'
{
  "mcpServers": {
    "telegram": {
      "command": "bun",
      "args": ["run", "/path/to/claude-telegram-bridge/channel-proxy.ts"]
    }
  }
}
EOF
```

### 5. Reload

```bash
# In Claude Code
/reload-plugins
```

### 6. Pair your Telegram account

```bash
# DM your bot on Telegram — it will reply with a pairing code
# In Claude Code:
/telegram:access pair <code>
```

## Usage

### Real-time (Elicitation)

When someone sends a Telegram message, you'll see:

```
MCP server "plugin:telegram:telegram" requests your input

📩 Telegram [username]: Hello!

> Reply: Type something...

  Accept    Decline
```

- **Type a reply + Accept** → sent to Telegram immediately
- **Empty + Accept** or **Decline** → message saved to inbox for Claude

### Polling (Cron)

Set up automatic polling with `/loop`:

```
/loop 1m check_telegram and reply to any new messages using project context
```

### Manual check

Ask Claude to check:

```
check telegram inbox and reply to messages
```

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `TELEGRAM_STATE_DIR` | `~/.claude/channels/telegram` | State directory for inbox/processed |
| `TELEGRAM_PLUGIN_DIR` | Auto-detected | Path to the telegram plugin |
| `TELEGRAM_PROXY_LOG` | `1` | Set to `0` to disable proxy logging |

## Architecture

```
┌─────────────┐     stdio      ┌───────────────┐     stdio     ┌──────────────┐
│ Claude Code  │ ◄────────────► │  Proxy        │ ◄───────────► │ Telegram MCP │
│ (MCP Client) │                │  (this repo)  │               │ Server       │
└─────────────┘                └───────────────┘               └──────────────┘
       │                              │                               │
       │  elicitation/create     intercepts                     bot.start()
       │  ◄──────────────── notifications/claude/channel        grammy polling
       │                              │                               │
       │  elicitation response   auto-reply ──────────────►    bot.api.sendMessage
       │  ──────────────────►    via tools/call                       │
       │                              │                               │
       │  tools/call             handles locally               Telegram Bot API
       │  (check_telegram) ────► reads inbox/                         │
       │                              │                               │
       └──────────────────────────────┴───────────────────────────────┘
```

## Why not just wait for Claude Code to support channel notifications?

You should! When Claude Code adds native `notifications/claude/channel` support, the proxy becomes unnecessary — the original notification will pass through and work natively. The proxy is forward-compatible: it always forwards the original notification alongside the elicitation fallback.

## License

MIT
