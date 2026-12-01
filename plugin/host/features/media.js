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

async function keys() {
  await ensureDir(mediaDir())
  const document = await readJson(keystoreFile(), undefined)
  let master = document?.master ? Buffer.from(document.master, 'base64') : undefined
  if (!master || master.length !== 32) {
    master = crypto.randomBytes(32)
    await writeJson(keystoreFile(), {
      version: 1,
      algorithm: 'aes-256-gcm',
      master: master.toString('base64'),
      createdAt: new Date().toISOString(),
    })
  }
  return {
    enc: Buffer.from(crypto.hkdfSync('sha256', master, Buffer.alloc(0), 'dsh-chiron/media/enc', 32)),
    dedup: Buffer.from(crypto.hkdfSync('sha256', master, Buffer.alloc(0), 'dsh-chiron/media/dedup', 32)),
  }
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

async function upload(body) {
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

  const vault = await keys()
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

async function download(id) {
  const meta = await readMeta()
  const item = meta.items.find((entry) => entry.id === id)
  if (!item) return fail('unknown media item', 404)
  const vault = await keys()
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

  const vault = await keys()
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

export function createMediaFeature(ctx) {
  return {
    id: 'media',
    label: '媒体库',
    routes: [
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
        fetch: async (request) => upload(await readBody(request)),
      },
      {
        path: `${API_BASE}/media/download`,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const url = new URL(request.url)
          return download(String(url.searchParams.get('id') ?? ''))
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
