// U06a: the panel's actions pressed in a real browser (Edge or Chrome over test/live/browser.mjs) on the real host.
// Two chains wait for their verify commands to be approved, and one of them later sits in its final review.
//   M43  「信任」 ticked on chain A goes with A's approval only: B's approval right after is not trusted, and A's tick is gone.
//   M42  the to-do of a chain approved from the inbox leaves the page at once, with more than one chain on it.
//   X02  a pause pressed on the chain page reads 「你暂停了自动推进」.
//   M44  chain A's features.json changed by hand, changed again after the person opened the diff: adopting is refused and
//        the dialog shows the file as it is now; adopting that goes through.
//   L22  the owner's calls through the real Gateway are not refused, and the adoption is audited as `human`.
//   P52  pausing a chain under review first says it cancels the review and that a resume reviews again; the audit
//        records the cancelled review, and the resume opens a new review round.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchBrowser, loginUrl } from '../browser.mjs'
import { auditLines, chainOf, feature, featuresOf, startChain } from '../lib.mjs'

export const sources = ['M42', 'M43', 'X02', 'P52', 'M44', 'L22']
export const browser = true
export const config = { requireCommandApproval: true, featureReview: false, independentReview: true, pluginVerify: true }
export const timeout = 300

const HANG = { text: 'waiting', delay: 10 * 60_000 }

