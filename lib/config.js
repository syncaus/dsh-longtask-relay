/**
 * Plugin configuration.
 *
 * Declared with @deepseek-ai/schemastery (the plugin's own dependency) so the
 * Loader validates the `config` written in a profile patch and can tell which
 * settings it may change without restarting the plugin (volatile).
 */
import { isAbsolute } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { LEGACY_USD_PER_CNY } from './pricing.js'

/**
 * Parse a comma/space/newline separated list of repository-relative paths.
 * @param {unknown} value - config value.
 * @returns {Array<string>} trimmed, slash-normalized paths.
 */
export function parseWorktreePathList(value) {
  if (typeof value !== 'string') return []
  return value.split(/[\s,，]+/).map(entry => entry.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')).filter(entry => entry.length > 0)
}

/** Every accepted setting and its default. */
export const DEFAULT_CONFIG = Object.freeze({
  /** Directory that holds the truth source, relative to the workspace. */
  truthDir: '.relay',
  /** Whether the supervisor may hand off on its own. */
  autoHandoff: true,
  /**
   * Pressure ratio the session is wrapped up at. Must stay below the compaction threshold.
   * Long tasks lose the most work when a wrap-up starts after the session already spent its
   * remaining budget inside one long read, so the default leaves half the window for the wrap-up.
   */
  wrapupRatio: 0.50,
  /** Pressure ratio that forces a handoff even if the session did not wrap up yet. */
  handoffRatio: 0.70,
  /** Successful compactions after which the floor ratio also triggers a wrapup. */
  handoffAfterCompactions: 1,
  /** Pressure ratio that qualifies a compacted session for a wrapup. */
  compactedRatioFloor: 0.50,
  /** Successful compactions that force a handoff without waiting for a boundary. */
  hardCompactions: 2,
  /** Optional lower token ceiling that starts wrap-up earlier than the model context window. 0 = use the window. */
  compactTokenLimit: 0,
  /** Hard cap on handoffs per chain. */
  maxHandoffs: 32,
  /** Milliseconds between two evaluations of the same session. */
  cooldownMs: 5000,
  /** Minutes a wrapped-up session may sit idle before the handoff happens anyway. */
  wrapupTimeoutMinutes: 10,
  /**
   * Minutes a running chain head may go without writing to its truth source
   * before the panel reports it as stalled. A session blocked in one long
   * command or background job keeps its `running` status and writes nothing,
   * so without this a chain looks alive while it stands still.
   */
  stallMinutes: 15,
  /**
   * Minutes a session gets to produce a fresh HANDOFF.md before a stale one is
   * accepted anyway (the handoff brief then carries a warning).
   */
  staleHandoffMinutes: 5,
  /** Whether wrap-up and initialization prompts tell the session to commit. */
  commitTruth: true,
  /** Agent preset for the next session; empty inherits the creator's preset. */
  agentPreset: '',
  /**
   * Whether a session this plugin creates starts with the permission preset
   * (sandbox mode + approval policy) of the session it continues. Without it
   * the new session gets the Host's default preset, so a chain started under
   * full access drops back to the default at the first handoff.
   */
  inheritPermission: true,
  /**
   * Approval policy applied to sessions this plugin creates on its own
   * (delegated workers and handoff successors). An unattended session's
   * approval request has no timeout, so `ask` can park a chain forever;
   * `never` fails closed instead and surfaces as a blocker.
   */
  workerApproval: 'never',
  /** Whether to pause an armed goal on the retired session. */
  pauseGoalOnRetire: true,
  /** Goal-round cap given to a plugin-seeded goal (head, handoff successor, worker). */
  goalRoundsPerHandoff: 16,
  /**
   * Whether a handoff successor gets a goal with the retiring session's objective and its
   * remaining rounds. The round cap then works as a budget for the whole chain instead of
   * restarting at every handoff.
   */
  inheritGoal: true,
  /**
   * Whether a session this plugin creates starts in plan mode when the session it continues
   * is in plan mode. Without it the new session silently leaves plan mode.
   */
  inheritPlanMode: true,
  /**
   * Whether, after a Host restart or plugin reload, a goal this plugin created on the chain's
   * current session is re-armed. The Host disarms every goal when it reloads, so without this
   * the chain stops being driven until a human resumes the goal.
   */
  rearmGoalOnReload: true,
  /**
   * Whether a blocker of kind `external` pauses the chain.
   * An external blocker means only a human can unblock it, so spending fresh sessions on
   * handoffs makes the chain churn through its handoff budget without making progress.
   */
  pauseOnExternalBlocker: true,
  /** Whether to leave a retirement notice in the old session. */
  notifyOldSession: true,
  /**
   * Whether a passing feature must carry evidence that looks like a command result.
   * Turn it off for projects whose verification prints free-form prose.
   */
  requireStrongEvidence: true,
  /**
   * Whether partial coverage must be accepted by a human before the chain can finish.
   * Turn it off for projects where partial coverage is the normal outcome.
   */
  requireHumanAcceptedCoverage: true,
  /** Most sessions one cluster launch may open; kept low because every session costs memory. */
  maxClusterSessions: 4,
  /** #116 6.5: the chain's head may answer its workers' tool calls waiting for approval (relay_control approve|deny); off, only a human does. */
  headApprovesWorkers: false,
  /** #116 8.9: a session that runs without permission prompts (DSH 完全访问权限 preset) takes the option its blocker recommends instead of waiting for a human; the pick is a userVisible ruling. */
  autoPickRecommended: true,
  /** Where independent worktrees are created; empty = beside the repository. Must be an absolute path outside it. */
  worktreeRoot: '',
  /** Disk space left free on the worktree volume, in GiB. */
  worktreeReserveGiB: 5,
  /** Directories (relative to the repository root, comma/space separated) linked from the main checkout into each group worktree. */
  worktreeSymlinkDirectories: '',
  /** Sparse-checkout cone paths (relative to the repository root, comma/space separated) checked out in each group worktree; empty checks out everything. */
  worktreeSparsePaths: '',
  /** Estimated size of each independent worktree, in GiB. */
  worktreeBudgetGiB: 2,
  /** Most active independent worktree groups per chain. */
  worktreeConcurrency: 3,
  /**
   * Whether the plugin runs a feature's verify command itself before it may pass, and re-runs every
   * command when the chain finishes. Without it a pass is whatever the session wrote.
   */
  pluginVerify: true,
  /**
   * Whether every verify command needs a human's approval in the panel before the plugin runs it.
   * The plugin runs commands in the Host process, outside the session's sandbox. relayd runs with false (server.js
   * CLAUDE_DEFAULTS, K52); a config.json can turn it on.
   */
  requireCommandApproval: true,
  /** Seconds one verify command may run before it is killed and counted as failed. */
  verifyTimeoutSeconds: 900,
  /**
   * Seconds a verify command's pre-work trial baseline may run (a feature command whose inputs are not written yet is
   * skipped instead). verifyFull timing keeps verifyTimeoutSeconds.
   */
  baselineTrialTimeoutSeconds: 120,
  /** GitHub #112: GiB the workspace's disk must have free for a finish to run its final verify commands (0: no check). */
  finishMinFreeGiB: 5,
  /** GitHub #129: in how many directories (the workspace and copies of it) a final run goes on at once; 0: by this computer and how long the run takes. */
  finishCopies: 0,
  // #116 8.1: the final run runs what failed at the last one first, and stops there when it fails again.
  finishStopEarly: true,
  // #116 8.3: a worktree group's verify runs beside the rest of the chain's, not after them. GitHub #129: on, as a
  // command that fails beside others (a shared port or database) runs again alone before it counts.
  verifyLanePerWorktree: true,
  /**
   * Review of 1.15.0 (M27): run verify commands through the host's shell under the chain head's sandbox policy (its
   * session's mode and workspace, plus the run's directory and temporary directory). Off: they run outside the sandbox.
   */
  verifySandbox: false,
  /** M27: environment variables a verify command gets although their names look like credentials (KEY, TOKEN, ...) or are DSH_*. */
  verifyPassEnv: [],
  /** Whether a finished chain is reviewed against its SPEC and PLAN by a fresh read-only session. */
  independentReview: true,
  /** DSH #8 Q1: the model reviews run on, as `provider/model` or `provider/model effort`; '' : the chain head's model. */
  reviewModel: '',
  /**
   * OPT11: whether each feature, once it passes, is reviewed on its own by a fresh read-only session against its
   * acceptance items and the design; a mismatch reopens it while its builder still knows the code. Needs independentReview.
   */
  featureReview: true,
  /** Whether a finish merges the worktree groups whose features all pass when they are all that holds it back; off, they are merged from the panel. */
  autoMergeOnFinish: true,
  /** OPT21: whether the feature list is frozen, and appended to, only with an acceptance item on every feature. */
  requireAcceptance: true,
  /** Review rounds a chain may fail before a human has to decide. */
  maxReviewRounds: 3,
  /** Whether a reviewed chain waits for a human to confirm it done in the panel. */
  requireHumanFinish: true,
  /** claude-relay: most background sessions running at once, across every chain (the interactive head not counted); 0: by this computer (GitHub #129, machine.js sessionLimit). */
  maxConcurrentSessions: 0,
  /**
   * P16: the MCP servers a worker session loads. 'all': the user's, as in their own sessions; 'relay': only the
   * plugins' (the relay tools), which keeps the tool list of every worker out of its context and starts it faster.
   */
  workerMcp: 'all',
  /** A chain whose estimated cost in yuan (configured peak rates, DeepSeek official off-peak at half price) reaches this gets an external blocker (0: no cap). */
  maxChainCostCny: 0,
  /** Maximum total tokens reported by DSH for the sessions of one chain (0: no cap). */
  maxChainTokens: 0,
  /** Peak-rate prices in yuan per million tokens used to estimate cost from DSH's native token usage. */
  inputCnyPerMillion: 0,
  cachedCnyPerMillion: 0,
  outputCnyPerMillion: 0,
  /** The switch of the webhook and command notices: off keeps their settings and sends nothing. */
  notifyEnabled: true,
  /** P5: a URL relayd POSTs a JSON notice to when a chain waits for a human ('' : off). */
  notifyWebhook: '',
  /** P5: a command relayd runs with the notice in RELAY_NOTICE_* variables when a chain waits for a human ('' : off). */
  notifyCommand: '',
  /** The switch of the Feishu cards: off keeps the app's settings, closes its connection and sends nothing. */
  feishuEnabled: true,
  /** GitHub #41: a self-built Feishu app that sends every waiting item as a card with buttons ('' : off). */
  feishuAppId: '',
  feishuAppSecret: '',
  /** GitHub #41: where the cards go: a group (oc_…) or a person (ou_…); '' : the bot's only group. */
  feishuChatId: '',
  /** GitHub #41: open_ids (ou_…, comma-separated) whose button presses count; '' : nobody's. */
  feishuApprovers: '',
  /** Whether a finished chain offers the manual follow-up button in the panel (off by default). */
  aftercareEnabled: false,
  /** UTF-8 prompt file sent to the follow-up session; relative paths resolve under <DSH_HOME>/longtask-relay/aftercare. */
  aftercarePromptFile: '',
  /** Deep code review prompt file; empty uses the built-in deep review prompt, relative paths resolve under the aftercare home. */
  aftercareDeepPromptFile: '',
  /** Working directory of the follow-up session; empty uses the finished chain's workspace. */
  aftercareCwd: '',
  /** Agent preset of the follow-up session; empty uses the Host default. */
  aftercareAgentPreset: '',
})

/**
 * X10: settings earlier versions had that nothing reads any more (autoUpdatePlugin belonged to the Claude mod, auth and
 * headMode to claude-relay's relayd; native goals made seedGoalOnHandoff and clusterGoals moot). A profile that still
 * has them loads as before; they are ignored, not shown, and a save does not write them back.
 */
export const DEPRECATED_SETTINGS = Object.freeze(['autoUpdatePlugin', 'seedGoalOnHandoff', 'clusterGoals', 'auth', 'headMode', 'autoContinue', 'maxAutoContinues'])

/**
 * USD settings of earlier versions, still accepted on read. The old price
 * settings priced every hour at one rate; resolving treats that rate as the
 * off-peak rate, so existing configurations keep their off-peak estimate and
 * peak hours cost twice as much (never less than before). The old cap keeps
 * its CNY value at the conversion the panel used (1 CNY = 0.15 USD).
 */
const LEGACY_USD_SETTINGS = new Map([
  ['maxChainCostUsd', 'maxChainCostCny'],
  ['inputUsdPerMillion', 'inputCnyPerMillion'],
  ['cachedUsdPerMillion', 'cachedCnyPerMillion'],
  ['outputUsdPerMillion', 'outputCnyPerMillion'],
])

/**
 * Validate one setting.
 * @param {string} name - setting name.
 * @param {unknown} value - candidate value.
 * @returns {string|undefined} an issue message, or undefined when valid.
 */
function issueFor(name, value) {
  const numeric = [
    'wrapupRatio', 'handoffRatio', 'compactedRatioFloor',
  ]
  if (numeric.includes(name)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value >= 1) {
      return `${name} must be a number between 0 and 1`
    }
    return undefined
  }
  if (name === 'verifyTimeoutSeconds') {
    if (!Number.isInteger(value) || value < 5 || value > 86400) return `${name} must be an integer from 5 to 86400`
    return undefined
  }
  if (name === 'baselineTrialTimeoutSeconds') {
    if (!Number.isInteger(value) || value < 5 || value > 86400) return `${name} must be an integer from 5 to 86400`
    return undefined
  }
  if (name === 'finishMinFreeGiB') {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 'finishMinFreeGiB must be a number of GiB, 0 for no check'
    return undefined
  }
  if (name === 'maxReviewRounds') {
    if (!Number.isInteger(value) || value < 1 || value > 20) return `${name} must be an integer from 1 to 20`
    return undefined
  }
    if (name === 'handoffAfterCompactions' || name === 'hardCompactions' || name === 'goalRoundsPerHandoff') {
    if (!Number.isInteger(value) || value < 1) return `${name} must be an integer of at least 1`
    return undefined
  }
  if (name === 'maxHandoffs') {
    if (!Number.isInteger(value) || value < 1 || value > 1000) return `${name} must be an integer from 1 to 1000`
    return undefined
  }
  if (name === 'maxClusterSessions') {
    if (!Number.isInteger(value) || value < 1 || value > 12) return `${name} must be an integer from 1 to 12`
    return undefined
  }
  if (name === 'worktreeRoot') {
    if (typeof value !== 'string' || (value && (!isAbsolute(value) || (process.platform === 'win32' && !/^(?:[a-z]:[\\/]|\\\\)/i.test(value)) || /[\x00-\x1f]/.test(value)))) return 'worktreeRoot must be an absolute path, or empty to place worktrees beside the repository'
    return undefined
  }
  if (name === 'reviewModel') {
    if (typeof value !== 'string' || (value.trim() !== '' && parseModelChoice(value) === undefined)) return 'reviewModel must be provider/model, or provider/model and a reasoning effort after a space; empty follows the chain head'
    return undefined
  }
  if (name === 'aftercareCwd') {
    if (typeof value !== 'string' || (value && (!isAbsolute(value) || (process.platform === 'win32' && !/^(?:[a-z]:[\\/]|\\\\)/i.test(value)) || /[\x00-\x1f]/.test(value)))) return 'aftercareCwd must be an absolute path, or empty to use the finished chain workspace'
    return undefined
  }
  if (name === 'aftercarePromptFile' || name === 'aftercareDeepPromptFile' || name === 'aftercareAgentPreset') {
    if (typeof value !== 'string') return `${name} must be a string`
    return undefined
  }
  if (name === 'worktreeSymlinkDirectories' || name === 'worktreeSparsePaths') {
    if (typeof value !== 'string') return `${name} must be a comma-separated list of relative paths`
    const entries = parseWorktreePathList(value)
    for (const entry of entries) {
      if (/^([A-Za-z]:|[\\/])/.test(entry) || entry.split(/[\\/]/).includes('..') || /[\x00-\x1f]/.test(entry)) return `${name} must list relative paths inside the repository, without ".."`
    }
    return undefined
  }
  if (name === 'worktreeReserveGiB' || name === 'worktreeBudgetGiB') {
    if (!Number.isFinite(value) || value < (name === 'worktreeBudgetGiB' ? 0.1 : 0)) return `${name} is out of range`
    return undefined
  }
  if (name === 'worktreeConcurrency') {
    if (!Number.isInteger(value) || value < 1 || value > 12) return 'worktreeConcurrency must be an integer from 1 to 12'
    return undefined
  }
  if (name === 'cooldownMs') {
    if (!Number.isInteger(value) || value < 0) return `${name} must be a non-negative integer`
    return undefined
  }
  if (name === 'wrapupTimeoutMinutes' || name === 'staleHandoffMinutes' || name === 'stallMinutes') {
    if (!Number.isInteger(value) || value < 1) return `${name} must be an integer of at least 1`
    return undefined
  }
  if (name === 'truthDir') {
    if (typeof value !== 'string' || value.trim().length === 0) return 'truthDir must be a non-empty string'
    if (/^([A-Za-z]:|[\\/])/.test(value.trim())) return 'truthDir must be relative to the workspace'
    if (value.split(/[\\/]/).includes('..')) return 'truthDir must not contain ".."'
    return undefined
  }
  if (name === 'agentPreset') {
    if (typeof value !== 'string') return 'agentPreset must be a string'
    return undefined
  }
  if (name === 'workerMcp') {
    if (!['all', 'relay'].includes(value)) return 'workerMcp must be all or relay'
    return undefined
  }
  if (name === 'maxChainCostCny') {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1e6) return 'maxChainCostCny must be a number of yuan from 0 to 1000000, 0 for no cap'
    return undefined
  }
  if (['inputCnyPerMillion', 'cachedCnyPerMillion', 'outputCnyPerMillion'].includes(name)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1e6) return 'Invalid CNY rate'
    return undefined
  }
  if (name === 'maxChainTokens' || name === 'compactTokenLimit') {
    if (!Number.isSafeInteger(value) || value < 0) return `${name} must be a nonnegative integer`
    return undefined
  }
  if (name === 'notifyWebhook') {
    if (typeof value !== 'string' || (value !== '' && !/^https?:\/\/\S+$/.test(value))) return 'notifyWebhook must be an http(s) URL, or empty for off'
    return undefined
  }
  if (name === 'notifyCommand') {
    if (typeof value !== 'string') return 'notifyCommand must be a command line, or empty for off'
    return undefined
  }
  if (name === 'feishuAppId' || name === 'feishuAppSecret') {
    if (typeof value !== 'string' || /\s/.test(value.trim())) return `${name} must be the app's ${name === 'feishuAppId' ? 'App ID (cli_…)' : 'App Secret'}, or empty for off`
    return undefined
  }
  if (name === 'feishuChatId') {
    if (typeof value !== 'string' || (value.trim() !== '' && !/^o[cu]_\S+$/.test(value.trim()))) return 'feishuChatId must be a group id (oc_…) or a person\'s open_id (ou_…), or empty'
    return undefined
  }
  if (name === 'feishuApprovers') {
    if (typeof value !== 'string' || !value.split(/[\s,，]+/).filter(Boolean).every(id => /^ou_\S+$/.test(id))) return 'feishuApprovers must be open_ids (ou_…) separated by commas, or empty'
    return undefined
  }
  if (name === 'finishCopies') {
    if (!Number.isInteger(value) || value < 0 || value > 8) return `${name} must be an integer from 1 to 8, or 0 to go by this computer`
    return undefined
  }
  if (name === 'maxConcurrentSessions') {
    if (!Number.isInteger(value) || value < 0 || value > 16) return `${name} must be an integer from 1 to 16, or 0 to go by this computer`
    return undefined
  }
  if (name === 'verifyPassEnv') {
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(item))) return 'verifyPassEnv must be a list of environment variable names'
    return undefined
  }
  if (name === 'workerApproval') {
    if (!['inherit', 'ask', 'never'].includes(value)) return 'workerApproval must be inherit, ask, or never'
    return undefined
  }
  if (name === 'autoHandoff' || name === 'pauseGoalOnRetire' || name === 'pauseOnExternalBlocker' || name === 'headApprovesWorkers'
    || name === 'notifyOldSession' || name === 'requireStrongEvidence' || name === 'requireHumanAcceptedCoverage'
    || name === 'commitTruth'
    || name === 'inheritPermission' || name === 'inheritGoal' || name === 'inheritPlanMode'
    || name === 'rearmGoalOnReload'
    || name === 'pluginVerify' || name === 'requireCommandApproval' || name === 'independentReview' || name === 'featureReview' || name === 'requireAcceptance' || name === 'autoMergeOnFinish' || name === 'finishStopEarly' || name === 'verifyLanePerWorktree' || name === 'verifySandbox'
    || name === 'requireHumanFinish' || name === 'notifyEnabled' || name === 'feishuEnabled' || name === 'autoPickRecommended' || name === 'aftercareEnabled') {
    if (typeof value !== 'boolean') return `${name} must be a boolean`
    return undefined
  }
  return undefined
}

