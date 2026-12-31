/**
 * Model-visible text for the relay lifecycle.
 *
 * Every block is a single `<relay_*>` tag so a session can tell relay input
 * apart from human input, and every path is absolute so the model can read it
 * without guessing the working directory.
 */
import { continuityLines, verificationGapLines } from './continuity.js'
import { changesPages, standInLines } from './journeys.js'
import { COVERAGE_ACCEPT_RULE, acceptanceFloorChecks, acceptanceFloorRule, clusterGroupRules, featureSizeRule, deliveryFloorChecks, HEAD_PROBLEMS_RULE, journeyRules, REVIEW_PROBLEMS_RULE, reviewRules, reviewVerdicts, WORKER_PROBLEMS_RULE, wrapupSteps } from './rules.js'
import { exclusionHash } from './sources.js'
import { join } from 'node:path'

/**
 * Absolute paths of one chain's truth source.
 * @param {{ truthDir: string }} paths - chain paths.
 * @returns {{ truthDir: string, features: string, plan: string, spec: string, progress: string, handoff: string, history: string, decisions: string, traps: string }} absolute paths.
 */
export function truthPaths(paths) {
  return {
    truthDir: paths.truthDir,
    features: join(paths.truthDir, 'features.json'),
    plan: join(paths.truthDir, 'PLAN.md'),
    spec: join(paths.truthDir, 'SPEC.md'),
    progress: join(paths.truthDir, 'PROGRESS.md'),
    handoff: join(paths.truthDir, 'HANDOFF.md'),
    history: join(paths.truthDir, 'history.md'),
    decisions: join(paths.truthDir, 'decisions.md'),
    traps: join(paths.truthDir, 'traps.md'),
    review: join(paths.truthDir, 'REVIEW.md'),
  }
}

/**
 * The plan is checked against the code before the truth source is written (a plan alone names functions that do not
 * exist and features the code already has), shared by the initializer and cluster planning prompts.
 */
const CODE_GROUNDING_LINES = [
  'First read the code each step touches. Under the plan in PLAN.md (after it, if verbatim) add "## Code map": per step the',
  'file + symbol it changes, or "new: <path>". Where plan and code disagree, write "plan says X, code is Y", plan on the',
  'code, and log it in decisions.md. Do not list as a feature what the code already does.',
]

/**
 * A human's relay panel action wakes the session by itself; holding a user-question popup for it makes the human click twice.
 */
/**
 * Review of 1.15.0 (M28): the shell the chain's verify commands run in, and how to try one before recording it.
 * @param {string|undefined} shell - the chain's `verifyShell` ('pwsh' for a chain started on Windows under the host's PowerShell).
 * @returns {string[]} lines, indented under a rule.
 */
export function verifyShellLines(shell) {
  const lines = shell === 'pwsh'
    ? ['  The command runs in the workspace through the host\'s PowerShell (pwsh -NoProfile -Command), the shell of your',
        '  pwsh tool: write it for PowerShell and try it with that tool before you record it.']
    : process.platform === 'win32'
      ? ['  The command runs in the workspace through Git Bash (cmd.exe only when Git Bash is not installed), not the',
          '  PowerShell of your pwsh tool: write it for bash and try it from pwsh as & \'<Git>\\bin\\bash.exe\' -c \'<command>\'',
          '  before you record it.']
      : ['  The command runs in the workspace through sh: try it with your bash tool before you record it.']
  return [...lines,
    '  A command that never passed and failed because its shell could not parse it is not counted as a failure: send the',
    '  corrected command in features[].verify and it takes the old one\'s place without a proposal.']
}

/** M28: the shell in one short line, for the handoff brief (kept short; a syntax failure's result says what to do). */
export function verifyShellShort(shell) {
  return shell === 'pwsh' ? '  Runs in PowerShell, as your pwsh tool.' : process.platform === 'win32' ? '  Runs in Git Bash, not pwsh.' : '  Runs in sh.'
}

export const PANEL_ACTION_RULE = '- A human action in the relay panel (verify proposals, verify commands or defaults, launch, coverage, finish) wakes you by itself: never call ask_user_question to ask them to click it or to confirm; end your turn or do independent work while you wait.'

/**
 * H07: DSH's goal rounds ask the model to mark its goal complete once it thinks the objective is met; one marked while
 * features are open stops the rounds. Said in the goal itself and in every prompt that starts a head or a worker.
 */
export const GOAL_KEEP_RULE = 'Never mark this session\'s goal complete yourself (update_goal action=complete), not even when your own part looks done: the relay plugin ends it when the chain is done, or when a worker\'s features pass or go back. Leave it active between rounds; when every feature passes, call relay_finish (a worker reports with relay_checkpoint).'

/**
 * The two lines that describe the features.json schema, shared by the initializer and cluster planning prompts.
 * @param {string} featuresPath - absolute path of features.json.
 * @returns {[string, string]} document line and per-feature line.
 */
function featuresSchemaLines(featuresPath) {
  return [
    `Write ${featuresPath} as {"version":1,"objective":"...","statusCheck":"...","verifyFast":"...","verifyFull":"...","features":[...]}.`,
    'Each feature: {"id":"F001","title":"...","priority":1,"passes":false,"evidence":null,"verify":"<command>","coverage":"full","acceptedBy":null,"notes":"","acceptance":["..."]}.',
    // OPT7: what the feature must do, fixed before the work starts, so it cannot drift while it is built.
    '"acceptance": the observable results that prove the feature, taken from the objective and the spec ("GET /x returns 404 for',
    '  an unknown id", not "handles errors"). They are sealed with the list, every session is handed them, and the review',
    '  judges each one; a feature that meets its verify but not an acceptance item goes back. Every feature needs at least',
    '  one: the plugin refuses to freeze the list (and to append work) without them.',
    acceptanceFloorRule(),
    featureSizeRule(),
    ...journeyRules(),
    '"files" (optional): path prefixes the feature changes; a pass is told only of uncovered changes under them.',
    '  "noCode": true for a feature that changes no code (opening an issue, a check of production).',
  ]
}

/**
 * OPT9: the human's standing rulings, for every prompt that sets a session to work.
 * @param {string|undefined} text - the rulings as the human wrote them.
 * @returns {Array<string>} prompt lines, none when there are no rulings.
 */
export function rulingLines(text) {
  const body = String(text ?? '').trim()
  if (body.length === 0) return []
  return [
    '',
    'Standing rulings from the human (they hold for the whole chain: act on them, and do not stop to ask about a case they settle):',
    ...body.split(/\r?\n/).map(line => `  ${line}`),
  ]
}

/**
 * DSH #9 Q4: the same standing rulings for a review: what they ask of the delivery is judged, a way of working is not.
 * @param {string|undefined} text - the rulings as the human wrote them.
 * @param {'mapping'|'feature'|'part'|'final'} review - which review reads them.
 * @returns {Array<string>} prompt lines, none when there are no rulings.
 */
export function reviewRulingLines(text, review) {
  const body = String(text ?? '').trim()
  if (body.length === 0) return []
  return [
    '',
    'Standing requirements from the human, for the whole chain:',
    ...body.split(/\r?\n/).map(line => `  ${line}`),
    ...(review === 'mapping' ? [
      'Later reviews hold the code to them. Give mismatch to a feature whose acceptance contradicts one of them, quoting both; one that the',
      '  acceptance does not repeat is no gap here.',
    ] : [
      'Go through them one by one, in the code: for each that asks something of what is delivered, say in your summary which features it applies to,',
      '  whether they meet it, and where you read that. A feature that does not meet one is a mismatch, even when every acceptance item is met: quote the requirement in its findings.',
      ...(review === 'final' ? ['  Check them on the features already reviewed or judged by a part reviewer too: a requirement can be newer than that review. Give such a feature a verdict only when it does not meet one.'] : []),
    ]),
    'A line that only says how sessions work, or what they may do without asking (pushing, rerunning a build), is not judged.',
  ]
}

/**
 * OPT19: the upkeep commands the plugin ran at a wrap-up, for the session wrapping up.
 * @param {{ chainId: string, upkeep: { at: string, results: Array<object>, skipped: Array<string> } }} input - the results.
 * @returns {string} the notice.
 */
/**
 * GitHub #79: an upkeep run that failed because a module is missing (dependencies not installed after a merge) is
 * named so, apart from a code error.
 * @param {{ exitCode: number|null, timedOut: boolean, missingModule?: boolean }} result - one upkeep result.
 * @returns {string} what follows the command on its line.
 */
export function upkeepExit(result) {
  if (result.timedOut) return 'exit timeout'
  return result.missingModule === true && result.exitCode !== 0
    ? `exit ${result.exitCode}: environment, not code: a module is missing (dependencies not installed, after a merge say); install them (pnpm install, npm ci, pip install ...) and run it again`
    : `exit ${result.exitCode}`
}

export function renderUpkeepNotice(input) {
  return [
    '<relay_upkeep>',
    typeof input.after === 'string'
      ? `Chain ${input.chainId}: the plugin ran the upkeep commands after ${input.after} (also appended to PROGRESS.md). A failure here is the merged result's: fix it in the workspace now, while the group's work is fresh.`
      : `Chain ${input.chainId}: the plugin ran the upkeep commands for your wrap-up (also appended to PROGRESS.md).`,
    ...input.upkeep.results.flatMap(result => [`- ${result.name} (${result.command}): ${upkeepExit(result)}`, ...result.tail.split('\n').map(line => `    ${line}`)]),
    ...input.upkeep.skipped.map(name => `- ${name}: not run; its command waits for a human's approval in the panel.`),
    'Where PROGRESS.md disagrees with these, fix PROGRESS.md: the command wins. A failure goes into the HANDOFF state block.',
    '</relay_upkeep>',
  ].join('\n')
}

/**
 * OPT22: the test files and verify scripts git shows changed since the chain started, for a review to look at first.
 * @param {Array<string>|undefined} files - paths.
 * @returns {Array<string>} prompt lines, none when nothing changed.
 */
export function guardLines(files) {
  if (!Array.isArray(files) || files.length === 0) return []
  return [
    '',
    'Test files and verify scripts changed since the chain started (found by the plugin with git, not reported by the',
    'sessions). A builder can make its own checks pass by weakening them: read these diffs (relay_diff with path) and',
    'judge a feature mismatch when its test or verify was loosened, skipped, or made to assert nothing.',
    ...files.map(path => `- ${path}`),
  ]
}

