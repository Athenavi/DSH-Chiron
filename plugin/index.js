/**
 * dsh-chiron — Host half.
 *
 * One bundle, three independently toggleable features. Toggling is live: the
 * control route disposes a feature's routes, commands and listeners and mounts
 * them again without restarting the Host. The enabled set persists in
 * `<DSH_HOME>/dsh-chiron/settings.json`, not in the profile patch, so a user can
 * flip features from the Settings page and keep the profile file untouched.
 *
 * Constraints measured on this installation:
 *   profile-linked bundles cannot import `@deepseek-ai/*`, so this bundle uses
 *   only `ctx.get(service)` and plain strings; the Client channel is
 *   `ctx.connection.fetch.register` with paths under `/api`, which the
 *   connection layer authenticates before dispatch.
 */

import path from 'node:path'

import { homeDir, readJson, writeJson } from './host/store.js'
import { API_BASE, json, readJson as readBody, fail } from './host/http.js'
import { createCredentialsFeature } from './host/features/credentials.js'
import { createMediaFeature } from './host/features/media.js'
import { createImFeature } from './host/features/im.js'
import { createPersonasFeature, primePersonas } from './host/features/personas.js'

export const name = 'chiron'
export const inject = [
  'connection',
  'commands',
  'credentials',
  'webServer',
  'tools',
  'agents',
  'agentLoop',
  'systemPrompt',
  'workingDirectory',
  'sessions',
]

const FEATURES = {
  personas: { label: '人格', create: createPersonasFeature },
  credentials: { label: 'Git 凭据', create: createCredentialsFeature },
  media: { label: '媒体库', create: createMediaFeature },
  im: { label: 'IM 机器人', create: createImFeature },
}

const DEFAULTS = { version: 1, features: { personas: true, credentials: true, media: true, im: false }, tools: { gitPush: false } }

const settingsFile = () => path.join(homeDir(), 'settings.json')

function normalizeSettings(raw) {
  const features = {}
  for (const id of Object.keys(FEATURES)) {
    const value = raw?.features?.[id]
    features[id] = typeof value === 'boolean' ? value : DEFAULTS.features[id]
  }
  // D3 plan B: model-facing tools are opt-in; see docs/D3-git-push-exposure.md
  const gitPush = raw?.tools?.gitPush
  const tools = { gitPush: typeof gitPush === 'boolean' ? gitPush : DEFAULTS.tools.gitPush }
  return { version: 1, features, tools }
}

function safeDispose(dispose) {
  try {
    const result = typeof dispose === 'function' ? dispose() : undefined
    if (result && typeof result.catch === 'function') result.catch(() => {})
  } catch {
    /* disposal must never throw */
  }
}

