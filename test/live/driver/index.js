// In-process driver for the real DSH host: a fake Messages endpoint plus one scripted scenario (test/live/scenarios).
// test/live/run.mjs mounts it next to the plugin in a throwaway DSH_HOME and reads what it writes into LIVE_RUN.
import { createServer } from 'node:http'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const name = 'relay-live-driver'
export const inject = ['agents', 'sessions', 'tools', 'relay', 'sessionController', 'goals']

const RUN = process.env.LIVE_RUN
const PHASE = Number(process.env.LIVE_PHASE ?? 1)
const HOST = Number(process.env.LIVE_HOST_INDEX ?? 1)
const tag = `${HOST}-${PHASE}`
const started = Date.now()
const log = (...parts) => {
  const line = `[h${HOST} p${PHASE} ${((Date.now() - started) / 1000).toFixed(1).padStart(5)}s] ${parts.map(part => typeof part === 'string' ? part : JSON.stringify(part)).join(' ')}`
  appendFileSync(join(RUN, 'live.log'), `${line}\n`)
}
const sleep = ms => new Promise(done => setTimeout(done, ms))
const textOf = content => typeof content === 'string' ? content : (content ?? []).map(block => block.type === 'text' ? block.text : block.type === 'tool_result' ? `[tool_result ${textOf(block.content)}]` : block.type === 'tool_use' ? `[tool_use ${block.name}]` : `[${block.type}]`).join('\n')

