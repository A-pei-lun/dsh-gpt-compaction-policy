window.__ModuleLoader__.load({
  id: 'dsh-gpt-compaction-policy',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const ns = 'gptCompactionPolicy'
    const section = 'conversation.session.panel.section'
    const row = 'conversation.session.panel.environment.row'
    const card = 'dsh-context'
    const zh = {
      title: '自动压缩', trigger: '触发线', ratio: '配置比例', source: '绑定引擎', tail: '原文保留预算',
      output: '输出预留', disabled: '未开启', unbound: '未绑定 Agent', pending: '等待请求',
      unavailable: '无法核实', note: '尚未读到当前会话的引擎，卡片读数仅供参考。',
      hint: '按最近请求的窗口计算。只在自动压缩时保留近期原文，实际长度受消息边界限制。',
      details: '展开查看当前会话的压缩引擎和预算', unit: 'Token',
    }
    const en = {
      title: 'Auto-compaction', trigger: 'Trigger', ratio: 'Configured ratio', source: 'Bound engine',
      tail: 'Recent text budget', output: 'Reserved output', disabled: 'Off', unbound: 'No bound agent',
      pending: 'Awaiting request', unavailable: 'Unverified', note: 'No engine reading for this session. Treat the card as an estimate.',
      hint: 'Based on the last request window. Only automatic compaction keeps recent messages, subject to message boundaries.',
      details: 'Expand to see the bound engine and budget', unit: 'tokens',
    }
    const pct = ratio => `${Math.round(ratio * 10000) / 100}%`
    const tokens = value => value.toLocaleString('en-US')

    function Diagnostics({ useProjection, t }) {
      const info = useProjection(ns)
      if (!info) return null
      const bound = info.status === 'bound'
      const enabled = bound && info.policy.autoEnabled
      const active = enabled ? pct(info.threshold / info.window) : t(bound ? 'disabled' : info.status)
      const title = enabled ? `${t('trigger')}: ${tokens(info.threshold)} ${t('unit')} (${active}) · ${t('details')}` : t('details')
      const lines = bound ? [[t('source'), info.preset ? `${info.preset} / basic` : 'basic']] : []
      if (enabled) {
        const { policy } = info
        const share = policy.retainRatio == null ? '' : ` · ${pct(policy.retainRatio)}`
        lines.push([t('trigger'), `${tokens(info.threshold)} / ${tokens(info.window)}`])
        if (info.threshold !== Math.floor(info.window * policy.thresholdRatio)) lines.push([t('ratio'), pct(policy.thresholdRatio)])
        lines.push([t('output'), tokens(info.output)],
          [t('tail'), policy.retainTail ? `${tokens(info.retained)}${share}` : t('disabled')])
      }
      return h('details', { 'data-gpt-compaction': info.status, style: { padding: '3px 6px', fontVariantNumeric: 'tabular-nums' } },
        h('summary', { title, style: { cursor: 'pointer', lineHeight: 1.6 } },
          t('title'), ' · ', h('strong', null, active), enabled ? ` · ${tokens(info.threshold)}` : ''),
        h('div', { style: { fontSize: '0.9em', lineHeight: 1.6, padding: '4px 0', overflowWrap: 'anywhere' } },
          ...lines.map(([label, text]) => h('div', { key: label, style: { display: 'flex', gap: 6, justifyContent: 'space-between' } },
            h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, label), h('span', null, text))),
          (!bound || enabled) && h('div', { style: { color: 'var(--dsw-alias-label-secondary)', marginTop: 4 } }, t(bound ? 'hint' : 'note'))))
    }

    // Only change the card's local view. No mutation of the projection cache,
    // other plugins, the DOM, or the host's default compaction service.
    function adapt(useProjection, info) {
      if (info?.status !== 'bound') return useProjection
      let prior, changed
      return function useCardProjection(key, ...args) {
        const value = useProjection(key, ...args)
        if (key !== 'contextTimeline' || args.length || !value?.reservePolicy ||
            value.model !== info.model || value.provider !== info.provider ||
            value.contextWindow !== info.window || typeof value.reservePolicy.retainGuardTailOnly !== 'boolean') return value
        if (value !== prior) {
          prior = value
          changed = { ...value, reservePolicy: info.policy, maxOutputTokens: info.output }
        }
        return changed
      }
    }

    function bridge(slots) {
      let alive = true, queued = false, source, release, ownComponent
      function update() {
        queued = false
        if (!alive) return
        const entries = slots.entries(section).filter(e => e.options.id === card && e.component !== ownComponent)
        const entry = entries.length === 1 && entries[0].module === card ? entries[0] : undefined
        if (source === entry) return
        release?.()
        release = undefined
        source = entry
        // Cooperate only with the original simple, stateless slot contract.
        if (!entry || entry.store || entry.inject || entry.children || typeof entry.component !== 'function' ||
            (entry.options.priority ?? 0) !== 0 || !entry.options.label) return
        function ContextCard(props) {
          const info = props.useProjection(ns)
          const useProjection = React.useMemo(() => adapt(props.useProjection, info), [props.useProjection, info])
          return h(entry.component, { ...props, useProjection })
        }
        ownComponent = ContextCard
        release = slots.register({ ...entry.options, name: section, priority: -1, locale: entry.locale }, ContextCard)
      }
      function schedule() {
        if (queued || !alive) return
        queued = true
        queueMicrotask(() => {
          try { update() } catch { console.warn('dsh-gpt-compaction-policy: context card integration unavailable') }
        })
      }
      const stop = slots.subscribe(section, schedule)
      schedule()
      return () => { alive = false; stop(); release?.() }
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(ns, { zh, en }))
        ctx.slots.inject(row, () => ctx.slots.register({ name: row, id: ns, order: 40, locale: ns }, Diagnostics))
        ctx.slots.inject(section, () => bridge(ctx.slots))
      },
    }
  },
})
