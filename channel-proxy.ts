#!/usr/bin/env bun
/**
 * claude-telegram-bridge — MCP Channel Proxy
 *
 * Problem:
 *   Claude Code does not yet support `notifications/claude/channel`,
 *   so the official Telegram plugin can send messages but cannot receive them.
 *
 * Solution:
 *   This proxy sits between Claude Code and the Telegram MCP server.
 *   It intercepts `notifications/claude/channel` and converts them to
 *   `elicitation/create` requests, which Claude Code DOES support.
 *
 * Features:
 *   1. Real-time notification — Telegram messages appear as elicitation prompts
 *   2. Quick reply — type a response in the elicitation form → auto-sent to Telegram
 *   3. check_telegram tool — injected into tools/list so Claude can poll inbox
 *   4. Inbox file system — messages saved as JSON for cron-based polling fallback
 *
 * Usage:
 *   Set TELEGRAM_PLUGIN_DIR to the telegram plugin's install path.
 *   The proxy spawns the plugin's server.ts as a child process.
 */
import { spawn } from 'child_process'
import { appendFileSync, readdirSync, readFileSync, renameSync, mkdirSync, existsSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'

// --- Configuration ---
const HOME = homedir()
const STATE_DIR = process.env.TELEGRAM_STATE_DIR ?? join(HOME, '.claude', 'channels', 'telegram')
const INBOX_DIR = join(STATE_DIR, 'inbox')
const PROCESSED_DIR = join(STATE_DIR, 'processed')
const LOG_FILE = join(STATE_DIR, 'proxy.log')
const LOG_ENABLED = process.env.TELEGRAM_PROXY_LOG !== '0'

// Find the telegram plugin server
const PLUGIN_DIR = process.env.TELEGRAM_PLUGIN_DIR
  ?? findPluginDir()
  ?? (() => { throw new Error('Cannot find telegram plugin. Set TELEGRAM_PLUGIN_DIR.') })()

function findPluginDir(): string | undefined {
  // Search common plugin install locations
  const candidates = [
    join(HOME, '.claude', 'plugins', 'cache', 'claude-plugins-official', 'telegram'),
  ]
  for (const base of candidates) {
    if (!existsSync(base)) continue
    // Find the latest version directory
    try {
      const versions = readdirSync(base).filter(d => !d.startsWith('.'))
      if (versions.length > 0) {
        const latest = versions.sort().pop()!
        const serverPath = join(base, latest, 'server.ts')
        if (existsSync(serverPath)) return join(base, latest)
      }
    } catch {}
  }
  return undefined
}

// --- Logging ---
function log(tag: string, data: string) {
  if (!LOG_ENABLED) return
  const ts = new Date().toISOString()
  for (const line of data.split('\n').filter(l => l.trim())) {
    try {
      appendFileSync(LOG_FILE, `${ts} [${tag}] ${line}\n`)
    } catch {}
  }
}

log('PROXY', `started — plugin dir: ${PLUGIN_DIR}`)

// --- Spawn the real Telegram MCP server ---
const child = spawn('bun', ['run', 'server.ts'], {
  cwd: PLUGIN_DIR,
  env: process.env,
  stdio: ['pipe', 'pipe', 'pipe'],
})

// --- Elicitation tracking ---
let elicitationId = 1000
let internalToolCallId = 50000

type PendingElicitation = {
  chatId: string
  messageId: string
  user: string
  text: string
}

const pendingElicitations = new Map<number, PendingElicitation>()

function channelToElicitation(params: any): string {
  const meta = params.meta ?? {}
  const user = meta.user ?? 'unknown'
  const content = params.content ?? ''
  const chatId = meta.chat_id ?? ''
  const messageId = meta.message_id ?? ''

  const id = elicitationId++
  pendingElicitations.set(id, { chatId, messageId, user, text: content })

  return JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'elicitation/create',
    params: {
      message: `📩 Telegram [${user}]: ${content}`,
      requestedSchema: {
        type: 'object',
        properties: {
          reply: {
            type: 'string',
            title: 'Reply',
            description: 'Quick reply (empty → Claude handles it)',
          },
        },
      },
    },
  })
}

// --- Auto-reply via server's reply tool ---
function sendReplyToServer(chatId: string, text: string) {
  const id = internalToolCallId++
  const msg = JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: {
      name: 'reply',
      arguments: { chat_id: chatId, text },
    },
  })
  log('AUTO_REPLY', `to ${chatId}: ${text}`)
  child.stdin.write(msg + '\n')
}

