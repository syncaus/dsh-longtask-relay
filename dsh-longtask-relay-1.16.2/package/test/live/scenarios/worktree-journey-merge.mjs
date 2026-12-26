// Review of 1.15.0, H04 3 (C01c): a user journey that walks the work of two worktree groups. The head keeps running goal
// rounds (on the host the next one starts milliseconds after each idle), so the plugin's idle evaluation never gets as
// far as merging. When the second group's worker passes the last feature the journey depends on, the plugin merges both
// groups right away, pausing the head's goal while it runs git and resuming it after, and tells the head the groups are
// merged and it can go on. The head walks the journey in the workspace and finishes; the chain reaches the acceptance.
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { auditLines, chainOf, feature, launchCluster, sessionCwd, storeOf } from '../lib.mjs'

export const config = { requireCommandApproval: true, featureReview: false, requireHumanAcceptedCoverage: false, worktreeReserveGiB: 1, worktreeBudgetGiB: 0.2 }
export const timeout = 240
export const sources = ['H04']

const IDS = ['F001', 'F002']
// The journey's check reads both groups' files in the workspace: it passes only once both are merged.
const JOURNEY_VERIFY = 'node -e "for (const f of [\'src/F001.js\', \'src/F002.js\']) require(\'fs\').accessSync(f)"'

