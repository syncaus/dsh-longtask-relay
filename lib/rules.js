/**
 * OPT23: the rules the prompts and the relay-chain skill share, written once.
 * The prompts render them with the chain's paths; scripts/gen-skill.mjs renders them into
 * skills/relay-chain/SKILL.md with the bare file names, and test/skill-sync.test.mjs keeps the two equal.
 */

/**
 * The wrap-up steps.
 * @param {{ progress: string, decisions: string, plan: string, traps: string, handoff: string, history: string }} paths - file names to show.
 * @param {{ upkeep?: Array<string>|null, upkeepSelf?: Array<string>, commitTruth?: boolean|null }} options - what the plugin runs itself
 *   (null: the skill, which describes both cases), and whether the truth source is committed (null: both cases).
 * @returns {Array<string>} the steps, without numbers; continuation lines are indented three spaces.
 */
export function wrapupSteps(paths, options = {}) {
  const upkeep = options.upkeep
  const self = options.upkeepSelf ?? []
  const check = upkeep === null || upkeep === undefined
    ? null
    : upkeep.length > 0
      ? `The plugin is running ${upkeep.join(' and ')} now; it appends the tails to ${paths.progress} and sends them to you.${self.length > 0 ? ` Run ${self.join(' and ')} yourself (not approved for the plugin yet) and paste its tail there too.` : ''}\n`
        + '   If a count there disagrees with them, fix that line in PROGRESS.md — the command wins, the prose is wrong.'
      : `Run the project's statusCheck and verifyFast commands once and paste the tail of both outputs\n`
        + `   (the counts and the failure lines, not the whole log) into ${paths.progress}. If a count there\n`
        + '   disagrees with statusCheck, fix that line in PROGRESS.md — the command wins, the prose is wrong.'
  const commit = options.commitTruth === false
    ? 'Do not commit; record the truth-source sha256 in PROGRESS.md.'
    : options.commitTruth === true || options.commitTruth === undefined
      ? 'Commit the workspace state if it is a git repository; otherwise record the truth-source sha256 in PROGRESS.md.'
      : 'Commit the workspace state if it is a git repository; otherwise, or when the `commitTruth` setting is off, record the truth-source sha256 in PROGRESS.md instead.'
  return [
    'Finish the feature you are on, or stop at a clean boundary and record what remains.',
    (check ?? `Run statusCheck and verifyFast once and paste the tail of both outputs (the counts and the failure lines) into ${paths.progress}.\n`
      + '   Once a human approved them for the plugin, it runs them itself at the wrap-up, appends the tails and sends them to you;\n'
      + '   then only run the ones it says are not approved. Where a count in PROGRESS.md disagrees, the command wins.')
      + '\n   features.json, PLAN.md and SPEC.md are sealed: change the list only through relay_checkpoint, and\n'
      + '   propose a plan or spec change in decisions.md for a human.',
    `Rewrite ${paths.progress}: Done / In progress (exactly what remains) / Next (the next feature id) / Errors / Notes.`,
    `Append to ${paths.decisions} every decision this session made that the next one must not silently undo\n`
      + '   (a skipped item, an accepted difference, a trade-off), as "what — why — what would make it wrong".\n'
      + `   ${paths.plan} is sealed: propose a change in decisions.md; only a human changes the plan.`,
    `Append to ${paths.traps} every trap that cost real time, with the exact command or syntax.`,
    `Rewrite ${paths.handoff} (60 lines or fewer) inside a \`<!-- relay:state -->\` block: what you completed,\n`
      + '   the exact next action, the verification commands, how to reach the environment (credential variable\n'
      + '   names only), and the traps that will bite again. The plugin refuses ready=true while the block lacks the\n'
      + '   next action or the verification commands.\n'
      + `   The plugin appends this brief to ${paths.history} automatically; earlier briefs stay searchable with relay_recall.`,
    commit,
    'Do not begin another feature. Do not change the set of features except by appending discovered work.\n'
      + '   Stop the background processes you started (a dev server, a stand-in service, a watcher): they stop with your\n'
      + `   session at the handoff, and the next leg starts again what it needs (say how in ${paths.handoff}).`,
    'Then call relay_checkpoint with ready=true and a one-paragraph summary.',
  ]
}

