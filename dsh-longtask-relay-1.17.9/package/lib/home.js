/**
 * The host-side home of the running installation.
 *
 * Seals, audit copies, and the chain indexes live under it, outside the
 * workspace, so every store that keeps host state resolves it the same way.
 */
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/**
 * The profile's DSH home directory, resolved as the host's resolveDshHome (@deepseek-ai/dsh-home-paths) does it:
 * a blank DSH_HOME counts as unset, a leading `~`, `~/` or `~\` is the user's home, and the result is absolute.
 * Review of 1.15.0 (L10): `~/.dsh-x` was taken as a folder named `~` under the current directory.
 * @returns {string} absolute directory.
 */
export function dshHome() {
  const configured = process.env.DSH_HOME
  if (typeof configured !== 'string' || configured.trim().length === 0) return join(homedir(), '.dsh')
  if (configured === '~') return homedir()
  if (configured.startsWith('~/') || configured.startsWith('~\\')) return resolve(join(homedir(), configured.slice(2)))
  return resolve(configured)
}

/**
 * The relay's host-side home: `DSH_HOME/longtask-relay`, preserving the layout
 * the DSH plugin has always used for seals, audits and chain indexes.
 * @returns {string} absolute directory.
 */
export function relayHome() {
  return join(dshHome(), 'longtask-relay')
}
