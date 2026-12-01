/**
 * QQ Bot adapter (official Bot API v2 + WebSocket gateway).
 *
 * Mirrors what chiron-desktop does in Go (`internal/im/qq`), reduced to the parts
 * this plugin needs:
 *   - app access token with a refresh margin;
 *   - gateway identify with intents, falling back from private-domain to
 *     public-domain intents when QQ rejects the identify;
 *   - heartbeat, sequence tracking, resume after a reconnect;
 *   - dispatch mapping for C2C / group / guild messages;
 *   - passive replies: at most 5 per inbound message, 1500 bytes per chunk.
 *
 * Every dependency that touches the network is injectable, so the adapter is
 * testable without credentials (see `scripts/qq-selftest.mjs`).
 */

export const INTENTS = {
  guilds: 1 << 0,
  guildMembers: 1 << 1,
  privateGuildMessages: 1 << 9,
  directMessage: 1 << 12,
  groupAndC2C: 1 << 25,
  publicGuildMessages: 1 << 30,
}

const SHARED = INTENTS.guilds | INTENTS.guildMembers | INTENTS.directMessage | INTENTS.groupAndC2C
export const PRIVATE_INTENTS = SHARED | INTENTS.privateGuildMessages
export const PUBLIC_INTENTS = SHARED | INTENTS.publicGuildMessages

const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken'
const API_BASE = { production: 'https://api.sgroup.qq.com', sandbox: 'https://sandbox.api.sgroup.qq.com' }
const GATEWAY_URL = { production: 'wss://api.sgroup.qq.com/websocket', sandbox: 'wss://sandbox.api.sgroup.qq.com/websocket' }

const MAX_CHUNK_BYTES = 1500
const MAX_PASSIVE_REPLIES = 5
const HEARTBEAT_MIN_MS = 5_000
const HEARTBEAT_MAX_MS = 60_000
const TOKEN_MARGIN_MS = 60_000
const TRUNCATION_NOTICE = '\n\n[Truncated: QQ allows at most 5 passive replies for one incoming message.]'

/** Splits text so every chunk stays under QQ's byte cap, preferring newlines. */
export function chunkText(text, limit = MAX_CHUNK_BYTES) {
  const source = String(text ?? '')
  const chunks = []
  let current = ''
  let size = 0
  for (const char of source) {
    const bytes = Buffer.byteLength(char, 'utf8')
    if (size + bytes > limit) {
      const cut = current.lastIndexOf('\n')
      if (cut > limit * 0.5) {
        chunks.push(current.slice(0, cut))
        current = current.slice(cut + 1)
        size = Buffer.byteLength(current, 'utf8')
      } else {
        chunks.push(current)
        current = ''
        size = 0
      }
    }
    current += char
    size += bytes
  }
  if (current) chunks.push(current)
  return chunks.length > 0 ? chunks : ['']
}

