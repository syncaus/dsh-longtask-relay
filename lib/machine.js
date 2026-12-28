/**
 * GitHub #129: how much of this computer the plugin's work may take. Nothing is set by hand: the gate looks at the
 * cores, the free memory and the CPU load of the whole machine (what sessions and other programs use included) each
 * time a verify command wants to start. Several DSH processes may run on one computer, each with a gate of its own: each
 * may start its first commands, and what the others run shows in the load and the memory this one looks at.
 */
import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { availableParallelism, cpus, freemem, totalmem } from 'node:os'
import { dirname } from 'node:path'
import { DamagedFile, loadOrSetAside, sharedFile } from './shared-file.js'

const GB = 2 ** 30
/** CPU use of the whole machine below which one more command than the first few may start. */
const CPU_ROOM = 0.75
/** Seconds of CPU load looked at, all of them after the last command started. */
const CPU_SECONDS = 5
/** How long the looks at the CPU for the sessions' own heavy work are kept (sessionRoom). */
const SEEN_MS = 60_000
/** How long a command that failed only beside others runs alone, and how many such commands are kept. */
const ALONE_MS = 7 * 24 * 60 * 60_000
const ALONE_MAX = 200

/** macOS counts only never-used pages as free: take the ones it can hand out at once too. */
export function parseVmStat(text) {
  const page = Number(/page size of (\d+) bytes/.exec(text)?.[1])
  const pages = name => Number(new RegExp(`^Pages ${name}:\\s+(\\d+)`, 'm').exec(text)?.[1])
  const bytes = page * (pages('free') + pages('inactive') + pages('speculative'))
  return Number.isFinite(bytes) ? bytes / GB : null
}

/** How long a macOS vm_stat reading is reused before another asynchronous look. */
const DARWIN_MEMORY_TTL_MS = 1000
/** DSH #6 L4: how much longer the last reading stands while the next one is on its way. */
const DARWIN_MEMORY_LATE_MS = 10_000

/**
 * A memory reading cached for a short time: on macOS vm_stat is asked asynchronously, never on the hot path that
 * decides whether a waiter or a command may start.
 * @param {{ platform?: string, execFileImpl?: (file: string, options: object, callback: (error: Error|null, stdout: string) => void) => unknown, fallback?: () => number, now?: () => number, ttlMs?: number }} [options]
 * @returns {(() => number) & { fresh: () => Promise<void> }} GiB of memory a new process can get now; `fresh` settles once a
 *   reading of now is in (or could not be had), for one who asks once and does not come back in a second.
 */
export function freeMemorySampler({ platform = process.platform, execFileImpl, fallback = () => freemem() / GB, now = Date.now, ttlMs = DARWIN_MEMORY_TTL_MS } = {}) {
  let sample
  let pending = false
  let askedAt = -Infinity
  let sampledAt = -Infinity
  const run = execFileImpl ?? ((file, options, callback) => execFile(file, options, callback))
  const waiting = []
  const settle = () => {
    pending = false
    for (const done of waiting.splice(0)) done()
  }
  const refresh = () => {
    askedAt = now()
    pending = true
    try {
      run('vm_stat', { encoding: 'utf8', timeout: 5000 }, (error, stdout) => {
        // DSH #6 L4: an old answer is not kept in place of one that did not come.
        sample = (error ? null : parseVmStat(stdout)) ?? undefined
        sampledAt = now()
        settle()
      })
    } catch {
      settle()
    }
  }
  const read = () => {
    if (platform !== 'darwin') return fallback()
    const at = now()
    if (!pending && at - askedAt >= ttlMs) refresh()
    // DSH #6 L4: asked again after a quiet hour the last answer is an hour old: the system's own figure (which leaves
    // out what macOS can free, so it is on the safe side) stands until the new one is in.
    return (at - sampledAt < ttlMs + DARWIN_MEMORY_LATE_MS ? sample : undefined) ?? fallback()
  }
  read.fresh = () => {
    if (platform !== 'darwin' || now() - sampledAt < ttlMs) return Promise.resolve()
    return new Promise((done) => {
      waiting.push(done)
      if (!pending) refresh()
    })
  }
  return read
}

let darwinFreeMemory

/** @returns {number} GiB of memory a new process can get now. */
export function freeMemoryGb() {
  if (process.platform === 'darwin') return (darwinFreeMemory ??= freeMemorySampler({ platform: 'darwin' }))()
  return freemem() / GB
}

/** @returns {Promise<void>} settles once freeMemoryGb answers with a reading of now. */
export function freshMemory() {
  if (process.platform !== 'darwin') return Promise.resolve()
  return (darwinFreeMemory ??= freeMemorySampler({ platform: 'darwin' })).fresh()
}

