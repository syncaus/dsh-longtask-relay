/**
 * OPT27: RelayEngine methods for verify commands: their approval, the runs, the plugin-run upkeep commands, and the settings around them.
 * Moved out of engine.js unchanged; engine.js installs them on RelayEngine.prototype, so `this` is the engine.
 * Import lib/engine.js, never this module on its own: the two import each other, and engine.js must load first.
 */
import { noSpace } from './cluster-storage.js'
import { commandRef } from './approval-ref.js'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { RELAY_CODES, RelayError } from './chain-store.js'
import { preconditionFailed, preconditionReasons, changedFiles, changedFilesAsync, completeContentFingerprintAsync, completeContentMapAsync, defaultPwsh, fingerprintOf, sharedPartsPrint, scrubbedVerifyEnv, droppedChecks, extendsCommand, gateSegments, importedFiles, lineBreakOf, executedPaths, outputNames, readOnlyCommand, resolveVerify, ROOT_SLOTS, scopedFingerprintAsync, trackedUnderAsync, uncommittedFilesAsync, uncoveredFiles, underPrefixes, verifyHints, scriptsDigest, verifyScripts, STOPPED_TEXT } from './verify.js'
import { renderHeldPassNotice, renderUpkeepNotice, rulingLines, renderGreenBeforeWorkNotice, renderTrialTimedOutNotice, upkeepExit } from './prompts.js'

/** #121 M1: how long the trial run of a verify command before the work may take: it only tells whether the command passes already. */
const TRIAL_LIMIT_MS = 300_000

/** GitHub #79: output of a run that failed for a module not installed (Node, TypeScript, Python). */
export const MISSING_MODULE = /Cannot find module|Cannot find package|ERR_MODULE_NOT_FOUND|error TS2307|ModuleNotFoundError|No module named/
import { approveDefaults, defaultsApproved, readProjectDefaults } from './project-defaults.js'
import { blockerUserWords, clipTail, runSummary, relayMessage, UPKEEP_COMMANDS, upkeepTail } from './engine.js'
import { tmpdir } from 'node:os'
import { FEATURE_FAILURES_MAX } from './engine-attempts.js'

/**
 * GitHub #17: what every verify command of a chain gets in its environment. RELAY_BASE is the commit the chain started
 * from: a check like "a commit on this branch fixes it" can use $RELAY_BASE..HEAD, which a merge into main does not empty
 * the way origin/main..HEAD does.
 * @param {object} chain - chain record.
 * @returns {object} environment variables.
 */
function verifyEnv(chain) {
  return typeof chain.baseCommit === 'string' && chain.baseCommit.length > 0 ? { RELAY_BASE: chain.baseCommit } : {}
}

/** #116 8.6: a wait for the chain's verify lane this long or longer is noted on the audit (verify.waited). */
export const VERIFY_WAIT_NOTED_MS = 5000

/**
 * DSH #6 M2: variables that name the terminal or the service run the host was started from: another one after every
 * restart, and nothing a verify command judges the code by.
 */
const SESSION_NAMES = /^(?:_|SHLVL|PWD|OLDPWD|WINDOWID|TERM|COLORTERM|TERM_PROGRAM(?:_VERSION)?|TERM_SESSION_ID|ITERM_(?:SESSION_ID|PROFILE)|LC_TERMINAL(?:_VERSION)?|WT_(?:SESSION|PROFILE_ID)|SESSIONNAME|TMUX(?:_PANE)?|STY|SSH_(?:CLIENT|CONNECTION|TTY|AUTH_SOCK|AGENT_PID)|XDG_SESSION_ID|INVOCATION_ID|JOURNAL_STREAM|SYSTEMD_EXEC_PID|MEMORY_PRESSURE_(?:WATCH|WRITE)|GPG_TTY|(?:VSCODE|CURSOR|KITTY|WEZTERM|ALACRITTY|KONSOLE|GNOME_TERMINAL|ZELLIJ)_.+)$/i