/**
 * How the planning session groups the features of a cluster for relay_propose.
 * @returns {Array<string>} one rule per entry; continuation lines are indented two spaces.
 */
export function clusterGroupRules() {
  return [
    'features whose "files" do not overlap may go to different "shared" groups;',
    'overlapping files, or features that each need the full test suite, get "worktree" (each group builds on its own branch\n  and is merged at finish or from the relay panel);',
    'dependent features go in the same group, in order; a dependency between two different groups is refused;',
    'a feature other groups depend on sits in the same group as its dependents, or in no group: then this session does it\n  first after the launch and the groups waiting for it open automatically once it passes;',
    'a journey goes in no group unless one group holds all it passes through: this session walks it, once the plugin has merged\n  the worktree groups it depends on;',
    'features left out of every group stay with this session;',
    'every group needs a one-sentence reason;',
    'groups that change the same files: give "mergeOrder" (their titles, first in first): the plugin merges in that order, and a\n  later one takes the earlier one\'s work in on its own branch and settles the conflicts there.',
  ]
}

/**
 * GitHub #27, #123: three acceptance items found weak on real chains, as the list's author is told them (short: the planning
 * prompts are sized).
 * @returns {string} one line, indented as a continuation.
 */
export function acceptanceFloorRule() {
  return '  "Users / an admin can X": name the entry point (client, page or action) and where they see the result; an API alone is weak. "Configurable": name the floor keys that cannot be turned off, or need a higher approval to. A page "as designed" (a screenshot, its states): say where each action leads, what the user sees, what is still there on return.'
}

/**
 * GitHub #123: what a list with pages needs beside its features, for the prompts that plan it.
 * @returns {Array<string>} schema lines; continuation lines are indented two spaces.
 */
export function journeyRules() {
  return [
    '"journey" (every list with pages): one feature per kind of user, "journey":"<who>", "dependsOn":[every feature it passes through].',
    '  Its acceptance walks the pages from an account that has done nothing to the result that user sees; its verify writes nothing for',
    '  them that they do themselves. A page feature no journey passes through says why in "noJourney"; else the plugin refuses the list.',
    'For a new endpoint, field, setting, status or link parameter, say in an acceptance item or PLAN.md who writes it and who reads it',
    '  (a side not built here: where it is), and for a status what the user can do next.',
  ]
}

/**
 * H11: how a list that is not frozen yet is fixed. relay_checkpoint changes none of a written feature's structure, so a
 * refusal of the list (and the planning prompts) says where it is changed instead.
 * @param {string} featuresPath - absolute path of features.json.
 * @returns {string} one sentence.
 */
export function listEditRule(featuresPath) {
  return `The list is not frozen yet: fix it in ${featuresPath} directly with the write or edit tool; the dependsOn, noJourney, journey, keepWhole, acceptance and files of a feature already written change only there (relay_checkpoint does not take them).`
}

/**
 * #120 4.1: how large one feature may be, for the prompts that plan the list.
 * @returns {string} the rule, indented as a schema line.
 */
export function featureSizeRule() {
  return '  Size: one working session must finish a feature. 9+ acceptance items: split it (each part with its own acceptance, verify, dependsOn; "all pages" by page group), never merge items to get under; else the plugin refuses it unless "keepWhole" says why it cannot be split.'
}

/**
 * GitHub #27: the same two, as a review that judges acceptance items against their source reads them.
 * @returns {Array<string>} lines.
 */
export function acceptanceFloorChecks() {
  return [
    'Three items are weaker than their source although they look complete (GitHub #27, #123):',
    '  a requirement whose subject is a user or an admin ("users can request a copy", "an admin can ...") whose acceptance',
    '  names only an API, not the entry point (which client, page or action) and where they see the outcome;',
    '  a "configurable" requirement whose acceptance only checks that the key exists and takes effect, without naming which',
    '  keys are floors (compliance, safety) that cannot be turned off, or that need a higher approval to turn off;',
    '  a page accepted only by its looks ("built as the template", a screenshot, its loading and empty states), without where each',
    '  action leads, what the user sees then, and what is still there when they come back.',
  ]
}

