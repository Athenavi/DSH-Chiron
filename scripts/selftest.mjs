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
// MED-06: the media vault needs an account credential to derive its KEK.
const accountRecord = {
  kind: 'api-key',
  payload: { version: 1, token: 'a'.repeat(64), issuer: 'https://api.deepseek.com' },
}
records.set('deepseek-account-platform/default', accountRecord)
records.set('deepseek-account-platform/device', { kind: 'device', payload: { id: 'device-0000-1111-2222' } })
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

/* -------------------------------------------------------------- 1. defaults */

let status = (await call(FEATURES)).body
check(status.features.credentials.enabled === true && status.features.credentials.mounted === true, 'credentials on by default')
check(status.features.media.enabled === true && status.features.media.mounted === true, 'media on by default')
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

status = (await call(FEATURES, { method: 'POST', body: { id: 'media', enabled: false } })).body
check(status.features.media.mounted === false, 'toggling media off unmounts it')
check(!routes.has(TREE), 'media route disappears after disabling')
check(!commands.has('chiron-media'), 'media command disappears after disabling')

status = (await call(FEATURES, { method: 'POST', body: { id: 'media', enabled: true } })).body
check(status.features.media.mounted === true && routes.has(TREE), 'media can be re-enabled')

const persisted = JSON.parse(await fs.readFile(path.join(home, 'dsh-chiron', 'settings.json'), 'utf8'))
check(persisted.features.media === true, 'toggle state persists to settings.json')

check((await call(FEATURES, { method: 'POST', body: { id: 'nope', enabled: true } })).status === 400, 'unknown feature rejected')
check((await call(FEATURES, { method: 'POST', body: { id: 'media', enabled: 'yes' } })).status === 400, 'non-boolean toggle rejected')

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

/* ------------------------------------------- 4c. account binding + recovery */

const MEDIA_STATUS = '/api/chiron/media/status'
const RECOVERY_EXPORT = '/api/chiron/media/recovery/export'
const RECOVERY_IMPORT = '/api/chiron/media/recovery/import'

let mediaStatus = (await call(MEDIA_STATUS)).body
check(mediaStatus.locked === false, 'vault unlocks while the account credential exists')
check(typeof mediaStatus.binding?.issuerHash === 'string' && mediaStatus.binding.issuerHash.length === 16, 'binding records an issuer hash')
check(mediaStatus.binding?.deviceId === 'device-0000-1111-2222', 'binding records the device id')

const keystore = JSON.parse(await fs.readFile(path.join(home, 'dsh-chiron', 'media', 'keystore.json'), 'utf8'))
check(keystore.version === 2 && keystore.wrapped?.ciphertext, 'keystore is wrapped at version 2')
check(keystore.master === undefined, 'keystore no longer stores a plaintext master key')

// Signed out: the account record disappears, so the vault must lock.
records.delete('deepseek-account-platform/default')
const lockedUpload = await call(UPLOAD, { method: 'POST', body: { name: 'locked.txt', mime: 'text/plain', data: Buffer.from('x').toString('base64') } })
check(lockedUpload.status === 409, 'upload is refused while signed out')
check(lockedUpload.body.code === 'MEDIA_LOCKED_OFFLINE', 'refusal carries the MEDIA_LOCKED_OFFLINE code')
check((await call(MEDIA_STATUS)).body.locked === true, 'status reports the locked vault')
check((await call(TREE)).status === 200, 'metadata stays readable while locked')

// Recovery export needs an unlocked vault, so sign back in first.
records.set('deepseek-account-platform/default', accountRecord)
await call(UPLOAD, { method: 'POST', body: { name: 'unlock-probe.txt', mime: 'text/plain', data: Buffer.from('probe').toString('base64') } })
check((await call(MEDIA_STATUS)).body.locked === false, 're-signing in unlocks the vault again')

check((await call(RECOVERY_EXPORT, { method: 'POST', body: { passphrase: 'short' } })).status === 400, 'short recovery passphrase is refused')
const exported = await call(RECOVERY_EXPORT, { method: 'POST', body: { passphrase: 'correct horse battery' } })
check(/^[A-Z2-7]{40,}$/.test(exported.body.code ?? ''), 'recovery code is base32')

// Wrong passphrase cannot open the code.
records.delete('deepseek-account-platform/default')
const wrongPass = await call(RECOVERY_IMPORT, { method: 'POST', body: { code: exported.body.code, passphrase: 'wrong passphrase' } })
check(wrongPass.status === 401, 'wrong passphrase is rejected')

const restored = await call(RECOVERY_IMPORT, { method: 'POST', body: { code: exported.body.code, passphrase: 'correct horse battery' } })
check(restored.status === 200 && restored.body.ok === true, 'recovery code restores the master key')
check(restored.body.rebound === false, 'without an account the restore stays session-only')
const offlineStatus = (await call(MEDIA_STATUS)).body
check(offlineStatus.locked === false, 'status stays unlocked after an offline recovery')
check(offlineStatus.source === 'recovery', 'status reports the recovery source')
const offlineUpload = await call(UPLOAD, { method: 'POST', body: { name: 'after-recovery.txt', mime: 'text/plain', data: Buffer.from('recovered').toString('base64') } })
check(offlineUpload.status === 200, 'upload works while unlocked by the recovery code')

// Existing blobs must still decrypt through the recovered key.
const firstItem = (await call(TREE)).body.items.find((item) => item.name === 'unlock-probe.txt')
const recoveredDownload = await call(`${DOWNLOAD}?id=${firstItem.id}`)
check(recoveredDownload.status === 200, 'recovered key decrypts an existing blob')

records.set('deepseek-account-platform/default', accountRecord)
const rebound = await call(RECOVERY_IMPORT, { method: 'POST', body: { code: exported.body.code, passphrase: 'correct horse battery' } })
check(rebound.body.rebound === true, 'importing again rebinds the vault to the account')
check((await call(MEDIA_STATUS)).body.locked === false, 'vault is unlocked after rebinding')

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
