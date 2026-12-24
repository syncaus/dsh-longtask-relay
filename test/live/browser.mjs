// A minimal Chrome DevTools Protocol client for the live scenarios: it starts the machine's own Edge or Chrome headless
// with a throwaway profile and drives one page over the WebSocket Node has built in. No package, no npx cache.
// A scenario that uses it exports `browser = true`; run.mjs exits 75 when findBrowser() finds none (LIVE_BROWSER says
// where one is).
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const sleep = ms => new Promise(done => setTimeout(done, ms))

/** The browser binary: LIVE_BROWSER, else Edge or Chrome where they install by default; undefined when none. */
export function findBrowser() {
  if (process.env.LIVE_BROWSER) return existsSync(process.env.LIVE_BROWSER) ? process.env.LIVE_BROWSER : undefined
  const candidates = []
  if (process.platform === 'win32') {
    for (const root of [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean)) {
      candidates.push(join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium')
  } else {
    for (const name of ['microsoft-edge', 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
      try { candidates.push(execFileSync('which', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()) } catch { /* not installed */ }
    }
  }
  return candidates.find(path => path && existsSync(path))
}

/** One page target, driven over its own WebSocket. */
class Page {
  constructor(socket) {
    this.socket = socket
    this.ids = 0
    this.waiting = new Map()
    this.listeners = []
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data))
      if (message.id !== undefined) {
        const entry = this.waiting.get(message.id)
        this.waiting.delete(message.id)
        if (message.error) entry?.fail(new Error(`${entry.method}: ${message.error.message}`))
        else entry?.done(message.result)
        return
      }
      for (const listener of this.listeners) listener(message)
    })
  }

  /** Send one CDP command and wait for its answer. */
  send(method, params = {}) {
    const id = ++this.ids
    return new Promise((done, fail) => {
      this.waiting.set(id, { done, fail, method })
      this.socket.send(JSON.stringify({ id, method, params }))
    })
  }

  /** Evaluate an expression in the page (a promise is awaited) and return its value as plain data. */
  async evaluate(expression) {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (exceptionDetails !== undefined) throw new Error(`page threw: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`)
    return result.value
  }

  /** Go to a URL and wait for its load event. */
  async goto(url) {
    const loaded = new Promise((done) => {
      const listener = (message) => {
        if (message.method !== 'Page.loadEventFired') return
        this.listeners = this.listeners.filter(item => item !== listener)
        done()
      }
      this.listeners.push(listener)
    })
    await this.send('Page.navigate', { url })
    await Promise.race([loaded, sleep(30000)])
  }

  /** Poll an expression until it gives a truthy value; undefined after `ms`. */
  async waitFor(expression, ms = 15000) {
    const until = Date.now() + ms
    while (Date.now() < until) {
      try {
        const value = await this.evaluate(expression)
        if (value) return value
      } catch { /* the page is between documents */ }
      await sleep(100)
    }
    return undefined
  }

  /** A PNG of the page, as a Buffer. */
  async screenshot() {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' })
    return Buffer.from(data, 'base64')
  }
}

/**
 * Start the browser headless with its own profile under `dir`, and attach to its first page.
 * `await close()` quits the browser this function started (Browser.close over its own socket) and ends what is left of
 * it on this profile; nothing else is touched.
 */
export async function launchBrowser(dir, { width = 1400, height = 1000, lang = 'zh-CN' } = {}) {
  const binary = findBrowser()
  if (binary === undefined) throw new Error('no Edge or Chrome found (set LIVE_BROWSER)')
  const profile = join(dir, 'browser-profile')
  mkdirSync(profile, { recursive: true })
  const child = spawn(binary, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-sync', '--disable-background-networking', `--window-size=${width},${height}`, `--lang=${lang}`, 'about:blank',
  ], { stdio: 'ignore', detached: process.platform !== 'win32' })
  let browserSocket
  /** Ask the browser this function started to quit, then end whatever of it still runs on this profile. */
  const close = async () => {
    try { browserSocket?.send(JSON.stringify({ id: 1, method: 'Browser.close' })) } catch { /* not connected */ }
    const exited = child.exitCode !== null || await Promise.race([new Promise(done => child.once('exit', () => done(true))), sleep(5000).then(() => false)])
    try {
      if (process.platform === 'win32') {
        // A failing taskkill (the first process already gone) must not skip the sweep below.
        try {
          if (!exited) execFileSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' })
        } catch { /* already gone */ }
        // Helper processes the browser started (on this profile, or under its first process), which taskkill /T misses
        // once their parent is gone; repeated until none has shown up for about 2 seconds, since Edge can start a new main
        // process on the same profile while it shuts down (a run once left 6 behind after one empty round).
        // One line: a newline inside a -Command argument ends the command there.
        const mine = [
          `$dir = '*${profile.replace(/'/g, "''")}*';`,
          `$ids = @(${child.pid}); $empty = 0;`,
          'for ($round = 0; $round -lt 60; $round++) {',
          // Not this PowerShell itself: its own command line holds the profile path too (it used to stop itself first).
          '$found = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and ($_.CommandLine -like $dir -or $ids -contains $_.ParentProcessId) });',
          'if ($found.Count -eq 0) { $empty++; if ($empty -ge 7) { break } } else { $empty = 0 };',
          'foreach ($item in $found) { $ids += $item.ProcessId; Stop-Process -Id $item.ProcessId -Force -ErrorAction SilentlyContinue };',
          'Start-Sleep -Milliseconds 300 }',
        ].join(' ')
        execFileSync('powershell', ['-NoProfile', '-Command', mine], { stdio: 'ignore' })
      } else if (!exited) process.kill(-child.pid, 'SIGKILL')
    } catch { /* already gone */ }
  }
  try {
    // The browser writes the port it took and its WebSocket path into the profile once it listens.
    const portFile = join(profile, 'DevToolsActivePort')
    const until = Date.now() + 30000
    while (!existsSync(portFile) || readFileSync(portFile, 'utf8').split('\n').length < 2) {
      if (Date.now() > until) throw new Error(`the browser did not open its DevTools port (${binary})`)
      await sleep(100)
    }
    const [port, path] = readFileSync(portFile, 'utf8').split('\n').map(line => line.trim())
    browserSocket = new WebSocket(`ws://127.0.0.1:${port}${path}`)
    await new Promise((done) => {
      browserSocket.addEventListener('open', done, { once: true })
      browserSocket.addEventListener('error', done, { once: true })
    })
    let target
    while (target === undefined) {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      target = list.find(item => item.type === 'page')
      if (target === undefined) {
        if (Date.now() > until) throw new Error('the browser has no page')
        await sleep(100)
      }
    }
    const socket = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((done, fail) => {
      socket.addEventListener('open', done, { once: true })
      socket.addEventListener('error', () => fail(new Error('could not connect to the page')), { once: true })
    })
    const page = new Page(socket)
    await page.send('Page.enable')
    await page.send('Runtime.enable')
    return { page, close: async () => { try { socket.close() } catch { /* closed */ } await close() } }
  } catch (error) {
    await close()
    throw error
  }
}

/** The login URL the host printed on its console at startup (the driver keeps what the host printed in kit.printed). */
export async function loginUrl(kit, ms = 30000) {
  const line = await kit.waitFor(() => kit.printed.find(text => /https?:\/\/\S+/.test(text)), 'the login URL on the host console', ms)
  return line === undefined ? undefined : /https?:\/\/\S+/.exec(line)[0]
}
