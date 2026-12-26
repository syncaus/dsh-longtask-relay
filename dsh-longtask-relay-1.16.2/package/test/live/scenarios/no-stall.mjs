// Review of 1.15.0, H16: the git around verify runs does not hold the host. The head reports 12 features passed in one
// checkpoint, then asks for the finish twice: the first final run runs every command and fails on F001 (a flag outside
// the workspace), the second (F001 passed again, nothing else changed) carries the other passes over. The host's event
// loop is measured from inside the host around each of the three: never held longer than 500 ms at once by the plugin.
// The host's own subprocess service holds the loop inside its synchronous child_process.spawn (dsh-subprocess-local
// launchWindowsJob: 400-620 ms a call on some Windows machines, a few ms on others); the plugin must run its commands
// through it, so that time is taken out of the judged figure (decided by a human, 2026-12-25) and only logged.
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { chainOf, feature, featuresOf, playChain, startChain, storeOf } from '../lib.mjs'

export const config = { requireCommandApproval: false, featureReview: false, independentReview: false, requireHumanAcceptedCoverage: false }
export const timeout = 300
export const sources = ['H16']

/** The pass bar of H16. */
const STALL_LIMIT_MS = 500
const IDS = Array.from({ length: 12 }, (_, at) => `F${String(at + 1).padStart(3, '0')}`)

