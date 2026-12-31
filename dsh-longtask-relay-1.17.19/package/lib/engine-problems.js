/**
 * #120 batch 1: problems found outside the work at hand (a bug in a file a worker read, something a reviewer saw beside
 * the feature it judged). Any session of the chain reports them with what, where and evidence; the plugin numbers them
 * P1, P2, ... on the chain record and tells the head, which alone decides each: not real (reason), a feature of this
 * chain (feature), or elsewhere (ref). Installed on RelayEngine.prototype by engine.js, so `this` is the engine.
 * Import lib/engine.js, never this module on its own: the two import each other, and engine.js must load first.
 */
import { RELAY_CODES, RelayError } from './chain-store.js'
import { inboxHolds } from './engine.js'
import { renderProblemsNotice, problemLines } from './prompts.js'

/** #120 1.1: at most this many problems wait to be verified; more are refused until the head decides some. */
export const PROBLEMS_OPEN_MAX = 100
/** #120 1.1: at most this many problems in one call. */
const PROBLEMS_PER_CALL = 50
const FIELDS = { what: 2000, where: 500, evidence: 4000 }
const VERDICT_FIELD = { not_real: 'reason', feature: 'feature', elsewhere: 'ref' }

const text = value => (typeof value === 'string' ? value.trim() : '')
const sameProblem = (a, b) => text(a.what) === text(b.what) && text(a.where) === text(b.where)

