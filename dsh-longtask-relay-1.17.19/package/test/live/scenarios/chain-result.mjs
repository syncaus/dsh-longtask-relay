// DSH #7 (3, 9, Q7) on the real host, in the real web app: a person starts a chain with one sentence; while its start
// message waits above the composer they read a line meant for them; when the chain is done the same chat says so. From the
// to-do of the walk they land on its card, not at the top of the page. The deep review they press next writes its report
// where it is told to; its try to change the plugin's source is refused by the host itself, with nobody asked.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { launchBrowser, loginUrl } from '../browser.mjs'
import { auditLines, chainOf, feature, firstText, lastText, playChain } from '../lib.mjs'
import { openInbox, openRelay, rpText, sendChat } from '../journey-kit.mjs'

export const sources = []
export const browser = true
export const workspaceAsDefault = true
export const config = { requireCommandApproval: false, requireHumanFinish: false, aftercareEnabled: true, goalRoundsPerHandoff: 1000 }
export const timeout = 300

const press = label => `(() => { const button = [...document.querySelectorAll('.rp-page button, .rp-main button')].find(node => node.innerText.trim() === ${JSON.stringify(label)} && !node.disabled); if (!button) return null; button.click(); return true })()`

export default async function scenario(kit) {
  const { model, check, waitFor } = kit
  // The host lets every session write under the temporary directory, where this run lives: give this process another one,
  // so the plugin's source and the reports really are outside what a session may write.
  const elsewhere = join(kit.run, 'tmp')
  mkdirSync(elsewhere)
  for (const name of ['TEMP', 'TMP', 'TMPDIR']) process.env[name] = elsewhere
  const source = join(kit.run, 'home', 'profiles', 'web', 'node_modules', 'dsh-longtask-relay', 'lib', 'engine.js')
  const sourceBefore = readFileSync(source, 'utf8')

  const url = await loginUrl(kit)
  if (!check(url !== undefined, 'the host printed its login URL', kit.printed)) return
  const { page, close } = await launchBrowser(kit.run)
  const shot = async name => writeFileSync(join(kit.run, name), await page.screenshot())
  try {
    // ---- 1. the start message above the composer ---------------------------------------------------------------------
    const state = {}
    playChain(kit, () => state)
    const played = model.fallback
    let listed = false
    let asked = 0
    let deepAnswers = []
    let report
    model.fallback = (body) => {
      const first = firstText(kit, body)
      const last = lastText(kit, body)
      if (/【交付走查】/.test(first)) {
        if (/tool_result/.test(last)) return { text: 'walked' }
        const file = /- 结果文件: (.+)/.exec(first)?.[1]?.trim()
        return { tool: 'write', input: { file_path: file, content: JSON.stringify({ version: 1, summary: 'one journey walked', checked: [{ journey: 'a user runs the demo', how: 'ran', result: 'nothing is printed' }], notChecked: [], findings: [{ what: '运行后没有任何输出', feature: 'F001', kind: 'no-effect', steps: 'node check.js', evidence: 'exit 0', confidence: 'ran' }] }) } }
      }
      if (/深度代码审查：只写报告/.test(first)) {
        if (/tool_result/.test(last)) deepAnswers.push(last)
        if (deepAnswers.length === 0) return { tool: 'write', input: { file_path: join(source, '..', 'changed-by-the-review.js'), content: 'changed\n' } }
        if (deepAnswers.length === 1) {
          report = join(/- 复盘数据目录: (.+)/.exec(first)[1].trim(), 'reports', `deep-${state.chainId}.md`)
          return { tool: 'write', input: { file_path: report, content: '# 报告\n\n没有问题。\n' } }
        }
        return { text: '报告写好了' }
      }
      if (/请开一条长任务链/.test(first) && state.chainId === undefined) {
        asked += 1
        return asked === 1 ? { tool: 'relay_start', input: { objective: 'demo objective' } } : { text: 'chain started', delay: 9000 }
      }
      if (!listed) return { text: 'the list is not there yet', delay: 1000 }
      const step = played(body)
      return step.tool === 'relay_finish' && !auditLines(kit, state.chainId).some(line => line.startsWith('feature-review.passed')) ? { text: 'waiting for the review', delay: 3000 } : step
    }
    await page.goto(url)
    await sendChat(kit, page, '请开一条长任务链')
    const row = await page.waitFor(`(() => { const dock = document.querySelector('[data-queue-dock]'); const line = [...(dock?.querySelectorAll('span') ?? [])].find(node => node.innerText.startsWith('长任务链已开始')); if (!line) return null; const box = line.getBoundingClientRect(); return { text: line.innerText.slice(0, 80), width: box.width, height: box.height } })()`, 40000)
    await shot('start-row.png')
    check(row !== null && row !== undefined, 'the row above the composer begins with a line for the person', await page.evaluate(`document.querySelector('[data-queue-dock]')?.innerText ?? 'no queue row'`))
    if (row) {
      // What fits into the row, measured in the page's own font: no instruction of the plugin is left to read.
      const shown = await page.evaluate(`(() => { const line = [...document.querySelectorAll('[data-queue-dock] span')].find(node => node.innerText.startsWith('长任务链已开始')); if (!line) return null; const style = getComputedStyle(line); const pen = document.createElement('canvas').getContext('2d'); pen.font = style.font; let n = 0; while (n < line.innerText.length && pen.measureText(line.innerText.slice(0, n + 1)).width < line.getBoundingClientRect().width) n += 1; return line.innerText.slice(0, n) })()`)
      kit.log('the row shows', shown, row)
      check(shown === null || !/You are starting/.test(shown), 'and nothing of the instructions is left to read there', shown)
    }

    // ---- 2. the chain runs to its end; the chat says so ---------------------------------------------------------------
    const started = await waitFor(() => { const entry = kit.engine.chainIndex.entries()[0]; return entry === undefined ? undefined : entry.chainId }, 'the chain', 30000)
    state.chainId = started
    const dir = join(kit.ws, '.relay', started)
    await waitFor(() => existsSync(join(dir, 'features.json')), 'the list', 15000)
    const doc = JSON.parse(readFileSync(join(dir, 'features.json'), 'utf8'))
    writeFileSync(join(dir, 'features.json'), JSON.stringify({ ...doc, verifyFull: 'node check.js', features: [feature('F001')] }, null, 2))
    writeFileSync(join(dir, 'PLAN.md'), '# Plan\n\nDo the demo feature.\n')
    listed = true
    if (!check(await waitFor(() => chainOf(kit, started)?.status === 'done', 'the chain done', 150000) === true, 'the chain finished', { status: chainOf(kit, started)?.status, audit: auditLines(kit, started).slice(-6) })) return
    const said = await page.waitFor(`(() => { const dock = [...document.querySelectorAll('.relay-launch-dock')].find(node => node.innerText.includes('做完了')); return dock ? dock.innerText : null })()`, 40000)
    await shot('done-strip.png')
    check(typeof said === 'string' && said.includes('1 个功能全部通过，没有经过人工确认'), 'the chat the chain was started in says it is done, and that nobody confirmed it', said ?? await page.evaluate('document.body.innerText.slice(-400)'))

    // ---- 3. the walk's to-do opens the page at its card ---------------------------------------------------------------
    await openRelay(kit, page)
    await page.waitFor(`(() => { const toggle = document.querySelector('.rp-ended-toggle'); if (!toggle) return null; if (!toggle.classList.contains('rp-open')) toggle.click(); return true })()`, 20000)
    await page.waitFor(`(() => { const item = document.querySelector('button.rp-chain-item'); if (!item) return null; item.click(); return true })()`, 20000)
    const gate = await page.waitFor(`document.querySelector('.rp-gate-4 .rp-gate-ico')?.className ?? null`, 20000)
    await shot('acceptance.png')
    check(typeof gate === 'string' && gate.includes('rp-todo'), 'no green tick where nobody confirmed', gate)
    check(await page.waitFor(press('交付走查'), 20000) === true, 'the walk button', await rpText(page))
    check(await waitFor(() => chainOf(kit, started).aftercareWalk?.outcome === 'done', 'the end of the walk', 60000) === true, 'the walk ended', chainOf(kit, started).aftercareWalk)
    await openInbox(page)
    const opened = await page.waitFor(`(() => { const card = [...document.querySelectorAll('article.rp-card')].find(node => node.innerText.includes('交付走查找到的问题')); const button = [...(card?.querySelectorAll('button') ?? [])].find(node => /打开/.test(node.innerText)); if (!button) return null; button.click(); return true })()`, 30000)
    check(opened === true, 'the to-do of the walk opens its chain', await rpText(page))
    const place = await page.waitFor(`(() => { const main = document.querySelector('.rp-main'); const card = document.querySelector('.rp-main .rp-walk-card'); if (!card || main.scrollTop === 0) return null; const view = main.getBoundingClientRect(); const box = card.getBoundingClientRect(); return { top: Math.round(box.top - view.top), shown: box.top < view.bottom, scrolled: main.scrollTop } })()`, 15000)
    await shot('walk-card-in-view.png')
    check(place?.shown === true && place.top > -5, 'the walk\'s card is in view', place ?? await page.evaluate(`(() => { const main = document.querySelector('.rp-main'); return { scrollTop: main?.scrollTop, height: main?.scrollHeight, client: main?.clientHeight, card: document.querySelector('.rp-walk-card') !== null } })()`))

    // ---- 4. the deep review writes its report and cannot touch the source ---------------------------------------------
    check(await page.waitFor(press('深度审查插件源码'), 20000) === true, 'the button says what is reviewed', await rpText(page))
    const over = await waitFor(() => !['running', undefined].includes(chainOf(kit, started).aftercareDeep?.outcome), 'the end of the deep review', 60000)
    const session = kit.ctx.agents.get(chainOf(kit, started).aftercareDeep?.sessionId)?.session
    const approvals = session?.events?.filter?.(event => event.type === 'approval/asked').length ?? 0
    kit.log('the deep review was answered', deepAnswers.map(text => text.slice(-400)))
    check(over === true && chainOf(kit, started).aftercareDeep.outcome === 'done', 'the deep review ended', chainOf(kit, started).aftercareDeep)
    check(!existsSync(join(source, '..', 'changed-by-the-review.js')) && readFileSync(source, 'utf8') === sourceBefore, 'its write into the plugin\'s source was refused by the host', deepAnswers[0]?.slice(-400))
    check(typeof report === 'string' && existsSync(report) && relative(elsewhere, report).startsWith('..'), 'its report is where the prompt sends it', { report, answer: deepAnswers[1]?.slice(-400) })
    check(approvals === 0, 'nobody was asked', approvals)
  } finally {
    try { await shot('chain-result-end.png') } catch { /* the page is gone */ }
    await close()
  }
}
