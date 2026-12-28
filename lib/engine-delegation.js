/**
 * GitHub #126: how a group's features reach its workers. A group is cut into batches: the first worker gets the first,
 * the others wait in the chain's delegation queue and open by themselves, one worker at a time. This module holds the
 * size of a batch, what an entry of the queue waits for, its place in the line, and what goes back into it.
 * RelayEngine methods; engine.js installs them on RelayEngine.prototype, so `this` is the engine.
 * Import lib/engine.js, never this module on its own: the two import each other, and engine.js must load first.
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { RELAY_CODES, RelayError } from './chain-store.js'
import { neverMet } from './dependencies.js'
import { mergedNeeds, renderNextBatchPrompt, renderQueueWithdrawnNotice } from './prompts.js'
import { inboxHolds } from './engine.js'

/** What one worker is given before this chain has shown better: three or four ordinary features. */
export const BATCH_SIZE = 4
/** However badly its workers did: a batch of one pays the reading of the code again for every feature. */
const BATCH_MIN = 2
/** However well: of the workers given seven and more, every one ran out of context (GitHub #126). */
const BATCH_MAX = 6
/** A feature goes back in line unchanged this often; returned once more, the head splits it. */
const UNCHANGED_RETURNS = { notStarted: 2, onlyVerify: 1 }
/** Characters of the conventions of earlier batches a delegation carries. */
const CONVENTIONS_MAX = 4000

/**
 * How much of a batch one feature takes: 1 for an ordinary one, more for one with many acceptance items or files.
 * Two workers given four features of five to eight files each ran out with nothing passed.
 * @param {{ acceptance?: Array<string>, files?: Array<string>, keepWhole?: string }} feature - the feature.
 * @returns {number} its weight, at least 1.
 */
export function featureWeight(feature) {
  if (typeof feature?.keepWhole === 'string' && feature.keepWhole.trim().length > 0) return BATCH_SIZE
  return Math.max(1, Math.ceil((feature?.acceptance?.length ?? 0) / 3), Math.ceil((feature?.files?.length ?? 0) / 4))
}

const weightOf = features => features.reduce((sum, feature) => sum + featureWeight(feature), 0)

/**
 * Cut features into batches of about `limit`, evenly, what a feature depends on before it or in the same batch.
 * @param {Array<object>} features - the features, in the order they were given.
 * @param {number} limit - the weight of one batch; a heavier feature is a batch of its own.
 * @returns {Array<Array<object>>} the batches, in order.
 */
export function cutBatches(features, limit) {
  const ordered = []
  const open = new Set(features.map(feature => feature.id))
  for (let rest = features.slice(); rest.length > 0;) {
    // A cycle is refused before it gets here; taking the first keeps this finite all the same.
    const next = rest.find(feature => (feature.dependsOn ?? []).every(id => id === feature.id || !open.has(id))) ?? rest[0]
    ordered.push(next)
    open.delete(next.id)
    rest = rest.filter(feature => feature !== next)
  }
  const size = weightOf(ordered) / Math.max(1, Math.ceil(weightOf(ordered) / limit))
  const batches = []
  let weight = 0
  for (const feature of ordered) {
    const own = featureWeight(feature)
    if (batches.length === 0 || weight + own > Math.min(limit, Math.ceil(size))) {
      batches.push([])
      weight = 0
    }
    batches.at(-1).push(feature)
    weight += own
  }
  return batches
}

const unassigned = feature => typeof feature.assignedSessionId !== 'string' || feature.assignedSessionId.length === 0
const live = session => session.retiredAt === null || session.retiredAt === undefined

