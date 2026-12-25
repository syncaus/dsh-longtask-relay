// Browser steps the journey scenarios share (test/live/browser.mjs pages): the chat box, the relay panel, its cards.

/** Type into the chat box of the web app and send it, as a person does on the first screen. */
export async function sendChat(kit, page, text) {
  // The first start shows a preview note with 「继续」; a person reads it and goes on.
  const note = `[...document.querySelectorAll('button')].find(node => node.innerText.trim() === '继续')`
  if (await page.waitFor(`${note} ? true : null`, 20000) === true) {
    await page.evaluate(`${note}.click()`)
    await page.waitFor(`${note} ? null : true`, 10000)
  }
  kit.log('composer candidates', await page.evaluate(`[...document.querySelectorAll('textarea, input, [contenteditable], [role=textbox]')].map(node => node.outerHTML.slice(0, 160))`))
  const composer = `([...document.querySelectorAll('[contenteditable=true]')].find(node => node.offsetParent !== null) ?? [...document.querySelectorAll('textarea')].find(node => node.offsetParent !== null))`
  const ready = await page.waitFor(`${composer} ? true : null`, 30000)
  kit.check(ready === true, 'the web app shows a chat box', await page.evaluate(`[...document.querySelectorAll('textarea, input, [contenteditable], [role=textbox]')].map(node => node.outerHTML.slice(0, 200)).join(' | ') || document.body.innerText.slice(0, 400)`))
  await page.evaluate(`(() => { const box = ${composer}; box.focus(); box.click() })()`)
  await page.send('Input.insertText', { text })
  await new Promise(done => setTimeout(done, 300))
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
}

export const cardWith = tag => `[...document.querySelectorAll('article.rp-card')].find(card => (card.querySelector('.rp-card-eyebrow')?.innerText ?? card.innerText).includes(${JSON.stringify(tag)}))`
export const rpText = page => page.evaluate(`(document.querySelector('.rp-page')?.innerText ?? document.body.innerText).slice(0, 800)`)

/** Open the relay panel from the sidebar. */
export async function openRelay(kit, page) {
  const opened = await page.waitFor(`(() => {
    const said = node => [node.innerText ?? '', node.getAttribute('aria-label') ?? '', node.getAttribute('title') ?? ''].join(' ')
    const row = [...document.querySelectorAll('button, a, [role=button], [role=tab], [role=menuitem], [role=option]')].find(node => /长任务接力|Long-task relay/.test(said(node)) && said(node).length < 80)
    if (!row) return null
    row.click()
    return document.querySelector('.rp-page') ? true : null
  })()`, 30000)
  kit.check(opened === true, 'the relay panel opened from the sidebar', await page.evaluate('document.body.innerText.slice(0, 400)'))
}

/** The panel's inbox (待办) view. */
/** The settings page with every group opened: it draws the common fields only, the others behind 「更多选项」. */
export async function openSettings(page) {
  await page.evaluate(`[...document.querySelectorAll('button')].find(node => node.innerText.trim() === '设置')?.click()`)
  await page.waitFor(`document.querySelector('.rp-settings-form .rp-sg-more') ? true : null`, 15000)
  await page.evaluate(`document.querySelectorAll('.rp-sg-more[aria-expanded="false"]').forEach(node => node.click())`)
}

export async function openInbox(page) {
  await page.evaluate(`[...document.querySelectorAll('.rp-rail button, .rp-rail a')].find(node => /待办|收件/.test(node.innerText ?? ''))?.click()`)
}

/** Press a button in the acceptance gate of the chain page. */
export async function pressGate(page, label) {
  await page.waitFor(`(() => { const button = [...document.querySelectorAll('.rp-gate-actions button')].find(node => node.innerText.trim() === ${JSON.stringify(label)}); if (!button) return null; button.click(); return true })()`, 20000)
}

/** Type the reason into the modal's text box. */
export async function typeModal(page, text) {
  await page.waitFor(`document.querySelector('#rp-modal-text') ? true : null`, 10000)
  await page.evaluate(`(() => {
    const box = document.querySelector('#rp-modal-text')
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(box, ${JSON.stringify(text)})
    box.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
}

/**
 * What a model request's session is on the chain, from the chain record (as the plugin opened it): the head, a
 * worker, a feature reviewer (with its feature) or the final reviewer. A session the record does not list yet (its first
 * request can come before the plugin writes it down) is waited for a few seconds.
 */
export async function roleOf(kit, getChain, sessionId) {
  const find = () => {
    const chain = getChain()
    if (chain === undefined || typeof sessionId !== 'string') return undefined
    if (chain.currentSessionId === sessionId) return { role: 'head' }
    const entry = chain.sessions.find(session => session.sessionId === sessionId)
    if (entry === undefined) return undefined
    if (entry.role === 'reviewer') return typeof entry.featureReview === 'string' ? { role: 'feature-review', feature: entry.featureReview } : { role: 'final-review' }
    return { role: entry.role }
  }
  return find() ?? await kit.waitFor(find, `the role of ${sessionId}`, 5000) ?? { role: 'unknown' }
}