/**
 * Validate one legacy USD setting. Kept separate so the CNY fields above stay
 * the only ones engine code reads.
 * @param {string} name - legacy setting name.
 * @param {unknown} value - candidate value.
 * @returns {string|undefined} an issue message, or undefined when valid.
 */
function legacyIssueFor(name, value) {
  if (name === 'maxChainCostUsd') {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 'maxChainCostUsd must be a number of dollars, 0 for no cap'
    return undefined
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1e6) return 'Invalid USD rate'
  return undefined
}

/**
 * Merge defaults with a raw config object, rejecting unknown or invalid keys.
 * @param {unknown} raw - raw config from the Loader.
 * @returns {object} complete config.
 */
export function resolveConfig(raw) {
  if (raw !== undefined && raw !== null && typeof raw !== 'object') {
    throw new Error('config must be an object')
  }
  const given = raw ?? {}
  const issues = []
  const configured = {}
  const migrated = {}
  for (const [name, value] of Object.entries(given)) {
    if (name in DEFAULT_CONFIG) {
      const issue = issueFor(name, value)
      if (issue !== undefined) issues.push(issue)
      else configured[name] = value
      continue
    }
    if (DEPRECATED_SETTINGS.includes(name)) continue
    const modernName = LEGACY_USD_SETTINGS.get(name)
    if (modernName === undefined) {
      issues.push(`${name} is not a recognised setting`)
      continue
    }
    const issue = legacyIssueFor(name, value)
    if (issue !== undefined) {
      issues.push(issue)
      continue
    }
    // A new-format field wins when both are present; the legacy key is ignored. The Loader's schema fills every
    // default in, so a new-format field still at its default does not count as given.
    if (modernName in given && given[modernName] !== DEFAULT_CONFIG[modernName]) continue
    const converted = name === 'maxChainCostUsd' ? value / LEGACY_USD_PER_CNY : value * 2 / LEGACY_USD_PER_CNY
    const convertedIssue = issueFor(modernName, converted)
    if (convertedIssue !== undefined) issues.push(convertedIssue)
    else migrated[modernName] = converted
  }
  if (issues.length > 0) throw new Error(issues.join('; '))
  // A legacy value is migrated only when its new-format field is absent or at its default (see above), so it goes last.
  const merged = { ...DEFAULT_CONFIG, ...configured, ...migrated }
  // The wrap-up has to start before the forced handoff, or the second ratio
  // can never apply.
  if (merged.wrapupRatio >= merged.handoffRatio) {
    throw new Error(`收尾比例 wrapupRatio（${merged.wrapupRatio}）必须低于强制交接比例 handoffRatio（${merged.handoffRatio}）：反过来的话还没开始收尾就先被强制交接了 (wrapupRatio must be lower than handoffRatio)`)
  }
  if (merged.aftercareEnabled && merged.aftercarePromptFile.trim() === '') {
    throw new Error('打开结束后复盘 (aftercareEnabled) 时必须填提示词文件 aftercarePromptFile，否则复盘会话没有内容可发 (aftercarePromptFile is required when aftercareEnabled is true)')
  }
  return merged
}

