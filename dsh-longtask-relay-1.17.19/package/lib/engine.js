/**
 * Relay engine: chain membership, the supervisor, and the handoff.
 *
 * One engine instance lives for the plugin's lifetime. It owns the in-memory
 * view (which session belongs to which chain, per-session pressure counters)
 * and re-reads the truth source for anything durable, so a restarted Host
 * rebuilds the same picture from the files on disk.
 */
import { diskGuard,clusterDisks } from './cluster-storage.js'
import { validateContinuity, updateContinuity } from './continuity.js'
import { createHash, randomUUID } from 'node:crypto'
import nodeFs, { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
// #116 7.3: statfsSync came in Node 18.15; read when called, so an older Node loads the plugin and only skips the disk check.
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { ChainIndex, ChainStore, ChainTrashIndex, HANDOFF_AUTO_RE, RELAY_CODES, RelayError, acceptedRests, coverageAccepted, featureProgress, isChainId, restProblem, skeletonTruth, validateChain as validateChainRecord } from './chain-store.js'
import { ChainFingerprints } from './fingerprints.js'
import { evidenceIssue } from './evidence.js'
import { SealStore, TruthGuard, canonicalJson } from './seals.js'
import { RelayLocks } from './locks.js'
import { noSpace } from './cluster-storage.js'
import { AloneCommands, MachineGate, runOnMachine, sessionLimit } from './machine.js'
import { contentMark, contentMarkAsync, touchesPrefixes, uncommittedAround, uncommittedFiles, uncommittedFilesAsync, fragileHints, scriptsDigest, notApproved, preconditionFailed, preconditionReasons, ciGaps, completeContentMapAsync, contentMapAsync, filesChangedSinceAsync, fingerprintOf, ignoredFingerprintOf, settingsPrint, gitHead, projectOf, gitHeadAsync, isDeliveredCode, isDeliveredDocument, isDocument, isRunOutput, mapChanges, workspacePaths, undoRewrites, lineBreakOf, resolveVerify, ROOT_COMMANDS, ROOT_SLOTS, runVerifyCommand, SLOT_OF, stopVerifyRuns, textOnlyVerify, verifyScripts, defaultPwsh, withoutIgnored, isIgnoredMark } from './verify.js'
// codex-relay: worktree groups (spec §7.4); upstream never implemented them.
import { cleanupGroupWorktree, commitPaths, removeFolder, worktreeIsDirty } from './worktree.js'
import {
  renderClusterPlanningPrompt, renderHandoffPrompt, renderInitializerPrompt, renderPlanningHandoffPrompt, renderPlanningWrapupPrompt, renderReclaimNotice, renderRetireNotice, clipFeatureText, renderWorkerReturnedNotice, renderWorkerStopNotice, renderWorkerWrapupPrompt, renderWrapupPrompt, GOAL_KEEP_RULE,
} from './prompts.js'
import { dependencyProblems, dependencyProblemsMessage, neverMet } from './dependencies.js'
import { unwalkedPages, unwalkedPagesMessage } from './journeys.js'
import { listEditRule } from './rules.js'
import { verifyMethods } from './engine-verify.js'
import { openReviewers, reviewedOutcome, reviewMethods } from './engine-review.js'
import { blockerSeen } from './remote.js'
import { clusterMethods } from './engine-cluster.js'
import { viewMethods } from './engine-views.js'
import { sourcesMethods } from './engine-sources.js'
import { mappingMethods } from './engine-mapping.js'
import { originMethods } from './engine-origin.js'
import { OPEN_PROBLEMS_NOTE, problemMethods } from './engine-problems.js'
import { attemptMethods } from './engine-attempts.js'
import { reviewModelMethods } from './review-model.js'
import { walkMethods } from './delivery-walk.js'
import { lessonMethods, openLessons } from './lessons.js'
import { mergeCheckMethods } from './engine-merge-check.js'
import { copyMethods } from './engine-copies.js'
import { delegationMethods } from './engine-delegation.js'
import { holdMethods } from './engine-holds.js'
import { loadBaseline } from './sources.js'
import { createIssueStates } from './issue-state.js'
import { createPushStates, prePushHook, pushLine } from './push-state.js'
import { tmpdir } from 'node:os'
import { approvalConfigured } from './feishu-service.js'
import { COST_MODEL, estimatedChainCostNano, formatCnyNano, legacyEstimatesNano } from './pricing.js'
import { releaseAllToolPolicies } from './dsh-tool-policy.js'
import { sessionTitle } from './labels.js'
import { AFTERCARE_FIELDS, AftercareTrigger, aftercareField } from './aftercare.js'
import { CLAIM_WATCH, ChainClaims, holderLive } from './owner.js'
import { relayHome } from './home.js'

/** The approval policy a session runs under now: its own override, else the Host default (dsh-user-approval effectivePolicy). */
function approvalPolicyOf(approval, session) {
  return approval.overrideOf?.(session) ?? approval.config?.policy ?? 'ask'
}

/** The end of a command's output, short enough for a tool result. */
export function clipTail(text) {
  const value = String(text ?? '')
  return value.length > 800 ? `…${value.slice(-800)}` : value
}

/**
 * GitHub #49: project-level commands a session proposes (`commands` of relay_checkpoint), as proposals by slot.
 * @param {object|undefined} commands - { statusCheck?, verifyFast?, verifyFull? }.
 * @returns {Array<{ id: string, command: string }>} the proposals.
 */
export function commandProposals(commands) {
  if (commands === undefined || commands === null) return []
  if (typeof commands !== 'object' || Array.isArray(commands)) throw new RelayError(RELAY_CODES.invalid, 'commands is an object: { statusCheck?, verifyFast?, verifyFull?, remoteGate? }')
  return Object.entries(commands).map(([name, value]) => {
    if (SLOT_OF[name] === undefined) throw new RelayError(RELAY_CODES.invalid, `commands.${name}: only statusCheck, verifyFast, verifyFull and remoteGate are project-level commands`)
    const text = typeof value === 'string' ? value.trim() : ''
    if (text.length === 0) throw new RelayError(RELAY_CODES.invalid, `commands.${name} must be a non-empty command line`)
    const broken = lineBreakOf(text)
    if (broken !== null) throw new RelayError(RELAY_CODES.invalid, `commands.${name} is one line; it has a line break at character ${broken.at}. Without the line breaks it reads: ${broken.joined.slice(0, 2000)}`)
    return { id: SLOT_OF[name], command: text }
  })
}

/** One verify run as the audit records it: no output, just the facts (GitHub #112: and where a failure's output is kept). */
export function runSummary(run) {
  return { command: run.command, exitCode: run.exitCode, timedOut: run.timedOut, durationMs: run.durationMs, head: run.head, ...(run.reused === true ? { reused: true } : {}), ...(Array.isArray(run.reusedParts) && run.reusedParts.length > 0 ? { reusedParts: run.reusedParts } : {}),
    ...(typeof run.outputFile === 'string' ? { outputFile: run.outputFile } : {}), ...(run.flaky != null ? { flaky: run.flaky } : {}), ...(typeof run.reusedFrom === 'string' ? { reusedFrom: run.reusedFrom } : {}),
    ...(run.stoppedEarly === true ? { stoppedEarly: true } : {}), ...(run.retriedWhole === true ? { retriedWhole: true, firstTry: run.firstTry } : {}),
    // GitHub #129: it waited for room on the computer, and failed beside others before this run alone.
    ...(run.waitedMs > 0 ? { waitedMs: run.waitedMs, waitedFor: run.waitedFor } : {}), ...(run.besideOthers != null ? { besideOthers: run.besideOthers } : {}),
    ...(run.inCopy === true ? { inCopy: true } : {}), ...(run.failedInCopy != null ? { failedInCopy: run.failedInCopy } : {}) }
}

/** #116 8.6: the tools that count as a successor's first edit after a handoff. */
const FIRST_EDIT_TOOLS = /^(Edit|Write|MultiEdit|NotebookEdit)$|relay_checkpoint$/

/** #120 4.2: the most acceptance items one feature may have without a keepWhole reason. */
export const ACCEPTANCE_ITEMS_MAX = 8

/**
 * #120 4.2: the features with more acceptance items than ACCEPTANCE_ITEMS_MAX and no keepWhole reason.
 * @param {Array<object>} features - candidate features.
 * @returns {Array<{ id: string, items: number }>} the features too large.
 */
export function tooLargeFeatures(features) {
  return features.map(feature => ({
    id: String(feature?.id ?? '?'),
    items: (Array.isArray(feature?.acceptance) ? feature.acceptance : []).filter(item => typeof item === 'string' && item.trim().length > 0).length,
    kept: typeof feature?.keepWhole === 'string' && feature.keepWhole.trim().length > 0,
  })).filter(entry => entry.items > ACCEPTANCE_ITEMS_MAX && !entry.kept).map(({ id, items }) => ({ id, items }))
}

/**
 * #120 4.2: why features too large are refused, and what to do.
 * @param {Array<{ id: string, items: number }>} tooLarge - the features too large.
 * @returns {string} the refusal message.
 */
export function tooLargeMessage(tooLarge) {
  return `too large for one working session: ${tooLarge.slice(0, 20).map(entry => `${entry.id} (${entry.items} acceptance items)`).join(', ')}${tooLarge.length > 20 ? ` and ${tooLarge.length - 20} more` : ''}.`
    + ` A feature takes at most ${ACCEPTANCE_ITEMS_MAX} acceptance items: of 19 features with 9 or more, 18 took two or more sessions (5–8 items: 41%, 1–4: 22%).`
    + ' Split each into parts with their own acceptance, verify and dependsOn ("all pages" by page group); do not merge items to get under the limit.'
    + ' If one truly cannot be split, write "keepWhole" on it saying why, and checkpoint again.'
}

/** GitHub #112: a final run with at most this many failed commands runs each once more, alone, before they count. */
export const FLAKY_RERUN_MAX = 5
/** #120 3.2: more run outputs than this rewritten in one final run voids the passes, as any change does. */
const REWROTE_MAX = 1000
/** GitHub #112: the output files of failed final-run commands a chain keeps (the oldest go). */
const OUTPUT_FILES_KEPT = 50

/** Freeze one value and everything below it. */
function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const nested of Object.values(value)) deepFreeze(nested)
  }
  return value
}

/**
 * GitHub #17: what many features failing at once at a finish have in common, when it shows: one failure kind for all,
 * and commands or the scripts they run that compare against a ref a merge moves (origin/main..HEAD is empty once the
 * branch is merged into main).
 * @param {Array<{command: string, exitCode: number|null, timedOut?: boolean}>} regressed - the reopened features' runs.
 * @param {string} cwd - where the commands ran.
 * @returns {Array<string>} sentences for the refusal.
 */
export function regressionCause(regressed, cwd) {
  const notes = []
  // Per command: several features sharing one failing command are one failure, not a pattern.
  const commands = new Set(regressed.map(item => item.command))
  const kinds = new Set(regressed.map(item => (item.timedOut ? 'timed out' : `exit ${item.exitCode ?? 'none'}`)))
  if (commands.size >= 3 && kinds.size === 1) {
    notes.push(`All ${commands.size} commands failed the same way (${[...kinds][0]}): look for one shared cause, such as a script every command runs, before fixing them one by one.`)
  }
  const moving = /origin\/(?:main|master|HEAD)\b|@\{u(?:pstream)?\}|\bFETCH_HEAD\b/
  const read = new Map()
  const found = new Set()
  for (const command of new Set(regressed.map(item => item.command))) {
    if (moving.test(command)) found.add(command.length > 80 ? `${command.slice(0, 77)}...` : command)
    for (const word of command.split(/\s+/)) {
      const name = word.replace(/^['"]|['"]$/g, '')
      if (!/[./\\]/.test(name) || name.startsWith('-')) continue
      if (!read.has(name)) {
        let text = ''
        try {
          // Only files of the workspace: a command word like ../x is not followed out of it.
          const path = resolve(cwd, name)
          const inside = relative(cwd, path)
          if (inside.length > 0 && inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside) && existsSync(path) && statSync(path).isFile() && statSync(path).size < 512 * 1024) text = readFileSync(path, 'utf8')
        } catch {}
        read.set(name, text)
      }
      if (moving.test(read.get(name))) found.add(name)
    }
  }
  if (found.size > 0) {
    notes.push(`${[...found].slice(0, 5).join(', ')} compare against a ref that moves when the branch is merged (origin/main, @{u}): after the merge a range like origin/main..HEAD is empty. Use $RELAY_BASE, the commit the chain started from, which the plugin sets for every verify command.`)
  }
  return notes
}

/**
 * Build one relay user message.
 * The LLM package's `createUserMessage` is unavailable here (the profile cannot
 * resolve it), so this reproduces the same committed shape.
 * @param {string} text - message body.
 * @returns {object} frozen user message.
 */
/**
 * M20: whether a session's inbox holds what it will take up by itself: a message for its next turn, or words of the
 * human's for its next step. A notice DSH parks in an idle session's next step (the approval policy or plan mode
 * switched) starts nothing, and must not hold an evaluation or the plugin's notices behind it.
 * @param {object} agent - live agent.
 * @returns {boolean} whether it does.
 */
export function inboxHolds(agent) {
  const nextTurn = agent?.inbox?.nextTurn ?? []
  const nextStep = agent?.inbox?.nextStep ?? []
  return nextTurn.length > 0 || nextStep.some(message => message?.source?.kind === 'user')
}

/** P5: audit kinds that mean a chain waits for a human, besides a blocker (see recordBlocker). */
const NOTICE_KINDS = new Set(['chain.awaiting-acceptance'])

/**
 * DSH #7, 3: until the turn that started the chain ends, the Host shows the queued start message above the composer, cut
 * to one row: this line fills it, so the person reads what it is instead of the instructions.
 */
const QUEUED_START_LINE = '长任务链已开始：插件发给这个会话的开工步骤在排队，当前这一轮结束后自动执行（用户不用处理，也不要删掉这一条）。'

export function relayMessage(text) {
  return deepFreeze({
    id: `relay-${randomUUID()}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'relay' },
  })
}

/**
 * H17 (drive-19): the part of a handoff brief naming the background jobs the retired head left running. They stay its
 * own (DSH fences job_output and job_kill by owner), so the brief says where their output can be read now and that the
 * plugin sends each one's end.
 * @param {string} owner - the retired head.
 * @param {Array<object>} jobs - native job views.
 * @returns {string} the brief's section.
 */
export function renderJobsLeft(owner, jobs) {
  const lines = jobs.map((job) => {
    const files = Array.isArray(job.output?.spillPaths) && job.output.spillPaths.length > 0 ? `its output so far is in ${job.output.spillPaths.join(', ')}` : 'no output file of it can be read yet'
    return `- ${job.id} (${job.kind ?? 'job'}, ${job.status}): ${String(job.label ?? '').slice(0, 300)}; ${files}.`
  })
  return [
    '<relay_background_jobs>',
    `The previous head ${owner} left these background jobs running. They stay its own: job_output and job_kill answer that the job belongs to another session, and job_list does not show them.`,
    ...lines,
    'When one ends, the plugin sends you its status and the end of its output (<relay_job_settled>). Wait for that before you rely on what it does; start the command again yourself only if you need it sooner.',
    '</relay_background_jobs>',
  ].join('\n')
}

/**
 * Normalize DSH's native cumulative tokenUsage projection.
 * @param {unknown} breakdown - tokenUsage value.
 * @returns {{ uncached: number, cached: number, cacheWrite: number, output: number, total: number }|null}
 */
export function tokenUsageOf(breakdown) {
  if (breakdown === null || typeof breakdown !== 'object') return null
  const keys = ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']
  if (!keys.every(key => Number.isSafeInteger(breakdown[key]) && breakdown[key] >= 0)) return null
  const usage = {
    uncached: breakdown.uncachedInputTokens,
    cached: breakdown.cacheReadTokens,
    cacheWrite: breakdown.cacheWriteTokens,
    output: breakdown.outputTokens,
  }
  usage.total = usage.uncached + usage.cached + usage.cacheWrite + usage.output
  return usage
}

/**
 * L15: add the tokens of context-compaction summary requests, which DSH's `tokenUsage` does not fold, to a
 * session's usage; the plugin's `relayUsage` projection keeps them in `compacted`.
 * @param {{ uncached: number, cached: number, cacheWrite: number, output: number, total: number }|null} usage - tokenUsageOf result.
 * @param {unknown} relayUsage - relayUsage projection view value.
 * @returns {object|null} usage with the compactions added.
 */
export function withCompactions(usage, relayUsage) {
  const extra = relayUsage?.compacted
  if (usage === null || extra === null || typeof extra !== 'object') return usage
  const keys = ['uncached', 'cached', 'cacheWrite', 'output']
  if (!keys.every(key => Number.isSafeInteger(extra[key]) && extra[key] >= 0)) return usage
  const sum = Object.fromEntries(keys.map(key => [key, usage[key] + extra[key]]))
  sum.total = sum.uncached + sum.cached + sum.cacheWrite + sum.output
  return sum
}

/**
 * Normalize the `relayUsage` projection into the two token-bucket groups the
 * cost model prices: full-rate usage and DeepSeek off-peak usage.
 * @param {unknown} value - projection view value.
 * @returns {{ full: object, offPeak: object }|null} billing buckets, or null when malformed.
 */
export function billingOf(value) {
  if (value === null || typeof value !== 'object') return null
  const bucketsOf = (group) => {
    if (group === null || typeof group !== 'object') return null
    const keys = ['uncached', 'cached', 'cacheWrite', 'output']
    if (!keys.every(key => Number.isSafeInteger(group[key]) && group[key] >= 0)) return null
    return { uncached: group.uncached, cached: group.cached, cacheWrite: group.cacheWrite, output: group.output }
  }
  const full = bucketsOf(value.full)
  const offPeak = bucketsOf(value.offPeak)
  return full === null || offPeak === null ? null : { full, offPeak }
}

/** Whether two normalized billing bucket pairs hold the same token counts. */
function billingSame(left, right) {
  if (left === null || left === undefined || right === null || right === undefined) return false
  for (const group of ['full', 'offPeak']) {
    for (const key of ['uncached', 'cached', 'cacheWrite', 'output']) {
      if ((left[group]?.[key] ?? 0) !== (right[group]?.[key] ?? 0)) return false
    }
  }
  return true
}

/**
 * Render a chain summary for tools and the panel.
 * @param {object} chain - chain record.
 * @param {{ progress?: { total: number, done: number }, stall?: { minutes: number }|null, conflicts?: Array<object>, jobs?: { running: number, labels: Array<string> }|null }} [state] - readings the panel shows beside the record.
 * @returns {object} summary.
 */
/**
 * K35: the role a person reads for a session. The record keeps the upstream names (every leg after the
 * initializer is a `worker`); a delegated worker is told apart by its parent, so a later leg of the chain
 * itself is shown as the head.
 * @param {object|undefined} session - session entry.
 * @returns {string|null} initializer, head, worker, reviewer or leader.
 */
/** Whether the plugin opened this leg (a successor, a worker, a reviewer), not the person who started the chain. */
export function openedByRelay(session) {
  return (session.index ?? 0) > 0 || session.role === 'reviewer' || typeof session.parentSessionId === 'string'
}

export function displayRole(session) {
  if (session === undefined || session === null) return null
  if (session.role === 'reviewer' || session.role === 'leader' || session.role === 'initializer' || session.role === 'aftercare') return session.role
  return session.parentSessionId !== null && session.parentSessionId !== undefined ? 'worker' : 'head'
}

export function chainSummary(chain, { progress, underReview = 0, stall = null, conflicts = [], jobs = null, tamper = null, waitingOn = [], mergesPending = 0, estimatedCnyNano, queue, finishedAt, estimateFinishAt = null } = {}) {
  const current = chain.sessions.find(session => session.sessionId === chain.currentSessionId)
  return {
    chainId: chain.chainId,
    title: chain.title,
    objective: chain.objective,
    cwd: chain.cwd,
    status: chain.status,
    // L04: the follow-up after the chain finished (its session, and a fault the person has not dismissed).
    aftercare: chain.aftercare ?? null,
    // The deep code review tier keeps its own record so the two manual follow-ups never overwrite each other.
    aftercareDeep: chain.aftercareDeep ?? null,
    aftercareWalk: chain.aftercareWalk ?? null,
    // DSH #8 Q2: findings of the walk a person has not decided yet; Q3: when the newest defect was registered.
    walkUndecided: (chain.walk?.findings ?? []).filter(finding => finding.decision === undefined).length,
    // DSH #9 Q5: lessons of the retrospective a person has not decided yet.
    lessonsUndecided: openLessons(chain.retro).length,
    lastDefectAt: Object.values(chain.defects ?? {}).map(defect => String(defect.at ?? '')).sort().at(-1) ?? null,
    handoffCount: chain.handoffCount,
    tokens: chain.tokens ?? 0,
    estimatedCnyNano: estimatedCnyNano ?? legacyEstimatesNano(chain.estimates),
    maxHandoffs: chain.maxHandoffs,
    featuresTotal: progress?.total ?? 0,
    featuresDone: progress?.done ?? 0,
    currentSessionId: chain.currentSessionId,
    currentRole: displayRole(current),
    // K35: what the chain waits for a human to do in the panel; no stall is reported meanwhile.
    waitingOn,
    // How many finished worktree groups the inbox will list separately as merge cards.
    mergesPending,
    sessions: chain.sessions.length,
    createdAt: chain.createdAt ?? null,
    finishedAt: finishedAt ?? chain.finishedAt ?? null,
    estimateFinishAt: estimateFinishAt ?? null,
    updatedAt: chain.updatedAt,
    // Where the current session stands between "working" and "handed off".
    wrapupAt: chain.wrapupAt ?? null,
    readyAt: chain.readyAt ?? null,
    handoffPending: chain.pendingHandoff !== null && chain.pendingHandoff !== undefined,
    lastError: chain.lastError,
    ...(typeof chain.planningNote === 'string' && chain.planningNote.length > 0 ? { planningNote: chain.planningNote } : {}),
    blocker: chain.blocker ?? null,
    pausedBy: chain.pausedBy ?? null,
    pauseReason: chain.pauseReason ?? null,
    // How much of the finished work is actually proven: a feature that only reached its
    // error paths still counts as done, but the panel and status must show the gap.
    coveragePartial: progress?.partial ?? 0,
    // `cluster` chains plan first and wait for a human to confirm the parallel launch.
    mode: chain.mode ?? 'relay',
    // While the plugin launches the plan by itself (`maybeAutoLaunch`) nobody is asked to.
    launchPending: chain.status === 'planning' && Array.isArray(chain.launchPlan?.groups) && chain.launchPlan.launchedAt === undefined && chain.launchPlan.auto?.status !== 'running',
    // A head that is running but has not touched the truth source for a while is
    // either inside one long command or stuck; status alone cannot tell them apart.
    stall,
    // Paths another chain in the same workspace is also working on.
    conflicts,
    // Background jobs the head started and still runs: a session that hands a
    // long command to a job ends its turn and reports `idle` while work goes on.
    jobs,
    // Sealed truth files changed outside the plugin; the chain stands still until a human decides.
    tamper,
    // The independent review of a finished chain, and whether it ran at all.
    review: chain.review ?? null,
    // GitHub #96: passes held on other sessions' uncommitted work, run again once those files change.
    heldPasses: Object.entries(chain.heldPasses ?? {}).map(([id, entry]) => ({ id, files: entry.files, sessionId: entry.sessionId })),
    // GitHub #127 8: features the head put off, and for what; 13: words that wait for a session's turn to end.
    holds: Object.entries(chain.holds ?? {}).map(([id, entry]) => ({ id, ...entry })),
    notesWaiting: (chain.untold ?? []).filter(item => item.from !== undefined).map(item => ({ to: item.to, from: item.from, at: item.at })),
    // GitHub #95: delegations waiting for a background session place, first in first.
    delegationQueue: queue ?? (chain.delegationQueue ?? []).map((entry, index) => ({ position: index + 1, features: entry.features, at: entry.at })),
  }
}

/**
 * Canonical form of a feature scope path, so the spellings a model mixes compare equal:
 * forward slashes, no empty or `.` segments, `..` resolved against the previous segment, lower case.
 * A relative path is resolved against the working directory first; the result is relative to that directory
 * when it ends up inside it, and `/`-rooted otherwise, so a location outside never equals a relative one.
 * @param {string} path - path or directory prefix from a feature's `files`.
 * @param {string} [cwd] - the chain's working directory.
 * @returns {string} comparable path; empty for the working directory itself.
 */
function scopePath(path, cwd) {
  const resolve = (value, base) => {
    const text = String(value).replace(/\\/g, '/')
    const absolute = text.startsWith('/') || /^[a-zA-Z]:/.test(text)
    const segments = []
    for (const segment of [...(absolute ? [] : base), ...text.split('/')]) {
      if (segment === '' || segment === '.') continue
      if (segment === '..' && segments.length > 0 && segments[segments.length - 1] !== '..') segments.pop()
      else segments.push(segment)
    }
    return segments
  }
  const hasCwd = typeof cwd === 'string' && cwd.length > 0
  const base = hasCwd ? resolve(cwd, []).map(segment => segment.toLowerCase()) : []
  const list = resolve(path, base)
  // The boundary matters: `proj2/x` is not under `proj`.
  if (hasCwd && base.length <= list.length && base.every((segment, index) => list[index].toLowerCase() === segment)) {
    return list.slice(base.length).join('/').toLowerCase()
  }
  const absolute = /^[/\\]/.test(String(path)) || /^[a-zA-Z]:/.test(String(path))
  if (hasCwd || absolute) return `/${list.join('/')}`.toLowerCase()
  return list.join('/').toLowerCase()
}

/**
 * The covering path when two scope lists meet: a path equal on both sides, or a directory that holds one from the other.
 * @param {Array<string>} left - canonical paths of one feature.
 * @param {Array<string>} right - canonical paths of the other.
 * @returns {string|undefined} the covering path, or undefined when the scopes are apart.
 */
export function overlapPath(left, right) {
  for (const a of left) {
    for (const b of right) {
      // An empty path is the working directory, which holds everything.
      if (a === b || a === '' || b.startsWith(`${a}/`)) return a
      if (b === '' || a.startsWith(`${b}/`)) return b
    }
  }
  return undefined
}

/**
 * Comparable form of a workspace path, so two chains count as sharing one
 * workspace across slash direction and trailing separators.
 * @param {string} cwd - the chain's working directory.
 * @returns {string|null} the key, or null when the directory is unknown.
 */
export function workspaceKey(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) return null
  return cwd.replace(/\\/g, '/').replace(/\/+$/u, '').toLowerCase()
}

/**
 * The paths one chain's unfinished features claim.
 * A feature that already passes is done work, and a feature without `files`
 * claims nothing, so neither can collide with another chain.
 * @param {{ features?: Array<object> }|undefined} document - features document.
 * @param {string} cwd - the chain's working directory, to resolve relative scopes.
 * @returns {Array<{ id: string, paths: Array<string> }>} claims.
 */
export function claimsOf(document, cwd) {
  const claims = []
  for (const feature of document?.features ?? []) {
    if (feature.passes === true) continue
    const files = Array.isArray(feature.files) ? feature.files : []
    if (files.length === 0) continue
    claims.push({ id: feature.id, paths: files.map(file => scopePath(file, cwd)) })
  }
  return claims
}

/**
 * Where a proposed cluster launch would put two sessions on the same files.
 * Different `shared` groups collide: they work in one directory at the same time. A shared group also
 * collides with the work the planning session keeps, compared as one pseudo group `main`: the features of
 * `worktree` groups (not opened in this version) and the ungrouped features that are neither passing nor
 * delegated. Features inside one group run in order and cannot collide. A feature without `files` could touch
 * anything, so a scopeless feature in a shared group is reported as an unknown scope (`main` is not).
 * @param {{ features: Array<{ id: string, files?: Array<string>, passes?: boolean, assignedSessionId?: string|null }> }} document - normalized features.
 * @param {Array<{ id: string, isolation: string, features: Array<string> }>} groups - validated groups.
 * @param {string} [cwd] - the chain's working directory, to read absolute scope paths against.
 * @returns {Array<object>} conflicts: `overlap` (path equal or one a directory prefix of the other; `path` is the
 *   covering one) once per feature pair, and `unknown-scope` per scopeless feature in a shared group.
 */
export function clusterConflicts(document, groups, cwd) {
  const byId = new Map(document.features.map(feature => [feature.id, feature]))
  const scopes = new Map(document.features.map(feature => [feature.id, (feature.files ?? []).map(file => scopePath(file, cwd))]))
  const scopeOf = id => scopes.get(id) ?? []
  const shared = groups.filter(group => group.isolation === 'shared')
  const grouped = new Set(groups.flatMap(group => group.features))
  const kept = [
    ...groups.filter(group => group.isolation === 'worktree').flatMap(group => group.features),
    ...document.features
      .filter(feature => !grouped.has(feature.id) && !feature.passes
        && (typeof feature.assignedSessionId !== 'string' || feature.assignedSessionId.length === 0))
      .map(feature => feature.id),
  ]
  const conflicts = []
  const others = [...shared.map(group => ({ id: group.id, features: group.features })), { id: 'main', features: kept }]
  for (let a = 0; a < shared.length; a += 1) {
    for (let b = a + 1; b < others.length; b += 1) {
      for (const idA of shared[a].features) {
        for (const idB of others[b].features) {
          const path = overlapPath(scopeOf(idA), scopeOf(idB))
          if (path !== undefined) conflicts.push({ kind: 'overlap', groups: [shared[a].id, others[b].id], features: [idA, idB], path })
        }
      }
    }
  }
  for (const group of shared) {
    for (const id of group.features) {
      const files = byId.get(id)?.files
      if (!Array.isArray(files) || files.length === 0) conflicts.push({ kind: 'unknown-scope', groups: [group.id], features: [id] })
    }
  }
  return conflicts
}

// codex-relay: the blocker a conflicting worktree merge records starts with this, so a later clean merge can clear exactly it.
export const MERGE_CONFLICT_PREFIX = 'worktree merge conflict:'
/**
 * OPT20: what a HANDOFF state block lacks of the two things the next session cannot work without: the next action
 * and how to verify. Matched loosely, in English or Chinese, on the block's text.
 * @param {string} text - HANDOFF.md.
 * @returns {Array<string>} 'next action' and/or 'verification', empty when both are there.
 */
function stateBlockLacks(text, allPass = false, planning = false) {
  const body = /<!--\s*relay:state\s*-->([\s\S]*?)(?:<!--\s*\/relay:state\s*-->|$)/.exec(text)?.[1] ?? ''
  // OPT29: a keyword counts only on a line that says something after it; the initializer prompt's unfilled template
  // line ("done / next action / verification commands / traps") does not.
  const lines = body.split(/\r?\n/).filter(line => !/next action \/ verification commands/i.test(line))
  const said = keyword => lines.some((line) => {
    const at = line.search(keyword)
    return at >= 0 && (line.slice(at).replace(keyword, '').match(/[\p{L}\p{N}]/gu) ?? []).length >= 3
  })
  const lacks = []
  // With every feature passing, what is left is finishing; the brief need not name a next feature.
  if (!allPass && !said(/\bnext\b|下一步|接下来|待办/i)) lacks.push('next action')
  // GitHub #108: a planning session hands on a plan, before any command exists to verify work with.
  if (!planning && !said(/verif\w*|\btests?\b|验证|测试|检查命令/i)) lacks.push('verification')
  return lacks
}
/**
 * OPT28: acceptance items too vague to judge ("works", "handles errors"): no concrete token (a number, a quote, a path,
 * a call, a comparison) and either a stock phrase or only a few words. A hint, never a refusal: a short item can be exact.
 * @param {Array<object>} features - features to look at.
 * @returns {Array<{ id: string, item: string }>} the vague items, at most 10.
 */
export function vagueAcceptance(features) {
  const STOCK = /^(it |should |must )?(works?|working|is correct|correctly|handles? (all )?(errors?|edge cases)|is (done|complete|implemented)|no (bugs|errors)|as expected|properly|正常|正确|没问题|完成|可用|符合预期|处理(好)?(错误|异常|边界))[.。!！]?$/i
  const CONCRETE = /[0-9"'`「」“”/\\()=<>→:：]|->|\b[A-Z]{2,}\b/
  const out = []
  for (const feature of features ?? []) {
    for (const raw of Array.isArray(feature?.acceptance) ? feature.acceptance : []) {
      const item = String(raw ?? '').trim()
      if (item.length === 0 || CONCRETE.test(item)) continue
      const words = item.split(/\s+/).length
      const cjk = (item.match(/[\u4e00-\u9fff]/g) ?? []).length
      if (STOCK.test(item) || (cjk === 0 ? words < 4 : cjk < 6)) out.push({ id: String(feature.id), item })
    }
  }
  return out.slice(0, 10)
}

/** OPT22: paths of test files: a test folder, or a *.test / *.spec / *_test file. */
export const GUARD_FILE = /(^|\/)(tests?|__tests__|spec|specs)\/|\.(test|spec)\.[a-z0-9]+$|_test\.[a-z0-9]+$/i
/** OPT19: a command the finish gate runs and waits on: a feature's or verifyFull, not only an upkeep one. */
export function isGateCommand(entry) {
  return entry.features.length > 0 || entry.full === true
}
/** GitHub #106: the most CI steps no local command runs that a finish keeps for the acceptance. */
export const CI_GAPS_MAX = 20
/** OPT19: the upkeep commands the plugin runs at every wrap-up, with the approval use each is recorded under. */
export const UPKEEP_COMMANDS = Object.freeze([['statusCheck', '@status'], ['verifyFast', '@fast']])
/** OPT19: the last lines of an upkeep run, enough for counts and failures. */
export function upkeepTail(run) {
  const text = String(run.outputTail ?? '').trim()
  return text.split(/\r?\n/).slice(-15).join('\n').slice(-1500)
}
/** OPT11: how long one feature review may take before the next one opens; the final review still judges the feature. */
export const FEATURE_REVIEW_TIMEOUT_MS = 20 * 60_000
/** GitHub #19: how often a feature review that found every session place taken tries again. */
export const FEATURE_REVIEW_RETRY_MS = 30_000
/** claude-longtask-relay #129: a command that waited this long for room is asked again whether it may run. */
const WAITED_MS = 1000

/** GitHub #85: an open refused because every background session place is taken (maxConcurrentSessions); it is waited out, not failed. */
export function isSlotRefusal(error) {
  return /maxConcurrentSessions/.test(error instanceof Error ? error.message : String(error))
}
const isFolder = (path) => { try { return statSync(path).isDirectory() } catch { return false } }

/** GitHub #105: on a finish's answer, the accepted reduced coverage and where each unverified rest goes. */
const restsOf = (document) => {
  const rests = acceptedRests(document)
  return rests.length === 0 ? {} : { acceptedPartialCoverage: rests }
}
/** OPT5: told to a session whose pass was recorded as smoke coverage. */
/** Review of 1.15.0 (M31): why a text-only verify is capped. */
const TEXT_ONLY_CAP_NOTE = 'text-only: recorded as smoke coverage: its verify only reads file text (grep, a search for a word), so it proves the text is there, not that the code works. Give rest for what it leaves out, propose a command that runs the code (features[].verify), or a human accepts the coverage in the panel.'
const COVERAGE_CAP_NOTE = 'recorded as smoke coverage (self-proof): its verify only runs a truth-source script that calls no test or build, so it proves the claim, not the code. Propose a command that exercises the feature (features[].verify), or a human accepts the coverage in the panel.'

/**
 * Clock slack for the legacy freshness check, in milliseconds.
 * A file's mtime comes from the filesystem clock and can read a few
 * milliseconds earlier than a `Date` taken before the write.
 */
const HANDOFF_MTIME_SLACK_MS = 1000

/**
 * Fingerprint of a handoff brief's content.
 * Line endings and outer whitespace are ignored, so a checkout that rewrites
 * line endings does not look like a session rewriting the brief.
 * @param {unknown} text - brief text.
 * @returns {string} sha256 hex digest.
 */
function handoffHash(text) {
  // K15: the block the plugin refreshes on its own is not the session's writing.
  return createHash('sha256').update(String(text ?? '').replace(HANDOFF_AUTO_RE, '').replace(/\r\n/g, '\n').trim()).digest('hex')
}

/**
 * Read once more after a failure: on Windows a reader can meet the instant a writer replaces the file.
 * @template T
 * @param {() => T} read - the read.
 * @returns {T} what the read returned.
 */
export function readAgainOnce(read) {
  try {
    return read()
  } catch {
    return read()
  }
}

/**
 * Fingerprint of a small file's content, for change detection.
 * A file time is not enough: two writes inside one tick of the filesystem
 * clock carry the same mtime, so a changed file can look untouched.
 * @param {string} file - absolute path.
 * @returns {string} sha256 hex digest, or `0` when the file cannot be read.
 */
export function contentStamp(file) {
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex')
  } catch {
    return '0'
  }
}

/**
 * M44: the version of a changed truth file the pane shows beside its diff (tamperDetail `diskSha256`); adopting checks
 * the human saw the file as it is now.
 * @param {string|null} text - the file on disk, or null when it is gone.
 * @returns {string|null} sha256 hex digest, or null for a missing file.
 */
export function diskSeen(text) {
  return typeof text === 'string' ? createHash('sha256').update(text).digest('hex') : null
}

/**
 * M44: the version of a ruling the pane shows (`seen` on each ruling of chainDetail); deciding checks it is still that.
 * @param {{ summary?: string, ifWrong?: string, userVisible?: boolean }} ruling - the ruling.
 * @returns {string} a short digest of what the human reads.
 */
export function rulingSeen(ruling) {
  return createHash('sha256').update(JSON.stringify([ruling?.summary ?? '', ruling?.ifWrong ?? '', ruling?.userVisible === true])).digest('hex').slice(0, 16)
}

/** Prefix that marks a blocker as owned by a blocked goal, not by the model. */
export const GOAL_BLOCKER_PREFIX = 'goal blocked:'

/**
 * GitHub #61: what an option may do when the human picks it, beside answering: the actions the panel's own buttons
 * take, done with the human's press. Null for anything else.
 * @param {unknown} does - an option's `does`.
 * @returns {{ acceptCoverage: string }|{ waiveVerifyFull: string }|null} the action.
 */
export function optionAction(does) {
  if (does === null || typeof does !== 'object' || Array.isArray(does) || Object.keys(does).length !== 1) return null
  if (typeof does.acceptCoverage === 'string' && does.acceptCoverage.trim() !== '') return { acceptCoverage: does.acceptCoverage.trim() }
  if (typeof does.waiveVerifyFull === 'string' && does.waiveVerifyFull.trim() !== '') return { waiveVerifyFull: does.waiveVerifyFull.trim().slice(0, 300) }
  return null
}

/** The choices a blocker offers, as reported: a text, or `{ label, does }` (GitHub #61); null when fewer than 2. */
function optionEntries(blocker) {
  const entries = (Array.isArray(blocker?.options) ? blocker.options : []).map((option) => {
    // A stored option already carries the plugin's words after its label (up to 300 + ~330 characters): read whole.
    if (typeof option === 'string') return option.trim().length > 0 ? { label: option.trim().slice(0, 700), does: null } : null
    const label = typeof option?.label === 'string' ? option.label.trim().slice(0, 300) : ''
    return label.length > 0 ? { label, does: optionAction(option.does) } : null
  }).filter(Boolean)
  return entries.length >= 2 ? entries.slice(0, 4) : null
}

/** What the plugin adds after an option's label: what pressing it does, in the plugin's words, not the session's. */
const actionSuffix = does => (does === null ? '' : 'acceptCoverage' in does ? `（按下即接受 ${does.acceptCoverage} 的部分覆盖）` : `（按下即豁免整体验证一次，理由：${does.waiveVerifyFull}）`)

/** The choices a blocker offers the human (2 to 4 short texts, with what a press does), or null when it offers none. */
export function blockerOptions(blocker) {
  return optionEntries(blocker)?.map(entry => `${entry.label}${actionSuffix(entry.does)}`) ?? null
}

/**
 * The option the session recommends, with why: the human mostly takes it, and with the reason in front of them they see
 * at once when not to. Null when the blocker offers no options or names none.
 * @param {object|null|undefined} blocker - the blocker as reported (`recommend.option` from 1) or stored (`recommend.index` from 0).
 * @returns {{ index: number, why: string }|null} the recommendation, index from 0.
 */
export function blockerRecommend(blocker) {
  const count = optionEntries(blocker)?.length ?? 0
  const given = blocker?.recommend
  if (count === 0 || given === null || typeof given !== 'object') return null
  const index = Number.isInteger(given.index) ? given.index : Number.isInteger(given.option) ? given.option - 1 : -1
  const why = typeof given.why === 'string' ? given.why.trim().slice(0, 300) : ''
  return index >= 0 && index < count && why.length > 0 ? { index, why } : null
}

/** GitHub #61: per option, what a press does (null: it only answers), or null when no option does anything. */
export function blockerOptionActions(blocker) {
  const actions = optionEntries(blocker)?.map(entry => entry.does) ?? null
  return actions !== null && actions.some(action => action !== null) ? actions : null
}

const clipWords = text => (typeof text === 'string' && text.trim() !== '' ? text.trim().slice(0, 300) : 'authorize what the blocker asks')
/**
 * GitHub #53: the sentence the user must say in the session itself, for an action the permission check stopped: a pick
 * in the pane or the bot reaches the session as the plugin's message, not the user's own words, and authorizes nothing.
 * @param {object|null|undefined} blocker - the blocker as reported or stored.
 * @returns {string|null} the sentence, or null when a pick or a clear in the pane answers the blocker.
 */
export function blockerUserWords(blocker) {
  const words = typeof blocker?.userWords === 'string' ? blocker.userWords.trim().slice(0, 300) : ''
  return words === '' ? null : words
}

/** Whether a blocker record is the mirror of a blocked goal. */
function isGoalOwnedBlocker(blocker) {
  return blocker !== null && blocker !== undefined
    && blocker.kind === 'external'
    && typeof blocker.action === 'string'
    && blocker.action.startsWith(GOAL_BLOCKER_PREFIX)
}

/**
 * GitHub #82 C1: the patch that hands a reopened feature back to the chain when the worker it was assigned to is gone
 * (retired, or never in the chain): its head picks it up instead of nobody.
 * @param {object} chain - chain record.
 * @param {object} feature - the feature.
 * @returns {object} `{ assignedSessionId: null }` or nothing.
 */
export function releaseIfOwnerGone(chain, feature) {
  if (typeof feature?.assignedSessionId !== 'string') return {}
  const owner = chain.sessions.find(session => session.sessionId === feature.assignedSessionId)
  return owner === undefined || (owner.retiredAt !== null && owner.retiredAt !== undefined) ? { assignedSessionId: null } : {}
}
/** GitHub #82 E-F4: how the blocker of a reached handoff limit begins, so raising the limit clears that one only. */
export const HANDOFF_LIMIT_ACTION = 'raise maxHandoffs above'

/**
 * GitHub #127 12: a feature's notes with one more, after a line that says who wrote it and when. A note sent whole again
 * (the notes as read, and more) adds only what is new.
 * @param {string} notes - the notes as they are.
 * @param {string} note - what the session sent.
 * @param {string} who - head, or worker and its id.
 * @returns {string} the notes to keep.
 */
export function joinNote(notes, note, who) {
  // A session often sends back what it read, with its own added: the lines it starts with that stand already.
  const own = notes.split('\n')
  const lines = note.split('\n')
  let same = 0
  while (notes.length > 0 && same < lines.length && lines[same] === own[same]) same += 1
  const text = (notes.length > 0 && note.startsWith(notes) ? note.slice(notes.length) : lines.slice(same).join('\n')).trim()
  if (text.length === 0 || notes.endsWith(`] ${text}`)) return notes
  // Its running note, longer than the last time: that line grows.
  const last = notes.lastIndexOf(`[${who} `)
  const rest = notes.slice(Math.max(0, last))
  const grows = last >= 0 && !/\n\[(head|worker \S+) \d{4}-/.test(rest) && text.startsWith(rest.slice(rest.indexOf('] ') + 2))
  const before = grows ? notes.slice(0, last).trimEnd() : notes
  return `${before}${before.length > 0 ? '\n' : ''}[${who} ${new Date().toISOString().slice(0, 16)}] ${text}`
}

/** Process-local per-session supervisor state. */
function newStats() {
  return {
    compactions: 0,
    wrapupSentAt: 0,
    lastEvaluatedAt: 0,
    peakRatio: 0,
    ready: false,
    blocked: false,
    /** When this session last produced an event (a message, tool call, or job). */
    lastEventAt: 0,
    /** Whether the durable compaction count was read into this counter. */
    hydrated: false,
    /** Whether the goal re-arm was already attempted for this session load. */
    rearmChecked: false,
  }
}

/** The relay engine. */
/** K14: minutes between nudges to a head that made no progress since the last one, by how many came before. */
export const CONTINUE_BACKOFF_MINUTES = [1, 2, 5, 15]

/** H07: model failures waiting does not fix (the account's balance, its credentials); DSH's failure codes. */
const DRIVER_FATAL_CODES = new Set(['AUTH', 'QUOTA', 'ACCOUNT_QUOTA', 'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_TOKEN_INVALID', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL'])
/** H07: turns in a row a model error may end before a human is asked; each waits one more step of the backoff. */
export const DRIVER_ERROR_RETRIES = CONTINUE_BACKOFF_MINUTES.length
/** H07: goals a session may mark complete in a row, with no feature passing between, before a human is asked. */
export const GOAL_COMPLETE_REBUILDS = 3
/** H07: times a worker's goal gets goalRoundsPerHandoff more rounds in a row, with none of its features passing between. */
export const WORKER_ROUND_EXTENSIONS = 2

/** K21: how long a merge press waits for another operation to let go of the chain. */
export const MERGE_WAIT_MS = 60_000

/** K22: minutes an operation may hold a chain before the hold is reported as stuck. */
const BUSY_STUCK_MINUTES = 10

/** Milliseconds between two persisted usage samples of a busy session. */
const USAGE_FLUSH_MS = 5000
/** M21: the handoff line stays at most this share of the host's compaction line (a step can add a large tool result). */
const HOST_COMPACT_MARGIN = 0.9

/** K22: the chains an operation holds, with when it took each, so a hold that never ends can be told and reported. */
class BusyChains extends Set {
  constructor() {
    super()
    this.since = new Map()
    this.reported = new Set()
  }

  /** @param {string} chainId - chain. @param {string} [label] - K37: what holds it, for refusals and relay_status. */
  add(chainId, label) {
    if (!this.has(chainId)) this.since.set(chainId, Date.now())
    if (label !== undefined) (this.labels ??= new Map()).set(chainId, label)
    this.onChange?.()
    return super.add(chainId)
  }

  /** K37: what holds the chain, or null. */
  labelOf(chainId) {
    return this.has(chainId) ? this.labels?.get(chainId) ?? 'busy' : null
  }

  delete(chainId) {
    this.labels?.delete(chainId)
    this.onChange?.()
    this.since.delete(chainId)
    this.reported.delete(chainId)
    return super.delete(chainId)
  }

  /** Whole minutes the chain has been held; 0 when it is free. */
  heldMinutes(chainId) {
    const at = this.since.get(chainId)
    return at === undefined ? 0 : Math.floor((Date.now() - at) / 60_000)
  }

  /** ` (held for N minutes)` for a refusal message, once the hold has lasted a minute. */
  heldNote(chainId) {
    const minutes = this.heldMinutes(chainId)
    const label = this.labels?.get(chainId)
    return (label === undefined ? '' : ` (${label})`) + (minutes >= 1 ? ` (held for ${minutes} minutes${minutes >= BUSY_STUCK_MINUTES ? '; it may be stuck: a human can look at it in the relay panel and restart DSH, which cuts off what every chain is running' : ''})` : '')
  }
}

export class RelayEngine {
  /**
   * @param {object} ctx - plugin context.
   * @param {object} config - resolved config.
   * @param {{ chainIndex?: ChainIndex, trashIndex?: ChainTrashIndex, fingerprints?: object }} [options] - test seams.
   */
  constructor(ctx, config, options = {}) {
    this.ctx = ctx
    this.config = config
    /** GitHub #43: a review fault from before this process (Host restarted, perhaps on a reinstalled plugin) is not shown. */
    this.startedAt = new Date().toISOString()
    /** #121 M1: what this process runs as ({ plugin }), for the audit; an engine without one notes no context. */
    this.runsAs = options.runsAs
    /** #121 M1: chain id → the context its audit last noted; chain and session id → its model: each is written when it changes. */
    this.notedContext = new Map()
    this.notedModels = new Map()
    /** @type {Map<string, ChainStore>} */
    this.stores = new Map()
    /** Chain records read during withSharedChainReads, by truth directory and chain id; null outside it. */
    this.chainReads = null
    /** @type {Map<string, { chainId: string, truthDir: string }>} */
    this.members = new Map()
    /** Sessions this process created whose first event has not arrived yet. @type {Set<string>} */
    this.freshSessions = new Set()
    /** @type {Map<string, ReturnType<typeof newStats>>} */
    this.stats = new Map()
    /** M17: running sessions whose goal this plugin paused; their next turn end is not a human interrupt. @type {Set<string>} */
    this.relayPausing = new Set()
    /**
     * Last event time for sessions that are not known chain members yet (a
     * reloaded head is located lazily). Bounded so the per-event hook cannot
     * grow a record for every unrelated session in the Host forever.
     * @type {Map<string, number>}
     */
    this.recentActivity = new Map()
    /** Sessions currently inside `evaluate`. @type {Set<string>} */
    this.busyAgents = new Set()
    /** Pending re-evaluations keyed by session id. @type {Map<string, { handle: object, due: number }>} */
    this.timers = new Map()
    /** H05: loads of a chain's sessions under way, keyed by session id. @type {Map<string, Promise<{ ok: boolean, reason?: string }>>} */
    this.revivals = new Map()
    /** Sessions already known not to belong to any chain, so locate skips the scan. @type {Set<string>} */
    this.misses = new Set()
    /**
     * GitHub #122: heads a handoff is opening. The brief goes out before the head is on the chain record (a failed
     * prompt must retry cleanly), and its first query asks for the chain's cost cap by then.
     * @type {Map<string, { chainId: string, store: ChainStore }>}
     */
    this.openingHeads = new Map()
    /** claude-longtask-relay #129: verify commands of every chain, and heavy work of sessions, start as this computer has room for them. */
    this.gate = options.gate ?? new MachineGate()
    /** P8: locks sessions take before heavy work; a waiter is told when the lock is theirs. */
    this.locks = new RelayLocks({
      gate: this.gate,
      path: options.locksPath,
      warn: message => this.warn(message),
      // GitHub #82 E-F11: a waiter whose turn came while memory was short is told, not left waiting.
      short: (sessionId, lock) => {
        // P22: through the M19 guard, so a session a person stopped is not woken by it.
        this.notifySession(sessionId, `<relay_lock_short>\nThe lock "${lock.name}" (${lock.scope}) came to you, but only ${lock.freeGb} GB of memory is free and you asked for ${lock.minFreeMemoryGb} GB: you left its queue. Do other work and acquire it again later.\n</relay_lock_short>`)
      },
      alive: sessionId => this.ctx.get('agents')?.get(sessionId) !== undefined,
      // Review of 1.15.0 (H15): holders and waiters carry the relayd they belong to; another live relayd's sessions keep theirs.
      owner: () => ({ pid: process.pid, instance: this.claims.instance }),
      ownerLive: holderLive,
      log: (kind, sessionId, detail) => this.recordLock(kind, sessionId, detail),
      grant: (sessionId, lock) => {
        this.notifySession(sessionId, `<relay_lock_granted>\nThe lock "${lock.name}" (${lock.scope}) is yours until ${lock.expiresAt}. Do the heavy work now, renew with relay_lock action=acquire if it takes longer, and release it with relay_lock action=release as soon as you are done.\n</relay_lock_granted>`)
      },
    })
    /** Last `status()` payload and the file signature it was built from. */
    this.statusCache = null
    /** Chains an operation holds (a handoff, a worker opening, a group launch, merge or cleanup). @type {BusyChains} */
    this.busyChains = new BusyChains()
    // K37: relay_status shows what holds a chain; a hold that starts or ends changes no file the cache keys on.
    this.busyChains.onChange = () => { this.statusCache = null }
    /** Chains inside a finish: their head must not hand off while the commands run. @type {Set<string>} */
    this.finishingChains = new Set()
    /** GitHub #82 C8: chains whose plan this Host is launching by itself now. @type {Set<string>} */
    this.autoLaunching = new Set()
    /** GitHub #17: chain id → the final run's step ({ done, total, command }). */
    this.finishProgress = new Map()
    /** EFF1: chain id → the commands its last final run passed, with the workspace fingerprint they passed at. */
    this.finalPasses = new Map()
    /** GitHub #129: chains whose copies lacked something the workspace has: their final runs stay in the workspace. @type {Set<string>} */
    this.copiesUnfit = new Set()
    /** Where the copies that exist are noted, so the next relayd removes what this one leaves (engine-copies.js). */
    this.copiesPath = options.copiesPath
    // Not from 0: an instance before this one (a reload) may still be deleting its copies.
    this.copyNumber = Date.now() % 1_000_000
    this.unloaded = false
    this.sweepCopies()
    /** GitHub #57: chain id → its last failed verifyFull ({ command, fingerprint, timeoutSeconds, timedOut, at }), until a run passes. */
    this.fullFailures = new Map()
    /**
     * Chain id → the writes that failed and were only logged ({ at, count, whats, reason }), until a human dismisses
     * them in the panel. In memory: a full disk that refused them would refuse this too.
     * @type {Map<string, { at: string, count: number, whats: string[], reason: string }>}
     */
    this.writeFaults = new Map()
    /** The last queued pass of settleMergedGroups, by chain: passes run one after another, two at once race on the same worktree (L33). @type {Map<string, Promise<void>>} */
    this.settlingChains = new Map()
    /** K37 / K39: folders of cleaned groups being deleted off the lock, and those already said to be stuck. */
    this.droppingFolders = new Map()
    // K40: per chain, the features a session reported done that wait for a human's answer (verify_unapproved /
    // verify_proposed); nudging their session to go on with them only repeats the refusal.
    this.awaitingHuman = new Map()
    // GitHub #27: the chains whose mapping review this process is running (its timer and reviewer live here).
    this.mappingRuns = new Set()
    // GitHub #29: per chain, the approved commands whose scripts changed since and that the plugin was asked to run
    // (a checkpoint passes, a finish, a merge re-run): only these go back to the human; a script still being written
    // does not ask on every save.
    this.scriptAsks = new Map()
    /** Test seam: how a left folder is deleted. */
    this.removeFolder = folder => removeFolder(folder)
    this.leftoverNoted = new Set()
    /** Cross-lifetime chain index. */
    this.chainIndex = options.chainIndex ?? ChainIndex.default()
    /** Review of 1.15.0 (H15): which chains this process drives; another DSH on the same data only reads the rest. */
    this.claims = new ChainClaims(options.ownersDir ?? join(relayHome(), 'owners'))
    this.claimWatch = setInterval(() => this.adoptOrphanedChains(), CLAIM_WATCH.ms)
    this.claimWatch.unref?.()
    /** Cross-lifetime tombstones for chains moved to a workspace's `.trash`. */
    this.trashIndex = options.trashIndex ?? ChainTrashIndex.default()
    /** Host-level frozen feature lists. */
    this.fingerprints = options.fingerprints ?? ChainFingerprints.default()
    /** Host-side copies of every chain's sealed truth files. */
    this.seals = options.seals ?? SealStore.default()
    // H15 / P36: the seals and the fingerprints of a chain another DSH holds are not written by this one.
    this.seals.fence = chainId => this.assertChainWritable(chainId)
    this.fingerprints.fence = chainId => this.assertChainWritable(chainId)
    /** GitHub #50: how the issues deferred source items point to stand, asked of GitHub in the background. */
    this.issueStates = options.issueStates ?? createIssueStates()
    /** GitHub #48: whether each workspace's commits reached its upstream, asked of git in the background. */
    this.pushStates = options.pushStates ?? createPushStates()
    this.guard = new TruthGuard(this.seals, {
      isFrozen: chainId => this.fingerprints.get(chainId) !== undefined,
      onTamper: (chainId, files, store) => this.handleTamper(chainId, files, store),
      onSealed: (chainId, store, detail) => {
        this.record(store, chainId, { kind: 'truth.sealed', actor: 'system', detail })
      },
      makeError: (code, message) => new RelayError(code, message),
      warn: message => this.warn(message),
      // H15 / P36: every write of a chain's store goes through the per-chain fence first.
      fence: chainId => this.assertChainWritable(chainId),
      // Review of 1.15.0 (M28): the shell sealed with an approval.
      shellOf: (chainId) => {
        try {
          return this.findChain(chainId).chain.verifyShell === 'pwsh' ? 'pwsh' : 'sh'
        } catch {
          return undefined
        }
      },
    })

    /** Runs one verify command; a test seam. */
    // KR10 (GitHub #82 V13): a command with a line break, however it was written (features.json by hand), is not run: a
    // shell would run its lines as separate commands, and the approval gate that once caught it is off by default.
    const run = options.runCommand ?? runVerifyCommand
    /** GitHub #88: per workspace directory, how many verify commands run in it now. @type {Map<string, number>} */
    this.commandsRunning = new Map()
    /** GitHub #83: finish failures this process already let stand once as a suspected change of environment. @type {Set<string>} */
    this.environmentSuspects = new Set()
    /** #129: the commands that failed beside others and passed alone. */
    this.aloneCommands = new AloneCommands({ path: options.alonePath, warn: message => this.warn(message) })
    /** The repository of each directory a command ran in. @type {Map<string, Promise<string>>} */
    const projects = new Map()
    const projectAt = (cwd) => {
      if (!projects.has(cwd)) projects.set(cwd, projectOf(cwd))
      return projects.get(cwd)
    }
    // `waitsOnly`: it only waits for something elsewhere (the remote gate) and takes no room here; `once`: a failure is
    // not run again alone; `mayRun`: why it may not run any more, asked again when it had to wait for room.
    this.runCommand = (command, { waitsOnly = false, once = false, keepFirst, mayRun, ...runOptions } = {}) => {
      const broken = lineBreakOf(command)
      if (broken === null) {
        const key = resolve(runOptions.cwd ?? '.')
        const asked = Date.now()
        const start = async () => {
          const refused = Date.now() - asked >= WAITED_MS ? mayRun?.() ?? null : null
          if (refused !== null) return { command, exitCode: null, signal: null, timedOut: false, durationMs: 0, at: new Date().toISOString(), head: null, by: 'plugin', outputTail: `[relay] not run: ${refused}` }
          // Counted while it runs, not while it waits for room: only then may it be what changed a file.
          this.commandsRunning.set(key, (this.commandsRunning.get(key) ?? 0) + 1)
          try {
            // GitHub #83: which relayd process ran it and where its temporary files went, so a finish can tell a
            // failure in another environment from a failure in the code.
            // Review of 1.15.0 (L08, L09): the host's subprocess service runs it when there is one; warnings go to the log.
            // M27: the command starts from a scrubbed environment; the names verifyPassEnv lists are handed on by name.
            const passed = Object.fromEntries((this.config.verifyPassEnv ?? []).filter(name => typeof process.env[name] === 'string').map(name => [name, process.env[name]]))
            const options = { subprocess: this.ctx.get('subprocess'), warn: message => this.warn(message), ...runOptions, env: { ...passed, ...runOptions.env } }
            if (this.config.verifySandbox === true) {
              // M27: under the chain head's sandbox policy (its session's mode and workspace), through the host's shell.
              const chain = runOptions.chain
              const session = typeof chain?.currentSessionId === 'string' ? this.ctx.get('agents')?.get(chain.currentSessionId)?.session : undefined
              let policy
              try { policy = this.ctx.get('sandboxPolicy')?.resolve?.(session === undefined ? {} : { session }) } catch { /* no policy: not run */ }
              options.sandbox = { shell: this.ctx.get('shell'), policy }
            } else if (process.platform === 'win32' && typeof runOptions.chain?.chainId === 'string' && this.verifyShellOf(runOptions.chain, command) === 'pwsh') {
              // Review of 1.15.0 (M28): the host's PowerShell, the shell of the model's pwsh tool.
              const program = this.ctx.get('shell')?.program
              options.pwsh = program?.dialect === 'pwsh' && typeof program.executable === 'string' ? program.executable : defaultPwsh()
            }
            return await run(command, options)
          } finally {
            const left = (this.commandsRunning.get(key) ?? 1) - 1
            if (left > 0) this.commandsRunning.set(key, left)
            else this.commandsRunning.delete(key)
          }
        }
        const ran = waitsOnly ? start() : projectAt(key).then(project => runOnMachine({ gate: this.gate, alone: this.aloneCommands, project, command, run: start, signal: runOptions.signal, final: noSpace, once, keepFirst }))
        return ran.then((record) => {
          if (record?.exitCode === 0 && typeof runOptions.chain?.chainId === 'string') this.noteGreen(runOptions.chain.chainId, command)
          return record !== null && typeof record === 'object' ? { ...record, pid: process.pid, tempRoot: tmpdir() } : record
        })
      }
      return Promise.resolve({ command, exitCode: null, timedOut: false, durationMs: 0, at: new Date().toISOString(), head: null, by: 'plugin', outputTail: `[relay] not run: the command has a line break at character ${broken.at}; write it on one line: ${broken.joined}` })
    }
    /** The verify work queued per chain, so runs in one workspace never overlap. @type {Map<string, Promise<unknown>>} */
    this.verifyQueues = new Map()
    /** Successful verify runs by worktree content fingerprint + cwd + command, so identical code is not verified twice. */
    this.verifyResultCache = new Map()
    /** #127: the round of the check after a merge that runs now, by chain. @type {Map<string, { promise: Promise<object>, outcome: object, command: string|null }>} */
    this.mergeChecks = new Map()
    /** OPT11: per chain, the feature reviews in line; and per review session, what its verdict resolves. */
    this.featureReviewQueues = new Map()
    /** Per chain, the feature review lane: running feature ids, queued jobs and its idle resolver. */
    this.featureReviewLanes = new Map()
    /** GitHub #123: chains whose groups are being merged for a feature that depends on them, and what was last said to stand in the way. */
    this.dependentMerges = new Set()
    /** Review of 1.15.0 (H04 3): chains asked for such a merge again while one ran; it runs once more after. */
    this.dependentMergesAgain = new Set()
    this.dependentMergeSaid = new Map()
    this.featureReviewWaits = new Map()
    /** Native subagent reviewers started under the live chain head, by session id: { activation, abort }. */
    this.reviewerActivations = new Map()
    /** GitHub #85: per `chainId\nhandoff` or `chainId\ngroup\nG2`, when it last found every session place taken. */
    this.slotWaiters = new Map()
    /** CR13: per chain, the handoff that waits for a session place: since when, why, and the head it leaves. */
    this.handoffWaits = new Map()
    /** GitHub #85: per chain, the timer that tries its groups waiting for a session place again. */
    this.groupSlotTimers = new Map()
    /** GitHub #95: per chain, the timer that tries its queued delegations again. */
    this.delegationTimers = new Map()
    /** GitHub #96: per chain, the timer that looks at its held passes again. */
    this.heldPassTimers = new Map()
    /** Per `chainId\nfeatureId`, how many of its feature reviews are in line or running: its coverage card waits for them. */
    this.featureReviewPending = new Map()
    /** Per session, relay notices held while it was busy; delivered together at the next idle. */
    this.pendingNotices = new Map()
    /** Session id → latest token projection sample waiting for the throttled disk write. @type {Map<string, {breakdown?: object, billing?: object}>} */
    this.pendingUsage = new Map()
    /** Pending timer handle for {@link RelayEngine#flushPendingUsage}. */
    this.usageFlushTimer = null
    /** Native jobs views by job id, kept current through the jobs event stream. @type {Map<string, {id: string, owner?: string, status?: string, label?: string}>} */
    this.jobsById = new Map()
    /** Whether the native jobs event stream is attached; without it jobsOf falls back to registry.list(). */
    this.jobsObserved = false
    this.jobsSeeded = false
    this.jobsCleanup = null
    /** OPT8: per chain, the merge probe in flight. */
    this.conflictProbes = new Map()
    /** Manual follow-up after a chain becomes done, triggered from the panel (config-gated). */
    this.aftercare = config.aftercareEnabled === true ? new AftercareTrigger(this, options.aftercare ?? {}) : null
  }

  /**
   * Give a store the seal check; every store this engine reads or writes goes through here.
   * @param {ChainStore} store - chain store.
   * @returns {ChainStore} the same store.
   */
  attach(store) {
    store.guard = this.guard
    store.reads = () => this.chainReads
    return store
  }

  /**
   * Log review (12-16): run `work`, which must not wait on anything, reading each chain from disk once.
   * @template T
   * @param {() => T} work - synchronous work.
   * @returns {T} what it returns.
   */
  withSharedChainReads(work) {
    if (this.chainReads != null) return work()
    this.chainReads = new Map()
    try {
      return work()
    } finally {
      this.chainReads = null
    }
  }

  /** Store for one truth directory, created on demand. */
  storeFor(truthDir) {
    let store = this.stores.get(truthDir)
    if (store === undefined) {
      store = this.attach(new ChainStore(truthDir))
      this.stores.set(truthDir, store)
    }
    return store
  }

  /**
   * React to a sealed truth file found changed on disk.
   * Nothing is written to the workspace: the changed files stay as evidence, and
   * the guard refuses every write until a human restores or adopts them. The
   * head's goal is paused so it stops sending rounds into a frozen chain.
   * @param {string} chainId - chain identity.
   * @param {Array<string>} files - files newly found changed.
   * @param {ChainStore} store - the store that found it.
   * @returns {void}
   */
  handleTamper(chainId, files, store) {
    this.statusCache = null
    const evidence = []
    try {
      const detail = this.guard.tamperDetail(chainId, store)
      for (const entry of detail?.files ?? []) {
        if (!files.includes(entry.file)) continue
        const sha = text => typeof text === 'string' ? createHash('sha256').update(text).digest('hex') : null
        // The guard compares JSON by sorted keys, not by layout or key order. Give the line summary the
        // same view on both sides, or a small edit reads as a whole-file rewrite whose first diff is key order.
        const diffLines = (file, text) => {
          if (typeof text !== 'string') return []
          if (file === 'relay.json' || file === 'features.json') {
            try {
              return JSON.stringify(JSON.parse(canonicalJson(JSON.parse(text))), null, 2).split('\n')
            } catch {
              /* unreadable JSON stays evidence as its raw lines */
            }
          }
          return text.split(/\r?\n/)
        }
        const a = diffLines(entry.file, entry.sealed)
        const b = diffLines(entry.file, entry.disk)
        let head = 0
        while (head < a.length && head < b.length && a[head] === b[head]) head += 1
        let tail = 0
        while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1
        const removed = a.slice(head, a.length - tail)
        const added = b.slice(head, b.length - tail)
        const clip = line => (line.length > 120 ? `${line.slice(0, 117)}...` : line)
        evidence.push({
          file: entry.file,
          state: entry.state,
          sealedSha256: sha(entry.sealed),
          diskSha256: sha(entry.disk),
          lines: { sealed: a.length, disk: b.length, removed: removed.length, added: added.length },
          firstDiff: removed.length > 0 || added.length > 0 ? { removed: clip(removed[0] ?? ''), added: clip(added[0] ?? '') } : null,
        })
      }
    } catch (error) {
      this.warn(`could not build the tamper evidence for ${chainId}: ${error instanceof Error ? error.message : String(error)}`)
    }
    // Review of 1.15.0 (P11): 'seal' is the seal file itself found damaged (SealStore.recover), not a truth file changed.
    const sealDamaged = files.includes('seal') ? this.guard.tamperOf(chainId)?.sealDamaged : undefined
    this.record(store, chainId, { kind: 'truth.tampered', actor: 'system', detail: { files, ...(evidence.length > 0 ? { evidence } : {}), ...(sealDamaged !== undefined ? { sealDamaged } : {}) } })
    this.warn(sealDamaged !== undefined
      ? `the seal of ${chainId} could not be read (kept as ${sealDamaged.kept ?? 'nothing: it could not be copied'}); ${sealDamaged.restored ? 'its last good copy was put back' : 'no good copy was left'}; the chain waits for a human`
      : `the truth source of ${chainId} was changed outside the plugin: ${files.join(', ')}`)
    let chain
    try {
      chain = store.readChain(chainId)
    } catch {
      return
    }
    if (chain === undefined) return
    this.clearChainTimers(chain)
    // H06: a tamper is found by whatever reads the chain, often a listener of a session event that DSH is publishing,
    // where it refuses a goal change; the goals are paused once that is over, and once more a moment later if refused.
    queueMicrotask(() => this.pauseTamperedGoals(chainId, store, 1))
  }

  /**
   * Pause the goal of every live session of a tampered chain: the head and the workers alike would only spend rounds on
   * writes that are refused. Kept with the seal, so a restore or an adopt resumes them.
   * @param {string} chainId - chain identity.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {number} retries - tries left after this one for goals that refused.
   * @returns {void}
   */
  pauseTamperedGoals(chainId, store, retries) {
    if (this.unloaded || this.guard.tamperOf(chainId) === null) return
    let chain
    try {
      chain = store.readChain(chainId)
    } catch {
      return
    }
    if (chain === undefined) return
    const goals = this.ctx.get('goals')
    if (typeof goals?.pause !== 'function') return
    const paused = []
    let refused = false
    for (const entry of chain.sessions) {
      if (entry.retiredAt !== null && entry.retiredAt !== undefined) continue
      const agent = this.ctx.get('agents')?.get(entry.sessionId)
      if (agent === undefined) continue
      try {
        const view = this.goalOf(agent)
        if (view === undefined || view.phase !== 'active') continue
        this.pauseGoalAsRelay(goals, agent, { id: view.id, revision: view.revision })
        paused.push({ sessionId: agent.id, goalId: view.id })
        this.record(store, chainId, { kind: 'goal.paused', actor: 'system', detail: { sessionId: agent.id, goalId: view.id, why: 'tampered' } })
      } catch (error) {
        refused = true
        this.warn(`could not pause the goal of ${entry.sessionId} on tampered chain ${chainId}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // Kept with the seal, not the chain record (which cannot be written now), so a reload still resumes them.
    if (paused.length > 0) {
      this.seals.update(chainId, (entry) => { entry.pausedGoals = [...(entry.pausedGoals ?? []), ...paused] })
    }
    if (refused && retries > 0) {
      const handle = setTimeout(() => this.pauseTamperedGoals(chainId, store, retries - 1), 1000)
      handle.unref?.()
    }
  }

  /**
   * Refuse an action on a chain whose truth source is tampered.
   * @param {object} chain - chain record.
   * @returns {void}
   */
  assertUntampered(chain) {
    this.guard.assertWritable(chain.chainId)
  }

  /**
   * A human's decision on a tampered truth source.
   * `restore` puts the sealed copies back; `adopt` accepts the files on disk as
   * the new sealed state after validating them. Either way the decision and the
   * reason are audited, and supervision restarts.
   * @param {{ chainId: string, action: 'restore'|'adopt', reason?: string }} input - decision.
   * @returns {{ chainId: string, action: string, files: Array<string>, status: string }} result.
   */
  resolveTamper({ chainId, action, reason }) {
    if (action !== 'restore' && action !== 'adopt') {
      throw new RelayError(RELAY_CODES.invalid, 'action must be restore or adopt')
    }
    const { chain, store } = this.findChain(chainId)
    const tamper = this.guard.tamperOf(chain.chainId)
    if (tamper === null) throw new RelayError(RELAY_CODES.invalid, `chain ${chain.chainId} has no unresolved tampering`)
    let files
    if (action === 'restore') {
      files = this.guard.restore(chain.chainId, store)
    } else {
      if (typeof reason !== 'string' || reason.trim().length === 0) {
        throw new RelayError(RELAY_CODES.invalid, 'adopting changed files needs a reason')
      }
      const paths = store.paths(chain.chainId)
      const accepted = {}
      for (const file of tamper.files) {
        if (file === 'relay.json') {
          let raw
          try {
            raw = JSON.parse(readFileSync(paths.chain, 'utf8'))
          } catch {
            throw new RelayError(RELAY_CODES.invalid, 'relay.json on disk is missing or not valid JSON; restore it instead')
          }
          const record = validateChainRecord(raw)
          if (record.chainId !== chain.chainId) throw new RelayError(RELAY_CODES.invalid, 'relay.json on disk names another chain')
          accepted.relay = record
        } else if (file === 'features.json') {
          let document
          try {
            document = store.readFeaturesUnguarded(chain.chainId)
          } catch (error) {
            throw new RelayError(RELAY_CODES.invalid, `features.json on disk cannot be adopted: ${error instanceof Error ? error.message : String(error)}`)
          }
          if (document === undefined) throw new RelayError(RELAY_CODES.invalid, 'features.json is missing on disk; restore it instead')
          accepted.features = document
        } else {
          let text
          try {
            text = readFileSync(file === 'PLAN.md' ? paths.plan : paths.spec, 'utf8')
          } catch {
            throw new RelayError(RELAY_CODES.invalid, `${file} is missing on disk; restore it instead`)
          }
          accepted[file === 'PLAN.md' ? 'plan' : 'spec'] = text
        }
      }
      files = this.guard.adopt(chain.chainId, accepted)
      // The adopted list is the new frozen contract.
      if (accepted.features !== undefined) this.updateFingerprint(chain, store)
    }
    this.statusCache = null
    this.record(store, chain.chainId, {
      kind: action === 'restore' ? 'truth.restored' : 'truth.adopted',
      actor: 'human',
      detail: { files, ...(action === 'adopt' ? { reason: reason.trim() } : {}) },
    })
    const current = store.readChain(chain.chainId)
    this.resumeTamperPausedGoal(current, store)
    this.restartSupervision(chain.chainId, store)
    // GitHub #124 1.3: a reviewer that ended meanwhile was not looked at.
    if (current !== undefined) for (const sessionId of openReviewers(current)) this.scheduleEvaluate(sessionId, 2000)
    // GitHub #124 7.3: one that ended meanwhile and is gone is opened again.
    void this.reopenLostReview(chain.chainId)
    return { chainId: chain.chainId, action, files, status: current?.status ?? chain.status, woken: this.wakeWorkers(chain.chainId, `tamper-${action}`) }
  }

  /**
   * Resume the head goal that tampering paused, once the chain may run again.
   * @param {object|undefined} chain - chain record after the decision.
   * @param {ChainStore} store - its store.
   * @returns {void}
   */
  resumeTamperPausedGoal(chain, store) {
    if (chain === undefined) return
    const markers = this.seals.get(chain.chainId)?.pausedGoals ?? []
    if (markers.length === 0) return
    this.seals.update(chain.chainId, (entry) => { entry.pausedGoals = [] })
    if (chain.status !== 'active') return
    const goals = this.ctx.get('goals')
    if (typeof goals?.resume !== 'function') return
    for (const marker of markers) {
      try {
        const agent = this.ctx.get('agents')?.get(marker.sessionId)
        const view = agent === undefined ? undefined : this.goalOf(agent)
        if (view === undefined || view.id !== marker.goalId || view.phase !== 'paused') continue
        this.clearUserInterrupt(agent.id, chain, store)
        goals.resume(agent, { id: view.id, revision: view.revision })
        this.record(store, chain.chainId, { kind: 'goal.resumed', actor: 'human', detail: { sessionId: agent.id, goalId: view.id } })
      } catch (error) {
        this.warn(`could not resume the goal of ${marker.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  /** Log through the host logger without throwing. */
  warn(message) {
    try {
      this.ctx.logger?.warn(`longtask-relay: ${message}`)
    } catch {
      /* the logger itself is optional during teardown */
    }
  }

  /** Log through the host logger without throwing. */
  info(message) {
    try {
      this.ctx.logger?.info?.(`longtask-relay: ${message}`)
    } catch {
      /* the logger itself is optional during teardown */
    }
  }

  /**
   * A write that failed and is only logged (a full disk refused the audit, say) is shown in the panel and the bot too,
   * until a human dismisses it: what it lost is not written anywhere else.
   * @param {string} chainId - chain identity.
   * @param {string} what - what was not written: audit, progress, final-passes, cost, review-state, verify-output.
   * @param {unknown} error - the failure.
   */
  noteWriteFault(chainId, what, error) {
    const reason = (error instanceof Error ? error.message : String(error)).slice(0, 300)
    const held = this.writeFaults.get(chainId)
    this.writeFaults.set(chainId, held === undefined
      ? { at: new Date().toISOString(), count: 1, whats: [what], reason }
      : { ...held, count: held.count + 1, whats: held.whats.includes(what) ? held.whats : [...held.whats, what], reason })
    this.statusCache = null
  }

  /**
   * GitHub #125 3: add lines to PROGRESS.md where the rest of the operation is written already: a file that cannot be
   * written is a write fault, and what must follow (the audit, the feature review) still does.
   * @param {import('./chain-store.js').ChainStore} store - chain store.
   * @param {string} chainId - chain identity.
   * @param {string} lines - text to add.
   */
  noteProgress(store, chainId, lines) {
    try {
      store.appendProgress(chainId, lines)
    } catch (error) {
      this.warn(`could not write to PROGRESS.md of ${chainId}: ${error instanceof Error ? error.message : String(error)}`)
      this.noteWriteFault(chainId, 'progress', error)
    }
  }

  /**
   * A human saw a chain's failed writes: the notice goes.
   * @param {{ chainId: string }} input -
   * @returns {{ ok: true, dismissed: boolean }}
   */
  dismissWriteFault({ chainId }) {
    const dismissed = this.writeFaults.delete(chainId)
    this.statusCache = null
    return { ok: true, dismissed }
  }

  /**
   * L04: where the follow-up of a finished chain stands, kept on the chain (`chain.aftercare`): the chain detail lists
   * its session, and a run that timed out, failed or was cut off is a to-do until dismissed. Advisory.
   * @param {string} chainId - the finished chain.
   * @param {object} patch - fields to set.
   * @param {boolean} [fresh] - a new run: the earlier record (and its dismissal) is replaced.
   * @param {'normal'|'deep'} [level] - which tier's record to update.
   */
  noteAftercare(chainId, patch, fresh = false, level = 'normal') {
    try {
      const { store } = this.findChain(chainId)
      const field = aftercareField(level)
      store.update(chainId, (record) => {
        record[field] = { ...(fresh ? {} : record[field] ?? {}), ...patch }
      })
      this.statusCache = null
    } catch (error) {
      this.warn(`could not record the follow-up of ${chainId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * L04: a person saw that a chain's follow-up timed out, failed or was cut off: the to-do goes.
   * @param {{ chainId: string, level?: 'normal'|'deep' }} input -
   * @returns {{ ok: true, dismissed: boolean }}
   */
  dismissAftercare({ chainId, level = 'normal' }) {
    const { store } = this.findChain(chainId)
    const field = aftercareField(level)
    let dismissed = false
    store.update(chainId, (record) => {
      if (record[field] == null || record[field].dismissedAt != null) return
      record[field] = { ...record[field], dismissedAt: new Date().toISOString() }
      dismissed = true
    })
    this.statusCache = null
    return { ok: true, dismissed }
  }

  /**
   * Manually trigger the follow-up review of a finished chain from the panel.
   * @param {{ chainId: string, level?: 'normal'|'deep' }} input -
   * @returns {{ ok: true, chainId: string, level: 'normal'|'deep'|'walk', queued: true, deferred: boolean }}
   */
  triggerAftercare({ chainId, level = 'normal' }) {
    if (!Object.hasOwn(AFTERCARE_FIELDS, level)) {
      throw new RelayError(RELAY_CODES.invalid, 'level must be "normal", "deep" or "walk"')
    }
    if (this.aftercare === null) {
      throw new RelayError(RELAY_CODES.invalid, '结束后的复盘没有开启：在设置里打开「结束之后」')
    }
    const { chain, store } = this.findChain(chainId)
    if (chain.status !== 'done') {
      throw new RelayError(RELAY_CODES.invalid, `链现在是 ${chain.status}，完成后才能触发复盘`)
    }
    try {
      this.aftercare.readPrompt(level)
    } catch (error) {
      throw new RelayError(RELAY_CODES.invalid, `复盘提示词读不了：${error instanceof Error ? error.message : String(error)}`)
    }
    let evidence = null
    try {
      const finished = (store.readAudit?.(chainId, 500) ?? []).filter(record => record?.kind === 'chain.finished').at(-1)
      if (typeof finished?.detail?.evidence === 'string') evidence = finished.detail.evidence
    } catch { /* no audit is fine: the prompt goes without evidence */ }
    const outcome = this.aftercare.submit(chain, store, evidence, level)
    if (outcome === 'already') {
      throw new RelayError(RELAY_CODES.invalid, '这条链的复盘已经排队、进行中或做过了，不用重复触发')
    }
    if (outcome === 'failed') {
      throw new RelayError(RELAY_CODES.invalid, '复盘队列写不进状态文件，稍后再试；日志里有原因')
    }
    return { ok: true, chainId, level, queued: true, deferred: outcome === 'deferred' }
  }

  /**
   * Append one audit record; a logging failure never breaks the action itself.
   * @param {import('./chain-store.js').ChainStore} store - chain store.
   * @param {string} chainId - chain identity.
   * @param {{ kind: string, actor?: string, detail?: object }} event - what happened.
   */
  record(store, chainId, event) {
    // #121 M1: what the chain runs on is noted before the first event after it changed; the start still opens the log.
    if (event?.kind !== 'chain.started') this.noteContext(store, chainId)
    try {
      store.appendAudit(chainId, event)
    } catch (error) {
      this.warn(`audit append failed for ${chainId}: ${error instanceof Error ? error.message : String(error)}`)
      this.noteWriteFault(chainId, 'audit', error)
    }
    if (event?.kind === 'chain.started') this.noteContext(store, chainId)
    if (NOTICE_KINDS.has(event?.kind)) this.notice(chainId, event.kind, event.detail ?? {})
    // P8: a retired session gives its locks up at once, without waiting for the lease.
    const retired = event?.kind === 'worker.retired' ? event.detail?.sessionId : event?.kind === 'handoff.completed' ? event.detail?.from : undefined
    if (typeof retired === 'string') void this.locks.releaseAll(retired).catch(error => this.warn(`could not release the relay locks of ${retired}: ${error instanceof Error ? error.message : String(error)}`))
  }

  /**
   * #121 M1: what a chain runs on, in its own audit, so plugin versions can be compared: the plugin version and the
   * settings, written before the first event after either changed. Where notices go (addresses, an app's secret) stays out.
   * @param {import('./chain-store.js').ChainStore} store - chain store.
   * @param {string} chainId - chain identity.
   * @returns {void}
   */
  noteContext(store, chainId) {
    if (this.runsAs === undefined) return
    try {
      const detail = { ...this.runsAs, settings: Object.fromEntries(Object.entries(this.config).filter(([key]) => !/^(notify|feishu)/.test(key)).sort(([a], [b]) => (a < b ? -1 : 1))) }
      const key = JSON.stringify(detail)
      if (this.notedContext.get(chainId) === key) return
      // The first event since this process started: what the process before it noted still holds when nothing changed.
      const noted = this.notedContext.has(chainId) ? undefined : store.readAudit(chainId, Number.MAX_SAFE_INTEGER).findLast?.(record => record.kind === 'chain.context')
      if (noted === undefined || JSON.stringify(noted.detail) !== key) store.appendAudit(chainId, { kind: 'chain.context', actor: 'system', detail })
      this.notedContext.set(chainId, key)
    } catch (error) {
      this.warn(`could not note what ${chainId} runs on: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * #121 M1: which model a chain's session runs on, in the chain's audit, when it is first known and when it changes.
   * @param {string} sessionId - the session.
   * @param {unknown} model - the model's name; anything else is ignored.
   * @param {object} [more] - what else is known of it (the provider, reasoning effort).
   * @returns {void}
   */
  noteModel(sessionId, model, more = {}) {
    if (typeof model !== 'string' || !/^[\w.:\/@[\]-]{1,120}$/.test(model)) return
    // N09: called on every session event; what this process already noted for the chain the session is known in is
    // answered from memory, before locate reads the chain from disk.
    const known = this.members.get(sessionId)?.chainId
    if (known !== undefined && this.notedModels.get(`${known} ${sessionId}`) === JSON.stringify([model, more])) return
    try {
      // With its workspace: after a restart the id alone finds no chain.
      const session = this.ctx.get('agents')?.get?.(sessionId)?.session ?? { id: sessionId }
      const member = this.locate(session)
      // A finished chain ran on what it ran on; the window it was worked in may go on, on a newer plugin.
      if (member === undefined || member.chain.status === 'done') return
      const { chain, store } = member
      const at = `${chain.chainId} ${sessionId}`
      const key = JSON.stringify([model, more])
      if (this.notedModels.get(at) === key) return
      const role = chain.currentSessionId === sessionId ? 'head' : chain.sessions.find(session => session.sessionId === sessionId)?.role
      // The first word of it since this process started: what the process before it noted still holds.
      const noted = this.notedModels.has(at) ? undefined : store.readAudit(chain.chainId, Number.MAX_SAFE_INTEGER).findLast?.(record => record.kind === 'session.model' && record.detail?.sessionId === sessionId)?.detail
      this.notedModels.set(at, key)
      if (noted !== undefined && JSON.stringify({ ...noted, role: undefined }) === JSON.stringify({ sessionId, model, ...more })) return
      this.record(store, chain.chainId, { kind: 'session.model', actor: 'host', detail: { sessionId, ...(role === undefined ? {} : { role }), model, ...more } })
    } catch (error) {
      this.warn(`could not note the model of ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * P8: the relay_lock tool of a chain member.
   * @param {{ agent: object, chainId?: string, action: 'acquire'|'release'|'status', name?: string, scope?: 'machine'|'chain', leaseMinutes?: number, minFreeMemoryGb?: number }} input - request.
   * @returns {Promise<object>} the outcome.
   */
  async lock({ agent, chainId, action, name = 'heavy', scope = 'machine', leaseMinutes, minFreeMemoryGb }) {
    const { chain } = this.resolveChain(agent, chainId)
    const self = this.memberSession(chain, agent)
    if (typeof name !== 'string' || !/^[\w.-]{1,40}$/.test(name)) throw new RelayError(RELAY_CODES.invalid, 'name must be 1-40 letters, digits, dot, dash or underscore')
    if (scope !== 'machine' && scope !== 'chain') throw new RelayError(RELAY_CODES.invalid, 'scope must be machine or chain')
    const request = { sessionId: self.sessionId, chainId: chain.chainId, name, scope }
    if (action === 'status') return { chainId: chain.chainId, locks: this.locks.status(chain.chainId) }
    if (action === 'release') return { chainId: chain.chainId, ...await this.locks.release(request) }
    if (action !== 'acquire') throw new RelayError(RELAY_CODES.invalid, 'action must be acquire, release, or status')
    const tree=chain.launchPlan?.results?.find(g=>g.sessionId===self.sessionId)?.worktree
    if(tree){
      const warning=diskGuard(this.config,{...clusterDisks(this.config,chain.cwd,tree.path),common:tree.common})
      if(warning)return {chainId:chain.chainId,held:false,reason:'disk',message:warning}
    }
    const outcome = await this.locks.acquire({ ...request, leaseMinutes, minFreeMemoryGb })
    const shared = name === 'heavy' && scope === 'machine'
    const message = outcome.held
      ? 'the lock is yours; release it as soon as the heavy work is done'
      : outcome.reason === 'memory'
        ? `only ${outcome.freeGb} GB of memory is free (you asked for ${minFreeMemoryGb}); try again later`
        : `${shared ? `this computer has no room for more heavy work now (${outcome.holder} is at it)` : `${outcome.holder} holds it`}; you are number ${outcome.position} in the queue and get a <relay_lock_granted> message when it is yours: do other work meanwhile, do not poll`
    return { chainId: chain.chainId, ...outcome, message }
  }

  /**
   * P5: hand a "the chain waits for a human" event to whoever relays it off the machine (relayd sets onNotice).
   * @param {string} chainId - chain.
   * @param {string} kind - event kind.
   * @param {object} detail - event detail.
   * @returns {void}
   */
  notice(chainId, kind, detail) {
    if (typeof this.onNotice !== 'function') return
    try {
      this.onNotice({ chainId, kind, detail })
    } catch (error) {
      this.warn(`notice for ${chainId} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Give a created session the permission preset of the session it continues.
   * A DSH preset bundles the sandbox mode with the approval policy; a new
   * session is pinned to the user's default preset at creation, so without this
   * a chain started under full access loses it at the first handoff.
   * M16: a `custom` combination (a person tightened the sandbox or the approval on its own) has no name to switch to:
   * the sandbox mode and the approval policy are carried one by one, as the Host seeds a delegated child. What cannot
   * be carried stops the chain with a blocker for a person, never only a log line: the new session would otherwise run
   * wider than the one it continues.
   * @param {object} chain - chain record, for the audit.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object|undefined} source - the live session being continued.
   * @param {object|undefined} created - the created live session.
   * @returns {string|undefined} the preset that was carried over, when any.
   */
  inheritPermission(chain, store, source, created) {
    if (!this.config.inheritPermission || source === undefined || created === undefined) return undefined
    const presets = this.ctx.get('permissionPresets')
    if (presets === undefined || typeof presets.current !== 'function' || typeof presets.set !== 'function') return undefined
    let preset
    try {
      preset = presets.current(source.session)
      if (preset !== 'custom') {
        if (presets.current(created.session) === preset) return preset
        presets.set(created.session, preset)
        this.record(store, chain.chainId, {
          kind: 'session.permission',
          actor: 'system',
          detail: { sessionId: created.id, from: source.id, preset },
        })
        return preset
      }
      const carried = this.carryPermissionKnobs(source, created)
      this.record(store, chain.chainId, {
        kind: 'session.permission',
        actor: 'system',
        detail: { sessionId: created.id, from: source.id, preset: 'custom', ...carried },
      })
      return undefined
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      this.warn(`could not carry the permission ${preset === 'custom' ? 'settings' : `preset ${preset}`} to ${created.id}: ${reason}`)
      this.record(store, chain.chainId, { kind: 'session.permission-not-carried', actor: 'system', detail: { sessionId: created.id, from: source.id, preset: preset ?? null, reason } })
      if (store.readChain(chain.chainId)?.blocker == null) {
        this.recordBlocker(store, chain.chainId, {
          kind: 'external',
          who: 'human',
          action: `会话 ${created.id} 没能沿用 ${source.id} 的沙箱和审批设置（${reason.slice(0, 200)}），它现在可能比原会话宽：在 DSH 里把它的权限调成和原会话一样，再在面板清除这个阻塞`,
        })
      }
      return undefined
    }
  }

  /**
   * M16: carry the sandbox mode and the approval policy of `source` to `created` one by one, through the session
   * events the Host itself seeds a delegated child with (dsh-subagent child-agent: `sandbox/mode`, `approval/policy`).
   * @param {object} source - live session being continued.
   * @param {object} created - created live session, before its first turn.
   * @returns {{ sandbox: string, approval: string }} what the created session runs under now.
   * @throws {Error} when a side cannot be read or does not hold on the created session.
   */
  carryPermissionKnobs(source, created) {
    const sandboxPolicy = this.scopedService(source, 'sandboxPolicy')
    const approval = this.scopedService(source, 'approval')
    if (typeof sandboxPolicy?.resolve !== 'function') throw new Error('the sandbox policy service is unavailable')
    if (typeof approval?.overrideOf !== 'function') throw new Error('the approval service is unavailable')
    const sandboxOf = session => sandboxPolicy.resolve({ session })?.mode
    const approvalOf = session => approval.overrideOf(session) ?? approval.config?.policy ?? 'ask'
    const sandbox = sandboxOf(source.session)
    const policy = approvalOf(source.session)
    if (sandboxOf(created.session) !== sandbox) created.session.append('sandbox/mode', { mode: sandbox })
    if (approvalOf(created.session) !== policy) created.session.append('approval/policy', { policy })
    const now = { sandbox: sandboxOf(created.session), approval: approvalOf(created.session) }
    if (now.sandbox !== sandbox || now.approval !== policy) {
      throw new Error(`the created session runs ${now.sandbox}/${now.approval} instead of ${sandbox}/${policy}`)
    }
    return now
  }

  /**
   * M15: a created session runs on the model the session it continues runs on, not on the one the person last picked
   * in any conversation (the Host's default for a new session). Selected before its first request.
   * @param {object} chain - chain record, for the audit.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object|undefined} source - the live session being continued (the head).
   * @param {object|undefined} created - the created live session.
   * @returns {void}
   */
  inheritModel(chain, store, source, created) {
    if (source === undefined || created === undefined) return
    let selection
    try {
      selection = source.model?.current?.()
    } catch (error) {
      this.warn(`could not read the model of ${source.id}: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    if (typeof selection?.provider !== 'string' || typeof selection?.model !== 'string' || typeof created.model?.select !== 'function') return
    try {
      const now = created.model.current?.()
      if (now?.provider === selection.provider && now?.model === selection.model && now?.reasoningEffort === selection.reasoningEffort) return
      created.model.select(selection)
    } catch (error) {
      this.warn(`could not carry the model of ${source.id} to ${created.id}: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    this.record(store, chain.chainId, { kind: 'session.model', actor: 'system', detail: { sessionId: created.id, from: source.id, provider: selection.provider, model: selection.model, ...(selection.reasoningEffort === undefined ? {} : { effort: selection.reasoningEffort }) } })
  }

  /**
   * Apply this plugin's approval policy to a session it created.
   * A delegated worker or a handoff successor runs unattended: the default
   * `ask` policy has no timeout, so its approval request can park the chain
   * forever. `never` fails closed instead, which surfaces as a blocker.
   * @param {object|undefined} agent - the created live agent.
   * @param {'worker'|'head'|'reviewer'} [role] - what the created session does in the chain.
   */
  applyWorkerPolicy(agent, role, store, chainId) {
    if (agent === undefined) return
    // DSH: plan mode is advisory, so reviewers and reduced-MCP workers are
    // enforced with the native per-agent tool restriction as well.
    try {
      this.applyToolPolicy?.(agent)
    } catch (error) {
      this.warn(`could not apply the tool policy for ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
    this.applyApprovalPolicy(agent, role, store, chainId)
  }

  /**
   * Set the approval policy {@link workerApprovalPolicy} gives `role` on a session this plugin created, and keep in
   * the chain record what it set and what the session ran under before (P33: a later reload touches only that).
   * @param {object} agent - the live agent.
   * @param {'worker'|'head'|'reviewer'} [role] - what the session does in the chain.
   * @param {import('./chain-store.js').ChainStore} [store] - the chain's store.
   * @param {string} [chainId] - the chain the session belongs to.
   */
  applyApprovalPolicy(agent, role, store, chainId) {
    if (this.config.workerApproval === 'inherit') return
    const approval = this.ctx.get('approval')
    if (approval === undefined || typeof approval.setPolicy !== 'function') {
      this.warn('the approval service is unavailable; the created session keeps the default policy')
      return
    }
    try {
      const before = approvalPolicyOf(approval, agent.session)
      const policy = this.workerApprovalPolicy(role)
      approval.setPolicy(agent, policy)
      this.rememberApprovalSet(store, chainId, agent.session.id, { policy, before })
    } catch (error) {
      this.warn(`could not set the approval policy for ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Keep (or forget, with `set` undefined) what the plugin set on a session. It lives in relay.json, not in memory,
   * because a settings save reloads the plugin into a new engine while the sessions keep running.
   * @param {import('./chain-store.js').ChainStore|undefined} store - the chain's store.
   * @param {string|undefined} chainId - the chain.
   * @param {string} sessionId - the relay id.
   * @param {{ policy: string, before: string }|undefined} set - what the plugin set and what it replaced.
   */
  rememberApprovalSet(store, chainId, sessionId, set) {
    if (store === undefined || typeof chainId !== 'string') return
    store.update(chainId, (record) => {
      const sets = { ...record.approvalSets }
      if (set === undefined) delete sets[sessionId]
      else sets[sessionId] = set
      record.approvalSets = sets
    })
  }

  /**
   * What a session this plugin created does in its chain, for its approval policy: a delegated worker (and its
   * successors) has a parent, a head successor has none, a reviewer is a reviewer. The session that started the chain
   * (`initializer`) belongs to the person and is left alone.
   * @param {object} chain - the chain record.
   * @param {string} sessionId - the relay id.
   * @returns {'worker'|'head'|'reviewer'|undefined} the role, or undefined for a session the plugin did not open.
   */
  createdRole(chain, sessionId) {
    const entry = chain?.sessions?.find(session => session.sessionId === sessionId)
    if (entry?.role === 'reviewer') return 'reviewer'
    if (entry?.role !== 'worker') return undefined
    return typeof entry.parentSessionId === 'string' ? 'worker' : 'head'
  }

  /**
   * M14/X01: saving the settings reloads the plugin while its sessions keep running, so a session opened under
   * `never` before head approval or the Feishu approvers were switched on is set again here; otherwise the Host
   * would keep rejecting its calls before anyone is asked.
   * P33: only a policy the plugin set and that still holds is touched: a person's own change (a policy, a preset)
   * stands, an unchanged result is not set again, and `inherit` gives back what the session ran under before the
   * plugin's override. A session with nothing remembered (opened before this was kept) is left alone.
   * @param {object} agent - a live agent after the reload.
   */
  reapplyApprovalPolicy(agent) {
    const located = agent?.session === undefined ? undefined : this.locate(agent.session)
    if (located === undefined) return
    const { chain, store } = located
    const sessionId = agent.session.id
    const set = chain.approvalSets?.[sessionId]
    const role = this.createdRole(chain, sessionId)
    if (set === undefined || role === undefined) return
    const approval = this.ctx.get('approval')
    if (approval === undefined || typeof approval.setPolicy !== 'function') return
    const now = approvalPolicyOf(approval, agent.session)
    // Someone changed it after the plugin did: theirs stands.
    if (now !== set.policy) return
    if (this.config.workerApproval === 'inherit') {
      if (now !== set.before) approval.setPolicy(agent, set.before)
      this.rememberApprovalSet(store, chain.chainId, sessionId, undefined)
      return
    }
    const policy = this.workerApprovalPolicy(role)
    if (policy === now) return
    approval.setPolicy(agent, policy)
    this.rememberApprovalSet(store, chain.chainId, sessionId, { policy, before: set.before })
  }

  /**
   * M14/X01: the Host rejects a `never` session's call before any `approval/request` is raised, so neither the head
   * (`headApprovesWorkers`, workers only) nor the Feishu card would ever be asked. Where one of them answers, the
   * created session asks instead.
   * @param {'worker'|'head'|'reviewer'} [role] - what the created session does in the chain.
   * @returns {'ask'|'never'} the policy to set.
   */
  workerApprovalPolicy(role) {
    const policy = this.config.workerApproval
    if (policy !== 'never') return policy
    if (role === 'worker' && this.config.headApprovesWorkers === true) return 'ask'
    if (approvalConfigured(this.config)) return 'ask'
    return policy
  }

  /**
   * Forget what is kept per session for one the host dropped (L26): it reported nothing for a day
   * and no chain uses it, so its membership cache, its "in no chain" mark and its stats only grow.
   * A session that reports again is located afresh.
   * @param {string} sessionId - the relay id.
   */
  forgetSession(sessionId) {
    this.flushPendingUsage(sessionId)
    this.members.delete(sessionId)
    this.misses.delete(sessionId)
    this.stats.delete(sessionId)
    this.pendingNotices.delete(sessionId)
    this.freshSessions?.delete(sessionId)
    this.recentActivity.delete(sessionId)
    const dispose = this.toolRestrictions?.get(sessionId)
    if (dispose !== undefined) {
      this.toolRestrictions.delete(sessionId)
      try {
        dispose()
      } catch {
        /* already disposed with the agent context */
      }
    }
  }

  /**
   * Resolve a session's chain membership.
   * The in-memory map answers first; otherwise the workspace `.relay` index is
   * scanned once, which is how a restarted Host finds chains again.
   * @param {object} session - session to locate.
   * @returns {{ chain: object, store: ChainStore }|undefined} membership.
   */
  locate(session) {
    if (this.misses.has(session.id)) return undefined
    const known = this.members.get(session.id)
    if (known !== undefined) {
      const store = this.storeFor(known.truthDir)
      const chain = store.readChain(known.chainId)
      // A finished chain is kept only while no chain still at work has this session (it may have joined one since).
      if (chain !== undefined && chain.status !== 'done') return { chain, store }
      this.members.delete(session.id)
      if (chain !== undefined) {
        const found = this.locate(session)
        if (found !== undefined && found.chain.status !== 'done') return found
        this.misses.delete(session.id)
        this.members.set(session.id, known)
        return { chain, store }
      }
    }
    const cwd = session.header?.cwd
    if (typeof cwd !== 'string' || cwd.length === 0) return undefined
    let store
    try {
      store = this.attach(ChainStore.forCwd(cwd, this.config.truthDir))
    } catch {
      return undefined
    }
    let chainIds
    try {
      chainIds = store.listChainIds()
    } catch (error) {
      this.warn(`cannot read ${store.truthDir}: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
    // Retro P1: a session may be in several chains (it handed one off, then started another); the chain it still works
    // for wins over one that retired it, whatever order the directory lists them in.
    let fallback
    for (const chainId of chainIds) {
      let chain
      try {
        chain = store.readChain(chainId)
      } catch {
        continue
      }
      if (chain === undefined) continue
      const entry = chain.sessions.find(joined => joined.sessionId === session.id)
      if (entry === undefined) continue
      // A finished chain gives way too: a window that finished one and started another shows the one it works on now.
      if ((entry.retiredAt !== null && entry.retiredAt !== undefined) || chain.status === 'done') {
        if (fallback === undefined || (fallback.chain.status === 'done' && chain.status !== 'done')) fallback = { chain, store }
        continue
      }
      const normalized = this.normalizeLocation(chain, store)
      this.remember(normalized, store)
      this.members.set(session.id, { chainId: normalized.chainId, truthDir: store.truthDir })
      this.misses.delete(session.id)
      return { chain: normalized, store }
    }

    // A chain may live in a different directory than the session that works on
    // it (relay_start accepts an explicit cwd), so the workspace scan above
    // cannot be the only discovery path.
    try {
      for (const entry of this.chainIndex.entries()) {
        if (entry.truthDir === store.truthDir) continue
        // A deleted workspace holds no chain to join; reading it would flag the missing files as tampering.
        if (!existsSync(entry.truthDir)) continue
        const indexed = this.storeFor(entry.truthDir)
        const chain = indexed.readChain(entry.chainId)
        const joined = chain?.sessions.find(member => member.sessionId === session.id)
        if (joined === undefined) continue
        if ((joined.retiredAt !== null && joined.retiredAt !== undefined) || chain.status === 'done') {
          if (fallback === undefined || (fallback.chain.status === 'done' && chain.status !== 'done')) fallback = { chain, store: indexed }
          continue
        }
        const normalized = this.normalizeLocation(chain, indexed)
        this.members.set(session.id, { chainId: normalized.chainId, truthDir: indexed.truthDir })
        this.misses.delete(session.id)
        return { chain: normalized, store: indexed }
      }
    } catch (error) {
      this.warn(`cannot scan the chain index for ${session.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (fallback !== undefined) {
      const normalized = this.normalizeLocation(fallback.chain, fallback.store)
      if (fallback.store === store) this.remember(normalized, store)
      else this.members.set(session.id, { chainId: normalized.chainId, truthDir: fallback.store.truthDir })
      this.misses.delete(session.id)
      return { chain: normalized, store: fallback.store }
    }
    this.misses.add(session.id)
    return undefined
  }

  /** Cache one chain's location for this lifetime and for the next one. */
  remember(chain, store) {
    this.stores.set(store.truthDir, store)
    try {
      this.chainIndex.remember(chain)
    } catch (error) {
      this.warn(`cannot record chain ${chain.chainId} in the index: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Freeze the feature list the first time it is accepted.
   * Before this point the chain stays `initializing` and the initializer may
   * still edit freely; afterwards ids and titles are fixed.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {string} [actor] - session that triggered the freeze.
   * @returns {boolean} whether this call froze the list.
   */
  freezeFeatures(chain, store, actor, verified) {
    // A cluster chain keeps editing its list while it plans; `launchCluster` freezes it.
    if (chain.status === 'planning') return false
    const document = store.readFeatures(chain.chainId)
    if (document === undefined || document.features.length === 0) return false
    const snapshot = document.features.map(feature => ({ id: feature.id, title: feature.title }))
    // M07 (gate-25): the seal says the list is frozen, not the fingerprint: a first freeze that stopped after the
    // fingerprint (relay.json or the seal not written) is done again in full here, passes written meanwhile reset.
    if (this.guard.armed(chain.chainId)) {
      // A lost host fingerprint file (a cleaned DSH home) would otherwise look like an unfrozen
      // list: every pass would be reset and re-sealed. The seal still holds the list that was
      // frozen, so rebuild the fingerprint from it instead.
      if (this.fingerprints.get(chain.chainId) === undefined) this.restoreFingerprintFromSeal(chain, store)
      return false
    }
    this.resetUnverifiedPasses(chain, store, document, verified instanceof Map ? new Set(verified.keys()) : new Set())
    if (chain.status === 'initializing') {
      store.update(chain.chainId, record => { record.status = 'active' })
    }
    this.guard.arm(chain.chainId, store)
    // GitHub #125 2: last, as it is what says the list is frozen: a freeze that stops before it is done again in full.
    this.fingerprints.set(chain.chainId, snapshot)
    this.record(store, chain.chainId, {
      kind: 'features.frozen',
      actor: actor ?? 'system',
      detail: { features: snapshot.length },
    })
    // GitHub #82 V4: the commands that can run now are tried once, before the work they judge.
    this.trialRunnable(chain.chainId)
    return true
  }

  /**
   * OPT21: the features that would be frozen, or appended, without an acceptance item.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {Array<object>|undefined} addFeatures - work this checkpoint appends.
   * @returns {Array<string>} feature ids.
   */
  acceptanceLacking(chain, store, addFeatures) {
    const has = feature => Array.isArray(feature?.acceptance) && feature.acceptance.some(item => typeof item === 'string' && item.trim().length > 0)
    const lacking = (Array.isArray(addFeatures) ? addFeatures : []).filter(feature => !has(feature)).map(feature => String(feature?.id ?? '?'))
    const frozen = this.fingerprints.get(chain.chainId) !== undefined || this.guard.armed(chain.chainId)
    if (!frozen && chain.status !== 'planning') {
      for (const feature of store.readFeatures(chain.chainId)?.features ?? []) if (!has(feature)) lacking.push(feature.id)
    }
    return lacking
  }

  /**
   * #120 4.2: the features that would be frozen, or appended, with more acceptance items than one working session
   * finishes and no keepWhole reason. Like acceptanceLacking, a frozen list is not looked at again: only what is appended.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {Array<object>|undefined} addFeatures - work this checkpoint appends.
   * @returns {Array<{ id: string, items: number }>} the features too large.
   */
  featuresTooLarge(chain, store, addFeatures) {
    const list = Array.isArray(addFeatures) ? [...addFeatures] : []
    const frozen = this.fingerprints.get(chain.chainId) !== undefined || this.guard.armed(chain.chainId)
    if (!frozen && chain.status !== 'planning') list.push(...store.readFeatures(chain.chainId)?.features ?? [])
    return tooLargeFeatures(list)
  }

  /**
   * Rebuild a lost freeze fingerprint from the sealed feature list.
   * Only runs when the seal is armed: an unsealed chain has no frozen list to restore.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @returns {boolean} true when a fingerprint was restored.
   */
  restoreFingerprintFromSeal(chain, store) {
    if (!this.guard.armed(chain.chainId)) return false
    const sealed = this.guard.seals.get(chain.chainId)?.features
    if (typeof sealed !== 'string') return false
    let document
    try {
      document = JSON.parse(sealed)
    } catch {
      return false
    }
    if (document === null || typeof document !== 'object' || !Array.isArray(document.features)) return false
    this.fingerprints.set(chain.chainId, document.features.map(feature => ({ id: String(feature.id), title: String(feature.title) })))
    this.record(store, chain.chainId, {
      kind: 'features.fingerprint-restored',
      actor: 'system',
      detail: { features: document.features.length },
    })
    return true
  }

  /**
   * Before the list is frozen it can be edited by hand, so a `passes: true` written into the file
   * is only a claim. Every pass without the plugin's own verification record goes back to false.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object} document - the list about to be frozen.
   * @returns {Array<string>} feature ids reset.
   */
  resetUnverifiedPasses(chain, store, document, keep = new Set()) {
    // A verification record in the file is as forgeable as the pass itself: only the runs
    // this very checkpoint made (`keep`) survive. A human acceptance written before the
    // freeze is a claim too, and a human accepts again from the panel.
    const reset = this.config.pluginVerify
      ? document.features
        .filter(feature => !keep.has(feature.id) && (feature.passes || feature.verification !== null))
        .map(feature => feature.id)
      : []
    const unsigned = document.features
      .filter(feature => feature.acceptedBy !== null || feature.acceptedAt !== null)
      .map(feature => feature.id)
    if (reset.length === 0 && unsigned.length === 0) return []
    const ids = new Set([...reset, ...unsigned])
    store.patchFeatures(chain.chainId, [...ids].map(id => ({
      id,
      ...(reset.includes(id) ? { passes: false, verification: null } : {}),
      ...(unsigned.includes(id) ? { acceptedBy: null, acceptedAt: null } : {}),
    })))
    this.record(store, chain.chainId, { kind: 'feature.unverified-reset', actor: 'system', detail: { ids: reset, acceptances: unsigned } })
    return reset
  }

  /**
   * Refresh the fingerprint after an announced append.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @returns {void}
   */
  updateFingerprint(chain, store) {
    const document = store.readFeatures(chain.chainId)
    if (document === undefined) return
    this.fingerprints.set(chain.chainId, document.features.map(feature => ({ id: feature.id, title: feature.title })))
  }

  /**
   * Refuse an operation when features.json no longer matches the frozen list.
   * Deletions, renames, and unannounced additions are the three ways a session
   * can quietly change what "done" means, so all three are reported.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @returns {void}
   */
  verifyFrozen(chain, store) {
    // Nothing is frozen while a cluster chain plans, even when a failed launch left a fingerprint behind.
    if (chain.status === 'planning') return
    const stored = this.fingerprints.get(chain.chainId)
    if (stored === undefined) return
    const document = store.readFeatures(chain.chainId)
    if (document === undefined) return
    const current = new Map(document.features.map(feature => [feature.id, feature.title]))
    const expected = new Map(stored.features.map(feature => [feature.id, feature.title]))
    const missing = [...expected.keys()].filter(id => !current.has(id))
    const renamed = [...expected.entries()]
      .filter(([id, title]) => current.has(id) && current.get(id) !== title)
      .map(([id]) => id)
    const added = [...current.keys()].filter(id => !expected.has(id))
    if (missing.length === 0 && renamed.length === 0 && added.length === 0) return
    const detail = { missing, renamed, added }
    try {
      this.record(store, chain.chainId, { kind: 'features.drift', actor: 'system', detail })
    } catch {
      /* the audit is advisory; the refusal below is the contract */
    }
    throw new RelayError(
      RELAY_CODES.drift,
      `features.json no longer matches the frozen list (missing: ${missing.join(', ') || '-'}; `
      + `renamed: ${renamed.join(', ') || '-'}; added: ${added.join(', ') || '-'}); `
      + 'new work must be appended with relay_checkpoint addFeatures',
    )
  }

  /** GitHub #85: how often a handoff or a group launch that found every session place taken tries again. */
  slotRetryMs() {
    return this.featureReviewRetryMs ?? FEATURE_REVIEW_RETRY_MS
  }

  /** GitHub #85: whether `key` is waiting for a session place now (it tried within the last three retries). */
  slotWaiting(key) {
    const at = this.slotWaiters.get(key)
    return at !== undefined && Date.now() - at < 3 * this.slotRetryMs()
  }

  /**
   * GitHub #85: note that `key` found every place taken. The wait lasts until `endSlotWait` (it opened, or failed
   * otherwise), however late a retry comes; only its priority over feature reviews lapses with the retries.
   * @returns {boolean} true when this starts a wait (the first refusal), so the caller records it once.
   */
  noteSlotWait(key) {
    const fresh = !this.slotWaiters.has(key)
    this.slotWaiters.set(key, Date.now())
    return fresh
  }

  /**
   * CR13: the handoff of a chain that waits for a session place now, or undefined. The head got its goal back meanwhile,
   * and a turn of it outlasts the retries: the wait stands until that turn ends, when the handoff is tried again.
   * @param {object} chain - chain record.
   * @returns {{ since: string, reason: string }|undefined}
   */
  handoffWaiting(chain) {
    const key = `${chain.chainId}\nhandoff`
    const wait = this.handoffWaits.get(chain.chainId)
    if (wait === undefined || !this.slotWaiters.has(key) || chain.currentSessionId !== wait.sessionId) return undefined
    if (!['planning', 'initializing', 'active'].includes(chain.status)) return undefined
    const inTurn = this.ctx.get('agents')?.get(wait.sessionId)?.status === 'running'
      && (this.stats.get(wait.sessionId)?.lastTurnEndAt ?? 0) <= this.slotWaiters.get(key)
    return inTurn || this.slotWaiting(key) ? { since: wait.since, reason: wait.reason } : undefined
  }

  /**
   * CR13: why a worker cannot open now for want of a session place, or null. A handoff that waits for one goes first: the
   * delegations and groups in line look as soon as a session ends, a handoff only every slotRetryMs, and never got one.
   * @returns {string|null}
   */
  placeRefusal() {
    for (const chainId of this.handoffWaits.keys()) {
      try {
        if (this.handoffWaiting(this.findChain(chainId).chain) !== undefined) return 'a handoff waits for a session place first (maxConcurrentSessions)'
      } catch { /* the chain is gone */ }
    }
    return this.capacityRefusal()
  }

  /** GitHub #85: the wait of `key` is over. */
  endSlotWait(key) {
    this.slotWaiters.delete(key)
  }

  /**
   * GitHub #85: a handoff or a group launch waits for a place; a feature review lets it go first. #116 8.4: not a queued
   * delegation: a review takes its place for a minute or so, a worker for an hour, and a review that gave way to the
   * delegation queue waited hours.
   */
  prioritySlotWaiting() {
    for (const key of this.slotWaiters.keys()) if (!key.includes('\nspawn\n') && this.slotWaiting(key)) return true
    return false
  }

  /**
   * Schedule one later evaluation for a session, keeping only the earliest.
   * The timer is unref'd so a pending re-check never keeps the process alive.
   * @param {string} sessionId - session to re-check.
   * @param {number} delayMs - milliseconds until the check.
   * @param {boolean} [step] - judge a running session at a step boundary instead of waiting for idle.
   * @returns {void}
   */
  scheduleEvaluate(sessionId, delayMs, step = false) {
    const delay = Math.max(0, Number.isFinite(delayMs) ? delayMs : 0)
    const existing = this.timers.get(sessionId)
    if (existing !== undefined) {
      if (existing.due <= Date.now() + delay) {
        if (step) existing.step = true
        return
      }
      clearTimeout(existing.handle)
      this.timers.delete(sessionId)
    }
    const entry = { handle: null, due: Date.now() + delay, step }
    const handle = setTimeout(() => {
      this.timers.delete(sessionId)
      if (this.unloaded) return
      const agent = this.ctx.get('agents')?.get(sessionId)
      if (agent === undefined) return
      const midTurn = entry.step && agent.status !== 'idle'
      void this.evaluate(agent, midTurn ? { step: true } : {}).catch(error => this.warn(`scheduled evaluation failed for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`))
    }, delay)
    handle.unref?.()
    entry.handle = handle
    this.timers.set(sessionId, entry)
  }

  /**
   * Drop one session's pending re-check.
   * @param {string} sessionId - session identity.
   * @returns {void}
   */
  clearTimer(sessionId) {
    const existing = this.timers.get(sessionId)
    if (existing === undefined) return
    clearTimeout(existing.handle)
    this.timers.delete(sessionId)
  }

  /**
   * Re-check every live chain head once after a plugin reload.
   * An idle session emits no idle event again, so without this a chain that was
   * already ready (or wrapped up) would sit still until the next turn.
   * @returns {void}
   */
  resumeEvaluations() {
    // The host index is the authority after a reload; the stores this lifetime
    // touched are empty until something reads it.
    try {
      for (const entry of this.chainIndex.entries()) {
        if (!this.stores.has(entry.truthDir)) this.stores.set(entry.truthDir, this.storeFor(entry.truthDir))
      }
    } catch {
      /* an unreadable index still leaves the touched stores */
    }
    for (const [, store] of this.stores) {
      let chainIds = []
      try {
        chainIds = store.listChainIds()
      } catch {
        continue
      }
      for (const chainId of chainIds) this.resumeChain(store, chainId)
    }
  }

  /**
   * Review of 1.15.0 (H15): re-check one chain after a start, or after this process took it over from another DSH
   * that stopped. A chain another live DSH holds is left to it: its wrap-up, review and final run are not done twice.
   * @param {ChainStore} store - the chain's store.
   * @param {string} chainId - chain identity.
   * @returns {void}
   */
  resumeChain(store, chainId) {
    try {
      if (!this.claims.claim(chainId)) return
      let chain = store.readChain(chainId)
      if (chain === undefined) return
      // GitHub #82 C8: a launch the Host before this one left running is over: said, and tried again (a launch
      // that cannot go by itself leaves the card, with why).
      if (chain.status === 'planning' && chain.launchPlan?.auto?.status === 'running' && !this.autoLaunching.has(chainId)) {
        store.update(chainId, (record) => { if (record.launchPlan != null) record.launchPlan = { ...record.launchPlan, auto: { status: 'failed', at: new Date().toISOString(), message: 'Host stopped during the launch', interrupted: true } } })
        void this.maybeAutoLaunch?.(chainId)
        chain = store.readChain(chainId) ?? chain
      }
      // A goal-owned blocker may outlive the goal that caused it: the
      // reader resumed or cleared the goal while the plugin was unloading.
      if (isGoalOwnedBlocker(chain.blocker)) {
        chain = this.reconcileGoalBlocker(chainId, store) ?? chain
      }
      // Repair the state written before a blocker also paused the head
      // goal: an active goal on a paused chain would resume its rounds.
      if (chain.status === 'paused' && (chain.pausedBy === 'blocker' || chain.pausedBy === 'blocked')) {
        this.pauseHeadGoalForBlock(chain, store, 'blocked')
      }
      // GitHub #94 suggestion 1: review parts the Host before this one was still opening are opened by this one.
      if (chain.status === 'reviewing') this.resumeReviewParts(chain, store)
      // #120 3.1: a final run after the review that the Host before this one did not get through runs again here.
      if (chain.status === 'reviewing' && reviewedOutcome(chain) !== null && !this.finishingChains.has(chainId)) void this.continueFinish(chainId)
      // Review of #120: a review the Host before this one had not opened a session for (it waited for a place) opens here.
      else if (chain.status === 'reviewing' && chain.review?.sessionId === null) this.whenSessionsOpen(() => this.resumeReviewStart(store.readChain(chainId) ?? chain, store))
      if (chain.status === 'active' && chain.launchPlan?.results?.some(r=>r.waitsForSpace)) this.scheduleGroupSlotRetry(chainId)
      // Log review (12-16): a mapping review round the Host before this one ran is run again by this one. A planning
      // chain's head waits idle for its outcome, so the nudge at its next report never came (4 h lost).
      // H05: once DSH can open a session (a mapping review restarted before that was skipped for want of one).
      if (chain.mappingReview?.status === 'running') this.whenSessionsOpen(() => this.maybeStartMappingReview(chainId))
      // GitHub #124 1.3: a final reviewer that had ended before this relayd started reports no turn end any more.
      for (const sessionId of openReviewers(chain)) this.scheduleEvaluate(sessionId, 5000)
      // H05: one that is gone (a native reviewer does not come back after a restart) is opened again.
      void this.reopenLostReview(chainId)
      // GitHub #127: what the Host before this one left of the check after a merge.
      if (chain.mergeCheck != null) this.startMergeCheck(chainId)
      // GitHub #124 6.4: a planning chain too: its wrap-up has a deadline.
      if (!['active', 'initializing', 'planning'].includes(chain.status)) return
      // H05: DSH loads after a restart only the sessions whose turn it cut; the chain's others are loaded here.
      this.reviveSessions(chainId)
      if (chain.currentSessionId === null || chain.currentSessionId === undefined) return
      const agent = this.ctx.get('agents')?.get(chain.currentSessionId)
      if (agent === undefined) return
      this.scheduleEvaluate(agent.id, 2000)
    } catch {
      /* one unreadable chain must not stop the others */
    }
  }

  /**
   * Review of 1.15.0 (H15): take over the chains whose holder, another DSH on this computer, exited or crashed, and
   * pick them up as a start would. Runs every CLAIM_WATCH.ms.
   * @returns {void}
   */
  adoptOrphanedChains() {
    if (this.unloaded) return
    let entries = []
    try {
      entries = this.chainIndex.entries()
    } catch {
      return
    }
    for (const entry of entries) {
      try {
        if (this.claims.holds(entry.chainId) || this.claims.holderElsewhere(entry.chainId) !== undefined) continue
        if (!existsSync(join(entry.truthDir, entry.chainId))) continue
        const store = this.stores.get(entry.truthDir) ?? this.storeFor(entry.truthDir)
        this.stores.set(entry.truthDir, store)
        this.resumeChain(store, entry.chainId)
      } catch (error) {
        this.warn(`could not take over chain ${entry.chainId}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  /**
   * H15: what a person or a session is told when it acts on a chain another DSH on this computer drives.
   * @param {string} chainId - chain identity.
   * @returns {string}
   */
  elsewhereMessage(chainId) {
    const holder = this.claims.holderElsewhere(chainId)
    return `chain ${chainId} is driven by another DSH on this computer (pid ${holder?.pid ?? '?'}); this one only shows it. Act on it there, or close that DSH: this one takes the chain over within a minute.`
  }

  /**
   * H15: refuse a change to a chain another DSH on this computer drives; take the chain when nobody does.
   * @param {string} chainId - chain identity.
   * @returns {void}
   */
  assertChainHere(chainId) {
    if (!isChainId(chainId) || this.claims.claim(chainId)) return
    throw new RelayError('chain_elsewhere', this.elsewhereMessage(chainId))
  }

  /**
   * H15 / P36: the write fence of this relayd, per chain. A relayd whose claim another live DSH took over (this process
   * was suspended and resumed, say) writes nothing more to that chain: not its store, seal, fingerprint or delivery.
   * Takes no claim: a chain nobody holds is written as before.
   * @param {string} chainId - chain identity.
   * @returns {void}
   */
  assertChainWritable(chainId) {
    if (!isChainId(chainId) || this.claims.holderElsewhere(chainId) === undefined) return
    throw new RelayError('chain_elsewhere', `not writing: ${this.elsewhereMessage(chainId)}`)
  }

  /**
   * H05: load the head of a chain at work and its workers not retired that the Host has not loaded (after a restart
   * nobody opens them). Their `agent/created` re-arms their goals through the evaluation. The Host may publish its
   * session controller after this plugin starts: it is looked for again each second for half a minute.
   * @param {string} chainId - chain identity.
   * @param {number} [tries] - looks for the session controller so far.
   * @returns {void}
   */
  reviveSessions(chainId, tries = 0) {
    if (this.unloaded) return
    if (typeof this.ctx.get('sessionController')?.resolveAgent !== 'function') {
      if (tries >= 30) return
      const handle = setTimeout(() => this.reviveSessions(chainId, tries + 1), 1000)
      handle.unref?.()
      return
    }
    let chain
    try {
      chain = this.findChain(chainId).chain
    } catch {
      return
    }
    if (!['active', 'initializing', 'planning'].includes(chain.status)) return
    const workers = chain.status === 'active' ? chain.sessions.filter(entry => this.isWorker(entry) && entry.retiredAt == null).map(entry => entry.sessionId) : []
    for (const sessionId of [chain.currentSessionId, ...workers]) {
      if (typeof sessionId === 'string' && this.ctx.get('agents')?.get(sessionId) === undefined) void this.reviveSession(chainId, sessionId)
    }
  }

  /**
   * H05: run `work` once DSH can open a session here (its sessionController or subagents service is published). The
   * real host may publish them after this plugin starts: they are looked for again each second for half a minute, and
   * `work` runs after that anyway (it then says it could not open one).
   * @param {() => void} work - what opens a session.
   * @param {number} [tries] - looks so far.
   * @returns {void}
   */
  whenSessionsOpen(work, tries = 0) {
    if (this.unloaded) return
    const ready = this.ctx.get('sessionController') !== undefined || typeof this.ctx.get('subagents')?.startActivation === 'function'
    if (ready || tries >= 30) {
      work()
      return
    }
    setTimeout(() => this.whenSessionsOpen(work, tries + 1), 1000).unref?.()
  }

  /**
   * H05: load one session of a chain through `sessionController.resolveAgent` (it merges concurrent loads). A load that
   * fails leaves a to-do with the Host's reason: a blocker on the chain for its head, on the worker for a worker; clearing
   * it in the panel loads it again.
   * A worker DSH does not know that never asked the model (DSH stopped before it wrote the new session down, #3) left
   * nothing behind: its features go to a new one.
   * @param {string} chainId - chain identity.
   * @param {string} sessionId - its head or a worker.
   * @returns {Promise<{ ok: boolean, reason?: string, lost?: boolean }>} whether it is loaded now, and why not; `lost`: such a worker.
   */
  reviveSession(chainId, sessionId) {
    const pending = this.revivals.get(sessionId)
    if (pending !== undefined) return pending
    const run = (async () => {
      let found
      try {
        const controller = this.ctx.get('sessionController')
        found = typeof controller?.resolveAgent === 'function' ? await controller.resolveAgent(sessionId) : { error: new Error('DSH offers no session controller') }
      } catch (error) {
        found = { error }
      }
      if (this.unloaded) return { ok: found?.agent !== undefined }
      let located
      try {
        located = this.findChain(chainId)
      } catch {
        return { ok: found?.agent !== undefined }
      }
      const { chain, store } = located
      const head = chain.currentSessionId === sessionId
      if (found?.agent !== undefined) {
        this.record(store, chainId, { kind: 'session.revived', actor: 'system', detail: { sessionId, role: head ? 'head' : 'worker' } })
        // P53: a launch a restart cut off was tried again before its planning session was loaded (refused: not loaded).
        if (head && chain.status === 'planning' && chain.launchPlan?.auto?.interrupted === true) void this.maybeAutoLaunch?.(chainId)
        return { ok: true }
      }
      const error = found?.error
      const reason = `${error?.code ?? error?.name ?? 'error'}: ${String(error?.message ?? error).slice(0, 300)}`
      this.record(store, chainId, { kind: 'session.revive-failed', actor: 'host', detail: { sessionId, reason } })
      const lost = !head && error?.code === 'session/not-found' && (chain.tokenMarks?.[sessionId]?.tokens ?? 0) === 0
      // One whose group is still opening is the launch's, which goes again by itself (resumeOpening).
      const opening = [...(chain.launchPlan?.partial ?? []), ...(chain.launchPlan?.results ?? [])].some(result => result?.opening?.sessionId === sessionId)
      if (lost && (opening || this.replaceLostWorker(chain, store, sessionId))) return { ok: false, reason, lost }
      const action = `DSH 重启后没能恢复${head ? '链头' : '工作'}会话 ${sessionId}（宿主回：${reason}）。处理好原因后在接力面板「已做完，解除阻塞」，插件会再恢复一次。`
      if (head) {
        if (chain.blocker == null) this.recordBlocker(store, chainId, { kind: 'external', who: 'human', action })
      } else this.holdWorkerFault(sessionId, 'revive-failed', action, chainId)
      return { ok: false, reason, ...(lost ? { lost } : {}) }
    })().finally(() => this.revivals.delete(sessionId))
    this.revivals.set(sessionId, run)
    return run
  }

  /**
   * #3: put the open features of a worker DSH lost before its first turn back in line, for a new session, and take it off
   * the chain.
   * @param {object} chain - chain record.
   * @param {ChainStore} store - its store.
   * @param {string} sessionId - the worker.
   * @returns {boolean} whether it was replaced.
   */
  replaceLostWorker(chain, store, sessionId) {
    const entry = chain.sessions.find(session => session.sessionId === sessionId)
    if (chain.status !== 'active' || entry === undefined || !this.isWorker(entry) || entry.retiredAt != null) return false
    if (this.guard.tamperOf(chain.chainId) !== null) return false
    const owned = (store.readFeatures(chain.chainId)?.features ?? []).filter(feature => feature.assignedSessionId === sessionId && !feature.passes)
    if (owned.length > 0) store.patchFeatures(chain.chainId, owned.map(feature => ({ id: feature.id, assignedSessionId: null })))
    store.update(chain.chainId, (record) => { record.sessions = record.sessions.filter(session => session.sessionId !== sessionId) })
    this.members.delete(sessionId)
    // A group still waiting to open takes its features itself.
    const waiting = new Set((chain.launchPlan?.results ?? []).filter(result => result.waiting === true).flatMap(result => chain.launchPlan.groups?.find(group => group.id === result.id)?.features ?? []))
    this.putBackInLine(store.readChain(chain.chainId) ?? chain, store, entry, { split: [], onlyVerify: [], notStarted: owned.filter(feature => !waiting.has(feature.id)) })
    this.record(store, chain.chainId, { kind: 'worker.lost', actor: 'system', detail: { sessionId, features: owned.map(feature => feature.id) } })
    this.kickDelegations(chain.chainId)
    return true
  }

  /**
   * Drop every pending re-check of one chain.
   * @param {object} chain - chain record.
   * @returns {void}
   */
  clearChainTimers(chain) {
    for (const session of chain.sessions) this.clearTimer(session.sessionId)
  }

  /**
   * The wrap-up clock stood still while the person kept the session stopped: move it on by that long, so their next words
   * are not cut off by a deadline that passed meanwhile (#4).
   * @param {string} sessionId - the session.
   * @param {number} began - when it was stopped.
   * @param {object} chain - its chain.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @returns {void}
   */
  giveBackWrapupTime(sessionId, began, chain, store) {
    const stats = this.statsFor(sessionId)
    const head = chain.currentSessionId === sessionId && typeof chain.wrapupAt === 'string'
    // After a restart the chain alone still knows when the wrap-up went out.
    const sent = stats.wrapupSentAt !== 0 ? stats.wrapupSentAt : head ? Date.parse(chain.wrapupAt) : NaN
    if (!Number.isFinite(sent) || !Number.isFinite(began)) return
    const now = Date.now()
    const at = sent + now - Math.max(began, sent)
    if (stats.wrapupSentAt !== 0) stats.wrapupSentAt = at
    if (stats.staleLockSeenAt !== undefined) stats.staleLockSeenAt += now - Math.max(began, stats.staleLockSeenAt)
    if (!head) return
    try {
      store.update(chain.chainId, record => { record.wrapupAt = new Date(at).toISOString() })
    } catch (error) {
      this.warn(`could not record the wrap-up time of ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Re-attach the wrap-up deadline after a plugin reload.
   * Without this the persisted `wrapupAt` would only be noticed by the next idle
   * event, which never comes for a session that is already idle.
   * @param {object} agent - live agent.
   * @returns {void}
   */
  scheduleWrapupDeadline(agent) {
    if (agent === undefined) return
    const membership = this.locate(agent.session)
    if (membership === undefined) return
    const { chain } = membership
    if (chain.currentSessionId !== agent.session.id) return
    if (typeof chain.wrapupAt !== 'string') return
    const at = Date.parse(chain.wrapupAt)
    if (!Number.isFinite(at)) return
    // Re-check at whichever deadline comes first: the wrap-up timeout or the
    // shorter stale-brief grace.
    const minutes = Math.min(this.config.wrapupTimeoutMinutes, this.config.staleHandoffMinutes)
    this.scheduleEvaluate(agent.session.id, at + minutes * 60_000 - Date.now())
  }

  /**
   * Note that a session was loaded (again) by the host.
   * The host disarms goals each time a session is loaded, so each load gets one re-arm attempt.
   * @param {string} sessionId - the loaded session.
   * @param {object} [agent] - its agent: what its inbox holds now was queued before the load (#5).
   * @returns {void}
   */
  sessionLoaded(sessionId, agent) {
    const stats = this.stats.get(sessionId)
    if (stats !== undefined) stats.rearmChecked = false
    if (agent !== undefined && inboxHolds(agent)) this.statsFor(sessionId).leftInInbox = new Set([...agent.inbox.nextTurn, ...agent.inbox.nextStep].map(message => message.id))
    else if (stats !== undefined) delete stats.leftInInbox
  }

  /**
   * #5: DSH brings back what was queued for a session when it stopped (a person's words sent while a turn ran), but starts
   * no turn for it: the session would stay idle, and every evaluation would wait for its inbox. Hand its last message in
   * again, the way DSH's own queue action does: that wakes it, and it takes them all up in their order. Once per load.
   * @param {object} agent - an idle session whose inbox holds something.
   * @returns {void}
   */
  startLeftInbox(agent) {
    const stats = this.stats.get(agent.id)
    if (stats?.leftInInbox === undefined) return
    const membership = this.locate(agent.session)
    if (membership === undefined) return
    const { chain } = membership
    const entry = chain.sessions.find(session => session.sessionId === agent.id)
    if (entry === undefined || entry.retiredAt != null || !['active', 'initializing', 'planning', 'reviewing'].includes(chain.status)) return
    if (!this.claims.claim(chain.chainId) || this.guard.tamperOf(chain.chainId) !== null) return
    if (this.heldForPerson(agent.id) || this.heldForDriver(agent.id)) return
    const turn = agent.inbox.nextTurn.at(-1)
    const message = turn ?? agent.inbox.nextStep.findLast(item => item.source?.kind === 'user')
    if (!stats.leftInInbox.has(message.id)) return
    try {
      agent.inbox.remove(message.id)
      if (turn !== undefined) agent.followup(message)
      else agent.steer(message)
      delete stats.leftInInbox
    } catch (error) {
      // H06: refused while DSH publishes one of the session's events; nothing was taken out.
      this.warn(`could not start the queued turn of ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
      this.scheduleEvaluate(agent.id, 2000)
      return
    }
    this.record(membership.store, chain.chainId, { kind: 'session.queue-started', actor: 'system', detail: { sessionId: agent.id } })
  }

  /**
   * Stop a goal that belongs to a deleted chain when its session is opened.
   * Deleting a chain while its head was unloaded cannot pause that goal: there
   * is no live agent to hand to the goal service. When the session is opened
   * again, this is the first chance to stop the round driver. No marker is
   * written because the chain record is in the trash; a restored chain keeps
   * this goal paused until a human resumes it.
   * @param {object} agent - the loaded session.
   * @returns {boolean} true when this call paused a goal.
   */
  pauseGoalForDeletedSession(agent) {
    if (agent === undefined || typeof agent.id !== 'string') return false
    // The same session may have started a new chain after the old one was
    // deleted; a live membership always wins over a tombstone.
    if (this.locate(agent.session) !== undefined) return false
    let entry
    try {
      entry = this.trashIndex.findSession(agent.id)
    } catch (error) {
      this.warn(`cannot read the deleted-chain index for ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
    if (entry === undefined) return false
    try {
      if (!this.storeFor(entry.truthDir).trashExists(entry.chainId)) return false
    } catch {
      return false
    }
    const goals = this.ctx.get('goals')
    const view = this.goalOf(agent)
    if (view === undefined || view.phase !== 'active' || view.activation === 'disarmed'
      || typeof goals?.pause !== 'function') return false
    try {
      goals.pause(agent, { id: view.id, revision: view.revision })
      return true
    } catch (error) {
      this.warn(`could not pause the goal of deleted-chain session ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  /**
   * Bring a chain in line with its head goal when the goal changes.
   * A goal that stops blocking must clear the blocker even when no idle event
   * follows: the human resumed or cleared the goal in the composer, and the
   * panel would otherwise keep showing "blocked" and the chain would stay
   * paused. A goal that starts blocking gets the blocker immediately.
   * A blocker owned by the model is left alone.
   * @param {string} chainId - chain identity.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @returns {object|undefined} the chain after reconciliation.
   */
  reconcileGoalBlocker(chainId, store) {
    const chain = store.readChain(chainId)
    if (chain === undefined) return undefined
    if (chain.status === 'done' || chain.status === 'failed') return chain
    if (typeof chain.currentSessionId !== 'string' || chain.currentSessionId.length === 0) return chain
    const before = chain.blocker
    if (before !== null && before !== undefined && !isGoalOwnedBlocker(before)) return chain
    const wasGoalOwned = isGoalOwnedBlocker(before)
    const agent = this.ctx.get('agents')?.get(chain.currentSessionId)
    if (agent === undefined) return chain
    // syncGoalBlocker records the blocker.cleared of a resumed goal (P16: once, for every caller).
    const blocked = this.syncGoalBlocker(chain, store, agent)
    const updated = store.readChain(chainId)
    if (!blocked && wasGoalOwned && updated !== undefined
      && updated.status === 'active' && updated.blocker === null) {
      this.restartSupervision(chainId, store)
    }
    return updated ?? chain
  }

  /**
   * Reconcile one session's chain after a goal change.
   * Only the current head owns the chain's blocker; worker goal changes do not.
   * @param {string} sessionId - session whose goal changed.
   * @returns {object|undefined} the chain after reconciliation.
   */
  reconcileGoalBlockerForSession(sessionId) {
    const agent = this.ctx.get('agents')?.get(sessionId)
    if (agent === undefined) return undefined
    const membership = this.locate(agent.session)
    if (membership === undefined) return undefined
    if (membership.chain.currentSessionId !== sessionId) {
      // H07: the round driver blocks a worker's goal out of rounds after the idle look already passed: look again.
      const phase = this.goalOf(agent)?.phase
      if (agent.status === 'idle' && (phase === 'blocked' || phase === 'complete')
        && membership.chain.sessions.some(entry => entry.sessionId === sessionId && this.isWorker(entry))) this.scheduleEvaluate(sessionId, 0)
      return undefined
    }
    return this.reconcileGoalBlocker(membership.chain.chainId, membership.store)
  }

  /** Per-session supervisor state. */
  statsFor(sessionId) {
    let stats = this.stats.get(sessionId)
    if (stats === undefined) {
      stats = newStats()
      this.stats.set(sessionId, stats)
    }
    return stats
  }

  /**
   * Note that a session produced an event.
   * The truth source records finished features, not the work in flight: a head
   * reads, edits, runs tests, and waits for jobs long before it writes one. That
   * work is the progress the stall check must see. The marker is process-local,
   * so after a reload the truth-source age decides again until the next event.
   * CR13: a new session keeps its place until its first turn starts. What the plugin does to it before that (its title,
   * its permission) writes events too, and its brief may be a while away (a group's worktree is prepared first).
   * @param {string} sessionId - the session that produced the event.
   * @param {string} [type] - the event's type.
   * @returns {void}
   */
  noteActivity(sessionId, type = 'turn/start') {
    const now = Date.now()
    if (type === 'turn/start') this.freshSessions?.delete(sessionId)
    if (this.stats.has(sessionId) || this.members.has(sessionId)) {
      const stats = this.statsFor(sessionId)
      stats.lastEventAt = now
      stats.hadEvent = true
      return
    }
    this.recentActivity.delete(sessionId)
    this.recentActivity.set(sessionId, now)
    if (this.recentActivity.size > 512) {
      const oldest = this.recentActivity.keys().next().value
      if (oldest !== undefined) this.recentActivity.delete(oldest)
    }
  }

  /**
   * Queue a relay notice for one session. When the session is running (or already has a turn
   * queued), notices are held and delivered together at its next step boundary or idle, so a
   * burst of worker reports, verify notices or review outcomes does not wake one turn per notice.
   * @param {string} sessionId - target session.
   * @param {string} text - notice text.
   * @param {{ deliver?: 'steer'|'inject' }} [options] - busy-session delivery: steer (the default,
   *   consumed at the next step, wakes an idle driver) or inject (context only, no wake).
   * @returns {boolean} whether it was queued or buffered.
   */
  notifySession(sessionId, text, options) {
    return this.notifyAgent(this.ctx.get('agents')?.get?.(sessionId), text, options)
  }

  /**
   * Like {@link RelayEngine#notifySession} for an agent already looked up.
   * @param {object|undefined} agent - target agent.
   * @param {string} text - notice text.
   * @param {{ deliver?: 'steer'|'inject' }} [options] - busy-session delivery mode.
   * @returns {boolean} whether it was queued or buffered.
   */
  notifyAgent(agent, text, { deliver = 'steer' } = {}) {
    if (agent === undefined || agent === null || typeof text !== 'string' || text.length === 0) return false
    // M19: a session a person stopped keeps its notices until that person speaks to it again.
    if (agent.status === 'idle' && !inboxHolds(agent) && !(typeof agent.id === 'string' && (this.heldForPerson(agent.id) || this.heldForDriver(agent.id)))) {
      try {
        if (typeof agent.followup !== 'function') return false
        agent.followup(this.noticeMessage(text))
        return true
      } catch (error) {
        // H06: refused (DSH is publishing one of the session's events): held, and handed in once that is over.
        this.warn(`could not queue notice for ${agent.id ?? 'session'}: ${error instanceof Error ? error.message : String(error)}`)
        if (typeof agent.id === 'string') queueMicrotask(() => this.flushNotices(agent.id))
      }
    }
    const key = typeof agent.id === 'string' ? agent.id : agent.session?.id
    if (typeof key !== 'string') return false
    const pending = this.pendingNotices.get(key) ?? []
    pending.push({ text, deliver: deliver === 'inject' ? 'inject' : 'steer' })
    this.pendingNotices.set(key, pending)
    return true
  }

  /**
   * Deliver the notices held while a session was busy. A still-running session gets one steer
   * (actionable) and one inject (informational) at its next step instead of a new follow-up turn;
   * an idle session gets one combined follow-up, which also picks up anything an inject might
   * otherwise leave parked.
   * @param {string} sessionId - target session.
   * @returns {boolean} whether anything was queued.
   */
  flushNotices(sessionId) {
    const pending = this.pendingNotices.get(sessionId)
    if (pending === undefined || pending.length === 0) return false
    const agent = this.ctx.get('agents')?.get?.(sessionId)
    if (agent === undefined || typeof agent.followup !== 'function') return false
    try {
      if (agent.status === 'idle') {
        // M19: not into a session a person stopped; its turn after that person's next word takes them.
        if (this.heldForPerson(sessionId)) return false
        // H07: nor into one whose turn ended on a model error: it waits out its backoff (or the blocker raised for it),
        // and its notices go once its goal is resumed.
        if (this.heldForDriver(sessionId)) return false
        agent.followup(this.noticeMessage(pending.map(item => item.text).join('\n')))
        if (this.pendingNotices.get(sessionId) === pending) this.pendingNotices.delete(sessionId)
        return true
      }
      let queued = false
      const steer = pending.filter(item => item.deliver !== 'inject').map(item => item.text)
      const inject = pending.filter(item => item.deliver === 'inject').map(item => item.text)
      if (steer.length > 0) {
        const message = this.noticeMessage(steer.join('\n'))
        if (typeof agent.steer === 'function') { agent.steer(message); queued = true }
        else { agent.followup(message); queued = true }
      }
      if (inject.length > 0) {
        const message = this.noticeMessage(inject.join('\n'))
        if (typeof agent.inject === 'function') { agent.inject(message); queued = true }
        else { agent.followup(message); queued = true }
      }
      // Keep the notices until the delivery above succeeded, so a busy agent that goes away or throws is retried later.
      if (queued && this.pendingNotices.get(sessionId) === pending) this.pendingNotices.delete(sessionId)
      return queued
    } catch (error) {
      this.warn(`could not queue ${pending.length} held notice(s) for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  /**
   * Stop a retired session from spending more of its current turn. DSH's native Agent.cancel
   * aborts the active turn.
   * @param {object|string|undefined} agentOrId - live agent or its session id.
   * @param {string} reason - why it is stopped, for the cancellable activity's cause.
   * @returns {boolean} whether a live session was asked to stop.
   */
  cancelAgent(agentOrId, reason = 'relay session retired') {
    const agent = typeof agentOrId === 'string' ? this.ctx.get('agents')?.get?.(agentOrId) : agentOrId
    if (agent === undefined || agent === null) {
      if (typeof agentOrId === 'string') this.releaseReviewerActivation?.(agentOrId, reason)
      return false
    }
    const sessionId = typeof agent.id === 'string' ? agent.id : agent.session?.id
    if (typeof sessionId === 'string') {
      this.pendingNotices.delete(sessionId)
      this.freshSessions?.delete(sessionId) // CR13: cancelled before its first turn, it never starts one
    }
    let handled = false
    if (typeof agent.cancel === 'function') {
      try {
        agent.cancel({ kind: 'hook', reason }, { keepInbox: false })
        handled = true
      } catch (error) {
        this.warn(`could not cancel ${agent.id ?? 'session'}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // Native cancel discards pending context when keepInbox is false; clear whatever else the
    // inbox still holds so a retired session cannot consume a stale notice on its next wake.
    try {
      agent.inbox?.clear?.()
    } catch (error) {
      this.warn(`could not clear the inbox of ${agent.id ?? 'session'}: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (typeof sessionId === 'string') this.releaseReviewerActivation?.(sessionId, reason)
    return handled
  }

  /**
   * Read DSH's native context composition projection for one live session.
   * @param {object|undefined} session - live DSH session.
   * @returns {{ systemTokens: number, toolsTokens: number, messageTokens: number, totalTokens: number }|null} breakdown.
   */
  contextBreakdownOf(session) {
    if (session === undefined) return null
    const projections = this.ctx.get('sessionProjections')
    if (typeof projections?.getProjections !== 'function') return null
    try {
      const snapshot = projections.getProjections(session, ['contextBreakdown'])
      const value = snapshot?.values?.contextBreakdown
      if (value === null || typeof value !== 'object') return null
      const count = raw => (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : 0)
      const systemTokens = count(value.systemTokens)
      const toolsTokens = count(value.toolsTokens)
      const messageTokens = count(value.messageTokens)
      return { systemTokens, toolsTokens, messageTokens, totalTokens: systemTokens + toolsTokens + messageTokens }
    } catch (error) {
      this.warn(`could not read context breakdown for ${session?.id ?? 'session'}: ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }

  /**
   * Resolve a service from an agent's preset composition, then from the agent context,
   * then from the plugin root. DSH web/desktop mounts isolation-realm rows such as
   * compaction inside the preset group; the native agentPresets
   * registry exposes them through serviceFor(agent, name) because neither the plugin
   * root nor agent.ctx can see across that isolate boundary.
   * @param {object|undefined} agent - live agent whose preset may own the service.
   * @param {string} name - service key.
   * @returns {object|undefined} service instance.
   */
  scopedService(agent, name) {
    if (agent !== undefined && agent !== null) {
      try {
        const fromPreset = this.ctx.get('agentPresets')?.serviceFor?.(agent, name)
        if (fromPreset !== undefined) return fromPreset
      } catch {
        /* fall through to the agent context and plugin root */
      }
      try {
        const scoped = agent.ctx?.get?.(name)
        if (scoped !== undefined) return scoped
      } catch {
        /* fall through to the plugin root */
      }
    }
    return this.ctx.get(name)
  }

  /**
   * Explicit native compaction for one live relay session. DSH's compactNow(agent, signal, commandId)
   * opens the agent's idle maintenance transaction itself, so it is called directly: wrapping it in
   * another runMaintenance makes the inner one refuse as busy (M01). It summarizes useful history
   * even below automatic thresholds; the manual fallback for a session that must keep its context.
   * @param {{ agent?: object, chainId?: string, signal?: AbortSignal, commandId?: string }} [input] -
   *   session or chain to compact; the command's cancellation signal and id when run from /relay.
   * @returns {Promise<{ok: true, chainId: string, sessionId: string, compacted: boolean}>} outcome.
   */
  async compactNow({ agent, chainId, signal, commandId } = {}) {
    const { chain } = this.resolveChain(agent, chainId)
    const target = agent ?? this.ctx.get('agents')?.get?.(chain.currentSessionId)
    if (target === undefined || target === null) {
      throw new RelayError(RELAY_CODES.notFound, `chain ${chain.chainId} has no loaded session to compact`)
    }
    const compaction = this.scopedService(target, 'compaction')
    if (typeof compaction?.compactNow !== 'function') {
      throw new RelayError(RELAY_CODES.invalid, 'this Host does not offer native session compaction')
    }
    try {
      const result = await compaction.compactNow(target, signal ?? new AbortController().signal, commandId)
      return {
        ok: true,
        chainId: chain.chainId,
        sessionId: target.id ?? target.session?.id,
        compacted: result !== null && result !== undefined,
      }
    } catch (error) {
      throw new RelayError(RELAY_CODES.busy, `native compaction did not run: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * M10: the chain a native subagent works for. DSH writes a subagent session's parent into its header
   * (`origin: 'subagent'`, `parentSession`); the chain is the first ancestor's that belongs to one.
   * @param {object|undefined} session - the subagent's DSH session.
   * @returns {{ chain: object, store: object, rootSessionId: string }|undefined} its chain, or undefined.
   */
  subagentMembership(session) {
    const agents = this.ctx.get('agents')
    const seen = new Set()
    let header = session?.header
    while (header?.origin === 'subagent' && typeof header.parentSession === 'string' && !seen.has(header.parentSession)) {
      const parentId = header.parentSession
      seen.add(parentId)
      const found = this.membershipForSession(parentId)
      if (found !== undefined) return { ...found, rootSessionId: parentId }
      header = agents?.get(parentId)?.session?.header
    }
    return undefined
  }

  /** Resolve a session's chain/store, using its live agent session after a reload. */
  membershipForSession(sessionId) {
    if (this.members.has(sessionId)) return this.locate({ id: sessionId })
    // GitHub #122 (DSH native): a new head is prompted before it is written onto the chain record; its first query's
    // usage still belongs to the chain, so the cost cap sees it through the opening record.
    const opening = this.openingHeads?.get(sessionId)
    if (opening !== undefined) {
      const chain = opening.store.readChain(opening.chainId)
      if (chain !== undefined) return { chain, store: opening.store }
    }
    const session = this.ctx.get('agents')?.get(sessionId)?.session
    if (session === undefined) return undefined
    const cwd = session.header?.cwd
    if (typeof cwd !== 'string' || cwd.length === 0) return undefined
    const dir = isAbsolute(this.config.truthDir) ? this.config.truthDir : join(cwd, this.config.truthDir)
    if (!existsSync(dir)) return undefined
    return this.locate(session)
  }

  /**
   * DSH native Interrupt equivalent: cancelling a turn must pause automatic
   * continuation until the human sends that session another message.
   * @param {string} sessionId - session that was cancelled.
   * @param {object} [session] - live DSH session, when the caller has it.
   * @returns {void}
   */
  noteUserInterrupt(sessionId, session) {
    // M17: the round driver cancels the running turn of a goal paused by this plugin as a user cancel.
    if (this.relayPausing.delete(sessionId)) return
    let membership = session === undefined ? undefined : this.locate(session)
    if (membership === undefined) membership = this.membershipForSession(sessionId)
    if (membership === undefined) return
    this.statsFor(sessionId).userInterrupted = true
    try {
      membership.store.update(membership.chain.chainId, (record) => {
        const session = record.sessions.find(entry => entry.sessionId === sessionId)
        if (session !== undefined) session.userInterruptedAt ??= new Date().toISOString()
      })
    } catch (error) {
      this.warn(`could not persist the cancelled turn of ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * M17: pause a goal on this plugin's behalf. The host round driver cancels the running turn
   * of a goal paused from elsewhere with kind 'user'; noting the session first keeps that turn
   * end from being recorded as a human interrupt.
   * @param {object} goals - the host goals service.
   * @param {object} agent - the session whose goal is paused.
   * @param {{ id: string, revision: number }} ref - the goal.
   * @returns {void}
   */
  pauseGoalAsRelay(goals, agent, ref) {
    const running = agent?.status === 'running'
    if (running) this.relayPausing.add(agent.id)
    try {
      goals.pause(agent, ref)
    } catch (error) {
      if (running) this.relayPausing.delete(agent.id)
      throw error
    }
  }

  /**
   * A turn ended without a user cancel: a pause noted for it did not cancel it.
   * @param {string} sessionId - the session.
   * @returns {void}
   */
  turnEndedNormally(sessionId) {
    this.relayPausing.delete(sessionId)
  }

  /**
   * The human spoke again; automatic continuation may resume on the next idle.
   * @param {string} sessionId - session that received a human message.
   * @returns {void}
   */
  clearUserInterrupt(sessionId, chain, store) {
    const stats = this.stats.get(sessionId)
    const held = stats?.userInterrupted === true
    if (stats !== undefined) stats.userInterrupted = false
    const membership = chain !== undefined && store !== undefined
      ? { chain, store }
      : this.membershipForSession(sessionId)
    if (membership === undefined) return
    const stoppedAt = membership.chain.sessions.find(entry => entry.sessionId === sessionId)?.userInterruptedAt
    const recorded = stoppedAt != null
    // H07: the goal the stop left paused or disarmed goes on once the turn this person started is over.
    if (held || recorded) this.statsFor(sessionId).resumeAfterTalk = true
    if (!recorded) return
    this.giveBackWrapupTime(sessionId, Date.parse(stoppedAt), membership.chain, membership.store)
    try {
      membership.store.update(membership.chain.chainId, (record) => {
        const session = record.sessions.find(entry => entry.sessionId === sessionId)
        if (session !== undefined) delete session.userInterruptedAt
      })
    } catch (error) {
      this.warn(`could not clear the cancelled turn of ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Whether a cancelled turn still holds this session out of supervision.
   * Reads the in-memory flag and the durable chain entry, so a reload keeps it.
   */
  isUserInterrupted(chain, sessionId) {
    if (this.stats.get(sessionId)?.userInterrupted === true) return true
    return chain?.sessions?.find(entry => entry.sessionId === sessionId)?.userInterruptedAt != null
  }

  /**
   * M19: an idle session a person stopped is not woken by the plugin's notices: they wait until that person speaks to
   * it again (or presses 「继续」 for a worker).
   * @param {string} sessionId - session identity.
   * @returns {boolean} whether its notices are held.
   */
  heldForPerson(sessionId) {
    if (this.stats.get(sessionId)?.userInterrupted === true) return true
    if (!this.members.has(sessionId)) return false
    const membership = this.membershipForSession(sessionId)
    return membership !== undefined && this.isUserInterrupted(membership.chain, sessionId)
  }

  /**
   * H07: an idle session whose turn ended on a model error is not woken by the plugin's notices: a follow-up turn would
   * ask the model during the backoff (or past the blocker raised for the errors). They wait until its goal is resumed.
   * @param {string} sessionId - session identity.
   * @returns {boolean} whether its notices are held.
   */
  heldForDriver(sessionId) {
    const stop = this.stats.get(sessionId)?.driverStop
    return (stop?.why === 'error' && stop.answered !== true) || stop?.why === 'held'
  }

  /**
   * H07: what ended a session's turn, for the look at its idle that follows. DSH's round driver disarms the goal after a
   * model error or an output cut at max-tokens, and queues no next round after that.
   * @param {string} sessionId - session whose turn ended.
   * @param {{ kind?: string, error?: { code?: string, message?: string }, reason?: { kind?: string } }|undefined} reason - turn/end reason.
   * @returns {void}
   */
  noteTurnEnd(sessionId, reason) {
    if (!this.members.has(sessionId)) return
    const stats = this.statsFor(sessionId)
    stats.lastTurnEndAt = Date.now()
    const kind = reason?.kind
    if (kind === 'error') {
      stats.driverErrors = (stats.driverErrors ?? 0) + 1
      stats.driverStop = { why: 'error', code: String(reason.error?.code ?? 'UNKNOWN'), message: String(reason.error?.message ?? '').slice(0, 300), at: Date.now() }
      return
    }
    if (kind === 'aborted' && reason.reason?.kind !== 'user') return
    stats.driverErrors = 0
    if (kind === 'max-tokens') stats.driverStop = { why: 'max-tokens', at: Date.now() }
    else if (kind === 'aborted') stats.driverStop = null
    // A turn that ended well may be one of its own (a queued notice's, a person's) run after the stop, with the goal still
    // disarmed: the mark stays until the goal goes again (resumeStoppedGoal). The model answers, so no backoff is left.
    else if (stats.driverStop?.why === 'error') stats.driverStop = { ...stats.driverStop, answered: true }
  }

  /**
   * H07: the round driver stopped this session's goal and nobody queues its next round. It goes on after a model error
   * (again after 1, 2, 5, then 15 minutes, never longer than stallMinutes; a balance or credential failure, or more
   * failed turns in a row than DRIVER_ERROR_RETRIES, waits for a human through a blocker instead), after an output cut
   * at max-tokens (at once), once the blocker raised for errors is cleared, and once the turn a person started after
   * stopping the session is over.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object} agent - the live head or worker, idle.
   * @param {object|undefined} view - its plugin goal.
   * @param {{ worker?: boolean, blocked?: boolean }} [state] - worker: a delegated worker; blocked: a blocker still holds it.
   * @returns {boolean} whether this look decided on the goal (resumed it, waits to, or raised a blocker).
   */
  resumeStoppedGoal(chain, store, agent, view, { worker = false, blocked = false } = {}) {
    const stats = this.statsFor(agent.id)
    const stop = stats.driverStop ?? null
    const talked = stats.resumeAfterTalk === true
    if (stop === null && !talked) return false
    if (agent.status !== 'idle' || this.isUserInterrupted(chain, agent.id)) return false
    if (view === undefined || view.phase === 'complete' || (view.phase === 'active' && view.activation === 'armed')) {
      // It goes again (or is gone): nothing is left to resume.
      const held = this.heldForDriver(agent.id)
      stats.driverStop = null
      stats.resumeAfterTalk = false
      // H07: the notices held while it waited go now.
      if (held) queueMicrotask(() => this.flushNotices(agent.id))
      return false
    }
    if (blocked || this.isWrapping(chain) || (chain.pendingHandoff !== null && chain.pendingHandoff !== undefined)) return false
    const resumable = (view.phase === 'active' && view.activation === 'disarmed') || (talked && view.phase === 'paused')
    // Out of rounds is the handoff's; a goal some pause still holds is released by whoever paused it.
    if (!resumable || view.roundsStarted >= view.maxGoalRounds) return false
    const goals = this.ctx.get('goals')
    if (typeof goals?.resume !== 'function') return false
    const why = talked ? 'talk' : stop.why
    const detail = { sessionId: agent.id, goalId: view.id }
    if (!talked && stop.why === 'error' && stop.answered !== true) {
      const errors = stats.driverErrors ?? 1
      const fatal = DRIVER_FATAL_CODES.has(stop.code)
      if (fatal || errors > DRIVER_ERROR_RETRIES) {
        const action = fatal
          ? `模型服务拒绝了${worker ? `工作会话 ${agent.id} 的` : '链头的'}请求（${stop.code}：${stop.message}），余额或密钥的问题等不好。充值或更换密钥后，在接力面板「已做完，解除阻塞」，会话接着干。`
          : `模型服务连续 ${errors} 轮报错（${stop.code}：${stop.message}），${worker ? `工作会话 ${agent.id}` : '链头'}按 1、2、5、15 分钟退避重试后仍失败。确认模型服务恢复后，在接力面板「已做完，解除阻塞」，会话接着干。`
        stats.driverStop = { why: 'held', at: Date.now() }
        stats.driverErrors = 0
        this.record(store, chain.chainId, { kind: 'driver.failed', actor: 'host', detail: { ...detail, code: stop.code, errors, fatal } })
        if (worker) {
          this.holdWorkerFault(agent.id, stop.code, action)
          const fresh = store.readChain(chain.chainId)
          const entry = fresh?.sessions.find(session => session.sessionId === agent.id)
          if (entry !== undefined) this.syncWorkerGoal(fresh, store, entry)
        } else {
          this.recordBlocker(store, chain.chainId, { kind: 'external', who: 'human', action })
        }
        return true
      }
      const minutes = Math.min(this.config.stallMinutes, CONTINUE_BACKOFF_MINUTES[Math.min(errors, CONTINUE_BACKOFF_MINUTES.length) - 1])
      const wait = minutes * 60_000 - (Date.now() - stop.at)
      if (wait > 0) {
        this.scheduleEvaluate(agent.id, wait)
        return true
      }
      Object.assign(detail, { code: stop.code, attempt: errors })
    }
    try {
      goals.resume(agent, { id: view.id, revision: view.revision })
    } catch (error) {
      // H06: refused while DSH publishes one of the session's events: the next look tries again.
      this.warn(`could not resume the goal of ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
      this.scheduleEvaluate(agent.id, 2000)
      return true
    }
    stats.driverStop = null
    stats.resumeAfterTalk = false
    this.record(store, chain.chainId, { kind: 'goal.resumed', actor: 'system', detail: { ...detail, why } })
    return true
  }

  /**
   * H07: a session marked the goal the plugin gave it complete (update_goal) while the chain still has work for it: the
   * round driver queues nothing after that. It gets a fresh goal; the GOAL_COMPLETE_REBUILDS-th time in a row with no
   * feature passing between, a blocker asks a human instead.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object} agent - the live head or worker, idle.
   * @param {object} entry - its session entry.
   * @param {object|undefined} view - its goal.
   * @param {{ worker?: boolean, open: Array<object> }} state - worker: a delegated worker; open: the unfinished features that are its work.
   * @returns {boolean} whether this look decided on the goal.
   */
  rebuildCompletedGoal(chain, store, agent, entry, view, { worker = false, open }) {
    if (view?.phase !== 'complete' || entry?.goalSeeded !== true || view.id !== entry.goalId) return false
    if (agent.status !== 'idle' || this.isUserInterrupted(chain, agent.id)) return false
    if (chain.status !== 'active' && chain.status !== 'initializing') return false
    if (this.isWrapping(chain) || (chain.pendingHandoff !== null && chain.pendingHandoff !== undefined)) return false
    const features = store.readFeatures(chain.chainId)?.features ?? []
    // A head still writing its list has its work ahead of it; otherwise only open features keep the goal going.
    if (open.length === 0 && (worker || features.length > 0)) return false
    const stats = this.statsFor(agent.id)
    const passed = features.filter(feature => feature.passes === true).length
    if (stats.rebuildMark !== passed) stats.goalRebuilds = 0
    stats.rebuildMark = passed
    const detail = { sessionId: agent.id, from: view.id, open: open.slice(0, 20).map(feature => feature.id) }
    if ((stats.goalRebuilds ?? 0) >= GOAL_COMPLETE_REBUILDS - 1) {
      stats.goalRebuilds = 0
      const action = `${worker ? `工作会话 ${agent.id}` : '链头'}连续 ${GOAL_COMPLETE_REBUILDS} 次把目标标成完成，但 ${detail.open.join('、') || '功能清单'} 还没完成，插件不再替它重建目标。看一下它的会话为什么认为做完了，必要时在会话里说明还剩什么，然后在接力面板「已做完，解除阻塞」，目标会重建、接着干。`
      this.record(store, chain.chainId, { kind: 'goal.complete-repeated', actor: 'system', detail })
      if (worker) this.holdWorkerFault(agent.id, 'goal-complete', action)
      else this.recordBlocker(store, chain.chainId, { kind: 'external', who: 'human', action })
      return true
    }
    let id
    if (worker) {
      this.seedClusterWorkerGoal(chain, store, agent.id, undefined)
      id = store.readChain(chain.chainId)?.sessions.find(session => session.sessionId === agent.id)?.goalId
    } else {
      id = this.ensureHeadGoal(chain, store, agent)
    }
    if (typeof id !== 'string' || id === view.id) {
      // Refused (DSH publishing one of the session's events, say): the next look tries again.
      this.scheduleEvaluate(agent.id, 2000)
      return true
    }
    stats.goalRebuilds = (stats.goalRebuilds ?? 0) + 1
    stats.driverStop = null
    stats.resumeAfterTalk = false
    this.record(store, chain.chainId, { kind: 'goal.rebuilt', actor: 'system', detail: { ...detail, goalId: id, why: 'marked-complete', count: stats.goalRebuilds } })
    return true
  }

  /**
   * Current context pressure of one session, with the wrap-up and handoff lines that hold for it.
   * M21: the host's compaction-basic compacts at min(window × thresholdRatio, window − output reserve − headroomTokens)
   * of its own token estimate; on a 200k window with 32k reserved that is 51 %, on 128k / 8k 43 %, under the configured
   * lines. The handoff line is kept a margin under that line and the wrap-up line under the handoff line in the
   * configured proportion, so the plugin hands off before the host compacts.
   * @param {object} session - session to measure.
   * @returns {{ tokens: number, window: number, ratio: number, wrapupRatio: number, handoffRatio: number, compactRatio: number|null }} pressure.
   */
  pressure(session) {
    const meter = this.ctx.get('tokenMeter')
    const configured = { wrapupRatio: this.config.wrapupRatio, handoffRatio: this.config.handoffRatio, compactRatio: null }
    if (meter === undefined) return { tokens: 0, window: 0, ratio: 0, ...configured }
    let tokens = 0
    let window = 0
    try {
      const pressure = meter.contextPressure(session)
      tokens = typeof pressure?.pressureTokens === 'number' ? pressure.pressureTokens : 0
      window = typeof pressure?.contextWindow === 'number' ? pressure.contextWindow : 0
      // M21: the host compacts on its estimate, which runs ahead of the last request's usage; judge on the larger.
      const measured = typeof meter.measure === 'function' ? meter.measure(session) : undefined
      if (typeof measured?.totalTokens === 'number' && measured.totalTokens > tokens) tokens = measured.totalTokens
    } catch (error) {
      this.warn(`pressure read failed for ${session.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
    const host = this.hostCompactTokens(session, window)
    // DSH: a configured token ceiling lowers the effective wrap-up window without
    // touching the model adapter's own compaction settings.
    const cap = this.config.compactTokenLimit ?? 0
    if (cap > 0) window = window > 0 ? Math.min(window, cap) : cap
    const ratio = window > 0 ? tokens / window : 0
    if (host === undefined || window <= 0) return { tokens, window, ratio, ...configured }
    const compactRatio = host / window
    const handoffRatio = Math.min(this.config.handoffRatio, compactRatio * HOST_COMPACT_MARGIN)
    const wrapupRatio = Math.min(this.config.wrapupRatio, handoffRatio * this.config.wrapupRatio / this.config.handoffRatio)
    return { tokens, window, ratio, wrapupRatio, handoffRatio, compactRatio }
  }

  /**
   * M21: the token count at which the host's automatic compaction (compaction-basic) compacts this session, by its own
   * formula (resolveCompactSpec): min(window × thresholdRatio, window − the routed request's maxTokens − headroomTokens),
   * with an exact provider/model policy over the defaults. Undefined when no automatic compaction runs or it says
   * nothing of its settings.
   * @param {object} session - the session.
   * @param {number} window - its model's context window.
   * @returns {number|undefined} tokens.
   */
  hostCompactTokens(session, window) {
    if (!(window > 0)) return undefined
    try {
      const config = this.scopedService(this.ctx.get('agents')?.get?.(session.id), 'compaction')?.config
      if (config === null || typeof config !== 'object' || config.auto === false || typeof config.thresholdRatio !== 'number') return undefined
      const route = session.requestHeader?.()?.config
      const policy = (Array.isArray(config.modelPolicies) ? config.modelPolicies : []).find(item => item.provider === route?.provider && item.model === route?.model)
      const thresholdRatio = policy?.thresholdRatio ?? config.thresholdRatio
      const headroom = policy?.headroomTokens ?? config.headroomTokens ?? 65_536
      const reserve = typeof route?.maxTokens === 'number' ? route.maxTokens : 0
      const tokens = Math.floor(Math.min(window * thresholdRatio, window - reserve - headroom))
      return tokens > 0 ? tokens : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Start a chain and adopt the calling session as its initializer.
   * @param {{ agent: object, objective: string, cwd?: string, maxHandoffs?: number }} input - start input.
   * @returns {object} start result.
   */
  start(input) {
    return this.beginChain(input, { cluster: false })
  }

  /**
   * Start a cluster chain: the calling session becomes the planning session.
   * Differs from `start` in that plan mode is wanted rather than refused (the session is switched into
   * it when the Host offers the service), the chain waits in `planning` until a human confirms a launch,
   * and the session receives the planning prompt instead of the initializer prompt.
   * @param {{ agent: object, objective: string, cwd?: string, maxHandoffs?: number }} input - start input.
   * @returns {object} start result, with `mode: 'cluster'`.
   */
  startCluster(input) {
    return this.beginChain(input, { cluster: true })
  }

  /**
   * Review of 1.15.0 (M28): the shell a chain's verify command runs in: the one sealed with its approval, else the
   * chain's (`chain.verifyShell`, 'pwsh' for a chain started on Windows under the host's PowerShell), else 'sh': sh, and
   * on Windows Git Bash (cmd.exe without it), as every chain started before ran its commands.
   * @param {object} chain - chain record.
   * @param {string} command - command line.
   * @returns {'pwsh'|'sh'} shell.
   */
  verifyShellOf(chain, command) {
    return this.guard.commandShells(chain.chainId)[command] ?? (chain.verifyShell === 'pwsh' ? 'pwsh' : 'sh')
  }

  /** M28: a verify command exited 0 in this chain (`chain.verifyGreen`): a syntax failure of it later is counted. */
  noteGreen(chainId, command) {
    try {
      const { chain, store } = this.findChain(chainId)
      if ((chain.verifyGreen ?? []).includes(command)) return
      store.update(chainId, (record) => { record.verifyGreen = [...new Set([...(record.verifyGreen ?? []), command])] })
    } catch (error) {
      this.warn(`could not note the passing run of ${command} in ${chainId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Create a chain and adopt the calling session as its first session.
   * @param {{ agent: object, objective: string, cwd?: string, maxHandoffs?: number }} input - start input.
   * @param {{ cluster: boolean }} options - whether this is the cluster variant.
   * @returns {object} start result.
   */
  beginChain({ agent, objective, cwd, maxHandoffs, sources }, { cluster }) {
    const workspace = cwd ?? agent.session.header?.cwd
    if (typeof workspace !== 'string' || workspace.length === 0) {
      throw new RelayError(RELAY_CODES.invalid, 'the session has no working directory; pass cwd explicitly')
    }
    // Nothing is written yet: a chain started from an unapproved plan would lock
    // the objective in before the plan exists. A cluster chain is the opposite: it starts
    // so that the plan can be made.
    if (!cluster && this.planActive(agent)) {
      throw new RelayError(RELAY_CODES.invalid, 'plan mode is active: finish the plan and have it approved first, then call relay_start and write the approved plan into PLAN.md and features.json')
    }
    const active = this.locate(agent.session)
    // GitHub #82 E-F5: a session the chain retired (it handed the chain to a background head) is free to start another.
    const retiredFrom = active?.chain.sessions.find(joined => joined.sessionId === agent.session.id)?.retiredAt != null
    if (active !== undefined && !retiredFrom && active.chain.status !== 'done' && active.chain.status !== 'failed') {
      // GitHub #45: a chain whose directory went with its workspace holds its sessions until a person deletes it.
      const gone = !existsSync(join(active.store.truthDir, active.chain.chainId))
      throw new RelayError(RELAY_CODES.invalid, `this session already belongs to chain ${active.chain.chainId}${gone ? ', whose directory is gone: delete that chain in the relay panel, then start again' : ''}`)
    }
    // SB1: the baseline is read and checked before anything is written; a bad one creates no chain.
    const baseline = sources === undefined ? undefined : loadBaseline(workspace, sources)
    const store = this.attach(ChainStore.forCwd(workspace, this.config.truthDir))
    const chain = store.create({
      objective,
      cwd: workspace,
      maxHandoffs: maxHandoffs ?? this.config.maxHandoffs,
    })
    const skeleton = skeletonTruth(objective)
    store.writeFeatures(chain.chainId, skeleton.features)
    store.writeText(store.paths(chain.chainId).plan, skeleton.plan)
    if (cluster) store.writeText(store.paths(chain.chainId).spec, skeleton.spec)
    store.writeProgress(chain.chainId, skeleton.progress)
    store.writeHandoff(chain.chainId, skeleton.handoff)
    store.writeText(store.paths(chain.chainId).decisions, skeleton.decisions)
    store.writeText(store.paths(chain.chainId).traps, skeleton.traps)
    store.writeText(store.paths(chain.chainId).history, skeleton.history)
    store.ensureGitignore(chain.chainId)
    this.claims.claim(chain.chainId)
    const joinedAt = new Date().toISOString()
    // An existing session carries usage from before this chain (and maybe from earlier chains):
    // keep it as the mark's offset so only growth from here is charged.
    const usageBaseline = this.usageBaseline(agent.session)
    const billingBaseline = this.billingBaseline(agent.session)
    // Review of 1.15.0 (M28): on Windows the host gives the model PowerShell; the chain's commands run in it too.
    const verifyShell = process.platform === 'win32' && this.ctx.get('shell')?.program?.dialect === 'pwsh' ? 'pwsh' : undefined
    // Not a submodule: what it holds cannot be told by its name.
    const loose = uncommittedFiles(workspace, store.truthDir)?.filter(file => !isFolder(join(workspace, file))) ?? null
    const looseAround = uncommittedAround(workspace)
    const looseCode = loose?.filter(isDeliveredCode) ?? null
    // Many loose notes must not cost the record of the code files.
    const looseDocuments = loose?.filter(file => isDocument(file) && !isDeliveredCode(file)) ?? []
    const looseAtStart = looseCode === null || looseCode.length > 200
      ? null
      : Object.fromEntries([...looseCode, ...(looseDocuments.length > 200 ? [] : looseDocuments)].map(file => [file, contentMark(join(workspace, file))]))
    const updated = store.update(chain.chainId, record => {
      if (verifyShell !== undefined) record.verifyShell = verifyShell
      record.sessions.push({
        sessionId: agent.session.id,
        role: 'initializer',
        index: 0,
        joinedAt,
        compactions: 0,
        parentSessionId: null,
        handoffHashAtJoin: handoffHash(skeleton.handoff),
      })
      record.currentSessionId = agent.session.id
      // What the independent review diffs against at the end.
      record.baseCommit = gitHead(workspace)
      // claude-longtask-relay #128 2: what was not committed before the chain began is not its delivery.
      record.looseAtStart = looseAtStart
      // DSH #6 B4: every one by name, a picture or an editor's folder too, for what may hold a worktree group back.
      const names = [loose ?? [], looseAround].flatMap(list => (list.length <= 1000 ? list : []))
      if (names.length > 0) record.looseNames = names
      // The list is not frozen yet; the first accepted checkpoint flips this. A cluster chain
      // stays `planning` until a human launches it.
      record.status = cluster ? 'planning' : 'initializing'
      if (cluster) record.mode = 'cluster'
      // SB1/SB3: kept in relay.json, which the plugin seals from creation; `confirmed` is written by the plugin at the start, then only by the panel.
      if (baseline !== undefined) record.sources = { file: baseline.file, set: baseline.set, importHash: baseline.hash, importedAt: joinedAt, confirmed: null }
      if (usageBaseline !== null) {
        record.tokenMarks = {
          ...(record.tokenMarks ?? {}),
          [agent.session.id]: {
            tokens: usageBaseline.total,
            uncached: usageBaseline.uncached,
            cached: usageBaseline.cached,
            cacheWrite: usageBaseline.cacheWrite,
            output: usageBaseline.output,
            ...(billingBaseline === null ? {} : {
              billing: billingBaseline,
              billingOffset: { full: { ...billingBaseline.full }, offPeak: { ...billingBaseline.offPeak } },
            }),
            offset: {
              uncached: usageBaseline.uncached,
              cached: usageBaseline.cached,
              cacheWrite: usageBaseline.cacheWrite,
              output: usageBaseline.output,
            },
          },
        }
      }
    })
    if (baseline !== undefined) {
      store.appendProgress(chain.chainId, `- [${joinedAt}] source baseline ${baseline.file}: set ${baseline.set}, ${baseline.items.length} items (sha256 ${baseline.hash.slice(0, 12)})\n`)
      // SB8: a workspace that keeps its truth out of git still commits baselines and ledgers.
      if (!this.config.commitTruth) this.ensureLedgerGitignore(store)
    }
    const ledgerWarning = baseline === undefined ? undefined : this.noteLedgerIgnored(store.readChain(chain.chainId) ?? chain, store, 'start')
    this.remember(updated, store)
    this.members.set(agent.session.id, { chainId: chain.chainId, truthDir: store.truthDir })
    this.misses.delete(agent.session.id)
    // Retro P1: fresh supervisor state; what an earlier chain left here (a wrap-up sent, ready) is not this chain's.
    this.stats.set(agent.session.id, newStats())
    // Native goals are the only automatic continuation loop on DSH 0.3: every
    // head gets a goal at the start, not only a cluster head or a handoff successor.
    if (!cluster) {
      this.releaseStalePluginGoal(store, chain.chainId, agent)
      this.ensureHeadGoal(store.readChain(chain.chainId) ?? updated, store, agent)
    }
    // The head already existed before this chain; install its truth-file guard now.
    try {
      this.applyToolPolicy?.(agent)
    } catch (error) {
      this.warn(`could not apply the truth-file tool policy for ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
    const startPressure = this.pressure(agent.session)
    this.record(store, chain.chainId, {
      kind: 'chain.started',
      actor: agent.session.id,
      detail: { objective, maxHandoffs: chain.maxHandoffs, ...(cluster ? { mode: 'cluster' } : {}), ...(baseline !== undefined ? { sources: { file: baseline.file, set: baseline.set, items: baseline.items.length } } : {}) },
    })
    // #121 M1: the model of the session the chain starts in, when the Host names it.
    try {
      const current = agent.model?.current?.()
      if (typeof current?.model === 'string') this.noteModel(agent.session.id, current.model, { ...(typeof current.provider === 'string' ? { provider: current.provider } : {}), ...(typeof current.reasoningEffort === 'string' ? { effort: current.reasoningEffort } : {}) })
    } catch (error) {
      this.warn(`could not note the model of ${agent.session.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
    // The baseline as imported is confirmed now: a human confirmed it within seconds every time. A later change to it,
    // and what this chain leaves out of it, still wait for a human.
    if (baseline !== undefined) {
      try {
        this.confirmSources({ chainId: chain.chainId, by: 'auto' })
      } catch (error) {
        this.warn(`could not confirm the baseline of ${chain.chainId} at the start: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // GitHub #62: the workspace's .relay/defaults.json, in effect at once when a human approved this content before.
    const projectDefaults = this.adoptProjectDefaults(store.readChain(chain.chainId) ?? updated, store)
    if (cluster) {
      // Without the service the planning prompt alone has to keep the session from editing code.
      const planMode = this.scopedService(agent, 'planMode')
      if (typeof planMode?.set === 'function' && !this.planActive(agent)) {
        try {
          planMode.set(agent, true)
        } catch (error) {
          this.warn(`could not switch ${agent.id} into plan mode: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    try {
      // A follow-up wakes the session: the instructions must run in
      // the next turn, not wait for the human to speak again.
      const truthDir = join(store.truthDir, chain.chainId)
      const sourceInfo = baseline === undefined ? undefined : { file: baseline.file, set: baseline.set, count: baseline.items.length, origin: baseline.origin }
      agent.followup(relayMessage(`${QUEUED_START_LINE}\n${cluster
        ? renderClusterPlanningPrompt({ truthDir, objective, maxSessions: this.config.maxClusterSessions, sources: sourceInfo, verifyShell })
        : renderInitializerPrompt({ truthDir, objective, commitTruth: this.config.commitTruth, sources: sourceInfo, verifyShell })}`))
    } catch (error) {
      this.warn(`could not queue the ${cluster ? 'planning' : 'initializer'} prompt: ${error instanceof Error ? error.message : String(error)}`)
    }
    return {
      chainId: chain.chainId,
      title: chain.title,
      truthDir: join(store.truthDir, chain.chainId),
      maxHandoffs: chain.maxHandoffs,
      ...(cluster ? { mode: 'cluster' } : {}),
      // GitHub #65: a session that starts a chain with its context already past the wrap-up line is wrapped up at once.
      ...(startPressure.ratio >= startPressure.wrapupRatio ? { context: { ratio: Math.round(startPressure.ratio * 1000) / 1000, wrapupRatio: Math.round(startPressure.wrapupRatio * 1000) / 1000, note: 'this session\'s context is already past the wrap-up line: write the truth source (features.json, PROGRESS.md, HANDOFF.md) now; the plugin asks for the wrap-up right away and hands the chain to a fresh session once it is written' } } : {}),
      ...(projectDefaults === undefined ? {} : { projectDefaults }),
      ...this.earlierRests(store, chain.chainId),
      // GitHub #104: design documents named without a baseline go to the human at once; a baseline's origin headings no item comes from too.
      ...(baseline === undefined ? this.noBaselineAtStart(store.readChain(chain.chainId) ?? chain, store) : this.sectionCheckAtStart(chain.chainId, baseline, workspace)),
      ...(baseline !== undefined ? { sources: { file: baseline.file, set: baseline.set, items: baseline.items.length, confirmed: 'as imported, at the start; a later change to it and the excludedSources list wait for a human in the relay panel', ...(ledgerWarning !== undefined ? { warning: ledgerWarning } : {}) } } : {}),
      // GitHub #48: the checks a push runs, which the chain's own checks should cover.
      ...((hook => hook === null ? {} : { prePushHook: { path: hook, note: `this repository runs ${hook} before every push; read it and fold its checks (lint, type checks, tests) into verifyFull, or statusCheck when they are quick, so the chain runs them before a human pushes, instead of its commits being stopped at the push` } })(prePushHook(workspace))),
    }
  }

  /**
   * GitHub #105: what earlier chains of this workspace accepted with reduced coverage and left for later (or said nowhere
   * where it goes), told to the session that starts a new one there.
   * @returns {{ earlierRests?: { items: object[], note: string } }}
   */
  earlierRests(store, chainId) {
    const items = []
    let ids = []
    try { ids = store.listChainIds() } catch { return {} }
    for (const id of ids) {
      if (id === chainId) continue
      try {
        for (const item of acceptedRests(store.readFeatures(id))) {
          if (item.rest === null || item.rest.kind === 'deferred') items.push({ chainId: id, ...item })
        }
      } catch { /* a chain that cannot be read tells nothing here */ }
    }
    if (items.length === 0) return {}
    return { earlierRests: { items: items.slice(0, 20), note: `earlier chains in this workspace accepted ${items.length} reduced coverage(s) whose unverified part was left for later (or not said where): take in what this chain's objective covers (a feature that verifies it), and leave the rest` } }
  }

  /**
   * Ready is the gate the next session depends on: without a structured brief it starts blind. GitHub #82 E-F14: the
   * relay_checkpoint tool asks it before it runs any verify, so a refused wrap-up writes and runs nothing.
   * @returns {{ ok: false, code: string, message: string }|undefined} the refusal, or undefined.
   */
  readyRefusal(chain, store, self) {
    const freshness = this.handoffFreshness(chain, store, self)
    if (!freshness.fresh && freshness.reason === 'missing') {
      return {
        ok: false,
        code: 'handoff_missing',
        message: 'write HANDOFF.md with a <!-- relay:state --> block before ready=true',
      }
    }
    // The session is still awake here, so asking it to rewrite the brief
    // costs one more step; handing a stale brief over costs the next session.
    if (!freshness.fresh && freshness.reason === 'incomplete') {
      return {
        ok: false,
        code: 'handoff_incomplete',
        message: `the <!-- relay:state --> block in HANDOFF.md has no ${freshness.lacks.join(' and no ')}: write the exact next action and the commands that verify the work before ready=true`,
      }
    }
    if (!freshness.fresh) {
      return {
        ok: false,
        code: 'handoff_stale',
        message: 'HANDOFF.md is still the brief this session was handed; rewrite its <!-- relay:state --> block with what this session did and the next action before ready=true',
      }
    }
    return undefined
  }

  /** GitHub #82 E-F14: `readyRefusal` for a session and the chain it names. */
  readyRefusalOf(agent, chainId) {
    const { chain, store } = this.resolveChain(agent, chainId)
    return this.readyRefusal(chain, store, this.memberSession(chain, agent))
  }

  /**
   * GitHub #105: why a checkpoint's passes are refused for want of `rest`, or undefined. A pass the session itself reports
   * as partial or smoke says where the part it left unverified goes, so that part does not vanish once the coverage is
   * accepted; a smoke the plugin set (OPT5 cap) without the session restating the coverage is the plugin's call. Asked
   * before any verify runs (relay_checkpoint), so a refused checkpoint runs nothing.
   * @returns {string|undefined}
   */
  restRefusal(chain, store, features, addFeatures) {
    if (!Array.isArray(features) || features.length === 0) return undefined
    const document = store.readFeatures(chain.chainId)
    const ids = new Set([...(document?.features ?? []).map(feature => feature.id), ...(Array.isArray(addFeatures) ? addFeatures.map(entry => entry?.id).filter(id => typeof id === 'string') : [])])
    for (const update of features) {
      if (update === null || typeof update !== 'object') continue
      if (update.rest !== undefined && update.rest !== null) {
        const problem = restProblem(update.rest, update.id, ids)
        if (problem !== undefined) return problem
      }
      const feature = document?.features.find(entry => entry.id === update.id)
      // A pass now, or a passing feature whose coverage this checkpoint lowers.
      if (feature === undefined || !(update.passes === true || (update.passes === undefined && feature.passes === true && update.coverage !== undefined))) continue
      if (update.coverage === undefined && chain.coverageCaps?.[update.id] !== undefined) continue
      const coverage = update.coverage ?? feature.coverage
      if (coverage === 'full' || typeof coverage !== 'string') continue
      if ((update.rest !== undefined ? update.rest : feature.rest ?? null) === null) {
        return `${update.id}: a pass with ${coverage} coverage says where the part it left unverified goes: rest { what: what was not verified, kind: feature (another feature of this chain verifies it, ref = its id) or deferred (ref = an issue, a later chain or a document) }`
      }
    }
    return undefined
  }

  /** GitHub #105: `restRefusal` for the relay_checkpoint tool, before it runs any verify. */
  restRefusalOf(agent, chainId, features, addFeatures) {
    const { chain, store } = this.resolveChain(agent, chainId)
    return this.restRefusal(chain, store, features, addFeatures)
  }

  /**
   * #116 8.9 (DSH native): whether a session runs without permission prompts, i.e. DSH's full-access
   * preset (sandbox danger-full-access + approval never). Reads the native permission-preset service,
   * then falls back to the native sandboxMode / approvalState session projections for a custom preset.
   * @param {object|undefined} agent - the session checking in.
   * @returns {boolean}
   */
  runsWithoutPermissionPrompts(agent) {
    const session = agent?.session
    if (session === undefined || session === null) return false
    try {
      const presets = this.ctx.get('permissionPresets')
      if (typeof presets?.current === 'function' && typeof presets?.resolve === 'function') {
        const name = presets.current(session)
        if (name !== 'custom') {
          try {
            const spec = presets.resolve(name)
            if (spec?.sandbox === 'danger-full-access' && spec?.approval === 'never') return true
          } catch { /* a retracted auto preset: fall through to the projections */ }
        }
      }
    } catch { /* the optional preset service is not readable here */ }
    try {
      const projections = this.ctx.get('sessionProjections')
      const values = typeof projections?.getProjections === 'function' ? projections.getProjections(session, ['sandboxMode', 'approvalState'])?.values ?? {} : {}
      const sandbox = values.sandboxMode ?? this.ctx.get('sandboxPolicy')?.overrideOf?.(session) ?? this.ctx.get('shell')?.sandboxMode
      const approval = values.approvalState?.policy ?? this.ctx.get('approval')?.config?.policy ?? 'ask'
      return sandbox === 'danger-full-access' && approval === 'never'
    } catch {
      return false
    }
  }

  /**
   * #116 8.9: the option a blocker recommends, taken without a human, when the session that raises it runs without
   * permission prompts (DSH full-access preset) and autoPickRecommended is on. Not for an option that also accepts
   * coverage or waives verifyFull (those stay a human's check of the session's own work), nor for userWords.
   * @param {object|undefined} agent - the session checking in.
   * @param {object|null|undefined} blocker - the blocker it raises.
   * @returns {{ index: number, option: string, action: string, ruling: object }|null} the pick, or null to raise it.
   */
  autoPick(agent, blocker) {
    if (this.config.autoPickRecommended !== true || blocker === null || blocker === undefined || blockerUserWords(blocker) !== null) return null
    const options = blockerOptions(blocker)
    const recommend = blockerRecommend(blocker)
    if (options === null || recommend === null) return null
    if (blockerOptionActions(blocker)?.[recommend.index] != null) return null
    if (!this.runsWithoutPermissionPrompts(agent)) return null
    const option = options[recommend.index]
    const action = typeof blocker.action === 'string' ? blocker.action.trim() : ''
    const summary = `自动采用推荐（跳过权限模式）：${action.slice(0, 300) || '（未写问题）'} → 选项 ${recommend.index + 1}「${option.slice(0, 300)}」。理由：${recommend.why}`
    return { index: recommend.index, option, action, ruling: { summary: summary.slice(0, 1000), userVisible: true, ifWrong: '改选别的选项时，会话按新选项返工这一步之后的工作' } }
  }

  /**
   * Record progress for one chain.
   * @param {{
   *   agent?: object, chainId?: string, features?: Array<object>, ready?: boolean,
   *   blocked?: boolean, note?: string, continuity?: object, addFeatures?: Array<object>, reason?: string,
   *   blocker?: { kind: 'external'|'code'|'decision', who?: string, action?: string }|null,
   * }} input - checkpoint input.
   * @returns {object} checkpoint result.
   */
  checkpoint({ agent, chainId, features, ready, blocked, note, traps, decisions, continuity, addFeatures, reason, blocker, verified, changedAhead, excludeSources, commands, releaseSources, rulings, problems, problemDecisions, replan, returning, hold }) {
    const resolved = this.resolveChain(agent, chainId)
    const { chain, store } = resolved
    if (continuity !== undefined) validateContinuity(chain,agent,continuity)
    const commandList = commandProposals(commands)
    let self
    try {
      self = this.memberSession(chain, agent)
    } catch (error) {
      // GitHub #49: a retired session a human still talks to may only propose verify commands, which wait for the human.
      // GitHub #70: and pass the current head a note (what it learned since: a research result, a file to read).
      const proposalOnly = [ready, blocked, addFeatures, reason, blocker, verified, excludeSources, releaseSources, rulings, problems, problemDecisions, replan, traps, decisions, returning, hold].every(value => value === undefined)
        && (commandList.length > 0 || (Array.isArray(features) && features.length > 0) || (typeof note === 'string' && note.trim().length > 0))
        && (features ?? []).every(update => update !== null && typeof update === 'object' && typeof update.verify === 'string' && Object.keys(update).every(key => key === 'id' || key === 'verify'))
      if (!(error instanceof RelayError)) throw error
      if (error.code === RELAY_CODES.retired && proposalOnly) return this.proposeFromRetired(chain, store, agent, features ?? [], commandList, note)
      throw error
    }
    if (self?.role === 'reviewer') {
      throw new RelayError('reviewer_read_only', 'the reviewer only judges the delivery; submit it with relay_review')
    }
    this.assertUntampered(chain)
    if (chain.status === 'reviewing' || chain.status === 'awaiting_acceptance') {
      throw new RelayError('chain_under_review', `chain ${chain.chainId} is ${chain.status}; nothing changes until the review or the human decides`)
    }
    // GitHub #82 E-F1: a delivered chain stays delivered; a blocker or a pass written now would open it again.
    if (chain.status === 'done' || chain.status === 'failed') {
      throw new RelayError(RELAY_CODES.invalid, `chain ${chain.chainId} is ${chain.status}; start a new chain for more work`)
    }
    const touchCheckpoint = () => {
      const updated = store.update(chain.chainId, record => {
        if (continuity !== undefined) updateContinuity(record, agent, continuity)
      })
      if (continuity !== undefined) {
        this.statusCache = null
        this.record(store, chain.chainId, {
          kind: 'continuity.updated', actor: agent.session.id,
          detail: { revision: updated.continuity.revision, fields: Object.keys(continuity).filter(key => key !== 'revision') },
        })
      }
      return updated
    }
    // Recording a correction during planning must not freeze the feature list,
    // launch a review, change a blocker, or rewrite verification evidence.
    if (continuity !== undefined && [features, ready, blocked, note, addFeatures, reason, blocker, verified,
      excludeSources, commands, releaseSources, rulings, problems, problemDecisions, replan, traps, decisions].every(value => value === undefined)) {
      const updated = touchCheckpoint()
      return { chainId: chain.chainId, status: updated.status, continuityRevision: updated.continuity.revision }
    }
    // GitHub #98: checked before anything is written.
    const rulingsProblem = this.rulingsProblem(chain, rulings)
    if (rulingsProblem !== undefined) throw new RelayError(RELAY_CODES.invalid, rulingsProblem)
    // #120 1.1/1.3: checked before anything is written; only the head decides what a reported problem is.
    if (problemDecisions !== undefined && this.isWorker(self)) throw new RelayError(RELAY_CODES.workerReadOnly, 'a delegated worker cannot decide reported problems: the chain\'s head verifies them')
    const problemsRefused = this.problemsProblem(chain, problems) ?? this.problemDecisionsProblem(chain, store, problemDecisions, addFeatures, features)
    if (problemsRefused !== undefined) throw new RelayError(RELAY_CODES.invalid, problemsRefused)
    // #120 2.2: only the head replans; a feature that waits for its replan is not passed, in this checkpoint either.
    if (replan !== undefined && this.isWorker(self)) throw new RelayError(RELAY_CODES.workerReadOnly, 'a delegated worker cannot replan features: the chain\'s head replans them')
    const replanRefused = this.replanProblem(chain, replan)
    if (replanRefused !== undefined) throw new RelayError(RELAY_CODES.invalid, replanRefused)
    this.assertNoReplanPass(chain, features)
    const returningRefused = this.returningProblem(chain, store, self, returning)
    if (returningRefused !== undefined) throw new RelayError(RELAY_CODES.invalid, returningRefused)
    const holdRefused = this.holdProblem(chain, store, self, hold)
    if (holdRefused !== undefined) throw new RelayError(RELAY_CODES.invalid, holdRefused)
    // #116 8.9: a session that runs without permission prompts takes the option it recommends instead of waiting on a
    // human; the pick becomes a userVisible ruling the human may overturn afterwards.
    const picked = this.autoPick(agent, blocker)
    if (picked !== null) {
      blocker = undefined
      if (blocked === true) blocked = undefined
      rulings = [...(Array.isArray(rulings) ? rulings : []), picked.ruling]
      this.record(store, chain.chainId, { kind: 'blocker.auto-picked', actor: 'host', detail: { sessionId: agent?.id ?? null, choice: picked.index, option: picked.option, action: picked.action } })
    }
    // #120 2.3: the plugin's question about a feature is the human's to answer; a session does not clear it.
    if (blocker === null && !this.isWorker(self) && typeof chain.blocker?.replanOf === 'string') {
      throw new RelayError(RELAY_CODES.invalid, `the chain's blocker is the plugin's question to the human about ${chain.blocker.replanOf}, which failed again after its replans: only a human answers or clears it, in the relay pane. Go on with the other features meanwhile.`)
    }
    // The verification record is the plugin's, never the model's.
    if (Array.isArray(features) && features.some(update => update !== null && typeof update === 'object' && 'verification' in update)) {
      throw new RelayError(RELAY_CODES.invalid, 'verification is written by the plugin when it runs the verify command')
    }
    let patches = features
    const capped = []
    if (Array.isArray(features) && features.length > 0) {
      patches = features.map((update) => {
        if (update === null || typeof update !== 'object') return update
        // GitHub #82 V2: the plugin's cap (self-proof → smoke) is lifted only by a pass on a command that runs the code.
        if (update.passes !== true && chain.coverageCaps?.[update.id] !== undefined && update.coverage !== undefined && update.coverage !== 'smoke') {
          throw new RelayError(RELAY_CODES.invalid, `${update.id}: its coverage is capped at smoke (${chain.coverageCaps[update.id]}): its verify only reads what the sessions wrote. Give it a verify that runs the code and pass it again, or ask the human to accept the coverage`)
        }
        if (update.passes === false) return { ...update, verification: null }
        if (update.passes !== true || !this.config.pluginVerify) return update
        const run = verified instanceof Map ? verified.get(update.id) : undefined
        if (run === undefined || run.exitCode !== 0) {
          throw new RelayError('verification_required', `${update.id}: a feature passes only after the plugin ran its verify command and it exited 0`)
        }
        // OPT5: a command that only reads the sessions' own claims proves no more than smoke.
        const cap = this.coverageCap(chain, store, update.id, update.verify)
        if (cap !== undefined) {
          capped.push({ id: update.id, reason: cap })
          return { ...update, verification: run, coverage: 'smoke' }
        }
        // OPT16: capped before, not now (its command was changed to one that runs the code): back to what the
        // session claims, full when it claims nothing, instead of the smoke left from the capped pass.
        if (chain.coverageCaps?.[update.id] !== undefined && update.coverage === undefined) return { ...update, verification: run, coverage: 'full' }
        return { ...update, verification: run }
      })
    }
    const worker = this.isWorker(self)
    if (worker) {
      if (ready === true) throw new RelayError(RELAY_CODES.workerReadOnly, 'a delegated worker cannot mark the session ready')
      if (Array.isArray(addFeatures) && addFeatures.length > 0) {
        throw new RelayError(RELAY_CODES.workerReadOnly, 'a delegated worker cannot add features')
      }
      if (Array.isArray(excludeSources) && excludeSources.length > 0) {
        throw new RelayError(RELAY_CODES.workerReadOnly, 'a delegated worker cannot exclude source items')
      }
    }
    // acceptedBy is the human's signature, never the model's.
    if (Array.isArray(features) && features.some(update => update !== null && typeof update === 'object' && 'acceptedBy' in update)) {
      throw new RelayError(RELAY_CODES.invalid, 'acceptedBy is human-only; accept partial coverage in the panel')
    }
    // GitHub #105: a partial or smoke pass says where the part it left unverified goes.
    const restRefused = this.restRefusal(chain, store, features, addFeatures)
    if (restRefused !== undefined) throw new RelayError(RELAY_CODES.invalid, restRefused)
    if (worker && Array.isArray(features) && features.length > 0) {
      const document = store.readFeatures(chain.chainId)
      for (const update of features) {
        if (update !== null && typeof update === 'object' && 'assignedSessionId' in update) {
          throw new RelayError(RELAY_CODES.workerReadOnly, 'a delegated worker cannot reassign features')
        }
        const feature = document?.features.find(entry => entry.id === update?.id)
        if (feature !== undefined && feature.assignedSessionId !== self.sessionId) {
          throw new RelayError(RELAY_CODES.workerReadOnly, `feature ${update.id} is not assigned to this worker`)
        }
      }
    }
    // K33: a new command for a feature that has one is not written: it waits as a proposal a human approves.
    const proposed = []
    if (Array.isArray(patches) && patches.some(update => typeof update?.verify === 'string')) {
      const current = store.readFeatures(chain.chainId)
      patches = patches.map((update) => {
        if (update === null || typeof update !== 'object' || typeof update.verify !== 'string') return update
        const feature = current?.features.find(entry => entry.id === update.id)
        if (feature === undefined || feature.verify.trim().length === 0 || feature.verify.trim() === update.verify.trim()) return update
        proposed.push({ id: update.id, command: update.verify.trim() })
        const { verify: _proposal, ...rest } = update
        return rest
      })
    }
    // Structural edits are checked before any write, so a drifted file never
    // gets a partial patch applied on top of it.
    this.verifyFrozen(chain, store)
    if (Array.isArray(addFeatures) && addFeatures.length > 0) store.checkAppend(chain.chainId, addFeatures, reason ?? '')
    // GitHub #49: a project-level command is never written by a session: it always waits for a human.
    const roots = store.readFeatures(chain.chainId)
    if (commandList.length > 0 && roots === undefined) throw new RelayError(RELAY_CODES.invalid, 'there is no features.json yet: write statusCheck, verifyFast and verifyFull into it with the feature list')
    for (const entry of commandList) {
      if (String(roots?.[ROOT_SLOTS[entry.id]] ?? '').trim() !== entry.command) proposed.push(entry)
    }
    // Ready is the gate the next session depends on: without a structured
    // brief it starts blind, so refuse before writing anything.
    if (ready === true) {
      const refused = this.readyRefusal(chain, store, self)
      if (refused !== undefined) return refused
    }
    let deferFreeze = false
    // OPT21: a list is frozen only with acceptance items on every feature, and work appended later brings its own:
    // they are what the reviews judge, and a feature without one can drift unnoticed.
    if (this.config.requireAcceptance) {
      const lacking = this.acceptanceLacking(chain, store, addFeatures)
      // Only a note or a blocker, nothing about features: let it through, and leave the list unfrozen.
      const aboutFeatures = (Array.isArray(patches) && patches.length > 0) || (Array.isArray(addFeatures) && addFeatures.length > 0) || ready === true
      if (lacking.length > 0 && !aboutFeatures) deferFreeze = true
      else if (lacking.length > 0) {
        return {
          ok: false,
          code: 'acceptance_missing',
          message: `every feature needs at least one acceptance item (an observable result that proves it) before the list is frozen or appended to; missing on ${lacking.slice(0, 20).join(', ')}${lacking.length > 20 ? ` and ${lacking.length - 20} more` : ''}. Write them in features.json (or in addFeatures) and checkpoint again.`,
        }
      }
    }
    // H11: before the freeze the list is fixed in features.json itself; a refusal says so (relay_checkpoint takes none of it).
    const unfrozenFix = message => (this.fingerprints.get(chain.chainId) !== undefined || this.guard.armed(chain.chainId) ? message : `${message} ${listEditRule(store.paths(chain.chainId).features)}`)
    // #120 4.2: a feature too large for one working session is refused before the list is frozen or it is appended.
    {
      const tooLarge = this.featuresTooLarge(chain, store, addFeatures)
      const aboutFeatures = (Array.isArray(patches) && patches.length > 0) || (Array.isArray(addFeatures) && addFeatures.length > 0) || ready === true
      if (tooLarge.length > 0 && !aboutFeatures) deferFreeze = true
      else if (tooLarge.length > 0) return { ok: false, code: 'feature_too_large', message: unfrozenFix(tooLargeMessage(tooLarge)), features: tooLarge }
    }
    // OPT28: whether this checkpoint is the one that freezes the list, to look at every acceptance item once.
    const frozenBefore = this.fingerprints.get(chain.chainId) !== undefined || this.guard.armed(chain.chainId)
    // GitHub #123: a list with pages is frozen with the journeys that walk them. Not looked at again once it is frozen:
    // a journey's dependsOn is sealed, so a page appended later could not join one.
    if (!frozenBefore && chain.status !== 'planning') {
      const unwalked = unwalkedPages([...store.readFeatures(chain.chainId)?.features ?? [], ...(Array.isArray(addFeatures) ? addFeatures : [])])
      const aboutFeatures = (Array.isArray(patches) && patches.length > 0) || (Array.isArray(addFeatures) && addFeatures.length > 0) || ready === true
      if (unwalked.length > 0 && !aboutFeatures) deferFreeze = true
      else if (unwalked.length > 0) return { ok: false, code: 'journeys_missing', message: unfrozenFix(unwalkedPagesMessage(unwalked)), features: unwalked }
    }
    // GitHub #124 2.6: a dependsOn that can never be met leaves its feature, and a group with it, waiting for ever without a
    // word. Of a frozen list only what this checkpoint brings is looked at.
    if (chain.status !== 'planning') {
      const current = store.readFeatures(chain.chainId)?.features ?? []
      const before = new Set(frozenBefore ? dependencyProblems(current) : [])
      const problems = dependencyProblems([...current, ...(Array.isArray(addFeatures) ? addFeatures : [])]).filter(problem => !before.has(problem))
      const aboutFeatures = (Array.isArray(patches) && patches.length > 0) || (Array.isArray(addFeatures) && addFeatures.length > 0) || ready === true
      if (problems.length > 0 && !aboutFeatures) deferFreeze = true
      else if (problems.length > 0) return { ok: false, code: 'dependencies_invalid', message: unfrozenFix(dependencyProblemsMessage(problems)) }
    }
    // SB2–SB4: unknown ids are refused; the freeze waits for the human's confirmation of the baseline and a full mapping.
    const exclusions = Array.isArray(excludeSources) ? excludeSources : []
    let freezeHeld
    {
      // ready=true alone leaves the list unfrozen rather than refused: what is missing is often the human's confirmation,
      // which the session cannot give, and its wrap-up must still go through.
      const aboutFeatures = (Array.isArray(patches) && patches.length > 0) || (Array.isArray(addFeatures) && addFeatures.length > 0) || exclusions.length > 0
      const freezing = !frozenBefore && !deferFreeze && chain.status !== 'planning'
      // GitHub #62: the project's defaults wait for the human, or their plan checks did not pass on these files.
      // GitHub #104: nor, with design documents named and no baseline, before a human confirms the chain goes without one.
      const held = freezing ? this.defaultsHoldFreeze(chain, store) ?? this.noBaselineHold(chain, store) : undefined
      if (held !== undefined && aboutFeatures) return held
      if (held !== undefined) { deferFreeze = true; freezeHeld = held.message }
      const gate = this.sourcesCheckpoint(chain, store, { patches, addFeatures, excludeSources: exclusions, freezing, aboutFeatures })
      if (gate.refusal !== undefined) return gate.refusal
      if (gate.defer === true) {
        deferFreeze = true
        // F02: say why the list is not frozen (the exclusions added here wait for a human to confirm the list).
        if (typeof gate.message === 'string' && gate.message.length > 0) freezeHeld = gate.message
      }
    }
    // GitHub #27: a list ready to freeze waits for the mapping review to pass it; the review opens once this
    // checkpoint's changes are written.
    let mappingPending = !frozenBefore && !deferFreeze && chain.status !== 'planning' && !this.mappingAllowsFreeze(chain, store)
    if (mappingPending) deferFreeze = true
    // GitHub #82 E-F14: proposals are written only once nothing above refused this checkpoint.
    // One that keeps the old command whole and only adds checks after it is approved at once (`extendsCommand`).
    const autoApproved = proposed.length > 0 ? this.proposeVerify(chain, store, agent?.session?.id ?? 'host', proposed) : []
    const waiting = proposed.filter(entry => !autoApproved.includes(entry.id))
    if (waiting.length > 0 && agent !== undefined) this.statsFor(agent.session.id).verifyApprovalAsked = true
    // GitHub #51: taking a source off a feature waits for a human, like a new verify command.
    const released = releaseSources === undefined ? [] : this.proposeSourceRelease(chain, store, agent?.session?.id ?? 'host', releaseSources)
    // GitHub #98: rulings wait for a human's look; nobody stops for them.
    const ruled = rulings === undefined ? [] : this.recordRulings(chain, store, agent?.session?.id ?? 'host', rulings)
    // Snapshot before the write so the audit can name exactly what changed.
    const before = store.readFeatures(chain.chainId)?.features ?? []
    const beforePasses = new Map(before.map(feature => [feature.id, feature.passes]))
    const beforeAssignments = new Map(before.map(feature => [feature.id, feature.assignedSessionId ?? null]))
    let progress
    if (Array.isArray(patches) && patches.length > 0) {
      // GitHub #127 12: a note is added to the feature's notes with who wrote it: a worker's took the head's away.
      const notesOf = new Map(before.map(feature => [feature.id, feature.notes ?? '']))
      const who = worker ? `worker ${String(self.sessionId).replace(/^relay-/, '').slice(0, 8)}` : 'head'
      progress = store.patchFeatures(chain.chainId, patches.map(patch => (typeof patch?.notes === 'string' ? { ...patch, notes: joinNote(notesOf.get(patch.id) ?? '', patch.notes, who) } : patch)))
    } else {
      const document = store.readFeatures(chain.chainId)
      progress = document === undefined ? { total: 0, done: 0, pending: [] } : featureProgress(document)
    }
    const appended = Array.isArray(addFeatures) && addFeatures.length > 0
      ? store.appendFeatures(chain.chainId, addFeatures, reason ?? '').appended
      : []
    if (appended.length > 0) {
      this.joinSplitGroups(store, chain.chainId, addFeatures)
      const document = store.readFeatures(chain.chainId)
      progress = document === undefined ? progress : featureProgress(document)
    }
    if (exclusions.length > 0) {
      const list = store.excludeSources(chain.chainId, exclusions.map(entry => ({ id: entry.id.trim(), reason: entry.reason.trim(), kind: entry.kind, ref: entry.ref })))
      this.record(store, chain.chainId, { kind: 'sources.excluded', actor: agent?.session?.id ?? 'host', detail: { ids: exclusions.map(entry => entry.id.trim()), total: list.length } })
    }
    // #120 1.1/1.3: after the features this checkpoint appends, which a decision may name.
    const problemsReported = problems === undefined ? [] : this.reportProblems(chain, store, { by: agent?.session?.id ?? 'host', role: worker ? 'worker' : 'head' }, problems)
    const problemsDecided = problemDecisions === undefined ? [] : this.decideProblems(chain, store, agent?.session?.id ?? 'host', problemDecisions)
    const openProblems = worker ? [] : this.openProblems(store.readChain(chain.chainId) ?? chain)
    const putOff = this.applyHolds(chain, store, agent?.session?.id ?? 'host', hold)
    // #120 2.2: after the features this checkpoint appends, which may split a feature that waits for its replan.
    const replanned = worker ? [] : this.recordReplans(chain, store, agent?.session?.id ?? 'host', this.replansOf(chain, replan, appended.length > 0 ? addFeatures : undefined, reason))
    // The initializer's first accepted list freezes it; an announced append
    // refreshes the fingerprint so it stays the frozen contract.
    // The writes above may have changed what a passed review judged (appended features, sources, exclusions).
    if (!deferFreeze && !frozenBefore && chain.status !== 'planning' && !this.mappingAllowsFreeze(store.readChain(chain.chainId) ?? chain, store)) {
      deferFreeze = true
      mappingPending = true
    }
    if (!deferFreeze) this.freezeFeatures(chain, store, agent?.session?.id, verified)
    // Only a frozen list has a fingerprint to refresh: one written while the freeze waits (the baseline's confirmation,
    // the mapping review) would read as frozen and keep the real freeze from ever happening.
    if (appended.length > 0 && (frozenBefore || !deferFreeze)) this.updateFingerprint(chain, store)
    // The list as written now is what the review judges; a list that changed since a passed round is judged again.
    let mappingState = mappingPending ? this.maybeStartMappingReview(chain.chainId) : null
    // A review that could not open at all (no session controller) ends at once and no longer holds this freeze.
    if (mappingPending) {
      const now = store.readChain(chain.chainId)
      mappingState = now?.mappingReview ?? mappingState
      if (now !== undefined && this.mappingAllowsFreeze(now, store) && this.freezeFeatures(now, store, agent?.session?.id, verified)) deferFreeze = false
    }
    // M08 (gate-26): PROGRESS.md not written this once must not lose what follows (the pass audits, the feature reviews).
    let progressNotWritten
    if (typeof note === 'string' && note.trim().length > 0) {
      const stamp = new Date().toISOString()
      try {
        store.appendProgress(chain.chainId, `- [${stamp}] ${note.trim()}\n`)
      } catch (error) {
        progressNotWritten = error instanceof Error ? error.message : String(error)
        this.warn(`could not append the note of a checkpoint to PROGRESS.md of ${chain.chainId}: ${progressNotWritten}`)
      }
    }
    // Review of 1.15.0 (H04 4): a worker in a worktree cannot write the main workspace's ledgers under the host's
    // sandbox; it hands its traps and decisions in here and the plugin, which can, appends them.
    for (const [kind, entries] of [['traps', traps], ['decisions', decisions]]) {
      const kept = (entries ?? []).map(entry => String(entry).trim()).filter(entry => entry.length > 0)
      if (kept.length === 0) continue
      const stamp = new Date().toISOString()
      store.appendLedger(chain.chainId, kind, kept.map(entry => `- [${stamp} ${agent?.session?.id ?? 'host'}] ${entry.replace(/\r?\n/g, '\n  ')}`).join('\n'))
    }
    if (ready === true && agent !== undefined) {
      this.statsFor(agent.session.id).ready = true
      // Persisted so a plugin reload between the wrap-up and the handoff does
      // not lose the checkpoint and wait for the timeout instead.
      store.update(chain.chainId, record => {
        record.readyAt = new Date().toISOString()
        record.readySessionId = agent.session.id
      })
    }
    // A worker's blocker is its own (noteWorkerBlocker, below): the chain's single slot holds its head's question, which a
    // worker's would replace (kadda eddde125: a worker asking the head to reclaim it twice wiped the head's open question).
    if (blocker !== undefined && !worker) this.recordBlocker(store, chain.chainId, blocker)
    // A blocked worker stops itself and its head is told; the chain and the other workers go on.
    if (blocked === true && !worker) {
      store.update(chain.chainId, record => {
        if (record.status === 'planning') {
          // Planning ends only by launch or delete; the note stays visible without pausing.
          record.lastError = typeof note === 'string' && note.trim().length > 0 ? note.trim() : 'blocked by a session'
          // P2: which lastError a planning head left with blocked=true (others: a failed handoff, a review that did not open).
          record.planningNote = record.lastError
          return
        }
        // GitHub #82 E-F8: a chain a human (or a limit) already paused stays paused by them: answering this blocker must
        // not let go of their pause.
        const heldByOther = record.status === 'paused' && record.pausedBy != null && record.pausedBy !== 'blocker' && record.pausedBy !== 'blocked'
        record.status = 'paused'
        // A blocker and blocked=true usually arrive together; the blocker owns
        // the pause so clearing it can release the chain.
        if (!heldByOther) record.pausedBy = record.blocker?.kind === 'external' ? 'blocker' : 'blocked'
        record.lastError = typeof note === 'string' && note.trim().length > 0 ? note.trim() : 'blocked by a session'
      })
      // blocked=true alone (no blocker object) also leaves the chain waiting for a person; a blocker already raised one.
      // GitHub #82 E-F9: it becomes a blocker of its own, so the pane and the bot have something to clear it with.
      const unblocked = store.readChain(chain.chainId)
      if ((blocker === undefined || blocker === null) && unblocked?.status === 'paused' && unblocked.pausedBy === 'blocked' && unblocked.blocker == null) {
        this.recordBlocker(store, chain.chainId, { kind: 'code', who: 'human', action: typeof note === 'string' && note.trim().length > 0 ? note.trim() : 'blocked by a session' })
      } else if (blocker === undefined || blocker === null) {
        this.notice(chain.chainId, 'blocker', { action: typeof note === 'string' && note.trim().length > 0 ? note.trim() : 'blocked by a session' })
      }
    } else if (chain.status === 'planning') {
      // A blocked note must not stay on the chain for the whole planning phase.
      store.update(chain.chainId, record => { if (record.status === 'planning') { record.lastError = null; record.planningNote = null } })
    }
    // Touch the chain record: the panel's "last activity" and the document
    // reader (which keys its cache on updatedAt) both read this field, and it
    // would otherwise only move on structural changes like handoff or ready.
    const updated = touchCheckpoint()
    const actor = agent?.session?.id ?? 'host'
    const after = store.readFeatures(chain.chainId)?.features ?? []
    for (const feature of after) {
      const wasPassing = beforePasses.get(feature.id)
      const wasAssigned = beforeAssignments.get(feature.id) ?? null
      const nowAssigned = feature.assignedSessionId ?? null
      if (wasPassing === false && feature.passes) {
        this.record(store, chain.chainId, {
          kind: 'feature.passed',
          actor,
          detail: { id: feature.id, coverage: feature.coverage, evidence: feature.evidence },
        })
      } else if (wasPassing === true && !feature.passes) {
        this.record(store, chain.chainId, { kind: 'feature.reopened', actor, detail: { id: feature.id } })
      }
      if (wasAssigned !== nowAssigned) {
        this.record(store, chain.chainId, {
          kind: 'feature.assigned',
          actor,
          detail: { id: feature.id, from: wasAssigned, to: nowAssigned },
        })
      }
    }
    for (const id of appended) {
      this.record(store, chain.chainId, { kind: 'feature.added', actor, detail: { id, reason } })
    }
    if (returning !== undefined) {
      store.update(chain.chainId, (record) => {
        const session = record.sessions.find(item => item.sessionId === self.sessionId)
        if (session !== undefined) session.returning = { notStarted: returning.notStarted ?? [], onlyVerify: returning.onlyVerify ?? [] }
      })
    }
    this.releaseWaitingGroups(updated)
    if (blocked === true && !worker && updated !== undefined && updated.status === 'paused') {
      // A session that reports itself blocked pauses the chain; its own goal
      // must stop too, or the goal driver sends it straight back to work.
      this.pauseHeadGoalForBlock(updated, store, updated.pausedBy === 'blocker' ? 'blocker' : 'blocked')
    }
    if (ready === true) this.record(store, chain.chainId, { kind: 'session.ready', actor })
    if (blocked === true || blocker !== undefined) {
      this.record(store, chain.chainId, {
        kind: blocker === null ? 'blocker.cleared' : 'blocker.set',
        actor,
        detail: blocker === null || blocker === undefined ? {} : { kind: blocker.kind, action: blocker.action ?? null },
      })
    }
    if (worker && (blocked === true || blocker !== undefined)) this.noteWorkerBlocker(chain, store, self, { blocker, note })
    // A pause, or features that passed or changed hands, change what the workers' goals should be doing.
    // The calling worker is in its turn: it is retired when it goes idle (`evaluate`), not mid-call.
    this.syncWorkerGoals(chain, store, agent?.session?.id)
    const passedNow = after.filter(feature => beforePasses.get(feature.id) === false && feature.passes)
    const cappedNow = capped.filter(item => passedNow.some(feature => feature.id === item.id))
    // GitHub #47: a pass whose verify leaves the code it changed untouched is said, not stopped.
    const uncovered = this.config.pluginVerify ? this.uncoveredChanges(chain, store, after, passedNow.filter(feature => !cappedNow.some(item => item.id === feature.id)), changedAhead) : []
    for (const item of uncovered) this.record(store, chain.chainId, { kind: 'verify.uncovered', actor, detail: item })
    // GitHub #106: a pass whose verify only reads text (keywords in a workflow file) proves the file says it, not that
    // it runs: said, not stopped.
    const listNow = store.readFeatures(chain.chainId)
    const textOnly = this.config.pluginVerify
      ? passedNow.filter((feature) => { const command = resolveVerify(feature, listNow); return command.length > 0 && textOnlyVerify(command, verifyScripts(command, chain.cwd)) }).map(feature => feature.id)
      : []
    if (textOnly.length > 0) this.record(store, chain.chainId, { kind: 'verify.text-only', actor, detail: { ids: textOnly } })
    const fragile = this.config.pluginVerify
      ? passedNow.flatMap((feature) => { const command = resolveVerify(feature, listNow); const hints = command.length === 0 ? [] : fragileHints(command, verifyScripts(command, chain.cwd)); return hints.length > 0 ? [{ id: feature.id, hints }] : [] })
      : []
    const uncapped = passedNow.filter(feature => chain.coverageCaps?.[feature.id] !== undefined && !cappedNow.some(item => item.id === feature.id))
    if (cappedNow.length > 0 || uncapped.length > 0) {
      store.update(chain.chainId, record => {
        record.coverageCaps = { ...(record.coverageCaps ?? {}) }
        for (const item of cappedNow) record.coverageCaps[item.id] = item.reason
        for (const feature of uncapped) delete record.coverageCaps[feature.id]
      })
      for (const item of cappedNow) this.record(store, chain.chainId, { kind: 'coverage.capped', actor, detail: item })
    }
    // GitHub #55: where it was passed from, so a group feature reworked outside its worktree is read where the work is.
    const passedIn = typeof agent?.session?.header?.cwd === 'string' ? agent.session.header.cwd : undefined
    // A group feature passed from outside its unmerged worktree: its verify still runs in the worktree, so say so now,
    // not after a review found the worktree without the work.
    const outsideGroup = passedIn === undefined ? [] : passedNow.flatMap((feature) => {
      const planned = (chain.launchPlan?.groups ?? []).find(candidate => candidate.isolation === 'worktree' && candidate.features.includes(feature.id))
      const group = planned === undefined ? undefined : (chain.launchPlan.results ?? []).find(result => result.id === planned.id)
      if (group?.launched !== true || typeof group.worktree?.path !== 'string' || group.merge?.status === 'merged') return []
      const here = resolve(passedIn)
      if (here === resolve(group.worktree.path) || (typeof group.worktree.sessionCwd === 'string' && here === resolve(group.worktree.sessionCwd))) return []
      return [`${feature.id} belongs to worktree group ${planned.id} (branch ${group.worktree.branch}, ${group.worktree.path}), not merged yet: its verify runs in that worktree, not here. Work done here is not on the group branch: commit it there (cherry-pick), or have the group merged first; its feature review reads this workspace and the worktree both`]
    })
    // OPT11: each feature that passed now is reviewed on its own while its builder still knows the code.
    // GitHub #59: a feature whose acceptance needs another one first (a deploy) lists it in dependsOn; its review waits
    // until every feature it depends on passes, instead of failing it for what cannot be seen yet.
    const reviewWaits = []
    if (this.config.featureReview && this.config.independentReview && chain.status !== 'planning') {
      const passing = new Set(after.filter(feature => feature.passes).map(feature => feature.id))
      const waitingFor = feature => (feature.dependsOn ?? []).filter(id => id !== feature.id && !passing.has(id) && after.some(other => other.id === id))
      const deferred = { ...(store.readChain(chain.chainId)?.deferredReviews ?? {}) }
      let changed = false
      for (const feature of passedNow) {
        const waits = waitingFor(feature)
        if (waits.length === 0) { void this.queueFeatureReview(chain.chainId, feature.id, { passedIn }); continue }
        deferred[feature.id] = { waitingFor: waits, ...(passedIn === undefined ? {} : { passedIn }), at: new Date().toISOString() }
        changed = true
        reviewWaits.push(`${feature.id} is reviewed once ${waits.join(', ')} pass${waits.length === 1 ? 'es' : ''} (its dependsOn)`)
        this.record(store, chain.chainId, { kind: 'feature-review.deferred', actor: 'system', detail: { id: feature.id, waitingFor: waits } })
      }
      for (const [id, entry] of Object.entries(deferred)) {
        if (passedNow.some(feature => feature.id === id)) continue
        const feature = after.find(candidate => candidate.id === id)
        // Reopened since: it is reviewed when it passes again.
        if (feature?.passes !== true) { delete deferred[id]; changed = true; continue }
        if (waitingFor(feature).length > 0) continue
        delete deferred[id]
        changed = true
        void this.queueFeatureReview(chain.chainId, id, { passedIn: typeof entry?.passedIn === 'string' ? entry.passedIn : undefined })
      }
      if (changed) store.update(chain.chainId, (record) => { record.deferredReviews = deferred })
    }
    // OPT8: a pass changes a group branch; try its merges now rather than at the end.
    if (chain.mode === 'cluster' && passedNow.length > 0) void this.probeClusterConflicts(chain.chainId)
    // Review of 1.15.0 (H04 3): the last feature a journey depends on passing merges its groups now, not at the head's next
    // idle evaluation. Under review, the review's end asks again (pumpFeatureReviews).
    if (chain.mode === 'cluster' && passedNow.length > 0) void this.mergeForDependents(chain.chainId)
    // GitHub #82 C7: a worker of a single chain reports too; its head, idle once its own work is done, learns of it here.
    if (worker && passedNow.length > 0 && (updated?.status ?? chain.status) === 'active') {
      this.notifyClusterHead(updated ?? chain, store, agent, { features: after }, passedNow)
    }
    // #127: a check after a merge that waited for an install or a commit looks again.
    if (store.readChain(chain.chainId)?.mergeCheck != null && !this.mergeChecks.has(chain.chainId)) this.startMergeCheck(chain.chainId)
    // K15: a takeover in the middle of a leg reads the brief: its mechanical part follows every checkpoint.
    if (chain.status !== 'planning') this.refreshHandoffAuto(store.readChain(chain.chainId) ?? chain, store)
    // SB7: the count the plugin computed, never one a session writes.
    const sourcesReport = chain.sources == null ? undefined : this.refreshSources(store.readChain(chain.chainId) ?? chain, store, undefined, { write: false })
    // GitHub #82 V4: a command this checkpoint set (or the freeze it made) is tried once before the work.
    this.trialRunnable(chain.chainId)
    return {
      chainId: chain.chainId,
      ...(continuity !== undefined ? {continuityRevision:updated.continuity.revision} : {}),
      status: updated?.status ?? chain.status,
      paused: updated?.status === 'paused',
      blocker: updated?.blocker ?? null,
      appended,
      ...(progressNotWritten === undefined ? {} : { progressNotWritten: `your note was not added to PROGRESS.md (${progressNotWritten}); everything else in this checkpoint was recorded. Add the note again with the next checkpoint` }),
      ...(picked === null ? {} : { autoPicked: { option: picked.index + 1, label: picked.option, note: 'not raised: this session runs without permission prompts (DSH full-access preset) and autoPickRecommended is on, so the plugin took your recommended option instead of asking a human. Act on it now. It is listed for a human as a userVisible ruling; if they overturn it you are told what they want instead' } }),
      ...(ruled.length > 0
        ? { rulingsRecorded: ruled, rulingsNote: 'recorded in decisions.md; the userVisible ones are also listed for a human in the relay panel (待确认裁定). Go on with the work: nobody waits for them. If a human overturns one, you are told with what they want instead' }
        : {}),
      ...(problemsReported.length > 0 ? { problemsReported } : {}),
      ...(problemsDecided.length > 0 ? { problemsDecided } : {}),
      ...(openProblems.length > 0 ? { openProblems, openProblemsNote: OPEN_PROBLEMS_NOTE } : {}),
      ...(replanned.length > 0 ? { replanned } : {}),
      ...(putOff === undefined ? {} : { putOff, putOffNote: 'you are not asked about these until what they wait for is there; then you get a <relay_hold_ended> message' }),
      ...(released.length > 0
        ? { sourcesReleaseProposed: released, sourcesReleaseNote: 'nothing changed yet: a human approves or turns down each in the relay panel (待办) or the Feishu card, and you are told when they decide, so do not hold an ask_user_question popup for it; until then the feature still delivers the item' }
        : {}),
      ...(autoApproved.length > 0
        ? { verifyApproved: autoApproved, verifyApprovedNote: 'each new command keeps the old one whole and only adds checks after it, or replaces one that never passed and failed on its shell\'s syntax, so the plugin approved it at once: it is the feature\'s verify from now on (a feature that was passing under the old command is open again: pass it with passes=true)' }
        : {}),
      ...(waiting.length > 0
        ? { verifyProposed: waiting.map(entry => entry.id), verifyProposedNote: 'a feature that has a verify command keeps it, and a project-level command (commands: @full verifyFull, @fast verifyFast, @status statusCheck) is never written by a session; the new command waits for a human to approve it in the panel, and you are told when they decide, so do not hold an ask_user_question popup for it' }
        : {}),
      ...(cappedNow.length > 0
        ? { coverageCapped: cappedNow, coverageCappedNote: cappedNow.some(item => item.reason === 'text-only') ? `${cappedNow.some(item => item.reason !== 'text-only') ? `${COVERAGE_CAP_NOTE} ` : ''}${TEXT_ONLY_CAP_NOTE}` : COVERAGE_CAP_NOTE }
        : {}),
      ...(textOnly.length > 0
        ? { verifyTextOnly: textOnly, verifyTextOnlyNote: 'these features passed on a verify that only reads file text (grep, or a script that reads a file and looks for words): it proves the file says so, not that it works. A CI workflow, a config or a script checked this way can fail the first time it really runs. Add a check that runs it (actionlint for a workflow, the script itself, a dry run), or propose a remoteGate that waits for the CI run (relay_checkpoint commands.remoteGate); otherwise say in evidence why reading is enough.' }
        : {}),
      ...(fragile.length > 0
        ? { verifyFragile: fragile, verifyFragileNote: 'these verify commands can fail after a merge though the feature still works. bytes: they compare file bytes, and another checkout may change line endings (compare git blobs: git rev-parse HEAD:<path>, or git hash-object <path>, which applies the line-ending rules); cleanTree: any stray file fails them; remoteCi: a CI run must exist for this very commit (that belongs in commands.remoteGate). When such a condition is not met, let the script print why and exit 75: the plugin then asks for the condition, not for a rework. Keep the check of the feature itself as strict as it is' }
        : {}),
      ...(uncovered.length > 0
        ? { verifyMissesChanges: uncovered, verifyMissesChangesNote: 'these features passed, but their verify command names none of the code files they changed and runs no project-wide check (statusCheck, verifyFast, verifyFull, a test or lint script), so a lint error or a broken test there goes unseen until a push hook or a human finds it: run the project\'s checks on those files now, and propose a verify that exercises them (features[].verify) if it can' }
        : {}),
      ...(() => {
        const looked = !frozenBefore && !deferFreeze && chain.status !== 'planning'
          ? (store.readFeatures(chain.chainId)?.features ?? [])
          : (Array.isArray(addFeatures) ? addFeatures : [])
        const vague = vagueAcceptance(looked)
        return vague.length > 0
          ? { vagueAcceptance: vague, vagueAcceptanceNote: 'these acceptance items name no observable result a reviewer can check (a value, a message, a status, a file); they are sealed with the list, so if one is too vague, say so in decisions.md for a human rather than building to a guess' }
          : {}
      })(),
      featuresTotal: progress.total,
      featuresDone: progress.done,
      pending: progress.pending.map(feature => feature.id).slice(0, 20),
      ...(sourcesReport === undefined ? {} : {
        sources: sourcesReport.line,
        ...(chain.sources?.confirmed == null ? { sourcesWaiting: 'a human confirms the baseline in the relay panel before the list is frozen; you are told when' } : {}),
        ...(deferFreeze && !frozenBefore && chain.status !== 'planning' ? { frozen: false } : {}),
      }),
      ...(mappingState == null ? {} : {
        mappingReview: this.mappingReviewView(mappingState),
        mappingReviewNote: mappingState.status === 'running'
          ? 'an independent reviewer is checking every acceptance item against its source before the list is frozen; do not start building, you are told the outcome in <relay_mapping_review>'
          : mappingState.status === 'failed'
            ? 'the mapping review found gaps (see <relay_mapping_review> and PROGRESS.md); change what it named (acceptance items, files, or the "## Code map" in PLAN.md) and checkpoint again; the same content is not judged again'
            : undefined,
      }),
      ...(outsideGroup.length === 0 ? {} : { outsideGroup }),
      ...(reviewWaits.length === 0 ? {} : { reviewWaits }),
      ...(freezeHeld === undefined ? {} : { listNotFrozen: freezeHeld }),
      // A head asked the human to accept partial coverage through a blocker option, which accepts nothing: the human
      // then had to accept it in the pane as well.
      ...(() => {
        const open = passedNow.filter(feature => typeof feature.coverage === 'string' && feature.coverage !== 'full' && !coverageAccepted(feature)).map(feature => feature.id)
        return open.length === 0 ? {} : { coverageToAccept: `${open.join(', ')} passed with reduced coverage: partial coverage is accepted when its feature review finds it a match (the human sees what it left out at the delivery); smoke coverage, or partial coverage without a feature review, is the human's to accept in the relay panel and the bot, as a to-do of its own. Do not raise a blocker for it (a text option the human picks accepts nothing); go on, and call relay_finish when the rest is done: it waits for the acceptance.` }
      })(),
      // GitHub #43: an independent review that could not run, until a reviewer answers again.
      ...(() => {
        const fault = this.liveReviewFault(store.readChain(chain.chainId))
        return fault == null ? {} : { reviewsNotRunning: `${fault.what} did not run (${fault.reason})${fault.install ? '; independent reviews cannot open sessions here, usually a damaged plugin install: tell the human to reinstall the plugin' : '; tell the human if it keeps happening'}` }
      })(),
      // Another chain in this workspace is building the same paths right now:
      // the session cannot pause it, so this is for the model to report upward.
      conflicts: this.crossChainConflicts(updated ?? chain, store.readFeatures(chain.chainId)),
    }
  }

  /**
   * Pause the chain head's goal with the chain.
   * A goal round driver keeps sending rounds while the goal is active, even if
   * the chain is paused; pausing the goal is what makes "the chain is blocked"
   * and "the session stopped working" agree. The marker is the same one the
   * panel pause uses, so resuming the chain can release only a goal the plugin
   * paused.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {'blocker'|'blocked'|'deleted'|'review'|'acceptance'|'finish'|'merge'} why - audit reason.
   * @returns {boolean} true when this call paused the goal.
   */
  pauseHeadGoalForBlock(chain, store, why) {
    const head = this.headGoal(chain)
    // A disarmed goal does not drive rounds, so pausing it only risks arming it
    // again when the chain later resumes.
    if (head === undefined || head.view.phase !== 'active' || head.view.activation === 'disarmed'
      || typeof head.goals.pause !== 'function') return false
    try {
      const ref = { id: head.view.id, revision: head.view.revision }
      let blocked = false
      if (why === 'blocker' && typeof head.goals.block === 'function') {
        try {
          const message = typeof chain.blocker?.action === 'string' && chain.blocker.action.trim().length > 0
            ? chain.blocker.action.trim()
            : 'relay chain waits for a human'
          head.goals.block(head.agent, ref, { code: 'relay-blocker', message })
          blocked = true
        } catch (error) {
          this.warn(`could not block the goal of ${head.agent.id}; pausing it instead: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (!blocked) this.pauseGoalAsRelay(head.goals, head.agent, ref)
      store.update(chain.chainId, record => {
        record.goalPausedByRelay = { sessionId: head.agent.id, goalId: head.view.id }
      })
      this.record(store, chain.chainId, {
        kind: 'goal.paused',
        actor: 'system',
        detail: { sessionId: head.agent.id, goalId: head.view.id, why, ...(blocked ? { blocked: true } : {}) },
      })
      return true
    } catch (error) {
      this.warn(`could not pause the goal of ${head.agent.id} for ${why}: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  /**
   * K15: the part of HANDOFF.md the plugin knows better than any session: progress, what is left, the workers,
   * the blocker and the last progress lines, as of now. Written between `relay:auto` markers, which the freshness
   * check ignores, so the session's own brief is still judged on what the session wrote.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @returns {void}
   */
  refreshHandoffAuto(chain, store) {
    try {
      const document = store.readFeatures(chain.chainId)
      if (document === undefined) return
      const features = document.features
      const open = features.filter(feature => !feature.passes)
      const next = open.filter(feature => feature.assignedSessionId === null || feature.assignedSessionId === undefined)
        .sort((a, b) => Number(a.priority ?? 0) - Number(b.priority ?? 0))[0]
      const workers = (chain.sessions ?? []).filter(session => typeof session.parentSessionId === 'string' && session.role !== 'reviewer'
        && (session.retiredAt === null || session.retiredAt === undefined))
      const tail = store.readProgress(chain.chainId).split(/\r?\n/).filter(line => line.trim().startsWith('- ')).slice(-5)
      const blocker = chain.blocker
      const lines = [
        '<!-- relay:auto -->',
        `## Current state (kept by the plugin, ${new Date().toISOString()}; the rest of this file is the sessions' brief)`,
        `- Progress: ${features.length - open.length}/${features.length} features passing`,
        ...(next === undefined ? [] : [`- Next unassigned feature: ${next.id} — ${clipFeatureText(next.title, 100)}`]),
        ...(open.length === 0 ? [] : [`- Not passing: ${open.slice(0, 15).map(feature => feature.assignedSessionId ? `${feature.id} (${feature.assignedSessionId})` : feature.id).join(', ')}${open.length > 15 ? `, ${open.length - 15} more` : ''}`]),
        ...workers.slice(0, 8).map(worker => {
          const mine = features.filter(feature => feature.assignedSessionId === worker.sessionId)
          return `- Worker ${worker.sessionId}: ${mine.filter(feature => feature.passes).length}/${mine.length} passed${worker.blocker ? `; blocked (${worker.blocker.kind ?? 'unspecified'}): ${clipFeatureText(worker.blocker.action, 160)}` : ''}`
        }),
        ...(blocker === null || blocker === undefined ? [] : [`- Blocker (${blocker.kind}, waits on ${blocker.who}): ${clipFeatureText(blocker.action || '(no action recorded)', 200)}`]),
        // SB7: what the baseline says is left, computed here; the ledger file is written with it.
        ...(() => {
          const report = chain.sources == null ? undefined : this.refreshSources(chain, store, document)
          return report === undefined ? [] : [`- ${report.line}`]
        })(),
        // GitHub #27: a list waiting for its mapping review is not to be built on yet.
        ...(chain.mappingReview == null || this.fingerprints.get(chain.chainId) !== undefined ? [] : [(() => {
          const state = chain.mappingReview
          if (state.status === 'running' && !this.mappingRuns.has(chain.chainId)) return `- Mapping review (before the list is frozen): round ${state.round} was interrupted by a restart; checkpoint again (relay_propose in a cluster plan) to run it again`
          return `- Mapping review (before the list is frozen): round ${state.round} ${state.status}${state.status === 'running' ? ': do not start building; wait for <relay_mapping_review>' : state.status === 'failed' ? ': fix the acceptance items it named (PROGRESS.md) and checkpoint again' : ''}`
        })()]),
        ...(tail.length === 0 ? [] : ['- Last progress lines:', ...tail.map(line => `  ${clipFeatureText(line.trim(), 200)}`)]),
        '<!-- /relay:auto -->',
      ]
      store.writeHandoffAuto(chain.chainId, lines.join('\n'))
    } catch (error) {
      this.warn(`could not refresh the handoff brief of ${chain.chainId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * K32: a worker's blocker is kept on its own session entry, where relay_status shows it whatever later happens to
   * the chain's single blocker, and the head is woken with it, as it is for a pass. `blocker: null` clears it.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - chain store.
   * @param {{ sessionId: string }} self - the worker's session entry.
   * @param {{ blocker?: { kind?: string, who?: string, action?: string }|null, note?: string }} input - what it reported.
   * @returns {void}
   */
  noteWorkerBlocker(chain, store, self, { blocker, note }) {
    const text = typeof note === 'string' ? note.trim() : ''
    const userWords = blockerUserWords(blocker)
    const options = userWords === null ? blockerOptions(blocker) : null
    const optionActions = userWords === null ? blockerOptionActions(blocker) : null
    const recommend = userWords === null ? blockerRecommend(blocker) : null
    // A worker whose verify commands wait for a human's approval is blocked on
    // that approval, not on an unrelated question: remember why, so approving
    // those commands later can clear this blocker and resume the worker itself.
    const approvalTalk = /批准|审批|提案|approv|proposal|verify|验证|命令|command/i.test(`${blocker?.action ?? ''} ${text}`)
    const approvalAsked = blocker !== null && blocker !== undefined && this.statsFor(self.sessionId).verifyApprovalAsked === true
    if (blocker !== null && blocker !== undefined) this.statsFor(self.sessionId).verifyApprovalAsked = false
    const waitingVerifyApproval = blocker?.kind === 'external' && userWords === null && approvalTalk && approvalAsked
      && typeof self.sessionId === 'string' && this.workerPendsVerifyApproval(chain, store, store.readFeatures(chain.chainId), self.sessionId)
    const entry = blocker === null ? null : {
      kind: blocker?.kind ?? null,
      who: userWords !== null ? 'human' : blocker?.who ?? (blocker?.kind === 'external' || options !== null ? 'human' : blocker === undefined ? null : 'model'),
      action: blocker?.action || text || 'blocked',
      ...(options === null ? {} : { options }),
      ...(optionActions === null ? {} : { optionActions }),
      ...(recommend === null ? {} : { recommend }),
      ...(userWords === null ? {} : { userWords }),
      ...(waitingVerifyApproval ? { waitsFor: 'verify-approval' } : {}),
      since: new Date().toISOString(),
    }
    store.update(chain.chainId, record => {
      const session = record.sessions.find(item => item.sessionId === self.sessionId)
      if (session !== undefined) session.blocker = entry
    })
    if (entry === null) return
    const human = entry.kind === 'external' || entry.who === 'human'
    // The inbox lists a worker that waits on a human from its session entry; this makes it look now.
    if (human) this.notice(chain.chainId, 'blocker', entry)
    const open = (store.readFeatures(chain.chainId)?.features ?? [])
      .filter(feature => feature.assignedSessionId === self.sessionId && !feature.passes).map(feature => feature.id)
    const head = typeof chain.currentSessionId === 'string' ? this.ctx.get('agents')?.get(chain.currentSessionId) : undefined
    try {
      this.notifyAgent(head, [
        '<relay_worker_blocked>',
        `Worker ${self.sessionId} of chain ${chain.chainId} is blocked and stopped working${open.length > 0 ? ` on ${open.join(', ')}` : ''}.`,
        `Blocker: ${entry.kind ?? 'unspecified'}, waits on ${entry.who ?? 'unspecified'}: ${entry.action}`,
        ...(text.length > 0 && text !== entry.action ? [`Its note: ${text}`] : []),
        human
          ? 'Only a human can clear it: tell the human what is needed (the relay panel shows it), or settle it yourself if you can.'
          : 'Answer it with relay_control action=continue sessionId=' + self.sessionId + ' note=<what it needs> (that clears its blocker and sets it to work), or take its features back with relay_control action=reclaim sessionId=' + self.sessionId + '.',
        '</relay_worker_blocked>',
      ].join('\n'))
    } catch (error) {
      this.warn(`could not tell the head that worker ${self.sessionId} is blocked: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Store the current blocker on the chain record and pause external ones.
   * A blocker only a human can clear must stop the handoff chain: fresh sessions
   * cannot make progress and would burn the handoff budget.
   * @param {import('./chain-store.js').ChainStore} store - chain store.
   * @param {string} chainId - chain identity.
   * @param {{ kind?: string, who?: string, action?: string }|null} blocker - blocker description, or null to clear.
   * @returns {void}
   */
  recordBlocker(store, chainId, blocker) {
    if (blocker === null) {
      store.update(chainId, record => {
        record.blocker = null
        // Only a pause this blocker caused may be released here; a manual pause
        // or a failed handoff keeps its own reason. Records written before
        // `pausedBy` existed fall back to the old lastError prefix.
        const legacyBlocked = (record.pausedBy === undefined || record.pausedBy === null)
          && typeof record.lastError === 'string' && record.lastError.startsWith('external blocker:')
        if (record.status === 'paused' && (record.pausedBy === 'blocker' || legacyBlocked)) {
          record.status = 'active'
          record.pausedBy = null
          record.lastError = null
        }
      })
      const released = store.readChain(chainId)
      // A blocker pause also paused the head goal; releasing the chain releases
      // that goal before the workers, so the head can continue its round.
      if (released !== undefined && released.status === 'active') this.releasePausedGoal(released, store, 'system')
      // A blocker pauses and releases the chain from several places; the workers' goals follow here.
      this.syncWorkerGoals(released ?? { chainId }, store)
      // #120 2.3: a question about a feature that waited behind this blocker (or was this one, not answered) goes up now.
      this.raiseReplanAsk(chainId, store)
      return
    }
    const kind = blocker?.kind
    if (kind !== 'external' && kind !== 'code' && kind !== 'decision') {
      throw new RelayError(RELAY_CODES.invalid, 'blocker.kind must be external, code, or decision')
    }
    const userWords = blockerUserWords(blocker)
    const options = userWords === null ? blockerOptions(blocker) : null
    const optionActions = userWords === null ? blockerOptionActions(blocker) : null
    const recommend = userWords === null ? blockerRecommend(blocker) : null
    const description = {
      kind,
      who: userWords !== null ? 'human' : typeof blocker.who === 'string' ? blocker.who : kind === 'external' || options !== null ? 'human' : 'model',
      action: typeof blocker.action === 'string' ? blocker.action : '',
      // A choice the human makes with a button; the pick goes back to the session that asked (answerBlocker).
      ...(options === null ? {} : { options }),
      // GitHub #61: what a press of each option does beside answering (accept coverage, waive verifyFull).
      ...(optionActions === null ? {} : { optionActions }),
      // The option the session recommends and why, marked on the card and in the pane.
      ...(recommend === null ? {} : { recommend }),
      // GitHub #53: what only the user's own words in the session authorize; no button stands for them.
      ...(userWords === null ? {} : { userWords }),
      // #120 2.3: the plugin's question about a feature that failed again after its replans (raiseReplanAsk).
      ...(typeof blocker.replanOf === 'string' ? { replanOf: blocker.replanOf } : {}),
      // M04: the plugin's budget blocker, which a review restarted under the cap clears (restartReview).
      ...(blocker.budget === true ? { budget: true } : {}),
      since: new Date().toISOString(),
    }
    this.notice(chainId, 'blocker', description)
    store.update(chainId, record => {
      record.blocker = description
      // A planning chain leaves `planning` only through launch or delete, so its blocker is recorded without a pause.
      // A review or a delivery already waits for a human; pausing it would step out of the state
      // machine, where only the panel can move those two states.
      // A chain a human paused stays paused by that human: clearing the blocker must not resume it.
      if (kind === 'external' && this.config.pauseOnExternalBlocker && record.status !== 'paused'
        && record.status !== 'planning' && record.status !== 'reviewing' && record.status !== 'awaiting_acceptance') {
        record.status = 'paused'
        record.pausedBy = 'blocker'
        record.lastError = `external blocker: ${description.action || 'waiting for a human'}`
      } else if (kind === 'external' && record.status === 'paused' && record.pausedBy === 'blocker') {
        // A newer external blocker on a chain its blocker paused: the reason shown is the newer one.
        record.lastError = `external blocker: ${description.action || 'waiting for a human'}`
      }
    })
    this.noteProgress(store, chainId, `- [${description.since}] blocked (${kind}, waits on ${description.who}): ${description.action || '(no action recorded)'}\n`)
    store.appendLedger(chainId, 'decisions', `- [${description.since}] blocked (${kind}, waits on ${description.who}): ${description.action || '(no action recorded)'}`)
    const paused = store.readChain(chainId)
    // The chain is paused but its goal is not: a goal-round driver would keep
    // working while the panel says a human is needed. Pause both together.
    if (paused !== undefined && paused.status === 'paused' && paused.pausedBy === 'blocker') {
      this.pauseHeadGoalForBlock(paused, store, 'blocker')
    }
    this.syncWorkerGoals(paused ?? { chainId }, store)
  }

  /**
   * Clear a chain's blocker on a human's word that the blocking action is done.
   * A blocker mirrored from a blocked goal is owned by that goal: clearing it here
   * would only be undone by the next evaluation, so it is refused with the way out.
   * The session that raised it is told, with the human's note when they left one (what they did): a session told
   * nothing only resumed, read its own blocker in PROGRESS and raised it again.
   * @param {{ chainId: string, workers?: boolean, note?: string, tell?: boolean }} input - chain identity; workers:
   *   also the workers' own blockers; note: what the human did; tell: false when the caller tells the session itself.
   * @returns {{ chainId: string, status: string, cleared: boolean }} the new status.
   */
  clearBlocker({ chainId, sessionId = null, workers: andWorkers = true, note = '', tell = true }) {
    const { chain, store } = this.findChain(chainId)
    const blocker = chain.blocker ?? null
    const said = typeof note === 'string' ? note.trim().slice(0, 1000) : ''
    // GitHub #52: the human's word goes to the session that asked, and into the ledgers the next sessions read.
    const tellCleared = (sessionId, cleared) => {
      if (!tell) return
      const now = new Date().toISOString()
      const line = `human cleared the blocker${sessionId === chain.currentSessionId ? '' : ` of ${sessionId}`} (asked: ${cleared.action ?? ''})${said === '' ? ' with no note' : `: ${said}`}`
      store.appendLedger(chain.chainId, 'decisions', `- [${now}] ${line}`)
      store.appendProgress(chain.chainId, `- [${now}] ${line}\n`)
      const text = ['<relay_blocker_cleared>', `A human cleared your blocker: ${cleared.action ?? ''}`, ...(said === ''
        ? ['They left no note. Before going on, check whether what it waited for is done now (look, do not assume). If it still holds, ask again in other words, with options when it is a choice, rather than raising the same blocker again.']
        : [`Their note: ${said}`, 'Go on accordingly; do not raise the same blocker again.']), this.seenFacts(chain.cwd), '</relay_blocker_cleared>'].join('\n')
      try {
        const live = typeof sessionId === 'string' ? this.ctx.get('agents')?.get(sessionId) : undefined
        if (live !== undefined) {
          live.followup(relayMessage(text))
        } else this.keepUntold(store, chain.chainId, sessionId === chain.currentSessionId ? 'head' : sessionId, text)
      } catch (error) {
        this.keepUntold(store,chain.chainId,sessionId===chain.currentSessionId?'head':sessionId,text)
        this.warn(`could not tell ${sessionId} the blocker is cleared: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // One worker's blocker, cleared from its own item: the head's question and the other workers' stay open.
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      const owner = chain.sessions.find(session => session.sessionId === sessionId)
      if (owner === undefined || !this.isWorker(owner)) throw new RelayError(RELAY_CODES.invalid, `${sessionId} is not a delegated worker of chain ${chain.chainId}`)
      const own = owner.blocker ?? null
      if (own === null) return { chainId: chain.chainId, status: chain.status, cleared: false, woken: [] }
      if(blockerUserWords(own)!==null)throw new RelayError(RELAY_CODES.invalid,'此阻塞需要本人回复，不能直接清除')
      store.update(chain.chainId, record => {
        const session = record.sessions.find(item => item.sessionId === sessionId)
        if (session !== undefined) session.blocker = null
      })
      this.record(store, chain.chainId, { kind: 'blocker.cleared', actor: 'host', detail: { sessionId, kind: own.kind, action: own.action, ...(said === '' ? {} : { note: said }) } })
      tellCleared(sessionId, own)
      this.clearUserInterrupt(sessionId, chain, store)
      this.statusCache = null
      this.syncWorkerGoals(chain, store)
      const woken = this.wakeWorkers(chain.chainId, 'blocker-cleared')
      return { chainId: chain.chainId, status: chain.status, cleared: true, woken }
    }
    // K32: the human's word answers the workers' own blockers too (not when it answered only the chain's question).
    if(tell && blockerUserWords(blocker)!==null)throw new RelayError(RELAY_CODES.invalid,'此阻塞需要本人回复，不能直接清除')
    const workers = andWorkers ? chain.sessions.filter(session => session.blocker != null && blockerUserWords(session.blocker)===null) : []
    if (workers.length > 0) {
      store.update(chain.chainId, record => { for (const session of record.sessions) if(workers.some(w=>w.sessionId===session.sessionId))session.blocker = null })
      for (const session of workers) {
        this.record(store, chain.chainId, { kind: 'blocker.cleared', actor: 'host', detail: { sessionId: session.sessionId, kind: session.blocker.kind, action: session.blocker.action, ...(said === '' ? {} : { note: said }) } })
        tellCleared(session.sessionId, session.blocker)
        this.clearUserInterrupt(session.sessionId, chain, store)
      }
    }
    // GitHub #82 E-F9: a chain left paused by blocked=true after its blocker went (blocker: null) is let go here too.
    if (blocker === null && chain.status === 'paused' && chain.pausedBy === 'blocked') {
      store.update(chain.chainId, record => {
        if (record.status === 'paused' && record.pausedBy === 'blocked') Object.assign(record, { status: 'active', pausedBy: null, lastError: null })
      })
      this.record(store, chain.chainId, { kind: 'blocker.cleared', actor: 'host', detail: { kind: null, action: chain.lastError ?? null, ...(said === '' ? {} : { note: said }) } })
      tellCleared(chain.currentSessionId, { action: chain.lastError ?? '' })
      if (typeof chain.currentSessionId === 'string') this.clearUserInterrupt(chain.currentSessionId, chain, store)
      const current = this.restartSupervision(chain.chainId, store)
      const woken = this.wakeWorkers(chain.chainId, 'blocker-cleared')
      this.nudgeFinish(chain.chainId, 'cleared the blocker')
      return { chainId: chain.chainId, status: current?.status ?? 'active', cleared: true, woken }
    }
    if (blocker === null) {
      if (workers.length > 0) this.syncWorkerGoals(chain, store)
      return { chainId: chain.chainId, status: chain.status, cleared: workers.length > 0, woken: workers.length > 0 ? this.wakeWorkers(chain.chainId, 'blocker-cleared') : [] }
    }
    if (typeof blocker.action === 'string' && blocker.action.startsWith(GOAL_BLOCKER_PREFIX)) {
      throw new RelayError(RELAY_CODES.invalid, 'this blocker follows a blocked goal; resume the goal in its session to clear it')
    }
    // #120 2.3: the human cleared the question about a feature: it goes on with its counts started again.
    if (typeof blocker.replanOf === 'string') this.settleReplanAsk(chain, store, blocker.replanOf, said === '' ? 'cleared' : `cleared: ${said}`)
    this.recordBlocker(store, chain.chainId, null)
    // A session that reported `blocked: true` with a code or decision blocker
    // paused the chain under its own reason; the human clearing the blocker
    // answers that report too.
    store.update(chain.chainId, record => {
      if (record.status === 'paused' && record.pausedBy === 'blocked') {
        record.status = 'active'
        record.pausedBy = null
        record.lastError = null
      }
    })
    this.record(store, chain.chainId, { kind: 'blocker.cleared', actor: 'host', detail: { kind: blocker.kind, action: blocker.action, ...(said === '' ? {} : { note: said }) } })
    tellCleared(chain.currentSessionId, blocker)
    if (typeof chain.currentSessionId === 'string') this.clearUserInterrupt(chain.currentSessionId, chain, store)
    const current = this.restartSupervision(chain.chainId, store)
    const woken = this.wakeWorkers(chain.chainId, 'blocker-cleared')
    this.nudgeFinish(chain.chainId, 'cleared the blocker')
    return { chainId: chain.chainId, status: current?.status ?? chain.status, cleared: true, woken }
  }

  /**
   * GitHub #53: the user answers a blocker only their own words answer, from the pane or the bot: the text goes to the
   * background session that asked as a prompt of its own, word for word (as if typed there), and the blocker is cleared.
   * @param {{ chainId: string, sessionId?: string|null, text: string, by?: string }} input - chain; the worker whose
   *   blocker it is (none for the chain's); the user's words; who sent them (pane, or feishu:<open_id>).
   * @returns {{ chainId: string, sessionId: string }} the session the words went to.
   */
  sayToSession({ chainId, sessionId = null, text, by = 'pane', seen, expectedTarget }) {
    const { chain, store } = this.findChain(chainId)
    const words = typeof text === 'string' ? text.trim() : ''
    if (words.length === 0 || words.length > 2000) throw new RelayError(RELAY_CODES.invalid, 'the words to say must be 1 to 2000 characters')
    const owner = typeof sessionId === 'string' && sessionId.length > 0 ? chain.sessions.find(session => session.sessionId === sessionId) : null
    if (owner === undefined) throw new RelayError(RELAY_CODES.invalid, `session ${sessionId} is not in chain ${chain.chainId}`)
    const blocker = owner === null ? chain.blocker ?? null : owner.blocker ?? null
    if (blockerUserWords(blocker) === null) throw new RelayError(RELAY_CODES.invalid, 'this blocker does not wait for the user\'s own words (it was answered or replaced)')
    const target = owner === null ? chain.currentSessionId : owner.sessionId
    if (owner?.retiredAt || (seen !== undefined && (seen !== blockerSeen(blocker) || expectedTarget !== target))) {
      throw new RelayError(RELAY_CODES.invalid, '阻塞或目标线程已变化，未发送。请刷新后重新核对。')
    }
    const live = typeof target === 'string' ? this.ctx.get('agents')?.get(target) : undefined
    if (live === undefined) {
      throw new RelayError(RELAY_CODES.invalid, `${target ?? 'the session'} is not an open background session: say it in its own window`)
    }
    if (typeof live.followup === 'function') {
      // DSH sessions are native interactive sessions: deliver the human's words
      // as the next user message, with nothing of the plugin's around them.
      // H08: with the user source DSH gives a prompt; a message without one breaks the turn that reads it, and the log.
      live.followup({ id: `relay-words-${randomUUID()}`, role: 'user', content: [{ type: 'text', text: words }], source: { kind: 'user' } })
    } else {
      throw new RelayError(RELAY_CODES.invalid, `${target ?? 'the session'} is not loaded: say it in its own window`)
    }
    const now = new Date().toISOString()
    const line = `the user said in ${target} (${by}): ${words.slice(0, 300)} (asked: ${blocker.action ?? ''})`
    this.record(store, chain.chainId, { kind: 'blocker.user-said', actor: 'human', detail: { sessionId: target, by, text: words.slice(0, 300), action: blocker.action } })
    if (typeof target === 'string') this.clearUserInterrupt(target, chain, store)
    store.appendLedger(chain.chainId, 'decisions', `- [${now}] ${line}`)
    store.appendProgress(chain.chainId, `- [${now}] ${line}\n`)
    // The words are the answer: nothing of the plugin's is added to them.
    if (owner === null) this.clearBlocker({ chainId: chain.chainId, workers: false, tell: false })
    else {
      store.update(chain.chainId, record => {
        const session = record.sessions.find(item => item.sessionId === owner.sessionId)
        if (session !== undefined) session.blocker = null
      })
      this.record(store, chain.chainId, { kind: 'blocker.cleared', actor: 'host', detail: { sessionId: owner.sessionId, kind: blocker.kind, action: blocker.action } })
      // Its goal stopped for its blocker (syncWorkerGoal) goes on with the answer.
      this.syncWorkerGoals(chain, store)
      this.statusCache = null
    }
    // followup() above must succeed before clearing the blocker. Recheck the retained input now.
    this.pumpQueued?.()
    return { chainId: chain.chainId, sessionId: target }
  }

  /**
   * GitHub #53: tool calls the permission check refused in a background session's turn. Recorded on the chain; and the
   * blocker that session raised in that same turn is about what was refused, so no pick in the pane can answer it: it
   * becomes one the user answers in the session (userWords), and its buttons go away.
   * @param {string} relayId - the background session.
   * @param {Array<{ tool: string, input: string }>} denied - the refused calls.
   * @param {string} [turnStartedAt] - when the turn began (ISO).
   * @returns {void}
   */
  noteDenied(relayId, denied, turnStartedAt) {
    const membership = this.locate({ id: relayId })
    if (membership === undefined) return
    const { chain, store } = membership
    this.record(store, chain.chainId, { kind: 'session.permission-denied', actor: 'system', detail: { sessionId: relayId, tools: denied } })
    // Review of #120: the plugin's own question (replanOf) is not about what was refused; it keeps its options.
    const raisedThisTurn = blocker => blocker != null && blocker.replanOf === undefined && blockerUserWords(blocker) === null && typeof turnStartedAt === 'string'
      && typeof blocker.since === 'string' && blocker.since >= turnStartedAt && !(typeof blocker.action === 'string' && blocker.action.startsWith(GOAL_BLOCKER_PREFIX))
    const tools = [...new Set(denied.map(item => item.tool))].slice(0, 5)
    const convert = blocker => {
      const rest = { ...blocker }
      delete rest.options
      delete rest.optionActions
      delete rest.recommend
      return { ...rest, who: 'human', userWords: clipWords(blocker.action), denied: tools }
    }
    let changed = false
    store.update(chain.chainId, record => {
      if (record.currentSessionId === relayId && raisedThisTurn(record.blocker)) { record.blocker = convert(record.blocker); changed = true }
      const own = record.sessions.find(session => session.sessionId === relayId)
      if (own !== undefined && raisedThisTurn(own.blocker)) { own.blocker = convert(own.blocker); changed = true }
    })
    if (changed) {
      this.record(store, chain.chainId, { kind: 'blocker.needs-user-words', actor: 'system', detail: { sessionId: relayId, tools } })
      this.statusCache = null
    }
  }

  /**
   * A human picked one of the options a blocker offered. The pick is recorded (audit, decisions ledger, PROGRESS) and
   * sent to the session that asked: the chain's current session for the chain's blocker, the worker for its own. The
   * blocker is then cleared; for the chain's blocker the workers' own questions stay open.
   * @param {{ chainId: string, sessionId?: string|null, choice: number }} input - chain, the worker whose blocker it
   *   is (none for the chain's), and the index of the option picked.
   * @returns {{ chainId: string, option: string, told: boolean }} what was picked and whether a live session was told.
   */
  answerBlocker({ chainId, sessionId = null, choice }) {
    const { chain, store } = this.findChain(chainId)
    const owner = typeof sessionId === 'string' && sessionId.length > 0 ? chain.sessions.find(session => session.sessionId === sessionId) : null
    if (owner === undefined) throw new RelayError(RELAY_CODES.invalid, `session ${sessionId} is not in chain ${chain.chainId}`)
    const blocker = owner === null ? chain.blocker ?? null : owner.blocker ?? null
    const options = blockerOptions(blocker)
    if (options === null) throw new RelayError(RELAY_CODES.invalid, 'this blocker offers no options to pick from (it was answered or replaced)')
    const index = Number(choice)
    if (!Number.isInteger(index) || index < 0 || index >= options.length) throw new RelayError(RELAY_CODES.invalid, `choice must be 0 to ${options.length - 1}`)
    const option = options[index]
    // GitHub #61: an option that does what a panel button does is done first, with this press; when it cannot be done
    // (the feature does not pass yet, say) the error goes back to the human and the blocker stays.
    const does = optionAction(Array.isArray(blocker.optionActions) ? blocker.optionActions[index] : null)
    let did = null
    if (does !== null && 'acceptCoverage' in does) {
      this.acceptCoverage({ chainId: chain.chainId, featureId: does.acceptCoverage, accepted: true })
      did = `accepted the partial coverage of ${does.acceptCoverage}`
    } else if (does !== null) {
      this.waiveVerifyFull({ chainId: chain.chainId, reason: does.waiveVerifyFull })
      did = `waived verifyFull for one finish (reason: ${does.waiveVerifyFull})`
    }
    const now = new Date().toISOString()
    const line = `human chose option ${index + 1} of ${options.length}: ${option} (asked: ${blocker.action})`
    this.record(store, chain.chainId, { kind: 'blocker.answered', actor: 'human', detail: { ...(owner === null ? {} : { sessionId: owner.sessionId }), choice: index, option, action: blocker.action, ...(does === null ? {} : { does }) } })
    store.appendLedger(chain.chainId, 'decisions', `- [${now}] ${line}`)
    store.appendProgress(chain.chainId, `- [${now}] ${line}\n`)
    // #120 2.3: the pick answers the plugin's question about a feature: it goes on with its counts started again.
    if (owner === null && typeof blocker.replanOf === 'string') this.settleReplanAsk(chain, store, blocker.replanOf, `option ${index + 1}: ${option}`)
    if (owner === null) this.clearBlocker({ chainId: chain.chainId, workers: false, tell: false })
    else {
      store.update(chain.chainId, record => {
        const session = record.sessions.find(item => item.sessionId === owner.sessionId)
        if (session !== undefined) session.blocker = null
      })
      this.record(store, chain.chainId, { kind: 'blocker.cleared', actor: 'host', detail: { sessionId: owner.sessionId, kind: blocker.kind, action: blocker.action } })
      // Its goal stopped for its blocker (syncWorkerGoal) goes on with the answer.
      this.syncWorkerGoals(chain, store)
      this.statusCache = null
    }
    // The chain's question was asked by its current session (an earlier leg's question is answered to its successor).
    const target = owner === null ? chain.currentSessionId : owner.sessionId
    if (typeof target === 'string') this.clearUserInterrupt(target, chain, store)
    const live = typeof target === 'string' ? this.ctx.get('agents')?.get(target) : undefined
    let told = false
    const answer = [
          '<relay_blocker_answer>',
          `The human answered the blocker on chain ${chain.chainId}.`,
          `Question: ${blocker.action}`,
          `Chosen: option ${index + 1} — ${option}`,
          ...(did === null ? [] : [`The plugin did what the option does, with the human's press: it ${did}.`]),
          this.seenFacts(chain.cwd),
          'Act on this choice now; it is recorded in the decisions ledger. Do not ask it again.',
          'This pick reaches you as the plugin\'s message, not as the user\'s own words: if the permission check stops the action, do not retry it; raise a blocker with userWords (the sentence the user should say in this session).',
          '</relay_blocker_answer>',
        ].join('\n')
    if (live !== undefined) {
      try {
        live.followup(relayMessage(answer))
        told = true
      } catch (error) {
        this.warn(`could not tell ${target} the answer to its blocker: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // GitHub #82 E-F10: a session not here now gets it when it is next idle (the chain's question: whoever heads it then).
    if (!told && typeof target === 'string') this.keepUntold(store, chain.chainId, owner === null ? 'head' : target, answer)
    return { chainId: chain.chainId, option, told, ...(did === null ? {} : { did }) }
  }

  /**
   * GitHub #82 E-F10: keep a human's answer for a session that cannot be told now; `deliverUntold` sends it when it is
   * next idle. 'head' is whichever session heads the chain then.
   * @param {import('./chain-store.js').ChainStore} store - the chain's store.
   * @param {string} chainId - chain identity.
   * @param {string} to - a session id, or 'head'.
   * @param {string} text - the message.
   * @param {object} [more] - GitHub #127 13: `from`, the session whose word it is: the audit says when it was delivered.
   */
  keepUntold(store, chainId, to, text, more = {}) {
    store.update(chainId, (record) => { record.untold = [...(Array.isArray(record.untold) ? record.untold : []), { to, text, at: new Date().toISOString(), ...more }].slice(-20) })
  }

  /**
   * GitHub #82 E-F10: send an idle session what a human answered while it could not be told.
   * @returns {boolean} whether anything was sent (it now has a turn to take).
   */
  deliverUntold(chain, store, agent) {
    const untold = Array.isArray(chain.untold) ? chain.untold : []
    const isHead = chain.currentSessionId === agent.id
    // GitHub #127 13: a session's word to another would start a turn on a chain a human paused: it waits for the resume.
    const due = item => (item.to === agent.id || (item.to === 'head' && isHead)) && !(item.from !== undefined && chain.status === 'paused')
    const mine = untold.filter(due)
    if (mine.length === 0) return false
    const told = []
    for (const item of mine) {
      try {
        agent.followup(relayMessage(item.text))
        told.push(item)
        if (item.from !== undefined) this.record(store, chain.chainId, { kind: 'session.note-delivered', actor: 'host', detail: { from: item.from, to: agent.id, waitedMinutes: Math.round((Date.now() - Date.parse(item.at)) / 60_000) } })
      } catch (error) {
        this.warn(`could not tell ${agent.id} a human answer: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // H06: only what went in leaves the list; the rest is told at the next evaluation.
    if (told.length === 0) return false
    const key = item => `${item.to}\u0000${item.at}\u0000${item.text}`
    const gone = new Set(told.map(key))
    store.update(chain.chainId, (record) => { record.untold = (record.untold ?? []).filter(item => !gone.has(key(item))) })
    return true
  }

  /**
   * Put a chain that just left a pause back under supervision.
   * Nothing else wakes an idle session: evaluation only follows an idle event
   * or a timer, and the timers were dropped when the chain paused. A chain
   * that is still stopped is left alone.
   * @param {string} chainId - chain identity.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @returns {object|undefined} the chain record as it is now.
   */
  /**
   * GitHub #21: a human removed what held the finish back (cleared a blocker, approved commands, waived verifyFull).
   * When every feature passes, nothing else would set the idle head to work again, so it is told to finish.
   * @param {string} chainId - chain identity.
   * @param {string} why - what the human did, for the head and the audit.
   * @returns {boolean} whether the head was told.
   */
  async nudgeIdleFinish(chain, store, agent) {
    const features = store.readFeatures(chain.chainId)?.features ?? []
    const state = JSON.stringify(features.map(feature => [feature.id, feature.passes, feature.coverage ?? null, feature.acceptedBy ?? null]))
    const stats = this.statsFor(agent.id)
    if (stats.idleFinishState === state || stats.idleFinishAsked === state) return
    // DSH #6 L5: a second look while the first is still being judged does not say it twice.
    stats.idleFinishAsked = state
    // F04: the finish nudge may judge a remembered verifyFull failure on the async work fingerprint; await its answer.
    try {
      if (await this.nudgeFinish(chain.chainId, 'stands in the way of the finish any more', 'nothing')) stats.idleFinishState = state
    } finally {
      if (stats.idleFinishAsked === state) stats.idleFinishAsked = undefined
    }
  }

  nudgeFinish(chainId, why, who = 'the human') {
    const { chain, store } = this.findChain(chainId)
    if (chain.status !== 'active' || chain.blocker != null || this.finishingChains.has(chain.chainId)) return false
    const features = store.readFeatures(chain.chainId)?.features ?? []
    if (features.length === 0 || features.some(feature => feature.passes !== true)) return false
    // Only when the finish could go through: unmerged groups it merges itself; anything else (coverage, approval) would refuse it again.
    // A finish it would refuse outright (a list never frozen) is no finish to send it to.
    let gate
    try {
      gate = this.finishGate({ chainId: chain.chainId })
    } catch {
      return false
    }
    if (gate.refusal?.blockers?.some(blocker => blocker.kind !== 'merge')) return false
    // GitHub #57 / #61: a verifyFull that failed on this same code, with the same command and time limit and no waiver,
    // fails again: the head is not sent to run it (a human cleared a blocker that asked for a waiver, say, without one).
    // F04: the verdict is read from the async work fingerprint (fullFailureStandsAsync); there is no synchronous
    // fingerprint fallback. Without a remembered failure the answer is a boolean at once; with one it is a
    // Promise<boolean>, which every caller either awaits (nudgeIdleFinish, mergeCheckOver) or lets settle in the
    // background (the human actions, which record it in the audit as before).
    const tell = (stood) => {
      const current = store.readChain(chain.chainId) ?? chain
      if (current.status !== 'active' || current.blocker != null || this.finishingChains.has(current.chainId)) return false
      const now = store.readFeatures(chain.chainId)?.features ?? []
      if (now.length === 0 || now.some(feature => feature.passes !== true)) return false
      if (stood !== null) {
        this.record(store, chain.chainId, { kind: 'chain.finish-held', actor: 'host', detail: { why, verifyFull: stood.command, timedOut: stood.timedOut } })
        return false
      }
      const head = typeof current.currentSessionId === 'string' ? this.ctx.get('agents')?.get(current.currentSessionId) : undefined
      if (head === undefined) return false
      try {
        if (!this.notifyAgent(head, `<relay_finish_ready>\nChain ${current.chainId}: every feature passes and ${who} ${why}. Call relay_finish now.\n</relay_finish_ready>`)) return false
      } catch (error) {
        this.warn(`could not tell the head of ${chainId} to finish: ${error instanceof Error ? error.message : String(error)}`)
        return false
      }
      this.record(store, chain.chainId, { kind: 'chain.finish-nudged', actor: 'host', detail: { why } })
      return true
    }
    if (this.fullFailureRecord(chain, store) === undefined) return tell(null)
    // Never rejects: a synchronous caller (a human action) may let the answer settle in the background.
    return this.fullFailureStandsAsync(chain, store).then((stood) => {
      // The verdict counts only while the same record still applies: a waiver, a changed command or a raised limit
      // meanwhile settles it by itself.
      if (stood !== null && this.fullFailureRecord(store.readChain(chain.chainId) ?? chain, store) === undefined) return false
      return tell(stood)
    }).catch((error) => {
      this.warn(`could not tell whether the verifyFull failure of ${chainId} still stands: ${error instanceof Error ? error.message : String(error)}`)
      return false
    })
  }

  /**
   * GitHub #57: the chain's last failed verifyFull, when nothing a human can change has changed since: the same command,
   * the same time limit, no waiver, and the workspace at the same fingerprint. A run then ends as it did.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @returns {{ command: string, fingerprint: string, timeoutSeconds: number, timedOut: boolean, at: number }|null} the failure, or null.
   */
  /**
   * EFF1 / review of #99: the commands the last final run (or a merged group's re-verify) passed, with the code they
   * passed on and the parts of them; from memory, or the chain record after a relayd restart.
   * @returns {{ fingerprint: string, runs: Map<string, object>, parts: string[] }|undefined}
   */
  finalPassesOf(chainId, store) {
    const held = this.finalPasses.get(chainId)
    if (held !== undefined) return held
    const kept = store.readChain(chainId)?.finalPasses
    if (kept == null || typeof kept.fingerprint !== 'string') return undefined
    return { fingerprint: kept.fingerprint, runs: new Map(Object.entries(kept.runs ?? {})), parts: Array.isArray(kept.parts) ? kept.parts : [], clean: kept.clean === true, rewrote: kept.rewrote != null && typeof kept.rewrote === 'object' ? kept.rewrote : {}, ...(typeof kept.ignoredPrint === 'string' ? { ignoredPrint: kept.ignoredPrint } : {}), ...(typeof kept.environment === 'string' ? { environment: kept.environment } : {}) }
  }

  /** Keep (or, with null, forget) a chain's final passes, in memory and on its record (run records cut short). */
  keepFinalPasses(chainId, store, value) {
    // Review of 1.15.0 (P9, H03): a run taken from the result cache (a pass reported at a checkpoint) is no final pass.
    if (value !== null) value = { ...value, runs: new Map([...value.runs].filter(([, run]) => run.reused !== true)) }
    if (value === null) this.finalPasses.delete(chainId)
    else this.finalPasses.set(chainId, value)
    const stored = value === null ? undefined : {
      fingerprint: value.fingerprint,
      runs: Object.fromEntries([...value.runs].map(([command, run]) => [command, { command, exitCode: run.exitCode, signal: run.signal ?? null, timedOut: run.timedOut === true, durationMs: run.durationMs, at: run.at, head: run.head ?? null, ...(typeof run.scripts === 'string' ? { scripts: run.scripts } : {}), ...(typeof run.shell === 'string' ? { shell: run.shell } : {}), outputTail: String(run.outputTail ?? '').slice(-500) }])),
      parts: value.parts ?? [],
      ...(value.clean === true ? { clean: true } : {}),
      // F01: the ignored inputs and the execution environment the passes belong to (the reuse key with the fingerprint).
      ...(typeof value.ignoredPrint === 'string' ? { ignoredPrint: value.ignoredPrint } : {}),
      ...(typeof value.environment === 'string' ? { environment: value.environment } : {}),
      // #120 3.2: the run outputs the final runs rewrote, path → [before, after].
      ...(value.rewrote != null && Object.keys(value.rewrote).length > 0 ? { rewrote: value.rewrote } : {}),
    }
    try {
      store.update(chainId, (record) => {
        if (stored === undefined) delete record.finalPasses
        else record.finalPasses = stored
      })
    } catch (error) {
      this.warn(`could not keep the final passes of ${chainId}: ${error instanceof Error ? error.message : String(error)}`)
      this.noteWriteFault(chainId, 'final-passes', error)
    }
  }

  /**
   * GitHub #112: the output of a final-run command that failed, kept in the chain's `verify-output/` (ignored by git):
   * the audit and the finish result name the file, so a head that comes after the run still reads what failed.
   * @param {import('./chain-store.js').ChainStore} store - chain store.
   * @param {string} chainId - chain identity.
   * @param {object} run - the run record.
   * @returns {string|null} the file, or null when it could not be written.
   */
  keepFailedOutput(store, chainId, run) {
    try {
      const dir = join(store.paths(chainId).dir, 'verify-output')
      mkdirSync(dir, { recursive: true })
      store.ensureGitignore(chainId)
      const at = typeof run.at === 'string' ? run.at : new Date().toISOString()
      const file = join(dir, `${at.replace(/[:.]/g, '-')}-${createHash('sha1').update(run.command).digest('hex').slice(0, 8)}.log`)
      const head = [`command: ${run.command}`, `exit: ${run.exitCode ?? 'none'}${run.timedOut === true ? ' (timed out)' : ''}`, `at: ${at}`, `head: ${run.head ?? 'unknown'}`, `durationMs: ${run.durationMs ?? 0}`,
        ...(run.reusedParts?.length > 0 ? [`left out (passed just before, on the same code): ${run.reusedParts.join(' && ')}`] : [])]
      writeFileSync(file, `${head.join('\n')}\n\n${run.outputLog ?? run.outputTail ?? ''}`)
      const kept = readdirSync(dir).filter(name => name.endsWith('.log')).sort()
      for (const old of kept.slice(0, Math.max(0, kept.length - OUTPUT_FILES_KEPT))) rmSync(join(dir, old), { force: true })
      return file
    } catch (error) {
      this.warn(`could not keep the output of a failed final run of ${chainId}: ${error instanceof Error ? error.message : String(error)}`)
      this.noteWriteFault(chainId, 'verify-output', error)
      return null
    }
  }

  /**
   * GitHub #112: passes of the last final run kept for this one although its fingerprint differs (a commit of the same
   * code since). Only with a verifyFull (run every time, it backs the rest up), and only when no workspace file changed
   * since the commit they passed on (review of 1.15.0, P8: not judged by the features' `files` any more). A command
   * also runs again when it was re-verified since (reopened and passed again).
   * @param {{ chain: object, store: import('./chain-store.js').ChainStore, document: object }} gate - the finish gate.
   * @param {{ runs: Map<string, object> } | null} earlier - the last final run's passes.
   * @param {string[]} wanted - the commands of this final run.
   * @returns {Map<string, object>} the passes carried over, each with `reusedFrom` (the commit it passed on).
   */
  async carriedPasses({ chain, store, document }, earlier, wanted, ignored = new Set(), current = {}) {
    const carried = new Map()
    const full = String(document.verifyFull ?? '').trim()
    // Review of #112: passes run on uncommitted changes since undone would be judged against the wrong code.
    if (earlier == null || earlier.clean !== true || full.length === 0) return carried
    // F01: a changed execution environment or a changed ignored input is not carried over: an earlier pass belongs to
    // the environment and the ignored files it ran on (filesChangedSince sees tracked and untracked files only).
    if (current.environment !== undefined && earlier.environment !== current.environment) return carried
    if (current.ignoredPrint !== undefined && earlier.ignoredPrint !== current.ignoredPrint) return carried
    const features = document.features ?? []
    // Review of 1.15.0 (P8, H03): only while nothing in the workspace changed since the commit they passed on, run outputs
    // a final run rewrote aside. 1.15.0 judged by the features' `files`: a change F2 made in its own files, which F1's
    // command reads, carried F1's pass over and F1 never ran again.
    // F04: the git check of each commit runs without holding the event loop (filesChangedSinceAsync), once per commit.
    const unchangedAt = new Map()
    const unchangedSince = async head => (await filesChangedSinceAsync(chain.cwd, head, store.truthDir))?.filter(file => !ignored.has(file))?.length === 0
    for (const command of wanted) {
      const run = earlier.runs.get(command)
      if (command === full || run === undefined || run.exitCode !== 0 || run.timedOut === true || typeof run.head !== 'string') continue
      const owners = features.filter(feature => resolveVerify(feature, document) === command)
      if (owners.length === 0) continue
      if (owners.some(feature => typeof feature.verification?.at === 'string' && typeof run.at === 'string' && feature.verification.at > run.at)) continue
      if (!unchangedAt.has(run.head)) unchangedAt.set(run.head, await unchangedSince(run.head))
      if (unchangedAt.get(run.head) !== true) continue
      carried.set(command, { ...run, reusedFrom: run.head })
    }
    return carried
  }

  /**
   * GitHub #112: why the workspace's disk is too full for a final run (finishMinFreeGiB), or null. A run that filled it
   * halfway failed its database tests, which read as regressions.
   * @param {string} cwd - workspace.
   * @returns {string|null}
   */
  seenFacts(cwd) {
    const facts = [`DSH runs since ${new Date(Date.now() - process.uptime() * 1000).toISOString().slice(0, 16)}Z`]
    try {
      const stats = nodeFs.statfsSync(cwd)
      facts.push(`the disk of ${cwd} has ${((Number(stats.bavail) * Number(stats.bsize)) / 1024 ** 3).toFixed(1)} GiB free`)
    } catch {
      // Only what can be read is said.
    }
    return `What the plugin sees now: ${facts.join('; ')}. An answer says what the human wants, not what was done: check it.`
  }

  lowDiskReason(cwd) {
    const least = Number(this.config.finishMinFreeGiB ?? 0)
    if (!(least > 0)) return null
    let free
    try {
      const stats = nodeFs.statfsSync(cwd)
      free = (Number(stats.bavail) * Number(stats.bsize)) / 1024 ** 3
    } catch {
      return null
    }
    return free >= least ? null : `the disk of ${cwd} has ${free.toFixed(1)} GiB free, less than the ${least} GiB a final run needs (finishMinFreeGiB): commands that fill it halfway fail and read as regressions. Free space, then call relay_finish again; if only a human can, raise an external blocker saying so. A human may lower 「收尾前最少空闲空间」 on the relay panel's settings page.`
  }

  /** @private F04: the remembered verifyFull failure while command, limit and waiver still make it stand (the content check is the caller's). */
  fullFailureRecord(chain, store) {
    const failed = this.fullFailures.get(chain.chainId)
    if (failed === undefined || failed.fingerprint === null || chain.verifyFullWaiver != null) return undefined
    if (failed.timeoutSeconds !== this.timeoutOf(chain)) return undefined
    if (String(store.readFeatures(chain.chainId)?.verifyFull ?? '').trim() !== failed.command) return undefined
    return failed
  }

  /** F04: fullFailureStands without holding the event loop (the async content map); the same verdict. */
  async fullFailureStandsAsync(chain, store) {
    const failed = this.fullFailureRecord(chain, store)
    if (failed === undefined) return null
    // F26: the same complete fingerprint and execution environment finishVerified remembered it under.
    if (failed.environment !== this.verifyEnvironmentDigest(chain, [failed.command])) return null
    return (await this.completeWorkAsync(chain, store)).fingerprint === failed.fingerprint ? failed : null
  }

  restartSupervision(chainId, store) {
    const current = store.readChain(chainId)
    // The workers' goals follow the chain, including a chain that is still stopped.
    if (current !== undefined) this.syncWorkerGoals(current, store)
    if (current === undefined || (current.status !== 'active' && current.status !== 'initializing')) return current
    // A resumed chain may still carry a half-finished handoff or a wrap-up deadline.
    this.reconcilePendingHandoff(current, store)
    // A word kept for a worker while the chain was paused goes to it now; nothing else wakes one without open features.
    for (const { to } of current.untold ?? []) if (to !== 'head' && to !== current.currentSessionId) this.scheduleEvaluate(to, 0)
    const live = typeof current.currentSessionId === 'string' ? this.ctx.get('agents')?.get(current.currentSessionId) : undefined
    if (live !== undefined) {
      this.scheduleWrapupDeadline(live)
      this.scheduleEvaluate(live.id, 0)
    } else this.reviveSessions(chainId) // H05: a head nobody opened since a restart (or one whose load failed) is loaded now
    return current
  }

  /**
   * Move a stopped chain to its workspace's `.trash` and forget it as live.
   * The pause is the precondition because the supervisor must be quiet; a
   * running turn is refused too because the delete does not abort it, and a
   * turn that keeps writing after its truth source moved would look like a
   * ghost chain. Goals are paused before the move so a goal round cannot pull
   * the session back into a chain the panel already treats as deleted.
   * @param {string} chainId - chain identity.
   * @returns {{ chainId: string, status: string, sessions: string[], title: string, deletedAt: string, trashDir: string }} deletion result.
   */
  deleteChain(chainId) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError(RELAY_CODES.invalid, 'chainId is required')
    }
    const { chain, store } = this.findChain(chainId)
    // GitHub #44: a finished chain whose directory is gone (its worktree deleted) has nothing to move to the trash;
    // what is kept of it here (seal, index entry, fingerprint) is dropped, so it leaves the list. GitHub #45: so is
    // one not finished, which held its sessions with nothing left to pause; its head's goal stops with it.
    if (!existsSync(join(store.truthDir, chain.chainId))) {
      const sessionIds = chain.sessions.map(session => session.sessionId)
      if (chain.status !== 'done') {
        const running = sessionIds.filter(sessionId => this.ctx.get('agents')?.get(sessionId)?.status === 'running')
        if (running.length > 0) throw new RelayError(RELAY_CODES.busy, `session ${running[0]} is running; wait for its turn to end before deleting the chain`)
        const head = this.headGoal(chain)
        if (head !== undefined && head.view.phase === 'active' && typeof head.goals.pause === 'function') {
          try { head.goals.pause(head.agent, { id: head.view.id, revision: head.view.revision }) } catch (error) {
            this.warn(`could not pause the goal of ${head.agent.id} for deleted: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
      this.seals.remove(chain.chainId)
      try {
        this.chainIndex.forget(chain.chainId)
        this.fingerprints.remove(chain.chainId)
      } catch (error) {
        this.warn(`chain ${chain.chainId} was deleted but its index entry or fingerprint remains: ${error instanceof Error ? error.message : String(error)}`)
      }
      for (const sessionId of sessionIds) {
        this.members.delete(sessionId)
        this.stats.delete(sessionId)
      }
      this.statusCache = null
      return { chainId: chain.chainId, status: chain.status, sessions: sessionIds, title: chain.title, deletedAt: new Date().toISOString(), trashDir: null }
    }
    // A tampered chain cannot be paused (nothing may be written), and it is already stopped.
    const tampered = this.guard.tamperOf(chain.chainId) !== null
    if (!tampered && (chain.status === 'active' || chain.status === 'initializing' || chain.status === 'reviewing')) {
      throw new RelayError(RELAY_CODES.invalid, 'pause the chain before deleting it')
    }
    // A finish, a merge or a handoff still writing to the chain would write into the trash, or fail half-way.
    if (this.finishingChains.has(chain.chainId) || this.busyChains.has(chain.chainId)) {
      throw new RelayError(RELAY_CODES.busy, `chain ${chain.chainId} is ${this.finishingChains.has(chain.chainId) ? 'finishing' : this.busyChains.labelOf(chain.chainId) ?? 'busy'}; delete it once that is over`)
    }
    const agents = this.ctx.get('agents')
    const running = chain.sessions
      .map(session => session.sessionId)
      .filter(sessionId => agents?.get(sessionId)?.status === 'running')
    if (running.length > 0) {
      throw new RelayError(RELAY_CODES.busy, `session ${running[0]} is running; wait for its turn to end before deleting the chain`)
    }
    const sessionIds = chain.sessions.map(session => session.sessionId)
    const document = store.readFeatures(chain.chainId)
    const progress = document === undefined ? { done: 0, total: 0 } : featureProgress(document)
    const deletedAt = new Date().toISOString()
    // Deletion is final for the live chain: no goal may drive it afterwards.
    // A paused chain is the normal case; a chain paused by its own head can
    // still have an active goal, which is exactly what this closes.
    this.pauseHeadGoalForBlock(chain, store, 'deleted')
    this.syncWorkerGoals(chain, store)
    this.record(store, chain.chainId, {
      kind: 'chain.deleted',
      actor: 'human',
      detail: { sessions: sessionIds.length, featuresDone: progress.done, featuresTotal: progress.total },
    })
    let trashDir
    try {
      trashDir = store.trash(chain.chainId)
    } catch (error) {
      throw error instanceof RelayError ? error : new RelayError(RELAY_CODES.io, `cannot move chain ${chain.chainId} to the trash: ${error instanceof Error ? error.message : String(error)}`)
    }
    // The seal stays for a restore; its absence from the directory is now expected.
    this.guard.setTrashed(chain.chainId, true)
    const entry = {
      chainId: chain.chainId,
      truthDir: store.truthDir,
      cwd: chain.cwd,
      title: chain.title,
      objective: typeof chain.objective === 'string' ? chain.objective.slice(0, 300) : '',
      status: chain.status,
      deletedAt,
      sessions: sessionIds,
      featuresDone: progress.done,
      featuresTotal: progress.total,
    }
    try {
      this.trashIndex.remember(entry)
    } catch (error) {
      // Putting the directory back is the only way to keep the chain visible;
      // a tombstone the panel cannot read would strand it.
      try {
        store.restore(chain.chainId)
        this.guard.setTrashed(chain.chainId, false)
      } catch (restoreError) {
        this.warn(`chain ${chain.chainId} is in the trash but could not be restored after an index failure: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`)
      }
      throw new RelayError(RELAY_CODES.io, `cannot record the deleted chain ${chain.chainId}: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      this.chainIndex.forget(chain.chainId)
    } catch (error) {
      this.warn(`chain ${chain.chainId} was deleted but its index entry remains: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      this.fingerprints.remove(chain.chainId)
    } catch (error) {
      this.warn(`chain ${chain.chainId} was deleted but its fingerprint remains: ${error instanceof Error ? error.message : String(error)}`)
    }
    for (const sessionId of sessionIds) {
      this.members.delete(sessionId)
      this.stats.delete(sessionId)
    }
    this.clearChainTimers(chain)
    for (const sessionId of sessionIds) this.featureReviewWaits.get(sessionId)?.()
    return { chainId: chain.chainId, status: chain.status, sessions: sessionIds, title: chain.title, deletedAt, trashDir }
  }

  /**
   * Deleted chains the panel can still restore.
   * A tombstone whose directory disappeared is skipped; a tombstone whose
   * chain is live again is stale and skipped too.
   * @returns {Array<object>} summaries, newest deletion first.
   */
  listDeleted() {
    let entries
    try {
      entries = this.trashIndex.entries()
    } catch (error) {
      this.warn(`cannot read the deleted-chain index: ${error instanceof Error ? error.message : String(error)}`)
      return []
    }
    const items = []
    for (const entry of entries) {
      try {
        const store = this.storeFor(entry.truthDir)
        if (!store.trashExists(entry.chainId)) continue
        if (store.readChain(entry.chainId) !== undefined) continue
        items.push({
          chainId: entry.chainId,
          cwd: entry.cwd ?? '',
          title: entry.title || entry.objective || entry.chainId,
          objective: entry.objective ?? '',
          status: entry.status ?? 'paused',
          deletedAt: entry.deletedAt ?? '',
          sessions: entry.sessions ?? [],
          featuresDone: entry.featuresDone ?? 0,
          featuresTotal: entry.featuresTotal ?? 0,
        })
      } catch (error) {
        this.warn(`cannot read deleted chain ${entry.chainId}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    items.sort((a, b) => (a.deletedAt < b.deletedAt ? 1 : -1))
    return items
  }

  /**
   * The tombstone for a session whose chain is only in the trash.
   * A missing or unreadable index means "no chain", never a failed tab.
   * @param {string} sessionId - session identity.
   * @returns {object|undefined} a compact deleted-chain summary.
   */
  deletedChainForSession(sessionId) {
    try {
      const entry = this.trashIndex.findSession(sessionId)
      if (entry === undefined) return undefined
      // A tombstone whose directory is gone (a failed purge cleanup) must not
      // masquerade as a restorable chain in the session tab.
      if (!this.storeFor(entry.truthDir).trashExists(entry.chainId)) return undefined
      return {
        chainId: entry.chainId,
        title: entry.title || entry.objective || entry.chainId,
        deletedAt: entry.deletedAt ?? '',
        status: entry.status ?? 'paused',
        featuresDone: entry.featuresDone ?? 0,
        featuresTotal: entry.featuresTotal ?? 0,
      }
    } catch (error) {
      this.warn(`cannot read the deleted-chain index for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }

  /**
   * Move a deleted chain back and re-register it. It stays stopped: restoring
   * a chain must never resume automatic work behind the reader's back.
   * @param {string} chainId - chain identity.
   * @returns {{ chainId: string, status: string, title: string, sessions: string[] }} restored facts.
   */
  restoreChain(chainId) {
    if (!isChainId(chainId)) {
      throw new RelayError(RELAY_CODES.invalid, 'chainId must look like chain-<uuid>')
    }
    const entry = this.trashIndex.find(chainId)
    if (entry === undefined) throw new RelayError(RELAY_CODES.notFound, `chain ${chainId} is not in the trash`)
    const store = this.storeFor(entry.truthDir)
    if (typeof entry.cwd === 'string' && entry.cwd.length > 0) store.cwd = entry.cwd
    if (store.readChain(chainId) !== undefined) {
      throw new RelayError(RELAY_CODES.invalid, `chain ${chainId} is already live`)
    }
    store.restore(chainId)
    this.guard.setTrashed(chainId, false)
    const chain = store.readChain(chainId)
    if (chain === undefined) throw new RelayError(RELAY_CODES.io, `chain ${chainId} was restored but cannot be read`)
    // A workspace moved while its chain was in the trash leaves an old
    // absolute truthDir in relay.json; the store that found it wins.
    const restored = this.normalizeLocation(chain, store)
    this.remember(restored, store)
    try {
      const document = store.readFeatures(chainId)
      // GitHub #82 E-F17: only a list that was frozen before it was deleted; an unfrozen one still freezes at a checkpoint.
      // The seal says so (its frozen list); a chain with no seal at all (an older plugin's) is taken as frozen, as before.
      const wasFrozen = this.guard.armed(chainId) || this.guard.seals.get(chainId) === undefined
      if (document !== undefined && wasFrozen) this.fingerprints.set(chainId, document.features)
    } catch (error) {
      this.warn(`chain ${chainId} was restored but its feature fingerprint could not be rebuilt: ${error instanceof Error ? error.message : String(error)}`)
    }
    for (const session of restored.sessions) {
      this.members.set(session.sessionId, { chainId, truthDir: store.truthDir })
      this.misses.delete(session.sessionId)
    }
    try {
      this.trashIndex.forget(chainId)
    } catch (error) {
      this.warn(`chain ${chainId} was restored but its tombstone remains: ${error instanceof Error ? error.message : String(error)}`)
    }
    this.record(store, chainId, { kind: 'chain.restored', actor: 'human', detail: { status: restored.status } })
    return {
      chainId,
      status: restored.status,
      title: restored.title,
      sessions: restored.sessions.map(session => session.sessionId),
    }
  }

  /**
   * Permanently remove one deleted chain.
   * @param {string} chainId - chain identity.
   * @returns {{ chainId: string, purged: boolean, title: string }} purge result.
   */
  purgeChain(chainId) {
    if (!isChainId(chainId)) {
      throw new RelayError(RELAY_CODES.invalid, 'chainId must look like chain-<uuid>')
    }
    const entry = this.trashIndex.find(chainId)
    if (entry === undefined) throw new RelayError(RELAY_CODES.notFound, `chain ${chainId} is not in the trash`)
    const store = this.storeFor(entry.truthDir)
    if (store.readChain(chainId) !== undefined) {
      throw new RelayError(RELAY_CODES.invalid, `chain ${chainId} is live; delete it before purging`)
    }
    // K12: the record of the chain's group worktrees goes with the purge; read it first.
    let groups = []
    try {
      const record = JSON.parse(readFileSync(join(store.trashPaths(chainId).dir, 'relay.json'), 'utf8'))
      groups = (record.launchPlan?.results ?? []).filter(result => typeof result.worktree?.path === 'string' && result.merge?.cleaned !== true)
        .map(result => ({ id: result.id, cwd: record.cwd, path: result.worktree.path, branch: result.worktree.branch }))
    } catch { /* no record: nothing to clean */ }
    store.purgeTrash(chainId)
    try {
      this.seals.remove(chainId)
    } catch (error) {
      this.warn(`chain ${chainId} was purged but its seal remains: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      this.trashIndex.forget(chainId)
    } catch (error) {
      this.warn(`chain ${chainId} was purged but its tombstone remains: ${error instanceof Error ? error.message : String(error)}`)
    }
    const result = { chainId, purged: true, title: entry.title || entry.objective || chainId }
    if (groups.length === 0) return result
    return this.purgeGroupWorktrees(chainId, groups).then(kept => (kept.length === 0 ? result : { ...result, kept }))
  }

  /**
   * K12: a purged chain's group worktrees and branches. A clean worktree is removed and a branch already merged into
   * the workspace is deleted; uncommitted changes or unmerged commits are work nobody else holds, so those stay and
   * are named in the purge result, and in the log, for the person to settle.
   * @param {string} chainId - the purged chain.
   * @param {Array<{ id: string, cwd: string, path: string, branch: string }>} groups - its group worktrees.
   * @returns {Promise<Array<{ id: string, path: string, branch: string, reason: string }>>} what was kept.
   */
  async purgeGroupWorktrees(chainId, groups) {
    const kept = []
    for (const group of groups) {
      try {
        if (existsSync(join(group.path, '.git')) && await worktreeIsDirty(group.path)) {
          kept.push({ id: group.id, path: group.path, branch: group.branch, reason: 'uncommitted changes in the worktree' })
          continue
        }
        const { leftover } = await cleanupGroupWorktree({ cwd: group.cwd, path: group.path, branch: group.branch, keepUnmerged: true })
        if (leftover !== null) void removeFolder(leftover).catch(() => {})
      } catch (error) {
        if (typeof error?.leftover === 'string') void removeFolder(error.leftover).catch(() => {})
        // `git branch -d` refuses a branch that is not merged; the worktree may be gone already.
        kept.push({ id: group.id, path: group.path, branch: group.branch, reason: error instanceof Error ? error.message : String(error) })
      }
    }
    for (const item of kept) this.warn(`purged chain ${chainId} left group ${item.id} (${item.branch} at ${item.path}): ${item.reason}`)
    return kept
  }

  /**
   * Finish a chain after checking that every feature passes.
   * @param {{ agent?: object, chainId?: string, evidence: string }} input - finish input.
   * @returns {object} finish result or a refusal.
   */
  finish({ agent, chainId, evidence, finalRun, reviewFirst = false, reviewed, afterReview = false, reviewContent = undefined }) {
    const { chain, store, document, progress, refusal } = this.finishGate({ agent, chainId, afterReview })
    if (refusal !== undefined) return refusal
    const actor = agent?.session?.id ?? 'host'
    // #120 3.1: the review comes before the final run; this call only moves the chain to it.
    if (reviewFirst) return this.requestReview(chain, store, document, progress, actor, evidence, reviewContent)
    if (this.config.pluginVerify) {
      // The gate only proves that every feature passed once; the final run proves they still do.
      if (finalRun === undefined) {
        return { ok: false, code: 'verification_required', message: 'finishing runs every verify command first; use finishVerified' }
      }
      // GitHub #124 3.1: a human changed a command while the final run went on: the run says nothing about the new one, and
      // judged as if it did, the features whose command it is were reopened, or the new command never ran.
      const remoteNow = String(document.remoteGate ?? '').trim()
      const unrun = finalRun.remoteCommand === undefined ? [] : [
        ...this.commandsOf(chain.chainId, document).commands.filter(isGateCommand).map(entry => entry.command).filter(command => !finalRun.runs.has(command)),
        ...(remoteNow.length > 0 && remoteNow !== finalRun.remoteCommand ? [remoteNow] : []),
      ]
      if (unrun.length > 0) {
        return { ok: false, code: 'commands_changed', message: `a verify command was changed while the final run went on, and the new one did not run: ${unrun.slice(0, 5).join('; ')}. Nothing was reopened. Finish again: what passed on this code is kept, and the new command runs.` }
      }
      const regressed = []
      const suspects = []
      const unjudged = []
      const patches = []
      for (const feature of document.features) {
        const command = resolveVerify(feature, document)
        const run = finalRun.runs.get(command)
        // #116 8.1: a command the final run stopped before is no verdict: the feature stays as it is.
        if (run?.stoppedEarly === true) continue
        // GitHub #83: it passed this command on this same commit in another Host process (another temporary
        // directory, another version) and fails now: once per earlier pass, it is not reopened but named.
        const before = feature.verification
        const suspect = run !== undefined && run.exitCode !== 0 && feature.passes === true && before?.exitCode === 0 && before.timedOut !== true
          && before.command === command && typeof run.head === 'string' && before.head === run.head
          && Number.isInteger(before.pid) && Number.isInteger(run.pid) && before.pid !== run.pid
          && !this.environmentSuspects.has(`${chain.chainId}\0${feature.id}\0${before.at}`)
        if (suspect) {
          this.environmentSuspects.add(`${chain.chainId}\0${feature.id}\0${before.at}`)
          suspects.push({ id: feature.id, command, exitCode: run.exitCode, timedOut: run.timedOut === true, head: run.head, before: { pid: before.pid, tempRoot: before.tempRoot ?? null, at: before.at }, now: { pid: run.pid, tempRoot: run.tempRoot ?? null }, outputTail: clipTail(run.outputTail) })
        } else if (preconditionFailed(run)) {
          // codex-relay #8: it stopped before it judged the feature: not reopened, not counted, and the finish still refused.
          unjudged.push({ id: feature.id, command, exitCode: run.exitCode, outputTail: clipTail(run.outputTail), ...(typeof run.outputFile === 'string' ? { outputFile: run.outputFile } : {}) })
        } else if (run === undefined || run.exitCode !== 0) {
          regressed.push({ id: feature.id, command, exitCode: run?.exitCode ?? null, timedOut: run?.timedOut === true, outputTail: clipTail(run?.outputTail), ...(typeof run?.outputFile === 'string' ? { outputFile: run.outputFile } : {}) })
          patches.push({ id: feature.id, passes: false, verification: run ?? null, ...releaseIfOwnerGone(chain, feature) })
        } else {
          patches.push({ id: feature.id, verification: run })
        }
      }
      if (patches.length > 0) store.patchFeatures(chain.chainId, patches)
      // #120 2.1 (ruling R1): a feature command that fails the final run counts like any failed verify run.
      this.countVerifyFailures(chain, store, regressed.filter(item => finalRun.runs.has(item.command)), 'final')
      this.clearVerifyFailures(chain, store, patches.filter(patch => patch.passes !== false).map(patch => patch.id))
      for (const item of regressed) {
        this.record(store, chain.chainId, { kind: 'feature.regressed', actor: 'system', detail: { id: item.id, command: item.command, exitCode: item.exitCode, ...(item.outputFile === undefined ? {} : { outputFile: item.outputFile }) } })
      }
      for (const item of suspects) {
        this.record(store, chain.chainId, { kind: 'feature.environment-suspected', actor: 'system', detail: { id: item.id, command: item.command, exitCode: item.exitCode, head: item.head, before: item.before, now: item.now } })
      }
      for (const item of unjudged) this.record(store, chain.chainId, { kind: 'feature.precondition', actor: 'system', detail: { id: item.id, command: item.command, after: 'final' } })
      const full = finalRun.full
      const blockers = []
      if (unjudged.length > 0) {
        blockers.push({
          kind: 'precondition',
          message: `${unjudged.length} features were not judged: their verify command stopped at a precondition (exit 75), or was not run as its approval no longer held. They were not reopened and no failure is counted, but the chain cannot finish until the commands run through. One line per cause, each restored once: ${preconditionReasons(unjudged).join('; ')}. Then call relay_finish again; do not rework the features for it.`,
          items: unjudged.slice(0, 20),
        })
      }
      if (suspects.length > 0) {
        const first = suspects[0]
        const where = (side) => `Host pid ${side.pid}${side.tempRoot === null ? '' : `, temporary directory ${side.tempRoot}`}`
        blockers.push({
          kind: 'environment',
          message: `${suspects.length} features (${suspects.map(item => item.id).slice(0, 10).join(', ')}) passed their verify command on this same commit (${String(first.head).slice(0, 9)}) in another Host process (${where(first.before)}) and fail now (${where(first.now)}); they were not reopened, as the cause may be the environment rather than the code. Read the output: a test that depends on the temporary directory, the user or a program on the PATH points to the environment. If the code changed since (uncommitted work), fix it. Finishing again runs them once more: a second failure reopens them.`,
          items: suspects.slice(0, 20),
        })
      }
      if (regressed.length > 0) {
        const cause = regressionCause(regressed, chain.cwd)
        blockers.push({
          kind: 'regressed',
          message: [`${regressed.length} features no longer pass their verify command at the current state and were reopened.`, ...cause].join(' '),
          items: regressed.slice(0, 20),
          ...(cause.length > 0 ? { cause } : {}),
        })
      }
      // K45 (GitHub #15): a human may let a failing verifyFull pass for one finish, with a reason, in the panel.
      // GitHub #82 V5: a waiver given for another verifyFull command does not cover this one.
      const waiver = chain.verifyFullWaiver != null && (chain.verifyFullWaiver.command === undefined || chain.verifyFullWaiver.command === full?.command) ? chain.verifyFullWaiver : null
      const waived = full !== null && full.exitCode !== 0 && waiver !== null
      // GitHub #129: one whose approval no longer held as its turn came did not fail: there is nothing to change or waive.
      const notRun = (name, run) => ({
        kind: 'precondition',
        message: `${name} was not run and judged nothing (${String(run.outputTail).replace('[relay] not run: ', '')}). Once that is settled call relay_finish again; nothing is to be reworked for it.`,
        items: [{ command: run.command, exitCode: null, outputTail: clipTail(run.outputTail) }],
      })
      if (full !== null && notApproved(full) && !waived) blockers.push(notRun('verifyFull', full))
      else if (full !== null && full.exitCode !== 0 && !waived) {
        blockers.push({
          kind: 'verifyFull',
          // GitHub #57: a command killed at the time limit did not fail; what gets past it differs.
          message: full.timedOut === true
            ? `verifyFull timed out: it was still running after ${this.timeoutOf(chain)} s (verifyTimeoutSeconds) and was killed, so it neither passed nor failed. Running it again on the same code times out again. Only a human gets past it, in the relay panel: raise 「验证命令超时」 on the 「设置」 page (it takes effect at once), change the verifyFull command under 「验证设置（高级）」 on the 「验收」 page, or waive it for one finish there with a reason (「豁免这一次」). To ask, offer the waiver as a blocker option that does it (options[].does.waiveVerifyFull). Clearing a blocker does none of these.`
            : `verifyFull failed (exit ${full.exitCode ?? 'none'}). Only a human gets past it, in the relay panel: change the verifyFull command under 「验证设置（高级）」 on the 「验收」 page, or waive it for one finish there with a reason (「豁免这一次」); to ask, offer the waiver as a blocker option that does it (options[].does.waiveVerifyFull). Clearing a blocker does neither.`,
          items: [{ command: full.command, exitCode: full.exitCode, ...(full.timedOut === true ? { timedOut: true, timeoutSeconds: this.timeoutOf(chain) } : {}), outputTail: clipTail(full.outputTail), ...(typeof full.outputFile === 'string' ? { outputFile: full.outputFile } : {}) }],
        })
      }
      // GitHub #106: the remote gate failed (CI red on this commit): handled as verifyFull is, waived by the same waiver.
      const remote = finalRun.remoteCommand !== undefined && remoteNow.length === 0 ? null : finalRun.remote ?? null
      const remoteWaived = remote !== null && remote.exitCode !== 0 && chain.verifyFullWaiver != null && chain.verifyFullWaiver.remote === remote.command
      if (remote !== null && notApproved(remote) && !remoteWaived) blockers.push(notRun('remoteGate', remote))
      else if (remote !== null && remote.exitCode !== 0 && !remoteWaived) {
        blockers.push({
          kind: 'remoteGate',
          message: `remoteGate ${remote.timedOut === true ? `timed out after ${this.timeoutOf(chain)} s` : `failed (exit ${remote.exitCode ?? 'none'})`} after every local command passed: what the project's own gate (CI, say) checks does not hold for this code. Read its output and fix the code, then finish again. Only a human gets past it otherwise, in the relay panel: change or clear the remoteGate command with setVerify, or waive it for one finish using waiveVerifyFull with a reason (「验收」 page, 「豁免这一次」); to ask, offer the waiver as a blocker option that does it (options[].does.waiveVerifyFull).`,
          items: [{ command: remote.command, exitCode: remote.exitCode, ...(remote.timedOut === true ? { timedOut: true } : {}), outputTail: clipTail(remote.outputTail), ...(typeof remote.outputFile === 'string' ? { outputFile: remote.outputFile } : {}) }],
        })
      }
      // #116 8.1: what the final run did not reach is not verified: a finish that stopped early never completes the chain.
      if (blockers.length === 0 && finalRun.stoppedEarly != null) {
        blockers.push({ kind: 'stoppedEarly', message: `The final run stopped early (${finalRun.stoppedEarly.notRun} commands not run); finish again to run them.`, items: finalRun.stoppedEarly.failedAgain.map(command => ({ command })) })
      }
      if (blockers.length > 0) {
        return {
          ok: false,
          code: 'verify_failed',
          message: blockers.map(blocker => blocker.message).join(' '),
          blockers,
          features: regressed.slice(0, 20),
        }
      }
    }
    // K45: a waiver is good for one finish that gets this far, whether it was needed or not.
    if (chain.verifyFullWaiver != null) store.update(chain.chainId, (record) => { delete record.verifyFullWaiver })
    if (this.config.pluginVerify && finalRun?.remote != null && finalRun.remote.exitCode !== 0 && chain.verifyFullWaiver != null) {
      this.record(store, chain.chainId, { kind: 'verify.remote-waived', actor: 'human', detail: { command: finalRun.remote.command, exitCode: finalRun.remote.exitCode, reason: chain.verifyFullWaiver.reason } })
      store.appendProgress(chain.chainId, `- [${new Date().toISOString()}] remoteGate failed (exit ${finalRun.remote.exitCode ?? 'none'}) and was waived for this finish: ${chain.verifyFullWaiver.reason}\n`)
    }
    if (this.config.pluginVerify && finalRun?.full != null && finalRun.full.exitCode !== 0 && chain.verifyFullWaiver != null) {
      const waiver = chain.verifyFullWaiver
      this.record(store, chain.chainId, { kind: 'verify.full-waived', actor: 'human', detail: { command: finalRun.full.command, exitCode: finalRun.full.exitCode, reason: waiver.reason, by: waiver.by, at: waiver.at } })
      store.appendProgress(chain.chainId, `- [${new Date().toISOString()}] verifyFull failed (exit ${finalRun.full.exitCode ?? 'none'}) and was waived for this finish: ${waiver.reason}\n`)
    }
    // #120 3.1: the review passed before this final run (or on this same code before): its outcome decides.
    if (reviewed !== undefined) {
      if (!afterReview) this.noteFinishRequested(chain, store, progress, actor, evidence)
      const status = this.settleReviewed(chain, store, reviewed, actor, evidence)
      return { ok: true, chainId: chain.chainId, status, featuresTotal: progress.total, ...restsOf(document) }
    }
    if (!this.reviewWanted(chain)) return this.settleUnreviewed(chain, store, document, progress, actor, evidence)
    return this.requestReview(chain, store, document, progress, actor, evidence, reviewContent)
  }

  /**
   * #120 3.1: once the review passed, found only uncovered requirements, or could not open (and the final run passed,
   * when the plugin runs the commands): to a human, or done.
   * @returns {'awaiting_acceptance'|'done'} the status the chain moved to.
   */
  settleReviewed(chain, store, reviewed, actor, evidence) {
    if (reviewed === 'uncovered' || this.config.requireHumanFinish) {
      store.update(chain.chainId, (record) => {
        record.status = 'awaiting_acceptance'
        record.pausedBy = null
        record.lastError = null
      })
      this.pauseHeadGoalForBlock(chain, store, 'acceptance')
      this.syncWorkerGoals(chain, store)
      this.record(store, chain.chainId, { kind: 'chain.awaiting-acceptance', actor, detail: { review: reviewed } })
      this.statusCache = null
      return 'awaiting_acceptance'
    }
    this.completeChain(store.readChain(chain.chainId) ?? chain, store, actor, evidence ?? chain.review?.evidence)
    return 'done'
  }

  /** #120 3.1: whether a finish of this chain goes through an independent review (on, and its rounds not spent). */
  reviewWanted(chain) {
    return this.config.independentReview && (chain.review?.failedRounds ?? 0) < this.config.maxReviewRounds
  }

  /** #120 3.1: hand the delivery to the independent review; nothing runs before it. */
  requestReview(chain, store, document, progress, actor, evidence, knownContent = undefined) {
    // F04: without the content already read (workContentAsync by finishOrReview), it is read with fs/promises and
    // gitAsync first and the result is a Promise; requestReview never reads the workspace synchronously.
    if (knownContent === undefined) return this.workContentAsync(chain, store).then(content => this.openReviewRound(chain, store, document, progress, actor, evidence, content))
    return this.openReviewRound(chain, store, document, progress, actor, evidence, knownContent)
  }

  /**
   * @private #120 3.1: move the chain to a new review round. Its code fingerprints (codeAt/sourceAt) are written from
   * `content`; with `content` undefined the round opens at once without them and openReviewOnResume fills them
   * asynchronously before starting the reviewer (the resume of a cancelled review, F04).
   */
  openReviewRound(chain, store, document, progress, actor, evidence, content) {
    this.noteFinishRequested(chain, store, progress, actor, evidence)
    const previous = chain.review ?? null
    const round = (previous?.round ?? 0) + 1
    const failedRounds = previous?.failedRounds ?? 0
    // #120 3.1: the code the review judges; a finish again on it, once the review passed, is not reviewed again (reviewedOn).
    const codeAt = content === undefined ? undefined : fingerprintOf(content?.map ?? null)
    // Review of #120: the code alone, for the final run after the review (notes written meanwhile do not count).
    const sourceAt = content === undefined ? undefined : this.sourcePrint(content)
    store.update(chain.chainId, (record) => {
      record.status = 'reviewing'
      record.pausedBy = null
      record.lastError = null
      record.review = { round, failedRounds, requestedAt: new Date().toISOString(), requestedBy: actor, sessionId: null, outcome: null, evidence, ...(content === undefined ? {} : { codeAt, sourceAt }), features: document.features.map(feature => feature.id) }
    })
    this.pauseHeadGoalForBlock(chain, store, 'review')
    this.syncWorkerGoals(chain, store)
    this.record(store, chain.chainId, { kind: 'review.requested', actor, detail: { round } })
    return { ok: true, chainId: chain.chainId, status: 'reviewing', round, featuresTotal: progress.total, ...restsOf(document) }
  }

  /**
   * @private F04: fill the code fingerprints of a review round opened on resume (openReviewRound without content) from
   * the async work content, then start its reviewer. Does nothing once the round was replaced or the chain moved on.
   */
  async openReviewOnResume(chainId, round) {
    let content = null
    try {
      const { chain, store } = this.findChain(chainId)
      content = await this.workContentAsync(chain, store)
    } catch (error) {
      this.warn(`could not read the workspace content of ${chainId} for its reopened review: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      const { store } = this.findChain(chainId)
      const codeAt = fingerprintOf(content?.map ?? null)
      const sourceAt = this.sourcePrint(content)
      store.update(chainId, (record) => {
        if (record.status !== 'reviewing' || record.review?.round !== round || record.review.outcome != null) return
        record.review.codeAt = codeAt
        record.review.sourceAt = sourceAt
      })
      const current = store.readChain(chainId)
      if (current?.status !== 'reviewing' || current.review?.round !== round || current.review.outcome != null) return
      await this.startReview(chainId)
    } catch (error) {
      this.warn(`the review of chain ${chainId} did not start after the resume: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** #120 3.1: the outcome of a final review that passed on the code as it is now (a finish again skips the review), or null. */
  async reviewedOn(chain, store) {
    const review = chain.review
    if (review?.outcome !== 'passed' && review?.outcome !== 'uncovered') return null
    // Review of #120: a feature added since was never before that review, even with the code the same.
    if (Array.isArray(review.features) && (store.readFeatures(chain.chainId)?.features ?? []).some(feature => !review.features.includes(feature.id))) return null
    const now = await this.workFingerprintAsync(chain, store)
    return now !== null && review.codeAt === now ? review.outcome : null
  }

  /** Review of #120: the fingerprint of the delivered code alone in a workContent, or null. */
  sourcePrint(content) {
    return content === null ? null : fingerprintOf(new Map([...content.map].filter(([path]) => isDeliveredCode(path))))
  }

  /**
   * #120 3.2: the workspace content (contentMap), with the run outputs earlier final runs rewrote counted as they were.
   * @param {Map<string, string>|null} raw - the content map, read by the caller (F04: contentMapAsync; nothing is read here).
   * @returns {{ raw: Map<string, string>, map: Map<string, string>, rewrote: object }|null} the content now and as counted.
   */
  workContent(chain, store, raw) {
    if (raw === null) return null
    const rewrote = this.finalPassesOf(chain.chainId, store)?.rewrote ?? {}
    return { raw, map: undoRewrites(raw, rewrote), rewrote }
  }

  /** F04: workContent without holding the event loop (contentMapAsync, unless the caller already holds the raw map). */
  async workContentAsync(chain, store, raw = undefined) {
    return this.workContent(chain, store, raw === undefined ? await contentMapAsync(chain.cwd, store.truthDir) : raw)
  }

  /** #120 3.2 / F04: the fingerprint of workContent (what a final run's passes, a review and a timed-out verifyFull hold to), read with the async content map; there is no synchronous variant. */
  async workFingerprintAsync(chain, store) {
    return fingerprintOf((await this.workContentAsync(chain, store))?.map ?? null)
  }

  /** The complete content of a chain's workspace (a seam for tests). */
  completeMapOf(chain, store) {
    return completeContentMapAsync(chain.cwd, store.truthDir)
  }

  /**
   * DSH #6 S2 / S4: what final passes and a remembered verifyFull failure hold to, in the two parts that are judged
   * apart. `base` is the tracked and untracked files (what final runs rewrote counted as it was): a command that changes
   * one voids what passed. `fingerprint` adds the ignored files. A command writes those itself (`dist/`, a build info
   * file), so passes are kept under what the last command left there, and someone changing one afterwards voids them.
   * @returns {Promise<{ content: object|null, base: string|null, fingerprint: string|null, ignoredPrint: string|null, settings: string|null, raw: string|null }>} `settings`: of the ignored files that hold local settings (settingsPrint); `raw`: `fingerprint` without the rewrites undone.
   */
  async completeWorkAsync(chain, store) {
    const complete = await this.completeMapOf(chain, store)
    const content = await this.workContentAsync(chain, store, complete === null ? undefined : withoutIgnored(complete))
    const base = fingerprintOf(content?.map ?? null)
    if (complete === null || content === null) return { content, base, fingerprint: null, ignoredPrint: null, settings: null, raw: null }
    const ignored = [...complete].filter(([, value]) => isIgnoredMark(value))
    return { content, base, fingerprint: fingerprintOf(new Map([...content.map, ...ignored])), ignoredPrint: ignoredFingerprintOf(complete), settings: settingsPrint(complete), raw: fingerprintOf(complete) }
  }

  noteFinishRequested(chain, store, progress, actor, evidence) {
    store.appendProgress(chain.chainId, `- [${new Date().toISOString()}] finish requested: ${evidence}\n`)
    this.record(store, chain.chainId, {
      kind: 'chain.finish-requested',
      actor,
      detail: { evidence, featuresTotal: progress.total, verified: this.config.pluginVerify },
    })
  }

  /** A finish with no review (off, or its rounds spent): to a human, or done. */
  settleUnreviewed(chain, store, document, progress, actor, evidence) {
    this.noteFinishRequested(chain, store, progress, actor, evidence)
    const previous = chain.review ?? null
    const round = (previous?.round ?? 0) + 1
    const failedRounds = previous?.failedRounds ?? 0
    // Too many failed reviews: a human decides from the last findings instead of another round.
    // Only reviews that were submitted and failed count; a cancelled or unstarted one does not.
    const limitReached = this.config.independentReview && failedRounds >= this.config.maxReviewRounds
    // A spent review budget always goes to a human, whatever requireHumanFinish says.
    if (this.config.requireHumanFinish || limitReached) {
      store.update(chain.chainId, (record) => {
        record.status = 'awaiting_acceptance'
        record.pausedBy = null
        record.lastError = null
        record.review = limitReached
          // The last review round failed on an older delivery: the finish a human is asked to accept carries its own evidence.
          ? { ...previous, limitReached: true, evidence }
          : { round: previous?.round ?? 0, failedRounds, skipped: 'disabled', outcome: null, evidence }
      })
      this.pauseHeadGoalForBlock(chain, store, 'acceptance')
      this.syncWorkerGoals(chain, store)
      this.record(store, chain.chainId, { kind: 'chain.awaiting-acceptance', actor, detail: limitReached ? { limitReached: true, failedRounds } : { review: 'disabled' } })
      return { ok: true, chainId: chain.chainId, status: 'awaiting_acceptance', featuresTotal: progress.total, ...(limitReached ? { reviewLimitReached: true } : {}), ...restsOf(document) }
    }
    this.completeChain(chain, store, actor, evidence)
    return { ok: true, chainId: chain.chainId, status: 'done', featuresTotal: progress.total, ...restsOf(document) }
  }

  /**
   * Every check a finish must pass before anything runs or changes.
   * @param {{ agent?: object, chainId?: string }} input - who finishes which chain.
   * @returns {{ chain: object, store: ChainStore, document: object, progress: object, refusal?: object }} the chain, or a refusal.
   */
  finishGate({ agent, chainId, afterReview = false }) {
    const { chain, store } = this.resolveChain(agent, chainId)
    this.assertChainHeadWriter(chain, agent)
    this.assertUntampered(chain)
    // A handoff or a cluster launch is mid-flight: it rewrites the chain record when it settles,
    // which would overwrite the review this finish starts. Refuse instead of racing it. A finish
    // this engine is already running (its own second gate) is not a race.
    if (this.busyChains.has(chain.chainId) && !this.finishingChains.has(chain.chainId)) {
      throw new RelayError(RELAY_CODES.busy, `chain ${chain.chainId} is opening a session; retry when it settles`)
    }
    // Planning ends only by launch or delete; finishing would skip the human's launch confirmation.
    if (chain.status === 'planning') {
      throw new RelayError(RELAY_CODES.invalid, `chain ${chain.chainId} is planning; launch it or delete it`)
    }
    // #120 3.1: the final run after the review runs on a chain still `reviewing`, once its review passed (or was skipped).
    const reviewDone = chain.status === 'reviewing' && reviewedOutcome(chain) !== null
    if (afterReview ? !reviewDone : ['reviewing', 'awaiting_acceptance', 'done'].includes(chain.status)) {
      throw new RelayError(RELAY_CODES.invalid, `chain ${chain.chainId} is ${chain.status}; it is already past finishing`)
    }
    // GitHub #82 E-F13: a chain a human paused, or that waits on them, finishes once they let it go on.
    if (chain.status === 'paused' && !['session', 'blocked'].includes(chain.pausedBy ?? '')) {
      throw new RelayError(RELAY_CODES.invalid, `chain ${chain.chainId} is paused (${chain.pausedBy ?? 'by a human'}); it finishes after the human resumes it`)
    }
    const document = store.readFeatures(chain.chainId)
    if (document === undefined) throw new RelayError(RELAY_CODES.notFound, `chain ${chain.chainId} has no features.json`)
    // GitHub #82 V1: a list never frozen skipped the freeze's checks (acceptance, the reset of passes written by hand,
    // the project defaults, the mapping review): a relay_checkpoint freezes it first.
    if (this.fingerprints.get(chain.chainId) === undefined && !this.guard.armed(chain.chainId)) {
      throw new RelayError(RELAY_CODES.incomplete, `the feature list of ${chain.chainId} was never frozen; call relay_checkpoint (it freezes the list, or says what holds it), then finish`)
    }
    this.verifyFrozen(chain, store)
    const progress = featureProgress(document)
    if (progress.total === 0) {
      throw new RelayError(RELAY_CODES.incomplete, 'the chain has no features; list them before finishing')
    }
    // Every blocker is reported together: fixing one and retrying would
    // otherwise discover the next one only after another round.
    const blockers = []
    if (progress.pending.length > 0) {
      blockers.push({
        kind: 'pending',
        message: `${progress.pending.length} of ${progress.total} features do not pass yet.`,
        items: progress.pending.slice(0, 20).map(feature => ({ id: feature.id, title: feature.title })),
      })
    }
    if (this.config.pluginVerify) {
      // The plugin re-runs every command, so each feature needs one, and a human must have approved it.
      const { commands, missing } = this.commandsOf(chain.chainId, document)
      if (missing.length > 0) {
        blockers.push({
          kind: 'verify',
          message: `${missing.length} features have no verify command; set one with relay_checkpoint.`,
          items: missing.slice(0, 20).map(id => ({ id })),
        })
      }
      const unapproved = commands.filter(entry => !entry.approved && (isGateCommand(entry) || entry.remote === true))
      this.askScriptApproval(chain.chainId, unapproved)
      if (unapproved.length > 0) {
        blockers.push({
          kind: 'approval',
          message: `${unapproved.length} verify commands wait for a human's approval in the panel.`,
          items: unapproved.slice(0, 20).map(entry => ({ command: entry.command, features: entry.features })),
        })
      }
    } else {
      // A passing feature with no usable output is a claim, not evidence. The
      // same rule the tool layer applies is re-checked here for the whole list.
      const unsupported = []
      for (const feature of document.features) {
        const issue = evidenceIssue(feature.evidence, { requireStrong: this.config.requireStrongEvidence })
        if (issue !== undefined) unsupported.push({ id: feature.id, issue })
      }
      if (unsupported.length > 0) {
        blockers.push({
          kind: 'evidence',
          message: `${unsupported.length} features pass without usable evidence; record the command output first.`,
          items: unsupported.slice(0, 20),
        })
      }
    }
    // codex-relay: a worktree group's code reaches the workspace only when its branch is merged;
    // a verify that passes in the workspace without it proves nothing about that group.
    const unmerged = (Array.isArray(chain.launchPlan?.results) ? chain.launchPlan.results : [])
      .filter(item => item.launched === true && item.worktree !== undefined && item.merge?.status !== 'merged')
    if (unmerged.length > 0) {
      blockers.push({
        kind: 'merge',
        message: `${unmerged.length} worktree groups are not merged into the workspace yet; a finish merges each one whose features all pass (autoMergeOnFinish), or merge them in the panel (a branch merged with git counts by itself once it is part of HEAD and its worktree is clean on that branch).`,
        items: unmerged.slice(0, 20).map(item => ({ group: item.id, branch: item.worktree.branch, merge: item.merge?.status ?? null })),
      })
    }
    // Partial coverage counts only when the panel wrote `human` and stamped
    // `acceptedAt`. Free text typed into features.json, or a hand-written
    // `human` without the stamp, does not release the gate.
    const partial = this.config.requireHumanAcceptedCoverage
      ? document.features.filter(feature => feature.coverage !== 'full' && !coverageAccepted(feature))
      : []
    // SB5: every baseline item has somewhere to go, and a human confirmed what changed or is left out.
    const sourcesBlocker = this.sourcesFinishBlocker(chain, document)
    if (sourcesBlocker !== undefined) blockers.push(sourcesBlocker)
    if (partial.length > 0) {
      blockers.push({
        kind: 'coverage',
        message: `${partial.length} features only reach partial coverage and are not accepted yet (a human accepts them in the panel; a feature review that finds a partial one a match accepts it; a hand-edited acceptedBy does not count).`,
        items: partial.slice(0, 20).map(feature => ({
          id: feature.id,
          coverage: feature.coverage,
          acceptedBy: typeof feature.acceptedBy === 'string' ? feature.acceptedBy.slice(0, 60) : null,
        })),
      })
    }
    // GitHub #54: a feature review a human has not settled yet (keep the accepted partial coverage, or reopen).
    const disputed = Object.keys(chain.reviewDisputes ?? {})
    if (disputed.length > 0) {
      blockers.push({ kind: 'review-disputes', message: `a feature review found ${disputed.join(', ')} wrong after a human accepted its partial coverage; the human keeps or reopens it in the panel, and you are told`, items: disputed.slice(0, 20).map(id => ({ id })) })
    }
    // #127: the check after a merge goes on beside the chain; a feature it reopens would not pass here.
    const checking = this.mergeCheckBlocker(chain)
    if (checking !== undefined) blockers.push(checking)
    if (blockers.length > 0) {
      return {
        chain,
        store,
        document,
        progress,
        refusal: {
          ok: false,
          code: RELAY_CODES.incomplete,
          message: blockers.map(blocker => blocker.message).join(' '),
          blockers,
          features: blockers.flatMap(blocker => blocker.items).slice(0, 20),
        },
      }
    }
    return { chain, store, document, progress }
  }

  /**
   * Finish a chain the way the tools and the panel do: gate, re-run every verify
   * command, then hand the delivery to an independent review (or a human).
   * @param {{ agent?: object, chainId?: string, evidence: string }} input - finish input.
   * @returns {Promise<object>} finish result or a refusal.
   */
  async finishVerified(input) {
    const result = await this.finishOrReview(input)
    if (result.ok !== true || result.status !== 'reviewing') return result
    // #120 3.1: the review opens once the chain is no longer held for finishing: its conclusion starts the final run
    // (continueFinish), and a review waiting for a session place must not hold the chain meanwhile.
    const review = await this.startReview(result.chainId)
    return { ...result, review, status: this.findChain(result.chainId).chain.status }
  }

  /**
   * claude-longtask-relay #128 2: the files of the delivery that are not committed: under the `files` of a feature, or, when a feature
   * names none, any code file; a document (.md, .txt) only when `files` name it; not one that was loose before the chain began and has not changed since.
   * @returns {Promise<string[]>} the files, relative to the workspace; none outside git.
   */
  async uncommittedDelivery(chain, store, document) {
    const named = document.features.flatMap(feature => (Array.isArray(feature.files) ? feature.files : []))
    const unnamed = document.features.some(feature => feature.noCode !== true && !(Array.isArray(feature.files) && feature.files.length > 0))
    const before = chain.looseAtStart
    const delivered = ((await uncommittedFilesAsync(chain.cwd, store.truthDir)) ?? [])
      .filter(file => (isDeliveredCode(file) ? touchesPrefixes(file, named) || (unnamed && before != null) : isDeliveredDocument(file, named)))
    // F04: the files that were already loose are hashed with fs/promises, without holding the event loop.
    const marks = await Promise.all(delivered.map(file => contentMarkAsync(join(chain.cwd, file))))
    return delivered.filter((file, at) => before?.[file] === undefined || before[file] !== marks[at])
  }

  /**
   * claude-longtask-relay #128 2: a chain finished with a deliverable that was never committed (its review said so, and nothing held it).
   * A session's finish names such files and stops, once: they are committed, or it says why not, and the human reads that
   * at the acceptance.
   * @returns {Promise<object|undefined>} the refusal, or undefined to go on.
   */
  async holdUncommitted({ chain, store, document }, reason, actor) {
    const files = await this.uncommittedDelivery(chain, store, document)
    const why = typeof reason === 'string' ? reason.trim().slice(0, 500) : ''
    if (files.length > 0 && why === '') {
      return {
        ok: false,
        code: 'uncommitted_delivery',
        message: `${files.length} files of this delivery are not committed (${files.slice(0, 10).join(', ')}${files.length > 10 ? ', ...' : ''}): the branch does not hold what was verified. Commit them (git add those files, git commit; nothing that is not this chain's), then call relay_finish again. When the sandbox refuses the commit, ask for the approval. If they are to stay as they are (it is not granted, the user commits themselves or said not to commit, or they are not this chain's), call relay_finish with uncommitted: "<why>"; the human reads it at the acceptance.`,
        files: files.slice(0, 50),
      }
    }
    const before = chain.uncommittedDelivery
    if (files.length === 0 && before === undefined) return undefined
    store.update(chain.chainId, (record) => {
      if (files.length === 0) delete record.uncommittedDelivery
      else record.uncommittedDelivery = { files: files.slice(0, 50), count: files.length, reason: why, at: new Date().toISOString() }
    })
    // The final run after the review asks again: the same files for the same reason are on record.
    if (files.length > 0 && !(before?.reason === why && before.count === files.length && before.files.join() === files.slice(0, 50).join())) {
      this.record(store, chain.chainId, { kind: 'chain.uncommitted-delivery', actor, detail: { files: files.slice(0, 50), count: files.length, reason: why } })
      store.appendProgress(chain.chainId, `- [${new Date().toISOString()}] finishing with ${files.length} files of the delivery not committed (${files.slice(0, 10).join(', ')}): ${why}\n`)
    }
    return undefined
  }

  /**
   * #120 3.1: the gate, then the independent review first (unless it passed on this same code, or is off or spent), or
   * the final run once the review passed (afterReview).
   * @private
   */
  async finishOrReview({ agent, chainId, evidence, uncommitted, bySession = false, afterReview = false }) {
    let gate = this.finishGate({ agent, chainId, afterReview })
    // K26 (GitHub #5): a group branch already merged with git is recorded as merged instead of refusing the finish.
    if (gate.refusal?.blockers?.some(blocker => blocker.kind === 'merge') && await this.adoptMergedBranches(gate.chain, gate.store, { recheck: false }) > 0) {
      gate = this.finishGate({ agent, chainId, afterReview })
    }
    // Every feature passes and only worktree groups are left to merge: the finish merges them itself, as the
    // panel's merge button does (a conflict still aborts and goes to the head as a decision blocker).
    if (this.config.autoMergeOnFinish !== false && gate.refusal?.blockers?.length > 0 && gate.refusal.blockers.every(blocker => blocker.kind === 'merge')) {
      const failures = await this.mergePassedGroups(gate.chain, gate.store)
      gate = this.finishGate({ agent, chainId, afterReview })
      if (gate.refusal !== undefined && failures.length > 0) gate = { ...gate, refusal: { ...gate.refusal, message: `${gate.refusal.message} ${failures.join(' ')}`, mergeFailures: failures } }
    }
    // DSH #6 S3: the reason files stay uncommitted settles the check after a merge that waits for them, too.
    if (gate.refusal !== undefined && bySession && typeof uncommitted === 'string' && uncommitted.trim() !== '' && await this.keepUncommitted(gate.chain, gate.store, uncommitted, agent.session.id)) {
      gate = this.finishGate({ agent, chainId, afterReview })
    }
    if (gate.refusal !== undefined) {
      if (gate.chain.mergeCheck != null) this.startMergeCheck(gate.chain.chainId)
      return gate.refusal
    }
    // Two finishers (a human in the panel and the head's own relay_finish) must not both run the
    // commands and race for the state.
    if (this.finishingChains.has(gate.chain.chainId)) {
      throw new RelayError(RELAY_CODES.busy, `chain ${gate.chain.chainId} is already finishing`)
    }
    // claude-longtask-relay #128 2. What the human reads at the acceptance is what is loose now: also for a finish from the panel, or
    // the final run after the review. Asked with the chain held: its git does not hold the host.
    const committed = async () => {
      if (!bySession && gate.chain.uncommittedDelivery === undefined) return undefined
      const held = await this.holdUncommitted(gate, bySession ? uncommitted : gate.chain.uncommittedDelivery.reason, bySession ? agent.session.id : 'system')
      if (bySession && held !== undefined) return held
      // A feature may have been reopened, or the chain paused, meanwhile.
      gate = this.finishGate({ agent, chainId, afterReview })
      return gate.refusal
    }
    // Hold the chain from here on: a handoff that starts while the commands run would rewrite
    // the record this finish is about to move into review.
    this.finishingChains.add(gate.chain.chainId)
    try {
      // GitHub #57: a verifyFull that timed out on this same code, command and time limit times out again: 15 minutes
      // and more spent for the same answer, three times on one chain. Refused at once, with what gets past it.
      const stood = this.config.pluginVerify ? await this.fullFailureStandsAsync(gate.chain, gate.store) : null
      if (stood !== null && stood.timedOut) {
        const minutes = Math.max(1, Math.round((Date.now() - stood.at) / 60_000))
        const message = `verifyFull timed out ${minutes} min ago on this same code, with the same command and time limit (${stood.timeoutSeconds} s), and was not run again: it would time out again. Only a human gets past it, in the relay panel: raise 「验证命令超时」 on the 「设置」 page (it takes effect at once), change the verifyFull command under 「验证设置（高级）」 on the 「验收」 page, or waive it for one finish there with a reason (「豁免这一次」). To ask, offer the waiver as a blocker option that does it (options[].does.waiveVerifyFull).`
        this.record(gate.store, gate.chain.chainId, { kind: 'verify.final-skipped', actor: agent?.session?.id ?? 'host', detail: { command: stood.command, timeoutSeconds: stood.timeoutSeconds } })
        return { ok: false, code: 'verify_failed', message, blockers: [{ kind: 'verifyFull', message, items: [{ command: stood.command, exitCode: null, timedOut: true, timeoutSeconds: stood.timeoutSeconds }] }], features: [] }
      }
      // GitHub #112: a final run on a nearly full disk fails halfway, and the failures read as regressions.
      const lowDisk = this.config.pluginVerify ? this.lowDiskReason(gate.chain.cwd) : null
      if (lowDisk !== null) {
        this.record(gate.store, gate.chain.chainId, { kind: 'verify.final-skipped', actor: agent?.session?.id ?? 'host', detail: { reason: 'low-disk', minFreeGiB: this.config.finishMinFreeGiB } })
        return { ok: false, code: 'low_disk', message: lowDisk, blockers: [{ kind: 'disk', message: lowDisk }], features: [] }
      }
      // #120 3.1: a review takes minutes, the final run up to hours: the review comes first, so what it sends back does
      // not cost a final run. A review that passed on this same code is not asked again.
      // Review of #120: code that changed after the review was asked for is code no review saw.
      if (afterReview && typeof gate.chain.review?.sourceAt === 'string' && reviewedOutcome(gate.chain) !== 'skipped') {
        const now = this.sourcePrint(await this.workContentAsync(gate.chain, gate.store))
        if (now !== null && now !== gate.chain.review.sourceAt) {
          return { ok: false, code: 'code_changed', message: 'the code changed after the independent review was asked for, so nobody reviewed it as it is now; the final run did not start. Commit or undo the change, then finish again: it is reviewed anew. Leave the workspace alone while a finish goes on.', features: [] }
        }
      }
      const reviewed = afterReview ? reviewedOutcome(gate.chain) : this.reviewWanted(gate.chain) ? await this.reviewedOn(gate.chain, gate.store) : undefined
      if (reviewed === null) {
        const refusal = await committed()
        if (refusal !== undefined) return refusal
        // F04: the code the review opens on is read without holding the event loop (workContentAsync).
        const reviewContent = await this.workContentAsync(gate.chain, gate.store)
        return await this.finish({ agent, chainId: gate.chain.chainId, evidence, reviewFirst: true, reviewContent })
      }
      const { commands } = this.commandsOf(gate.chain.chainId, gate.document)
      const wanted = this.config.pluginVerify ? commands.filter(isGateCommand).map(entry => entry.command) : []
      // P23: relay_status shows the run from its start, not only once the git below (seconds on a large repository) ends.
      if (wanted.length > 0) this.finishProgress.set(gate.chain.chainId, { done: 0, total: wanted.length, command: wanted.find(command => gate.chain.finalFailed?.includes?.(command)) ?? wanted[0] })
      const loose = await committed()
      if (loose !== undefined) return loose
      // The final run takes minutes; an armed goal would keep waking the head every few
      // seconds just to poll relay_status ("finish still running"). Hold it until the chain
      // is done/reviewing; the finally below releases it when the finish leaves the chain active.
      this.pauseHeadGoalForBlock(gate.chain, gate.store, 'finish')
      let finalRun
      if (this.config.pluginVerify) {
        // EFF1: a finish refused (verifyFull failed, say) and asked again on the same code re-ran every command that had
        // just passed (28 commands, 14.5 minutes, on a real chain). A pass at an equal workspace fingerprint is kept.
        // Review of #99: by content (a commit of the same code, or of the truth files alone, keeps it), and kept on the
        // chain record, so a relayd restart in the middle of a final run does not start it again from nothing.
        // #120 3.2: run outputs earlier final runs rewrote (screenshots, reports) count as they were before.
        // Review of 1.15.0 (H16): the git of a final run's start and end runs without holding the host.
        const atStart = await this.completeWorkAsync(gate.chain, gate.store)
        const { content, base } = atStart
        // F01: the ignored files count too. S4: `settled` moves both on to what the commands left of those.
        let { fingerprint, ignoredPrint } = atStart
        // DSH #6 M2: of the environment alone; the shell of a command is compared with its own run. With the command list
        // in it, one command changed voided the passes of all the others.
        const environment = this.verifyEnvironmentDigest(gate.chain)
        const outputsKept = new Set(workspacePaths(gate.chain.cwd, Object.entries(content?.rewrote ?? {}).filter(([path, pair]) => pair.includes(content.raw.get(path) ?? null)).map(([path]) => path)))
        // Review of #112: whether these passes run on committed code alone (carriedPasses reuses only those).
        const clean = (await filesChangedSinceAsync(gate.chain.cwd, await gitHeadAsync(gate.chain.cwd), gate.store.truthDir))?.filter(file => !outputsKept.has(file)).length === 0
        const earlier = this.finalPassesOf(gate.chain.chainId, gate.store)
        const same = fingerprint !== null && earlier?.fingerprint === fingerprint && earlier?.environment === environment
        // GitHub #112: across rounds too, for a command whose features' files did not change (carriedPasses).
        // GitHub #124 3.4: passes on uncommitted work, committed as it was since: they count for that commit from now on. Kept
        // under the one the work began from, they were carried to the code without it once the work was undone.
        const headNow = same && clean && earlier.clean !== true ? await gitHeadAsync(gate.chain.cwd) : null
        const carried = !same ? await this.carriedPasses(gate, earlier, wanted, outputsKept, { environment, ignoredPrint })
          : headNow === null ? earlier.runs : new Map([...earlier.runs].map(([command, run]) => [command, { ...run, head: headNow }]))
        // Review of 1.15.0 (H03): an earlier pass is not kept for a command the workspace does not decide (remoteGate, a noCode
        // feature's probe of production), nor for one whose scripts changed since (one in .relay/, approved again).
        const external = this.externalCommands(gate.document)
        const kept = new Map([...carried].filter(([command, run]) => !external.has(command) && (run.scripts ?? '') === scriptsDigest(command, gate.chain.cwd) && (run.shell ?? 'sh') === this.verifyShellOf(gate.chain, command)))
        const passed = new Map(kept)
        // #120 3.2: a command that rewrites run outputs only (an e2e retaking its screenshots) leaves the code as it was:
        // the fingerprint stays the one at the start, and what it rewrote is kept with the passes.
        const rewrote = {}
        // #121 M1: what failed so far, for the status and the pane: on a long run the first failure showed an hour later, at its end.
        const failedNow = new Map()
        const showProgress = (step) => {
          const { failed: _, ...now } = step ?? this.finishProgress.get(gate.chain.chainId) ?? {}
          this.finishProgress.set(gate.chain.chainId, { ...now, ...(failedNow.size > 0 ? { failed: [...failedNow.values()] } : {}) })
        }
        const noteOutcome = (command, run) => {
          if (run.exitCode === 0 && run.timedOut !== true) failedNow.delete(command)
          else failedNow.set(command, { features: (gate.document.features ?? []).filter(feature => resolveVerify(feature, gate.document) === command).map(feature => feature.id), exitCode: run.exitCode, ...(run.timedOut === true ? { timedOut: true } : {}) })
          showProgress()
        }
        /** `base` while the code is as it was at the start; what the commands wrote beside it is taken along. */
        const settled = async () => {
          const complete = await this.completeMapOf(gate.chain, gate.store)
          if (complete === null || content === null || fingerprint === null) return null
          const now = withoutIgnored(complete)
          // An .env somebody changed meanwhile: what passed before read another one.
          const settings = settingsPrint(complete)
          if (settings !== atStart.settings) return `${fingerprintOf(now)} ${settings}`
          const changes = mapChanges(content.map, now)
          // #120 3.2: run outputs only: the code is as it was, and what a command rewrote is kept with the passes.
          if (changes.length > REWROTE_MAX || !changes.every(isRunOutput)) return fingerprintOf(now)
          for (const path of changes) rewrote[path] = [content.map.get(path) ?? null, now.get(path) ?? null]
          fingerprint = fingerprintOf(new Map([...content.map, ...[...complete].filter(([, value]) => isIgnoredMark(value))]))
          ignoredPrint = ignoredFingerprintOf(complete)
          return base
        }
        // GitHub #124 3.5: relayd is stopping, and stopped the commands with it: what they answered is no verdict on the code.
        const cutOff = () => ({ ok: false, code: 'host_stopping', message: 'the DSH host stopped while the final run went on: nothing was judged. What had passed is kept; after a review the next host start goes on by itself, else call relay_finish again.' })
        // GitHub #17: relay_status shows how far the final run has got.
        // GitHub #99: and a part (typecheck, lint) shared by many commands runs once while the code stays as it is.
        const reuse = {
          fingerprint: settled,
          passed: new Set(same && kept.size === carried.size ? earlier.parts : []),
          onDone: (command, run) => {
            noteOutcome(command, run)
            if (run.exitCode !== 0 || run.timedOut === true || fingerprint === null || reuse.at !== base) return
            passed.set(command, run)
            this.keepFinalPasses(gate.chain.chainId, gate.store, { fingerprint, ignoredPrint, environment, runs: passed, parts: [...reuse.passed], clean, rewrote })
          },
        }
        const flaky = []
        // GitHub #112: a command that failed runs once more, alone, on the same code before it counts: passing then, it
        // was flaky (named in the audit and to the human, not reopened); failing again, it is a regression. Not one that
        // timed out or did not run, and not when many failed: a real regression, where it would only double the run.
        // #116 8.2: nor one that ran twice already (its parts, then whole; beside others, then alone; in a copy, then
        // in the workspace, GitHub #129).
        let rerunsLeft = FLAKY_RERUN_MAX
        const settleFailures = async (batch) => {
          const failedOnce = [...batch.entries()].filter(([, run]) => Number.isInteger(run.exitCode) && run.exitCode !== 0 && run.timedOut !== true && run.retriedWhole !== true && run.besideOthers === undefined && run.failedInCopy === undefined)
          if (failedOnce.length > rerunsLeft) {
            rerunsLeft = 0
            return
          }
          rerunsLeft -= failedOnce.length
          for (const [command, first] of failedOnce) {
            const again = (await this.runSerialized(gate.chain.chainId, () => this.runCommands(gate.chain, [command], gate.chain.cwd, (step) => { showProgress({ ...step, rerun: true }) }, undefined, { fresh: true }))).get(command)
            if (again === undefined) continue
            if (again.exitCode === 0 && again.timedOut !== true && again.head === first.head) {
              const firstFile = this.keepFailedOutput(gate.store, gate.chain.chainId, first)
              const was = { exitCode: first.exitCode, ...(firstFile === null ? {} : { outputFile: firstFile }) }
              batch.set(command, { ...again, flaky: was })
              flaky.push({ command, ...was })
              reuse.onDone(command, again)
            } else {
              batch.set(command, { ...again, rerun: true })
            }
          }
        }
        const failing = run => run.exitCode !== 0 || run.timedOut === true
        const progress = showProgress
        const todo = wanted.filter(command => !kept.has(command))
        // #116 8.1: what failed at the last final run runs first. Still failing, the round stops there (finishStopEarly):
        // the code needs a fix anyway, and the rest (hours on a large chain) would only be run again after it.
        const lastFailed = new Set(Array.isArray(gate.chain.finalFailed) ? gate.chain.finalFailed : [])
        const first = todo.filter(command => lastFailed.has(command))
        const fresh = new Map()
        let stoppedEarly = null
        // #120 3.3: verifyFull runs after the feature commands, and only once each of them passed (a flaky one passed when
        // run again alone): with one failing, the code needs a fix anyway, and verifyFull would only run again after it.
        const full = String(gate.document.verifyFull ?? '').trim()
        const isFull = command => full.length > 0 && command === full
        const runBatch = async (commands) => {
          if (commands.length === 0) return
          const ran = await this.runSerialized(gate.chain.chainId, () => this.runFinalCommands(gate, commands, { progress, reuse, fingerprint: fingerprint === null ? null : base, clean }))
          await settleFailures(ran)
          for (const [command, run] of ran) fresh.set(command, run)
        }
        const featuresFailing = () => [...fresh].filter(([command, run]) => !isFull(command) && run.stoppedEarly !== true && failing(run)).map(([command]) => command)
        const featuresPending = () => todo.filter(command => !isFull(command) && !fresh.has(command))
        let fullSkipped = null
        const runFull = async () => {
          const failed = featuresFailing()
          if (failed.length === 0) return runBatch([full])
          fullSkipped = { command: full, failed: failed.slice(0, 20), reason: `${failed.length} feature ${failed.length === 1 ? 'command' : 'commands'} still failed when run again alone` }
          fresh.set(full, { command: full, exitCode: null, signal: null, timedOut: false, durationMs: 0, at: new Date().toISOString(), head: null, stoppedEarly: true, fullSkipped: true, outputTail: `[relay] not run: verifyFull runs once every feature command passes, and ${fullSkipped.reason} (${failed.slice(0, 5).join(', ')})` })
        }
        if (first.length > 0) {
          // What failed last time runs first: the feature commands, then verifyFull.
          await runBatch(first.filter(command => !isFull(command)))
          // verifyFull waits until every feature command in this final run has passed; when some feature command is
          // still to run in the remaining batch, running verifyFull here would put it ahead of them.
          if (first.some(isFull) && featuresPending().length === 0) await runFull()
          const waiver = gate.chain.verifyFullWaiver ?? null
          const waived = command => waiver !== null && isFull(command) && (waiver.command === undefined || waiver.command === command)
          const again = first.filter(command => fresh.has(command) && fresh.get(command).stoppedEarly !== true && failing(fresh.get(command)) && !waived(command))
          const left = todo.filter(command => !fresh.has(command))
          if (this.config.finishStopEarly !== false && again.length > 0 && left.length > 0) {
            stoppedEarly = { failedAgain: again, notRun: left.length }
            const at = new Date().toISOString()
            for (const command of left) fresh.set(command, { command, exitCode: null, signal: null, timedOut: false, durationMs: 0, at, head: null, stoppedEarly: true, outputTail: `[relay] not run: the final run stopped early, as ${again.length === 1 ? 'a command' : 'commands'} that failed at the last final run failed again (finishStopEarly)` })
          }
        }
        if (stoppedEarly === null) {
          const rest = todo.filter(command => !fresh.has(command))
          await runBatch(rest.filter(command => !isFull(command)))
          if (rest.some(isFull)) await runFull()
        }
        if (this.unloaded) return cutOff()
        for (const [command, run] of fresh) {
          if (run.exitCode === 0 || run.outputFile !== undefined || String(run.outputTail ?? '').startsWith('[relay] not run')) continue
          const file = this.keepFailedOutput(gate.store, gate.chain.chainId, run)
          if (file !== null) fresh.set(command, { ...run, outputFile: file })
        }
        // #127: one that failed without the parts it shares, and passed when run again whole.
        for (const [command, run] of fresh) if (run.exitCode === 0 && run.retriedWhole === true) flaky.push({ command, ...run.firstTry, whole: true })
        for (const item of flaky) this.record(gate.store, gate.chain.chainId, { kind: 'verify.flaky', actor: 'system', detail: item })
        // #116 7.4: a pass kept from an earlier finish was flaky there, not in this one.
        const runs = new Map(wanted.map(command => [command, fresh.get(command) ?? { ...kept.get(command), reused: true, flaky: undefined, retriedWhole: undefined }]))
        // Kept only when the code did not move while the commands waited and ran: a pass then belongs to no one state.
        // #120 3.2: run outputs rewritten meanwhile do not count; any other file that changed voids them all.
        if (fingerprint === null || (await settled()) !== base) this.keepFinalPasses(gate.chain.chainId, gate.store, null)
        else this.keepFinalPasses(gate.chain.chainId, gate.store, { fingerprint, ignoredPrint, environment, runs: new Map([...runs].filter(([, run]) => run.exitCode === 0 && run.timedOut !== true).map(([command, run]) => [command, fresh.get(command) ?? kept.get(command)])), parts: [...reuse.passed], clean, rewrote })
        // A verifyFull the round stopped before, or did not run (#120 3.3), is no verdict on it.
        const fullRun = full.length > 0 ? runs.get(full) ?? null : null
        const after = content === null ? null : await contentMapAsync(gate.chain.cwd, gate.store.truthDir)
        const moved = after === null ? [] : mapChanges(content.raw, after).filter(isDeliveredCode)
        finalRun = { runs, full: fullRun?.stoppedEarly === true ? null : fullRun, flaky, stoppedEarly, fullSkipped, moved, remoteCommand: String(gate.document.remoteGate ?? '').trim() }
        // GitHub #106: the project's remote gate (a CI run of the commit, say) runs last, once nothing local failed but a
        // waived verifyFull: waiting for CI on code that fails here tells nothing new.
        const remote = String(gate.document.remoteGate ?? '').trim()
        if (remote.length > 0) {
          // M02: read now, not when the run began: a waiver a human gave while the local commands ran lets the gate run.
          const waiver = gate.store.readChain(gate.chain.chainId)?.verifyFullWaiver ?? null
          const localOk =[...runs.entries()].every(([command, run]) => run.exitCode === 0 || (command === full && waiver !== null && (waiver.command === undefined || waiver.command === full)))
          if (localOk) {
            const ran = await this.runSerialized(gate.chain.chainId, () => this.runCommands(gate.chain, [remote], gate.chain.cwd, (step) => { showProgress(step) }, undefined, { fresh: true, waitsOnly: true }))
            if (this.unloaded) return cutOff()
            finalRun.remote = ran.get(remote) ?? null
            if (finalRun.remote !== null && finalRun.remote.exitCode !== 0) {
              const file = this.keepFailedOutput(gate.store, gate.chain.chainId, finalRun.remote)
              if (file !== null) finalRun.remote = { ...finalRun.remote, outputFile: file }
            }
          }
        }
        if (finalRun.full != null && finalRun.full.exitCode !== 0 && !notApproved(finalRun.full)) this.fullFailures.set(gate.chain.chainId, { command: full, fingerprint, environment: this.verifyEnvironmentDigest(gate.chain, [full]), timeoutSeconds: this.timeoutOf(gate.chain), timedOut: finalRun.full.timedOut === true, at: Date.now() })
        else this.fullFailures.delete(gate.chain.chainId)
        this.record(gate.store, gate.chain.chainId, {
          kind: 'verify.final',
          actor: agent?.session?.id ?? 'host',
          // GitHub #83: where the commands kept their temporary files, which a test that passed before can depend on.
          detail: { runs: [...runs.values()].map(runSummary), ...(finalRun.remote ? { remote: runSummary(finalRun.remote) } : {}), ...(fullSkipped !== null ? { fullSkipped } : {}), tempRoot: tmpdir() },
        })
      }
      // GitHub #106: the CI steps none of the project's commands runs, for the human at the acceptance; a remote gate
      // that waits for CI judges them, so with one there are none to list.
      const ciMissing = this.config.pluginVerify && String(gate.document.remoteGate ?? '').trim().length === 0
        // GitHub #110 C6: the features' own verify commands ran in the final run too.
        ? ciGaps(gate.chain.cwd, [gate.document.verifyFull, gate.document.verifyFast, gate.document.statusCheck, ...(gate.document.features ?? []).map(feature => resolveVerify(feature, gate.document))])
        : []
      gate.store.update(gate.chain.chainId, (record) => {
        record.ciGaps = ciMissing.length > 0 ? ciMissing.slice(0, CI_GAPS_MAX) : null
        // GitHub #112: the commands this finish ran twice because the first run failed, for the human at the acceptance.
        record.finishFlaky = (finalRun?.flaky ?? []).length > 0 ? finalRun.flaky.slice(0, 20) : null
        // #116 8.1: what failed in this final run runs first at the next one.
        if (finalRun !== undefined) {
          const failedNow = [...finalRun.runs].filter(([, run]) => run.stoppedEarly !== true && (run.exitCode !== 0 || run.timedOut === true)).map(([command]) => command)
          record.finalFailed = failedNow.length > 0 ? failedNow : null
        }
        // M02: the remoteGate seen failing, which a waiver given after it may cover (waiveVerifyFull); kept while it does not run.
        if (finalRun?.remote != null) record.remoteFailed = finalRun.remote.exitCode !== 0 || finalRun.remote.timedOut === true ? finalRun.remote.command : null
      })
      this.statusCache = null
      // Review of #120: code that changed while the commands ran was verified by some of them at most. Once per set of
      // files: the same ones changing at the next final run too are written by the commands themselves (generated code),
      // and refusing again would never let the chain finish.
      const moved = finalRun?.moved ?? []
      // GitHub #124 3.2: a whole-project gate a human waived lets the finish through as a passing one does.
      const waiver = moved.length > 0 ? gate.store.readChain(gate.chain.chainId)?.verifyFullWaiver ?? null : null
      const waived = run => waiver !== null && ((run === finalRun.full && (waiver.command === undefined || waiver.command === run.command)) || (run === finalRun.remote && waiver.remote === run.command))
      const passedAll = moved.length > 0 && [...finalRun.runs.values(), ...(finalRun.remote ? [finalRun.remote] : [])].every(run => (run.exitCode === 0 && run.timedOut !== true) || waived(run))
      const movedBefore = new Set(gate.chain.finalMoved ?? [])
      if (passedAll && moved.some(path => !movedBefore.has(path))) {
        gate.store.update(gate.chain.chainId, (record) => { record.finalMoved = [...new Set([...movedBefore, ...moved])].slice(-REWROTE_MAX) })
        this.record(gate.store, gate.chain.chainId, { kind: 'verify.final-moved', actor: 'system', detail: { files: moved.slice(0, 20), total: moved.length } })
        return { ok: false, code: 'code_changed', message: `every command passed${waiver === null ? '' : ' or was waived'}, but ${moved.length} file(s) changed while they ran (${moved.slice(0, 10).join(', ')}), so the code as it is now was not verified as a whole. Check who changed them, commit or undo, then finish again. If the commands themselves write these files, finish again as it is: the same files changing once more do not hold it.`, files: moved.slice(0, 20), features: [] }
      }
      const reviewContent = reviewed === undefined && this.reviewWanted(gate.chain) ? await this.workContentAsync(gate.chain, gate.store) : undefined
      const settled = await this.finish({ agent, chainId: gate.chain.chainId, evidence, finalRun, reviewed, afterReview, reviewContent })
      // GitHub #112: the commands that failed once and passed when run again alone, said to the head as well.
      const flakyOf = (finalRun?.flaky ?? []).length > 0
        ? { ...settled, flaky: finalRun.flaky, flakyNote: 'These commands failed in the final run and passed when run again alone on the same code (whole: true: the first run left out the parts that had just passed in another command, the second ran all of it): counted as passed, not reopened. The human sees them at the acceptance; the first run\'s output is in outputFile. A test that fails now and then is worth fixing: it costs a rerun at every finish.' }
        : settled
      // #116 8.1: say that the rest was not run, and why.
      // #120 3.3: verifyFull was not run, and why.
      const fullNoted = finalRun?.fullSkipped != null
        ? { ...flakyOf, fullSkipped: finalRun.fullSkipped, fullSkippedNote: `verifyFull (${finalRun.fullSkipped.command}) was not run: it runs once every feature command passes, and ${finalRun.fullSkipped.reason}. Fix those, then finish again.` }
        : flakyOf
      const finished = finalRun?.stoppedEarly != null
        ? { ...fullNoted, stoppedEarly: finalRun.stoppedEarly, stoppedEarlyNote: `The final run ran first what failed at the last one, and ${finalRun.stoppedEarly.failedAgain.length} of them failed again, so it stopped there: ${finalRun.stoppedEarly.notRun} other commands were not run this time (their features were not reopened). Fix those, then finish again; the next run starts with them again and goes on to the rest once they pass.` }
        : fullNoted
      const result = ciMissing.length > 0 && finished.ok === true
        ? { ...finished, ciGaps: ciMissing.slice(0, CI_GAPS_MAX), ciGapsNote: 'CI runs these steps and none of verifyFull, verifyFast or statusCheck does, so they were not checked here: the human sees the list at the acceptance. To check them at the finish, propose a remoteGate command that waits for the CI run of the pushed commit (relay_checkpoint commands.remoteGate).' }
        : finished
      return result
    } finally {
      this.finishingChains.delete(gate.chain.chainId)
      this.finishProgress.delete(gate.chain.chainId)
      const settled = gate.store.readChain(gate.chain.chainId)
      if (settled !== undefined && (settled.status === 'active' || settled.status === 'initializing')) {
        this.releasePausedGoal(settled, gate.store, 'finish')
      }
    }
  }

  /**
   * GitHub #17: relay_finish for a session. A final run over many commands outlasts the tool call (the caller saw
   * relayd_unreachable after 600 s while the run went on): when it has not settled after 60 s the call answers that the
   * finish goes on, and the result reaches the session as a <relay_finish_result> message. (`config.finishReplyMs` is a
   * test seam, not a setting: config.js does not accept it.)
   * M06: the user stopping the call (`signal`) ends the wait at once, as the 60 s do: the final run goes on and reports
   * by message, so the session is not held running until it ends.
   * @param {{ agent: object, chainId?: string, evidence: string, signal?: AbortSignal }} input - finish input.
   * @returns {Promise<object>} the finish result, or that it is still running.
   */
  async finishForSession({ agent, chainId, evidence, uncommitted, signal }) {
    const settled = this.finishVerified({ agent, chainId, evidence, uncommitted, bySession: true }).then(result => ({ result }), error => ({ error }))
    let timer
    let onAbort
    const first = await Promise.race([settled, new Promise((resolve) => {
      timer = setTimeout(resolve, this.config.finishReplyMs ?? 60_000, null)
      onAbort = () => resolve(null)
      if (signal?.aborted === true) resolve(null)
      else signal?.addEventListener('abort', onAbort, { once: true })
    })])
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
    if (first !== null) {
      if (first.error !== undefined) throw first.error
      return this.withOpenProblems(first.result, agent, chainId)
    }
    const sessionId = agent.session.id
    void settled.then(({ result, error }) => {
      if (error !== undefined && !(error instanceof RelayError)) this.warn(`finish for ${sessionId} failed: ${error instanceof Error ? error.message : String(error)}`)
      const body = this.withOpenProblems(result, agent, chainId) ?? { ok: false, code: error instanceof RelayError ? error.code : 'internal', message: error instanceof Error ? error.message : String(error) }
      // P22: through the M19 guard; a head a person stopped gets it with the turn they start. A refused delivery is
      // logged there; a session closed meanwhile is not told, and relay_status still shows the outcome.
      this.notifySession(sessionId, `<relay_finish_result>\n${JSON.stringify(body)}\n</relay_finish_result>`)
    })
    const step = this.finishProgress.get(chainId ?? this.members.get(sessionId)?.chainId)
    return {
      ok: true,
      status: 'finishing',
      message: `The final run is still going${step === undefined ? '' : ` (${step.done} of ${step.total} commands done)`}. Its result arrives as a <relay_finish_result> message; relay_status shows finishProgress meanwhile. Do not call relay_finish again while relay_status shows finishing: true; if it shows false and no result has arrived (Host restarted), call relay_finish again.`,
    }
  }

  /**
   * #116 8.6: the tool calls a session's own model made. A successor's first edit after a handoff (an edit tool or a
   * checkpoint) notes how long it took and how many calls came before it (`handoff.first-edit`).
   * @param {string} sessionId - the session.
   * @param {string[]} names - the tools it called.
   * @returns {void}
   */
  noteToolUses(sessionId, names) {
    const warm = this.warmups?.get(sessionId)
    if (warm === undefined) return
    const index = names.findIndex(name => FIRST_EDIT_TOOLS.test(name))
    if (index < 0) {
      warm.calls += names.length
      return
    }
    this.warmups.delete(sessionId)
    this.record(warm.store, warm.chainId, { kind: 'handoff.first-edit', actor: sessionId, detail: { sessionId, ms: Date.now() - warm.at, toolCalls: warm.calls + index, tool: names[index] } })
  }

  /**
   * Mark a chain done and end the goals that drive it.
   * Only reached after every gate: the final verification, the review when it is on, and the
   * human confirmation when it is required.
   * @param {object} chain - chain record.
   * @param {ChainStore} store - its store.
   * @param {string} actor - who completed it.
   * @param {string} [evidence] - how the objective was verified.
   * @returns {void}
   */
  completeChain(chain, store, actor, evidence) {
    const progress = featureProgress(store.readFeatures(chain.chainId) ?? { features: [] })
    const finishedAt = new Date().toISOString()
    store.update(chain.chainId, record => {
      record.status = 'done'
      record.finishedAt = finishedAt
      record.pausedBy = null
      record.lastError = null
      record.goalPausedByRelay = null
    })
    // GitHub #113: the merged groups' worktrees go now; nothing else looks after them once the workers are gone.
    if (chain.mode === 'cluster') void this.lookAfterGroups(store.readChain(chain.chainId) ?? chain, store).catch(error => this.warn(`could not clean up the groups of ${chain.chainId}: ${error instanceof Error ? error.message : String(error)}`))
    store.appendProgress(chain.chainId, `- [${new Date().toISOString()}] completed${typeof evidence === 'string' && evidence.length > 0 ? `: ${evidence}` : ''}\n`)
    // SB7: the final ledger (committed below) and the line that says what the whole set still lacks.
    const sources = chain.sources == null ? undefined : this.refreshSources(store.readChain(chain.chainId) ?? chain, store)
    if (sources !== undefined) store.appendProgress(chain.chainId, `- [${new Date().toISOString()}] ${sources.line}\n`)
    this.record(store, chain.chainId, {
      kind: 'chain.finished',
      actor,
      detail: { evidence: evidence ?? null, featuresTotal: progress.total },
    })
    // A finished chain must not keep a goal that sends further rounds. The chain
    // is already done; a failure here only costs a warning.
    this.completeChainGoal(chain, store)
    // A goal the plugin does not own is not completed, but a finished chain must not let it drive another round either.
    const remainingGoal = this.headGoal(chain)
    if (remainingGoal !== undefined) this.holdGoal(chain, store, remainingGoal.agent, 'finished')
    // The workers' own goals end with the chain too; a worker that is not loaded now is reconciled by its first evaluation.
    this.syncWorkerGoals(chain, store)
    // A finished chain must not leave the head's active turn running: pausing or completing a goal only stops future
    // rounds, it does not abort a turn already at work. Stop the head now, after chain.finished is recorded.
    try {
      const head = typeof chain.currentSessionId === 'string' ? this.ctx.get('agents')?.get?.(chain.currentSessionId) : undefined
      if (head !== undefined && head.status !== 'idle' && typeof head.cancel === 'function') {
        if (this.cancelAgent(head, 'chain finished')) {
          this.record(store, chain.chainId, {
            kind: 'chain.head-stopped',
            actor: 'system',
            detail: { sessionId: head.id ?? chain.currentSessionId },
          })
        }
      }
    } catch (error) {
      this.warn(`could not stop the head of finished chain ${chain.chainId}: ${error instanceof Error ? error.message : String(error)}`)
    }
    // The last round of the truth (and the completion line above) has nobody else to commit it:
    // the head session may already be gone, and the prompts only ask sessions to commit while they work (L32).
    // SB8: a chain with a baseline commits its ledger even where the truth source stays out of git.
    if (this.config.commitTruth || chain.sources != null) void this.commitFinalTruth(chain, store)
  }

  /**
   * Commit a finished chain's truth directory in its workspace, and nothing else the person staged.
   * The chain is already done; a refusal only costs a warning.
   * @param {object} chain - chain record.
   * @param {ChainStore} store - its store.
   * @returns {Promise<void>}
   */
  async commitFinalTruth(chain, store) {
    const cwd = store.cwd ?? chain.cwd
    // SB8: whatever commitTruth says, a ledger the ignore rules keep out is reported, not dropped in silence.
    this.noteLedgerIgnored(chain, store, 'finish')
    // SB8: without commitTruth only the ledger and the baseline travel; the truth root's .gitignore lets them through.
    const baselineFile = typeof chain.sources?.file === 'string' ? [join(cwd, chain.sources.file)] : []
    const paths = (this.config.commitTruth
      ? [join(store.truthDir, chain.chainId), join(store.truthDir, 'index.json'), join(store.truthDir, '.gitignore'), ...baselineFile]
      : [join(store.truthDir, chain.chainId, 'ledger.json'), join(store.truthDir, '.gitignore'), ...baselineFile])
      .filter(path => existsSync(path))
      .map(path => relative(cwd, path))
    try {
      this.assertChainWritable(chain.chainId)
      const outcome = await commitPaths({ cwd, paths, anchor: relative(cwd, join(store.truthDir, chain.chainId)), message: `relay: ${chain.title ?? chain.chainId} — truth at completion (${chain.chainId})` })
      if (outcome.committed) this.record(store, chain.chainId, { kind: 'truth.committed', actor: 'system', detail: { commit: outcome.commit } })
    } catch (error) {
      this.warn(`could not commit the truth of ${chain.chainId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * End the goal that drove a finished chain.
   * Runs again from the head's idle evaluation when the session was not loaded at completion.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @returns {void}
   */
  completeChainGoal(chain, store) {
    try {
      const head = this.headGoal(chain)
      if (head === undefined || typeof head.entry?.goalId !== 'string' || head.entry.goalId !== head.view.id) return
      if (!['active', 'paused', 'blocked'].includes(head.view.phase)) return
      head.goals.complete(head.agent, { id: head.view.id, revision: head.view.revision })
      this.record(store, chain.chainId, {
        kind: 'goal.completed',
        actor: 'system',
        detail: { sessionId: head.agent.id, goalId: head.view.id },
      })
    } catch (error) {
      this.warn(`could not complete the goal of chain ${chain.chainId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Background session places in use across every chain of this Host. The
   * user's own sessions are never counted. A session that is still live and
   * running, or has not emitted its first event yet, holds one of the
   * `maxConcurrentSessions` places (0: as many as this computer carries, machine.js).
   * An idle session holds none, even when a stopped turn kept a message queued
   * in its inbox: DSH's stop button keeps the inbox but runs nothing until the
   * session is woken. One source for the creation gate and the overview's
   * capacity display.
   * @returns {{ max: number, used: number|null }} `used` is null when it cannot be counted.
   */
  capacityUsage() {
    const max = sessionLimit(this.config.maxConcurrentSessions ?? 0, this.gate.machine)
    const agents = this.ctx.get('agents')
    if (agents === undefined) return { max, used: null }
    let indexed = []
    try {
      indexed = this.chainIndex.entries()
    } catch {
      return { max, used: null }
    }
    const seen = new Set()
    let running = this.sessionReservations ?? 0
    for (const entry of indexed) {
      let store
      try {
        store = this.stores.get(entry.truthDir) ?? this.storeFor(entry.truthDir)
      } catch {
        continue
      }
      let ids = []
      try {
        ids = store.listChainIds()
      } catch {
        continue
      }
      for (const id of ids) {
        let chain
        try {
          chain = store.readChain(id)
        } catch {
          continue
        }
        for (const session of chain?.sessions ?? []) {
          if (session.retiredAt !== null && session.retiredAt !== undefined) continue
          const openedByRelay = (session.index ?? 0) > 0 || session.role === 'reviewer' || typeof session.parentSessionId === 'string'
          if (!openedByRelay || seen.has(session.sessionId)) continue
          seen.add(session.sessionId)
          const fresh = this.freshSessions?.has(session.sessionId) === true
          const agent = agents.get(session.sessionId)
          if (agent === undefined && !fresh) continue
          if (fresh || agent.status === 'running') running += 1
        }
      }
    }
    // A session the controller has just created may not be written into its
    // chain record yet; it still holds its place until its first event arrives.
    for (const sessionId of this.freshSessions ?? []) {
      if (seen.has(sessionId)) continue
      seen.add(sessionId)
      running += 1
    }
    return { max, used: running }
  }

  /**
   * DSH native concurrency gate for the sessions this plugin opens.
   * @returns {string|null} refusal text, or null when a place is free.
   */
  capacityRefusal() {
    const { max, used } = this.capacityUsage()
    if (used === null || used < max) return null
    return `后台会话已有 ${used} 个在运行，再开一个会超过上限 ${max}（maxConcurrentSessions）。等已有会话结束，或在设置里调高上限。`
  }

  /** Throw the capacity refusal when all background session places are taken. */
  assertSessionCapacity() {
    const refusal = this.capacityRefusal()
    if (refusal !== null) throw new Error(refusal)
  }

  /**
   * Create a session under the plugin's capacity gate, holding a reservation
   * for the asynchronous create so two callers cannot both take the last place.
   * @param {object} controller - DSH sessionController.
   * @param {object} request - create request.
   * @param {{ ownerSessionId?: string, homeCwd?: string }} [project] - the project the new session should join (see placeSession).
   * @returns {Promise<object>} controller result.
   */
  async createSession(controller, request, project = {}) {
    this.assertSessionCapacity()
    this.sessionReservations = (this.sessionReservations ?? 0) + 1
    try {
      const created = await controller.create(request)
      if (typeof created?.sessionId === 'string') {
        if (this.freshSessions === undefined) this.freshSessions = new Set()
        this.freshSessions.add(created.sessionId)
        void this.placeSession(created.sessionId, request.cwd, project)
      }
      return created
    } finally {
      this.sessionReservations = Math.max(0, (this.sessionReservations ?? 1) - 1)
    }
  }

  /**
   * Buffer a token projection sample from a busy turn. The latest sample per session is kept,
   * and all pending sessions are written at most once per {@link USAGE_FLUSH_MS}; durable
   * boundaries (turn/end, idle, disposal) flush immediately.
   * @param {string} sessionId - session id.
   * @param {{ breakdown?: object, billing?: object }} report - projection values.
   * @returns {void}
   */
  queueUsage(sessionId, report = {}) {
    if (this.unloaded || typeof sessionId !== 'string' || sessionId.length === 0) return
    if (report.breakdown === undefined && report.billing === undefined) return
    this.pendingUsage.set(sessionId, report)
    if (this.usageFlushTimer !== null) return
    const handle = setTimeout(() => {
      this.usageFlushTimer = null
      this.flushPendingUsage()
    }, USAGE_FLUSH_MS)
    handle.unref?.()
    this.usageFlushTimer = handle
  }

  /**
   * Write buffered usage samples (all, or one session when given).
   * @param {string} [sessionId] - one session to flush; omitted flushes every pending session.
   * @returns {void}
   */
  flushPendingUsage(sessionId) {
    if (sessionId === undefined && this.usageFlushTimer !== null) {
      clearTimeout(this.usageFlushTimer)
      this.usageFlushTimer = null
    }
    const ids = sessionId === undefined
      ? [...this.pendingUsage.keys()]
      : (this.pendingUsage.has(sessionId) ? [sessionId] : [])
    for (const id of ids) {
      const report = this.pendingUsage.get(id)
      this.pendingUsage.delete(id)
      try {
        this.noteUsage(id, report)
      } catch (error) {
        this.warn(`could not record token usage for ${id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (this.pendingUsage.size === 0 && this.usageFlushTimer !== null) {
      clearTimeout(this.usageFlushTimer)
      this.usageFlushTimer = null
    }
  }

  /**
   * What a chain's recorded usage has reached of the configured budgets: the text the budget blocker and the
   * cancel carry, or undefined while it is under every cap.
   * @param {object} chain - chain record.
   * @returns {{ action: string, cap: number, capNano: number, estimated: number }|undefined}
   */
  budgetReached(chain) {
    const cap = this.config.maxChainCostCny ?? 0
    const capNano = Math.round(cap * 1e9)
    const estimated = estimatedChainCostNano(chain, this.config)
    let action
    if (cap > 0 && estimated >= capNano) {
      action = `本链会话按 DSH token 用量和配置单价估算的费用已达 maxChainCostCny 上限（估算 ${formatCnyNano(estimated)} / 上限 ${formatCnyNano(capNano)}，DeepSeek 官方渠道闲时按半价、旧链保留原估算），请核对实际账单后调整预算并解除阻塞。`
    } else if (this.config.maxChainTokens > 0 && (chain.tokens ?? 0) >= this.config.maxChainTokens) {
      action = `本链会话累计使用 ${chain.tokens ?? 0} tokens，已达 maxChainTokens 上限。请调整预算后解除阻塞。`
    }
    return action === undefined ? undefined : { action, cap, capNano, estimated }
  }

  /**
   * Add DSH's native token usage to a chain and apply the configured budgets.
   * DSH's `tokenUsage` projection supplies cumulative per-session totals
   * ({ uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens });
   * the chain keeps a high-water mark per session so a retry replacement or a
   * reload is idempotent. `relayUsage` supplies the same session's cumulative
   * full-rate and DeepSeek off-peak buckets, attributed per provider attempt;
   * without it the cumulative tokens are priced at the full configured rate.
   * DSH reports tokens, never money: `maxChainCostCny` is compared with the
   * plugin's integer nano-CNY estimate from these tokens and the configured
   * peak prices.
   * @param {string} sessionId - session id.
   * @param {{ breakdown?: object, billing?: object, session?: object }} report - projection values; `session` is the DSH
   *   session they were read from (M10: a subagent's header names its parent, also once its agent is gone).
   * @returns {void}
   */
  noteUsage(sessionId, { breakdown, billing, session } = {}) {
    // A durable sample supersedes whatever the throttle still holds for this session.
    this.pendingUsage.delete(sessionId)
    // M10: a native subagent a chain session opened is billed to that chain (its own high-water mark, the chain's cap).
    const membership = this.membershipForSession(sessionId)
      ?? this.subagentMembership(session ?? this.ctx.get('agents')?.get(sessionId)?.session)
    if (membership === undefined) return
    const { chain, store } = membership
    // H01: a chain locked by a tamper takes no writes until a human restores or adopts it; usage waits for then.
    if (this.guard.tamperOf(chain.chainId) !== null) return
    // M05: a finished chain is no longer billed, and its cap no longer stops what the user goes on to say in the same session.
    if (chain.status === 'done' || chain.status === 'failed') return
    const usage = withCompactions(tokenUsageOf(breakdown), billing)
    if (usage === null) return
    const priced = billingOf(billing)
    const previous = chain.tokenMarks?.[sessionId]
    const legacy = chain.codexTokens !== undefined || chain.costUsd !== undefined || chain.sessionCosts !== undefined
      || chain.costMarks !== undefined || chain.rateLimit !== undefined
    if (!legacy && previous !== undefined && (previous.tokens ?? 0) >= usage.total
      && (priced === null || billingSame(previous.billing, priced))) {
      return
    }
    let deltaTokens = 0
    let updated
    try {
      updated = store.update(chain.chainId, (record) => {
      const previous = record.tokenMarks?.[sessionId]
      // DSH replaces samples inside the same turn/step, so a retry can lower
      // the projected total. Keep the high-water mark and charge only growth.
      const first = previous === undefined
      const previousTotal = previous?.tokens ?? 0
      deltaTokens = first ? usage.total : Math.max(0, usage.total - previousTotal)
      const grown = first || usage.total > previousTotal
      if (grown || priced !== null) {
        const mark = {
          ...(previous ?? {}),
        }
        if (grown) {
          Object.assign(mark, {
            tokens: usage.total,
            uncached: usage.uncached,
            cached: usage.cached,
            cacheWrite: usage.cacheWrite,
            output: usage.output,
          })
        }
        if (priced !== null) {
          mark.billing = priced
          if (mark.billingOffset === undefined) {
            // A mark that already existed on a chain from before the peak/off-peak
            // model: its earlier usage stays covered by the frozen legacy estimate,
            // so only growth from this sample on is priced by the new model.
            const legacyMark = previous !== undefined && record.costModel !== COST_MODEL
            const zero = { uncached: 0, cached: 0, cacheWrite: 0, output: 0 }
            mark.billingOffset = legacyMark ? priced : { full: { ...zero }, offPeak: { ...zero } }
          }
        }
        record.tokenMarks = { ...(record.tokenMarks ?? {}), [sessionId]: mark }
      }
      // Migrate/remove formats from the old Codex-reported-cost implementation.
      delete record.codexTokens
      delete record.costUsd
      delete record.sessionCosts
      delete record.costMarks
      delete record.rateLimit
      if (deltaTokens) record.tokens = (record.tokens ?? 0) + deltaTokens
      // Legacy chains keep their frozen `estimates`; the new model reprices its
      // billing buckets on every read from the current configured rates.
      })
    } catch (error) {
      // DSH only logs it (index.js queueUsage); the fault is shown until a human dismisses it.
      this.noteWriteFault(chain.chainId, 'cost', error)
      this.warn(`could not record token usage for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    this.statusCache = null
    if (deltaTokens === 0) return
    const { action, cap, capNano, estimated } = this.budgetReached(updated) ?? {}
    if (action === undefined) return
    // M04: a final review stops at the cap, idle reviewers too (one registered but not yet prompted, or between two
    // rounds, would otherwise run its next round); it waits as review-failed, its reason the budget, for the panel to retry.
    // First, so a reviewer the cancel below leaves idle is not judged as one that stopped without a verdict.
    if (updated.status === 'reviewing' && reviewedOutcome(updated) === null) {
      this.failSplitReview(store, chain.chainId, updated.review?.sessionId ?? null, action)
      this.record(store, chain.chainId, { kind: 'review.failed', actor: 'system', detail: { round: updated.review?.round ?? 1, error: action, budget: true } })
    }
    // 费用/Token 到顶：用 DSH 原生取消立刻停掉这条链还在跑的会话，不等下一次空闲判定，也不只是事后阻塞。
    const canceled = []
    const agents = this.ctx.get('agents')
    const working = new Set(((store.readChain(chain.chainId) ?? updated).sessions ?? [])
      .filter(entry => entry.retiredAt === null || entry.retiredAt === undefined).map(entry => entry.sessionId))
    // M10: the native subagents those sessions opened stop with them.
    const descends = (agent) => {
      const seen = new Set()
      let header = agent.session?.header
      while (header?.origin === 'subagent' && typeof header.parentSession === 'string' && !seen.has(header.parentSession)) {
        if (working.has(header.parentSession)) return true
        seen.add(header.parentSession)
        header = agents?.get(header.parentSession)?.session?.header
      }
      return false
    }
    const targets = [...[...working].map(id => agents?.get(id)), ...(agents?.list?.() ?? []).filter(agent => !working.has(agent.id) && descends(agent))]
    for (const live of targets) {
      if (live === undefined || live.status === 'idle' || typeof live.cancel !== 'function') continue
      try {
        // M03: what the user queued for the session stays for when the chain goes on.
        live.cancel({ kind: 'hook', reason: action }, { keepInbox: true })
        canceled.push(live.id)
      } catch (error) {
        this.warn(`could not cancel ${live.id} at the budget cap: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (canceled.length > 0) {
      this.record(store, chain.chainId, { kind: 'chain.budget-stopped', actor: 'system', detail: { sessions: canceled, ...(cap > 0 ? { estimatedCnyNano: estimated, capNano } : {}), ...(this.config.maxChainTokens > 0 ? { tokens: updated.tokens ?? 0, maxTokens: this.config.maxChainTokens } : {}) } })
    }
    // GitHub #82 E-F3: only a pause for the human already in place stands in for it; a code blocker left set does not,
    // nor the plugin's question about one feature (replanOf): the chain goes on beside it, and it is asked again after.
    if (updated.blocker?.kind === 'external' || (updated.blocker?.kind === 'decision' && updated.blocker.replanOf === undefined)) return
    // M04: a planning chain and a stopped review get the budget blocker too (recordBlocker pauses neither), so the reason shows.
    if (!['active', 'initializing', 'planning', 'reviewing'].includes(updated.status)) return
    this.recordBlocker(store, chain.chainId, { kind: 'external', who: 'human', action, budget: true })
    this.record(store, chain.chainId, { kind: 'blocker.set', actor: 'system', detail: { kind: 'external', action, cap: cap > 0 ? cap : null, estimatedCnyNano: estimated, tokens: updated.tokens ?? 0 } })
  }

  /**
   * Read DSH's native cumulative token usage for a session that is joining a chain. Null when
   * the Host has no such projection (a fresh session's baseline is simply zero).
   * @param {object} session - live DSH session.
   * @returns {{ uncached: number, cached: number, cacheWrite: number, output: number, total: number }|null}
   */
  usageBaseline(session) {
    const projections = this.ctx.get('sessionProjections')
    if (typeof projections?.getProjections !== 'function') return null
    try {
      const snapshot = projections.getProjections(session, ['tokenUsage', 'relayUsage'])
      return withCompactions(tokenUsageOf(snapshot?.values?.tokenUsage), snapshot?.values?.relayUsage)
    } catch (error) {
      this.warn(`could not read the token usage baseline for ${session?.id ?? 'session'}: ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }

  /**
   * Read the cumulative full-rate / off-peak token buckets for a session that is
   * joining a chain. Null when the Host does not offer the relayUsage projection.
   * @param {object} session - live DSH session.
   * @returns {{ full: object, offPeak: object }|null} billing buckets.
   */
  billingBaseline(session) {
    const projections = this.ctx.get('sessionProjections')
    if (typeof projections?.getProjections !== 'function') return null
    try {
      const snapshot = projections.getProjections(session, ['relayUsage'])
      return billingOf(snapshot?.values?.relayUsage)
    } catch (error) {
      this.warn(`could not read the billing baseline for ${session?.id ?? 'session'}: ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }

  /**
   * Accept or revoke a human's acceptance of reduced coverage.
   * This is the only path that writes `acceptedBy`; model-facing tools refuse it.
   * @param {{ chainId: string, featureId: string, accepted: boolean }} input - acceptance input.
   * @returns {{ chainId: string, featureId: string, acceptedBy: string|null, total: number, done: number, partial: number }} result.
   */
  acceptCoverage({ chainId, featureId, accepted }) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError(RELAY_CODES.invalid, 'chainId is required')
    }
    if (typeof featureId !== 'string' || featureId.length === 0) {
      throw new RelayError(RELAY_CODES.invalid, 'featureId is required')
    }
    const { chain, store } = this.findChain(chainId)
    // Coverage is settled before the review: signing or revoking it under a review, a waiting
    // delivery or a finished chain would change what those decisions were made against.
    if (chain.status === 'reviewing' || chain.status === 'awaiting_acceptance' || chain.status === 'done') {
      throw new RelayError('chain_under_review', `chain ${chain.chainId} is ${chain.status}; coverage is settled before the review starts`)
    }
    const document = store.readFeatures(chain.chainId)
    if (document === undefined) throw new RelayError(RELAY_CODES.notFound, `chain ${chain.chainId} has no features.json`)
    const feature = document.features.find(entry => entry.id === featureId)
    if (feature === undefined) throw new RelayError(RELAY_CODES.invalid, `feature ${featureId} does not exist`)
    if (feature.passes !== true) {
      throw new RelayError(RELAY_CODES.invalid, 'only a passing feature can have its coverage accepted')
    }
    const value = accepted === true ? 'human' : null
    const acceptedAt = value === 'human' ? new Date().toISOString() : null
    store.patchFeatures(chain.chainId, [{ id: featureId, acceptedBy: value, acceptedAt }])
    this.record(store, chain.chainId, {
      kind: value === 'human' ? 'coverage.accepted' : 'coverage.revoked',
      actor: 'human',
      detail: { id: featureId, coverage: feature.coverage },
    })
    if (value === 'human') this.nudgeFinish(chain.chainId, 'accepted the partial coverage')
    const progress = featureProgress(store.readFeatures(chain.chainId))
    return {
      chainId: chain.chainId,
      featureId,
      acceptedBy: value,
      acceptedAt,
      total: progress.total,
      done: progress.done,
      partial: progress.partial,
    }
  }

  /**
   * Accept reduced coverage for every passing feature that still lacks it.
   * A chain can end with partial features only after a human signs them off;
   * this is the panel's one-click path to that signature.
   * @param {{ chainId: string, featureIds?: string[] }} input - chain and optional subset.
   * @returns {{ chainId: string, accepted: number, total: number, done: number, partial: number }} result.
   */
  acceptCoverageMany({ chainId, featureIds }) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError(RELAY_CODES.invalid, 'chainId is required')
    }
    const { chain, store } = this.findChain(chainId)
    if (chain.status === 'reviewing' || chain.status === 'awaiting_acceptance' || chain.status === 'done') {
      throw new RelayError('chain_under_review', `chain ${chain.chainId} is ${chain.status}; coverage is settled before the review starts`)
    }
    const document = store.readFeatures(chain.chainId)
    if (document === undefined) throw new RelayError(RELAY_CODES.notFound, `chain ${chain.chainId} has no features.json`)
    const wanted = new Set(Array.isArray(featureIds) ? featureIds.filter(id => typeof id === 'string') : [])
    const targets = document.features.filter(feature => feature.passes === true
      && feature.coverage !== undefined && feature.coverage !== 'full'
      // A hand-written `human` without the panel's stamp is re-accepted here.
      && !coverageAccepted(feature)
      && (wanted.size === 0 || wanted.has(feature.id)))
    const acceptedAt = new Date().toISOString()
    if (targets.length > 0) {
      store.patchFeatures(chain.chainId, targets.map(feature => ({ id: feature.id, acceptedBy: 'human', acceptedAt })))
      this.record(store, chain.chainId, {
        kind: 'coverage.accepted',
        actor: 'human',
        detail: { ids: targets.map(feature => feature.id) },
      })
      // A finish refused for this coverage goes through now: the head waits for no one else to say so.
      this.nudgeFinish(chain.chainId, 'accepted the partial coverage')
    }
    const progress = featureProgress(store.readFeatures(chain.chainId))
    return {
      chainId: chain.chainId,
      accepted: targets.length,
      acceptedAt: targets.length === 0 ? null : acceptedAt,
      total: progress.total,
      done: progress.done,
      partial: progress.partial,
    }
  }

  /**
   * Pause or resume automatic handoff for one chain.
   * @param {{ agent?: object, chainId?: string, paused: boolean }} input - toggle input.
   * @returns {object} new status.
   */
  setPaused({ agent, chainId, paused, reason, hostError }) {
    const { chain, store } = this.resolveChain(agent, chainId)
    this.assertWriter(chain, agent)
    // A pause during the final run would be overwritten by the finish that already owns the chain.
    if (this.finishingChains.has(chain.chainId)) {
      throw new RelayError(RELAY_CODES.busy, `chain ${chain.chainId} is finishing; retry when it settles`)
    }
    if (chain.status === 'done' || chain.status === 'failed') {
      throw new RelayError(RELAY_CODES.invalid, `chain ${chain.chainId} is ${chain.status}; it cannot be paused or resumed`)
    }
    // Resuming would write `active` and skip the human's launch confirmation.
    if (chain.status === 'planning') {
      throw new RelayError(RELAY_CODES.invalid, `chain ${chain.chainId} is planning; launch it or delete it`)
    }
    // A delivered chain ends by the human's confirmation or rejection, not by a resume.
    if (chain.status === 'awaiting_acceptance') {
      throw new RelayError(RELAY_CODES.invalid, `chain ${chain.chainId} waits for a human to confirm or reject it`)
    }
    // Pausing a review cancels it; the reviewer session retires and the chain resumes as active work.
    if (chain.status === 'reviewing' && !paused) {
      throw new RelayError(RELAY_CODES.invalid, `chain ${chain.chainId} is being reviewed; pause it to cancel the review`)
    }
    // Only a human cancels a review: a head that could cancel it could also wait out its own review.
    if (chain.status === 'reviewing' && agent !== undefined) {
      throw new RelayError('chain_under_review', `chain ${chain.chainId} is being reviewed; only a human can cancel the review`)
    }
    // GitHub #56: a session's pause nobody can read the reason of left a chain stopped for hours.
    const said = paused && agent !== undefined && typeof reason === 'string' ? reason.trim() : null
    if (paused && agent !== undefined && (said === null || said.length === 0 || said.length > 500)) {
      throw new RelayError('invalid_arguments', 'a pause needs reason (1 to 500 characters): what the chain waits for and what lets it go on; the human sees it as a to-do with a resume button. Waiting on a human\'s choice or authorization is better a relay_checkpoint blocker (options or userWords).')
    }
    // GitHub #82 E-F2: a session lets go only of a pause of its own (relay_control pause, blocked=true); a human's pause,
    // an external blocker, the handoff or cost limit, a failed handoff or review wait for the human.
    if (!paused && agent !== undefined && chain.status === 'paused' && !['session', 'blocked'].includes(chain.pausedBy ?? '')) {
      throw new RelayError(RELAY_CODES.invalid, `chain ${chain.chainId} is paused (${chain.pausedBy ?? 'by a human'}); only a human resumes it, in the relay panel`)
    }
    // GitHub #124 6.6: a repeated model pause cannot take ownership of a human or system stop, which it could then end.
    if (paused && agent !== undefined && chain.status === 'paused' && chain.pausedBy !== 'session') {
      return { chainId: chain.chainId, status: chain.status, pausedBy: chain.pausedBy ?? null, note: 'the chain was paused already, and not by a session; your reason was not recorded' }
    }
    const cancelReview = chain.status === 'reviewing' && paused
    // P52: the review a person's pause cancelled opens again when they resume the chain.
    const reopenReview = !paused && agent === undefined && chain.status === 'paused' && chain.review?.outcome === 'cancelled' && chain.review?.reopenOnResume === true
    const cancelledReviewers = cancelReview
      ? chain.sessions.filter(session => session.role === 'reviewer' && (session.retiredAt === null || session.retiredAt === undefined)).map(session => session.sessionId)
      : []
    store.update(chain.chainId, record => {
      if (cancelReview) {
        const now = new Date().toISOString()
        record.review = { ...record.review, outcome: 'cancelled', cancelledAt: now, reopenOnResume: true }
        for (const session of record.sessions) {
          if (session.role === 'reviewer' && (session.retiredAt === null || session.retiredAt === undefined)) {
            session.retiredAt = now
            session.retireReason = 'review-cancelled'
          }
        }
      }
      if (paused) {
        record.status = 'paused'
        // GitHub #56: a session's own pause says why; the human sees it as a to-do with a resume button.
        record.pausedBy = agent === undefined ? 'manual' : 'session'
        record.pauseReason = said
        if (agent === undefined && hostError) record.lastError = hostError
      } else if (record.status === 'paused' || record.status === 'initializing') {
        record.status = 'active'
        record.pausedBy = null
        record.pauseReason = null
        record.lastError = null
      }
    })
    for (const sessionId of cancelledReviewers) {
      this.cancelAgent(sessionId, 'review cancelled')
      void this.archiveSession(sessionId)
    }
    if (cancelReview) {
      // P44: without a session the caller is a person (the pane, a Feishu card, /relay pause|resume).
      this.record(store, chain.chainId, { kind: 'review.cancelled', actor: agent?.session?.id ?? 'human', detail: { round: chain.review?.round ?? 1, reviewers: cancelledReviewers, reason: 'paused; it is reviewed again on resume' } })
    }
    this.record(store, chain.chainId, {
      kind: paused ? 'chain.paused' : 'chain.resumed',
      actor: agent?.session?.id ?? 'human',
      ...(said === null ? {} : { detail: { reason: said } }),
    })
    let reopened = false
    if (reopenReview) {
      store.update(chain.chainId, (record) => { if (record.review) record.review.reopenOnResume = false })
      const evidence = typeof chain.review.evidence === 'string' && chain.review.evidence.length > 0 ? chain.review.evidence : 'the review a pause cancelled, asked again on resume'
      try {
        // F04: the round opens now, as the caller expects; its code fingerprints are read without holding the event
        // loop (workContentAsync) and the reviewer starts once they are written (openReviewOnResume).
        const gate = this.finishGate({ chainId: chain.chainId })
        const asked = gate.refusal !== undefined ? gate.refusal : this.openReviewRound(gate.chain, gate.store, gate.document, gate.progress, 'host', evidence, undefined)
        reopened = asked?.ok === true && asked.status === 'reviewing'
        if (reopened) {
          this.record(store, chain.chainId, { kind: 'review.restarted', actor: 'host', detail: { round: asked.round, after: 'resume' } })
          void this.openReviewOnResume(chain.chainId, asked.round)
        } else this.warn(`the review of chain ${chain.chainId} a pause cancelled did not open again: ${asked?.message ?? asked?.code ?? 'refused'}; the chain goes on as active work`)
      } catch (error) {
        this.warn(`the review of chain ${chain.chainId} a pause cancelled did not open again: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (said !== null) store.appendProgress(chain.chainId, `- [${new Date().toISOString()}] ${agent.session.id} paused the chain: ${said}\n`)
    if (paused) this.clearChainTimers(chain)
    // M17: resuming the chain clears the cancelled-turn marker of every live session, the workers' too.
    if (!paused) {
      for (const entry of chain.sessions) {
        if (entry.retiredAt === null || entry.retiredAt === undefined) this.clearUserInterrupt(entry.sessionId, chain, store)
      }
    }
    try {
      if (paused) {
        // M18: a session's own pause stops its goal too, or the rounds go on against a paused chain. Paused as that
        // session, so the round driver does not cancel the turn that called relay_control.
        const head = this.headGoal(chain)
        if (head !== undefined && head.view.phase === 'active') {
          const pause = () => this.pauseGoalAsRelay(head.goals, head.agent, { id: head.view.id, revision: head.view.revision })
          const agents = this.ctx.get('agents')
          if (agent !== undefined && typeof agents?.withInitiator === 'function') agents.withInitiator(head.agent, pause)
          else pause()
          store.update(chain.chainId, record => { record.goalPausedByRelay = { sessionId: head.agent.id, goalId: head.view.id } })
          this.record(store, chain.chainId, { kind: 'goal.paused', actor: agent?.session?.id ?? 'host', detail: { sessionId: head.agent.id, goalId: head.view.id } })
        }
      } else if (!paused) {
        const current = store.readChain(chain.chainId)
        if (current?.status === 'active') this.releasePausedGoal(current, store, agent?.session?.id ?? 'host')
        // Resuming the chain is also the human's answer to a goal-owned
        // blocker; clear it now instead of waiting for an idle event that may
        // never arrive while the goal keeps the session busy.
        this.reconcileGoalBlocker(chain.chainId, store)
      }
    } catch (error) {
      this.warn(`could not sync the goal of chain ${chain.chainId}: ${error instanceof Error ? error.message : String(error)}`)
    }
    // The workers' goals follow the chain whoever paused or resumed it; a resume reaches them through restartSupervision.
    if (paused) this.syncWorkerGoals(chain, store)
    else {
      // Review of #120: what was reported during a review the human then cancelled reaches the head now.
      if (store.readChain(chain.chainId)?.status === 'active') this.tellHeldProblems(chain.chainId, store)
      if (!reopened) this.restartSupervision(chain.chainId, store)
    }
    if (!paused) this.pumpQueued?.()
    return { chainId: chain.chainId, status: store.readChain(chain.chainId)?.status ?? chain.status }
  }

  /**
   * Resume the goal the panel paused together with the chain.
   * The marker belongs to one pause: it is spent once the goal could be looked at, but it
   * waits while the session that owns the goal is not loaded, so a later evaluation of that
   * session still restores the goal.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {string} actor - who resumed the chain, for the audit.
   * @returns {void}
   */
  releasePausedGoal(chain, store, actor) {
    const marker = chain.goalPausedByRelay
    if (marker === null || marker === undefined) return
    try {
      const clear = () => store.update(chain.chainId, record => { record.goalPausedByRelay = null })
      if (chain.currentSessionId !== marker.sessionId) {
        clear()
        return
      }
      const agent = this.ctx.get('agents')?.get(marker.sessionId)
      // Not loaded: the marker waits for the session.
      if (agent === undefined) return
      const view = this.goalOf(agent)
      const goals = this.ctx.get('goals')
      const relayBlocked = view?.phase === 'blocked' && view.blockedReason?.code === 'relay-blocker'
      if (view === undefined || view.id !== marker.goalId || (view.phase !== 'paused' && !relayBlocked)
        || view.roundsStarted >= view.maxGoalRounds || typeof goals?.resume !== 'function') {
        clear()
        return
      }
      // H06: the marker stays until the resume went through; a refused one is tried again at the next evaluation.
      try {
        goals.resume(agent, { id: view.id, revision: view.revision })
      } catch (error) {
        this.scheduleEvaluate(agent.id, 2000)
        throw error
      }
      clear()
      this.record(store, chain.chainId, {
        kind: 'goal.resumed',
        actor,
        detail: { sessionId: agent.id, goalId: view.id },
      })
      // A resume arms the goal. A session that was already wrapping up
      // when the chain paused is still waiting for its handoff.
      if (this.isWrapping(chain)) this.holdGoal(chain, store, agent, 'wrapup')
    } catch (error) {
      this.warn(`could not sync the goal of chain ${chain.chainId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Hand off immediately, bypassing the pressure decision.
   * @param {{ agent?: object, chainId?: string }} input - handoff input.
   * @returns {Promise<object>} handoff result.
   */
  async handoffNow({ agent, chainId }) {
    const { chain, store } = this.resolveChain(agent, chainId)
    this.assertWriter(chain, agent)
    if (agent !== undefined && chain.status === 'paused') {
      throw new RelayError(RELAY_CODES.invalid, 'only a human can hand off a paused chain')
    }
    if (chain.status === 'reviewing' || chain.status === 'awaiting_acceptance' || chain.status === 'done' || chain.status === 'failed') {
      throw new RelayError(RELAY_CODES.invalid, `chain ${chain.chainId} is ${chain.status}; there is no work to hand off`)
    }
    // A finish is running its commands; the successor would land in a delivered chain.
    if (this.finishingChains.has(chain.chainId)) {
      throw new RelayError(RELAY_CODES.busy, `chain ${chain.chainId} is finishing; wait until it settles`)
    }
    const current = chain.currentSessionId === null ? undefined : this.ctx.get('agents')?.get(chain.currentSessionId)
    if (current === undefined) {
      throw new RelayError(RELAY_CODES.notFound, `the current session of ${chain.chainId} is not loaded; open it first`)
    }
    if (current.inbox?.nextTurn?.length > 0) {
      throw new RelayError(RELAY_CODES.busy, 'the current session has pending work in its queue; wait until it takes it up before handing off')
    }
    if (current.status === 'running') {
      throw new RelayError(RELAY_CODES.busy, 'the current session is running; wait until it is idle before handing off')
    }
    const entry = chain.sessions.find(session => session.sessionId === current.session.id)
    const freshness = this.handoffFreshness(chain, store, entry)
    if (!freshness.fresh) {
      // #4: a person who stopped the session and then asks for the handoff wants it to go on: the wrap-up and the handoff
      // after it are no longer held back.
      if (agent === undefined) this.clearUserInterrupt(current.session.id, chain, store)
      const stats = this.statsFor(current.session.id)
      if (stats.wrapupSentAt === 0) {
        await this.wrapup(chain, store, current)
        return {
          ok: false,
          code: 'handoff_not_ready',
          message: chain.status === 'paused'
            ? 'HANDOFF.md is stale or missing; the session was asked to wrap up. The chain is paused, so hand off again once the session is idle'
            : 'HANDOFF.md is stale or missing; the session was asked to wrap up and the handoff follows when it reports ready',
        }
      }
      const remaining = this.config.staleHandoffMinutes * 60_000 - (Date.now() - stats.wrapupSentAt)
      if (remaining > 0) {
        this.scheduleEvaluate(current.session.id, remaining)
        return {
          ok: false,
          code: 'handoff_not_ready',
          message: `HANDOFF.md is stale; the handoff retries in about ${Math.ceil(remaining / 1000)}s`,
        }
      }
    }
    return this.handoff(chain, current, 'manual', store, { stale: !freshness.fresh })
  }

  /**
   * The chain session entry for one calling agent.
   * @param {object} chain - chain record.
   * @param {object|undefined} agent - calling agent, when any.
   * @returns {object|undefined} session entry; undefined when no agent was given.
   */
  memberSession(chain, agent) {
    if (agent === undefined || agent === null) return undefined
    const sessionId = agent.session?.id
    const session = chain.sessions.find(entry => entry.sessionId === sessionId)
    if (session === undefined) {
      throw new RelayError(RELAY_CODES.notMember, `session ${sessionId ?? '(unknown)'} does not belong to chain ${chain.chainId}`)
    }
    if (session.retiredAt !== null && session.retiredAt !== undefined) {
      // GitHub #49: a human talking to a retired session still has the pane; the refusal says what is left there.
      throw new RelayError(RELAY_CODES.retired, `session ${sessionId} is retired; this chain is read-only for it (its current session is ${chain.currentSessionId ?? 'none'}). It may still propose verify commands, which wait for the human: relay_checkpoint with only features[].verify or commands (statusCheck, verifyFast, verifyFull); and pass the current session a note (relay_checkpoint with a note, alone or with those), what it learned for the chain since. Tell the human what else is left to them in the relay panel instead of retrying: pause or resume the chain on the 概览 tab (a pause lets the running turn finish, then nothing new starts until resumed; nothing stops a turn already running), change a feature's verify command, or verifyFull / verifyFast / statusCheck, on the 功能 tab, clear a blocker or pick one of its options on the 待办 tab`)
    }
    return session
  }

  /** Whether a session entry is a delegated worker. */
  isWorker(session) {
    return session !== undefined && session.parentSessionId !== null && session.parentSessionId !== undefined
  }

  /**
   * Refuse a write from a delegated worker.
   * @param {object} chain - chain record.
   * @param {object|undefined} agent - calling agent.
   * @returns {object|undefined} the calling session entry.
   */
  assertWriter(chain, agent) {
    const session = this.memberSession(chain, agent)
    if (session?.role === 'reviewer') {
      throw new RelayError('reviewer_read_only', 'the reviewer only judges the delivery; it cannot hand off, pause, finish, or delete a chain')
    }
    if (this.isWorker(session)) {
      throw new RelayError(RELAY_CODES.workerReadOnly, 'a delegated worker cannot hand off, pause, finish, or delete a chain')
    }
    return session
  }

  /**
   * Refuse a write from a session that is not a member, or is retired or a worker.
   * @param {object} chain - chain record.
   * @param {object|undefined} agent - calling agent.
   * @returns {object|undefined} the calling session entry.
   */
  assertChainHeadWriter(chain, agent) {
    const session = this.assertWriter(chain, agent)
    if (session !== undefined && chain.currentSessionId !== session.sessionId) {
      throw new RelayError(RELAY_CODES.notMember, 'only the chain\'s current session may do this')
    }
    return session
  }

  /**
   * Resolve the chain a call acts on.
   * @param {object|undefined} agent - calling agent, when any.
   * @param {string|undefined} chainId - explicit chain id, when given.
   * @returns {{ chain: object, store: ChainStore }} chain and store.
   */
  resolveChain(agent, chainId) {
    if (typeof chainId === 'string' && chainId.length > 0) {
      try {
        return this.findChain(chainId)
      } catch (error) {
        // A caller inside the chain can still act on it when the index has not
        // seen that workspace yet.
        const membership = agent === undefined ? undefined : this.locate(agent.session)
        if (membership !== undefined && membership.chain.chainId === chainId) return membership
        throw error
      }
    }
    const membership = agent === undefined ? undefined : this.locate(agent.session)
    if (membership === undefined) throw new RelayError(RELAY_CODES.notFound, 'this session does not belong to a chain')
    return membership
  }

  /** Record one successful compaction for a session and persist the count. */
  noteCompaction(sessionId, timestamp) {
    const stats = this.statsFor(sessionId)
    const known = this.members.get(sessionId)
    // A compaction can arrive before the first evaluation; start from the
    // durable count so a reload does not reset the budget.
    if (!stats.hydrated) {
      if (known !== undefined) {
        try {
          const chain = this.storeFor(known.truthDir).readChain(known.chainId)
          const recorded = chain?.sessions.find(session => session.sessionId === sessionId)?.compactions
          if (typeof recorded === 'number' && recorded > stats.compactions) stats.compactions = recorded
        } catch {
          /* the count restarts from this process */
        }
      }
      stats.hydrated = true
    }
    stats.compactions += 1
    if (known === undefined) return
    try {
      this.storeFor(known.truthDir).update(known.chainId, record => {
        const session = record.sessions.find(entry => entry.sessionId === sessionId)
        if (session !== undefined) {
          session.compactions = stats.compactions
          if (timestamp) session.lastCompaction = timestamp
        }
      })
    } catch (error) {
      this.warn(`could not persist the compaction count for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Evaluate one idle session and act when it is time to wrap up or hand off.
   * @param {object} agent - live agent.
   * @param {{ step?: boolean }} [when] - codex-relay: `step` is a tool-call boundary inside a turn, not
   *   the end of one; a wrap-up may go out there, an automatic continuation may not (the turn is still going).
   * @returns {Promise<void>} settles after any action.
   */
  async evaluate(agent, { step = false } = {}) {
    if (this.unloaded) return
    // DSH: a turn the user cancelled stays unmanaged until the human speaks
    // again; neither another nudge nor a wrap-up may follow the cancellation.
    if (this.stats.get(agent.id)?.userInterrupted === true) return
    // codex-relay: a step boundary is judged mid-turn on purpose; a background worker stays `running` through it (L42).
    if (!step && agent.status !== 'idle') return
    if (this.busyAgents.has(agent.id)) return
    if (inboxHolds(agent)) {
      if (!step) this.startLeftInbox(agent)
      return
    }
    const membership = this.locate(agent.session)
    if (membership === undefined) return
    const { store } = membership
    let { chain } = membership
    // H15: a chain another DSH on this computer drives is only read here.
    if (!this.claims.claim(chain.chainId)) return
    const entry = chain.sessions.find(session => session.sessionId === agent.id)
    if (entry === undefined) return
    // #116 9.1 (GitHub #117): a merged group's cleanup waited for this review at work in its worktree: it goes on now.
    if (!step && entry.role === 'reviewer' && typeof entry.reviewCwd === 'string' && chain.mode === 'cluster' && !this.busyChains.has(chain.chainId)) {
      await this.lookAfterGroups(chain, store)
    }
    if (this.isUserInterrupted(chain, agent.id)) return
    // A tampered chain stands still until a human decides; nothing is evaluated on it.
    if (this.guard.tamperOf(chain.chainId) !== null) return
    // GitHub #82 E-F10: what a human answered while this session could not be told comes first.
    if (!step && this.deliverUntold(chain, store, agent)) return
    // #127: the check after a merge may wait for what this session just did (an install, a commit).
    if (chain.mergeCheck != null) this.startMergeCheck(chain.chainId)

    // A delegated worker only supervises its own phase; the chain head owns handoff.
    if (this.isWorker(entry)) {
      // Whatever the chain's status: a worker of a paused or finished chain still has to be reconciled, and
      // a worker loaded after the change was made is only reached here. `chain` was read a moment ago.
      this.syncWorkerGoal(chain, store, entry)
      this.hydrateContinues(store, chain.chainId, entry.sessionId, this.statsFor(agent.id), true)
      await this.evaluateWorker(chain, store, entry, agent, { step })
      if (!step) {
        if (this.statsFor(agent.id).returning === true) this.returnWorker(store.readChain(chain.chainId) ?? chain, store, entry, agent)
        else this.retireIdleWorker(store.readChain(chain.chainId) ?? chain, store, entry)
      }
      // K13: a session that brought its branch into the workspace with git itself (as K26 adopts at finish) shows as
      // merged as soon as its worker stops, and its worktree is cleaned up like one merged from the panel.
      if (!step && Array.isArray(chain.launchPlan?.results) && chain.launchPlan.results.some(item => item.launched === true && item.worktree !== undefined && item.merge?.status !== 'merged')) {
        await this.adoptMergedBranches(store.readChain(chain.chainId) ?? chain, store)
      }
      const plan = (store.readChain(chain.chainId) ?? chain).launchPlan
      const merged = Array.isArray(plan?.results) && plan.results.some(item => item.merge?.status === 'merged' && item.merge.cleaned !== true)
      // codex-relay: not at a step. The worker's tool result waits for this evaluation, and the git work is the idle path's.
      if (merged && !step && !this.busyChains.has(chain.chainId)) {
        this.busyChains.add(chain.chainId, 'cleaning up merged groups')
        try {
          await this.settleMergedGroups(store.readChain(chain.chainId) ?? chain, store)
        } finally {
          this.busyChains.delete(chain.chainId)
        }
      }
      return
    }
    if (entry.role === 'reviewer') {
      if (!step) this.lookAfterReviewer(chain, store, entry, agent)
      return
    }
    if (chain.currentSessionId !== agent.id) return
    // An existing active chain from an older version (or whose goal creation
    // failed once) gets its native goal back on the next evaluation.
    if (chain.status === 'active' && entry.goalId === undefined && this.ctx.get('workingDirectory') !== undefined) {
      this.ensureHeadGoal(store.readChain(chain.chainId) ?? chain, store, agent)
    }

    // A finish is running the verify commands; it owns the chain until it settles.
    if (this.finishingChains.has(chain.chainId)) return
    // Review of 1.15.0 (H04 3): groups are being merged for a feature of the head's, its goal paused meanwhile; this idle
    // evaluation would resume that goal under the merge. The merge resumes it and tells the head; judged again after.
    if (this.dependentMerges.has(chain.chainId)) {
      this.scheduleEvaluate(agent.id, 2000)
      return
    }
    // K24: another operation holds the chain (a worker's successor opening, a merged group's cleanup): a handoff
    // decided now would be refused and lost until the session's next idle. Judge again in a moment instead.
    if (this.busyChains.has(chain.chainId)) {
      // K22: a hold that outlasts any operation is reported once, with what frees it.
      if (this.busyChains.heldMinutes(chain.chainId) >= BUSY_STUCK_MINUTES && !this.busyChains.reported.has(chain.chainId)) {
        this.busyChains.reported.add(chain.chainId)
        const minutes = this.busyChains.heldMinutes(chain.chainId)
        this.warn(`chain ${chain.chainId} has been held by one operation for ${minutes} minutes (${this.busyChains.labelOf(chain.chainId)}); handoffs and merges wait for it. If nothing of it moves, restarting DSH frees it, and cuts off what the other chains are running`)
        this.record(store, chain.chainId, { kind: 'chain.busy-stuck', actor: 'host', detail: { minutes, by: this.busyChains.labelOf(chain.chainId) } })
      }
      this.scheduleEvaluate(agent.id, 2000)
      return
    }

    // A half-finished handoff is reconciled before any policy decision.
    this.reconcilePendingHandoff(chain, store)
    const reconciled = store.readChain(chain.chainId)
    if (reconciled === undefined) return
    chain = reconciled
    // Resolving a leftover handoff can move the chain head; the old one must stop.
    if (chain.currentSessionId !== agent.id) return
    // H02: a head that only waits stops its goal before anything here awaits: the round driver starts the next round
    // within milliseconds of the idle. A head wrapping up, reporting ready or out of rounds is the handoff's.
    const mayWait = () => !step && chain.status === 'active' && !this.isWrapping(chain) && this.statsFor(agent.id).ready !== true
      && !this.finishingChains.has(chain.chainId) && (chain.pendingHandoff === null || chain.pendingHandoff === undefined) && !this.goalOutOfRounds(agent)
    let waits = mayWait() && this.holdIdleHead(chain, store, agent)
    // GitHub #113: a group the head merged with git shows as merged when it goes idle (a checkpoint, a wrap-up), not only
    // at the finish, and its worktree is cleaned up then.
    if (chain.mode === 'cluster' && !step) {
      await this.lookAfterGroups(chain, store)
      chain = store.readChain(chain.chainId) ?? chain
      // A merge may have brought the head work.
      waits = mayWait() && this.holdIdleHead(chain, store, agent)
      // GitHub #124 6.3: that is git work: meanwhile another evaluation may have handed
      // the chain off, or be at it, and the head's next turn may have started.
      if (chain.currentSessionId !== agent.id || this.busyAgents.has(agent.id) || agent.status !== 'idle') return
      if (this.busyChains.has(chain.chainId)) {
        this.scheduleEvaluate(agent.id, 2000)
        return
      }
    }

    // Goal state is synced before the handoff policy: a blocked goal means the
    // session will not continue on its own, and that must reach the chain even
    // when automatic handoff is off. The record may have just been rewritten.
    // A goal that only used up its own round budget is a budget fact, not a
    // question for a human: this session cannot be given more rounds, so hand
    // the chain to a successor with a fresh goal instead of parking it behind an
    // external blocker. Checked here, before the status test below, so a chain
    // already parked by that blocker is still handed over.
    // H02: DSH has no goals.reserve; this guard ran on it alone and never held. With automatic handoff off, or while a
    // person talks to the head, or while it waits on a blocker of its own, nothing hands it off; with it off the human is
    // told how to go on. A blocker that only mirrors the blocked goal (an older version's) does not hold the handoff.
    if (this.goalOutOfRounds(agent) && (!this.config.autoHandoff || agent.status !== 'idle'
        || (!isGoalOwnedBlocker(chain.blocker) && (chain.status !== 'active' || chain.blocker)))) {
      if (!this.config.autoHandoff && chain.status === 'active' && !chain.blocker) this.syncGoalBlocker(chain, store, agent)
      return
    }
    if (this.goalOutOfRounds(agent)) {
      await this.handoffOutOfRounds(chain, store, agent)
      return
    }
    if (this.syncGoalBlocker(chain, store, agent)) return
    const refreshed = store.readChain(chain.chainId)
    if (refreshed === undefined) return
    chain = refreshed
    // Whatever path changed the chain's status, the head going idle reconciles every worker's goal. GitHub #124 6.2: of a
    // single chain too: it delegates as well, and what a relayd before this one had queued is taken up here.
    // N09: not at a step boundary of the head's turn: that read the chain and its list twice per step for nothing new
    // (a worker's own nudges run on its own timer; checkpoints, pauses and handoffs sync the workers themselves).
    if (!step) this.syncWorkerGoals(chain, store)
    // GitHub #108: a planning session near its context limit is wrapped up and handed off like any head; the steps for
    // a chain at work (goals, groups, the finish) are not its.
    const planning = chain.status === 'planning'
    if (chain.status !== 'active' && chain.status !== 'initializing' && !planning) {
      // A goal cannot be paused before its session is loaded; do it the first
      // time that session reports idle, or a blocked chain keeps getting rounds.
      if (chain.status === 'paused' && (chain.pausedBy === 'blocker' || chain.pausedBy === 'blocked')) {
        this.pauseHeadGoalForBlock(chain, store, chain.pausedBy === 'blocker' && chain.blocker != null ? 'blocker' : 'blocked')
      }
      // A review or a delivery holds the goal too: a finish on an unloaded head could not
      // pause it, and a goal round would only reach a chain that refuses work.
      if (chain.status === 'reviewing' || chain.status === 'awaiting_acceptance') {
        this.pauseHeadGoalForBlock(chain, store, chain.status === 'reviewing' ? 'review' : 'acceptance')
      }
      // The same for a chain finished while its head was unloaded: its goal must end here.
      if (chain.status === 'done') this.completeChainGoal(chain, store)
      return
    }
    // H02: the goal a waiting head paused stays paused until a later look finds it work.
    if (!planning && !waits && !(step && chain.goalPausedByRelay?.why === 'idle')) {
      this.releasePausedGoal(chain, store, 'system')
      // H07: a goal the round driver stopped (a model error, max-tokens, a person who stopped it and spoke again) goes on.
      const view = this.goalOf(agent)
      // H07: a goal the head marked complete with features still open is rebuilt (an external blocker holds it first).
      const open = (store.readFeatures(chain.chainId)?.features ?? []).filter(feature => feature.passes !== true)
      const stopped = view !== undefined && view.id === entry.goalId
        && ((chain.blocker?.kind !== 'external' && this.rebuildCompletedGoal(chain, store, agent, entry, view, { open }))
          || this.resumeStoppedGoal(chain, store, agent, view, { blocked: chain.blocker?.kind === 'external' }))
      // Before the group release: that starts a background launch, which marks the chain busy and would make the re-arm give up.
      if (!stopped) this.rearmGoal(chain, store, agent, entry)
    }
    // A head that went idle with nothing left in the way of its finish (a coverage accepted, a refusal it waited out,
    // which no message told it of) is told once for this state of the features, so it does not wait for ever.
    if (!planning && !step && (chain.wrapupAt === null || chain.wrapupAt === undefined)) {
      await this.nudgeIdleFinish(chain, store, agent)
      // DSH #6 L5: that may take git work of seconds: a pause, a handoff or the head's next turn may have come meanwhile.
      if (this.unloaded) return
      chain = store.readChain(chain.chainId) ?? chain
      if (!['active', 'initializing'].includes(chain.status) || chain.currentSessionId !== agent.id || this.busyAgents.has(agent.id) || agent.status !== 'idle') return
      if (this.busyChains.has(chain.chainId)) {
        this.scheduleEvaluate(agent.id, 2000)
        return
      }
    }
    try {
      await this.decideHandoff(chain, store, agent, entry, { step, planning })
    } finally {
      // A restart, or features marked passing by editing the file, still releases waiting groups. GitHub #124 6.1: after
      // the decision: either marks the chain busy, and the handoff decided next to it was refused and never judged again.
      if (!planning) {
        this.releaseWaitingGroups(store.readChain(chain.chainId))
        if (!step) void this.mergeForDependents(chain.chainId)
      }
    }
  }

  /**
   * The part of an evaluation that decides on the head itself: a wrap-up, a handoff, or a prompt to go on.
   * @param {object} chain - chain record, just read.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object} agent - the live head.
   * @param {object} entry - its session entry.
   * @param {{ step: boolean, planning: boolean }} state - how `evaluate` found it.
   * @returns {Promise<void>} settles after any action.
   */
  async decideHandoff(chain, store, agent, entry, { step, planning }) {
    // A wrap-up that was already sent (a manual handoff on a stale brief, or the
    // switch turned off mid-wrap-up) holds the goal, so it must still reach its handoff.
    // Only a wrap-up that was actually sent passes: a model-reported `ready` alone must not re-enable the automatic policy.
    const manualOnly = !this.config.autoHandoff && chain.wrapupAt == null

    const stats = this.statsFor(agent.id)
    // Compaction counts live in memory; the chain record is the only value that
    // survives a plugin reload or Host restart.
    if (!stats.hydrated) {
      const recorded = chain.sessions.find(session => session.sessionId === agent.id)?.compactions
      if (typeof recorded === 'number' && recorded > stats.compactions) stats.compactions = recorded
      if (chain.wrapupAt !== null && chain.wrapupAt !== undefined) {
        const at = Date.parse(chain.wrapupAt)
        // A timestamp in the future (clock skew) would stall both deadlines.
        if (Number.isFinite(at)) stats.wrapupSentAt = Math.min(at, Date.now())
      }
      if (chain.readySessionId === agent.id && typeof chain.readyAt === 'string') stats.ready = true
      this.hydrateContinues(store, chain.chainId, agent.id, stats, false)
      stats.hydrated = true
      // A reload in the middle of a wrap-up must still hit the deadline.
      this.scheduleWrapupDeadline(agent)
    }
    // H17: a head that reported ready mid-turn is handed off at the idle that ends the turn (handOff below); its goal is
    // held now, cooldown or not, so no round starts on it in between.
    if (step && stats.ready && !manualOnly && stats.handoffHeld !== true && this.holdGoal(chain, store, agent, 'handoff')) stats.handoffHeld = true
    const now = Date.now()
    const wait = this.config.cooldownMs - (now - stats.lastEvaluatedAt)
    if (wait > 0) {
      // Do not drop a cooled-down check: run it when the window opens instead.
      this.scheduleEvaluate(agent.id, wait, step)
      return
    }
    stats.lastEvaluatedAt = now

    if (manualOnly) {
      if (!step && !planning && agent.status === 'idle') this.remindMappingReview(chain, agent, stats)
      return
    }
    const pressure = this.pressure(agent.session)
    if (pressure.ratio > stats.peakRatio) stats.peakRatio = pressure.ratio
    const freshness = this.handoffFreshness(chain, store, entry)

    // H17 (drive-14): a step boundary falls inside a batch of tool calls; a handoff there cancels the rest of the batch (a
    // git commit sent with relay_checkpoint ready). A step only sends the wrap-up; the handoff waits for the idle that
    // ends the turn. The handoff names the background jobs the head leaves running (handoff, runningJobsOf).
    const handOff = async (reason, detail) => {
      if (step) {
        // The goal waits with the handoff: no round starts on this head once its turn ends (handoff takes the hold over).
        if (this.holdGoal(chain, store, agent, 'handoff')) stats.handoffHeld = true
        return
      }
      this.record(store, chain.chainId, { kind: 'supervisor.decision', actor: 'system', detail: { action: 'handoff', reason, ...detail } })
      await this.handoff(chain, agent, reason, store, { stale: !freshness.fresh })
    }
    this.busyAgents.add(agent.id)
    try {
      if (stats.compactions >= this.config.hardCompactions) {
        if (!freshness.fresh) {
          const graceElapsed = stats.wrapupSentAt !== 0
            && now - stats.wrapupSentAt >= this.config.staleHandoffMinutes * 60_000
          if (!graceElapsed) {
            // Compactions force a handoff, but a stale brief means the next
            // session would start blind: wrap up first and give it the grace.
            if (stats.wrapupSentAt === 0) {
              this.record(store, chain.chainId, {
                kind: 'supervisor.decision',
                actor: 'system',
                detail: { action: 'wrapup', by: 'stale-handoff', ratio: Number(pressure.ratio.toFixed(3)) },
              })
              await this.wrapup(chain, store, agent, { step })
              this.scheduleEvaluate(agent.id, this.config.staleHandoffMinutes * 60_000)
            } else {
              this.scheduleEvaluate(agent.id, this.config.staleHandoffMinutes * 60_000 - (now - stats.wrapupSentAt))
            }
            return
          }
        }
        await handOff('compactions', { compactions: stats.compactions, ratio: Number(pressure.ratio.toFixed(3)) })
        return
      }
      if (stats.wrapupSentAt === 0) {
        // A session may wrap itself up without the supervisor's prompt (the
        // model sets ready when its own plan says the work is handed off);
        // that is an explicit handoff signal, not a no-op.
        if (stats.ready) {
          await handOff('checkpoint', { ratio: Number(pressure.ratio.toFixed(3)) })
          return
        }
        // wrapupRatio starts the wrap-up with half the window still available;
        // handoffRatio only forces a handoff once the wrap-up was already sent.
        const byPressure = pressure.ratio >= pressure.wrapupRatio
        const byCompaction = stats.compactions >= this.config.handoffAfterCompactions
          && pressure.ratio >= this.config.compactedRatioFloor
        if (byPressure || byCompaction) {
          this.record(store, chain.chainId, {
            kind: 'supervisor.decision',
            actor: 'system',
            detail: { action: 'wrapup', by: byPressure ? 'pressure' : 'compaction', ratio: Number(pressure.ratio.toFixed(3)) },
          })
          await this.wrapup(chain, store, agent, { step })
          return
        }
        // codex-relay: only at the end of a turn; mid-turn the session is still working.
        // A planning session waits for the human between turns: nothing continues it on its own.
        if (!step && !planning) this.remindMappingReview(chain, agent, stats)
        return
      }
      const timedOut = now - stats.wrapupSentAt >= this.config.wrapupTimeoutMinutes * 60_000
      const stale = !freshness.fresh
      // GitHub #73: a session holding a relay_lock is in the middle of heavy work (a deploy, a full run): its brief is not
      // judged stale under it; the lease bounds the wait, and wrapupTimeoutMinutes still hands off. Its grace starts again
      // when the lock goes, so the brief can be written after the heavy work.
      const graceMs = this.config.staleHandoffMinutes * 60_000
      const held = stale ? this.locks.status(chain.chainId).filter(lock => lock.holder === agent.session.id) : []
      const locked = held.length > 0
      if (locked) {
        if (stats.staleLocked !== true) this.record(store, chain.chainId, { kind: 'supervisor.decision', actor: 'system', detail: { action: 'stale-deferred', by: 'lock', locks: held.map(lock => lock.name) } })
        stats.staleLocked = true
        stats.staleLockSeenAt = now
      } else if (stats.staleLocked === true) {
        // GitHub #80: from when the release is seen, so the grace is never shorter than staleHandoffMinutes.
        stats.staleLocked = false
        stats.staleLockSeenAt = now
        this.scheduleEvaluate(agent.id, graceMs)
      }
      const staleSince = Math.max(stats.wrapupSentAt, stats.staleLockSeenAt ?? 0)
      const staleGrace = stale && !locked && now - staleSince >= graceMs
      // A stale brief suppresses the pressure trigger until its grace passes;
      // ready and timeout are stronger signals and keep their meaning.
      const ratioTrigger = pressure.ratio >= pressure.handoffRatio && (!stale || staleGrace)
      if (stats.ready || ratioTrigger || timedOut || staleGrace) {
        const reason = stats.ready ? 'checkpoint' : timedOut ? 'timeout' : staleGrace ? 'stale' : 'pressure'
        await handOff(reason, { ratio: Number(pressure.ratio.toFixed(3)) })
        return
      }
      // Keep a re-check attached for whichever deadline comes first, so a
      // wrapped-up session never waits for an idle event that will not come.
      const wrapRemaining = this.config.wrapupTimeoutMinutes * 60_000 - (now - stats.wrapupSentAt)
      // GitHub #82 E-F12: from when the grace started (a lock released restarts it); under a lock, none (the lease bounds it).
      // Under a lock: when its lease ends, if no event comes before (the session idle all the while).
      const leaseRemaining = locked ? Math.min(...held.map(lock => Date.parse(lock.expiresAt) - now).filter(Number.isFinite)) + 1000 : Number.POSITIVE_INFINITY
      const staleRemaining = stale && !locked
        ? graceMs - (now - staleSince)
        : leaseRemaining
      this.scheduleEvaluate(agent.id, Math.max(1000, Math.min(wrapRemaining, staleRemaining)))
    } catch (error) {
      this.warn(`evaluate failed for ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
      // GitHub #124 6.1: refused because another operation took the chain meanwhile: judged again once it is done.
      if (this.busyChains.has(chain.chainId)) this.scheduleEvaluate(agent.id, 2000)
    } finally {
      this.busyAgents.delete(agent.id)
    }
  }

  /**
   * Whether the handoff brief was written by the session that is retiring.
   * A brief without a state block is missing; one whose content is still what
   * this session was handed belongs to an earlier session.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object|undefined} entry - the retiring session entry.
   * @returns {{ fresh: boolean, reason?: string }} freshness.
   */
  handoffFreshness(chain, store, entry) {
    let text = ''
    try {
      text = store.readHandoff(chain.chainId)
    } catch {
      text = ''
    }
    if (!/<!--\s*relay:state\s*-->/.test(text)) return { fresh: false, reason: 'missing' }
    // The session rewrote the brief when its content differs from what the
    // session was given. A file time cannot say that: a checkout, a stash, or a
    // copied workspace touches the file without anyone rewriting it.
    if (typeof entry?.handoffHashAtJoin === 'string') {
      if (handoffHash(text) === entry.handoffHashAtJoin) return { fresh: false, reason: 'stale' }
      // OPT20: rewritten, but the next session needs the next action and how to check the work.
      const document = store.readFeatures(chain.chainId)
      const allPass = (document?.features?.length ?? 0) > 0 && document.features.every(feature => feature.passes === true)
      const lacks = stateBlockLacks(text, allPass, chain.status === 'planning')
      return lacks.length > 0 ? { fresh: false, reason: 'incomplete', lacks } : { fresh: true }
    }
    // Sessions that joined before the fingerprint was recorded keep the time rule.
    let mtime = 0
    try {
      mtime = statSync(store.paths(chain.chainId).handoff).mtimeMs
    } catch {
      mtime = 0
    }
    const joined = typeof entry?.joinedAt === 'string' ? Date.parse(entry.joinedAt) : Number.NaN
    if (Number.isFinite(joined) && mtime > 0 && mtime < joined - HANDOFF_MTIME_SLACK_MS) return { fresh: false, reason: 'stale' }
    return { fresh: true }
  }

  /**
   * Resolve a leftover `pendingHandoff` from a failed handoff.
   * When the created session is already a chain member it becomes the current
   * session; otherwise the pending record is dropped so the next handoff starts
   * clean instead of leaving an orphan session in play.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @returns {void}
   */
  reconcilePendingHandoff(chain, store) {
    const pending = chain.pendingHandoff
    if (pending === null || pending === undefined || typeof pending.sessionId !== 'string') return
    // GitHub #82 E-F7: a handoff still under way holds the chain; its successor joins the chain when it is done.
    if (this.busyChains.has(chain.chainId)) return
    const sessionId = pending.sessionId
    let live
    try {
      live = this.ctx.get('agents')?.get(sessionId)
    } catch {
      live = undefined
    }
    const entry = chain.sessions.find(session => session.sessionId === sessionId)
    // DSH #6 L8: one only listed for its tool policy never took the chain over (no brief): not the head, and off the list.
    if (live !== undefined && entry !== undefined && entry.provisional !== true) {
      store.update(chain.chainId, record => {
        record.currentSessionId = sessionId
        record.pendingHandoff = null
        // Recover ownership, not permission to start a new turn.
        if (record.status === 'paused' && record.pausedBy !== 'handoff-failed') return
        record.status = 'active'
        record.pausedBy = null
        record.lastError = null
      })
      this.syncWorkerGoals(chain, store)
      this.record(store, chain.chainId, { kind: 'handoff.recovered', actor: 'system', detail: { sessionId } })
      return
    }
    store.update(chain.chainId, record => {
      record.pendingHandoff = null
      record.sessions = record.sessions.filter(session => session.sessionId !== sessionId || session.provisional !== true)
    })
    if (entry?.provisional === true) this.members.delete(sessionId)
    this.record(store, chain.chainId, { kind: 'handoff.abandoned', actor: 'system', detail: { sessionId } })
    // GitHub #82 E-F7: a successor opened before the handoff broke off belongs to no chain: it is let go, not left running.
    // H17 (drive-27): DSH has no sessionController.discard; its turn is cancelled and its goal paused.
    if (live !== undefined) this.stopSuccessor(store, chain.chainId, sessionId, 'the successor of an abandoned handoff')
  }

  /**
   * H17 (drive-27): stop a successor a handoff opened that did not become the head: its turn cancelled (with the brief
   * still in its inbox) and its goal paused, so it does nothing on its own, a restart included.
   * @param {import('./chain-store.js').ChainStore} store - the chain's store.
   * @param {string} chainId - the chain.
   * @param {string} sessionId - the successor.
   * @param {string} why - recorded with it.
   * @returns {void}
   */
  stopSuccessor(store, chainId, sessionId, why) {
    this.stoppedSuccessors ??= new Set()
    this.stoppedSuccessors.add(sessionId)
    const agent = this.ctx.get('agents')?.get?.(sessionId)
    if (agent === undefined) return
    this.cancelAgent(agent, `relay: ${why}`)
    const view = this.goalOf(agent)
    let goal = view === undefined ? 'none' : view.phase
    if (view !== undefined && view.phase === 'active') {
      try {
        this.ctx.get('goals').pause(agent, { id: view.id, revision: view.revision })
        goal = 'paused'
      } catch (error) {
        this.warn(`could not pause the goal of ${sessionId}, the successor of a failed handoff: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    try {
      this.record(store, chainId, { kind: 'handoff.successor-stopped', actor: 'system', detail: { sessionId, why: why.slice(0, 300), goal } })
    } catch (error) {
      this.warn(`could not record that ${sessionId} was stopped: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * H17 (drive-19): the background jobs a session owns that still run.
   * @param {string} sessionId - the owner.
   * @returns {Array<object>} their views (id, kind, label, status, output); empty without a jobs service.
   */
  runningJobsOf(sessionId) {
    let listed = []
    try {
      listed = this.ctx.get('jobs')?.list?.(sessionId) ?? []
    } catch (error) {
      this.warn(`could not list the background jobs of ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      return []
    }
    return listed.filter(job => job?.owner === sessionId && (job.status === 'running' || job.status === 'stopping'))
  }

  /**
   * GitHub #27: a mapping review round a restart interrupted: tell the idle head the one step that reopens it, once.
   * Continuing the head otherwise is the host's goal rounds' (DSH 0.3 goal-round-driver); the plugin keeps no nudge
   * loop of its own (R08a: its nudge fallback for hosts without goals is gone).
   * @param {object} chain - chain record.
   * @param {object} agent - live chain head.
   * @param {object} stats - its supervisor state.
   * @returns {void}
   */
  remindMappingReview(chain, agent, stats) {
    if (this.isUserInterrupted(chain, agent.id)) return
    if (agent.inbox?.nextTurn?.length > 0 || chain.pendingHandoff) return
    if (chain.mappingReview?.status === 'running' && !this.mappingRuns.has(chain.chainId) && this.fingerprints.get(chain.chainId) === undefined && !stats.mappingNudged) {
      stats.mappingNudged = true
      try {
        this.notifyAgent(agent, `<relay_mapping_review>\nChain ${chain.chainId}: the mapping review (round ${chain.mappingReview.round}) was interrupted by a restart. ${chain.status === 'planning' ? 'Call relay_propose again' : 'Call relay_checkpoint again'} to run it again; do not start building before the list is frozen.\n</relay_mapping_review>`)
      } catch (error) {
        this.warn(`could not tell ${agent.session?.id} to reopen the mapping review: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  /**
   * The feature the head would go on with: not passing, not a worker's, not waiting on a human, a group, another
   * feature or a merge. Undefined when the head has nothing of its own to do.
   * @param {object} chain - chain record.
   * @param {{ features: Array<object> }} document - its features.
   * @returns {object|undefined} the feature, highest priority first.
   */
  nextHeadFeature(chain, document) {
    // codex-relay: a waiting group's features are unassigned too, but not the head's: the group opens by itself later.
    const waiting = new Set((chain.launchPlan?.results ?? [])
      .filter(result => result.waiting === true)
      .flatMap(result => chain.launchPlan.groups?.find(group => group.id === result.id)?.features ?? []))
    // L45: a feature still waiting on another is not one to continue with; nudged anyway, the session can only
    // say it waits, and each nudge spends the budget that ends in a blocker.
    const passing = new Set(document.features.filter(feature => feature.passes === true).map(feature => feature.id))
    const held = this.heldForHuman(chain, document)
    const putOff = chain.holds ?? {}
    // GitHub #114: nor one of a worktree group whose worktree another worker is at work in.
    const occupied = this.occupiedWorktreeFeatures(chain, document)
    // GitHub #124 6.5: a list frozen before such a dependsOn was refused: what can never be met is not waited for.
    const never = neverMet(document.features)
    return document.features
      .filter(feature => !feature.passes && (feature.assignedSessionId === null || feature.assignedSessionId === undefined) && !waiting.has(feature.id) && !held.has(feature.id) && !occupied.has(feature.id) && putOff[feature.id] === undefined
        // GitHub #95/#96: a feature waiting in the delegation queue is a worker's, and a held pass is the plugin's to run again.
        && !(chain.delegationQueue ?? []).some(entry => entry.features.includes(feature.id)) && chain.heldPasses?.[feature.id] === undefined
        && (feature.dependsOn ?? []).every(id => passing.has(id) || never(feature.id, id))
        // GitHub #123: nor one whose code is still on a group's branch: it is told once that is merged. F08: waited
        // for even with autoMergeOnFinish off (only the automatic merge is off then; a human merges in the panel).
        && this.unmergedGroupsOf(chain, feature).length === 0)
      .sort((a, b) => Number(a.priority ?? 0) - Number(b.priority ?? 0))[0]
  }

  /**
   * H02: what an active head with nothing of its own to do waits for, or null when it has work (or waits for nothing
   * anyone will bring). Its goal would otherwise spend round after round on saying it waits.
   * @param {object} chain - chain record, just read.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @returns {'decision'|'coverage'|'merge-check'|'approval'|'lock'|'workers'|null} the wait.
   */
  headWaitsFor(chain, store) {
    if (chain.status !== 'active') return null
    const blocker = chain.blocker
    if (blocker !== null && blocker !== undefined && blocker.who === 'human') return 'decision'
    const document = store.readFeatures(chain.chainId)
    if (document === undefined || document.features.length === 0) return null
    const open = document.features.filter(feature => feature.passes !== true)
    if (open.length === 0) {
      if (this.config.requireHumanAcceptedCoverage && document.features.some(feature => feature.coverage !== 'full' && !coverageAccepted(feature))) return 'coverage'
      // claude-longtask-relay #127 2: the finish waits for the check after a merge; one that waits for an install or a commit is the head's to end.
      return this.mergeCheckView(chain)?.waiting === null ? 'merge-check' : null
    }
    // GitHub #127 9: standing in line for a lock, it hears when the lock is its own.
    if (this.waitsForLock(chain, store, chain.currentSessionId)) return 'lock'
    if (this.nextHeadFeature(chain, document) !== undefined) return null
    const held = this.heldForHuman(chain, document)
    if (open.some(feature => held.has(feature.id))) return 'approval'
    const live = new Set((chain.sessions ?? []).filter(entry => entry.retiredAt === null || entry.retiredAt === undefined).map(entry => entry.sessionId))
    const waitingGroups = new Set((chain.launchPlan?.results ?? []).filter(result => result.waiting === true)
      .flatMap(result => chain.launchPlan.groups?.find(group => group.id === result.id)?.features ?? []))
    const brought = open.some(feature => live.has(feature.assignedSessionId) || waitingGroups.has(feature.id)
      || (chain.delegationQueue ?? []).some(entry => entry.features.includes(feature.id)) || chain.heldPasses?.[feature.id] !== undefined || chain.holds?.[feature.id] !== undefined
      // F08: code still on an unmerged worktree group's branch is brought by the merge (automatic, or a human's in the
      // panel when autoMergeOnFinish is off): the idle head waits for it rather than spending goal rounds on it.
      || this.unmergedGroupsOf(chain, feature).length > 0)
    return brought ? 'workers' : null
  }

  /**
   * H02: pause the goal of a head that only waits (headWaitsFor); the plugin's next idle look at it, once a worker
   * reports, a human approves, decides or accepts, finds work and releases it (releasePausedGoal). Paused as the head
   * itself, so the round driver does not cancel a round that just started as a person's interruption.
   * @param {object} chain - chain record, just read.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object} agent - the live, idle head.
   * @returns {boolean} whether the head waits (its goal is then paused or left alone).
   */
  holdIdleHead(chain, store, agent) {
    const why = this.headWaitsFor(chain, store)
    if (why === null) return false
    const view = this.goalOf(agent)
    const goals = this.ctx.get('goals')
    if (view === undefined || view.phase !== 'active' || view.activation !== 'armed' || typeof goals?.pause !== 'function') return true
    const ref = { id: view.id, revision: view.revision }
    const agents = this.ctx.get('agents')
    try {
      if (typeof agents?.withInitiator === 'function') agents.withInitiator(agent, () => goals.pause(agent, ref))
      else goals.pause(agent, ref)
    } catch (error) {
      this.warn(`could not pause the goal of waiting head ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
      this.scheduleEvaluate(agent.id, 2000)
      return true
    }
    store.update(chain.chainId, record => { record.goalPausedByRelay = { sessionId: agent.id, goalId: view.id, why: 'idle' } })
    this.record(store, chain.chainId, { kind: 'goal.paused', actor: 'system', detail: { sessionId: agent.id, goalId: view.id, why: `waits-${why}` } })
    return true
  }

  /**
   * Pressure supervision for a delegated worker: ask it to wrap up and take its
   * unfinished features back to the chain instead of letting it compact.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object} entry - the worker's session entry.
   * @param {object} agent - live worker.
   * @returns {Promise<void>} settles after any action.
   */
  async evaluateWorker(chain, store, entry, agent, { step = false } = {}) {
    if (this.unloaded) return
    if (chain.status !== 'active' && chain.status !== 'initializing') return
    const stats = this.statsFor(agent.id)
    const now = Date.now()
    const wait = this.config.cooldownMs - (now - stats.lastEvaluatedAt)
    if (wait > 0) {
      // H06: a worker in one long turn has no idle event to come back on: the check runs when the window opens.
      if (stats.wrapupSentAt === 0) this.scheduleEvaluate(agent.id, wait, step)
      return
    }
    stats.lastEvaluatedAt = now
    if (stats.wrapupSentAt !== 0) {
      // GitHub #126 5: it may finish a feature that only needs its verification, up to the line a head hands off at.
      if (stats.returning === true && stats.stopSent !== true && agent.status !== 'idle' && this.pressure(agent.session).ratio >= this.config.handoffRatio) {
        stats.stopSent = true
        try { agent.steer(relayMessage(renderWorkerStopNotice())) } catch (error) { this.warn(`could not stop ${agent.id}: ${error instanceof Error ? error.message : String(error)}`) }
      }
      return
    }
    const pressure = this.pressure(agent.session)
    const byPressure = pressure.ratio >= pressure.wrapupRatio
    const byCompaction = stats.compactions >= this.config.hardCompactions
    if (!byPressure && !byCompaction) return
    const document = store.readFeatures(chain.chainId)
    if (document === undefined) return
    const owned = document.features.filter(feature => feature.assignedSessionId === entry.sessionId && !feature.passes)
    if (owned.length === 0) return
    // K51: the features stay with the worker through its wrap-up turn, in which it writes how to split what is left;
    // then they go back to the chain's current session, which splits them (`returnWorker`).
    try {
      const message = relayMessage(renderWorkerWrapupPrompt({
        truthDir: join(store.truthDir, chain.chainId),
        features: owned,
        group: this.launchedGroupsOf(chain, owned.map(feature => feature.id))[0]?.result.id,
      }))
      if (step && agent.status !== 'idle' && typeof agent.steer === 'function') agent.steer(message)
      else agent.followup(message)
    } catch (error) {
      // H06: refused, so not sent: no cooldown, and the next check is soon.
      this.warn(`could not queue the worker wrap-up for ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
      stats.lastEvaluatedAt = 0
      this.scheduleEvaluate(agent.id, 1000, step)
      return
    }
    stats.wrapupSentAt = Date.now()
    stats.returning = true
    const stamp = new Date().toISOString()
    store.appendProgress(chain.chainId, `- [${stamp}] returning ${owned.map(feature => feature.id).join(', ')} from worker ${entry.sessionId} (context ${Math.round(pressure.ratio * 100)}%); the parent session splits what is left after its wrap-up\n`)
    this.record(store, chain.chainId, {
      kind: 'delegation.returned',
      actor: 'system',
      detail: { sessionId: entry.sessionId, features: owned.map(feature => feature.id), ratio: Number(pressure.ratio.toFixed(3)), split: true },
    })
  }

  /**
   * K51: a worker whose context ran out finished its wrap-up turn: its unfinished features go back to the chain, the
   * chain's current session is told to split them (with the parts the worker proposed in the progress file), and the
   * worker is retired. Replaces UI15's successor, which redid the same features in a fresh session and could run out the
   * same way. Without a loaded head the features still go back; the head finds them when it returns.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object} entry - the outgoing worker's session entry.
   * @param {object|undefined} agent - the live outgoing worker; undefined when relayd no longer runs it (its wrap-up is
   *   over or lost, after a restart), and its features go back all the same.
   * @returns {void}
   */
  returnWorker(chain, store, entry, agent) {
    const stats = this.statsFor(entry.sessionId)
    if (stats.wrapupSentAt === 0) return
    if (agent !== undefined && (agent.status !== 'idle' || agent.inbox?.nextTurn?.length > 0)) return // the wrap-up turn is still running
    // Paused: the return waits for the resume, where syncWorkerGoals comes back to it.
    if (chain.status !== 'active' && chain.status !== 'initializing') return
    // A handoff (or a merge) holds the chain: the notice would go to the head being replaced.
    if (this.busyChains.has(chain.chainId)) {
      this.scheduleEvaluate(entry.sessionId, 2000)
      return
    }
    stats.returning = false
    const heldPasses = store.readChain(chain.chainId)?.heldPasses ?? {}
    const owned = (store.readFeatures(chain.chainId)?.features ?? []).filter(feature => feature.assignedSessionId === entry.sessionId && !feature.passes && heldPasses[feature.id] === undefined)
    if (owned.length > 0) {
      // GitHub #126 2: only what it was in the middle of is the head's to split; the rest goes back in line as it was.
      const now = store.readChain(chain.chainId) ?? chain
      const ways = this.sortReturned(now, store, now.sessions.find(session => session.sessionId === entry.sessionId) ?? entry, owned)
      const inLine = [...ways.onlyVerify, ...ways.notStarted].map(feature => feature.id)
      store.patchFeatures(chain.chainId, owned.map(feature => ({ id: feature.id, assignedSessionId: null })))
      this.putBackInLine(now, store, entry, ways)
      const earlier = store.readAudit(chain.chainId, 5000).filter(record => record.kind === 'worker.returned')
      const features = owned.map(feature => ({ id: feature.id, returns: 1 + earlier.filter(record => record.detail?.features?.includes(feature.id)).length }))
      const head = typeof chain.currentSessionId === 'string' ? this.ctx.get('agents')?.get(chain.currentSessionId) : undefined
      let headNotified = false
      if (ways.split.length === 0) {
        this.kickDelegations(chain.chainId)
      } else if (head === undefined) {
        this.warn(`worker ${entry.sessionId} ran out of context and the head is not loaded: ${ways.split.map(feature => feature.id).join(', ')} wait for it`)
      } else {
        try {
          headNotified = this.notifyAgent(head, renderWorkerReturnedNotice({ chainId: chain.chainId, truthDir: join(store.truthDir, chain.chainId), sessionId: entry.sessionId, features: features.filter(feature => !inLine.includes(feature.id)), inLine, size: this.delegationSize(chain, store).limit }))
        } catch (error) {
          this.warn(`could not tell the head about the features worker ${entry.sessionId} returned: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      // GitHub #97: how far the worker got on its context, to size the next delegations (`delegationSize`).
      const passed = (store.readFeatures(chain.chainId)?.features ?? []).filter(feature => feature.assignedSessionId === entry.sessionId && feature.passes === true).length
      const ratio = agent !== undefined
        ? this.pressure(agent.session).ratio
        : store.readAudit(chain.chainId, 5000).filter(record => record.kind === 'delegation.returned' && record.detail?.sessionId === entry.sessionId).at(-1)?.detail?.ratio
      this.record(store, chain.chainId, { kind: 'worker.returned', actor: 'system', detail: { sessionId: entry.sessionId, features: owned.map(feature => feature.id), returns: Object.fromEntries(features.map(feature => [feature.id, feature.returns])), headNotified, passed, ...(ways.notStarted.length > 0 ? { notStarted: ways.notStarted.map(feature => feature.id) } : {}), ...(ways.onlyVerify.length > 0 ? { onlyVerify: ways.onlyVerify.map(feature => feature.id) } : {}), ...(typeof ratio === 'number' ? { ratio: Number(ratio.toFixed(3)) } : {}) } })
      // claude-relay (L43): the head may have gone idle long before; nothing else would look at it again until its next turn.
      if (typeof chain.currentSessionId === 'string') this.scheduleEvaluate(chain.currentSessionId, 0)
    }
    this.syncWorkerGoal(store.readChain(chain.chainId) ?? chain, store, entry)
    this.retireIdleWorker(store.readChain(chain.chainId) ?? chain, store, entry)
  }

  /**
   * K51: features appended with `splitFrom` naming a feature of a launched, unmerged group join that group, so that
   * relay_spawn opens their worker in the group's worktree, where the work they continue is, and the group is merged
   * only once they pass too. GitHub #126: a shared group's too, so that the group's other batches wait for them.
   * @param {import('./chain-store.js').ChainStore} store - the chain's store.
   * @param {string} chainId - chain identity.
   * @param {Array<object>} entries - the appended features as given.
   * @returns {void}
   */
  joinSplitGroups(store, chainId, entries) {
    const parts = entries.filter(entry => typeof entry?.splitFrom === 'string' && entry.splitFrom.length > 0)
    if (parts.length === 0) return
    store.update(chainId, (record) => {
      const plan = record.launchPlan
      if (!Array.isArray(plan?.groups)) return
      const open = new Set((plan.results ?? []).filter(item => item.launched === true && item.merge?.status !== 'merged').map(item => item.id))
      const groups = plan.groups.map(group => ({ ...group, features: [...(group.features ?? [])] }))
      for (const part of parts) {
        const group = groups.find(candidate => open.has(candidate.id) && candidate.features.includes(part.splitFrom))
        if (group !== undefined && !group.features.includes(part.id)) group.features.push(part.id)
      }
      record.launchPlan = { ...plan, groups }
    })
  }

  /**
   * Take a worker's unfinished features back to the chain.
   * Only the chain head may reclaim, and the worker is told to stop.
   * @param {{ agent?: object, chainId?: string, sessionId: string }} input - reclaim input.
   * @returns {object} reclaim result.
   */
  reclaimDelegation({ agent, chainId, sessionId }) {
    const { chain, store } = this.resolveChain(agent, chainId)
    this.assertChainHeadWriter(chain, agent)
    // The list cannot change under a review or a delivery that waits for a human.
    if (chain.status === 'reviewing' || chain.status === 'awaiting_acceptance') {
      throw new RelayError('chain_under_review', `chain ${chain.chainId} is ${chain.status}; nothing changes until the review or the human decides`)
    }
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new RelayError(RELAY_CODES.invalid, 'sessionId is required')
    }
    const entry = chain.sessions.find(session => session.sessionId === sessionId)
    if (entry === undefined || !this.isWorker(entry)) {
      throw new RelayError(RELAY_CODES.invalid, `session ${sessionId} is not a delegated worker of this chain`)
    }
    const document = store.readFeatures(chain.chainId)
    if (document === undefined) return { chainId: chain.chainId, sessionId, features: [] }
    const owned = document.features.filter(feature => feature.assignedSessionId === sessionId && !feature.passes)
    if (owned.length > 0) {
      store.patchFeatures(chain.chainId, owned.map(feature => ({ id: feature.id, assignedSessionId: null })))
    }
    const stamp = new Date().toISOString()
    store.appendProgress(chain.chainId, `- [${stamp}] reclaimed ${owned.map(feature => feature.id).join(', ') || '(nothing pending)'} from worker ${sessionId}\n`)
    // K32: what blocked the worker is the head's now.
    store.update(chain.chainId, record => {
      const session = record.sessions.find(item => item.sessionId === sessionId)
      if (session !== undefined) session.blocker = null
    })
    // Before the notice below, so the goal does not answer it with another round.
    this.syncWorkerGoal(chain, store, entry)
    const live = this.ctx.get('agents')?.get(sessionId)
    if (live !== undefined) {
      try {
        live.inject(relayMessage(renderReclaimNotice({ chainId: chain.chainId, features: owned.map(feature => feature.id) })))
      } catch (error) {
        this.warn(`could not notify the reclaimed worker ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    this.record(store, chain.chainId, {
      kind: 'delegation.reclaimed',
      actor: agent?.session?.id ?? 'host',
      detail: { sessionId, features: owned.map(feature => feature.id) },
    })
    // GitHub #82 C5: a worktree group's features are worked (and verified) in its worktree, not in the workspace.
    const trees = owned.map(feature => [feature.id, this.verifyCwdOf(chain, feature.id)]).filter(([, cwd]) => cwd !== chain.cwd)
    return { chainId: chain.chainId, sessionId, features: owned.map(feature => feature.id), ...(trees.length > 0 ? { worktrees: Object.fromEntries(trees) } : {}) }
  }

  /**
   * Ask the current session to close its phase.
   * @param {object} chain - chain record.
   * @param {ChainStore} store - its store.
   * @param {object} agent - live agent.
   * @param {{ step?: boolean }} [options] - mid-turn step boundary: steer the running session so it sees the prompt next step.
   * @returns {Promise<void>} settles after the prompt is queued.
   */
  async wrapup(chain, store, agent, { step = false } = {}) {
    const document = store.readFeatures(chain.chainId)
    const progress = document === undefined ? { total: 0, done: 0 } : featureProgress(document)
    // GitHub #108: a planning session has no features to finish nor project commands to run; it hands on the plan.
    const planning = chain.status === 'planning'
    const prompt = planning ? renderPlanningWrapupPrompt({ truthDir: join(store.truthDir, chain.chainId) }) : renderWrapupPrompt({
      truthDir: join(store.truthDir, chain.chainId),
      featuresTotal: progress.total,
      featuresDone: progress.done,
      commitTruth: this.config.commitTruth,
      upkeep: this.upkeepPlan(chain, document).map(item => item.name),
      upkeepSelf: UPKEEP_COMMANDS.map(([name]) => name).filter(name => String(document?.[name] ?? '').trim().length > 0 && !this.upkeepPlan(chain, document).some(item => item.name === name)),
      push: pushLine(this.pushStates.of(chain.cwd)),
    })
    try {
      const message = relayMessage(prompt)
      // `followup` is a new turn and waits for the current one to end; a head can stay in one turn
      // for hundreds of steps. At a step boundary, steer so the running session sees the wrap-up
      // at its next step. Hosts without steer keep the follow-up behaviour.
      if (step && agent.status !== 'idle' && typeof agent.steer === 'function') agent.steer(message)
      else agent.followup(message)
    } catch (error) {
      // H06: refused, so not sent: nothing is recorded as sent, no cooldown is spent, and it is tried again soon.
      this.warn(`could not queue the wrap-up prompt for ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
      this.statsFor(agent.id).lastEvaluatedAt = 0
      this.scheduleEvaluate(agent.id, 1000, step)
      return
    }
    this.holdGoal(chain, store, agent, 'wrapup')
    store.update(chain.chainId, (record) => { record.upkeep = null })
    if (!planning) void this.runUpkeep(chain.chainId, agent.id)
    this.statsFor(agent.id).wrapupSentAt = Date.now()
    try {
      store.update(chain.chainId, record => { record.wrapupAt = new Date().toISOString() })
    } catch (error) {
      this.warn(`could not persist the wrap-up time for ${chain.chainId}: ${error instanceof Error ? error.message : String(error)}`)
    }
    // The model may never call ready; re-check at the persisted deadline.
    this.scheduleEvaluate(agent.id, this.config.wrapupTimeoutMinutes * 60_000)
    try {
      await this.ctx.get('sessions')?.flush(agent.session)
    } catch {
      /* persistence acknowledgement is advisory here */
    }
  }

  /**
   * Create the next session warm and hand the chain to it.
   * @param {object} chain - current chain record.
   * @param {object} oldAgent - agent being retired.
   * @param {string} reason - why the handoff happens.
   * @param {import('./chain-store.js').ChainStore} [storeOverride] - the store the chain was found in.
   * @param {{ stale?: boolean }} [options] - handoff options.
   * @returns {Promise<object>} handoff result.
   */
  async handoff(chain, oldAgent, reason, storeOverride, options = {}) {
    if (this.busyChains.has(chain.chainId)) {
      // K22: not only a handoff holds the chain: a worker opening, a group launch or merge, a merged group's cleanup.
      throw new RelayError(RELAY_CODES.limit, `chain ${chain.chainId} is busy with another operation (a handoff, a worker opening, a group launch, merge or cleanup); retry in a moment${this.busyChains.heldNote(chain.chainId)}`)
    }
    // The finishing path holds the chain until its commands settle; a handoff would overwrite
    // the review it is about to start.
    if (this.finishingChains.has(chain.chainId)) {
      throw new RelayError(RELAY_CODES.busy, `chain ${chain.chainId} is finishing; retry when it settles`)
    }
    const controller = this.ctx.get('sessionController')
    if (controller === undefined) {
      throw new RelayError(RELAY_CODES.invalid, 'this Host cannot create sessions; handoff is unavailable')
    }
    // Act on the store the chain was found in; relay.json may name a directory
    // the workspace has since moved or renamed.
    const store = storeOverride ?? this.storeFor(chain.truthDir)
    try {
      store.ensureGitignore(chain.chainId)
    } catch {
      /* the ignore file is advisory */
    }
    // Freeze an un-frozen list before handing over, then refuse a drifted one. SB3/SB4: not while the source baseline
    // waits for the human's confirmation or an item is unmapped; the next session sees why in the brief.
    // GitHub #62: nor while the project's defaults wait for the human or their plan checks did not pass.
    // GitHub #82 E-F6: nor with a feature lacking an acceptance item (the next session adds them, then checkpoints).
    // GitHub #104: nor before a human confirms a chain that names design documents goes without a baseline.
    if (chain.status === 'planning' || (this.sourcesAllowFreeze(chain, store) && this.mappingAllowsFreeze(chain, store) && this.defaultsHoldFreeze(chain, store) === undefined && this.noBaselineHold(chain, store) === undefined
      && !(this.config.requireAcceptance && this.acceptanceLacking(chain, store, undefined).length > 0) && this.featuresTooLarge(chain, store, undefined).length === 0 && unwalkedPages(store.readFeatures(chain.chainId)?.features ?? []).length === 0
      && dependencyProblems(store.readFeatures(chain.chainId)?.features ?? []).length === 0)) this.freezeFeatures(chain, store, 'system')
    this.verifyFrozen(chain, store)
    this.refreshHandoffAuto(chain, store)
    const handoffNo = chain.handoffCount + 1
    if (handoffNo > chain.maxHandoffs) {
      // Running out of handoffs is a human decision, not a dead chain. GitHub #82 E-F4: a question the head already
      // asked keeps its place; the pause below says why the chain stopped.
      if (chain.blocker == null) {
        this.recordBlocker(store, chain.chainId, {
          kind: 'external',
          who: 'human',
          action: `${HANDOFF_LIMIT_ACTION} ${chain.maxHandoffs}, then resume the chain`,
        })
        // M40: reaching the cap waits for a person (scripts/relay-metrics.mjs counts it).
        this.record(store, chain.chainId, { kind: 'blocker.set', actor: 'system', detail: { kind: 'external', action: `${HANDOFF_LIMIT_ACTION} ${chain.maxHandoffs}, then resume the chain` } })
      }
      // The blocker may be configured not to pause; the cap always must. GitHub #108: a planning chain leaves planning
      // only through launch or delete; its blocker stands without a pause.
      if (chain.status !== 'planning') store.update(chain.chainId, record => {
        record.status = 'paused'
        record.pausedBy = 'handoff-limit'
        record.lastError = `handoff limit of ${record.maxHandoffs} reached`
      })
      this.syncWorkerGoals(chain, store)
      throw new RelayError(RELAY_CODES.limit, `chain ${chain.chainId} reached its handoff limit`)
    }
    // Before the first await: a goal round must not start on the retiring session
    // while the successor is being created.
    // H17: a step that deferred this handoff to the idle already held the goal; that hold is this handoff's.
    const heldHere = this.holdGoal(chain, store, oldAgent, 'handoff') || this.statsFor(oldAgent.id).handoffHeld === true
    this.statsFor(oldAgent.id).handoffHeld = false
    // How the chain stands as the handoff begins: a pause that lands during the awaits below is told from it.
    const before = store.readChain(chain.chainId) ?? chain

    this.busyChains.add(chain.chainId)
    // GitHub #85: a handoff waiting for a session place tries every slotRetryMs; it started once.
    const slotKey = `${chain.chainId}\nhandoff`
    if (!this.slotWaiters.has(slotKey)) {
      this.record(store, chain.chainId, {
        kind: 'handoff.started',
        actor: 'system',
        detail: { from: oldAgent.session.id, reason, handoffNo },
      })
    }
    let createdSessionId
    let briefQueued = false
    let provisionalSuccessor = false
    try {
      // A failed handoff may already have created the successor. Reuse it when
      // it is still live instead of leaving an orphan and creating a second one.
      const pending = this.ctx.get('agents')
      if (chain.pendingHandoff !== null && chain.pendingHandoff !== undefined
        && typeof chain.pendingHandoff.sessionId === 'string') {
        const live = pending?.get(chain.pendingHandoff.sessionId)
        // H17 (drive-27): a successor stopped after a failed handoff had its brief and goal already: not taken up again.
        if (live !== undefined && !this.stoppedSuccessors?.has(chain.pendingHandoff.sessionId)) createdSessionId = chain.pendingHandoff.sessionId
      }
      if (createdSessionId !== undefined) {
        const current = store.readChain(chain.chainId)
        const known = current?.sessions.some(session => session.sessionId === createdSessionId) === true
        if (known && current.currentSessionId === createdSessionId) {
          return { chainId: chain.chainId, newSessionId: createdSessionId, handoffNo: current.handoffCount, reason: 'recovered' }
        }
      } else {
        const preset = this.presetFor(oldAgent)
        const created = await this.createSession(controller, {
          cwd: chain.cwd,
          fromSessionId: oldAgent.session.id,
          ...(preset === undefined ? {} : { agentPreset: preset }),
        }, { ownerSessionId: oldAgent.session.id, homeCwd: chain.cwd })
        createdSessionId = created.sessionId
        this.endSlotWait(slotKey)
      }
      const newAgent = this.ctx.get('agents')?.get(createdSessionId)
      const session = newAgent?.session
      // The preset first: it sets the sandbox mode, then the worker policy
      // may still tighten the approval side for an unattended session.
      const inheritedPreset = this.inheritPermission(chain, store, oldAgent, newAgent)
      this.inheritModel(chain, store, oldAgent, newAgent)
      this.inheritPlanMode(chain, store, oldAgent, newAgent)
      // A delegated worker's successor continues the delegation: it is still a worker for head approval.
      const successorRole = this.createdRole(chain, oldAgent.session.id) === 'worker' ? 'worker' : 'head'
      const currentForPolicy = store.readChain(chain.chainId) ?? chain
      const oldEntry = currentForPolicy.sessions?.find(entry => entry.sessionId === oldAgent.session.id)
      // F20: a worker's MCP snapshot belongs to the delegation, so its successor keeps the same value. A session record
      // made before workers kept a snapshot fixes it now from the chain / plugin value in force.
      const validMcp = value => value === 'relay' || value === 'all'
      const carriedWorkerMcp = validMcp(oldEntry?.workerMcp) ? oldEntry.workerMcp : validMcp(currentForPolicy.workerMcp) ? currentForPolicy.workerMcp : validMcp(this.config.workerMcp) ? this.config.workerMcp : 'all'
      if (newAgent !== undefined) {
        // The policy reads the session's own record: publish the successor's entry with its snapshot before applying it.
        store.update(chain.chainId, record => {
          let entry = record.sessions.find(session => session.sessionId === createdSessionId)
          if (entry === undefined) {
            entry = {
              sessionId: createdSessionId,
              role: 'worker',
              index: handoffNo,
              joinedAt: new Date().toISOString(),
              compactions: 0,
              parentSessionId: oldEntry?.parentSessionId ?? null,
              // Until it takes the chain over.
              provisional: true,
            }
            record.sessions.push(entry)
            provisionalSuccessor = true
          }
          if (successorRole === 'worker') entry.workerMcp = carriedWorkerMcp
        })
        // F20: the live successor must be locatable before the native tool policy runs. Creating it registered a miss
        // (agent/created called locate before its session record existed); publish the membership and clear that miss.
        this.members.set(createdSessionId, { chainId: chain.chainId, truthDir: store.truthDir })
        this.misses.delete(createdSessionId)
        this.applyWorkerPolicy(newAgent, successorRole, store, chain.chainId)
      }

      store.update(chain.chainId, record => {
        record.pendingHandoff = { sessionId: createdSessionId, createdAt: new Date().toISOString(), reason }
      })

      if (session !== undefined) this.decorateSession(chain, newAgent, handoffNo)

      // A feature the retiring head still owns is not a child's work: clearing it
      // before the brief is built keeps it in the successor's mainline list,
      // instead of the gap between "my tasks" and "downstream" lists.
      const retiring = store.readFeatures(chain.chainId)?.features ?? []
      const orphaned = retiring
        .filter(feature => !feature.passes && feature.assignedSessionId === oldAgent.session.id)
        .map(feature => feature.id)
      if (orphaned.length > 0) {
        try {
          store.patchFeatures(chain.chainId, orphaned.map(id => ({ id, assignedSessionId: null })))
          this.record(store, chain.chainId, {
            kind: 'delegation.reclaimed',
            actor: 'system',
            detail: { sessionId: oldAgent.session.id, features: orphaned },
          })
        } catch (error) {
          this.warn(`could not return ${orphaned.join(', ')} to the main line on handoff: ${error instanceof Error ? error.message : String(error)}`)
        }
      }

      const document = store.readFeatures(chain.chainId)
      const previousHandoff = store.readHandoff(chain.chainId)
      const planning = chain.status === 'planning'
      // H17 (drive-19): the background jobs the retiring head leaves running stay its own; the successor is told of them.
      const jobs = this.runningJobsOf(oldAgent.session.id)
      const brief = planning ? renderPlanningHandoffPrompt({
        chain,
        truthDir: join(store.truthDir, chain.chainId),
        handoff: previousHandoff,
        handoffNo,
        previousSessionId: oldAgent.session.id,
        maxSessions: this.config.maxClusterSessions,
        sources: ((baseline) => baseline === undefined ? undefined : { file: baseline.file, set: baseline.set, count: baseline.items.length, origin: baseline.origin })(this.baselineFor(chain)?.baseline),
        proposed: Array.isArray(store.readChain(chain.chainId)?.launchPlan?.groups),
      }) : renderHandoffPrompt({
        chain,
        features: document,
        handoff: previousHandoff,
        progress: store.readProgress(chain.chainId),
        traps: store.readTraps(chain.chainId),
        historyEntries: this.historyEntries(store, chain.chainId),
        handoffNo,
        previousSessionId: oldAgent.session.id,
        truthDir: join(store.truthDir, chain.chainId),
        stale: options.stale === true,
        upkeep: store.readChain(chain.chainId)?.upkeep ?? null,
        sources: this.sourcesForPrompt(chain),
      })
      const prompt = jobs.length === 0 ? brief : `${brief}\n\n${renderJobsLeft(oldAgent.session.id, jobs)}`
      this.openingHeads.set(createdSessionId, { chainId: chain.chainId, store })
      await controller.prompt({
        requestId: `relay-${chain.chainId}-${handoffNo}-${randomUUID().slice(0, 8)}`,
        sessionId: createdSessionId,
        mode: 'queue',
        content: [{ type: 'text', text: prompt }],
      }, AbortSignal.timeout(60_000))
      briefQueued = true

      // Only after the handoff brief is queued: a failed prompt must retry
      // cleanly, and a pre-created goal would then be an orphan on that session.
      // GitHub #108: a planning session talks the plan through with the human; no goal drives it, as none drove the first.
      const continued = planning ? {} : this.continueGoal(chain, store, oldAgent, newAgent)

      const retiredAt = new Date().toISOString()
      store.update(chain.chainId, record => {
        const previous = record.sessions.find(entry => entry.sessionId === oldAgent.session.id)
        if (previous !== undefined) {
          previous.retiredAt = retiredAt
          previous.retireReason = reason
          const stats = this.stats.get(oldAgent.session.id)
          if (stats !== undefined) previous.peakPressureRatio = Number(stats.peakRatio.toFixed(3))
          // Never shrink a durable count a reload has not hydrated yet.
          previous.compactions = Math.max(
            Number(previous.compactions ?? 0),
            this.stats.get(oldAgent.session.id)?.compactions ?? 0,
          )
        }
        const successorFields = {
          role: 'worker',
          index: handoffNo,
          joinedAt: retiredAt,
          compactions: 0,
          // A handoff continues the same delegation, so the next session keeps
          // the previous session's parent rather than becoming a child of it.
          parentSessionId: previous?.parentSessionId ?? null,
          ...(successorRole === 'worker' ? { workerMcp: carriedWorkerMcp } : {}),
          ...(inheritedPreset === undefined ? {} : { permissionPreset: inheritedPreset }),
          ...(typeof continued.goalId === 'string' ? { goalId: continued.goalId } : {}),
          ...(continued.seeded === true ? { goalSeeded: true } : {}),
          // The brief this session received: rewriting it is what makes its own brief fresh.
          handoffHashAtJoin: handoffHash(previousHandoff),
        }
        const joined = record.sessions.find(session => session.sessionId === createdSessionId)
        if (joined === undefined) record.sessions.push({ sessionId: createdSessionId, ...successorFields })
        else {
          Object.assign(joined, successorFields)
          delete joined.provisional
        }
        record.currentSessionId = createdSessionId
        record.handoffCount = handoffNo
        // A pause or a blocker that landed while the successor was being opened stands: the chain is paused under
        // its new head. A chain that was paused when this handoff began (a retry, a manual handoff) resumes as before.
        const pausedMeanwhile = record.status === 'paused' && !(before.status === 'paused' && (before.pausedBy ?? null) === (record.pausedBy ?? null))
        // GitHub #108: a planning chain stays planning: only the launch, which a human confirms, sets it to work.
        if (record.status === 'planning') { record.lastError = null; record.planningNote = null }
        else if (!pausedMeanwhile) {
          record.status = 'active'
          record.pausedBy = null
          record.lastError = null
        }
        record.pendingHandoff = null
        record.wrapupAt = null
        record.readyAt = null
        record.readySessionId = null
        record.goalPausedByRelay = null
      })

      this.members.set(createdSessionId, { chainId: chain.chainId, truthDir: store.truthDir })
      this.misses.delete(createdSessionId)
      // A failed attempt paused the workers; the chain is active again.
      this.syncWorkerGoals(chain, store)
      // The goal was just created armed in this process; a later disarm is somebody's decision.
      this.statsFor(createdSessionId).rearmChecked = true
      this.clearTimer(oldAgent.session.id)
      const settled = store.readChain(chain.chainId)
      if (settled !== undefined) this.remember(settled, store)
      this.pumpQueued?.()
      this.appendHistory(store, chain, {
        from: oldAgent.session.id,
        to: createdSessionId,
        handoffNo,
        reason,
        handoff: previousHandoff,
      })
      this.retire(oldAgent, chain, createdSessionId, handoffNo)
      const stalled = continued.exhausted === true
        ? 'the goal ran out of rounds'
        : continued.blocked === true ? 'the goal of the previous session was blocked' : null
      if (stalled !== null) {
        // Without it the chain reads as running while nothing drives the successor.
        try {
          this.recordBlocker(store, chain.chainId, {
            kind: 'external',
            who: 'human',
            action: `${stalled}; set a new goal on the current session or let it go on without one, then clear this blocker`,
          })
        } catch (error) {
          this.warn(`could not record the goal blocker for ${chain.chainId}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      this.record(store, chain.chainId, {
        kind: 'handoff.completed',
        actor: 'system',
        detail: { from: oldAgent.session.id, to: createdSessionId, reason, handoffNo, promptChars: prompt.length },
      })
      if (jobs.length > 0) {
        this.record(store, chain.chainId, { kind: 'handoff.jobs', actor: 'system', detail: { from: oldAgent.session.id, to: createdSessionId, jobs: jobs.map(job => ({ id: job.id, label: String(job.label).slice(0, 200) })) } })
        try {
          store.appendProgress(chain.chainId, `- [${new Date().toISOString()}] handoff ${handoffNo} left background jobs of ${oldAgent.session.id} running: ${jobs.map(job => `${job.id} (${String(job.label).slice(0, 80)})`).join('; ')}. The next head was told; their results are sent to it when they end.\n`)
        } catch (error) {
          this.warn(`could not note the background jobs of ${oldAgent.session.id} in PROGRESS: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      // #116 8.6: how long the successor reads before its first edit (noteToolUses), so a handoff's cost can be read.
      this.warmups ??= new Map()
      if (this.warmups.size >= 50) this.warmups.delete(this.warmups.keys().next().value)
      this.warmups.set(createdSessionId, { chainId: chain.chainId, store, at: Date.now(), calls: 0 })
      return { chainId: chain.chainId, newSessionId: createdSessionId, handoffNo, reason }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // F20: a successor entry published early only so the policy could locate it is not a joined session when the
      // handoff fails; drop it again (unless the final write already made it the head), or a later reconcile would
      // mistake the stopped successor for the recovered head.
      if (provisionalSuccessor && createdSessionId !== undefined) {
        let dropped = false
        try {
          store.update(chain.chainId, record => {
            if (record.currentSessionId !== createdSessionId) {
              record.sessions = record.sessions.filter(session => session.sessionId !== createdSessionId)
              dropped = true
            }
          })
        } catch { /* the failure record below reports the write problem */ }
        if (dropped) this.members.delete(createdSessionId)
      }
      // GitHub #85: every session place taken is a wait, not a failure: the chain stays as it is (no pause, no error
      // card) and the handoff is tried again each slotRetryMs until a place frees; feature reviews let it go first.
      if (createdSessionId === undefined && isSlotRefusal(error)) {
        this.releaseHandoffGoal(chain, store, oldAgent, heldHere, 'handoff-waiting')
        // A press in the pane is answered now; only the supervisor's own handoffs come back on their own.
        if (reason === 'manual') throw new RelayError(RELAY_CODES.limit, `the handoff did not start: ${message} The chain goes on under its current session.`)
        const first = this.noteSlotWait(slotKey)
        this.handoffWaits.set(chain.chainId, { sessionId: oldAgent.session.id, since: (first ? undefined : this.handoffWaits.get(chain.chainId)?.since) ?? new Date().toISOString(), reason: message.slice(0, 300) })
        this.statusCache = null
        if (first) {
          this.record(store, chain.chainId, { kind: 'handoff.waiting', actor: 'system', detail: { from: oldAgent.session.id, reason, error: message } })
          this.warn(`the handoff of ${chain.chainId} waits for a background session place: ${message}`)
        }
        this.scheduleEvaluate(oldAgent.id, this.slotRetryMs())
        return { chainId: chain.chainId, waiting: true, reason, message }
      }
      this.endSlotWait(slotKey)
      this.freshSessions?.delete(createdSessionId) // CR13: it never got its brief; the retry takes it up again
      // H17 (drive-27): the successor got its brief (and may have a goal) but never became the head: it is stopped and its
      // goal paused, so it and the next handoff's successor never work side by side. One whose brief was never queued is
      // an empty session the retry takes up (above).
      if (createdSessionId !== undefined && briefQueued) {
        let current
        try {
          current = store.readChain(chain.chainId)?.currentSessionId
        } catch {
          current = undefined
        }
        if (current !== createdSessionId) this.stopSuccessor(store, chain.chainId, createdSessionId, `the handoff failed: ${message}`)
      }
      try {
        store.update(chain.chainId, record => {
          if (createdSessionId !== undefined) {
            record.pendingHandoff = {
              sessionId: createdSessionId,
              createdAt: new Date().toISOString(),
              reason: `failed: ${message}`,
            }
          }
          // GitHub #108: a planning chain is not paused (it leaves planning only through launch or delete); the error shows.
          if (record.status !== 'planning') {
            record.status = 'paused'
            record.pausedBy = 'handoff-failed'
          }
          record.lastError = message
        })
      } catch (updateError) {
        this.warn(`could not record the failed handoff: ${updateError instanceof Error ? updateError.message : String(updateError)}`)
      }
      this.syncWorkerGoals(chain, store)
      this.record(store, chain.chainId, {
        kind: 'handoff.failed',
        actor: 'system',
        detail: { from: oldAgent.session.id, reason, error: message },
      })
      this.releaseHandoffGoal(chain, store, oldAgent, heldHere, 'handoff-failed')
      throw error instanceof RelayError ? error : new RelayError(RELAY_CODES.io, `handoff failed: ${message}`)
    } finally {
      this.openingHeads.delete(createdSessionId)
      this.busyChains.delete(chain.chainId)
    }
  }

  /**
   * A handoff that did not happen took the continuation away and no wrap-up is waiting for a retry, so it gives it
   * back. Not once the chain moved on: a failure after the successor took over must not restart the retired session.
   * @param {string} why - recorded with the release: handoff-failed, or handoff-waiting (GitHub #85).
   */
  releaseHandoffGoal(chain, store, oldAgent, heldHere, why) {
    if (!heldHere || this.isWrapping(chain) || store.readChain(chain.chainId)?.currentSessionId !== oldAgent.id) return
    const view = this.goalOf(oldAgent)
    const goals = this.ctx.get('goals')
    if (view === undefined || view.phase !== 'active' || view.activation !== 'disarmed' || typeof goals?.resume !== 'function') return
    try {
      goals.resume(oldAgent, { id: view.id, revision: view.revision })
      this.record(store, chain.chainId, {
        kind: 'goal.released',
        actor: 'system',
        detail: { sessionId: oldAgent.id, goalId: view.id, why },
      })
    } catch (releaseError) {
      this.warn(`could not release the goal of ${oldAgent.id}: ${releaseError instanceof Error ? releaseError.message : String(releaseError)}`)
    }
  }

  /** Name a freshly created successor (createSession placed it in its workspace); failures are advisory. */
  decorateSession(chain, newAgent, handoffNo) {
    try {
      this.ctx.get('sessionTitle')?.rename(newAgent.session, sessionTitle('handoff', { title: chain.title, index: handoffNo }))
    } catch (error) {
      this.warn(`could not name session ${newAgent.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * L01 (native-17): put a session the plugin opened into the project of the chain it works for, instead of leaving it
   * under "Ungrouped". DSH 0.4 lets a project own a session in any working directory, so even a worktree group's
   * worker joins the chain head's project. Only when that project cannot be found does the chain's own workspace
   * become the project to create; a group's worktree directory never becomes a top-level project of its own.
   * Advisory: a failure is a warning.
   * @param {string} sessionId - the session just created.
   * @param {string|undefined} cwd - the directory it was created in.
   * @param {{ ownerSessionId?: string, homeCwd?: string }} [project] - a session whose project to join, and the chain's
   *   main workspace for resolving or creating that project.
   * @returns {Promise<boolean>} whether the session joined (a host without a workspace registry counts as done).
   */
  placeSession(sessionId, cwd, project = {}) {
    const registry = this.ctx.get('workspaceRegistry')
    if (registry === undefined || typeof sessionId !== 'string' || typeof cwd !== 'string' || cwd.length === 0) return Promise.resolve(true)
    return Promise.resolve()
      .then(async () => {
        const ownerId = typeof project?.ownerSessionId === 'string' && project.ownerSessionId.length > 0 ? project.ownerSessionId : undefined
        const homeCwd = typeof project?.homeCwd === 'string' && project.homeCwd.length > 0 ? project.homeCwd : undefined
        if (typeof registry.resolveBySession === 'function' && registry.resolveBySession(sessionId) !== undefined) return
        let workspace = ownerId !== undefined && typeof registry.resolveBySession === 'function' ? registry.resolveBySession(ownerId) : undefined
        if (workspace === undefined && homeCwd !== undefined) {
          try { workspace = await registry.resolveByPath(homeCwd) } catch { workspace = undefined }
        }
        if (workspace === undefined) {
          try { workspace = await registry.resolveByPath(cwd) } catch { workspace = undefined }
        }
        if (workspace === undefined) workspace = await registry.create(homeCwd ?? cwd)
        try {
          await workspace?.attachSession(sessionId)
        } catch (error) {
          // The host may have attached the new session while this lookup was in flight: one project is enough.
          if (typeof registry.resolveBySession === 'function' && registry.resolveBySession(sessionId) !== undefined) return
          throw error
        }
      })
      .then(() => true)
      .catch(error => {
        this.warn(`session ${sessionId} did not join the workspace of ${cwd}: ${error instanceof Error ? error.message : String(error)}`)
        return false
      })
  }

  /**
   * L01 (native-17): a session the plugin opened and let go leaves the sidebar: archived in the Host (its running work
   * stopped), still listed in the chain detail and openable from there. Advisory: a failure is a warning.
   * @param {string} sessionId - the retired session.
   * @returns {Promise<void>}
   */
  archiveSession(sessionId) {
    const registry = this.ctx.get('workspaceRegistry')
    if (typeof registry?.archiveSession !== 'function' || typeof sessionId !== 'string') return Promise.resolve()
    return Promise.resolve()
      .then(() => registry.archiveSession(sessionId, { stopActivity: true }))
      .catch(error => this.warn(`could not archive the retired session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`))
  }

  /**
   * Move the sessions relay placed in temporary worktree workspaces into the project of their chain, and remove those
   * temporary workspace registrations once empty. Earlier versions created a top-level workspace for every group
   * worktree; this adopts them on load. Only sessions recorded by the chain are moved, so a user session in such a
   * workspace keeps it. The directories and session logs are never deleted.
   * @returns {Promise<number>} how many workspace registrations were removed.
   */
  async adoptRelayWorktreeWorkspaces() {
    const registry = this.ctx.get('workspaceRegistry')
    if (this.unloaded || registry === undefined || typeof registry.list !== 'function' || typeof registry.delete !== 'function') return 0
    const mainDirectory = (workspace) => {
      try {
        if (typeof registry.environments?.mainDirectory === 'function' && typeof workspace?.defaultEnvironmentId === 'string') {
          return registry.environments.mainDirectory(workspace.defaultEnvironmentId)
        }
      } catch { /* fall back to the v0.3 path field below */ }
      return typeof workspace?.path === 'string' ? workspace.path : undefined
    }
    const keyOf = path => typeof path === 'string' && path.length > 0 ? resolve(path).replace(/\\/g, '/').replace(/\/+$/u, '').toLowerCase() : undefined
    this.ensureStores()
    const worktreeChains = new Map()
    for (const [, store] of this.stores) {
      let ids = []
      try { ids = store.listChainIds() } catch { continue }
      for (const id of ids) {
        let chain
        try { chain = store.readChain(id) } catch { continue }
        if (chain === undefined) continue
        for (const result of chain.launchPlan?.results ?? []) {
          // A chain workspace below the repository root works in `sessionCwd`, a subfolder of the worktree; older
          // versions created the temporary project for that directory too.
          for (const path of [result?.worktree?.path, result?.worktree?.sessionCwd]) {
            const key = keyOf(path)
            if (key !== undefined) worktreeChains.set(key, chain)
          }
        }
        // A chain that ran in a git worktree of its own (no group worktree): an earlier version created a top-level
        // workspace for that directory when placing its follow-up sessions. Submodules also use a .git file, but
        // their gitdir is under modules/, not worktrees/.
        try {
          const gitDir = typeof chain.cwd === 'string' ? /^gitdir:\s*(.+)$/m.exec(readFileSync(join(chain.cwd, '.git'), 'utf8'))?.[1]?.trim() ?? '' : ''
          if (/(^|[\\/])worktrees[\\/]/u.test(gitDir)) {
            const key = keyOf(chain.cwd)
            if (key !== undefined) worktreeChains.set(key, chain)
          }
        } catch { /* not a worktree directory */ }
      }
    }
    if (worktreeChains.size === 0) return 0
    let removed = 0
    for (const workspace of registry.list()) {
      if (this.unloaded) break
      const key = keyOf(mainDirectory(workspace))
      const chain = key === undefined ? undefined : worktreeChains.get(key)
      if (chain === undefined) continue
      let target
      try {
        target = typeof registry.resolveBySession === 'function' && typeof chain.currentSessionId === 'string'
          ? registry.resolveBySession(chain.currentSessionId)
          : undefined
        if (target === undefined) target = await registry.resolveByPath(chain.cwd)
      } catch { target = undefined }
      if (target === undefined || target.id === workspace.id) continue
      // Never move sessions into another temporary worktree workspace.
      const targetKey = keyOf(mainDirectory(target))
      if (targetKey !== undefined && worktreeChains.has(targetKey)) continue
      const known = new Set((chain.sessions ?? []).map(session => session.sessionId))
    if (typeof chain.aftercare?.sessionId === 'string') known.add(chain.aftercare.sessionId)
    if (typeof chain.aftercareDeep?.sessionId === 'string') known.add(chain.aftercareDeep.sessionId)
      if (typeof chain.aftercareWalk?.sessionId === 'string') known.add(chain.aftercareWalk.sessionId)
      const members = [...workspace.sessionIds].filter(id => known.has(id))
      for (const sessionId of members) {
        try {
          if (target.sessionIds.includes(sessionId)) {
            await workspace.detachSession(sessionId)
            continue
          }
          await workspace.detachSession(sessionId)
          try {
            await target.attachSession(sessionId)
          } catch (error) {
            await workspace.attachSession(sessionId).catch(() => {})
            throw error
          }
        } catch (error) {
          this.warn(`could not move session ${sessionId} from workspace ${workspace.id} to its chain's project: ${error instanceof Error ? error.message : String(error)}`)
          break
        }
      }
      if (workspace.sessionIds.length === 0) {
        try {
          if (await registry.delete(workspace.id)) removed += 1
        } catch (error) {
          this.warn(`could not remove relay worktree workspace ${workspace.id}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    return removed
  }

  /**
   * A session the plugin opened is let go in the Host: archived (L01), which stops its running work.
   * @param {string} sessionId - the retired session.
   */
  releaseHostSession(sessionId) {
    void this.archiveSession(sessionId)
  }

  /** The preset a new session inherits from the session being retired. */
  presetFor(agent) {
    if (this.config.agentPreset.length > 0) return this.config.agentPreset
    try {
      return agent.ctx?.get?.('agentPresets')?.composedPreset?.(agent.ctx) ?? undefined
    } catch {
      return undefined
    }
  }

  /**
   * Read a session's goal without ever throwing.
   * @param {object|undefined} agent - live agent.
   * @returns {object|undefined} the goal view, or undefined when there is none or the service is unavailable.
   */
  goalOf(agent) {
    if (agent === undefined) return undefined
    try {
      return this.ctx.get('goals')?.get?.(agent) ?? undefined
    } catch (error) {
      this.warn(`could not read the goal of ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }

  /**
   * Whether the chain's head has been asked to wrap up or has reported ready.
   * @param {object} chain - chain record.
   * @returns {boolean} true while a wrap-up is under way.
   */
  isWrapping(chain) {
    return (chain.wrapupAt !== null && chain.wrapupAt !== undefined)
      || (chain.readyAt !== null && chain.readyAt !== undefined)
  }

  /**
   * The chain's current live session together with its goal.
   * @param {object} chain - chain record.
   * @returns {{ goals: object, agent: object, entry: object|undefined, view: object }|undefined} the goal of the
   *   current session; undefined when the session is not loaded or has no goal.
   */
  headGoal(chain) {
    if (typeof chain.currentSessionId !== 'string') return undefined
    const goals = this.ctx.get('goals')
    const agent = this.ctx.get('agents')?.get(chain.currentSessionId)
    if (goals === undefined || agent === undefined) return undefined
    const view = this.goalOf(agent)
    if (view === undefined) return undefined
    return { goals, agent, entry: chain.sessions.find(session => session.sessionId === agent.id), view }
  }

  /**
   * Stop the goal driver from sending further rounds to a session that is wrapping up or retiring.
   * Without this the host driver sends another goal round as soon as the wrapped-up session is
   * idle, so the session keeps working past its own handoff brief, and a retiring session can run
   * one more round while its successor has already started. Only the automatic continuation is
   * removed: the goal keeps its phase and revision.
   * @param {object} chain - chain record, for the audit.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object} agent - the session being held.
   * @param {'wrapup'|'handoff'} why - which step holds it.
   * @returns {boolean} true when this call disarmed the goal.
   */
  holdGoal(chain, store, agent, why) {
    const view = this.goalOf(agent)
    if (view === undefined || view.phase !== 'active' || view.activation !== 'armed') return false
    const goals = this.ctx.get('goals')
    if (typeof goals?.disarm !== 'function') return false
    try {
      goals.disarm(agent)
    } catch (error) {
      this.warn(`could not hold the goal of ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
    this.record(store, chain.chainId, {
      kind: 'goal.held',
      actor: 'system',
      detail: { sessionId: agent.id, goalId: view.id, why },
    })
    return true
  }

  /**
   * Decide the successor's goal: inherit the user's goal, else seed one.
   * A goal the plugin seeded is not inherited: each handoff seeds a fresh one. The user's goal is
   * inherited with its remaining rounds, so the round cap is a budget for the whole chain. When
   * those rounds are spent it is not replaced by a seeded goal (that would hand out a budget the
   * owner already used); the caller records a blocker instead. A user's goal that is blocked, or
   * paused by the user, is not replaced either; a goal the panel paused together with the chain
   * counts as active. A blocked goal is reported as `blocked` so the caller can leave a blocker.
   * A cluster head keeps driving the workers after a handoff, so `clusterGoals` seeds one even when
   * `seedGoalOnHandoff` is off.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object} oldAgent - the retiring session.
   * @param {object|undefined} newAgent - the created successor session.
   * @returns {{ goalId?: string, seeded?: boolean, exhausted?: boolean, blocked?: boolean }} the goal the successor now
   *   has, when any; `exhausted` when the user's goal had no rounds left.
   */
  continueGoal(chain, store, oldAgent, newAgent) {
    if (newAgent === undefined) return {}
    const goalsService = this.ctx.get('goals')
    if (typeof goalsService?.get !== 'function' || typeof goalsService?.create !== 'function') return {}
    const previous = this.goalOf(oldAgent)
    const oldEntry = chain.sessions.find(session => session.sessionId === oldAgent.id)
    const recorded = previous !== undefined && oldEntry?.goalId === previous.id
    const seededPrevious = recorded && (oldEntry.goalSeeded === true
      || (oldEntry.goalSeeded === undefined && this.auditSeeded(store, chain.chainId, previous.id)))
    // A plugin-seeded goal is replaced by a fresh one for the successor; a goal
    // the user set is inherited with its remaining rounds when inheritGoal is on.
    if (!this.config.inheritGoal || previous === undefined || seededPrevious || previous.phase === 'complete') {
      const id = this.createChainGoal(chain, store, newAgent)
      return id === undefined ? {} : { goalId: id, seeded: true }
    }
    // From here the goal is the user's (or one inherited from the user's).
    const marker = chain.goalPausedByRelay
    const pausedByRelay = previous.phase === 'paused' && marker?.sessionId === oldAgent.id && marker?.goalId === previous.id
    if (previous.phase === 'blocked') {
      // A goal blocked only because it used up its own rounds says nothing about
      // the successor: give it a fresh goal rather than stopping the chain again.
      if (previous.blockedReason?.code === 'round-limit') {
        const id = this.createChainGoal(chain, store, newAgent)
        return id === undefined ? {} : { goalId: id, seeded: true }
      }
      return { blocked: true }
    }
    if (previous.phase !== 'active' && !pausedByRelay) return {}
    const remaining = previous.maxGoalRounds - previous.roundsStarted
    if (remaining < 1) {
      this.record(store, chain.chainId, {
        kind: 'goal.inherit-skipped',
        actor: 'system',
        detail: { from: previous.id, reason: 'no rounds left' },
      })
      return { exhausted: true }
    }
    const goals = this.ctx.get('goals')
    try {
      const view = goals.create(newAgent, { objective: previous.objective, maxGoalRounds: remaining })
      this.record(store, chain.chainId, {
        kind: 'goal.inherited',
        actor: 'system',
        detail: { goalId: view?.id ?? null, from: previous.id, rounds: remaining },
      })
      return typeof view?.id === 'string' ? { goalId: view.id } : {}
    } catch (error) {
      this.warn(`could not carry the goal to ${newAgent.id}: ${error instanceof Error ? error.message : String(error)}`)
      return {}
    }
  }

  /**
   * Whether the audit says the plugin seeded this goal.
   * Entries written before the `goalSeeded` flag existed carry only the goal id.
   * @param {import('./chain-store.js').ChainStore} store - the chain's store.
   * @param {string} chainId - chain identity.
   * @param {string} goalId - the goal to look for.
   * @returns {boolean} true when a `goal.seeded` record names it.
   */
  auditSeeded(store, chainId, goalId) {
    try {
      return store.readAudit(chainId, 500).some(record => record.kind === 'goal.seeded' && record.detail?.goalId === goalId)
    } catch {
      return false
    }
  }

  /**
   * Re-arm a goal this plugin created after a Host restart or plugin reload.
   * The host disarms goals at a session-start boundary. A goal the user created is left
   * alone for that reason; only the goal recorded as this plugin's (`entry.goalId`) is resumed,
   * and never while a wrap-up or handoff is under way. It is one attempt per session load
   * (see `sessionLoaded`): a goal disarmed later by a model error, max-tokens or a person's stop is resumeStoppedGoal's (H07).
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object} agent - the chain's current live session.
   * @param {object} entry - that session's chain entry.
   * @returns {void}
   */
  rearmGoal(chain, store, agent, entry) {
    if (!this.config.rearmGoalOnReload || typeof entry?.goalId !== 'string') return
    // A handoff holds the goal before its first await; a timer-driven evaluation
    // that lands inside that handoff must not hand the rounds back. It checked
    // nothing, so it must not spend the attempt either.
    if (this.busyChains.has(chain.chainId)) return
    const stats = this.statsFor(agent.id)
    if (stats.rearmChecked) return
    stats.rearmChecked = true
    if (chain.pendingHandoff !== null && chain.pendingHandoff !== undefined) return
    if (this.isWrapping(chain)) return
    const view = this.goalOf(agent)
    if (view === undefined || view.id !== entry.goalId || view.phase !== 'active' || view.activation !== 'disarmed') return
    if (view.roundsStarted >= view.maxGoalRounds) return
    const goals = this.ctx.get('goals')
    if (typeof goals?.resume !== 'function') return
    try {
      goals.resume(agent, { id: view.id, revision: view.revision })
    } catch (error) {
      // H06: a refused re-arm is not an attempt spent: the next evaluation tries again.
      this.warn(`could not re-arm the goal of ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
      stats.rearmChecked = false
      this.scheduleEvaluate(agent.id, 2000)
      return
    }
    this.record(store, chain.chainId, { kind: 'goal.rearmed', actor: 'system', detail: { sessionId: agent.id, goalId: view.id } })
  }

  /**
   * Whether a session is in plan mode; a selected state that is not logged yet counts.
   * @param {object|undefined} agent - live agent.
   * @returns {boolean} true when plan mode is on or about to be.
   */
  planActive(agent) {
    if (agent === undefined) return false
    const planMode = this.scopedService(agent, 'planMode')
    if (typeof planMode?.get !== 'function') return false
    try {
      const state = planMode.get(agent)
      return (state?.pending ?? state?.active) === true
    } catch (error) {
      this.warn(`could not read the plan mode of ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  /**
   * Start a created session in plan mode when the session it continues is in plan mode.
   * Without it the new session silently leaves plan mode and starts editing.
   * @param {object} chain - chain record, for the audit.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object|undefined} source - the live session being continued.
   * @param {object|undefined} created - the created live session.
   * @returns {void}
   */
  inheritPlanMode(chain, store, source, created) {
    if (!this.config.inheritPlanMode || source === undefined || created === undefined) return
    if (!this.planActive(source)) return
    const planMode = this.scopedService(created, 'planMode')
    if (typeof planMode?.set !== 'function') return
    try {
      planMode.set(created, true)
    } catch (error) {
      this.warn(`could not carry plan mode to ${created.id}: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    this.record(store, chain.chainId, { kind: 'plan.inherited', actor: 'system', detail: { sessionId: created.id, from: source.id } })
  }

  /**
   * Give the chain head a native goal when it has none yet (or only a completed
   * one). An active, paused or blocked goal the user started is left untouched.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - chain store.
   * @param {object|undefined} agent - live head session.
   * @returns {string|undefined} the goal the head now runs, when created.
   */
  ensureHeadGoal(chain, store, agent) {
    if (agent === undefined) return undefined
    const goals = this.ctx.get('goals')
    if (typeof goals?.create !== 'function' || typeof goals?.get !== 'function') return undefined
    const existing = this.goalOf(agent)
    if (existing !== undefined && existing.phase !== 'complete') return undefined
    const id = this.createChainGoal(chain, store, agent)
    if (typeof id !== 'string') return undefined
    store.update(chain.chainId, (record) => {
      const entry = record.sessions.find(session => session.sessionId === agent.id)
      if (entry !== undefined) {
        entry.goalId = id
        entry.goalSeeded = true
      }
    })
    this.statsFor(agent.id).rearmChecked = true
    return id
  }

  /**
   * A session reused from an older chain whose plugin-seeded goal is still
   * active/paused/blocked (that chain failed or was deleted, so its goal never
   * completed) must not carry the old objective into a new chain. Complete that
   * old plugin goal before the new chain seeds its own; a goal the user set on
   * the session is never touched.
   * @param {import('./chain-store.js').ChainStore} store - chain store.
   * @param {string} currentChainId - chain being started/launched.
   * @param {object|undefined} agent - live session being reused.
   * @returns {void}
   */
  releaseStalePluginGoal(store, currentChainId, agent) {
    if (agent === undefined) return
    const view = this.goalOf(agent)
    if (view === undefined) return
    let seededElsewhere = false
    try {
      for (const id of store.listChainIds()) {
        if (id === currentChainId) continue
        const entry = store.readChain(id)?.sessions?.find(session => session.sessionId === agent.id && session.goalSeeded === true && session.goalId === view.id)
        if (entry !== undefined) {
          seededElsewhere = true
          break
        }
      }
    } catch { /* unreadable old chains do not block the new one */ }
    if (!seededElsewhere) return
    try {
      this.ctx.get('goals')?.complete?.(agent, { id: view.id, revision: view.revision })
    } catch (error) {
      this.warn(`could not complete the stale plugin goal ${view.id} on ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Create a goal for a session from the chain's objective and progress, whatever the config says.
   * `launchCluster` (planning session) decides on its own setting first.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object} agent - the live session that gets the goal.
   * @returns {string|undefined} id of the created goal, when any.
   */
  createChainGoal(chain, store, agent) {
    const goals = this.ctx.get('goals')
    if (goals === undefined || typeof goals.create !== 'function') {
      this.warn(`the goals service is unavailable; ${agent.id} has no goal`)
      return undefined
    }
    // H07: no progress count: it was the count when the goal was made ("0/0 features pass" at the start) and read as done.
    const objective = `${chain.objective} — relay chain ${chain.chainId}. Truth source: ${join(store.truthDir, chain.chainId)}. ${GOAL_KEEP_RULE}`
    let view
    try {
      view = goals.create(agent, { objective, maxGoalRounds: this.config.goalRoundsPerHandoff })
    } catch (error) {
      this.warn(`could not seed a goal on ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
    this.record(store, chain.chainId, {
      kind: 'goal.seeded',
      actor: 'system',
      detail: { goalId: view?.id ?? null, rounds: view?.maxGoalRounds ?? this.config.goalRoundsPerHandoff },
    })
    return view?.id ?? undefined
  }

  /**
   * Whether the head session's goal stopped only because it used up its rounds.
   * @param {object} agent - live session.
   * @returns {boolean} true when the goal blocked on its own round budget.
   */
  goalOutOfRounds(agent) {
    const view = this.goalOf(agent)
    if (view === undefined || view.phase !== 'blocked') return false
    return view.blockedReason?.code === 'round-limit'
  }

  /**
   * Hand a chain over because its head ran out of goal rounds.
   * No human action can add rounds to a session that is already blocked, so a
   * successor is the only way forward. A failed handoff falls back to the old
   * behaviour — pause behind an external blocker — instead of retrying forever.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object} agent - the blocked head session.
   * @returns {Promise<void>} settles after the handoff attempt.
   */
  async handoffOutOfRounds(chain, store, agent) {
    if (this.busyChains.has(chain.chainId)) return
    if (chain.pendingHandoff !== null && chain.pendingHandoff !== undefined) return
    if (chain.status === 'done' || chain.status === 'failed') return
    this.record(store, chain.chainId, {
      kind: 'supervisor.decision',
      actor: 'system',
      detail: { action: 'handoff', reason: 'goal-rounds', sessionId: agent.id },
    })
    try {
      await this.handoff(chain, agent, 'goal-rounds', store)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.warn(`handoff after the goal ran out of rounds failed for ${chain.chainId}: ${message}`)
      try {
        this.recordBlocker(store, chain.chainId, {
          kind: 'external',
          who: 'human',
          action: `goal ran out of rounds and the automatic handoff failed: ${message}`,
        })
      } catch (recordError) {
        this.warn(`could not record the failed handoff for ${chain.chainId}: ${recordError instanceof Error ? recordError.message : String(recordError)}`)
      }
    }
  }

  /**
   * Keep the chain honest about a blocked goal.
   * A blocked goal stops automatic continuation, so an active chain would sit
   * still while the panel claims it is running. The blocker is tagged so that
   * resuming or clearing the goal releases the chain again.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object} agent - the chain's current session.
   * @returns {boolean} true when a blocked goal stops this evaluation.
   */
  syncGoalBlocker(chain, store, agent) {
    const goals = this.ctx.get('goals')
    if (goals === undefined || typeof goals.get !== 'function') return false
    let view
    try {
      view = goals.get(agent)
    } catch (error) {
      this.warn(`could not read the goal of ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
    const existing = chain.blocker
    const goalOwned = existing !== null && existing !== undefined
      && existing.kind === 'external'
      && typeof existing.action === 'string'
      && existing.action.startsWith(GOAL_BLOCKER_PREFIX)
    const relayBlocked = view?.phase === 'blocked' && view.blockedReason?.code === 'relay-blocker'
    if (view === undefined || view.phase !== 'blocked' || relayBlocked) {
      if (goalOwned) {
        this.recordBlocker(store, chain.chainId, null)
        // M40: scripts/relay-metrics.mjs counts the wait from blocker.set to blocker.cleared.
        this.record(store, chain.chainId, { kind: 'blocker.cleared', actor: 'system', detail: { kind: existing.kind, action: existing.action, why: 'goal-resumed' } })
      }
      return false
    }
    const reason = view.blockedReason?.message ?? 'no explanation recorded'
    // H02: a goal out of rounds cannot be resumed (DSH refuses it until maxGoalRounds is raised). With automatic handoff
    // on, the evaluation hands the chain to a successor with fresh rounds: no blocker, no pause, nothing in decisions.md.
    // A goal-change listener cannot hand off itself (DSH refuses the deliveries), so it asks for that evaluation.
    const outOfRounds = view.blockedReason?.code === 'round-limit'
    if (outOfRounds && this.config.autoHandoff) {
      if (goalOwned) this.recordBlocker(store, chain.chainId, null)
      this.scheduleEvaluate(agent.id, 0)
      return false
    }
    const action = outOfRounds
      ? GOAL_BLOCKER_PREFIX + ' 链头 ' + agent.id + ' 的目标续跑轮次用完了（' + (view.maxGoalRounds ?? '?') + ' 轮），自动交接关着，链停在这里。在中继面板按「立即交接」把链交给有新轮次的会话（交接说明过期时会先叫它收尾，收尾后再按一次）；或在设置里打开自动交接。'
      : GOAL_BLOCKER_PREFIX + ' ' + reason + ' Resume or clear the goal in the composer, then resume this chain.'
    if (goalOwned && existing.action === action) return this.config.pauseOnExternalBlocker
    this.record(store, chain.chainId, {
      kind: 'supervisor.decision',
      actor: 'system',
      detail: { action: 'pause', reason: 'goal-blocked', goalId: view.id, code: view.blockedReason?.code ?? null },
    })
    this.recordBlocker(store, chain.chainId, { kind: 'external', who: 'human', action })
    // M40: a head's blocked goal waits for a person: in the audit as such, so it counts as waiting time.
    this.record(store, chain.chainId, { kind: 'blocker.set', actor: 'system', detail: { kind: 'external', action } })
    // With pauses disabled for external blockers the chain keeps handing off,
    // which is how a successor gets a fresh goal-round budget.
    return this.config.pauseOnExternalBlocker
  }

  /** Stop the retired session from continuing on its own. */
  retire(oldAgent, chain, newSessionId, handoffNo) {
    // H17: what the retired head had not taken in yet goes on to its successor, not away with its inbox.
    const carried = this.carriedFrom(oldAgent)
    // DSH has no retire(): abort the old turn so a mid-turn handoff does not let the
    // retired head keep spending tokens or editing files until it reaches a final answer.
    this.cancelAgent(oldAgent, `relay handoff to ${newSessionId}`)
    // L01: a successor the plugin opened leaves the sidebar with its retirement; the session the person started the
    // chain in stays where they put it.
    const leg = chain.sessions?.find(session => session.sessionId === oldAgent.session?.id)
    if (leg !== undefined && openedByRelay(leg)) void this.archiveSession(leg.sessionId)
    if (carried.length > 0) this.handOnCarried(chain, oldAgent.session?.id ?? oldAgent.id, newSessionId, carried)
    if (this.config.notifyOldSession) {
      try {
        oldAgent.inject(relayMessage(renderRetireNotice({ chainId: chain.chainId, newSessionId, handoffNo })))
      } catch (error) {
        this.warn(`could not notify the retired session: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (!this.config.pauseGoalOnRetire) return
    try {
      const goals = this.ctx.get('goals')
      const view = this.goalOf(oldAgent)
      // The handoff disarmed this goal before it started, so the phase decides:
      // a retired session must not keep a goal that a later resume would run.
      if (view !== undefined && view.phase === 'active') {
        this.pauseGoalAsRelay(goals, oldAgent, { id: view.id, revision: view.revision })
      }
    } catch (error) {
      this.warn(`could not pause the retired session's goal: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * H17: what a retiring head has not taken in: the plugin's held notices, its inbox (a person's queued words, the
   * plugin's follow-ups such as a worker's question), and a person's words of a turn the handoff cuts off.
   * @param {object} agent - the retiring head.
   * @returns {Array<string>} the lines to hand on, in order.
   */
  carriedFrom(agent) {
    const sessionId = typeof agent.id === 'string' ? agent.id : agent.session?.id
    const lines = []
    const textOf = message => (Array.isArray(message?.content) ? message.content : []).filter(block => block?.type === 'text').map(block => block.text).join('\n').trim()
    if (agent.status !== 'idle') {
      for (const item of this.stats.get(sessionId)?.turnWords ?? []) {
        lines.push(item.notice ? item.text : `A person said this to the previous head, which was answering it when it was retired: ${item.text}`)
      }
    }
    for (const item of this.pendingNotices.get(sessionId) ?? []) lines.push(item.text)
    for (const message of [...(agent.inbox?.nextStep ?? []), ...(agent.inbox?.nextTurn ?? [])]) {
      const text = textOf(message)
      if (text.length === 0) continue
      if (message.source?.kind === 'user') lines.push(`A person said this to the previous head, which had not read it yet: ${text}`)
      else if (message.source?.kind === 'relay') lines.push(text)
    }
    return lines
  }

  /**
   * H17: hand what the retired head left unread to its successor: held for its next step while it works, kept as
   * untold (deliverUntold) when it is not loaded.
   * @returns {void}
   */
  handOnCarried(chain, fromSessionId, newSessionId, lines) {
    const text = ['<relay_handoff_carried>', `The previous head ${fromSessionId} was retired before it took these in; they are yours now:`, ...lines, '</relay_handoff_carried>'].join('\n')
    try {
      const { store } = this.findChain(chain.chainId)
      if (!this.notifyAgent(this.ctx.get('agents')?.get?.(newSessionId), text)) this.keepUntold(store, chain.chainId, 'head', text)
      this.record(store, chain.chainId, { kind: 'handoff.carried', actor: 'system', detail: { from: fromSessionId, to: newSessionId, count: lines.length } })
    } catch (error) {
      this.warn(`could not hand on what ${fromSessionId} left unread: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * A relay message carrying plugin notices; its id is remembered so a handoff that cuts the turn that took it in
   * hands it on (H17), unlike the plugin's own prompts (a wrap-up, a brief).
   * @param {string} text - the notices.
   * @returns {object} the message.
   */
  noticeMessage(text) {
    const message = relayMessage(text)
    this.noticeIds ??= new Set()
    this.noticeIds.add(message.id)
    if (this.noticeIds.size > 200) this.noticeIds.delete(this.noticeIds.values().next().value)
    return message
  }

  /**
   * H17: a person's words and the plugin's notices a member session's turn took in, so a handoff that cuts the turn
   * off hands them on.
   * @param {string} sessionId - the session.
   * @param {{ type: string, data?: object }} event - its turn/start or user/message event.
   * @returns {void}
   */
  noteTurnWords(sessionId, event) {
    if (!this.members.has(sessionId)) return
    const stats = this.statsFor(sessionId)
    if (event.type === 'turn/start') {
      stats.turnWords = []
      return
    }
    const message = Array.isArray(event.data?.content) ? event.data : event.data?.message
    const notice = message?.source?.kind === 'relay'
    if (notice && !this.noticeIds?.has(message.id)) return
    const text = (Array.isArray(message?.content) ? message.content : []).filter(block => block?.type === 'text').map(block => block.text).join('\n').trim()
    if (text.length > 0) stats.turnWords = [...(stats.turnWords ?? []), { notice, text }].slice(-10)
  }

  /**
   * H17: notices held in memory would go with the plugin on a reload (saving the settings reloads it): they are kept
   * as untold, which deliverUntold sends once the session is next idle.
   * @returns {void}
   */
  keepHeldNotices() {
    for (const [sessionId, items] of this.pendingNotices) {
      if (items.length === 0) continue
      try {
        const membership = this.membershipForSession(sessionId)
        if (membership === undefined || membership === null) continue
        const { chain, store } = membership
        this.keepUntold(store, chain.chainId, sessionId === chain.currentSessionId ? 'head' : sessionId, items.map(item => item.text).join('\n'))
      } catch (error) {
        this.warn(`could not keep the held notices of ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  /** Stop every pending action on unload. */
  dispose() {
    this.keepHeldNotices()
    this.unloaded = true
    this.gate.close()
    // F09: an in-flight aftercare create keeps its duty claim until it settles and records the created session under
    // that claim; releaseAll must not delete the duty file early (the next relayd would open a second session).
    const aftercareDeferred = this.aftercare?.dispose() === true
    this.flushPendingUsage()
    try {
      this.jobsCleanup?.()
    } catch {
      /* the jobs registry may already be disposed with the agent context */
    }
    this.jobsCleanup = null
    this.jobsObserved = false
    this.jobsById.clear()
    this.pendingNotices.clear()
    for (const sessionId of [...(this.reviewerActivations?.keys() ?? [])]) this.releaseReviewerActivation?.(sessionId, 'plugin disposed')
    this.locks.dispose()
    for (const timer of this.timers.values()) clearTimeout(timer.handle)
    this.timers.clear()
    for (const handle of this.groupSlotTimers.values()) clearTimeout(handle)
    this.groupSlotTimers.clear()
    for (const handle of this.delegationTimers.values()) clearTimeout(handle)
    this.delegationTimers.clear()
    for (const handle of this.heldPassTimers.values()) clearTimeout(handle)
    this.heldPassTimers.clear()
    this.slotWaiters.clear()
    this.misses.clear()
    this.statusCache = null
    this.busyAgents.clear()
    this.busyChains.clear()
    this.finishingChains.clear()
    this.stats.clear()
    this.members.clear()
    this.freshSessions.clear()
    this.stores.clear()
    clearInterval(this.claimWatch)
    this.claims.releaseAll({ keep: aftercareDeferred && typeof this.aftercare?.duty === 'string' ? [this.aftercare.duty] : [] })
    releaseAllToolPolicies(this)
    // K11: a verify outliving its relayd keeps files and ports busy and reports to nobody.
    stopVerifyRuns()
  }
}

/** OPT27: the method groups moved to their own modules, installed like class methods (not enumerable). */
for (const methods of [verifyMethods, reviewMethods, clusterMethods, viewMethods, sourcesMethods, mappingMethods, originMethods, problemMethods, attemptMethods, mergeCheckMethods, copyMethods, delegationMethods, holdMethods, reviewModelMethods, walkMethods, lessonMethods]) {
  const descriptors = Object.getOwnPropertyDescriptors(methods)
  for (const descriptor of Object.values(descriptors)) descriptor.enumerable = false
  Object.defineProperties(RelayEngine.prototype, descriptors)
}