/** @returns {{ total: number, idle: number }} CPU time of all cores since the machine started. */
function cpuTimes() {
  let total = 0
  let idle = 0
  for (const core of cpus()) {
    for (const value of Object.values(core.times)) total += value
    idle += core.times.idle
  }
  return { total, idle }
}

/** @returns {{ cores: number, memoryGb: number }} this computer. */
export function thisMachine() {
  return { cores: availableParallelism(), memoryGb: Math.round(totalmem() / GB * 10) / 10 }
}

/**
 * The most background sessions at once: what was set, or for 0 what this computer carries.
 * @param {number} configured - maxConcurrentSessions.
 * @param {{ cores: number, memoryGb: number }} [machine] - the computer.
 * @returns {number} the cap.
 */
export function sessionLimit(configured, machine = thisMachine()) {
  if (configured > 0) return configured
  return Math.max(2, Math.min(8, machine.cores, Math.floor((machine.memoryGb - 4) / 2)))
}

/** Lets verify commands start while the computer has room; at least one always runs. */
export class MachineGate {
  /** @param {{ machine?: { cores: number, memoryGb: number }, freeGb?: () => number, times?: () => { total: number, idle: number }, everyMs?: number }} [options] - the computer; test seams. */
  constructor({ machine = thisMachine(), freeGb = freeMemoryGb, times = cpuTimes, everyMs = 1000 } = {}) {
    this.machine = machine
    this.freeGb = freeGb
    this.times = times
    this.everyMs = everyMs
    this.reserveGb = Math.min(4, Math.max(1, machine.memoryGb * 0.15))
    /** Commands that start without a look at the CPU. */
    this.base = machine.cores >= 4 ? 2 : 1
    this.running = new Set()
    /** Sessions doing heavy work themselves (relay_lock heavy), in every DSH process: locks.js counts them in the shared file. */
    this.heavySessions = 0
    /** The CPU as locks.js looked at it while a session waited for the heavy lock. @type {Array<{ at: number, total: number, idle: number }>} */
    this.seen = []
    this.lastStart = 0
    this.waiting = []
    this.samples = []
    this.timer = null
    this.closed = false
  }

  /**
   * Wait until a command may start.
   * @param {{ command: string, project: string, alone?: 'project'|'machine'|null, signal?: AbortSignal }} work - what wants to run; `alone`: beside nothing of its project, or nothing at all; `signal`: the user's stop of the tool call that asked for it.
   * @returns {Promise<object|null>} its ticket (`leave()` when done, `beside`: whose commands ran beside it), or null once the gate closed or the call was stopped.
   */
  enter({ command, project, alone = null, signal }) {
    if (this.closed || signal?.aborted === true) return Promise.resolve(null)
    return new Promise((resolve) => {
      const waiter = { command, project, alone, askedAt: Date.now(), why: null, waitedFor: null, resolve: (ticket) => {
        signal?.removeEventListener('abort', stop)
        resolve(ticket)
      } }
      const stop = () => {
        const at = this.waiting.indexOf(waiter)
        if (at < 0) return
        this.waiting.splice(at, 1)
        waiter.resolve(null)
        this.pump()
      }
      signal?.addEventListener('abort', stop, { once: true })
      this.waiting.push(waiter)
      this.pump()
    })
  }

  /** One look at the CPU while a session waits for the heavy lock. @param {number} at - the time. */
  look(at) {
    this.seen = [...this.seen.filter(sample => at - sample.at < SEEN_MS), { at, ...this.times() }]
  }

  /**
   * Whether one more session may do heavy work of its own. One always may, more while there is room. Counted apart from
   * the verify commands, so a session that holds its place while its pass is verified never waits for itself.
   * @param {number} held - the sessions that do now, in every DSH process.
   * @param {number} since - when the last of them started: only the CPU after it says what it takes.
   * @returns {boolean}
   */
  sessionRoom(held, since) {
    if (held === 0) return true
    if (this.freeGb() < this.reserveGb) return false
    if (this.running.size + held < this.base) return true
    const seen = this.seen.filter(sample => sample.at >= Math.max(since, this.lastStart))
    const to = seen.at(-1)
    const from = seen.findLast(sample => to.at - sample.at >= CPU_SECONDS * 1000)
    return from !== undefined && to.total > from.total && 1 - (to.idle - from.idle) / (to.total - from.total) < CPU_ROOM
  }