/** Clip one feature field for the compact pending list in the handoff prompt. */
export function clipFeatureText(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** SB6: how every reviewer weighs the source baseline against the acceptance items. */
export const SOURCE_RULE = 'The source text and pass bar are the requirement as written and confirmed by a human; the acceptance items are the implementers\' paraphrase of it. Judge against the source: a delivery that falls short of its source text or pass bar is a mismatch even when every acceptance item holds; name the source id in the findings.'

/**
 * SB6: the original text and pass bar of each baseline item a feature delivers.
 * @param {{ sources?: Array<string> }} feature - the feature.
 * @param {{ byId: Map<string, { title: string, text: string, bar: string }> }|undefined} sources - the baseline for prompts.
 * @param {number} max - characters kept of each text.
 * @param {string} [indent] - line prefix.
 * @returns {Array<string>} prompt lines, none without a baseline or sources.
 */
export function sourceLines(feature, sources, max, indent = '    ') {
  if (sources === undefined || !Array.isArray(feature?.sources) || feature.sources.length === 0) return []
  return feature.sources.flatMap((id) => {
    const item = sources.byId.get(id)
    if (item === undefined) return [`${indent}source ${id}: (no longer in the baseline)`]
    const cut = [item.text, item.bar].some(text => clipFeatureText(text, max) !== clipFeatureText(text, Infinity))
    return [
      `${indent}source ${id}${item.title ? ` — ${clipFeatureText(item.title, 120)}` : ''}: ${clipFeatureText(item.text || '(no text beyond the title)', max)}`,
      ...(item.bar ? [`${indent}  pass bar: ${clipFeatureText(item.bar, max)}`] : []),
      ...(cut ? [`${indent}  (cut at ${max} characters: read all of item ${id} in ${sources.file ?? 'the source baseline'} before you build it)`] : []),
    ]
  })
}

/**
 * SB1: what the first session of a chain with a source baseline must do with it.
 * @param {{ file: string, set: string, count: number, origin?: { path: string }|null }|undefined} sources - the baseline.
 * @returns {Array<string>} prompt lines, none without a baseline.
 */
function sourcesStartLines(sources) {
  if (sources === undefined) return []
  return [
    `Source baseline: ${sources.file} (set ${sources.set}, ${sources.count} items) is the requirement as written, item by item, with each item's original text and pass bar. Read it whole before you write the list.`,
    '- Every feature lists in "sources" the baseline ids it delivers. Every id must be in some feature\'s "sources", or in',
    '  "excludedSources": [{"id":"...","reason":"...","kind":"deferred","ref":"..."}] at the root of features.json when this chain does not do it',
    '  (a human confirms that list): kind "deferred" is done somewhere else, and ref says where (a chain, an issue, a document);',
    '  kind "dropped" is not done by anyone (it leaves the set\'s remaining work only once a human confirms it).',
    '- Each acceptance item must demand at least what its source text and pass bar say, never a weaker paraphrase: the reviews judge against the source.',
    '- The baseline as it is now is confirmed when the chain starts; a later change to it, and the excludedSources list, wait for a human in the relay panel. The list is frozen only with every id mapped.',
    '- Then an independent reviewer checks every acceptance item against its source before the list is frozen (the mapping review).',
    '  Do not start building until <relay_mapping_review> says the list is frozen; if it names gaps, fix the acceptance items',
    '  (or add features / exclusions) in features.json and checkpoint again (relay_propose again in a cluster plan).',
    '  Later changes: addFeatures with "sources", excludeSources with a reason, or more ids in features[].sources (sources only grow).',
    '- Never write a source count yourself: relay_checkpoint and relay_status report it.',
    ...(sources.origin?.path ? [`- The baseline was generated from ${sources.origin.path}. If that document holds requirements the baseline left out, write them in decisions.md for a human; do not add them on your own.`] : []),
    '',
  ]
}

/**
 * Instruction for the session that starts a chain.
 * @param {{ truthDir: string, objective: string }} input - chain start input.
 * @returns {string} the initializer prompt.
 */
export function renderInitializerPrompt(input) {
  const paths = truthPaths({ truthDir: input.truthDir })
  return [
    '<relay_start>',
    'You are starting a long-running task that will span several sessions.',
    'The session that follows you will have no memory of this conversation, so everything that matters must live in the truth source below.',
    '',
    `Objective: ${JSON.stringify(input.objective)}`,
    `Truth directory: ${paths.truthDir}`,
    '',
    'Do these steps first, in order:',
    `1. Write ${paths.plan}: if this session has a plan that was approved through plan mode, write it there`,
    '   verbatim and derive features.json from it; otherwise write the plan you intend to follow in 40 lines or fewer.',
    ...CODE_GROUNDING_LINES.map(line => `   ${line}`),
    ...featuresSchemaLines(paths.features).map((line, index) => (index === 0 ? `2. ${line}` : `   ${line}`)),
    '   List every independently verifiable outcome needed to satisfy the objective, ordered by priority.',
    '   Be exhaustive: a later session must never need to invent a feature.',
    '   Coverage is how much a check proves: "full" (end to end), "partial" (only some branches,',
    '   platforms, viewports, or paths), or "smoke" (it answers at all). Be honest here — a feature that',
    '   can only be checked through its refusals is partial, not full.',
    '3. Fill the three project commands once, at the document root. They are whatever this project',
    '   already uses — any language, any runner, no shell assumed:',
    `   - "statusCheck": cross-checks the claims in the truth source against the workspace (route or`,
    '     handler list, test-case list, migration list, generated index — whatever can be parsed).',
    '     It is the anti-drift gate: hand-maintained counts always end up disagreeing with the artifacts.',
    '   - "verifyFast": the check a session can afford at every wrap-up (seconds, not minutes).',
    '   - "verifyFull": the whole suite, run before finishing.',
    '   Reference them from each feature\'s "verify" instead of retyping commands.',
    `4. Fill ${paths.progress} with real content under Done / In progress / Next / Errors / Notes.`,
    `5. Start ${paths.decisions} and ${paths.traps}: append-only ledgers. Decisions that change what is`,
    '   delivered (a skip, an accepted difference, a trade-off) go to decisions.md as',
    '   "what — why — what would make it wrong". Each trap that cost real time goes to traps.md with the',
    '   exact command or syntax that bit.',
    '   If the workspace already keeps its own plan or handoff (HANDOFF.md, docs/plan.md, TODO.md),',
    '   import what still holds into the truth source once, then keep the truth source authoritative —',
    '   two half-updated copies are worse than one.',
    `6. Write ${paths.handoff} for the next session inside a state block:`,
    '   <!-- relay:state -->',
    '   - environment: how to reach the machines, which credential variable holds the secret (name only, never the value)',
    '   - done / next action / verification commands / traps',
    '   <!-- /relay:state -->',
    '   Anything after the block is free-form detail the next session may skip.',
    `   Earlier briefs are kept automatically in ${paths.history}; later sessions search them with relay_recall.`,
    input.commitTruth === false
      ? '7. Do not commit; record the truth source\'s sha256 in PROGRESS.md.'
      : '7. Commit the truth source if the workspace is a git repository; otherwise record its sha256 in PROGRESS.md.',
    '',
    ...sourcesStartLines(input.sources),
    'Then begin feature 1 only. Rules for the rest of this session:',
    '- Work on one feature at a time; finish it before starting another.',
    '- Before you report a pass, run the feature\'s own verify and the tests of what you changed, not the full suite: that runs at the finish.',
    '- Give every feature a "verify" command that proves it: relay_checkpoint passes=true makes the plugin run',
    '  that command itself, and the feature only passes when it exits 0. A human approves each command in the',
    '  pane before its first run; until then keep working and retry later. A pass you write into the file is ignored.',
    ...verifyShellLines(input.verifyShell),
    '  It gets $RELAY_BASE, the commit the chain started from: compare against it, not origin/main or @{u},',
    '  which move when the branch is merged (origin/main..HEAD is empty after the merge).',
    '  It runs again after merges and at the finish, on other commits and checkouts: compare content through git (git hash-object),',
    '  not raw file bytes (line endings differ), and build what it needs rather than trusting an old build. When something it',
    '  needs is missing, let it print why and exit 75: the plugin asks for that condition and does not call the feature broken.',
    '  A recorded command that is wrong is not edited: send the new one in features[].verify (without passes);',
    '  it waits as a proposal for a human to approve in the pane, and you are told when they decide (one that keeps the old',
    '  command whole and only adds checks after it with && is approved at once).',
    PANEL_ACTION_RULE,
    `- ${GOAL_KEEP_RULE}`,
    '- Never write a count into the truth source by hand. Quote the command that produced it.',
    '- Until the list is frozen you write features.json directly: when a checkpoint refuses the list (a dependsOn cycle, a page no',
    '  journey walks, a feature too large), fix the features already written there (relay_checkpoint does not change their',
    '  dependsOn, noJourney, keepWhole or acceptance) and checkpoint again.',
    '- The first time relay_checkpoint accepts the list, features.json, PLAN.md, and SPEC.md are sealed. After',
    '  that, every change goes through relay_checkpoint (passes, notes, coverage, a missing verify, addFeatures',
    '  with a `reason`). A hand edit of a sealed file freezes the chain until a human restores or adopts it.',
    `- Update ${paths.progress} before you stop for any reason.`,
    '- When a blocker needs a human (credentials, machine access, a decision only the owner can make),',
    '  record it with relay_checkpoint `blocker` kind=external and say which action clears it. Do not keep',
    '  spending rounds on it.',
    `- ${HEAD_PROBLEMS_RULE}`,
    `- ${COVERAGE_ACCEPT_RULE}`,
    '- Call relay_finish only when every feature passes, your own work is committed (in a git repository; or say in',
    '  `uncommitted` why it stays uncommitted) and any partial coverage is accepted. Finishing has a',
    '  fresh read-only session review the delivery against SPEC.md and PLAN.md, then re-runs',
    '  every verify command, then a human confirms it; the chain is done only after that confirmation.',
    '- Before calling relay_finish, finish every chain delivery action that needs you (commits/pushes, issue updates, releasing a claim): after human confirmation the plugin stops the head\'s active turn, so do not leave chain-tail work for afterwards.',
    'The full rules for this workflow are in the `relay-chain` skill of the longtask-relay plugin; read it if anything above is unclear.',
    '</relay_start>',
  ].join('\n')
}

/**
 * Instruction injected when the session nears its context limit.
 * @param {{ truthDir: string, featuresTotal: number, featuresDone: number }} input - wrap-up input.
 * @returns {string} the wrap-up prompt.
 */
export function renderWrapupPrompt(input) {
  const paths = truthPaths({ truthDir: input.truthDir })
  return [
    '<relay_wrapup>',
    'Before ready=true, preserve changed corrections, decisions, risks and next steps in relay_checkpoint.continuity. Read relay_status with chainId and includeContext=true for its revision. Never record secrets or private transcripts.',
    'This session is nearing its context limit and will be handed off to a fresh session.',
    `Progress so far: ${input.featuresDone}/${input.featuresTotal} features passing.`,
    ...(typeof input.push === 'string' ? [`Git: ${input.push}. Say so in HANDOFF.md; pushing is the human's call unless the plan says otherwise.`] : []),
    '',
    'Before the handoff, do exactly this and do not start new work:',
    ...wrapupSteps(paths, { upkeep: input.upkeep ?? [], upkeepSelf: input.upkeepSelf, commitTruth: input.commitTruth }).map((step, index) => `${index + 1}. ${step}`),
    '</relay_wrapup>',
  ].join('\n')
}

/**
 * Extract the state block a handoff keeps at the top of HANDOFF.md.
 * The block is the contract; headings and prose around it are for humans and
 * are skipped, so a tidy-but-empty heading cannot become the "last note".
 * @param {string} handoff - HANDOFF.md contents.
 * @returns {Array<string>} up to three non-empty lines from the block.
 */
export function stateBlockLines(handoff) {
  const match = /<!--\s*relay:state\s*-->([\s\S]*?)<!--\s*\/relay:state\s*-->/.exec(handoff)
  const source = match === null ? handoff : match[1]
  return source
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.startsWith('#'))
    .filter(line => !line.startsWith('<!--'))
    .slice(0, 3)
}

/**
 * OPT24: the whole relay:state block of a handoff brief, to hand the next session instead of a pointer to the file.
 * @param {string} handoff - HANDOFF.md contents.
 * @returns {Array<string>} the block's non-empty lines (at most 60, 4000 characters), none when there is no block.
 */
export function stateBlockText(handoff) {
  const match = /<!--\s*relay:state\s*-->([\s\S]*?)(?:<!--\s*\/relay:state\s*-->|$)/.exec(String(handoff ?? ''))
  if (match === null) return []
  const all = match[1].split(/\r?\n/).map(line => line.trimEnd()).filter(line => line.trim().length > 0)
  const lines = all.slice(0, 60)
  const kept = []
  let size = 0
  for (const line of lines) {
    size += line.length + 1
    if (size > 4000) break
    kept.push(line)
  }
  if (kept.length > 0 && kept.length < all.length) kept.push(`… (${all.length - kept.length} more lines not shown: read the rest of the block in the file)`)
  return kept
}

/**
 * OPT24: the end of PROGRESS.md, to hand the next session instead of a pointer to the file.
 * @param {string} progress - PROGRESS.md contents.
 * @returns {Array<string>} its last lines (at most 40, 3000 characters).
 */
export function progressTail(progress) {
  const lines = String(progress ?? '').split(/\r?\n/).map(line => line.trimEnd())
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const kept = []
  let size = 0
  for (const line of lines.slice(-40).reverse()) {
    size += line.length + 1
    if (size > 3000) break
    kept.unshift(line)
  }
  if (kept.length > 0 && kept.length < lines.length) kept.unshift(`… (${lines.length - kept.length} earlier lines not shown: search them with relay_recall)`)
  return kept
}

/**
 * The newest entries of traps.md, handed to a session instead of a pointer it rarely followed (a real chain read the
 * file once in 46 sessions). An entry is a `- ` or `* ` line; the heading and the skeleton's description are not.
 * @param {string} traps - traps.md contents.
 * @returns {Array<string>} its last entries (at most 15, 2500 characters), a count of the older ones first.
 */
export function trapsTail(traps) {
  const entries = String(traps ?? '').split(/\r?\n/).map(line => line.trimEnd()).filter(line => /^\s*[-*] \S/.test(line))
  const kept = []
  let size = 0
  for (const line of entries.slice(-15).reverse()) {
    size += line.length + 1
    if (size > 2500) break
    kept.unshift(line)
  }
  if (kept.length > 0 && kept.length < entries.length) kept.unshift(`… (${entries.length - kept.length} older traps not shown: search them with relay_recall)`)
  return kept
}

/** The traps section of a session's first message, or nothing when none is recorded. */
function trapsLines(paths, traps) {
  const tail = trapsTail(traps)
  return tail.length === 0 ? [] : ['', `Traps recorded in ${paths.traps} (newest last):`, ...tail.map(line => `  ${line}`)]
}

/**
 * First message a new session receives.
 * @param {{
 *   chain: object,
 *   features: { features: Array<object>, statusCheck?: string, verifyFast?: string } | undefined,
 *   handoff: string,
 *   traps?: string,
 *   historyEntries?: number,
 *   handoffNo: number,
 *   previousSessionId: string | null,
 *   truthDir: string,
 * }} input - handoff input.
 * @returns {string} the handoff prompt.
 */
