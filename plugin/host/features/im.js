/**
 * Feature: IM bridge.
 *
 * Two independent halves:
 *   - outbound webhooks (DingTalk / Feishu custom bot / generic JSON), signed
 *     with the connection's secret;
 *   - one inbound webhook listener at `/chiron-im/inbound?token=…`, registered
 *     on the plain web server because a third-party platform cannot hold the
 *     Harness browser cookie. The token is compared in constant time and the
 *     listener only records what it receives, so an unauthenticated caller can
 *     never drive the agent.
 *
 * The UI reads the inbox and can reply through an outbound connection, which is
 * the conversation loop available without an interactive session binding.
 */

import crypto from 'node:crypto'
import path from 'node:path'

import { homeDir, readJson, writeJson, ids } from '../store.js'
import { API_BASE, readJson as readBody, fail, json, safeSegment, clampInt } from '../http.js'
import { createQqClient } from '../im/qq.js'

const PLATFORMS = new Set(['dingtalk', 'feishu', 'generic', 'qq'])
const QQ_SECRET_OWNER = 'dsh-chiron-im'
const INBOX_LIMIT = 200
const INBOUND_PATH = '/chiron-im/inbound'

const connectionsFile = () => path.join(homeDir(), 'im', 'connections.json')
const inboxFile = () => path.join(homeDir(), 'im', 'inbox.json')

async function readConnections() {
  const document = await readJson(connectionsFile(), { version: 1, connections: [] })
  return Array.isArray(document?.connections) ? document.connections : []
}

async function writeConnections(connections) {
  await writeJson(connectionsFile(), { version: 1, connections })
}

async function readInbox() {
  const document = await readJson(inboxFile(), { version: 1, messages: [] })
  return Array.isArray(document?.messages) ? document.messages : []
}

async function writeInbox(messages) {
  await writeJson(inboxFile(), { version: 1, messages: messages.slice(-INBOX_LIMIT) })
}

function publicView(connection) {
  return {
    id: connection.id,
    platform: connection.platform,
    label: connection.label,
    url: connection.url,
    hasSecret: Boolean(connection.secret) || connection.platform === 'qq',
    appId: connection.appId ?? null,
    sessionId: connection.sessionId ?? null,
    sandbox: Boolean(connection.sandbox),
    inboundToken: connection.inboundToken,
    autoReply: Boolean(connection.autoReply),
    createdAt: connection.createdAt,
  }
}

function sign(platform, secret) {
  if (!secret) return {}
  if (platform === 'dingtalk') {
    const timestamp = Date.now().toString()
    const expected = crypto.createHmac('sha256', secret).update(`${timestamp}\n${secret}`).digest('base64')
    return { timestamp, sign: encodeURIComponent(expected) }
  }
  if (platform === 'feishu') {
    const timestamp = Math.floor(Date.now() / 1000).toString()
    const key = `${timestamp}\n${secret}`
    const expected = crypto.createHmac('sha256', key).update('').digest('base64')
    return { timestamp, sign: expected }
  }
  return {}
}

function bodyFor(platform, text, signature) {
  if (platform === 'dingtalk') return { msgtype: 'text', text: { content: text } }
  if (platform === 'feishu') return { msg_type: 'text', content: { text }, ...signature }
  return { text, ...signature }
}

async function deliver(connection, text) {
  const signature = sign(connection.platform, connection.secret)
  let target = connection.url
  if (connection.platform === 'dingtalk' && signature.sign) {
    const separator = target.includes('?') ? '&' : '?'
    target = `${target}${separator}timestamp=${signature.timestamp}&sign=${signature.sign}`
  }
  const response = await fetch(target, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(bodyFor(connection.platform, text, signature)),
    signal: AbortSignal.timeout(10_000),
  })
  const textBody = await response.text()
  return { ok: response.ok, status: response.status, body: textBody.slice(0, 400) }
}

async function send(body) {
  const id = String(body?.id ?? '')
  const text = String(body?.text ?? '').trim()
  if (!text) return fail('text must not be empty')
  const connections = await readConnections()
  const connection = connections.find((entry) => entry.id === id)
  if (!connection) return fail('unknown connection', 404)
  if (connection.platform === 'qq') {
    const entry = qqRuntime.get(connection.id)
    if (!entry?.lastInbound) return fail('qq 需要先收到一条消息：被动回复必须带 msg_id', 409)
    const result = await entry.client.reply(entry.lastInbound, text)
    return json(result, result.delivered > 0 ? 200 : 502)
  }
  try {
    const result = await deliver(connection, text)
    return json(result, result.ok ? 200 : 502)
  } catch (error) {
    return fail(`delivery failed: ${error?.message ?? error}`, 502)
  }
}

