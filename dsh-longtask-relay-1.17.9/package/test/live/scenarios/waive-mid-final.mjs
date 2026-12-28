// M02 (gate-13): the head finishes; while the final run's verifyFull fails, a person waives it in the panel. The
// remoteGate still runs once in that final run; failing, it keeps the chain out of acceptance. A waiver given after the
// person saw the gate fail covers it: the next finish reaches acceptance. (1.15.0: the gate was never run and the chain
// went to awaiting_acceptance.)
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { frozenChain } from '../chain-kit.mjs'
import { auditLines, chainOf, feature, featuresOf } from '../lib.mjs'

export const sources = ['M02']
export const config = { requireCommandApproval: false, featureReview: false, independentReview: false, requireHumanFinish: true, goalRoundsPerHandoff: 200 }
export const timeout = 150

export default async (kit) => {
  const { model, check, waitFor, log } = kit
  const started = join(kit.ws, '..', 'full-started.txt')
  const remoteRuns = join(kit.ws, '..', 'remote-runs.txt')
  // verifyFull fails after a few seconds, long enough for the person to waive it while it runs; the gate fails too.
  writeFileSync(join(kit.ws, 'full.js'), `require('fs').appendFileSync(${JSON.stringify(started)}, 'x'); setTimeout(() => process.exit(1), 3000)\n`)
  writeFileSync(join(kit.ws, 'remote.js'), `require('fs').appendFileSync(${JSON.stringify(remoteRuns)}, 'ran\\n'); process.exit(1)\n`)
  const git = (...rest) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...rest], { cwd: kit.ws, stdio: 'pipe' })
  git('add', 'full.js', 'remote.js')
  git('commit', '-q', '-m', 'gates')
  const { agent, chainId } = await frozenChain(kit, [feature('F001')], { tag: 'WAIVE-MID', root: { verifyFull: 'node full.js', remoteGate: 'node remote.js' } })
  let finishes = 0
  model.fallback = () => {
    const chain = chainOf(kit, chainId)
    const open = featuresOf(kit, chainId).features.filter(item => item.passes !== true)
    if (chain?.status === 'active' && open.length > 0) return { tool: 'relay_checkpoint', input: { features: [{ id: open[0].id, passes: true, evidence: `ran node check.js for ${open[0].id}: exit 0`, coverage: 'full' }] } }
    if (chain?.status === 'active' && finishes > 0) {
      finishes -= 1
      return { tool: 'relay_finish', input: { evidence: 'every feature passes; node check.js exits 0' } }
    }
    return { text: 'head: waiting' }
  }
  const runs = () => (existsSync(remoteRuns) ? readFileSync(remoteRuns, 'utf8').split('\n').filter(Boolean).length : 0)
  finishes = 1
  await kit.say(agent.id, 'WAIVE-MID: pass the feature and finish')
  check(await waitFor(() => existsSync(started), 'verifyFull to start in the final run', 60000), 'the final run reaches verifyFull')
  await kit.panel('waiveVerifyFull', chainId, 'the suite is broken on this machine')
  check(await waitFor(() => auditLines(kit, chainId, 400).some(line => line.startsWith('verify.final ')), 'the final run to end', 60000), 'the final run ends')
  await waitFor(() => agent.status === 'idle', 'the head idle', 30000)
  const after = chainOf(kit, chainId)
  check(runs() === 1, 'the remoteGate ran once in the final run the waiver came in', { runs: runs() })
  check(after?.status === 'active' && after.status !== 'awaiting_acceptance', 'the failing remoteGate keeps the chain out of acceptance', { status: after?.status, audit: auditLines(kit, chainId, 400).slice(-6) })
  check(after?.remoteFailed === 'node remote.js', 'the failed gate is on the chain record', after?.remoteFailed)
  // The person has seen the gate fail now: waived again, it is covered and the finish goes through.
  await kit.panel('waiveVerifyFull', chainId, 'CI is down; the gate failed for that')
  finishes = 1
  await kit.say(agent.id, 'WAIVE-MID: finish again')
  check(await waitFor(() => chainOf(kit, chainId)?.status === 'awaiting_acceptance', 'acceptance', 60000), 'with the gate seen failing and waived, the chain reaches acceptance', { status: chainOf(kit, chainId)?.status })
  check(runs() === 2, 'the gate ran again in that finish', { runs: runs() })
  check(auditLines(kit, chainId, 400).some(line => line.startsWith('verify.remote-waived')), 'the waived gate is audited')
  log('audit', auditLines(kit, chainId, 400).slice(-12).map(line => line.split(' ')[0]).join(' '))
}
