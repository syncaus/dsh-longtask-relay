// N09: the file work the plugin does per session event of a chain head at work. The review's script (r24-cost): a
// head whose model answers every step with relay_status after 250 ms, 30 features open, 12 seconds counted; every
// node:fs call whose stack passes through the plugin's own code (index.js, lib/) is counted. 1.14.2 did 13.6 calls per
// event; 1.15.0 did 21.7 (noteModel located the chain from disk on every event; every step boundary of the head
// synced the workers' goals, reading the chain and its list again).
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { frozenChain } from '../chain-kit.mjs'
import { feature } from '../lib.mjs'

export const sources = ['N09']
export const config = { requireCommandApproval: false, featureReview: false, goalRoundsPerHandoff: 200 }
export const timeout = 120

const LIMIT = 13.6
const NAMES = ['readFileSync', 'statSync', 'lstatSync', 'existsSync', 'openSync', 'readdirSync', 'writeFileSync', 'renameSync', 'fsyncSync', 'appendFileSync', 'readSync', 'realpathSync', 'mkdirSync', 'closeSync']
// The plugin as the host loaded it: <modules>/dsh-longtask-relay/{index.js,lib/...}; this file and the driver are not it.
const PLUGIN_FRAME = /[\\/]dsh-longtask-relay[\\/](?:index\.js|lib[\\/])/

export default async (kit) => {
  const { model, waitFor, check, log, sleep } = kit
  const features = Array.from({ length: 30 }, (_, at) => feature(`F${String(at + 1).padStart(3, '0')}`, { verify: 'node -e "process.exit(1)"' }))
  const { agent } = await frozenChain(kit, features)

  let counting = false
  let depth = 0
  let calls = 0
  const where = new Map()
  const originals = {}
  for (const name of NAMES) {
    const original = fs[name]
    originals[name] = original
    const wrapped = function wrapped(...args) {
      if (!counting || depth > 0) return original.apply(this, args)
      const limit = Error.stackTraceLimit
      Error.stackTraceLimit = 40
      const stack = new Error('x').stack
      Error.stackTraceLimit = limit
      if (!PLUGIN_FRAME.test(stack)) return original.apply(this, args)
      depth += 1
      try {
        return original.apply(this, args)
      } finally {
        depth -= 1
        calls += 1
        const frames = stack.split('\n').filter(line => PLUGIN_FRAME.test(line)).map(line => /at (?:async )?([\w.<>]+)/.exec(line)?.[1] ?? '?')
        const key = `${name} ${frames.filter(frame => !/^(ChainStore|TruthGuard|readJson|file|Object|new)/.test(frame)).slice(0, 2).join(' < ')}`
        where.set(key, (where.get(key) ?? 0) + 1)
      }
    }
    Object.assign(wrapped, original)
    fs[name] = wrapped
  }
  syncBuiltinESMExports()

  let events = 0
  kit.ctx.on('session/event', (session) => { if (counting && session.id === agent.id) events += 1 })
  let steps = 0
  model.fallback = () => { steps += 1; return { tool: 'relay_status', input: {}, delay: 250 } }
  try {
    await kit.say(agent.id, 'work on the features')
    check(await waitFor(() => steps >= 3, 'the head at work', 15000), 'the head is at work')
    counting = true
    await sleep(12_000)
    counting = false
  } finally {
    for (const name of NAMES) fs[name] = originals[name]
    syncBuiltinESMExports()
    model.fallback = () => ({ text: 'ok, nothing more to do in this turn.', delay: 2500 })
  }
  const perEvent = events > 0 ? calls / events : Infinity
  log(`12 s, ${steps} model steps, ${events} session events; plugin file calls ${calls} (${perEvent.toFixed(1)} per event)`)
  for (const [key, count] of [...where].sort((a, b) => b[1] - a[1]).slice(0, 12)) log(String(count).padStart(6), key)
  check(events >= 100, 'the head produced enough session events to measure', { events })
  check(calls > 0, 'the plugin\'s file calls were counted', { calls })
  check(perEvent <= LIMIT, `the plugin does no more than ${LIMIT} file calls per session event (1.14.2)`, { calls, events, perEvent: Number(perEvent.toFixed(2)) })
  await waitFor(() => agent.status === 'idle', 'the head idles', 20000)
}
