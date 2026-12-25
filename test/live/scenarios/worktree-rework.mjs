// Review of 1.15.0, H04 (C01b, #124 2.5 / 7.2): rework after a merge reaches the workspace on the real host's default
// sandbox. F001's worker passes it in its worktree (the host commits it) and is still in its turn when the group is
// merged; the head's own work in the workspace (src/other.js) makes F001's command fail there, so the check after the
// merge reopens F001 and tells its worker. The host brings the group branch up to the merged workspace; the worker
// changes its file and passes F001 again, and the host commits that too. The head's relay_finish merges the group again
// and the chain reaches the person's acceptance with the reworked file in the workspace.
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { auditLines, chainOf, feature, lastText, launchCluster, sessionCwd, storeOf } from '../lib.mjs'

export const config = { requireCommandApproval: false, featureReview: false, requireHumanAcceptedCoverage: false, worktreeReserveGiB: 1, worktreeBudgetGiB: 0.2 }
export const timeout = 240
export const sources = ['H04']

// Fails without src/F001.js, and once src/other.js is there unless F001 is the reworked v2.
const CHECK = [
  "const fs = require('fs')",
  "const f = fs.existsSync('src/F001.js') ? fs.readFileSync('src/F001.js', 'utf8') : ''",
  "process.exit(!f || (fs.existsSync('src/other.js') && !f.includes('v2')) ? 1 : 0)",
].join('\n')

export default async (kit) => {
  const { log, waitFor, check, equal, ws } = kit
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  writeFileSync(join(ws, 'check2.js'), `${CHECK}\n`)
  git(ws, 'add', 'check2.js')
  git(ws, 'commit', '-qm', 'check2')
  let step = 0
  let regressedSeen = ''
  let chainId
  let finishAsked = false
  const answer = (role, body) => {
    if (role === 'worker') {
      step += 1
      const cwd = sessionCwd(body)
      if (step === 1) return { tool: 'write', input: { file_path: join(cwd, 'src', 'F001.js'), content: 'export const F001 = "v1"\n' } }
      if (step === 2) return { tool: 'relay_checkpoint', input: { features: [{ id: 'F001', passes: true, evidence: 'node check2.js exits 0', coverage: 'full' }] } }
      // Still in its turn while the group is merged.
      if (step === 3) return { text: 'reported F001', delay: 12000 }
      if (step === 4) {
        regressedSeen = lastText(kit, body)
        return { tool: 'write', input: { file_path: join(cwd, 'src', 'F001.js'), content: 'export const F001 = "v2"\n' } }
      }
      if (step === 5) return { tool: 'relay_checkpoint', input: { features: [{ id: 'F001', passes: true, evidence: 'reworked; node check2.js exits 0', coverage: 'full' }] } }
      if (step === 6) log('worker rework checkpoint ->', lastText(kit, body).replace(/\s+/g, ' ').slice(0, 400))
      return { text: 'F001 reworked' }
    }
    if (role === 'head') {
      const chain = chainId === undefined ? undefined : chainOf(kit, chainId)
      const doc = chainId === undefined ? undefined : storeOf(kit, chainId)?.readFeatures(chainId)
      if (/"ok":\s*false/.test(lastText(kit, body))) log('head refused', lastText(kit, body).replace(/\s+/g, ' ').slice(0, 500))
      const ready = chain?.status === 'active' && step >= 6 && doc?.features.every(item => item.passes === true)
      if (ready && chain.blocker != null) return { tool: 'relay_checkpoint', input: { blocker: null, note: 'F001 was reworked and passes again' } }
      if (ready && !finishAsked) {
        finishAsked = true
        return { tool: 'relay_finish', input: { evidence: 'F001 reworked after the merge; node check2.js exits 0' } }
      }
      return { text: 'waiting for the worker', delay: 2000 }
    }
    return undefined
  }
  const started = await launchCluster(kit, {
    features: [feature('F001', { verify: 'node check2.js' })],
    groups: [{ title: 'one', features: ['F001'], isolation: 'worktree', reason: 'own file' }],
    answer,
  })
  chainId = started.chainId
  const tree = chainOf(kit, chainId)?.launchPlan?.results?.[0]?.worktree
  const first = await waitFor(() => step >= 3 && storeOf(kit, chainId)?.readFeatures(chainId)?.features[0].passes === true, 'F001 passes in its worktree', 60000)
  check(first === true, 'F001 passed in its worktree')
  check(/v1/.test(git(ws, 'show', `${tree.branch}:src/F001.js`)), 'the host committed v1 to the group branch')
  // The head's own work in the workspace, committed there (the head's sandbox holds the workspace).
  writeFileSync(join(ws, 'src', 'other.js'), 'export const other = 1\n')
  git(ws, 'add', 'src/other.js')
  git(ws, 'commit', '-qm', 'the head\'s own work')
  const merged = await kit.panel('mergeGroup', chainId, 'G1').catch(error => ({ refused: error.message }))
  log('panel: merge G1 ->', JSON.stringify(merged).slice(0, 400))
  check(merged?.merged === true && merged.verify?.pending === true, 'the merge went through and the check after it runs beside the chain', merged)
  const reopened = await waitFor(() => (storeOf(kit, chainId)?.readAudit(chainId, 600) ?? []).some(record => record.kind === 'feature.regressed' && record.detail?.id === 'F001'), 'the check reopens F001', 30000)
  check(reopened === true, 'the check after the merge reopened F001')
  const reworked = await waitFor(() => step >= 6, 'the worker reworks F001', 60000)
  check(reworked === true, 'the worker was told and reworked F001')
  check(/host brought your branch up to the merged workspace/.test(regressedSeen), 'the worker was told the host brought its branch up to the workspace', regressedSeen.replace(/\s+/g, ' ').slice(0, 400))
  check(/v2/.test(git(ws, 'show', `${tree.branch}:src/F001.js`)), 'the host committed the rework to the group branch')
  const delivered = await waitFor(() => ['awaiting_acceptance', 'done'].includes(chainOf(kit, chainId)?.status) && chainOf(kit, chainId), 'the delivery', 100000)
  const chain = chainOf(kit, chainId)
  check(delivered?.status === 'awaiting_acceptance', 'relay_finish merged the rework and the chain waits for the person\'s acceptance', { status: chain?.status, lastError: chain?.lastError, blocker: chain?.blocker })
  check(/v2/.test(git(ws, 'show', 'HEAD:src/F001.js')), 'the reworked F001 is in the workspace')
  const audit = storeOf(kit, chainId)?.readAudit(chainId, 600) ?? []
  equal(audit.filter(record => record.kind === 'cluster.work-committed').length, 2, 'the host committed twice: the first pass and the rework')
  check(audit.some(record => record.kind === 'cluster.merge-reopened'), 'the merged group was reopened for the rework')
  log('audit', auditLines(kit, chainId, 600).map(line => line.split(' ')[0]).join(' '))
}
