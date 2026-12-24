/**
 * claude-relay (L28): the write fence of this process.
 * A relayd that lost its lock has a successor writing the same files; until it exits it must not write
 * chain state, seals, fingerprints, approval rules or the config. Every writer of shared state calls
 * `assertWritable` first. The fence is per process: one relayd runs in a process, and a relayd that
 * starts in it again (tests do) owns the state anew.
 */

let fenced = false

/** Stop every later write of shared state in this process. */
export function fenceWrites() {
  fenced = true
}

/** A relayd starting in this process owns the state again. */
export function liftFence() {
  fenced = false
}

/** Whether the fence is up. */
export function writesFenced() {
  return fenced
}

/**
 * Throw when the fence is up.
 * @param {string} what - what was about to be written, for the error.
 */
export function assertWritable(what) {
  if (fenced) throw new Error(`the relay engine lost its lock; not writing ${what}`)
}