  /** @private Start what may start, oldest first. */
  pump() {
    /** Projects a waiter that must run alone in them is first in line for. */
    const held = new Set()
    for (const waiter of [...this.waiting]) {
      if (!this.waiting.includes(waiter)) continue
      waiter.why = held.has(waiter.project) ? 'alone' : this.refusal(waiter)
      if (waiter.why === null) {
        this.waiting.splice(this.waiting.indexOf(waiter), 1)
        this.start(waiter)
        continue
      }
      waiter.waitedFor ??= waiter.why
      if (waiter.why !== 'alone' || waiter.alone === 'machine') break
      held.add(waiter.project)
    }
    if (this.waiting.length > 0 && this.timer === null) {
      this.timer = setInterval(() => {
        this.samples = [...this.samples, this.times()].slice(-(CPU_SECONDS + 1))
        this.pump()
      }, this.everyMs)
      this.timer.unref?.()
    } else if (this.waiting.length === 0) this.stopLooking()
  }

  /** @private Why a command may not start now ('alone', 'memory', 'cpu'), or null. */
  refusal({ project, alone }) {
    if (this.running.size === 0) return null
    const running = [...this.running]
    if (alone === 'machine' || running.some(ticket => ticket.alone === 'machine')) return 'alone'
    if (running.some(ticket => ticket.project === project && (alone === 'project' || ticket.alone === 'project'))) return 'alone'
    if (this.freeGb() < this.reserveGb) return 'memory'
    if (this.running.size + this.heavySessions < this.base) return null
    const busy = this.cpuBusy()
    return busy === null || busy >= CPU_ROOM ? 'cpu' : null
  }

  /** @private The share of the CPU in use over the last seconds, or null while too little was seen since the last start. */
  cpuBusy() {
    if (this.samples.length <= CPU_SECONDS) return null
    const [from, to] = [this.samples[0], this.samples.at(-1)]
    return to.total > from.total ? 1 - (to.idle - from.idle) / (to.total - from.total) : null
  }

  /** @private */
  start({ command, project, alone, askedAt, waitedFor, resolve }) {
    const ticket = { command, project, alone, startedAt: Date.now(), waitedMs: Date.now() - askedAt, waitedFor, beside: null }
    for (const other of this.running) {
      const scope = other.project === project ? 'project' : 'machine'
      for (const each of [ticket, other]) if (each.beside !== 'machine') each.beside = scope
    }
    ticket.leave = () => {
      if (this.running.delete(ticket)) this.pump()
    }
    this.running.add(ticket)
    // The load of a command shows only once it runs: look again from here.
    this.samples = []
    this.lastStart = ticket.startedAt
    resolve(ticket)
  }

  /** @private */
  stopLooking() {
    clearInterval(this.timer)
    this.timer = null
    this.samples = []
  }

  /** Start nothing more: the plugin is unloaded. */
  close() {
    this.closed = true
    this.stopLooking()
    for (const waiter of this.waiting.splice(0)) waiter.resolve(null)
  }

  /** @returns {object} the computer, what runs and what waits for what. */
  view() {
    const clip = command => command.slice(0, 120)
    return {
      ...this.machine,
      ...(this.heavySessions > 0 ? { sessionsAtHeavyWork: this.heavySessions } : {}),
      running: [...this.running].map(ticket => ({ command: clip(ticket.command), since: new Date(ticket.startedAt).toISOString() })),
      waiting: this.waiting.map(waiter => ({ command: clip(waiter.command), since: new Date(waiter.askedAt).toISOString(), waitsFor: waiter.why ?? 'turn' })),
    }
  }
}

/** The commands that failed beside others and passed alone, kept across restarts. */
export class AloneCommands {
  /** @param {{ path?: string, now?: () => number, warn?: (message: string) => void }} [options] - where they are kept (memory only without a path). */
  constructor({ path, now = Date.now, warn = () => {} } = {}) {
    this.path = path
    this.now = now
    this.warn = warn
    this.items = []
  }

  /** @private H15-style shared file: each add is a change applied to what is on disk under the cross-process writer lock. */
  get shared() {
    return sharedFile(this.path, { load: () => this.load(), loadToWrite: () => loadOrSetAside(this.path, { load: () => this.load(), empty: () => ({ version: 1, commands: [] }), warn: this.warn }), store: document => this.write(document), warn: this.warn })
  }