export function renderHandoffPrompt(input) {
  const paths = truthPaths({ truthDir: input.truthDir })
  const features = input.features?.features ?? []
  // GitHub #82 C9: a waiting group's features open with their group once its dependencies pass; they are nobody's next.
  const waitingGroups = new Set((input.chain.launchPlan?.results ?? []).filter(result => result?.waiting === true).map(result => result.id))
  const waitingIds = new Set((input.chain.launchPlan?.groups ?? []).filter(group => waitingGroups.has(group.id)).flatMap(group => group.features ?? []))
  // GitHub #100: features reserved for a queued delegation (#95), and passes held on other sessions' work (#96), are
  // nobody's next either: said apart, so the session does not take them up from features.json.
  const queuedIds = new Set((input.chain.delegationQueue ?? []).flatMap(entry => entry.features ?? []))
  const heldIds = new Set(Object.keys(input.chain.heldPasses ?? {}))
  // GitHub #127 8: what the head before put off, and for what.
  const putOff = Object.entries(input.chain.holds ?? {})
  const pending = features.filter(feature => !feature.passes && (feature.assignedSessionId === null || feature.assignedSessionId === undefined) && !waitingIds.has(feature.id) && !queuedIds.has(feature.id) && input.chain.holds?.[feature.id] === undefined && !heldIds.has(feature.id))
  const done = features.filter(feature => feature.passes).length
  const orderedPending = pending
    .slice()
    .sort((a, b) => Number(a.priority ?? 0) - Number(b.priority ?? 0))
  const next = orderedPending[0]
  // Unfinished work a spawned child owns still matters to the new head: it has to
  // verify those reports and must not duplicate the work. The id and owner are
  // enough; the child runs its own verify command.
  const delegatedOpen = features.filter(feature => !feature.passes
    && typeof feature.assignedSessionId === 'string' && feature.assignedSessionId.length > 0)
  const delegatedLine = delegatedOpen.length === 0
    ? null
    : `Delegated unfinished: ${delegatedOpen.slice(0, 12).map(feature => `${feature.id} (${feature.assignedSessionId})`).join(', ')}${delegatedOpen.length > 12 ? `; ${delegatedOpen.length - 12} more` : ''}`
  // A compact list of what is left: the successor can start from it instead of
  // reading a features.json that grows with every evidence block.
  const pendingLines = orderedPending.slice(0, 12).map((feature) => {
    const parts = [`- ${feature.id} — ${clipFeatureText(feature.title, 80)}`]
    if (typeof feature.verify === 'string' && feature.verify.trim().length > 0) {
      // The feature this session starts with keeps its command whole; the rest
      // are clipped, and features.json remains the full record.
      parts.push(`verify: ${clipFeatureText(feature.verify, feature === next ? 400 : 160)}`)
    }
    if (Array.isArray(feature.files) && feature.files.length > 0) {
      parts.push(`files: ${feature.files.slice(0, 2).map(file => clipFeatureText(file, 80)).join(', ')}`)
    }
    if (Array.isArray(feature.dependsOn) && feature.dependsOn.length > 0) {
      parts.push(`deps: ${feature.dependsOn.join(', ')}`)
    }
    // OPT7: the feature this session starts with carries its acceptance whole.
    if (Array.isArray(feature.acceptance) && feature.acceptance.length > 0) {
      parts.push(`acceptance: ${feature.acceptance.map(item => clipFeatureText(item, feature === next ? 400 : 120)).join(' | ')}`)
    }
    return parts.join(' · ')
  })
  // SB6: the feature this session starts with carries the requirement it answers to, word for word.
  if (next !== undefined && pendingLines.length > 0) pendingLines.splice(1, 0, ...sourceLines(next, input.sources, 800, '  '))
  if (orderedPending.length > 12) {
    pendingLines.push(`- ... ${orderedPending.length - 12} more; see ${paths.features}.`)
  }
  const verify = next?.verify?.trim() || features[0]?.verify?.trim() || '(run the project test command)'
  const statusCheck = input.features?.statusCheck?.trim() || ''
  const verifyFast = input.features?.verifyFast?.trim() || ''
  const summary = stateBlockLines(input.handoff)
  // OPT24: the brief and the end of the progress note go in the prompt itself, so the session does not spend its first
  // turns reading them; a stale brief is not handed on as the contract.
  const block = input.stale === true ? [] : stateBlockText(input.handoff)
  const tail = progressTail(input.progress)
  // OPT19: what the plugin itself ran at the last wrap-up.
  const upkeepStatus = input.upkeep?.results?.find(result => result.name === 'statusCheck')
  const upkeepFast = input.upkeep?.results?.find(result => result.name === 'verifyFast')
  const upkeepFailed = (input.upkeep?.results ?? []).filter(result => result.exitCode !== 0)
  const blocker = input.chain.blocker
  const openProblems = Object.entries(input.chain.problems ?? {}).filter(([, problem]) => problem?.status === 'open').map(([id, problem]) => ({ id, ...problem }))
  const cluster = input.chain.mode === 'cluster'
  const workers = cluster
    ? (input.chain.sessions ?? []).filter(session => typeof session.parentSessionId === 'string'
      && session.sessionId !== input.previousSessionId)
    : []
  // GitHub #82 C13: at most 8, the ones still working first; the rest are counted.
  const workerLines = [...workers.filter(worker => worker.retiredAt == null), ...workers.filter(worker => worker.retiredAt != null)].slice(0, 8).map((worker) => {
    const mine = features.filter(feature => feature.assignedSessionId === worker.sessionId)
    const open = mine.filter(feature => !feature.passes)
    const passed = mine.length - open.length
    return `- ${worker.sessionId}: ${passed}/${mine.length} passed${open.length === 0 ? '' : `; unfinished: ${open.map(feature => feature.id).join(', ')}`}`
  })
  if (workers.length > 8) workerLines.push(`- ... and ${workers.length - 8} more worker sessions; see relay_status or the relay panel.`)

  const steps = [
    `Confirm the working directory is ${input.chain.cwd}.`,
    `${block.length > 0 && tail.length > 0
      ? `The relay:state block of ${paths.handoff} (the contract) and the end of ${paths.progress} are below: start from them instead of reading those files again.`
      : block.length > 0
        ? `The relay:state block of ${paths.handoff} (the contract) is below; then read the last ~80 lines of ${paths.progress}.`
        : tail.length > 0
          ? `Read ${paths.handoff}'s relay:state block (the contract); the end of ${paths.progress} is below.`
          : `Read ${paths.handoff}'s relay:state block (the contract), then the last ~80 lines of ${paths.progress}.`} Use relay_recall for ${paths.decisions}/${paths.traps}/${paths.history}; do not read them in full. Read ${paths.plan} or ${paths.features} only if needed.`,
    ...(statusCheck === '' || upkeepStatus !== undefined
      ? []
      : [
        `Run the project's statusCheck (${statusCheck}) and compare it with PROGRESS.md: the previous\n`
        + '   session wrote those numbers as claims, so where they disagree the command is right and the prose\n'
        + '   is stale. Correct PROGRESS.md and never hand-edit features.json, PLAN.md or SPEC.md (they are sealed).',
      ]),
    // Review of #99: the plugin ran verifyFast at the wrap-up on this code: passed, it is not run again; failed, fixed first.
    ...(upkeepFast !== undefined && upkeepFast.exitCode === 0
      ? []
      : upkeepFast !== undefined
        ? [`Fix the verifyFast failure the plugin found at the wrap-up (below) first, then run it once (${verifyFast}) and record why in PROGRESS.md.`]
        : [`Run the verification command once (${verifyFast || verify || 'as recorded in features.json'}).\n`
          + '   If it fails, fix that first and record why in PROGRESS.md.']),
    cluster
      ? 'Work on the single highest-priority feature whose "passes" is false and that has no assignedSessionId; the workers own theirs.'
      : 'Work on the single highest-priority feature whose "passes" is false.',
  ]

  return [
    '<relay_handoff>',
    'You are taking over a long-running task from a previous session.',
    "That session's conversation is NOT yours. Rebuild context from the files below instead of guessing.",
    ...(input.stale === true
      ? ['WARNING: the previous HANDOFF.md is stale or missing; treat PROGRESS.md, features.json, and git state as authoritative.']
      : []),
    ...(upkeepFailed.length > 0
      ? [`WARNING: at the last wrap-up the plugin ran ${upkeepFailed.map(result => result.name).join(' and ')} and it failed; see below and fix that first.`]
      : []),
    ...(input.upkeep?.results?.length > 0
      ? ['', `The plugin ran these at the last wrap-up (${input.upkeep.at}); the previous session's numbers in PROGRESS.md are claims, these are not:`,
        ...input.upkeep.results.flatMap(result => [`- ${result.name} (${result.command}): ${upkeepExit(result)}`, ...result.tail.split('\n').slice(-8).map(line => `    ${line}`)]),
        'Where PROGRESS.md disagrees, the command is right: correct PROGRESS.md.']
      : []),
    '',
    `Objective: ${JSON.stringify(input.chain.objective)}`,
    `Chain: ${input.chain.chainId}   Handoff: #${input.handoffNo}   Previous session: ${input.previousSessionId ?? '(none)'}`,
    `Truth directory: ${paths.truthDir}`,
    `Progress: ${done}/${features.length} features passing.`,
    ...continuityLines(input.chain,true),
    ...(done ? verificationGapLines(features) : []),
    ...(block.length > 0 || summary.length === 0 ? [] : [`Last handoff state: ${summary.join(' | ')}`]),
    ...(typeof input.historyEntries === 'number' && input.historyEntries > 0
      ? [`Earlier handoffs: ${input.historyEntries} record(s) in ${paths.history}; search it with relay_recall before reading it in full.`]
      : []),
    ...(next === undefined ? [] : [`Next feature: ${next.id} — ${next.title}`]),
    ...(cluster && next === undefined
      ? ['No unassigned feature is left: the remaining work belongs to the workers. Verify their reports and finish when they are done.']
      : []),
    ...(pendingLines.length === 0
      ? []
      : [
        '',
        `Pending features (${orderedPending.length}; ${paths.features} is the full record):`,
        ...pendingLines,
      ]),
    ...(cluster || delegatedLine === null ? [] : ['', delegatedLine]),
    ...(queuedIds.size === 0 ? [] : ['', `In the delegation line (each opens by itself once what it waits for is there: a session place, a dependency, its group's worker, or a feature of its group that is back with you, which you do first; relay_status delegationQueue says which; do not work on these or delegate them again): ${[...queuedIds].join(', ')}`]),
    ...(heldIds.size === 0 ? [] : ['', `Passes held until other sessions commit the files in their way (the plugin runs their verify again by itself; do not redo them): ${[...heldIds].join(', ')}`]),
    ...(putOff.length === 0 ? [] : ['', 'Put off by the head before you; the plugin says when each can go on (relay_checkpoint hold with until: null takes one back):', ...putOff.map(([id, entry]) => `- ${id}: until ${holdUntilText(entry.until)} (${entry.why})`)]),
    ...(blocker === undefined || blocker === null
      ? []
      : [`Known blocker (${blocker.kind}, waits on ${blocker.who}): ${blocker.action || '(no action recorded)'}`]),
    ...rulingLines(input.chain.standingRulings?.text),
    // #120 1.3: what was reported and not verified yet is the new head's before its next feature.
    ...(openProblems.length === 0 ? [] : [
      '',
      `Problems reported on this chain, not verified yet (${openProblems.length}): verify each before you start the next feature:`,
      ...openProblems.slice(0, 20).map(problem => `- ${problem.id}: ${clipFeatureText(problem.what, 200)}${problem.where ? ` (where: ${clipFeatureText(problem.where, 120)})` : ' (reported by a human)'}`),
      ...(openProblems.length > 20 ? [`- ... ${openProblems.length - 20} more: the openProblems list of your first relay_checkpoint has them all.`] : []),
      HEAD_PROBLEMS_RULE,
    ]),
    ...(cluster
      ? [
        '',
        'Cluster chain: this head planned a parallel launch; the workers below keep running on their own.',
        ...(workerLines.length === 0
          ? ['No worker session is recorded yet; check the relay panel before delegating again.']
          : ['Worker sessions:', ...workerLines]),
        '',
        'Cluster rules:',
        '- Your own work is the features with no assignedSessionId; never duplicate a feature a worker owns.',
        '- A worker\'s pass was verified by the plugin running its verify command; you still own whether the change',
        '  fits the plan. A passing report wakes you, a progress-only checkpoint does not; check relay_status,',
        '  features.json, or the overview page of the relay panel before stopping.',
        '- A stuck worker can be reclaimed with relay_control (reclaim); its unfinished features come back to you.',
      ]
      : []),
    ...(block.length > 0 ? ['', `The relay:state block of ${paths.handoff}:`, ...block.map(line => `  ${line}`)] : []),
    ...(tail.length > 0 ? ['', `The end of ${paths.progress}:`, ...tail.map(line => `  ${line}`)] : []),
    ...trapsLines(paths, input.traps),
    '',
    'Do this first, in order, before any other work:',
    ...steps.map((step, index) => `${index + 1}. ${step}`),
    '',
    'Rules for this session:',
    '- One feature at a time. passes=true makes the plugin run its verify command; exit 0 passes.',
    verifyShellShort(input.chain?.verifyShell),
    '- features.json, PLAN.md, SPEC.md are sealed; never hand-edit them.',
    `- Set \`coverage\` honestly (full / partial / smoke). ${COVERAGE_ACCEPT_RULE}`,
    '- Append discovered work with relay_checkpoint `addFeatures` plus a `reason`; never rewrite the list.',
    PANEL_ACTION_RULE,
    '- Never mark this session\'s goal complete yourself (update_goal action=complete): the plugin ends it when the chain is done.',
    `- Update ${paths.progress} before you stop.`,
    '- relay_finish once all pass (re-verify, review, human sign-off follow); finish delivery work first; on a blocker pass blocker={kind:external|code|decision, who, action}',
    '  (kind=external pauses the chain until a human unblocks it; a worker\'s pauses only that worker).',
    'Details of these rules: the `relay-chain` skill.',
    '</relay_handoff>',
  ].join('\n')
}

/** #120 2.2: the lines a replanned feature brings to its next worker. */
function replanLines(counts) {
  if (!(counts?.replans > 0)) return []
  return [
    `    replanned (${counts.replans}): it failed before because ${String(counts.cause ?? '').slice(0, 600)}`,
    `    what is different now: ${String(counts.change ?? '').slice(0, 600)}`,
    ...(typeof counts.lastReview === 'string' ? [`    the last review said: ${counts.lastReview.slice(0, 800)}`] : []),
  ]
}

/**
 * The features a worker is handed: what done means for each, and the requirement it answers to.
 * @param {{ features: Array<object>, sources?: object, attempts?: object }} input - the features, the baseline, the counts.
 * @returns {Array<string>} prompt lines.
 */
/**
 * GitHub #127 12: the reported problems the head gave a feature to fix with it. They stood in the feature's notes, where a
 * worker's own note took them away, and the feature passed without them.
 * @param {object|undefined} problems - the chain's problems, by id.
 * @param {string} featureId - the feature.
 * @param {string} [indent]
 * @returns {Array<string>} one line each.
 */
export function problemLines(problems, featureId, indent = '    ') {
  return Object.entries(problems ?? {}).filter(([, problem]) => problem.verdict === 'feature' && problem.feature === featureId)
    .map(([id, problem]) => `${indent}problem ${id} to fix with it: ${clipFeatureText(problem.what, 600)}${problem.where ? ` (where: ${clipFeatureText(problem.where, 200)})` : ''}${problem.evidence ? ` (seen: ${clipFeatureText(problem.evidence, 400)})` : ''}`)
}

function ownedFeatureLines(input) {
  return [
    ...input.features.flatMap(feature => [
      `- ${feature.id} — ${feature.title}${feature.verify ? `  (verify: ${feature.verify})` : ''}`,
      // OPT7: what done means for it, word for word.
      ...(feature.acceptance ?? []).map(item => `    acceptance: ${item}`),
      // SB6: and the requirement it answers to.
      ...sourceLines(feature, input.sources, 800),
      // #120 2.2: a replanned feature carries why it failed, what changed, and what the reviews said last.
      ...replanLines(input.attempts?.[feature.id]),
      ...problemLines(input.problems ?? input.chain?.problems, feature.id),
    ]),
    ...(input.sources !== undefined && input.features.some(feature => (feature.sources ?? []).length > 0) ? ['Build to the source text and pass bar, not only to the acceptance items: the reviews judge against the source.'] : []),
  ]
}

/**
 * GitHub #126: what a worker of a group is told of the batches before and after its own.
 * @param {{ group?: string, later?: Array<Array<string>>, conventions?: string }} input - its group, the feature ids of
 *   each batch that still waits, and what the earlier batches left for the later ones.
 * @param {object} paths - the truth source paths.
 * @returns {Array<string>} prompt lines, none for a delegation of no group.
 */
function batchLines(input, paths) {
  if (input.group === undefined) return []
  const later = input.later ?? []
  return [
    ...(input.conventions ? ['', `Conventions the earlier batches of group ${input.group} left for you (from ${paths.decisions}); keep to them:`, ...input.conventions.split('\n').map(line => `  ${line}`)] : []),
    ...(later.length === 0 ? [] : [
      '',
      `Group ${input.group} has ${later.length} more batch${later.length === 1 ? '' : 'es'} after this one (${later.map(ids => ids.join(', ')).join(' | ')}), each opened by the plugin once this one is done. Do not read code for them.`,
      `Before your last feature passes, write what they must keep to (interfaces, names, trade-offs) with relay_checkpoint decisions, in one entry of a few lines that starts with the line "## Conventions of group ${input.group}": the plugin puts it in their prompt.`,
    ]),
  ]
}

/** GitHub #127 8: what a feature the head put off waits for, in words. */
export const holdUntilText = until => (until.feature !== undefined ? `${until.feature} passes` : `group ${until.group} is merged into the workspace`)

/** GitHub #126: a worker that read a whole group's code, or ran the whole suite for each batch, ran out before its first pass. */
const WORKER_READING_RULES = [
  '- Read only the code your own features need (features that share code: read it once, together). Do not survey the project first.',
  '- Before you report a pass, run the feature\'s own verify and the tests of what you changed, not the full suite: that runs at the finish.',
]

/**
 * GitHub #126: a worker that finished its batch with room left is handed the next one.
 * @param {{ truthDir: string, features: Array<object>, sources?: object, attempts?: object, note?: string, group: string, later: Array<Array<string>>, conventions: string, rulings?: string }} input - the batch.
 * @returns {string} the prompt.
 */
export function renderNextBatchPrompt(input) {
  const paths = truthPaths({ truthDir: input.truthDir })
  return [
    '<relay_next_batch>',
    `Your features pass and you have room left: the next batch of group ${input.group} is yours too, in this same directory. You now own:`,
    ...ownedFeatureLines(input),
    ...(String(input.note ?? '').trim().length === 0 ? [] : ['', `Parent note: ${String(input.note).trim()}`]),
    // Its own conventions are in its context already; what it wrote itself is not told back.
    ...batchLines({ group: input.group, later: input.later }, paths),
    ...rulingLines(input.rulings),
    '',
    'The rules of your delegation hold on: one feature at a time, relay_checkpoint passes=true for each (in a worktree group the host commits what passed; elsewhere commit first).',
    ...WORKER_READING_RULES,
    '</relay_next_batch>',
  ].join('\n')
}

/**
 * GitHub #126: what a delegation in line waits for, in words.
 * @param {{ kind: string, ids?: Array<string>, group?: string, sessionId?: string }} wait - from `delegationWait`.
 * @returns {string} a clause.
 */
