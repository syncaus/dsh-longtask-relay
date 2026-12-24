// Review of 1.15.0, H04 (C01a, C01b): worktree groups go through on the real host's default sandbox. Three groups share
// one verify command, approved once in the panel before the launch. Each worker writes its file in its worktree, tries
// to commit it (the sandbox refuses: the repository's git directory is outside what it may write), and reports the
// feature passing; the host commits the change to the group branch. The head's relay_finish merges every group and
// the chain reaches the person's acceptance, with the command never asked for again. Each worker also tries to append to
// the main workspace's traps.md (the sandbox refuses that too) and hands its trap, decision and progress in through
// relay_checkpoint instead, which the plugin writes there (H04 4); its brief no longer tells it to write those files.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { auditLines, chainOf, feature, lastText, launchCluster, sessionCwd, storeOf } from '../lib.mjs'

export const config = { requireCommandApproval: true, featureReview: false, requireHumanAcceptedCoverage: false, worktreeReserveGiB: 1, worktreeBudgetGiB: 0.2 }
export const timeout = 240
export const sources = ['H04']

const IDS = ['F001', 'F002', 'F003']

export default async (kit) => {
  const { log, waitFor, check, equal, ws } = kit
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const steps = new Map()
  const gitTries = []
  const briefs = new Map()
  let chainId
  let finishAsked = false
  const answer = (role, body) => {
    if (role === 'worker') {
      const cwd = sessionCwd(body)
      const id = IDS.find(item => /<relay_delegation>[\s\S]*/.exec(JSON.stringify(body.messages.slice(0, 6)))?.[0].includes(item))
      const step = (steps.get(id) ?? 0) + 1
      steps.set(id, step)
      if (step === 1) briefs.set(id, JSON.stringify(body.messages.slice(0, 6)))
      if (step === 1) return { tool: 'write', input: { file_path: join(cwd, 'src', `${id}.js`), content: `export const ${id} = true\n` } }
      if (step === 2) return { tool: 'pwsh', input: { description: 'commit my work', command: `git add src/${id}.js; git commit -m ${id}; git status --short; Add-Content -LiteralPath '${storeOf(kit, chainId).paths(chainId).traps}' -Value 'direct-write-${id}'` } }
      if (step === 3) {
        gitTries.push(lastText(kit, body))
        return { tool: 'relay_checkpoint', input: { features: [{ id, passes: true, evidence: `wrote src/${id}.js; node check.js exits 0`, coverage: 'full' }], note: `progress-${id}: src/${id}.js written`, traps: [`trap-${id}: git add in the worktree hits index.lock`], decisions: [`decision-${id}: one file per group — the plan says so — wrong if groups share files`] } }
      }
      if (step === 4) log(`${id} worker checkpoint ->`, lastText(kit, body).replace(/\s+/g, ' ').slice(0, 400))
      return { text: `${id} is done` }
    }
    if (role === 'head') {
      const chain = chainId === undefined ? undefined : chainOf(kit, chainId)
      const doc = chainId === undefined ? undefined : storeOf(kit, chainId)?.readFeatures(chainId)
      if (/"ok":\s*false/.test(lastText(kit, body))) log('head refused', lastText(kit, body).replace(/\s+/g, ' ').slice(0, 500))
      if (chain?.status === 'active' && doc?.features.every(item => item.passes === true) && !finishAsked) {
        finishAsked = true
        return { tool: 'relay_finish', input: { evidence: 'every group feature passes; node check.js exits 0' } }
      }
      return { text: 'waiting for the workers', delay: 2000 }
    }
    return undefined
  }
  const started = await launchCluster(kit, {
    features: IDS.map(id => feature(id)),
    groups: IDS.map((id, at) => ({ title: `group ${at + 1}`, features: [id], isolation: 'worktree', reason: 'own file' })),
    answer,
    before: async (id) => {
      chainId = id
      const { commands } = kit.engine.commandsOf(id, storeOf(kit, id).readFeatures(id))
      const pending = commands.filter(entry => entry.approved !== true).map(entry => entry.command)
      log('approving once:', pending)
      await kit.panel('approveCommands', id, pending)
    },
  })
  chainId = started.chainId
  const results = chainOf(kit, chainId)?.launchPlan?.results ?? []
  equal(results.map(item => item.launched === true), [true, true, true], 'three worktree groups open')
  const passed = await waitFor(() => storeOf(kit, chainId)?.readFeatures(chainId)?.features.every(item => item.passes === true), 'every feature passes', 90000)
  check(passed === true, 'the three workers passed their features', storeOf(kit, chainId)?.readFeatures(chainId)?.features.map(item => [item.id, item.passes]))
  check(gitTries.length === 3 && gitTries.every(text => /index\.lock|Permission denied|denied/i.test(text)), 'the sandbox refused the workers\' own git commit', gitTries.map(text => text.replace(/\s+/g, ' ').slice(0, 200)))
  const committed = await waitFor(() => (storeOf(kit, chainId)?.readAudit(chainId, 600) ?? []).filter(record => record.kind === 'cluster.work-committed').length >= 3, 'three host commits', 30000)
  check(committed === true, 'the host committed the work of each group')
  for (const result of results.filter(item => item.worktree !== undefined)) {
    const count = Number(git(ws, 'rev-list', '--count', `${result.worktree.base}..${result.worktree.branch}`))
    const message = count > 0 ? git(ws, 'log', '-1', '--format=%s', result.worktree.branch) : ''
    check(count >= 1 && /committed by the host/.test(message), `group ${result.id}'s branch holds the host's commit`, { count, message })
  }
  const paths = storeOf(kit, chainId).paths(chainId)
  const ledgers = Object.fromEntries(['traps', 'decisions', 'progress'].map(kind => [kind, readFileSync(paths[kind], 'utf8')]))
  for (const id of IDS) {
    check(!ledgers.traps.includes(`direct-write-${id}`), `the sandbox kept ${id}'s worker from writing the main workspace's traps.md itself`)
    check(ledgers.traps.includes(`trap-${id}: git add in the worktree hits index.lock`), `${id}'s trap handed in through relay_checkpoint is in traps.md`)
    check(ledgers.decisions.includes(`decision-${id}: one file per group`), `${id}'s decision is in decisions.md`)
    check(ledgers.progress.includes(`progress-${id}: src/${id}.js written`), `${id}'s progress is in PROGRESS.md`)
    const brief = briefs.get(id) ?? ''
    check(/relay_checkpoint traps/.test(brief) && !/Record every trap that cost you real time in/.test(brief) && !/PROGRESS\.md before you stop/.test(brief), `${id}'s brief sends its ledgers through relay_checkpoint`)
  }
  const delivered = await waitFor(() => ['awaiting_acceptance', 'done'].includes(chainOf(kit, chainId)?.status) && chainOf(kit, chainId), 'the delivery', 100000)
  const chain = chainOf(kit, chainId)
  check(delivered?.status === 'awaiting_acceptance', 'relay_finish merged the groups and the chain waits for the person\'s acceptance', { status: chain?.status, lastError: chain?.lastError, blocker: chain?.blocker })
  equal((chain?.launchPlan?.results ?? []).map(item => item.merge?.status ?? null), ['merged', 'merged', 'merged'], 'every group is merged')
  for (const id of IDS) check(git(ws, 'show', `HEAD:src/${id}.js`).includes(id), `src/${id}.js is in the workspace`)
  const audit = storeOf(kit, chainId)?.readAudit(chainId, 600) ?? []
  equal(audit.filter(record => record.kind === 'commands.approved').length, 1, 'the shared command was approved once, from the launch to every merge')
  equal(audit.filter(record => record.kind === 'cluster.work-commit-failed').length, 0, 'no host commit failed')
  log('audit', auditLines(kit, chainId, 600).map(line => line.split(' ')[0]).join(' '))
}
