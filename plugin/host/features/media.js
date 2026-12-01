/**
 * Feature: media library.
 *
 * Content is encrypted at rest (AES-256-GCM, one key per vault), deduplicated by
 * a keyed HMAC of the plaintext (never a bare hash, so the store cannot be
 * probed for "do you have this file?"), and organised as a real folder tree.
 * Scope is global: any session may read it through the same routes.
 *
 * Two read paths exist because the Harness can only render files that live in a
 * session workspace:
 *   - `download` returns base64 for the plugin's own UI;
 *   - `extract` writes a decrypted copy under `<cwd>/chiron-media-preview/` and
 *     returns the workspace-relative path, so the native document preview
 *     (`ctx.sidebarRight.openResource`) can render it with image/pdf/office
 *     support. The caller deletes the copy when the tab closes.
 */

import crypto from 'node:crypto'
import path from 'node:path'
import fs from 'node:fs/promises'

import { homeDir, ensureDir, readJson, writeJson, removeFile, ids } from '../store.js'
import { API_BASE, readJson as readBody, fail, json, safeSegment, clampInt } from '../http.js'

const MAX_BYTES = 32 * 1024 * 1024
const ROOT = 'root'

const mediaDir = () => path.join(homeDir(), 'media')
const keystoreFile = () => path.join(mediaDir(), 'keystore.json')
const metaFile = () => path.join(mediaDir(), 'meta.json')

const ACCOUNT_RECORD = 'deepseek-account-platform/default'
const DEVICE_RECORD = 'deepseek-account-platform/device'

/**
 * MED-06: the vault master key is wrapped by a key derived from the DeepSeek
 * account. Unwrapping therefore needs a live account credential, which is what
 * "permission follows the login" means here: signed out (or offline) leaves the
 * library locked, and the recovery code is the only way back in.
 *
 * The KEK material is the stable device id plus the account issuer, never the
 * access token: tokens rotate, and a rotating KEK would destroy the library.
 */
const vault = {
  mek: null,
  keys: null,
  locked: true,
  reason: 'not-initialised',
  binding: null,
  ready: null,
}

function kekFrom(deviceId, issuer) {
  return Buffer.from(
    crypto.hkdfSync('sha256', Buffer.from(deviceId, 'utf8'), Buffer.from(issuer, 'utf8'), 'dsh-chiron/media/v2-kek', 32),
  )
}

async function accountMaterial(ctx) {
  let account
  try {
    account = await ctx.credentials.readRecord(ACCOUNT_RECORD)
  } catch {
    account = undefined
  }
  const issuer = account?.payload?.issuer
  const token = account?.payload?.token
  if (!token || !issuer) return { locked: true, reason: 'no-account' }
  let deviceId = 'local'
  try {
    const device = await ctx.credentials.readRecord(DEVICE_RECORD)
    deviceId = String(device?.payload?.id ?? 'local')
  } catch {
    /* a missing device record falls back to the literal above */
  }
  return { locked: false, issuer, deviceId, kek: kekFrom(deviceId, issuer) }
}

function wrapKey(kek, mek) {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', kek, iv)
  cipher.setAAD(Buffer.from('dsh-chiron/media/wrap'))
  const ciphertext = Buffer.concat([cipher.update(mek), cipher.final()])
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  }
}

function unwrapKey(kek, wrapped) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', kek, Buffer.from(wrapped.iv, 'base64'))
  decipher.setAAD(Buffer.from('dsh-chiron/media/wrap'))
  decipher.setAuthTag(Buffer.from(wrapped.tag, 'base64'))
  return Buffer.concat([decipher.update(Buffer.from(wrapped.ciphertext, 'base64')), decipher.final()])
}

function applyMek(mek, source = 'account') {
  vault.mek = mek
  vault.source = source
  vault.keys = {
    enc: Buffer.from(crypto.hkdfSync('sha256', mek, Buffer.alloc(0), 'dsh-chiron/media/enc', 32)),
    dedup: Buffer.from(crypto.hkdfSync('sha256', mek, Buffer.alloc(0), 'dsh-chiron/media/dedup', 32)),
  }
  vault.locked = false
  vault.reason = null
}

function lock(reason) {
  vault.mek = null
  vault.keys = null
  vault.locked = true
  vault.reason = reason
}

/**
 * Loads (or creates) the keystore and unwraps the master key. A version-1
 * keystore is migrated in place: its plaintext master becomes the wrapped master,
 * so existing blobs stay readable without re-encryption.
 */
