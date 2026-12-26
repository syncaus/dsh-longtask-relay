// J01 journey: a person who just installed the plugin uses one chain to the end, in the web app, in a real browser.
// Fresh DSH_HOME (run.mjs setup: the plugin sits in the profile as an installed bundle), default settings, only the model
// endpoint is fake. Everything the person does goes through the page: the first sentence in the chat box, approving the
// verify commands, answering the head's question with options, saving a setting, rejecting the delivery with a reason
// and confirming it after the rework. Nothing the person or the plugin produces is written for them; the fake model
// writes what a model writes (the feature list, through the host's own write tool).
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchBrowser, loginUrl } from '../browser.mjs'
import { auditLines, chainOf, featuresOf, lastText } from '../lib.mjs'
import { cardWith, openInbox, openRelay, openSettings, pressGate, roleOf, rpText, sendChat, typeModal } from '../journey-kit.mjs'

export const sources = []
export const browser = true
export const workspaceAsDefault = true
export const timeout = 420

const SENTENCE = '请开一条接力链：给 demo 加两个小功能 F001 和 F002'
const QUESTION = 'F002 的输出用 JSON 还是纯文本？'
const REASON = 'README.md 缺少「用法」一节，请补上再交付'
const WAIT = { text: 'waiting for the person', delay: 3000 }

