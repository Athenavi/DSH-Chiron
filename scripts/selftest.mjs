/**
 * Host self-test for the dsh-chiron bundle.
 *
 * Drives `plugin/index.js` with a stub Context so feature toggling, the three
 * features, and their persistence can be checked without a browser or a running
 * Harness. The bundle must already be present at ../plugin relative to this file.
 *
 * Run: node scripts/selftest.mjs
 */

import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import { Readable as NodeReadable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginEntry = path.join(here, '..', 'plugin', 'index.js')

const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-chiron-test-'))
process.env.DSH_HOME = home

let failures = 0
const check = (condition, message) => {
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
  if (!condition) failures += 1
}

/* ------------------------------------------------------------------ stub ctx */

const routes = new Map()
const commands = new Map()
const listeners = new Map()
const records = new Map()
const tools = new Map()
const prompts = { variables: new Map(), sections: [] }

const ctx = {
  connection: {
    fetch: {
      register(route) {
        routes.set(route.path, route)
        return async () => {
          routes.delete(route.path)
        }
      },
    },
  },
  commands: {
    register(definition) {
      commands.set(definition.name, definition)
      return () => commands.delete(definition.name)
    },
  },
  tools: {
    register(definition) {
      tools.set(definition.name, definition)
      return () => tools.delete(definition.name)
    },
    schemas() {
      return [...tools.keys()].map((name) => ({ name }))
    },
  },
  events: new Map(),
  on(name, handler) {
    ctx.events.set(name, handler)
    return () => ctx.events.delete(name)
  },
  agentCalls: [],
  createdSessions: [],
  agentLoop: {
    create: async (id, options, meta) => {
      ctx.createdSessions.push({ id, meta })
      return { id, session: { id, header: { cwd: meta?.cwd ?? null } } }
    },
  },
  agents: {
    list: () => [{ session: { id: 's1', cwd: '/repo' } }],
    get: (id) =>
      id === 's1'
        ? {
            session: { id: 's1' },
            followup: async (payload) => {
              ctx.agentCalls.push(payload)
            },
            whenIdle: async () => {
              const handler = ctx.events.get('assistant/message')
              if (handler) handler({ sessionId: 's1', content: [{ type: 'text', text: '来自 Agent 的回复' }] })
            },
          }
        : undefined,
  },
  systemPrompt: {
    variable(name, provider) {
      prompts.variables.set(name, provider)
      return () => prompts.variables.delete(name)
    },
    section(section) {
      prompts.sections.push(section)
      return () => {
        const index = prompts.sections.indexOf(section)
        if (index >= 0) prompts.sections.splice(index, 1)
      }
    },
  },
  webServer: {
    register(route) {
      listeners.set(route.path, route)
      return () => listeners.delete(route.path)
    },
  },
  credentials: {
    async readRecord(key) {
      return records.get(key)
    },
    async describeRecord(key) {
      return { configured: records.has(key), writable: true }
    },
    async modifyRecord(key, mutate) {
      const next = await mutate(records.get(key))
      if (next === undefined) return undefined
      records.set(key, next)
      return next
    },
    async deleteRecord(key) {
      records.delete(key)
    },
  },
  get(name) {
    return ctx[name]
  },
  effect(fn) {
    return fn()
  },
}

/* ------------------------------------------------------------------- driver */

const plugin = await import(pathToFileURL(pluginEntry).href)
plugin.apply(ctx)
await new Promise((resolve) => setTimeout(resolve, 120))

const call = async (routePath, { method = 'GET', body } = {}) => {
  const route = routes.get(routePath.split('?')[0])
  if (!route) throw new Error(`route not mounted: ${routePath}`)
  const request = new Request(`http://host${routePath}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const response = await route.fetch(request)
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : undefined }
}

const FEATURES = '/api/chiron/features'
const CREDS = '/api/chiron/credentials/entries'
const TREE = '/api/chiron/media/tree'
const UPLOAD = '/api/chiron/media/upload'
const DOWNLOAD = '/api/chiron/media/download'
const IM_CONNECTIONS = '/api/chiron/im/connections'
const INBOX = '/api/chiron/im/inbox'

/* -------------------------------------------------------------- 1. defaults */

let status = (await call(FEATURES)).body
check(status.features.credentials.enabled === true && status.features.credentials.mounted === true, 'credentials on by default')
check(status.features.media.enabled === true && status.features.media.mounted === true, 'media on by default')
check(status.features.im.enabled === false && status.features.im.mounted === false, 'im off by default')
check(!routes.has(IM_CONNECTIONS), 'im routes absent while disabled')
check(commands.has('git-cred') && commands.has('chiron-media') && commands.has('chiron'), 'commands mounted for enabled features')
check(!tools.has('git_push'), 'git_push stays unregistered by default (D3 plan B)')
let optionsResult = await call('/api/chiron/options')
check(optionsResult.body.tools.gitPush === false, 'options report the tool switch as off')
optionsResult = await call('/api/chiron/options', { method: 'POST', body: { key: 'gitPush', value: true } })
check(optionsResult.body.tools.gitPush === true, 'tool switch can be turned on')
check(tools.has('git_push'), 'turning the switch on registers git_push')
const pushTool = tools.get('git_push')
check(Array.isArray(pushTool.parameters?.required) && pushTool.parameters.required.includes('cwd'), 'git_push requires cwd')
check(typeof pushTool.output?.render === 'function', 'git_push declares an output renderer')
check((await call('/api/chiron/options', { method: 'POST', body: { key: 'nope', value: true } })).status === 400, 'unknown option rejected')
check((await call('/api/chiron/options', { method: 'POST', body: { key: 'gitPush', value: 'yes' } })).status === 400, 'non-boolean option rejected')

/* ------------------------------------------------------------- 2. toggling */

status = (await call(FEATURES, { method: 'POST', body: { id: 'im', enabled: true } })).body
check(status.features.im.mounted === true, 'toggling im on mounts it')
check(routes.has(IM_CONNECTIONS), 'im route appears after enabling')
check(listeners.has('/chiron-im/inbound'), 'public inbound listener appears after enabling')

status = (await call(FEATURES, { method: 'POST', body: { id: 'media', enabled: false } })).body
check(status.features.media.mounted === false, 'toggling media off unmounts it')
check(!routes.has(TREE), 'media route disappears after disabling')
check(!commands.has('chiron-media'), 'media command disappears after disabling')

status = (await call(FEATURES, { method: 'POST', body: { id: 'media', enabled: true } })).body
check(status.features.media.mounted === true && routes.has(TREE), 'media can be re-enabled')

const persisted = JSON.parse(await fs.readFile(path.join(home, 'dsh-chiron', 'settings.json'), 'utf8'))
check(persisted.features.im === true && persisted.features.media === true, 'toggle state persists to settings.json')

check((await call(FEATURES, { method: 'POST', body: { id: 'nope', enabled: true } })).status === 400, 'unknown feature rejected')
check((await call(FEATURES, { method: 'POST', body: { id: 'im', enabled: 'yes' } })).status === 400, 'non-boolean toggle rejected')

/* --------------------------------------------------------- 3. personas */

const PERSONAS = '/api/chiron/personas'
status = (await call(FEATURES)).body
check(status.features.personas.enabled === true && status.features.personas.mounted === true, 'personas on by default')
check(routes.has(PERSONAS), 'personas route mounted')
check(prompts.variables.has('chiron_persona'), 'persona prompt variable registered')
check(prompts.sections.some((section) => section.name === 'chiron:persona'), 'persona prompt section registered')

let personaResult = await call(PERSONAS, { method: 'POST', body: { action: 'create', name: '审查员', description: '严格', prompt: '你是严格的代码审查员。' } })
check(personaResult.status === 200, 'persona created')
const personaId = personaResult.body.persona.id
let personas = (await call(PERSONAS)).body
check(personas.personas.length === 1 && personas.personas[0].promptChars > 0, 'persona listed with prompt size')
check(!('prompt' in personas.personas[0]), 'list never returns the prompt body')

personaResult = await call(PERSONAS, { method: 'POST', body: { action: 'read', id: personaId } })
check(personaResult.body.persona.prompt === '你是严格的代码审查员。', 'read returns the prompt body')

check(prompts.variables.get('chiron_persona')() === '', 'inactive persona contributes no text')
personaResult = await call(PERSONAS, { method: 'POST', body: { action: 'activate', id: personaId } })
check(personaResult.body.view.activeId === personaId, 'persona activated')
check(prompts.variables.get('chiron_persona')() === '你是严格的代码审查员。', 'active persona feeds the prompt variable')

personaResult = await call(PERSONAS, { method: 'POST', body: { action: 'update', id: personaId, prompt: '你是温柔的审查员。' } })
check(personaResult.status === 200, 'persona updated')
check(prompts.variables.get('chiron_persona')() === '你是温柔的审查员。', 'update reaches the next assembly')

personaResult = await call(PERSONAS, { method: 'POST', body: { action: 'activate', id: null } })
check(personaResult.body.view.activeId === null && prompts.variables.get('chiron_persona')() === '', 'clearing the active persona empties the variable')

personaResult = await call(PERSONAS, { method: 'POST', body: { action: 'delete', id: personaId } })
check(personaResult.status === 200 && personaResult.body.view.personas.length === 0, 'persona deleted')
check(commands.has('persona'), 'command /persona registered')

/* --------------------------------------------------------- 4. credentials */

let result = await call(CREDS)
check(result.body.entries.length === 0, 'credentials list starts empty')
check((await call(CREDS, { method: 'POST', body: { action: 'create', host: 'https://x/y.git' } })).status === 400, 'rejects host with scheme')
result = await call(CREDS, { method: 'POST', body: { action: 'create', host: 'github.com', kind: 'https-token', label: 'work' } })
const credentialId = result.body.entry.id
check(result.status === 200 && result.body.entry.host === 'github.com', 'credential created')
result = await call(CREDS, { method: 'POST', body: { action: 'secret', id: credentialId, secret: 'ghp_selftest' } })
check(/^[0-9a-f]{16}$/.test(result.body.fingerprint), 'secret stored with fingerprint')
const listed = (await call(CREDS)).body
check(listed.entries[0].hasSecret === true, 'list reports configured secret')
check(!JSON.stringify(listed).includes('ghp_selftest'), 'list payload never contains the secret')
const credentialFile = await fs.readFile(path.join(home, 'dsh-chiron', 'credentials', 'entries.json'), 'utf8')
check(!credentialFile.includes('ghp_selftest'), 'credential metadata file contains no secret')

/* ------------------------------------------------------- 3b. push guardrails */

let pushResult = await call('/api/chiron/credentials/push', { method: 'POST', body: {} })
check(pushResult.status === 400 && /cwd is required/.test(pushResult.body.message), 'push without cwd is refused')
pushResult = await call('/api/chiron/credentials/push', { method: 'POST', body: { cwd: 'relative/path' } })
check(/absolute path/.test(pushResult.body.message), 'push with a relative path is refused')
pushResult = await call('/api/chiron/credentials/push', { method: 'POST', body: { cwd: path.join(home, 'missing-repo') } })
check(/does not exist/.test(pushResult.body.message), 'push into a missing directory is refused')
pushResult = await call('/api/chiron/credentials/push', { method: 'POST', body: { cwd: home, remote: 'https://evil.example/x.git' } })
check(/configured remote name/.test(pushResult.body.message), 'push with a remote URL is refused')
check(!JSON.stringify(pushResult.body).includes('ghp_selftest'), 'push refusal never echoes a secret')

// Rate limit + audit (D3 plan B): the first attempt consumes the per-cwd quota.
const quotaCwd = path.join(home, 'quota-repo')
await fs.mkdir(quotaCwd, { recursive: true })
const firstAttempt = await call('/api/chiron/credentials/push', { method: 'POST', body: { cwd: quotaCwd } })
check(firstAttempt.status === 400, 'first push attempt fails on the missing remote')
const secondAttempt = await call('/api/chiron/credentials/push', { method: 'POST', body: { cwd: quotaCwd } })
check(/频繁/.test(secondAttempt.body.message), 'second push within a minute is rate limited')
const auditFile = path.join(home, 'dsh-chiron', 'audit', 'git-push.log')
const auditText = await fs.readFile(auditFile, 'utf8')
check(auditText.includes('"outcome":"refused"'), 'refused push is audited')
check(auditText.includes('"outcome":"rate-limited"'), 'rate-limited push is audited')

/* ---------------------------------------------------------------- 4. media */

result = await call(UPLOAD, { method: 'POST', body: { name: 'note.txt', mime: 'text/plain', data: Buffer.from('hello chiron').toString('base64') } })
check(result.status === 200 && result.body.deduplicated === false, 'media upload stores a new blob')
const itemId = result.body.item.id
const dedupId = result.body.item?.dedupId

result = await call(UPLOAD, { method: 'POST', body: { name: 'note-copy.txt', mime: 'text/plain', data: Buffer.from('hello chiron').toString('base64') } })
check(result.body.deduplicated === true, 'identical content is deduplicated')

result = await call(DOWNLOAD + `?id=${itemId}`)
check(result.status === 200 && Buffer.from(result.body.data, 'base64').toString('utf8') === 'hello chiron', 'download decrypts to the original bytes')

const tree = (await call(TREE)).body
check(tree.items.length === 2 && tree.usage.blobs === 1, 'tree counts two items over one blob')

const blobsDir = path.join(home, 'dsh-chiron', 'media', 'blobs')
const blobFiles = []
for (const entry of await fs.readdir(blobsDir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue
  for (const file of await fs.readdir(path.join(blobsDir, entry.name))) blobFiles.push(path.join(blobsDir, entry.name, file))
}
check(blobFiles.length === 1, 'exactly one blob file on disk')
const raw = await fs.readFile(blobFiles[0])
check(!raw.includes(Buffer.from('hello chiron')), 'blob is not plaintext on disk')

result = await call('/api/chiron/media/folder', { method: 'POST', body: { action: 'create', name: 'docs' } })
check(result.status === 200 && result.body.folder.parentId === 'root', 'folder created at root')
check((await call('/api/chiron/media/folder', { method: 'POST', body: { action: 'create', name: 'docs' } })).status === 409, 'duplicate folder name rejected')

result = await call('/api/chiron/media/delete', { method: 'POST', body: { id: (await call(TREE)).body.items.find((item) => item.name === 'note-copy.txt').id } })
check(result.body.blobRemoved === false, 'deleting one copy keeps the shared blob')
result = await call('/api/chiron/media/delete', { method: 'POST', body: { id: itemId } })
check(result.body.blobRemoved === true, 'deleting the last reference removes the blob')
check((await call(DOWNLOAD + `?id=${itemId}`)).status === 404, 'download of a deleted item is rejected')

/* ------------------------------------------------------------- 4a. rename */

const renameTarget = (await call(UPLOAD, { method: 'POST', body: { name: 'rename-me.txt', mime: 'text/plain', data: Buffer.from('r').toString('base64') } })).body.item
result = await call('/api/chiron/media/rename', { method: 'POST', body: { id: renameTarget.id, name: 'renamed.txt' } })
check(result.status === 200 && result.body.item.name === 'renamed.txt', 'media item can be renamed')
const otherItem = (await call(UPLOAD, { method: 'POST', body: { name: 'other.txt', mime: 'text/plain', data: Buffer.from('o').toString('base64') } })).body.item
result = await call('/api/chiron/media/rename', { method: 'POST', body: { id: otherItem.id, name: 'renamed.txt' } })
check(result.status === 409, 'rename refuses a name already used in the folder')
result = await call('/api/chiron/media/rename', { method: 'POST', body: { id: 'missing', name: 'x.txt' } })
check(result.status === 404, 'rename refuses an unknown id')

/* ------------------------------------------------------- 4b. native preview bridge */

let extractResult = await call('/api/chiron/media/extract', { method: 'POST', body: {} })
check(extractResult.status === 404, 'extract rejects an unknown id')
const keepId = (await call(UPLOAD, { method: 'POST', body: { name: 'preview-src.txt', mime: 'text/plain', data: Buffer.from('keep me').toString('base64') } })).body.item.id
extractResult = await call('/api/chiron/media/extract', { method: 'POST', body: { id: keepId } })
check(extractResult.status === 409, 'extract reports a missing working directory instead of guessing')

/* ------------------------------------------------------------------- 5. im */

result = await call(IM_CONNECTIONS, { method: 'POST', body: { action: 'create', platform: 'generic', label: 'test', url: 'https://example.invalid/hook' } })
const connection = result.body.connection
check(result.status === 200 && connection.inboundToken.length >= 16, 'im connection created with inbound token')
check(!('secret' in connection), 'connection view never returns the secret')

const listener = listeners.get('/chiron-im/inbound')
const inbound = async (token, payload) => {
  const req = Readable(payload)
  req.method = 'POST'
  req.url = `/chiron-im/inbound?token=${token}`
  req.headers = {}
  const response = captureResponse()
  await listener.handler(req, response.res)
  return response.result()
}
check(Boolean(listener), 'inbound listener registered')
result = await inbound('wrong-token', { text: 'nope' })
check(result.status === 403, 'inbound rejects a wrong token')
result = await inbound(connection.inboundToken, { text: 'hello from im' })
check(result.status === 200 && result.body.ok === true, 'inbound accepts the right token')
const inbox = (await call(INBOX)).body
check(inbox.messages.length === 1 && inbox.messages[0].text === 'hello from im', 'inbound message lands in the inbox')
check((await call(INBOX, { method: 'POST', body: { action: 'clear' } })).status === 200, 'inbox can be cleared')
check((await call(INBOX)).body.messages.length === 0, 'inbox is empty after clearing')

/* ------------------------------------------------- 5a. two-way agent bridge */

const webhookCalls = []
const originalFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  webhookCalls.push({ url: String(url), body: init?.body })
  return { ok: true, status: 200, text: async () => '{"ok":true}' }
}

let bridgeResult = await call(IM_CONNECTIONS, {
  method: 'POST',
  body: { action: 'create', platform: 'generic', label: 'bridge', url: 'https://hook.example/bridge' },
})
const bridgeId = bridgeResult.body.connection.id
check(bridgeResult.body.connection.sessionId === null, 'new connection starts unbound')

const agentsList = (await call('/api/chiron/im/agents')).body
check(agentsList.agents.length === 1 && agentsList.agents[0].id === 's1', 'live agents are listed for binding')

check((await call(IM_CONNECTIONS, { method: 'POST', body: { action: 'bind', id: bridgeId, sessionId: 'nope' } })).status === 409, 'binding to a dead session is refused')
bridgeResult = await call(IM_CONNECTIONS, { method: 'POST', body: { action: 'bind', id: bridgeId, sessionId: 's1' } })
check(bridgeResult.body.connection.sessionId === 's1', 'connection bound to a live session')

const bridgeToken = bridgeResult.body.connection.inboundToken
const inboundResult = await inbound(bridgeToken, { text: '你好，机器人' })
check(inboundResult.body.bridged === true, 'inbound on a bound connection is bridged to the agent')

await new Promise((resolve) => setTimeout(resolve, 60))
check(ctx.agentCalls.length === 1, 'the agent received exactly one followup')
check(ctx.agentCalls[0]?.content?.[0]?.text === '你好，机器人', 'followup carries the inbound text')
check(ctx.agentCalls[0]?.source?.kind === 'user', 'followup is attributed to the user')

const reply = webhookCalls.find((entry) => entry.url.includes('hook.example'))
check(Boolean(reply), 'the assistant reply was sent back to the webhook')
check(String(reply?.body ?? '').includes('来自 Agent 的回复'), 'reply body carries the assistant text')

globalThis.fetch = originalFetch

/* ------------------------------------- 5d. bind codes, dedupe and rate limits */

const codeResult = await call(IM_CONNECTIONS, { method: 'POST', body: { action: 'bind-code', id: bridgeId, sessionId: 's1' } })
check(/^\d{6}$/.test(codeResult.body.code ?? ''), 'bind code issued as six digits')
check((await call(IM_CONNECTIONS, { method: 'POST', body: { action: 'bind-code', id: bridgeId, sessionId: 'dead' } })).status === 409, 'bind code refused for a dead session')
const autoCreated = await call(IM_CONNECTIONS, { method: 'POST', body: { action: 'bind-code', id: bridgeId, sessionId: '' } })
check(/^\d{6}$/.test(autoCreated.body.code ?? ''), 'bind code auto-creates a session when none is selected')
check(String(autoCreated.body.sessionId ?? '').startsWith('session-'), 'auto-created session id is returned')
check(ctx.createdSessions.length === 1, 'agentLoop.create was called once for the auto-created session')
check(typeof ctx.createdSessions[0]?.meta?.cwd === 'string', 'auto-created session carries a cwd')

const badCode = await inbound(bridgeToken, { text: '/bind 000000', chatId: 'chat-a' })
check(/无效|过期/.test(badCode.body.command ?? ''), 'wrong bind code is rejected')

const goodCode = await inbound(bridgeToken, { text: `/bind ${codeResult.body.code}`, chatId: 'chat-a' })
check(/已绑定/.test(goodCode.body.command ?? ''), 'correct bind code binds the chat')
check((await inbound(bridgeToken, { text: `/bind ${codeResult.body.code}`, chatId: 'chat-b' })).body.command?.includes('无效'), 'a burnt code cannot bind a second chat')

const bridgeToken2 = bridgeToken
const beforeChatMessage = ctx.agentCalls.length
const chatMessage = await inbound(bridgeToken2, { text: '绑定后的消息', chatId: 'chat-a' })
check(chatMessage.body.bridged === true, 'a bound chat is bridged without a connection-level session')
await new Promise((resolve) => setTimeout(resolve, 60))
check(ctx.agentCalls.length === beforeChatMessage + 1, 'the bound chat reached the agent')

const duplicate = await inbound(bridgeToken2, { text: '重复事件', chatId: 'chat-a', eventId: 'evt-1' })
const duplicateAgain = await inbound(bridgeToken2, { text: '重复事件', chatId: 'chat-a', eventId: 'evt-1' })
check(duplicate.body.bridged === true && duplicateAgain.body.duplicate === true, 'the same event id is processed once')

let limited = false
for (let index = 0; index < 30; index += 1) {
  const attempt = await inbound(bridgeToken2, { text: `spam ${index}`, chatId: 'chat-flood' })
  if (attempt.status === 429) {
    limited = true
    break
  }
}
check(limited, 'a chat flooding the webhook is rate limited')

const unboundText = await inbound(bridgeToken2, { text: '/unbind', chatId: 'chat-a' })
check(/解除/.test(unboundText.body.command ?? ''), '/unbind clears the chat binding')

/* ------------------------------------------------------------- 5b. qq bot */

check(
  (await call(IM_CONNECTIONS, { method: 'POST', body: { action: 'create', platform: 'qq', label: 'q', url: 'https://x' } })).status === 400,
  'qq connection requires appId',
)
let qqResult = await call(IM_CONNECTIONS, {
  method: 'POST',
  body: { action: 'create', platform: 'qq', label: 'qq-bot', appId: '102000000', secret: 'qq-secret', sandbox: true },
})
check(qqResult.status === 200 && qqResult.body.connection.appId === '102000000', 'qq connection created with appId')
check(qqResult.body.connection.sandbox === true, 'qq sandbox flag stored')
check(qqResult.body.connection.hasSecret === true, 'qq connection reports a stored secret')
check(!JSON.stringify(qqResult.body).includes('qq-secret'), 'qq connection view never returns the secret')
const qqConnections = await fs.readFile(path.join(home, 'dsh-chiron', 'im', 'connections.json'), 'utf8')
check(!qqConnections.includes('qq-secret'), 'connections.json holds no qq appSecret')
check([...records.keys()].some((key) => key.startsWith('dsh-chiron-im/')), 'qq appSecret stored as a credential record')

const qqId = qqResult.body.connection.id
check((await call(IM_CONNECTIONS, { method: 'POST', body: { action: 'delete', id: qqId } })).status === 200, 'qq connection deleted')
check(![...records.keys()].some((key) => key.endsWith(qqId)), 'deleting a qq connection removes its credential record')

/* --------------------------------------------------------------- 6. cleanup */

check((await call(FEATURES, { method: 'POST', body: { id: 'credentials', enabled: false } })).body.features.credentials.mounted === false, 'credentials can be turned off')
check(!routes.has(CREDS), 'credentials route gone after disabling')

await fs.rm(home, { recursive: true, force: true })
console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
if (failures > 0) process.exitCode = 1

/* ------------------------------------------------------------- tiny helpers */

function Readable(payload) {
  return NodeReadable.from([Buffer.from(JSON.stringify(payload))])
}

function captureResponse() {
  const chunks = []
  const res = {
    statusCode: 200,
    writeHead(status) {
      this.statusCode = status
      return this
    },
    write(chunk) {
      if (chunk) chunks.push(Buffer.from(chunk))
      return true
    },
    end(chunk) {
      if (chunk) chunks.push(Buffer.from(chunk))
    },
  }
  return {
    res,
    result() {
      const text = Buffer.concat(chunks).toString('utf8')
      return { status: res.statusCode, body: text ? JSON.parse(text) : undefined }
    },
  }
}
