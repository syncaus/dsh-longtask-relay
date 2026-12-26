// #3: as group-open-crash, but the host stops before it wrote the new worker's session down, so after the restart DSH
// answers session/not-found for it. The launch opens a new worker in the same worktree, which passes the feature.
// (1.17.2: the group kept the session nobody has, and a person was asked to clear a blocker that came back.)
import { openCrash } from './group-open-crash.mjs'

export { config, timeout } from './group-open-crash.mjs'
export const sources = ['M23']
export const phases = openCrash(true)
