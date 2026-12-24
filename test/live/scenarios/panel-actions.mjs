// U06a: the panel's actions pressed in a real browser (Edge or Chrome over test/live/browser.mjs) on the real host.
// Two chains wait for their verify commands to be approved, and one of them later sits in its final review.
//   M43  「信任」 ticked on chain A goes with A's approval only: B's approval right after is not trusted, and A's tick is gone.
//   M42  the to-do of a chain approved from the inbox leaves the page at once, with more than one chain on it.
//   X02  a pause pressed on the chain page reads 「你暂停了自动推进」.
//   P52  pausing a chain under review first says it cancels the review and that a resume reviews again; the audit
//        records the cancelled review, and the resume opens a new review round.
import { join } from 'node:path'
import { launchBrowser, loginUrl } from '../browser.mjs'
import { auditLines, chainOf, feature, featuresOf, startChain } from '../lib.mjs'

export const sources = ['M42', 'M43', 'X02', 'P52']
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
    await clickPause(page)
    const paused = await waitFor(() => chainOf(kit, a.chainId)?.status === 'paused', 'A paused', 15000)
    check(paused === true && chainOf(kit, a.chainId)?.pausedBy === 'manual', 'the pause button paused chain A (pausedBy manual)', chainOf(kit, a.chainId)?.pausedBy)
    const yours = await page.waitFor(`document.querySelector('.rp-page')?.innerText.includes('你暂停了自动推进') || null`, 10000)
    check(yours === true, 'X02: the chain page says 「你暂停了自动推进」', await page.evaluate(`document.querySelector('.rp-page')?.innerText.slice(0, 600)`))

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

/** The inbox card of the chain titled `title` (the card head names the chain). */
const cardOf = title => `[...document.querySelectorAll('article.rp-card')].find(card => card.querySelector('.rp-eyebrow-chain')?.innerText.trim() === ${JSON.stringify(title)})`
const cardsExpr = () => `(() => { const list = [...document.querySelectorAll('article.rp-card')].map(card => card.querySelector('.rp-eyebrow-chain')?.innerText.trim()).filter(Boolean); return list.length > 0 ? list : null })()`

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

/** Press the chain page's pause / resume button. */
async function clickPause(page) {
  return page.evaluate(`(() => {
    const button = [...document.querySelectorAll('.rp-page button.rp-btn-secondary')].find(node => /^(暂停|恢复|取消评审并暂停)$/.test(node.innerText.trim()))
    if (!button) return 'no button'
    button.click()
    return button.innerText.trim()
  })()`)
}
