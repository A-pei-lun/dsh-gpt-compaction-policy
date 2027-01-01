import { createRequire } from 'node:module'
import { inspectHost } from './policy.js'

// A replayable cursor, not a snapshot of a particular preset revision. An agent
// can be resumed with a newer revision without changing its session id.
export function fold(state, event) {
  if (event.type === 'turn/start' || event.type === 'agent-preset/selected') {
    return { ...state, revision: event.seq }
  }
  if (event.type === 'request/header') {
    const config = event.data.header?.config
    if (!config || !/^gpt-\d/i.test(config.model)) return { id: state.id }
    const { provider, model, maxTokens = 0 } = config
    const same = state.provider === provider && state.model === model
    return { id: state.id, provider, model, output: maxTokens,
      ...(same && state.window ? { window: state.window } : {}) }
  }
  if (event.type === 'request/context' && state.model) {
    const { provider, model, contextWindow } = event.data
    if (state.provider !== provider || state.model !== model) return { id: state.id }
    return { ...state, window: contextWindow ?? 0 }
  }
  return state
}

// The audited native bundle exports its engine, not the two budget helpers.
// Keep the small read-only mirror tested against both native functions.
export function resolveBudget(config, { provider, model, window, output }) {
  if (!Array.isArray(config?.modelPolicies) || typeof config.auto !== 'boolean') return null
  const override = config.modelPolicies.find(p => p.provider === provider && p.model === model)
  const read = key => override?.[key] ?? config[key]
  const retention = override?.retainTokens != null || override?.retainRatio != null ? override : config
  const policy = {
    thresholdRatio: read('thresholdRatio'), headroomTokens: read('headroomTokens'),
    maxTokens: read('maxTokens'), minSummaryTokens: read('minSummaryTokens'),
    summaryProviderSet: !!read('summarizationProvider'), autoEnabled: config.auto,
    retainTail: read('retainTail'), deductOutput: false, retainGuardTailOnly: true,
    ...retention.retainTokens == null ? { retainRatio: retention.retainRatio } : { retainTokens: retention.retainTokens },
  }
  const threshold = Math.floor(Math.min(window * policy.thresholdRatio, window - policy.headroomTokens))
  const room = window - threshold
  const capacity = Math.min(policy.maxTokens, Math.floor(room - Math.min(32768, room / 4)))
  const retained = policy.retainTail ? policy.retainTokens ?? Math.floor((window - output) * policy.retainRatio) : 0
  if (!Number.isSafeInteger(threshold) || threshold <= 0 || !Number.isSafeInteger(retained) || retained < 0 ||
      retained >= threshold || (policy.retainTail && policy.retainTokens == null && output >= window) ||
      (!policy.summaryProviderSet && capacity < policy.minSummaryTokens)) return null
  return { policy, threshold, retained }
}

export function inspectBinding(ctx, state) {
  if (!state.model) return null
  const { provider, model, window, output } = state
  const route = { provider, model }
  try {
    const agent = ctx.get('agents')?.get(state.id)
    if (!agent) return { ...route, status: 'unbound' }
    if (!window) return { ...route, status: 'pending' }
    const registry = ctx.get('agentPresets')
    // Never take a global service, an arbitrary isolated service or the newest
    // preset declaration as evidence for this particular agent.
    const engine = registry?.serviceFor(agent, 'compaction')
    if (typeof engine?.compactIfNeeded === 'function') {
      const spec = resolveBudget(engine.config, state)
      if (spec) return { ...route, status: 'bound', preset: registry.composedPreset(agent.ctx), window, output, ...spec }
    }
  } catch { /* unavailable is not a default policy */ }
  return { ...route, status: 'unavailable' }
}

export function definition(ctx, z) {
  const count = z.number().int().nonnegative()
  const route = { provider: z.string(), model: z.string() }
  const policy = z.object({
    thresholdRatio: z.number().positive(), headroomTokens: count, autoEnabled: z.boolean(),
    maxTokens: count, minSummaryTokens: count, summaryProviderSet: z.boolean(),
    retainTail: z.boolean(), deductOutput: z.literal(false), retainGuardTailOnly: z.literal(true),
    retainTokens: count.optional(), retainRatio: z.number().nonnegative().optional(),
  })
  const viewSchema = z.union([
    z.object({ ...route, status: z.enum(['unbound', 'pending', 'unavailable']) }),
    z.object({ ...route, status: z.literal('bound'), preset: z.string().optional(),
      window: count, output: count, threshold: count, retained: count, policy }),
  ]).nullable()
  const cache = new WeakMap()
  return {
    key: 'gptCompactionPolicy', stateVersion: 1,
    stateSchema: z.object({ ...route, output: count, window: count, revision: count }).partial().extend({ id: z.string() }),
    init: header => ({ id: header.id }), apply: fold,
    wire: { summary: false, viewSchema, view(state) {
      // The registry may have changed since a cold read. Only reuse a result
      // after looking up the binding again. Never persist runtime policy data.
      const result = viewSchema.safeParse(inspectBinding(ctx, state))
      const value = result.success ? result.data : null
      const previous = cache.get(state)
      const key = JSON.stringify(value)
      if (previous?.key === key) return previous.value
      cache.set(state, { key, value })
      return value
    } },
  }
}

export function registerDiagnostics(ctx) {
  const warn = () => ctx.logger.warn('GPT 会话压缩诊断不可用，未改动上下文卡片。')
  try {
    ctx.inject(['sessionProjections', 'agents', 'agentPresets'], scope => {
      try {
        const anchor = scope.profileContext.installAnchor
        inspectHost(anchor)
        const cli = createRequire(anchor)
        const web = createRequire(cli.resolve('@deepseek-ai/dsh-web-app/package.json'))
        const { z } = web('zod')
        const handle = scope.sessionProjections.register(definition(scope, z))
        // The registration is owned by this scope. Do not block Loader setup.
        Promise.resolve(handle).catch(warn)
      } catch { warn() }
    })
  } catch { warn() }
}
