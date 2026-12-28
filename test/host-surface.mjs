// What DSH 0.4.0-rc.1 really offers the plugin, read from the host's sources (see readHostMethods).
// The fake host in ./host.mjs offers exactly these, so a call the real host does not have fails in tests too.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** GoalService (dsh-goal/src/index.ts): its public methods. */
export const GOAL_METHODS = Object.freeze(['get', 'disarm', 'create', 'edit', 'pause', 'resume', 'complete', 'block', 'clear', 'remoteExportCreate'])

/** The session controller (dsh-api-session-controller/src/index.ts, SessionController): the methods a plugin can call. */
export const SESSION_CONTROLLER_METHODS = Object.freeze([
  'resolveAgent', 'list', 'searchStream', 'create', 'selectModel', 'rename', 'fork', 'forkSession', 'prompt', 'attachment', 'updateQueue', 'resumeQueue', 'cancel',
  'events', 'observeEvent', 'observeProjections', 'state', 'observeState', 'wait', 'follow', 'projections', 'control',
])

/** Agent (dsh-agent-loop/src/agent.ts): its methods. */
export const AGENT_METHODS = Object.freeze(['cancel', 'whenIdle', 'wake', 'runMaintenance', 'send', 'followup', 'steer', 'inject'])

/** Agent: its other members. */
export const AGENT_FIELDS = Object.freeze(['id', 'options', 'session', 'model', 'inbox', 'status', 'ctx'])

/** Names older plugin code reached for that this host does not have, per service. */
export const ABSENT = Object.freeze({
  goals: ['reserve'],
  sessionController: ['busy', 'retire', 'discard', 'capacityRefusal', 'adopt', 'handoffReadiness', 'foreground'],
  agent: ['hasWork', 'waiting', 'background', 'say', 'lingeringTasks', 'retire'],
})

/** Where the host's packages are, when one is installed (DSH_LIVE_HOST, see test/live). */
export function hostPackages(root = process.env.DSH_LIVE_HOST) {
  if (typeof root !== 'string' || root.length === 0) return undefined
  const dir = join(root, 'node_modules', '@deepseek-ai')
  return existsSync(join(dir, 'dsh-goal', 'src', 'index.ts')) ? dir : undefined
}

const METHOD = /^ {2}(?:@\w+\([^)]*\)\s*)?(?:public\s+)?(?:async\s+)?\*?(?!constructor\b|if\b|for\b|while\b|switch\b|return\b|catch\b)([a-zA-Z_]\w*)\s*(?:<[^>]*>)?\(/

/**
 * Method names defined at class-member indentation in some TypeScript sources, private and protected left out.
 * @param {string[]} files - source files.
 * @returns {Set<string>}
 */
export function readMethods(files) {
  const names = new Set()
  for (const file of files) {
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (/^ {2}(private|protected|static|#)/.test(line)) continue
      const match = METHOD.exec(line)
      if (match !== null) names.add(match[1])
    }
  }
  return names
}

/**
 * The installed host's methods for the three services the fake host stands in for.
 * @param {string} dir - from {@link hostPackages}.
 * @returns {{ goals: Set<string>, sessionController: Set<string>, agent: Set<string> }}
 */
export function readHostMethods(dir) {
  return {
    goals: readMethods([join(dir, 'dsh-goal', 'src', 'index.ts')]),
    sessionController: readMethods([join(dir, 'dsh-api-session-controller', 'src', 'index.ts')]),
    agent: readMethods([join(dir, 'dsh-agent-loop', 'src', 'agent.ts')]),
  }
}
