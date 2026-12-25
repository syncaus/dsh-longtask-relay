// More helpers for the live scenarios (next to lib.mjs): a frozen chain, turns, and write failures to inject.
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { chainOf, feature, startChain } from './lib.mjs'

/** startChain, then the head freezes the list and its turn ends. */
export async function frozenChain(kit, features = [feature('F001'), feature('F002')], options = {}) {
  const { model, waitFor, check } = kit
  const started = await startChain(kit, features, options)
  model.play(started.isHead, [{ tool: 'relay_checkpoint', input: { note: 'freeze the list' } }, { text: 'frozen' }])
  await kit.say(started.agent.id, 'freeze the list')
  check(await waitFor(() => chainOf(kit, started.chainId)?.status === 'active', 'the freeze', 20000), 'the list is frozen')
  await waitFor(() => started.agent.status === 'idle', 'idle after the freeze', 15000)
  return started
}

/** Say something to a session and wait for the turn it starts to end. */
export async function turn(kit, agent, text, ms = 20000) {
  await kit.say(agent.id, text)
  await kit.waitFor(() => agent.status !== 'idle', 'the turn starts', 5000)
  return kit.waitFor(() => agent.status === 'idle', 'the turn ends', ms)
}

/**
 * Hold a file so nobody can replace it, longer than the store's retries (Windows: a process holds it open without
 * sharing; elsewhere its directory is made read-only). Returns release().
 */
export async function holdFile(file) {
  if (process.platform === 'win32') {
    const script = `$f = [System.IO.File]::Open('${file.replace(/'/g, "''")}', 'Open', 'ReadWrite', 'None'); [Console]::Out.WriteLine('held'); [Console]::Out.Flush(); Start-Sleep -Seconds 600`
    const child = spawn('powershell', ['-NoProfile', '-Command', script], { stdio: ['ignore', 'pipe', 'ignore'] })
    await new Promise((resolve, reject) => {
      child.stdout.on('data', (chunk) => { if (String(chunk).includes('held')) resolve() })
      child.on('exit', code => reject(new Error(`the holder exited with ${code}`)))
    })
    return () => { try { execFileSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' }) } catch { /* gone */ } }
  }
  const dir = join(file, '..')
  chmodSync(dir, 0o555)
  return () => chmodSync(dir, 0o755)
}

/** Make every write of one store's chain records fail as a full disk does; returns restore(). */
export function failWrites(store, code = 'ENOSPC') {
  const update = store.update
  store.update = () => { throw Object.assign(new Error(`${code}: no space left on device, write`), { code }) }
  return () => { store.update = update }
}

export const relayJson = dir => readFileSync(join(dir, 'relay.json'), 'utf8')
export const summaryOf = (kit, chainId) => kit.panel('listChains').chains.find(item => item.chainId === chainId)

// ---- cluster chains ----------------------------------------------------------------------------------------------
export const headText = body => JSON.stringify(body.messages.slice(0, 6))
export const isWorkerBody = body => /<relay_delegation>/.test(headText(body))
export const isReviewBody = body => /<relay_feature_review>|<relay_review>/.test(headText(body))
export const workerFeature = body => /\b(F0\d\d)\b/.exec(/<relay_delegation>[\s\S]*/.exec(headText(body))?.[0] ?? '')?.[1]

/**
 * Start a planning chain and have its head propose `groups`; `answer(role, body)` scripts every later request (undefined
 * leaves a plain text answer). Returns once the proposal is made; `launched` says whether the plan was launched.
 */
export async function proposeCluster(kit, { features, groups, answer = () => undefined, tag = 'CLUSTER-HEAD', root, wait = 25000 }) {
  const { model, waitFor } = kit
  const started = await startChain(kit, features, { cluster: true, tag, root })
  const { writeFileSync } = await import('node:fs')
  writeFileSync(join(started.dir, 'SPEC.md'), '# Spec\n\nDemo files.\n')
  model.fallback = (body) => {
    if (isReviewBody(body)) return answer('reviewer', body) ?? { text: 'reviewed' }
    if (isWorkerBody(body)) return answer('worker', body) ?? { text: 'worker: nothing more' }
    return answer('head', body) ?? { text: 'waiting for the workers' }
  }
  // The person approved the plan: plan mode ends (R02a reads it per session), so relay_propose is taken.
  kit.ctx.get('agentPresets')?.serviceFor?.(started.agent, 'planMode')?.set(started.agent, false)
  model.play(started.isHead, [{ tool: 'relay_propose', input: { groups, workerMcp: 'relay' } }, { text: 'proposed' }])
  await kit.say(started.agent.id, 'the plan is fine, propose the groups')
  await waitFor(() => chainOf(kit, started.chainId)?.launchPlan?.groups !== undefined, 'the proposal', 20000)
  const launched = await waitFor(() => chainOf(kit, started.chainId)?.status === 'active', 'the launch', wait)
  return { ...started, launched: launched === true }
}

// ---- a head that only waits (H02) ---------------------------------------------------------------------------------
/** Requests of one session since `since` (epoch ms). */
export const requestsSince = (kit, sessionId, since) => kit.model.requests.filter(record => record.session === sessionId && record.at >= since).length

/**
 * H02: the head waits `seconds` with nothing of its own to do. Checks: at most 2 of its requests, no handoff, no
 * blocker of the plugin's (a blocked goal mirrored to the chain), the chain still active, no worker cancelled.
 * Returns when the wait is over.
 */
export async function quietWait(kit, { agent, chainId, seconds = 60, workers = [] }) {
  const { check, sleep, log } = kit
  const since = Date.now()
  const before = chainOf(kit, chainId)
  await sleep(seconds * 1000)
  const chain = chainOf(kit, chainId)
  const asked = requestsSince(kit, agent.id, since)
  check(asked <= 2, `the waiting head made at most 2 requests in ${seconds} s`, { asked })
  check(chain.currentSessionId === agent.id && (chain.handoffCount ?? 0) === (before.handoffCount ?? 0), 'no handoff while it waits', { head: chain.currentSessionId, handoffs: chain.handoffCount })
  check(chain.status === 'active', 'the chain is still active', { status: chain.status, pausedBy: chain.pausedBy })
  check(!(chain.blocker?.action ?? '').startsWith('goal blocked'), 'no blocker of the plugin\'s own', chain.blocker)
  for (const id of workers) {
    const entry = chain.sessions.find(session => session.sessionId === id)
    check(entry !== undefined && entry.retiredAt == null && entry.userInterruptedAt == null, `worker ${id.slice(8, 16)} was neither cancelled nor marked interrupted`, entry)
  }
  log('head requests while waiting', asked, 'goal', kit.goal(agent)?.phase, kit.goal(agent)?.activation)
  return since
}
