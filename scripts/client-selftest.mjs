/**
 * Client-half self-test: loads plugin/client.js with a stub module loader, React,
 * window and fetch, then checks that
 *   - all three entry points register (overlay / sidebar footer / settings),
 *   - the load beacon fires with the registered ids,
 *   - the panel component tree can be constructed without throwing.
 *
 * Run: node scripts/client-selftest.mjs
 */

import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientFile = path.join(here, '..', 'plugin', 'client.js')

let failures = 0
const check = (condition, message) => {
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
  if (!condition) failures += 1
}

/* ------------------------------------------------------------- stub runtime */

const vnode = (type, props) => ({ type, props })

const ReactStub = {
  createElement: (type, props, ...children) => vnode(type, { ...(props ?? {}), children }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
  useMemo: (fn) => fn(),
  useRef: (initial) => ({ current: initial }),
  Fragment: 'Fragment',
}

const registered = []
const injected = []
const beacons = []
const interactions = []

globalThis.window = {
  __ModuleLoader__: {
    load(definition) {
      globalThis.__chironModule = definition
    },
  },
  addEventListener() {},
  removeEventListener() {},
  confirm: () => true,
  navigator: { userAgent: 'node-selftest' },
}

Object.defineProperty(globalThis, 'navigator', {
  value: { userAgent: 'node-selftest' },
  configurable: true,
  writable: true,
})
globalThis.location = { origin: 'http://localhost' }
globalThis.document = { createElement: () => ({ click() {} }) }

// Minimal selection model so the markdown rebuild can be exercised.
const fakeFragment = {
  nodeType: 11,
  childNodes: [
    {
      nodeType: 1,
      tagName: 'P',
      closest: () => null,
      querySelectorAll: () => [],
      childNodes: [
        {
          nodeType: 1,
          tagName: 'STRONG',
          closest: () => null,
          querySelectorAll: () => [],
          childNodes: [{ nodeType: 3, textContent: 'bold' }],
        },
        { nodeType: 3, textContent: ' and plain' },
      ],
    },
  ],
}
globalThis.window.getSelection = () => ({
  rangeCount: 1,
  isCollapsed: false,
  getRangeAt: () => ({ cloneContents: () => fakeFragment }),
  toString: () => 'bold and plain',
})
globalThis.URL.createObjectURL = () => 'blob:stub'
globalThis.URL.revokeObjectURL = () => {}
const calls = []
globalThis.fetch = async (url, init) => {
  calls.push({ url: String(url), body: init?.body })
  if (String(url).endsWith('/client-hello')) {
    beacons.push({ url, body: JSON.parse(init.body) })
    return { ok: true, status: 200, text: async () => '{"ok":true}' }
  }
  return { ok: true, status: 200, text: async () => '{"ok":true}' }
}

const requireStub = (id) => {
  if (id === 'react') return ReactStub
  if (id === 'react-dom') return { createPortal: (node) => node }
  throw new Error(`unexpected require: ${id}`)
}

/* ------------------------------------------------------------------- import */

const moduleUrl = pathToFileURL(clientFile).href
await import(`${moduleUrl}?t=${Date.now()}`)

const definition = globalThis.__chironModule
check(Boolean(definition), 'module registers itself with the loader')
check(definition?.id === 'dsh-chiron', 'module id matches the package name')

const factory = definition.factory(requireStub)
check(typeof factory.apply === 'function', 'factory exposes apply')
check(Array.isArray(factory.inject) && factory.inject.includes('slots'), 'factory injects the slots service')

/* -------------------------------------------------------------------- apply */

const ctx = {
  slots: {
    inject(slot, callback) {
      injected.push(slot)
      const disposer = callback()
      return typeof disposer === 'function' ? disposer : () => {}
    },
    register(options, component) {
      registered.push({ slot: options.name, id: options.id ?? options.key, component })
      return () => {}
    },
  },
  uiConversation: {
    interactions: {
      register(definition) {
        interactions.push(definition)
        return () => {}
      },
    },
  },
  get(name) {
    return ctx[name]
  },
}

factory.apply(ctx)

const SLOTS = [
  'shell.overlay',
  'sidebar.footer.action',
  'settings.section',
  'conversation.composer.dock',
  'conversation.chat.assistant-actions',
  'conversation.chat.text-interaction',
]

check(injected.length === 6, 'six slots injected')
check(SLOTS.every((slot) => injected.includes(slot)), 'injects overlay, launcher, settings, composer dock, assistant action, text interaction')
check(registered.length === 6, 'six registrations created')
check(interactions.length === 1, 'one text interaction registered')
check(interactions[0]?.id === 'chiron-media-capture', 'text interaction id matches the keyed slot')
check(registered.every((entry) => typeof entry.component === 'function'), 'each registration has a component')

await new Promise((resolve) => setTimeout(resolve, 10))
check(beacons.length === 1, 'load beacon sent once')
check(beacons[0]?.body?.slots?.length === 7, 'beacon reports six slots plus the interaction')
check(Array.isArray(beacons[0]?.body?.failures) && beacons[0].body.failures.length === 0, 'beacon reports no registration failures')

/* -------------------------------------------------- component tree construction */

const overlay = registered.find((entry) => entry.slot === 'shell.overlay')
const launcher = registered.find((entry) => entry.slot === 'sidebar.footer.action')
check(Boolean(overlay && launcher), 'overlay and launcher components found')

const overlayTree = overlay.component({})
check(overlayTree?.type === 'Fragment', 'overlay always mounts its toast host')
check(!overlayTree?.props?.children?.some?.((child) => child && child.props?.role === 'dialog'), 'closed overlay renders no dialog')

const launcherTree = launcher.component({ wide: true })
check(Boolean(launcherTree) && launcherTree.props?.title === 'Chiron', 'launcher renders a labelled button')

/* ------------------------------------------------------------------ answer save */

const saveAction = registered.find((entry) => entry.id === 'chiron-save-answer')
check(Boolean(saveAction), 'answer-save action registered')

// A snapshot shaped like the real one: nodes store → { data: { finalNode, blocks } }
const snapshot = {
  nodes: {
    values: () => [
      { data: { status: 'settled', finalNode: { messageId: 'msg-1' }, blocks: [{ kind: 'text', text: '答案是 42。' }] } },
      { data: { status: 'settled', finalNode: { messageId: 'msg-2' }, blocks: [{ kind: 'text', text: 'other' }] } },
    ],
  },
}
const useChat = (selector) => selector(snapshot)

const before = calls.length
const tree = saveAction.component({ messageId: 'msg-1', useChat })
check(typeof tree?.props?.onClick === 'function', 'action renders a clickable control')
await tree.props.onClick({ stopPropagation() {}, preventDefault() {} })
await new Promise((resolve) => setTimeout(resolve, 30))
const uploaded = calls.slice(before).find((call) => call.url.includes('/media/upload'))
check(Boolean(uploaded), 'clicking the action uploads the answer text')
const decoded = uploaded ? Buffer.from(JSON.parse(uploaded.body).data, 'base64').toString('utf8') : ''
check(decoded.includes('答案是 42'), 'uploaded payload carries the selected answer text')

const beforeEmpty = calls.length
const emptyTree = saveAction.component({ messageId: 'msg-missing', useChat })
await emptyTree.props.onClick({ stopPropagation() {}, preventDefault() {} })
await new Promise((resolve) => setTimeout(resolve, 30))
check(!calls.slice(beforeEmpty).some((call) => call.url.includes('/media/upload')), 'unknown message id uploads nothing')
check(
  calls.slice(beforeEmpty).some((call) => call.url.includes('/client-note')),
  'unknown message id records a shape note',
)

/* ------------------------------------------------------- selection markdown */

const capture = registered.find((entry) => entry.slot === 'conversation.chat.text-interaction')
check(Boolean(capture), 'selection capture surface registered')

const captureTree = capture.component({
  trigger: 'contextmenu',
  readText: () => 'bold and plain',
  dismiss() {},
  clearSelection() {},
})
const captureButton = captureTree?.props?.children?.[0]
check(Boolean(captureButton?.props?.onClick), 'capture surface renders a save button')

const beforeSelection = calls.length
await captureButton.props.onClick({})
await new Promise((resolve) => setTimeout(resolve, 30))
const selectionUpload = calls.slice(beforeSelection).find((call) => call.url.includes('/media/upload'))
check(Boolean(selectionUpload), 'selection save uploads a file')
const savedMarkdown = selectionUpload ? Buffer.from(JSON.parse(selectionUpload.body).data, 'base64').toString('utf8') : ''
check(savedMarkdown.includes('**bold**'), 'selection keeps markdown emphasis instead of plain text')
check(savedMarkdown.includes('and plain'), 'selection keeps surrounding plain text')

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
if (failures > 0) process.exitCode = 1