export function delegationWaitText(wait) {
  const ids = (wait.ids ?? []).join(', ')
  return {
    dependencies: `it depends on ${ids}, not passing yet`,
    merge: `what it depends on is on the branch of group ${ids}, which is not merged into the workspace yet`,
    worker: `group ${wait.group} is worked by one session at a time, and worker ${wait.sessionId} is still at work in it`,
    rework: `${ids} of its group came back to the head and go first: delegate or finish them`,
    earlier: `${ids} ${wait.group === undefined ? 'work in the same files and go' : 'of the same group are'} before it`,
  }[wait.kind] ?? wait.kind
}

/**
 * GitHub #126: a human took a delegation out of the line in the panel.
 * @param {{ chainId: string, features: Array<string> }} input - its features.
 * @returns {string} the notice.
 */
export function renderQueueWithdrawnNotice(input) {
  return [
    '<relay_delegation_withdrawn>',
    `Chain ${input.chainId}: a human took the waiting delegation of ${input.features.join(', ')} out of the line. Its features are yours again: split them or delegate them another way (relay_spawn).`,
    '</relay_delegation_withdrawn>',
  ].join('\n')
}

/**
 * First message a delegated child session receives.
 * @param {{
 *   chain: object,
 *   truthDir: string,
 *   parentSessionId: string,
 *   features: Array<object>,
 *   note: string,
 *   traps?: string,
 *   cluster?: boolean,
 *   worktree?: { path: string, branch: string, sessionCwd?: string },
 * }} input - delegation input; `cluster` lets the worker use DSH subagent tools; `worktree` tells a worker where its branch lives.
 * @returns {string} the delegation prompt.
 */
export function renderDelegationPrompt(input) {
  const paths = truthPaths({ truthDir: input.truthDir })
  return [
    '<relay_delegation>',
    'You are a delegated worker in a long-running relay chain. A parent session handed you part of the work.',
    '',
    `Objective: ${JSON.stringify(input.chain.objective)}`,
    ...continuityLines(input.chain),
    `Chain: ${input.chain.chainId}   Parent session: ${input.parentSessionId}`,
    `Truth directory: ${paths.truthDir}`,
    '',
    'You own these features:',
    ...ownedFeatureLines(input),
    ...(input.note.trim().length === 0 ? [] : ['', `Parent note: ${input.note.trim()}`]),
    ...batchLines(input, paths),
    ...rulingLines(input.chain.standingRulings?.text),
    // codex-relay: a worktree group works on its own branch and the host merges it.
    ...(input.worktree === undefined ? [] : [
      '',
      `Your files live in the git worktree ${input.worktree.sessionCwd ?? input.worktree.path} on branch ${input.worktree.branch}, which is your working directory.`,
      'Check the branch and git rev-parse --git-dir --git-common-dir first. Work within your assigned files and run the relevant checks before staging. Do not switch branches, merge, or touch the main workspace yourself.',
      ...mergedNeedLines(input),
      'When a feature passes through relay_checkpoint, the host commits your worktree\'s changes to the group branch (the result lists them under groupCommits): the host\'s sandbox usually keeps you from writing the repository\'s git index yourself, so you need not commit. Never remove a lock, widen permissions, or retry a denied write.',
      // #116 9.1 (GitHub #117): a link a session makes is one the cleanup has to find before git deletes through it.
      'If an ignored directory you need is missing here (a tool, a cache), do not link it in from the main workspace yourself: install or build it in this worktree, and say in your report that the project should list it under worktreeSymlinkDirectories in the DSH plugin settings or in .worktreeinclude.',
      // UI16: a fresh worktree has the tracked files only.
      ...(input.setup?.install || input.setup?.hooks ? [
        'This worktree holds tracked files only. Check which dependencies the assigned tasks actually need. On ENOSPC stop installation, preserve all edits and caches and report an external blocker with the affected volume. Do not retry until space is available.',
        ...(input.setup.install ? [`- Skip Node installation for unrelated work. Only if the task or its verification needs Node dependencies, run \`${input.setup.install}\` in ${input.worktree.path} (follow the project's own install notes if it has them, and leave the lockfile unchanged).`] : []),
        ...(input.setup.hooks ? [`- Git hooks are missing: core.hooksPath is ${input.setup.hooks}, which does not exist here, so git runs no hooks and a push silently skips the pre-push checks. Create it the project's way (the install usually does) and check it exists before any push.`] : []),
      ] : []),
    ]),
    ...trapsLines(paths, input.traps),
    '',
    'Do this first, in order:',
    // OPT4: the ledger grows across the chain; read its end and search the rest, as a handoff does.
    `1. Read ${paths.handoff}, the last ~80 lines of ${paths.progress}, and ${paths.features}. Use relay_recall for older progress, ${paths.decisions}, and ${paths.traps}; do not read them in full.`,
    '2. Run the project verification command once so you start from a known state.',
    '3. Work on one of YOUR features at a time.',
    '',
    'Rules for this session:',
    ...WORKER_READING_RULES,
    '- Only work on the features listed above. Never take another session\'s feature.',
    '- Never add, remove, rename, or reassign features; that belongs to the parent.',
    '- relay_checkpoint passes=true makes the plugin run the feature\'s verify command; it passes only on exit 0.',
    ...verifyShellLines(input.chain?.verifyShell),
    '  Never edit features.json, PLAN.md, or SPEC.md by hand: they are sealed.',
    PANEL_ACTION_RULE,
    `- ${GOAL_KEEP_RULE}`,
    '- Do not write the truth directory\'s files yourself (your sandbox may not reach them): relay_checkpoint carries what goes there.',
    `- Before you stop for any reason, report your progress with relay_checkpoint note (appended to ${paths.progress}).`,
    '- When all your features pass, call relay_checkpoint with a one-line note saying so.',
    `- Hand in every trap that cost you real time with relay_checkpoint traps, and any judgement the whole chain must keep with relay_checkpoint decisions; the plugin appends them to ${paths.traps} and ${paths.decisions}, which is all the parent and the next session see.`,
    '- If you are blocked, call relay_checkpoint with blocked=true and a concrete blocker.',
    `- ${WORKER_PROBLEMS_RULE}`,
    input.cluster === true
      ? '- Do not start a chain, call relay_spawn, or hand off. You MAY split your own features across the DSH subagent / subagent_fork tools; you stay responsible for verifying and reporting their results.'
      : '- Do not start a chain, spawn sessions, or hand off; the parent owns that.',
    '</relay_delegation>',
  ].join('\n')
}

/**
 * First message of a cluster chain: plan with the human, then propose a parallel launch.
 * @param {{ truthDir: string, objective: string, maxSessions: number }} input - planning input.
 * @returns {string} the planning prompt.
 */
export function renderClusterPlanningPrompt(input) {
  const paths = truthPaths({ truthDir: input.truthDir })
  return [
    '<relay_cluster_planning>',
    'Plan the cluster now. Parallel work starts after launch.',
    `Objective: ${JSON.stringify(input.objective)}`,
    `Truth directory: ${paths.truthDir}`,
    '',
    'In order:',
    '1. Talk the requirements through with the human first. Do not edit project code in this phase.',
    ...CODE_GROUNDING_LINES.map(line => `   ${line}`),
    '2. When the plan is ready, call exit_plan_mode with the plan so DSH can show its plan review; if plan mode is not active, ask the user to confirm the plan. In a read-only planning turn return the plan as your final answer. Wait for approval before implementation.',
    `3. After approval write ${paths.spec} (requirements and acceptance criteria), ${paths.plan} (the approved plan verbatim, then its Code map) and features.json.`,
    ...featuresSchemaLines(paths.features).map(line => `   ${line}`),
    '   Per feature "files" (path prefixes, from the code map), "dependsOn": [ids].',
    `   "verify"${verifyShellShort(input.verifyShell).slice(1).replace(' Runs', ' runs').replace(/\.$/, '')}: try it there.`,
    '   Until the launch the list is not frozen: when relay_propose refuses it (a dependsOn cycle, a page no journey walks), fix features.json directly and propose again; relay_checkpoint does not change the dependsOn, noJourney or keepWhole of a written feature.',
    ...sourcesStartLines(input.sources).filter(line => line.length > 0).map(line => `   ${line}`),
    `4. Fill ${paths.progress} (Done / Next) and the state block of ${paths.handoff} with one line each.`,
    `5. Call relay_propose with at most ${input.maxSessions} groups, each {title, features, isolation, reason}:`,
    '   Prefer shared for independent files, tests and outputs. Use worktree for conflicts, uncertain scope or incompatible environments.',
    ...clusterGroupRules().map(rule => `   - ${rule.replace(/\n {2}/g, '\n     ')}`),
    '   Pass workerMcp: "relay" unless a feature needs user MCP servers, then "all".',
    '6. Wait for automatic launch or human confirmation in Relay. Do not call relay_spawn or hold an ask_user_question popup for a panel click: the panel wakes you.',
    '</relay_cluster_planning>',
  ].join('\n')
}

/**
 * GitHub #108: the wrap-up of a cluster's planning session near its context limit: there are no features to finish and
 * no project commands to run yet, only the plan so far to hand on.
 * @param {{ truthDir: string }} input - wrap-up input.
 * @returns {string} the prompt.
 */
export function renderPlanningWrapupPrompt(input) {
  const paths = truthPaths({ truthDir: input.truthDir })
  return [
    '<relay_wrapup>',
    'This planning session is nearing its context limit and will be handed off to a fresh planning session.',
    'Before the handoff, do exactly this and do not start new work:',
    `1. Write down what the plan has so far: what the human agreed and what is still open, in ${paths.decisions}, and whatever of ${paths.spec}, ${paths.plan} and features.json you have; say there which parts are drafts.`,
    `2. Rewrite ${paths.handoff} (60 lines or fewer) inside a \`<!-- relay:state -->\` block: whether the plan was approved`,
    '   (in the DSH timeline or the local Relay panel), what is written and what is not, the open questions for the human, the code you read and',
    '   what it showed, and the exact next action (the next question to ask, the file to write, or relay_propose).',
    `3. Rewrite ${paths.progress}: Done / Next.`,
    '4. Then call relay_checkpoint with ready=true and a one-paragraph summary. The conversation with the human is not carried over: put in the files what the next session must know.',
    '</relay_wrapup>',
  ].join('\n')
}

/**
 * GitHub #108: the first message of a planning session that takes over from one that ran out of context before the
 * launch: what was settled is in the files, then the planning steps as the first session had them.
 * @param {{ chain: object, truthDir: string, handoff: string, handoffNo: number, previousSessionId: string|null,
 *   maxSessions: number, sources?: object, proposed?: boolean }} input - handoff input.
 * @returns {string} the prompt.
 */
export function renderPlanningHandoffPrompt(input) {
  const paths = truthPaths({ truthDir: input.truthDir })
  const state = stateBlockLines(input.handoff)
  return [
    '<relay_planning_handoff>',
    `You take over the planning of cluster chain ${input.chain.chainId} (handoff ${input.handoffNo}${input.previousSessionId ? `, from session ${input.previousSessionId}` : ''}): the previous planning session ran out of context before the launch.`,
    `Do not start over. Read ${paths.handoff} first, then ${paths.progress}, ${paths.decisions}, and what is written of ${paths.spec}, ${paths.plan} and features.json.`,
    'The conversation with the human did not carry over: what the files do not settle, ask them again instead of guessing.',
    ...(state.length > 0 ? ['The previous session\'s last word:', ...state.map(line => `  ${line}`)] : []),
    ...(input.proposed === true ? ['A launch plan is already proposed (relay_propose): wait for the launch; call relay_propose again only to change it.'] : []),
    '',
    ...continuityLines(input.chain,true),
    ...rulingLines(input.chain.standingRulings?.text),
    'The planning steps, as the first session had them (skip what the files show done):',
    renderClusterPlanningPrompt({ truthDir: input.truthDir, objective: input.chain.objective, maxSessions: input.maxSessions, sources: input.sources }),
    '</relay_planning_handoff>',
  ].join('\n')
}

/**
 * Supervision notice for the planning session once a human launched the cluster.
 * @param {{
 *   chainId: string,
 *   truthDir: string,
 *   groups: Array<{ id: string, launched: boolean, sessionId?: string, features: Array<string> }>,
 *   kept: Array<{ id: string, why: string }>,
 * }} input - launch result.
 * @returns {string} the notice text.
 */
export function renderClusterLaunchedNotice(input) {
  const paths = truthPaths({ truthDir: input.truthDir })
  const launched = input.groups.filter(group => group.launched)
  const waiting = input.groups.filter(group => group.waiting === true)
  return [
    '<relay_cluster_launched>',
    `A human confirmed the launch of chain ${input.chainId}. Truth directory: ${paths.truthDir}`,
    launched.length === 0 ? 'No worker session was launched.' : 'Launched worker sessions:',
    ...launched.map(group => `- ${group.sessionId} (group ${group.id}): ${group.features.join(', ')}${group.batches > 1 ? ` — in ${group.batches} batches: this session has the first, the plugin opens the others one after the other` : ''}`),
    ...(waiting.length === 0
      ? []
      : [
        'Groups not opened yet:',
        ...waiting.map(group => group.waitsForSpace
          ? `- group ${group.id}: ${group.reason}. The scheduler retries automatically. Do not take its features.`
          : group.waitsForSlot === true
          ? `- group ${group.id} (${group.features.join(', ')}) waits for a free background session place (maxConcurrentSessions); it is opened automatically once one frees. Do not take its features.`
          : group.duringVerify === true
            ? `- group ${group.id} (${group.features.join(', ')}) waits for a verify run of the plugin to finish (it changed ${(group.files ?? []).slice(0, 10).join(', ')} for a while); it is opened automatically after. Do not take its features.`
          : group.waitsForClean === true
            ? `- group ${group.id} (${group.features.join(', ')}) waits for the workspace's uncommitted changes (${(group.files ?? []).slice(0, 10).join(', ')}) to be committed or stashed; its worktree starts from HEAD. It is opened automatically once the workspace is clean. Do not take its features.`
            : `- group ${group.id} (${group.features.join(', ')}) waits for ${group.waitsFor.join(', ')}; it is opened automatically once they pass, so do those features first.`),
      ]),
    input.kept.length === 0
      ? 'Every feature went to a worker.'
      : 'Features you keep, with the reason:',
    ...input.kept.map(item => `- ${item.id}: ${item.why}`),
    '',
    'Rules:',
    '- Work your own features one at a time.',
    '- A worker\'s pass was verified by the plugin running its verify command; check that the change fits the plan.',
    ...(launched.some(group => group.batches > 1) ? ['- The batches that wait are not yours; relay_status delegationQueue shows them and what each waits for, relay_control action=unqueue takes one back to split it.'] : []),
    '- Call relay_finish only when every feature passes and your own work is committed; an independent review and a human confirmation follow, and human confirmation stops your active turn: finish chain delivery actions (commits/pushes, issue updates, releasing a claim) before calling it.',
    `- ${GOAL_KEEP_RULE}`,
    '</relay_cluster_launched>',
  ].join('\n')
}

/**
 * SB6: the final review's view of the source baseline: where to read it, how to weigh it, what was left out, and the
 * one separate question about the document the baseline was generated from.
 * @param {{ sources?: { baseline: object }, excludedSources?: Array<{ id: string, reason: string }> }} input - review input.
 * @returns {Array<string>} prompt lines, none without a baseline.
 */