async function unlock(ctx) {
  await ensureDir(mediaDir())
  const document = await readJson(keystoreFile(), undefined)
  const material = await accountMaterial(ctx)

  // Already wrapped to this account: unwrap it.
  if (document?.version === 2) {
    if (material.locked) {
      vault.binding = document.binding ?? null
      lock(material.reason)
      return vault
    }
    try {
      const mek = unwrapKey(material.kek, document.wrapped)
      applyMek(mek)
      vault.binding = {
        issuerHash: crypto.createHash('sha256').update(material.issuer).digest('hex').slice(0, 16),
        deviceId: material.deviceId,
        boundAt: document.binding?.boundAt ?? new Date().toISOString(),
      }
      return vault
    } catch {
      vault.binding = document.binding ?? null
      lock('wrong-account')
      return vault
    }
  }

  // Fresh or version 1: create/migrate, which needs an account to wrap against.
  const master = document?.master ? Buffer.from(document.master, 'base64') : crypto.randomBytes(32)
  if (material.locked) {
    // Keep a v1 vault readable until the account is available again.
    if (document?.master) {
      applyMek(master)
      vault.binding = null
      return vault
    }
    lock(material.reason)
    return vault
  }
  const boundAt = document?.createdAt ?? new Date().toISOString()
  await writeJson(keystoreFile(), {
    version: 2,
    algorithm: 'aes-256-gcm',
    wrapped: wrapKey(material.kek, master),
    binding: {
      issuerHash: crypto.createHash('sha256').update(material.issuer).digest('hex').slice(0, 16),
      deviceId: material.deviceId,
      boundAt,
    },
    migratedFrom: document?.version === 1 ? 1 : undefined,
    createdAt: boundAt,
  })
  if (document?.version === 1) {
    try {
      await fs.writeFile(
        path.join(mediaDir(), 'keystore.v1.bak.json'),
        JSON.stringify(document, null, 2),
        'utf8',
      )
    } catch {
      /* a missing backup must not block the migration */
    }
  }
  applyMek(master)
  vault.binding = {
    issuerHash: crypto.createHash('sha256').update(material.issuer).digest('hex').slice(0, 16),
    deviceId: material.deviceId,
    boundAt,
  }
  return vault
}

/** Waits for the mount-time unlock, retrying when the account appears later. */
async function ensureUnlocked(ctx) {
  // Re-validate the account on every sensitive call: signing out locks the vault
  // immediately instead of leaving it open until the next restart.
  const material = await accountMaterial(ctx)
  // A vault unlocked with the recovery code is a deliberate user action and stays
  // open for this process even while signed out.
  if (vault.keys && vault.source === 'recovery') return true
  if (material.locked) {
    if (vault.keys) lock(material.reason)
    return false
  }
  if (vault.keys) return true
  if (vault.ready) await vault.ready
  if (vault.keys) return true
  vault.ready = unlock(ctx).catch(() => lock('unlock-failed'))
  await vault.ready
  return Boolean(vault.keys)
}

function lockedResponse() {
  return json(
    {
      error:
        vault.reason === 'wrong-account'
          ? '媒体库已锁定：这个密钥属于另一个 DeepSeek 账号，请用原账号登录或导入恢复码'
          : '媒体库已锁定：需要登录 DeepSeek 账号（或导入恢复码）才能解锁',
      code: 'MEDIA_LOCKED_OFFLINE',
      reason: vault.reason,
    },
    409,
  )
}

/** Throws when locked so a route can map the error to a 409. */
async function keys(ctx) {
  if (!(await ensureUnlocked(ctx))) {
    const error = new Error('media vault is locked')
    error.code = 'MEDIA_LOCKED_OFFLINE'
    throw error
  }
  return vault.keys
}

async function readMeta() {
  const document = await readJson(metaFile(), undefined)
  if (document && Array.isArray(document.folders) && Array.isArray(document.items)) return document
  return { version: 1, folders: [], items: [] }
}

async function writeMeta(meta) {
  await writeJson(metaFile(), meta)
}

function blobPath(dedupId) {
  return path.join(mediaDir(), 'blobs', dedupId.slice(0, 2), `${dedupId}.bin`)
}

function encrypt(key, plaintext, aad) {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(aad)
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext])
}

