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

const PLATFORMS = new Set(['dingtalk', 'feishu', 'generic'])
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
    hasSecret: Boolean(connection.secret),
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
  try {
    const result = await deliver(connection, text)
    return json(result, result.ok ? 200 : 502)
  } catch (error) {
    return fail(`delivery failed: ${error?.message ?? error}`, 502)
  }
}

async function createConnection(body) {
  const platform = String(body?.platform ?? 'generic')
  if (!PLATFORMS.has(platform)) return fail(`platform must be one of ${[...PLATFORMS].join(', ')}`)
  const url = String(body?.url ?? '').trim()
  if (!/^https?:\/\//i.test(url)) return fail('url must start with http:// or https://')
  const label = safeSegment(body?.label || platform, 'label')
  if (label.error) return fail(label.error)
  const secret = String(body?.secret ?? '')
  const connection = {
    id: ids.next('im-'),
    platform,
    label: label.value,
    url,
    secret: secret || null,
    inboundToken: crypto.randomBytes(16).toString('hex'),
    autoReply: Boolean(body?.autoReply),
    createdAt: new Date().toISOString(),
  }
  const connections = await readConnections()
  connections.push(connection)
  await writeConnections(connections)
  return json({ connection: publicView(connection) })
}

async function deleteConnection(body) {
  const id = String(body?.id ?? '')
  const connections = await readConnections()
  const next = connections.filter((entry) => entry.id !== id)
  if (next.length === connections.length) return fail('unknown connection', 404)
  await writeConnections(next)
  return json({ ok: true })
}

function tokenMatches(expected, given) {
  const a = Buffer.from(String(expected ?? ''), 'utf8')
  const b = Buffer.from(String(given ?? ''), 'utf8')
  if (a.length !== b.length || a.length === 0) return false
  return crypto.timingSafeEqual(a, b)
}

async function receiveInbound(token, payload) {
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

export function createImFeature() {
  return {
    id: 'im',
    label: 'IM 机器人',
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
          if (action === 'create') return createConnection(body)
          if (action === 'delete') return deleteConnection(body)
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
          const result = await receiveInbound(token, payload)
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
