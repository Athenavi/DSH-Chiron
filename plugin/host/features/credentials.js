/**
 * Feature: Git credentials + controlled push.
 *
 * Metadata (host, kind, label, bindings, fingerprint) lives in a JSON document;
 * secret values live in `ctx.credentials` records keyed `<owner>/<id>`. No route
 * ever returns a secret.
 *
 * Push is the one place a secret becomes usable. It is exposed to the agent as
 * the `git_push` tool and to people as `/git-push`, both through the same Host
 * method: the remote host must match a bound credential, the remote URL comes
 * from the repository (never from the caller), force/tag pushes are not offered,
 * and the secret only ever exists inside a throwaway askpass/key file.
 */

import crypto from 'node:crypto'
import path from 'node:path'

import fs from 'node:fs/promises'
import { homeDir, readJson, writeJson, ids, ensureDir } from '../store.js'
import { API_BASE, readJson as readBody, fail, json, safeSegment } from '../http.js'
import { splitHost, sanitizeOutput, readRemoteUrl, buildPushEnv, runGit } from '../git.js'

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

async function createEntry(body) {
  const input = normalize(body)
  if (input.error) return fail(input.error)
  const now = new Date().toISOString()
  const entries = await readEntries()
  const entry = { id: ids.next('cred-'), ...input, fingerprint: '', createdAt: now, updatedAt: now }
  entries.push(entry)
  await writeEntries(entries)
  return json({ entry: view(entry, undefined) })
}

