/**
 * claude-proxy.mjs
 *
 * Local Mac proxy that accepts Anthropic API-format requests and routes
 * them through the local `claude` CLI binary (which uses your Max OAuth subscription).
 *
 * Usage:
 *   node claude-proxy.mjs          # default port 4823
 *   PORT=4823 node claude-proxy.mjs
 *
 * Then expose via ngrok:
 *   ngrok http 4823
 *
 * Set on Railway:
 *   CLAUDE_PROXY_URL=https://xxxx.ngrok-free.app
 */

import { createServer } from 'http'
import { spawn }        from 'child_process'
import { existsSync }   from 'fs'
import { join }         from 'path'

const PORT        = parseInt(process.env.CLAUDE_PROXY_PORT ?? process.env.PORT ?? '4823', 10)
const PROXY_TOKEN = process.env.PROXY_TOKEN ?? ''   // optional bearer token for security

// Resolve claude binary — try local node_modules first (Railway), then global
const CLAUDE_BIN = (() => {
  const candidates = [
    join(process.cwd(), 'node_modules', '.bin', 'claude'),
    join(process.cwd(), '..', 'node_modules', '.bin', 'claude'),
    '/app/node_modules/.bin/claude',
    'claude',
  ]
  return candidates.find((p) => existsSync(p)) ?? 'claude'
})()

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Convert an Anthropic messages array into a single conversation text.
 * Tool calls / tool results are summarised to keep the prompt clean.
 */
function messagesToText(messages) {
  return messages.map((m) => {
    const role = m.role === 'assistant' ? 'Assistant' : 'Human'
    let text = ''
    if (typeof m.content === 'string') {
      text = m.content
    } else if (Array.isArray(m.content)) {
      text = m.content
        .map((block) => {
          if (block.type === 'text') return block.text
          if (block.type === 'tool_use') return `[Tool call: ${block.name}(${JSON.stringify(block.input ?? {}).substring(0, 120)})]`
          if (block.type === 'tool_result') return `[Tool result: ${JSON.stringify(block.content ?? '').substring(0, 200)}]`
          return ''
        })
        .filter(Boolean)
        .join('\n')
    }
    return `${role}: ${text}`
  }).join('\n\n')
}

/**
 * Run `claude --print` with the given prompt and return the response text.
 */
function runClaude(model, systemPrompt, conversationText) {
  return new Promise((resolve, reject) => {
    const args = [
      '--print',
      '--model', model,
      '--output-format', 'json',
      '--no-session-persistence',
    ]

    if (systemPrompt) {
      args.push('--system-prompt', systemPrompt)
    }

    // Pass conversation as stdin
    args.push('-p', conversationText)

    // Strip ANTHROPIC_API_KEY + secrets so CLI uses CLAUDE_CODE_OAUTH_TOKEN (not API billing)
    const { ANTHROPIC_API_KEY: _k1, ANTHROPIC_AUTH_TOKEN: _k2, ANTHROPIC_TOKEN: _k3,
            DATABASE_URL: _k4, PROXY_TOKEN: _k5, ...envSafe } = process.env

    const child = spawn(CLAUDE_BIN, args, {
      env: {
        ...envSafe,
        CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN,
        CLAUDE_CODE_DISABLE_TELEMETRY: '1',
        PATH: process.env.PATH,
      },
      timeout: 120_000,
    })

    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => { stdout += d.toString() })
    child.stderr.on('data', (d) => { stderr += d.toString() })

    child.on('close', (code) => {
      if (code !== 0) {
        console.error('[proxy] claude exited with code', code, stderr.substring(0, 300))
        return reject(new Error(`claude exited ${code}: ${stderr.substring(0, 200)}`))
      }
      try {
        // --output-format json returns { result, cost_usd, ... }
        const parsed = JSON.parse(stdout.trim())
        resolve(parsed.result ?? stdout.trim())
      } catch {
        // fallback: plain text output
        resolve(stdout.trim())
      }
    })

    child.on('error', reject)
  })
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

const server = createServer(async (req, res) => {
  // CORS / preflight
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Headers', 'content-type,authorization,anthropic-version,anthropic-beta,x-api-key')
  if (req.method === 'OPTIONS') { res.writeHead(200); res.end(); return }

  // Health check
  if (req.url === '/health' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, proxy: 'claude-proxy', version: '1.0' }))
    return
  }

  // Only handle POST to known endpoints
  const isAnthropicMessages = req.url === '/v1/messages' && req.method === 'POST'
  const isOpenAIChat        = req.url === '/v1/chat/completions' && req.method === 'POST'
  const isModels            = req.url === '/v1/models' && req.method === 'GET'

  if (isModels) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'claude-sonnet-4-6', object: 'model', created: 0, owned_by: 'anthropic' }] }))
    return
  }

  if (!isAnthropicMessages && !isOpenAIChat) {
    res.writeHead(404); res.end('Not found'); return
  }

  // Optional bearer token auth
  if (PROXY_TOKEN) {
    const auth = req.headers['authorization'] ?? ''
    if (auth !== `Bearer ${PROXY_TOKEN}`) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Unauthorized' }))
      return
    }
  }

  // Read body
  let body = ''
  for await (const chunk of req) body += chunk
  let payload
  try { payload = JSON.parse(body) } catch {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'Invalid JSON' }))
    return
  }

  // Normalise to Anthropic-style fields regardless of which format was sent
  let model, messages, system
  if (isOpenAIChat) {
    // OpenAI chat completions format → extract system + messages
    model    = (payload.model ?? 'claude-sonnet-4-6').replace(/^.*\//, '')  // strip provider prefix
    system   = payload.messages?.find(m => m.role === 'system')?.content ?? ''
    messages = payload.messages?.filter(m => m.role !== 'system') ?? []
  } else {
    // Anthropic messages format
    model    = payload.model ?? 'claude-sonnet-4-6'
    messages = payload.messages ?? []
    system   = payload.system ?? ''
  }

  const conversationText = messagesToText(messages)
  console.log(`[proxy] ${new Date().toISOString()} format=${isOpenAIChat ? 'openai' : 'anthropic'} model=${model} turns=${messages.length}`)

  try {
    const responseText = await runClaude(model, system, conversationText)

    if (isOpenAIChat) {
      // Return OpenAI chat completions format
      const response = {
        id:      `chatcmpl_proxy_${Date.now()}`,
        object:  'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, message: { role: 'assistant', content: responseText }, finish_reason: 'stop' }],
        usage:   { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(response))
    } else {
      // Return Anthropic messages format
      const response = {
        id:            `msg_proxy_${Date.now()}`,
        type:          'message',
        role:          'assistant',
        content:       [{ type: 'text', text: responseText }],
        model,
        stop_reason:   'end_turn',
        stop_sequence: null,
        usage:         { input_tokens: 0, output_tokens: 0 },
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(response))
    }
    console.log(`[proxy] done — ${responseText.length} chars`)
  } catch (err) {
    console.error('[proxy] error:', err.message)
    res.writeHead(502, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: err.message } }))
  }
})

server.listen(PORT, () => {
  console.log(`\n✅ claude-proxy listening on http://localhost:${PORT}`)
  console.log(`   Expose with: ngrok http ${PORT}`)
  console.log(`   Then set on Railway: CLAUDE_PROXY_URL=https://xxxx.ngrok-free.app\n`)
})
