/**
 * OPT27: every place a chain's status changes, in one table. The engine still sets `record.status` where the
 * decision is made; test/chain-states.test.mjs reads lib/engine*.js and fails when a method sets a status this
 * table does not list, or the table lists one no method sets any more. Statuses: lib/chain-store.js CHAIN_STATUSES.
 *
 * Each entry: the method (on RelayEngine) → the statuses it can set, and when.
 */
export const CHAIN_TRANSITIONS = {
  beginChain: { to: ['planning', 'initializing'], when: 'a new chain: planning for a cluster, initializing otherwise' },
  freezeFeatures: { to: ['active'], when: 'the first checkpoint freezes the feature list' },
  checkpoint: { to: ['paused'], when: 'a session reports blocked=true (a planning chain keeps its status and only notes it)' },
  recordBlocker: { to: ['active', 'paused'], when: 'an external blocker pauses the chain (pauseOnExternalBlocker; not planning, reviewing or awaiting_acceptance); a session clearing its blocker (blocker=null) lifts the pause that blocker made' },
  clearBlocker: { to: ['active'], when: 'a human clears the blocker that paused the chain' },
  setPaused: { to: ['paused', 'active'], when: 'a human pauses or resumes the chain in the pane' },
  settleReviewed: { to: ['awaiting_acceptance'], when: '#120 3.1: the review passed (or found only uncovered requirements, or could not open) and the final run after it passed, or the code is the one a review already passed: to a human' },
  requestReview: { to: ['reviewing'], when: 'a finish hands the delivery to the independent review' },
  settleUnreviewed: { to: ['awaiting_acceptance'], when: 'every verify command passed again with no review (off, or the review budget is spent): to a human' },
  completeChain: { to: ['done'], when: 'accepted: by a human, or by itself when no human sign-off is required' },
  startReview: { to: ['paused'], when: 'opening the review failed (when no session can be opened at all, the final run goes on as after a review: continueFinish)' },
  concludeReview: { to: ['active'], when: 'the final review sent features back (active); passed or with uncovered requirements only, the chain stays reviewing for the final run (#120 3.1); split in parts (GitHub #94), once every part and the main reviewer answered' },
  runFinishAfterReview: { to: ['active'], when: '#120 3.1 (continueFinish): the final run after the review did not pass: back to work, what failed reopened' },
  failSplitReview: { to: ['paused'], when: 'a final review could not be started or concluded, or a reviewer stopped without a verdict (aborted by its parent, say), or the budget of the chain ran out: review-failed, for the panel to run it again' },
  rejectChain: { to: ['active'], when: 'a human sends the delivery back' },
  restartReview: { to: ['reviewing'], when: 'a human retries a review that could not start' },
  launchCluster: { to: ['active'], when: 'a human launches the planned cluster' },
  raiseHandoffLimit: { to: ['active'], when: 'a human raises the handoff limit of a chain paused by it' },
  reconcilePendingHandoff: { to: ['active'], when: 'a handoff that relayd lost track of turns out to have reached its new session' },
  handoff: { to: ['active', 'paused'], when: 'the new session took over (active); the handoff limit is reached, or the handoff failed (paused)' },
}
