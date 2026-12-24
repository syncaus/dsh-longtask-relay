// A chain on the fake host (test/host.mjs) for the unit cases of the G1 features: started by session s1 through
// relay_start, its list written and frozen the way an initializer does it.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHost } from '../host.mjs'
import { tmpdir } from '../tmp.mjs'
import * as plugin from '../../index.js'

export const BASE_CONFIG = { requireCommandApproval: false, featureReview: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false }

export const workspace = () => {
  const cwd = mkdtempSync(join(tmpdir(), 'relay-g1-ws-'))
  const git = (...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'unit@example.invalid')
  git('config', 'user.name', 'unit')
  writeFileSync(join(cwd, 'check.js'), 'process.exit(0)\n')
  git('add', 'check.js')
  git('commit', '-q', '-m', 'init')
  return cwd
}

export const feature = (id, more = {}) => ({ id, title: `feature ${id}`, priority: 1, passes: false, evidence: null, verify: 'node check.js', coverage: 'full', acceptance: [`node check.js exits 0 for ${id}`], files: [`src/${id}.js`], dependsOn: [], notes: '', ...more })

/** Token usage the host's tokenUsage projection reports, per session; tests raise it to make the plugin record usage. */
export function usageService() {
  const usage = new Map()
  return {
    usage,
    add(sessionId, tokens) {
      const now = usage.get(sessionId) ?? { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
      usage.set(sessionId, { ...now, uncachedInputTokens: now.uncachedInputTokens + tokens })
    },
    service: {
      getProjections(session) {
        const value = usage.get(session.id)
        return { values: { tokenUsage: value ?? null } }
      },
      register: () => ({ dispose() {} }),
    },
  }
}

/** The host's tokenMeter: context pressure per session, set by the test. */
export function pressureService(window = 100_000) {
  const ratios = new Map()
  return {
    set: (sessionId, ratio) => ratios.set(sessionId, ratio),
    service: {
      contextPressure: session => ({ pressureTokens: Math.round((ratios.get(session.id) ?? 0) * window), contextWindow: window }),
      measure: () => ({ totalTokens: 0 }),
    },
  }
}

/**
 * A host with the plugin and a chain started by s1; `frozen` writes two features and freezes the list.
 * The head's first turn is left open (s1 is running) unless `idle`.
 */
export async function chainWorld({ config = {}, services = {}, features = [feature('F001'), feature('F002')], frozen = true, idle = true, cluster = false, strictStatus = false } = {}) {
  const meter = usageService()
  const pressure = pressureService()
  const host = createHost({ plugin, config: { ...BASE_CONFIG, ...config }, services: { sessionProjections: meter.service, tokenMeter: pressure.service, ...services }, strictStatus })
  const cwd = workspace()
  const drive = host.open({ id: 's1', cwd })
  host.say('s1', 'start a chain')
  drive.step()
  const started = await host.callTool('s1', 'relay_start', { objective: 'ship the thing', ...(cluster ? { mode: 'cluster' } : {}) })
  assert.equal(started.ok, true, JSON.stringify(started))
  const chainId = started.chainId
  const { store } = host.engine.findChain(chainId)
  const dir = join(store.truthDir, chainId)
  if (frozen) {
    const doc = JSON.parse(readFileSync(join(dir, 'features.json'), 'utf8'))
    writeFileSync(join(dir, 'features.json'), JSON.stringify({ ...doc, verifyFull: 'node check.js', features }, null, 2))
    writeFileSync(join(dir, 'PLAN.md'), '# Plan\n\nDo the features one by one.\n')
    if (cluster) writeFileSync(join(dir, 'SPEC.md'), '# Spec\n\nDemo.\n')
    const result = await host.callTool('s1', 'relay_checkpoint', { note: 'freeze the list' })
    assert.notEqual(result.ok, false, JSON.stringify(result))
  }
  if (idle) await drive.endTurn()
  return { host, drive, cwd, chainId, store, dir, meter, pressure, engine: host.engine, chain: () => store.readChain(chainId) }
}

/** Let what DSH runs after an event's publication (microtasks, immediates) happen, as its awaits between steps do. */
export const settle = (times = 1) => new Promise(async (resolve) => {
  for (let at = 0; at < times; at += 1) await new Promise(next => setImmediate(next))
  resolve()
})

export const texts = messages => messages.map(item => item.content.map(part => part.text ?? '').join('')).join('\n')

/** Uncaught exceptions and unhandled rejections raised while `work` runs and a little after (the host exits on them). */
export async function uncaught(work, settleMs = 50) {
  const seen = []
  const onError = error => seen.push(error)
  process.prependListener('uncaughtException', onError)
  process.prependListener('unhandledRejection', onError)
  const listeners = { exc: process.listeners('uncaughtException'), rej: process.listeners('unhandledRejection') }
  // node:test installs its own handlers; take them out while the work runs so an error here is seen, not reported.
  for (const fn of listeners.exc) if (fn !== onError) process.off('uncaughtException', fn)
  for (const fn of listeners.rej) if (fn !== onError) process.off('unhandledRejection', fn)
  try {
    await work()
    await new Promise(resolve => setTimeout(resolve, settleMs))
  } finally {
    process.off('uncaughtException', onError)
    process.off('unhandledRejection', onError)
    for (const fn of listeners.exc) if (fn !== onError) process.on('uncaughtException', fn)
    for (const fn of listeners.rej) if (fn !== onError) process.on('unhandledRejection', fn)
  }
  return seen
}
