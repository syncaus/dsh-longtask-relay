// DSH #8 (Q1, Q2) on the real host, through the real panel: the person picks a review model on the settings page; the
// feature review and the final review send their requests on it, the head does not; on the finished chain they press
// 「交付走查」, the walk runs on it too, writes its result with the host's own write tool outside its workspace without
// anyone being asked, and the person registers one finding as a defect and dismisses the other. The report command over
// this host's own audit logs then counts that defect for the model that worked and the model that reviewed (DSH #10 Q6).
import { execFile } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { launchBrowser, loginUrl } from '../browser.mjs'
import { auditLines, chainOf, feature, firstText, lastText, playChain, startChain } from '../lib.mjs'
import { openRelay, openSettings, rpText } from '../journey-kit.mjs'

export const sources = []
export const browser = true
export const config = { requireCommandApproval: false, requireHumanFinish: false, aftercareEnabled: true }
export const timeout = 300

const MODELS = ['deepseek-flash', 'deepseek-v4-pro']
const pressText = label => `(() => { const button = [...document.querySelectorAll('.rp-page button')].find(node => node.innerText.trim() === ${JSON.stringify(label)} && !node.disabled); if (!button) return null; button.click(); return true })()`

export default async function scenario(kit) {
  const { model, check, waitFor, log } = kit
  // The host lets every session write under the temporary directory, where this run lives: give this process another one,
  // so the walk's result file really is outside what the session may write.
  const elsewhere = join(kit.run, 'tmp')
  mkdirSync(elsewhere)
  for (const name of ['TEMP', 'TMP', 'TMPDIR']) process.env[name] = elsewhere

  const url = await loginUrl(kit)
  if (!check(url !== undefined, 'the host printed its login URL', kit.printed)) return
  const { page, close } = await launchBrowser(kit.run)
  try {
    // ---- 1. the review model, on the settings page ------------------------------------------------------------------
    const note = `[...document.querySelectorAll('button')].find(node => node.innerText.trim() === '继续')`
    const closeNote = async () => { if (await page.waitFor(`${note} && !${note}.disabled ? true : null`, 5000) === true) { await page.evaluate(`${note}.click()`); await page.waitFor(`${note} ? null : true`, 10000) } }
    const probe = await kit.open()
    const fallback = probe.model.current()
    const strong = MODELS.find(id => id !== fallback.model)
    const chosen = `${fallback.provider}/${strong}`
    await page.goto(url)
    await closeNote()
    await openRelay(kit, page)
    await openSettings(page)
    const offered = await page.waitFor(`(() => { const list = [...document.querySelectorAll('#rp-set-field-reviewModel-models option')].map(node => node.value); return list.length > 0 ? list : null })()`, 20000)
    check(offered?.includes(chosen) === true, 'the settings page offers the host\'s models', offered)
    const ready = await page.waitFor(`(() => {
      if ([...document.querySelectorAll('.rp-set-bar button')].find(node => node.innerText.trim() === '保存并生效' && !node.disabled)) return true
      const input = document.querySelector('#rp-set-field-reviewModel')
      if (input && input.value !== ${JSON.stringify(chosen)}) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(chosen)})
        input.dispatchEvent(new Event('input', { bubbles: true }))
      }
      return null
    })()`, 10000)
    check(ready === true, 'the review model can be saved', await rpText(page))
    await page.evaluate(`[...document.querySelectorAll('.rp-set-bar button')].find(node => node.innerText.trim() === '保存并生效').click()`)
    check(await waitFor(() => kit.engine.config.reviewModel === chosen, 'the setting', 30000) === true, 'the saved model is in force', kit.engine.config.reviewModel)

    // ---- 2. a chain to its end: who ran on which model ---------------------------------------------------------------
    const state = {}
    const { agent, chainId } = await startChain(kit, [feature('F001')])
    state.chainId = chainId
    playChain(kit, () => state)
    const played = model.fallback
    const seen = {}
    let result
    model.fallback = (body) => {
      const first = firstText(kit, body)
      const kind = /【交付走查】/.test(first) ? 'walk' : /<relay_feature_review>/.test(first) ? 'feature-review' : /<relay_review>/.test(first) ? 'final-review' : /HEAD-SESSION/.test(first) ? 'head' : undefined
      if (kind !== undefined) (seen[kind] ??= new Set()).add(body.model)
      if (kind !== 'walk') {
        const step = played(body)
        // As a model reading its tool results would, the head finishes once the feature's review answered.
        return step.tool === 'relay_finish' && !auditLines(kit, chainId).some(line => line.startsWith('feature-review.passed')) ? { text: 'waiting for the review', delay: 3000 } : step
      }
      if (/tool_result/.test(lastText(kit, body))) { log('the write answered', lastText(kit, body).slice(0, 200)); return { text: 'walked one journey, found two problems' } }
      result = /- 结果文件: (.+)/.exec(first)?.[1]?.trim()
      return { tool: 'write', input: { file_path: result, content: JSON.stringify({
        version: 1, summary: 'one journey walked', checked: [{ journey: 'a user runs the demo', how: 'ran', result: 'nothing is printed' }], notChecked: [],
        findings: [
          { what: '运行后没有任何输出', feature: 'F001', kind: 'no-effect', steps: 'node check.js', evidence: 'exit 0, no output', confidence: 'ran' },
          { what: '没有使用说明', kind: 'other', steps: 'open the folder', evidence: 'no README', confidence: 'read' },
        ],
      }) } }
    }
    await kit.say(agent.id, 'HEAD-SESSION: go on')
    if (!check(await waitFor(() => chainOf(kit, chainId)?.status === 'done', 'the chain done', 120000) === true, 'the chain finished', { status: chainOf(kit, chainId)?.status, audit: auditLines(kit, chainId).slice(-6) })) return
    for (const kind of ['feature-review', 'final-review']) check(JSON.stringify([...(seen[kind] ?? [])]) === JSON.stringify([strong]), `the ${kind} ran on the chosen model only`, [...(seen[kind] ?? [])])
    check(seen.head?.has(strong) === false, 'the head stayed on its own model', [...(seen.head ?? [])])

    // ---- 3. the walk, from its button ------------------------------------------------------------------------------
    await page.goto(url)
    await openRelay(kit, page)
    await page.waitFor(`(() => { const toggle = document.querySelector('.rp-ended-toggle'); if (!toggle) return null; if (!toggle.classList.contains('rp-open')) toggle.click(); return true })()`, 20000)
    await page.waitFor(`(() => { const row = document.querySelector('button.rp-chain-item'); if (!row) return null; row.click(); return true })()`, 20000)
    check(await page.waitFor(pressText('交付走查'), 20000) === true, 'the finished chain has the walk button', await rpText(page))
    await waitFor(() => chainOf(kit, chainId).aftercareWalk?.sessionId, 'the walk session', 30000)
    const ended = await waitFor(() => !['running', undefined].includes(chainOf(kit, chainId).aftercareWalk?.outcome), 'the end of the walk', 45000)
    const walkSession = chainOf(kit, chainId).aftercareWalk?.sessionId
    const asked = kit.ctx.agents.get(walkSession)?.session?.events?.filter?.(event => event.type === 'approval/asked').length ?? 0
    check(ended === true && chainOf(kit, chainId).aftercareWalk.outcome === 'done', 'the walk ended with its result taken up', { walk: chainOf(kit, chainId).aftercareWalk, asked })
    check(asked === 0, 'nobody was asked to approve the write', asked)
    check(typeof result === 'string' && relative(kit.ws, result).startsWith('..') && relative(elsewhere, result).startsWith('..'), 'the result file is outside the workspace and the temporary directory', { result })
    check(JSON.stringify([...(seen.walk ?? [])]) === JSON.stringify([strong]), 'the walk ran on the chosen model', [...(seen.walk ?? [])])

    // ---- 4. the person decides -------------------------------------------------------------------------------------
    const card = await page.waitFor(`document.querySelector('.rp-walk-card')?.innerText.includes('运行后没有任何输出') ? document.querySelector('.rp-walk-card').innerText : null`, 30000)
    check(typeof card === 'string' && card.includes('没有使用说明'), 'the chain page lists both findings', card ?? await rpText(page))
    await page.evaluate(`(() => { document.querySelector('.rp-walk-card').scrollIntoView() })()`)
    await kit.sleep(500)
    writeFileSync(join(kit.run, 'walk-card.png'), await page.screenshot())
    const press = (what, label) => page.evaluate(`[...[...document.querySelectorAll('.rp-walk-card .rp-problem-row')].find(row => row.innerText.includes(${JSON.stringify(what)})).querySelectorAll('button')].find(node => node.innerText.trim() === ${JSON.stringify(label)}).click()`)
    await press('运行后没有任何输出', '登记为缺陷')
    check(await waitFor(() => auditLines(kit, chainId, 400).some(line => line.startsWith('defect.reported') && line.includes('运行后没有任何输出')), 'the defect', 15000) === true, 'pressing register made it a defect', auditLines(kit, chainId).slice(-4))
    check(await page.waitFor(`document.querySelector('.rp-walk-card')?.innerText.includes('已登记 D1') || null`, 15000) === true, 'the row says what it was registered as', await rpText(page))
    await page.waitFor(`[...document.querySelectorAll('.rp-walk-card button')].every(node => !node.disabled) || null`, 10000)
    await press('没有使用说明', '不是问题')
    check(await waitFor(() => auditLines(kit, chainId, 400).some(line => line.startsWith('walk.dismissed')), 'the dismissal', 15000) === true, 'the other one is no defect')
    const listed = await kit.panel('listChains')
    check(listed.inbox.every(item => item.chainId !== chainId), 'nothing of this chain waits any more', listed.inbox)

    // ---- 5. the report over all chains, as its command prints it -----------------------------------------------------
    const report = async (...more) => (await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../../../scripts/relay-report.mjs', import.meta.url)), '--home', kit.engine.homeDir(), ...more], { encoding: 'utf8' })).stdout
    const { byModel, chains } = JSON.parse(await report('--json'))
    const counted = rows => rows.map(row => [row.model, row.features, row.sentBack, row.walkedFeatures, row.slipped])
    check(JSON.stringify(counted(byModel.workers)) === JSON.stringify([[`${fallback.provider}/${fallback.model}`, 1, 0, 1, 1]]), 'the report counts the defect for the model that worked', byModel)
    check(JSON.stringify(counted(byModel.reviewers)) === JSON.stringify([[chosen, 1, 0, 1, 1]]), 'and for the model that reviewed', byModel.reviewers)
    check(chains.length === 1 && chains[0].walked === true && byModel.delivered.undecided === 0 && byModel.delivered.byKind['no-effect'] === 1, 'the chain counts as walked, with every finding decided', { chains, delivered: byModel.delivered })
    const printed = await report()
    writeFileSync(join(kit.run, 'report.txt'), printed)
    check(printed.includes(`${chosen}：打回 0%（0/1），每百个功能 100 个缺陷（1 个缺陷，走查过的功能 1 个）`), 'the text says so too', printed)
  } finally {
    try { writeFileSync(join(kit.run, 'delivery-walk-end.png'), await page.screenshot()) } catch { /* the page is gone */ }
    await close()
  }
}
