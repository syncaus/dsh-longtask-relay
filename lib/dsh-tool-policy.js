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
import { realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

const REVIEW_ALLOW = new Set([
  'read', 'read_image', 'glob', 'grep',
  'relay_diff', 'relay_recall', 'relay_status', 'relay_audit', 'relay_review',
])

const MCP_PREFIX = 'mcp__'

/** H14: DSH's question tool (dsh-tool-ask-user); only the chain's head asks a human with it. */
export const ASK_TOOL = 'ask_user_question'

/** H14: why a worker may not ask, and what it does instead. */
export const WORKER_ASK_REFUSAL = `worker_cannot_ask: a delegated worker does not call ${ASK_TOOL} (nobody watches this session, so the question would wait unseen). `
  + 'Raise it as a blocker with options instead: relay_checkpoint blocker { kind: "decision", who: "model", action: "<the question>", '
  + 'options: ["<answer 1>", "<answer 2>"], recommend: { option: 1, why: "<why>" } }. The chain\'s head is told and can answer it, and the human sees it '
  + '(relay panel, Feishu) with a button per option; the first answer comes back to you (a <relay_blocker_answer> message, or the head\'s continue prompt). '
  + 'Use who: "human" only when the head must not decide it. '
  + 'A choice the spec and plan leave to you is no question: take the recommended way and record it in rulings.'

/** H14: a reviewer neither asks nor raises blockers: what is unclear goes into its verdict. */
export const REVIEWER_ASK_REFUSAL = `reviewer_cannot_ask: a reviewer does not call ${ASK_TOOL}. Write what is unclear in relay_review (findings, summary); `
  + 'the chain\'s head raises a blocker with options when a human must decide it.'

/** Truth files only the plugin may write: the feature contract and its chain metadata. */
const PROTECTED_TRUTH_FILES = new Set(['features.json', 'relay.json'])

/** Normalize one path for containment comparison; Windows paths are case-insensitive. */
function normalizedPath(path) {
  const absolute = resolve(path)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

/** Resolve symlinks in an existing path or its nearest existing parent. */
function canonicalPath(path) {
  let current = resolve(path)
  try {
    return realpathSync.native(current)
  } catch { /* the target may not exist yet (a new file or a new chain directory) */ }
  const parent = dirname(current)
  if (parent === current) return current
  try {
    return join(canonicalPath(parent), basename(current))
  } catch {
    return current
  }
}

/** Whether `file` resolves inside directory `dir`. */
function isInside(dir, file) {
  const rel = relative(normalizedPath(dir), normalizedPath(file))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * Files a file-writing tool call names. Only the native file tools whose
 * arguments carry a path are covered; shell commands remain the seal's job.
 * @param {object} execution - native ToolExecution handed to tools.guard().
 * @returns {Array<string>} target paths as written by the model.
 */
function writeTargets(execution) {
  const name = execution?.name ?? execution?.definition?.name
  const args = execution?.arguments ?? execution?.args ?? {}
  if (name === 'write' || name === 'edit') return typeof args.file_path === 'string' && args.file_path.length > 0 ? [args.file_path] : []
  if (name === 'apply_patch' && typeof args.input === 'string') {
    const targets = []
    for (const line of args.input.split(/\r?\n/)) {
      const trimmed = line.trimStart()
      const match = /^\*\*\* (?:Add|Update|Delete) File:[ \t]*(.+?)\s*$/.exec(trimmed) ?? /^\*\*\* Move to:[ \t]*(.+?)\s*$/.exec(trimmed)
      if (match !== null && match[1].trim().length > 0) targets.push(match[1].trim())
    }
    return targets
  }
  return []
}

/**
 * Guard callback denying direct model writes to the chain's protected truth files.
 * @param {object} chain - chain record.
 * @param {object} membership - { chain, store } from engine.locate().
 * @param {object} agent - live agent.
 * @returns {(execution: object) => string|undefined} guard.
 */
function truthGuard(ctx, chain, membership, agent) {
  const truthRoot = typeof membership?.store?.truthDir === 'string' ? membership.store.truthDir : chain?.truthDir
  const chainDir = typeof truthRoot === 'string' && typeof chain?.chainId === 'string' ? canonicalPath(resolve(truthRoot, chain.chainId)) : undefined
  return (execution) => {
    if (chainDir === undefined) return undefined
    // Relative paths are relative to the session's CURRENT directory, which can
    // change after the chain started; header.cwd is only the original project.
    let base = agent?.session?.header?.cwd ?? chain?.cwd ?? process.cwd()
    try {
      const targetAgent = execution?.agent ?? agent
      const working = ctx.get('workingDirectory') ?? targetAgent?.ctx?.get?.('workingDirectory')
      const current = working?.get?.(targetAgent?.session)
      if (typeof current === 'string' && current.length > 0) base = current
    } catch { /* the host may not mount workingDirectory: keep the session base */ }
    for (const target of writeTargets(execution)) {
      const file = canonicalPath(isAbsolute(target) ? target : resolve(base, target))
      const inside = isInside(chainDir, file)
      if (!inside) continue
      const rel = relative(normalizedPath(chainDir), normalizedPath(file)).split('\\').join('/')
      const top = rel.split('/')[0]
      if (!PROTECTED_TRUTH_FILES.has(top)) continue
      return `truth_source_protected: ${rel} is written only by the relay plugin; change features through relay_checkpoint / relay_propose / relay_review, never with ${execution?.name ?? 'a file tool'}`
    }
    return undefined
  }
}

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
        if (name === ASK_TOOL) return REVIEWER_ASK_REFUSAL
        return `reviewer_read_only: ${name} is not available to a read-only reviewer`
      }))
    } else {
      const mcpNames = [...new Set([...names, ...restrictable])].filter(name => name.startsWith(MCP_PREFIX))
      if (workerRelay && mcpNames.length > 0 && typeof tools.restrict === 'function') {
        try {
          next.push(tools.restrict({ deny: mcpNames }))
        } catch (error) {
          engine.warn(`could not hide MCP tools for worker ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (workerRelay) {
        next.push(tools.guard((execution) => {
          const name = execution?.name ?? execution?.definition?.name
          if (typeof name === 'string' && name.startsWith(MCP_PREFIX)) {
            return 'worker_mcp_hidden: this worker was started with workerMcp=relay'
          }
          return undefined
        }))
      }
      if (engine.isWorker(entry)) {
        next.push(tools.guard((execution) => {
          const name = execution?.name ?? execution?.definition?.name
          return name === ASK_TOOL ? WORKER_ASK_REFUSAL : undefined
        }))
      }
      // Every chain member (head, worker, handoff successor) is refused direct
      // writes to the sealed feature contract; the seal stays the last line.
      next.push(tools.guard(truthGuard(ctx, chain, membership, agent)))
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