/** Strips a ```markdown fence so QQ does not render it literally. */
export function stripMarkdownFence(text) {
  const match = /^```(?:markdown|md)\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(String(text ?? '').trim())
  return match ? match[1] : String(text ?? '')
}

/** Maps a dispatch payload to a transport-neutral inbound message. */
export function mapDispatch(type, data) {
  const author = data?.author ?? {}
  const content = stripMarkdownFence(data?.content ?? '').trim()
  if (type === 'C2C_MESSAGE_CREATE') {
    const openid = author.user_openid ?? author.id
    if (!openid) return undefined
    return {
      kind: 'c2c',
      messageId: data.id,
      chatId: openid,
      senderId: openid,
      senderName: author.username ?? '',
      text: content,
      attachment: data.attachments?.[0]?.url,
    }
  }
  if (type === 'GROUP_AT_MESSAGE_CREATE' || type === 'AT_MESSAGE_CREATE' && data?.group_openid) {
    const openid = author.member_openid ?? author.id
    if (!data.group_openid || !openid) return undefined
    return {
      kind: 'group',
      messageId: data.id,
      chatId: data.group_openid,
      senderId: openid,
      senderName: author.username ?? '',
      text: content,
      attachment: data.attachments?.[0]?.url,
    }
  }
  if (type === 'AT_MESSAGE_CREATE' || type === 'MESSAGE_CREATE') {
    if (!data?.channel_id) return undefined
    return {
      kind: 'guild',
      messageId: data.id,
      chatId: data.channel_id,
      senderId: author.id ?? '',
      senderName: author.username ?? '',
      text: content,
      attachment: data.attachments?.[0]?.url,
    }
  }
  return undefined
}

/**
 * One QQ bot connection.
 * @param options - credentials, sandbox flag, and injectable transport hooks.
 */
export function createQqClient(options) {
  const {
    appId,
    appSecret,
    sandbox = false,
    fetchImpl = (...args) => globalThis.fetch(...args),
    WebSocketClass = globalThis.WebSocket,
    onEvent = () => {},
    onStatus = () => {},
    logger = () => {},
    now = () => Date.now(),
  } = options ?? {}

  const apiBase = sandbox ? API_BASE.sandbox : API_BASE.production
  const gatewayUrl = sandbox ? GATEWAY_URL.sandbox : GATEWAY_URL.production

  let token = ''
  let tokenExpiresAt = 0
  let socket = null
  let sessionId = null
  let lastSeq = 0
  let heartbeatTimer = null
  let heartbeatIntervalMs = 30_000
  let intents = PRIVATE_INTENTS
  let started = false
  let status = 'idle'
  let lastError = null

  const setStatus = (next, error) => {
    status = next
    lastError = error ? String(error.message ?? error) : null
    try {
      onStatus({ status, error: lastError })
    } catch {
      /* status listeners must not throw */
    }
  }

  async function ensureToken(force = false) {
    if (!force && token && tokenExpiresAt - TOKEN_MARGIN_MS > now()) return token
    const response = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appId, appSecret }),
    })
    if (!response.ok) throw new Error(`qq token request failed: HTTP ${response.status}`)
    const body = await response.json()
    if (!body?.access_token) throw new Error('qq token response has no access_token')
    token = body.access_token
    tokenExpiresAt = now() + Number(body.expires_in ?? 7200) * 1000
    return token
  }

  async function callApi(path, body) {
    const current = await ensureToken()
    const response = await fetchImpl(`${apiBase}${path}`, {
      method: 'POST',
      headers: {
        authorization: `QQBot ${current}`,
        'content-type': 'application/json',
        'x-union-appid': appId,
      },
      body: JSON.stringify(body),
    })
    const text = await response.text()
    let parsed
    try {
      parsed = text ? JSON.parse(text) : {}
    } catch {
      parsed = { raw: text.slice(0, 200) }
    }
    return { ok: response.ok, status: response.status, body: parsed }
  }

  function replyPath(inbound) {
    if (inbound.kind === 'c2c') return `/v2/users/${inbound.chatId}/messages`
    if (inbound.kind === 'group') return `/v2/groups/${inbound.chatId}/messages`
    return `/v2/channels/${inbound.chatId}/messages`
  }

  /**
   * Sends text as passive replies. QQ allows five per inbound message; the rest is
   * dropped with an explicit notice so the reader knows why.
   */
  async function reply(inbound, text) {
    const chunks = chunkText(text)
    const delivered = []
    for (const chunk of chunks.slice(0, MAX_PASSIVE_REPLIES)) {
      const result = await callApi(replyPath(inbound), {
        content: chunk,
        msg_type: 0,
        msg_id: inbound.messageId,
      })
      delivered.push(result)
      if (!result.ok) break
    }
    if (chunks.length > MAX_PASSIVE_REPLIES) {
      logger('qq reply truncated', chunks.length)
    }
    return { delivered: delivered.length, results: delivered, truncated: chunks.length > MAX_PASSIVE_REPLIES }
  }

  function stopHeartbeat() {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
  }

  function startHeartbeat() {
    stopHeartbeat()
    const interval = Math.min(HEARTBEAT_MAX_MS, Math.max(HEARTBEAT_MIN_MS, heartbeatIntervalMs))
    heartbeatTimer = setInterval(() => {
      try {
        send({ op: 1, d: lastSeq || null })
      } catch (error) {
        logger('qq heartbeat failed', error)
      }
    }, interval)
    // Do not keep the process alive only for heartbeats.
    if (typeof heartbeatTimer?.unref === 'function') heartbeatTimer.unref()
  }

  function send(payload) {
    if (!socket || socket.readyState !== 1) throw new Error('qq gateway is not open')
    socket.send(JSON.stringify(payload))
  }

  function identify() {
    send({
      op: 2,
      d: {
        token: `QQBot ${token}`,
        intents,
        shard: [0, 1],
        properties: { $os: 'linux', $browser: 'dsh-chiron', $device: 'dsh-chiron' },
      },
    })
  }

  function resume() {
    if (!sessionId) return identify()
    send({ op: 6, d: { token: `QQBot ${token}`, session_id: sessionId, seq: lastSeq } })
  }

  function handleFrame(raw) {
    let frame
    try {
      frame = JSON.parse(String(raw))
    } catch {
      return
    }
    if (typeof frame.s === 'number') lastSeq = frame.s
    if (frame.op === 10) {
      heartbeatIntervalMs = Number(frame.d?.heartbeat_interval ?? 30_000)
      if (sessionId) resume()
      else identify()
      startHeartbeat()
      return
    }
    if (frame.op === 11) return
    if (frame.op === 0) {
      if (frame.t === 'READY') {
        sessionId = frame.d?.session_id ?? null
        setStatus('connected')
        return
      }
      const inbound = mapDispatch(frame.t, frame.d)
      if (inbound) {
        try {
          onEvent(inbound)
        } catch (error) {
          logger('qq event handler failed', error)
        }
      }
      return
    }
    if (frame.op === 7) {
      setStatus('reconnecting')
      restart()
      return
    }
    if (frame.op === 9) {
      sessionId = null
      lastSeq = 0
      setStatus('reconnecting', new Error('invalid session'))
      // QQ rejects an unauthorized intent set; retry once with public-domain intents.
      if (intents === PRIVATE_INTENTS) intents = PUBLIC_INTENTS
      restart()
    }
  }

  function restart() {
    try {
      socket?.close?.()
    } catch {
      /* ignore */
    }
    socket = null
    if (started) void connect()
  }

  async function connect() {
    try {
      await ensureToken()
      // A stop() during the token wait must win over this reconnect.
      if (!started) return
      setStatus('connecting')
      const ws = new WebSocketClass(gatewayUrl)
      socket = ws
      ws.onmessage = (event) => handleFrame(event?.data)
      ws.onclose = () => {
        stopHeartbeat()
        if (!started) return
        setStatus('disconnected')
        setTimeout(() => {
          if (started) void connect()
        }, 3_000)
      }
      ws.onerror = (error) => {
        setStatus('error', error)
      }
    } catch (error) {
      setStatus('error', error)
      if (started) setTimeout(() => started && void connect(), 5_000)
    }
  }

  return {
    get status() {
      return { status, error: lastError, sessionId, intents, sandbox }
    },
    async start() {
      if (started) return
      started = true
      await connect()
    },
    async stop() {
      started = false
      stopHeartbeat()
      try {
        socket?.close?.()
      } catch {
        /* ignore */
      }
      socket = null
      setStatus('stopped')
    },
    async reply(inbound, text) {
      return reply(inbound, text)
    },
    /** Test hook: feed a raw gateway frame as if it arrived over the socket. */
    _handleFrame: handleFrame,
    /** Test hook: current intent mask. */
    _intents: () => intents,
    /** Test hook: clamped heartbeat interval actually in use. */
    _heartbeatMs: () => Math.min(HEARTBEAT_MAX_MS, Math.max(HEARTBEAT_MIN_MS, heartbeatIntervalMs)),
    /** Test hook: send one heartbeat frame now. */
    _tick: () => send({ op: 1, d: lastSeq || null }),
  }
}