function decrypt(key, payload, aad) {
  const iv = payload.subarray(0, 12)
  const tag = payload.subarray(12, 28)
  const ciphertext = payload.subarray(28)
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAAD(aad)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

function dedupOf(dedupKey, plaintext) {
  return crypto.createHmac('sha256', dedupKey).update(plaintext).digest('hex')
}

async function tree() {
  const meta = await readMeta()
  const bytes = meta.items.reduce((total, item) => total + (item.size ?? 0), 0)
  return {
    folders: meta.folders,
    items: meta.items.map(({ dedupId, ...item }) => item),
    usage: { items: meta.items.length, bytes, blobs: new Set(meta.items.map((item) => item.dedupId)).size },
  }
}

async function createFolder(body) {
  const name = safeSegment(body?.name, 'folder name')
  if (name.error) return fail(name.error)
  const meta = await readMeta()
  const parentId = String(body?.parentId ?? ROOT)
  if (parentId !== ROOT && !meta.folders.some((folder) => folder.id === parentId)) {
    return fail('unknown parent folder', 404)
  }
  if (meta.folders.some((folder) => folder.parentId === parentId && folder.name === name.value)) {
    return fail('a folder with that name already exists here', 409)
  }
  const folder = { id: ids.next('dir-'), parentId, name: name.value, createdAt: new Date().toISOString() }
  meta.folders.push(folder)
  await writeMeta(meta)
  return json({ folder })
}

async function deleteFolder(body) {
  const id = String(body?.id ?? '')
  const meta = await readMeta()
  if (!meta.folders.some((folder) => folder.id === id)) return fail('unknown folder', 404)
  if (meta.folders.some((folder) => folder.parentId === id)) return fail('folder is not empty', 409)
  if (meta.items.some((item) => item.folderId === id)) return fail('folder is not empty', 409)
  meta.folders = meta.folders.filter((folder) => folder.id !== id)
  await writeMeta(meta)
  return json({ ok: true })
}

async function upload(ctx, body) {
  const name = safeSegment(body?.name, 'file name')
  if (name.error) return fail(name.error)
  const encoded = String(body?.data ?? '')
  if (!encoded) return fail('data must be a base64 string')
  let plaintext
  try {
    plaintext = Buffer.from(encoded, 'base64')
  } catch {
    return fail('data is not valid base64')
  }
  if (plaintext.length === 0) return fail('file is empty')
  if (plaintext.length > MAX_BYTES) return fail(`file exceeds ${MAX_BYTES} bytes`, 413)

  const meta = await readMeta()
  const folderId = String(body?.folderId ?? ROOT)
  if (folderId !== ROOT && !meta.folders.some((folder) => folder.id === folderId)) {
    return fail('unknown folder', 404)
  }
  if (meta.items.some((item) => item.folderId === folderId && item.name === name.value)) {
    return fail('a file with that name already exists here', 409)
  }

  const vault = await keys(ctx)
  const dedupId = dedupOf(vault.dedup, plaintext)
  const target = blobPath(dedupId)

  let stored = true
  try {
    await fs.access(target)
    stored = false
  } catch {
    await ensureDir(path.dirname(target))
    await fs.writeFile(target, encrypt(vault.enc, plaintext, Buffer.from(dedupId, 'utf8')))
  }

  const item = {
    id: ids.next('media-'),
    folderId,
    name: name.value,
    mime: String(body?.mime ?? 'application/octet-stream').slice(0, 120),
    size: plaintext.length,
    dedupId,
    createdAt: new Date().toISOString(),
  }
  meta.items.push(item)
  await writeMeta(meta)
  return json({ item: { ...item, dedupId: undefined }, deduplicated: !stored })
}

async function download(ctx, id) {
  const meta = await readMeta()
  const item = meta.items.find((entry) => entry.id === id)
  if (!item) return fail('unknown media item', 404)
  const vault = await keys(ctx)
  let payload
  try {
    payload = await fs.readFile(blobPath(item.dedupId))
  } catch {
    return fail('blob is missing from the vault', 410)
  }
  let plaintext
  try {
    plaintext = decrypt(vault.enc, payload, Buffer.from(item.dedupId, 'utf8'))
  } catch {
    return fail('blob failed authentication (wrong vault key or corrupted file)', 422)
  }
  return json({
    item: { id: item.id, name: item.name, mime: item.mime, size: item.size },
    data: plaintext.toString('base64'),
  })
}

/**
 * Decrypts one item into `<session cwd>/chiron-media-preview/<item>-<name>` so the
 * native preview can open it as a workspace file, and returns the relative path.
 *
 * The root must be the **session's** effective directory: the preview resolves
 * `dsh-resource://file/session/<sid>/<path>` against it, so writing anywhere else
 * produces "file does not exist" even though the copy is on disk.
 */
async function extract(ctx, body) {
  const id = String(body?.id ?? '')
  const sessionId = String(body?.sessionId ?? '')
  const meta = await readMeta()
  const item = meta.items.find((entry) => entry.id === id)
  if (!item) return fail('unknown media item', 404)

  const workingDirectory = ctx.get('workingDirectory')
  const agents = ctx.get('agents')
  let root
  let rootSource = 'default'
  if (sessionId && agents && typeof agents.get === 'function' && workingDirectory?.get) {
    try {
      const agent = agents.get(sessionId)
      if (agent?.session) {
        root = workingDirectory.get(agent.session)
        rootSource = 'session'
      }
    } catch {
      /* fall through to the default directory */
    }
  }
  if (!root) root = workingDirectory?.defaultDirectory
  if (!root) return fail('no working directory is available for the preview copy', 409)

  const vault = await keys(ctx)
  let payload
  try {
    payload = await fs.readFile(blobPath(item.dedupId))
  } catch {
    return fail('blob is missing from the vault', 410)
  }
  let plaintext
  try {
    plaintext = decrypt(vault.enc, payload, Buffer.from(item.dedupId, 'utf8'))
  } catch {
    return fail('blob failed authentication', 422)
  }

  const directory = path.join(root, 'chiron-media-preview')
  await ensureDir(directory)
  const safeName = item.name.replace(/[\\/:*?"<>|]/g, '_').slice(0, 120) || 'file'
  const fileName = `${item.id}-${safeName}`
  await fs.writeFile(path.join(directory, fileName), plaintext)
  return json({
    relPath: `chiron-media-preview/${fileName}`,
    root,
    rootSource,
    absolutePath: path.join(directory, fileName),
    name: item.name,
    mime: item.mime,
    size: plaintext.length,
  })
}

async function renameItem(body) {
  const id = String(body?.id ?? '')
  const name = safeSegment(body?.name, 'file name')
  if (name.error) return fail(name.error)
  const meta = await readMeta()
  const item = meta.items.find((entry) => entry.id === id)
  if (!item) return fail('unknown media item', 404)
  const clash = meta.items.some(
    (entry) => entry.id !== id && entry.folderId === item.folderId && entry.name === name.value,
  )
  if (clash) return fail('a file with that name already exists here', 409)
  item.name = name.value
  item.updatedAt = new Date().toISOString()
  await writeMeta(meta)
  return json({ item: { ...item, dedupId: undefined } })
}

async function deleteItem(body) {
  const id = String(body?.id ?? '')
  const meta = await readMeta()
  const item = meta.items.find((entry) => entry.id === id)
  if (!item) return fail('unknown media item', 404)
  meta.items = meta.items.filter((entry) => entry.id !== id)
  await writeMeta(meta)
  const stillReferenced = meta.items.some((entry) => entry.dedupId === item.dedupId)
  if (!stillReferenced) await removeFile(blobPath(item.dedupId))
  return json({ ok: true, blobRemoved: !stillReferenced })
}

/* ------------------------------------------------- MED-07 recovery code */

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

function base32Encode(buffer) {
  let bits = 0
  let value = 0
  let output = ''
  for (const byte of buffer) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      output += BASE32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) output += BASE32[(value << (5 - bits)) & 31]
  return output
}

function base32Decode(text) {
  const clean = String(text).replace(/=+$/, '')
  let bits = 0
  let value = 0
  const bytes = []
  for (const char of clean) {
    const index = BASE32.indexOf(char)
    if (index < 0) throw new Error('invalid base32 character')
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return Buffer.from(bytes)
}

const RECOVERY_MAGIC = Buffer.from('CHRN1')

function recoveryKey(passphrase, salt) {
  return crypto.pbkdf2Sync(String(passphrase), salt, 210_000, 32, 'sha256')
}

/** Exports the master key encrypted with a passphrase, so it survives a reinstall. */
async function exportRecovery(ctx, body) {
  if (!(await ensureUnlocked(ctx))) return lockedResponse()
  const passphrase = String(body?.passphrase ?? '')
  if (passphrase.length < 8) return fail('恢复码口令至少 8 位')
  const salt = crypto.randomBytes(16)
  const wrapped = wrapKey(recoveryKey(passphrase, salt), vault.mek)
  const payload = Buffer.concat([
    RECOVERY_MAGIC,
    salt,
    Buffer.from(wrapped.iv, 'base64'),
    Buffer.from(wrapped.tag, 'base64'),
    Buffer.from(wrapped.ciphertext, 'base64'),
  ])
  return json({ code: base32Encode(payload), binding: vault.binding, note: '请离线保存；导入时会要求同一口令' })
}

/** Restores the master key and re-wraps it against the current account. */
async function importRecovery(ctx, body) {
  const raw = String(body?.code ?? '').trim()
  if (!raw) return fail('请填写恢复码')
  const passphrase = String(body?.passphrase ?? '')
  let payload
  try {
    payload = base32Decode(raw.replace(/[\s-]/g, '').toUpperCase())
  } catch {
    return fail('恢复码格式不正确')
  }
  if (payload.length < 5 + 16 + 12 + 16 + 32 || !payload.subarray(0, 5).equals(RECOVERY_MAGIC)) {
    return fail('恢复码不完整或版本不支持')
  }
  const salt = payload.subarray(5, 21)
  const iv = payload.subarray(21, 33)
  const tag = payload.subarray(33, 49)
  const ciphertext = payload.subarray(49)
  let mek
  try {
    mek = unwrapKey(recoveryKey(passphrase, salt), {
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    })
  } catch {
    return fail('口令不正确，无法解开恢复码', 401)
  }
  applyMek(mek, 'recovery')
  const material = await accountMaterial(ctx)
  if (material.locked) {
    return json({ ok: true, rebound: false, note: '当前没有登录账号：已在本进程内解锁，登录后可再次导入以重新绑定' })
  }
  const boundAt = new Date().toISOString()
  await writeJson(keystoreFile(), {
    version: 2,
    algorithm: 'aes-256-gcm',
    wrapped: wrapKey(material.kek, mek),
    binding: {
      issuerHash: crypto.createHash('sha256').update(material.issuer).digest('hex').slice(0, 16),
      deviceId: material.deviceId,
      boundAt,
    },
    createdAt: boundAt,
  })
  vault.binding = {
    issuerHash: crypto.createHash('sha256').update(material.issuer).digest('hex').slice(0, 16),
    deviceId: material.deviceId,
    boundAt,
  }
  return json({ ok: true, rebound: true, binding: vault.binding })
}

async function mediaStatus(ctx) {
  // A recovery-code unlock is a deliberate user action: do not re-lock it just
  // because the account record is absent, or the status endpoint would silently
  // undo the recovery the operator just performed.
  if (vault.keys && vault.source !== 'recovery') {
    const material = await accountMaterial(ctx)
    if (material.locked) {
      lock(material.reason)
    }
  }
  return {
    locked: vault.locked,
    reason: vault.reason,
    source: vault.source ?? null,
    binding: vault.binding ?? null,
    accountRecord: ACCOUNT_RECORD,
  }
}

export function createMediaFeature(ctx) {
  return {
    id: 'media',
    label: '媒体库',
    setup() {
      // Unlock at mount; a locked vault keeps metadata usable and gates content.
      vault.ready = unlock(ctx).catch(() => {
        lock('unlock-failed')
      })
      return () => {
        lock('disposed')
      }
    },
    routes: [
      {
        path: `${API_BASE}/media/status`,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async () => json(await mediaStatus(ctx)),
      },
      {
        path: `${API_BASE}/media/recovery/export`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => exportRecovery(ctx, await readBody(request)),
      },
      {
        path: `${API_BASE}/media/recovery/import`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => importRecovery(ctx, await readBody(request)),
      },
      {
        path: `${API_BASE}/media/tree`,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async () => json(await tree()),
      },
      {
        path: `${API_BASE}/media/folder`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const body = await readBody(request)
          const action = String(body?.action ?? 'create')
          if (action === 'create') return createFolder(body)
          if (action === 'delete') return deleteFolder(body)
          return fail(`unknown action: ${action}`)
        },
      },
      {
        path: `${API_BASE}/media/upload`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
            try {
              return await upload(ctx, await readBody(request))
            } catch (error) {
              if (error?.code === 'MEDIA_LOCKED_OFFLINE') return lockedResponse()
              throw error
            }
          },
      },
      {
        path: `${API_BASE}/media/download`,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const url = new URL(request.url)
          try {
            return await download(ctx, String(url.searchParams.get('id') ?? ''))
          } catch (error) {
            if (error?.code === 'MEDIA_LOCKED_OFFLINE') return lockedResponse()
            throw error
          }
        },
      },
      {
        path: `${API_BASE}/media/delete`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => deleteItem(await readBody(request)),
      },
      {
        path: `${API_BASE}/media/extract`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => extract(ctx, await readBody(request)),
      },
      {
        path: `${API_BASE}/media/rename`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => renameItem(await readBody(request)),
      },
    ],
    commands: [
      {
        name: 'chiron-media',
        description: 'Show media library usage (items, bytes, blobs).',
        handler: async () => {
          const snapshot = await tree()
          return {
            kind: 'success',
            text: `${snapshot.usage.items} item(s), ${snapshot.usage.bytes} byte(s), ${snapshot.usage.blobs} blob(s), ${snapshot.folders.length} folder(s)`,
          }
        },
      },
    ],
  }
}
