// H01 (cluster-08): the plugin launches a proposed plan by itself, and its first write (the launch marked running) fails
// as on a full disk. The host stays up; the launch card is there for a human, and the next try launches the plan
// (1.15.0: the write sits outside the try of a promise nobody waits for; the rejection exits the host).
import { proposeCluster, summaryOf } from '../chain-kit.mjs'
import { chainOf, feature, storeOf } from '../lib.mjs'

export const sources = ['H01']
export const config = { requireCommandApproval: false, featureReview: false }
export const timeout = 120

export default async (kit) => {
  const { log, sleep, check, engine, waitFor } = kit
  // Before the proposal: the first write that marks the automatic launch running fails, once.
  const original = engine.storeFor.bind(engine)
  let failed = 0
  const wrapped = new WeakSet()
  engine.storeFor = (truthDir) => {
    const store = original(truthDir)
    if (!wrapped.has(store)) {
      wrapped.add(store)
      const update = store.update.bind(store)
      store.update = (id, fn) => update(id, (record) => {
        const probe = structuredClone(record)
        fn(probe)
        if (failed === 0 && probe.launchPlan?.auto?.status === 'running' && record.launchPlan?.auto?.status !== 'running') {
          failed += 1
          throw Object.assign(new Error('ENOSPC: no space left on device, write relay.json'), { code: 'ENOSPC' })
        }
        return fn(record)
      })
    }
    return store
  }
  const { chainId, launched } = await proposeCluster(kit, {
    features: [feature('F001'), feature('F002')],
    groups: [{ title: 'one', features: ['F001'], isolation: 'shared', reason: 'own file' }],
    answer: role => (role === 'worker' ? { text: 'working', delay: 20000 } : undefined),
    wait: 6000,
  })
  check(failed === 1, 'the first write of the automatic launch failed', { failed })
  check(!launched, 'the plan was not launched while the write failed')
  await sleep(3000)
  check(true, 'the host is still up after the failed launch')
  const summary = summaryOf(kit, chainId)
  check(summary?.launchPending === true, 'the launch card is there for a human', { status: summary?.status, launchPending: summary?.launchPending, auto: chainOf(kit, chainId)?.launchPlan?.auto })
  log('auto', chainOf(kit, chainId)?.launchPlan?.auto)
  // What the plugin does on the next occasion (a checkpoint of the planning session, a restart): try again.
  const again = await engine.maybeAutoLaunch(chainId)
  check(again === true && (await waitFor(() => chainOf(kit, chainId)?.status === 'active', 'the launch', 15000)), 'the next try launches the plan', { again, status: chainOf(kit, chainId)?.status })
  void storeOf
}
