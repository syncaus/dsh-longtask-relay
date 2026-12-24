// H01: on a chain locked by a tamper, recording usage writes nothing to the chain's files.
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { frozenChain, relayJson, turn } from '../chain-kit.mjs'
import { storeOf } from '../lib.mjs'

export const sources = ['H01']
export const config = { requireCommandApproval: false, featureReview: false }
export const timeout = 90

export default async (kit) => {
  const { model, sleep, check, equal, engine, warnings } = kit
  const { agent, chainId, dir, isHead } = await frozenChain(kit)
  appendFileSync(join(dir, 'PLAN.md'), '\nedited by hand\n')
  model.play(isHead, [{ text: 'first' }, { text: 'second', usage: { input_tokens: 40000 } }])
  check(await turn(kit, agent, 'the plan was edited'), 'a turn after the edit ends')
  check(engine.guard.tamperOf(chainId) !== null, 'the chain is locked')
  await sleep(1500)
  const store = storeOf(kit, chainId)
  const update = store.update
  let tried = 0
  store.update = (...args) => {
    const stack = new Error('where').stack ?? ''
    if (/noteUsage/.test(stack)) tried += 1
    else kit.log('another write', stack.split('\n').slice(2, 4).join(' <- ').trim())
    return update.apply(store, args)
  }
  const before = relayJson(dir)
  const mark = warnings.length
  check(await turn(kit, agent, 'more work, more tokens'), 'another turn ends')
  await sleep(6000)
  store.update = update
  equal(tried, 0, 'recording usage tried no write of the chain record')
  check(relayJson(dir) === before, 'relay.json did not change')
  check(!warnings.slice(mark).some(line => /could not record token usage/.test(line)), 'no failed usage write was warned about', warnings.slice(mark))
}
