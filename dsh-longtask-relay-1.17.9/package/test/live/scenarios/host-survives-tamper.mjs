// H01: PLAN.md is edited by hand, then the head ends a turn, and after one more sentence ends another. The host stays up
// both times and the chain shows the tamper for a human (1.15.0: the usage note after turn/end throws, the host exits 1).
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { frozenChain, summaryOf, turn } from '../chain-kit.mjs'

export const sources = ['H01']
export const config = { requireCommandApproval: false, featureReview: false }
export const timeout = 90

export default async (kit) => {
  const { model, log, sleep, check } = kit
  const { agent, chainId, dir, isHead } = await frozenChain(kit)
  appendFileSync(join(dir, 'PLAN.md'), '\nOne more line, typed by hand.\n')
  log('PLAN.md got one more line by hand')
  model.play(isHead, [{ text: 'I see the edit' }, { text: 'still here' }])
  check(await turn(kit, agent, 'I added a line to the plan'), 'the first turn after the edit ends')
  await sleep(3000)
  check(await turn(kit, agent, 'one more thing'), 'the second turn ends')
  await sleep(4000)
  check(true, 'the host is still up after both turns')
  const summary = summaryOf(kit, chainId)
  check(Array.isArray(summary?.tamper?.files) && summary.tamper.files.includes('PLAN.md'), 'the chain shows the tamper for a human', summary?.tamper)
}
