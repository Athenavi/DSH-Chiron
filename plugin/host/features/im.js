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
import fs from 'node:fs/promises'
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
    chats: connection.chats ?? {},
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

/* ------------------------------------------------- bind codes / limits / dedupe */

/** code → { connectionId, sessionId, expiresAt, usedAt } */
const bindCodes = new Map()
/** dedupe key → first-seen timestamp */
const seenEvents = new Map()
/** rate key → timestamps */
const rateWindows = new Map()

const CODE_TTL_MS = 10 * 60 * 1000
const DEDUPE_TTL_MS = 5 * 60 * 1000
const RATE_LIMITS = [
  { windowMs: 60 * 1000, max: 20 },
  { windowMs: 60 * 60 * 1000, max: 300 },
]

function pruneExpired(now = Date.now()) {
  for (const [code, entry] of bindCodes) {
    if (entry.expiresAt <= now) bindCodes.delete(code)
  }
  for (const [key, at] of seenEvents) {
    if (now - at > DEDUPE_TTL_MS) seenEvents.delete(key)
  }
}

function issueBindCode(connectionId, sessionId) {
  pruneExpired()
  const code = String(Math.floor(100000 + Math.random() * 900000))
  bindCodes.set(code, { connectionId, sessionId, expiresAt: Date.now() + CODE_TTL_MS, usedAt: null })
  return { code, expiresAt: new Date(Date.now() + CODE_TTL_MS).toISOString() }
}

/** true when the event was already processed (duplicate delivery). */
function isDuplicate(key) {
  if (!key) return false
  pruneExpired()
  if (seenEvents.has(key)) return true
  seenEvents.set(key, Date.now())
  return false
}

/** true when the caller is still inside its allowance. */
function withinRate(key) {
  if (!key) return true
  const now = Date.now()
  const recent = (rateWindows.get(key) ?? []).filter((at) => now - at < 60 * 60 * 1000)
  for (const limit of RATE_LIMITS) {
    const hits = recent.filter((at) => now - at < limit.windowMs).length
    if (hits >= limit.max) {
      rateWindows.set(key, recent)
      return false
    }
  }
  recent.push(now)
  rateWindows.set(key, recent)
  return true
}

/** Creates a fresh session for an IM chat when none is running. */
async function createSessionForConnection(ctx, connectionId, requestedCwd) {
  const loop = ctx.get('agentLoop')
  if (!loop || typeof loop.create !== 'function') return { error: 'agentLoop service is unavailable' }
  const workingDirectory = ctx.get('workingDirectory')
  const cwd = String(
    requestedCwd ||
      connectionDefaultCwd(ctx) ||
      workingDirectory?.defaultDirectory ||
      process.cwd(),
  )
  const sessionId = `session-${crypto.randomUUID()}`
  try {
    await loop.create(sessionId, {}, { cwd })
  } catch (error) {
    return { error: `session creation failed: ${error?.message ?? error}` }
  }
  // Bind right away so the very next message is answered by this session.
  const connections = await readConnections()
  const index = connections.findIndex((entry) => entry.id === connectionId)
  if (index >= 0) {
    connections[index] = { ...connections[index], sessionId }
    await writeConnections(connections)
  }
  return { sessionId, cwd }
}

function connectionDefaultCwd(ctx) {
  const agents = ctx.get('agents')
  const first = typeof agents?.list === 'function' ? agents.list()[0] : undefined
  return first?.session?.header?.cwd ?? first?.session?.cwd ?? null
}
/** Appends one line per connection action so a failed bind is inspectable. */
async function logConnectionAttempt(ctx, body, response) {
  try {
    let detail = null
    try {
      const text = await response.clone().text()
      detail = text.slice(0, 300)
    } catch {
      detail = null
    }
    const agentsService = ctx.get('agents')
    const live = typeof agentsService?.list === 'function' ? agentsService.list() : []
    const line = JSON.stringify({
      at: new Date().toISOString(),
      action: body?.action ?? null,
      id: body?.id ?? null,
      sessionId: body?.sessionId ?? null,
      status: response?.status ?? null,
      detail,
      agentsCount: live.length,
      agentIds: live.slice(0, 3).map((agent) => agent?.id ?? agent?.session?.id ?? null),
      hasAgentLoop: Boolean(ctx.get('agentLoop')?.create),
    })
    await fs.mkdir(path.join(homeDir(), 'im'), { recursive: true });
    await fs.appendFile(path.join(homeDir(), 'im', 'bind-log.jsonl'), `${line}\n`, 'utf8')
  } catch {
    /* logging must never break the action */
  }
}
async function connectionsHave(id) {
  const connections = await readConnections()
  return connections.some((entry) => entry.id === id)
}

function chatBindingOf(connection, chatId) {
  const chats = connection?.chats ?? {}
  const bound = chatId ? chats[chatId]?.sessionId : null
  return bound ?? connection?.sessionId ?? null
}

async function bindChat(connectionId, chatId, sessionId) {
  const connections = await readConnections()
  const index = connections.findIndex((entry) => entry.id === connectionId)
  if (index < 0) return false
  const chats = { ...(connections[index].chats ?? {}) }
  if (sessionId) chats[chatId] = { sessionId, boundAt: new Date().toISOString() }
  else delete chats[chatId]
  connections[index] = { ...connections[index], chats }
  await writeConnections(connections)
  return true
}

/**
 * Handles `/bind <code>` and `/unbind` before anything reaches the agent.
 * Returns a reply string when the message was a command, otherwise undefined.
 */
