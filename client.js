/**
 * dsh-session-migrate —— 浏览器半区。
 *
 * 两个注册点：
 *  1. `sidebar.workspaces.session.menu.item`：会话行「更多」菜单里的「移动到工作区…」；
 *  2. `shell.overlay`：工作区选择对话框（超时/失败都留在对话框里，不打断会话）。
 *
 * 所有数据操作都走宿主半区的同源路由 POST /__dsh-session-migrate/api，
 * 与 Agent 的 `session_migrate` 工具共用同一套宿主实现。
 */
(function () {
  if (typeof window === 'undefined') return

  window.__ModuleLoader__.load({
    id: 'dsh-session-migrate',
    factory(require) {
      const React = require('react')
      const h = React.createElement

      const PLUGIN_ID = 'dsh-session-migrate'
      const API = '/__dsh-session-migrate/api'
      const NS = 'sessionMigrate'
      const MENU_ID = 'session-migrate.move'
      const DIALOG_ID = 'session-migrate.dialog'

      // 宿主的 MenuItemButton 是隐式 baseline external；拿不到时退化成同外观的按钮。
      let MenuItemButton = null
      try {
        MenuItemButton = require('@deepseek-ai/dsh-client-ui-primitives').MenuItemButton ?? null
      } catch {
        MenuItemButton = null
      }

      const DICT = {
        zh: {
          menuLabel: '移动到工作区…',
          title: '移动到工作区',
          subtitle: '会话：{title}',
          loading: '正在读取工作区…',
          current: '当前',
          empty: '没有可迁移的目标工作区',
          hint: '迁移会把会话的 cwd 改为目标工作区路径，历史记录保留不变；之后的对话在目标目录下进行。若该会话仍被 DSH 打开或正在运行，会先强制停止它再迁移。',
          cancel: '取消',
          move: '移动',
          moving: '正在迁移…',
          moved: '已迁移到「{title}」',
          close: '关闭',
          needBackupHint: '备份目录：{dir}',
          failed: '迁移失败',
        },
        en: {
          menuLabel: 'Move to workspace…',
          title: 'Move to workspace',
          subtitle: 'Session: {title}',
          loading: 'Loading workspaces…',
          current: 'Current',
          empty: 'No other workspace to move into',
          hint: 'The session cwd becomes the target workspace path; history is preserved. If the session is still open or running, it is force-stopped before moving.',
          cancel: 'Cancel',
          move: 'Move',
          moving: 'Moving…',
          moved: 'Moved to “{title}”',
          close: 'Close',
          needBackupHint: 'Backup: {dir}',
          failed: 'Move failed',
        },
      }

      const CSS = [
        '.dsm-mask{position:fixed;inset:0;z-index:1200;display:flex;align-items:center;justify-content:center;',
        'background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,.45));padding:24px;}',
        '.dsm-card{width:min(520px,100%);max-height:min(640px,80vh);display:flex;flex-direction:column;',
        'background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#111);',
        'border:1px solid var(--dsw-alias-border-l3,rgba(0,0,0,.12));border-radius:12px;',
        'box-shadow:0 24px 64px rgba(0,0,0,.28);overflow:hidden;}',
        '.dsm-head{padding:18px 20px 10px;display:flex;flex-direction:column;gap:4px;}',
        '.dsm-title{font-size:15px;font-weight:600;}',
        '.dsm-sub{font-size:12px;color:var(--dsw-alias-label-tertiary,#888);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
        '.dsm-body{padding:4px 20px 8px;overflow:auto;display:flex;flex-direction:column;gap:6px;}',
        '.dsm-hint{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary,#666);}',
        '.dsm-row{display:flex;align-items:flex-start;gap:10px;padding:9px 10px;border-radius:8px;cursor:pointer;',
        'border:1px solid transparent;}',
        '.dsm-row:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05));}',
        '.dsm-row[data-active="true"]{border-color:var(--dsw-alias-state-business-primary,#3d7bfd);',
        'background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05));}',
        '.dsm-row[data-disabled="true"]{cursor:not-allowed;opacity:.55;}',
        '.dsm-rowmain{display:flex;flex-direction:column;gap:2px;min-width:0;}',
        '.dsm-rowtitle{font-size:13px;display:flex;gap:8px;align-items:center;}',
        '.dsm-rowpath{font-size:11px;color:var(--dsw-alias-label-tertiary,#888);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
        '.dsm-tag{font-size:10px;padding:0 5px;border-radius:4px;',
        'border:1px solid var(--dsw-alias-border-l3,rgba(0,0,0,.12));color:var(--dsw-alias-label-tertiary,#888);}',
        '.dsm-foot{padding:12px 20px 16px;display:flex;justify-content:flex-end;gap:8px;align-items:center;}',
        '.dsm-btn{font-size:13px;padding:6px 14px;border-radius:7px;cursor:pointer;',
        'border:1px solid var(--dsw-alias-border-l3,rgba(0,0,0,.12));background:transparent;color:inherit;}',
        '.dsm-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05));}',
        '.dsm-btn[data-primary="true"]{border-color:transparent;color:#fff;',
        'background:var(--dsw-alias-state-business-primary,#3d7bfd);}',
        '.dsm-btn[disabled]{opacity:.5;cursor:not-allowed;}',
        '.dsm-error{color:var(--dsw-alias-state-error-primary,#d33);font-size:12px;white-space:pre-wrap;}',
        '.dsm-ok{color:var(--dsw-alias-state-business-primary,#3d7bfd);font-size:13px;}',
        '.dsm-menu{display:flex;align-items:center;gap:8px;width:100%;padding:6px 10px;border:0;background:transparent;',
        'color:inherit;font:inherit;text-align:left;border-radius:6px;cursor:pointer;}',
        '.dsm-menu:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06));}',
      ].join('')

      // ── 轻量状态：菜单点开对话框，overlay（root 级）负责渲染 ──────────────
      const listeners = new Set()
      let pending = null
      function setPending(next) {
        pending = next
        for (const listener of [...listeners]) listener()
      }
      function usePending() {
        const [value, setValue] = React.useState(pending)
        React.useEffect(() => {
          const listener = () => setValue(pending)
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        }, [])
        return value
      }

      async function callApi(body) {
        const response = await fetch(API, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
        let payload = null
        try {
          payload = await response.json()
        } catch {
          payload = null
        }
        if (!response.ok) throw new Error(payload?.error ?? `请求失败（HTTP ${response.status}）`)
        return payload
      }

      // ── 菜单项 ──────────────────────────────────────────────────────────
      function MoveMenuItem(props) {
        const t = props.t
        const useMenuOpenState = props.useMenuOpenState
        const [, setMenuOpen] = useMenuOpenState()
        const select = () => {
          setMenuOpen(false)
          setPending({ sessionId: props.sessionId, displayTitle: props.displayTitle })
        }
        if (MenuItemButton) {
          return h(MenuItemButton, { separatorBefore: true, onSelect: select }, t('menuLabel'))
        }
        return h('button', { type: 'button', role: 'menuitem', className: 'dsm-menu', onClick: select }, t('menuLabel'))
      }

      // ── 对话框 ──────────────────────────────────────────────────────────
      function MigrateDialog(props) {
        const request = usePending()
        const t = props.t
        const [phase, setPhase] = React.useState('loading')
        const [workspaces, setWorkspaces] = React.useState([])
        const [currentId, setCurrentId] = React.useState(null)
        const [selected, setSelected] = React.useState(null)
        const [error, setError] = React.useState(null)
        const [result, setResult] = React.useState(null)
        const closeButtonRef = React.useRef(null)

        React.useEffect(() => {
          if (request === null) return undefined
          let cancelled = false
          setPhase('loading')
          setError(null)
          setResult(null)
          setSelected(null)
          callApi({ action: 'state' })
            .then((payload) => {
              if (cancelled) return
              const list = Array.isArray(payload?.workspaces) ? payload.workspaces : []
              const owner = list.find(workspace => Array.isArray(workspace.sessionIds)
                && workspace.sessionIds.includes(request.sessionId))
              setWorkspaces(list)
              setCurrentId(owner?.id ?? null)
              const firstTarget = list.find(workspace => workspace.id !== owner?.id)
              setSelected(firstTarget?.id ?? null)
              setPhase('choosing')
            })
            .catch((failure) => {
              if (cancelled) return
              setError(failure?.message ?? String(failure))
              setPhase('error')
            })
          return () => { cancelled = true }
        }, [request])

        React.useEffect(() => {
          if (request === null) return undefined
          const onKey = (event) => {
            if (event.key === 'Escape' && phase !== 'busy') {
              event.stopPropagation()
              setPending(null)
            }
          }
          window.addEventListener('keydown', onKey, true)
          return () => window.removeEventListener('keydown', onKey, true)
        }, [request, phase])

        React.useEffect(() => {
          if (request === null) return
          window.setTimeout(() => closeButtonRef.current?.focus?.(), 30)
        }, [request])

        if (request === null) return null

        const confirm = async () => {
          if (selected === null) return
          setPhase('busy')
          setError(null)
          try {
            const payload = await callApi({
              action: 'move',
              sessionId: request.sessionId,
              targetWorkspaceId: selected,
              force: true,
            })
            setResult(payload)
            setPhase('done')
          } catch (failure) {
            setError(failure?.message ?? String(failure))
            setPhase('error')
          }
        }

        const rows = workspaces.map((workspace) => {
          const isCurrent = workspace.id === currentId
          const active = workspace.id === selected
          return h('div', {
            key: workspace.id,
            className: 'dsm-row',
            'data-active': active ? 'true' : 'false',
            'data-disabled': isCurrent ? 'true' : 'false',
            role: 'radio',
            'aria-checked': active ? 'true' : 'false',
            tabIndex: isCurrent ? -1 : 0,
            onClick: () => { if (!isCurrent && phase === 'choosing') setSelected(workspace.id) },
            onKeyDown: (event) => {
              if (isCurrent || phase !== 'choosing') return
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                setSelected(workspace.id)
              }
            },
          },
          h('div', { className: 'dsm-rowmain' },
            h('div', { className: 'dsm-rowtitle' },
              h('span', null, workspace.title),
              isCurrent ? h('span', { className: 'dsm-tag' }, t('current')) : null,
            ),
            h('div', { className: 'dsm-rowpath' }, workspace.path),
          ))
        })

        const body = phase === 'loading'
          ? h('div', { className: 'dsm-hint' }, t('loading'))
          : (phase === 'done'
            ? h('div', { className: 'dsm-ok' }, t('moved', { title: result?.workspace?.title ?? '' }))
            : (rows.length === 0
              ? h('div', { className: 'dsm-hint' }, t('empty'))
              : rows))

        return h('div', {
          className: 'dsm-mask',
          onMouseDown: (event) => { if (event.target === event.currentTarget && phase !== 'busy') setPending(null) },
        },
        h('div', {
          className: 'dsm-card',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': t('title'),
        },
        h('div', { className: 'dsm-head' },
          h('div', { className: 'dsm-title' }, t('title')),
          h('div', { className: 'dsm-sub' }, t('subtitle', { title: request.displayTitle || request.sessionId })),
        ),
        h('div', { className: 'dsm-body' },
          body,
          phase === 'choosing' ? h('div', { className: 'dsm-hint' }, t('hint')) : null,
          error === null ? null : h('div', { className: 'dsm-error', role: 'alert' }, t('failed') + '：' + error),
          phase === 'done' && result?.backupDir
            ? h('div', { className: 'dsm-hint' }, t('needBackupHint', { dir: result.backupDir }))
            : null,
        ),
        h('div', { className: 'dsm-foot' },
          (phase === 'choosing' || phase === 'error') && error === null
            ? h('button', { type: 'button', className: 'dsm-btn', onClick: () => setPending(null) }, t('cancel'))
            : null,
          phase === 'choosing'
            ? h('button', {
              type: 'button',
              className: 'dsm-btn',
              'data-primary': 'true',
              disabled: selected === null,
              onClick: confirm,
            }, t('move'))
            : null,
          phase === 'busy' ? h('button', { type: 'button', className: 'dsm-btn', disabled: true }, t('moving')) : null,
          (phase === 'done' || phase === 'error')
            ? h('button', {
              type: 'button',
              className: 'dsm-btn',
              'data-primary': 'true',
              ref: closeButtonRef,
              onClick: () => setPending(null),
            }, t('close'))
            : null,
        )))
      }

      return {
        name: PLUGIN_ID,
        inject: ['slots', 'locale'],
        apply(ctx) {
          const t = ctx.locale.bind(NS)

          ctx.effect(() => ctx.locale.register(NS, { zh: DICT.zh, en: DICT.en }), 'dsh-session-migrate: dictionaries')

          ctx.effect(() => {
            const style = document.createElement('style')
            style.setAttribute('data-plugin', PLUGIN_ID)
            style.textContent = CSS
            document.head.appendChild(style)
            return () => { style.remove() }
          }, 'dsh-session-migrate: styles')

          // 会话行菜单：排在「复制 ID（450）」之后、「归档（600）」之前。
          ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
            name: 'sidebar.workspaces.session.menu.item',
            id: MENU_ID,
            order: 550,
            locale: NS,
          }, MoveMenuItem))

          // root 级浮层：对话框不随菜单关闭而消失。
          ctx.slots.inject('shell.overlay', () => ctx.slots.register({
            name: 'shell.overlay',
            id: DIALOG_ID,
            locale: NS,
          }, MigrateDialog))
        },
      }
    },
  })
})()