async function createConnection(ctx, body) {
  const platform = String(body?.platform ?? 'generic')
  if (!PLATFORMS.has(platform)) return fail(`platform must be one of ${[...PLATFORMS].join(', ')}`)
  const url = String(body?.url ?? '').trim()
  // QQ is gateway-driven: it has no webhook URL, so the URL rule applies only to
  // the webhook platforms (dingtalk/feishu/generic).
  if (platform !== 'qq' && !/^https?:\/\//i.test(url)) {
    return fail('url must start with http:// or https://')
  }
  const label = safeSegment(body?.label || platform, 'label')
  if (label.error) return fail(label.error)
  const secret = String(body?.secret ?? '')
  if (platform === 'qq') {
    if (!String(body?.appId ?? '').trim()) return fail('qq requires appId')
    if (!secret) return fail('qq requires appSecret')
  }
  const connection = {
    id: ids.next('im-'),
    platform,
    label: label.value,
    url,
    secret: secret || null,
    appId: platform === 'qq' ? String(body?.appId ?? '').trim() : null,
    sandbox: platform === 'qq' ? Boolean(body?.sandbox) : false,
    inboundToken: crypto.randomBytes(16).toString('hex'),
    autoReply: Boolean(body?.autoReply),
    createdAt: new Date().toISOString(),
  }
  if (platform === 'qq') {
    await ctx.credentials.modifyRecord(`${QQ_SECRET_OWNER}/${connection.id}`, async () => ({
      kind: 'api-key',
      payload: { appSecret: secret },
    }))
    // The AppSecret lives in the credential store, never in connections.json.
    connection.secret = null
  }
  const connections = await readConnections()
  connections.push(connection)
  await writeConnections(connections)
  // A QQ connection is usable without a reload: the gateway client starts now.
  if (platform === 'qq') void startQqConnections(ctx)
  return json({ connection: publicView(connection) })
}

async function deleteConnection(ctx, body) {
  const id = String(body?.id ?? '')
  const connections = await readConnections()
  const next = connections.filter((entry) => entry.id !== id)
  if (next.length === connections.length) return fail('unknown connection', 404)
  await writeConnections(next)
  const runtime = qqRuntime.get(id)
  if (runtime) {
    try {
      await runtime.client.stop()
    } catch {
      /* ignore */
    }
    qqRuntime.delete(id)
  }
  try {
    await ctx.credentials.deleteRecord(`${QQ_SECRET_OWNER}/${id}`)
  } catch {
    /* a missing record is a valid outcome */
  }
  return json({ ok: true })
}

/* ------------------------------------------------------------- agent bridge */

/** Last assistant text per session, refreshed from the assistant/message event. */
const lastAssistant = new Map()
/** One in-flight delivery per connection, so a chat cannot interleave two turns. */
const deliveryChain = new Map()

function textOfContent(content) {
  if (!content) return ''
  const blocks = Array.isArray(content) ? content : [content]
  return blocks
    .map((block) => {
      if (typeof block === 'string') return block
      if (!block || typeof block !== 'object') return ''
      if (typeof block.text === 'string') return block.text
      if (block.kind === 'text' && typeof block.text === 'string') return block.text
      if (Array.isArray(block.content)) return textOfContent(block.content)
      return ''
    })
    .join('')
}

function captureAssistantMessage(...args) {
  try {
    for (const arg of args) {
      if (!arg || typeof arg !== 'object') continue
      const sessionId = arg.sessionId ?? arg.session?.id ?? arg.session?.header?.id ?? arg.id
      const text = textOfContent(arg.content ?? arg.message?.content ?? arg.parts)
      if (sessionId && text) lastAssistant.set(String(sessionId), text)
    }
  } catch {
    /* capture must never break the event bus */
  }
}

function withTimeout(promise, ms, label) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
    if (typeof timer?.unref === 'function') timer.unref()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/** Sends a reply back through whichever transport owns the connection. */
async function replyToConnection(connection, inbound, text) {
  if (connection.platform === 'qq') {
    const entry = qqRuntime.get(connection.id)
    const target = inbound ?? entry?.lastInbound
    if (!entry || !target) return { delivered: 0, error: 'qq 需要先收到一条消息' }
    return entry.client.reply(target, text)
  }
  const result = await deliver(connection, text)
  return { delivered: result.ok ? 1 : 0, result }
}

/**
 * Two-way conversation: queue the inbound text into the bound session, wait for
 * the agent to go idle, then send the last assistant message back to the chat.
 */
