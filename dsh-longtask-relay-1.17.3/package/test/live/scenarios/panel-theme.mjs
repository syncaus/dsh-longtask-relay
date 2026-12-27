// U08a: the panel follows the host's light and dark themes (M46), measured in a real browser on the real host.
// The host's theme preference is `system` by default, so the browser's prefers-color-scheme switches it; the host marks
// the dark palette with body[data-ds-dark-theme]. For each theme the panel's inbox, a chain page with each of its tabs,
// and the settings page are opened, and:
//   - the panel's own background is the host's (--dsw-alias-bg-base): light in the light theme, dark in the dark one
//     (1.15.0: a block of near-black inside a light window);
//   - the panel's color-scheme is the host's (1.15.0 wrote `color-scheme: dark` on .rp-app);
//   - every visible piece of text in the panel (text nodes, and the values of inputs) has a contrast of at least 4.5:1
//     against the background it is drawn on (backgrounds composited up the ancestors; disabled controls are exempt, as
//     in WCAG 1.4.3).
// X11: at 420, 620 and 900 px wide the same pages do not scroll sideways (1.15.0: 478 px of content in a 420 px window).
import { launchBrowser, loginUrl } from '../browser.mjs'
import { chainOf, feature, startChain } from '../lib.mjs'

export const sources = ['M46', 'X11']
export const browser = true
export const config = { requireCommandApproval: true, featureReview: false, independentReview: false }
export const timeout = 240