export default async function scenario(kit) {
  const { model, check, waitFor, log } = kit
  // A head with nothing to do answers slowly: answered at once, its goal rounds run out within seconds and the chain
  // stops on a blocker of its own before the person presses anything.
  const waiting = { text: 'waiting for the human', delay: 20_000 }
  const a = await startChain(kit, [feature('F001')], { objective: 'chain A', tag: 'HEAD-A' })
  const b = await startChain(kit, [feature('F001', { verify: 'node check.js b' })], { objective: 'chain B', tag: 'HEAD-B' })
  const isReviewer = body => /<relay_review>/.test(kit.textOf(body.messages[0]?.content)) || /<relay_review>/.test(JSON.stringify(body.messages.slice(0, 2)))
  // The final reviewers never answer: chain B stays under review until the person pauses it.
  model.play(isReviewer, Array.from({ length: 6 }, () => HANG))
  model.play(a.isHead, [{ tool: 'relay_checkpoint', input: { note: 'freeze the list' } }, waiting])
  const firstB = model.play(b.isHead, [{ tool: 'relay_checkpoint', input: { note: 'freeze the list' } }, waiting])
  model.fallback = () => waiting
  await kit.say(a.agent.id, 'HEAD-A: go on')
  await kit.say(b.agent.id, 'HEAD-B: go on')
  const frozen = await waitFor(() => chainOf(kit, a.chainId)?.status === 'active' && chainOf(kit, b.chainId)?.status === 'active', 'both lists frozen', 60000)
  check(frozen === true, 'both chains froze their lists', { a: chainOf(kit, a.chainId)?.status, b: chainOf(kit, b.chainId)?.status })

  const url = await loginUrl(kit)
  check(url !== undefined, 'the host printed its login URL on the console', kit.printed)
  if (url === undefined) return
  const { page, close } = await launchBrowser(kit.run)
  try {
    await page.goto(url)
    await openRelay(kit, page)
    // The panel opens on its overview; the to-dos are one press away in the rail.
    await page.evaluate(`[...document.querySelectorAll('.rp-nav-item')].find(node => node.innerText.includes('待办'))?.click()`)

    // ---- M43 / M42 ----------------------------------------------------------------------------------------------
    const cards = await page.waitFor(cardsExpr('rpTagApproveCommands'), 30000)
    check(Array.isArray(cards) && cards.length === 2, 'the inbox shows both chains\' command approvals', cards)
    // Tick 「信任」 on chain A's card (the advanced box is folded) and approve A.
    const ticked = await page.evaluate(`(() => {
      const card = ${cardOf('chain A')}
      const box = card?.querySelector('details.rp-adv input[type=checkbox]')
      if (!box) return 'no box'
      card.querySelector('details.rp-adv').open = true
      box.click()
      return 'ticked'
    })()`)
    check(ticked === 'ticked', 'chain A\'s 「信任」 box is ticked', ticked)
    const labels = await page.waitFor(`(() => { const a = ${cardOf('chain A')}; const b = ${cardOf('chain B')}; const la = a?.querySelector('.rp-btn-primary')?.innerText; const lb = b?.querySelector('.rp-btn-primary')?.innerText; return la && lb && la.includes('信任') ? { a: la, b: lb } : null })()`, 10000)
    check(labels !== undefined && !labels.b.includes('信任'), 'A\'s button says it approves as trusted; B\'s does not', labels)
    await page.evaluate(`${cardOf('chain A')}.querySelector('.rp-btn-primary').click()`)
    const approvedA = await waitFor(() => approvals(kit, a.chainId).length > 0, 'A approved', 15000)
    check(approvedA === true && approvals(kit, a.chainId)[0].trusted === true, 'chain A\'s approval went as trusted', approvals(kit, a.chainId))
    // Chain B, approved right after on the same page, without touching its box.
    await page.waitFor(`!(${cardOf('chain A')}) && !!(${cardOf('chain B')})`, 15000)
    await page.evaluate(`${cardOf('chain B')}.querySelector('.rp-btn-primary').click()`)
    const approvedB = await waitFor(() => approvals(kit, b.chainId).length > 0, 'B approved', 15000)
    check(approvedB === true && approvals(kit, b.chainId)[0].trusted !== true, 'M43: chain B\'s approval is not trusted by A\'s tick', approvals(kit, b.chainId))
    // M42: both handled to-dos are gone from the page without reloading it.
    const gone = await page.waitFor(`!(${cardOf('chain A')}) && !(${cardOf('chain B')}) ? true : null`, 8000)
    check(gone === true, 'M42: the handled command to-dos left the page at once', await page.evaluate(cardsExpr('rpTagApproveCommands')))

    // ---- X02 ---------------------------------------------------------------------------------------------------
    await openChain(page, 'chain A')
    log('pressed', await clickPause(page))
    const paused = await waitFor(() => chainOf(kit, a.chainId)?.status === 'paused', 'A paused', 15000)
    check(paused === true && chainOf(kit, a.chainId)?.pausedBy === 'manual', 'the pause button paused chain A (pausedBy manual)', chainOf(kit, a.chainId)?.pausedBy)
    const yours = await page.waitFor(`document.querySelector('.rp-page')?.innerText.includes('你暂停了自动推进') || null`, 10000)
    check(yours === true, 'X02: the chain page says 「你暂停了自动推进」', await page.evaluate(`document.querySelector('.rp-page')?.innerText.slice(0, 600)`))

    // ---- M44 / L22 ---------------------------------------------------------------------------------------------
    const editA = (notes) => {
      const file = join(a.dir, 'features.json')
      const doc = JSON.parse(readFileSync(file, 'utf8'))
      doc.features[0].notes = notes
      writeFileSync(file, JSON.stringify(doc, null, 2))
    }
    // A's head must be idle: a turn of a chain whose truth source is tampered ends in noteUsage's refused write, which
    // the host does not catch (reported as a problem; not this scenario's subject).
    const idle = await waitFor(() => a.agent.status === 'idle', 'A head idle', 60000)
    check(idle === true, 'chain A\'s head is idle before its file is edited by hand', a.agent.status)
    editA('first change by hand')
    const flagged = await waitFor(() => {
      try { featuresOf(kit, a.chainId) } catch { /* the guard refuses the read and records the change */ }
      return kit.engine.guard.tamperOf(a.chainId) !== null
    }, 'A tampered', 20000)
    check(flagged === true, 'the hand edit of chain A\'s features.json is caught', kit.engine.guard.tamperOf(a.chainId))
    const opened = await page.waitFor(`(() => { const button = [...document.querySelectorAll('button')].find(node => node.innerText.trim() === '查看差异并处理'); if (!button) return null; button.click(); return true })()`, 20000)
    check(opened === true, 'the panel offers 「查看差异并处理」 for chain A')
    const shown = await page.waitFor(`(() => { const text = document.querySelector('.rp-dialog-compat')?.textContent ?? ''; return text.includes('first change by hand') ? true : null })()`, 15000)
    check(shown === true, 'the dialog shows the file as first changed', await page.evaluate(`document.querySelector('.rp-dialog-compat')?.innerText.slice(0, 300) ?? document.body.innerText.slice(0, 300)`))
    const adopt = `(() => {
      const box = document.querySelector('.rp-dialog-compat')
      const input = box?.querySelector('form input.relay-input')
      if (!input) return 'no input'
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'the owner clarified the note')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return 'typed'
    })()`
    check(await page.evaluate(adopt) === 'typed', 'the reason is typed into the adopt form')
    await page.waitFor(`document.querySelector('.rp-dialog-compat form button[type=submit]')?.disabled === false || null`, 5000)
    // The file changes once more after the person looked at it, right before they press 「采纳磁盘改动」.
    editA('second change by hand')
    await page.evaluate(`document.querySelector('.rp-dialog-compat form button[type=submit]').click()`)
    const refused = await page.waitFor(`document.body.innerText.includes('在你看过之后又被改过') || null`, 15000)
    check(refused === true, 'M44: adopting a file changed again since it was shown is refused, and the panel says so', await page.evaluate('document.body.innerText.slice(0, 500)'))
    check(kit.engine.guard.tamperOf(a.chainId) !== null, 'M44: nothing was adopted on the stale view')
    const fresh = await page.waitFor(`(document.querySelector('.rp-dialog-compat')?.textContent ?? '').includes('second change by hand') || null`, 15000)
    check(fresh === true, 'M44: the panel refreshed to the file as it is now')
    await page.evaluate(adopt)
    await page.waitFor(`document.querySelector('.rp-dialog-compat form button[type=submit]')?.disabled === false || null`, 5000)
    await page.evaluate(`document.querySelector('.rp-dialog-compat form button[type=submit]').click()`)
    const adopted = await waitFor(() => kit.engine.guard.tamperOf(a.chainId) === null, 'A adopted', 15000)
    check(adopted === true && featuresOf(kit, a.chainId)?.features[0].notes === 'second change by hand', 'M44: adopting what is shown now goes through', featuresOf(kit, a.chainId)?.features[0])
    const adoptedBy = (kit.engine.audit(a.chainId, 200).records ?? kit.engine.audit(a.chainId, 200)).filter(record => record.kind === 'truth.adopted').map(record => record.actor)
    check(adoptedBy.length === 1 && adoptedBy[0] === 'human', 'L22: the owner\'s adoption through the Gateway is audited as the person', adoptedBy)
    check(!auditLines(kit, a.chainId).some(line => line.startsWith('remote.refused')), 'L22: the owner\'s calls through the Gateway are not refused', auditLines(kit, a.chainId).slice(-6))
    await page.evaluate(`[...document.querySelectorAll('.rp-modal-actions button')].find(node => node.innerText.trim() === '关闭')?.click()`)

    // ---- P52 ---------------------------------------------------------------------------------------------------
    firstB.steps.length = 0 // a step B's head did not use yet would answer the turn below in place of its pass
    model.play(b.isHead, [
      { tool: 'relay_checkpoint', input: { features: [{ id: 'F001', passes: true, evidence: 'ran node check.js b: exit 0', coverage: 'full' }] } },
      { tool: 'relay_finish', input: { evidence: 'F001 passes' } },
      waiting,
    ])
    await kit.say(b.agent.id, 'HEAD-B: finish')
    const reviewing = await waitFor(() => chainOf(kit, b.chainId)?.status === 'reviewing' && chainOf(kit, b.chainId)?.sessions.some(entry => entry.role === 'reviewer' && entry.retiredAt == null), 'B under review', 90000)
    check(reviewing === true, 'chain B sits in its final review', { status: chainOf(kit, b.chainId)?.status, features: featuresOf(kit, b.chainId)?.features })
    await openChain(page, 'chain B')
    await page.waitFor(`[...document.querySelectorAll('.rp-page button')].some(node => node.innerText.includes('取消评审并暂停')) || null`, 15000)
    await clickPause(page)
    const modal = await page.waitFor(`(() => { const text = document.body.innerText; return text.includes('暂停会取消正在跑的评审') ? text : null })()`, 10000)
    check(modal !== undefined && modal.includes('恢复」后会重新开一轮评审'), 'P52: the first press explains that the review is cancelled and opens again on resume', modal?.slice(0, 400))
    check(chainOf(kit, b.chainId)?.status === 'reviewing', 'P52: the first press alone does not pause', chainOf(kit, b.chainId)?.status)
    await page.evaluate(`[...document.querySelectorAll('button.rp-btn-danger')].find(node => node.innerText.includes('取消评审并暂停')).click()`)
    const cancelled = await waitFor(() => chainOf(kit, b.chainId)?.status === 'paused', 'B paused', 15000)
    check(cancelled === true && chainOf(kit, b.chainId)?.review?.outcome === 'cancelled', 'P52: the confirmation paused chain B and cancelled its review', chainOf(kit, b.chainId)?.review)
    check(auditLines(kit, b.chainId).some(line => line.startsWith('review.cancelled')), 'P52: the audit records the cancelled review', auditLines(kit, b.chainId).slice(-8))
    const firstReviewers = chainOf(kit, b.chainId).sessions.filter(entry => entry.role === 'reviewer').map(entry => entry.sessionId)
    const resumable = await page.waitFor(`[...document.querySelectorAll('.rp-page button.rp-btn-secondary')].some(node => node.innerText.trim() === '恢复') || null`, 15000)
    check(resumable === true, 'the chain page offers 「恢复」 once chain B is paused')
    await clickPause(page)
    const reopened = await waitFor(() => chainOf(kit, b.chainId)?.status === 'reviewing' && chainOf(kit, b.chainId)?.sessions.some(entry => entry.role === 'reviewer' && entry.retiredAt == null && !firstReviewers.includes(entry.sessionId)), 'B reviewed again', 60000)
    check(reopened === true, 'P52: the resume opened a new review round with a new reviewer', { status: chainOf(kit, b.chainId)?.status, review: chainOf(kit, b.chainId)?.review })
    check(auditLines(kit, b.chainId).some(line => line.startsWith('review.restarted') && line.includes('"after":"resume"')), 'P52: the audit records the review reopened on resume', auditLines(kit, b.chainId).slice(-8))
  } catch (error) {
    log('screenshot after error', join(kit.run, 'panel-actions.png'))
    try { (await import('node:fs')).writeFileSync(join(kit.run, 'panel-actions.png'), await page.screenshot()) } catch { /* the page is gone */ }
    throw error
  } finally {
    await close()
  }
}

