// Review of 1.15.0, M28 (and L09 on the Windows default path): the shell a verify command runs in. On Windows the host
// gives the model PowerShell; a chain started there records it, and its verify commands run in the host's PowerShell.
// F001: the model tries its command with its own shell tool (pwsh on Windows, bash elsewhere), then records exactly that
// command; the plugin runs it in the same shell and it passes. F002: a command written for the other shell fails on
// the shell's syntax before it ever passed: not counted, and the corrected one takes its place without a proposal.
// F003: the command leaves a detached service running; it is gone once the command ended.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chainOf, feature, featuresOf, lastText, playChain, startChain } from '../lib.mjs'

export const config = { requireCommandApproval: false, featureReview: false, independentReview: false, requireHumanAcceptedCoverage: false }
export const timeout = 180
export const sources = ['M28', 'L09']

const win = process.platform === 'win32'
const SHELL_TOOL = win ? 'pwsh' : 'bash'
// What the model tries with its shell tool and records: PowerShell syntax on Windows, sh elsewhere.
const TRIED = win
  ? "if (Test-Path probe.cjs) { $env:RELAY_SHELL_PROBE = 'ok'; & node probe.cjs } else { exit 3 }"
  : 'test -f probe.cjs && RELAY_SHELL_PROBE=ok node probe.cjs'
// Written for the other shell, then corrected.
const OTHER = win ? 'if [ -f probe.cjs ]; then RELAY_SHELL_PROBE=ok node probe.cjs; fi' : "if (Test-Path probe.cjs) { node probe.cjs }"
const FIXED = win ? "$env:RELAY_SHELL_PROBE = 'ok'; node probe.cjs" : 'RELAY_SHELL_PROBE=ok node probe.cjs'
const DAEMON = win ? '& node daemon.cjs' : 'node daemon.cjs'

const alive = (pid) => {
  try { process.kill(pid, 0); return true } catch { return false }
}

export default async (kit) => {
  const { model, log, waitFor, check, equal, engine } = kit
  // Outside the workspace, so the run changes nothing there.
  const pidFile = join(mkdtempSync(join(tmpdir(), 'verify-shell-')), 'daemon.pid')
  writeFileSync(join(kit.ws, 'probe.cjs'), "console.log('PROBE ' + process.env.RELAY_SHELL_PROBE)\nprocess.exit(process.env.RELAY_SHELL_PROBE === 'ok' ? 0 : 4)\n")
  writeFileSync(join(kit.ws, 'daemon.cjs'), [
    "const { spawn } = require('node:child_process')",
    "const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })",
    'c.unref()',
    `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid))`,
    "console.log('daemon ' + c.pid)",
  ].join('\n'))
  const runs = []
  const realRun = engine.runCommand
  engine.runCommand = async (command, options) => {
    const run = await realRun.call(engine, command, options)
    runs.push(run)
    log('run', JSON.stringify({ command, exitCode: run.exitCode, shell: run.shell, tail: String(run.outputTail).slice(-300) }))
    return run
  }
  let chainId
  playChain(kit, () => ({ chainId }))
  const play = model.fallback
  let tried = null
  let triedAsked = false
  model.fallback = (body) => {
    if (triedAsked && tried === null) {
      tried = lastText(kit, body)
      log('tried', tried.slice(0, 400))
    }
    const step = play(body)
    const id = step?.tool === 'relay_checkpoint' ? step.input.features?.[0]?.id : undefined
    // F001: tried with the model's own shell tool first, in the workspace.
    if (id === 'F001' && !triedAsked) {
      triedAsked = true
      return { tool: SHELL_TOOL, input: { command: TRIED, description: 'Try the verify command' } }
    }
    // F002: once its first run failed on the shell's syntax, the model sends the corrected command.
    if (id === 'F002') {
      const chain = chainOf(kit, chainId)
      const current = featuresOf(kit, chainId).features.find(item => item.id === 'F002')
      if (current.verify === OTHER && typeof chain.attempts?.F002?.shellSyntax === 'string') return { tool: 'relay_checkpoint', input: { features: [{ id: 'F002', verify: FIXED }] } }
    }
    return step
  }
  model.delay = 200
  const started = await startChain(kit, [
    feature('F001', { verify: TRIED, acceptance: ['the command the model tried in its own shell passes in the plugin'], files: ['probe.cjs'] }),
    feature('F002', { verify: OTHER, acceptance: ['a command written for the other shell is replaced by the corrected one without a proposal'], files: ['probe.cjs'] }),
    feature('F003', { verify: DAEMON, acceptance: ['a detached service the command leaves is gone after it'], files: ['daemon.cjs'] }),
  ])
  chainId = started.chainId
  equal(chainOf(kit, chainId).verifyShell, win ? 'pwsh' : undefined, 'the chain recorded the shell its commands run in')

  const f001 = await waitFor(() => featuresOf(kit, chainId)?.features.find(item => item.id === 'F001' && item.passes === true), 'F001 passes', 60000)
  check(/PROBE ok/.test(tried ?? ''), `the model tried the command with its ${SHELL_TOOL} tool and it ran`, tried)
  const first = runs.find(run => run.command === TRIED)
  check(f001 !== undefined && first?.exitCode === 0, 'F001 passed on the very command the model tried', first)
  equal(first?.shell, win ? 'pwsh' : 'sh', 'the plugin ran it in the shell the model tried it in')

  const f002 = await waitFor(() => featuresOf(kit, chainId)?.features.find(item => item.id === 'F002' && item.passes === true), 'F002 passes', 60000)
  const other = runs.find(run => run.command === OTHER)
  check(other !== undefined && other.exitCode !== 0, 'the command written for the other shell failed', other)
  const chain = chainOf(kit, chainId)
  equal(chain.attempts?.F002?.verifies ?? 0, 0, 'its syntax failure was not counted')
  check(f002 !== undefined && f002.verify === FIXED, 'F002 passed on the corrected command', f002)
  equal(chain.verifyProposals?.F002, undefined, 'no proposal waited for a human')

  const f003 = await waitFor(() => featuresOf(kit, chainId)?.features.find(item => item.id === 'F003' && item.passes === true), 'F003 passes', 60000)
  const daemonRun = runs.find(run => run.command === DAEMON && run.exitCode === 0)
  check(f003 !== undefined && daemonRun !== undefined, 'F003 passed', daemonRun)
  const pid = Number(readFileSync(pidFile, 'utf8'))
  try {
    check(pid > 0 && !alive(pid), 'the detached service the command left is gone after it ended', { pid, tail: daemonRun?.outputTail })
    check(/left processes running/.test(daemonRun?.outputTail ?? ''), 'the result says the command left a process, and that it was stopped', daemonRun?.outputTail)
  } finally {
    try { process.kill(pid) } catch { /* gone */ }
  }
}