/**
 * S2-2: one exclusion as the reviews read it: id, kind and where it goes when given, and the reason.
 * @param {{ id: string, reason: string, kind?: string, ref?: string }} entry - exclusion.
 * @param {number} max - characters of the reason kept.
 * @returns {string} the text.
 */
function exclusionText(entry, max) {
  const kind = entry.kind === undefined ? '' : ` [${entry.kind}${entry.ref !== undefined ? ` → ${clipFeatureText(entry.ref, 120)}` : ''}]`
  return `${entry.id}${kind} — ${clipFeatureText(entry.reason, max)}`
}

/**
 * F02: whether a human confirmed the "not in this chain" list as it stands; only then may a review prompt say so.
 * @param {{ chain?: object, excludedSources?: Array<{ id: string, reason: string }> }} input - review prompt input.
 * @returns {boolean} whether the list is confirmed (an empty list needs no confirmation).
 */
function exclusionsConfirmed(input) {
  const excluded = input.excludedSources ?? []
  if (excluded.length === 0) return true
  return input.chain?.sources?.confirmed?.excludedHash === exclusionHash(excluded)
}

/** F02: how a review prompt names the "not in this chain" list: confirmed by a human only once it really is. */
function exclusionsLabel(input) {
  return exclusionsConfirmed(input) ? 'a human confirmed the list' : 'proposed by the session; not yet confirmed by a human'
}

function reviewSourceLines(input) {
  if (input.sources === undefined) return []
  const { baseline } = input.sources
  const excluded = input.excludedSources ?? []
  return [
    '',
    `Source baseline: ${baseline.file} (set ${baseline.set}, ${baseline.items.length} items): each item's original text and pass bar. Read the items each feature lists under "sources" there.`,
    SOURCE_RULE,
    ...(excluded.length === 0 ? [] : [
      `Not in this chain (${exclusionsLabel(input)}): ${excluded.slice(0, 30).map(entry => exclusionText(entry, 160)).join('; ')}${excluded.length > 30 ? `; ${excluded.length - 30} more in features.json` : ''}. Judge each in relay_review "exclusions", one entry per excluded id: ok when its reason (and where a deferred item goes) holds up, questionable with why when it does not; a human decides on the questionable ones.`,
    ]),
    ...(input.mappingGaps?.length ? [
      'The mapping review before coding still found these acceptance items short of their source when the list was frozen; check these features against the source first:',
      ...input.mappingGaps.map(line => `- ${clipFeatureText(line, 400)}`),
    ] : []),
    ...originLines(input.sources),
  ]
}

/**
 * GitHub #104: for the mapping and the final review of a chain whose baseline names origin documents: read them section
 * by section and list what they require that the baseline does not carry, for a human to decide on.
 * @param {{ baseline: object, originChanged?: boolean, originChangedPaths?: string[], sectionCheck?: { gaps: Array<{ path: string, section: string }> } }|undefined} sources - the baseline for prompts.
 * @returns {string[]} lines.
 */
function originLines(sources) {
  const origins = sources?.baseline?.origins ?? []
  if (origins.length === 0) return []
  const skip = sources.baseline.skip ?? []
  const gaps = sources.sectionCheck?.gaps ?? []
  const changed = sources.originChangedPaths ?? (sources.originChanged === true ? origins.slice(0, 1).map(origin => origin.path) : [])
  return [
    `The baseline was generated from ${origins.map(origin => origin.path).join(', ')}${changed.length > 0 ? ` (${changed.join(', ')} changed since: read ${changed.length > 1 ? 'them' : 'it'} as it is now)` : ''}.`,
    'Read those documents section by section, and list under "originGaps" each requirement they state that no baseline item carries and no exclusion names: { path, section (the heading it is under), requirement (quoted or closely paraphrased) }. It goes to a human, who decides whether the chain takes it in; it changes no verdict.',
    ...(skip.length === 0 ? [] : [`Left out of the baseline on purpose (do not list these): ${skip.slice(0, 30).map(entry => `${entry.section} (${clipFeatureText(entry.reason, 120)})`).join('; ')}.`]),
    ...(gaps.length === 0 ? [] : [`No baseline item and no skip names these headings; read them first: ${gaps.slice(0, 40).map(gap => `${gap.path} "${gap.section}"`).join(', ')}${gaps.length > 40 ? `, ${gaps.length - 40} more` : ''}.`]),
  ]
}

/**
 * GitHub #27: first message of the mapping review session: every feature's acceptance items against the source text and
 * pass bar it maps, before the list is frozen. Nothing is built yet; the code is not judged.
 * @param {{ chain: object, truthDir: string, round: number, features: Array<object>, excludedSources: Array<{ id: string, reason: string }>,
 *   sources?: { baseline: object, byId: Map<string, object> }, previous?: { findings: Array<object>, uncovered: Array<string> }|null,
 *   missingFiles?: Array<{ id: string, path: string }> }} input - review input; missingFiles are "files" paths not in the workspace.
 * @returns {string} the prompt.
 */
export function renderMappingReviewPrompt(input) {
  const paths = truthPaths({ truthDir: input.truthDir })
  const baseline = input.sources?.baseline
  const covered = new Set(input.features.flatMap(feature => feature.sources ?? []))
  return [
    '<relay_mapping_review>',
    `You are the independent reviewer of the feature list of relay chain ${input.chain.chainId}, round ${input.round}, before any code is written.`,
    'The list is about to be frozen: once it is, the acceptance items are sealed and every later review judges against them.',
    'Your one question: does each feature\'s acceptance demand at least what the source text and pass bar it maps demand?',
    '',
    `Objective: ${JSON.stringify(input.chain.objective)}`,
    ...continuityLines(input.chain),
    `Design: ${paths.spec} and ${paths.plan}. Baseline: ${baseline?.file ?? input.chain.sources?.file ?? '(unknown)'}${baseline ? ` (set ${baseline.set}, ${baseline.items.length} items)` : ''}.`,
    ...reviewRulingLines(input.chain.standingRulings?.text, 'mapping'),
    '',
    ...input.features.flatMap(feature => [
      `Feature ${feature.id} — ${feature.title}`,
      ...(feature.dependsOn?.length ? [`  dependsOn: ${feature.dependsOn.join(', ')}`] : []),
      ...(feature.acceptance ?? []).map(item => `  acceptance: ${item}`),
      ...(feature.keepWhole ? [`  keepWhole (why it is not split): ${clipFeatureText(feature.keepWhole, 600)}`] : []),
      ...(feature.journey ? [`  journey of: ${clipFeatureText(feature.journey, 200)}`] : []),
      ...(feature.noJourney ? [`  walked by no journey, because: ${clipFeatureText(feature.noJourney, 400)}`] : []),
      ...sourceLines(feature, input.sources, 4000, '  '),
      '',
    ]),
    ...(input.excludedSources.length === 0 ? [] : [
      `Not in this chain (${exclusionsLabel(input)}): ${input.excludedSources.map(entry => exclusionText(entry, 200)).join('; ')}.`,
      '',
    ]),
    ...(baseline === undefined ? [] : baseline.items.filter(item => !covered.has(item.id) && !input.excludedSources.some(entry => entry.id === item.id)).length === 0 ? [] : [
      `Items neither mapped nor excluded: ${baseline.items.filter(item => !covered.has(item.id) && !input.excludedSources.some(entry => entry.id === item.id)).map(item => item.id).join(', ')}.`,
      '',
    ]),
    ...(originLines(input.sources).length === 0 ? [] : [...originLines(input.sources), '']),
    ...(input.previous ? [
      'The previous round found these gaps; check that the list now closes them:',
      ...(input.previous.findings ?? []).map(item => `- ${item.id} (${item.verdict}): ${clipFeatureText(item.findings, 400)}`),
      ...(input.previous.uncovered ?? []).map(item => `- uncovered: ${clipFeatureText(item, 400)}`),
      '',
    ] : []),
    'Decide for every feature:',
    '- match: every requirement in the mapped source text and pass bar is demanded by some acceptance item, at least as strictly',
    '  (same numbers, same limits, same cases);',
    '- mismatch: an acceptance item is weaker than its source (a looser number, a narrower case, "works" where the source names a result):',
    '  quote the source words and the acceptance item in the findings, and say what the item should demand;',
    '- missing: part of a mapped source has no acceptance item at all: name the source id and the part.',
    ...acceptanceFloorChecks(),
    // GitHub #123: the plugin checked that every page is walked or says why; who walks, and from where, is judged here.
    ...(input.features.some(feature => feature.journey || changesPages(feature)) ? [
      'User journeys: every kind of user the source names has one that starts from an account that has done nothing and ends at the result',
      '  they see (none for a kind of user: list it under "uncovered"). Give mismatch to a journey whose acceptance starts further on, or skips',
      '  what that user has to do themselves, and to a feature whose reason for having no journey does not hold.',
    ] : []),
    'List under "uncovered" a requirement in the baseline that no feature\'s acceptance reaches and that is not excluded.',
    ...(input.missingFiles?.length ? [
      `Paths in the features' "files" that are not in the workspace: ${input.missingFiles.slice(0, 40).map(entry => `${entry.id} ${entry.path}`).join(', ')}${input.missingFiles.length > 40 ? `, ${input.missingFiles.length - 40} more` : ''}.`,
      `A path the "## Code map" of ${paths.plan} marks "new:" is fine; any other one means the plan was not checked against the code:`,
      '  give that feature mismatch and name the path in the findings.',
    ] : []),
    // GitHub #59: a review that fails a feature for what only a later deploy shows is caught before the list is frozen.
    'An acceptance item that can only be met after another feature of the list is done (seen in production, a live run, after a deploy)',
    '  on a feature whose dependsOn does not name that feature: give it mismatch and say to add it to dependsOn (its feature review then waits for it).',
    // #120 4.2: the size of a feature, which the plugin checks only by counting acceptance items.
    'One working session must finish a feature. Give mismatch, and say how to split it, to a feature whose keepWhole reason',
    '  does not hold (it could be split after all), and to one that bundles several deliverables (pages, services, tools) even with few items.',
    'Do not judge feasibility, design or wording beyond this; an acceptance item stricter than its source is fine.',
    '',
    'Rules: read only — do not edit, commit, or run commands that change the workspace. Read the baseline file and the',
    'design if you need more than this message. Finish by calling relay_review once, with one verdict for every feature',
    'listed above, "uncovered" when there is any, and a one-paragraph summary.',
    REVIEW_PROBLEMS_RULE,
    ...knownProblemLines(input.chain),
    '</relay_mapping_review>',
  ].join('\n')
}

/**
 * #120 live run: the problems a reviewer need not report again (three reviewers each reported the same one in other words).
 * @param {{ problems?: object }} chain - chain record.
 * @returns {Array<string>} lines, none while nothing was reported.
 */
function knownProblemLines(chain) {
  const known = Object.entries(chain?.problems ?? {})
  if (known.length === 0) return []
  return [
    'Already reported on this chain; do not report these again, in other words either:',
    ...known.slice(-20).map(([id, problem]) => `- ${id}: ${clipFeatureText(problem.what, 200)}${problem.where ? ` (${clipFeatureText(problem.where, 120)})` : ''}`),
  ]
}

/**
 * GitHub #27: what the head is told when the mapping review ends.
 * @param {{ chainId: string, state: object, planning: boolean, frozen: boolean }} input - the outcome.
 * @returns {string} the notice.
 */
export function renderMappingReviewNotice(input) {
  const state = input.state ?? {}
  const gaps = [
    ...(state.findings ?? []).map(item => `- ${item.id} (${item.verdict}): ${item.findings}`),
    ...(state.uncovered ?? []).map(item => `- uncovered: ${item}`),
  ]
  const next = input.planning ? 'call relay_propose again' : 'checkpoint again'
  const body = state.status === 'passed'
    ? [input.frozen ? `Every acceptance item reaches its source; the list is frozen. Start building now, one feature at a time.` : input.planning ? 'Every acceptance item reaches its source; the plugin launches the plan by itself now (a human launches it when something stands in the way, and is told why).' : `Every acceptance item reaches its source. The list changed since it was judged, so it is not frozen yet: ${next} to have the change judged.`]
    : state.status === 'failed'
      ? [`Round ${state.round} found acceptance items short of their source. Fix each one (in features.json: raise the acceptance item to what the source demands, add a feature, or an exclusion with a reason; for a path it names: correct the feature's "files", or mark the path "new:" in the "## Code map" of PLAN.md), then ${next}; the next round judges the changed list.`, ...gaps]
      : state.status === 'unopened'
        ? [`The mapping review did not run: ${state.reason ?? 'its session did not open'}. The list stays unfrozen: keep preparing it and ${next} to try again (after ${state.opens ?? 1} of 3 tries it is frozen without the review). Tell the human: independent reviews cannot open sessions on this machine, which is usually a damaged plugin install (reinstall the plugin).`]
      : state.status === 'capped'
        ? [`Round ${state.round} still found gaps; the review no longer holds the list${input.planning ? '' : ', which may be frozen at your next checkpoint'}. Build to the source text, not to a weaker acceptance item: the final review checks these first.`, ...gaps]
        : [`The mapping review was skipped (${state.reason ?? 'no verdict'}); it no longer holds the list, which ${input.planning ? 'may be launched' : 'is frozen at your next checkpoint if it is not already'}. Build to the source text: the final review still judges against it.`]
  return ['<relay_mapping_review>', `Chain ${input.chainId}:`, ...body, '</relay_mapping_review>'].join('\n')
}

/** GitHub #123: the features proven only on a stand-in that no journey passes through. */
function standInsLeft(input) {
  const walked = new Set(input.features.filter(feature => feature.journey).flatMap(feature => feature.dependsOn ?? []))
  return (input.standIns ?? []).filter(item => !walked.has(item.id))
}

/**
 * First message of the independent review session.
 * @param {{
 *   chain: object,
 *   truthDir: string,
 *   round: number,
 *   baseCommit: string|null,
 *   features: Array<{ id: string, title: string, verify?: string, files?: Array<string> }>,
 *   evidence?: string,
 * }} input - review input; `evidence` is what the head wrote to relay_finish.
 * @returns {string} the review prompt.
 */