/**
 * M26: the numeric settings (ratios, limits, budgets, timeouts) are volatile: the Loader commits a change to them into
 * the running plugin and emits `loader/volatile-update` instead of restarting it, so a save from the panel does not kill
 * a verify command that runs. Every other setting still restarts the plugin when it changes.
 */
export const VOLATILE_KEYS = Object.freeze(Object.keys(DEFAULT_CONFIG).filter(name => typeof DEFAULT_CONFIG[name] === 'number'))

/** One setting's schema: its type and default, checked by {@link issueFor}. */
function fieldSchema(name, fallback) {
  const base = typeof fallback === 'number' ? Schema.number() : typeof fallback === 'boolean' ? Schema.boolean()
    : Array.isArray(fallback) ? Schema.array(Schema.string()) : Schema.string()
  const field = Schema.transform(base, (value) => {
    const issue = issueFor(name, value)
    if (issue !== undefined) throw new Error(issue)
    return value
  }).default(fallback)
  return VOLATILE_KEYS.includes(name) ? field.volatile() : field
}

/**
 * Schemastery schema the Loader validates the row's `config` with. Unknown keys pass through it (the legacy USD
 * settings are migrated by {@link resolveConfig}, which also rejects names it does not know); the checks across
 * settings run in {@link resolveConfig}, before a save and when the plugin starts.
 */