export default async function scenario(kit) {
  const { model, check, waitFor, log } = kit
  const waiting = { text: 'waiting for the human', delay: 20_000 }
  const a = await startChain(kit, [feature('F001'), feature('F002', { dependsOn: ['F001'] })], { objective: 'theme chain', tag: 'HEAD-A' })
  model.play(a.isHead, [{ tool: 'relay_checkpoint', input: { note: 'freeze the list' } }, waiting])
  model.fallback = () => waiting
  await kit.say(a.agent.id, 'HEAD-A: go on')
  const frozen = await waitFor(() => chainOf(kit, a.chainId)?.status === 'active', 'the list frozen', 60000)
  check(frozen === true, 'the chain froze its list', chainOf(kit, a.chainId)?.status)

  const url = await loginUrl(kit)
  check(url !== undefined, 'the host printed its login URL on the console', kit.printed)
  if (url === undefined) return
  const { page, close } = await launchBrowser(kit.run)
  try {
    // Reduced motion: the pages' entrance animations fade their content in, which would be measured half-faded.
    const emulate = scheme => page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }, { name: 'prefers-reduced-motion', value: 'reduce' }] })
    await emulate('light')
    await page.goto(url)
    const opened = await page.waitFor(`(() => {
      const said = node => [node.innerText ?? '', node.getAttribute('aria-label') ?? '', node.getAttribute('title') ?? ''].join(' ')
      const row = [...document.querySelectorAll('button, a, [role=button], [role=tab], [role=menuitem], [role=option]')].find(node => /长任务接力|Long-task relay/.test(said(node)) && said(node).length < 80)
      if (!row) return null
      row.click()
      return document.querySelector('.rp-page') ? true : null
    })()`, 30000)
    check(opened === true, 'the relay panel opened from the sidebar', await page.evaluate('document.body.innerText.slice(0, 400)'))
    if (opened !== true) return

    for (const scheme of ['light', 'dark']) {
      await emulate(scheme)
      const switched = await page.waitFor(`document.body.hasAttribute('data-ds-dark-theme') === ${scheme === 'dark'} || null`, 15000)
      check(switched === true, `the host switched to its ${scheme} theme`)
      const views = []
      // The overview the panel opens on, then the inbox.
      await clickWhere(page, `.rp-nav-item`, '总览')
      views.push(['overview', await audit(page)])
      await clickWhere(page, `.rp-nav-item`, '待办')
      views.push(['inbox', await audit(page)])
      // The chain page, then each of its tabs.
      await clickWhere(page, `.rp-chain-item`, 'theme chain')
      const onChain = await page.waitFor(`[...document.querySelectorAll('.rp-page h1, .rp-page h2')].some(node => node.innerText.includes('theme chain')) || null`, 15000)
      check(onChain === true, `${scheme}: the chain page opened`)
      const tabs = await page.evaluate(`[...document.querySelectorAll('.rp-page .rp-tab')].map(node => node.innerText.trim().replace(/\\s+/g, ' '))`)
      views.push(['chain', await audit(page)])
      for (const [at, tab] of (tabs ?? []).entries()) {
        await page.evaluate(`document.querySelectorAll('.rp-page .rp-tab')[${at}]?.click()`)
        views.push([`chain tab ${tab}`, await audit(page)])
      }
      // The settings page.
      await clickWhere(page, `.rp-rail-foot-btn`, '')
      views.push(['settings', await audit(page)])

      for (const [view, result] of views) {
        log(`${scheme} ${view}: ${result.checked} text items, panel ${result.panel.background} (luminance ${result.panel.luminance}), color-scheme ${result.panel.colorScheme}, lowest ${result.lowest}`)
        const light = scheme === 'light'
        check(light ? result.panel.luminance > 0.6 : result.panel.luminance < 0.1, `M46 ${scheme} ${view}: the panel's background follows the host's ${scheme} theme`, result.panel)
        check(result.panel.background === result.host, `M46 ${scheme} ${view}: the panel's background is the host's --dsw-alias-bg-base`, { panel: result.panel.background, host: result.host })
        check(result.panel.colorScheme.includes(scheme), `M46 ${scheme} ${view}: the panel's color-scheme is the host's`, result.panel.colorScheme)
        check(result.checked > 5, `${scheme} ${view}: text was measured`, result.checked)
        check(result.failing.length === 0, `M46 ${scheme} ${view}: every text has a contrast of at least 4.5:1`, result.failing.slice(0, 12))
      }
    }

    for (const width of [900, 620, 420]) {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height: 860, deviceScaleFactor: 1, mobile: false })
      await new Promise(done => setTimeout(done, 800))
      const views = []
      await clickWhere(page, `.rp-nav-item`, '总览')
      views.push(['overview', await overflow(page)])
      await clickWhere(page, `.rp-nav-item`, '待办')
      views.push(['inbox', await overflow(page)])
      await clickWhere(page, `.rp-chain-item`, 'theme chain')
      views.push(['chain', await overflow(page)])
      const count = await page.evaluate(`document.querySelectorAll('.rp-page .rp-tab').length`)
      for (let at = 0; at < (count ?? 0); at += 1) {
        await page.evaluate(`document.querySelectorAll('.rp-page .rp-tab')[${at}]?.click()`)
        await new Promise(done => setTimeout(done, 600))
        views.push([`chain tab ${at + 1}`, await overflow(page)])
      }
      await clickWhere(page, `.rp-rail-foot-btn`, '')
      views.push(['settings', await overflow(page)])
      for (const [view, result] of views) {
        log(`${width}px ${view}: window ${result.window}, document ${result.document}, panel ${result.panel}/${result.panelBox}`)
        check(result.document <= result.window && result.panel <= result.panelBox + 1, `X11 ${width}px ${view}: nothing scrolls sideways`, result)
      }
    }
    await page.send('Emulation.clearDeviceMetricsOverride', {})
  } finally {
    await close()
  }
}

/** Click the first element matching `selector` whose text contains `text`, and let the page settle. */
async function clickWhere(page, selector, text) {
  await page.waitFor(`(() => {
    const node = [...document.querySelectorAll(${JSON.stringify(selector)})].find(item => (item.innerText ?? '').includes(${JSON.stringify(text)}))
    if (!node) return null
    node.click()
    return true
  })()`, 15000)
  await new Promise(done => setTimeout(done, 1200))
}

/** How wide the page and the panel's scrolling area are against their boxes, and what sticks out past the panel. */
function overflow(page) {
  return page.evaluate(`(() => {
    const main = document.querySelector('.rp-main')
    const edge = main.getBoundingClientRect().right
    const out = [...document.querySelectorAll('.rp-app *')]
      .filter(node => node.getClientRects().length > 0 && node.getBoundingClientRect().right > edge + 1 && !node.closest('.rp-modal-scrim, .rp-drawer'))
      .filter(node => !(node.parentElement && node.parentElement.getBoundingClientRect().right > edge + 1))
      .slice(0, 8)
      .map(node => ({ cls: String(node.className).slice(0, 60), tag: node.tagName, right: Math.round(node.getBoundingClientRect().right), width: Math.round(node.getBoundingClientRect().width), text: (node.innerText ?? '').trim().slice(0, 30) }))
    return { window: window.innerWidth, document: document.documentElement.scrollWidth, panel: main.scrollWidth, panelBox: main.clientWidth, edge: Math.round(edge), out }
  })()`)
}