async function updateEntry(body) {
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

/* ------------------------------------------------------------------- push */

/**
 * Resolves a credential for one repository without touching a secret.
 * Returns the entry, the secret, and what the caller needs to explain a refusal.
 */
async function resolveFor(ctx, cwd, remote) {
  const remoteResult = await readRemoteUrl(cwd, remote)
  if (remoteResult.error) return { error: `cannot read remote "${remote}": ${remoteResult.error}` }
  const parsed = splitHost(remoteResult.url)
  if (!parsed) return { error: `remote URL is not understood: ${remoteResult.url}` }

  const entries = await readEntries()
  const bound = entries.filter((entry) => entry.host === parsed.host)
  if (bound.length === 0) {
    const known = entries.map((entry) => entry.host).join(', ') || 'none'
    return { error: `no credential is bound to ${parsed.host} (bound hosts: ${known})` }
  }
  const entry = bound[0]
  const record = await ctx.credentials.readRecord(`${OWNER}/${entry.id}`)
  const secret = record?.payload?.secret
  if (!secret) return { error: `credential for ${parsed.host} has no secret; set one in the Chiron panel` }
  return { entry, secret, remoteUrl: remoteResult.url, host: parsed.host }
}

/* ------------------------------------------------------- quota + audit */

const pushAttempts = new Map()

/** One push per repository per minute, five per hour (D3 plan B). */
function consumePushQuota(cwd) {
  const now = Date.now()
  const recent = (pushAttempts.get(cwd) ?? []).filter((at) => now - at < 60 * 60 * 1000)
  if (recent.some((at) => now - at < 60 * 1000)) {
    return { ok: false, message: 'push 过于频繁：同一仓库每分钟最多 1 次，请稍后再试' }
  }
  if (recent.length >= 5) {
    return { ok: false, message: 'push 过于频繁：同一仓库每小时最多 5 次，请稍后再试' }
  }
  recent.push(now)
  pushAttempts.set(cwd, recent)
  return { ok: true }
}

async function auditPush(record) {
  try {
    const directory = await ensureDir(path.join(homeDir(), 'audit'))
    const line = JSON.stringify({ at: new Date().toISOString(), ...record })
    await fs.appendFile(path.join(directory, 'git-push.log'), `${line}\n`, 'utf8')
  } catch {
    /* auditing must not break the push */
  }
}
export async function pushWithCredential(ctx, args) {
  const cwd = String(args?.cwd ?? '').trim()
  if (!cwd) return { ok: false, message: 'cwd is required (absolute path of the repository)' }
  if (!path.isAbsolute(cwd)) return { ok: false, message: 'cwd must be an absolute path' }

  let stat
  try {
    stat = await (await import('node:fs/promises')).stat(cwd)
  } catch {
    return { ok: false, message: `directory does not exist: ${cwd}` }
  }
  if (!stat.isDirectory()) return { ok: false, message: `not a directory: ${cwd}` }

  const remote = String(args?.remote ?? 'origin').trim() || 'origin'
  if (/^[^A-Za-z0-9._-]/.test(remote) || remote.includes('://')) {
    return { ok: false, message: 'remote must be a configured remote name, not a URL' }
  }
  const branch = String(args?.branch ?? '').trim()
  if (branch && (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.startsWith('-'))) {
    return { ok: false, message: 'branch name contains unsupported characters' }
  }

  const quota = consumePushQuota(cwd)
  if (!quota.ok) {
    await auditPush({ outcome: 'rate-limited', cwd, remote })
    return { ok: false, message: quota.message }
  }

  const resolved = await resolveFor(ctx, cwd, remote)
  if (resolved.error) {
    await auditPush({ outcome: 'refused', cwd, remote, reason: resolved.error })
    return { ok: false, message: resolved.error }
  }

  const { env, cleanup } = await buildPushEnv(resolved.entry, resolved.secret)
  try {
    const status = await runGit(['status', '--porcelain=v1', '--branch'], { cwd, env, timeoutMs: 20_000 })
    const args_ = ['push', remote]
    if (branch) args_.push(branch)
    const pushed = await runGit(args_, { cwd, env, timeoutMs: 120_000 })
    const output = sanitizeOutput(`${pushed.stdout}\n${pushed.stderr}`).trim()
    await auditPush({
      outcome: pushed.code === 0 ? 'pushed' : 'failed',
      cwd,
      remote,
      branch: branch || '(current)',
      host: resolved.host,
      exitCode: pushed.code,
    })
    return {
      ok: pushed.code === 0,
      message: pushed.code === 0
        ? `pushed to ${resolved.host}${branch ? ` (${branch})` : ''}`
        : `push failed (exit ${pushed.code})`,
      host: resolved.host,
      branch: branch || '(current)',
      ahead: sanitizeOutput(status.stdout).trim().split('\n')[0] ?? '',
      output: output.slice(-4000),
      fingerprint: resolved.entry.fingerprint,
    }
  } finally {
    await cleanup()
  }
}

/* ------------------------------------------------------------------- tools */

function pushTool(ctx) {
  return {
    name: 'git_push',
    description:
      'Push a Git repository to one of its remotes using a credential stored in the Chiron Git credentials panel. The remote host must match a bound credential; force and tag pushes are not available.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['cwd'],
      properties: {
        cwd: { type: 'string', description: 'Absolute path of the repository working tree.' },
        remote: { type: 'string', description: 'Configured remote name; defaults to origin.' },
        branch: { type: 'string', description: 'Branch to push; defaults to the current branch.' },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      const result = await pushWithCredential(ctx, args)
      const lines = [result.message]
      if (result.host) lines.push(`host: ${result.host}`)
      if (result.ahead) lines.push(`branch: ${result.ahead}`)
      if (result.fingerprint) lines.push(`credential: ${result.fingerprint}`)
      if (result.output) lines.push('---', result.output)
      return lines.join('\n')
    },
  }
}

/* ----------------------------------------------------------------- feature */

export function createCredentialsFeature(ctx, runtime) {
  const toolsEnabled = runtime?.settings?.()?.tools?.gitPush === true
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
          if (action === 'create') return createEntry(body)
          if (action === 'update') return updateEntry(body)
          if (action === 'secret') return setSecret(ctx, body)
          if (action === 'delete') return deleteEntry(ctx, body)
          return fail(`unknown action: ${action}`)
        },
      },
      {
        path: `${API_BASE}/credentials/push`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const body = await readBody(request)
          const result = await pushWithCredential(ctx, body)
          return json(result, result.ok ? 200 : 400)
        },
      },
    ],
    tools: toolsEnabled ? [pushTool(ctx)] : [],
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
      {
        name: 'git-push',
        description: 'Push a repository using a stored credential.',
        input: { hint: '<absolute repo path> [remote] [branch]' },
        handler: async ({ rawInput }) => {
          const parts = String(rawInput ?? '').trim().split(/\s+/).filter(Boolean)
          if (parts.length === 0) {
            return { kind: 'error', text: 'usage: /git-push <absolute repo path> [remote] [branch]' }
          }
          const result = await pushWithCredential(ctx, { cwd: parts[0], remote: parts[1], branch: parts[2] })
          const lines = [result.message]
          if (result.host) lines.push(`host: ${result.host}`)
          if (result.output) lines.push('---', result.output)
          return { kind: result.ok ? 'success' : 'error', text: lines.join('\n') }
        },
      },
    ],
  }
}
