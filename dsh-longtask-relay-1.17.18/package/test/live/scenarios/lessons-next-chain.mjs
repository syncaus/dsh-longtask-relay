// DSH #9 (Q4, Q5) on the real host, through the real panel, over two chains of one project: the first is finished and has a
// registered defect; the person presses 「开始复盘」, reads its conclusion on the chain page and adopts its lesson; the
// second chain's feature reviewer is told the requirement and sends the feature back once for it.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchBrowser, loginUrl } from '../browser.mjs'
import { auditLines, chainOf, feature, firstText, lastText, playChain, startChain } from '../lib.mjs'
import { openRelay, rpText } from '../journey-kit.mjs'

export const sources = []
export const browser = true
export const config = { requireCommandApproval: false, requireHumanFinish: false, aftercareEnabled: true }
export const timeout = 420

const RULE = '每个新页面都要能从菜单进入，评审时写出入口在哪个文件'
const press = (label, scope = '.rp-page') => `(() => { const button = [...document.querySelectorAll('${scope} button')].find(node => node.innerText.trim() === ${JSON.stringify(label)} && !node.disabled); if (!button) return null; button.click(); return true })()`

export default async function scenario(kit) {
  const { model, check, waitFor, log } = kit
  // As in delivery-walk: the report directory has to be outside what the host lets every session write.
  const elsewhere = join(kit.run, 'tmp')
  mkdirSync(elsewhere)
  for (const name of ['TEMP', 'TMP', 'TMPDIR']) process.env[name] = elsewhere

  const url = await loginUrl(kit)
  if (!check(url !== undefined, 'the host printed its login URL', kit.printed)) return
  const defaultsFile = join(kit.ws, '.relay', 'defaults.json')
  const told = { reviews: [], sentBack: 0 }

  /** Plays one chain to its end; a feature reviewer told the requirement sends the feature back the first time. */
  const runChain = async (tag) => {
    const state = {}
    const started = await startChain(kit, [feature('F001')], { tag, objective: tag })
    state.chainId = started.chainId
    playChain(kit, () => state)
    const played = model.fallback
    model.fallback = (body) => {
      const first = firstText(kit, body)
      if (/longtask-relay 复盘】/.test(first)) {
        if (/tool_result/.test(lastText(kit, body))) { log('the write answered', lastText(kit, body).slice(0, 160)); return { text: '复盘完成' } }
        const home = /- 复盘数据目录: (.+)/.exec(first)[1].trim()
        const report = join(home, 'reports', `${state.chainId}.md`)
        return { tools: [
          { tool: 'write', input: { file_path: report, content: '# 复盘\n\n漏在验收条目。\n' } },
          { tool: 'write', input: { file_path: /- 结果文件: (.+)/.exec(first)[1].trim(), content: JSON.stringify({ version: 1, summary: '缺陷漏在验收条目这一关', report, lessons: [{ text: RULE, defects: ['D1'], put: 'requirement' }] }) } },
        ] }
      }
      if (/<relay_feature_review>/.test(first) && !/tool_result/.test(lastText(kit, body))) {
        const has = first.includes(RULE)
        told.reviews.push(`${tag}:${has}`)
        if (has && told.sentBack === 0) {
          told.sentBack += 1
          return { tool: 'relay_review', input: { verdicts: [{ id: 'F001', verdict: 'mismatch', findings: `src/F001.js: 不满足「${RULE}」，没有菜单入口` }], summary: 'a standing requirement is not met' } }
        }
      }
      const step = played(body)
      return step.tool === 'relay_finish' && !auditLines(kit, state.chainId, 400).some(line => line.startsWith('feature-review.passed')) ? { text: 'waiting for the review', delay: 3000 } : step
    }
    await kit.say(started.agent.id, `${tag}: go on`)
    const done = await waitFor(() => chainOf(kit, state.chainId)?.status === 'done', `${tag} done`, 120000)
    check(done === true, `${tag}: the chain finished`, { status: chainOf(kit, state.chainId)?.status, audit: auditLines(kit, state.chainId, 400).slice(-6) })
    return state.chainId
  }

  const firstChain = await runChain('FIRST-CHAIN')
  await kit.panel('reportProblem', firstChain, 'F001 页面没有入口')

  const { page, close } = await launchBrowser(kit.run)
  try {
    await page.goto(url)
    const note = `[...document.querySelectorAll('button')].find(node => node.innerText.trim() === '继续')`
    if (await page.waitFor(`${note} && !${note}.disabled ? true : null`, 5000) === true) { await page.evaluate(`${note}.click()`); await page.waitFor(`${note} ? null : true`, 10000) }
    await openRelay(kit, page)
    await page.waitFor(`(() => { const toggle = document.querySelector('.rp-ended-toggle'); if (!toggle) return null; if (!toggle.classList.contains('rp-open')) toggle.click(); return true })()`, 20000)
    await page.waitFor(`(() => { const row = document.querySelector('button.rp-chain-item'); if (!row) return null; row.click(); return true })()`, 20000)
    check(await page.waitFor(press('开始复盘'), 20000) === true, 'the finished chain has the follow-up button', await rpText(page))
    const card = await page.waitFor(`document.querySelector('.rp-retro-card')?.innerText.includes(${JSON.stringify(RULE)}) ? document.querySelector('.rp-retro-card').innerText : null`, 60000)
    check(typeof card === 'string' && card.includes('缺陷漏在验收条目这一关') && card.includes(`${firstChain}.md`), 'the chain page shows the conclusion, the report and the lesson', card ?? { page: await rpText(page), aftercare: chainOf(kit, firstChain).aftercare })
    check(!existsSync(defaultsFile), 'nothing is in the project\'s defaults before the person decides')
    await page.evaluate(`document.querySelector('.rp-retro-card').scrollIntoView()`)
    await kit.sleep(500)
    writeFileSync(join(kit.run, 'retro-card.png'), await page.screenshot())
    await page.waitFor(press('采用', '.rp-retro-card'), 10000)
    check(await page.waitFor(`document.querySelector('.rp-retro-card')?.innerText.includes('已采用') || null`, 15000) === true, 'the lesson is marked adopted', await rpText(page))
    check(existsSync(defaultsFile) && JSON.parse(readFileSync(defaultsFile, 'utf8')).standingRulings === RULE, 'the requirement is in .relay/defaults.json')
  } finally {
    try { writeFileSync(join(kit.run, 'lessons-end.png'), await page.screenshot()) } catch { /* the page is gone */ }
    await close()
  }

  const secondChain = await runChain('SECOND-CHAIN')
  log('reviews told the requirement', told.reviews)
  check(told.reviews[0] === 'FIRST-CHAIN:false', 'the first chain\'s reviewer had no such requirement', told.reviews)
  check(told.reviews.filter(line => line === 'SECOND-CHAIN:true').length >= 2 && !told.reviews.includes('SECOND-CHAIN:false'), 'each feature review of the second chain was told it', told.reviews)
  const lines = auditLines(kit, secondChain, 400)
  check(lines.some(line => line.startsWith('feature-review.failed') || line.startsWith('feature.reopened')), 'the second chain\'s feature was sent back for it', lines.map(line => line.split(' ')[0]).join(' '))
  check(chainOf(kit, secondChain).projectDefaults?.status === 'approved', 'the adopted content needed no second approval', chainOf(kit, secondChain).projectDefaults)
}