export function apply(ctx) {
  const requests = []
  // Each entry: { when: body => boolean, steps: [...] }. A step is {tool,input} | {tools:[..]} | {text} | fn(body) => step,
  // plus { error: { status, type, message } } to answer with an API error, { maxTokens: true } to stop at the output limit,
  // { delay } to answer late and { usage } to report other token counts.
  const scripts = []
  let usage = { input_tokens: 1000, output_tokens: 20 }
  const model = {
    play(when, steps) { const entry = { when, steps: [...steps] }; scripts.push(entry); return entry },
    setUsage(value) { usage = { ...usage, ...value } },
    requests,
    fallback: () => ({ text: 'ok, nothing more to do in this turn.' }),
    delay: 0,
  }
  // Which session sent a request: the host appends `request/header` right before it builds each call.
  let lastHeaderSession
  let ids = 0
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', async () => {
      if (req.method !== 'POST' || !/\/messages$/.test(req.url.split('?')[0])) { res.writeHead(404); res.end('{}'); return }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const isTitle = (body.tools ?? []).length === 0 && /title/i.test(JSON.stringify(body.system ?? '') + textOf(body.messages.at(-1)?.content).slice(0, 2000))
      const record = { at: Date.now(), tools: (body.tools ?? []).length, body, session: isTitle ? undefined : lastHeaderSession, title: isTitle }
      requests.push(record)
      let step
      if (isTitle) step = { text: 'demo title' }
      else {
        const entry = scripts.find(candidate => candidate.steps.length > 0 && candidate.when(body, record))
        step = entry === undefined ? model.fallback(body, record) : entry.steps.shift()
        if (typeof step === 'function') step = await step(body, record)
        step ??= { text: 'ok' }
      }
      record.step = step
      const wait = step.delay ?? model.delay
      if (wait > 0) await sleep(wait)
      if (res.destroyed) { record.aborted = true; return }
      if (step.error !== undefined) {
        const status = step.error.status ?? 500
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'error', error: { type: step.error.type ?? 'api_error', message: step.error.message ?? 'the fake model failed' } }))
        return
      }
      const calls = step.tools ?? (step.tool === undefined ? [] : [{ tool: step.tool, input: step.input ?? {} }])
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = event => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      const use = { ...usage, ...(step.usage ?? {}) }
      send({ type: 'message_start', message: { id: `msg_${++ids}`, role: 'assistant', content: [], model: body.model, usage: { input_tokens: use.input_tokens, output_tokens: 1 } } })
      let index = 0
      if (step.text !== undefined || calls.length === 0) {
        send({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } })
        send({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: step.text ?? '…' } })
        send({ type: 'content_block_stop', index }); index += 1
      }
      for (const call of calls) {
        send({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: `toolu_${++ids}`, name: call.tool, input: {} } })
        send({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.input ?? {}) } })
        send({ type: 'content_block_stop', index }); index += 1
      }
      const stop = step.maxTokens ? 'max_tokens' : calls.length > 0 ? 'tool_use' : 'end_turn'
      send({ type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: use.output_tokens } })
      send({ type: 'message_stop' })
      res.end()
    })
  })
  server.listen(Number(process.env.LIVE_PORT), '127.0.0.1')
  ctx.effect(() => () => server.close(), 'fake model')

  const relay = ctx.get('relay')
  const engine = relay.engine
  const warnings = []
  const warn = engine.warn.bind(engine)
  engine.warn = (message) => { warnings.push(message); log('WARN', message); warn(message) }
  const events = []
  ctx.on('session/event', (session, event) => {
    if (event.type === 'request/header') lastHeaderSession = session.id
    if (['turn/start', 'turn/end', 'goal/change', 'user/message', 'compaction/end'].includes(event.type)) {
      events.push({ at: Date.now(), session: session.id, type: event.type, data: event.data })
    }
  })
  // What the host prints on its console (the login URL among it): test/live/browser.mjs loginUrl reads it.
  const printed = []
  const print = console.log
  console.log = (...parts) => { printed.push(parts.map(String).join(' ')); return print.apply(console, parts) }
  ctx.effect(() => () => { console.log = print }, 'printed lines')
  const failures = []
  const statePath = join(RUN, 'state.json')
  const kit = {
    ctx, relay, engine, model, log, sleep, events, warnings, textOf, printed,
    ws: join(RUN, 'ws'), run: RUN, phase: PHASE, hostIndex: HOST,
    /** Record a failed expectation; the scenario goes on, and the run fails. */
    check(ok, what, detail) {
      if (ok) { log('ok  ', what); return true }
      failures.push(detail === undefined ? what : `${what}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`)
      log('FAIL', what, detail ?? '')
      return false
    },
    equal(actual, expected, what) { return kit.check(JSON.stringify(actual) === JSON.stringify(expected), what, { actual, expected }) },
    async waitFor(test, what, ms = 15000) {
      const until = Date.now() + ms
      while (Date.now() < until) {
        try { const value = await test(); if (value) return value } catch { /* not yet */ }
        await sleep(50)
      }
      log('TIMEOUT waiting for', what)
      return undefined
    },
    /** Kept across phases: each phase is a new host process over the same DSH_HOME (a restart). */
    save(value) { writeFileSync(statePath, JSON.stringify(value, null, 2)) },
    load() { return existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {} },
    /** Tell the other host something happened, or wait until it did. */
    signal(name) { writeFileSync(join(RUN, `signal-${name}`), String(Date.now())) },
    waitSignal(name, ms = 30000) { return kit.waitFor(() => existsSync(join(RUN, `signal-${name}`)), `signal ${name}`, ms) },
    /** Model requests per session (title requests left out). */
    requestsOf(sessionId) { return requests.filter(record => record.session === sessionId).length },
    /** The panel's Remote namespace `relay`: the same service the web panel calls. */
    panel(method, ...args) { return relay[method](...args) },
    async open(cwd = join(RUN, 'ws'), preset) {
      const { sessionId } = await ctx.get('sessionController').create({ cwd, ...(preset === undefined ? {} : { agentPreset: preset }) })
      return ctx.agents.get(sessionId)
    },
    async say(sessionId, text) {
      return ctx.get('sessionController').prompt({ requestId: `live-${Date.now()}-${Math.random()}`, sessionId, mode: 'queue', content: [{ type: 'text', text }] }, new AbortController().signal)
    },
    goal: (agent) => { try { return ctx.goals.get(agent) } catch (error) { return { error: error.message } } },
    toolResults(body) { return body.messages.flatMap(message => Array.isArray(message.content) ? message.content.filter(block => block.type === 'tool_result') : []).map(block => textOf(block.content)) },
  }
  void (async () => {
    await ctx.get('loader')?.await?.()
    await sleep(300)
    let threw
    try {
      const scenario = await import(pathToFileURL(process.env.LIVE_SCENARIO).href)
      const phases = scenario.phases ?? [scenario.default]
      await phases[PHASE - 1](kit)
    } catch (error) {
      threw = error?.stack ?? String(error)
      log('SCENARIO THREW', threw)
    }
    writeFileSync(join(RUN, `requests-${tag}.json`), JSON.stringify(requests.map(({ body, step, at, tools, aborted, session }) => ({ at: at - started, session, tools, step, aborted, last: textOf(body.messages.at(-1)?.content).slice(0, 4000) })), null, 1))
    writeFileSync(join(RUN, `result-${tag}.json`), JSON.stringify({ ended: true, failures, threw }, null, 2))
    log('SCENARIO END')
    process.exit(0)
  })()
}
