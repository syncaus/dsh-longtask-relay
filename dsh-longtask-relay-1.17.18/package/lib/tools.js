/**
 * Model-facing relay tools.
 *
 * Definitions use raw JSON Schema (the profile cannot resolve `defineTool`),
 * so the registry checks every call's arguments against the schema
 * (`argumentsRefusal`) before `execute` runs.
 * A refused operation returns `{ ok: false, code, message }` instead of
 * throwing, so the model can react without losing the call result.
 */
import { continuitySchema, validateContinuity, evidenceGaps } from './continuity.js'
import { RelayError, chainWriteCount } from './chain-store.js'
import { blockerRecommend, optionAction } from './engine.js'
import { evidenceIssue } from './evidence.js'
import { COVERAGE_ACCEPT_RULE, listEditRule } from './rules.js'
import { pushLine } from './push-state.js'
import { resolve as resolvePath } from 'node:path'

/** Render one JSON value as the tool result text. */
function renderJson(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value) }]
}

/** Open object schema accepting any JSON value. */
const ANY_OBJECT = { type: 'object', additionalProperties: true }
/** #120 1.1: a problem found outside the work at hand, reported from a checkpoint or a review. */
const PROBLEMS_SCHEMA = {
  type: 'array',
  description: 'Problems you found outside your own work (a bug in a file you read, something beside the feature you judge): report them here instead of fixing them on the side or leaving them in a note. Each needs what, where and evidence. The plugin numbers them P1, P2, ... and the chain\'s head verifies each; reporting changes nothing else in this call and does not stop you. The same what and where again keeps its number.',
  items: {
    type: 'object',
    additionalProperties: false,
    properties: {
      what: { type: 'string', description: 'What is wrong.' },
      where: { type: 'string', description: 'The file and function, or the page or endpoint.' },
      evidence: { type: 'string', description: 'What you saw, or how to reproduce it.' },
    },
    required: ['what', 'where', 'evidence'],
  },
}

/** Clip a long string for a compact, model-facing payload. */
function clipText(value, max) {
  if (typeof value !== 'string' || value.length <= max) return value
  return `${value.slice(0, max)}…`
}

/**
 * Model-facing status summary.
 * The relay panel still reads the full engine status through the Host Remote;
 * this projection drops what a supervisor never needs: every retired leg, the
 * full objective, and the command line behind a background job.
 * @param {object} chain - one entry of `engine.status()`.
 * @returns {object} compact chain summary.
 */
function compactStatus(chain) {
  const sessions = Array.isArray(chain.sessionsDetail) ? chain.sessionsDetail : []
  const active = sessions.filter(session => session.retiredAt === null || session.retiredAt === undefined)
  const jobs = chain.jobs
  const conflicts = Array.isArray(chain.conflicts) ? chain.conflicts : []
  const blocker = chain.blocker
  const goal = chain.head?.goal
  return {
    chainId: chain.chainId,
    title: clipText(chain.title, 120),
    status: chain.status,
    ...(chain.status === 'paused' && chain.pauseReason ? { pauseReason: clipText(chain.pauseReason, 500) } : {}),
    mode: chain.mode,
    progress: `${chain.featuresDone ?? 0}/${chain.featuresTotal ?? 0}`,
    ...(Array.isArray(chain.featuresStale) && chain.featuresStale.length > 0 ? { progressNote: `${(chain.featuresDone ?? 0) - chain.featuresStale.length} of the ${chain.featuresDone ?? 0} passes were checked on the current code; the rest passed on older code or in a group not merged yet and are run again by the finish: ${chain.featuresStale.slice(0, 20).map(item => item.id).join(', ')}` } : {}),
    currentSessionId: chain.currentSessionId,
    currentRole: chain.currentRole,
    waitingOn: chain.waitingOn ?? [],
    sessions: chain.sessions,
    retiredSessions: sessions.length - active.length,
    handoffCount: chain.handoffCount,
    maxHandoffs: chain.maxHandoffs,
    coveragePartial: chain.coveragePartial ?? 0,
    launchPending: chain.launchPending === true,
    // GitHub #82 C5: where each launched group works; a worktree group's features are done (and verified) in its worktree.
    ...(Array.isArray(chain.groups) && chain.groups.length > 0 ? { groups: chain.groups } : {}),
    handoffPending: chain.handoffPending === true,
    // CR13: the handoff waits for a background session place and is tried again by itself.
    ...(chain.handoffWaiting ? { handoffWaiting: chain.handoffWaiting } : {}),
    commandsPending: chain.commandsPending ?? 0,
    // Review of 1.15.0 (L07): a verify script another program holds; its command waits until it can be read.
    ...(Array.isArray(chain.scriptsUnreadable) && chain.scriptsUnreadable.length > 0 ? { scriptsUnreadable: chain.scriptsUnreadable.slice(0, 8).map(item => ({ command: clipText(item.command, 200), reason: clipText(item.reason, 300) })) } : {}),
    verifyProposalsPending: chain.verifyProposalsPending ?? 0,
    sourceReleasesPending: chain.sourceReleasesPending ?? 0,
    ...(chain.reviewEvidence ? {reviewEvidence:Object.fromEntries(Object.entries(chain.reviewEvidence)
      .sort(([,a],[,b])=>Number(!!b.unchecked?.length)-Number(!!a.unchecked?.length)||String(b.at).localeCompare(String(a.at)))
      .slice(0,8).map(([id,v])=>[id,{...v,unchecked:v.unchecked?.slice(0,3).map(s=>clipText(s,160))}]))} : {}),
    reviewDisputesPending: chain.reviewDisputesPending ?? 0,
    rulingsPending: chain.rulingsPending ?? 0,
    projectDefaultsPending: chain.projectDefaultsPending != null,
    // GitHub #104: only when set; the compact summary stays small.
    ...(chain.noBaselinePending != null ? { noBaselinePending: true } : {}),
    ...(chain.originGapsPending != null ? { originGapsPending: chain.originGapsPending.items?.length ?? 0 } : {}),
    ...(chain.tokens ? { tokens: chain.tokens } : {}),
    ...(chain.estimatedCnyNano ? { estimatedCnyNano: chain.estimatedCnyNano } : {}),
    // Token usage covers every session of this chain; the cost is our estimate in nano-CNY (1e-9 CNY) from configured peak prices.
    costCovers: 'all sessions; estimatedCnyNano is nano-CNY (1e-9 CNY), estimated from configured peak prices',
    finishing: chain.finishing === true,
    // GitHub #99: how far the final run has got ({ done, total, command }).
    // #121 M1: what failed so far is for the human alone: a session that starts fixing now changes the code under the
    // commands still running, and their results count for nothing. It gets them all with the outcome.
    ...(chain.finishing === true && chain.finishProgress != null ? { finishProgress: (({ failed: _, ...step }) => step)(chain.finishProgress) } : {}),
    busy: chain.busy ?? null,
    ...(chain.busyMinutes > 0 ? { busyMinutes: chain.busyMinutes } : {}),
    // #127: how far the check after a merge is, or what it waits for (an install, a commit).
    ...(chain.mergeCheck != null ? { mergeCheck: chain.mergeCheck } : {}),
    // GitHub #127 8/13: what the head put off, and the words that wait for a session's turn to end.
    ...((chain.holds ?? []).length > 0 ? { holds: chain.holds } : {}),
    ...((chain.notesWaiting ?? []).length > 0 ? { notesWaiting: chain.notesWaiting } : {}),
    blocker: blocker === null || blocker === undefined
      ? null
      : { kind: blocker.kind, who: blocker.who, action: clipText(blocker.action ?? '', 300), ...(Array.isArray(blocker.options) ? { options: blocker.options } : {}), ...(blocker.recommend != null ? { recommend: blocker.recommend } : {}), ...(typeof blocker.userWords === 'string' ? { userWords: blocker.userWords } : {}), since: blocker.since ?? null },
    pausedBy: chain.pausedBy ?? null,
    // GitHub #48: whether the chain's commits reached the remote.
    ...(pushLine(chain.push) === null ? {} : { push: pushLine(chain.push) }),
    // A frozen truth source and an open review do not show in `status`; a model reading only
    // this projection would keep planning work that every write will refuse.
    tamper: chain.tamper ?? null,
    // GitHub #44/#45: its directory is gone; only deleting it in the relay panel frees its sessions.
    ...(chain.truthMissing === true ? { truthMissing: true } : {}),
    // SB7: what the source baseline says is done and left, computed by the plugin.
    ...(chain.mappingReview == null ? {} : { mappingReview: chain.mappingReview }),
    ...(chain.sourcesView == null ? {} : { sources: chain.sourcesView.error ? `baseline ${chain.sourcesView.file} unreadable: ${clipText(chain.sourcesView.error, 200)}` : chain.sourcesView.line, ...(chain.sourcesView.needsConfirm ? { sourcesWaiting: chain.sourcesView.needsConfirm } : {}) }),
    review: chain.review === null || chain.review === undefined
      ? null
      : {
        round: chain.review.round ?? null,
        outcome: chain.review.outcome ?? null,
        failedRounds: chain.review.failedRounds ?? 0,
        limitReached: chain.review.limitReached === true,
        skipped: chain.review.skipped ?? null,
        sessionId: chain.review.sessionId ?? null,
        // GitHub #94 suggestion 1: a final review split in parts, and how many have answered.
        ...(Array.isArray(chain.review.parts) && chain.review.parts.length > 0 ? { parts: { total: chain.review.parts.length, answered: chain.review.parts.filter(part => part.submittedAt != null).length, mainAnswered: chain.review.pendingMain != null } } : {}),
        // X03: the review waits for a background session place, not for its reviewer.
        ...(chain.review.waitingForPlace != null ? { waitingForPlace: { since: chain.review.waitingForPlace.since ?? null, reason: clipText(String(chain.review.waitingForPlace.reason ?? ''), 300) } } : {}),
      },
    // X03: an independent review that could not run, and writes that failed (both also on the panel's to-do list).
    ...(chain.reviewFault != null ? { reviewFault: { what: chain.reviewFault.what ?? null, reason: clipText(String(chain.reviewFault.reason ?? ''), 300), count: chain.reviewFault.count ?? 1, install: chain.reviewFault.install === true, at: chain.reviewFault.at ?? null } } : {}),
    ...(chain.writeFault != null ? { writeFault: { whats: chain.writeFault.whats ?? [], count: chain.writeFault.count ?? 1, reason: clipText(String(chain.writeFault.reason ?? ''), 300), at: chain.writeFault.at ?? null } } : {}),
    lastError: chain.lastError === null || chain.lastError === undefined ? null : clipText(chain.lastError, 300),
    stall: chain.stall ?? null,
    jobs: jobs === null || jobs === undefined
      ? null
      : { running: jobs.running, labels: (jobs.labels ?? []).slice(0, 1).map(value => clipText(value, 120)) },
    conflicts: conflicts.map(conflict => ({
      chainId: conflict.chainId,
      title: clipText(conflict.title ?? '', 80),
      paths: (conflict.paths ?? []).slice(0, 5).map(value => clipText(value, 120)),
      features: conflict.features ?? null,
    })),
    objective: clipText(chain.objective ?? '', 120),
    cwd: chain.cwd,
    ...(typeof chain.createdAt === 'string' && chain.createdAt.length > 0 ? { createdAt: chain.createdAt } : {}),
    ...(typeof chain.finishedAt === 'string' && chain.finishedAt.length > 0 ? { finishedAt: chain.finishedAt } : {}),
    updatedAt: chain.updatedAt,
    head: chain.head === undefined
      ? null
      : {
        planMode: chain.head.planMode === true,
        held: chain.head.goalHeld === true,
        pausedByRelay: chain.head.goalPausedByRelay === true,
        goal: goal === null || goal === undefined
          ? null
          : {
            phase: goal.phase,
            activation: goal.activation,
            roundsStarted: goal.roundsStarted ?? 0,
            maxGoalRounds: goal.maxGoalRounds ?? 0,
            blockedMessage: goal.blockedMessage === null || goal.blockedMessage === undefined
              ? null
              : clipText(goal.blockedMessage, 200),
          },
      },
    sessionsDetail: active.map(session => ({
      sessionId: session.sessionId,
      role: session.role,
      parentSessionId: session.parentSessionId ?? null,
      running: session.running === true,
      loaded: session.loaded === true,
      pressureRatio: session.pressureRatio ?? null,
      peakRatio: session.peakRatio ?? null,
      compactions: session.compactions ?? 0,
      ...(session.contextBreakdown ? { contextBreakdown: session.contextBreakdown } : {}),
      // K32: whether a worker that does not run is done, blocked, or stopped with work left.
      state: session.running === true ? 'running'
        : session.blocker !== null && session.blocker !== undefined ? 'blocked'
          : typeof session.parentSessionId !== 'string' ? 'idle'
            : (session.openFeatures ?? []).length === 0 ? 'done' : 'stopped',
      openFeatures: (session.openFeatures ?? []).slice(0, 20),
      blocker: session.blocker === null || session.blocker === undefined
        ? null
        : { kind: session.blocker.kind, who: session.blocker.who, action: clipText(session.blocker.action ?? '', 300), ...(Array.isArray(session.blocker.options) ? { options: session.blocker.options } : {}), ...(session.blocker.recommend != null ? { recommend: session.blocker.recommend } : {}), ...(typeof session.blocker.userWords === 'string' ? { userWords: session.blocker.userWords } : {}), since: session.blocker.since ?? null },
    })),
  }
}