/**
 * Measure the panel in the page: its background and color-scheme, and the contrast of every visible text against the
 * background under it. Colors go through a 1x1 canvas, so any CSS color syntax (color-mix, color(srgb …)) is read the same.
 */
function audit(page) {
  return page.evaluate(`(() => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1
    const paint = canvas.getContext('2d', { willReadFrequently: true })
    const rgba = (value) => {
      paint.clearRect(0, 0, 1, 1)
      paint.fillStyle = 'rgba(0, 0, 0, 0)'
      paint.fillStyle = value
      paint.fillRect(0, 0, 1, 1)
      const [r, g, b, a] = paint.getImageData(0, 0, 1, 1).data
      return [r, g, b, a / 255]
    }
    const over = (top, under) => [0, 1, 2].map(i => top[i] * top[3] + under[i] * (1 - top[3])).concat(1)
    const channel = v => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }
    const luminance = c => 0.2126 * channel(c[0]) + 0.7152 * channel(c[1]) + 0.0722 * channel(c[2])
    const ratio = (x, y) => { const [hi, lo] = [luminance(x), luminance(y)].sort((p, q) => q - p); return (hi + 0.05) / (lo + 0.05) }
    const hex = c => '#' + c.slice(0, 3).map(v => Math.round(v).toString(16).padStart(2, '0')).join('')
    // The background an element is drawn on: its own and its ancestors' background colors, composited over the page.
    const backdrop = (node) => {
      const layers = []
      for (let at = node; at && at.nodeType === 1; at = at.parentElement) {
        const color = rgba(getComputedStyle(at).backgroundColor)
        if (color[3] > 0) layers.push(color)
        if (color[3] >= 1) break
      }
      let base = [255, 255, 255, 1]
      for (const layer of layers.reverse()) base = over(layer, base)
      return base
    }
    const opacity = (node) => { let o = 1; for (let at = node; at && at.nodeType === 1; at = at.parentElement) o *= Number(getComputedStyle(at).opacity); return o }
    const app = document.querySelector('.rp-app')
    const appStyle = getComputedStyle(app)
    const panelBg = backdrop(document.querySelector('.rp-main') ?? app)
    const probe = document.createElement('div')
    probe.style.background = 'var(--dsw-alias-bg-base)'
    document.body.appendChild(probe)
    const hostBg = hex(over(rgba(getComputedStyle(probe).backgroundColor), [255, 255, 255, 1]))
    probe.remove()
    const items = new Set()
    const walker = document.createTreeWalker(app, NodeFilter.SHOW_TEXT)
    for (let text = walker.nextNode(); text; text = walker.nextNode()) if (text.data.trim() !== '') items.add(text.parentElement)
    for (const field of app.querySelectorAll('input:not([type=checkbox]):not([type=radio]):not([type=range]), textarea, select')) if ((field.value ?? '') !== '') items.add(field)
    let checked = 0
    let lowest = Infinity
    const failing = []
    for (const node of items) {
      const style = getComputedStyle(node)
      if (style.visibility !== 'visible' || node.getClientRects().length === 0) continue
      const box = node.getBoundingClientRect()
      if (box.width < 1 || box.height < 1) continue
      if (node.closest(':disabled, [aria-disabled=true], .relay-visually-hidden, [aria-hidden=true]')) continue
      const fade = opacity(node)
      if (fade === 0) continue
      const back = backdrop(node)
      const ink = rgba(style.color)
      ink[3] *= fade
      const value = ratio(over(ink, back), back)
      checked += 1
      lowest = Math.min(lowest, value)
      if (value < 4.5) failing.push({ text: (node.value || node.textContent).trim().slice(0, 40), cls: String(node.className).slice(0, 60), color: style.color, background: hex(back), ratio: Math.round(value * 100) / 100 })
    }
    return {
      checked, failing, lowest: Math.round(lowest * 100) / 100, host: hostBg,
      panel: { background: hex(panelBg), luminance: Math.round(luminance(panelBg) * 1000) / 1000, colorScheme: appStyle.colorScheme },
    }
  })()`)
}
