// H01: relay.json is held past every retry of the store, and then every write fails as on a full disk, each while the
// head ends a turn. The host stays up and warns (1.15.0: the usage note rethrows from a microtask; the host exits 1).
import { join } from 'node:path'
import { failWrites, frozenChain, holdFile, turn } from '../chain-kit.mjs'
import { storeOf } from '../lib.mjs'

export const sources = ['H01']
export const config = { requireCommandApproval: false, featureReview: false }
export const timeout = 120

export default async (kit) => {
  const { model, log, sleep, check, warnings } = kit
  const { agent, chainId, dir, isHead } = await frozenChain(kit)
  model.play(isHead, [{ text: 'one' }, { text: 'two' }])
  const release = await holdFile(join(dir, 'relay.json'))
  log('relay.json is held')
  const before = warnings.length
  try {
    check(await turn(kit, agent, 'a turn while relay.json is held'), 'the turn ends')
    await sleep(4000)
  } finally {
    release()
  }
  check(true, 'the host is still up with relay.json held')
  check(warnings.slice(before).some(line => /token usage/i.test(line)), 'a warning says the usage was not written', warnings.slice(before))
  const restore = failWrites(storeOf(kit, chainId))
  const mid = warnings.length
  try {
    check(await turn(kit, agent, 'a turn on a full disk'), 'the turn ends')
    await sleep(4000)
  } finally {
    restore()
  }
  check(true, 'the host is still up after writes failed')
  check(warnings.slice(mid).some(line => /ENOSPC/.test(line)), 'a warning names the failed write', warnings.slice(mid))
}