/**
 * Clip long strings in one audit detail, keeping the structure and reporting
 * whether anything was cut.
 * @param {unknown} value - detail value.
 * @param {number} [max] - maximum string length.
 * @returns {{ detail: unknown, truncated: boolean }} clipped detail.
 */
function clipDetail(value, max = 300) {
  let truncated = false
  const walk = (input) => {
    if (typeof input === 'string') {
      if (input.length <= max) return input
      truncated = true
      return `${input.slice(0, max)}…`
    }
    if (Array.isArray(input)) return input.map(walk)
    if (input !== null && typeof input === 'object') {
      const out = {}
      for (const [key, item] of Object.entries(input)) out[key] = walk(item)
      return out
    }
    return input
  }
  return { detail: walk(value), truncated }
}

/**
 * L27: the most characters a relay tool answers with. The host keeps a tool result inline up to 12,500 tokens (about
 * 50,000 characters) and otherwise stores it and shows the model only its head and tail; staying under that, the
 * plugin decides what is left out and says how to get it.
 */
export const RESULT_LIMIT = 40_000

/**
 * L27: an audit answer cut to RESULT_LIMIT by leaving out its oldest records, saying how many and how to read them.
 * @param {{ records: object[] }} result - the audit answer, records oldest first.
 * @returns {object} the answer within the limit.
 */
function withinResultLimit(result) {
  if (JSON.stringify(result).length <= RESULT_LIMIT) return result
  const cut = omitted => ({ ...result, count: result.records.length - omitted, records: result.records.slice(omitted), omitted, omittedNote: `the ${omitted} oldest of the records asked for are left out to keep this answer within the host's limit: ask for a smaller limit, leave full off, or search them with relay_recall` })
  const sizes = result.records.map(record => JSON.stringify(record).length + 1)
  let size = JSON.stringify(cut(result.records.length)).length + sizes.reduce((sum, item) => sum + item, 0) + 6
  let omitted = 0
  while (omitted < sizes.length && size > RESULT_LIMIT) {
    size -= sizes[omitted]
    omitted += 1
  }
  return cut(omitted)
}

/** M48: the JSON type of a value, as a schema names it. */
function jsonType(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (Number.isInteger(value)) return 'integer'
  return typeof value
}

/**
 * M48: the first way a value breaks a tool's JSON Schema (the keywords these tools use), or undefined. The host
 * validates only definitions made with its defineTool, which a plugin cannot import; a raw definition gets whatever the
 * model wrote, so a misspelt field or "true" for true would otherwise be dropped without a word.
 * @param {object} schema - JSON Schema.
 * @param {unknown} value - the value.
 * @param {string} path - where the value sits, for the message.
 * @returns {string|undefined} the violation.
 */
function violation(schema, value, path) {
  const alternatives = schema.anyOf ?? schema.oneOf
  if (Array.isArray(alternatives)) {
    const found = alternatives.map(branch => violation(branch, value, path))
    if (found.some(item => item === undefined)) return undefined
    const sameType = alternatives.findIndex(branch => branch.type === jsonType(value) || (branch.type === 'number' && typeof value === 'number'))
    return sameType >= 0 ? found[sameType] : `${path}: must be ${alternatives.map(branch => branch.type ?? 'a value').join(' or ')}, not ${jsonType(value)}`
  }
  const types = schema.type === undefined ? [] : [schema.type].flat()
  const actual = jsonType(value)
  if (types.length > 0 && !types.some(type => type === actual || (type === 'number' && actual === 'integer'))) {
    return `${path}: must be ${types.join(' or ')}, not ${actual}${typeof value === 'string' && types.includes('boolean') ? ` (write ${value} without quotes)` : ''}`
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return `${path}: must be one of ${schema.enum.join(', ')}`
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) return `${path}: must be at least ${schema.minimum}`
    if (typeof schema.maximum === 'number' && value > schema.maximum) return `${path}: must be at most ${schema.maximum}`
  }
  if (typeof value === 'string' && typeof schema.maxLength === 'number' && value.length > schema.maxLength) return `${path}: at most ${schema.maxLength} characters`
  if (actual === 'array') {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) return `${path}: needs at least ${schema.minItems} items`
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) return `${path}: takes at most ${schema.maxItems} items`
    if (schema.items !== undefined) {
      for (let index = 0; index < value.length; index += 1) {
        const found = violation(schema.items, value[index], `${path}[${index}]`)
        if (found !== undefined) return found
      }
    }
  }
  if (actual === 'object') {
    const properties = schema.properties ?? {}
    for (const name of schema.required ?? []) if (value[name] === undefined) return `${path}: ${name} is required`
    for (const [name, item] of Object.entries(value)) {
      if (Object.hasOwn(properties, name)) {
        if (item === undefined) continue
        const found = violation(properties[name], item, path === '' ? name : `${path}.${name}`)
        if (found !== undefined) return found
      } else if (schema.additionalProperties === false) {
        return `${path === '' ? '' : `${path}: `}unknown field "${name}" (the fields are ${Object.keys(properties).join(', ')})`
      }
    }
  }
  return undefined
}

/**
 * M48: refuse arguments the tool's schema does not take, naming the field; malformed JSON arrives as the raw string.
 * @param {object} definition - the tool definition.
 * @param {unknown} args - the arguments as the host handed them over.
 * @returns {object|undefined} the refusal.
 */
function argumentsRefusal(definition, args) {
  if (typeof args === 'string') {
    return { ok: false, code: 'invalid_arguments', message: `${definition.name}: the arguments are not valid JSON, so nothing was recorded; send them again as one JSON object (${clipText(args, 120)})` }
  }
  const found = violation(definition.parameters, args ?? {}, '')
  return found === undefined ? undefined : { ok: false, code: 'invalid_arguments', message: `${definition.name}: ${found}. Nothing was recorded; call it again with the field fixed.` }
}

/**
 * H11: a relay_checkpoint patch naming a field of a written feature that it does not change (dependsOn, noJourney,
 * keepWhole, acceptance...) is refused with where that field is changed: in features.json while the list is not frozen,
 * nowhere by a session once it is.
 * @param {import('./engine.js').RelayEngine} engine - relay engine.
 * @param {object} definition - the tool definition.
 * @param {unknown} args - the arguments.
 * @param {object} exec - the call's execution context.
 * @returns {object|undefined} the refusal.
 */
function fixedFieldRefusal(engine, definition, args, exec) {
  if (definition.name !== 'relay_checkpoint' || !Array.isArray(args?.features)) return undefined
  const props = definition.parameters.properties
  const patchable = props.features.items.properties
  const fixed = new Set(Object.keys(props.addFeatures.items.properties).filter(name => !Object.hasOwn(patchable, name)))
  const named = args.features.flatMap(update => (update !== null && typeof update === 'object' ? Object.keys(update).filter(name => fixed.has(name)).map(name => `${update.id}.${name}`) : []))
  if (named.length === 0) return undefined
  let membership
  try {
    membership = typeof args.chainId === 'string' ? engine.findChain(args.chainId) : engine.locate(exec?.agent?.session)
  } catch { membership = undefined }
  const chain = membership?.chain
  const frozen = chain !== undefined && chain.status !== 'planning' && (engine.fingerprints.get(chain.chainId) !== undefined || engine.guard.armed(chain.chainId))
  const how = chain === undefined
    ? 'it is written in features.json before the list is frozen'
    : frozen
      ? 'the list is frozen, so a written feature keeps them: append the work as a new feature with addFeatures (and a reason), or propose the change in decisions.md for a human'
      : `${listEditRule(membership.store.paths(chain.chainId).features)} Then ${chain.status === 'planning' ? 'call relay_propose again' : 'checkpoint again'}`
  return { ok: false, code: 'field_not_patchable', message: `relay_checkpoint does not change ${named.join(', ')}: ${how}. Nothing was recorded.` }
}

/** M49: what a session that is in no chain sees: enough to start one or look at them. */
export const OUTSIDE_TOOLS = ['relay_start', 'relay_status']
/** M49: what a delegated worker uses (its prompt names these; spawning, finishing and handing off are the head's). */
export const WORKER_TOOLS = ['relay_checkpoint', 'relay_status', 'relay_recall', 'relay_audit', 'relay_diff', 'relay_lock']
/** M49: what a review session uses: it reads and gives its verdict. */
export const REVIEWER_TOOLS = ['relay_review', 'relay_status', 'relay_recall', 'relay_audit', 'relay_diff']

