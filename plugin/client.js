/**
 * dsh-chiron — Client half.
 *
 * One Settings page, three independently switchable features. Every call goes to
 * `/api/chiron/...`, which the connection layer authenticates before dispatch.
 * Turning a feature off disposes its routes on the Host, so the panel disappears
 * and its endpoints stop existing in the same click.
 */

window.__ModuleLoader__.load({
  id: 'dsh-chiron',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useState } = React

    const API = '/api/chiron'

    const css = {
      page: { display: 'flex', flexDirection: 'column', gap: 18, padding: '4px 2px' },
      card: {
        border: '1px solid var(--dsw-alias-border-secondary, rgba(0,0,0,0.12))',
        borderRadius: 10,
        padding: 14,
        background: 'var(--dsw-alias-bg-secondary, rgba(0,0,0,0.02))',
      },
      head: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 },
      title: { margin: 0, fontSize: 14, fontWeight: 600 },
      sub: { margin: '0 0 10px', fontSize: 12, opacity: 0.66, lineHeight: 1.6 },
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
          'aria-checked': enabled ? 'true' : 'false',
          role: 'switch',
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
        h('h3', { style: css.title }, 'Git 凭据'),
        h('p', { style: css.sub }, '按主机保管 push 凭据；密钥进 Harness 凭据库，列表只显示是否已配置与指纹。模型无法读取或写入。'),
        error ? h('p', { style: css.error }, error) : null,
        note ? h('p', { style: css.hint }, note) : null,
        entries.length > 0
          ? h(
              'table',
              { style: css.table },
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
          : h('p', { style: css.hint }, '还没有凭据。'),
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
            h('option', { value: 'https-basic' }, 'HTTPS user + password'),
            h('option', { value: 'ssh-key' }, 'SSH key'),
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

    function MediaPanel() {
      const [tree, setTree] = useState({ folders: [], items: [], usage: { items: 0, bytes: 0, blobs: 0 } })
      const [error, setError] = useState('')
      const [folderName, setFolderName] = useState('')
      const [folderId, setFolderId] = useState('root')
      const [busy, setBusy] = useState(false)
      const [note, setNote] = useState('')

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
            const result = await api('/media/upload', {
              name: file.name,
              mime: file.type,
              folderId,
              data: base64,
            })
            setNote(result.deduplicated ? `${file.name} 已存在相同内容，引用 +1` : `${file.name} 已加密入库`)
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
        h('h3', { style: css.title }, '媒体库'),
        h(
          'p',
          { style: css.sub },
          '内容以 AES-256-GCM 加密落盘，按内容 HMAC 去重（不是裸哈希，无法被外部比对），文件夹是真实树。作用域全局：任意会话都可读。',
        ),
        error ? h('p', { style: css.error }, error) : null,
        note ? h('p', { style: css.hint }, note) : null,
        h(
          'p',
          { style: css.hint },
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
        h('h3', { style: css.title }, 'IM 机器人'),
        h(
          'p',
          { style: css.sub },
          '出站：钉钉 / 飞书 / 通用 webhook（自动加签）。入站：第三方平台 POST 到公开监听地址，带 token 校验；只记录消息，不能驱动 Agent。',
        ),
        error ? h('p', { style: css.error }, error) : null,
        note ? h('p', { style: css.hint }, note) : null,
        connections.length > 0
          ? h(
              'table',
              { style: css.table },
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
                      { style: { ...css.td, ...css.mono } },
                      `${location.origin}/chiron-im/inbound?token=${connection.inboundToken}`,
                    ),
                    h(
                      'td',
                      { style: { ...css.td, whiteSpace: 'nowrap' } },
                      h(
                        'button',
                        { style: css.button, onClick: () => setTarget(connection.id) },
                        '选为发送目标',
                      ),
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
          : h('p', { style: css.hint }, '还没有 IM 连接。'),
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
                {
                  style: css.button,
                  onClick: () => run(() => api('/im/inbox', { action: 'clear' })),
                },
                '清空收件箱',
              )
            : null,
        ),
      )
    }

    /* ---------------------------------------------------------------- section */

    function ChironSection() {
      const [status, setStatus] = useState(null)
      const [error, setError] = useState('')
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

      return h(
        'div',
        { style: css.page },
        h(
          'div',
          null,
          h('h2', { style: { margin: '0 0 6px', fontSize: 16 } }, 'Chiron'),
          h(
            'p',
            { style: css.sub },
            '三个子功能可独立启停：关掉即释放它的路由、命令与监听，不需要重启 Host。状态保存在 DSH 数据目录，不改 profile 配置。',
          ),
          error ? h('p', { style: css.error }, error) : null,
        ),

        Object.entries(features).map(([id, info]) =>
          h(
            'div',
            { key: id, style: { ...css.card, display: 'flex', alignItems: 'center', gap: 12 } },
            h(
              'div',
              { style: { flex: '1 1 auto' } },
              h('div', { style: { fontSize: 14, fontWeight: 600 } }, info.label),
              h(
                'div',
                { style: css.hint },
                `${id} · ${info.mounted ? '已挂载' : '未挂载'}${info.error ? ` · ${info.error}` : ''}`,
              ),
            ),
            h(Toggle, { enabled: info.enabled, busy: busy === id, onChange: (next) => toggle(id, next) }),
          ),
        ),

        features.credentials?.enabled ? h(CredentialsPanel) : null,
        features.media?.enabled ? h(MediaPanel) : null,
        features.im?.enabled ? h(ImPanel) : null,

        h('p', { style: css.hint }, '会话命令：/chiron（功能状态）、/git-cred、/chiron-media、/chiron-im。'),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: 'dsh-chiron',
              order: 60,
              label: 'Chiron',
            },
            ChironSection,
          ),
        )
      },
    }
  },
})
