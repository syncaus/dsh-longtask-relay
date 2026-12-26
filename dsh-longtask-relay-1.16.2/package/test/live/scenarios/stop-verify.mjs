// M06 (gate-17): the head reports a feature whose verify runs long; the person presses stop while it runs. The verify
// command's process tree ends within 5 seconds, the session goes idle, the feature is not recorded as passing, no
// failure is counted, and the record says 被停止，未判定. (1.15.0: the session stayed running until the command ended,
// and the feature was recorded as passing.)
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { frozenChain } from '../chain-kit.mjs'
import { auditLines, chainOf, feature, featuresOf } from '../lib.mjs'

export const sources = ['M06']
export const config = { requireCommandApproval: false, featureReview: false, independentReview: false, goalRoundsPerHandoff: 200 }
export const timeout = 120

const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export default async (kit) => {
  const { model, check, waitFor, log, engine } = kit
  const pidFile = join(kit.ws, '..', 'verify-pids.json')
  const git = (...rest) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...rest], { cwd: kit.ws, stdio: 'pipe' })
  writeFileSync(join(kit.ws, 'slow.js'), 'process.exit(0)\n')
  git('add', 'slow.js')
  git('commit', '-q', '-m', 'slow verify, quick for now')
  const { agent, chainId, dir } = await frozenChain(kit, [feature('F001', { verify: 'node slow.js' })], { tag: 'STOP-VERIFY' })
  // The freeze tries each approved command once in the background: that trial must end on the quick slow.js, or it is the
  // run that starts the slow one below, and the stop of the checkpoint has nothing to kill.
  check(await waitFor(() => auditLines(kit, chainId, 400).some(line => line.startsWith('verify.baseline') && line.includes('node slow.js')), 'the freeze\'s trial run of node slow.js', 30000), 'the freeze\'s trial run ended before the command turns slow')
  // Slow from here on: 40 s, with a child process of its own that waits as long.
  writeFileSync(join(kit.ws, 'slow.js'), [
    "const { spawn } = require('child_process')",
    "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 40000)'], { stdio: 'ignore' })",
    `require('fs').writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify([process.pid, child.pid]))`,
    'setTimeout(() => {}, 40000)',
    '',
  ].join('\n'))
  git('add', 'slow.js')
  git('commit', '-q', '-m', 'slow verify')
  let reported = false
  model.fallback = () => {
    if (!reported) {
      reported = true
      return { tool: 'relay_checkpoint', input: { features: [{ id: 'F001', passes: true, evidence: 'ran node slow.js: exit 0', coverage: 'full' }] } }
    }
    return { text: 'head: done for now' }
  }
  await kit.say(agent.id, 'STOP-VERIFY: pass F001')
  check(await waitFor(() => existsSync(pidFile), 'the verify command to start', 30000), 'the verify command runs')
  const pids = JSON.parse(readFileSync(pidFile, 'utf8'))
  check(pids.every(alive), 'the command and its child run', pids)
  const stoppedAt = Date.now()
  kit.ctx.get('sessionController').cancel({ sessionId: agent.id })
  const idle = await waitFor(() => agent.status === 'idle', 'the session to stop', 5000)
  check(idle, 'the session is idle within 5 s of the stop', { status: agent.status, ms: Date.now() - stoppedAt })
  const gone = await waitFor(() => !pids.some(alive), 'the process tree to end', Math.max(100, 5000 - (Date.now() - stoppedAt)))
  check(gone, 'the verify command and its child end within 5 s of the stop', { alive: pids.filter(alive), ms: Date.now() - stoppedAt })
  await waitFor(() => auditLines(kit, chainId, 400).some(line => line.startsWith('verify.stopped')), 'the stopped run on the record', 5000)
  const feature1 = featuresOf(kit, chainId).features.find(item => item.id === 'F001')
  check(feature1.passes !== true, 'F001 is not recorded as passing', { passes: feature1.passes, evidence: feature1.evidence })
  const lines = auditLines(kit, chainId, 400)
  check(lines.some(line => line.startsWith('verify.stopped') && line.includes('被停止，未判定')), 'the audit says 被停止，未判定', lines.slice(-6))
  check(!lines.some(line => line.startsWith('feature.passed')), 'no pass is audited')
  check((engine.attemptsOf(chainOf(kit, chainId), 'F001').verifies ?? 0) === 0, 'no failed verify is counted', engine.attemptsOf(chainOf(kit, chainId), 'F001'))
  check(/F001: verify 被停止，未判定/.test(readFileSync(join(dir, 'PROGRESS.md'), 'utf8')), 'PROGRESS.md says 被停止，未判定')
  log('stop to idle', Date.now() - stoppedAt, 'ms; audit', lines.slice(-8).map(line => line.split(' ')[0]).join(' '))
}