/**
 * M49: the relay tools as a registry the host includes, showing each session the tools of its place in a chain (the
 * host's AgentToolRegistry does this with a fixed set per Agent; here the set follows the chain record, so a
 * handoff, a delegation, a review or a host restart needs no call to keep it current). Asked without a session (the
 * unscoped view: restrictions, catalogs), it lists them all.
 * @param {import('./engine.js').RelayEngine} engine - relay engine.
 * @returns {{ register: (definition: object) => () => void, get: Function, getAll: Function, namesFor: Function }} the registry.
 */
export function createRelayToolRegistry(engine) {
  const definitions = new Map()
  // N09: the host asks several times per step; a session's set changes only with a chain record this process writes.
  const known = new Map()
  const namesFor = (scope) => {
    const session = scope?.session
    if (typeof session?.id !== 'string') return OUTSIDE_TOOLS
    const key = `${chainWriteCount()}:${definitions.size}`
    const kept = known.get(session.id)
    if (kept?.key === key) return kept.names
    const names = lookupNames(session)
    if (known.size >= 1000) known.clear()
    known.set(session.id, { key, names })
    return names
  }
  const lookupNames = (session) => {
    let membership
    try { membership = engine.locate(session) } catch { membership = undefined }
    const entry = membership?.chain?.sessions?.find(item => item.sessionId === session.id)
    if (entry === undefined) return OUTSIDE_TOOLS
    if (entry.role === 'reviewer') return REVIEWER_TOOLS
    if (engine.isWorker(entry)) return WORKER_TOOLS
    return [...definitions.keys()].filter(name => name !== 'relay_review')
  }
  return {
    register(definition) {
      const execute = definition.execute
      const wrapped = { ...definition, execute(args, exec) { return fixedFieldRefusal(engine, definition, args, exec) ?? argumentsRefusal(definition, args) ?? execute.call(this, args, exec) } }
      definitions.set(definition.name, wrapped)
      return () => definitions.delete(definition.name)
    },
    get(name, scope) {
      const names = scope === undefined ? null : namesFor(scope)
      return names === null || names.includes(name) ? definitions.get(name) : undefined
    },
    getAll(scope) {
      const names = scope === undefined ? null : namesFor(scope)
      return [...definitions.values()].filter(definition => names === null || names.includes(definition.name))
    },
    namesFor,
  }
}

/**
 * Turn a thrown failure into a result the model can read.
 * @param {unknown} error - thrown value.
 * @returns {object} refusal result.
 */
function refusal(error) {
  if (error instanceof RelayError) return { ok: false, code: error.code, message: error.message }
  throw error
}

/**
 * Refuse a delegated caller.
 * @param {object|undefined} agent - calling agent.
 * @returns {object|undefined} refusal result, when the caller is a subagent.
 */
function subagentRefusal(agent) {
  const depth = agent?.session?.header?.delegationDepth
  if (typeof depth === 'number' && depth > 0) {
    return { ok: false, code: 'subagent_caller', message: 'A delegated subagent cannot operate a relay chain.' }
  }
  return undefined
}

/**
 * Offer the relay tools in the current scope, each session the ones of its place in a chain (M49).
 * @param {object} ctx - plugin context (`tools` injected).
 * @param {import('./engine.js').RelayEngine} engine - relay engine.
 * @returns {ReturnType<typeof createRelayToolRegistry>} the included registry.
 */
