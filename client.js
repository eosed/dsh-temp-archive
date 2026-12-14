/**
 * 临时对话自动归档 — 网页半边。
 *
 * 两处入口，同一份状态：
 * - 新会话的选项行（conversation.hero.options）里一个勾选框：勾上就是「临时对话」。
 *   勾选框旁边是归档时长，点数字就能改——本机没有投影插件 Config 的设置表单，所以时长
 *   放在用到它的地方自己管，不依赖设置页。
 * - 会话头部工具区（conversation.session.header.utilities）里一枚徽标：只在临时会话出现，
 *   顺便当心跳——每 60 秒告诉宿主「人还在这」，组件卸载时补一次，离开的时刻就定了。
 *
 * 到期判断和归档都在宿主那边，页面开着、关着都一样生效。
 */
window.__ModuleLoader__.load({
  id: 'dsh-temp-archive',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const API = './api/dsh-temp-archive'
    const NS = 'dsh-temp-archive'
    const HEARTBEAT_MS = 60 * 1000
    const DEFAULT_HOURS = 24
    const MIN_HOURS = 1
    const MAX_HOURS = 720

    /** 文案交给 Client locale 服务：注册一份字典，界面上只认 t()，换语言即时跟随。 */
    const DICTS = {
      zh: {
        option: '临时对话',
        optionMarked: '临时对话 · {hours} 小时后归档',
        optionHint: '离开这个对话后，超过右边的时长就自动归档。',
        hoursHint: '离开多久后自动归档（1–720 小时）',
        hourUnit: '小时',
        badge: '临时 · {label}',
        badgeHint: '这是临时对话，点击取消自动归档。',
        soon: '即将归档',
        hours: '{n} 小时',
        minutes: '{n} 分钟',
      },
      en: {
        option: 'Temporary chat',
        optionMarked: 'Temporary chat · archives in {hours}h',
        optionHint: 'Once you leave this conversation it archives itself after the hours on the right.',
        hoursHint: 'Hours of absence before archiving (1–720)',
        hourUnit: 'h',
        badge: 'Temp · {label}',
        badgeHint: 'Temporary chat. Click to keep it from archiving.',
        soon: 'archiving soon',
        hours: '{n}h',
        minutes: '{n}m',
      },
    }

    async function request(path, body) {
      const response = await fetch(
        API + path,
        body
          ? {
              method: 'POST',
              body: JSON.stringify(body),
              headers: { 'content-type': 'application/json' },
            }
          : { method: 'GET' },
      )
      if (!response.ok) throw new Error(`dsh-temp-archive: ${response.status}`)
      return await response.json()
    }

    function remainingLabel(state, t) {
      const minutes = Math.max(0, Math.round((state.remainingMs ?? 0) / 60000))
      if (minutes < 60) return minutes === 0 ? t('soon') : t('minutes', { n: minutes })
      return t('hours', { n: Math.max(1, Math.round(minutes / 60)) })
    }

    /**
     * 一个会话的临时状态。临时期间自己做心跳：挂载即报一次在场，之后每分钟一次，
     * 卸载时再补一次——「离开」这件事就发生在这里。
     */
    function useTemporary(sessionId) {
      const [state, setState] = React.useState(null)
      const [hours, setHoursValue] = React.useState(DEFAULT_HOURS)
      const [busy, setBusy] = React.useState(false)
      const temporary = Boolean(state && state.temporary)

      const read = React.useCallback(async () => {
        try {
          const next = await request(`/state?sessionId=${encodeURIComponent(sessionId)}`)
          setState(next)
          if (Number.isFinite(next.hours)) setHoursValue(next.hours)
        } catch {
          /* 宿主没起来就是没有临时状态 */
        }
      }, [sessionId])

      const post = React.useCallback(async (path) => {
        try {
          const next = await request(path, { sessionId })
          setState(next)
          if (Number.isFinite(next.hours)) setHoursValue(next.hours)
        } catch {
          /* 失败保持原样，下一次心跳会纠正 */
        }
      }, [sessionId])

      /** 时长是全局设置：改一次，所有临时对话都按新时长算。 */
      const setHours = React.useCallback(async (value) => {
        try {
          const next = await request('/hours', { hours: Number(value) })
          if (Number.isFinite(next.hours)) setHoursValue(next.hours)
        } catch {
          /* 保持原样，输入框会退回旧值 */
        }
      }, [])

      React.useEffect(() => {
        if (sessionId) void read()
      }, [read, sessionId])

      React.useEffect(() => {
        if (!sessionId || !temporary) return undefined
        void post('/touch')
        const timer = setInterval(() => void post('/touch'), HEARTBEAT_MS)
        return () => {
          clearInterval(timer)
          void request('/touch', { sessionId }).catch(() => {})
        }
      }, [post, sessionId, temporary])

      const toggle = React.useCallback(async () => {
        setBusy(true)
        try {
          setState(await request(temporary ? '/clear' : '/mark', { sessionId }))
        } catch {
          /* 保持原样 */
        } finally {
          setBusy(false)
        }
      }, [sessionId, temporary])

      return { state, hours, busy, temporary, toggle, setHours, clear: () => void post('/clear') }
    }

    function TemporaryOption(props) {
      const { state, hours, busy, temporary, toggle, setHours } = useTemporary(props.sessionId)
      const t = props.t
      /** null 表示没在编辑，输入框显示宿主的值；有草稿就显示草稿，失焦或回车才提交。 */
      const [draft, setDraft] = React.useState(null)

      const commit = () => {
        if (draft === null) return
        const value = Number(draft)
        setDraft(null)
        if (Number.isFinite(value) && Math.round(value) !== hours) void setHours(value)
      }

      return h(
        React.Fragment,
        null,
        h(
          'label',
          {
            title: t('optionHint'),
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              fontSize: '12px',
              lineHeight: '20px',
              color: temporary ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-secondary)',
              cursor: state === null || busy ? 'progress' : 'pointer',
              userSelect: 'none',
              whiteSpace: 'nowrap',
            },
          },
          h('input', {
            type: 'checkbox',
            checked: temporary,
            disabled: state === null || busy,
            onChange: () => void toggle(),
            style: {
              margin: 0,
              width: '13px',
              height: '13px',
              accentColor: 'var(--dsw-alias-brand-primary)',
            },
          }),
          h('span', null, temporary ? t('optionMarked', { hours }) : t('option')),
        ),
        h(
          'span',
          {
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: '3px',
              marginLeft: '2px',
              fontSize: '12px',
              lineHeight: '20px',
              color: 'var(--dsw-alias-label-secondary)',
              whiteSpace: 'nowrap',
            },
          },
          h('input', {
            type: 'number',
            min: MIN_HOURS,
            max: MAX_HOURS,
            step: 1,
            value: draft ?? String(hours),
            title: t('hoursHint'),
            onChange: (event) => setDraft(event.target.value),
            onBlur: commit,
            onKeyDown: (event) => {
              if (event.key === 'Enter') commit()
            },
            style: {
              width: '5ch',
              padding: '0 2px',
              border: '1px solid var(--dsw-alias-border-l1)',
              borderRadius: '4px',
              background: 'var(--dsw-alias-bg-layer-2)',
              color: 'var(--dsw-alias-label-primary)',
              fontSize: '12px',
              lineHeight: '18px',
            },
          }),
          h('span', null, t('hourUnit')),
        ),
      )
    }

    function TemporaryBadge(props) {
      const { state, temporary, clear } = useTemporary(props.sessionId)
      if (!temporary) return null
      const t = props.t

      return h(
        'button',
        {
          type: 'button',
          title: t('badgeHint'),
          onClick: clear,
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: '4px',
            padding: '2px 8px',
            border: '1px solid var(--dsw-alias-border-l1)',
            borderRadius: '999px',
            background: 'var(--dsw-alias-bg-layer-2)',
            color: 'var(--dsw-alias-label-secondary)',
            fontSize: '12px',
            lineHeight: '18px',
            cursor: 'pointer',
          },
        },
        t('badge', { label: remainingLabel(state, t) }),
      )
    }

    /** 语言切换时让组件重渲染，文案才会跟着变。 */
    function localized(Component, ctx) {
      const t = ctx.locale.bind(NS)
      return function Localized(props) {
        const [, force] = React.useState(0)
        React.useEffect(() => ctx.locale.subscribe(() => force((n) => n + 1)), [])
        return h(Component, { ...props, t })
      }
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(function* () {
          yield ctx.locale.register(NS, DICTS)
          const register = (slot, id, order, label, component) =>
            ctx.slots.inject(slot, () =>
              ctx.slots.register(
                { name: slot, id, order, label, locale: NS },
                localized(component, ctx),
              ),
            )

          register('conversation.hero.options', 'dsh-temp-archive.toggle', 10, '临时对话', TemporaryOption)
          register(
            'conversation.session.header.utilities',
            'dsh-temp-archive.badge',
            20,
            '临时对话',
            TemporaryBadge,
          )
        })
      },
    }
  },
})