export function apply(ctx) {
  const state = {
    settings: normalizeSettings(undefined),
    mounted: new Map(),
    errors: {},
    ready: false,
  }

  const mount = (id) => {
    if (state.mounted.has(id)) return
    const definition = FEATURES[id]
    if (!definition) return
    const feature = definition.create(ctx, { settings: () => state.settings })
    const disposers = []
    try {
      for (const route of feature.routes ?? []) {
        disposers.push(ctx.connection.fetch.register(route))
      }
      if (typeof feature.setup === 'function') {
        const dispose = feature.setup()
        if (typeof dispose === 'function') disposers.push(dispose)
      }
      for (const command of feature.commands ?? []) {
        disposers.push(ctx.commands.register(command))
      }
      for (const tool of feature.tools ?? []) {
        disposers.push(ctx.tools.register(tool))
      }
      if (feature.listener) {
        disposers.push(
          ctx.webServer.register({
            kind: 'exact',
            path: feature.listener.path,
            handler: feature.listener.handler,
          }),
        )
      }
      state.mounted.set(id, disposers)
      delete state.errors[id]
    } catch (error) {
      for (const dispose of disposers.splice(0)) safeDispose(dispose)
      state.errors[id] = String(error?.message ?? error)
      console.error(`[dsh-chiron] feature ${id} failed to mount: ${state.errors[id]}`)
    }
  }

  const unmount = (id) => {
    const disposers = state.mounted.get(id)
    if (!disposers) return
    for (const dispose of disposers.splice(0)) safeDispose(dispose)
    state.mounted.delete(id)
  }

  const reconcile = () => {
    for (const id of Object.keys(FEATURES)) {
      if (state.settings.features[id]) mount(id)
      else unmount(id)
    }
  }

  const status = () => ({
    ready: state.ready,
    tools: { ...state.settings.tools },
    features: Object.fromEntries(
      Object.entries(FEATURES).map(([id, definition]) => [
        id,
        {
          label: definition.label,
          enabled: Boolean(state.settings.features[id]),
          mounted: state.mounted.has(id),
          error: state.errors[id] ?? null,
        },
      ]),
    ),
  })

  const controlRoutes = [
    {
      path: `${API_BASE}/features`,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        if (request.method === 'GET') return json(status())
        const body = await readBody(request)
        const id = String(body?.id ?? '')
        if (!FEATURES[id]) return fail('unknown feature')
        if (typeof body?.enabled !== 'boolean') return fail('enabled must be a boolean')
        state.settings.features[id] = body.enabled
        await writeJson(settingsFile(), state.settings)
        reconcile()
        return json(status())
      },
    },
    {
      path: `${API_BASE}/status`,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => json(status()),
    },
    {
      // Model-facing tool switches (D3 plan B). Remounting the owning feature is
      // what actually adds or removes the tool registration.
      path: `${API_BASE}/options`,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        if (request.method === 'GET') return json({ tools: { ...state.settings.tools } })
        const body = await readBody(request)
        const key = String(body?.key ?? '')
        if (key !== 'gitPush') return fail('unknown option')
        if (typeof body?.value !== 'boolean') return fail('value must be a boolean')
        state.settings.tools.gitPush = body.value
        await writeJson(settingsFile(), state.settings)
        unmount('credentials')
        reconcile()
        return json({ tools: { ...state.settings.tools } })
      },
    },
    {
      path: `${API_BASE}/client-hello`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        let body
        try {
          body = await readBody(request)
        } catch {
          body = undefined
        }
        await writeJson(path.join(homeDir(), 'client.json'), {
          at: new Date().toISOString(),
          revision: String(body?.revision ?? ''),
          slots: Array.isArray(body?.slots) ? body.slots : [],
          userAgent: String(body?.userAgent ?? '').slice(0, 200),
        })
        return json({ ok: true })
      },
    },
    {
      path: `${API_BASE}/client-note`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        let body
        try {
          body = await readBody(request)
        } catch {
          body = undefined
        }
        const file = path.join(homeDir(), 'client-notes.json')
        let notes = []
        try {
          const existing = await readJson(file, undefined)
          if (Array.isArray(existing?.notes)) notes = existing.notes
        } catch {
          notes = []
        }
        notes.push({ at: new Date().toISOString(), ...(body ?? {}) })
        await writeJson(file, { version: 1, notes: notes.slice(-50) })
        return json({ ok: true })
      },
    },
  ]

  for (const route of controlRoutes) {
    try {
      ctx.connection.fetch.register(route)
    } catch (error) {
      console.error(`[dsh-chiron] control route ${route.path} failed: ${error?.message ?? error}`)
    }
  }

  ctx.commands.register({
    name: 'chiron',
    description: 'Show dsh-chiron feature state.',
    handler: async () => {
      const snapshot = status()
      const lines = Object.entries(snapshot.features).map(([id, info]) => {
        const mounted = info.mounted ? '' : ' (not mounted)'
        const problem = info.error ? ` — ${info.error}` : ''
        return `${info.label} (${id}): ${info.enabled ? 'on' : 'off'}${mounted}${problem}`
      })
      return { kind: 'success', text: lines.join('\n') }
    },
  })

  void (async () => {
    try {
      await primePersonas()
    } catch {
      /* a broken persona file must not stop the other features */
    }
    try {
      state.settings = normalizeSettings(await readJson(settingsFile(), undefined))
    } catch {
      state.settings = normalizeSettings(undefined)
    }
    state.ready = true
    reconcile()
    const diag = { at: new Date().toISOString(), mounted: [...state.mounted.keys()], errors: state.errors }
    try {
      const workingDirectory = ctx.get('workingDirectory')
      diag.defaultDirectory = workingDirectory?.defaultDirectory ?? null
      const agents = ctx.get('agents')
      if (agents && typeof agents.list === 'function' && workingDirectory?.get) {
        diag.sessions = agents.list().slice(0, 10).map((agent) => {
          try {
            return { id: agent.id ?? agent.session?.id ?? '?', dir: workingDirectory.get(agent.session) }
          } catch (error) {
            return { id: '?', dir: `error: ${error?.message ?? error}` }
          }
        })
      }
    } catch (error) {
      diag.defaultDirectory = `error: ${error?.message ?? error}`
    }
    try {
      const tools = ctx.get('tools')
      if (tools && typeof tools.schemas === 'function') {
        diag.toolSchemas = (tools.schemas() ?? []).map((schema) => schema.name ?? schema.id ?? '?')      }
    } catch (error) {
      diag.toolSchemasError = String(error?.message ?? error)
    }
    try {
      const modules = ctx.get('clientModules')
      if (modules) {
        diag.clientPath = modules.clientPath('dsh-chiron') ?? null
        const graph = modules.graph()
        const ids = []
        const collect = (value) => {
          if (!value || typeof value !== 'object') return
          if (Array.isArray(value)) {
            for (const item of value) collect(item)
            return
          }
          if (typeof value.id === 'string' && typeof value.url === 'string') ids.push(value.id)
          for (const key of Object.keys(value)) collect(value[key])
        }
        collect(graph)
        diag.clientModuleIds = [...new Set(ids)]
  try {
    const agentsService = ctx.get('agents')
    const live = typeof agentsService?.list === 'function' ? agentsService.list() : []
    diag.agentsCount = live.length
    diag.agentShapes = live.slice(0, 2).map((agent) => {
      const keys = agent && typeof agent === 'object' ? Object.keys(agent) : []
      const session = agent?.session
      return {
        keys,
        sessionKeys: session && typeof session === 'object' ? Object.keys(session) : [],
        idCandidates: {
          id: agent?.id ?? null,
          sessionId: agent?.sessionId ?? null,
          sessionIdField: session?.id ?? null,
          headerId: session?.header?.id ?? null,
        },
      }
    })
    diag.hasAgentsService = Boolean(agentsService)
    diag.hasSystemPrompt = Boolean(ctx.get('systemPrompt'))
  } catch (error) {
    diag.serviceProbeError = String(error?.message ?? error)
  }
        diag.selfPresent = ids.includes('dsh-chiron')
      } else {
        diag.clientModules = 'missing'
      }
    } catch (error) {
      diag.clientGraphError = String(error?.message ?? error)
    }
    await writeJson(path.join(homeDir(), 'state.json'), diag)
  })()

  ctx.effect(() => () => {
    for (const id of [...state.mounted.keys()]) unmount(id)
  })
}