export const Config = Schema.object(Object.fromEntries(Object.entries(DEFAULT_CONFIG).map(([name, fallback]) => [name, fieldSchema(name, fallback)])))

/**
 * The row config as plain values: a volatile setting arrives as a reference; this takes its current value.
 * @param {unknown} config - config the Loader passed (or a plain object).
 * @returns {object|undefined} the same keys with plain values.
 */
export function plainConfig(config) {
  if (config === undefined || config === null || typeof config !== 'object') return config
  return Object.fromEntries(Object.entries(config).map(([name, value]) => [name, value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value]))
}

/** Two values of one setting are the same; a list setting (verifyPassEnv) is compared by its items. */
const same = (value, other) => (Array.isArray(other) ? Array.isArray(value) && JSON.stringify(value) === JSON.stringify(other) : value === other)

/**
 * L16: what a saved configuration writes: only the settings that differ from their defaults.
 * @param {object} resolved - a complete, resolved configuration.
 * @param {Array<string>} [omit] - settings never written (credentials kept elsewhere).
 * @returns {object} the changed settings.
 */
export function changedConfig(resolved, omit = []) {
  return Object.fromEntries(Object.entries(resolved).filter(([name, value]) => name in DEFAULT_CONFIG && !omit.includes(name) && !same(value, DEFAULT_CONFIG[name])))
}