export default async (kit) => {
  const { model, log, waitFor, check, engine } = kit
  const flag = join(kit.run, 'f001.flag').split('\\').join('/')
  // Each feature's command checks the file its work writes; F001's also fails while the flag exists.
  const commandOf = id => `node -e "const fs=require('fs');process.exit(fs.existsSync('src/${id}.js')${id === 'F001' ? `&&!fs.existsSync('${flag}')` : ''}?0:1)" ${id}`
  // Ignored files the fingerprint counts (H16: by size and time, not read).
  const git = (...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: kit.ws, stdio: 'pipe' })
  writeFileSync(join(kit.ws, '.gitignore'), 'dist/\n.env\n')
  git('add', '.gitignore')
  git('commit', '-q', '-m', 'ignore')
  mkdirSync(join(kit.ws, 'dist'), { recursive: true })
  for (let at = 0; at < 50; at += 1) writeFileSync(join(kit.ws, 'dist', `chunk-${at}.js`), `export const chunk = ${'x'.repeat(20000)}\n`)
  writeFileSync(join(kit.ws, '.env'), 'TOKEN=local\n')

  // Real runs of verify commands, as the engine starts them.
  const ran = []
  const realRun = engine.runCommand
  // The host's spawn, timed: its synchronous part is the host's, not the plugin's.
  const spawns = []
  const timed = (service) => (typeof service?.spawn !== 'function' ? service : {
    spawn: (...args) => {
      const from = performance.now()
      try { return service.spawn(...args) } finally { spawns.push({ from, to: performance.now() }) }
    },
  })
  engine.runCommand = (command, options) => { ran.push(command); return realRun.call(engine, command, { ...options, subprocess: timed(engine.ctx.get('subprocess')) }) }

  // The host's event loop, per step: a step starts when the model's answer asks for the tool and ends when the next
  // request (carrying the tool's result) comes in.
  const delay = monitorEventLoopDelay({ resolution: 10 })
  delay.enable()
  // Each time the loop was held, from a 10 ms timer: the plugin's share is the hold less the host's spawns inside it.
  const holds = []
  let tick = performance.now()
  const ticker = setInterval(() => {
    const now = performance.now()
    if (now - tick > 30) holds.push({ from: tick, to: now })
    tick = now
  }, 10)
  const pluginMax = (since) => Math.round(Math.max(0, ...holds.filter(hold => hold.to >= since).map(hold => (hold.to - hold.from - 10)
    - spawns.reduce((sum, spawn) => sum + Math.max(0, Math.min(hold.to, spawn.to) - Math.max(hold.from, spawn.from)), 0))))
  const segments = []
  let segment = null
  const end = () => {
    if (segment === null) return
    segments.push({ ...segment, maxMs: Math.round(delay.max / 1e6), pluginMaxMs: pluginMax(segment.since), hostSpawnMaxMs: Math.round(Math.max(0, ...spawns.filter(spawn => spawn.from >= segment.since).map(spawn => spawn.to - spawn.from))), runs: ran.length - segment.ranBefore, ms: Date.now() - segment.at })
    log('step', JSON.stringify(segments.at(-1)))
    segment = null
  }
  const begin = (label) => { delay.reset(); segment = { label, at: Date.now(), since: performance.now(), ranBefore: ran.length } }

  let chainId
  playChain(kit, () => ({ chainId }))
  const done = { text: 'done for this turn' }
  let finishes = 0
  model.fallback = (body) => {
    end()
    const chain = chainId === undefined ? undefined : chainOf(kit, chainId)
    if (chain === undefined) return done
    if (chain.status === 'initializing') return { tool: 'relay_checkpoint', input: { note: 'freeze the list' } }
    if (chain.status !== 'active') return done
    const open = featuresOf(kit, chainId).features.filter(item => item.passes !== true)
    if (open.length === IDS.length) {
      // The work of all 12 features, reported in one checkpoint.
      for (const id of IDS) writeFileSync(join(kit.ws, 'src', `${id}.js`), `export const ${id.toLowerCase()} = 1\n`)
      begin('checkpoint-12')
      return { tool: 'relay_checkpoint', input: { features: open.map(item => ({ id: item.id, passes: true, evidence: `ran its command for ${item.id}: exit 0`, coverage: 'full' })), note: 'all twelve done' } }
    }
    if (open.length > 0) {
      rmSync(flag, { force: true })
      begin('repass')
      return { tool: 'relay_checkpoint', input: { features: open.map(item => ({ id: item.id, passes: true, evidence: `fixed and ran ${item.id}: exit 0`, coverage: 'full' })), note: 'fixed' } }
    }
    if (finishes >= 2) return done
    finishes += 1
    if (finishes === 1) {
      writeFileSync(flag, 'x')
      // A finish names the files of the delivery that are not committed and stops.
      git('add', 'src')
      git('commit', '-q', '-m', 'the twelve features')
    }
    begin(finishes === 1 ? 'finish-real' : 'finish-carried')
    return { tool: 'relay_finish', input: { evidence: 'every feature passes; each command exits 0' } }
  }
  model.delay = 100
  const started = await startChain(kit, IDS.map(id => feature(id, { verify: commandOf(id), acceptance: [`src/${id}.js exists`], files: [`src/${id}.js`] })))
  chainId = started.chainId
  const finished = await waitFor(() => segments.some(item => item.label === 'finish-carried'), 'the second finish', 250000)
  check(finished === true, 'the head reported 12 features and asked for the finish twice', segments)
  const finals = (storeOf(kit, chainId)?.readAudit(chainId, 800) ?? []).filter(record => record.kind === 'verify.final')
  log('final runs', JSON.stringify(finals.map(record => (record.detail?.runs ?? []).map(run => ({ command: run.command.slice(-4), exitCode: run.exitCode, reused: run.reused, carried: run.carried, durationMs: run.durationMs })))))
  const step = label => segments.find(item => item.label === label)
  check(step('checkpoint-12')?.runs >= 12, 'the checkpoint of 12 features ran every command for real', step('checkpoint-12'))
  check(step('finish-real')?.runs >= 12, 'the first finish ran every command for real', step('finish-real'))
  check(step('finish-carried') !== undefined && step('finish-carried').runs < 12, 'the second finish carried passes over instead of running every command', step('finish-carried'))
  check(chainOf(kit, chainId)?.status !== 'active' || featuresOf(kit, chainId)?.features.every(item => item.passes === true), 'every feature passes at the end', featuresOf(kit, chainId)?.features.map(item => [item.id, item.passes]))
  check(spawns.length >= 24, 'the commands ran through the host\'s subprocess service, timed', spawns.length)
  for (const label of ['checkpoint-12', 'finish-real', 'finish-carried']) {
    const found = step(label)
    check(found !== undefined && found.pluginMaxMs <= STALL_LIMIT_MS, `${label}: the plugin never held the host's event loop more than ${STALL_LIMIT_MS} ms at once (the host's own spawn taken out)`, found)
    if (found !== undefined && found.maxMs > STALL_LIMIT_MS) log('note', `${label}: the loop was held ${found.maxMs} ms in all; the host's longest spawn ${found.hostSpawnMaxMs} ms`)
  }
  clearInterval(ticker)
  delay.disable()
}
