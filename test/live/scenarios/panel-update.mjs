// U07a: the panel's 「更新」 pressed in a real browser on the real host (M45). The plugin copy the host loads is made its
// own git working tree with an upstream one commit ahead; that commit bumps the version and changes lib/update.js so
// checkUpdate answers with a marker. Pressing the button pulls it and reloads the plugin through
// pluginManager/setPluginEnabled: the relay service the host runs afterwards is the new code (the marker), and the
// reloaded page shows the new version. (1.15.0: the call named its argument `entryId`, the Gateway refused it and the
// old code kept running.)
// The live driver depends on the relay service, so the plugin's reload restarts this scenario too: the new driver
// instance goes on from the state saved before the press, with the browser the first one opened.
import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchBrowser, loginUrl } from '../browser.mjs'

export const sources = ['M45']
export const browser = true
export const timeout = 240

const VERSION = '9.9.9-live'
const MARKER = 'reloaded-by-panel-update'

export default async function scenario(kit) {
  const saved = kit.load()
  if (saved.pressed !== undefined) return afterReload(kit, saved.pressed)
  const { check, waitFor, log } = kit
  const failures = []
  const note = (ok, what, detail) => { if (!kit.check(ok, what, detail)) failures.push(what); return ok }

  // The plugin copy the host loads, made a working tree with an upstream (run/upstream.git) one commit ahead.
  const pluginDir = join(kit.run, 'home', 'profiles', 'web', 'node_modules', 'dsh-longtask-relay')
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=live', '-c', 'user.email=live@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, stdio: 'pipe', encoding: 'utf8', windowsHide: true })
  const upstream = join(kit.run, 'upstream.git')
  const peer = join(kit.run, 'peer')
  git(kit.run, 'init', '-q', '--bare', '-b', 'main', upstream)
  git(pluginDir, 'init', '-q', '-b', 'main')
  git(pluginDir, 'config', 'core.autocrlf', 'false')
  appendFileSync(join(pluginDir, '.git', 'info', 'exclude'), '\nnode_modules\n')
  git(pluginDir, 'add', '-A')
  git(pluginDir, 'commit', '-q', '-m', 'installed')
  git(pluginDir, 'remote', 'add', 'origin', upstream)
  git(pluginDir, 'push', '-q', '-u', 'origin', 'main')
  const before = git(pluginDir, 'rev-parse', 'HEAD').trim()
  git(kit.run, 'clone', '-q', '-c', 'core.autocrlf=false', upstream, peer)
  const manifestPath = join(peer, 'package.json')
  writeFileSync(manifestPath, readFileSync(manifestPath, 'utf8').replace(/"version": "[^"]+"/, `"version": "${VERSION}"`))
  const updatePath = join(peer, 'lib', 'update.js')
  const code = readFileSync(updatePath, 'utf8')
  const anchor = "      reason: 'ok',"
  note(code.split(anchor).length === 2, 'the upstream change finds its anchor in lib/update.js once')
  writeFileSync(updatePath, code.replace(anchor, `${anchor}\n      liveMarker: '${MARKER}',`))
  git(peer, 'commit', '-q', '-am', 'upstream: new version')
  git(peer, 'push', '-q')
  const target = git(peer, 'rev-parse', 'HEAD').trim()

  const relay = kit.ctx.get('relay')
  const offered = await waitFor(async () => { const value = await relay.checkUpdate(); return value.available === true && value }, 'the update is offered', 30000)
  note(offered?.latestVersion === VERSION && typeof offered?.entryId === 'string', 'checkUpdate offers the upstream version and names the plugin entry', offered)
  note(offered?.liveMarker === undefined, 'the running code is the old one (no marker)')

  const url = await loginUrl(kit)
  note(url !== undefined, 'the host printed its login URL on the console', kit.printed)
  if (url === undefined) return
  const { page, close } = await launchBrowser(kit.run)
  globalThis.__panelUpdateBrowser = { page, close }
  try {
    await page.goto(url)
    await openRelay(kit, page)
    const rail = await page.waitFor(`(() => { const b = document.querySelector('.rp-rail-update'); if (!b) return null; b.click(); return b.innerText })()`, 30000)
    note(typeof rail === 'string' && rail.includes(VERSION), 'the rail offers the update to the upstream version', rail)
    const button = await page.waitFor(`(() => { const b = document.querySelector('.rp-update button'); return b ? b.innerText : null })()`, 15000)
    note(typeof button === 'string' && button.includes(VERSION), 'the settings page shows 「更新到 v…」', button)
    // Marks this document: a reloaded page no longer has it.
    await page.evaluate('window.__beforeUpdate = true')
    kit.save({ pressed: { failures, before, target } })
    log('pressing 更新; this driver instance goes with the reload')
    await page.evaluate(`document.querySelector('.rp-update button').click()`)
  } catch (error) {
    check(false, `before the reload: ${error.message}`)
    await close()
    throw error
  }
  // The next driver instance finishes the run; this one waits for the process to end.
  const gone = await waitFor(() => kit.load().reloaded === true, 'the reloaded driver took over', 60000)
  if (gone !== undefined) await new Promise(() => {})
  check(false, 'the plugin was not reloaded after 「更新」: the old driver instance is still the only one', await page.evaluate('document.body.innerText.slice(0, 600)').catch(() => '-'))
  await close()
}

async function afterReload(kit, { failures, before, target }) {
  const { check, waitFor, log } = kit
  kit.save({ pressed: { failures, before, target }, reloaded: true })
  for (const what of failures) check(false, `before the reload: ${what}`)
  const { page, close } = globalThis.__panelUpdateBrowser ?? {}
  try {
    const pluginDir = join(kit.run, 'home', 'profiles', 'web', 'node_modules', 'dsh-longtask-relay')
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: pluginDir, encoding: 'utf8' }).trim()
    check(head === target && head !== before, 'the plugin\'s working tree was fast-forwarded to the upstream commit', { head, before, target })
    const relay = kit.ctx.get('relay')
    const now = await relay.checkUpdate()
    check(now.liveMarker === MARKER, 'M45: the relay service the host runs now is the pulled code (its marker answers)', now)
    check(now.available === false && now.currentVersion === VERSION, 'nothing more to update; the version is the new one', now)
    if (page === undefined) { check(false, 'the browser of the first driver instance is not there'); return }
    const reloaded = await page.waitFor('window.__beforeUpdate === undefined && document.readyState === "complete" ? true : null', 30000)
    check(reloaded === true, 'the page reloaded after the plugin did')
    await openRelay(kit, page)
    const shown = await page.waitFor(`(() => { const rail = document.querySelector('.rp-rail-update'); const text = document.body.innerText; return !rail && text.includes('${VERSION}') ? true : null })()`, 30000)
      ?? await page.waitFor(`(() => {
        const row = [...document.querySelectorAll('button, a, [role=button]')].find(node => /^(设置|Settings)$/.test((node.innerText ?? '').trim()))
        row?.click()
        return document.querySelector('.rp-settings-version')?.innerText.includes('${VERSION}') && !document.querySelector('.rp-update') ? true : null
      })()`, 20000)
    check(shown === true, 'the reloaded panel shows the new version and no update offer', await page.evaluate('document.body.innerText.slice(0, 600)'))
  } catch (error) {
    log('screenshot after error', join(kit.run, 'panel-update.png'))
    try { writeFileSync(join(kit.run, 'panel-update.png'), await page.screenshot()) } catch { /* the page is gone */ }
    throw error
  } finally {
    await close?.()
  }
}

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
