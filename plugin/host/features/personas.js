/**
 * Feature: personas.
 *
 * A persona is a named system-prompt fragment plus a one-line description. One
 * persona is active at a time; the active text reaches every model step through a
 * prompt variable, so switching personas takes effect on the next assembled step
 * without reloading the plugin or editing configuration.
 *
 * Chiron kept personas server-side and resolved the prompt by id so a client could
 * never inject arbitrary text; the same split exists here: the client sends an id,
 * the Host owns the text.
 */

import path from 'node:path'

import { homeDir, readJson, writeJson, ids } from '../store.js'
import { API_BASE, readJson as readBody, fail, json, safeSegment } from '../http.js'

const NAME_LIMIT = 60
const PROMPT_LIMIT = 8000

const file = () => path.join(homeDir(), 'personas', 'personas.json')

/** In-memory mirror read by the prompt variable on every assembly. */
const state = { activeId: null, personas: [] }

async function load() {
  const document = await readJson(file(), { version: 1, activeId: null, personas: [] })
  state.activeId = typeof document?.activeId === 'string' ? document.activeId : null
  state.personas = Array.isArray(document?.personas) ? document.personas : []
  return state
}

async function persist(next) {
  state.activeId = next.activeId ?? null
  state.personas = Array.isArray(next.personas) ? next.personas : []
  await writeJson(file(), { version: 1, activeId: state.activeId, personas: state.personas })
}

function activePersona() {
  if (!state.activeId) return undefined
  return state.personas.find((persona) => persona.id === state.activeId)
}

function activeText() {
  const persona = activePersona()
  return persona?.prompt?.trim() ? persona.prompt.trim() : ''
}

function view() {
  return {
    activeId: state.activeId,
    activeName: activePersona()?.name ?? null,
    personas: state.personas.map(({ prompt, ...rest }) => ({ ...rest, promptChars: prompt?.length ?? 0 })),
  }
}

function normalize(body, existing) {
  const name = safeSegment(body?.name ?? existing?.name, 'name')
  if (name.error) return { error: name.error }
  if (name.value.length > NAME_LIMIT) return { error: `name exceeds ${NAME_LIMIT} characters` }
  const prompt = String(body?.prompt ?? existing?.prompt ?? '')
  if (prompt.length > PROMPT_LIMIT) return { error: `prompt exceeds ${PROMPT_LIMIT} characters` }
  const description = String(body?.description ?? existing?.description ?? '').slice(0, 200)
  return { name: name.value, prompt, description }
}

async function create(body) {
  const input = normalize(body, undefined)
  if (input.error) return fail(input.error)
  const now = new Date().toISOString()
  const persona = { id: ids.next('persona-'), ...input, createdAt: now, updatedAt: now }
  const next = { activeId: state.activeId, personas: [...state.personas, persona] }
  await persist(next)
  return json({ persona: { ...persona, prompt: undefined }, view: view() })
}

async function update(body) {
  const id = String(body?.id ?? '')
  const index = state.personas.findIndex((persona) => persona.id === id)
  if (index < 0) return fail('unknown persona id', 404)
  const input = normalize(body, state.personas[index])
  if (input.error) return fail(input.error)
  const personas = state.personas.slice()
  personas[index] = { ...personas[index], ...input, updatedAt: new Date().toISOString() }
  await persist({ activeId: state.activeId, personas })
  return json({ view: view() })
}

async function remove(body) {
  const id = String(body?.id ?? '')
  const personas = state.personas.filter((persona) => persona.id !== id)
  if (personas.length === state.personas.length) return fail('unknown persona id', 404)
  await persist({ activeId: state.activeId === id ? null : state.activeId, personas })
  return json({ view: view() })
}

async function activate(body) {
  const id = body?.id === null ? null : String(body?.id ?? '')
  if (id !== null && !state.personas.some((persona) => persona.id === id)) {
    return fail('unknown persona id', 404)
  }
  await persist({ activeId: id, personas: state.personas })
  return json({ view: view() })
}

function readOne(id) {
  const persona = state.personas.find((entry) => entry.id === id)
  if (!persona) return fail('unknown persona id', 404)
  return json({ persona })
}

export function createPersonasFeature(ctx) {
  return {
    id: 'personas',
    label: '人格',
    /**
     * Prompt plumbing: a variable carries the active text and one section
     * interpolates it, so activation changes the next assembly without
     * re-registering anything.
     */
    setup() {
      const disposers = []
      const systemPrompt = ctx.get('systemPrompt')
      if (systemPrompt && typeof systemPrompt.variable === 'function') {
        disposers.push(systemPrompt.variable('chiron_persona', () => activeText()))
        disposers.push(
          systemPrompt.section({
            name: 'chiron:persona',
            order: 500,
            text: '{{chiron_persona}}',
          }),
        )
      }
      return () => {
        for (const dispose of disposers.reverse()) {
          try {
            if (typeof dispose === 'function') dispose()
          } catch {
            /* disposal must not throw */
          }
        }
      }
    },
    routes: [
      {
        path: `${API_BASE}/personas`,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          if (request.method === 'GET') return json(view())
          const body = await readBody(request)
          const action = String(body?.action ?? '')
          if (action === 'create') return create(body)
          if (action === 'update') return update(body)
          if (action === 'delete') return remove(body)
          if (action === 'activate') return activate(body)
          if (action === 'read') return readOne(String(body?.id ?? ''))
          return fail(`unknown action: ${action}`)
        },
      },
    ],
    commands: [
      {
        name: 'persona',
        description: 'List personas, or switch the active one.',
        input: { hint: '[list|use <id>|off]' },
        handler: async ({ rawInput }) => {
          const parts = String(rawInput ?? '').trim().split(/\s+/).filter(Boolean)
          if (parts.length === 0 || parts[0] === 'list') {
            if (state.personas.length === 0) return { kind: 'success', text: 'no personas yet' }
            return {
              kind: 'success',
              text: state.personas
                .map((persona) => `${persona.id === state.activeId ? '*' : ' '} ${persona.id}  ${persona.name}`)
                .join('\n'),
            }
          }
          if (parts[0] === 'off') {
            await persist({ activeId: null, personas: state.personas })
            return { kind: 'success', text: 'persona cleared' }
          }
          if (parts[0] === 'use' && parts[1]) {
            const hit = state.personas.find((persona) => persona.id === parts[1] || persona.name === parts[1])
            if (!hit) return { kind: 'error', text: `unknown persona: ${parts[1]}` }
            await persist({ activeId: hit.id, personas: state.personas })
            return { kind: 'success', text: `persona: ${hit.name}` }
          }
          return { kind: 'error', text: 'usage: /persona [list|use <id|name>|off]' }
        },
      },
    ],
  }
}

/** Called by the feature registry before routes mount so the cache is warm. */
export async function primePersonas() {
  await load()
}

export { state as personaState, activeText as activePersonaText }
