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

/** Truth files only the plugin ever writes: chain metadata, the review, the source ledger, the audit and handoff history. */
const PLUGIN_TRUTH_FILES = new Set(['relay.json', 'REVIEW.md', 'ledger.json', 'audit.jsonl', 'history.md'])
/** Truth files the chain writes while it plans, sealed once the list is frozen. */
const SEALED_AT_FREEZE = new Set(['features.json', 'PLAN.md', 'SPEC.md'])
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
  if (name === 'str_replace_editor') return args.command !== 'view' && typeof args.path === 'string' && args.path.length > 0 ? [args.path] : []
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
 * Whether a chain's list is frozen: features.json, PLAN.md and SPEC.md are sealed from then on. A cluster chain that
 * plans has nothing frozen, even when a failed launch left a fingerprint behind.
 * @param {import('./engine.js').RelayEngine} engine - relay engine.
 * @param {string} chainId - chain identity.
 * @param {string} truthDir - its truth directory.
 * @returns {boolean} true once the list is frozen.
 */
function truthFrozen(engine, chainId, truthDir) {
  let chain
  try { chain = engine.storeFor(truthDir).readChain(chainId) } catch { /* unreadable: judge by the fingerprint and seal */ }
  if (chain?.status === 'planning') return false
  return engine.fingerprints.get(chainId) !== undefined || engine.guard.armed(chainId)
}

/**
 * M11: the guard over every chain's truth files, judged by the path a file tool writes, whoever writes it (a head, a
 * successor, a worker, a subagent of any of them, a session outside the chain). The plugin's own files are never
 * written by a tool; features.json, PLAN.md and SPEC.md only until the list is frozen.
 * @param {object} ctx - plugin context.
 * @param {import('./engine.js').RelayEngine} engine - relay engine.
 * @returns {(execution: object) => string|undefined} guard.
 */
export function truthPathGuard(ctx, engine) {
  return (execution) => {
    const targets = writeTargets(execution)
    if (targets.length === 0) return undefined
    let entries
    try { entries = engine.chainIndex.entries() } catch { return undefined }
    if (entries.length === 0) return undefined
    // Relative paths are relative to the session's CURRENT directory, which can
    // change after the chain started; header.cwd is only the original project.
    const agent = execution?.agent
    let base = agent?.session?.header?.cwd ?? process.cwd()
    try {
      const working = ctx.get('workingDirectory') ?? agent?.ctx?.get?.('workingDirectory')
      const current = working?.get?.(agent?.session)
      if (typeof current === 'string' && current.length > 0) base = current
    } catch { /* the host may not mount workingDirectory: keep the session base */ }
    for (const target of targets) {
      const file = canonicalPath(isAbsolute(target) ? target : resolve(base, target))
      for (const entry of entries) {
        const chainDir = canonicalPath(resolve(entry.truthDir, entry.chainId))
        if (!isInside(chainDir, file)) continue
        const rel = relative(normalizedPath(chainDir), normalizedPath(file)).split('\\').join('/')
        const top = rel.split('/')[0]
        const name = [...PLUGIN_TRUTH_FILES, ...SEALED_AT_FREEZE].find(item => item.toLowerCase() === top.toLowerCase())
        if (name === undefined) continue
        if (SEALED_AT_FREEZE.has(name) && !truthFrozen(engine, entry.chainId, entry.truthDir)) continue
        const how = SEALED_AT_FREEZE.has(name)
          ? 'the list is frozen: change features through relay_checkpoint (passes, notes, addFeatures) and propose plan or spec changes in decisions.md'
          : 'only the relay plugin writes it'
        return `truth_source_protected: ${rel} of ${entry.chainId} is not written with ${execution?.name ?? 'a file tool'}; ${how}`
      }
    }
    return undefined
  }
}

/**
 * Install {@link truthPathGuard} once, at the plugin root: a root guard is checked for every agent's tool calls,
 * subagents included, so no session the plugin did not set up escapes it.
 * @param {object} ctx - plugin context.
 * @param {import('./engine.js').RelayEngine} engine - relay engine.
 * @returns {() => void} disposer.
 */
export function installTruthGuard(ctx, engine) {
  const tools = ctx.get('tools')
  if (typeof tools?.guard !== 'function') {
    engine.warn('could not install the truth guard: the tools service has no guard()')
    return () => {}
  }
  return tools.guard(truthPathGuard(ctx, engine))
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
  // F-04: the worker's own snapshot decides, written when the worker opened; the chain field and the
  // plugin setting only stand in for session records made before workers kept one. A later spawn,
  // proposal or reload changes neither an old worker's snapshot nor its MCP visibility.
  const snapshot = entry.workerMcp === 'relay' || entry.workerMcp === 'all' ? entry.workerMcp : undefined
  const legacy = chain.workerMcp === 'relay' || chain.workerMcp === 'all' ? chain.workerMcp : undefined
  const configured = engine.config.workerMcp === 'relay' || engine.config.workerMcp === 'all' ? engine.config.workerMcp : 'all'
  const workerRelay = !reviewer && typeof entry.parentSessionId === 'string'
    && (snapshot ?? legacy ?? configured) === 'relay'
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
  // PTC roots expose only `run_code` from getAll; the inherited bindings that
  // restrict() can actually remove come from names(agent).restrictable.
  let restrictable = names.filter(name => name !== 'run_code')
  try {
    if (typeof tools.names === 'function') {
      const view = tools.names(agent)
      // DSH gives a Set (dsh-tools names()); an array is accepted too.
      const raw = view?.restrictable == null || typeof view.restrictable[Symbol.iterator] !== 'function' ? undefined : [...view.restrictable]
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
      if (allow.length > 0 && typeof tools.restrict === 'function') {
        try {
          next.push(tools.restrict({ allow }))
        } catch (error) {
          engine.warn(`could not hide write tools for reviewer ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      next.push(tools.guard((execution) => {
        const name = execution?.name ?? execution?.definition?.name
        // H12: never run_code, not even at the top of a PTC root: a program can write files itself (import('node:fs')),
        // past every tool guard. Reviewers are opened on the standard preset, where relay_review is a tool of its own.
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