export default async function scenario(kit) {
  const { model, check, waitFor, log } = kit
  const state = { chainId: undefined, head: undefined, asked: false, rejectedSeen: false }
  const chain = () => (state.chainId === undefined ? undefined : chainOf(kit, state.chainId))
  const audit = () => (state.chainId === undefined ? [] : auditLines(kit, state.chainId, 400))
  // A reviewer gives its verdict once: after any tool result it ends the turn (a refusal is logged, not retried forever).
  const answered = body => {
    const last = lastText(kit, body)
    if (!/tool_result/.test(last)) return false
    if (!/"ok":\s*true/.test(last)) log('review refused', last.replace(/\s+/g, ' ').slice(0, 400))
    return true
  }
  const done = { text: 'done for this turn' }

  // The fake model: it plays every role from what the request says and what the chain record shows, as a model would
  // from its tool results.
  model.fallback = async (body, record) => {
    // The chain id is known from the index as soon as relay_start ran: settle it before the role is read from the record.
    if (state.chainId === undefined && state.head !== undefined) state.chainId = kit.engine.chainIndex.entries()[0]?.chainId
    const { role, feature } = state.chainId === undefined ? { role: 'none' } : await roleOf(kit, chain, record.session)
    if (role === 'feature-review') {
      if (answered(body)) return done
      return { tool: 'relay_review', input: { verdicts: [{ id: feature, verdict: 'match', evidence: 'check.js:1 exits 0, read in this session', setup: { data: 'real', peer: 'real' } }], summary: 'matches' } }
    }
    if (role === 'final-review') {
      if (answered(body)) return done
      const ids = featuresOf(kit, state.chainId).features.map(item => item.id)
      return { tool: 'relay_review', input: { verdicts: ids.map(id => ({ id, verdict: 'match', evidence: 'check.js:1 exits 0, read in this session' })), requirementsCheck: 'PLAN.md: the two demo features map to the feature list', summary: 'the delivery matches the plan' } }
    }
    const text = JSON.stringify(body.messages)
    if (state.chainId === undefined) {
      // The person's first sentence: the model starts a chain.
      if (text.includes(SENTENCE) && state.head === undefined) {
        state.head = record.session
        return { tool: 'relay_start', input: { objective: 'give demo two small features, F001 and F002' } }
      }
      return done
    }
    if (role !== 'head') return done
    const now = chain()
    if (now === undefined) return done
    if (/"ok":\s*false/.test(lastText(kit, body))) log('refused', lastText(kit, body).replace(/\s+/g, ' ').slice(0, 400))
    const dir = join(kit.ws, '.relay', state.chainId)
    if (now.status === 'initializing') {
      const doc = JSON.parse(readFileSync(join(dir, 'features.json'), 'utf8'))
      if ((doc.features ?? []).length === 0) {
        const item = id => ({ id, title: `feature ${id}`, priority: 1, passes: false, evidence: null, verify: 'node check.js', coverage: 'full', acceptance: [`running node check.js for ${id} exits 0`], files: [`src/${id}.js`], dependsOn: [], notes: '' })
        return { tools: [
          { tool: 'write', input: { file_path: join(dir, 'features.json'), content: JSON.stringify({ ...doc, verifyFull: 'node check.js', features: [item('F001'), item('F002')] }, null, 2) } },
          { tool: 'write', input: { file_path: join(dir, 'PLAN.md'), content: '# Plan\n\nDo F001, then F002; each is checked with node check.js.\n' } },
        ] }
      }
      return { tool: 'relay_checkpoint', input: { note: 'freeze the list' } }
    }
    if (now.status !== 'active') return WAIT
    const approved = audit().some(line => line.startsWith('commands.approved'))
    if (!approved) return WAIT
    if (!state.asked) {
      state.asked = true
      return { tool: 'relay_checkpoint', input: { note: 'one choice for the person', blocker: { kind: 'decision', who: 'human', action: QUESTION, options: ['JSON', '纯文本'], recommend: { option: 1, why: 'JSON 便于后续程序读取' } } } }
    }
    if (now.blocker != null) return WAIT
    const open = featuresOf(kit, state.chainId).features.filter(item => item.passes !== true)
    if (open.length > 0) {
      const next = open[0].id
      return { tool: 'relay_checkpoint', input: { features: [{ id: next, passes: true, evidence: `ran node check.js for ${next}: exit 0`, coverage: 'full' }], note: `${next} done` } }
    }
    if (now.sessions.some(session => typeof session.featureReview === 'string' && session.retiredAt == null)) return WAIT
    // As a model reading its tool results would: the last feature's review opens a few seconds after its pass; the head
    // finishes once every feature's review has said match (a finish before that skips the review not opened yet).
    const reviewed = audit().filter(line => line.startsWith('feature-review.passed ')).map(line => /"id":"([^"]+)"/.exec(line)?.[1])
    if (now.review?.outcome === undefined && !['F001', 'F002'].every(id => reviewed.includes(id))) return WAIT
    if (now.review?.outcome === 'rejected') {
      // The rework the person asked for, then the delivery again.
      if (text.includes(REASON)) state.rejectedSeen = true
      if (!existsSync(join(kit.ws, 'README.md'))) {
        return { tool: 'write', input: { file_path: join(kit.ws, 'README.md'), content: '# demo\n\n## 用法\n\nnode check.js\n' } }
      }
      return { tool: 'relay_finish', input: { evidence: 'README.md has its 用法 section now; every feature passes; node check.js exits 0' } }
    }
    if (now.review?.outcome === undefined) return { tool: 'relay_finish', input: { evidence: 'every feature passes; node check.js exits 0' } }
    return WAIT
  }

  const url = await loginUrl(kit)
  check(url !== undefined, 'the host printed its login URL on the console', kit.printed)
  if (url === undefined) return
  const { page, close } = await launchBrowser(kit.run)
  const shot = async (name) => { try { writeFileSync(join(kit.run, `${name}.png`), await page.screenshot()) } catch { /* the page is gone */ } }
  try {
    await page.goto(url)
    // ---- 1. the plugin is there, and one sentence in the chat starts a chain -------------------------------------
    const listed = await page.waitFor(`[...document.querySelectorAll('button, a, [role=button], [role=tab], [role=menuitem], [role=option]')].some(node => /长任务接力|Long-task relay/.test([node.innerText ?? '', node.getAttribute('aria-label') ?? '', node.getAttribute('title') ?? ''].join(' '))) || null`, 30000)
    check(listed === true, 'the installed plugin shows its panel entry in the sidebar', await page.evaluate('document.body.innerText.slice(0, 400)'))
    await sendChat(kit, page, SENTENCE)
    const started = await waitFor(() => {
      const entry = kit.engine.chainIndex.entries()[0]
      return entry === undefined ? undefined : entry.chainId ?? entry.id
    }, 'the chain', 60000)
    state.chainId = started ?? kit.engine.chainIndex.entries().map(entry => kit.engine.storeFor(entry.truthDir)).flatMap(store => store.listChains?.() ?? [])[0]?.chainId
    check(state.chainId !== undefined, 'the sentence typed in the chat started a chain', kit.engine.chainIndex.entries())
    if (state.chainId === undefined) return
    const frozen = await waitFor(() => chain()?.status === 'active', 'the list frozen', 60000)
    check(frozen === true, 'the head wrote the feature list and froze it', { status: chain()?.status, lastError: chain()?.lastError })

    // ---- 2. approve the commands, answer the question, save a setting ---------------------------------------------
    await openRelay(kit, page)
    await openInbox(page)
    const approveCard = await page.waitFor(`(() => { const card = ${cardWith('批准验证命令')}; return card ? true : null })()`, 30000)
    check(approveCard === true, 'the inbox shows the verify-command approval', await rpText(page))
    await page.evaluate(`${cardWith('批准验证命令')}.querySelector('.rp-btn-primary').click()`)
    const approvedNow = await waitFor(() => audit().some(line => line.startsWith('commands.approved')), 'commands approved', 15000)
    check(approvedNow === true, 'pressing approve approved the verify commands', audit().slice(-6))
    const gone = await page.waitFor(`!(${cardWith('批准验证命令')}) || null`, 10000)
    check(gone === true, 'the approval card left the inbox')

    const asked = await page.waitFor(`(() => { const card = [...document.querySelectorAll('article.rp-card')].find(node => node.innerText.includes(${JSON.stringify(QUESTION)})); return card ? card.innerText : null })()`, 60000)
    check(asked !== undefined && asked.includes('JSON') && asked.includes('纯文本'), 'the head\'s question shows with one button per option', asked ?? await rpText(page))
    await page.evaluate(`[...[...document.querySelectorAll('article.rp-card')].find(node => node.innerText.includes(${JSON.stringify(QUESTION)})).querySelectorAll('button')].find(node => node.innerText.includes('JSON')).click()`)
    const picked = await waitFor(() => chain()?.blocker == null && audit().some(line => line.startsWith('blocker.answered') || line.includes('"choice"')), 'the answer', 15000)
    check(picked === true, 'the pick answered the question and cleared it', { blocker: chain()?.blocker, audit: audit().slice(-6) })

    // At once, while the receipt of that press still shows: it goes 3 s later, and once took the form's state with it (#3).
    const engineBefore = kit.engine
    await openSettings(page)
    const field = await page.waitFor(`document.querySelector('#rp-set-field-stallMinutes') ? true : null`, 15000)
    check(field === true, 'the settings page shows the stall setting')
    // The page draws the cached settings first and reads them again on opening; a value typed before that read lands is
    // replaced by it (the save button stays off). A person sees the old value back and types it again: so does this.
    const saveReady = await page.waitFor(`(() => {
      if ([...document.querySelectorAll('.rp-set-bar button')].find(node => node.innerText.trim() === '保存并生效' && !node.disabled)) return true
      const input = document.querySelector('#rp-set-field-stallMinutes')
      if (input && input.value !== '20') {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '20')
        input.dispatchEvent(new Event('input', { bubbles: true }))
      }
      return null
    })()`, 10000)
    check(saveReady === true, 'the save button is enabled after the change')
    await page.evaluate(`[...document.querySelectorAll('.rp-set-bar button')].find(node => node.innerText.trim() === '保存并生效').click()`)
    const savedNote = await page.waitFor(`document.querySelector('.rp-set-bar [role=status]')?.innerText || null`, 15000)
    check(typeof savedNote === 'string' && savedNote.includes('已保存'), 'the page says the setting was saved', savedNote ?? await page.evaluate(`(document.querySelector('.rp-set-bar') ?? document.querySelector('.rp-page'))?.innerText.slice(0, 600)`))
    const receipt = await page.evaluate(`document.querySelector('.rp-receipt')?.innerText ?? null`)
    const noted = await page.waitFor(`document.querySelector('.rp-receipt') ? null : { status: document.querySelector('.rp-set-bar [role=status]')?.innerText ?? null }`, 10000)
    check(noted?.status?.includes('已保存') === true, 'it still says so once the receipt of the press before is gone', { receipt, noted })
    const told = await waitFor(() => model.requests.some(item => item.session === state.head && JSON.stringify(item.body.messages.slice(-3)).includes('relay_blocker_answer')), 'the head told', 30000)
    check(told === true, 'the head got the answer as <relay_blocker_answer>')
    check(kit.engine === engineBefore && kit.engine.config.stallMinutes === 20, 'the new value applies without a plugin restart', { stallMinutes: kit.engine.config.stallMinutes })
    const cfg = await kit.panel('getConfig')
    check(cfg.config.stallMinutes === 20, 'the panel reads the saved value back', cfg.config.stallMinutes)

    // ---- 3. reviews, then the delivery; reject it with a reason ---------------------------------------------------
    const delivered = await waitFor(() => chain()?.status === 'awaiting_acceptance', 'the first delivery', 150000)
    check(delivered === true, 'the chain went on through the feature reviews and the final review to the acceptance', { status: chain()?.status, pausedBy: chain()?.pausedBy, blocker: chain()?.blocker, review: chain()?.review })
    if (delivered !== true) return
    const featureReviews = chain().sessions.filter(session => typeof session.featureReview === 'string').map(session => session.featureReview)
    check(['F001', 'F002'].every(id => featureReviews.includes(id)), 'each feature had its own feature review', featureReviews)
    check(chain().review?.outcome === 'passed', 'the final review passed', chain().review)
    check(!audit().some(line => /^(chain\.paused|supervisor\.handoff|handoff\.)/.test(line)), 'the chain ran without a pause or a handoff while the person acted', audit().filter(line => /paused|handoff/.test(line)))
    await openInbox(page)
    const acceptCard = await page.waitFor(`(() => { const card = ${cardWith('待验收')}; return card ? true : null })()`, 30000)
    check(acceptCard === true, 'the inbox shows the acceptance card', await rpText(page))
    await page.evaluate(`[...${cardWith('待验收')}.querySelectorAll('button')].find(node => node.innerText.includes('查看并验收')).click()`)
    await pressGate(page, '驳回，退回修改')
    await typeModal(page, REASON)
    await page.evaluate(`[...document.querySelectorAll('.rp-modal-actions button')].find(node => node.innerText.trim() === '驳回').click()`)
    const rejected = await waitFor(() => chain()?.review?.outcome === 'rejected' || (chain()?.status === 'active' && audit().some(line => line.startsWith('chain.rejected'))), 'the rejection', 15000)
    check(rejected === true && audit().some(line => line.startsWith('chain.rejected') && line.includes('用法')), 'the rejection with its reason is recorded', audit().slice(-6))

    // ---- 4. the head reworks by the reason; the delivery comes again; confirm it -------------------------------------
    const again = await waitFor(() => chain()?.status === 'awaiting_acceptance', 'the second delivery', 120000)
    check(again === true, 'after the rework the chain waits for the acceptance again', { status: chain()?.status, review: chain()?.review })
    check(state.rejectedSeen, 'the head\'s request after the rejection carried the person\'s reason')
    check(existsSync(join(kit.ws, 'README.md')) && readFileSync(join(kit.ws, 'README.md'), 'utf8').includes('## 用法'), 'the rework did what the reason asked (README.md has 用法)')
    if (again !== true) return
    await openInbox(page)
    await page.waitFor(`(() => { const card = ${cardWith('待验收')}; return card ? true : null })()`, 30000)
    await page.evaluate(`[...${cardWith('待验收')}.querySelectorAll('button')].find(node => node.innerText.includes('查看并验收')).click()`)
    await pressGate(page, '确认完成')
    await page.waitFor(`document.querySelector('.rp-modal-actions') ? true : null`, 10000)
    await page.evaluate(`[...document.querySelectorAll('.rp-modal-actions button')].find(node => node.innerText.trim() === '确认完成').click()`)
    const finished = await waitFor(() => chain()?.status === 'done', 'done', 15000)
    check(finished === true && chain()?.review?.acceptedBy === 'human', 'confirming in the page finished the chain, accepted by the person', chain()?.review)
    const strip = await page.waitFor(`document.querySelector('.rp-page')?.innerText.includes('已完成验收') || null`, 15000)
    check(strip === true, 'the chain page says it is done', await rpText(page))
    const badge = await page.waitFor(`document.querySelector('.relay-nav-count') ? null : true`, 20000)
    check(badge === true, 'the sidebar badge is gone (nothing waits for the person)', await page.evaluate(`document.querySelector('.relay-nav-count')?.innerText ?? null`))

    // ---- 5. a reload still shows it -----------------------------------------------------------------------------
    await page.goto(url)
    await openRelay(kit, page)
    // The 「已结束」 toggle carries its count beside the label; it opens the finished chains in the rail.
    await page.waitFor(`(() => { const toggle = document.querySelector('.rp-ended-toggle'); if (!toggle) return null; if (!toggle.classList.contains('rp-open')) toggle.click(); return true })()`, 20000)
    const row = await page.waitFor(`(() => { const row = [...document.querySelectorAll('button, a, [role=button]')].find(node => (node.innerText ?? '').includes('give demo two small features')); if (!row) return null; row.click(); return true })()`, 20000)
    check(row === true, 'after a reload the finished chain is listed', await rpText(page))
    const kept = await page.waitFor(`document.querySelector('.rp-page')?.innerText.includes('已完成验收') || null`, 20000)
    check(kept === true, 'after a reload the chain page still says it is done', await rpText(page))
    const badgeAfter = await page.evaluate(`document.querySelector('.relay-nav-count')?.innerText ?? null`)
    check(badgeAfter === null, 'after a reload the badge stays at zero', badgeAfter)
    const listedAfter = await kit.panel('listChains')
    check(listedAfter.inbox.filter(item => item.chainId === state.chainId).length === 0, 'nothing of this chain is left in the inbox', listedAfter.inbox)
    log('audit', audit().map(line => line.split(' ')[0]).join(' '))
  } catch (error) {
    await shot('journey-first-user-error')
    throw error
  } finally {
    await shot('journey-first-user-end')
    await close()
  }
}