export const verifyMethods = {
  /**
   * K38: a human sets a feature's verify command (or the chain's verifyFull, featureId '@full') in the panel.
   * The command a human typed counts as approved for that use; a feature that passed under the old command is
   * reopened; an open proposal for it is answered by this; idle workers go on at once.
   * @param {{ chainId: string, featureId: string, command: string }} input - the new command.
   * @returns {{ chainId: string, featureId: string, command: string, previous: string, reopened: boolean, woken: Array<string> }} result.
   */
  setVerify({ chainId, featureId, command }) {
    const text = typeof command === 'string' ? command.trim() : ''
    // GitHub #106: the remote gate is optional; an empty command turns it off.
    if (typeof featureId !== 'string' || featureId.length === 0 || (text.length === 0 && featureId !== '@remote')) throw new RelayError(RELAY_CODES.invalid, 'featureId and a non-empty command are required')
    // GitHub #37: a line break (\r or \n) in a pasted command is text pasted along with it; sh would run each line apart.
    // GitHub #49: a long command copied from a terminal breaks where the terminal wrapped it; say where, and the one line.
    const broken = lineBreakOf(text)
    if (broken !== null) throw new RelayError(RELAY_CODES.invalid, `a verify command is one line; this one has a line break at character ${broken.at}, which looks like a terminal's wrap (or text pasted along with it). Without the line breaks it reads: ${broken.joined.slice(0, 2000)}`)
    const { chain, store } = this.findChain(chainId)
    if (chain.status === 'reviewing' || chain.status === 'awaiting_acceptance' || chain.status === 'done') {
      throw new RelayError('chain_under_review', `chain ${chain.chainId} is ${chain.status}; verify commands are settled before the review starts`)
    }
    const document = store.readFeatures(chain.chainId)
    if (document === undefined) throw new RelayError(RELAY_CODES.notFound, `chain ${chain.chainId} has no features.json`)
    let previous
    let reopened = false
    // GitHub #49: verifyFast and statusCheck are set here too, not only verifyFull.
    const field = ROOT_SLOTS[featureId]
    if (field !== undefined) {
      previous = String(document[field] ?? '')
      store.writeFeatures(chain.chainId, { ...document, [field]: text })
    } else {
      const feature = document.features.find(entry => entry.id === featureId)
      if (feature === undefined) throw new RelayError(RELAY_CODES.invalid, `feature ${featureId} does not exist`)
      previous = feature.verify
      reopened = feature.passes === true && feature.verify.trim() !== text
      store.patchFeatures(chain.chainId, [{
        id: featureId,
        verify: text,
        ...(reopened ? { passes: false, verification: null, acceptedBy: null, acceptedAt: null } : {}),
      }], { humanVerify: true })
    }
    const after = store.readFeatures(chain.chainId)
    const resolved = field !== undefined ? text : resolveVerify({ verify: text }, after)
    // GitHub #82 V6: sealed with the scripts of the command it resolves to (a root name such as verifyFull included).
    if (resolved.length > 0) this.guard.approveCommands(chain.chainId, [{ command: resolved, uses: [featureId], scripts: this.scriptsOf(chain.chainId, after, resolved) }])
    if (chain.verifyProposals?.[featureId] !== undefined) {
      store.update(chain.chainId, (record) => { delete record.verifyProposals[featureId] })
    }
    this.statusCache = null
    this.record(store, chain.chainId, { kind: 'feature.verify-set', actor: 'human', detail: { ids: [featureId], command: text, previous, reopened } })
    if (reopened) this.record(store, chain.chainId, { kind: 'feature.reopened', actor: 'human', detail: { id: featureId } })
    this.trialRunnable(chain.chainId) // GitHub #82 V4
    const resumed = this.resumeWorkersWaitingForVerify(chain.chainId, 'a human set and approved its verify command')
    const woken = resumed.length > 0 ? [...new Set(resumed.flatMap(item => item.woken ?? []))] : this.wakeWorkers(chain.chainId, 'verify-set')
    return { chainId: chain.chainId, featureId, command: text, previous, reopened, drops: droppedChecks(previous, text), woken, resumed }
  },

  /**
   * K45 (GitHub #15): a human lets the next finish pass although verifyFull fails (a CI it reads is down for reasons
   * that are not the code's, say). Valid for one finish that gets past the final run; the reason goes to the audit.
   * @param {{ chainId: string, reason: string }} input - chain and why.
   * @returns {object} the waiver.
   */
  waiveVerifyFull({ chainId, reason }) {
    const text = typeof reason === 'string' ? reason.trim() : ''
    if (text.length === 0) throw new RelayError(RELAY_CODES.invalid, 'a reason is required to waive verifyFull')
    const { chain, store } = this.findChain(chainId)
    if (chain.status === 'reviewing' || chain.status === 'awaiting_acceptance' || chain.status === 'done') {
      throw new RelayError('chain_under_review', `chain ${chain.chainId} is ${chain.status}; verifyFull is settled before the review starts`)
    }
    const document = store.readFeatures(chain.chainId)
    const remote = String(document?.remoteGate ?? '').trim()
    if (String(document?.verifyFull ?? '').trim().length === 0 && remote.length === 0) throw new RelayError(RELAY_CODES.invalid, `chain ${chain.chainId} has no verifyFull or remoteGate to waive`)
    // GitHub #106: one waiver covers both whole-project gates, each as it is now.
    // M02: the remoteGate only when there is no verifyFull it could be meant for, or it failed already: a waiver of
    // verifyFull (given while the final run goes on, say) does not let a gate nobody saw fail through unrun or failing.
    const full = String(document.verifyFull ?? '').trim()
    const remoteCovered = remote.length > 0 && (full.length === 0 || chain.remoteFailed === remote)
    const waiver = { reason: text, by: 'human', at: new Date().toISOString(), command: full, ...(remoteCovered ? { remote } : {}) }
    store.update(chain.chainId, (record) => { record.verifyFullWaiver = waiver })
    this.statusCache = null
    this.record(store, chain.chainId, { kind: 'verify.full-waiver-set', actor: 'human', detail: { command: document.verifyFull, reason: text } })
    this.nudgeFinish(chain.chainId, 'waived verifyFull for one finish')
    return { chainId: chain.chainId, waiver, woken: this.wakeWorkers(chain.chainId, 'verify-full-waived') }
  },

  /**
   * OPT9: the human's standing rulings for a chain: decisions the sessions act on instead of stopping to ask (push to
   * main, rerun the build, what partial coverage is fine). Every prompt that sets a session to work carries them, and
   * the current session and the live workers are told at once. Empty text clears them.
   * @param {{ chainId: string, text: string }} input - the rulings as the human wrote them.
   * @returns {{ chainId: string, standingRulings: object|null }} what is stored.
   */
  /**
   * GitHub #62: the time limit of one verify command of a chain: the setting, or the project's defaults when they ask
   * for more (the settings page can always raise it).
   * @param {object} chain - chain record.
   * @returns {number} seconds.
   */
  timeoutOf(chain) {
    const own = chain?.verifyTimeoutSeconds
    return Number.isInteger(own) ? Math.max(own, this.config.verifyTimeoutSeconds) : this.config.verifyTimeoutSeconds
  },

  /**
   * GitHub #62: a new chain reads the workspace's .relay/defaults.json. Content a human approved for this workspace
   * before takes effect at once; other content waits for the human in the panel (and holds the freeze of the list).
   * @param {object} chain - the new chain.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @returns {object|undefined} what the start result says about it.
   */
  adoptProjectDefaults(chain, store) {
    const found = readProjectDefaults(chain.cwd)
    if (found === null) return undefined
    if ('issue' in found) {
      this.record(store, chain.chainId, { kind: 'defaults.invalid', actor: 'system', detail: { file: found.file, issue: found.issue } })
      return { file: found.file, issue: `${found.issue}; the file is not used` }
    }
    const approved = defaultsApproved(this.homeDir(), chain.cwd, found.hash)
    store.update(chain.chainId, (record) => { record.projectDefaults = { file: found.file, hash: found.hash, defaults: found.defaults, status: 'pending', at: new Date().toISOString() } })
    this.record(store, chain.chainId, { kind: 'defaults.found', actor: 'system', detail: { file: found.file, hash: found.hash, approvedBefore: approved } })
    if (approved) {
      this.applyProjectDefaults(chain.chainId, 'approved before')
      return { file: found.file, status: 'approved', applied: Object.keys(found.defaults) }
    }
    this.statusCache = null
    return { file: found.file, status: 'pending', waitingFor: 'a human to approve it in the relay panel; the feature list is not frozen before', defaults: found.defaults }
  },

  /**
   * @private GitHub #82 V11: approved defaults whose file, or a script its plan checks run, changed since go back to the
   * human (or out of use, the file gone or broken) before a plan check runs again.
   * @returns {boolean} whether the approved content is still what is on disk.
   */
  defaultsUnchanged(chain, store) {
    if (chain.projectDefaults?.status !== 'approved' || (chain.projectDefaults.defaults?.planChecks ?? []).length === 0) return true
    const found = readProjectDefaults(chain.cwd)
    if (found !== null && !('issue' in found) && found.hash === chain.projectDefaults.hash) return true
    if (found === null || 'issue' in found) {
      store.update(chain.chainId, (record) => { record.projectDefaults = { ...record.projectDefaults, status: 'ignored', decidedAt: new Date().toISOString() } })
      this.record(store, chain.chainId, { kind: 'defaults.changed', actor: 'system', detail: { file: chain.projectDefaults.file, now: found === null ? 'gone' : found.issue } })
    } else {
      store.update(chain.chainId, (record) => { record.projectDefaults = { file: found.file, hash: found.hash, defaults: found.defaults, status: 'pending', at: new Date().toISOString() } })
      this.record(store, chain.chainId, { kind: 'defaults.changed', actor: 'system', detail: { file: found.file, hash: found.hash } })
      if (defaultsApproved(this.homeDir(), chain.cwd, found.hash)) this.applyProjectDefaults(chain.chainId, 'approved before')
    }
    this.statusCache = null
    return false
  },

  /** @private Put approved project defaults into effect on a chain. */
  applyProjectDefaults(chainId, how) {
    const { chain, store } = this.findChain(chainId)
    const defaults = chain.projectDefaults?.defaults ?? {}
    store.update(chain.chainId, (record) => {
      record.projectDefaults = { ...record.projectDefaults, status: 'approved', decidedAt: new Date().toISOString() }
      if (defaults.verifyTimeoutSeconds !== undefined) record.verifyTimeoutSeconds = defaults.verifyTimeoutSeconds
    })
    this.record(store, chain.chainId, { kind: 'defaults.applied', actor: 'human', detail: { how, keys: Object.keys(defaults) } })
    // Rulings the human already wrote for this chain in the panel are theirs: the file's do not replace them.
    if (typeof defaults.standingRulings === 'string' && chain.standingRulings == null) this.setStandingRulings({ chainId: chain.chainId, text: defaults.standingRulings })
    this.statusCache = null
  },

  /**
   * GitHub #62: the human approves the project's defaults for this chain (and every later chain of the workspace with
   * the same content), or leaves them unused for this chain.
   * @param {{ chainId: string, approve: boolean }} input - chain and decision.
   * @returns {{ chainId: string, status: string }} the outcome.
   */
  decideProjectDefaults({ chainId, approve }) {
    const { chain, store } = this.findChain(chainId)
    if (chain.projectDefaults?.status !== 'pending') throw new RelayError(RELAY_CODES.invalid, `chain ${chain.chainId} has no project defaults waiting for a decision`)
    if (approve) {
      approveDefaults(this.homeDir(), chain.cwd, chain.projectDefaults.hash)
      this.applyProjectDefaults(chain.chainId, 'approved in the panel')
    } else {
      store.update(chain.chainId, (record) => { record.projectDefaults = { ...record.projectDefaults, status: 'ignored', decidedAt: new Date().toISOString() } })
      this.record(store, chain.chainId, { kind: 'defaults.ignored', actor: 'human', detail: { file: chain.projectDefaults.file } })
      this.statusCache = null
    }
    const head = typeof chain.currentSessionId === 'string' ? this.ctx.get('agents')?.get(chain.currentSessionId) : undefined
    try {
      this.notifyAgent(head, [
        '<relay_project_defaults>',
        approve
          ? `The human approved ${chain.projectDefaults.file} for chain ${chain.chainId}${chain.projectDefaults.defaults.planChecks ? ': its planChecks run before the feature list is frozen' : ''}. Checkpoint again (relay_checkpoint) to freeze the list.`
          : `The human left ${chain.projectDefaults.file} unused for chain ${chain.chainId}. Checkpoint again (relay_checkpoint) to freeze the list without it.`,
        '</relay_project_defaults>',
      ].join('\n'))
    } catch (error) {
      this.warn(`could not tell ${chain.currentSessionId} about the project defaults: ${error instanceof Error ? error.message : String(error)}`)
    }
    return { chainId: chain.chainId, status: approve ? 'approved' : 'ignored' }
  },

  /** @private the Host's home, where the approvals of project defaults are kept beside the seals. */
  homeDir() {
    return dirname(this.seals.dir)
  },

  /**
   * GitHub #62: the plan checks of a chain whose list is not frozen yet, with the key of the truth files they would
   * judge now; null when there are none to run (no approved planChecks, the list frozen, or they passed on these files).
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @returns {{ commands: Array<string>, key: string }|null}
   */
  planChecksDue(chain, store) {
    const commands = chain.projectDefaults?.status === 'approved' ? chain.projectDefaults.defaults?.planChecks ?? [] : []
    if (commands.length === 0 || chain.status === 'planning') return null
    if (this.fingerprints.get(chain.chainId) !== undefined || this.guard.armed(chain.chainId)) return null
    const paths = store.paths(chain.chainId)
    const key = createHash('sha256').update([paths.features, paths.plan, paths.spec].map((path) => { try { return readFileSync(path, 'utf8') } catch { return '' } }).join('\0')).digest('hex')
    return { commands, key }
  },

  /**
   * GitHub #62: run the project's plan checks on the truth files as they are, before a checkpoint that may freeze the
   * list. The result is kept by the truth files' key; the freeze is refused unless it passed on the same key.
   * @param {string} chainId - chain identity.
   * @returns {Promise<void>}
   */
  async runPlanChecksFor(agent, chainId) {
    await this.runPlanChecks(this.resolveChain(agent, chainId).chain.chainId)
  },

  /** @see runPlanChecksFor: the same, by chain id. */
  async runPlanChecks(chainId) {
    const { chain, store } = this.findChain(chainId)
    if (!this.defaultsUnchanged(chain, store)) return
    const due = this.planChecksDue(chain, store)
    if (due === null || (chain.planCheck?.key === due.key)) return
    await this.runSerialized(chain.chainId, async () => {
      if (this.unloaded) return
      const results = []
      for (const command of due.commands) {
        if (!this.defaultsUnchanged(chain, store)) return
        const run = await this.runCommand(command, { cwd: chain.cwd, timeoutMs: this.timeoutOf(chain) * 1000, env: { ...verifyEnv(chain), RELAY_TRUTH_DIR: store.paths(chain.chainId).dir }, chain, mayRun: () => (this.defaultsUnchanged(chain, store) ? null : 'the project defaults changed') })
        // The plugin is unloaded: what did not run, or was cut off, is no answer; the next one asks again. Nor is a check
        // whose defaults changed while it waited for room.
        if (this.unloaded || !this.defaultsUnchanged(chain, store)) return
        results.push({ command, exitCode: run.exitCode, timedOut: run.timedOut === true, tail: clipTail(run.outputTail) })
        if (run.exitCode !== 0) break
      }
      const ok = results.length === due.commands.length && results.every(result => result.exitCode === 0)
      store.update(chain.chainId, (record) => { record.planCheck = { key: due.key, ok, at: new Date().toISOString(), results } })
      this.record(store, chain.chainId, { kind: 'plan-checks.ran', actor: 'system', detail: { ok, results: results.map(({ command, exitCode, timedOut }) => ({ command, exitCode, timedOut })) } })
    })
  },

  /**
   * GitHub #62: why the list may not be frozen yet because of the project's defaults, or undefined.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @returns {object|undefined} a checkpoint refusal.
   */
  defaultsHoldFreeze(chain, store) {
    if (chain.projectDefaults?.status === 'pending') {
      return { ok: false, code: 'defaults_unapproved', message: `${chain.projectDefaults.file} waits for a human to approve it in the relay panel (or leave it unused) before the feature list is frozen. Go on with work that does not need the frozen list, and checkpoint again later.` }
    }
    const due = this.planChecksDue(chain, store)
    if (due === null) return undefined
    const check = store.readChain(chain.chainId)?.planCheck
    if (check?.key === due.key && check.ok) return undefined
    if (check?.key !== due.key) return { ok: false, code: 'plan_checks_pending', message: 'the plan checks of the project defaults have not run on the truth files as they are now; checkpoint again through relay_checkpoint, which runs them.' }
    const failed = check.results.find(result => result.exitCode !== 0) ?? check.results.at(-1)
    return {
      ok: false,
      code: 'plan_checks_failed',
      message: `the project's plan check ${failed?.command ?? ''} ${failed?.timedOut ? 'timed out' : `exited ${failed?.exitCode ?? 'none'}`} on features.json and PLAN.md as they are: the list is not frozen. Fix what it reports (the plan, the order, an acceptance item, a dependsOn) and checkpoint again.`,
      planChecks: check.results,
    }
  },

  setStandingRulings({ chainId, text, seen }) {
    if (typeof text !== 'string') throw new RelayError(RELAY_CODES.invalid, 'text must be a string')
    const body = text.trim()
    if (body.length > 4000) throw new RelayError(RELAY_CODES.invalid, 'standing rulings are limited to 4000 characters')
    const { chain, store } = this.findChain(chainId)
    if (chain.status === 'done') throw new RelayError(RELAY_CODES.invalid, `chain ${chain.chainId} is done`)
    const rulings = body.length === 0 ? null : { text: body, by: 'human', at: new Date().toISOString() }
    store.update(chain.chainId, record => {
      if (seen !== undefined && seen !== JSON.stringify(record.standingRulings ?? null)) {
        throw new RelayError('stale_context', '常设裁定已由其他窗口更新，请刷新并合并修改。')
      }
      record.standingRulings = rulings
    })
    this.statusCache = null
    this.record(store, chain.chainId, { kind: 'rulings.set', actor: 'human', detail: { text: body } })
    if ((rulings !== null || chain.standingRulings) && chain.status !== 'paused') {
      const message = rulings ? `The human set standing rulings for chain ${chain.chainId}.`
        : 'The human cleared the previous standing rulings. Do not rely on them for any further decision or permission.'
      const notice = ['<relay_standing_rulings>', message, ...rulingLines(body), '</relay_standing_rulings>'].join('\n')
      const live = chain.sessions.filter(session => (session.retiredAt === null || session.retiredAt === undefined) && session.role !== 'reviewer'
        && (session.sessionId === chain.currentSessionId || this.isWorker(session)))
      for (const session of live) {
        try {
          this.notifySession(session.sessionId, notice, { deliver: 'inject' })
        } catch (error) {
          this.warn(`could not tell ${session.sessionId} the standing rulings: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    return { chainId: chain.chainId, standingRulings: rulings }
  },

  /**
   * K33: record verify commands a session proposes for features that already have one.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {string} actor - proposing session.
   * @param {Array<{ id: string, command: string }>} proposals - feature ids and commands.
   * @returns {void}
   */
  proposeVerify(chain, store, actor, proposals) {
    const at = new Date().toISOString()
    store.update(chain.chainId, (record) => {
      record.verifyProposals = { ...(record.verifyProposals ?? {}) }
      for (const { id, command } of proposals) record.verifyProposals[id] = { command, by: actor, at }
    })
    this.statusCache = null
    this.record(store, chain.chainId, { kind: 'feature.verify-proposed', actor, detail: { proposals } })
    // A new command that keeps the old one whole and only adds checks to it loosens nothing: approved here, not asked.
    // Review of 1.15.0 (M28): so is one that replaces a command that never passed and failed on its shell's syntax.
    const auto = []
    const document = store.readFeatures(chain.chainId)
    for (const entry of this.verifyProposalsOf(store.readChain(chain.chainId) ?? chain, document)) {
      if (!proposals.some(proposal => proposal.id === entry.id)) continue
      const syntax = ROOT_SLOTS[entry.id] === undefined && this.shellSyntaxReplaceable(chain.chainId, store, entry.id, resolveVerify({ verify: entry.previous }, document))
      if (!syntax && !extendsCommand(entry.previous, entry.command)) continue
      try {
        this.decideVerifyProposal({ chainId: chain.chainId, featureId: entry.id, approve: true, by: 'auto', ...(syntax ? { why: 'replaces a command that never passed and failed on its shell\'s syntax' } : {}) })
        auto.push(entry.id)
      } catch (error) {
        this.warn(`could not approve the verify proposal for ${entry.id} by itself: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return auto
  },

  /**
   * GitHub #49: a retired session a human still talks to proposes verify commands (a feature's, or a project-level
   * one); nothing else it sends is taken. The proposals wait for the human in the panel like any other, and the
   * chain's current session is told when they decide.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object} agent - the retired session.
   * @param {Array<{ id: string, verify: string }>} features - feature proposals.
   * @param {Array<{ id: string, command: string }>} commands - project-level proposals, by slot.
   * @param {string} [note] - GitHub #70: what the retired session passes on to the chain's current session.
   * @returns {object} what was proposed.
   */
  proposeFromRetired(chain, store, agent, features, commands, note) {
    // GitHub #70: a note goes to the head now and into PROGRESS, so a later leg reads it too.
    let noted
    if (typeof note === 'string' && note.trim().length > 0) {
      // A reviewer, even retired, does not talk to the builders: its review stays its own.
      if (chain.sessions.find(entry => entry.sessionId === agent.session.id)?.role === 'reviewer') throw new RelayError('reviewer_read_only', 'a reviewer passes no note to the chain; its verdict is its word')
      // Checked before the note is written, so a refused call leaves nothing to send twice.
      if (features.length + commands.length > 0 && ['reviewing', 'awaiting_acceptance', 'done'].includes(chain.status)) {
        throw new RelayError('chain_under_review', `chain ${chain.chainId} is ${chain.status}; verify commands are settled before the review starts`)
      }
      const text = note.trim()
      if (text.length > 4000) throw new RelayError(RELAY_CODES.invalid, `the note is ${text.length} characters; keep it to 4000 and name a file for the rest`)
      if (chain.status === 'done' || chain.status === 'failed') throw new RelayError(RELAY_CODES.invalid, `chain ${chain.chainId} is ${chain.status}; nobody works on it to read a note`)
      const from = agent.session.id
      store.appendProgress(chain.chainId, `- [${new Date().toISOString()}] note from retired session ${from}: ${text.replace(/\s*\n\s*/g, ' / ')}\n`)
      const head = chain.currentSessionId
      const live = typeof head === 'string' && head !== from ? this.ctx.get('agents')?.get(head) : undefined
      let delivered = false
      try {
        if (live !== undefined) delivered = this.notifyAgent(live, `<relay_note>\nFrom session ${from}, which worked on this chain before (it is retired and does not work on it now):\n${text}\n</relay_note>`)
      } catch (error) {
        this.warn(`could not pass the note of ${from} to ${head}: ${error instanceof Error ? error.message : String(error)}`)
      }
      this.record(store, chain.chainId, { kind: 'session.note', actor: from, detail: { to: head ?? null, delivered, chars: text.length } })
      noted = { to: head ?? null, delivered, note: delivered ? 'passed to the chain\'s current session now, and written into PROGRESS.md' : 'written into PROGRESS.md; the current session reads it there (it is not open to take a message now)' }
      if (features.length === 0 && commands.length === 0) return { chainId: chain.chainId, retired: true, noted }
    }
    if (chain.status === 'reviewing' || chain.status === 'awaiting_acceptance' || chain.status === 'done') {
      throw new RelayError('chain_under_review', `chain ${chain.chainId} is ${chain.status}; verify commands are settled before the review starts`)
    }
    const document = store.readFeatures(chain.chainId)
    if (document === undefined) throw new RelayError(RELAY_CODES.notFound, `chain ${chain.chainId} has no features.json`)
    const proposals = [...commands]
    for (const update of features) {
      const text = update.verify.trim()
      const feature = document?.features.find(entry => entry.id === update.id)
      if (feature === undefined) throw new RelayError(RELAY_CODES.invalid, `feature ${update.id} does not exist`)
      if (text.length === 0) throw new RelayError(RELAY_CODES.invalid, `${update.id}: a proposed verify is a non-empty command line`)
      const broken = lineBreakOf(text)
      if (broken !== null) throw new RelayError(RELAY_CODES.invalid, `${update.id}: a verify command is one line; it has a line break at character ${broken.at}. Without the line breaks it reads: ${broken.joined.slice(0, 2000)}`)
      if (feature.verify.trim() !== text) proposals.push({ id: update.id, command: text })
    }
    const fields = proposals.filter(entry => ROOT_SLOTS[entry.id] === undefined || String(document?.[ROOT_SLOTS[entry.id]] ?? '').trim() !== entry.command)
    const auto = fields.length > 0 ? this.proposeVerify(chain, store, agent.session.id, fields) : []
    return {
      chainId: chain.chainId,
      retired: true,
      ...(noted === undefined ? {} : { noted }),
      ...(auto.length > 0 ? { verifyApproved: auto, verifyApprovedNote: 'each keeps the old command whole and only adds checks after it, so the plugin approved it at once' } : {}),
      verifyProposed: fields.map(entry => entry.id).filter(id => !auto.includes(id)),
      verifyProposedNote: 'this session is retired, so only verify proposals (and a note for the current session) are taken from it: they wait for a human to approve them in the relay panel (待办), and the chain\'s current session is told when they decide. Tell the human so.',
    }
  },

  /**
   * K33: the open verify proposals of a chain, with the command each would replace.
   * @param {object} chain - chain record.
   * @param {object|undefined} document - its features.
   * @returns {Array<{ id: string, label: string, command: string, previous: string, drops: Array<string>, by: string, at: string, passes: boolean }>} proposals;
   *   id is a feature or a project-level slot ('@full', '@fast', '@status'), label what to call it.
   */
  verifyProposalsOf(chain, document) {
    return Object.entries(chain.verifyProposals ?? {}).flatMap(([id, entry]) => {
      if (entry === null || typeof entry?.command !== 'string') return []
      const field = ROOT_SLOTS[id]
      const feature = field === undefined ? document?.features.find(item => item.id === id) : undefined
      if (field === undefined && feature === undefined) return []
      const previous = field === undefined ? feature.verify : String(document?.[field] ?? '')
      return [{ id, label: field ?? id, command: entry.command, previous, drops: droppedChecks(previous, entry.command), by: String(entry.by ?? ''), at: String(entry.at ?? ''), passes: feature?.passes === true }]
    })
  },

  /**
   * K33: a human approves or turns down a proposed verify command; only the panel calls this.
   * Approved, the command replaces the old one and counts as approved for that feature; a feature that
   * passed under the old command is reopened, so the new command decides it. The chain head and the
   * proposing session are told either way.
   * @param {{ chainId: string, featureId: string, approve: boolean }} input - decision.
   * @returns {{ chainId: string, featureId: string, approved: boolean, reopened: boolean }} result.
   */
  decideVerifyProposal({ chainId, featureId, approve, by = 'human', seen, why = 'keeps the old command whole and adds to it' }) {
    const human = by !== 'auto'
    if (typeof featureId !== 'string' || typeof approve !== 'boolean') throw new RelayError(RELAY_CODES.invalid, 'featureId (string) and approve (boolean) are required')
    const { chain, store } = this.findChain(chainId)
    if (chain.status === 'reviewing' || chain.status === 'awaiting_acceptance' || chain.status === 'done') {
      throw new RelayError('chain_under_review', `chain ${chain.chainId} is ${chain.status}; verify commands are settled before the review starts`)
    }
    const proposal = chain.verifyProposals?.[featureId]
    if (proposal === undefined || proposal === null) throw new RelayError(RELAY_CODES.notFound, `no verify proposal for ${featureId}`)
    // GitHub #82 H8: the pane decides the command it showed; one the session proposed again since is not that one.
    if (typeof seen === 'string' && seen !== proposal.command) throw new RelayError(RELAY_CODES.invalid, `the proposed command of ${featureId} changed since it was shown; look again before deciding`)
    const document = store.readFeatures(chain.chainId)
    const field = ROOT_SLOTS[featureId]
    const feature = field === undefined ? document?.features.find(entry => entry.id === featureId) : undefined
    const previous = field === undefined ? (feature?.verify ?? null) : String(document?.[field] ?? '')
    let reopened = false
    // GitHub #49: a project-level command proposed by a session, approved, takes its place as the panel's own edit would.
    if (approve && field !== undefined) {
      if (document === undefined) throw new RelayError(RELAY_CODES.notFound, `chain ${chain.chainId} has no features.json`)
      store.writeFeatures(chain.chainId, { ...document, [field]: proposal.command })
      // Approved by the plugin, the command still waits for a human's approval to run when that gate is on.
      if (human || !this.config.requireCommandApproval) this.guard.approveCommands(chain.chainId, [{ command: proposal.command, uses: [featureId], scripts: this.scriptsOf(chain.chainId, store.readFeatures(chain.chainId), proposal.command) }])
    }
    if (approve && feature !== undefined) {
      reopened = feature.passes === true
      store.patchFeatures(chain.chainId, [{
        id: featureId,
        verify: proposal.command,
        ...(reopened ? { passes: false, verification: null, acceptedBy: null, acceptedAt: null } : {}),
      }], { humanVerify: true })
      if (human || !this.config.requireCommandApproval) {
        const command = resolveVerify({ verify: proposal.command }, document)
        this.guard.approveCommands(chain.chainId, [{ command, uses: [featureId], scripts: this.scriptsOf(chain.chainId, store.readFeatures(chain.chainId), command) }])
      }
    }
    store.update(chain.chainId, (record) => {
      if (record.verifyProposals !== undefined) delete record.verifyProposals[featureId]
    })
    this.statusCache = null
    this.record(store, chain.chainId, {
      kind: approve ? 'feature.verify-set' : 'feature.verify-declined',
      actor: human ? 'human' : 'system',
      detail: { ids: [featureId], command: proposal.command, previous, reopened, ...(human ? {} : { by: 'auto', why }) },
    })
    if (reopened) this.record(store, chain.chainId, { kind: 'feature.reopened', actor: human ? 'human' : 'system', detail: { id: featureId } })
    const agents = this.ctx.get('agents')
    const text = field !== undefined
      ? (approve
        ? `The human approved the new ${field}: ${proposal.command}. The plugin runs it from now on.`
        : `The human turned down the ${field} proposed (${proposal.command}); it keeps: ${previous || '(none)'}.`)
      : approve
        ? `The human approved the new verify command of ${featureId}: ${proposal.command}${reopened ? ' (it was passing under the old command and is open again)' : ''}. Mark it passing with relay_checkpoint passes=true, without a verify.`
        : `The human turned down the verify command proposed for ${featureId} (${proposal.command}); it keeps: ${feature?.verify ?? ''}. Make the feature pass under it, or record a blocker saying why it cannot.`
    // Approved by the plugin, the session that proposed it learns so from its own checkpoint's result.
    for (const sessionId of human ? new Set([chain.currentSessionId, proposal.by]) : []) {
      try {
        if (typeof sessionId === 'string') this.notifySession(sessionId, `<relay_verify_decided>\n${text}\n</relay_verify_decided>`)
      } catch (error) {
        this.warn(`could not tell ${sessionId} about the verify decision: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (approve) this.trialRunnable(chain.chainId) // GitHub #82 V4
    const resumed = approve ? this.resumeWorkersWaitingForVerify(chain.chainId, 'a human approved its verify command') : []
    const woken = !approve ? [] : (resumed.length > 0 ? [...new Set(resumed.flatMap(item => item.woken ?? []))] : this.wakeWorkers(chain.chainId, 'verify-approved'))
    return { chainId: chain.chainId, featureId, approved: approve, reopened, woken, resumed }
  },

  /**
   * Decide several pending verify proposals in one human action. Every item
   * is checked against the still-pending proposal before any is applied, so a
   * stale card or panel snapshot changes nothing.
   * @param {{ chainId: string, items: Array<{ featureId: string, command?: string }>, approve: boolean, by?: string }} input - batch decision.
   * @returns {{ chainId: string, approved: boolean, items: Array<object> }} decisions.
   */
  decideVerifyProposals({ chainId, items, approve, by = 'human' }) {
    if (typeof chainId !== 'string' || chainId.length === 0) throw new RelayError(RELAY_CODES.invalid, 'chainId is required')
    if (!Array.isArray(items) || items.length === 0) throw new RelayError(RELAY_CODES.invalid, 'items must be a non-empty array of verify proposals')
    if (typeof approve !== 'boolean') throw new RelayError(RELAY_CODES.invalid, 'approve must be a boolean')
    const { chain } = this.findChain(chainId)
    if (chain.status === 'reviewing' || chain.status === 'awaiting_acceptance' || chain.status === 'done') {
      throw new RelayError('chain_under_review', `chain ${chain.chainId} is ${chain.status}; verify commands are settled before the review starts`)
    }
    const seen = new Set()
    for (const item of items) {
      const featureId = item?.featureId
      if (typeof featureId !== 'string' || featureId.length === 0) throw new RelayError(RELAY_CODES.invalid, 'each item needs a featureId')
      if (seen.has(featureId)) throw new RelayError(RELAY_CODES.invalid, `duplicate verify proposal ${featureId}`)
      seen.add(featureId)
      const proposal = chain.verifyProposals?.[featureId]
      if (proposal === undefined || proposal === null) throw new RelayError(RELAY_CODES.notFound, `no verify proposal for ${featureId}`)
      if (typeof item.command === 'string' && item.command !== proposal.command) {
        throw new RelayError(RELAY_CODES.invalid, `the proposed command of ${featureId} changed since it was shown; look again before deciding`)
      }
    }
    const results = items.map(item => this.decideVerifyProposal({
      chainId,
      featureId: item.featureId,
      approve,
      by,
      seen: typeof item.command === 'string' ? item.command : undefined,
    }))
    return { chainId, approved: approve, items: results }
  },

  /**
   * Each distinct verify command of a chain, the features that use it, and whether it may run.
   * @param {string} chainId - chain identity.
   * @param {object|undefined} document - normalized features.
   * @param {Map<string, string>} [overrides] - verify text a pending checkpoint sets, by feature id.
   * @param {object} [view] - chain and store already read by status(), never used to run a command.
   * @returns {{ commands: Array<{ command: string, features: Array<string>, full: boolean, approved: boolean }>, missing: Array<string> }} commands.
   */
  commandsOf(chainId, document, overrides, view) {
    // Approval is per use: approving `npm test` for F001 does not approve it for a feature added later.
    const approved = this.guard.approvedCommands(chainId)
    const byCommand = new Map()
    const missing = []
    for (const feature of document?.features ?? []) {
      const override = overrides?.get(feature.id)
      const command = resolveVerify(override === undefined ? feature : { verify: override }, document)
      if (command.length === 0) {
        missing.push(feature.id)
        continue
      }
      const entry = byCommand.get(command) ?? { command, features: [], full: false }
      entry.features.push(feature.id)
      byCommand.set(command, entry)
    }
    const full = String(document?.verifyFull ?? '').trim()
    if (full.length > 0) {
      const entry = byCommand.get(full) ?? { command: full, features: [], full: false }
      entry.full = true
      byCommand.set(full, entry)
    }
    // GitHub #106: the remote gate, run at the finish, is a gate of its own: approved before the finish runs it.
    const remote = String(document?.remoteGate ?? '').trim()
    if (remote.length > 0) {
      const entry = byCommand.get(remote) ?? { command: remote, features: [], full: false }
      entry.remote = true
      byCommand.set(remote, entry)
    }
    // OPT19: statusCheck and verifyFast, which the plugin runs at every wrap-up, are approved like any command.
    for (const [name, use] of UPKEEP_COMMANDS) {
      const command = String(document?.[name] ?? '').trim()
      if (command.length === 0) continue
      const entry = byCommand.get(command) ?? { command, features: [], full: false }
      entry.upkeep = [...(entry.upkeep ?? []), use]
      byCommand.set(command, entry)
    }
    // P6: the chain's workspace and truth directory, to read the scripts a command runs.
    const record = (() => {
      try {
        const { chain, store } = view ?? this.findChain(chainId)
        return { chain, cwd: chain.cwd, truthDir: store.truthDir }
      } catch {
        return undefined
      }
    })()
    const sealedScripts = this.guard.approvedScripts(chainId)
    const trustedCommands = this.guard.trustedCommands?.(chainId) ?? {}
    const total = document?.features?.length ?? 0
    const passing = new Set((document?.features ?? []).filter(feature => feature.passes === true).map(feature => feature.id))
    return {
      commands: [...byCommand.values()].map((entry) => {
        const required = [...entry.features, ...(entry.full ? ['@full'] : []), ...(entry.remote ? ['@remote'] : [])]
        const uses = [...required, ...(entry.upkeep ?? [])]
        const seen = approved.get(entry.command) ?? new Set()
        // Finish and upkeep run at the root. A checkpoint can run the same command
        // in several worktrees. Seal every copy plus the feature-to-directory mapping.
        const locations = new Map()
        if (record) {
          locations.set(record.cwd, [])
          for (const id of entry.features) {
            const cwd = this.verifyCwdOf(record.chain, id)
            if (!locations.has(cwd)) locations.set(cwd, [])
            locations.get(cwd).push(id)
          }
        }
        // Review of 1.15.0 (H04): a script is sealed by its path relative to where it runs and its content, not by the
        // worktree it sits in: opening or merging a group whose copy is unchanged takes no approval back. Copies that
        // differ are all listed (their hashes joined), and each must be one a human approved.
        const scripts = []
        const byPath = new Map()
        const executed = new Set()
        // Review of 1.15.0 (L07): a script another program holds (EBUSY) is named, not thrown: thrown, it took the whole
        // chain out of relay_status. Its command does not run while its seal cannot be checked.
        const unreadable = []
        // Review of 1.15.0 (M27): the files this approval seals, for the approval card (a worktree's copy counted once).
        const sealedFiles = new Set()
        for (const cwd of locations.keys()) {
          for (const path of executedPaths(entry.command, cwd)) executed.add(path)
          let found
          try {
            found = verifyScripts(entry.command, cwd, { strict: true })
          } catch (error) {
            unreadable.push(`${error?.path ?? cwd}: ${error?.code ?? (error instanceof Error ? error.message : String(error))}`)
            found = []
          }
          for (const script of found) {
            sealedFiles.add(script.path)
            scripts.push(script)
            byPath.set(script.path, new Set([...(byPath.get(script.path) ?? []), script.hash]))
          }
        }
        const hashes = Object.fromEntries([...byPath].map(([path, seen]) => [path, [...seen].sort().join(',')]))
        // A script changed since its command was approved asks again: the approval was for what it read then.
        // Retro P3: compared on the scripts it runs now. A file an older plugin also fingerprinted (a grep target)
        // and this one does not is left out, so the upgrade takes no approval back.
        // GitHub #82 V6: an approval sealed without its scripts (an older plugin's proposal approval) counts as sealing
        // none, so a script the command runs asks again rather than passing whatever it now holds.
        const sealed = sealedScripts[entry.command] ?? (seen.size > 0 ? {} : undefined)
        // A sealed script now gone changes the approval only when this reading says the command runs it: a deleted
        // script is a change, a deleted grep target (sealed by an older plugin) is not.
        const changedScripts = sealed === undefined ? [] : [...new Set([...Object.keys(hashes), ...Object.keys(sealed)])].filter(path => (Object.hasOwn(hashes, path)
          ? !hashes[path].split(',').every(hash => String(sealed[path] ?? '').split(',').includes(hash))
          : executed.has(path))).sort()
        const trusted = trustedCommands[entry.command] === true
        // A human may trust the command for the rest of the chain: test/script edits in the chain then keep the approval.
        const scriptChanged = !trusted && changedScripts.length > 0
        // GitHub #29: a script back to what was approved forgets the ask, so the next edit is deferred again.
        if (!view && !scriptChanged) this.scriptAsks?.get(chainId)?.delete(entry.command)
        // A command already approved for a feature is not asked again for its upkeep use: it is the same command.
        const usesApproved = ((required.length > 0 ? required : uses).every(use => seen.has(use)) || (required.length === 0 && seen.size > 0))
        // GitHub #68: a command that only reads (grep, test -f, git merge-base) changes nothing: it needs nobody's approval.
        const ready = !this.config.requireCommandApproval || (unreadable.length === 0 && ((usesApproved && !scriptChanged) || readOnlyCommand(entry.command)))
        return {
          ...entry,
          uses,
          approved: ready,
          // GitHub #29: approved but for a script changed since, and not yet needed: the run still refuses it, the
          // human is asked once the plugin has to run it. An upkeep-only command (statusCheck / verifyFast) is skipped,
          // not refused, at a wrap-up, so nothing would ever ask for it: it asks at once, as before.
          // Retro P3: only while a feature using it has yet to pass (its pass is the run that asks). With every one of
          // them passed, the next run is the finish: asked now, so the finish is not where it shows.
          deferred: !ready && usesApproved && scriptChanged && required.length > 0 && this.scriptAsks?.get(chainId)?.has(entry.command) !== true
            && (entry.features.length === 0 || entry.features.some(id => passing.has(id) === false)),
          scripts: hashes,
          sealedFiles: [...sealedFiles].sort(),
          directories: [...locations.keys()],
          scriptChanged,
          ...(scriptChanged ? { changedScripts } : {}),
          ...(trusted ? { trusted: true } : {}),
          ...(unreadable.length > 0 ? { unreadable } : {}),
          hints: record === undefined ? [] : verifyHints({ command: entry.command, scripts, truthDir: record.truthDir, cwd: record.cwd, uses: entry.features.length, total }),
        }
      }),
      missing,
    }
  },

  /**
   * OPT5: why a feature's verify proves no more than smoke coverage, or undefined. 'self-proof': it runs a script
   * from the truth source — written by the sessions it judges — and neither it nor the script calls a test runner
   * or build. (A command found green before the work, OPT6, is only reported: it may have been approved after the
   * feature was built, and capping it then would bury real passes in acceptance clicks.)
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {string} featureId - feature id.
   * @param {string} [override] - a verify command the checkpoint is adding.
   * Review of 1.15.0 (M31, Claude #110 D1): 'text-only': it only reads file text (grep a config, look for a word), so it
   * proves the text is there, not that the code works.
   * @returns {'self-proof'|'text-only'|undefined} the reason.
   */
  coverageCap(chain, store, featureId, override) {
    const document = store.readFeatures(chain.chainId)
    const feature = document?.features.find(entry => entry.id === featureId)
    if (feature === undefined) return undefined
    const command = resolveVerify(typeof override === 'string' && override.trim().length > 0 ? { verify: override } : feature, document)
    if (command.length === 0) return undefined
    const hints = verifyHints({ command, scripts: verifyScripts(command, chain.cwd), truthDir: store.truthDir, cwd: chain.cwd, uses: 1, total: 1 })
    if (hints.includes('inTruthDir') && hints.includes('noChecks')) return 'self-proof'
    return hints.includes('textOnly') ? 'text-only' : undefined
  },

  /**
   * GitHub #47: for each feature that passed now, the code files changed since the previous pass (or the chain's
   * start) that its verify command does not name, when it runs no project-wide check either. A hint for the result,
   * never a gate. A feature built in a worktree group is looked at in its worktree.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {Array<object>} features - the features as they are now.
   * @param {Array<object>} passedNow - those that passed in this checkpoint.
   * @param {Map<string, Array<string>|null>} [known] - changedFiles by `${dir}\0${base}`, computed ahead without holding the
   *   host (changedFilesAhead); filled in here for what it lacks.
   * @returns {Array<{ id: string, files: Array<string> }>} the features with uncovered code files.
   */
  uncoveredChanges(chain, store, features, passedNow, known = new Map()) {
    const document = store.readFeatures(chain.chainId)
    const found = []
    for (const { feature, dir, sessionCwd, base } of this.uncoveredBases(chain, features, passedNow)) {
      // Review of 1.15.0 (H16): features passing together share their directory and base, so one diff, not one each.
      const key = `${dir}\0${base}`
      if (!known.has(key)) known.set(key, changedFiles(dir, base, store.truthDir))
      const changed = known.get(key)
      if (changed === null) continue
      // Retro P4: a feature that names its files is told only about those: features passing together share one diff.
      const command = resolveVerify(feature, document)
      // GitHub #67: an untracked file (a scratch script left in the workspace) counts only when the verify command names it.
      const kept = changed.filter(file => changed.untracked?.has(file) !== true || uncoveredFiles({ command, raw: feature.verify ?? '', files: [file] }).length === 0)
      const files = Array.isArray(feature.files) && feature.files.length > 0 ? kept.filter(file => underPrefixes(file, feature.files)) : kept
      const left = uncoveredFiles({ command, raw: feature.verify ?? '', files })
      if (left.length === 0) continue
      // claude-longtask-relay #128 4: a test that imports one of them runs it, though the command never names it.
      const reached = importedFiles(command, sessionCwd ?? dir)
      if (!left.some(file => reached.has(resolve(dir, file)))) found.push({ id: feature.id, files: left.slice(0, 10) })
    }
    return found
  },

  /**
   * @private GitHub #47: what uncoveredChanges compares each feature that passed now with: the directory it is built in
   * and the commit of the latest earlier pass (or the chain's start). Features without one, or changing no code, are left out.
   * @returns {Array<{ feature: object, dir: string, sessionCwd: string|undefined, base: string }>} `sessionCwd` is where a group's commands run.
   */
  uncoveredBases(chain, features, passedNow) {
    const out = []
    for (const feature of passedNow) {
      const earlier = features
        .filter(other => other.id !== feature.id && other.passes && typeof other.verification?.head === 'string' && passedNow.every(now => now.id !== other.id))
        .sort((a, b) => String(b.verification.at ?? '').localeCompare(String(a.verification.at ?? '')))[0]
      const base = earlier?.verification.head ?? (typeof chain.baseCommit === 'string' && chain.baseCommit.length > 0 ? chain.baseCommit : null)
      if (base === null) continue
      const plan = chain.launchPlan
      const planned = (plan?.groups ?? []).find(candidate => candidate.isolation === 'worktree' && candidate.features.includes(feature.id))
      const group = planned === undefined ? undefined : (plan.results ?? []).find(result => result.id === planned.id && result.launched === true && typeof result.worktree?.path === 'string')
      // Retro P4: a feature that changes no code has nothing to leave out.
      if (feature.noCode === true) continue
      out.push({ feature, dir: group?.worktree.path ?? chain.cwd, sessionCwd: group?.worktree.sessionCwd, base })
    }
    return out
  },

  /**
   * Review of 1.15.0 (H16): the diffs uncoveredChanges will ask for when `ids` pass, computed without holding the host:
   * the relay_checkpoint tool asks for them after the verify runs and hands them to the (synchronous) checkpoint.
   * @param {object} agent - the reporting session.
   * @param {string|undefined} chainId - chain id.
   * @param {Array<string>} ids - the features about to pass.
   * @returns {Promise<Map<string, Array<string>|null>>} changedFiles by `${dir}\0${base}`.
   */
  async changedFilesAhead(agent, chainId, ids) {
    const known = new Map()
    try {
      if (this.config.pluginVerify !== true) return known
      const { chain, store } = this.resolveChain(agent, chainId)
      const features = store.readFeatures(chain.chainId)?.features ?? []
      const passedNow = features.filter(feature => ids.includes(feature.id) && feature.passes !== true)
      for (const { dir, base } of this.uncoveredBases(chain, features, passedNow)) {
        const key = `${dir}\0${base}`
        if (!known.has(key)) known.set(key, await changedFilesAsync(dir, base, store.truthDir))
      }
    } catch { /* checkpoint computes what is missing */ }
    return known
  },

  /**
   * GitHub #62: verifyFull first ran at the finish, where a suite longer than the time limit timed out three times. Once
   * approved while features are still to build, it runs once to time it; close to the limit or past it, the head and
   * PROGRESS hear it then, while the command or the limit can still change.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object|undefined} document - features.json.
   * @param {Set<string>} wanted - the commands just approved.
   * @param {object|null} [ran] - its run, when a feature uses it as its own verify and the baseline just ran it.
   * @returns {Promise<void>}
   */
  async timeVerifyFull(chain, store, document, wanted, ran = null) {
    const full = String(document?.verifyFull ?? '').trim()
    if (full === '' || !wanted.has(full) || (document?.features ?? []).every(feature => feature.passes)) return
    const limit = this.timeoutOf(chain)
    if (!ran && this.unapprovedNow(chain, full) !== null) return
    const run = ran ?? await this.runCommand(full, { cwd: chain.cwd, timeoutMs: limit * 1000, env: verifyEnv(chain), chain, mayRun: () => this.unapprovedNow(chain, full) })
    if (this.unloaded || (run.exitCode === null && String(run.outputTail ?? '').startsWith('[relay] not run'))) return
    const seconds = Math.round((run.durationMs ?? 0) / 1000)
    this.record(store, chain.chainId, { kind: 'verify.full-timed', actor: 'system', detail: { command: full, exitCode: run.exitCode, timedOut: run.timedOut === true, durationMs: run.durationMs, timeoutSeconds: limit } })
    if (run.timedOut !== true && seconds < limit * 0.8) return
    const said = run.timedOut === true
      ? `verifyFull was still running after the ${limit} s time limit and was killed`
      : `verifyFull took ${seconds} s of the ${limit} s time limit`
    store.appendProgress(chain.chainId, `- [${new Date().toISOString()}] ${said}: the finish will time out unless the limit or the command changes\n`)
    const head = typeof chain.currentSessionId === 'string' ? this.ctx.get('agents')?.get(chain.currentSessionId) : undefined
    try {
      this.notifyAgent(head, [
        '<relay_verify_full_timed>',
        `Chain ${chain.chainId}: ${said} (it ran once now, to time it).`,
        'At the finish it will time out the same way, and a run that times out neither passes nor fails. Settle it now, while features are still being built:',
        'propose a faster verifyFull (commands.verifyFull in relay_checkpoint), or ask the human to raise verifyTimeoutSeconds with saveConfig of the relay panel.',
        '</relay_verify_full_timed>',
      ].join('\n'))
    } catch (error) {
      this.warn(`could not tell ${chain.currentSessionId} how long verifyFull takes: ${error instanceof Error ? error.message : String(error)}`)
    }
  },

  /**
   * GitHub #82 V4: run, once each, the verify commands of a frozen list that can run now and were never tried: with
   * the approval gate off (the Host's default) no approval ever starts the trial run, so it starts when a command can
   * first run (the freeze, a checkpoint or a proposal that sets one, the panel's edit). In the background, after the
   * chain's other verify runs.
   * @param {string} chainId - chain identity.
   */
  trialRunnable(chainId) {
    if (!this.config.pluginVerify || this.fingerprints.get(chainId) === undefined) return
    let found
    try {
      found = this.findChain(chainId)
    } catch {
      return
    }
    const { chain, store } = found
    if (['planning', 'reviewing', 'awaiting_acceptance', 'done', 'failed'].includes(chain.status)) return
    const tried = chain.verifyTrials ?? {}
    const document = store.readFeatures(chainId)
    const fresh = this.commandsOf(chain.chainId, document).commands
      .filter(entry => entry.approved === true && (entry.features.length > 0 || entry.full) && tried[entry.command] === undefined)
      .map(entry => entry.command)
    if (fresh.length > 0) void this.baselineVerify(chain.chainId, fresh, { trial: true, skip: this.waitingForVerifyAnswer(chain, document) })
  },

  /**
   * Features whose builder already reported them done and is waiting for a human's verify answer: its own retry runs
   * the command as soon as the human answers, so the advisory baseline does not need to run the same command again.
   * @param {object} chain - chain record.
   * @param {object|undefined} document - features.json.
   * @returns {Set<string>} the feature ids.
   */
  waitingForVerifyAnswer(chain, document) {
    const waiting = new Set(this.awaitingHuman.get(chain.chainId) ?? [])
    for (const session of chain.sessions) {
      if (session.blocker?.waitsFor !== 'verify-approval') continue
      for (const feature of document?.features ?? []) {
        if (feature.assignedSessionId === session.sessionId && feature.passes !== true) waiting.add(feature.id)
      }
    }
    return waiting
  },

  /**
   * OPT6: run newly approved verify commands once for the features that do not pass yet. A command that already
   * exits 0 cannot tell the built feature from the unbuilt one: it is recorded, the panel marks it, and the chain's
   * current session is told to propose a stricter one. Runs in the background, after the other verify runs of the chain.
   * @param {string} chainId - chain identity.
   * @param {Array<string>} commands - the approved command lines.
   * @returns {Promise<void>} settles when every run is recorded; never rejects.
   */
  baselineVerify(chainId, commands, { trial = false, skip = undefined } = {}) {
    if (!this.config.pluginVerify) return Promise.resolve()
    let found
    try {
      found = this.findChain(chainId)
    } catch {
      return Promise.resolve()
    }
    // GitHub #82 V4: marked tried now, not when its turn comes: a second ask meanwhile (the freeze and the end of the same
    // checkpoint) does not queue it again. trialRunnable does not run it again, a restart included.
    const at = new Date().toISOString()
    found.store.update(found.chain.chainId, record => { record.verifyTrials = { ...(record.verifyTrials ?? {}), ...Object.fromEntries(commands.map(command => [command, at])) } })
    const wanted = new Set(commands)
    const planOf = () => {
      const { chain, store } = this.findChain(chainId)
      const document = store.readFeatures(chain.chainId)
      const byCommand = new Map()
      for (const feature of (document?.features ?? []).filter(item => !item.passes && wanted.has(resolveVerify(item, document)) && skip?.has(item.id) !== true)) {
        const command = resolveVerify(feature, document)
        if (chain.greenBeforeWork?.[feature.id]?.command === command) continue
        byCommand.set(command, [...(byCommand.get(command) ?? []), feature.id])
      }
      return { chain, store, document, byCommand }
    }
    const green = []
    let timed = null
    const reuses = new Map()
    const runOne = async (chain, store, document, command, ids) => {
      // A green baseline in one group says nothing about a different checkout.
      const groups = new Map()
      for (const id of ids) {
        const cwd = this.verifyCwdOf(chain, id)
        if (!groups.has(cwd)) groups.set(cwd, [])
        groups.get(cwd).push(id)
      }
      for (const [at, features] of groups) await runAt(chain, store, document, command, features, at)
    }
    const runAt = async (chain, store, document, command, ids, at) => {
      // GitHub #82 V13: approval and scripts are checked again when its turn comes.
      if (this.unapprovedNow(chain, command, at) !== null) return
      const isFull = command === String(document?.verifyFull ?? '').trim()
      // A feature's new test or script is not written yet when its command is approved: running it would fail or, for a
      // test runner given a missing file, fall back to the whole project for minutes. Skip the trial, not the real run.
      if (!isFull) {
        const missing = executedPaths(command, at).filter(path =>
          (path.includes('/') || /\.(?:[cm]?[jt]sx?|sh|bash|py|ps1|rb|go|rs|java)$/i.test(path)) && !existsSync(resolve(at, path)))
        if (missing.length > 0) {
          this.record(store, chain.chainId, { kind: 'verify.baseline-skipped', actor: 'system', detail: { command, features: ids, reason: 'inputs-not-yet-written', missing: missing.slice(0, 10) } })
          return
        }
      }
      // Review of #99: a part shared by many commands (a typecheck before each test) runs once while the code stays;
      // verifyFull runs whole, as its run times it. Before the work a failure is what is expected: none runs again alone.
      if (!reuses.has(at)) reuses.set(at, this.sharedParts(at, store))
      const fingerprintBefore = isFull ? await this.verifyCommandFingerprint(chain, store, at, command) : null
      // #121 M1: not the full time limit: a command that hung cost it twice, here and at the feature's pass (2.5 hours each).
      // verifyFull is exempt, as this run times it. DSH keeps its configurable baselineTrialTimeoutSeconds as the trial limit.
      const fullMs = this.timeoutOf(chain) * 1000
      const trialMs = this.trialLimitMs ?? (Number.isFinite(this.config.baselineTrialTimeoutSeconds) ? this.config.baselineTrialTimeoutSeconds * 1000 : TRIAL_LIMIT_MS)
      const timeoutMs = isFull ? fullMs : Math.min(fullMs, trialMs)
      const run = isFull
        ? await this.runCommand(command, { cwd: at, timeoutMs, env: verifyEnv(chain), chain, once: true, mayRun: () => this.unapprovedNow(chain, command, at) })
        : (await this.runCommands(chain, [command], at, undefined, reuses.get(at), { timeoutMs, once: true })).get(command)
      if (this.unloaded) return
      if (isFull && fingerprintBefore !== null && run.exitCode === 0 && run.timedOut !== true) {
        try {
          if ((await this.verifyCommandFingerprint(chain, store, at, command)) === fingerprintBefore) {
            if (this.verifyResultCache === undefined) this.verifyResultCache = new Map()
            if (this.verifyResultCache.size >= 256) this.verifyResultCache.delete(this.verifyResultCache.keys().next().value)
            this.verifyResultCache.set(this.verifyCacheKey(at, command, fingerprintBefore, chain, store), { ...run, command })
          }
        } catch { /* a cache write is only an optimization */ }
      }
      const stopped = run.timedOut === true && !isFull
      this.record(store, chain.chainId, { kind: 'verify.baseline', actor: 'system', detail: { command, features: ids, exitCode: run.exitCode, timedOut: run.timedOut === true, ...(stopped ? { inconclusive: true, limitSeconds: Math.round(timeoutMs / 1000) } : {}), durationMs: run.durationMs } })
      if (stopped) {
        try {
          const last = String(run.outputTail ?? '').split(/\r?\n/).map(line => line.trim()).filter(line => line !== '' && !line.startsWith('[relay]')).at(-1)?.slice(0, 200) ?? ''
          const head = typeof chain.currentSessionId === 'string' ? this.ctx.get('agents')?.get(chain.currentSessionId) : undefined
          this.notifyAgent(head, renderTrialTimedOutNotice({ chainId: chain.chainId, limitSeconds: Math.round(timeoutMs / 1000), fullSeconds: this.timeoutOf(chain), entries: [{ command, ids, last }] }))
        } catch (error) {
          this.warn(`could not tell ${chain.currentSessionId} about a verify command stopped in its trial run: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (run.exitCode === 0) green.push({ command, ids, at: new Date().toISOString() })
      if (at === chain.cwd && command === String(document?.verifyFull ?? '').trim()) timed = run
    }
    const settle = async () => {
      if (this.unloaded) return
      const { chain, store, document } = planOf()
      // A trial the plugin started itself times verifyFull only from a run it made anyway; a human's approval times it.
      if (!trial || timed !== null) await this.timeVerifyFull(chain, store, document, wanted, timed)
      if (green.length === 0) return
      store.update(chain.chainId, record => {
        record.greenBeforeWork = { ...(record.greenBeforeWork ?? {}) }
        for (const entry of green) for (const id of entry.ids) record.greenBeforeWork[id] = { command: entry.command, at: entry.at }
      })
      const head = typeof chain.currentSessionId === 'string' ? this.ctx.get('agents')?.get(chain.currentSessionId) : undefined
      try {
        this.notifyAgent(head, renderGreenBeforeWorkNotice({ chainId: chain.chainId, entries: green }), { deliver: 'inject' })
      } catch (error) {
        this.warn(`could not tell ${chain.currentSessionId} about verify commands that already pass: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // #116 8.3: the chain's lane, and the lane of each worktree the commands run in.
    const lanesOf = (byCommand) => {
      const { chain } = this.findChain(chainId)
      return [chainId, ...[...byCommand.values()].flat().map(id => this.worktreeLane(chain, this.verifyCwdOf(chain, id))).filter(lane => lane !== null)]
    }
    // GitHub #82 V4: these runs give way: one command per turn of the chain's verify queue, each queued once the one before
    // is done, so a session's own verify run waits for one command at most. #121 M1: the runs a human's approval starts as
    // well: a list of them approved at once held every session's run until the last had ended.
    const work = (async () => {
      const commandsNow = [...planOf().byCommand.keys()]
      for (const command of commandsNow) {
        const now = planOf().byCommand
        await this.runSerialized(chainId, async () => {
          const { chain, store, document, byCommand } = planOf()
          if (byCommand.has(command)) await runOne(chain, store, document, command, byCommand.get(command))
        }, now.has(command) ? lanesOf(new Map([[command, now.get(command)]])) : chainId)
      }
      // No command to run: queue the recording turn at once (as before), so a finish asked right after does not overtake it.
      if (commandsNow.length > 0) await this.verifyIdle(chainId)
      await this.runSerialized(chainId, settle)
    })()
    return work.catch((error) => {
      this.warn(`could not run the baseline of the approved commands of ${chainId}: ${error instanceof Error ? error.message : String(error)}`)
    })
  },

  /** GitHub #82 V4: resolves once nothing waits in the chain's verify queue. */
  async verifyIdle(chainId) {
    for (let queued = this.verifyQueues.get(chainId); queued !== undefined; queued = this.verifyQueues.get(chainId)) await queued
  },

  /**
   * A human's approval of verify commands; only the panel calls this.
   * @param {{ chainId: string, commands: Array<string> }} input - exact command lines.
   * @returns {{ chainId: string, approved: number, commands: Array<object> }} result.
   */
  /**
   * GitHub #29: the plugin had to run these commands; those held only by a script changed since their approval now
   * go back to the human.
   * @param {string} chainId - chain identity.
   * @param {Array<{ command: string, deferred?: boolean }>} entries - the commands it could not run.
   */
  askScriptApproval(chainId, entries) {
    const deferred = entries.filter(entry => entry.deferred === true)
    if (deferred.length === 0) return
    const asks = this.scriptAsks.get(chainId) ?? new Set()
    for (const entry of deferred) asks.add(entry.command)
    this.scriptAsks.set(chainId, asks)
    this.statusCache = null
  },

  /** @private GitHub #82 V6: the fingerprints of the scripts a command of the chain runs, to seal with its approval. */
  scriptsOf(chainId, document, command) {
    const entry = this.commandsOf(chainId, document).commands.find(item => item.command === command)
    // An edit/proposal approves only one use. Other copies still require a
    // command approval showing the complete set of worktrees and digests.
    if (entry?.directories.length > 1 && entry.uses.length > 1) return this.guard.approvedScripts(chainId)[command] ?? {}
    return entry?.scripts ?? {}
  },

  approveCommands({ chainId, commands, refs, trust }) {
    if (!Array.isArray(commands) || commands.length === 0 || commands.some(command => typeof command !== 'string' || command.trim().length === 0)) {
      throw new RelayError(RELAY_CODES.invalid, 'commands must be a non-empty array of command lines')
    }
    if (trust !== undefined && typeof trust !== 'boolean') {
      throw new RelayError(RELAY_CODES.invalid, 'trust must be a boolean')
    }
    const { chain, store } = this.findChain(chainId)
    const document = store.readFeatures(chain.chainId)
    const listed = new Map(this.commandsOf(chain.chainId, document).commands.map(entry => [entry.command, entry]))
    if (refs !== undefined && (!Array.isArray(refs) || refs.length !== commands.length ||
        new Set(commands).size !== commands.length || commands.some((command, i) => {
          const item = listed.get(command)
          return !item || item.approved || item.deferred || commandRef(chainId, item) !== refs[i]
        }))) throw new RelayError('stale_approval', '命令、用途或脚本已变化，请刷新后重新确认。')
    const known = new Map([...listed].map(([command, entry]) => [command, entry.uses]))
    const unknown = commands.filter(command => !known.has(command))
    if (unknown.length > 0) {
      throw new RelayError(RELAY_CODES.invalid, `not a verify command of this chain: ${unknown[0]}`)
    }
    // The approval covers the uses the human saw now; a later feature reusing a command asks again.
    const approvals = commands.map(command => ({ command, uses: known.get(command), scripts: listed.get(command).scripts, ...(trust === true ? { trusted: true } : {}) }))
    this.guard.approveCommands(chain.chainId, approvals)
    for (const command of commands) this.scriptAsks.get(chain.chainId)?.delete(command)
    this.statusCache = null
    this.record(store, chain.chainId, { kind: 'commands.approved', actor: 'human', detail: { approvals, ...(trust === true ? { trusted: true } : {}) } })
    // OPT6: each newly approved command runs once now, before the features it judges are built.
    void this.baselineVerify(chain.chainId, commands, { skip: this.waitingForVerifyAnswer(chain, document) })
    this.nudgeFinish(chain.chainId, 'approved verify commands')
    const resumed = this.resumeWorkersWaitingForVerify(chain.chainId, 'a human approved its verify command')
    const woken = resumed.length > 0 ? [...new Set(resumed.flatMap(item => item.woken ?? []))] : this.wakeWorkers(chain.chainId, 'commands-approved')
    return { chainId: chain.chainId, approved: commands.length, commands: this.commandsOf(chain.chainId, document).commands, woken, resumed }
  },

  /**
   * Whether an unfinished feature assigned to this worker still runs a verify
   * command that no human has approved (including one whose sealed script changed).
   * @param {object} chain - chain record.
   * @param {object} store - chain store.
   * @param {object|undefined} document - features.json as read now.
   * @param {string} sessionId - worker session id.
   * @returns {boolean} true while at least one of its unfinished features waits for approval.
   */
  workerPendsVerifyApproval(chain, store, document, sessionId) {
    if (document === undefined || typeof sessionId !== 'string' || sessionId.length === 0) return false
    let listed
    try {
      listed = this.commandsOf(chain.chainId, document).commands
    } catch {
      return false
    }
    const byCommand = new Map(listed.map(entry => [entry.command, entry]))
    const proposals = chain.verifyProposals ?? {}
    return (document.features ?? []).some((feature) => {
      if (feature.assignedSessionId !== sessionId || feature.passes === true) return false
      // An open proposal for its feature also waits on a human decision.
      if (proposals[feature.id] !== undefined && proposals[feature.id] !== null) return true
      const command = resolveVerify(feature, document)
      if (command.length === 0) return false
      const entry = byCommand.get(command)
      return entry !== undefined && entry.approved !== true
    })
  },

  /**
   * Approving verify commands answers the exact blocker a worker raised while
   * waiting for them: clear that worker's external blocker (only when nothing it
   * owns still waits for another approval), which syncs its goal and wakes it.
   * Unrelated blockers and blockers that wait for the user's own words are left alone.
   * @param {string} chainId - chain identity.
   * @param {string} note - what the human did, recorded with the cleared blocker.
   * @returns {Array<{ sessionId: string, woken: Array<string> }>} workers resumed.
   */
  resumeWorkersWaitingForVerify(chainId, note) {
    let chain
    let store
    try {
      ({ chain, store } = this.findChain(chainId))
    } catch {
      return []
    }
    const document = store.readFeatures(chain.chainId)
    const resumed = []
    for (const entry of chain.sessions) {
      if (!this.isWorker(entry) || (entry.retiredAt !== null && entry.retiredAt !== undefined)) continue
      const blocker = entry.blocker
      if (blocker === null || blocker === undefined || blocker.waitsFor !== 'verify-approval') continue
      if (blockerUserWords(blocker) !== null) continue
      if (this.workerPendsVerifyApproval(chain, store, document, entry.sessionId)) continue
      try {
        const result = this.clearBlocker({ chainId: chain.chainId, sessionId: entry.sessionId, note })
        if (result?.cleared === true) resumed.push({ sessionId: entry.sessionId, woken: result.woken ?? [] })
      } catch (error) {
        this.warn(`could not resume worker ${entry.sessionId} after verify approval: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return resumed
  },

  /**
   * Run tasks for one chain one at a time, so two sessions never run tests in one workspace at once.
   * @template T
   * @param {string} chainId - chain identity.
   * @param {() => Promise<T>} task - work to run.
   * @returns {Promise<T>} its result.
   */
  runSerialized(chainId, task, lane = chainId) {
    // #116 8.3: a task may hold more than one lane (the chain's and a worktree's): it waits for each.
    const lanes = [...new Set(Array.isArray(lane) ? lane : [lane])]
    const previous = Promise.all(lanes.map(name => (this.verifyQueues.get(name) ?? Promise.resolve()).catch(() => {})))
    // #116 8.6: a wait for the lane of a few seconds or more goes on the audit (verify.waited), so its cost can be read.
    const askedAt = Date.now()
    const next = previous.catch(() => {}).then(() => {
      const waitedMs = Date.now() - askedAt
      if (waitedMs >= VERIFY_WAIT_NOTED_MS) {
        try {
          const { store } = this.findChain(chainId)
          this.record(store, chainId, { kind: 'verify.waited', actor: 'system', detail: { waitedMs, ...(lanes.some(name => name !== chainId) ? { worktree: true } : {}) } })
        } catch { /* the chain is gone: nothing to note */ }
      }
      return task()
    })
    const settled = next.catch(() => {})
    for (const name of lanes) this.verifyQueues.set(name, settled)
    void settled.then(() => {
      for (const name of lanes) if (this.verifyQueues.get(name) === settled) this.verifyQueues.delete(name)
    })
    return next
  },

  /**
   * P42: the parts commands of one report share hold to the code and the ignored files. DSH #6 S4: `ownWrites`: ignored
   * files a command changed while it ran are its own (a build info file), so the parts that passed still hold after it.
   * `fingerprint(keep)` hands `keep` the complete content print of the same look, for the result cache.
   */
  sharedParts(cwd, store) {
    return {
      ownWrites: true,
      fingerprint: async (keep) => {
        const map = await completeContentMapAsync(cwd, store.truthDir)
        keep?.(fingerprintOf(map))
        return sharedPartsPrint(map)
      },
    }
  },

  /**
   * Run each command line once, in order.
   * @param {object} chain - chain record (its cwd).
   * @param {Array<string>} commands - command lines.
   * @returns {Promise<Map<string, object>>} run records by command.
   */
  async runCommands(chain, commands, cwd = chain.cwd, onRun = undefined, reuse = undefined, limits = undefined) {
    const runs = new Map()
    let exhausted=false
    const total = new Set(commands).size
    const timeoutMs = limits?.timeoutMs ?? this.timeoutOf(chain) * 1000
    // M06: the stop of the tool call that asked for these runs (`limits.signal`) kills the running one.
    const signal = limits?.signal
    // #129: a copy of the workspace (engine-copies.js) holds its content: a command is approved there as it is here.
    const approvedIn = limits?.approvedIn ?? cwd
    const optionsFor = command => ({ cwd, timeoutMs, env: verifyEnv(chain), chain, signal, once: limits?.once === true, waitsOnly: limits?.waitsOnly === true, keepFirst: first => this.firstTryOf(chain, first), mayRun: () => this.unapprovedNow(chain, command, approvedIn) })
    // F03: a command the user's stop reached before it ran (or instead of a cached or shared-parts pass) is stopped: no
    // verdict, exitCode null, never a pass.
    const stoppedRun = command => ({ command, exitCode: null, signal: null, timedOut: false, stopped: true, durationMs: 0, at: new Date().toISOString(), head: null, outputTail: `[relay] ${STOPPED_TEXT}: not started` })
    // GitHub #99: the parts of passed commands, at the code they passed on (`reuse.at`); a caller shares one `reuse`
    // across calls: { fingerprint: () => string|null|Promise<string|null>, passed?: Set, at?: string|null, onDone?: (command, run) => void }.
    // Review of 1.15.0 (H03): `limits.fresh` runs every command for real (a final run): no pass is taken from the
    // result cache, which holds passes reported at checkpoints. What a final run carries over it decides itself.
    const fresh = limits?.fresh === true
    // Review of 1.15.0 (H16): the workspace content each command's cache key starts from, computed once for this call
    // and again only after a command really ran (`undefined`: to be computed), without holding the host's event loop.
    // 1.15.0 hashed the whole workspace twice per command, synchronously: 245 git runs and seconds of a frozen host
    // for a report of 12 features.
    let content
    const contentNow = async (store) => {
      if (content === undefined) content = await completeContentFingerprintAsync(cwd, store.truthDir)
      return content
    }
    const partsNow = () => reuse.fingerprint(value => { content = value })
    if (reuse !== undefined) {
      reuse.passed ??= new Set()
      if (reuse.at === undefined) reuse.at = await partsNow()
    }
    for (const command of commands) {
      if (runs.has(command)) continue
      // F03: the stop may have come while this call waited (its turn in the queue, an earlier command, a fingerprint):
      // checked at the start of every command, nothing is run, cached or judged after it.
      if (signal?.aborted === true) {
        runs.set(command, stoppedRun(command))
        continue
      }
      onRun?.({ done: runs.size, total, command })
      // GitHub #82 V13: approval is checked when a run is asked for and runs wait their turn: a script changed while
      // this one waited is caught here, just before it runs.
      const stale = this.unapprovedNow(chain, command, approvedIn)
      if (stale !== null) {
        runs.set(command, { command, exitCode: null, signal: null, timedOut: false, durationMs: 0, at: new Date().toISOString(), head: null, outputTail: `[relay] not run: ${stale}` })
        continue
      }
      // GitHub #99: a part that passed in an earlier command of this run, on the same code, is not run again.
      const parts = reuse === undefined || reuse.at === null ? null : gateSegments(command)
      if (parts !== null && reuse.passed.size > 0 && (reuse.ownWrites === true || parts.some(part => reuse.passed.has(part)))) {
        const now = await partsNow()
        if (now !== reuse.at) {
          reuse.passed.clear()
          reuse.at = now
        }
      }
      const skipped = parts === null ? [] : parts.filter(part => reuse.passed.has(part))
      const left = parts === null ? [] : parts.filter(part => !reuse.passed.has(part))
      let run
      const scriptsBefore = scriptsDigest(command, cwd)
      let fingerprintBefore = null
      let cacheKey = null
      if (!exhausted) {
        try {
          const store = this.findChain(chain.chainId).store
          fingerprintBefore = await this.verifyCommandFingerprint(chain, store, cwd, command, () => contentNow(store))
          if (fingerprintBefore !== null) {
            cacheKey = this.verifyCacheKey(cwd, command, fingerprintBefore, chain, store)
            const hit = fresh ? undefined : this.verifyResultCache?.get(cacheKey)
            if (hit !== undefined) {
              // F03: a pass from the result cache is still a verdict: a stopped report takes none.
              if (signal?.aborted === true) {
                run = stoppedRun(command)
              } else {
                run = {
                  ...hit,
                  at: new Date().toISOString(),
                  durationMs: 0,
                  originalDurationMs: hit.durationMs,
                  reused: true,
                  reusedFrom: hit.at,
                  outputTail: `[relay] reused a passing run on the same worktree content: ${command}`,
                }
                if (parts !== null && reuse !== undefined) {
                  reuse.passed ??= new Set()
                  for (const part of parts) reuse.passed.add(part)
                }
              }
            }
          }
        } catch {
          fingerprintBefore = null
          cacheKey = null
        }
      }
      // F03: stopped while the fingerprint was computed (or while parts of earlier commands were checked): no cache
      // hit, no all-parts-passed shortcut and no command run may turn into a pass.
      if (signal?.aborted === true && run?.stopped !== true) run = stoppedRun(command)
      if (run !== undefined) {
        // already filled from the passing-run cache or the stop above
      } else if(exhausted){
        run={command,exitCode:null,signal:null,head:null,timedOut:false,durationMs:0,at:new Date().toISOString(),outputTail:'ENOSPC: 本轮后续验证已停止，请释放空间后重试'}
      } else if (parts !== null && left.length === 0) {
        run = { command, exitCode: 0, signal: null, timedOut: false, durationMs: 0, at: new Date().toISOString(), head: null, outputTail: `[relay] every part passed in an earlier command of this final run, on the same code: ${skipped.join(' && ')}`, reusedParts: skipped }
      } else if (skipped.length > 0) {
        run = { ...(await this.runCommand(left.join(' && '), optionsFor(command))), command, reusedParts: skipped }
        // A part left out may have set up what the rest needs (a service started, a database reset): failed so, the
        // whole command runs again and its own result counts. Only a failure costs the second run.
        if (!noSpace(run) && run.stopped !== true && (run.exitCode !== 0 || run.timedOut === true) && !(run.timedOut === true && timeoutMs < this.timeoutOf(chain) * 1000) && this.unapprovedNow(chain, command, approvedIn) === null) run = { ...(await this.runCommand(command, optionsFor(command))), retriedWhole: true, firstTry: this.firstTryOf(chain, run) }
        content = undefined
      } else {
        run = await this.runCommand(command, optionsFor(command))
        content = undefined
      }
      // Review of 1.15.0 (H03): the scripts it ran, as they were: a pass kept for a later final run holds only while they stay.
      // DSH #6 M2: and the shell it ran in.
      if (run.scripts === undefined) run = { ...run, scripts: scriptsBefore, ...(typeof chain?.chainId === 'string' ? { shell: this.verifyShellOf(chain, command) } : {}) }
      if (parts !== null && run.exitCode === 0 && run.timedOut !== true) for (const part of parts) reuse.passed.add(part)
      if (parts !== null && reuse.ownWrites === true && reuse.at !== null && run.stopped !== true) {
        const now = await partsNow()
        if (now !== null && now.split(' ')[0] === reuse.at.split(' ')[0]) reuse.at = now
      }
      exhausted ||= noSpace(run)
      let afterFingerprint = null
      // F04: limits.noCache keeps runs of a temporary copy out of the result cache (the copy is removed afterwards).
      if (cacheKey !== null && fingerprintBefore !== null && run.reused !== true && run.exitCode === 0 && run.timedOut !== true && limits?.noCache !== true) {
        try {
          const store = this.findChain(chain.chainId).store
          afterFingerprint = await this.verifyCommandFingerprint(chain, store, cwd, command, () => contentNow(store))
          if (afterFingerprint === fingerprintBefore) {
            if (this.verifyResultCache === undefined) this.verifyResultCache = new Map()
            if (this.verifyResultCache.size >= 256) this.verifyResultCache.delete(this.verifyResultCache.keys().next().value)
            this.verifyResultCache.set(cacheKey, { ...run, command })
          }
        } catch { /* a cache write is only an optimization */ }
      }
      runs.set(command, run)
      reuse?.onDone?.(command, run)
    }
    return runs
  },

  /** #127: what a run said that is about to be run again whole: its exit code, and the file its output is kept in. */
  firstTryOf(chain, run) {
    let file = null
    try {
      file = this.keepFailedOutput(this.findChain(chain.chainId).store, chain.chainId, run)
    } catch { /* the chain is gone: the exit code is left */ }
    return { exitCode: run.exitCode, ...(run.timedOut === true ? { timedOut: true } : {}), ...(file === null ? {} : { outputFile: file }) }
  },

  /**
   * Review of 1.15.0 (H03): the commands whose result the workspace does not decide: the remote gate (a CI run of a
   * commit) and the commands of `noCode` features (a probe of the live service, a check of production). Their passes
   * are never reused: not from the result cache, not from an earlier final run.
   * @param {object|undefined} document - features.json.
   * @returns {Set<string>} the command lines.
   */
  externalCommands(document) {
    const out = new Set()
    const remote = String(document?.remoteGate ?? '').trim()
    if (remote.length > 0) out.add(remote)
    for (const feature of document?.features ?? []) {
      if (feature.noCode !== true) continue
      const command = resolveVerify(feature, document)
      if (typeof command === 'string' && command.trim() !== '') out.add(command)
    }
    return out
  },

  /**
   * The content fingerprint a verify result is cached under. Review of 1.15.0 (H03): the whole workspace, every
   * repository file (a sibling package of a monorepo, a submodule no feature names, another feature's files) and the
   * ignored ones a command can read, plus the scripts the command runs wherever they are (one in `.relay/`, which the
   * content leaves out). 1.13.2 scoped it to the command's features' files: a pass then held after another feature broke
   * the code, and the final run took it as its own. Null (no caching) for a command the workspace does not decide.
   * @param {object} chain - chain record.
   * @param {object} store - its chain store.
   * @param {string} cwd - where the command runs.
   * @param {string} command - the command line.
   * @param {() => Promise<string|null>} [contentOf] - the workspace content (completeContentFingerprintAsync), when the
   *   caller already holds it (H16: runCommands computes it once per call).
   * @returns {Promise<string|null>} the fingerprint.
   */
  async verifyCommandFingerprint(chain, store, cwd, command, contentOf = () => completeContentFingerprintAsync(cwd, store.truthDir)) {
    let document
    try { document = store.readFeatures(chain.chainId) } catch { return null }
    if (this.externalCommands(document).has(command)) return null
    const content = await contentOf()
    return content === null ? null : createHash('sha256').update(content).update('\0').update(scriptsDigest(command, cwd)).digest('hex')
  },

  /**
   * F01: a digest of everything about a verify run's environment that its result depends on besides the content:
   * verifySandbox, the shell each command resolves to (and the PowerShell it starts, or the host shell of a sandboxed
   * run), the values of the verifyPassEnv names the host actually holds, the environment commands start from, and
   * RELAY_BASE. Only the digest is kept on a chain record, never the values.
   * @param {object} chain - chain record.
   * @param {string[]} [commands] - the commands of the run.
   * @returns {string} sha256 hex.
   */
  verifyEnvironmentDigest(chain, commands = []) {
    const program = this.ctx.get('shell')?.program
    const hostExecutable = typeof program?.executable === 'string' ? program.executable : null
    const sandbox = this.config.verifySandbox === true
    const pwsh = !sandbox && process.platform === 'win32'
      ? (program?.dialect === 'pwsh' && hostExecutable !== null ? hostExecutable : defaultPwsh())
      : null
    const passed = (this.config.verifyPassEnv ?? [])
      .filter(name => typeof process.env[name] === 'string')
      .map(name => [name, process.env[name]])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    const shells = [...new Set(commands)].sort().map(command => [command, typeof chain?.chainId === 'string' ? this.verifyShellOf(chain, command) : 'sh'])
    const material = {
      platform: process.platform,
      sandbox,
      shell: {
        hostDialect: sandbox ? program?.dialect ?? null : null,
        hostExecutable: sandbox ? hostExecutable : null,
        pwsh,
        shells,
      },
      passed,
      env: Object.entries(scrubbedVerifyEnv()).filter(([name]) => !SESSION_NAMES.test(name)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      verifyEnv: verifyEnv(chain ?? {}),
    }
    return createHash('sha256').update(JSON.stringify(material)).digest('hex')
  },

  /**
   * Cache key binding one verify command's result to the exact complete content fingerprint it ran on (F01: tracked,
   * untracked and ignored files, run outputs and the truth directory left out) and its execution environment. Truth
   * files are not part of it: progress notes and approvals do not invalidate the result, while the code, test, shared
   * or ignored file content it depends on does.
   * @param {string} cwd - working directory the command runs in.
   * @param {string} command - command line.
   * @param {string} fingerprint - completeContentFingerprintAsync of the worktree.
   * @param {object} chain - chain record.
   * @returns {string} cache key.
   */
  verifyCacheKey(cwd, command, fingerprint, chain, store) {
    const dir = resolve(cwd)
    return `${process.platform === 'win32' ? dir.toLowerCase() : dir}\u0000${command}\u0000${fingerprint}\u0000${this.verifyEnvironmentDigest(chain ?? {}, [command])}`
  },

  /**
   * GitHub #82 V13: why a command may not run now (an approval the gate asks for and it lacks, a script changed since),
   * or null. Commands of no list (a root command the chain does not hold) are judged where they were asked for.
   * @param {object} chain - chain record.
   * @param {string} command - command line.
   * @returns {string|null} the reason.
   */
  unapprovedNow(chain, command, cwd = chain.cwd) {
    if (!this.config.requireCommandApproval) return null
    let entry
    try {
      const { store } = this.findChain(chain.chainId)
      entry = this.commandsOf(chain.chainId, store.readFeatures(chain.chainId)).commands.find(item => item.command === command)
    } catch {
      return 'verification approval could not be checked'
    }
    if (!entry?.directories.includes(cwd)) return 'command or working directory is no longer listed'
    if (entry.approved === true) return null
    if (entry.unreadable !== undefined) return `a script it runs cannot be read now (${entry.unreadable.join('; ')}): another program holds it; it runs once the file can be read again`
    return entry.scriptChanged ? `a script it runs changed after it was approved (${(entry.changedScripts ?? []).join(', ')}); a human approves it again in the relay panel` : 'it is not approved; a human approves it in the relay panel'
  },

  /**
   * Where a feature's verify command runs.
   * codex-relay: a feature of a worktree group is built in that group's worktree until the group is merged;
   * running its verify in the workspace would test code that is not there yet.
   * @param {object} chain - chain record.
   * @param {string} featureId - feature id.
   * @returns {string} directory.
   */
  /**
   * #116 8.3: the verify lane of a worktree group's directory when verifyLanePerWorktree is on, else null. A run there in
   * the chain's lane (a baseline) holds it too, so it never runs beside the group's own verify.
   * @param {object} chain - chain record.
   * @param {string} cwd - where the command runs.
   * @returns {string|null} the lane.
   */
  worktreeLane(chain, cwd) {
    return this.config.verifyLanePerWorktree === true && cwd !== chain.cwd ? `${chain.chainId}\0${cwd}` : null
  },

  verifyCwdOf(chain, featureId) {
    const plan = chain.launchPlan
    const group = Array.isArray(plan?.groups) ? plan.groups.find(candidate => candidate.isolation === 'worktree' && candidate.features.includes(featureId)) : undefined
    const result = group === undefined || !Array.isArray(plan.results) ? undefined : plan.results.find(item => item.id === group.id)
    if (result?.launched !== true || typeof result.worktree?.sessionCwd !== 'string' || result.merge?.status === 'merged') return chain.cwd
    return result.worktree.sessionCwd
  },

  /**
   * Write the verify commands a checkpoint is adding now, before approval is checked.
   * Approval is per command, and the panel can only list a command that is on disk:
   * a command that lives only in this call's overrides could never be approved, so the
   * checkpoint would keep failing with `verify_unapproved` and nothing to approve.
   * Only the features the caller may change are written here; everything else stays a refusal.
   * @param {{ agent?: object, store: object, chain: object, document: object|undefined, ids: Array<string>, overrides?: Map<string, string>, workerSessionId?: string }} input - pending commands.
   * @returns {object|undefined} the document after the write.
   */
  saveVerifyDrafts({ agent, store, chain, document, ids, overrides, workerSessionId }) {
    if (document === undefined || overrides === undefined || overrides.size === 0) return document
    const wanted = new Set(ids)
    const drafts = []
    for (const [id, text] of overrides) {
      if (!wanted.has(id)) continue
      const feature = document.features.find(entry => entry.id === id)
      // A delegated worker may only touch its own features; the caller refuses the rest anyway.
      if (feature === undefined || (workerSessionId !== undefined && feature.assignedSessionId !== workerSessionId)) continue
      // Changing a command that already exists stays a human decision (patchFeatures enforces it).
      if (feature.verify.trim().length > 0) continue
      const command = String(text ?? '').trim()
      if (command.length === 0) continue
      drafts.push({ id, verify: command })
    }
    if (drafts.length === 0) return document
    store.patchFeatures(chain.chainId, drafts)
    this.statusCache = null
    this.record(store, chain.chainId, {
      kind: 'feature.verify-set',
      actor: agent?.session?.id ?? 'host',
      detail: { ids: drafts.map(draft => draft.id) },
    })
    return store.readFeatures(chain.chainId) ?? document
  },

  /**
   * Run the verify commands of the features a checkpoint wants to mark passing.
   * A verify the caller is adding is written to features.json first (see `saveVerifyDrafts`);
   * the pass itself is not written here: the checkpoint attaches the run records.
   * @param {{ agent?: object, chainId?: string, ids: Array<string>, overrides?: Map<string, string>, signal?: AbortSignal }} input - features to verify;
   *   `signal` (M06) is the stop of the tool call: aborted, the running command is killed and nothing is judged.
   *   #127: with some passed and some failed, `ok` with `verified` the passed ones and `failed` the ids of the others.
   * @returns {Promise<{ ok: true, verified: Map<string, object>, held?: Array<string>, failed?: Array<string> } | { ok: false, code: string, message: string, items: Array<object> }>} outcome.
   */
  async verifyFeatures({ agent, chainId, ids, overrides, updates, heldFor, signal }) {
    const admitted = () => {
      const { chain, store } = this.resolveChain(agent, chainId)
      const self = this.memberSession(chain, agent)
      if (self?.role === 'reviewer') throw new RelayError('reviewer_read_only', 'the reviewer only judges the delivery; it cannot mark features passing')
      this.assertUntampered(chain)
      if (chain.status === 'reviewing' || chain.status === 'awaiting_acceptance') {
        throw new RelayError('chain_under_review', `chain ${chain.chainId} is ${chain.status}; nothing changes until the review or the human decides`)
      }
      return { chain, store, self }
    }
    let { chain, store, self } = admitted()
    // GitHub #124 2.5: asked by a worker whose group is merged already: what it did since is not in the workspace.
    const merged = chain.launchPlan?.results?.find?.(item => item.sessionId === agent?.session?.id && item.merge?.status === 'merged' && item.merge.cleaned !== true && typeof item.worktree?.branch === 'string')
    if (merged !== undefined) {
      await this.reopenMergedGroup(chain, store, merged)
      ;({ chain, store, self } = admitted())
    }
    const worker = this.isWorker(self)
    const document = this.saveVerifyDrafts({
      agent,
      store,
      chain,
      document: store.readFeatures(chain.chainId),
      ids,
      overrides,
      workerSessionId: worker ? self.sessionId : undefined,
    })
    if (document === undefined) throw new RelayError(RELAY_CODES.notFound, `chain ${chain.chainId} has no features.json`)
    const listedCommands = this.commandsOf(chain.chainId, document, overrides).commands
    const approval = new Map(listedCommands.map(entry => [entry.command, entry.approved]))
    const plan = new Map()
    const refusals = []
    for (const id of ids) {
      const feature = document.features.find(entry => entry.id === id)
      if (feature === undefined) {
        refusals.push({ id, code: RELAY_CODES.invalid, message: `feature ${id} does not exist` })
        continue
      }
      // #120 2.2: a feature that reached the failure limit runs nothing until the head replans it.
      const replan = this.replanRefusal(chain, id)
      if (replan !== undefined) {
        refusals.push({ id, code: 'replan_required', message: replan })
        continue
      }
      // Checked before anything runs: a worker's command for someone else's feature would be wasted.
      if (worker && feature.assignedSessionId !== self.sessionId) {
        refusals.push({ id, code: RELAY_CODES.workerReadOnly, message: `feature ${id} is not assigned to this worker` })
        continue
      }
      // GitHub #82 C9: nor does the head pass a feature a worker is still working on.
      const owner = !worker && typeof feature.assignedSessionId === 'string' ? chain.sessions.find(session => session.sessionId === feature.assignedSessionId) : undefined
      if (owner !== undefined && owner.sessionId !== self?.sessionId && this.isWorker(owner) && owner.retiredAt == null) {
        refusals.push({ id, code: RELAY_CODES.invalid, message: `feature ${id} is delegated to ${owner.sessionId}, which is still working on it: let it report, or take it back first (relay_control reclaim)` })
        continue
      }
      const override = overrides?.get(id)
      // An existing command is changed by a human, never by a checkpoint: without this refusal the
      // new command would be checked for approval but could never reach the file to be approved.
      if (override !== undefined && feature.verify.trim().length > 0 && feature.verify.trim() !== String(override).trim()) {
        // One that only adds checks to the old command is approved at once, and runs now like any other.
        const auto = this.proposeVerify(chain, store, agent?.session?.id ?? 'host', [{ id, command: String(override).trim() }])
        if (!auto.includes(id)) {
          refusals.push({ id, code: 'verify_proposed', message: `feature ${id} already has a verify command; the new one is recorded as a proposal for a human to approve in the panel. You are told when they decide, so do not hold an ask_user_question popup for it; retry passes=true then, without a verify` })
          continue
        }
      }
      const command = resolveVerify(override === undefined ? feature : { verify: override }, document)
      if (command.length === 0) {
        refusals.push({ id, code: 'verify_missing', message: `feature ${id} has no verify command; set features[].verify in the same relay_checkpoint` })
        continue
      }
      if (approval.get(command) !== true) {
        this.askScriptApproval(chain.chainId, listedCommands.filter(entry => entry.command === command))
        refusals.push({ id, code: 'verify_unapproved', command, message: `the verify command of ${id} is recorded but waits for a human's approval in the panel; the panel approval wakes you, so keep working or end your turn instead of holding an ask_user_question popup, and retry after they approve it` })
        continue
      }
      // codex-relay: one run per (directory, command); a worktree group's features run in its worktree.
      const cwd = this.verifyCwdOf(chain, id)
      const key = cwd === chain.cwd ? command : `${cwd}\u0000${command}`
      const entry = plan.get(key) ?? { command, cwd, ids: [] }
      entry.ids.push(id)
      plan.set(key, entry)
    }
    if (refusals.length > 0) {
      if (refusals.some(item => item.code === 'verify_unapproved')) this.statusCache = null
      const held = refusals.filter(item => item.code === 'verify_unapproved' || item.code === 'verify_proposed').map(item => item.id)
      if (held.length > 0) {
        // The worker is about to be told it waits on a human decision; a blocker
        // it raises next may therefore be waiting for verify approval.
        if (worker) this.statsFor(self.sessionId).verifyApprovalAsked = true
        const asked = this.awaitingHuman.get(chain.chainId) ?? new Set()
        for (const id of held) asked.add(id)
        this.awaitingHuman.set(chain.chainId, asked)
      }
      return { ok: false, code: refusals[0].code, message: refusals.map(item => item.message).join(' '), items: refusals }
    }
    // #116 8.3: a report whose commands all run in one worktree group's worktree may run beside the rest of the chain's
    // (verifyLanePerWorktree): its own directory, so they do not touch each other's files.
    const ranIn = new Set([...plan.values()].map(entry => entry.cwd))
    const lane = (ranIn.size === 1 ? this.worktreeLane(chain, [...ranIn][0]) : null) ?? chain.chainId
    let began = false
    const queued = this.runSerialized(chain.chainId, async () => {
      began = true
      const done = new Map()
      // Review of #99: the commands of one report in one directory share their parts (a typecheck in each runs once).
      // Review of 1.15.0 (H16): and run in one call, which hashes the workspace once, then only after a real run.
      const byCwd = new Map()
      for (const [key, entry] of plan) byCwd.set(entry.cwd, [...(byCwd.get(entry.cwd) ?? []), [key, entry.command]])
      for (const [cwd, entries] of byCwd) {
        const reuse = this.sharedParts(cwd, store)
        const ran = await this.runCommands(chain, entries.map(([, command]) => command), cwd, undefined, reuse, { signal })
        for (const [key, command] of entries) done.set(key, ran.get(command))
      }
      return done
    }, lane)
    // M06: stopped while still waiting behind other verify work of the chain, the call does not wait for it (null): what
    // it queued runs nothing once its turn comes, as its runs see the signal aborted.
    const runs = signal === undefined ? await queued : await new Promise((resolve, reject) => {
      const onAbort = () => { if (!began) resolve(null) }
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) onAbort()
      queued.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
    })
    // #129: the plugin was unloaded while they waited or ran: no verdict either.
    if (this.unloaded && !signal?.aborted) return { ok: false, code: 'host_stopping', message: `the relay plugin was stopped while the verify commands went on: ${ids.join(', ')} not recorded as passing, and no failure counted. Report again to run them.` }
    // M06: the user stopped the call while a command ran (or waited its turn): no verdict on any feature of this report,
    // not a pass and not a failure counted against it.
    const stopped = runs === null ? [] : [...runs.values()].filter(run => run?.stopped === true)
    if (runs === null || stopped.length > 0) {
      // DSH answers a stopped call with its own "tool call aborted": the verdict goes on the record, where the panel and the next turn read it.
      this.record(store, chain.chainId, { kind: 'verify.stopped', actor: agent?.session?.id ?? 'host', detail: { features: ids, result: STOPPED_TEXT, runs: runs === null ? [] : [...runs.values()].map(runSummary) } })
      store.appendProgress(chain.chainId, `- [${new Date().toISOString()}] ${ids.join(', ')}: verify ${STOPPED_TEXT}; not recorded as passing, no failure counted\n`)
      return { ok: false, code: 'verify_stopped', message: `${STOPPED_TEXT}: the verify run was stopped before it finished, so ${ids.join(', ')} ${ids.length === 1 ? 'was' : 'were'} not recorded as passing and no failure was counted. Report ${ids.length === 1 ? 'it' : 'them'} again to run the command.`, items: stopped.map(run => ({ command: run.command, outputTail: clipTail(run.outputTail) })) }
    }
    // #127: what a failed command said is kept whole; the report carries only its tail.
    for (const [key, run] of runs) {
      if (run.exitCode === 0 || String(run.outputTail ?? '').startsWith('[relay] not run')) continue
      const file = this.keepFailedOutput(store, chain.chainId, run)
      if (file !== null) runs.set(key, { ...run, outputFile: file })
    }
    const verified = new Map()
    const failed = []
    // A human may have set another command for a feature while this one ran (the panel does not wait for the queue):
    // the run proves the old command, so the feature is not passed on it.
    const now = store.readFeatures(chain.chainId)
    const changed = []
    for (const [key, run] of runs) {
      const { command, cwd: ranIn, ids: planned } = plan.get(key)
      for (const id of planned) {
        const current = now?.features.find(entry => entry.id === id)
        if (current === undefined || resolveVerify(current.verify.trim().length > 0 || overrides?.get(id) === undefined ? current : { verify: overrides.get(id) }, now) !== command) {
          changed.push({ id, code: 'verify_changed', command, message: `the verify command of ${id} was changed while it ran; retry passes=true to run the new one` })
          continue
        }
        verified.set(id, run)
        // GitHub #82 C5: a worktree group's feature is verified in its worktree; the failure says so, or work done in the
        // workspace looks like it failed for nothing.
        if (run.exitCode !== 0) {
          // GitHub #96: in the shared workspace, a run that fails only on other sessions' uncommitted work.
        const blockedBy = ranIn === chain.cwd && run.timedOut !== true ? await this.othersInTheWay(chain, store, self, worker, ids, now ?? document, String(run.outputTail ?? '')) : null
          failed.push({ id, command, exitCode: run.exitCode, timedOut: run.timedOut, ...(ranIn === chain.cwd ? {} : { cwd: ranIn, note: `${id} belongs to a worktree group: its verify runs in ${ranIn}, so the work goes there` }), ...(blockedBy === null ? {} : { blockedBy: blockedBy.slice(0, 20) }), outputTail: clipTail(run.outputTail), ...(run.outputFile === undefined ? {} : { outputFile: run.outputFile }) })
        }
      }
    }
    // GitHub #96: a pass held on other sessions' uncommitted work is run again by the plugin once those files change
    // (recheckHeldPasses); a new report of the same feature replaces it.
    const held = failed.filter(item => Array.isArray(item.blockedBy))
    if (changed.length === 0) await this.holdPasses(chain, store, agent, heldFor ?? self?.sessionId, ids, held, overrides, updates)
    // #120 2.1: failed runs in a row add up (not the ones that say nothing of the work); a pass starts again from 0.
    const counted = changed.length === 0 ? this.countVerifyFailures(chain, store, failed) : new Map()
    if (changed.length === 0) this.clearVerifyFailures(chain, store, [...verified.entries()].filter(([, run]) => run.exitCode === 0).map(([id]) => id))
    this.record(store, chain.chainId, {
      kind: 'verify.ran',
      actor: agent?.session?.id ?? 'host',
      detail: { features: ids, runs: [...runs.values()].map(runSummary), tempRoot: tmpdir() },
    })
    if (changed.length > 0) return { ok: false, code: 'verify_changed', message: changed.map(item => item.message).join(' '), items: changed }
    if (failed.length > 0 && held.length === failed.length) {
      // GitHub #96: the rest of the report goes on: the passing features and the checkpoint's other fields are recorded.
      for (const item of held) verified.delete(item.id)
      return {
        ok: true,
        verified,
        held: held.map(item => item.id),
        heldMessage: `${held.map(item => item.id).join(', ')} failed only on uncommitted changes of other sessions (${[...new Set(held.flatMap(item => item.blockedBy))].slice(0, 10).join(', ')}): not counted against ${held.length === 1 ? 'it' : 'them'}, and not recorded as passing yet. The plugin runs ${held.length === 1 ? 'its' : 'their'} verify again by itself once those files change, and passes ${held.length === 1 ? 'it' : 'them'} with this report; you are told then. Do not report ${held.length === 1 ? 'it' : 'them'} again meanwhile: go on with other work. The rest of this checkpoint was recorded.`,
        heldItems: held,
      }
    }
    if (failed.length > 0) {
      const heldText = held.length === 0 ? '' : ` ${held.map(item => item.id).join(', ')} failed only on uncommitted changes of other sessions (${[...new Set(held.flatMap(item => item.blockedBy))].slice(0, 10).join(', ')}): not counted against ${held.length === 1 ? 'it' : 'them'}. The plugin runs ${held.length === 1 ? 'its' : 'their'} verify again by itself once those files change, and passes ${held.length === 1 ? 'it' : 'them'} with this report; you are told then. Do not report ${held.length === 1 ? 'it' : 'them'} again meanwhile: go on with other work.`
      const unjudged = failed.filter(preconditionFailed)
      const unjudgedText = unjudged.length === 0 ? '' : ` Not judged, as the command stopped at a precondition (exit 75) or was not run (counted as no failure): ${preconditionReasons(unjudged).join('; ')}. Restore that and pass again; the feature's code is not what failed.`
      // Review of 1.15.0 (M28): written for another shell; not counted (countVerifyFailures).
      const syntax = failed.filter(item => this.shellSyntaxReplaceable(chain.chainId, store, item.id, item.command)).map(item => item.id)
      const syntaxText = syntax.length === 0 ? '' : ` ${syntax.join(', ')}: the shell that runs the command could not parse it, and it never passed: not counted as a failure. Send the command written for that shell in features[].verify (without passes): it takes the old one's place at once, without a proposal${this.config.requireCommandApproval ? ' (a human still approves it before its first run, as any new command)' : ''}, then pass again.`
      const countedText = `${[...counted].map(([id, count]) => ` ${id}: ${count} failed verify run${count === 1 ? '' : 's'} in a row${count >= FEATURE_FAILURES_MAX ? ': it must be replanned now (you are told how)' : ` (at ${FEATURE_FAILURES_MAX} it goes back to the head to be replanned)`}.`).join('')}`
      // #127: what passed is recorded all the same: a failure beside it takes nothing back, and its command would run twice.
      for (const item of failed) verified.delete(item.id)
      const own = failed.filter(item => !held.includes(item))
      if (verified.size > 0) {
        return {
          ok: true,
          verified,
          ...(held.length === 0 ? {} : { held: held.map(item => item.id), heldMessage: heldText.trim(), heldItems: held }),
          failed: own.map(item => item.id),
          failedMessage: `${own.map(item => item.id).join(', ')} failed ${own.length === 1 ? 'its' : 'their'} verify command and ${own.length === 1 ? 'stays' : 'stay'} not passing (nothing of ${own.length === 1 ? 'its' : 'their'} part of this report is written); ${[...verified.keys()].join(', ')} passed and ${verified.size === 1 ? 'is' : 'are'} recorded: report only the failed again.${unjudgedText}${syntaxText}${countedText}`,
          failedItems: own,
        }
      }
      return {
        ok: false,
        code: 'verify_failed',
        message: `${own.length} of ${ids.length} features failed their verify command and stay not passing.${heldText}${unjudgedText}${syntaxText}${countedText}`,
        items: failed,
      }
    }
    return { ok: true, verified }
  },

  /**
   * GitHub #96: in a workspace other sessions share, the uncommitted files of theirs a failed verify run names, when it
   * names no file of this report's own features (their `files`, and for a worker those of its other features; for the
   * head, the ones nobody else holds). Null when it cannot be told (no files named, no git) or the run names its own.
   * @returns {string[]|null} the other sessions' files.
   */
  async othersInTheWay(chain, store, self, worker, ids, document, output) {
    const holder = (feature) => {
      const id = typeof feature.assignedSessionId === 'string' && feature.assignedSessionId.length > 0 ? feature.assignedSessionId : null
      return id === null ? (typeof chain.currentSessionId === 'string' ? chain.currentSessionId : null) : id
    }
    const mine = feature => ids.includes(feature.id) || holder(feature) === (self?.sessionId ?? chain.currentSessionId)
    const prefixes = (document?.features ?? []).filter(mine).flatMap(feature => feature.files ?? [])
    if (prefixes.length === 0) return null
    // Only files under a feature another live session holds are theirs: a file nobody claims may be this session's own.
    const others = (document?.features ?? []).filter(feature => !mine(feature) && feature.passes !== true && chain.sessions.some(session => session.sessionId === holder(feature) && session.retiredAt == null))
      .flatMap(feature => feature.files ?? [])
    if (others.length === 0) return null
    // P44: async git (gitAsync/fs/promises) on the failed-verify path too; no sync git on the host loop.
    const uncommitted = await uncommittedFilesAsync(chain.cwd, store.truthDir)
    if (uncommitted === null) return null
    const text = output.split('\\').join('/')
    const named = uncommitted.filter(file => !underPrefixes(file, prefixes) && underPrefixes(file, others) && outputNames(text, file))
    if (named.length === 0) return null
    const own = new Set([...(await trackedUnderAsync(chain.cwd, prefixes)), ...uncommitted.filter(file => underPrefixes(file, prefixes))])
    for (const file of own) if (outputNames(text, file)) return null
    return named
  },

  /** GitHub #96: keep the reports held on other sessions' work (`chain.heldPasses`), replacing what was held for `ids`. */
  async holdPasses(chain, store, agent, reporter, ids, held, overrides, updates) {
    const existing = store.readChain(chain.chainId)?.heldPasses ?? {}
    if (held.length === 0 && !ids.some(id => existing[id] !== undefined)) return
    const at = new Date().toISOString()
    // F04 (P16): the held files are fingerprinted without holding the event loop (fs/promises and gitAsync).
    const fingerprints = await Promise.all(held.map(item => scopedFingerprintAsync(chain.cwd, item.blockedBy)))
    store.update(chain.chainId, (record) => {
      const next = { ...(record.heldPasses ?? {}) }
      for (const id of ids) delete next[id]
      held.forEach((item, index) => {
        next[item.id] = {
          sessionId: reporter ?? agent?.session?.id ?? null,
          update: (updates ?? []).find(update => update.id === item.id) ?? { id: item.id, passes: true },
          ...(overrides?.get(item.id) === undefined ? {} : { verify: overrides.get(item.id) }),
          files: item.blockedBy,
          fingerprint: fingerprints[index],
          at,
        }
      })
      if (Object.keys(next).length > 0) record.heldPasses = next
      else delete record.heldPasses
    })
    for (const item of held) this.record(store, chain.chainId, { kind: 'verify.held', actor: agent?.session?.id ?? 'host', detail: { id: item.id, files: item.blockedBy } })
    this.statusCache = null
    if (held.length > 0) this.scheduleHeldPassRetry(chain.chainId)
  },

  /** GitHub #96: look at the held reports of a chain again after slotRetryMs (one timer per chain). */
  scheduleHeldPassRetry(chainId) {
    if (this.heldPassTimers.has(chainId) || this.unloaded) return
    const handle = setTimeout(() => {
      this.heldPassTimers.delete(chainId)
      if (this.unloaded) return
      void this.recheckHeldPasses(chainId)
        .catch(error => this.warn(`could not run the held verify of ${chainId} again: ${error instanceof Error ? error.message : String(error)}`))
        .finally(() => {
          try {
            if (Object.keys(this.findChain(chainId).chain.heldPasses ?? {}).length > 0) this.scheduleHeldPassRetry(chainId)
          } catch { /* the chain is gone */ }
        })
    }, this.slotRetryMs())
    handle.unref?.()
    this.heldPassTimers.set(chainId, handle)
  },

  /**
   * GitHub #96: run again the verify of each held report whose blocking files changed since (committed, fixed, or gone):
   * passed, the report is recorded as its session gave it and the session is told; held again, it waits on; failed
   * otherwise, the session is told why. A report whose session is gone, or whose feature passed or changed hands, is let go.
   * @param {string} chainId - chain identity.
   * @returns {Promise<void>}
   */
  async recheckHeldPasses(chainId) {
    this.heldRechecks ??= new Set()
    if (this.heldRechecks.has(chainId)) return
    this.heldRechecks.add(chainId)
    try {
      await this.recheckHeldPassesInner(chainId)
    } finally {
      this.heldRechecks.delete(chainId)
    }
  },

  /** @private the work of recheckHeldPasses, one run per chain at a time. */
  async recheckHeldPassesInner(chainId) {
    let found
    try {
      found = this.findChain(chainId)
    } catch {
      return
    }
    const { chain, store } = found
    const held = chain.heldPasses ?? {}
    const drop = (id) => store.update(chain.chainId, (record) => {
      const next = { ...(record.heldPasses ?? {}) }
      delete next[id]
      if (Object.keys(next).length > 0) record.heldPasses = next
      else delete record.heldPasses
    })
    if (chain.status === 'done' || chain.status === 'failed') {
      for (const id of Object.keys(held)) drop(id)
      return
    }
    if (chain.status !== 'active' && chain.status !== 'initializing') return
    for (const [id, first] of Object.entries(held)) {
      // Read again each time: a verify run before this one took minutes, and the session may have reported since.
      const current = store.readChain(chain.chainId) ?? chain
      const entry = current.heldPasses?.[id]
      if (entry === undefined || entry.at !== first.at) continue
      const document = store.readFeatures(chain.chainId)
      const feature = document?.features.find(candidate => candidate.id === id)
      const session = current.sessions.find(candidate => candidate.sessionId === entry.sessionId)
      const owner = typeof feature?.assignedSessionId === 'string' && feature.assignedSessionId.length > 0 ? feature.assignedSessionId : null
      const gone = session === undefined || session.retiredAt != null
      // The session that reported it, or the head once it is gone (a worker retires on a held pass: it has nothing left to do).
      // One still on the chain but not loaded (relayd starting) is waited for: the head may not pass its feature.
      const live = gone ? undefined : this.ctx.get('agents')?.get(entry.sessionId)
      if (!gone && live === undefined) continue
      const agent = live ?? (typeof current.currentSessionId === 'string' ? this.ctx.get('agents')?.get(current.currentSessionId) : undefined)
      const handsChanged = session !== undefined && this.isWorker(session) ? owner !== entry.sessionId : owner !== null && owner !== entry.sessionId
      if (feature === undefined || feature.passes === true || handsChanged) {
        drop(id)
        this.record(store, chain.chainId, { kind: 'verify.held-dropped', actor: 'host', detail: { id, reason: feature?.passes === true ? 'it passes' : 'it changed hands' } })
        continue
      }
      if (agent === undefined) continue
      // F04 (P16): both the fingerprint and the uncommitted check run without holding the event loop.
      const now = await scopedFingerprintAsync(chain.cwd, entry.files)
      // L2: the report may have been replaced or dropped while the fingerprint was being computed.
      const still = store.readChain(chain.chainId)?.heldPasses?.[id]
      if (still === undefined || still.at !== entry.at) continue
      if (now === entry.fingerprint) continue
      // Review of #99: the other session is still at work on them while they change from round to round: a run now
      // fails again. Run once they are committed or put back, or stayed the same for a round.
      const open = await uncommittedFilesAsync(chain.cwd, store.truthDir)
      const stillOpen = store.readChain(chain.chainId)?.heldPasses?.[id]
      if (stillOpen === undefined || stillOpen.at !== entry.at) continue
      const settled = open !== null && !entry.files.some(file => open.includes(file))
      if (!settled && entry.seen !== now) {
        store.update(chain.chainId, (record) => { if (record.heldPasses?.[id]?.at === entry.at) record.heldPasses = { ...record.heldPasses, [id]: { ...record.heldPasses[id], seen: now } } })
        continue
      }
      drop(id)
      this.statusCache = null
      let result
      try {
        result = await this.verifyFeatures({ agent, chainId: chain.chainId, ids: [id], overrides: typeof entry.verify === 'string' ? new Map([[id, entry.verify]]) : undefined, updates: [entry.update], heldFor: entry.sessionId })
      } catch (error) {
        result = { ok: false, code: 'error', message: error instanceof Error ? error.message : String(error) }
      }
      if (result.ok === true && (result.held ?? []).includes(id)) continue
      let notice
      if (result.ok === true) {
        try {
          this.checkpoint({ agent, chainId: chain.chainId, features: [entry.update], verified: result.verified })
          this.record(store, chain.chainId, { kind: 'verify.held-passed', actor: 'host', detail: { id } })
          notice = { passed: true }
        } catch (error) {
          notice = { passed: false, reason: error instanceof Error ? error.message : String(error) }
          if (gone && owner === entry.sessionId) store.patchFeatures(chain.chainId, [{ id, assignedSessionId: null }])
        }
      } else {
        notice = { passed: false, reason: `${result.message ?? result.code}${result.items?.[0]?.outputTail ? `\n${String(result.items[0].outputTail).slice(-1500)}` : ''}` }
        this.record(store, chain.chainId, { kind: 'verify.held-failed', actor: 'host', detail: { id, code: result.code } })
        // Its worker retired on it: the feature goes back to the head's list.
        if (gone && owner === entry.sessionId) store.patchFeatures(chain.chainId, [{ id, assignedSessionId: null }])
      }
      try {
        this.notifyAgent(agent, renderHeldPassNotice({ chainId: chain.chainId, featureId: id, files: entry.files, ...notice }))
      } catch (error) {
        this.warn(`could not tell ${entry.sessionId} about the held pass of ${id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  },

  /**
   * OPT19: the upkeep commands this chain can run now: statusCheck and verifyFast when set and approved.
   * @param {object} chain - chain record.
   * @param {object|undefined} document - its features document.
   * @returns {Array<{ name: string, command: string }>} what to run, in order.
   */
  upkeepPlan(chain, document) {
    if (!this.config.pluginVerify || document === undefined) return []
    const commands = this.commandsOf(chain.chainId, document).commands
    const out = []
    for (const [name] of UPKEEP_COMMANDS) {
      const command = String(document[name] ?? '').trim()
      if (command.length === 0) continue
      if (commands.find(entry => entry.command === command)?.approved !== true) continue
      out.push({ name, command })
    }
    return out
  },

  /**
   * OPT19: run statusCheck and verifyFast for a wrap-up, in the chain's verify queue, instead of asking the session
   * to. The tails go to PROGRESS.md and to the session, and the result is kept on the chain for the handoff prompt.
   * A command not approved yet is skipped and said so. Never rejects.
   * @param {string} chainId - chain identity.
   * @param {string} sessionId - the session wrapping up, to tell.
   * @returns {Promise<void>}
   */
  runUpkeep(chainId, sessionId, { after } = {}) {
    return this.runSerialized(chainId, async () => {
      const { chain, store } = this.findChain(chainId)
      const document = store.readFeatures(chain.chainId)
      const plan = this.upkeepPlan(chain, document)
      const skipped = UPKEEP_COMMANDS.map(([name]) => name).filter(name => String(document?.[name] ?? '').trim().length > 0 && !plan.some(item => item.name === name))
      if (plan.length === 0 && skipped.length === 0) return
      const results = []
      for (const item of plan) {
        if (this.unapprovedNow(chain, item.command) !== null) { skipped.push(item.name); continue }
        const run = await this.runCommand(item.command, { cwd: chain.cwd, timeoutMs: this.timeoutOf(chain) * 1000, env: verifyEnv(chain), chain, mayRun: () => this.unapprovedNow(chain, item.command) })
        if (this.unloaded) return
        results.push({ ...item, exitCode: run.exitCode, timedOut: run.timedOut === true, tail: upkeepTail(run), ...(MISSING_MODULE.test(upkeepTail(run)) ? { missingModule: true } : {}) })
      }
      const at = new Date().toISOString()
      const upkeep = { at, results, skipped }
      store.update(chain.chainId, (record) => { record.upkeep = upkeep })
      this.record(store, chain.chainId, { kind: 'upkeep.ran', actor: 'system', detail: { results: results.map(({ name, command, exitCode, timedOut }) => ({ name, command, exitCode, timedOut })), skipped, ...(typeof after === 'string' ? { after } : {}) } })
      const lines = [`- [${at}] plugin ran the upkeep commands ${typeof after === 'string' ? `after ${after}` : 'at wrap-up'}:`]
      for (const result of results) lines.push(`  - ${result.name} (${result.command}): ${upkeepExit(result)}`,...result.tail.split('\n').map(line => `    ${line}`))
      for (const name of skipped) lines.push(`  - ${name}: not run, its command waits for approval in the panel`)
      store.appendProgress(chain.chainId, `${lines.join('\n')}\n`)
      try {
        this.notifySession(sessionId, renderUpkeepNotice({ chainId: chain.chainId, upkeep, after }), { deliver: 'inject' })
      } catch (error) {
        this.warn(`could not tell ${sessionId} the upkeep results: ${error instanceof Error ? error.message : String(error)}`)
      }
    }).catch((error) => {
      this.warn(`could not run the upkeep commands of ${chainId}: ${error instanceof Error ? error.message : String(error)}`)
    })
  },
}