export default async (kit) => {
  const { log, waitFor, check, equal, ws } = kit
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const steps = new Map()
  let chainId
  let headRounds = 0
  let toldMerged = null
  let journeyAsked = false
  let ownAsked = false
  let finishAsked = false
  const answer = (role, body) => {
    if (role === 'worker') {
      const cwd = sessionCwd(body)
      const id = IDS.find(item => /<relay_delegation>[\s\S]*/.exec(JSON.stringify(body.messages.slice(0, 6)))?.[0].includes(item))
      const step = (steps.get(id) ?? 0) + 1
      steps.set(id, step)
      if (step === 1) return { tool: 'write', input: { file_path: join(cwd, 'src', `${id}.js`), content: `export const ${id} = true\n` } }
      // The second group's worker comes in later: its pass is the last one the journey waits for.
      if (step === 2) return { tool: 'relay_checkpoint', input: { features: [{ id, passes: true, evidence: `wrote src/${id}.js; node check.js exits 0`, coverage: 'full' }] }, delay: id === 'F002' ? 6000 : 0 }
      return { text: `${id} is done` }
    }
    if (role === 'head') {
      headRounds += 1
      const chain = chainId === undefined ? undefined : chainOf(kit, chainId)
      const doc = chainId === undefined ? undefined : storeOf(kit, chainId)?.readFeatures(chainId)
      if (toldMerged === null && JSON.stringify(body.messages).includes('<relay_groups_merged>')) {
        toldMerged = Date.now()
        log('head told: groups merged')
      }
      if (toldMerged !== null && !journeyAsked && chain?.status === 'active') {
        journeyAsked = true
        return { tool: 'relay_checkpoint', input: { features: [{ id: 'J001', passes: true, evidence: 'walked F001 then F002 in the workspace', coverage: 'full' }] } }
      }
      // The head's own feature, worked on all along (so it is busy under its goal, not a head that only waits: H02).
      if (journeyAsked && !ownAsked && chain?.status === 'active') {
        ownAsked = true
        return { tool: 'relay_checkpoint', input: { features: [{ id: 'H001', passes: true, evidence: 'node check.js exits 0', coverage: 'full' }] } }
      }
      // A finish asked for while the check after the merges runs is refused; <relay_finish_ready> says when to ask again.
      const ready = JSON.stringify(body.messages.at(-1) ?? null).includes('<relay_finish_ready>')
      if (chain?.status === 'active' && doc?.features.every(item => item.passes === true) && (!finishAsked || ready)) {
        finishAsked = true
        return { tool: 'relay_finish', input: { evidence: 'every feature passes; the journey walks both groups in the workspace' } }
      }
      // Busy at once again, as a head working under its goal is.
      return { text: 'working on my own part', delay: 1500 }
    }
    return undefined
  }
  const started = await launchCluster(kit, {
    features: [...IDS.map(id => feature(id)), feature('H001'), feature('J001', { title: 'a new user walks F001 then F002', journey: 'a new user', dependsOn: IDS, files: ['src/J001.js'], verify: JOURNEY_VERIFY })],
    groups: IDS.map((id, at) => ({ title: `group ${at + 1}`, features: [id], isolation: 'worktree', reason: 'own file' })),
    answer,
    before: async (id) => {
      chainId = id
      const { commands } = kit.engine.commandsOf(id, storeOf(kit, id).readFeatures(id))
      await kit.panel('approveCommands', id, commands.filter(entry => entry.approved !== true).map(entry => entry.command))
    },
  })
  chainId = started.chainId
  const audit = () => storeOf(kit, chainId)?.readAudit(chainId, 800) ?? []
  const lastPass = await waitFor(() => audit().find(record => record.kind === 'feature.passed' && record.detail?.id === 'F002'), 'the last group feature passes', 90000)
  check(lastPass !== undefined, 'the second group\'s worker passed the last feature the journey depends on')
  const merged = await waitFor(() => audit().filter(record => record.kind === 'cluster.merged').length >= 2 && audit(), 'both groups merged', 60000)
  check(merged !== undefined, 'both groups were merged before any finish', auditLines(kit, chainId, 800).slice(-30))
  // The goal is resumed once the merges and the checks after them are done.
  await waitFor(() => { const all = audit(); const second = all.map(record => record.kind).lastIndexOf('cluster.merged'); return all.some((record, index) => index > second && record.kind === 'goal.resumed') }, 'the goal resumed', 60000)
  const records = audit()
  const at = kind => records.findIndex(record => kind(record))
  const passedAt = at(record => record.kind === 'feature.passed' && record.detail?.id === 'F002')
  const pausedAt = at(record => record.kind === 'goal.paused' && record.detail?.why === 'merge')
  const mergedAt = records.map((record, index) => (record.kind === 'cluster.merged' ? index : -1)).filter(index => index >= 0)
  const resumedAt = records.findIndex((record, index) => record.kind === 'goal.resumed' && index > (mergedAt[1] ?? Infinity))
  check(pausedAt > passedAt && mergedAt.length >= 2 && pausedAt < mergedAt[0], 'the head\'s goal was paused after the last pass and before the merges', { passedAt, pausedAt, mergedAt })
  check(resumedAt > 0, 'the head\'s goal was resumed after the merges', { resumedAt })
  const seconds = (Date.parse(records[mergedAt[1]].at) - Date.parse(records[passedAt].at)) / 1000
  // On the pass itself: the goal paused within moments of it and the first merge seconds later (the 1.15.0 idle path, when
  // it got through at all, came at some later idle of the head).
  const since = index => (Date.parse(records[index].at) - Date.parse(records[passedAt].at)) / 1000
  check(pausedAt > 0 && since(pausedAt) < 2 && since(mergedAt[0]) < 6, 'merged on the pass itself, not at some later idle', { paused: pausedAt > 0 ? since(pausedAt) : null, firstMerge: since(mergedAt[0]), seconds })
  check(records.slice(0, mergedAt[1]).every(record => record.kind !== 'chain.finish-requested'), 'no finish merged them')
  const told = await waitFor(() => toldMerged !== null, 'the head is told', 30000)
  check(told === true, 'the head received <relay_groups_merged>: merged, it can go on')
  const delivered = await waitFor(() => ['awaiting_acceptance', 'done'].includes(chainOf(kit, chainId)?.status) && chainOf(kit, chainId), 'the delivery', 100000)
  const chain = chainOf(kit, chainId)
  check(delivered?.status === 'awaiting_acceptance', 'the head passed the journey in the workspace and the chain waits for the person\'s acceptance', { status: chain?.status, lastError: chain?.lastError, blocker: chain?.blocker })
  equal((chain?.launchPlan?.results ?? []).map(item => item.merge?.status ?? null), ['merged', 'merged'], 'both groups merged')
  for (const id of IDS) check(git(ws, 'show', `HEAD:src/${id}.js`).includes(id), `src/${id}.js is in the workspace`)
  equal(audit().filter(record => record.kind === 'cluster.merged').length, 2, 'each group merged once')
  log('head rounds', headRounds, 'merged', seconds, 's after the last pass')
  log('audit', auditLines(kit, chainId, 800).map(line => line.split(' ')[0]).join(' '))
}