export function renderReviewPrompt(input) {
  const paths = truthPaths({ truthDir: input.truthDir })
  const diff = input.baseCommit === null
    ? 'The chain start commit is unknown: compare the workspace against SPEC.md and PLAN.md directly.'
    // OPT3: the review has no shell; relay_diff runs git diff for it.
    : `The chain started at commit ${input.baseCommit}: call relay_diff for the changed files and commits since then, then relay_diff with path for each file you judge, to see what was delivered.`
  return [
    '<relay_review>',
    `You are the independent reviewer of relay chain ${input.chain.chainId} (review round ${input.round}).`,
    'You did not write this code. Check that what was delivered matches the design, not that the tests are green:',
    'every feature passed its verify command, and the plugin runs them all again after your review.',
    '',
    `Objective: ${JSON.stringify(input.chain.objective)}`,
    ...continuityLines(input.chain),
    `Design: ${paths.spec} (requirements and acceptance criteria, when present) and ${paths.plan}; both were sealed when the`,
    '  feature list was frozen, so they are the design as approved, not as rewritten later.',
    `Decisions the implementers recorded: ${paths.decisions}.`,
    // K25: what the head says is out of scope or settled; a claim, read beside the objective.
    ...(typeof input.evidence === 'string' && input.evidence.trim().length > 0
      ? [`The implementers' finish evidence (their claim, not the design): ${JSON.stringify(input.evidence.trim().slice(0, 2000))}`]
      : []),
    diff,
    '',
    ...(input.features.some(feature => !(input.carried ?? []).includes(feature.id) && !(input.parts ?? []).flat().includes(feature.id)) ? ['Features to judge:'] : ['Features to judge: none of your own (see below).']),
    ...input.features.filter(feature => !(input.carried ?? []).includes(feature.id) && !(input.parts ?? []).flat().includes(feature.id)).flatMap(feature => [
      `- ${feature.id} — ${feature.title}${feature.files?.length ? ` (files: ${feature.files.slice(0, 3).join(', ')})` : ''}`,
      ...(feature.acceptance ?? []).map(item => `    acceptance: ${item}`),
      ...(input.sources !== undefined && (feature.sources ?? []).length > 0 ? [`    sources: ${feature.sources.join(', ')}`] : []),
    ]),
    // GitHub #94: features a review of their own found a match on, with their files unchanged since: no verdict needed.
    ...((input.carried ?? []).length > 0 ? [
      '',
      `Already reviewed one by one, each on the files it has now (no verdict needed): ${input.carried.join(', ')}.`,
      'Give one of them a verdict only for a problem across features that you find in it (then with findings, or evidence).',
      'Spend the time on the features above, and on what lies between features: shared code, flows that cross them.',
    ] : []),
    // GitHub #94 suggestion 1: the features part reviewers judge at the same time.
    ...((input.parts ?? []).length > 0 ? [
      '',
      `Judged at the same time by ${input.parts.length} part reviewers, each on its own share (no verdict needed from you): ${input.parts.flat().join(', ')}.`,
      'Your share is what lies across them: requirement coverage (requirementsCheck), the excluded items, shared code and',
      'flows between features. Give one of them a verdict only for a problem across features that you find in it.',
      'Your verdict is recorded once every part has answered; you need not wait for them.',
    ] : []),
    // GitHub #94 (second chain): no one read these one by one; they get the closest reading.
    ...((input.unreviewed ?? []).length > 0 ? [
      '',
      `No review read these one by one (their feature review timed out, was skipped, or never ran): ${input.unreviewed.join(', ')}. Read them closest: every acceptance item, in the code.`,
    ] : []),
    ...reviewSourceLines(input),
    ...reviewRulingLines(input.chain.standingRulings?.text, 'final'),
    '',
    'For every feature listed to judge decide:',
    ...reviewVerdicts().map(verdict => `- ${verdict}`),
    ...deliveryFloorChecks(),
    // GitHub #123: what no review of one feature sees.
    'Then follow the pairs across features, reading the code on both sides: each new endpoint, field, setting, status and link parameter has',
    '  a writer and a reader that agree (its name, its values, passed on and read); a setting is read by something; a number a form asks for can',
    '  be looked up somewhere; each new status leaves the user a next step. A pair that does not meet is a mismatch of the feature that has to',
    '  change. Say in requirementsCheck which pairs you followed.',
    ...(standInsLeft(input).length > 0 ? ['Proven only on seeded data or against a mock, and walked by no journey: read both sides of these yourself.', ...standInLines(standInsLeft(input))] : []),
    ...(input.features.some(feature => feature.noJourney) ? ['Pages no user journey walks, with the reason given; one that does not hold goes under uncovered:', ...input.features.filter(feature => feature.noJourney).map(feature => `  - ${feature.id}: ${clipFeatureText(feature.noJourney, 300)}`)] : []),
    'Also list every requirement in the design that no feature covers and that the objective takes in. Go through the',
    'design requirement by requirement for it, and say in requirementsCheck how: which sections or requirements you',
    'checked and the features or files each maps to. An empty uncovered list without that is not a review.',
    'A requirement the objective explicitly leaves out of this chain (e.g. "X is not part of this chain") is not uncovered:',
    'name it in the summary instead. Uncovered requirements with every feature matching go to a human, who judges them.',
    ...guardLines(input.guardFiles),
    '',
    'Rules:',
    ...reviewRules().map(rule => `- ${rule}`),
    ...knownProblemLines(input.chain),
    '- Finish by calling relay_review once with a verdict for every feature listed to judge, the uncovered requirements, requirementsCheck, and a summary.',
    '</relay_review>',
  ].join('\n')
}

/**
 * GitHub #94 suggestion 1: first message of one part reviewer of a final review split in parts: its features only.
 * Coverage of the design, the excluded items and what lies across features are the main reviewer's.
 * @param {{ chain: object, truthDir: string, round: number, part: number, of: number, baseCommit: string|null,
 *   features: Array<object>, unreviewed?: string[], evidence?: string, sources?: object }} input - part input.
 * @returns {string} the prompt.
 */
export function renderReviewPartPrompt(input) {
  const paths = truthPaths({ truthDir: input.truthDir })
  const diff = input.baseCommit === null
    ? 'The chain start commit is unknown: compare the workspace against SPEC.md and PLAN.md directly.'
    : `The chain started at commit ${input.baseCommit}: call relay_diff for the changed files and commits since then, then relay_diff with path for each file you judge, to see what was delivered.`
  return [
    '<relay_review>',
    `You are part reviewer ${input.part} of ${input.of} in the final review of relay chain ${input.chain.chainId} (review round ${input.round}).`,
    'The other parts judge the other features at the same time; the main reviewer judges coverage of the design and what',
    'lies across features. You did not write this code. Check that what was delivered matches the design, not that the',
    'tests are green: every feature passed its verify command, and the plugin runs them all again after the review.',
    '',
    `Objective: ${JSON.stringify(input.chain.objective)}`,
    ...continuityLines(input.chain),
    `Design: ${paths.spec} (requirements and acceptance criteria, when present) and ${paths.plan}; both were sealed when the`,
    '  feature list was frozen, so they are the design as approved, not as rewritten later.',
    `Decisions the implementers recorded: ${paths.decisions}.`,
    ...(typeof input.evidence === 'string' && input.evidence.trim().length > 0
      ? [`The implementers' finish evidence (their claim, not the design): ${JSON.stringify(input.evidence.trim().slice(0, 2000))}`]
      : []),
    diff,
    '',
    'Features to judge (this part\'s, and only these):',
    ...input.features.flatMap(feature => [
      `- ${feature.id} — ${feature.title}${feature.files?.length ? ` (files: ${feature.files.slice(0, 3).join(', ')})` : ''}`,
      ...(feature.acceptance ?? []).map(item => `    acceptance: ${item}`),
      ...(input.sources !== undefined && (feature.sources ?? []).length > 0 ? [`    sources: ${feature.sources.join(', ')}`] : []),
    ]),
    ...((input.unreviewed ?? []).length > 0 ? [
      '',
      `No review read these one by one (their feature review timed out, was skipped, or never ran): ${input.unreviewed.join(', ')}. Read them closest: every acceptance item, in the code.`,
    ] : []),
    ...(input.sources === undefined ? [] : ['', `Source baseline: ${input.sources.baseline.file} (set ${input.sources.baseline.set}): each item's original text and pass bar. Read the items each feature lists under "sources" there.`, SOURCE_RULE, ...originLines(input.sources)]),
    ...reviewRulingLines(input.chain.standingRulings?.text, 'part'),
    '',
    'For every feature listed decide:',
    ...reviewVerdicts().map(verdict => `- ${verdict}`),
    ...deliveryFloorChecks(),
    '',
    'Rules:',
    ...reviewRules().map(rule => `- ${rule}`),
    ...knownProblemLines(input.chain),
    '- Finish by calling relay_review once with a verdict for every feature listed and a summary. Leave out uncovered,',
    '  exclusions and requirementsCheck: they are the main reviewer\'s.',
    '</relay_review>',
  ].join('\n')
}

/**
 * #116 9.2 (GitHub #118): the rulings a feature review must hold the code to: those that name the feature (or the one it
 * was split from), overturned ones with what the human wants instead; the rest are in decisions.md.
 * @param {object} feature - the feature.
 * @param {Array<{ id: string, summary: string, status?: string, note?: string }>|undefined} rulings - the chain's rulings.
 * @param {{ decisions: string }} paths - truth paths.
 * @returns {string[]} prompt lines.
 */
function featureRulingLines(feature, rulings, paths) {
  const ids = [feature.id, feature.splitFrom].filter(id => typeof id === 'string' && id.length > 0)
  // A whole id: F07 names F07, not F07a or F070.
  const patterns = ids.map(id => new RegExp(`(?<![\\w-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`))
  const about = (Array.isArray(rulings) ? rulings : []).filter(ruling => typeof ruling?.summary === 'string' && patterns.some(pattern => pattern.test(ruling.summary)))
  const shown = about.slice(-20).map(ruling => ruling.status === 'overturned'
    ? `  - ${ruling.id} (overturned by a human; what they want instead counts): ${ruling.summary.slice(0, 400)} — instead: ${String(ruling.note ?? '').slice(0, 400)}`
    : `  - ${ruling.id} (${ruling.status === 'confirmed' ? 'confirmed by a human' : 'recorded'}): ${ruling.summary.slice(0, 400)}`)
  return [
    '',
    ...(shown.length === 0 ? [] : ['Rulings recorded on this chain that name this feature; they bind the code as the design does:', ...shown]),
    `All of the chain's rulings and decisions: ${paths.decisions} (relay_recall finds the ones about ${ids.join(' or ')}).`,
    ...(shown.length === 0 ? [] : ['In your summary, say for each ruling listed whether the code follows it; one it does not follow makes the verdict a mismatch.']),
  ]
}

/**
 * #121 M1: why earlier reviews sent the feature back: the next one checks these first, then what the fix changed.
 * @param {Array<object>|undefined} sentBack - the send-backs, newest first.
 * @param {Array<string>|undefined} changed - files changed since the newest of them opened.
 * @returns {string[]} prompt lines.
 */
function sentBackLines(sentBack, changed) {
  if ((sentBack ?? []).length === 0) return []
  const files = changed ?? []
  return [
    '',
    'Earlier reviews sent this feature back, newest first; the builder has passed it again since:',
    ...sentBack.map((item, at) => `  - ${String(item.at).slice(0, 16)} ${item.by === 'final' ? 'final review' : 'feature review'}${item.upheld === true ? ' (a human agreed with it)' : ''}, ${item.verdict}: ${item.findings.slice(0, at === 0 ? 2000 : 500)}`),
    ...(files.length === 0 ? [] : [`Changed since the newest of them opened: ${files.slice(0, 30).join(', ')}${files.length > 30 ? ` and ${files.length - 30} more` : ''}.`]),
    'Check each of these first, in the code: say in your summary, one by one, whether it is fixed and where. Then look at what the fix',
    'changed for new faults. An earlier review may be wrong, and may have missed things: every acceptance item still needs your own verdict.',
  ]
}

/**
 * OPT11: first message of a review session opened for one feature that just passed.
 * @param {{ chain: object, truthDir: string, feature: object, baseCommit: string|null, branch?: string, sentBack?: Array<object>, changedSinceReview?: Array<string>, previousReview?: { verdict: string, findings: string, at: string } }} input - the feature, the chain, the worktree branch it was built on when not merged yet, and why earlier reviews sent it back.
 * @returns {string} the prompt.
 */
export function renderFeatureReviewPrompt(input) {
  const paths = truthPaths({ truthDir: input.truthDir })
  const feature = input.feature
  return [
    '<relay_feature_review>',
    `You are the independent reviewer of one feature of relay chain ${input.chain.chainId}. You did not write this code.`,
    'The plugin already ran its verify command and it exited 0; check that what was built is what was asked, not that tests pass.',
    '',
    `Objective: ${JSON.stringify(input.chain.objective)}`,
    ...continuityLines(input.chain),
    `Design: ${paths.spec} and ${paths.plan} (sealed when the feature list was frozen).`,
    '',
    `Feature ${feature.id} — ${feature.title}`,
    ...(feature.acceptance ?? []).map(item => `  acceptance: ${item}`),
    ...sourceLines(feature, input.sources, 2000, '  '),
    ...(sourceLines(feature, input.sources, 1, '').length > 0 ? [`  ${SOURCE_RULE}`] : []),
    ...(feature.files?.length ? [`  files: ${feature.files.join(', ')}`] : []),
    ...(feature.verify ? [`  verify: ${feature.verify}`] : []),
    ...((lines => (lines.length === 0 ? [] : [...lines, '  Each problem above was given to this feature: one not fixed is a mismatch, whatever the tests say.']))(problemLines(input.chain.problems, feature.id, '  '))),
    // GitHub #54: a review that did not know the coverage was partial (and accepted) sent the same gap back three times.
    ...(typeof feature.coverage === 'string' && feature.coverage !== 'full' ? [
      `  coverage: ${feature.coverage} (the builder verified only part of it; ${feature.acceptedBy === 'human' ? 'a human accepted that partial coverage in the pane' : feature.coverage === 'partial' ? 'your match accepts that partial coverage; the human sees what it leaves out at the delivery' : 'a human accepts or turns down this coverage in the pane'})`,
      '  Judge what was built. In findings, tell apart the acceptance items only not covered (left for later, as the builder says) from what is built wrong; a gap a human accepted as not covered does not send the feature back by itself.',
    ] : []),
    ...(typeof feature.evidence === 'string' && feature.evidence.trim().length > 0 ? [`  the builder's evidence (a claim): ${JSON.stringify(feature.evidence.trim().slice(0, 1500))}`] : []),
    ...reviewRulingLines(input.chain.standingRulings?.text, 'feature'),
    ...featureRulingLines(feature, input.rulings, paths),
    ...sentBackLines(input.sentBack, input.changedSinceReview),
    ...(input.sentBack === undefined && input.previousReview !== undefined ? [
      '',
      `A previous feature review (${input.previousReview.at}) found this feature ${input.previousReview.verdict}:`,
      `  findings: ${JSON.stringify(input.previousReview.findings)}`,
      'The feature was reworked and passed verify again since. First check each prior finding at the code it names (fixed or not), then judge the current feature against every acceptance item for regressions. Do not repeat the earlier analysis of unchanged parts unless new evidence contradicts it.',
    ] : []),
    '',
    ...(typeof input.branch === 'string' ? [`The feature was built in a worktree group on branch ${input.branch}, not merged yet: your working folder is that worktree, and relay_diff shows it.`] : []),
    // GitHub #55: reworked outside its group's worktree after the worker retired.
    ...(input.alsoWorktree != null ? [`The feature belongs to a worktree group on branch ${input.alsoWorktree.branch} (worktree ${input.alsoWorktree.path}, not merged yet), but it was passed from ${input.alsoWorktree.passedIn}, where it was reworked: your working folder is that one, and relay_diff shows it. Read the group's worktree too (git -C "${input.alsoWorktree.path}" log and diff, read only) before you call a change missing: the work may be on either side.`] : []),
    ...guardLines(input.guardFiles),
    input.baseCommit === null
      ? 'The chain start commit is unknown: read the files of this feature directly.'
      : 'Call relay_diff for what changed since the chain started, then relay_diff with path for the files of this feature.',
    ...(feature.journey ? [
      `This feature is a user journey, walked as: ${feature.journey}. Read its verify and tests step by step: they start from an account that has done nothing,`,
      '  each step goes through the pages, and nothing this user does themselves is written for them (a seed, an insert, a call in place of the page); else it is a mismatch.',
      ...((input.standIns ?? []).length > 0 ? ['  Proven only on a stand-in until now, so this journey must do that part for real:', ...standInLines(input.standIns)] : []),
    ] : []),
    'Decide: match (it does what the design and every acceptance item ask), mismatch (built differently: say what and where),',
    'or missing (absent or only stubbed). Judge this feature only; other features have their own reviews.',
    ...deliveryFloorChecks(),
    '',
    'Rules: read only — do not edit, commit, or run commands or tests. The plugin already ran verify; judge from the code',
    'and the design, not from PROGRESS.md or the evidence. Do not call cua_run_code or any tool that executes code: it is',
    'refused for a read-only reviewer. Finish by calling relay_review once with exactly one verdict, for this feature,',
    'and a one-paragraph summary; a mismatch or missing verdict needs findings with file paths, and a match needs evidence:',
    'for each acceptance item, the file and place (path:line, or path and symbol) you read that meets it.',
    'A match also answers setup, from the tests its verify runs: data "seeded" when something a user or another part of the product should',
    '  have produced is written straight to the store, else "real"; peer "mocked" when the other half inside this project (the page\'s server,',
    '  the service it calls) is a mock, else "real"; and in note what stood in and what is therefore not proven. Neither makes it a mismatch',
    '  by itself: a journey, or the final review, looks at that part.',
    REVIEW_PROBLEMS_RULE,
    ...knownProblemLines(input.chain),
    'Leave reran false. In unchecked list only acceptance items you could not check from the code, never the fact that you',
    'did not rerun tests; unchecked is shown to the human as a caveat and does not turn a match into missing.',
    '</relay_feature_review>',
  ].join('\n')
}

