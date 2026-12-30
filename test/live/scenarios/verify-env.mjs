// Review of 1.15.0, M27: what a verify command sees and where it runs. The host holds DEEPSEEK_API_KEY (the model
// endpoint's key) and a DSH_* name; F001's command reports which names it sees and passes only when it sees neither,
// sees RELAY_BASE (the chain's base commit, passed explicitly) and sees RELAY_LIVE_PASS_TOKEN, which verifyPassEnv
// hands on. Then verifySandbox is turned on and F002's command runs through the host's own shell under the head
// session's sandbox policy.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { feature, featuresOf, playChain, startChain } from '../lib.mjs'

export const config = { requireCommandApproval: false, featureReview: false, independentReview: false, requireHumanAcceptedCoverage: false, verifyPassEnv: ['RELAY_LIVE_PASS_TOKEN'] }
export const timeout = 150
export const sources = ['M27']

const NAMES = ['DEEPSEEK_API_KEY', 'DSH_LIVE_FACT', 'RELAY_LIVE_PASS_TOKEN', 'RELAY_BASE']
const PROBE = [
  `const seen = Object.fromEntries(${JSON.stringify(NAMES)}.map(name => [name, process.env[name] !== undefined]))`,
  "console.log('SEEN ' + JSON.stringify(seen))",
  'process.exit(!seen.DEEPSEEK_API_KEY && !seen.DSH_LIVE_FACT && seen.RELAY_LIVE_PASS_TOKEN && seen.RELAY_BASE ? 0 : 1)',
].join('\n')

export default async (kit) => {
  const { model, log, waitFor, check, equal, engine } = kit
  check(typeof process.env.DEEPSEEK_API_KEY === 'string' && process.env.DEEPSEEK_API_KEY.length > 0, 'the host itself holds the model endpoint key')
  process.env.DSH_LIVE_FACT = 'host-only'
  process.env.RELAY_LIVE_PASS_TOKEN = 'handed-on'
  writeFileSync(join(kit.ws, 'probe.cjs'), `${PROBE}\n`)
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
  model.fallback = (body) => {
    const step = play(body)
    // F002 is checked with the sandbox switch on.
    if (step?.tool === 'relay_checkpoint' && step.input.features?.[0]?.id === 'F002') engine.config.verifySandbox = true
    return step
  }
  model.delay = 200
  const started = await startChain(kit, [
    feature('F001', { verify: 'node probe.cjs', acceptance: ['the verify command sees no host credential, and sees RELAY_BASE and the handed-on name'], files: ['probe.cjs'] }),
    feature('F002', { verify: 'node probe.cjs sandboxed', acceptance: ['the verify command runs in the host shell under the head session sandbox'], files: ['probe.cjs'] }),
  ])
  chainId = started.chainId
  const f001 = await waitFor(() => featuresOf(kit, chainId)?.features.find(item => item.id === 'F001' && item.passes === true), 'F001 passes', 60000)
  check(f001 !== undefined, 'F001 passed: its command saw no DEEPSEEK_API_KEY and no DSH_*, and saw RELAY_BASE and RELAY_LIVE_PASS_TOKEN', runs.map(run => run.outputTail))
  const first = runs.find(run => run.command === 'node probe.cjs')
  equal(/SEEN \{"DEEPSEEK_API_KEY":false,"DSH_LIVE_FACT":false,"RELAY_LIVE_PASS_TOKEN":true,"RELAY_BASE":true\}/.test(first?.outputTail ?? ''), true, 'what F001\'s command saw')
  const f002 = await waitFor(() => featuresOf(kit, chainId)?.features.find(item => item.id === 'F002' && item.passes === true), 'F002 passes', 60000)
  // The last one: the plugin's trial run of the command may have come before the switch.
  const sandboxed = runs.findLast(run => run.command === 'node probe.cjs sandboxed')
  check(f002 !== undefined, 'F002 passed with verifySandbox on', sandboxed)
  check(/^host-/.test(sandboxed?.shell ?? ''), 'F002\'s command ran through the host\'s shell', sandboxed?.shell)
  equal(/"DEEPSEEK_API_KEY":false/.test(sandboxed?.outputTail ?? ''), true, 'the sandboxed run does not see the key either')
}
