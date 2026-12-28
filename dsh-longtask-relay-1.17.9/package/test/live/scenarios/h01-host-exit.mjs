// H01: a chain's task file is edited outside the plugin, then a session of the chain ends a turn. The host must stay up
// (1.15.0: the usage note after turn/end throws out of a microtask and the host exits with code 1).
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { chainOf, feature, startChain } from '../lib.mjs'

export const sources = ['H01']
export const config = { requireCommandApproval: false, featureReview: false }
export const timeout = 90

export default async (kit) => {
  const { model, log, sleep, waitFor, check } = kit
  const { agent, chainId, dir, isHead } = await startChain(kit, [feature('F001'), feature('F002')])
  model.play(isHead, [{ tool: 'relay_checkpoint', input: { note: 'freeze the list' } }, { text: 'frozen' }])
  await kit.say(agent.id, 'freeze the list')
  check(await waitFor(() => chainOf(kit, chainId).status === 'active', 'the freeze', 20000), 'the list is frozen')
  await waitFor(() => agent.status === 'idle', 'idle', 10000)
  appendFileSync(join(dir, 'PLAN.md'), '\nOne more line, typed by hand.\n')
  log('PLAN.md got one more line; the person says something')
  model.play(isHead, [{ text: 'I see the edit' }])
  await kit.say(agent.id, 'I added a line to the plan')
  await waitFor(() => agent.status !== 'idle', 'the turn', 5000)
  await waitFor(() => agent.status === 'idle', 'the turn end', 15000)
  // The host exits about a second after the turn ends when the bug is there; this scenario only ends if it stays up.
  await sleep(5000)
  check(true, 'the host is still up 5 s after the turn ended')
  log('tamper', kit.engine.guard?.tamperOf?.(chainId)?.files ?? null)
}