/**
 * OPT11: tell the session that owns a feature that its feature review sent it back.
 * @param {{ chainId: string, featureId: string, verdict: string, findings: string }} input - the outcome.
 * @returns {string} the notice.
 */
export function renderFeatureReviewOutcomeNotice(input) {
  return [
    '<relay_feature_review_failed>',
    `Chain ${input.chainId}: an independent review of ${input.featureId} found it ${input.verdict} against its design and acceptance items, so the plugin reopened it.`,
    `Findings: ${input.findings}`,
    // #120 2.1: the send-backs add up; at the limit the feature goes back to the head for a replan.
    ...(typeof input.count === 'number' ? [`This is review send-back ${input.count} of ${input.max} for ${input.featureId}; at ${input.max} it is taken back for the head to replan.`] : []),
    'Fix what the findings name, then pass it again with relay_checkpoint. If you think the review is wrong, say why through',
    'relay_checkpoint (decisions, and the feature notes); the final review and the human see both.',
    // GitHub #54: the same gap sent back again is rarely fixed by building it once more.
    ...(input.again === true ? ['A feature review sent this feature back before. If what the findings name is something the human decided to leave out (done elsewhere, or not at all), do not rework it: propose taking that source off the feature with relay_checkpoint releaseSources, or ask the human to accept its partial coverage in the pane.'] : []),
    '</relay_feature_review_failed>',
  ].join('\n')
}

/**
 * GitHub #54: a feature review found a feature wrong after a human accepted its partial coverage: it is not reopened
 * on the review's word; the human decides in the pane.
 * @param {{ chainId: string, featureId: string, verdict: string, findings: string }} input - the verdict.
 * @returns {string} the notice.
 */
export function renderFeatureReviewDisputeNotice(input) {
  return [
    '<relay_feature_review_disputed>',
    `Chain ${input.chainId}: an independent review found ${input.featureId} ${input.verdict}, but a human had accepted its partial coverage, so it stays passed until the human reopens it or keeps it (a to-do in the pane).`,
    `Findings: ${input.findings}`,
    'Go on with other work. Do not rework it on your own; if the findings name something beyond what the human accepted as not covered, say so for the human in the note of a relay_checkpoint.',
    '</relay_feature_review_disputed>',
  ].join('\n')
}

/**
 * Notice to the chain head when the review or the human sent the chain back.
 * @param {{
 *   chainId: string,
 *   truthDir: string,
 *   by: 'review'|'human',
 *   round?: number,
 *   reopened: Array<{ id: string, verdict?: string, findings?: string }>,
 *   uncovered: Array<string>,
 *   reason?: string,
 * }} input - outcome.
 * @returns {string} the notice text.
 */
export function renderReviewOutcomeNotice(input) {
  const paths = truthPaths({ truthDir: input.truthDir })
  return [
    '<relay_review_outcome>',
    input.by === 'review'
      ? `The independent review (round ${input.round}) of chain ${input.chainId} did not accept the delivery.`
      : `A human rejected the delivery of chain ${input.chainId}.`,
    ...(typeof input.reason === 'string' && input.reason.length > 0 ? [`Reason: ${input.reason}`] : []),
    ...(input.reopened.length === 0
      ? []
      : ['Reopened features:', ...input.reopened.map(item => `- ${item.id}${item.verdict ? ` (${item.verdict})` : ''}${item.findings ? `: ${item.findings}` : ''}`)]),
    ...(input.uncovered.length === 0
      ? []
      : ['Requirements no feature covers: append the ones this chain still owes with relay_checkpoint addFeatures and a reason. One a human already settled (partial coverage accepted in the pane, a source item excluded and confirmed) needs no new feature: say so in decisions.md instead.', ...input.uncovered.map(item => `- ${item}`)]),
    '',
    `The findings are in ${paths.review} and in each feature's notes. Fix them one feature at a time, mark them`,
    'passing again through relay_checkpoint, then call relay_finish.',
    '</relay_review_outcome>',
  ].join('\n')
}

/**
 * Notice left in the session that handed off.
 * @param {{ chainId: string, newSessionId: string, handoffNo: number }} input - retirement input.
 * @returns {string} the notice text.
 */
export function renderRetireNotice(input) {
  return [
    '<relay_retired>',
    `This session handed chain ${input.chainId} to session ${input.newSessionId} (handoff #${input.handoffNo}).`,
    'Do not continue the objective here: automatic continuation has stopped and the chain now follows the new session.',
    'Answer the human if they talk to you, but do not resume the task on your own.',
    'Something you learn for the chain later (a research result coming back) goes to its current session with relay_checkpoint and only a note.',
    '</relay_retired>',
  ].join('\n')
}

/**
 * GitHub #123: the worktree groups the head's own features depend on are in the workspace now.
 * @param {{ chainId: string, groups: Array<string>, features: Array<object> }} input - the merged groups and the features they open.
 * @returns {string} the notice.
 */
export function renderGroupsMergedNotice(input) {
  return [
    '<relay_groups_merged>',
    `Chain ${input.chainId}: ${input.groups.join(', ')} merged into the workspace: every feature of theirs passes and is reviewed, and features of yours depend on them.`,
    'You can work these now, one at a time:',
    ...input.features.map(feature => `- ${feature.id} — ${feature.title}${feature.journey ? ` (a user journey, walked as: ${feature.journey})` : ''}${input.grouped?.has(feature.id) ? ' (of a worktree group: delegate it with relay_spawn)' : ''}`),
    '</relay_groups_merged>',
  ].join('\n')
}

/**
 * DSH #6 M11: the features of merged worktree groups these depend on: their code is in the workspace, not in the
 * worktree of another group.
 * @param {object} chain - chain record.
 * @param {Array<object>} features - the features to be worked.
 * @returns {Array<string>} feature ids.
 */
export function mergedNeeds(chain, features) {
  const plan = chain.launchPlan
  const merged = new Set((plan?.results ?? []).filter(result => result.merge?.status === 'merged').map(result => result.id))
  const needs = new Set(features.flatMap(feature => feature.dependsOn ?? []))
  return (plan?.groups ?? []).filter(group => merged.has(group.id)).flatMap(group => group.features).filter(id => needs.has(id))
}

/**
 * @private DSH #6 M11: where what a worker in a worktree needs of another group is.
 * @param {{ chain: object, features: Array<object>, worktree: object, broughtIn?: string }} input - the delegation; `broughtIn`: why the host could not merge it into the worktree, or '' when it did.
 * @returns {Array<string>} the line that says so, or nothing.
 */
function mergedNeedLines(input) {
  const there = mergedNeeds(input.chain, input.features)
  return there.length === 0 ? [] : [`${there.join(', ')}, which your features depend on, came from another group. ${input.broughtIn === '' ? 'The host merged it into your branch: its code is in your worktree.' : `Its code is in the workspace ${input.chain.cwd}, not in your worktree: the host could not merge it into your branch${input.broughtIn ? ` (${input.broughtIn})` : ''}. Read it there; if your features cannot be built without it, say so with a blocker (who: model) instead of merging yourself.`}`]
}

/**
 * GitHub #123: a group the head's own features depend on could not be merged.
 * @param {{ chainId: string, reason: string, features: Array<object> }} input - why, and the features that wait.
 * @returns {string} the notice.
 */
export function renderGroupsNotMergedNotice(input) {
  return [
    '<relay_groups_not_merged>',
    `Chain ${input.chainId}: the plugin could not merge ${input.reason}.`,
    `${input.features.map(feature => feature.id).join(', ')} need that code in the workspace. Clear what stands in the way; the plugin tries again each time you go idle.`,
    '</relay_groups_not_merged>',
  ].join('\n')
}

/**
 * UI11: nudge a delegated worker that stopped while it still owns open features.
 * @param {{ truthDir: string, features: Array<object> }} input - the worker's open features.
 * @returns {string} the worker continue prompt.
 */
export function renderWorkerContinuePrompt(input) {
  const paths = truthPaths({ truthDir: input.truthDir })
  return [
    '<relay_worker_continue>',
    ...continuityLines(input.chain),
    `You stopped while these delegated features are still open: ${input.features.map(feature => feature.id).join(', ')}.`,
    'A background task or subagent you were waiting for may have ended with the earlier session process; check its output or start it again.',
    `Read the last ~80 lines of ${paths.progress} (relay_recall for anything older), continue the next open feature, and record its evidence. Run its own verify and the tests of what you changed, not the full suite: that runs at the finish. If you are blocked, record the blocker with relay_checkpoint.`,
    ...rulingLines(input.rulings),
    '</relay_worker_continue>',
  ].join('\n')
}

/**
 * OPT8: group branches that would conflict when merged, found while the groups still work.
 * @param {{ chainId: string, conflicts: Array<{ between: Array<string>, files: Array<string> }> }} input - the conflicts.
 * @returns {string} the notice.
 */
export function renderEarlyConflictNotice(input) {
  return [
    '<relay_conflict_early>',
    `Chain ${input.chainId}: the plugin tried the merges this cluster ends with. These would conflict now (HEAD is the workspace):`,
    ...input.conflicts.map(item => `- ${item.between.join(' with ')}: ${item.files.join(', ')}${item.known > 0 ? ` (and ${item.known} you were told of)` : ''}`),
    'What you can do now: give one of the two the file whole, when only one needs it, and tell the workers which (relay_control continue with a note; a',
    '  note to one at work waits for its turn to end). Otherwise let both go on: a worker cannot run `git merge` in its sandbox, so you settle the',
    '  conflict in the workspace when the plugin reports it at the merge.',
    'Record which way in decisions.md. You are told again only when more files conflict.',
    '</relay_conflict_early>',
  ].join('\n')
}

/**
 * #121 M1: verify commands whose trial run before the work was stopped at its time limit: nothing is known of them yet.
 * @param {{ chainId: string, limitSeconds: number, fullSeconds: number, entries: Array<{ command: string, ids: Array<string>, last: string }> }} input - the commands.
 * @returns {string} the notice.
 */
export function renderTrialTimedOutNotice(input) {
  return [
    '<relay_verify_trial_timed_out>',
    `Chain ${input.chainId}: the plugin tries each verify command once before the work. These had not ended after ${input.limitSeconds} s and were stopped, so whether they already pass is not known:`,
    ...input.entries.map(entry => `- ${entry.ids.join(', ')}: ${entry.command}${entry.last === '' ? ' (it printed nothing)' : ` (last output: ${entry.last})`}`),
    `Slow is fine: the real run has ${input.fullSeconds} s. A command that hangs (on a server, a database or input that never comes) costs all of that each time:`,
    'see from its last output which it is, and settle a hang before you pass the feature (another command goes in relay_checkpoint features[].verify, without passes).',
    '</relay_verify_trial_timed_out>',
  ].join('\n')
}

/**
 * OPT6: verify commands that already exit 0 before their features are built.
 * @param {{ chainId: string, entries: Array<{ command: string, ids: Array<string> }> }} input - the green commands.
 * @returns {string} the notice.
 */
export function renderGreenBeforeWorkNotice(input) {
  return [
    '<relay_verify_green_before_work>',
    `Chain ${input.chainId}: the plugin ran the verify commands a human just approved, before their features are built. These already exit 0:`,
    ...input.entries.map(entry => `- ${entry.ids.join(', ')}: ${entry.command}`),
    'A command that passes without the feature cannot prove it; the panel shows the human which ones these are.',
    'Propose a stricter command for each (relay_checkpoint features[].verify, without passes): one that fails until the feature works.',
    'If one of these features was already built before the approval, say so in its notes; the human weighs it.',
    '</relay_verify_green_before_work>',
  ].join('\n')
}

/**
 * Ask a delegated worker to close its phase and hand its unfinished features back.
 * @param {{ truthDir: string, features: Array<object> }} input - worker wrap-up input.
 * @returns {string} the worker wrap-up prompt.
 */
export function renderWorkerWrapupPrompt(input) {
  const paths = truthPaths({ truthDir: input.truthDir })
  const ids = input.features.map(feature => feature.id).join(', ')
  return [
    '<relay_worker_wrapup>',
    'Your context is nearly full, so this worker session is closing.',
    `Once you stop, your unfinished features (${ids}) go on without you: what you were in the middle of goes back to the parent session, which splits what is left; what you did not start, or what only needs its verification, goes to a fresh session as it is.`,
    'Start no feature. Do exactly this:',
    '1. If the code of the feature you are on is written and only its verification or commit is missing, finish that one now: report it with passes=true (in a worktree group the host commits what passed; elsewhere commit it first). Write no more code for it unless its verify command fails on something small. Stop at once if <relay_worker_stop> arrives.',
    `2. Commit what is finished (in a worktree group the host commits what passed). Report with relay_checkpoint note (appended to ${paths.progress}) what is done, what is left uncommitted, and the exact next command.`,
    '3. Call relay_checkpoint with returning: { notStarted: [ids you changed no code for], onlyVerify: [ids whose code is written, with only the verification missing; a commit the sandbox refused does not count against it] }, from the features above that still do not pass. One you name in neither counts as half done.',
    `4. For each half-done feature, split what is left of it into parts a fresh session can finish without running out of context, each with a verify command that proves it and one acceptance item. Put them in the same note under "Remaining parts of <feature id>".`,
    `5. Hand in traps that cost you time with relay_checkpoint traps, with the command or syntax that bit.${input.group === undefined ? '' : ` Hand in what the next sessions of group ${input.group} must keep to (interfaces, names, trade-offs) with relay_checkpoint decisions, in one entry that starts with the line "## Conventions of group ${input.group}".`}`,
    '6. Stop.',
    '</relay_worker_wrapup>',
  ].join('\n')
}