/**
 * The row a save writes into the profile patch. Normally {@link changedConfig}. M26: when the save changes numeric
 * settings only, every other entry of the stored row stays as it is (an older version wrote all the defaults into it,
 * and taking one out would reload the plugin); only the numeric entries are rewritten, so the Loader commits them hot.
 * @param {object} current - the row as stored.
 * @param {object} resolved - the complete configuration to save.
 * @param {Array<string>} [omit] - settings never written (credentials kept elsewhere).
 * @returns {object} the row to store.
 */
export function rowToWrite(current, resolved, omit = []) {
  const next = changedConfig(resolved, omit)
  let effective
  try {
    effective = resolveConfig(current)
  } catch {
    return next
  }
  const hot = Object.keys(DEFAULT_CONFIG).every(name => VOLATILE_KEYS.includes(name) || same(effective[name], resolved[name]) || (omit.includes(name) && !(name in current)))
  if (!hot) return next
  const legacy = new Set([...LEGACY_USD_SETTINGS].filter(([old]) => old in current).map(([, modern]) => modern))
  const kept = Object.entries(current).filter(([name]) => !VOLATILE_KEYS.includes(name))
  // A volatile setting at its default is written anyway while a legacy USD entry beside it would otherwise win.
  const numeric = VOLATILE_KEYS.filter(name => resolved[name] !== DEFAULT_CONFIG[name] || legacy.has(name)).map(name => [name, resolved[name]])
  return Object.fromEntries([...kept, ...numeric])
}

