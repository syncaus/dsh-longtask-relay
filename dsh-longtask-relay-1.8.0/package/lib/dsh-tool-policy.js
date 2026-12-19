/**
 * DSH-native per-agent tool policy for relay-created sessions.
 *
 * - Reviewers get only read-only tools and the relay tools they may use;
 *   plan mode in DSH is advisory, so a native tool guard enforces the same
 *   allowlist even for tools registered in the agent's own scope.
 * - A worker whose chain selects `workerMcp: 'relay'` hides and denies every
 *   MCP tool (`mcp__<server>__<tool>`), keeping all built-in tools.
 *
 * Visibility uses `agent.ctx.tools.restrict()`; enforcement uses the monotonic
 * `agent.ctx.tools.guard()` from @deepseek-ai/dsh-tools. Both are owned by the
 * agent's scoped context and also released explicitly by the engine.
 */

const REVIEW_ALLOW = new Set([
  'read', 'read_image', 'glob', 'grep',
  'relay_diff', 'relay_recall', 'relay_status', 'relay_audit', 'relay_review',
])

const MCP_PREFIX = 'mcp__'

function releasePrevious(engine, agentId) {
  const previous = engine.toolRestrictions?.get(agentId)
  if (previous === undefined) return
  engine.toolRestrictions.delete(agentId)
  try { previous() } catch { /* already disposed with the agent */ }
}

/**
 * Apply the DSH tool policy to one live agent, replacing an older one for it.
 * A policy that cannot be installed is reported and, for a reviewer, the
 * existing restriction is kept rather than silently lifted.
 * @param {object} ctx - plugin context.
 * @param {import('./engine.js').RelayEngine} engine - relay engine.
 * @param {object} agent - live DSH agent.
 * @returns {void}
 */
export function applyNativeToolPolicy(ctx, engine, agent) {
  if (agent?.session === undefined) return
  const membership = engine.locate(agent.session)
  if (membership === undefined) {
    releasePrevious(engine, agent.id)
    return
  }
  const { chain } = membership
  const entry = chain.sessions.find(session => session.sessionId === agent.id)
  if (entry === undefined) {
    releasePrevious(engine, agent.id)
    return
  }
  const reviewer = entry.role === 'reviewer'
  const workerRelay = !reviewer && typeof entry.parentSessionId === 'string'
    && (chain.workerMcp ?? engine.config.workerMcp ?? 'all') === 'relay'
  if (!reviewer && !workerRelay) {
    releasePrevious(engine, agent.id)
    return
  }
  // Restrict and guard MUST be called on the agent's scoped tools service: the
  // plugin-root service is unscoped and restrict() would throw there.
  const tools = agent.ctx?.get?.('tools')
  if (tools === undefined || typeof tools.guard !== 'function') {
    engine.warn(`could not apply the tool policy for ${agent.id}: the agent-scoped tools service is unavailable`)
    return
  }
  let listed
  try {
    listed = tools.getAll(agent)
  } catch (error) {
    try {
      listed = tools.getAll()
    } catch {
      engine.warn(`could not list tools for ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
  }
  const names = (Array.isArray(listed) ? listed : [])
    .map(tool => tool?.name)
    .filter(name => typeof name === 'string')
  const ptcRoot = names.includes('run_code')
  // PTC roots expose only `run_code` from getAll; the inherited bindings that
  // restrict() can actually remove come from names(agent).restrictable.
  let restrictable = names.filter(name => name !== 'run_code')
  try {
    if (typeof tools.names === 'function') {
      const view = tools.names(agent)
      const raw = Array.isArray(view?.restrictable) ? view.restrictable : undefined
      if (raw !== undefined) restrictable = raw.map(entry => typeof entry === 'string' ? entry : entry?.name).filter(name => typeof name === 'string')
    }
  } catch (error) {
    engine.warn(`could not read restrictable tools for ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
  }
  restrictable = [...new Set(restrictable.filter(name => name !== 'run_code'))]
  // Build the replacement before releasing the old guards, so a failure does
  // not leave a reviewer unguarded.
  const next = []
  try {
    if (reviewer) {
      const allow = restrictable.filter(name => REVIEW_ALLOW.has(name))
      let restrictInstalled = false
      if (allow.length > 0 && typeof tools.restrict === 'function') {
        try {
          next.push(tools.restrict({ allow }))
          restrictInstalled = true
        } catch (error) {
          engine.warn(`could not hide write tools for reviewer ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      next.push(tools.guard((execution) => {
        const name = execution?.name ?? execution?.definition?.name
        // In a PTC root the model calls run_code, which then calls bound tools
        // through the same agent guard. Allow only the top-level program entry
        // after the binding restriction succeeded; inner calls still need an
        // allowed name, and run_code inside run_code is refused.
        if (ptcRoot && restrictInstalled && name === 'run_code' && execution?.parent == null) return undefined
        if (typeof name === 'string' && REVIEW_ALLOW.has(name) && name !== 'run_code') return undefined
        if (typeof name !== 'string') return 'reviewer_read_only: the reviewer may use only read-only and relay review tools'
        return `reviewer_read_only: ${name} is not available to a read-only reviewer`
      }))
    } else {
      const mcpNames = [...new Set([...names, ...restrictable])].filter(name => name.startsWith(MCP_PREFIX))
      if (mcpNames.length > 0 && typeof tools.restrict === 'function') {
        try {
          next.push(tools.restrict({ deny: mcpNames }))
        } catch (error) {
          engine.warn(`could not hide MCP tools for worker ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      next.push(tools.guard((execution) => {
        const name = execution?.name ?? execution?.definition?.name
        if (typeof name === 'string' && name.startsWith(MCP_PREFIX)) {
          return 'worker_mcp_hidden: this worker was started with workerMcp=relay'
        }
        return undefined
      }))
    }
  } catch (error) {
    for (const dispose of next.reverse()) {
      try { dispose() } catch { /* best effort */ }
    }
    engine.warn(`could not apply the tool policy for ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
    return
  }
  releasePrevious(engine, agent.id)
  if (engine.toolRestrictions === undefined) engine.toolRestrictions = new Map()
  engine.toolRestrictions.set(agent.id, () => {
    for (const dispose of next.reverse()) {
      try { dispose() } catch { /* already disposed */ }
    }
  })
}

/**
 * Release every tool policy installed by this plugin. Called by engine.dispose.
 * @param {import('./engine.js').RelayEngine} engine - relay engine.
 */
export function releaseAllToolPolicies(engine) {
  for (const id of [...(engine.toolRestrictions?.keys() ?? [])]) releasePrevious(engine, id)
}