async function deliverToAgent(ctx, connection, inbound) {
  const sessionId = connection.sessionId
  if (!sessionId) return { ok: false, reason: 'connection has no bound session' }
  const agents = ctx.get('agents')
  const agent = agents?.get?.(sessionId)
  if (!agent) return { ok: false, reason: `session ${sessionId} is not running` }
  if (!inbound?.text?.trim()) return { ok: false, reason: 'empty inbound text' }

  lastAssistant.delete(sessionId)
  await agent.followup({
    content: [{ type: 'text', text: inbound.text }],
    source: { kind: 'user' },
  })
  await withTimeout(agent.whenIdle(), 180_000, 'agent reply')
  const reply = lastAssistant.get(sessionId) ?? ''
  if (!reply.trim()) return { ok: false, reason: 'agent produced no text' }
  const delivery = await replyToConnection(connection, inbound, reply)
  return { ok: true, reply, delivery }
}

/** Serialises deliveries per connection; the queue never drops a message. */
function enqueueDelivery(connection, task) {
  const previous = deliveryChain.get(connection.id) ?? Promise.resolve()
  const next = previous
    .catch(() => {})
    .then(task)
    .catch((error) => ({ ok: false, reason: String(error?.message ?? error) }))
    .finally(() => {
      if (deliveryChain.get(connection.id) === next) deliveryChain.delete(connection.id)
    })
  deliveryChain.set(connection.id, next)
  return next
}

/* ---------------------------------------------------------------- qq runtime */

/** connectionId → { client, lastInbound } */
const qqRuntime = new Map()

async function qqSecret(ctx, id) {
  try {
    const record = await ctx.credentials.readRecord(`${QQ_SECRET_OWNER}/${id}`)
    return record?.payload?.appSecret ?? null
  } catch {
    return null
  }
}

async function handleQqInbound(ctx, connection, inbound) {
  const entry = qqRuntime.get(connection.id)
  if (entry) entry.lastInbound = inbound
  const messages = await readInbox()
  messages.push({
    id: ids.next('msg-'),
    connectionId: connection.id,
    platform: 'qq',
    direction: 'in',
    text: String(inbound.text ?? '').slice(0, 4000),
    chatId: inbound.chatId,
    senderId: inbound.senderId,
    at: new Date().toISOString(),
  })
  await writeInbox(messages)
  if (connection.sessionId) {
    void enqueueDelivery(connection, () => deliverToAgent(ctx, connection, inbound))
    return
  }
  if (connection.autoReply && entry) {
    try {
      await entry.client.reply(inbound, `已收到：${String(inbound.text ?? '').slice(0, 80)}`)
    } catch {
      /* auto-reply failures must not fail the inbound path */
    }
  }
}

async function startQqConnections(ctx) {
  const connections = await readConnections()
  for (const connection of connections) {
    if (connection.platform !== 'qq') continue
    if (qqRuntime.has(connection.id)) continue
    const appSecret = await qqSecret(ctx, connection.id)
    if (!appSecret) continue
    const client = createQqClient({
      appId: connection.appId,
      appSecret,
      sandbox: connection.sandbox,
      onEvent: (inbound) => void handleQqInbound(ctx, connection, inbound),
      logger: (...args) => console.warn('[dsh-chiron][im]', ...args),
    })
    qqRuntime.set(connection.id, { client, lastInbound: null })
    try {
      await client.start()
    } catch (error) {
      console.warn('[dsh-chiron][im] qq start failed', error?.message ?? error)
    }
  }
}

async function stopQqConnections() {
  for (const [id, entry] of qqRuntime) {
    try {
      await entry.client.stop()
    } catch {
      /* ignore */
    }
    qqRuntime.delete(id)
  }
}

function tokenMatches(expected, given) {
  const a = Buffer.from(String(expected ?? ''), 'utf8')
  const b = Buffer.from(String(given ?? ''), 'utf8')
  if (a.length !== b.length || a.length === 0) return false
  return crypto.timingSafeEqual(a, b)
}

async function receiveInbound(ctx, token, payload) {
  const connections = await readConnections()
  const connection = connections.find((entry) => tokenMatches(entry.inboundToken, token))
  if (!connection) return fail('unknown inbound token', 403)

  const text =
    String(payload?.text ?? payload?.content ?? payload?.message?.text ?? '').trim() ||
    JSON.stringify(payload ?? {}).slice(0, 4000)

  const messages = await readInbox()
  const message = {
    id: ids.next('msg-'),
    connectionId: connection.id,
    platform: connection.platform,
    direction: 'in',
    text: text.slice(0, 4000),
    at: new Date().toISOString(),
  }
  messages.push(message)
  await writeInbox(messages)

  if (connection.sessionId) {
    void enqueueDelivery(connection, () => deliverToAgent(ctx, connection, {
      text: message.text,
      chatId: message.chatId ?? connection.label,
      senderId: 'webhook',
      messageId: message.id,
    }))
    return json({ ok: true, messageId: message.id, bridged: true })
  }
  if (connection.autoReply) {
    try {
      await deliver(connection, `已收到：${message.text.slice(0, 80)}`)
    } catch {
      /* auto-reply failures must not fail the inbound call */
    }
  }
  return json({ ok: true, messageId: message.id })
}

