/**
 * dsh-chiron — Client half (v2 design).
 *
 * Design system notes:
 *   - only the tokens the Theme service actually publishes are used
 *     (`--dsw-alias-bg-overlay|bg-layer-1|bg-layer-2|border-l1|border-l2|
 *      label-primary|label-secondary|brand-primary|state-*`); the earlier build
 *     referenced `--dsw-alias-bg-primary`, which does not exist and made every
 *     surface fall back to transparent;
 *   - one panel surface, one rail, one content column; cards never nest more
 *     than once, controls are 28px tall, body text 13px / meta 12px;
 *   - every async action reports through a single toast, never inline noise.
 *
 * Entry points (registered independently so one failing seat cannot hide the
 * others): `shell.overlay` panel, `sidebar.footer.action` launcher,
 * `settings.section` page, `conversation.composer.dock` media bar.
 */

window.__ModuleLoader__.load({
  id: 'dsh-chiron',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const API = '/api/chiron'
    const REVISION = '2.9.0'

    /* --------------------------------------------------------------- design */

    const t = {
      surface: 'var(--dsw-alias-bg-overlay, #fff)',
      card: 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.06))',
      inset: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.10))',
      border: 'var(--dsw-alias-border-l1, rgba(127,127,127,0.22))',
      borderStrong: 'var(--dsw-alias-border-l2, rgba(127,127,127,0.34))',
      text: 'var(--dsw-alias-label-primary, currentColor)',
      muted: 'var(--dsw-alias-label-secondary, rgba(127,127,127,0.9))',
      brand: 'var(--dsw-alias-brand-primary, #3b82f6)',
      danger: 'var(--dsw-alias-state-error-primary, #d9534f)',
      ok: 'var(--dsw-alias-state-success-primary, #2e9e5b)',
      warn: 'var(--dsw-alias-state-warn-primary, #c98a00)',
      radius: 12,
      radiusSm: 8,
      mono: 'var(--dsw-font-mono, ui-monospace, monospace)',
    }

    const s = {
      overlay: {
        position: 'fixed',
        inset: 0,
        background: 'rgba(8,10,14,0.44)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 2147483000,
        padding: 24,
        boxSizing: 'border-box',
      },
      panel: {
        width: 'min(1040px, 96vw)',
        height: 'min(760px, 90vh)',
        display: 'grid',
        gridTemplateColumns: '196px 1fr',
        gridTemplateRows: '52px 1fr',
        background: t.surface,
        color: t.text,
        border: `1px solid ${t.border}`,
        borderRadius: 16,
        overflow: 'hidden',
        boxShadow: '0 32px 80px rgba(0,0,0,0.35)',
        fontFamily: 'inherit',
      },
      header: {
        gridColumn: '1 / span 2',
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        padding: '0 16px',
        borderBottom: `1px solid ${t.border}`,
      },
      rail: {
        borderRight: `1px solid ${t.border}`,
        padding: 10,
        display: 'flex',
        flexDirection: 'column',
        gap: 4,
        overflow: 'auto',
      },
      railItem: (active) => ({
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        padding: '8px 10px',
        borderRadius: t.radiusSm,
        border: 'none',
        background: active ? t.inset : 'transparent',
        color: t.text,
        fontSize: 13,
        fontWeight: active ? 600 : 500,
        cursor: 'pointer',
        textAlign: 'left',
        width: '100%',
      }),
      content: { padding: 16, overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 14 },
      card: {
        background: t.card,
        border: `1px solid ${t.border}`,
        borderRadius: t.radius,
        padding: 14,
      },
      cardHead: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 },
      h2: { margin: 0, fontSize: 15, fontWeight: 600, letterSpacing: 0.1 },
      h3: { margin: 0, fontSize: 13, fontWeight: 600 },
      meta: { fontSize: 12, color: t.muted, margin: 0, lineHeight: 1.6 },
      row: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      spacer: { flex: '1 1 auto' },
      input: {
        height: 30,
        padding: '0 10px',
        fontSize: 13,
        color: t.text,
        background: t.inset,
        border: `1px solid ${t.border}`,
        borderRadius: t.radiusSm,
        outline: 'none',
        minWidth: 0,
      },
      button: {
        height: 30,
        padding: '0 12px',
        fontSize: 13,
        color: t.text,
        background: 'transparent',
        border: `1px solid ${t.borderStrong}`,
        borderRadius: t.radiusSm,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      },
      primary: {
        height: 30,
        padding: '0 14px',
        fontSize: 13,
        color: '#fff',
        background: t.brand,
        border: '1px solid transparent',
        borderRadius: t.radiusSm,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      },
      dangerBtn: {
        height: 28,
        padding: '0 10px',
        fontSize: 12,
        color: t.danger,
        background: 'transparent',
        border: `1px solid ${t.border}`,
        borderRadius: t.radiusSm,
        cursor: 'pointer',
      },
      chip: (tone) => ({
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        height: 20,
        padding: '0 8px',
        fontSize: 11,
        borderRadius: 10,
        color: tone === 'ok' ? t.ok : tone === 'warn' ? t.warn : tone === 'danger' ? t.danger : t.muted,
        background: t.inset,
        border: `1px solid ${t.border}`,
      }),
      table: { width: '100%', borderCollapse: 'collapse', fontSize: 13 },
      th: { textAlign: 'left', fontWeight: 500, fontSize: 11, color: t.muted, padding: '6px 8px', textTransform: 'uppercase', letterSpacing: 0.4 },
      td: { padding: '9px 8px', borderTop: `1px solid ${t.border}`, verticalAlign: 'middle' },
      empty: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, padding: '28px 12px', color: t.muted, fontSize: 13 },
      toast: {
        position: 'fixed',
        left: '50%',
        bottom: 28,
        transform: 'translateX(-50%)',
        padding: '8px 16px',
        fontSize: 12,
        borderRadius: 999,
        background: t.surface,
        color: t.text,
        border: `1px solid ${t.border}`,
        boxShadow: '0 12px 32px rgba(0,0,0,0.24)',
        zIndex: 2147483001,
      },
    }

    /* ------------------------------------------------------------- plumbing */

    async function api(path, payload) {
      const response = await fetch(`${API}${path}`, {
        method: payload === undefined ? 'GET' : 'POST',
        headers: payload === undefined ? undefined : { 'content-type': 'application/json' },
        body: payload === undefined ? undefined : JSON.stringify(payload),
        credentials: 'same-origin',
      })
      const text = await response.text()
      let body
      try {
        body = text ? JSON.parse(text) : {}
      } catch {
        body = { error: `unreadable response (${response.status})` }
      }
      if (!response.ok) throw new Error(body.error || body.message || `request failed (${response.status})`)
      return body
    }

    const bytesLabel = (size) => {      if (!Number.isFinite(size)) return '—'
      if (size < 1024) return `${size} B`
      if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
      return `${(size / 1024 / 1024).toFixed(2)} MB`
    }

    const toastBus = { listeners: new Set(), push(message) { for (const fn of [...this.listeners]) fn(message) } }

    /* --------------------------------------------------- host service access */

    /** Captured in apply(); every helper below degrades to a no-op when a service is absent. */
    let activeCtx = null

    function svc(name) {
      if (!activeCtx) return undefined
      try {
        const direct = activeCtx[name]
        if (direct) return direct
      } catch {
        /* property access on a Context proxy may throw for unknown names */
      }
      try {
        return typeof activeCtx.get === 'function' ? activeCtx.get(name) : undefined
      } catch {
        return undefined
      }
    }

    function currentSessionId() {
      try {
        const ui = svc('uiSession')
        const key = ui?.adapter?.current?.getSnapshot?.()?.key
        if (key) return key
      } catch {
        /* fall through */
      }
      try {
        const right = svc('sidebarRight')
        const mounted = right?.mounted?.getSnapshot?.()
        if (mounted) return mounted
      } catch {
        /* fall through */
      }
      return undefined
    }

    function workspaceAddress(sessionId, relPath) {
      const segments = String(relPath).replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').split('/')
      return `dsh-resource://file/session/${encodeURIComponent(sessionId)}/${segments.map(encodeURIComponent).join('/')}`
    }

    const base64ToBytes = (base64) => Uint8Array.from(atob(base64), (character) => character.charCodeAt(0))
    const bytesToBase64 = (bytes) => {
      let binary = ''
      for (const byte of bytes) binary += String.fromCharCode(byte)
      return btoa(binary)
    }

    async function saveTextToLibrary(text, name) {
      return api('/media/upload', {
        name,
        mime: 'text/markdown',
        folderId: 'root',
        data: bytesToBase64(new TextEncoder().encode(text)),
      })
    }

    /* ------------------------------------------------ selection → markdown */

    /**
     * The chat renders Markdown to HTML, so `readText()` gives plain text and the
     * formatting is lost. These helpers rebuild Markdown from the live DOM range
     * (headings, emphasis, links, lists, code, quotes, tables) so a saved
     * selection stays faithful.
     */
    function convertNode(node, depth) {
      if (!node) return ''
      if (node.nodeType === 3) return node.textContent ?? ''
      if (node.nodeType !== 1 && node.nodeType !== 11) return ''

      const children = () => [...(node.childNodes ?? [])].map((child) => convertNode(child, depth + 1)).join('')
      if (node.nodeType === 11) return children()

      const tag = String(node.tagName ?? '').toLowerCase()
      const inner = () => children()

      if (/^h[1-6]$/.test(tag)) {
        return `${'#'.repeat(Number(tag[1]))} ${inner().trim()}\n\n`
      }
      switch (tag) {
        case 'strong':
        case 'b':
          return `**${inner()}**`
        case 'em':
        case 'i':
          return `*${inner()}*`
        case 'del':
        case 's':
          return `~~${inner()}~~`
        case 'code':
          return node.closest?.('pre') ? inner() : `\`${inner()}\``
        case 'pre': {
          const body = String(node.textContent ?? '').replace(/\n$/, '')
          return `\n\`\`\`\n${body}\n\`\`\`\n\n`
        }
        case 'a': {
          const href = node.getAttribute?.('href') ?? ''
          const text = inner()
          return href && href !== '#' ? `[${text}](${href})` : text
        }
        case 'img': {
          const alt = node.getAttribute?.('alt') ?? ''
          const src = node.getAttribute?.('src') ?? ''
          return `![${alt}](${src})`
        }
        case 'br':
          return '\n'
        case 'hr':
          return '\n---\n\n'
        case 'p':
          return `${inner().trim()}\n\n`
        case 'blockquote':
          return `${inner()
            .trim()
            .split('\n')
            .map((line) => `> ${line}`)
            .join('\n')}\n\n`
        case 'ul':
        case 'ol': {
          const ordered = tag === 'ol'
          let index = 1
          const rows = []
          for (const child of [...(node.childNodes ?? [])]) {
            if (child.nodeType !== 1 || String(child.tagName).toLowerCase() !== 'li') continue
            const body = convertNode(child, depth + 1).trim().replace(/\n{2,}/g, '\n  ')
            rows.push(`${ordered ? `${index}.` : '-'} ${body}`)
            index += 1
          }
          return `${rows.join('\n')}\n\n`
        }
        case 'li':
          return inner()
        case 'table': {
          const rows = [...(node.querySelectorAll?.('tr') ?? [])]
          if (rows.length === 0) return inner()
          const lines = rows.map((row) => {
            const cells = [...(row.querySelectorAll?.('th,td') ?? [])].map((cell) =>
              String(cell.textContent ?? '').trim().replace(/\|/g, '\\|'),
            )
            return `| ${cells.join(' | ')} |`
          })
          const width = (rows[0].querySelectorAll?.('th,td') ?? []).length || 1
          lines.splice(1, 0, `| ${Array.from({ length: width }, () => '---').join(' | ')} |`)
          return `${lines.join('\n')}\n\n`
        }
        case 'script':
        case 'style':
        case 'button':
          return ''
        default:
          return inner()
      }
    }

    /** Markdown for the current selection, or '' when nothing is selected. */
    function selectionMarkdown() {
      try {
        const selection = window.getSelection?.()
        if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return ''
        const range = selection.getRangeAt(0)
        const fragment = range.cloneContents()
        const markdown = convertNode(fragment, 0).replace(/\n{3,}/g, '\n\n').trim()
        if (markdown) return markdown
      } catch {
        /* fall back to plain text below */
      }
      try {
        return String(window.getSelection?.() ?? '').trim()
      } catch {
        return ''
      }
    }

    /**
     * Opens one library item in the Harness's own document preview. The preview
     * can only read workspace files, so the Host writes a decrypted copy under
     * `.dsh-media-preview/` first; deleting it is left to the user/GC because the
     * tab closes without a reliable callback here.
     */
    async function openNativePreview(item) {
      const sessionId = currentSessionId()
      const right = svc('sidebarRight')
      if (!sessionId || !right || typeof right.openResource !== 'function') {
        throw new Error('当前没有屏上会话，原生预览不可用')
      }
      const extracted = await api('/media/extract', { id: item.id, sessionId })

      // The preview resolves the address against the session workspace, so verify
      // the copy is readable through that same path before opening a broken tab.
      // Only a "missing" verdict blocks the open; another failure mode (unknown
      // call shape, transient abort) must not hide a working preview.
      try {
        const remote = svc('remote')
        if (remote?.workspaceFiles?.stat) {
          await remote.workspaceFiles.stat(sessionId, extracted.relPath, AbortSignal.timeout(5000))
        }
      } catch (cause) {
        const message = String(cause?.message ?? cause)
        if (/not found|enoent|missing|404|不存在/i.test(message)) {
          throw new Error(`预览副本不可读：${message}（写入根：${extracted.root}）`)
        }
        try {
          console.warn('[dsh-chiron] preview verification skipped:', message)
        } catch {
          /* ignore */
        }
      }

      right.openResource(workspaceAddress(sessionId, extracted.relPath))
    }

    /** Adds library items to the composer's pending attachments via the official draft path. */
    async function attachItemsToComposer(items) {
      const conversation = svc('conversation')
      const sessions = svc('sessions')
      const sessionId = currentSessionId()
      if (!conversation || !sessions || !sessionId) throw new Error('当前没有可用的会话')
      if (typeof conversation.createDrafts !== 'function') throw new Error('该版本不支持往输入框添加附件')

      const files = []
      for (const item of items) {
        const body = await api(`/media/download?id=${encodeURIComponent(item.id)}`)
        files.push(new File([base64ToBytes(body.data)], item.name, { type: item.mime || 'application/octet-stream' }))
      }
      const drafts = conversation.createDrafts(sessionId, files, true)
      if (!Array.isArray(drafts) || drafts.length === 0) throw new Error('无法创建草稿附件')

      const scope = sessions.scope ? sessions.scope(sessionId) : undefined
      if (!scope) {
        conversation.releaseDraftAttachments?.(drafts)
        throw new Error('会话作用域不可用')
      }
      const shell = conversation.input.for(scope)
      const accepted = shell.addAttachments(drafts.map((draft) => draft.id))
      if (!accepted) {
        conversation.releaseDraftAttachments?.(drafts)
        throw new Error('输入框正忙，稍后再试')
      }
    }

    /** Reads one assistant answer's text out of the chat snapshot by durable message id. */
    function deepFindAnswer(snapshot, messageId) {
      if (!snapshot || !messageId) return ''
      const seen = new Set()
      const queue = [snapshot]
      let steps = 0
      while (queue.length > 0 && steps < 20000) {
        steps += 1
        const value = queue.shift()
        if (!value || typeof value !== 'object' || seen.has(value)) continue
        seen.add(value)
        if (Array.isArray(value)) {
          for (const entry of value) queue.push(entry)
          continue
        }
        const matched = value.finalNode?.messageId === messageId || value.messageId === messageId
        if (matched) {
          const blocks = value.blocks ?? value.content?.blocks ?? []
          if (Array.isArray(blocks)) {
            const text = blocks
              .filter((block) => block && block.kind === 'text')
              .map((block) => block.text)
              .join('')
            if (text.trim()) return text
          }
        }
        try {
          if (value.nodes && typeof value.nodes.values === 'function') queue.push(...value.nodes.values())
        } catch {
          /* some stores expose values() only in certain phases */
        }
        for (const key of Object.keys(value)) {
          if (key === 'nodes') continue
          const next = value[key]
          if (next && typeof next === 'object') queue.push(next)
        }
      }
      return ''
    }

    function snapshotShape(snapshot) {
      const shape = { top: [], nodeKeys: [], dataKeys: [] }
      try {
        shape.top = Object.keys(snapshot ?? {}).slice(0, 30)
        const nodes = snapshot?.nodes
        const list = typeof nodes?.values === 'function' ? nodes.values() : []
        shape.nodesCount = Array.isArray(list) ? list.length : -1
        const first = Array.isArray(list) ? list[0] : undefined
        if (first) {
          shape.nodeKeys = Object.keys(first).slice(0, 20)
          shape.dataKeys = Object.keys(first.data ?? {}).slice(0, 20)
        }
      } catch (error) {
        shape.error = String(error?.message ?? error)
      }
      return shape
    }

    /** Legacy shape kept for the first implementation; now a thin wrapper. */
    function answerTextFor(useChat, messageId, onSnapshot) {
      if (typeof useChat !== 'function' || !messageId) return ''
      try {
        return (
          useChat((snapshot) => {
            if (typeof onSnapshot === 'function' && snapshot) onSnapshot(snapshot)
            return deepFindAnswer(snapshot, messageId)
          }) ?? ''
        )
      } catch {
        return ''
      }
    }
    function useToast() {
      const [message, setMessage] = useState('')
      useEffect(() => {
        const fn = (next) => setMessage(next)
        toastBus.listeners.add(fn)
        return () => toastBus.listeners.delete(fn)
      }, [])
      useEffect(() => {
        if (!message) return undefined
        const timer = setTimeout(() => setMessage(''), 2600)
        return () => clearTimeout(timer)
      }, [message])
      return message
    }

    /* ------------------------------------------------------------- open state */

    let open = false
    let pendingSection = null
    const openListeners = new Set()
    const setOpen = (next) => {
      open = next
      for (const fn of [...openListeners]) {
        try {
          fn()
        } catch {
          /* ignore */
        }
      }
    }
    /** Opens the panel on a specific section (e.g. the composer dock's media button). */
    const openSection = (section) => {
      pendingSection = section
      setOpen(true)
    }
    const useOpen = () => {
      const [, force] = useState(0)
      useEffect(() => {
        const fn = () => force((value) => value + 1)
        openListeners.add(fn)
        return () => openListeners.delete(fn)
      }, [])
      return open
    }

    /* ------------------------------------------------------------ primitives */

    function Button({ children, kind, onClick, disabled, title, style }) {
      const base = kind === 'primary' ? s.primary : kind === 'danger' ? s.dangerBtn : s.button
      return h(
        'button',
        { type: 'button', title, disabled: Boolean(disabled), onClick, style: { ...base, opacity: disabled ? 0.55 : 1, ...style } },
        children,
      )
    }

    function Field({ label, children, hint }) {
      return h(
        'label',
        { style: { display: 'flex', flexDirection: 'column', gap: 4, flex: '1 1 150px', minWidth: 120 } },
        h('span', { style: { fontSize: 11, color: t.muted } }, label),
        children,
        hint ? h('span', { style: { fontSize: 11, color: t.muted } }, hint) : null,
      )
    }

    function Empty({ text, hint }) {
      return h(
        'div',
        { style: s.empty },
        h('div', { style: { fontSize: 22, opacity: 0.5 } }, '∅'),
        h('div', null, text),
        hint ? h('div', { style: { fontSize: 11 } }, hint) : null,
      )
    }

    function Switch({ checked, onChange, busy }) {
      return h(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': checked ? 'true' : 'false',
          disabled: Boolean(busy),
          onClick: () => onChange(!checked),
          style: {
            width: 36,
            height: 20,
            borderRadius: 10,
            border: `1px solid ${t.border}`,
            background: checked ? t.brand : t.inset,
            position: 'relative',
            cursor: 'pointer',
            flex: '0 0 auto',
            transition: 'background 120ms ease',
          },
        },
        h('span', {
          style: {
            position: 'absolute',
            top: 1,
            left: checked ? 17 : 1,
            width: 16,
            height: 16,
            borderRadius: 8,
            background: '#fff',
            transition: 'left 120ms ease',
            boxShadow: '0 1px 3px rgba(0,0,0,0.3)',
          },
        }),
      )
    }

    /* --------------------------------------------------------------- personas */

    function PersonasView({ toast }) {
      const [data, setData] = useState({ activeId: null, activeName: null, personas: [] })
      const [loading, setLoading] = useState(true)
      const [editing, setEditing] = useState(null)
      const [busy, setBusy] = useState(false)

      const reload = useCallback(async () => {
        try {
          setData(await api('/personas'))
        } catch (cause) {
          toast(cause.message)
        } finally {
          setLoading(false)
        }
      }, [toast])

      useEffect(() => {
        reload()
      }, [reload])

      const act = async (payload, done) => {
        setBusy(true)
        try {
          await api('/personas', payload)
          await reload()
          if (done) toast(done)
        } catch (cause) {
          toast(cause.message)
        } finally {
          setBusy(false)
        }
      }

      const startEdit = async (id) => {
        if (!id) {
          setEditing({ id: null, name: '', description: '', prompt: '' })
          return
        }
        try {
          const body = await api('/personas', { action: 'read', id })
          setEditing({ ...body.persona })
        } catch (cause) {
          toast(cause.message)
        }
      }

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 14 } },
        h(
          'div',
          { style: s.card },
          h(
            'div',
            { style: s.cardHead },
            h('h3', { style: s.h3 }, '人格'),
            data.activeName ? h('span', { style: s.chip('ok') }, `当前：${data.activeName}`) : h('span', { style: s.chip() }, '未启用'),
            h('span', { style: s.spacer }),
            h(Button, { onClick: () => startEdit(null) }, '新建'),
            data.activeId ? h(Button, { onClick: () => act({ action: 'activate', id: null }, '已清除当前人格') }, '清除当前') : null,
          ),
          h(
            'p',
            { style: s.meta },
            '人格是一段系统提示片段。启用后，它会在下一次组装提示词时生效（不需要重启）。',
          ),
          loading
            ? h('p', { style: { ...s.meta, marginTop: 8 } }, '读取中…')
            : data.personas.length === 0
              ? h(Empty, { text: '还没有人格', hint: '新建一个，写入角色、语气、输出约定' })
              : h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 } },
                  data.personas.map((persona) =>
                    h(
                      'div',
                      {
                        key: persona.id,
                        style: {
                          display: 'flex',
                          alignItems: 'center',
                          gap: 10,
                          padding: 10,
                          borderRadius: 10,
                          background: t.inset,
                          border: `1px solid ${persona.id === data.activeId ? t.brand : 'transparent'}`,
                        },
                      },
                      h(
                        'div',
                        { style: { flex: '1 1 auto', minWidth: 0 } },
                        h('div', { style: { fontSize: 13, fontWeight: 600 } }, persona.name),
                        h(
                          'div',
                          { style: { ...s.meta, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                          persona.description || '—',
                          ` · ${persona.promptChars} 字`,
                        ),
                      ),
                      persona.id === data.activeId
                        ? h('span', { style: s.chip('ok') }, '启用中')
                        : h(
                            Button,
                            { style: { height: 26, padding: '0 10px', fontSize: 12 }, onClick: () => act({ action: 'activate', id: persona.id }, `已启用 ${persona.name}`) },
                            '启用',
                          ),
                      h(Button, { style: { height: 26, padding: '0 10px', fontSize: 12 }, onClick: () => startEdit(persona.id) }, '编辑'),
                      h(
                        Button,
                        {
                          kind: 'danger',
                          onClick: () => {
                            if (!window.confirm(`删除人格「${persona.name}」？`)) return
                            act({ action: 'delete', id: persona.id }, '已删除')
                          },
                        },
                        '删除',
                      ),
                    ),
                  ),
                ),
        ),
        editing
          ? h(
              'div',
              { style: s.card },
              h('div', { style: s.cardHead }, h('h3', { style: s.h3 }, editing.id ? '编辑人格' : '新建人格')),
              h(
                'div',
                { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 } },
                h(
                  Field,
                  { label: '名称' },
                  h('input', {
                    style: { ...s.input, width: '100%' },
                    value: editing.name,
                    onChange: (event) => setEditing({ ...editing, name: event.target.value }),
                  }),
                ),
                h(
                  Field,
                  { label: '一句话描述' },
                  h('input', {
                    style: { ...s.input, width: '100%' },
                    value: editing.description,
                    onChange: (event) => setEditing({ ...editing, description: event.target.value }),
                  }),
                ),
              ),
              h(
                'label',
                { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                h('span', { style: { fontSize: 11, color: t.muted } }, '系统提示片段'),
                h('textarea', {
                  style: {
                    ...s.input,
                    height: 180,
                    padding: 10,
                    lineHeight: 1.5,
                    resize: 'vertical',
                    fontFamily: t.mono,
                    fontSize: 12,
                  },
                  value: editing.prompt,
                  placeholder: '例如：你是一位严谨的代码审查员，先给结论再给依据，不接受未经证实的断言。',
                  onChange: (event) => setEditing({ ...editing, prompt: event.target.value }),
                }),
              ),
              h(
                'div',
                { style: { ...s.row, marginTop: 10 } },
                h(
                  Button,
                  {
                    kind: 'primary',
                    disabled: busy || !editing.name.trim() || !editing.prompt.trim(),
                    onClick: () =>
                      act(
                        editing.id
                          ? { action: 'update', id: editing.id, name: editing.name, description: editing.description, prompt: editing.prompt }
                          : { action: 'create', name: editing.name, description: editing.description, prompt: editing.prompt },
                        editing.id ? '已保存' : '已创建',
                      ).then(() => setEditing(null)),
                  },
                  editing.id ? '保存' : '创建',
                ),
                h(Button, { onClick: () => setEditing(null) }, '取消'),
                h('span', { style: s.spacer }),
                h('span', { style: s.meta }, `${editing.prompt.length} 字 / 8000`),
              ),
            )
          : null,
      )
    }

    /* ------------------------------------------------------------ credentials */

    const KINDS = [
      ['https-token', 'HTTPS token'],
      ['https-basic', 'HTTPS 用户 + 密码'],
      ['ssh-key', 'SSH 私钥'],
    ]

    function CredentialsView({ toast }) {
      const [entries, setEntries] = useState([])
      const [loading, setLoading] = useState(true)
      const [tools, setTools] = useState({ gitPush: false })
      const [draft, setDraft] = useState({ host: '', kind: 'https-token', label: '', username: '' })
      const [secretFor, setSecretFor] = useState(null)
      const [secretValue, setSecretValue] = useState('')
      const [busy, setBusy] = useState(false)

      const reload = useCallback(async () => {
        try {
          const body = await api('/credentials/entries')
          setEntries(Array.isArray(body.entries) ? body.entries : [])
          const options = await api('/options')
          setTools(options.tools ?? { gitPush: false })
        } catch (cause) {
          toast(cause.message)
        } finally {
          setLoading(false)
        }
      }, [toast])

      useEffect(() => {
        reload()
      }, [reload])

      const act = async (fn, done) => {
        setBusy(true)
        try {
          await fn()
          await reload()
          if (done) toast(done)
        } catch (cause) {
          toast(cause.message)
        } finally {
          setBusy(false)
        }
      }

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 14 } },
        h(
          'div',
          { style: s.card },
          h(
            'div',
            { style: s.cardHead },
            h('h3', { style: s.h3 }, '模型权限'),
            h('span', { style: s.chip(tools.gitPush ? 'warn' : 'ok') }, tools.gitPush ? '模型可 push' : '仅限人工'),
            h('span', { style: s.spacer }),
            h(Switch, {
              checked: Boolean(tools.gitPush),
              onChange: async (next) => {
                try {
                  const result = await api('/options', { key: 'gitPush', value: next })
                  setTools(result.tools ?? { gitPush: next })
                  toast(next ? '已允许模型调用 git_push' : '已收回模型的 push 权限')
                } catch (cause) {
                  toast(cause.message)
                }
              },
            }),
          ),
          h(
            'p',
            { style: s.meta },
            tools.gitPush
              ? '模型可调用 git_push，受「主机绑定 + 每分钟 1 次 / 每小时 5 次 + 审计」约束。审批卡尚未接入，建议只在受控仓库开启。'
              : '默认关闭：只有你能用 /git-push。开启后模型可调用 git_push，同样受绑定、频次与审计约束。',
          ),
        ),
        h(
          'div',
          { style: s.card },
          h(
            'div',
            { style: s.cardHead },
            h('h3', { style: s.h3 }, '主机凭据'),
            h('span', { style: s.spacer }),
            h('span', { style: s.meta }, `${entries.length} 台主机`),
          ),
          loading
            ? h('p', { style: s.meta }, '读取中…')
            : entries.length === 0
              ? h(Empty, { text: '还没有凭据', hint: '在下方添加主机，然后设置密钥' })
              : h(
                  'table',
                  { style: s.table },
                  h(
                    'thead',
                    null,
                    h(
                      'tr',
                      null,
                      h('th', { style: s.th }, '主机'),
                      h('th', { style: s.th }, '类型'),
                      h('th', { style: s.th }, '标签'),
                      h('th', { style: s.th }, '密钥'),
                      h('th', { style: s.th }, '指纹'),
                      h('th', { style: { ...s.th, textAlign: 'right' } }, ''),
                    ),
                  ),
                  h(
                    'tbody',
                    null,
                    entries.map((entry) =>
                      h(
                        'tr',
                        { key: entry.id },
                        h('td', { style: { ...s.td, fontWeight: 500 } }, entry.host),
                        h(
                          'td',
                          { style: s.td },
                          h('span', { style: s.chip() }, entry.kind),
                        ),
                        h('td', { style: { ...s.td, color: t.muted } }, entry.label),
                        h(
                          'td',
                          { style: s.td },
                          h(
                            'span',
                            { style: s.chip(entry.hasSecret ? 'ok' : 'warn') },
                            entry.hasSecret ? '已配置' : '未配置',
                          ),
                        ),
                        h('td', { style: { ...s.td, fontFamily: t.mono, fontSize: 12, color: t.muted } }, entry.fingerprint || '—'),
                        h(
                          'td',
                          { style: { ...s.td, textAlign: 'right', whiteSpace: 'nowrap' } },
                          h(
                            Button,
                            {
                              onClick: () => {
                                setSecretFor(secretFor === entry.id ? null : entry.id)
                                setSecretValue('')
                              },
                            },
                            entry.hasSecret ? '轮换' : '设置密钥',
                          ),
                          h('span', { style: { width: 6, display: 'inline-block' } }),
                          h(
                            Button,
                            {
                              kind: 'danger',
                              onClick: () => {
                                if (!window.confirm(`删除 ${entry.host} 的凭据？绑定它的项目将无法 push。`)) return
                                act(() => api('/credentials/entries', { action: 'delete', id: entry.id }), '已删除')
                              },
                            },
                            '删除',
                          ),
                        ),
                        secretFor === entry.id
                          ? h(
                              'td',
                              { colSpan: 6, style: { ...s.td, background: t.inset } },
                              h(
                                'div',
                                { style: s.row },
                                h('input', {
                                  style: { ...s.input, flex: '1 1 260px' },
                                  type: 'password',
                                  autoComplete: 'off',
                                  placeholder: entry.kind === 'ssh-key' ? '粘贴私钥 PEM（保存后不可再读）' : '粘贴 token / 密码（保存后不可再读）',
                                  value: secretValue,
                                  onChange: (event) => setSecretValue(event.target.value),
                                }),
                                h(
                                  Button,
                                  {
                                    kind: 'primary',
                                    disabled: busy || secretValue.length === 0,
                                    onClick: () =>
                                      act(async () => {
                                        await api('/credentials/entries', { action: 'secret', id: entry.id, secret: secretValue })
                                        setSecretFor(null)
                                        setSecretValue('')
                                      }, '密钥已保存'),
                                  },
                                  '保存',
                                ),
                              ),
                            )
                          : null,
                      ),
                    ),
                  ),
                ),
        ),
        h(
          'div',
          { style: s.card },
          h('div', { style: s.cardHead }, h('h3', { style: s.h3 }, '添加主机')),
          h(
            'div',
            { style: s.row },
            h(
              Field,
              { label: '主机' },
              h('input', {
                style: { ...s.input, width: '100%' },
                placeholder: 'github.com',
                value: draft.host,
                onChange: (event) => setDraft({ ...draft, host: event.target.value }),
              }),
            ),
            h(
              Field,
              { label: '类型' },
              h(
                'select',
                {
                  style: { ...s.input, width: '100%' },
                  value: draft.kind,
                  onChange: (event) => setDraft({ ...draft, kind: event.target.value }),
                },
                KINDS.map(([value, text]) => h('option', { key: value, value }, text)),
              ),
            ),
            draft.kind === 'https-basic'
              ? h(
                  Field,
                  { label: '用户名' },
                  h('input', {
                    style: { ...s.input, width: '100%' },
                    value: draft.username,
                    onChange: (event) => setDraft({ ...draft, username: event.target.value }),
                  }),
                )
              : null,
            h(
              Field,
              { label: '标签（可空）' },
              h('input', {
                style: { ...s.input, width: '100%' },
                value: draft.label,
                onChange: (event) => setDraft({ ...draft, label: event.target.value }),
              }),
            ),
            h(
              Button,
              {
                kind: 'primary',
                disabled: busy || draft.host.trim().length === 0,
                onClick: () =>
                  act(async () => {
                    await api('/credentials/entries', { action: 'create', ...draft })
                    setDraft({ host: '', kind: 'https-token', label: '', username: '' })
                  }, '主机已添加'),
              },
              '添加',
            ),
          ),
          h(
            'p',
            { style: { ...s.meta, marginTop: 10 } },
            '模型侧没有读取凭据的工具；只有 git_push 与 /git-push 会在受控范围内使用它。',
          ),
        ),
      )
    }

    /* ----------------------------------------------------------------- media */

    const isTextMime = (mime) =>
      Boolean(mime) && (mime.startsWith('text/') || /json|xml|javascript|markdown|csv|yaml/i.test(mime))

    const CODE_EXT = new Set([
      'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'go', 'rs', 'java', 'kt', 'kts', 'c', 'h', 'cpp', 'cc',
      'hpp', 'cs', 'php', 'rb', 'sh', 'bash', 'zsh', 'ps1', 'bat', 'cmd', 'sql', 'html', 'htm', 'css',
      'scss', 'sass', 'less', 'vue', 'svelte', 'swift', 'scala', 'lua', 'pl', 'r', 'dart', 'ex', 'exs',
    ])
    const TEXT_EXT = new Set([
      'md', 'markdown', 'txt', 'log', 'csv', 'tsv', 'json', 'jsonl', 'yaml', 'yml', 'toml', 'ini', 'conf',
      'env', 'xml', 'properties', 'gitignore',
    ])
    const DOC_EXT = new Set(['pdf', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'odt', 'ods', 'odp', 'epub', 'rtf'])

    /** Coarse kind used by the filter chips; mime first, extension as the fallback. */
    function kindOf(item) {
      const mime = String(item?.mime ?? '')
      if (mime.startsWith('image/')) return 'image'
      if (mime.startsWith('video/')) return 'video'
      if (mime.startsWith('audio/')) return 'audio'
      const ext = String(item?.name ?? '').includes('.')
        ? String(item.name).split('.').pop().toLowerCase()
        : ''
      if (CODE_EXT.has(ext)) return 'code'
      if (TEXT_EXT.has(ext)) return 'text'
      if (DOC_EXT.has(ext)) return 'document'
      if (isTextMime(mime)) return 'text'
      return 'other'
    }

    const MEDIA_KINDS = [
      ['all', '全部', '🗂'],
      ['image', '图片', '🖼'],
      ['video', '视频', '🎬'],
      ['audio', '音频', '🎵'],
      ['text', '文本', '📝'],
      ['code', '代码', '⌨️'],
      ['document', '文档', '📄'],
      ['other', '其它', '📦'],
    ]

    function MediaView({ toast }) {
      const [tree, setTree] = useState({ folders: [], items: [], usage: { items: 0, bytes: 0, blobs: 0 } })
      const [loading, setLoading] = useState(true)
      const [folderId, setFolderId] = useState('root')
      const [selection, setSelection] = useState([])
      const [kindFilter, setKindFilter] = useState('all')
      const [scopeAll, setScopeAll] = useState(false)
      // Electron does not implement window.prompt, so rename edits inline.
      const [renaming, setRenaming] = useState(null)
      const [preview, setPreview] = useState(null)
      const [thumbs, setThumbs] = useState({})
      const [newFolder, setNewFolder] = useState('')
      const [busy, setBusy] = useState(false)
      const [progress, setProgress] = useState('')
      const fileInput = useRef(null)
      const folderInput = useRef(null)

      const reload = useCallback(async () => {
        try {
          setTree(await api('/media/tree'))
        } catch (cause) {
          toast(cause.message)
        } finally {
          setLoading(false)
        }
      }, [toast])

      useEffect(() => {
        reload()
      }, [reload])

      // Thumbnails for the current folder: images render, text files show a snippet.
      useEffect(() => {
        let cancelled = false
        const inFolder = tree.items.filter((item) => item.folderId === folderId)
        const imageTargets = inFolder
          .filter((item) => (item.mime || '').startsWith('image/') && (item.size ?? 0) <= 4 * 1024 * 1024)
          .slice(0, 60)
        const textTargets = inFolder
          .filter((item) => isTextMime(item.mime) && (item.size ?? 0) <= 256 * 1024)
          .slice(0, 40)
        if (imageTargets.length === 0 && textTargets.length === 0) {
          setThumbs({})
          return undefined
        }
        const load = async (item) => {
          try {
            const body = await api(`/media/download?id=${encodeURIComponent(item.id)}`)
            if ((item.mime || '').startsWith('image/')) {
              return [item.id, { kind: 'image', value: `data:${item.mime};base64,${body.data}` }]
            }
            const text = new TextDecoder().decode(Uint8Array.from(atob(body.data), (c) => c.charCodeAt(0)))
            return [item.id, { kind: 'text', value: text.slice(0, 240) }]
          } catch {
            return [item.id, null]
          }
        }
        Promise.all([...imageTargets, ...textTargets].map(load)).then((pairs) => {
          if (cancelled) return
          setThumbs(Object.fromEntries(pairs.filter(([, value]) => value)))
        })
        return () => {
          cancelled = true
        }
      }, [tree, folderId])

      const foldersById = useMemo(() => {
        const map = new Map([['root', { id: 'root', name: '/', parentId: null }]])
        for (const folder of tree.folders) map.set(folder.id, folder)
        return map
      }, [tree])

      const pathOf = (id) => {
        const parts = []
        let cursor = foldersById.get(id)
        let guard = 0
        while (cursor && guard < 40) {
          if (cursor.id !== 'root') parts.unshift(cursor.name)
          cursor = foldersById.get(cursor.parentId)
          guard += 1
        }
        return `/${parts.join('/')}`
      }

      const ensureFolder = async (parentId, name) => {
        const existing = tree.folders.find((folder) => folder.parentId === parentId && folder.name === name)
        if (existing) return existing.id
        const created = await api('/media/folder', { action: 'create', name, parentId })
        const folder = created.folder
        setTree((current) => ({ ...current, folders: [...current.folders, folder] }))
        return folder.id
      }

      const uploadFiles = async (files, preserveStructure) => {
        if (!files || files.length === 0) return
        setBusy(true)
        setProgress('')
        try {
          let index = 0
          for (const file of files) {
            index += 1
            setProgress(`${index}/${files.length} · ${file.name}`)
            let targetFolder = folderId
            const relative = preserveStructure ? String(file.webkitRelativePath || '') : ''
            if (relative.includes('/')) {
              const segments = relative.split('/').filter(Boolean)
              segments.pop()
              let cursor = 'root'
              for (const segment of segments) cursor = await ensureFolder(cursor, segment)
              targetFolder = cursor
            }
            const base64 = await new Promise((resolve, reject) => {
              const reader = new FileReader()
              reader.onload = () => resolve(String(reader.result).split(',')[1] || '')
              reader.onerror = () => reject(new Error('读取文件失败'))
              reader.readAsDataURL(file)
            })
            await api('/media/upload', {
              name: file.name,
              mime: file.type || 'application/octet-stream',
              folderId: targetFolder,
              data: base64,
            })
          }
          toast(`已上传 ${files.length} 个文件`)
        } catch (cause) {
          toast(cause.message)
        } finally {
          setBusy(false)
          setProgress('')
          await reload()
        }
      }

      const loadPreview = async (item) => {
        try {
          const body = await api(`/media/download?id=${encodeURIComponent(item.id)}`)
          const mime = item.mime || 'application/octet-stream'
          if (mime.startsWith('image/')) {
            setPreview({ kind: 'image', item, src: `data:${mime};base64,${body.data}` })
            return
          }
          if (mime.startsWith('text/') || /json|xml|javascript|markdown|csv/.test(mime)) {
            const text = new TextDecoder().decode(Uint8Array.from(atob(body.data), (c) => c.charCodeAt(0)))
            setPreview({ kind: 'text', item, text: text.slice(0, 20000) })
            return
          }
          setPreview({ kind: 'other', item })
        } catch (cause) {
          toast(cause.message)
        }
      }

      const download = async (item) => {
        try {
          const body = await api(`/media/download?id=${encodeURIComponent(item.id)}`)
          const bytes = Uint8Array.from(atob(body.data), (c) => c.charCodeAt(0))
          const url = URL.createObjectURL(new Blob([bytes], { type: item.mime }))
          const anchor = document.createElement('a')
          anchor.href = url
          anchor.download = item.name
          anchor.click()
          URL.revokeObjectURL(url)
        } catch (cause) {
          toast(cause.message)
        }
      }

      const scoped = scopeAll ? tree.items : tree.items.filter((item) => item.folderId === folderId)
      const counts = { all: scoped.length }
      for (const item of scoped) {
        const kind = kindOf(item)
        counts[kind] = (counts[kind] ?? 0) + 1
      }
      const items = kindFilter === 'all' ? scoped : scoped.filter((item) => kindOf(item) === kindFilter)
      const toggleSelect = (id) =>
        setSelection((current) => (current.includes(id) ? current.filter((value) => value !== id) : [...current, id]))

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 14 } },
        h(
          'div',
          { style: s.card },
          h(
            'div',
            { style: s.cardHead },
            h('h3', { style: s.h3 }, '媒体库'),
            h('span', { style: s.chip() }, `${tree.usage.items} 项`),
            h('span', { style: s.chip() }, bytesLabel(tree.usage.bytes)),
            h('span', { style: s.chip() }, `${tree.usage.blobs} blob`),
            h('span', { style: s.spacer }),
            h(Button, { onClick: () => fileInput.current && fileInput.current.click() }, '上传文件'),
            h(Button, { onClick: () => folderInput.current && folderInput.current.click() }, '上传文件夹'),
            h(
              'input',
              {
                ref: fileInput,
                type: 'file',
                multiple: true,
                style: { display: 'none' },
                onChange: (event) => {
                  const files = [...(event.target.files || [])]
                  event.target.value = ''
                  uploadFiles(files, false)
                },
              },
            ),
            h(
              'input',
              {
                ref: folderInput,
                type: 'file',
                multiple: true,
                webkitdirectory: 'true',
                directory: 'true',
                style: { display: 'none' },
                onChange: (event) => {
                  const files = [...(event.target.files || [])]
                  event.target.value = ''
                  uploadFiles(files, true)
                },
              },
            ),
          ),
          h(
            'div',
            { style: { ...s.row, marginBottom: 10 } },
            h(
              'select',
              {
                style: { ...s.input, minWidth: 180 },
                value: folderId,
                onChange: (event) => {
                  setFolderId(event.target.value)
                  setSelection([])
                },
              },
              h('option', { value: 'root' }, '/'),
              tree.folders.map((folder) => h('option', { key: folder.id, value: folder.id }, pathOf(folder.id))),
            ),
            h('input', {
              style: { ...s.input, flex: '0 1 160px' },
              placeholder: '新建文件夹',
              value: newFolder,
              onChange: (event) => setNewFolder(event.target.value),
            }),
            h(
              Button,
              {
                disabled: busy || !newFolder.trim(),
                onClick: async () => {
                  setBusy(true)
                  try {
                    await ensureFolder(folderId, newFolder.trim())
                    setNewFolder('')
                    toast('文件夹已创建')
                  } catch (cause) {
                    toast(cause.message)
                  } finally {
                    setBusy(false)
                  }
                },
              },
              '创建',
            ),
            progress ? h('span', { style: s.meta }, progress) : null,
            h('span', { style: s.spacer }),
            selection.length > 0
              ? h(
                  Button,
                  {
                    kind: 'primary',
                    onClick: async () => {
                      setBusy(true)
                      try {
                        const chosen = tree.items.filter((item) => selection.includes(item.id))
                        await attachItemsToComposer(chosen)
                        toast(`已加入会话输入框（${chosen.length} 个）`)
                        setSelection([])
                      } catch (cause) {
                        toast(cause.message)
                      } finally {
                        setBusy(false)
                      }
                    },
                  },
                  `加入会话（${selection.length}）`,
                )
              : null,
            selection.length > 0
              ? h(
                  Button,
                  {
                    kind: 'danger',
                    onClick: async () => {
                      if (!window.confirm(`删除选中的 ${selection.length} 项？`)) return
                      setBusy(true)
                      try {
                        for (const id of selection) await api('/media/delete', { id })
                        setSelection([])
                        await reload()
                        toast('已删除')
                      } catch (cause) {
                        toast(cause.message)
                      } finally {
                        setBusy(false)
                      }
                    },
                  },
                  `删除 ${selection.length} 项`,
                )
              : null,
          ),
          h(
            'div',
            { style: { ...s.row, gap: 6, marginBottom: 10 } },
            MEDIA_KINDS.map(([kind, label, glyph]) => {
              const count = kind === 'all' ? counts.all : (counts[kind] ?? 0)
              const active = kindFilter === kind
              return h(
                'button',
                {
                  key: kind,
                  type: 'button',
                  onClick: () => setKindFilter(kind),
                  style: {
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    height: 26,
                    padding: '0 10px',
                    fontSize: 12,
                    borderRadius: 999,
                    cursor: 'pointer',
                    border: `1px solid ${active ? t.brand : t.border}`,
                    background: active ? t.brand : 'transparent',
                    color: active ? '#fff' : count === 0 ? t.muted : t.text,
                    opacity: count === 0 && !active ? 0.55 : 1,
                  },
                },
                h('span', { 'aria-hidden': 'true' }, glyph),
                h('span', null, label),
                h('span', { style: { opacity: 0.7 } }, String(count)),
              )
            }),
            h('span', { style: s.spacer }),
            h(
              'label',
              { style: { ...s.meta, display: 'flex', alignItems: 'center', gap: 4, margin: 0 } },
              h('input', {
                type: 'checkbox',
                checked: scopeAll,
                onChange: (event) => {
                  setScopeAll(event.target.checked)
                  setSelection([])
                },
              }),
              '全库',
            ),
          ),
          loading
            ? h('p', { style: s.meta }, '读取中…')
            : items.length === 0
              ? h(Empty, {
                  text:
                    kindFilter === 'all'
                      ? '这个位置还没有文件'
                      : `没有「${MEDIA_KINDS.find(([kind]) => kind === kindFilter)?.[1] ?? kindFilter}」类型的文件`,
                  hint:
                    kindFilter === 'all'
                      ? '上传文件，或上传整个文件夹（会按目录结构创建）'
                      : '切换筛选，或勾选「全库」看看其它文件夹',
                })
              : h(
                  'div',
                  { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))', gap: 10 } },
                  items.map((item) =>
                    h(
                      'div',
                      {
                        key: item.id,
                        onClick: () => toggleSelect(item.id),
                        onDoubleClick: () => loadPreview(item),
                        style: {
                          border: `1px solid ${selection.includes(item.id) ? t.brand : t.border}`,
                          background: selection.includes(item.id) ? t.inset : 'transparent',
                          borderRadius: 10,
                          padding: 10,
                          cursor: 'pointer',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 6,
                        },
                      },
                      thumbs[item.id]?.kind === 'image'
                        ? h('img', {
                            src: thumbs[item.id].value,
                            alt: item.name,
                            style: {
                              width: '100%',
                              height: 84,
                              objectFit: 'cover',
                              borderRadius: 6,
                              display: 'block',
                              background: t.inset,
                            },
                          })
                        : thumbs[item.id]?.kind === 'text'
                          ? h(
                              'pre',
                              {
                                style: {
                                  margin: 0,
                                  height: 84,
                                  overflow: 'hidden',
                                  borderRadius: 6,
                                  background: t.inset,
                                  padding: 6,
                                  fontFamily: t.mono,
                                  fontSize: 10,
                                  lineHeight: 1.35,
                                  whiteSpace: 'pre-wrap',
                                  wordBreak: 'break-word',
                                  color: t.muted,
                                },
                              },
                              thumbs[item.id].value,
                            )
                          : h(
                              'div',
                              {
                                style: {
                                  height: 84,
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  fontSize: 22,
                                  opacity: 0.55,
                                  borderRadius: 6,
                                  background: t.inset,
                                },
                              },
                              (item.mime || '').startsWith('image/')
                                ? '🖼'
                                : isTextMime(item.mime)
                                  ? '📝'
                                  : '📄',
                            ),
                      renaming && renaming.id === item.id
                        ? h(
                            'div',
                            { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                            h('input', {
                              style: { ...s.input, height: 26, fontSize: 12, width: '100%' },
                              value: renaming.value,
                              autoFocus: true,
                              onClick: (event) => event.stopPropagation(),
                              onChange: (event) => setRenaming({ id: item.id, value: event.target.value }),
                              onKeyDown: async (event) => {
                                if (event.key === 'Escape') setRenaming(null)
                                if (event.key !== 'Enter') return
                                const next = event.currentTarget.value
                                if (!next || next === item.name) return setRenaming(null)
                                try {
                                  await api('/media/rename', { id: item.id, name: next })
                                  setRenaming(null)
                                  await reload()
                                  toast('已重命名')
                                } catch (cause) {
                                  toast(cause.message)
                                }
                              },
                            }),
                            h(
                              'div',
                              { style: { display: 'flex', gap: 4 } },
                              h(
                                Button,
                                {
                                  kind: 'primary',
                                  style: { height: 24, padding: '0 8px', fontSize: 11 },
                                  onClick: async (event) => {
                                    event.stopPropagation()
                                    const next = renaming.value
                                    if (!next || next === item.name) {
                                      setRenaming(null)
                                      return
                                    }
                                    try {
                                      await api('/media/rename', { id: item.id, name: next })
                                      setRenaming(null)
                                      await reload()
                                      toast('已重命名')
                                    } catch (cause) {
                                      toast(cause.message)
                                    }
                                  },
                                },
                                '保存',
                              ),
                              h(
                                Button,
                                {
                                  style: { height: 24, padding: '0 8px', fontSize: 11 },
                                  onClick: (event) => {
                                    event.stopPropagation()
                                    setRenaming(null)
                                  },
                                },
                                '取消',
                              ),
                            ),
                          )
                        : h(
                            'div',
                            {
                              style: {
                                fontSize: 12,
                                fontWeight: 500,
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              },
                              title: item.name,
                            },
                            item.name,
                          ),
                      h('div', { style: { fontSize: 11, color: t.muted } }, bytesLabel(item.size)),
                      scopeAll
                        ? h(
                            'div',
                            {
                              style: {
                                fontSize: 10,
                                color: t.muted,
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              },
                              title: pathOf(item.folderId),
                            },
                            pathOf(item.folderId),
                          )
                        : null,
                      h(
                        'div',
                        { style: { display: 'flex', gap: 6, marginTop: 2, flexWrap: 'wrap' } },
                        h(
                          Button,
                          {
                            style: { height: 24, padding: '0 8px', fontSize: 11 },
                            onClick: async (event) => {
                              event.stopPropagation()
                              try {
                                await openNativePreview(item)
                              } catch (cause) {
                                toast(cause.message)
                                loadPreview(item)
                              }
                            },
                          },
                          '预览',
                        ),
                        h(
                          Button,
                          {
                            style: { height: 24, padding: '0 8px', fontSize: 11 },
                            onClick: async (event) => {
                              event.stopPropagation()
                              try {
                                await attachItemsToComposer([item])
                                toast('已加入会话输入框')
                              } catch (cause) {
                                toast(cause.message)
                              }
                            },
                          },
                          '加入会话',
                        ),
                        h(
                          Button,
                          {
                            style: { height: 24, padding: '0 8px', fontSize: 11 },
                            onClick: (event) => {
                              event.stopPropagation()
                              setRenaming({ id: item.id, value: item.name })
                            },
                          },
                          '重命名',
                        ),
                        h(
                          Button,
                          {
                            style: { height: 24, padding: '0 8px', fontSize: 11 },
                            onClick: (event) => {
                              event.stopPropagation()
                              download(item)
                            },
                          },
                          '下载',
                        ),
                      ),
                    ),
                  ),
                ),
        ),
        preview
          ? h(
              'div',
              { style: s.card },
              h(
                'div',
                { style: s.cardHead },
                h('h3', { style: s.h3 }, preview.item.name),
                h('span', { style: s.chip() }, preview.item.mime || 'binary'),
                h('span', { style: s.spacer }),
                h(Button, { onClick: () => setPreview(null) }, '关闭'),
              ),
              preview.kind === 'image'
                ? h('img', {
                    src: preview.src,
                    alt: preview.item.name,
                    style: { maxWidth: '100%', maxHeight: 420, borderRadius: 8, display: 'block' },
                  })
                : preview.kind === 'text'
                  ? h(
                      'pre',
                      {
                        style: {
                          margin: 0,
                          maxHeight: 380,
                          overflow: 'auto',
                          fontFamily: t.mono,
                          fontSize: 12,
                          whiteSpace: 'pre-wrap',
                          wordBreak: 'break-word',
                          background: t.inset,
                          padding: 12,
                          borderRadius: 8,
                        },
                      },
                      preview.text,
                    )
                  : h('p', { style: s.meta }, '此类型暂不支持内联预览，请下载查看。'),
            )
          : null,
      )
    }

    /* --------------------------------------------------------------------- im */

    const PLATFORMS = [
      ['dingtalk', '钉钉'],
      ['feishu', '飞书'],
      ['generic', '通用'],
      ['qq', 'QQ 机器人'],
    ]

    function ImView({ toast }) {
      const [connections, setConnections] = useState([])
      const [sessions, setSessions] = useState([])
      const [bindCode, setBindCode] = useState(null)
      const [sessionCount, setSessionCount] = useState(0)
      const [messages, setMessages] = useState([])
      const [loading, setLoading] = useState(true)
      const [draft, setDraft] = useState({ platform: 'dingtalk', label: '', url: '', secret: '', autoReply: false })
      const [target, setTarget] = useState('')
      const [text, setText] = useState('')
      const [busy, setBusy] = useState(false)

      const reload = useCallback(async () => {
        try {
          const [c, m] = await Promise.all([api('/im/connections'), api('/im/inbox?limit=60')])
          setConnections(Array.isArray(c.connections) ? c.connections : [])
          setMessages(Array.isArray(m.messages) ? m.messages : [])
        } catch (cause) {
          toast(cause.message)
        } finally {
          setLoading(false)
        }
      }, [toast])

      useEffect(() => {
        reload()
      }, [reload])

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 14 } },
        h(
          'div',
          { style: s.card },
          h(
            'div',
            { style: s.cardHead },
            h('h3', { style: s.h3 }, '连接'),
            h('span', { style: s.spacer }),
            h('span', { style: s.meta }, loading ? '读取中…' : `${connections.length} 个`),
          ),
          connections.length === 0
            ? h(Empty, { text: '还没有 IM 连接', hint: '添加钉钉/飞书自定义机器人，或任意支持 webhook 的服务' })
            : h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                connections.map((connection) =>
                  h(
                    'div',
                    {
                      key: connection.id,
                      style: {
                        display: 'flex',
                        alignItems: 'center',
                        gap: 10,
                        padding: 10,
                        borderRadius: 10,
                        background: t.inset,
                      },
                    },
                    h('span', { style: s.chip() }, connection.platform),
                    h('span', { style: { fontSize: 13, fontWeight: 500 } }, connection.label),
                    h(
                      'select',
                      {
                        style: { ...s.input, height: 24, fontSize: 11, maxWidth: 210 },
                        title: '绑定到一个正在运行的会话后，该连接即可双向对话',
                        value: connection.sessionId ?? '',
                        onChange: async (event) => {
                          const sessionId = event.target.value
                          try {
                            await api('/im/connections', { action: 'bind', id: connection.id, sessionId })
                            await reload()
                            toast(sessionId ? '已绑定会话，可以双向对话了' : '已解除会话绑定')
                          } catch (cause) {
                            toast(cause.message)
                          }
                        },
                      },
                      h('option', { value: '' }, '不绑定（只收消息）'),
                      sessions.map((session) =>
                        h(
                          'option',
                          { key: session.id, value: session.id },
                          `${String(session.id).slice(0, 8)} · ${session.cwd ?? '无目录'}`,
                        ),
                      ),
                    ),
                    h('span', { style: s.spacer }),
                    h(
                      Button,
                      {
                        style: { height: 24, padding: '0 8px', fontSize: 11 },
                        title: '生成 10 分钟有效的一次性绑定码，在聊天里发 /bind 123456 即可绑定',
                        onClick: async () => {
                          try {
                            // The Host creates a session when none is running, so this
                            // button works from a cold start.
                            const issued = await api('/im/connections', {
                              action: 'bind-code',
                              id: connection.id,
                              sessionId: connection.sessionId || sessions[0]?.id || '',
                            })
                            await reload()
                            setBindCode({ id: connection.id, code: issued.code })
                            toast(`绑定码 ${issued.code}（10 分钟内有效）`)
                          } catch (cause) {
                            toast(cause.message)
                          }
                        },
                      },
                      bindCode?.id === connection.id ? bindCode.code : '绑定码',
                    ),
                    h(
                      Button,
                      {
                        style: { height: 24, padding: '0 8px', fontSize: 11 },
                        title: '服务器上新建一个会话并绑定到本连接（没有运行中的会话时用）',
                        onClick: async () => {
                          try {
                            const created = await api('/im/connections', { action: 'create-session', id: connection.id })
                            await reload()
                            toast(`已新建会话 ${String(created.sessionId).slice(0, 12)} 并绑定`)
                          } catch (cause) {
                            toast(cause.message)
                          }
                        },
                      },
                      '新建会话',
                    ),
                    h(
                      Button,
                      {
                        style: { height: 24, padding: '0 8px', fontSize: 11 },
                        onClick: async () => {
                          try {
                            await navigator.clipboard.writeText(
                              `${location.origin}/chiron-im/inbound?token=${connection.inboundToken}`,
                            )
                            toast('入站地址已复制')
                          } catch {
                            toast('复制失败，请手动选择')
                          }
                        },
                      },
                      '复制入站地址',
                    ),
                    h(
                      Button,
                      {
                        style: { height: 24, padding: '0 8px', fontSize: 11 },
                        onClick: () => setTarget(connection.id),
                      },
                      target === connection.id ? '已选为发送目标' : '设为发送目标',
                    ),
                    h(
                      Button,
                      {
                        kind: 'danger',
                        onClick: async () => {
                          if (!window.confirm('删除该连接？')) return
                          try {
                            await api('/im/connections', { action: 'delete', id: connection.id })
                            await reload()
                            toast('已删除')
                          } catch (cause) {
                            toast(cause.message)
                          }
                        },
                      },
                      '删除',
                    ),
                  ),
                ),
              ),
          h(
            'div',
            { style: { ...s.row, marginTop: 12 } },
            h(
              Field,
              { label: '平台' },
              h(
                'select',
                {
                  style: { ...s.input, width: '100%' },
                  value: draft.platform,
                  onChange: (event) => setDraft({ ...draft, platform: event.target.value }),
                },
                PLATFORMS.map(([value, text_]) => h('option', { key: value, value }, text_)),
              ),
            ),
            h(
              Field,
              { label: '标签' },
              h('input', {
                style: { ...s.input, width: '100%' },
                value: draft.label,
                onChange: (event) => setDraft({ ...draft, label: event.target.value }),
              }),
            ),
            draft.platform === 'qq'
              ? h(
                  Field,
                  { label: 'AppID', hint: 'QQ 开发者平台的机器人 AppID' },
                  h('input', {
                    style: { ...s.input, width: '100%' },
                    value: draft.appId ?? '',
                    onChange: (event) => setDraft({ ...draft, appId: event.target.value }),
                  }),
                )
              : h(
              Field,
              { label: 'Webhook URL', hint: '钉钉/飞书机器人地址；通用 webhook 填任意 HTTP 端点' },
              h('input', {
                style: { ...s.input, width: '100%' },
                placeholder: 'https://oapi.dingtalk.com/robot/send?access_token=…',
                value: draft.url,
                onChange: (event) => setDraft({ ...draft, url: event.target.value }),
              }),
            ),
            draft.platform === 'qq'
              ? h(
                  'label',
                  { style: { ...s.meta, display: 'flex', alignItems: 'center', gap: 4, marginTop: 18 } },
                  h('input', {
                    type: 'checkbox',
                    checked: Boolean(draft.sandbox),
                    onChange: (event) => setDraft({ ...draft, sandbox: event.target.checked }),
                  }),
                  '使用 sandbox.api.sgroup.qq.com',
                )
              : null,
            h(
              Field,
              { label: draft.platform === 'qq' ? 'AppSecret' : '加签 secret（可空）' },
              h('input', {
                style: { ...s.input, width: '100%' },
                type: 'password',
                value: draft.secret,
                onChange: (event) => setDraft({ ...draft, secret: event.target.value }),
              }),
            ),
            h(
              Button,
              {
                kind: 'primary',
                disabled: busy || (draft.platform === 'qq' ? !String(draft.appId ?? '').trim() || !String(draft.secret ?? '').trim() : !draft.url.trim()),
                onClick: async () => {
                  setBusy(true)
                  try {
                    const created = await api('/im/connections', { action: 'create', ...draft })
                    setTarget(created.connection.id)
                    setDraft({ platform: 'dingtalk', label: '', url: '', secret: '', autoReply: false })
                    await reload()
                    toast('连接已添加')
                  } catch (cause) {
                    toast(cause.message)
                  } finally {
                    setBusy(false)
                  }
                },
              },
              '添加连接',
            ),
          ),
        ),
        h(
          'div',
          { style: s.card },
          h('div', { style: s.cardHead }, h('h3', { style: s.h3 }, '发送测试'), h('span', { style: s.meta }, target ? '目标已选' : '先在上方选择发送目标')),
          h(
            'div',
            { style: s.row },
            h('input', {
              style: { ...s.input, flex: '1 1 280px' },
              placeholder: '消息内容',
              value: text,
              onChange: (event) => setText(event.target.value),
            }),
            h(
              Button,
              {
                kind: 'primary',
                disabled: busy || !text.trim() || !target,
                onClick: async () => {
                  setBusy(true)
                  try {
                    const result = await api('/im/connections', { action: 'send', id: target, text })
                    toast(`已发送（HTTP ${result.status}）`)
                    setText('')
                  } catch (cause) {
                    toast(cause.message)
                  } finally {
                    setBusy(false)
                  }
                },
              },
              '发送',
            ),
          ),
        ),
        h(
          'div',
          { style: s.card },
          h(
            'div',
            { style: s.cardHead },
            h('h3', { style: s.h3 }, '收件箱'),
            h('span', { style: s.chip() }, `${messages.length} 条`),
            h('span', { style: s.spacer }),
            messages.length > 0
              ? h(
                  Button,
                  {
                    onClick: async () => {
                      try {
                        await api('/im/inbox', { action: 'clear' })
                        await reload()
                        toast('已清空')
                      } catch (cause) {
                        toast(cause.message)
                      }
                    },
                  },
                  '清空',
                )
              : null,
          ),
          messages.length === 0
            ? h(Empty, { text: '还没有入站消息', hint: '把「复制入站地址」配到平台的事件订阅里，POST JSON 即可' })
            : h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 260, overflow: 'auto' } },
                messages
                  .slice()
                  .reverse()
                  .map((message) =>
                    h(
                      'div',
                      { key: message.id, style: { display: 'flex', gap: 10, padding: '6px 8px', borderRadius: 8, background: t.inset } },
                      h('span', { style: { ...s.meta, fontFamily: t.mono, minWidth: 60 } }, message.at.slice(11, 19)),
                      h('span', { style: s.chip() }, message.platform),
                      h('span', { style: { fontSize: 12 } }, message.text),
                    ),
                  ),
              ),
        ),
      )
    }

    /* ------------------------------------------------------------------ panel */

    const SECTIONS = [
      { id: 'personas', label: '人格', hint: '系统提示片段', view: PersonasView },
      { id: 'credentials', label: 'Git 凭据', hint: '按主机保管 push 凭据', view: CredentialsView },
      { id: 'media', label: '媒体库', hint: '加密存储与预览', view: MediaView },
      { id: 'im', label: 'IM 机器人', hint: 'webhook 进出站', view: ImView },
    ]

    function ChironPanel({ onClose }) {
      const [status, setStatus] = useState(null)
      const [active, setActive] = useState(pendingSection ?? 'credentials')
      const [busy, setBusy] = useState('')

      useEffect(() => {
        if (pendingSection) {
          setActive(pendingSection)
          pendingSection = null
        }
      }, [])

      const reload = useCallback(async () => {
        try {
          setStatus(await api('/features'))
        } catch (cause) {
          toastBus.push(cause.message)
        }
      }, [])

      useEffect(() => {
        reload()
      }, [reload])

      useEffect(() => {
        const onKey = (event) => {
          if (event.key === 'Escape') onClose()
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [onClose])

      const features = status?.features ?? {}
      const enabledSections = SECTIONS.filter((section) => features[section.id]?.enabled)
      const current = enabledSections.find((section) => section.id === active) ?? enabledSections[0]
      const View = current?.view

      const toggle = async (id, enabled) => {
        setBusy(id)
        try {
          setStatus(await api('/features', { id, enabled }))
          toastBus.push(`${id} 已${enabled ? '启用' : '关闭'}`)
        } catch (cause) {
          toastBus.push(cause.message)
        } finally {
          setBusy('')
        }
      }

      return h(
        'div',
        { style: s.overlay, onClick: (event) => event.target === event.currentTarget && onClose() },
        h(
          'div',
          { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Chiron', style: s.panel },
          h(
            'div',
            { style: s.header },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8 } },
              h('span', {
                style: {
                  width: 22,
                  height: 22,
                  borderRadius: 7,
                  background: t.brand,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: 12,
                  color: '#fff',
                  fontWeight: 700,
                },
              }, 'C'),
              h('span', { style: { fontSize: 14, fontWeight: 600 } }, 'Chiron'),
            ),
            h('span', { style: s.meta }, '凭据 · 媒体 · IM'),
            h('span', { style: s.spacer }),
            h(Button, { onClick: reload }, '刷新'),
            h(Button, { onClick: onClose }, '关闭'),
          ),
          h(
            'div',
            { style: s.rail },
            SECTIONS.map((section) => {
              const info = features[section.id]
              return h(
                'button',
                {
                  key: section.id,
                  type: 'button',
                  onClick: () => setActive(section.id),
                  style: s.railItem(current?.id === section.id),
                },
                h('span', { style: { flex: '1 1 auto' } }, section.label),
                h(Switch, {
                  checked: Boolean(info?.enabled),
                  busy: busy === section.id,
                  onChange: (next) => toggle(section.id, next),
                }),
              )
            }),
            h('span', { style: { flex: '1 1 auto' } }),
            h('p', { style: { ...s.meta, padding: '0 8px' } }, '关闭一项会立即释放它的路由与命令'),
          ),
          h('div', { style: s.content }, View ? h(View, { toast: (message) => toastBus.push(message) }) : h(Empty, { text: '没有启用的功能' })),
        ),
      )
    }

    /* ------------------------------------------------------- composer + seats */

    function ChironComposerDock() {
      const [busy, setBusy] = useState(false)
      const input = useRef(null)

      const upload = async (files) => {
        if (!files || files.length === 0) return
        setBusy(true)
        try {
          for (const file of files) {
            const base64 = await new Promise((resolve, reject) => {
              const reader = new FileReader()
              reader.onload = () => resolve(String(reader.result).split(',')[1] || '')
              reader.onerror = () => reject(new Error('读取失败'))
              reader.readAsDataURL(file)
            })
            await api('/media/upload', {
              name: file.name,
              mime: file.type || 'application/octet-stream',
              folderId: 'root',
              data: base64,
            })
          }
          toastBus.push(`已上传 ${files.length} 个文件到媒体库`)
        } catch (cause) {
          toastBus.push(cause.message)
        } finally {
          setBusy(false)
        }
      }

      return h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '2px 4px', fontSize: 12 } },
        h('span', { style: { ...s.meta, fontSize: 11 } }, 'Chiron'),
        h(
          Button,
          { style: { height: 24, padding: '0 10px', fontSize: 11 }, onClick: () => openSection('media') },
          '媒体库',
        ),
        h(
          'label',
          {
            style: {
              ...s.button,
              height: 24,
              padding: '0 10px',
              fontSize: 11,
              display: 'inline-flex',
              alignItems: 'center',
              cursor: 'pointer',
            },
          },
          busy ? '上传中…' : '上传',
          h('input', {
            ref: input,
            type: 'file',
            multiple: true,
            style: { display: 'none' },
            onChange: (event) => {
              upload([...(event.target.files || [])])
              event.target.value = ''
            },
          }),
        ),
      )
    }

    function ChironOverlay() {
      // Hooks must run unconditionally: the toast host is mounted for the whole
      // session, so actions rendered in other slots can report their outcome even
      // while the panel is closed.
      const message = useToast()
      const isOpen = useOpen()
      return h(
        React.Fragment,
        null,
        isOpen ? h(ChironPanel, { onClose: () => setOpen(false) }) : null,
        message ? h('div', { style: s.toast }, message) : null,
      )
    }

    function ChironLauncher({ wide }) {
      return h(
        'button',
        {
          type: 'button',
          title: 'Chiron',
          'aria-label': 'Chiron',
          onClick: () => setOpen(true),
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: wide ? 'flex-start' : 'center',
            gap: 8,
            height: 30,
            padding: wide ? '0 10px' : 0,
            width: wide ? '100%' : 30,
            fontSize: 12,
            color: t.text,
            background: 'transparent',
            border: `1px solid ${t.border}`,
            borderRadius: 8,
            cursor: 'pointer',
          },
        },
        h('span', {
          style: {
            width: 16,
            height: 16,
            borderRadius: 5,
            background: t.brand,
            color: '#fff',
            fontSize: 10,
            fontWeight: 700,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
          },
        }, 'C'),
        wide ? h('span', null, 'Chiron') : null,
      )
    }

    function ChironSettingsSection() {
      return h(ChironPanel, { onClose: () => setOpen(false) })
    }

    /* --------------------------------------------- selection + answer actions */

    const TEXT_CAPTURE_ID = 'chiron-media-capture'

    function ChironTextView({ dismiss, readText, clearSelection }) {
      const [busy, setBusy] = useState(false)
      return h(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: 6,
            borderRadius: 10,
            background: t.surface,
            border: `1px solid ${t.border}`,
            boxShadow: '0 10px 28px rgba(0,0,0,0.24)',
          },
        },
        h(
          Button,
          {
            kind: 'primary',
            style: { height: 26, fontSize: 12 },
            disabled: busy,
            onClick: async () => {
              // Markdown is rebuilt from the live DOM range before anything clears
              // the selection; readText() alone would save plain text.
              const text = selectionMarkdown() || (typeof readText === 'function' ? readText() : null)
              if (!text || !text.trim()) {
                toastBus.push('没有可保存的选中文本')
                return
              }
              setBusy(true)
              try {
                const stamp = new Date().toISOString().replace(/[:.]/g, '-')
                await saveTextToLibrary(text, `selection-${stamp}.md`)
                note('selection-saved', { length: text.length, markdown: text !== readText?.() })
                toastBus.push(`已保存到媒体库（${text.length} 字，保留 Markdown）`)
                clearSelection?.()
                dismiss?.()
              } catch (cause) {
                toastBus.push(cause.message)
              } finally {
                setBusy(false)
              }
            },
          },
          busy ? '保存中…' : '保存到媒体库',
        ),
        h(Button, { style: { height: 26, fontSize: 12 }, onClick: () => dismiss?.() }, '取消'),
      )
    }

    /** Fire-and-forget diagnostic note; the Host appends it to client-notes.json. */
    function note(kind, data) {
      try {
        void fetch(`${API}/client-note`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ kind, ...data }),
          credentials: 'same-origin',
        }).catch(() => {})
      } catch {
        /* diagnostics only */
      }
    }

    function ChironSaveAnswer(props) {
      const [busy, setBusy] = useState(false)
      const messageId = props?.messageId
      const useChat = props?.useChat
      const [failReason, setFailReason] = useState('')

      // Hooks run during render only. Reading the snapshot in the click handler
      // returned an empty store (measured: top keys [] and 0 nodes), so the hook
      // is called here and the value is kept in a ref for the handler.
      const selectSnapshot = useCallback((snapshot) => snapshot, [])
      const chatHook = typeof useChat === 'function' ? useChat : () => undefined
      const snapshot = chatHook(selectSnapshot)
      const snapshotRef = useRef(snapshot)
      snapshotRef.current = snapshot

      useEffect(() => {
        try {
          console.debug('[dsh-chiron] assistant action props:', Object.keys(props ?? {}))
        } catch {
          /* ignore */
        }
        note('assistant-action-mount', {
          props: Object.keys(props ?? {}),
          hasUseChat: typeof props?.useChat === 'function',
          hasMessageId: Boolean(props?.messageId),
        })
      }, [])

      return h(
        'button',
        {
          type: 'button',
          title: failReason || '保存整段回答到媒体库',
          'aria-label': '保存整段回答到媒体库',
          'data-chiron': 'save-answer',
          disabled: busy,
          onClick: async (event) => {
            event?.stopPropagation?.()
            event?.preventDefault?.()
            setBusy(true)
            setFailReason('')
            note('assistant-action-click', { messageId: String(messageId ?? '') })
            try {
              const current = snapshotRef.current
              let text = ''
              if (typeof useChat !== 'function') {
                setFailReason('该插槽未提供 useChat，无法读取正文')
                toastBus.push('无法读取回答正文：插槽未提供 useChat')
              } else if (!current) {
                setFailReason('会话快照尚未就绪')
                toastBus.push('会话快照尚未就绪，请稍后重试')
              } else {
                text = deepFindAnswer(current, messageId)
                if (!text || !text.trim()) {
                  setFailReason('没有读到这段回答的正文')
                  note('assistant-action-shape', snapshotShape(current))
                  toastBus.push('没有读到这段回答的正文（已记录节点结构，供定位）')
                } else {
                  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
                  await saveTextToLibrary(text, `answer-${stamp}.md`)
                  note('assistant-action-saved', { length: text.length })
                  toastBus.push(`已回答保存到媒体库（${text.length} 字）`)
                }
              }
            } catch (cause) {
              const message = cause?.message ?? String(cause)
              setFailReason(message)
              note('assistant-action-error', { message })
              toastBus.push(`保存失败：${message}`)
            } finally {
              setBusy(false)
            }
          },
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: 24,
            height: 24,
            padding: 0,
            background: 'transparent',
            border: 'none',
            borderRadius: 6,
            color: 'inherit',
            opacity: busy ? 0.5 : 0.75,
            cursor: 'pointer',
            fontSize: 11,
          },
        },
        '存',
      )
    }

    /* ---------------------------------------------------------------- register */

    return {
      inject: ['slots'],
      apply(ctx) {
        activeCtx = ctx
        const registered = []
        const failures = []

        const tryRegister = (slot, options, component) => {
          try {
            ctx.slots.inject(slot, () => {
              const dispose = ctx.slots.register({ name: slot, ...options }, component)
              registered.push(options.id ?? options.key ?? slot)
              return dispose
            })
          } catch (error) {
            failures.push(`${slot}: ${error && error.message ? error.message : String(error)}`)
          }
        }

        tryRegister('shell.overlay', { id: 'dsh-chiron-panel', order: 900 }, ChironOverlay)
        tryRegister('sidebar.footer.action', { id: 'dsh-chiron-launcher', order: 40, label: 'Chiron' }, ChironLauncher)
        tryRegister('settings.section', { id: 'dsh-chiron', order: 60, label: 'Chiron' }, ChironSettingsSection)
        tryRegister('conversation.composer.dock', { id: 'dsh-chiron-media-dock', order: 50 }, ChironComposerDock)
        tryRegister(
          'conversation.chat.assistant-actions',
          { id: 'chiron-save-answer', order: 5 },
          ChironSaveAnswer,
        )
        tryRegister('conversation.chat.text-interaction', { key: TEXT_CAPTURE_ID }, ChironTextView)

        try {
          const uiConversation = svc('uiConversation')
          if (uiConversation?.interactions?.register) {
            uiConversation.interactions.register({
              id: TEXT_CAPTURE_ID,
              onInteraction(request) {
                if (request.trigger !== 'contextmenu' || !request.hasSelection) return
                const text = request.readText()
                if (text === null || text.trim() === '') return
                request.open()
              },
            })
            registered.push('text-interaction:' + TEXT_CAPTURE_ID)
          } else {
            failures.push('text-interaction: uiConversation service unavailable')
          }
        } catch (error) {
          failures.push(`text-interaction: ${error && error.message ? error.message : String(error)}`)
        }

        try {
          void fetch(`${API}/client-hello`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              revision: REVISION,
              slots: registered,
              failures,
              userAgent: typeof navigator === 'undefined' ? '' : navigator.userAgent,
            }),
            credentials: 'same-origin',
          }).catch(() => {})
        } catch {
          /* diagnostics only */
        }
      },
    }
  },
})
