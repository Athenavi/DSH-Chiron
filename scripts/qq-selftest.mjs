/**
 * QQ adapter self-test. No network, no credentials: a fake fetch answers the token
 * and REST calls, a fake WebSocket records what the adapter sends.
 *
 * Run: node scripts/qq-selftest.mjs
 */

import {
  PRIVATE_INTENTS,
  PUBLIC_INTENTS,
  chunkText,
  mapDispatch,
  stripMarkdownFence,
  createQqClient,
} from '../plugin/host/im/qq.js'

let failures = 0
const check = (condition, message) => {
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
  if (!condition) failures += 1
}

/* ------------------------------------------------------------------ pure */

const chunks = chunkText('a'.repeat(4000))
check(chunks.length === 3, 'chunkText splits 4000 bytes into 3 chunks under 1500 bytes')
check(chunks.every((chunk) => Buffer.byteLength(chunk) <= 1500), 'every chunk respects the byte cap')

const apiResult = mapDispatch('C2C_MESSAGE_CREATE', {
  id: 'm1',
  content: '你好',
  author: { user_openid: 'u1', username: 'alice' },
})
check(apiResult?.kind === 'c2c' && apiResult.chatId === 'u1' && apiResult.text === '你好', 'C2C dispatch mapped')

const groupResult = mapDispatch('GROUP_AT_MESSAGE_CREATE', {
  id: 'm2',
  content: '<@!bot> 在吗',
  group_openid: 'g1',
  author: { member_openid: 'u2' },
})
check(groupResult?.kind === 'group' && groupResult.chatId === 'g1', 'group @ dispatch mapped')

const guildResult = mapDispatch('AT_MESSAGE_CREATE', { id: 'm3', content: 'hi', channel_id: 'c1', author: { id: 'a1' } })
check(guildResult?.kind === 'guild' && guildResult.chatId === 'c1', 'guild dispatch mapped')

check(mapDispatch('TYPING_START', {}) === undefined, 'unknown events are ignored')
check(stripMarkdownFence('```markdown\n# hi\n```') === '# hi', 'markdown fence stripped')

/* -------------------------------------------------------------- transport */

const calls = []
const fetchImpl = async (url, init) => {
  calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : undefined })
  if (String(url).includes('getAppAccessToken')) {
    return { ok: true, status: 200, json: async () => ({ access_token: 'tok', expires_in: 7200 }), text: async () => '{}' }
  }
  return { ok: true, status: 200, text: async () => '{"id":"sent"}' }
}

class FakeSocket {
  constructor(url) {
    this.url = url
    this.readyState = 1
    this.sent = []
    FakeSocket.instances.push(this)
  }
  send(text) {
    this.sent.push(JSON.parse(text))
  }
  close() {
    this.readyState = 3
  }
}
FakeSocket.instances = []

const events = []
const statuses = []
const client = createQqClient({
  appId: 'app',
  appSecret: 'secret',
  fetchImpl,
  WebSocketClass: FakeSocket,
  onEvent: (event) => events.push(event),
  onStatus: (status) => statuses.push(status),
})

await client.start()
check(calls[0]?.url.includes('getAppAccessToken') && calls[0].body.appId === 'app', 'token requested with appId/appSecret')
check(FakeSocket.instances.length === 1, 'gateway socket opened')
check(FakeSocket.instances[0].url.includes('wss://api.sgroup.qq.com/websocket'), 'production gateway url used')

const socket = FakeSocket.instances[0]
client._handleFrame(JSON.stringify({ op: 10, d: { heartbeat_interval: 30000 } }))
const identify = socket.sent.find((frame) => frame.op === 2)
check(Boolean(identify), 'identify sent after hello')
check(identify.d.intents === PRIVATE_INTENTS, 'identify uses private-domain intents first')
check(identify.d.token === 'QQBot tok', 'identify carries the bot token')

client._handleFrame(JSON.stringify({ op: 10, d: { heartbeat_interval: 1000 } }))
check(client._heartbeatMs() === 5000, 'heartbeat interval is clamped to the 5s floor')
const heartbeatsBefore = socket.sent.filter((frame) => frame.op === 1).length
client._tick()
check(socket.sent.filter((frame) => frame.op === 1).length === heartbeatsBefore + 1, 'a heartbeat frame is sent on demand')

client._handleFrame(JSON.stringify({ op: 0, s: 5, t: 'READY', d: { session_id: 'sess-1' } }))
check(client.status.status === 'connected' && client.status.sessionId === 'sess-1', 'READY marks the client connected')

client._handleFrame(
  JSON.stringify({ op: 0, s: 6, t: 'C2C_MESSAGE_CREATE', d: { id: 'm9', content: 'ping', author: { user_openid: 'u9' } } }),
)
check(events.length === 2 - 1, 'dispatch delivered one inbound event')
check(events[0]?.text === 'ping', 'inbound event carries the text')

const replyResult = await client.reply(events[0], 'x'.repeat(3200))
check(replyResult.delivered === 3, 'reply delivered three chunks')
check(replyResult.truncated === false, 'three chunks are under the passive limit')
const restCalls = calls.filter((call) => call.url.includes('/v2/users/u9/messages'))
check(restCalls.length === 3 && restCalls[0].body.msg_id === 'm9', 'passive replies reference the inbound message id')

const longReply = await client.reply(events[0], 'y'.repeat(9000))
check(longReply.delivered === 5 && longReply.truncated === true, 'more than five chunks is capped and flagged')

client._handleFrame(JSON.stringify({ op: 9 }))
check(client._intents() === PUBLIC_INTENTS, 'op 9 retries with public-domain intents')

await client.stop()
check(client.status.status === 'stopped', 'stop marks the client stopped')

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
if (failures > 0) process.exitCode = 1
