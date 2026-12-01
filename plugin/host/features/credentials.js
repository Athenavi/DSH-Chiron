/**
 * Feature: Git credentials.
 *
 * Metadata (host, kind, label, bindings, fingerprint) lives in a JSON document;
 * secret values live in `ctx.credentials` records keyed `<owner>/<id>`. No route
 * and no command ever returns a secret, and no Agent tool is registered for
 * credential management — the model cannot read, write, or rotate a secret.
 */

import crypto from 'node:crypto'
import path from 'node:path'

import { homeDir, readJson, writeJson, ids } from '../store.js'
import { API_BASE, readJson as readBody, fail, json, safeSegment } from '../http.js'

const OWNER = 'dsh-chiron-credentials'
const PEPPER_ID = '__pepper'
const KINDS = new Set(['https-token', 'https-basic', 'ssh-key'])
const HOST_PATTERN = /^[a-z0-9][a-z0-9.-]*(:\d{2,5})?$/i

const file = () => path.join(homeDir(), 'credentials', 'entries.json')

async function readEntries() {
  const document = await readJson(file(), { version: 1, entries: [] })
  return Array.isArray(document?.entries) ? document.entries : []
}

async function writeEntries(entries) {
  await writeJson(file(), { version: 1, entries })
}

async function pepper(ctx) {
  const key = `${OWNER}/${PEPPER_ID}`
  const existing = await ctx.credentials.readRecord(key)
  if (existing?.payload?.pepper) return existing.payload.pepper
  const next = crypto.randomBytes(32).toString('hex')
  await ctx.credentials.modifyRecord(key, async () => ({ kind: 'grant', payload: { pepper: next } }))
  return next
}

async function fingerprint(ctx, secret) {
  return crypto.createHmac('sha256', await pepper(ctx)).update(secret).digest('hex').slice(0, 16)
}

function normalize(body) {
  const host = String(body?.host ?? '').trim().toLowerCase()
  if (!HOST_PATTERN.test(host)) return { error: 'host must be a bare hostname with an optional port' }
  const kind = String(body?.kind ?? 'https-token')
  if (!KINDS.has(kind)) return { error: `kind must be one of ${[...KINDS].join(', ')}` }
  const label = safeSegment(body?.label || host, 'label')
  if (label.error) return label
  const username = String(body?.username ?? '').trim()
  if (kind === 'https-basic' && !username) return { error: 'https-basic requires a username' }
  if (username && /[\\/\u0000-\u001f]/.test(username)) return { error: 'username contains invalid characters' }
  const projects = Array.isArray(body?.projects)
    ? body.projects.map((value) => String(value).trim()).filter(Boolean).slice(0, 64)
    : []
  return { host, kind, label: label.value, username, projects }
}

function view(entry, described) {
  return {
    id: entry.id,
    host: entry.host,
    kind: entry.kind,
    label: entry.label,
    username: entry.username ?? '',
    projects: entry.projects ?? [],
    fingerprint: entry.fingerprint ?? '',
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    hasSecret: described?.configured === true,
  }
}

async function list(ctx) {
  const entries = await readEntries()
  const views = []
  for (const entry of entries) {
    let described
    try {
      described = await ctx.credentials.describeRecord(`${OWNER}/${entry.id}`)
    } catch {
      described = undefined
    }
    views.push(view(entry, described))
  }
  return views
}

async function createEntry(ctx, body) {
  const input = normalize(body)
  if (input.error) return fail(input.error)
  const now = new Date().toISOString()
  const entries = await readEntries()
  const entry = { id: ids.next('cred-'), ...input, fingerprint: '', createdAt: now, updatedAt: now }
  entries.push(entry)
  await writeEntries(entries)
  return json({ entry: view(entry, undefined) })
}

async function updateEntry(ctx, body) {
  const id = String(body?.id ?? '')
  const entries = await readEntries()
  const index = entries.findIndex((entry) => entry.id === id)
  if (index < 0) return fail('unknown credential id', 404)
  const input = normalize({ ...entries[index], ...body })
  if (input.error) return fail(input.error)
  entries[index] = { ...entries[index], ...input, updatedAt: new Date().toISOString() }
  await writeEntries(entries)
  return json({ entry: view(entries[index], undefined) })
}

async function setSecret(ctx, body) {
  const id = String(body?.id ?? '')
  const secret = String(body?.secret ?? '')
  if (!secret) return fail('secret must not be empty')
  const entries = await readEntries()
  const entry = entries.find((item) => item.id === id)
  if (!entry) return fail('unknown credential id', 404)
  await ctx.credentials.modifyRecord(`${OWNER}/${id}`, async () => ({
    kind: 'api-key',
    payload: { secret },
  }))
  entry.fingerprint = await fingerprint(ctx, secret)
  entry.updatedAt = new Date().toISOString()
  await writeEntries(entries)
  return json({ ok: true, fingerprint: entry.fingerprint })
}

async function deleteEntry(ctx, body) {
  const id = String(body?.id ?? '')
  const entries = await readEntries()
  const next = entries.filter((entry) => entry.id !== id)
  if (next.length === entries.length) return fail('unknown credential id', 404)
  try {
    await ctx.credentials.deleteRecord(`${OWNER}/${id}`)
  } catch {
    /* a missing record is a valid outcome */
  }
  await writeEntries(next)
  return json({ ok: true })
}

export function createCredentialsFeature(ctx) {
  return {
    id: 'credentials',
    label: 'Git 凭据',
    routes: [
      {
        path: `${API_BASE}/credentials/entries`,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          if (request.method === 'GET') return json({ entries: await list(ctx) })
          const body = await readBody(request)
          const action = String(body?.action ?? 'create')
          if (action === 'create') return createEntry(ctx, body)
          if (action === 'update') return updateEntry(ctx, body)
          if (action === 'secret') return setSecret(ctx, body)
          if (action === 'delete') return deleteEntry(ctx, body)
          return fail(`unknown action: ${action}`)
        },
      },
    ],
    commands: [
      {
        name: 'git-cred',
        description: 'List Git credential entries (never prints a secret).',
        input: { hint: '[list]' },
        handler: async () => {
          const views = await list(ctx)
          if (views.length === 0) return { kind: 'success', text: 'no Git credential entries' }
          return {
            kind: 'success',
            text: views
              .map((item) => {
                const secret = item.hasSecret ? `secret ${item.fingerprint || 'set'}` : 'no secret'
                const bound = item.projects.length ? `${item.projects.length} project(s)` : 'unbound'
                return `${item.host} [${item.kind}] ${item.label} — ${secret}, ${bound}`
              })
              .join('\n'),
          }
        },
      },
    ],
  }
}
