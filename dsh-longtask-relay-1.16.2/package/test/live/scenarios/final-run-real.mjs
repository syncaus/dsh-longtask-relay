// Review of 1.15.0, H03: the final run runs every command for real. F001 passes with its change committed; F002 then
// breaks the code F001's command runs on (outside F001's files) and passes itself. The head's relay_finish fails and
// reopens F001, and the verify.final audit holds no "reused, 0 ms" run standing in for a result.
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chainOf, feature, featuresOf, playChain, startChain, storeOf } from '../lib.mjs'

export const config = { requireCommandApproval: false, featureReview: false, requireHumanAcceptedCoverage: false }
export const timeout = 150
export const sources = ['H03']

const F1_CHECK = `node -e "process.exit(require('fs').readFileSync('src/a.js','utf8').includes('bad')?1:0)"`

export default async (kit) => {
  const { model, log, waitFor, check, equal } = kit
  let chainId
  playChain(kit, () => ({ chainId }))
  const play = model.fallback
  const commit = (path, text, message) => {
    writeFileSync(join(kit.ws, path), text)
    const git = (...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: kit.ws, stdio: 'pipe' })
    git('add', path)
    git('commit', '-q', '-m', message)
  }
  const worked = new Set()
  let finishFailed = false
  model.fallback = (body) => {
    if (finishFailed) return { text: 'waiting' }
    const step = play(body)
    const id = step?.tool === 'relay_checkpoint' ? step.input.features?.[0]?.id : undefined
    if (id !== undefined && !worked.has(id)) {
      worked.add(id)
      // F001's own change, committed before it reports; F002 breaks src/a.js, which F001's command reads.
      if (id === 'F001') commit('src/F001.js', 'export const f1 = 1\n', 'F001')
      if (id === 'F002') commit('src/a.js', 'export const a = "bad"\n', 'F002')
    }
    return step
  }
  model.delay = 200
  const started = await startChain(kit, [
    feature('F001', { verify: F1_CHECK, acceptance: ['src/a.js stays good'], files: ['src/F001.js'] }),
    feature('F002', { files: ['src/a.js'] }),
  ])
  chainId = started.chainId
  const final = await waitFor(() => {
    const records = storeOf(kit, chainId)?.readAudit(chainId, 400) ?? []
    return records.filter(record => record.kind === 'verify.final').at(-1)
  }, 'the final run', 110000)
  finishFailed = true
  check(final !== undefined, 'the head asked for the finish and a final run was recorded')
  const runs = final?.detail?.runs ?? []
  const f1 = runs.find(run => run.command === F1_CHECK)
  log('final runs', JSON.stringify(runs.map(run => ({ command: run.command.slice(0, 40), exitCode: run.exitCode, reused: run.reused, durationMs: run.durationMs }))))
  check(f1 !== undefined && f1.exitCode !== 0 && f1.reused !== true, 'F001\'s command ran for real at the finish and failed', f1)
  check(!runs.some(run => run.reused === true && run.durationMs === 0), 'no "reused, 0 ms" run stands in for a final result', runs)
  const reopened = await waitFor(() => featuresOf(kit, chainId)?.features.find(item => item.id === 'F001')?.passes === false, 'F001 reopened', 10000)
  check(reopened === true, 'F001 is reopened', featuresOf(kit, chainId)?.features.find(item => item.id === 'F001'))
  equal(chainOf(kit, chainId)?.status === 'awaiting_acceptance', false, 'the chain did not reach acceptance')
}