/** compaction-basic's default thresholdRatio (DEFAULT_THRESHOLD_RATIO in @deepseek-ai/dsh-compaction-basic). */
export const HOST_COMPACTION_RATIO = 0.8

/**
 * X10: the forced handoff has to come before the Host compacts the context, or compaction lowers the pressure and the
 * handoff never comes. Checked when settings are saved, against the Host's compaction-basic row.
 * @param {object} resolved - the configuration to save.
 * @param {unknown} compaction - the raw config of the Host's compaction-basic row; null when the Host has none.
 * @returns {string|undefined} what is wrong, in words a person reads in the settings page.
 */
export function hostLimitIssue(resolved, compaction) {
  if (compaction === null) return undefined
  const raw = typeof compaction === 'object' && compaction !== undefined ? compaction : {}
  if (raw.auto === false) return undefined
  const policies = Array.isArray(raw.modelPolicies) ? raw.modelPolicies.map(policy => policy?.thresholdRatio).filter(ratio => typeof ratio === 'number') : []
  const limit = Math.min(typeof raw.thresholdRatio === 'number' ? raw.thresholdRatio : HOST_COMPACTION_RATIO, ...policies)
  if (resolved.handoffRatio < limit) return undefined
  return `强制交接比例 handoffRatio（${resolved.handoffRatio}）必须低于 DSH 自动压缩阈值 ${limit}（compaction-basic 的 thresholdRatio）：宿主会先压缩，上下文占用降下来，交接就永远到不了。把 handoffRatio 调到 ${limit} 以下，或先调高宿主的压缩阈值`
}

/**
 * DSH #8 Q1: read a model setting, `provider/model` with an optional reasoning effort after a space. The model id may
 * hold slashes of its own.
 * @param {unknown} text - the setting.
 * @returns {{ provider: string, model: string, reasoningEffort?: string }|undefined} undefined when empty or not of that form.
 */
export function parseModelChoice(text) {
  const found = /^([^\s/]+)\/(\S+)(?:\s+(\S+))?$/.exec(String(text ?? '').trim())
  if (found === null) return undefined
  return { provider: found[1], model: found[2], ...(found[3] === undefined ? {} : { reasoningEffort: found[3] }) }
}
