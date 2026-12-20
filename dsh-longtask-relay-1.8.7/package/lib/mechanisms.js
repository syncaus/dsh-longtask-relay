/**
 * OPT26: the mechanisms that make up for what a model is assumed not to do on its own. Each states that assumption,
 * the setting that turns it off (null: always on, no switch to measure it with), and the benchmark evidence for it.
 * Re-judge the list when the main model changes, or each quarter: run the benchmark with the switches off
 * (`node bench/run.mjs matrix <switch,...>`), and a mechanism the evidence does not support goes default off for one
 * period, then away. test/mechanisms.test.mjs keeps every switch and default here equal to lib/config.js.
 * Evidence stays 'none yet' until the first paid benchmark run (台账 OPT12).
 */
export const MECHANISMS = [
  { id: 'pressure-handoff', assumes: 'a session does not notice its own context running out and hand over in time', switch: 'autoHandoff', default: true, evidence: 'none yet' },
  { id: 'plugin-verify', assumes: 'a session reports a feature done without running its check, or misreads the result', switch: 'pluginVerify', default: true, evidence: 'none yet' },
  { id: 'strong-evidence', assumes: 'a session passes a feature on evidence that holds no command result', switch: 'requireStrongEvidence', default: true, evidence: 'none yet' },
  { id: 'acceptance-items', assumes: 'a feature drifts from what was asked while it is built, unless what it must do is fixed first', switch: 'requireAcceptance', default: true, evidence: 'none yet' },
  { id: 'feature-review', assumes: 'a builder does not catch where its own feature misses the design', switch: 'featureReview', default: true, evidence: 'none yet' },
  { id: 'final-review', assumes: 'the delivery as a whole misses requirements no single feature covers', switch: 'independentReview', default: true, evidence: 'none yet' },
  { id: 'human-coverage', assumes: 'a session calls partial coverage good enough', switch: 'requireHumanAcceptedCoverage', default: true, evidence: 'none yet' },
  { id: 'auto-continue', assumes: 'a session stops before the work is done and waits to be told to go on', switch: 'autoContinue', default: false, evidence: 'none yet' },
  { id: 'coverage-cap', assumes: 'a session proves a feature with a script that does not touch the code', switch: null, default: true, evidence: 'none yet' },
  { id: 'baseline-verify', assumes: 'a verify command that already passes before the work proves nothing about it', switch: null, default: true, evidence: 'none yet' },
  { id: 'upkeep-run', assumes: 'a session skips or misreports statusCheck and verifyFast at the wrap-up', switch: null, default: true, evidence: 'none yet' },
  { id: 'handoff-completeness', assumes: 'a handoff brief leaves out the next action or how to verify', switch: null, default: true, evidence: 'none yet' },
  { id: 'guard-files', assumes: 'a builder loosens its own tests or verify scripts to pass, and a reviewer reading the diff misses it', switch: null, default: true, evidence: 'none yet' },
  { id: 'continue-backoff', assumes: 'a session that keeps stopping without progress burns rounds when woken at once', switch: null, default: true, evidence: 'none yet' },
]
