/**
 * dsh-chiron — Client half.
 *
 * Entry points (each registered independently so one failing seat cannot hide
 * the others):
 *   1. `shell.overlay`      — the Chiron panel itself (full-screen dialog)
 *   2. `sidebar.footer.action` — the button that opens it
 *   3. `settings.section`   — the same panel inside Settings
 *
 * The panel talks to `/api/chiron/...`; the connection layer authenticates the
 * call, so no token handling lives here. A one-shot beacon records whether this
 * module actually ran in the browser, which is the only way to tell "not
 * delivered" from "rendered nothing" without browser control.
 */

window.__ModuleLoader__.load({
  id: 'dsh-chiron',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useState } = React

    const API = '/api/chiron'
    const REVISION = '1.2.0'

    /* ------------------------------------------------------------ open state */

    let open = false
    const listeners = new Set()
    const setOpen = (next) => {
      open = next
      for (const listener of [...listeners]) {
        try {
          listener()
        } catch {
          /* a listener must not break the others */
        }
      }
    }
    const useOpen = () => {
      const [, force] = useState(0)
      useEffect(() => {
        const listener = () => force((value) => value + 1)
        listeners.add(listener)
        return () => listeners.delete(listener)
      }, [])
      return open
    }

    /* ----------------------------------------------------------------- utils */

    const css = {
      card: {
        border: '1px solid var(--dsw-alias-border-secondary, rgba(0,0,0,0.12))',
        borderRadius: 10,
        padding: 14,
        background: 'var(--dsw-alias-bg-secondary, rgba(0,0,0,0.02))',
      },
      row: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      input: {
        flex: '1 1 140px',
        minWidth: 110,
        padding: '6px 8px',
        fontSize: 13,
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-secondary, rgba(0,0,0,0.16))',
        background: 'var(--dsw-alias-bg-primary, #fff)',
        color: 'inherit',
      },
      button: {
        padding: '6px 12px',
        fontSize: 13,
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-secondary, rgba(0,0,0,0.16))',
        background: 'var(--dsw-alias-bg-primary, #fff)',
        color: 'inherit',
        cursor: 'pointer',
      },
      primary: {
        padding: '6px 14px',
        fontSize: 13,
        borderRadius: 6,
        border: '1px solid transparent',
        background: 'var(--dsw-alias-accent-fill, #247bbf)',
        color: '#fff',
        cursor: 'pointer',
      },
      danger: {
        padding: '4px 10px',
        fontSize: 12,
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-secondary, rgba(0,0,0,0.16))',
        background: 'transparent',
        color: 'var(--dsw-alias-danger-fill, #c0392b)',
        cursor: 'pointer',
      },
      table: { width: '100%', borderCollapse: 'collapse', fontSize: 13 },
      th: { textAlign: 'left', fontWeight: 500, padding: '6px 8px', opacity: 0.62, fontSize: 12 },
      td: { padding: '7px 8px', borderTop: '1px solid var(--dsw-alias-border-secondary, rgba(0,0,0,0.08))' },
      error: { color: 'var(--dsw-alias-danger-fill, #c0392b)', fontSize: 13, margin: '0 0 8px' },
      hint: { fontSize: 12, opacity: 0.6, margin: 0 },
      mono: { fontFamily: 'var(--dsw-font-mono, monospace)', fontSize: 12 },
    }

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
      if (!response.ok) throw new Error(body.error || `request failed (${response.status})`)
      return body
    }

    function Toggle({ enabled, onChange, busy }) {
      return h(
        'button',
        {
          onClick: () => onChange(!enabled),
          disabled: Boolean(busy),
          role: 'switch',
          'aria-checked': enabled ? 'true' : 'false',
          style: {
            width: 42,
            height: 22,
            borderRadius: 11,
            border: '1px solid var(--dsw-alias-border-secondary, rgba(0,0,0,0.16))',
            background: enabled ? 'var(--dsw-alias-accent-fill, #247bbf)' : 'rgba(0,0,0,0.12)',
            position: 'relative',
            cursor: 'pointer',
            flex: '0 0 auto',
          },
        },
        h('span', {
          style: {
            position: 'absolute',
            top: 2,
            left: enabled ? 22 : 2,
            width: 16,
            height: 16,
            borderRadius: 8,
            background: '#fff',
            transition: 'left 120ms ease',
          },
        }),
      )
    }

    /* ------------------------------------------------------------ credentials */

    function CredentialsPanel() {
      const [entries, setEntries] = useState([])
      const [error, setError] = useState('')
      const [draft, setDraft] = useState({ host: '', kind: 'https-token', label: '', username: '' })
      const [secretFor, setSecretFor] = useState(null)
      const [secretValue, setSecretValue] = useState('')
      const [note, setNote] = useState('')
      const [busy, setBusy] = useState(false)

      const reload = useCallback(async () => {
        try {
          const body = await api('/credentials/entries')
          setEntries(Array.isArray(body.entries) ? body.entries : [])
          setError('')
        } catch (cause) {
          setError(cause.message)
        }
      }, [])

      useEffect(() => {
        reload()
      }, [reload])

      const run = async (fn) => {
        setBusy(true)
        setError('')
        try {
          await fn()
          await reload()
        } catch (cause) {
          setError(cause.message)
        } finally {
          setBusy(false)
        }
      }

      return h(
        'div',
        { style: css.card },
        h('p', { style: css.hint }, '按主机保管 push 凭据；密钥进 Harness 凭据库，列表只显示是否已配置与指纹。模型无法读取或写入。'),
        error ? h('p', { style: css.error }, error) : null,
        note ? h('p', { style: css.hint }, note) : null,
        entries.length > 0
          ? h(
              'table',
              { style: { ...css.table, marginTop: 8 } },
              h(
                'thead',
                null,
                h(
                  'tr',
                  null,
                  h('th', { style: css.th }, '主机'),
                  h('th', { style: css.th }, '类型'),
                  h('th', { style: css.th }, '标签'),
                  h('th', { style: css.th }, '密钥'),
                  h('th', { style: css.th }, '指纹'),
                  h('th', { style: css.th }, ''),
                ),
              ),
              h(
                'tbody',
                null,
                entries.map((entry) =>
                  h(
                    'tr',
                    { key: entry.id },
                    h('td', { style: css.td }, entry.host),
                    h('td', { style: css.td }, entry.kind),
                    h('td', { style: css.td }, entry.label),
                    h('td', { style: css.td }, entry.hasSecret ? '已配置' : '—'),
                    h('td', { style: { ...css.td, ...css.mono } }, entry.fingerprint || '—'),
                    h(
                      'td',
                      { style: { ...css.td, whiteSpace: 'nowrap' } },
                      h(
                        'button',
                        {
                          style: css.button,
                          onClick: () => {
                            setSecretFor(secretFor === entry.id ? null : entry.id)
                            setSecretValue('')
                          },
                        },
                        entry.hasSecret ? '轮换' : '设置密钥',
                      ),
                      h('span', { style: { width: 6, display: 'inline-block' } }),
                      h(
                        'button',
                        {
                          style: css.danger,
                          onClick: () => {
                            if (!window.confirm('删除该主机凭据？使用它的项目将无法再 push。')) return
                            run(() => api('/credentials/entries', { action: 'delete', id: entry.id }))
                          },
                        },
                        '删除',
                      ),
                    ),
                    secretFor === entry.id
                      ? h(
                          'td',
                          { colSpan: 6, style: css.td },
                          h(
                            'div',
                            { style: css.row },
                            h('input', {
                              style: css.input,
                              type: 'password',
                              autoComplete: 'off',
                              placeholder: entry.kind === 'ssh-key' ? '粘贴私钥 PEM' : '粘贴 token / 密码',
                              value: secretValue,
                              onChange: (event) => setSecretValue(event.target.value),
                            }),
                            h(
                              'button',
                              {
                                style: css.primary,
                                disabled: busy || secretValue.length === 0,
                                onClick: () =>
                                  run(async () => {
                                    await api('/credentials/entries', { action: 'secret', id: entry.id, secret: secretValue })
                                    setSecretFor(null)
                                    setSecretValue('')
                                    setNote('密钥已保存（不可再读取，只能轮换）')
                                  }),
                              },
                              '保存',
                            ),
                          ),
                        )
                      : null,
                  ),
                ),
              ),
            )
          : h('p', { style: { ...css.hint, marginTop: 8 } }, '还没有凭据。'),
        h(
          'div',
          { style: { ...css.row, marginTop: 12 } },
          h('input', {
            style: css.input,
            placeholder: 'github.com',
            value: draft.host,
            onChange: (event) => setDraft({ ...draft, host: event.target.value }),
          }),
          h(
            'select',
            {
              style: { ...css.input, flex: '0 0 170px' },
              value: draft.kind,
              onChange: (event) => setDraft({ ...draft, kind: event.target.value }),
            },
            h('option', { value: 'https-token' }, 'HTTPS token'),
            h('option', { value: 'https-basic' }, 'HTTPS 用户名 + 密码'),
            h('option', { value: 'ssh-key' }, 'SSH 私钥'),
          ),
          draft.kind === 'https-basic'
            ? h('input', {
                style: css.input,
                placeholder: '用户名',
                value: draft.username,
                onChange: (event) => setDraft({ ...draft, username: event.target.value }),
              })
            : null,
          h('input', {
            style: css.input,
            placeholder: '标签（可留空）',
            value: draft.label,
            onChange: (event) => setDraft({ ...draft, label: event.target.value }),
          }),
          h(
            'button',
            {
              style: css.primary,
              disabled: busy || draft.host.trim().length === 0,
              onClick: () =>
                run(async () => {
                  await api('/credentials/entries', { action: 'create', ...draft })
                  setDraft({ host: '', kind: 'https-token', label: '', username: '' })
                }),
            },
            '添加',
          ),
        ),
      )
    }

    /* ------------------------------------------------------------------ media */

    function downloadItem(item) {
      api(`/media/download?id=${encodeURIComponent(item.id)}`).then((body) => {
        const binary = atob(body.data)
        const bytes = new Uint8Array(binary.length)
        for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
        const url = URL.createObjectURL(new Blob([bytes], { type: item.mime || 'application/octet-stream' }))
        const anchor = document.createElement('a')
        anchor.href = url
        anchor.download = item.name
        anchor.click()
        URL.revokeObjectURL(url)
      })
    }

    /** Loads one item for inline preview: images as a data URL, text decoded, others metadata only. */
    async function loadPreview(item) {
      const body = await api(`/media/download?id=${encodeURIComponent(item.id)}`)
      const mime = item.mime || 'application/octet-stream'
      if (mime.startsWith('image/')) {
        return { kind: 'image', name: item.name, mime, src: `data:${mime};base64,${body.data}` }
      }
      if (mime.startsWith('text/') || /json|xml|javascript|markdown|csv/.test(mime)) {
        const text = new TextDecoder().decode(
          Uint8Array.from(atob(body.data), (character) => character.charCodeAt(0)),
        )
        return { kind: 'text', name: item.name, mime, text: text.slice(0, 20000) }
      }
      return { kind: 'other', name: item.name, mime, size: item.size }
    }

    function saveTextToLibrary(text, name) {
      const bytes = new TextEncoder().encode(text)
      let binary = ''
      for (const byte of bytes) binary += String.fromCharCode(byte)
      return api('/media/upload', {
        name,
        mime: 'text/markdown',
        folderId: 'root',
        data: btoa(binary),
      })
    }

    function MediaPanel() {
      const [tree, setTree] = useState({ folders: [], items: [], usage: { items: 0, bytes: 0, blobs: 0 } })
      const [error, setError] = useState('')
      const [folderName, setFolderName] = useState('')
      const [folderId, setFolderId] = useState('root')
      const [busy, setBusy] = useState(false)
      const [note, setNote] = useState('')
      const [preview, setPreview] = useState(null)
      const [previewError, setPreviewError] = useState('')

      const reload = useCallback(async () => {
        try {
          setTree(await api('/media/tree'))
          setError('')
        } catch (cause) {
          setError(cause.message)
        }
      }, [])

      useEffect(() => {
        reload()
      }, [reload])

      const upload = async (files) => {
        if (!files || files.length === 0) return
        setBusy(true)
        setError('')
        try {
          for (const file of files) {
            const base64 = await new Promise((resolve, reject) => {
              const reader = new FileReader()
              reader.onload = () => resolve(String(reader.result).split(',')[1] || '')
              reader.onerror = () => reject(new Error('read failed'))
              reader.readAsDataURL(file)
            })
            const result = await api('/media/upload', { name: file.name, mime: file.type, folderId, data: base64 })
            setNote(result.deduplicated ? `${file.name} 内容已存在，引用 +1` : `${file.name} 已加密入库`)
          }
          await reload()
        } catch (cause) {
          setError(cause.message)
        } finally {
          setBusy(false)
        }
      }

      const folderLabel = (id) => {
        if (id === 'root') return '/'
        const folder = tree.folders.find((entry) => entry.id === id)
        return folder ? `/${folder.name}` : '?'
      }

      return h(
        'div',
        { style: css.card },
        h('p', { style: css.hint }, 'AES-256-GCM 加密落盘，按内容 HMAC 去重，文件夹是真实树，全局可读。'),
        error ? h('p', { style: css.error }, error) : null,
        note ? h('p', { style: css.hint }, note) : null,
        h(
          'p',
          { style: { ...css.hint, marginTop: 6 } },
          `${tree.usage.items} 项 · ${tree.usage.bytes} 字节 · ${tree.usage.blobs} 个 blob · ${tree.folders.length} 个文件夹`,
        ),
        h(
          'div',
          { style: { ...css.row, marginTop: 10 } },
          h('input', {
            style: css.input,
            placeholder: '新文件夹名',
            value: folderName,
            onChange: (event) => setFolderName(event.target.value),
          }),
          h(
            'button',
            {
              style: css.button,
              disabled: busy || folderName.trim().length === 0,
              onClick: async () => {
                setBusy(true)
                try {
                  await api('/media/folder', { action: 'create', name: folderName.trim(), parentId: 'root' })
                  setFolderName('')
                  await reload()
                } catch (cause) {
                  setError(cause.message)
                } finally {
                  setBusy(false)
                }
              },
            },
            '建文件夹',
          ),
          h(
            'select',
            {
              style: { ...css.input, flex: '0 0 160px' },
              value: folderId,
              onChange: (event) => setFolderId(event.target.value),
            },
            h('option', { value: 'root' }, '/（根）'),
            tree.folders.map((folder) => h('option', { key: folder.id, value: folder.id }, `/${folder.name}`)),
          ),
          h('input', {
            type: 'file',
            multiple: true,
            style: { fontSize: 12 },
            onChange: (event) => {
              upload(event.target.files)
              event.target.value = ''
            },
          }),
        ),
        tree.items.length > 0
          ? h(
              'table',
              { style: { ...css.table, marginTop: 10 } },
              h(
                'thead',
                null,
                h(
                  'tr',
                  null,
                  h('th', { style: css.th }, '名称'),
                  h('th', { style: css.th }, '位置'),
                  h('th', { style: css.th }, '大小'),
                  h('th', { style: css.th }, ''),
                ),
              ),
              h(
                'tbody',
                null,
                tree.items.map((item) =>
                  h(
                    'tr',
                    { key: item.id },
                    h('td', { style: css.td }, item.name),
                    h('td', { style: css.td }, folderLabel(item.folderId)),
                    h('td', { style: css.td }, `${item.size} B`),
                    h(
                      'td',
                      { style: { ...css.td, whiteSpace: 'nowrap' } },
                      h(
                        'button',
                        {
                          style: css.button,
                          onClick: async () => {
                            setPreviewError('')
                            try {
                              setPreview(await loadPreview(item))
                            } catch (cause) {
                              setPreviewError(cause.message)
                            }
                          },
                        },
                        '预览',
                      ),
                      h('span', { style: { width: 6, display: 'inline-block' } }),
                      h('button', { style: css.button, onClick: () => downloadItem(item) }, '下载'),
                      h('span', { style: { width: 6, display: 'inline-block' } }),
                      h(
                        'button',
                        {
                          style: css.danger,
                          onClick: async () => {
                            if (!window.confirm(`删除 ${item.name}？`)) return
                            try {
                              await api('/media/delete', { id: item.id })
                              await reload()
                            } catch (cause) {
                              setError(cause.message)
                            }
                          },
                        },
                        '删除',
                      ),
                    ),
                  ),
                ),
              ),
            )
          : h('p', { style: { ...css.hint, marginTop: 10 } }, '库里还没有文件。'),
        previewError ? h('p', { style: css.error }, previewError) : null,
        preview
          ? h(
              'div',
              {
                style: {
                  marginTop: 12,
                  padding: 12,
                  borderRadius: 8,
                  border: '1px solid var(--dsw-alias-border-secondary, rgba(0,0,0,0.12))',
                  background: 'var(--dsw-alias-bg-primary, #fff)',
                },
              },
              h(
                'div',
                { style: { ...css.row, marginBottom: 8 } },
                h('strong', { style: { fontSize: 13 } }, preview.name),
                h('span', { style: css.hint }, preview.mime),
                h('span', { style: { flex: '1 1 auto' } }),
                h('button', { style: css.button, onClick: () => setPreview(null) }, '收起'),
              ),
              preview.kind === 'image'
                ? h('img', {
                    src: preview.src,
                    alt: preview.name,
                    style: { maxWidth: '100%', maxHeight: 360, display: 'block', borderRadius: 6 },
                  })
                : preview.kind === 'text'
                  ? h(
                      'pre',
                      {
                        style: {
                          ...css.mono,
                          margin: 0,
                          maxHeight: 320,
                          overflow: 'auto',
                          whiteSpace: 'pre-wrap',
                          wordBreak: 'break-word',
                        },
                      },
                      preview.text,
                    )
                  : h('p', { style: css.hint }, `该类型不支持内联预览（${preview.mime}），请下载后查看。`),
            )
          : null,
      )
    }

    /* --------------------------------------------------------------------- im */

    function ImPanel() {
      const [connections, setConnections] = useState([])
      const [messages, setMessages] = useState([])
      const [error, setError] = useState('')
      const [draft, setDraft] = useState({ platform: 'dingtalk', label: '', url: '', secret: '', autoReply: false })
      const [text, setText] = useState('')
      const [target, setTarget] = useState('')
      const [busy, setBusy] = useState(false)
      const [note, setNote] = useState('')

      const reload = useCallback(async () => {
        try {
          const [c, m] = await Promise.all([api('/im/connections'), api('/im/inbox?limit=50')])
          setConnections(Array.isArray(c.connections) ? c.connections : [])
          setMessages(Array.isArray(m.messages) ? m.messages : [])
          setError('')
        } catch (cause) {
          setError(cause.message)
        }
      }, [])

      useEffect(() => {
        reload()
      }, [reload])

      const run = async (fn) => {
        setBusy(true)
        setError('')
        try {
          await fn()
          await reload()
        } catch (cause) {
          setError(cause.message)
        } finally {
          setBusy(false)
        }
      }

      return h(
        'div',
        { style: css.card },
        h('p', { style: css.hint }, '出站钉钉/飞书/通用 webhook（自动加签）；入站公开监听带 token 校验，只记录不驱动 Agent。'),
        error ? h('p', { style: css.error }, error) : null,
        note ? h('p', { style: css.hint }, note) : null,
        connections.length > 0
          ? h(
              'table',
              { style: { ...css.table, marginTop: 8 } },
              h(
                'thead',
                null,
                h(
                  'tr',
                  null,
                  h('th', { style: css.th }, '平台'),
                  h('th', { style: css.th }, '标签'),
                  h('th', { style: css.th }, '入站地址'),
                  h('th', { style: css.th }, ''),
                ),
              ),
              h(
                'tbody',
                null,
                connections.map((connection) =>
                  h(
                    'tr',
                    { key: connection.id },
                    h('td', { style: css.td }, connection.platform),
                    h('td', { style: css.td }, connection.label),
                    h(
                      'td',
                      { style: { ...css.td, ...css.mono, wordBreak: 'break-all' } },
                      `${location.origin}/chiron-im/inbound?token=${connection.inboundToken}`,
                    ),
                    h(
                      'td',
                      { style: { ...css.td, whiteSpace: 'nowrap' } },
                      h('button', { style: css.button, onClick: () => setTarget(connection.id) }, '设为发送目标'),
                      h('span', { style: { width: 6, display: 'inline-block' } }),
                      h(
                        'button',
                        {
                          style: css.danger,
                          onClick: () => {
                            if (!window.confirm('删除该连接？')) return
                            run(() => api('/im/connections', { action: 'delete', id: connection.id }))
                          },
                        },
                        '删除',
                      ),
                    ),
                  ),
                ),
              ),
            )
          : h('p', { style: { ...css.hint, marginTop: 8 } }, '还没有 IM 连接。'),
        h(
          'div',
          { style: { ...css.row, marginTop: 10 } },
          h(
            'select',
            {
              style: { ...css.input, flex: '0 0 120px' },
              value: draft.platform,
              onChange: (event) => setDraft({ ...draft, platform: event.target.value }),
            },
            h('option', { value: 'dingtalk' }, '钉钉'),
            h('option', { value: 'feishu' }, '飞书'),
            h('option', { value: 'generic' }, '通用'),
          ),
          h('input', {
            style: css.input,
            placeholder: '标签',
            value: draft.label,
            onChange: (event) => setDraft({ ...draft, label: event.target.value }),
          }),
          h('input', {
            style: { ...css.input, flex: '2 1 240px' },
            placeholder: 'webhook URL',
            value: draft.url,
            onChange: (event) => setDraft({ ...draft, url: event.target.value }),
          }),
          h('input', {
            style: css.input,
            type: 'password',
            placeholder: '加签 secret（可留空）',
            value: draft.secret,
            onChange: (event) => setDraft({ ...draft, secret: event.target.value }),
          }),
          h(
            'label',
            { style: { ...css.hint, display: 'flex', alignItems: 'center', gap: 4 } },
            h('input', {
              type: 'checkbox',
              checked: draft.autoReply,
              onChange: (event) => setDraft({ ...draft, autoReply: event.target.checked }),
            }),
            '入站自动回执',
          ),
          h(
            'button',
            {
              style: css.primary,
              disabled: busy || !draft.url.trim(),
              onClick: () =>
                run(async () => {
                  await api('/im/connections', { action: 'create', ...draft })
                  setDraft({ platform: 'dingtalk', label: '', url: '', secret: '', autoReply: false })
                }),
            },
            '添加连接',
          ),
        ),
        h(
          'div',
          { style: { ...css.row, marginTop: 12 } },
          h('input', {
            style: { ...css.input, flex: '2 1 260px' },
            placeholder: '发一条测试消息',
            value: text,
            onChange: (event) => setText(event.target.value),
          }),
          h(
            'button',
            {
              style: css.primary,
              disabled: busy || !text.trim() || !target,
              onClick: () =>
                run(async () => {
                  const result = await api('/im/connections', { action: 'send', id: target, text })
                  setNote(`已发送（HTTP ${result.status}）`)
                  setText('')
                }),
            },
            '发送',
          ),
          h('span', { style: css.hint }, target ? '目标已选' : '先选一个连接'),
        ),
        h(
          'div',
          { style: { marginTop: 12 } },
          h('p', { style: css.hint }, `收件箱（最近 ${messages.length} 条）`),
          messages.length > 0
            ? h(
                'table',
                { style: css.table },
                h(
                  'tbody',
                  null,
                  messages
                    .slice()
                    .reverse()
                    .map((message) =>
                      h(
                        'tr',
                        { key: message.id },
                        h('td', { style: { ...css.td, ...css.mono, whiteSpace: 'nowrap' } }, message.at.slice(11, 19)),
                        h('td', { style: css.td }, message.platform),
                        h('td', { style: css.td }, message.text),
                      ),
                    ),
                ),
              )
            : h('p', { style: css.hint }, '还没有入站消息。'),
          messages.length > 0
            ? h(
                'button',
                { style: css.button, onClick: () => run(() => api('/im/inbox', { action: 'clear' })) },
                '清空收件箱',
              )
            : null,
        ),
      )
    }

    /* ------------------------------------------------------- composer dock */

    function ChironComposerDock() {
      const [note, setNote] = useState('')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')

      const upload = async (files) => {
        if (!files || files.length === 0) return
        setBusy(true)
        setError('')
        try {
          for (const file of files) {
            const base64 = await new Promise((resolve, reject) => {
              const reader = new FileReader()
              reader.onload = () => resolve(String(reader.result).split(',')[1] || '')
              reader.onerror = () => reject(new Error('read failed'))
              reader.readAsDataURL(file)
            })
            const result = await api('/media/upload', {
              name: file.name,
              mime: file.type,
              folderId: 'root',
              data: base64,
            })
            setNote(result.deduplicated ? `${file.name}：内容已存在，引用 +1` : `${file.name} 已加密入库`)
          }
        } catch (cause) {
          setError(cause.message)
        } finally {
          setBusy(false)
        }
      }

      const saveSelection = async () => {
        setError('')
        const text = String(window.getSelection ? window.getSelection() : '').trim()
        if (!text) {
          setError('先在对话里选中一段文字，再点这里保存')
          return
        }
        setBusy(true)
        try {
          const stamp = new Date().toISOString().replace(/[:.]/g, '-')
          await saveTextToLibrary(text, `selection-${stamp}.md`)
          setNote(`已保存 ${text.length} 字到媒体库`)
        } catch (cause) {
          setError(cause.message)
        } finally {
          setBusy(false)
        }
      }

      return h(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            flexWrap: 'wrap',
            padding: '4px 2px',
            fontSize: 12,
          },
        },
        h('span', { style: { opacity: 0.6 } }, 'Chiron'),
        h(
          'button',
          { type: 'button', style: { ...css.button, padding: '3px 9px', fontSize: 12 }, onClick: () => setOpen(true) },
          '媒体库',
        ),
        h(
          'label',
          {
            style: {
              ...css.button,
              padding: '3px 9px',
              fontSize: 12,
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
            },
          },
          busy ? '上传中…' : '上传到媒体库',
          h('input', {
            type: 'file',
            multiple: true,
            style: { display: 'none' },
            onChange: (event) => {
              upload(event.target.files)
              event.target.value = ''
            },
          }),
        ),
        h(
          'button',
          { type: 'button', style: { ...css.button, padding: '3px 9px', fontSize: 12 }, onClick: saveSelection },
          '存选中文本',
        ),
        error ? h('span', { style: { color: 'var(--dsw-alias-danger-fill, #c0392b)' } }, error) : null,
        !error && note ? h('span', { style: { opacity: 0.6 } }, note) : null,
      )
    }

    /* ------------------------------------------------------ panel + launcher */

    const TABS = [
      ['credentials', 'Git 凭据', CredentialsPanel],
      ['media', '媒体库', MediaPanel],
      ['im', 'IM 机器人', ImPanel],
    ]

    function ChironPanel({ onClose }) {
      const [status, setStatus] = useState(null)
      const [error, setError] = useState('')
      const [tab, setTab] = useState('credentials')
      const [busy, setBusy] = useState('')

      const reload = useCallback(async () => {
        try {
          setStatus(await api('/features'))
          setError('')
        } catch (cause) {
          setError(cause.message)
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

      const toggle = async (id, enabled) => {
        setBusy(id)
        setError('')
        try {
          setStatus(await api('/features', { id, enabled }))
        } catch (cause) {
          setError(cause.message)
        } finally {
          setBusy('')
        }
      }

      const features = status?.features ?? {}
      const activeTab = features[tab]?.enabled ? tab : TABS.find(([id]) => features[id]?.enabled)?.[0]
      const Panel = TABS.find(([id]) => id === activeTab)?.[2]

      return h(
        'div',
        {
          style: {
            position: 'fixed',
            inset: 0,
            background: 'rgba(0,0,0,0.38)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 2147483000,
          },
          onClick: (event) => {
            if (event.target === event.currentTarget) onClose()
          },
        },
        h(
          'div',
          {
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': 'Chiron',
            style: {
              width: 'min(920px, 94vw)',
              maxHeight: '86vh',
              overflow: 'auto',
              borderRadius: 14,
              background: 'var(--dsw-alias-bg-primary, #fff)',
              color: 'var(--dsw-alias-text-primary, inherit)',
              boxShadow: '0 24px 64px rgba(0,0,0,0.28)',
              padding: 18,
            },
          },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12 } },
            h('h2', { style: { margin: 0, fontSize: 17 } }, 'Chiron'),
            h('span', { style: { ...css.hint, flex: '1 1 auto' } }, '三个子功能可独立启停，关闭会释放其路由、命令与监听'),
            h('button', { style: css.button, onClick: onClose }, '关闭'),
          ),
          error ? h('p', { style: css.error }, error) : null,
          h(
            'div',
            { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 14 } },
            TABS.map(([id, label]) =>
              h(
                'div',
                {
                  key: id,
                  style: {
                    ...css.card,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    padding: '8px 12px',
                    opacity: features[id]?.enabled ? 1 : 0.72,
                  },
                },
                h('span', { style: { fontSize: 13, fontWeight: 600 } }, label),
                h(Toggle, { enabled: Boolean(features[id]?.enabled), busy: busy === id, onChange: (next) => toggle(id, next) }),
              ),
            ),
          ),
          h(
            'div',
            { style: { display: 'flex', gap: 6, borderBottom: '1px solid var(--dsw-alias-border-secondary, rgba(0,0,0,0.1))', marginBottom: 12 } },
            TABS.map(([id, label]) =>
              h(
                'button',
                {
                  key: id,
                  onClick: () => setTab(id),
                  disabled: !features[id]?.enabled,
                  style: {
                    padding: '7px 12px',
                    fontSize: 13,
                    border: 'none',
                    borderBottom: id === activeTab ? '2px solid var(--dsw-alias-accent-fill, #247bbf)' : '2px solid transparent',
                    background: 'transparent',
                    color: 'inherit',
                    cursor: features[id]?.enabled ? 'pointer' : 'not-allowed',
                    opacity: features[id]?.enabled ? 1 : 0.45,
                  },
                },
                label,
              ),
            ),
          ),
          Panel ? h(Panel) : h('p', { style: css.hint }, '没有已启用的功能。先打开上面的开关。'),
        ),
      )
    }

    function ChironOverlay() {
      const isOpen = useOpen()
      if (!isOpen) return null
      return h(ChironPanel, { onClose: () => setOpen(false) })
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
            gap: 8,
            padding: wide ? '6px 10px' : '6px',
            fontSize: 13,
            borderRadius: 8,
            border: '1px solid var(--dsw-alias-border-secondary, rgba(0,0,0,0.12))',
            background: 'transparent',
            color: 'inherit',
            cursor: 'pointer',
            width: wide ? '100%' : 'auto',
          },
        },
        h(
          'svg',
          { width: 16, height: 16, viewBox: '0 0 24 24', 'aria-hidden': 'true' },
          h('circle', { cx: 12, cy: 12, r: 9, fill: 'none', stroke: 'currentColor', strokeWidth: 2 }),
          h('path', { d: 'M12 7v10M7 12h10', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' }),
        ),
        wide ? h('span', null, 'Chiron') : null,
      )
    }

    function ChironSettingsSection() {
      return h(ChironPanel, { onClose: () => setOpen(false) })
    }

    /* -------------------------------------------------------------- register */

    return {
      inject: ['slots'],
      apply(ctx) {
        const registered = []
        const failures = []

        const tryRegister = (slot, options, component) => {
          try {
            ctx.slots.inject(slot, () => {
              const dispose = ctx.slots.register({ name: slot, ...options }, component)
              registered.push(options.id)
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
          /* the beacon is diagnostic only */
        }
      },
    }
  },
})