/**
 * GitHub #27: the same two, as a review of the delivered code reads them.
 * @returns {Array<string>} lines.
 */
export function deliveryFloorChecks() {
  return [
    'A requirement whose subject is a user or an admin is delivered with its entry point: an API that no page, screen or',
    '  action reaches, or a request that ends at an approval with no outcome the user sees, is missing that part, not a match.',
    'A key named as a floor (not to be turned off, or only with a higher approval) that the delivered code lets anyone turn',
    '  off is a mismatch.',
    'A page is judged by what its actions do, not by its layout: follow each one in the code to where it leads, what the user sees',
    '  and what a return visit shows; an action that leads elsewhere, or a page that forgets what was submitted, is a mismatch.',
  ]
}

/**
 * What the final review decides for each feature.
 * @returns {Array<string>} one verdict per entry.
 */
export function reviewVerdicts() {
  return [
    'match: the delivered code does what the design asks for this feature, and meets every acceptance item listed under it;',
    'mismatch: it was built differently from the design (name what differs and where);',
    'missing: the code for it is absent or only stubbed.',
  ]
}

/**
 * Rules every review session works under.
 * @returns {Array<string>} one rule per entry; continuation lines are indented two spaces.
 */
export function reviewRules() {
  return [
    'Read only. Do not edit files, commit, or run commands that change the workspace; relay_diff shows what changed.',
    'Judge from the code and the design, not from PROGRESS.md or HANDOFF.md: those are the implementers\' claims.',
    'decisions.md is the implementers\' own record, not the design. A deviation written there is still a mismatch:\n  name it, quote the decision, and let the human weigh it. Only SPEC.md and PLAN.md define what was asked.',
    'Every mismatch or missing verdict needs concrete findings with file paths.',
    // GitHub #94: a verdict nobody can check was taken on trust (72 seconds for 78 features, 13 gaps found after).
    'Every match verdict needs evidence: for each acceptance item, the file and place (path:line, or path and symbol) you\n  read that meets it. A feature you did not read is not a match: read it, or say in the summary which you could not.',
    // #120 1.1: what a reviewer sees beside what it judges went into a summary nobody acted on.
    REVIEW_PROBLEMS_RULE,
  ]
}

/** #120 1.1: what a reviewer does with a problem outside what it judges. */
export const REVIEW_PROBLEMS_RULE = 'A problem you see outside what you judge (a bug elsewhere in a file you read) goes in relay_review problems\n  [{ what, where, evidence }] (where: file and function, or page or endpoint); it changes none of your verdicts on this\n  review, and the chain\'s head verifies it.'

/** #120 1.1: what a session that builds does with a problem outside its own work. */
export const WORKER_PROBLEMS_RULE = 'A problem you find outside your own work (a bug in a file you read, a broken step beside your feature) is reported with relay_checkpoint problems [{ what, where, evidence }] (where: the file and function, or the page or endpoint; evidence: what you saw, how to reproduce it). Do not fix it yourself and do not leave it only in a note or PROGRESS.md: the plugin numbers it and the chain\'s head verifies it. Reporting does not stop you; go on with your feature.'

/** R07 L26: who accepts partial coverage, said once (engine-review.js acceptReviewedCoverage; the human's side is the panel to-do). */
export const COVERAGE_ACCEPT_RULE = 'Partial coverage is accepted by its feature review or a human in the panel; smoke only by a human.'

/** #120 1.3: how the head verifies reported problems: the three ways and what each needs. */
export const HEAD_PROBLEMS_RULE = 'Problems reported on the chain (a <relay_problems> message, and openProblems in each of your checkpoint results) are yours to verify before you start the next feature: read the place each names, then decide it with relay_checkpoint problemDecisions [{ id, verdict, ... }]: not_real with reason (what you looked at that shows it is not real); feature with feature (a feature of this chain not passed yet, or one you add with addFeatures in the same checkpoint); elsewhere with ref (the to-do or issue number it is tracked under). Only the head decides; a decided problem is not decided again. A problem you find yourself outside the feature at hand is reported the same way (relay_checkpoint problems [{ what, where, evidence }]).'