  /**
   * @private The commands on disk (F21: strict, so a read error or a damaged file is never mistaken for an empty list
   * and written back over the other commands; ENOENT is the only "empty" answer).
   */
  load() {
    let text
    try {
      text = readFileSync(this.path, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return { version: 1, commands: [] }
      throw error
    }
    let saved
    try {
      saved = JSON.parse(text)
    } catch (error) {
      throw new DamagedFile(`${this.path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    }
    if (!Array.isArray(saved?.commands)) throw new DamagedFile(`${this.path} has no commands list`)
    return { version: 1, commands: saved.commands.filter(item => typeof item?.command === 'string' && typeof item.project === 'string' && Number.isFinite(item.at) && ['project', 'machine'].includes(item.scope)) }
  }

  /** @private Persist the document atomically (under the file lock, from the queue). */
  write(document) {
    mkdirSync(dirname(this.path), { recursive: true })
    const temporary = `${this.path}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(temporary, `${JSON.stringify({ version: 1, commands: document.commands ?? [] })}\n`)
    renameSync(temporary, this.path)
  }

  /** @private The commands as this process will leave them. */
  read() {
    if (this.path === undefined) return { version: 1, commands: this.items }
    try {
      return this.shared.view()
    } catch (error) {
      // F21: an unreadable list is unknown, not empty: callers fall back to the safe side (run alone) and a later
      // add keeps its change pending until the file can be read, instead of overwriting what is there.
      this.warn(`could not read ${this.path}, treating its commands as unknown: ${error instanceof Error ? error.message : String(error)}`)
      return { version: 1, commands: [], unreadable: true, damaged: error instanceof DamagedFile }
    }
  }

  /** @returns {'project'|'machine'|null} what the command must not run beside. */
  scopeOf(project, command) {
    const at = this.now()
    const document = this.read()
    if (document.unreadable === true) {
      // DSH #6 M8: with every command run alone none fails beside others, so no add would ever come to mend the file.
      if (document.damaged === true && this.shared.pending.length === 0) this.shared.change(kept => kept)
      return 'machine'
    }
    return (document.commands ?? []).find(item => item.project === project && item.command === command && at - item.at < ALONE_MS)?.scope ?? null
  }

  add(project, command, scope) {
    const at = this.now()
    const merge = (items) => {
      const others = (Array.isArray(items) ? items : []).filter(item => (item.project !== project || item.command !== command) && at - item.at < ALONE_MS)
      return [...others, { project, command, scope, at }].slice(-ALONE_MAX)
    }
    if (this.path === undefined) {
      this.items = merge(this.items)
      return
    }
    this.shared.change(document => ({ version: 1, commands: merge(document?.commands) }))
  }
}

const failed = run => run?.stopped !== true && ((Number.isInteger(run?.exitCode) && run.exitCode !== 0) || run?.timedOut === true)

/**
 * Run a command once the computer has room for it. One that fails or times out beside others runs again alone, and that
 * run counts: a port, a database or the load they shared says nothing of the code.
 * @param {{ gate: MachineGate, alone: AloneCommands, project: string, command: string, run: () => Promise<object>, signal?: AbortSignal, final?: (run: object) => boolean, once?: boolean, keepFirst?: (run: object) => object }} work - what to run; `keepFirst`: what to keep of a first run that does not count; `final`: a failure another run would not change (a full disk); `once`: the caller runs a failure again itself.
 * @returns {Promise<object>} the run record, with `waitedMs` / `waitedFor` and `besideOthers` when there is something to say.
 */
export async function runOnMachine({ gate, alone, project, command, run, signal, final = () => false, once: only = false, keepFirst = first => ({ exitCode: first.exitCode, ...(first.timedOut === true ? { timedOut: true } : {}) }) }) {
  let waitedMs = 0
  let waitedFor = null
  const once = async (scope) => {
    const ticket = await gate.enter({ command, project, alone: scope, signal })
    // Stopped while it waited: the runner says so, and starts nothing.
    if (ticket === null && signal?.aborted === true) return { record: await run(), beside: null }
    if (ticket === null) return { record: { command, exitCode: null, signal: null, timedOut: false, durationMs: 0, at: new Date().toISOString(), head: null, by: 'plugin', outputTail: '[relay] not run: the plugin is being unloaded' }, beside: null }
    waitedMs += ticket.waitedMs
    waitedFor ??= ticket.waitedFor
    try {
      const record = await run()
      return { record, beside: ticket.beside }
    } finally {
      ticket.leave()
    }
  }
  const noted = record => (waitedMs >= 1000 && record !== null && typeof record === 'object' ? { ...record, waitedMs, waitedFor } : record)
  const first = await once(alone.scopeOf(project, command))
  if (only || first.beside === null || !failed(first.record) || final(first.record) || gate.closed) return noted(first.record)
  const second = await once(first.beside)
  // Unloaded before the second run: the first one is all there is. Stopped by the user, there is no verdict.
  if (gate.closed && second.record.stopped !== true && second.record.exitCode === null && second.record.timedOut !== true) return noted(first.record)
  if (second.record?.exitCode === 0 && !failed(second.record)) alone.add(project, command, first.beside)
  return noted({ ...second.record, besideOthers: keepFirst(first.record) })
}