export const delegationMethods = {
  /**
   * GitHub #97, #126: how much one worker of this chain finishes before its context runs out, in ordinary features. A
   * worker that ran out shows it by what it passed; one that finished all it was given shows it can do at least that,
   * and no less than the usual size when it was given less.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @returns {{ limit: number, basis: string }} the size, and what it rests on, as the head reads it.
   */
  delegationSize(chain, store) {
    const passed = new Map()
    for (const feature of store.readFeatures(chain.chainId)?.features ?? []) {
      if (feature.passes === true && !unassigned(feature)) passed.set(feature.assignedSessionId, (passed.get(feature.assignedSessionId) ?? 0) + featureWeight(feature))
    }
    const did = new Map()
    let returned = 0
    let done = 0
    for (const record of store.readAudit(chain.chainId, 5000)) {
      const id = record.detail?.sessionId
      if (record.kind === 'worker.returned' && typeof record.detail?.passed === 'number') {
        if (!did.has(id)) returned += 1
        did.set(id, Math.max(record.detail.passed, passed.get(id) ?? 0))
      } else if (record.kind === 'worker.retired' && record.detail?.reason === 'done' && !did.has(id) && passed.has(id)) {
        done += 1
        did.set(id, Math.max(BATCH_SIZE, passed.get(id)))
      }
    }
    if (did.size === 0) return { limit: BATCH_SIZE, basis: `A worker finishes about ${BATCH_SIZE} ordinary features before its context runs out (no worker of this chain has ended yet)` }
    const mean = Math.round([...did.values()].reduce((sum, value) => sum + value, 0) / did.size)
    const limit = Math.min(BATCH_MAX, Math.max(BATCH_MIN, mean))
    return { limit, basis: `The workers of this chain finish about ${limit} ordinary features before their context runs out (${returned} ran out, ${done} finished what they had)` }
  },

  /**
   * What one relay_spawn says of its size: nothing, or that a worker is likely to run out on it.
   * @param {{ limit: number, basis: string }} size - from delegationSize.
   * @param {Array<object>} selected - the features.
   * @returns {string|undefined} the warning.
   */
  oversizeWarning(size, selected) {
    const weight = weightOf(selected)
    if (selected.length < 2 || weight <= size.limit) return undefined
    return `${size.basis}; this delegation counts for ${weight} (a feature with more than 3 acceptance items or 4 files counts for more than one). Delegate in several calls of at most ${size.limit} each: the later ones wait in line and open by themselves. relay_control action=unqueue takes a delegation that still waits back, to cut it again.`
  },

  /**
   * The launched groups that hold any of `ids`, one session at a time each. A merged worktree group is over: what is
   * reopened of it is worked in the workspace.
   * @param {object} chain - chain record.
   * @param {Iterable<string>} ids - feature ids.
   * @returns {Array<{ result: object, group: object }>} the groups with their launch results.
   */
  launchedGroupsOf(chain, ids) {
    const wanted = new Set(ids)
    return (chain.launchPlan?.results ?? []).filter(result => result.launched === true && result.merge?.status !== 'merged')
      .map(result => ({ result, group: chain.launchPlan.groups?.find(group => group.id === result.id) }))
      .filter(({ group }) => (group?.features ?? []).some(id => wanted.has(id)))
  },

  /**
   * The worker a group's next one waits for: a session of the chain that still has an open feature of the group, or
   * that ended its features and is still in its turn (its last commit, what it leaves for the next batch).
   * @returns {object|undefined} its session entry.
   */
  groupWorker(chain, document, { result, group }) {
    const own = new Set(group.features ?? [])
    const open = new Set(document.features.filter(feature => own.has(feature.id) && !feature.passes && !unassigned(feature)).map(feature => feature.assignedSessionId))
    return chain.sessions.find((session) => {
      if (!live(session) || !this.isWorker(session)) return false
      if (open.has(session.sessionId)) return true
      if (session.sessionId !== result.sessionId) return false
      const agent = this.ctx.get('agents')?.get(session.sessionId)
      return agent !== undefined && (agent.status !== 'idle' || inboxHolds(agent))
    })
  },

  /**
   * What a delegation waits for besides a session place, the first thing that holds it.
   * - dependencies: a feature one of its own depends on does not pass yet;
   * - merge: such a feature passes on the branch of a group that is not merged, so its code is not in the workspace;
   * - worker: its group's worker is still at work (one at a time in a group);
   * - rework: a batch, and something of its group is back with the head (returned half done, sent back by a review): it
   *   goes first, or the batch would be built on half-finished work;
   * - earlier: an entry before it in the line works on the same group.
   * @param {object} chain - chain record.
   * @param {{ features: Array<object> }} document - features.json.
   * @param {{ features: Array<string>, batch?: boolean, after?: Array<string> }} entry - the entry, or one about to join.
   * @param {{ ahead?: Array<object>, except?: string }} [options] - the entries before it (by default those before it in
   *   the queue); the session that is not waited for, when the entry would go to it.
   * @returns {{ kind: string, ids?: Array<string>, group?: string, sessionId?: string }|null} null when only a place is missing.
   */
  delegationWait(chain, document, entry, { ahead, except } = {}) {
    const queue = chain.delegationQueue ?? []
    const byId = new Map(document.features.map(feature => [feature.id, feature]))
    const own = new Set(entry.features)
    const never = neverMet(document.features)
    const needs = item => [...new Set(item.features.flatMap(id => (byId.get(id)?.dependsOn ?? [])
      .filter(need => !item.features.includes(need) && byId.get(need)?.passes !== true && !never(id, need))))]
    const missing = needs(entry)
    if (missing.length > 0) return { kind: 'dependencies', ids: missing }
    // F-05: an unmerged worktree group always holds a delegation back: a feature's code is on its branch, not in the
    // workspace. autoMergeOnFinish=false only stops the plugin from merging on its own (mergeForDependents); the
    // delegation then waits for a human to merge the group in the panel.
    const unmerged = [...new Set(entry.features.flatMap(id => (byId.has(id) ? this.unmergedGroupsOf(chain, byId.get(id)) : [])).map(result => result.id))]
    if (unmerged.length > 0) return { kind: 'merge', ids: unmerged }
    const groups = this.launchedGroupsOf(chain, entry.features)
    for (const item of groups) {
      const worker = this.groupWorker(chain, document, item)
      if (worker !== undefined && worker.sessionId !== except) return { kind: 'worker', group: item.result.id, sessionId: worker.sessionId }
    }
    // Two parts of what one worker of no group gave back: in the same files, so one after the other.
    const behind = (entry.behind ?? []).filter(id => byId.get(id)?.passes === false && (!unassigned(byId.get(id)) || queue.some(item => item !== entry && item.features.includes(id))))
    if (behind.length > 0) return { kind: 'earlier', ids: behind, ...(groups.length > 0 ? { group: groups[0].result.id } : {}) }
    if (entry.batch === true) {
      const loose = this.looseFeatures(chain, document, [...groups.flatMap(item => item.group.features), ...(entry.after ?? [])], own)
      if (loose.length > 0) return { kind: 'rework', ids: loose, ...(groups.length > 0 ? { group: groups[0].result.id } : {}) }
    }
    const inGroup = new Set(groups.flatMap(item => item.group.features))
    const index = queue.indexOf(entry)
    const before = (ahead ?? (index < 0 ? queue : queue.slice(0, index))).find(item => item.features.some(id => inGroup.has(id)) && needs(item).length === 0)
    if (before !== undefined) return { kind: 'earlier', ids: before.features, group: groups[0].result.id }
    return null
  },

  /**
   * The open features among `ids` that are the head's to deal with now: nobody works on them, they are in no line, and
   * they wait neither for a human, nor for the plugin to run their verify again, nor for one of `own` or of the line (the line would wait for itself),
   * and the head has not put them off.
   * @returns {Array<string>} their ids.
   */
  looseFeatures(chain, document, ids, own = new Set()) {
    const byId = new Map(document.features.map(feature => [feature.id, feature]))
    const queued = new Set((chain.delegationQueue ?? []).flatMap(entry => entry.features))
    const human = this.heldForHuman(chain, document)
    const waitsForOwn = (id) => {
      const seen = new Set([id])
      for (const next of seen) for (const need of byId.get(next)?.dependsOn ?? []) {
        if (own.has(need) || queued.has(need)) return true
        seen.add(need)
      }
      return false
    }
    return [...new Set(ids)].filter((id) => {
      const feature = byId.get(id)
      return feature !== undefined && !feature.passes && unassigned(feature) && !own.has(id) && !queued.has(id)
        && !human.has(id) && chain.attempts?.[id]?.hold !== 'ask' && chain.heldPasses?.[id] === undefined && chain.holds?.[id] === undefined && !waitsForOwn(id)
    })
  },

  /**
   * Where a delegation the head makes joins the line: before the batches of its group (what was sent back or split goes
   * first), otherwise last.
   * @returns {number} its index.
   */
  delegationPlace(chain, features) {
    const queue = chain.delegationQueue ?? []
    const inGroup = new Set(this.launchedGroupsOf(chain, features).flatMap(item => item.group.features))
    const at = queue.findIndex(entry => entry.batch === true && entry.features.some(id => inGroup.has(id)))
    return at < 0 ? queue.length : at
  },

  /**
   * Put the batches of a group that has just opened in line behind its first worker.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {{ id: string, title: string, reason: string }} group - the group.
   * @param {Array<Array<object>>} batches - what is left of it, in order.
   * @param {'relay'|'all'} [workerMcp] - F-04: the value the group's workers open with.
   * @returns {void}
   */
  queueBatches(chain, store, group, batches, workerMcp) {
    const at = new Date().toISOString()
    const entries = batches.map(batch => ({ id: randomUUID().slice(0, 8), features: batch.map(feature => feature.id), note: `Cluster group ${group.id}: ${group.title}. ${group.reason}`, by: 'host', at, batch: true, ...(workerMcp === 'relay' || workerMcp === 'all' ? { workerMcp } : {}) }))
    store.update(chain.chainId, (record) => { record.delegationQueue = [...(record.delegationQueue ?? []), ...entries] })
    this.record(store, chain.chainId, { kind: 'cluster.batches-queued', actor: 'host', detail: { id: group.id, batches: entries.map(entry => entry.features) } })
    this.statusCache = null
    this.scheduleDelegationRetry(chain.chainId)
  },

  /**
   * A batch cut when its group opened is cut again when it opens, if this chain's workers have since shown they finish
   * less: the rest stays in line behind it.
   * @returns {object} the entry to open, as it stands in the queue now.
   */
  fitBatch(chain, store, entry, selected) {
    const [first, ...rest] = entry.batch === true ? cutBatches(selected, this.delegationSize(chain, store).limit) : [selected]
    if (rest.length === 0) return entry
    const parts = [first, ...rest].map((batch, index) => ({ ...entry, ...(index === 0 ? {} : { id: randomUUID().slice(0, 8) }), features: batch.map(feature => feature.id) }))
    store.update(chain.chainId, (record) => { record.delegationQueue = (record.delegationQueue ?? []).flatMap(item => (item.id === entry.id ? parts : [item])) })
    return parts[0]
  },

  /**
   * GitHub #126 2: what a worker that ran out of context leaves goes three ways. What it had not started goes back in
   * line as it was, what only needs its verification too, with a word on that; what it was in the middle of is the
   * head's to split, and the line waits for that. The worker says which is which in its wrap-up; without a word, a
   * feature with a verify run, a note or a failed attempt counts as started, and so does the first open one.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object} entry - the worker's session entry.
   * @param {Array<object>} owned - its open features.
   * @returns {{ split: Array<object>, notStarted: Array<object>, onlyVerify: Array<object> }} the three ways.
   */
  sortReturned(chain, store, entry, owned) {
    const earlier = store.readAudit(chain.chainId, 5000).filter(record => record.kind === 'worker.returned')
    const times = (kind, id) => earlier.filter(record => record.detail?.[kind]?.includes(id)).length
    const said = entry.returning
    const started = (feature, index) => (said != null
      ? !said.notStarted.includes(feature.id)
      : index === 0 || feature.verification != null || (feature.notes ?? '').includes(`[worker ${String(entry.sessionId).replace(/^relay-/, '').slice(0, 8)} `) || chain.attempts?.[feature.id] !== undefined)
    const out = { split: [], notStarted: [], onlyVerify: [] }
    owned.forEach((feature, index) => {
      const kind = said?.onlyVerify.includes(feature.id) ? 'onlyVerify' : started(feature, index) ? 'split' : 'notStarted'
      out[kind === 'split' || times(kind, feature.id) >= UNCHANGED_RETURNS[kind] || this.replanRefusal(chain, feature.id) !== undefined ? 'split' : kind].push(feature)
    })
    return out
  },

  /**
   * Why a `returning` of relay_checkpoint is refused: only a worker in its wrap-up has one, about its own open features.
   * @returns {string|undefined} the refusal, or undefined.
   */
  returningProblem(chain, store, self, returning) {
    if (returning === undefined) return undefined
    if (!this.isWorker(self) || this.statsFor(self.sessionId).wrapupSentAt === 0) return 'returning is a delegated worker\'s answer to <relay_worker_wrapup>; there is none now'
    const { notStarted = [], onlyVerify = [] } = returning ?? {}
    if (![notStarted, onlyVerify].every(ids => Array.isArray(ids) && ids.every(id => typeof id === 'string'))) return 'returning is { notStarted: [feature ids], onlyVerify: [feature ids] }'
    const own = new Set((store.readFeatures(chain.chainId)?.features ?? []).filter(feature => feature.assignedSessionId === self.sessionId).map(feature => feature.id))
    const foreign = [...notStarted, ...onlyVerify].filter(id => !own.has(id))
    if (foreign.length > 0) return `returning names ${foreign.join(', ')}, not delegated to this worker`
    const both = notStarted.filter(id => onlyVerify.includes(id))
    return both.length > 0 ? `returning names ${both.join(', ')} as not started and as only to be verified` : undefined
  },

  /**
   * Put what a worker gave back unstarted, or only unverified, at the head of its group's line (of the whole line, for
   * a delegation of no group).
   * @returns {void}
   */
  putBackInLine(chain, store, worker, { split, notStarted, onlyVerify }) {
    const { note: given = '', agentPreset } = store.readAudit(chain.chainId, 5000).filter(record => record.kind === 'delegation.created' && record.detail?.childSessionId === worker.sessionId).at(-1)?.detail ?? {}
    const mcp = worker.workerMcp === 'relay' || worker.workerMcp === 'all' ? { workerMcp: worker.workerMcp } : {}
    const entry = (features, note, behind = []) => ({
      id: randomUUID().slice(0, 8), features: features.map(feature => feature.id), note, by: 'host', at: new Date().toISOString(), batch: true, ...mcp, ...(agentPreset === undefined ? {} : { agentPreset }),
      ...(split.length + behind.length > 0 ? { after: [...split, ...behind].map(feature => feature.id) } : {}),
      ...(behind.length > 0 ? { behind: behind.map(feature => feature.id) } : {}),
    })
    const entries = [
      ...(onlyVerify.length > 0 ? [entry(onlyVerify, `${given} The code of these is written: worker ${worker.sessionId} ran out of context before it verified them. Read its last notes in the progress file, check what is uncommitted, commit it, and report them with passes=true; change code only if the verify command fails.`.trim())] : []),
      ...(notStarted.length > 0 ? [entry(notStarted, given, onlyVerify)] : []),
    ]
    if (entries.length === 0) return
    const ids = [...onlyVerify, ...notStarted].map(feature => feature.id)
    const inGroup = new Set(this.launchedGroupsOf(chain, ids).flatMap(item => item.group.features))
    store.update(chain.chainId, (record) => {
      const queue = record.delegationQueue ?? []
      const at = inGroup.size === 0 ? 0 : queue.findIndex(item => item.batch === true && item.features.some(id => inGroup.has(id)))
      record.delegationQueue = at < 0 ? [...queue, ...entries] : [...queue.slice(0, at), ...entries, ...queue.slice(at)]
    })
    this.statusCache = null
    this.scheduleDelegationRetry(chain.chainId)
  },

  /**
   * GitHub #126 1a: a worker that finished its batch with less than half of the way to its wrap-up used takes the next
   * batch of its group: it knows the code, and a new session would read it again.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object} entry - the worker's session entry.
   * @param {object|undefined} agent - the worker, idle.
   * @returns {boolean} whether it has work again, or will be looked at again in a moment: it is not retired then.
   */
  giveNextBatch(chain, store, entry, agent) {
    if (agent === undefined || chain.status !== 'active' || entry.blocker != null || this.isUserInterrupted(chain, entry.sessionId)) return false
    const stats = this.statsFor(entry.sessionId)
    if (stats.wrapupSentAt !== 0 || stats.compactions > 0 || entry.compactions > 0) return false
    const ratio = this.pressure(agent.session).ratio
    if (ratio >= this.config.wrapupRatio / 2) return false
    const result = (chain.launchPlan?.results ?? []).find(item => item.sessionId === entry.sessionId)
    const features = chain.launchPlan?.groups?.find(group => group.id === result?.id)?.features ?? []
    const batch = (chain.delegationQueue ?? []).find(item => item.batch === true && item.features.some(id => features.includes(id)))
    const document = store.readFeatures(chain.chainId)
    if (batch === undefined || document === undefined || this.delegationWait(chain, document, batch, { except: entry.sessionId }) !== null) return false
    if (this.busyChains.has(chain.chainId)) {
      this.scheduleEvaluate(entry.sessionId, 2000)
      return true
    }
    const open = document.features.filter(feature => batch.features.includes(feature.id) && !feature.passes && unassigned(feature) && this.replanRefusal(chain, feature.id) === undefined)
    if (open.length === 0) return false
    const { features: ids } = this.fitBatch(chain, store, batch, open)
    const selected = open.filter(feature => ids.includes(feature.id))
    // DSH #6 M11: these need another group's merged code: a new worker opens with it merged into the worktree.
    if (result.worktree !== undefined && mergedNeeds(chain, selected).length > 0) return false
    store.patchFeatures(chain.chainId, selected.map(feature => ({ id: feature.id, assignedSessionId: entry.sessionId })))
    this.dropFromQueue(store, chain.chainId, batch.id)
    const text = renderNextBatchPrompt({
      truthDir: join(store.truthDir, chain.chainId), features: selected, sources: this.sourcesForPrompt(chain), attempts: chain.attempts, problems: chain.problems,
      note: batch.note, group: result.id, later: this.laterBatches(store.readChain(chain.chainId) ?? chain, result.id), conventions: this.conventionsOf(store, chain.chainId, result.id),
      rulings: chain.standingRulings?.text,
    })
    for (const feature of selected) this.record(store, chain.chainId, { kind: 'feature.assigned', actor: 'host', detail: { id: feature.id, from: null, to: entry.sessionId } })
    this.record(store, chain.chainId, { kind: 'delegation.batch-given', actor: 'host', detail: { sessionId: entry.sessionId, group: result.id, features: ids, ratio: Number(ratio.toFixed(3)), promptChars: text.length } })
    stats.idleSince = 0
    // Told first, so that its goal, paused when its last feature passed, goes on with the batch and not with a round of its own.
    if (!this.notifyAgent(agent, text)) this.keepUntold(store, chain.chainId, entry.sessionId, text)
    const now = store.readChain(chain.chainId) ?? chain
    this.syncWorkerGoal(now, store, now.sessions.find(session => session.sessionId === entry.sessionId) ?? entry)
    return true
  },

  /** @private Take one entry off the queue. */
  dropFromQueue(store, chainId, id) {
    store.update(chainId, (record) => {
      const rest = (record.delegationQueue ?? []).filter(item => item.id !== id)
      if (rest.length > 0) record.delegationQueue = rest
      else delete record.delegationQueue
    })
    this.endSlotWait(`${chainId}\nspawn\n${id}`)
    this.statusCache = null
  },

  /** The features of a group's batches that still wait in line, in order. */
  laterBatches(chain, groupId) {
    const features = new Set(chain.launchPlan?.groups?.find(group => group.id === groupId)?.features ?? [])
    return (chain.delegationQueue ?? []).filter(entry => entry.batch === true && entry.features.some(id => features.has(id))).map(entry => entry.features)
  },

  /**
   * GitHub #126 7: what the earlier batches of a group wrote for the later ones: the sections of decisions.md headed
   * "Conventions of group <id>", the newest kept when they are long.
   * @returns {string} their text, empty when there is none.
   */
  conventionsOf(store, chainId, groupId) {
    const wanted = new RegExp(`^#+\\s.*conventions of group ${groupId}\\b`, 'i')
    // An entry of relay_checkpoint decisions: a dated line, what follows its first line indented. A section ends at the
    // next heading of its level, or with the entry it stands in.
    let level = 0
    const lines = []
    for (const line of store.readDecisions(chainId).split(/\r?\n/)) {
      const entry = /^- \[\d{4}-\d\d-\d\dT[^\]]*\] ?(.*)$/.exec(line)
      const said = entry === null ? line.replace(/^ {2}/, '') : entry[1]
      const depth = /^(#+)\s/.exec(said)?.[1].length ?? 0
      if (wanted.test(said)) { level = depth; continue }
      if (entry !== null || (depth > 0 && depth <= level)) level = 0
      if (level > 0) lines.push(said)
    }
    const text = lines.join('\n').trim()
    return text.length > CONVENTIONS_MAX ? `(only the end; the rest is in decisions.md) …${text.slice(-CONVENTIONS_MAX)}` : text
  },

  /** Look at the queue now instead of at the next retry: a worker ended, a feature passed. Never throws. */
  kickDelegations(chainId) {
    if (this.unloaded) return
    try {
      if ((this.findChain(chainId).chain.delegationQueue ?? []).length === 0) return
    } catch {
      return
    }
    void this.drainDelegations(chainId).catch(error => this.warn(`could not open the queued delegations of ${chainId}: ${error instanceof Error ? error.message : String(error)}`))
  },

  /**
   * GitHub #126 10: take a delegation that still waits out of the line (its features are the head's again, to split or
   * to delegate another way), or move it to the front. The head (relay_control) or a human (the panel).
   * @param {{ agent?: object, chainId?: string, features?: Array<string>, id?: string, first?: boolean }} input - which
   *   one: its id, or any of its features; `first` moves it instead of taking it out.
   * @returns {{ chainId: string, features: Array<string>, queue: Array<Array<string>> }} its features, and the line now.
   */
  changeQueue({ agent, chainId, features, id, first = false }) {
    const { chain, store } = this.resolveChain(agent, chainId)
    this.assertChainHeadWriter(chain, agent)
    const queue = chain.delegationQueue ?? []
    const wanted = Array.isArray(features) ? features : []
    const chosen = queue.filter(entry => entry.id === id || entry.features.some(feature => wanted.includes(feature)))
    if (chosen.length === 0) throw new RelayError(RELAY_CODES.invalid, queue.length === 0 ? 'no delegation waits in line' : `no delegation in line has ${id ?? (wanted.join(', ') || 'a feature you named')}; waiting: ${queue.map(entry => entry.features.join(', ')).join(' | ')}`)
    // A spawn or the timer is opening one of them this moment.
    if (this.busyChains.has(chain.chainId)) throw new RelayError(RELAY_CODES.busy, `chain ${chain.chainId} is busy; retry in a moment${this.busyChains.heldNote(chain.chainId)}`)
    const ids = new Set(chosen.map(entry => entry.id))
    const taken = chosen.flatMap(entry => entry.features)
    store.update(chain.chainId, (record) => {
      const rest = (record.delegationQueue ?? []).filter(entry => !ids.has(entry.id))
      const next = first ? [...chosen, ...rest] : rest
      if (next.length > 0) record.delegationQueue = next
      else delete record.delegationQueue
    })
    if (!first) for (const entry of chosen) this.endSlotWait(`${chain.chainId}\nspawn\n${entry.id}`)
    const actor = agent?.session?.id ?? 'human'
    this.record(store, chain.chainId, first
      ? { kind: 'delegation.moved-first', actor, detail: { features: taken } }
      : { kind: 'delegation.unqueued', actor, detail: { features: taken, reason: actor === 'human' ? 'a human took it out of the line' : 'the head took it out of the line' } })
    this.statusCache = null
    if (actor === 'human' && !first) {
      this.tellSession(store, chain.chainId, 'head', [renderQueueWithdrawnNotice({ chainId: chain.chainId, features: taken })])
    }
    this.kickDelegations(chain.chainId)
    return { chainId: chain.chainId, features: taken, queue: (store.readChain(chain.chainId)?.delegationQueue ?? []).map(entry => entry.features) }
  },

  /**
   * The line of a chain for the status and the panel: each entry with what it waits for.
   * @param {object} chain - chain record.
   * @param {{ features: Array<object> }|undefined} document - features.json.
   * @returns {Array<object>} `{ position, id, features, at, group, batch, wait }`; wait null when only a place is missing.
   */
  queueView(chain, document) {
    return (chain.delegationQueue ?? []).map((entry, index) => ({
      position: index + 1,
      id: entry.id,
      features: entry.features,
      at: entry.at,
      group: this.launchedGroupsOf(chain, entry.features)[0]?.result.id ?? null,
      batch: entry.batch === true,
      wait: document === undefined ? null : this.delegationWait(chain, document, entry),
    }))
  },
}