export const problemMethods = {
  /**
   * #120 1.1: what is wrong with reported problems, or undefined. Checked before anything is written.
   * @param {object} chain - chain record.
   * @param {unknown} problems - the reported problems.
   * @returns {string|undefined} the problem.
   */
  problemsProblem(chain, problems, { capped = true } = {}) {
    if (problems === undefined) return undefined
    if (!Array.isArray(problems) || problems.length === 0 || problems.length > PROBLEMS_PER_CALL) return `problems must be a list of 1 to ${PROBLEMS_PER_CALL} entries, each { what, where, evidence }`
    for (const [index, problem] of problems.entries()) {
      if (problem === null || typeof problem !== 'object') return `problem ${index + 1} must be { what, where, evidence }`
      const lacking = Object.keys(FIELDS).filter(field => text(problem[field]).length === 0)
      if (lacking.length > 0) return `problem ${index + 1} lacks ${lacking.join(', ')}: each problem needs what (what is wrong), where (the file and function, or the page or endpoint) and evidence (what you saw, how to reproduce it)`
      const long = Object.entries(FIELDS).find(([field, max]) => problem[field].length > max)
      if (long !== undefined) return `problem ${index + 1}: ${long[0]} is longer than ${long[1]} characters`
    }
    // Review of #120: a review is never turned down for the cap: its session can decide nothing to make room.
    return capped ? this.problemsCapProblem(chain, problems) : undefined
  },

  /** #120 1.1: the refusal when the new ones among these problems would pass the cap of open ones, or undefined. */
  problemsCapProblem(chain, problems) {
    const known = Object.values(chain.problems ?? {})
    const fresh = []
    for (const problem of problems) {
      if (!known.some(other => sameProblem(other, problem)) && !fresh.some(other => sameProblem(other, problem))) fresh.push(problem)
    }
    const open = known.filter(problem => problem.status === 'open').length
    if (fresh.length > 0 && open + fresh.length > PROBLEMS_OPEN_MAX) return `${open} problems wait to be verified (at most ${PROBLEMS_OPEN_MAX}): the head decides some of them (relay_checkpoint problemDecisions) before more are taken`
    return undefined
  },

  /**
   * #120 1.2: a human reports a problem from the pane: what is wrong is enough; it is kept as the human's. On a chain
   * already accepted it is a defect that slipped through (reportDefect).
   * @param {{ chainId: string, what: string, by?: string }} input - the report.
   * @returns {{ chainId: string, id: string }} its number (an earlier one when the same was reported before).
   */
  reportHumanProblem({ chainId, what, by }) {
    const { chain, store } = this.findChain(chainId)
    if (chain.status === 'failed') throw new RelayError(RELAY_CODES.invalid, `chain ${chain.chainId} is ${chain.status}; there is nobody left to verify a problem`)
    const said = text(what)
    if (said.length === 0) throw new RelayError(RELAY_CODES.invalid, 'say what is wrong')
    if (said.length > FIELDS.what) throw new RelayError(RELAY_CODES.invalid, `keep it under ${FIELDS.what} characters`)
    if (chain.status === 'done') return this.reportDefect(chain, store, said, typeof by === 'string' && by.length > 0 ? by : 'pane')
    const problem = { what: said, where: '', evidence: '' }
    const capped = this.problemsCapProblem(chain, [problem])
    if (capped !== undefined) throw new RelayError(RELAY_CODES.invalid, capped)
    const [id] = this.reportProblems(chain, store, { by: typeof by === 'string' && by.length > 0 ? by : 'pane', role: 'human' }, [problem])
    return { chainId: chain.chainId, id }
  },

  /**
   * #121 M3: what turned out wrong after the chain was accepted. Nobody works on the chain any more: it is kept on its
   * record and in the audit, where the report over all chains counts how much slipped through.
   * @param {object} chain - the finished chain.
   * @param {object} store - its store.
   * @param {string} said - what is wrong; a feature's id in front of it says which feature.
   * @param {string} by - who reported it.
   * @param {{ feature?: string, kind?: string, walk?: string }} [from] - the walk's finding it comes from: its feature
   *   is known, and is not looked for in the text.
   * @returns {{ chainId: string, id: string, feature?: string }} its number (an earlier one when the same was reported before).
   */
  reportDefect(chain, store, said, by, from = undefined) {
    const first = said.split(/[\s:：,，]/, 1)[0]
    const feature = from === undefined ? store.readFeatures(chain.chainId)?.features.find(entry => entry.id === first)?.id : from.feature
    const what = feature === undefined || from !== undefined ? said : said.slice(first.length).replace(/^[\s:：,，]+/, '')
    if (what.length === 0) throw new RelayError(RELAY_CODES.invalid, 'say what is wrong')
    const known = Object.entries(chain.defects ?? {}).find(([, other]) => other.what === what && other.feature === feature)
    if (known !== undefined) return { chainId: chain.chainId, id: known[0], ...(feature === undefined ? {} : { feature }) }
    const id = `D${Object.keys(chain.defects ?? {}).length + 1}`
    const defect = { what, ...(feature === undefined ? {} : { feature }), ...(from?.kind === undefined ? {} : { kind: from.kind, walk: from.walk }) }
    store.update(chain.chainId, (record) => { record.defects = { ...(record.defects ?? {}), [id]: { ...defect, by, at: new Date().toISOString() } } })
    this.record(store, chain.chainId, { kind: 'defect.reported', actor: by, detail: { id, ...defect } })
    this.statusCache = null
    return { chainId: chain.chainId, id, ...(feature === undefined ? {} : { feature }) }
  },

  /** #120 1.2: every problem of the chain, oldest first, for the pane. */
  problemsOf(chain) {
    return Object.entries(chain.problems ?? {}).map(([id, problem]) => ({ id, ...problem })).sort((a, b) => String(a.at).localeCompare(String(b.at)))
  },

  /**
   * #120 1.3: what is wrong with the head's decisions, or undefined. Checked before anything is written.
   * @param {object} chain - chain record.
   * @param {object} store - its store.
   * @param {unknown} decisions - the checkpoint's problemDecisions.
   * @param {unknown} addFeatures - features the same checkpoint appends (a decision may name one).
   * @returns {string|undefined} the problem.
   */
  problemDecisionsProblem(chain, store, decisions, addFeatures, updates) {
    if (decisions === undefined) return undefined
    if (!Array.isArray(decisions) || decisions.length === 0 || decisions.length > PROBLEMS_OPEN_MAX) return `problemDecisions must be a list of 1 to ${PROBLEMS_OPEN_MAX} entries, each { id, verdict, reason | feature | ref }`
    const features = store.readFeatures(chain.chainId)?.features ?? []
    const added = new Set((Array.isArray(addFeatures) ? addFeatures : []).map(feature => feature?.id).filter(id => typeof id === 'string'))
    const seen = new Set()
    for (const decision of decisions) {
      if (decision === null || typeof decision !== 'object' || typeof decision.id !== 'string') return 'each problem decision is { id, verdict, reason | feature | ref }'
      const problem = chain.problems?.[decision.id]
      if (problem === undefined) return `there is no problem ${decision.id} on this chain`
      if (seen.has(decision.id)) return `${decision.id} is decided twice`
      seen.add(decision.id)
      if (problem.status !== 'open') return `${decision.id} was decided already (${problem.verdict})`
      const field = VERDICT_FIELD[decision.verdict]
      if (field === undefined) return `${decision.id}: verdict must be not_real, feature or elsewhere`
      if (text(decision[field]).length === 0) {
        return `${decision.id}: ${decision.verdict} needs ${field === 'reason' ? 'a reason (what you looked at that shows it is not real)' : field === 'feature' ? 'feature (a feature of this chain not passed yet, or one this checkpoint adds with addFeatures)' : 'ref (the to-do or issue number it is tracked under)'}`
      }
      if (text(decision[field]).length > 1000) return `${decision.id}: ${field} is longer than 1000 characters`
      if (decision.verdict === 'feature' && !added.has(decision.feature.trim())) {
        const feature = features.find(entry => entry.id === decision.feature.trim())
        if (feature === undefined) return `${decision.id}: ${decision.feature} is not a feature of this chain (add it with addFeatures in this checkpoint)`
        // Pointing at a passed feature would leave the problem with nobody to fix it.
        // Review of #120: nor at one this same checkpoint passes.
        const passing = (Array.isArray(updates) ? updates : []).some(update => update?.id === feature.id && update.passes === true)
        if (feature.passes === true || passing) return `${decision.id}: ${decision.feature} passes already, so nobody would fix this there; reopen it, name an open feature, or add one with addFeatures`
      }
    }
    return undefined
  },

  /**
   * #120 1.1/1.3: the refusal a checkpoint would give its problems or problemDecisions, before any verify runs.
   * @returns {string|undefined} the problem.
   */
  problemsRefusalOf(agent, chainId, problems, decisions, addFeatures, updates) {
    if (problems === undefined && decisions === undefined) return undefined
    const { chain, store } = this.resolveChain(agent, chainId)
    return this.problemsProblem(chain, problems) ?? this.problemDecisionsProblem(chain, store, decisions, addFeatures, updates)
  },

  /**
   * Review of #120: a checkpoint whose verify failed records nothing else; the problems sent with it (checked before the
   * verify ran) are kept all the same.
   * @returns {{ problemsReported?: string[] }} their ids, for the answer.
   */
  reportWithFailedPass(agent, chainId, problems) {
    if (problems === undefined) return {}
    const { chain, store } = this.resolveChain(agent, chainId)
    const session = chain.sessions.find(entry => entry.sessionId === agent?.session?.id)
    return { problemsReported: this.reportProblems(chain, store, { by: agent?.session?.id ?? 'host', role: session !== undefined && this.isWorker(session) ? 'worker' : 'head' }, problems) }
  },

  /**
   * #120 1.1: keep reported problems, numbered; one with the same what and where as a known one keeps that one's id.
   * @param {object} chain - chain record.
   * @param {object} store - its store.
   * @param {{ by: string, role: string }} reporter - who reported them.
   * @param {Array<{what: string, where: string, evidence: string}>} problems - checked with `problemsProblem`.
   * @returns {string[]} the ids, one per problem given.
   */
  reportProblems(chain, store, reporter, problems) {
    const now = new Date().toISOString()
    const ids = []
    const added = []
    store.update(chain.chainId, (record) => {
      const next = { ...(record.problems ?? {}) }
      let counter = Number(record.problemCounter ?? 0)
      for (const problem of problems) {
        const known = Object.entries(next).find(([, other]) => sameProblem(other, problem))
        if (known !== undefined) { ids.push(known[0]); continue }
        let id
        do { counter += 1; id = `P${counter}` } while (next[id] !== undefined)
        next[id] = { what: text(problem.what), where: text(problem.where), evidence: text(problem.evidence), by: reporter.by, role: reporter.role, at: now, status: 'open' }
        ids.push(id)
        added.push(id)
      }
      record.problems = next
      record.problemCounter = counter
    })
    if (added.length > 0) {
      const written = store.readChain(chain.chainId)?.problems ?? {}
      this.noteProgress(store, chain.chainId, added.map(id => `- [${now}] problem ${id} reported by ${reporter.role} ${reporter.by}: ${written[id].what.slice(0, 200)} (${written[id].where.slice(0, 120)})\n`).join(''))
      this.record(store, chain.chainId, { kind: 'problems.reported', actor: reporter.by, detail: { ids: added, role: reporter.role } })
      this.statusCache = null
      // #120 1.4: under review or waiting for acceptance the head can change nothing: kept until the chain is back at work.
      const status = store.readChain(chain.chainId)?.status
      if (status === 'reviewing' || status === 'awaiting_acceptance') {
        store.update(chain.chainId, (record) => { record.problemsHeld = [...new Set([...(record.problemsHeld ?? []), ...added])] })
      } else if (reporter.role !== 'head') this.tellHeadOfProblems(chain.chainId, store, added)
    }
    return ids
  },

  /** #120 1.4: the chain is back at work: tell the head the problems reported while it could change nothing. */
  tellHeldProblems(chainId, store) {
    const chain = store.readChain(chainId)
    const held = (chain?.problemsHeld ?? []).filter(id => chain.problems?.[id]?.status === 'open')
    if (chain?.problemsHeld === undefined) return
    store.update(chainId, (record) => { delete record.problemsHeld })
    this.tellHeadOfProblems(chainId, store, held)
  },

  /** #120 1.4: a finish result with the problems not verified yet; they do not hold the finish. */
  withOpenProblems(result, agent, chainId) {
    if (result === null || typeof result !== 'object' || result.ok !== true) return result
    let open = []
    try {
      open = this.openProblems(this.resolveChain(agent, chainId).chain)
    } catch {
      return result
    }
    return open.length === 0 ? result : { ...result, openProblems: open, openProblemsNote: 'these reported problems are not verified yet; they do not hold the finish, and the human sees them at the acceptance. Decide them (relay_checkpoint problemDecisions) when the chain is back at work' }
  },

  /**
   * #120 1.3: send the head the problems others reported; a head that cannot be told now hears it when it is back.
   */
  tellHeadOfProblems(chainId, store, ids) {
    const chain = store.readChain(chainId)
    if (chain === undefined || ids.length === 0) return
    const notice = renderProblemsNotice({ chainId, problems: ids.map(id => ({ id, ...chain.problems[id] })) })
    const head = typeof chain.currentSessionId === 'string' ? this.ctx.get('agents')?.get(chain.currentSessionId) : undefined
    if (head !== undefined) {
      try {
        if (this.notifyAgent(head, notice)) return
      } catch (error) {
        this.warn(`could not tell the head of ${chainId} about problems ${ids.join(', ')}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    this.keepUntold(store, chainId, 'head', notice)
  },

  /**
   * #120 1.3: write the head's decisions (checked with `problemDecisionsProblem`) to the chain, decisions.md and the audit.
   * @returns {string[]} the ids decided.
   */
  decideProblems(chain, store, by, decisions) {
    const now = new Date().toISOString()
    const ids = decisions.map(decision => decision.id)
    store.update(chain.chainId, (record) => {
      const next = { ...(record.problems ?? {}) }
      for (const decision of decisions) {
        const field = VERDICT_FIELD[decision.verdict]
        next[decision.id] = { ...next[decision.id], status: 'decided', verdict: decision.verdict, [field]: text(decision[field]), decidedAt: now, decidedBy: by }
      }
      record.problems = next
    })
    const written = store.readChain(chain.chainId)?.problems ?? {}
    for (const id of ids) {
      const problem = written[id]
      const outcome = problem.verdict === 'not_real' ? `not real — ${problem.reason}` : problem.verdict === 'feature' ? `belongs to this chain, feature ${problem.feature}` : `elsewhere, ${problem.ref}`
      store.appendLedger(chain.chainId, 'decisions', `- [${now}] problem ${id} (${problem.what.slice(0, 200)} — ${problem.where.slice(0, 120)}): ${outcome}`)
    }
    this.record(store, chain.chainId, { kind: 'problems.decided', actor: by, detail: { ids, decisions: ids.map(id => ({ id, verdict: written[id].verdict, ...(written[id].feature ? { feature: written[id].feature } : {}), ...(written[id].ref ? { ref: written[id].ref } : {}) })) } })
    this.statusCache = null
    // GitHub #127 12: a worker already at work on the feature hears of it now, or when its turn ends.
    const byId = new Map((store.readFeatures(chain.chainId)?.features ?? []).map(feature => [feature.id, feature]))
    for (const id of ids) {
      const owner = written[id].verdict === 'feature' ? byId.get(written[id].feature)?.assignedSessionId : null
      if (typeof owner !== 'string' || owner.length === 0 || owner === by) continue
      const worker = this.ctx.get('agents')?.get(owner)
      const lines = [`<relay_problem_assigned>`, `The head gave ${written[id].feature}, which you own, a problem to fix with it; its review looks at it:`, ...problemLines({ [id]: written[id] }, written[id].feature), '</relay_problem_assigned>']
      if (worker?.status === 'idle' && !inboxHolds(worker)) this.tellSession(store, chain.chainId, owner, lines)
      else this.keepUntold(store, chain.chainId, owner, lines.join('\n'), { from: by })
    }
    return ids
  },

  /** #120 1.3: the problems not verified yet, oldest first: id, what, where. */
  openProblems(chain) {
    return Object.entries(chain.problems ?? {})
      .filter(([, problem]) => problem.status === 'open')
      .sort(([, a], [, b]) => String(a.at).localeCompare(String(b.at)))
      .map(([id, problem]) => ({ id, what: problem.what, where: problem.where }))
  },

  /** #120 1.1: which kind of reviewer a review session is, for the problems it reports. */
  reviewerRole(entry) {
    if (typeof entry.featureReview === 'string') return 'feature-review'
    if (typeof entry.mappingReview === 'number') return 'mapping-review'
    if (typeof entry.reviewPart === 'number') return 'review-part'
    return 'review'
  },
}

/** #120 1.3: what the head's checkpoint result says beside the open problems. */
export const OPEN_PROBLEMS_NOTE = 'problems reported on this chain, not verified yet: before you start the next feature, read each where it points and decide it with relay_checkpoint problemDecisions [{ id, verdict, ... }]: not_real with a reason (what you looked at), feature with feature (a feature of this chain not passed yet, or one you add with addFeatures in the same checkpoint), or elsewhere with ref (the to-do or issue number it is tracked under). Do not fix them on the side without deciding them.'