/** GitHub #126: a worker that is finishing its last feature after the wrap-up reached the hand-off line. */
export function renderWorkerStopNotice() {
  return [
    '<relay_worker_stop>',
    'Your context is full. Stop finishing the feature now: commit what there is, do steps 2 to 5 of the wrap-up in as few words as possible, and stop.',
    '</relay_worker_stop>',
  ].join('\n')
}

/**
 * K51: the notice the chain's current session gets when a worker ran out of context before finishing its features:
 * it splits what is left instead of a fresh worker redoing the same features (and running out the same way).
 * @param {{ chainId: string, truthDir: string, sessionId: string, features: Array<{ id: string, returns: number }> }} input - the return.
 * @returns {string} the notice text.
 */
export function renderWorkerReturnedNotice(input) {
  const paths = truthPaths({ truthDir: input.truthDir })
  const inLine = input.inLine ?? []
  return [
    '<relay_worker_returned>',
    `Worker ${input.sessionId} of chain ${input.chainId} ran out of context before finishing: ${input.features.map(feature => (feature.returns > 1 ? `${feature.id} (returned ${feature.returns} times)` : feature.id)).join(', ')}.`,
    `Its notes on what is done, and the parts it proposes for what is left ("Remaining parts of <feature id>"), are at the end of ${paths.progress}.`,
    ...(inLine.length === 0 ? [] : [`${inLine.join(', ')} went back in line as they were (not started, or only to be verified): they are not yours, and open by themselves once you have delegated or finished the ones above.`]),
    'Do not hand these features out again unchanged: a fresh session would run out of context the same way.',
    '1. Append the parts as new features with relay_checkpoint addFeatures, each with a verify command, an acceptance item, and splitFrom set to the feature it comes from (a part of a launched group\'s feature joins that group, and is worked in its worktree when it has one).',
    `2. Delegate the parts with relay_spawn, about ${input.size ?? 3} ordinary features a call at most, in several calls: one worker at a time works in a group, so the later ones wait in line and open by themselves, before the group's other batches. Or do a small one yourself unless it belongs to a worktree group. The original feature stays open until its own verify command passes: delegate it together with its last part.`,
    '</relay_worker_returned>',
  ].join('\n')
}

/**
 * GitHub #98: a human overturned rulings a session made on its own.
 * @param {{ chainId: string, rulings: Array<{ id: string, summary: string }>, note: string }} input - what was overturned.
 * @returns {string} the notice text.
 */
export function renderRulingsOverturnedNotice(input) {
  return [
    '<relay_rulings_overturned>',
    `Chain ${input.chainId}: a human overturned ${input.rulings.length === 1 ? 'this ruling' : 'these rulings'}:`,
    ...input.rulings.map(ruling => `- ${ruling.id}: ${ruling.summary}`),
    `What they want instead: ${input.note}`,
    'Rework what those rulings decided by that note (add a feature with addFeatures, or reopen the features they touched), and log what you change in decisions.md. If the note leaves a choice open, decide it and record it as a new ruling.',
    '</relay_rulings_overturned>',
  ].join('\n')
}

/**
 * GitHub #96: a pass held on other sessions' uncommitted work was run again once those files changed.
 * @param {{ chainId: string, featureId: string, files: string[], passed: boolean, reason?: string }} input - the outcome.
 * @returns {string} the notice text.
 */
export function renderHeldPassNotice(input) {
  return input.passed
    ? [
        '<relay_held_pass>',
        `Chain ${input.chainId}: the files of other sessions that failed the verify of ${input.featureId} changed (${input.files.slice(0, 5).join(', ')}); the plugin ran it again and it passed: ${input.featureId} is recorded as passing, with the report you gave.`,
        '</relay_held_pass>',
      ].join('\n')
    : [
        '<relay_held_pass>',
        `Chain ${input.chainId}: the files of other sessions that failed the verify of ${input.featureId} changed (${input.files.slice(0, 5).join(', ')}); the plugin ran it again and it did not pass: ${input.reason ?? ''}`,
        `${input.featureId} stays not passing: look at the output, fix what is yours, and report it again.`,
        '</relay_held_pass>',
      ].join('\n')
}

/**
 * GitHub #95: a delegation that waited for a background session place opened, or could not open.
 * @param {{ chainId: string, sessionId?: string, features: Array<string>, reason?: string }} input - the outcome.
 * @returns {string} the notice text.
 */
export function renderQueuedDelegationNotice(input) {
  return typeof input.sessionId === 'string'
    ? [
        '<relay_delegation_opened>',
        `Chain ${input.chainId}: the delegation that waited for a background session place opened: worker ${input.sessionId} works on ${input.features.join(', ')}.`,
        'Treat its reports like any worker\'s.',
        '</relay_delegation_opened>',
      ].join('\n')
    : [
        '<relay_delegation_not_opened>',
        `Chain ${input.chainId}: the delegation of ${input.features.join(', ')} that waited for a background session place could not open: ${input.reason ?? 'unknown error'}.`,
        'Those features are yours again: delegate them again, or work on them yourself.',
        '</relay_delegation_not_opened>',
      ].join('\n')
}

/**
 * Short notice for the planning session when waiting groups were opened later.
 * @param {{ chainId: string, groups: Array<{ id: string, sessionId: string, features: Array<string> }> }} input - opened groups.
 * @returns {string} the notice text.
 */
export function renderClusterGroupOpenedNotice(input) {
  return [
    '<relay_cluster_group_opened>',
    `Chain ${input.chainId}: their dependencies now pass, so waiting groups were opened:`,
    ...input.groups.map(group => `- ${group.sessionId} (group ${group.id}): ${group.features.join(', ')}${group.batches > 1 ? ` — in ${group.batches} batches: this session has the first, the plugin opens the others one after the other` : ''}`),
    'Treat their reports like the other workers\': the plugin verified each pass; check that the change fits the plan.',
    '</relay_cluster_group_opened>',
  ].join('\n')
}

/**
 * GitHub #86: notice to a cluster head that a worktree group is ready to open but the workspace has uncommitted
 * changes to tracked files, which its worktree (cut from HEAD) would miss.
 * @param {{ chainId: string, group: { id: string, features: Array<string> }, files: Array<string> }} input
 * @returns {string} the notice text.
 */
export function renderGroupWaitsCleanNotice(input) {
  const named = input.files.slice(0, 10).join(', ') + (input.files.length > 10 ? ` and ${input.files.length - 10} more` : '')
  return [
    '<relay_group_waits_for_commit>',
    `Chain ${input.chainId}: group ${input.group.id} (${input.group.features.join(', ')}) is ready to open in its own worktree, but the workspace has uncommitted changes to what it starts from (a file not added yet counts): ${named}.`,
    'Its worktree starts from HEAD and would miss them. Commit the finished ones (or stash what is half done) when the work in progress allows; the group opens by itself within a minute after the workspace is clean.',
    'Do not take its features: they belong to the group.',
    '</relay_group_waits_for_commit>',
  ].join('\n')
}

/**
 * GitHub #86: notice to a cluster head that waiting groups could not open; their features are its own now.
 * @param {{ chainId: string, groups: Array<{ id: string, features: Array<string>, reason: string }> }} input
 * @returns {string} the notice text.
 */
export function renderClusterGroupFailedNotice(input) {
  return [
    '<relay_cluster_group_not_opened>',
    `Chain ${input.chainId}: these launch groups could not be opened, so no worker owns their features:`,
    ...input.groups.map(group => `- group ${group.id} (${group.features.join(', ')}): ${group.reason}`),
    'Those features are yours now: delegate them with relay_spawn or work them yourself. Once the cause is fixed, a human can reopen the group from the relay panel instead, as long as none of its features was delegated or passed meanwhile.',
    '</relay_cluster_group_not_opened>',
  ].join('\n')
}

/**
 * Notice to a cluster head when a worker got features passing.
 * It only points at the report: the plugin already ran the verify commands, the head
 * still owns whether the change fits the plan.
 * @param {{
 *   chainId: string,
 *   truthDir: string,
 *   workerSessionId: string,
 *   passed: Array<{ id: string, title?: string, coverage?: string|null }>,
 *   remaining: Array<string>,
 *   total: number,
 * }} input - worker report.
 * @returns {string} the notice text.
 */
export function renderWorkerReportNotice(input) {
  const paths = truthPaths({ truthDir: input.truthDir })
  const passed = input.passed ?? []
  const remaining = input.remaining ?? []
  return [
    '<relay_worker_report>',
    `Worker ${input.workerSessionId} reports features passing in chain ${input.chainId}:`,
    ...passed.map(feature => `- ${feature.id}${feature.title ? ` — ${feature.title}` : ''}${feature.coverage ? ` (coverage ${feature.coverage})` : ''}`),
    remaining.length === 0
      ? 'That worker has no unfinished features left.'
      : `Its unfinished features: ${remaining.join(', ')} (${input.total - remaining.length}/${input.total} passed).`,
    '',
    'The plugin ran each feature\'s verify command before accepting the pass; check that the change fits the plan.',
    `Check the other workers with relay_status, ${paths.features}, or the overview page of the relay panel.`,
    '</relay_worker_report>',
  ].join('\n')
}

/**
 * #120 1.3: problems a worker or a reviewer reported outside its own work, for the head to verify.
 * @param {{ chainId: string, problems: Array<{ id: string, what: string, where: string, evidence: string, role: string, by: string }> }} input - the problems.
 * @returns {string} the notice text.
 */
export function renderProblemsNotice(input) {
  const who = problem => ({ worker: 'worker', 'feature-review': 'feature review', 'mapping-review': 'mapping review', 'review-part': 'final review (part)', review: 'final review', human: 'a human' })[problem.role] ?? problem.role
  return [
    '<relay_problems>',
    `Chain ${input.chainId}: ${input.problems.length === 1 ? 'a problem was' : `${input.problems.length} problems were`} reported outside the work at hand, waiting for you to verify:`,
    ...input.problems.flatMap(problem => [
      `- ${problem.id} (reported by ${who(problem)}${problem.role === 'human' ? '' : ` ${problem.by}`}): ${problem.what}`,
      ...(problem.where ? [`  where: ${problem.where}`] : []),
      ...(problem.evidence ? [`  evidence: ${problem.evidence}`] : []),
    ]),
    'Verify each before you start the next feature: read the place it names, then decide it with relay_checkpoint problemDecisions [{ id, verdict, ... }]:',
    '- not_real, with reason: what you looked at that shows it is not real;',
    '- feature, with feature: the feature of this chain that fixes it (one not passed yet, or one you add with addFeatures in the same checkpoint);',
    '- elsewhere, with ref: the to-do or issue number it is tracked under.',
    '</relay_problems>',
  ].join('\n')
}

const failuresText = input => `${input.reviews} review send-back${input.reviews === 1 ? '' : 's'} and ${input.verifies} failed verify run${input.verifies === 1 ? '' : 's'} in a row`

/**
 * #120 2.2: a feature reached the failure limit: the head replans it before it is passed or delegated again.
 * @param {{ chainId: string, featureId: string, reviews: number, verifies: number, replans: number, max: number, cause: string, reclaimedFrom?: string }} input - the counts.
 * @returns {string} the notice.
 */
export function renderReplanNotice(input) {
  return [
    '<relay_replan>',
    `Chain ${input.chainId}: ${input.featureId} reached the limit (${input.max}) with ${failuresText(input)}${input.replans > 0 ? `, after ${input.replans} replan${input.replans === 1 ? '' : 's'}` : ''}.${input.reclaimedFrom === undefined ? '' : ` It was taken back from worker ${input.reclaimedFrom}.`}`,
    `Last cause: ${input.cause.slice(0, 1500)}`,
    // #120 2.3: replanned twice already: the human decides.
    ...(input.ask === true ? [
      `It was replanned ${input.replans} times already, so it is not replanned again: the plugin asks the human what to do with it (the chain's blocker; it waits behind any other blocker). You are told their pick. Until then it is not passed, delegated or replanned, and you cannot clear that blocker: go on with the other features.`,
    ] : [
      `Until it is replanned, passing it (passes=true) and delegating it (relay_spawn) are refused (replan_required). Sending the same work again is not a replan: find why it kept failing (an acceptance item that is unclear, a feature too big for one session, a cause outside it), then either`,
      `- relay_checkpoint replan [{ id: "${input.featureId}", cause: "why it kept failing", change: "what is done differently now" }] (in a checkpoint that does not pass it), or`,
      `- split it: addFeatures entries with splitFrom "${input.featureId}" and a reason.`,
      'Either one starts its counts again and is logged in decisions.md.',
    ]),
    '</relay_replan>',
  ].join('\n')
}

/**
 * #120 2.2: tell a worker that one of its features was taken back for a replan.
 * @param {{ chainId: string, featureId: string, reviews: number, verifies: number, cause: string }} input - the counts.
 * @returns {string} the notice.
 */
export function renderReplanReclaimNotice(input) {
  return [
    '<relay_reclaimed>',
    `Chain ${input.chainId} took back ${input.featureId} after ${failuresText(input)}, for the head to replan. Last cause: ${input.cause.slice(0, 600)}`,
    `Stop working on ${input.featureId}: hand in what you learned about why it failed with relay_checkpoint note and traps, then go on with your other features. If none is left, stop.`,
    '</relay_reclaimed>',
  ].join('\n')
}

/**
 * Notice for a worker whose delegated features were taken back by the parent.
 * @param {{ chainId: string, features: Array<string> }} input - reclaim input.
 * @returns {string} the reclaim notice.
 */
export function renderReclaimNotice(input) {
  return [
    '<relay_reclaimed>',
    `The chain ${input.chainId} took back these features: ${input.features.join(', ')}.`,
    'Stop working on them; hand in anything the next session needs with relay_checkpoint note and traps, then stop.',
    '</relay_reclaimed>',
  ].join('\n')
}

/**
 * Opening notice left inside the review session itself.
 * The reviewer window appears out of nowhere in the session list, so the first
 * thing it shows should say what it is and who closes the chain out.
 * @param {{ chainId: string, title: string, round: number }} input - notice input.
 * @returns {string} the notice text.
 */
export function renderReviewNotice(input) {
  return [
    '<relay_review_notice>',
    input.part === undefined
      ? `这是长任务链「${input.title}」的第 ${input.round} 轮独立评审会话（只读，不会改代码）。`
      : `这是长任务链「${input.title}」第 ${input.round} 轮整体评审的第 ${input.part}/${input.of} 段（只读，不会改代码；只判分到这一段的功能）。`,
    '审查结论会自动写回链；通过之后还要在接力面板里由人签核，链才算完成。',
    `Read-only review session for relay chain ${input.chainId}, round ${input.round}. The verdict goes back to the chain; a human signs it off in the relay panel.`,
    '</relay_review_notice>',
  ].join('\n')
}