/** Reads a request body from the plain node handler used by the public listener. */
function readNodeBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      try {
        resolve(raw ? JSON.parse(raw) : {})
      } catch {
        resolve({ text: raw })
      }
    })
    req.on('error', reject)
  })
}

function sendNodeJson(res, body, status = 200) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  })
  res.end(text)
}

export function createImFeature(ctx) {
  return {
    id: 'im',
    label: 'IM 机器人',
    setup() {
      const subscribes = []
      try {
        const off = ctx.on?.('assistant/message', captureAssistantMessage)
        if (typeof off === 'function') subscribes.push(off)
      } catch (error) {
        console.warn('[dsh-chiron][im] assistant capture unavailable', error?.message ?? error)
      }
      void startQqConnections(ctx)
      return () => {
        for (const off of subscribes.splice(0)) {
          try {
            off()
          } catch {
            /* ignore */
          }
        }
        void stopQqConnections()
      }
    },
    routes: [
      {
        path: `${API_BASE}/im/connections`,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          if (request.method === 'GET') {
            const connections = await readConnections()
            return json({ connections: connections.map(publicView) })
          }
          const body = await readBody(request)
          const action = String(body?.action ?? 'create')
          if (action === 'create') return createConnection(ctx, body)
          if (action === 'delete') return deleteConnection(ctx, body)
          if (action === 'bind') {
            const target = String(body?.sessionId ?? '')
            const connections = await readConnections()
            const index = connections.findIndex((entry) => entry.id === String(body?.id ?? ''))
            if (index < 0) return fail('unknown connection', 404)
            if (target && !ctx.get('agents')?.get?.(target)) return fail('session is not running', 409)
            connections[index] = { ...connections[index], sessionId: target || null }
            await writeConnections(connections)
            return json({ connection: publicView(connections[index]) })
          }
          if (action === 'send') return send(body)
          return fail(`unknown action: ${action}`)
        },
      },
      {
        path: `${API_BASE}/im/inbox`,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          if (request.method === 'GET') {
            const limit = clampInt(new URL(request.url).searchParams.get('limit'), 50, 1, INBOX_LIMIT)
            const messages = await readInbox()
            return json({ messages: messages.slice(-limit) })
          }
          const body = await readBody(request)
          if (String(body?.action ?? '') === 'clear') {
            await writeInbox([])
            return json({ ok: true })
          }
          return fail('unknown action')
        },
      },
      {
        path: `${API_BASE}/im/agents`,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async () => {
          const agents = ctx.get('agents')
          const list = typeof agents?.list === 'function' ? agents.list() : []
          return json({
            agents: list.map((agent) => ({
              id: String(agent?.session?.id ?? agent?.id ?? ''),
              cwd: agent?.session?.header?.cwd ?? agent?.session?.cwd ?? null,
            })),
          })
        },
      },
      {
        path: `${API_BASE}/im/inbound-url`,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async () => json({ path: INBOUND_PATH, note: 'append ?token=<inboundToken> and POST JSON' }),
      },
    ],
    listener: {
      path: INBOUND_PATH,
      handler: async (req, res) => {
        try {
          if (req.method !== 'POST') {
            sendNodeJson(res, { error: 'POST required' }, 405)
            return
          }
          const url = new URL(req.url ?? '/', 'http://localhost')
          const token = url.searchParams.get('token') ?? req.headers['x-chiron-token'] ?? ''
          const payload = await readNodeBody(req)
          const result = await receiveInbound(ctx, token, payload)
          const body = await result.json()
          sendNodeJson(res, body, result.status)
        } catch (error) {
          sendNodeJson(res, { error: String(error?.message ?? error) }, 400)
        }
      },
    },
    commands: [
      {
        name: 'chiron-im',
        description: 'Show IM connections and inbox size.',
        handler: async () => {
          const connections = await readConnections()
          const messages = await readInbox()
          if (connections.length === 0) return { kind: 'success', text: 'no IM connections' }
          return {
            kind: 'success',
            text: [
              ...connections.map((entry) => `${entry.platform} ${entry.label} -> ${entry.url}`),
              `inbox: ${messages.length} message(s)`,
            ].join('\n'),
          }
        },
      },
    ],
  }
}