export function registerTools(ctx, engine) {
  const registry = createRelayToolRegistry(engine)
  const call = (agent, writes = false) => {
    // Review of 1.15.0 (H15): a session here whose chain another DSH on this computer drives may read, not change it.
    if (writes) {
      try {
        const membership = agent?.session === undefined ? undefined : engine.locate(agent.session)
        if (membership !== undefined) engine.assertChainHere(membership.chain.chainId)
      } catch (error) {
        if (error instanceof RelayError && error.code === 'chain_elsewhere') return { ok: false, code: error.code, message: error.message }
      }
    }
    // Native subagent reviewers are delegated children (delegationDepth > 0)
    // that the plugin itself registered as the active reviewer of a chain.
    // They must be able to call the read-only and relay_review tools; every
    // other delegated subagent stays refused.
    const depth = agent?.session?.header?.delegationDepth
    if (typeof depth === 'number' && depth > 0) {
      try {
        const membership = agent?.session === undefined ? undefined : engine.locate(agent.session)
        const entry = membership?.chain?.sessions?.find(session => session.sessionId === (agent.id ?? agent.session?.id))
        if (entry?.role === 'reviewer' && (entry.retiredAt === null || entry.retiredAt === undefined)) return undefined
      } catch { /* fall through to the ordinary refusal */ }
    }
    const refused = subagentRefusal(agent)
    if (refused !== undefined) return refused
    return undefined
  }

  registry.register({
    name: 'relay_start',
    description: 'Start a long-running task as a relay chain. The calling session becomes the initializer: it must '
      + 'write the truth source (features.json, PROGRESS.md, HANDOFF.md) and then work one feature at a time. '
      + 'Later sessions are created automatically when this one nears its context limit.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        objective: { type: 'string', description: 'The complete task objective, in one paragraph.' },
        cwd: { type: 'string', description: 'Workspace directory; defaults to the session working directory.' },
        maxHandoffs: { type: 'integer', description: 'Handoff cap for this chain; defaults to the plugin setting.' },
        mode: {
          type: 'string',
          enum: ['relay', 'cluster'],
          description: '`cluster` starts with a planning phase and a human-confirmed parallel launch; the default `relay` is a single chain.',
        },
        sources: { type: 'string', description: 'Optional source baseline file inside the workspace (e.g. .relay/sets/<set>.json, or markdown "- [ID] title" with indented text and "bar:" lines): the requirement item by item, with original text and pass bar. Every item must then map to a feature ("sources") or be excluded with a reason; the baseline as imported is confirmed at the start, and a later change to it or an exclusion waits for a human.' },
      },
      required: ['objective'],
    },
    output: { schema: ANY_OBJECT, render: renderJson },
    execute(args, exec) {
      const refused = call(exec.agent)
      if (refused !== undefined) return refused
      if (exec.agent === undefined) return { ok: false, code: 'no_agent', message: 'relay_start needs a calling agent.' }
      if (typeof args?.objective !== 'string' || args.objective.trim().length === 0) {
        return { ok: false, code: 'invalid_arguments', message: 'objective must be a non-empty string.' }
      }
      if (args.cwd !== undefined && typeof args.cwd !== 'string') {
        return { ok: false, code: 'invalid_arguments', message: 'cwd must be a string.' }
      }
      if (args.maxHandoffs !== undefined && (!Number.isInteger(args.maxHandoffs) || args.maxHandoffs < 1)) {
        return { ok: false, code: 'invalid_arguments', message: 'maxHandoffs must be an integer of at least 1.' }
      }
      if (args.mode !== undefined && args.mode !== 'relay' && args.mode !== 'cluster') {
        return { ok: false, code: 'invalid_arguments', message: 'mode must be relay or cluster.' }
      }
      if (args.sources !== undefined && (typeof args.sources !== 'string' || args.sources.trim().length === 0)) {
        return { ok: false, code: 'invalid_arguments', message: 'sources must name a baseline file.' }
      }
      const begin = (cwd) => {
        try {
          const input = {
            agent: exec.agent,
            objective: args.objective,
            cwd,
            maxHandoffs: args.maxHandoffs,
            sources: args.sources,
          }
          return { ok: true, ...(args.mode === 'cluster' ? engine.startCluster(input) : engine.start(input)) }
        } catch (error) {
          return refusal(error)
        }
      }
      if (args.cwd === undefined) return begin(undefined)
      // Review of 1.15.0 (M30): a relative cwd is the session's folder's, not the host process's; spelled as the host
      // spells a session's folder (its fs service: a junction or a symbolic link resolved), as a header records it.
      const base = exec.agent.session?.header?.cwd
      const cwd = typeof base === 'string' && base.length > 0 ? resolvePath(base, args.cwd) : resolvePath(args.cwd)
      const fs = engine.ctx?.get?.('fs')
      if (fs === undefined) return begin(cwd)
      return Promise.resolve().then(() => fs.resolve(cwd)).then(target => fs.processPath(target)).catch(() => cwd).then(begin)
    },
    presentCall: args => ({ card: 'generic', title: 'Start relay chain', kind: 'other', rawInput: args?.objective }),
  })

  registry.register({
    name: 'relay_status',
    description: 'Read a compact status of every relay chain: progress, current session, active sessions, blockers, '
      + 'and workers that still run. Retired legs are summarized; the relay panel shows the full track.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        chainId: { type: 'string', description: 'Limit the result to one chain.' },
        includeContext: { type:'boolean', description:'With chainId, return original objective, human rulings, head notes and verification gaps.' },
      },
    },
    output: { schema: ANY_OBJECT, render: renderJson },
    isConcurrencySafe: () => true,
    execute(args, exec) {
      const refused = call(exec.agent)
      if (refused !== undefined) return refused
      try {
        const chains = engine.status()
        if (typeof args?.chainId === 'string' && args.chainId.length > 0) {
          const found = chains.filter(chain => chain.chainId === args.chainId).map(compactStatus)
  if (args.includeContext === true && found.length) {
    const {chain,store} = engine.findChain(args.chainId)
    const features = store.readFeatures(chain.chainId)?.features ?? []
    const caller = chain.sessions.find(session => session.sessionId === exec.agent?.id)
    // Only the current head sees the proposed next step; workers, reviewers and
    // retired legs get the context notes without it.
    const hideNext = caller === undefined || caller.sessionId !== chain.currentSessionId || caller.role === 'reviewer'
    const continuity = chain.continuity ?? {revision:0}
    const visibleContinuity = hideNext
      ? Object.fromEntries(Object.entries(continuity).filter(([key]) => key !== 'next'))
      : continuity
    return {ok:true,chains:found,context:{
      objective:chain.objective,standingRulings:chain.standingRulings ?? null,
      continuity:visibleContinuity,evidenceGaps:evidenceGaps(features),
    }}
  }
          return { ok: true, machine: engine.machineView(), chains: found }
        }
        // #120 5.3: finished chains are one line each, after the open ones: their full state filled a session's context.
        const ended = chain => chain.status === 'done' || chain.status === 'failed'
        const open = chains.filter(chain => !ended(chain))
        const closed = chains.filter(ended)
        return {
          ok: true,
          // GitHub #129: this computer, and the verify commands that run or wait for room on it.
          machine: engine.machineView(),
          chains: open.slice(0, 8).map(compactStatus),
          ...(closed.length > 0 ? { finished: closed.slice(0, 8).map(chain => ({ chainId: chain.chainId, title: clipText(chain.title, 120), status: chain.status, progress: `${chain.featuresDone ?? 0}/${chain.featuresTotal ?? 0}`, cwd: chain.cwd, ...(typeof chain.createdAt === 'string' && chain.createdAt.length > 0 ? { createdAt: chain.createdAt } : {}), ...(typeof chain.finishedAt === 'string' && chain.finishedAt.length > 0 ? { finishedAt: chain.finishedAt } : {}), updatedAt: chain.updatedAt, ...(chain.truthMissing === true ? { truthMissing: true } : {}) })), finishedNote: 'one line per finished chain; pass chainId for its full state' } : {}),
          total: chains.length,
        }
      } catch (error) {
        return refusal(error)
      }
    },
    presentCall: () => ({ card: 'generic', title: 'Read relay status', kind: 'read' }),
  })

  registry.register({
    name: 'relay_checkpoint',
    description: 'Record progress on a relay chain. Existing entries keep their id and title; only passes, '
      + 'evidence, coverage, notes, and a still-empty verify change; a new verify for a feature that has one is recorded as a proposal a human approves in the relay panel (one that keeps the old command whole and only adds checks after it with && is approved at once). passes=true makes the plugin run the feature\'s '
      + 'verify command itself; the feature passes only when it exits 0, and the result lists the output of any '
      + 'failure. Work discovered after initialization is appended with addFeatures plus a reason, never by '
      + 'rewriting the list. Call with ready=true once the session is wrapped up and a handoff may proceed. '
      + 'Verify commands are approved by a human in the relay panel. ' + COVERAGE_ACCEPT_RULE,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        chainId: { type: 'string', description: 'Chain id; defaults to the chain this session belongs to.' },
        features: {
          type: 'array',
          description: 'Field patches for existing features.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string' },
              passes: { type: 'boolean', description: 'true runs the verify command now; the feature passes only on exit 0.' },
              evidence: { type: 'string', description: 'What you checked, in your words. The plugin records the command result itself.' },
              verify: { type: 'string', description: 'Verify command for a feature that has none yet (a command line, or statusCheck/verifyFast/verifyFull). It runs in the shell your relay prompt names: on Windows the host\'s PowerShell, as your pwsh tool runs it (Git Bash for a chain started before the plugin used PowerShell); elsewhere sh. A command that never passed and failed on its shell\'s syntax is replaced at once by a new one sent here.' },
              notes: { type: 'string' },
              sources: { type: 'array', items: { type: 'string' }, description: 'Source baseline ids this feature also delivers; they are added to its existing ones (sources only grow).' },
              coverage: {
                type: 'string',
                enum: ['full', 'partial', 'smoke'],
                description: 'How much of the behaviour was actually verified: full = end to end, '
                  + 'partial = only some branches/platforms/paths, smoke = it answers at all. A pass with partial or smoke needs rest.',
              },
              rest: {
                type: 'object',
                additionalProperties: false,
                description: 'Where the part a partial or smoke pass left unverified goes, so it is not lost once the coverage is accepted; listed at the finish and to the human.',
                properties: {
                  what: { type: 'string', description: 'What was not verified (a real deployment, another platform, the error paths).' },
                  kind: { type: 'string', enum: ['feature', 'deferred'], description: 'feature: another feature of this chain verifies it (ref = its id; add one with addFeatures); deferred: done elsewhere (ref = an issue, a later chain, a document).' },
                  ref: { type: 'string' },
                },
                required: ['what', 'kind', 'ref'],
              },
            },
            required: ['id'],
          },
        },
        addFeatures: {
          type: 'array',
          description: 'Work discovered after initialization. Appended only; ids may not repeat.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              priority: { type: 'integer' },
              verify: { type: 'string' },
              coverage: { type: 'string', enum: ['full', 'partial', 'smoke'] },
              notes: { type: 'string' },
              files: { type: 'array', items: { type: 'string' }, description: 'Path prefixes the feature changes; the changes a pass is told its verify leaves out are only those under them.' },
              noCode: { type: 'boolean', description: 'true when the feature changes no code (it opens an issue, checks production): no changed file is said to be left out by its verify.' },
              dependsOn: { type: 'array', items: { type: 'string' } },
              acceptance: { type: 'array', items: { type: 'string' }, description: 'Observable results that prove the feature; the review judges each one. At most 8: a larger feature is refused (feature_too_large) unless keepWhole says why it cannot be split.' },
              keepWhole: { type: 'string', description: 'Why a feature with more than 8 acceptance items cannot be split; the mapping review judges the reason.' },
              journey: { type: 'string', description: 'For a feature that walks the product as one kind of user from an account that has done nothing: who that is. dependsOn names every feature it passes through.' },
              noJourney: { type: 'string', description: 'For a page no user journey passes through: why (a wording fix, say).' },
              splitFrom: { type: 'string', description: 'The feature this one is a part of, when a feature a worker returned is split; a part of a worktree group\'s feature is worked in that group\'s worktree.' },
              sources: { type: 'array', items: { type: 'string' }, description: 'Source baseline ids this feature delivers (a chain started with a baseline).' },
            },
            required: ['id', 'title'],
          },
        },
        rulings: {
          type: 'array',
          description: 'Rulings you made on your own where the spec and plan say nothing (you went with the recommended way): each is logged in decisions.md. One marked userVisible (it changes what a user sees: an error code, a message, when a notice goes out, a default) is also listed for a human in the relay panel to confirm or overturn when they choose; any other is only logged. Nobody stops for them: go on working. An overturned one comes back to the chain\'s head with what the human wants instead.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', description: 'Optional; the plugin numbers it R1, R2, ... otherwise. Giving an id a human has not decided rewrites that ruling.' },
              summary: { type: 'string', description: 'What you decided and why, in one or two sentences.' },
              userVisible: { type: 'boolean', description: 'true when it changes what a user sees or gets.' },
              ifWrong: { type: 'string', description: 'What it costs if the human wants it otherwise.' },
            },
            required: ['summary'],
          },
        },
        releaseSources: {
          type: 'array',
          description: 'Propose taking a source baseline item off a feature that delivers it and excluding it instead, when a human decided it is done elsewhere (kind deferred, with ref) or not at all (kind dropped). Nothing changes until a human approves it in the relay panel; you are told when they decide.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string' },
              feature: { type: 'string', description: 'The feature whose sources list it now.' },
              reason: { type: 'string' },
              kind: { type: 'string', enum: ['deferred', 'dropped'] },
              ref: { type: 'string', description: 'Where a deferred item is done instead: a chain, an issue, a document.' },
            },
            required: ['id', 'feature', 'reason'],
          },
        },
        problems: PROBLEMS_SCHEMA,
        replan: {
          type: 'array',
          description: 'Head only: replan a feature that reached the failure limit (3 review send-backs, or 3 failed verify runs in a row; you are told with <relay_replan>). Until then passing or delegating it is refused (replan_required). Give why it kept failing and what is done differently now; the same change as its last replan is refused. Splitting it with addFeatures entries whose splitFrom names it also counts. Either starts its counts again and is logged in decisions.md. Not in a checkpoint that passes the same feature.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', description: 'The feature.' },
              cause: { type: 'string', description: 'Why it kept failing.' },
              change: { type: 'string', description: 'What is done differently now: a clearer acceptance item, a smaller scope, a cause outside it fixed first.' },
            },
            required: ['id', 'cause', 'change'],
          },
        },
        hold: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', description: 'The feature that cannot be done yet.' },
              until: {
                anyOf: [
                  { type: 'object', additionalProperties: false, properties: { feature: { type: 'string', description: 'A feature that has to pass first.' }, group: { type: 'string', description: 'A worktree group that has to be merged into the workspace first (its id, G1).' } } },
                  { type: 'null' },
                ],
                description: 'Exactly one of feature or group; null takes the hold back.',
              },
              why: { type: 'string', description: 'One sentence, at most 300 characters.' },
            },
            required: ['id', 'until'],
          },
          description: 'Head only: put features of your own off until something is there. You are not asked to continue with them before that, and get a <relay_hold_ended> message then. For a lock queue with relay_lock instead (a session in its line is not asked either); what waits on a human is a blocker.',
        },
        returning: {
          type: 'object',
          additionalProperties: false,
          description: 'A delegated worker\'s answer to <relay_worker_wrapup> only: which of its open features go to a fresh session as they are. The others go to the head, to be split.',
          properties: {
            notStarted: { type: 'array', items: { type: 'string' }, description: 'Features no code was changed for.' },
            onlyVerify: { type: 'array', items: { type: 'string' }, description: 'Features whose code is written; only the verification (or a commit the sandbox refused) is missing.' },
          },
        },
        problemDecisions: {
          type: 'array',
          description: 'Head only: decide reported problems (the open ones are listed in every checkpoint result of the head, and arrive as <relay_problems>). Each goes one way: not_real with reason (what you looked at that shows it is not real); feature with feature (a feature of this chain not passed yet, or one you add with addFeatures in this same checkpoint); elsewhere with ref (the to-do or issue number it is tracked under). Logged in decisions.md; a decided problem is not decided again.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', description: 'The problem, P1, P2, ...' },
              verdict: { type: 'string', enum: ['not_real', 'feature', 'elsewhere'] },
              reason: { type: 'string', description: 'With not_real: what you looked at that shows it is not real.' },
              feature: { type: 'string', description: 'With feature: the feature id that fixes it.' },
              ref: { type: 'string', description: 'With elsewhere: the to-do or issue number.' },
            },
            required: ['id', 'verdict'],
          },
        },
        commands: {
          type: 'object',
          additionalProperties: false,
          description: 'Propose a new project-level command, found needed after the list was written (lint added to verifyFast, say). It is never written by you: it waits for a human to approve it in the relay panel, and you are told when they decide. A retired session may send this (and features[].verify) alone.',
          properties: {
            statusCheck: { type: 'string' },
            verifyFast: { type: 'string' },
            verifyFull: { type: 'string' },
            remoteGate: { type: 'string', description: 'Optional: run at relay_finish after every local command passed, as a gate of its own (wait for the CI run of the pushed commit, say: gh run watch). Failing, it holds the finish as a failing verifyFull does.' },
          },
        },
        excludeSources: {
          type: 'array',
          description: 'Source baseline items this chain does not deliver, each with the reason; a human confirms the list before the chain finishes.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string' },
              reason: { type: 'string' },
              kind: { type: 'string', enum: ['deferred', 'dropped'], description: 'deferred: done somewhere else (give ref); dropped: the whole set does not do it (only a human confirmation takes it off what remains).' },
              ref: { type: 'string', description: 'Where a deferred item is done instead: a chain, an issue, a document.' },
            },
            required: ['id', 'reason'],
          },
        },
        reason: {
          type: 'string',
          description: 'Why these features were missing at initialization; required with addFeatures and appended to PROGRESS.md.',
        },
        blocker: {
          description: 'Current blocker, or null to clear it. kind=external pauses the chain until a human unblocks it; a delegated worker\'s pauses only that worker.',
          anyOf: [{ type: 'null' }, {
          type: 'object',
          additionalProperties: false,
          properties: {
            kind: { type: 'string', enum: ['external', 'code', 'decision'] },
            who: { type: 'string', description: 'Who must act: human or model.' },
            action: { type: 'string', description: 'The concrete action that clears the blocker, or the one question a human must answer. Name only actions that exist, by the panel\'s own words: in the relay panel a human can clear the blocker, approve or change a verify command (verifyFull included, under 「验证设置（高级）」 on the 「验收」 page), accept partial coverage (the to-do 「接受部分验证」), waive a failing verifyFull for one finish (「验收」 page, 「豁免这一次」, with a reason), raise the time limit of every verify command (「设置」 page, 「验证命令超时」), or reopen a cluster group that did not open (「概览」 page, 「重开这一组」, offered only while none of its features passes or is delegated; it then opens by itself once nothing stands in its way). Clearing a blocker, or picking a text option, approves, accepts or waives nothing; an option given with does accepts or waives with the press. Partial coverage needs no blocker: it comes to the human as a to-do of its own. A human picking or clearing in the panel is not the user speaking in your session: what the permission check stopped needs userWords.' },
            userWords: { type: 'string', description: 'For an action the permission check (auto mode) stopped, or one only the user\'s own words in the session authorize (production data, the main branch, a deploy): the sentence the user should say in this session, such as "我授权改生产库的测试数据". A pick or a clear in the relay panel or its notifications reaches you as the plugin\'s message and authorizes nothing; the human can send their own reply to an open background session from the relay panel or reply directly in an interactive session. Not with options.' },
            recommend: {
              type: 'object',
              additionalProperties: false,
              description: 'Required with options: the one you would pick and why, in a sentence the human reads beside the buttons (the relay panel and its notifications mark it 推荐). Recommend what you would do with the human\'s goals in mind, not the safest-sounding one. A session running without permission prompts (DSH full-access permission preset) gets its recommended option at once when autoPickRecommended is on (an option with does still waits for a human): the checkpoint answers autoPicked.',
              properties: {
                option: { type: 'integer', minimum: 1, maximum: 4, description: 'The option you recommend, counted from 1.' },
                why: { type: 'string', description: 'Why, in one sentence (at most 300 characters).' },
              },
              required: ['option', 'why'],
            },
            options: {
              type: 'array',
              minItems: 2,
              maxItems: 4,
              items: {
                anyOf: [
                  { type: 'string' },
                  {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      label: { type: 'string' },
                      does: {
                        type: 'object',
                        additionalProperties: false,
                        description: 'Exactly one: what a press does beside answering, as the panel button does it.',
                        properties: {
                          acceptCoverage: { type: 'string', description: 'A passing feature id: the press accepts its partial coverage.' },
                          waiveVerifyFull: { type: 'string', description: 'The reason, as the human will read it: the press waives a failing verifyFull for one finish.' },
                        },
                      },
                    },
                    required: ['label', 'does'],
                  },
                ],
              },
              description: 'For a choice only a human makes (a decision blocker must have them, with recommend): 2 to 4 short, self-contained answers, one per button in the relay panel and its notifications. The pick comes back to you as a <relay_blocker_answer> message and is recorded in decisions.md. One question per blocker. A text option only answers. An option that should also accept partial coverage or waive verifyFull is { label, does: { acceptCoverage: "<id>" } } or { label, does: { waiveVerifyFull: "<reason>" } }: the press then does it, and the button says so in the plugin\'s words. An authorization the permission check enforces is not a pick: use userWords for it.',
            },
          },
          required: ['kind'],
          }],
        },
        ready: { type: 'boolean', description: 'true when this session finished wrapping up and may be handed off.' },
        blocked: { type: 'boolean', description: 'true when the work cannot continue without a human.' },
        continuity: continuitySchema,
        note: { type: 'string', description: 'One line appended to PROGRESS.md; required to explain a blocker. From a retired session (alone, or with verify proposals): passed to the chain\'s current session as <relay_note>, up to 4000 characters.' },
        traps: { type: 'array', items: { type: 'string' }, description: 'Traps that cost you real time, each with the exact command or syntax that bit; the plugin appends them to traps.md in the chain\'s truth directory (a worker whose sandbox cannot write there hands them in this way).' },
        decisions: { type: 'array', items: { type: 'string' }, description: 'Judgements the whole chain must keep, each as "what — why — what would make it wrong"; the plugin appends them to decisions.md in the chain\'s truth directory.' },
      },
    },
    output: { schema: ANY_OBJECT, render: renderJson },
    async execute(args, exec) {
      const refused = call(exec.agent, true)
      if (refused !== undefined) return refused
      if (exec.agent === undefined) return { ok: false, code: 'no_agent', message: 'relay_checkpoint needs a calling agent.' }
      for (const kind of ['traps', 'decisions']) {
        if (args?.[kind] !== undefined && (!Array.isArray(args[kind]) || args[kind].some(entry => typeof entry !== 'string' || entry.trim().length === 0))) {
          return { ok: false, code: 'invalid_arguments', message: `${kind} must be an array of non-empty strings.` }
        }
      }
      if (args?.features !== undefined && !Array.isArray(args.features)) {
        return { ok: false, code: 'invalid_arguments', message: 'features must be an array.' }
      }
      if (Array.isArray(args?.features) && args.features.some(update => update !== null && typeof update === 'object' && 'acceptedBy' in update)) {
        return { ok: false, code: 'invalid_arguments', message: 'acceptedBy is human-only; accept partial coverage in the relay panel.' }
      }
      for (const update of args?.features ?? []) {
        if (update === null || typeof update !== 'object' || typeof update.id !== 'string') {
          return { ok: false, code: 'invalid_arguments', message: 'every feature update needs a string id.' }
        }
        if ('verification' in update) {
          return { ok: false, code: 'invalid_arguments', message: 'verification is written by the plugin when it runs the verify command.' }
        }
        if (update.verify !== undefined && (typeof update.verify !== 'string' || update.verify.trim().length === 0)) {
          return { ok: false, code: 'invalid_arguments', message: `${update.id}: verify must be a non-empty command line.` }
        }
        // GitHub #37: one line, as in the pane; a human approving a proposal with a break in it would approve two commands.
        if (/[\r\n]/.test(update.verify?.trim() ?? '')) {
          return { ok: false, code: 'invalid_arguments', message: `${update.id}: verify must be one command line, without line breaks (join steps with &&, or put them in a script).` }
        }
        // With plugin verification the command result is the evidence; the model's text is a note.
        if (update.passes === true && engine.config?.pluginVerify !== true) {
          const issue = evidenceIssue(update.evidence, {
            requireStrong: engine.config?.requireStrongEvidence !== false,
          })
          if (issue !== undefined) {
            return { ok: false, code: 'evidence_too_weak', message: `${update.id}: ${issue}` }
          }
        }
      }
      if (args?.addFeatures !== undefined) {
        if (!Array.isArray(args.addFeatures) || args.addFeatures.length === 0) {
          return { ok: false, code: 'invalid_arguments', message: 'addFeatures must be a non-empty array.' }
        }
        if (typeof args.reason !== 'string' || args.reason.trim().length === 0) {
          return { ok: false, code: 'missing_reason', message: 'addFeatures needs a reason explaining why the initializer missed this work.' }
        }
        for (const entry of args.addFeatures) {
          if (entry === null || typeof entry !== 'object' || typeof entry.id !== 'string' || typeof entry.title !== 'string') {
            return { ok: false, code: 'invalid_arguments', message: 'every new feature needs a string id and title.' }
          }
          if (typeof entry.verify === 'string' && /[\r\n]/.test(entry.verify.trim())) {
            return { ok: false, code: 'invalid_arguments', message: `${entry.id}: verify must be one command line, without line breaks (join steps with &&, or put them in a script).` }
          }
        }
      }
      const blocker = args?.blocker === null || args?.blocker === undefined ? args?.blocker : args.blocker
      if (blocker !== undefined && blocker !== null) {
        if (typeof blocker !== 'object' || typeof blocker.kind !== 'string') {
          return { ok: false, code: 'invalid_arguments', message: 'blocker needs a kind.' }
        }
        if (!['external', 'code', 'decision'].includes(blocker.kind)) {
          return { ok: false, code: 'invalid_arguments', message: 'blocker.kind must be external, code, or decision.' }
        }
        if (blocker.kind === 'external' && (typeof blocker.action !== 'string' || blocker.action.trim().length === 0)) {
          return { ok: false, code: 'invalid_arguments', message: 'an external blocker must name the action that clears it.' }
        }
        const options = blocker.options
        if (blocker.userWords !== undefined && (typeof blocker.userWords !== 'string' || blocker.userWords.trim().length === 0 || blocker.userWords.length > 300)) {
          return { ok: false, code: 'invalid_arguments', message: 'blocker.userWords must be the sentence the user says in the session, at most 300 characters.' }
        }
        if (blocker.userWords !== undefined && options !== undefined) {
          return { ok: false, code: 'invalid_arguments', message: 'blocker.userWords and blocker.options do not go together: a pick in the pane reaches you as the plugin\'s message and does not authorize what only the user\'s own words do. Give userWords alone.' }
        }
        const labelOf = option => (typeof option === 'string' ? option : option?.label)
        if (options !== undefined && (!Array.isArray(options) || options.length < 2 || options.length > 4 || options.some(option => typeof labelOf(option) !== 'string' || labelOf(option).trim().length === 0 || labelOf(option).length > 300))) {
          return { ok: false, code: 'invalid_arguments', message: 'blocker.options must be 2 to 4 non-empty answers of at most 300 characters each (a text, or { label, does }).' }
        }
        // The human mostly takes the session's pick: options come with the one it recommends, and why.
        if (options !== undefined && blockerRecommend(blocker) === null) {
          return { ok: false, code: 'invalid_arguments', message: 'options need recommend: { option: <which one, counted from 1>, why: "<one sentence, at most 300 characters>" }: the option you would pick and why. The human sees it marked 推荐 beside the buttons.' }
        }
        if (options !== undefined && options.some(option => typeof option !== 'string' && optionAction(option.does) === null)) {
          return { ok: false, code: 'invalid_arguments', message: 'an option given as { label, does } needs does with exactly one of acceptCoverage (a feature id) or waiveVerifyFull (the reason, at most 300 characters); a plain answer is a text.' }
        }
        // GitHub #127 10: an option in the human's name about what is done ("我已重启") became a fact with one press; nobody
        // had restarted anything, and the chain went on as if.
        const claimsDone = /^\s*[「『"“']?\s*(我(已|会|将|马上)|已经?(重启|完成|处理|清理|部署|修好|做完|安装|提交|合并|推送)(?!的)|I(\s+have|'ve)\s+(already\s+)?(\w+ed|done|run|set|put|made|built|sent)\b|I('ll|\s+will|\s+am going to)\b)/i
        const claiming = options === undefined ? undefined : options.map(labelOf).find(label => claimsDone.test(label))
        if (claiming !== undefined) {
          return { ok: false, code: 'invalid_arguments', message: `option "${claiming.slice(0, 80)}" speaks for the human of something done or promised: a press would stand as fact with nothing done. Write each option as a way to go ("重启 DSH 后继续派工作会话"). When the human has to do something by hand, that is a blocker of its own: kind external, action saying what to do, no options; its button is 「已做完，解除阻塞」, with a note of what was done.` }
        }
        // GitHub #61: a text option that names a panel action does not do it; the human pressed one and nothing happened.
        const namesAction = /(?<![不别])(接受[^，。；,;]{0,12}覆盖|豁免)|(?<!not |n't |no )(waive|accept\S*( \S+){0,2} coverage)/i
        const naming = options === undefined ? undefined : options.find(option => typeof option === 'string' && namesAction.test(option))
        if (naming !== undefined) {
          return { ok: false, code: 'invalid_arguments', message: `option "${naming.slice(0, 80)}" names a panel action, but a text option only answers: pressing it would accept or waive nothing. Give it as { label, does: { acceptCoverage: "<feature id>" } } or { label, does: { waiveVerifyFull: "<reason>" } } so the press does it. Partial coverage needs no blocker at all: it reaches the human as a to-do of its own.` }
        }
        // A decision only a human can make needs buttons to make it with: a blocker the human can only clear loses
        // the choice, and the session asks again.
        if (blocker.kind === 'decision' && blocker.who !== 'model' && options === undefined && blocker.userWords === undefined) {
          return { ok: false, code: 'invalid_arguments', message: 'a decision blocker needs options: give 2 to 4 answers the human picks from (one question per blocker); the pick comes back to you as a <relay_blocker_answer> message. A decision you settle yourself is no blocker (or set who: "model"); an authorization only the user\'s own words in the session give takes userWords instead.' }
        }
      }
      try {
        if (args?.continuity !== undefined) {
          const {chain} = engine.resolveChain(exec.agent,args.chainId)
          validateContinuity(chain,exec.agent,args.continuity)
        }
        // GitHub #82 E-F14: a wrap-up the checkpoint would refuse runs and writes nothing first.
        if (args?.ready === true) {
          const refused = engine.readyRefusalOf?.(exec.agent, args?.chainId)
          if (refused !== undefined) return refused
        }
        // GitHub #105: a partial or smoke pass without rest runs no verify first.
        const restRefused = engine.restRefusalOf?.(exec.agent, args?.chainId, args?.features, args?.addFeatures)
        if (restRefused !== undefined) return { ok: false, code: 'invalid_arguments', message: restRefused }
        const waitsRefused = engine.waitsRefusalOf?.(exec.agent, args?.chainId, args?.returning, args?.hold)
        if (waitsRefused !== undefined) return { ok: false, code: 'invalid_arguments', message: waitsRefused }
        // #120 1.1/1.3: problems or decisions the checkpoint would refuse run no verify first.
        const problemsRefused = engine.problemsRefusalOf?.(exec.agent, args?.chainId, args?.problems, args?.problemDecisions, args?.addFeatures, args?.features)
        if (problemsRefused !== undefined) return { ok: false, code: 'invalid_arguments', message: problemsRefused }
        let verified
        let held = {}
        const passing = (args?.features ?? []).filter(update => update.passes === true)
        if (engine.config?.pluginVerify === true && passing.length > 0) {
          const overrides = new Map((args?.features ?? [])
            .filter(update => typeof update.verify === 'string')
            .map(update => [update.id, update.verify]))
          const run = await engine.verifyFeatures({
            agent: exec.agent,
            chainId: args?.chainId,
            ids: passing.map(update => update.id),
            overrides,
            updates: passing,
            // M06: the user's stop of this call kills the running command (DSH waits for the body, it cannot kill it).
            signal: exec.signal,
          })
          if (run.ok !== true) return run.code === 'verify_failed' ? { ...run, ...engine.reportWithFailedPass?.(exec.agent, args?.chainId, args?.problems) } : run
          verified = run.verified
          // GitHub #96: a feature held on other sessions' work is not recorded now; the rest of the checkpoint is.
          if (Array.isArray(run.held) && run.held.length > 0) {
            held = { heldPasses: run.held, heldNote: run.heldMessage, heldItems: run.heldItems }
            args = { ...args, features: (args?.features ?? []).filter(update => !run.held.includes(update.id)) }
          }
          // #127: nor one whose verify failed; what passed beside it is. A wrap-up with a failed pass is not over.
          if (Array.isArray(run.failed) && run.failed.length > 0) {
            const notReady = args?.ready === true ? ' ready=true was not taken: settle the failed ones first (fix them, or report without them and write what remains in HANDOFF.md), then send it again.' : ''
            held = { ...held, failedPasses: run.failed, failedNote: `${run.failedMessage}${notReady}`, failedItems: run.failedItems }
            args = { ...args, ready: undefined, features: (args?.features ?? []).filter(update => !run.failed.includes(update.id)) }
          }
        }
        // GitHub #62: a checkpoint that may freeze the list runs the project's approved plan checks first (once per state of the truth files).
        if ((args?.features?.length ?? 0) > 0 || (args?.addFeatures?.length ?? 0) > 0 || args?.ready === true || typeof args?.note === 'string') {
          await engine.runPlanChecksFor?.(exec.agent, args?.chainId)
        }
        // Review of 1.15.0 (H04): a worktree group's work is committed to its branch by the host, which the sandbox does not
        // hold back; before the passes are recorded, so a group never reads as passed with its branch still empty (a
        // branch with no commit of its own is part of HEAD, and would be taken for merged with git).
        const passedIds = (args?.features ?? []).filter(update => update.passes === true).map(update => update.id)
        const groupCommits = passedIds.length === 0 ? [] : (await engine.commitGroupPasses?.(exec.agent, args?.chainId, passedIds)) ?? []
        // Review of 1.15.0 (H16): the diffs the passes are compared with, without holding the host.
        const changedAhead = verified === undefined ? undefined : await engine.changedFilesAhead?.(exec.agent, args?.chainId, [...verified.keys()])
        const result = engine.checkpoint({
          agent: exec.agent,
          chainId: args?.chainId,
          features: args?.features,
          addFeatures: args?.addFeatures,
          reason: args?.reason,
          blocker,
          ready: args?.ready,
          blocked: args?.blocked,
          note: args?.note,
          traps: args?.traps,
          decisions: args?.decisions,
          continuity: args?.continuity,
          verified,
          changedAhead,
          excludeSources: args?.excludeSources,
          commands: args?.commands,
          releaseSources: args?.releaseSources,
          rulings: args?.rulings,
          problems: args?.problems,
          problemDecisions: args?.problemDecisions,
          replan: args?.replan,
          returning: args?.returning,
          hold: args?.hold,
        })
        return {
          ok: true,
          ...result,
          ...held,
          ...(groupCommits.length > 0 ? { groupCommits, groupCommitsNote: 'the host committed your worktree\'s changes to the group branch (you need not commit them); an entry with error was not committed' } : {}),
          ...(verified === undefined
            ? {}
            : { verified: [...verified.entries()].map(([id, run]) => ({ id, command: run.command, exitCode: run.exitCode, durationMs: run.durationMs })) }),
        }
      } catch (error) {
        return refusal(error)
      }
    },
    presentCall: () => ({ card: 'generic', title: 'Record relay progress', kind: 'other' }),
  })

  registry.register({
    name: 'relay_finish',
    description: 'Ask to complete a relay chain. Refused unless every feature passes; the refusal lists what is '
      + 'still pending. A fresh read-only session then reviews the delivery against SPEC.md and PLAN.md, the plugin '
      + 're-runs every verify command (a feature that fails again is reopened; the result comes as <relay_finish_result>), '
      + 'and a human confirms it in the relay panel. The chain is done only after that confirmation; stop and wait once this returns ok.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        chainId: { type: 'string', description: 'Chain id; defaults to the chain this session belongs to.' },
        evidence: { type: 'string', description: 'How the whole objective was verified, in one paragraph.' },
        uncommitted: { type: 'string', description: 'Only after a refusal uncommitted_delivery, or one that says the check after a merge waits for uncommitted changes, when the files it names are to stay uncommitted: why (the user commits themselves, say). The human reads it at the acceptance.' },
      },
      required: ['evidence'],
    },
    output: { schema: ANY_OBJECT, render: renderJson },
    async execute(args, exec) {
      const refused = call(exec.agent, true)
      if (refused !== undefined) return refused
      if (exec.agent === undefined) return { ok: false, code: 'no_agent', message: 'relay_finish needs a calling agent.' }
      if (typeof args?.evidence !== 'string' || args.evidence.trim().length === 0) {
        return { ok: false, code: 'invalid_arguments', message: 'evidence must be a non-empty string.' }
      }
      try {
        return await engine.finishForSession({ agent: exec.agent, chainId: args.chainId, evidence: args.evidence, uncommitted: args.uncommitted, signal: exec.signal })
      } catch (error) {
        return refusal(error)
      }
    },
    presentCall: () => ({ card: 'generic', title: 'Finish relay chain', kind: 'other' }),
  })

  registry.register({
    name: 'relay_review',
    description: 'Independent review only: submit your verdict on a finished chain, on the one feature a feature review '
      + 'was opened for (exactly one verdict then), or on the feature list a mapping review was opened for before the '
      + 'list is frozen (one verdict per feature on its acceptance items against their source; findings quote the source, '
      + 'no file paths needed; gaps go back to the head). Only the review session the '
      + 'plugin opened may call it, once. Give every feature a verdict (match, mismatch, missing), findings with '
      + 'file paths for every mismatch or missing, evidence (the files and places read) for every match of a final or '
      + 'feature review, the design requirements no feature covers, on a final review requirementsCheck (how you went through the requirements), and a summary. '
      + 'Mismatched and missing features go back to the implementers; an all-match review goes to a human.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        verdicts: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string' },
              verdict: { type: 'string', enum: ['match', 'mismatch', 'missing'] },
              readScope: {type:'string',enum:['full','partial','none'],description:'Feature review: actual workspace access.'},
              reran: {type:'boolean',description:'Feature review: whether you personally reran the verification. A read-only reviewer cannot: leave false and do not list it as unchecked.'},
              unchecked: {type:'array',items:{type:'string'},description:'Feature review: acceptance items you could NOT verify by reading the code (empty when every item was checked). Never list "did not rerun tests": the plugin already ran verify.'},
              findings: { type: 'string', description: 'What differs from the design and where; required unless match.' },
              evidence: { type: 'string', description: 'For a match on a final or feature review: for each acceptance item, the file and place (path:line, or path and symbol) you read that meets it. Required with match there.' },
              setup: {
                type: 'object',
                additionalProperties: false,
                description: 'Feature review only, required there with match: what the tests its verify runs stood on.',
                properties: {
                  data: { type: 'string', enum: ['real', 'seeded'], description: 'seeded: something a user or another part of the product should have produced is written straight to the store.' },
                  peer: { type: 'string', enum: ['real', 'mocked'], description: 'mocked: the other half inside this project (the page\'s server, the service it calls) is a mock.' },
                  note: { type: 'string', description: 'What stood in, and what is therefore not proven; required unless both are real.' },
                },
                required: ['data', 'peer'],
              },
            },
            required: ['id', 'verdict'],
          },
        },
        uncovered: { type: 'array', items: { type: 'string' }, description: 'Design requirements no feature covers.' },
        originGaps: {
          type: 'array',
          description: 'Mapping or final review of a chain whose baseline names origin documents: each requirement those documents state that no baseline item carries and no exclusion names, with the heading it is under. It goes to a human, who decides whether the chain takes it in; it changes no verdict.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              path: { type: 'string', description: 'The origin document.' },
              section: { type: 'string', description: 'The heading the requirement is under.' },
              requirement: { type: 'string', description: 'The requirement, quoted or closely paraphrased.' },
            },
            required: ['section', 'requirement'],
          },
        },
        exclusions: {
          type: 'array',
          description: 'Final review of a chain with source items excluded ("Not in this chain" in your brief): one entry per excluded id, ok when its reason holds up, questionable (with why) when it does not; a questionable one goes to a human.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string' },
              verdict: { type: 'string', enum: ['ok', 'questionable'] },
              why: { type: 'string', description: 'Why the exclusion does not hold up (questionable), or what you checked that holds it up (ok); required with either.' },
            },
            required: ['id', 'verdict'],
          },
        },
        summary: { type: 'string', description: 'One paragraph on how the delivery compares with the design.' },
        problems: PROBLEMS_SCHEMA,
        requirementsCheck: { type: 'string', description: 'Final review only, required there: how you went through the design\'s requirements for coverage: which sections or requirements of SPEC.md / PLAN.md you checked, and the features or files each maps to.' },
      },
      required: ['verdicts', 'summary'],
    },
    output: { schema: ANY_OBJECT, render: renderJson },
    async execute(args, exec) {
      const refused = call(exec.agent, true)
      if (refused !== undefined) return refused
      if (exec.agent === undefined) return { ok: false, code: 'no_agent', message: 'relay_review needs a calling agent.' }
      // Empty when nothing is left to judge (every feature carried over, or judged by part reviewers): the engine
      // checks that every feature listed to judge has its verdict.
      if (!Array.isArray(args?.verdicts)) {
        return { ok: false, code: 'invalid_arguments', message: 'verdicts must list every feature listed to judge.' }
      }
      for (const item of args.verdicts) {
        if (item === null || typeof item !== 'object' || typeof item.id !== 'string' || !['match', 'mismatch', 'missing'].includes(item.verdict)) {
          return { ok: false, code: 'invalid_arguments', message: 'every verdict needs a feature id and match, mismatch, or missing.' }
        }
        if (item.findings !== undefined && typeof item.findings !== 'string') {
          return { ok: false, code: 'invalid_arguments', message: 'findings must be a string.' }
        }
        if (item.evidence !== undefined && typeof item.evidence !== 'string') {
          return { ok: false, code: 'invalid_arguments', message: 'evidence must be a string.' }
        }
      }
      if (args.uncovered !== undefined && (!Array.isArray(args.uncovered) || args.uncovered.some(item => typeof item !== 'string'))) {
        return { ok: false, code: 'invalid_arguments', message: 'uncovered must be an array of strings.' }
      }
      if (typeof args.summary !== 'string' || args.summary.trim().length === 0) {
        return { ok: false, code: 'invalid_arguments', message: 'summary must be a non-empty string.' }
      }
      if (args.originGaps !== undefined && (!Array.isArray(args.originGaps) || args.originGaps.some(item => item === null || typeof item !== 'object' || typeof item.section !== 'string' || typeof item.requirement !== 'string' || (item.path !== undefined && typeof item.path !== 'string')))) {
        return { ok: false, code: 'invalid_arguments', message: 'every originGaps entry needs a section and a requirement (path is a string).' }
      }
      try {
        if (args.exclusions !== undefined && (!Array.isArray(args.exclusions) || args.exclusions.some(item => item === null || typeof item !== 'object' || typeof item.id !== 'string' || !['ok', 'questionable'].includes(item.verdict) || (item.why !== undefined && typeof item.why !== 'string')))) {
          return { ok: false, code: 'invalid_arguments', message: 'every exclusions entry needs an id and ok or questionable (why is a string).' }
        }
        if (args.requirementsCheck !== undefined && typeof args.requirementsCheck !== 'string') {
          return { ok: false, code: 'invalid_arguments', message: 'requirementsCheck must be a string.' }
        }
        // F04: a feature review's verdict path returns a Promise (async scoped fingerprints); a final or mapping review
        // stays a plain object, so both are awaited here and a rejection is refused the same way as a thrown error.
        const outcome = engine.submitReview({ agent: exec.agent, verdicts: args.verdicts, uncovered: args.uncovered, exclusions: args.exclusions, summary: args.summary, requirementsCheck: args.requirementsCheck, originGaps: args.originGaps, problems: args.problems })
        return { ok: true, ...(typeof outcome?.then === 'function' ? await outcome : outcome) }
      } catch (error) {
        return refusal(error)
      }
    },
    presentCall: () => ({ card: 'generic', title: 'Submit the independent review', kind: 'other' }),
  })

  registry.register({
    name: 'relay_spawn',
    description: 'Delegate part of this chain to a fresh child session. The child gets one message naming the truth '
      + 'source and the features it owns, works them one at a time, and reports back through relay_checkpoint. '
      + 'Only the chain\'s current session may delegate, and a feature is delegated to one worker at a time. '
      + 'With every background session place taken, a dependency not passing yet, or a worker of the same group still at '
      + 'work, the delegation waits in line (queued: true, its position) and opens by itself after that; you are told '
      + 'then. Its features stay reserved meanwhile. Give one worker '
      + 'about as many features as it finishes in one session: the answer warns when a delegation is larger than this '
      + 'chain\'s workers managed before their context ran out.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        features: {
          type: 'array',
          items: { type: 'string' },
          description: 'Feature ids this child owns. They must exist, not pass yet, and not already be delegated.',
        },
        note: { type: 'string', description: 'Context the child needs but the truth source does not carry.' },
        agentPreset: { type: 'string', description: 'Optional DSH agent preset for the child session; defaults to the parent session\'s preset.' },
        workerMcp: { type: 'string', enum: ['relay', 'all'], description: 'relay: the workers load only the relay tools and none of the user\'s MCP servers (smaller context, faster start); all: they load them. Choose relay unless a feature needs one of those servers (a browser, a design tool, a database client). Left out: the workerMcp setting decides.' },
      },
      required: ['features'],
    },
    output: { schema: ANY_OBJECT, render: renderJson },
    async execute(args, exec) {
      const refused = call(exec.agent, true)
      if (refused !== undefined) return refused
      if (exec.agent === undefined) return { ok: false, code: 'no_agent', message: 'relay_spawn needs a calling agent.' }
      if (!Array.isArray(args?.features) || args.features.length === 0) {
        return { ok: false, code: 'invalid_arguments', message: 'features must name at least one feature.' }
      }
      for (const id of args.features) {
        if (typeof id !== 'string' || id.length === 0) {
          return { ok: false, code: 'invalid_arguments', message: 'every feature id must be a non-empty string.' }
        }
      }
      if (args.note !== undefined && typeof args.note !== 'string') {
        return { ok: false, code: 'invalid_arguments', message: 'note must be a string.' }
      }
      if (args.agentPreset !== undefined && typeof args.agentPreset !== 'string') {
        return { ok: false, code: 'invalid_arguments', message: 'agentPreset must be a string.' }
      }
      try {
        return { ok: true, ...await engine.spawn({
          agent: exec.agent,
          features: args.features,
          note: args.note,
          agentPreset: args.agentPreset,
          workerMcp: args.workerMcp,
        }) }
      } catch (error) {
        return refusal(error)
      }
    },
    presentCall: args => ({
      card: 'generic',
      title: 'Delegate features to a child session',
      kind: 'other',
      rawInput: Array.isArray(args?.features) ? args.features.join(', ') : undefined,
    }),
  })

  registry.register({
    name: 'relay_propose',
    description: 'Cluster mode only: propose how to split the planned features across parallel sessions. Call it once the '
      + 'plan is approved and features.json lists each feature\'s files and dependsOn. The plugin launches the plan by '
      + 'itself when nothing stands in its way (with a source baseline: once the mapping review passes); otherwise a human '
      + 'launches it in the relay panel. You open nothing yourself: stop and wait afterwards.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        groups: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              title: { type: 'string', description: 'Short name of the group.' },
              features: { type: 'array', items: { type: 'string' }, description: 'Feature ids the group owns.' },
              isolation: { type: 'string', enum: ['shared', 'worktree'], description: 'shared: same directory; worktree: own copy of the repository.' },
              reason: { type: 'string', description: 'One sentence on why these features and this isolation.' },
            },
            required: ['title', 'features', 'isolation', 'reason'],
          },
          description: 'The proposed groups; features that are left out stay with this session.',
        },
        note: { type: 'string', description: 'Anything the human should know before confirming.' },
        workerMcp: { type: 'string', enum: ['relay', 'all'], description: 'relay: the workers load only the relay tools and none of the user\'s MCP servers (smaller context, faster start); all: they load them. Choose relay unless a feature needs one of those servers (a browser, a design tool, a database client). Left out: the workerMcp setting decides.' },
        mergeOrder: { type: 'array', items: { type: 'string' }, description: 'Optional: titles of worktree groups in the order the plugin merges them into the workspace by itself. A group listed later waits for the ones before it. Give it when groups change the same files: you settle the conflict in the workspace when a later one meets it.' },
      },
      required: ['groups'],
    },
    output: { schema: ANY_OBJECT, render: renderJson },
    execute(args, exec) {
      const refused = call(exec.agent, true)
      if (refused !== undefined) return refused
      if (exec.agent === undefined) return { ok: false, code: 'no_agent', message: 'relay_propose needs a calling agent.' }
      if (!Array.isArray(args?.groups) || args.groups.length === 0) {
        return { ok: false, code: 'invalid_arguments', message: 'groups must be a non-empty array.' }
      }
      for (const group of args.groups) {
        if (group === null || typeof group !== 'object' || typeof group.title !== 'string' || typeof group.isolation !== 'string'
          || typeof group.reason !== 'string' || !Array.isArray(group.features) || group.features.some(id => typeof id !== 'string')) {
          return { ok: false, code: 'invalid_arguments', message: 'every group needs a title, features (an array of ids), isolation, and reason (strings).' }
        }
      }
      if (args.note !== undefined && typeof args.note !== 'string') {
        return { ok: false, code: 'invalid_arguments', message: 'note must be a string.' }
      }
      try {
        return {
          ok: true,
          ...engine.proposeCluster({ agent: exec.agent, groups: args.groups, note: args.note, workerMcp: args.workerMcp, mergeOrder: args.mergeOrder }),
          message: 'Proposal recorded. The plugin launches it by itself when nothing stands in its way (waitingFor says what it waits for), else a human launches it in the relay panel; do not spawn sessions yourself.',
        }
      } catch (error) {
        return refusal(error)
      }
    },
    presentCall: () => ({ card: 'generic', title: 'Propose the cluster launch', kind: 'other' }),
  })

  registry.register({
    name: 'relay_audit',
    description: 'Read the append-only audit log of a relay chain: who started it, which features passed or were '
      + 'reassigned, delegations, blockers, wrap-up decisions, and handoffs, newest last. Detail strings are clipped '
      + 'to keep the result small; pass full=true for the raw records.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        chainId: { type: 'string', description: 'Chain id; defaults to the chain this session belongs to.' },
        limit: { type: 'integer', description: 'Newest records to return, from 1 to 200; defaults to 20.' },
        full: { type: 'boolean', description: 'Return raw detail strings instead of clipping them at 300 characters.' },
      },
    },
    output: { schema: ANY_OBJECT, render: renderJson },
    isConcurrencySafe: () => true,
    execute(args, exec) {
      const refused = call(exec.agent)
      if (refused !== undefined) return refused
      const limit = Number.isInteger(args?.limit) && args.limit > 0 ? Math.min(args.limit, 200) : 20
      const full = args?.full === true
      try {
        const resolved = engine.resolveChain(exec.agent, args?.chainId)
        const records = engine.audit(resolved.chain.chainId, limit)
        if (full) return withinResultLimit({ ok: true, chainId: resolved.chain.chainId, count: records.length, records })
        const clipped = records.map((record) => {
          const { detail, truncated } = clipDetail(record.detail)
          return truncated ? { ...record, detail, truncated: true } : record
        })
        const truncated = clipped.some(record => record.truncated === true)
        return withinResultLimit({
          ok: true,
          chainId: resolved.chain.chainId,
          count: clipped.length,
          records: clipped,
          ...(truncated
            ? { detailTruncated: true, note: 'Detail strings are clipped to 300 characters; pass full=true for the raw records.' }
            : {}),
        })
      } catch (error) {
        return refusal(error)
      }
    },
    presentCall: () => ({ card: 'generic', title: 'Read relay audit log', kind: 'read' }),
  })

  registry.register({
    name: 'relay_recall',
    description: 'Search this chain\'s memory for lines that contain every word of the query: HANDOFF, the automatic '
      + 'handoff history, PROGRESS, decisions, traps, features, and the audit log. Use it before reading whole files — '
      + 'the ledgers grow across handoffs and full reads waste context.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'Words to look for; a line must contain all of them (case-insensitive).' },
        chainId: { type: 'string', description: 'Chain id; defaults to the chain this session belongs to.' },
        limit: { type: 'integer', description: 'Maximum matches to return, from 1 to 100; defaults to 30.' },
      },
      required: ['query'],
    },
    output: { schema: ANY_OBJECT, render: renderJson },
    isConcurrencySafe: () => true,
    execute(args, exec) {
      const refused = call(exec.agent)
      if (refused !== undefined) return refused
      if (typeof args?.query !== 'string' || args.query.trim().length === 0) {
        return { ok: false, code: 'invalid_arguments', message: 'query must be a non-empty string.' }
      }
      try {
        return { ok: true, ...engine.recall({ agent: exec.agent, chainId: args.chainId, query: args.query, limit: args.limit }) }
      } catch (error) {
        return refusal(error)
      }
    },
    presentCall: args => ({ card: 'generic', title: 'Search relay memory', kind: 'read', rawInput: args?.query }),
  })

  // OPT3: a review session has no shell, so the plugin runs git diff for it.
  registry.register({
    name: 'relay_diff',
    description: 'Show what this chain changed since it started (read-only). Without path: the changed files with '
      + 'line counts, the commits, and untracked files. With path (a file or folder from that list): its full diff. '
      + 'Long answers are cut off; narrow them with path.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'A file or folder, relative to the workspace; omit for the summary.' },
        chainId: { type: 'string', description: 'Chain id; defaults to the chain this session belongs to.' },
      },
    },
    output: { schema: ANY_OBJECT, render: renderJson },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const refused = call(exec.agent)
      if (refused !== undefined) return refused
      try {
        return { ok: true, ...await engine.diff({ agent: exec.agent, chainId: args?.chainId, path: args?.path }) }
      } catch (error) {
        return refusal(error)
      }
    },
    presentCall: args => ({ card: 'generic', title: 'Show relay diff', kind: 'read', rawInput: args?.path }),
  })

  registry.register({
    name: 'relay_lock',
    description: 'Take a named lock before heavy work (a full test run, a build, a browser e2e). The default lock, heavy, '
      + 'is held by as many sessions at once as this computer has room for; when the work needs something only one '
      + 'may use (a fixed port, a shared database, one browser profile), name a lock after that thing instead: it has one holder. '
      + 'action=acquire takes or renews it, or queues you and you get a <relay_lock_granted> '
      + 'message when it is yours (do not poll); release gives it up; status lists the locks. A lock is held for a '
      + 'lease (default 30 minutes); a session that retires gives its locks up. minFreeMemoryGb refuses while free '
      + 'memory is lower.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        chainId: { type: 'string', description: 'Chain id; defaults to the chain this session belongs to.' },
        action: { type: 'string', enum: ['acquire', 'release', 'status'] },
        name: { type: 'string', description: 'Lock name; defaults to heavy, shared by the room on this computer. Any other name has one holder.' },
        scope: { type: 'string', enum: ['machine', 'chain'], description: 'machine (default): every chain on this computer; chain: this chain only.' },
        leaseMinutes: { type: 'number', description: 'How long the lock is held without renewing, 1-240; defaults to 30.' },
        minFreeMemoryGb: { type: 'number', description: 'With acquire: refuse while less memory than this is free.' },
      },
      required: ['action'],
    },
    output: { schema: ANY_OBJECT, render: renderJson },
    async execute(args, exec) {
      const refused = call(exec.agent)
      if (refused !== undefined) return refused
      if (exec.agent === undefined) return { ok: false, code: 'no_agent', message: 'relay_lock needs a calling agent.' }
      try {
        return { ok: true, ...await engine.lock({ agent: exec.agent, chainId: args?.chainId, action: args?.action, name: args?.name, scope: args?.scope, leaseMinutes: args?.leaseMinutes, minFreeMemoryGb: args?.minFreeMemoryGb }) }
      } catch (error) {
        return refusal(error)
      }
    },
    presentCall: args => ({ card: 'generic', title: `Relay lock ${String(args?.action ?? '')}`, kind: 'other' }),
  })

  registry.register({
    name: 'relay_control',
    description: 'Pause or resume automatic handoff for a relay chain, hand it off immediately, or take a delegated '
      + 'worker\'s unfinished features back, or wake an idle worker at once (with note: answer its blocker). Only the chain\'s head may call it (a worker or a reviewer may not), and a session resumes only a pause a session made, not one a human made; deleting a chain is a human '
      + 'action in the relay panel. A pause stops automatic handoff and new rounds; it does not stop a turn already running, '
      + 'which finishes first. A handoff is refused while the chain\'s current session is running a turn, so the '
      + 'current session never hands itself off with it: it finishes its wrap-up with relay_checkpoint ready=true.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        chainId: { type: 'string', description: 'Chain id; defaults to the chain this session belongs to.' },
        action: {
          type: 'string',
          enum: ['pause', 'resume', 'handoff', 'reclaim', 'continue', 'unqueue', 'queue-first', 'approve', 'deny'],
          description: 'pause stops automatic handoff; resume restarts it; handoff runs one now; reclaim returns a worker\'s unfinished features; continue wakes an idle worker now instead of after stallMinutes; unqueue takes delegations that still wait in line back (features: any of theirs), to split or delegate them another way; queue-first moves them to the front of the line; approve / deny answers a worker\'s tool call waiting for approval (approvalId; only with the headApprovesWorkers setting on).',
        },
        sessionId: { type: 'string', description: 'Worker session for action=reclaim or action=continue.' },
        features: { type: 'array', items: { type: 'string' }, description: 'With action=unqueue or queue-first: feature ids of the waiting delegations (relay_status delegationQueue).' },
        approvalId: { type: 'string', description: 'With action=approve or deny: the id a <relay_worker_approval> message names.' },
        note: { type: 'string', description: 'With action=continue: a word for the worker, or your answer to a blocker it raised with who: model (which clears it). An idle worker gets it at once with the prompt to go on; one in its turn gets it when the turn ends (queued: true; relay_status notesWaiting lists it until then). With action=deny: why, for the worker.' },
        reason: { type: 'string', description: 'With action=pause, required: what the chain waits for and what lets it go on ("等需求方部署 8fcad753e 到生产，部署后继续"). It is shown to the human as a to-do with a resume button and shown in the relay panel and notifications. Waiting on a human\'s choice or authorization is better a relay_checkpoint blocker (options or userWords).' },
      },
      required: ['action'],
    },
    output: { schema: ANY_OBJECT, render: renderJson },
    async execute(args, exec) {
      const refused = call(exec.agent, true)
      if (refused !== undefined) return refused
      if (exec.agent === undefined) return { ok: false, code: 'no_agent', message: 'relay_control needs a calling agent.' }
      const action = args?.action
      try {
        if (action === 'pause') return { ok: true, ...engine.setPaused({ agent: exec.agent, chainId: args.chainId, paused: true, reason: args.reason }) }
        if (action === 'resume') return { ok: true, ...engine.setPaused({ agent: exec.agent, chainId: args.chainId, paused: false }) }
        if (action === 'handoff') return { ok: true, ...await engine.handoffNow({ agent: exec.agent, chainId: args.chainId }) }
        if (action === 'continue') return { ok: true, ...engine.continueWorker({ agent: exec.agent, chainId: args.chainId, sessionId: args.sessionId, note: args.note }) }
        if (action === 'unqueue' || action === 'queue-first') return { ok: true, ...engine.changeQueue({ agent: exec.agent, chainId: args.chainId, features: args.features, first: action === 'queue-first' }) }
        if (action === 'approve' || action === 'deny') return { ok: true, ...engine.decideWorkerApproval({ agent: exec.agent, chainId: args.chainId, approvalId: args.approvalId, allow: action === 'approve', note: args.note }) }
        if (action === 'reclaim') {
          return { ok: true, ...engine.reclaimDelegation({ agent: exec.agent, chainId: args.chainId, sessionId: args.sessionId }) }
        }
        return { ok: false, code: 'invalid_arguments', message: 'action must be pause, resume, handoff, reclaim, continue, unqueue, queue-first, approve, or deny.' }
      } catch (error) {
        return refusal(error)
      }
    },
    presentCall: args => ({ card: 'generic', title: `Relay ${String(args?.action ?? 'control')}`, kind: 'other' }),
  })
  // M49: included, not registered: the registry decides per session which of these it sees.
  ctx.tools.include(registry)
  return registry
}