async function handleInboundCommand(ctx, connection, chatId, text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed.startsWith('/')) return undefined
  if (trimmed === '/unbind') {
    await bindChat(connection.id, chatId, null)
    return '已解除本会话绑定'
  }
  const match = /^\/bind(?:\s+(\d{6}))?$/.exec(trimmed)
  if (!match) return undefined
  const code = match[1]
  if (!code) return '用法：/bind 123456（绑定码在 DSH 界面里生成）'
  pruneExpired()
  const entry = bindCodes.get(code)
  if (!entry || entry.connectionId !== connection.id) return '绑定码无效或已过期'
  if (!ctx.get('agents')?.get?.(entry.sessionId)) return '绑定的会话已经结束，请重新生成绑定码'
  // Single owner: the first chat to redeem a code wins and the code is burnt.
  if (entry.usedAt) return '绑定码已被使用'
  entry.usedAt = new Date().toISOString()
  bindCodes.delete(code)
  await bindChat(connection.id, chatId, entry.sessionId)
  return `已绑定会话 ${String(entry.sessionId).slice(0, 8)}，现在可以直接对话了`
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
async function deliverToAgent(ctx, connection, inbound, explicitSession) {
  const sessionId = explicitSession ?? chatBindingOf(connection, inbound?.chatId)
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
  if (isDuplicate(`qq:${connection.id}:${inbound.messageId}`)) return
  if (!withinRate(`qq:${connection.id}:${inbound.chatId}`)) {
    try {
      await entry?.client.reply(inbound, '消息过于频繁，请稍后再试')
    } catch {
      /* ignore */
    }
    return
  }
  const command = await handleInboundCommand(ctx, connection, inbound.chatId, inbound.text)
  if (command) {
    try {
      await entry?.client.reply(inbound, command)
    } catch {
      /* ignore */
    }
    return
  }
  const boundSession = chatBindingOf(connection, inbound.chatId)
  if (boundSession) {
    void enqueueDelivery(connection, () => deliverToAgent(ctx, connection, inbound, boundSession))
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
  const chatId = String(payload?.chatId ?? payload?.chat_id ?? payload?.sender ?? 'webhook')
  const message = {
    id: ids.next('msg-'),
    connectionId: connection.id,
    platform: connection.platform,
    direction: 'in',
    text: text.slice(0, 4000),
    chatId,
    at: new Date().toISOString(),
  }
  messages.push(message)
  await writeInbox(messages)

  const eventKey = payload?.eventId ?? payload?.event_id ?? payload?.event?.id
  if (isDuplicate(eventKey ? `hook:${connection.id}:${eventKey}` : null)) {
    return json({ ok: true, duplicate: true, messageId: message.id })
  }
  if (!withinRate(`hook:${connection.id}:${chatId}`)) {
    return fail('too many inbound messages, slow down', 429)
  }
  const command = await handleInboundCommand(ctx, connection, chatId, text)
  if (command) return json({ ok: true, messageId: message.id, command })

  const boundSession = chatBindingOf(connection, chatId)
  if (boundSession) {
    void enqueueDelivery(connection, () => deliverToAgent(ctx, connection, {
      text: message.text,
      chatId,
      senderId: 'webhook',
      messageId: message.id,
    }, boundSession))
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
          const response = await (async () => {
            if (action === 'create') return createConnection(ctx, body)
            if (action === 'delete') return deleteConnection(ctx, body)
            if (action === 'bind') {
              const target = String(body?.sessionId ?? '')
              const connections = await readConnections()
              const index = connections.findIndex((entry) => entry.id === String(body?.id ?? ''))
              if (index < 0) return fail(`unknown connection ${String(body?.id ?? '')}`, 404)
              if (target && !ctx.get('agents')?.get?.(target)) return fail('session is not running', 409)
              connections[index] = { ...connections[index], sessionId: target || null }
              await writeConnections(connections)
              return json({ connection: publicView(connections[index]) })
            }
            if (action === 'create-session') {
              const id = String(body?.id ?? '')
              if (!(await connectionsHave(id))) return fail(`unknown connection ${id}`, 404)
              const created = await createSessionForConnection(ctx, id, body?.cwd)
              if (created.error) return fail(created.error, 502)
              return json({ sessionId: created.sessionId, cwd: created.cwd })
            }
            if (action === 'bind-code') {
              let target = String(body?.sessionId ?? '')
              const id = String(body?.id ?? '')
              if (!(await connectionsHave(id))) return fail(`unknown connection ${id}`, 404)
              if (!target) {
                // No running session: create one so the operator is never stuck.
                const created = await createSessionForConnection(ctx, id, body?.cwd)
                if (created.error) return fail(created.error, 502)
                target = created.sessionId
              } else if (!ctx.get('agents')?.get?.(target)) {
                return fail('session is not running', 409)
              }
              const issued = issueBindCode(id, target)
              return json({ ...issued, sessionId: target, hint: 'send /bind <code> in the chat to bind it' })
            }
            if (action === 'send') return send(body)
            return fail(`unknown action: ${action}`)
          })()
          void logConnectionAttempt(ctx, body, response)
          return response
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
          const mapped = list
            .map((agent) => ({
              id: String(agent?.session?.id ?? agent?.sessionId ?? agent?.id ?? ''),
              cwd: agent?.session?.header?.cwd ?? agent?.session?.cwd ?? null,
            }))
            .filter((agent) => agent.id)
          return json({ agents: mapped, count: list.length })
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