/** The approvals the audit recorded for a chain, newest last. */
function approvals(kit, chainId) {
  const got = kit.engine.audit(chainId, 200)
  return (Array.isArray(got) ? got : got.records ?? []).filter(record => record.kind === 'commands.approved').map(record => record.detail ?? {})
}

/** The command-approval card (tag 「批准验证命令」) of the chain titled `title`; a chain can show other cards beside it. */
const commandCards = `[...document.querySelectorAll('article.rp-card')].filter(card => (card.querySelector('.rp-card-eyebrow')?.innerText ?? '').includes('批准验证命令'))`
const cardOf = title => `${commandCards}.find(card => card.querySelector('.rp-eyebrow-chain')?.innerText.trim() === ${JSON.stringify(title)})`
const cardsExpr = () => `(() => { const list = ${commandCards}.map(card => card.querySelector('.rp-eyebrow-chain')?.innerText.trim()).filter(Boolean); return list.length > 0 ? list : null })()`

/** Open the relay panel from the sidebar. */
async function openRelay(kit, page) {
  const opened = await page.waitFor(`(() => {
    const said = node => [node.innerText ?? '', node.getAttribute('aria-label') ?? '', node.getAttribute('title') ?? ''].join(' ')
    const row = [...document.querySelectorAll('button, a, [role=button], [role=tab], [role=menuitem], [role=option]')].find(node => /长任务接力|Long-task relay/.test(said(node)) && said(node).length < 80)
    if (!row) return null
    row.click()
    return document.querySelector('.rp-page') ? true : null
  })()`, 30000)
  kit.check(opened === true, 'the relay panel opened from the sidebar', await page.evaluate('document.body.innerText.slice(0, 400)'))
}

/** Open a chain's page from the rail. */
async function openChain(page, title) {
  await page.waitFor(`(() => {
    const row = [...document.querySelectorAll('button, a, [role=button]')].find(node => (node.innerText ?? '').trim().startsWith(${JSON.stringify(title)}))
    if (!row) return null
    row.click()
    return true
  })()`, 15000)
  await page.waitFor(`[...document.querySelectorAll('.rp-page h1, .rp-page h2')].some(node => node.innerText.includes(${JSON.stringify(title)})) || null`, 15000)
}

/**
 * Press the chain page's pause / resume button, once it can be: it is off while an earlier press on the chain is still
 * being answered, and not there yet while the page, its title already shown, still reads the chain's details (#3).
 */
async function clickPause(page) {
  return page.waitFor(`(() => {
    const button = [...document.querySelectorAll('.rp-page button.rp-btn-secondary')].find(node => /^(暂停|恢复|取消评审并暂停)$/.test(node.innerText.trim()))
    if (!button || button.disabled) return null
    button.click()
    return button.innerText.trim()
  })()`, 15000)
}