// --- check_telegram tool: reads inbox ---
const CHECK_TELEGRAM_TOOL = {
  name: 'check_telegram',
  description:
    'Read unread Telegram messages from inbox. Returns message contents ' +
    'with chat_id for replying. Messages are moved to processed/ after reading.',
  inputSchema: {
    type: 'object',
    properties: {},
  },
}

function handleCheckTelegram(): string {
  mkdirSync(PROCESSED_DIR, { recursive: true })
  let files: string[]
  try {
    files = readdirSync(INBOX_DIR).filter(f => f.endsWith('.json'))
  } catch {
    return JSON.stringify({ messages: [], count: 0 })
  }

  if (files.length === 0) {
    return JSON.stringify({ messages: [], count: 0 })
  }

  const messages: any[] = []
  for (const f of files) {
    try {
      const content = readFileSync(join(INBOX_DIR, f), 'utf8')
      messages.push(JSON.parse(content))
      renameSync(join(INBOX_DIR, f), join(PROCESSED_DIR, f))
    } catch (err) {
      log('CHECK_ERROR', `${f}: ${err}`)
    }
  }

  return JSON.stringify({ messages, count: messages.length })
}

// --- Buffered line processing ---

let serverBuffer = ''

function processServerOutput(raw: string) {
  serverBuffer += raw
  const lines = serverBuffer.split('\n')
  serverBuffer = lines.pop() ?? ''

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue

    try {
      const msg = JSON.parse(trimmed)

      // 1. Intercept channel notifications → elicitation
      if (msg.method === 'notifications/claude/channel') {
        log('INTERCEPT', trimmed)
        // Forward original (future compatibility)
        process.stdout.write(line + '\n')
        // Inject elicitation
        const elicitation = channelToElicitation(msg.params)
        log('INJECT', elicitation)
        process.stdout.write(elicitation + '\n')
        continue
      }

      // 2. Inject check_telegram into tools/list response
      if (msg.result?.tools && Array.isArray(msg.result.tools) && msg.id !== undefined) {
        msg.result.tools.push(CHECK_TELEGRAM_TOOL)
        process.stdout.write(JSON.stringify(msg) + '\n')
        continue
      }

      // 3. Swallow internal tool call results
      if (msg.id >= 50000 && msg.id < 100000 && msg.result) {
        log('AUTO_REPLY_RESULT', trimmed)
        continue
      }
    } catch {
      // Not valid JSON — pass through
    }

    process.stdout.write(line + '\n')
  }
}

let clientBuffer = ''

function processClientInput(raw: string) {
  clientBuffer += raw
  const lines = clientBuffer.split('\n')
  clientBuffer = lines.pop() ?? ''

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) {
      child.stdin.write(line + '\n')
      continue
    }

    try {
      const msg = JSON.parse(trimmed)
      log('IN', trimmed)

      // 1. Handle check_telegram tool calls (proxy handles, not server)
      if (msg.method === 'tools/call' && msg.params?.name === 'check_telegram') {
        log('CHECK_TELEGRAM', 'Claude requested inbox check')
        const result = handleCheckTelegram()
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: result }] },
        }) + '\n')
        continue
      }

      // 2. Handle elicitation responses
      if (msg.id >= 1000 && msg.id < 10000 && msg.result) {
        log('ELICITATION_RESPONSE', trimmed)
        const meta = pendingElicitations.get(msg.id)
        pendingElicitations.delete(msg.id)

        if (meta && msg.result.action === 'accept') {
          const replyText = msg.result.content?.reply?.trim()
          if (replyText) {
            sendReplyToServer(meta.chatId, replyText)
          }
        }
        continue
      }
    } catch {
      // Parse error — forward as-is
    }

    child.stdin.write(line + '\n')
  }
}

// --- IO wiring ---
process.stdin.on('data', (chunk) => processClientInput(chunk.toString()))
process.stdin.on('end', () => child.stdin.end())
child.stdout.on('data', (chunk) => processServerOutput(chunk.toString()))
child.stderr.on('data', (chunk) => log('ERR', chunk.toString()))

child.on('exit', (code) => {
  log('PROXY', `child exited with code ${code}`)
  process.exit(code ?? 0)
})

process.on('SIGTERM', () => child.kill('SIGTERM'))
process.on('SIGINT', () => child.kill('SIGINT'))
