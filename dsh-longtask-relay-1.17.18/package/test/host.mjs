// A fake DSH host that keeps the rules of DSH 0.3.0-rc.4 the plugin has to live with (sources read: dsh-session-store
// publicationEntry/commit, dsh-agent-loop Agent, dsh-goal GoalService, dsh-api-session-controller SessionController,
// dsh-tools Tools, dsh-agent-preset). The model is the test: it drives turns and steps through the methods below.
//
// Rules kept, each failing the way the real host fails:
// - appending to a session log while one of its events is being published throws REENTER; so steer / followup / inject
//   and every goal change, called straight from a `session/event` listener, throw.
// - a message without `source.kind` throws when it is handed in (the real host throws when its turn reads it).
// - `tools.names(scope).restrictable` is a Set; `restrict` only works on an agent's own tools service.
// - a tools.guard() registered at the root is checked for every agent's calls (dsh-tools checkGuards: global layer).
// - plan mode lives in the preset: neither the root context nor `agent.ctx` has it; only `agentPresets.serviceFor`.
// - goals, sessionController and agents offer exactly the methods in ./host-surface.mjs.
// - a session that is not loaded is not in `agents.get`; `sessionController.resolveAgent` loads it, except a native
//   subagent's session, which does not come back once its host process is gone.
// - a goal whose rounds are used up refuses `resume` until `edit` raises maxGoalRounds.
// Listener errors are contained, as the real host contains them, and kept in `host.contained` for assertions.
import { randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from './tmp.mjs'
import { AGENT_METHODS, GOAL_METHODS, SESSION_CONTROLLER_METHODS } from './host-surface.mjs'

export const REENTER = 'session append cannot reenter while another append is being published'
export const NO_SOURCE = "Cannot read properties of undefined (reading 'kind')"
/** Preset services: kept out of every context but the preset's own. */
const PRESET_ONLY = new Set(['planMode', 'compaction', 'toolResultPruner'])
const BASE_TOOLS = ['read', 'write', 'edit', 'bash', 'grep', 'glob', 'subagent']

class GoalError extends Error {
  constructor(message, code) {
    super(message)
    this.code = code
  }
}

/**
 * Build a fake host and load the plugin into it.
 * @param {object} [options]
 * @param {object} [options.plugin] - the plugin module (index.js); omit for a host without it.
 * @param {object} [options.config] - the plugin's row config.
 * @param {object} [options.services] - more root services (tokenMeter, sessionProjections, ...).
 * @param {string} [options.home] - DSH_HOME; a fresh temporary one by default.
 * @param {Map} [options.store] - session data kept across {@link restart}.
 * @param {Array<string>} [options.hold] - root services DSH publishes only after the plugin started (the real host may
 *   publish sessionController and subagents late); `host.publish(name)` publishes one.
 * @param {boolean} [options.strictStatus] - P43: also refuse a session append made while the agent's status change is
 *   being published (as when DSH publishes it from inside one of the session's events).
 */
export function createHost({ plugin, config, services: extra = {}, home, store, hold = [], strictStatus = false } = {}) {
  const held = new Set(hold)
  home ??= mkdtempSync(join(tmpdir(), 'relay-host-home-'))
  process.env.DSH_HOME = home
  /** Durable session data: id -> { header, events, goal }. */
  const stored = store ?? new Map()
  const listeners = new Map()
  const contained = []
  const warnings = []
  const requests = []
  const loaded = new Map()
  const disposers = []
  const registeredTools = new Map()
  // As dsh-tools: an included registry is asked with the viewing Agent as scope; its unscoped view lists every tool.
  const includedRegistries = []
  const includedFor = (name, agent) => {
    for (const registry of includedRegistries) {
      const definition = registry.get(name, agent)
      if (definition !== undefined) return definition
    }
    return undefined
  }

  const on = (name, fn, { prepend = false } = {}) => {
    const list = listeners.get(name) ?? []
    if (prepend) list.unshift(fn)
    else list.push(fn)
    listeners.set(name, list)
    return () => {
      const at = list.indexOf(fn)
      if (at >= 0) list.splice(at, 1)
    }
  }
  /** Each listener on its own: an error is kept and the others still run. */
  const emit = (name, ...args) => {
    for (const fn of [...(listeners.get(name) ?? [])]) {
      try {
        const result = fn(...args)
        if (result && typeof result.catch === 'function') result.catch(error => contained.push({ event: name, error }))
      } catch (error) {
        contained.push({ event: name, error })
      }
    }
  }
  /** Serial and awaited, as `agent/turn-stopping` is. */
  const emitSerial = async (name, ...args) => {
    for (const fn of [...(listeners.get(name) ?? [])]) {
      try {
        await fn(...args)
      } catch (error) {
        contained.push({ event: name, error })
      }
    }
  }

  // ---- sessions ------------------------------------------------------------------------------------------------
  const sessionObjects = new Map()
  const sessionOf = (id) => {
    if (sessionObjects.has(id)) return sessionObjects.get(id)
    const data = stored.get(id)
    if (data === undefined) throw new Error(`no session ${id}`)
    let publishing = false
    const session = {
      id,
      header: data.header,
      events: data.events,
      /** strictStatus: set while the agent's status change is published. */
      statusPublishing: false,
      /** append(type, data) as dsh-session Session.append; the fake's own callers pass one { type, data } object. */
      append(event, payload) {
        if (typeof event === 'string') event = { type: event, data: payload }
        if (publishing || session.statusPublishing) throw new Error(REENTER)
        const entry = { seq: data.events.length + 1, at: new Date().toISOString(), ...event }
        data.events.push(entry)
        publishing = true
        try {
          emit('session/event', this, entry)
        } finally {
          publishing = false
        }
        return entry
      },
    }
    sessionObjects.set(id, session)
    return session
  }

  // ---- tools -----------------------------------------------------------------------------------------------------
  const toolsFor = (agent) => {
    const restrictions = []
    const guards = []
    const ptc = agent?.options?.preset === 'ptc'
    const service = {
      register(definition) {
        registeredTools.set(definition.name, definition)
        return () => registeredTools.delete(definition.name)
      },
      include(registry) {
        includedRegistries.push(registry)
        return () => includedRegistries.splice(includedRegistries.indexOf(registry), 1)
      },
      getAll() {
        if (ptc) return [{ name: 'run_code' }]
        return [...BASE_TOOLS.map(name => ({ name })), ...registeredTools.values()].filter(tool => admitted(tool.name))
      },
      get(name) {
        return registeredTools.get(name) ?? (BASE_TOOLS.includes(name) ? { name } : undefined)
      },
      names() {
        const restrictable = new Set([...BASE_TOOLS, ...registeredTools.keys(), ...includedRegistries.flatMap(registry => registry.getAll().map(tool => tool.name))])
        return { restrictable, known: new Set(restrictable) }
      },
      restrict(filter) {
        if (agent === undefined) throw new Error('tools.restrict needs an agent-scoped context')
        const allow = filter?.allow ?? []
        if (allow.length === 0) throw new Error('tools.restrict needs a non-empty filter')
        const { restrictable } = service.names()
        for (const name of allow) {
          if (name === 'run_code') throw new Error('run_code cannot be restricted')
          if (!restrictable.has(name)) throw new Error(`tools.restrict: "${name}" is not inherited`)
        }
        const entry = new Set(allow)
        restrictions.push(entry)
        return () => restrictions.splice(restrictions.indexOf(entry), 1)
      },
      guard(fn) {
        guards.push(fn)
        return () => guards.splice(guards.indexOf(fn), 1)
      },
      /** Root guards first: as dsh-tools checkGuards, a guard registered at the root is checked for every agent. */
      checkGuards(execution) {
        for (const fn of [...(agent === undefined ? [] : rootTools.guards), ...guards]) {
          const denied = fn(execution)
          if (typeof denied === 'string') return denied
        }
        return undefined
      },
      guards,
    }
    // run_code is a PTC root's program entry: restrict() cannot name it, so no restriction hides it.
    const admitted = name => (ptc && name === 'run_code') || restrictions.every(allow => allow.has(name))
    service.admitted = admitted
    return service
  }
  const rootTools = toolsFor(undefined)

  // ---- agents ----------------------------------------------------------------------------------------------------
  const presetServices = new Map()
  const makeAgent = (id) => {
    const session = sessionOf(id)
    let status = 'idle'
    let turnActive = false
    let idleWaiters = []
    // Kept with the session: DSH logs each change of the queue and brings it back on a load, without starting a turn (#5).
    const inbox = stored.get(id).inbox ??= {
      nextTurn: [],
      nextStep: [],
      remove(messageId) {
        const queue = [inbox.nextTurn, inbox.nextStep].find(list => list.some(message => message.id === messageId))
        if (queue === undefined) return false
        session.append({ type: 'agent/inbox/spliced', data: { target: queue === inbox.nextTurn ? 'next-turn' : 'next-step', removedCount: 1 } })
        queue.splice(queue.findIndex(message => message.id === messageId), 1)
        return true
      },
    }
    const preset = stored.get(id).header.preset
    const setStatus = (next) => {
      if (status === next) return
      status = next
      if (strictStatus) session.statusPublishing = true
      try {
        emit('agent/status', { agent, status })
      } finally {
        session.statusPublishing = false
      }
      if (next === 'idle') {
        const waiters = idleWaiters
        idleWaiters = []
        for (const resolve of waiters) resolve()
      }
    }
    const tools = toolsFor({ options: { preset } })
    const agentCtx = {
      get(name) {
        if (name === 'tools') return tools
        if (PRESET_ONLY.has(name)) return undefined
        return root.get(name)
      },
    }
    const agent = {
      id,
      options: { preset },
      session,
      // As dsh-agent AgentModel: a recorded `model/selection` wins over the session's options.
      model: {
        current: () => {
          const selected = session.events.filter(event => event.type === 'model/selection').at(-1)?.data
          return selected === undefined ? { model: 'fake-model', provider: 'fake' } : { ...selected }
        },
        select: (selection) => { session.append('model/selection', { ...selection }) },
      },
      inbox,
      get status() { return status },
      ctx: agentCtx,
      send(message, target, wakeup) {
        if (typeof message?.source?.kind !== 'string') throw new TypeError(NO_SOURCE)
        session.append({ type: 'agent/inbox/spliced', data: { target, message } })
        ;(target === 'next-turn' ? inbox.nextTurn : inbox.nextStep).push(message)
        if (wakeup && status === 'idle') setStatus('running')
      },
      followup(message) { agent.send(message, 'next-turn', true) },
      steer(message) { agent.send(message, 'next-step', true) },
      inject(message) { agent.send(message, 'next-step', false) },
      wake() { if (status === 'idle' && (inbox.nextTurn.length > 0 || inbox.nextStep.length > 0)) setStatus('running') },
      cancel(cause, { keepInbox = false } = {}) {
        if (!keepInbox) {
          inbox.nextTurn.length = 0
          inbox.nextStep.length = 0
        }
        if (status !== 'idle') {
          if (turnActive) session.append({ type: 'turn/end', data: { reason: { kind: 'aborted', reason: cause } } })
          turnActive = false
          setStatus('idle')
        }
      },
      whenIdle() {
        return status === 'idle' ? Promise.resolve() : new Promise(resolve => idleWaiters.push(resolve))
      },
      runMaintenance(fn) {
        if (status !== 'idle') throw new Error(`agent "${id}" already has active work`)
        return fn()
      },
    }
    // Driven by the test.
    const drive = {
      agent,
      tools,
      get turnActive() { return turnActive },
      step({ text = 'ok', toolResult } = {}) {
        if (status === 'idle') throw new Error(`${id} is idle: nothing to step`)
        const seen = []
        if (!turnActive) {
          turnActive = true
          session.append({ type: 'turn/start', data: {} })
          seen.push(...inbox.nextTurn.splice(0))
        }
        seen.push(...inbox.nextStep.splice(0))
        for (const message of seen) session.append({ type: 'user/message', data: { message, source: message.source } })
        requests.push({ sessionId: id, messages: seen })
        session.append({ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text }] } } })
        if (toolResult !== undefined) session.append({ type: 'tool/result', data: { message: { content: [{ type: 'text', text: toolResult }] } } })
        return seen
      },
      /** End the turn; `reason` is DSH's turn/end reason (a model error, max-tokens), completed when absent. */
      async endTurn({ reason = { kind: 'completed' } } = {}) {
        if (!turnActive) throw new Error(`${id} has no turn to end`)
        // As dsh-agent-loop: a turn cut by an error ends at once, without its stop boundary.
        if (reason.kind !== 'error') {
          await emitSerial('agent/turn-stopping', { agent })
          if (inbox.nextStep.length > 0) return { continued: true }
        }
        turnActive = false
        session.append({ type: 'turn/end', data: { reason } })
        // Read after turn/end is published: what its listeners queued for the next turn still starts one.
        if (inbox.nextTurn.length > 0) return { continued: false, nextTurn: true }
        setStatus('idle')
        return { continued: false }
      },
    }
    return drive
  }

  const load = (id) => {
    const existing = loaded.get(id)
    if (existing !== undefined) return existing
    const drive = makeAgent(id)
    loaded.set(id, drive)
    const data = stored.get(id)
    if (data.goal !== undefined) data.activation = 'disarmed'
    emit('agent/created', { agent: drive.agent })
    return drive
  }
  const initiators = []
  const agents = {
    get: id => loaded.get(id)?.agent,
    list: () => [...loaded.values()].map(drive => drive.agent),
    // dsh-agent AgentRegistry: the agent an operation runs on behalf of (the round driver does not cancel its own pause).
    currentInitiator: () => initiators.at(-1),
    withInitiator(agent, operation) {
      initiators.push(agent)
      try {
        return operation()
      } finally {
        initiators.pop()
      }
    },
  }

  // ---- goals -----------------------------------------------------------------------------------------------------
  const goalState = (agent) => {
    if (agents.get(agent?.id) !== agent) throw new GoalError(`agent "${agent?.id}" is not live in this registry`, 'GOAL_AGENT_NOT_LIVE')
    return stored.get(agent.id)
  }
  const view = data => (data.goal === undefined || data.goal === null ? undefined : { ...data.goal, roundsStarted: data.roundsStarted, activation: data.activation })
  const expect = (data, ref) => {
    if (data.goal === undefined || data.goal === null) throw new GoalError('no current goal', 'GOAL_NOT_FOUND')
    if (ref?.id !== data.goal.id || ref?.revision !== data.goal.revision) {
      throw new GoalError(`stale goal ref "${ref?.id}" revision ${ref?.revision}; current is "${data.goal.id}" revision ${data.goal.revision}`, 'GOAL_STALE_REVISION')
    }
  }
  const commit = (agent, data, operation, goal, activation) => {
    agent.session.append({ type: 'goal/change', data: { operation, goal } })
    data.goal = goal
    data.activation = activation
    return view(data)
  }
  const transition = (agent, ref, operation, from, phase, activation) => {
    const data = goalState(agent)
    expect(data, ref)
    if (!from.includes(data.goal.phase)) throw new GoalError(`cannot ${operation} goal "${data.goal.id}" from phase "${data.goal.phase}"; expected ${from.join(' or ')}`, 'GOAL_INVALID_TRANSITION')
    return commit(agent, data, operation, { ...data.goal, revision: data.goal.revision + 1, phase }, activation)
  }
  const goals = {
    get(agent) { return view(goalState(agent)) },
    disarm(agent) {
      const data = goalState(agent)
      data.activation = 'disarmed'
      return view(data)
    },
    create(agent, request) {
      const data = goalState(agent)
      if (data.goal && data.goal.phase !== 'complete') throw new GoalError(`goal "${data.goal.id}" already exists with phase "${data.goal.phase}"`, 'GOAL_ALREADY_EXISTS')
      data.roundsStarted = 0
      return commit(agent, data, 'create', { id: `goal-${randomUUID()}`, revision: 1, objective: request.objective, phase: 'active', maxGoalRounds: request.maxGoalRounds ?? 256 }, 'armed')
    },
    edit(agent, ref, request) {
      const data = goalState(agent)
      expect(data, ref)
      if (request?.objective === undefined && request?.maxGoalRounds === undefined) throw new GoalError('goal edit requires objective and/or maxGoalRounds', 'GOAL_INVALID_EDIT')
      return commit(agent, data, 'edit', { ...data.goal, ...request, revision: data.goal.revision + 1 }, data.activation)
    },
    pause(agent, ref) { return transition(agent, ref, 'pause', ['active'], 'paused', 'disarmed') },
    resume(agent, ref) {
      const data = goalState(agent)
      expect(data, ref)
      const goal = data.goal
      if (!['active', 'paused', 'blocked'].includes(goal.phase)) throw new GoalError(`cannot resume goal "${goal.id}" from phase "${goal.phase}"; expected active or paused or blocked`, 'GOAL_INVALID_TRANSITION')
      if (goal.phase === 'active' && data.activation === 'armed') throw new GoalError(`goal "${goal.id}" is already active and armed`, 'GOAL_INVALID_TRANSITION')
      if (data.roundsStarted >= goal.maxGoalRounds) throw new GoalError(`goal "${goal.id}" exhausted ${goal.maxGoalRounds} goal rounds; increase maxGoalRounds before resuming`, 'GOAL_INVALID_TRANSITION')
      const next = { ...goal, revision: goal.revision + 1, phase: 'active' }
      delete next.blockedReason
      return commit(agent, data, 'resume', next, 'armed')
    },
    complete(agent, ref) { return transition(agent, ref, 'complete', ['active', 'paused', 'blocked'], 'complete', 'disarmed') },
    block(agent, ref, reason) {
      const data = goalState(agent)
      expect(data, ref)
      if (data.goal.phase !== 'active') throw new GoalError(`cannot block goal "${data.goal.id}" from phase "${data.goal.phase}"; expected active`, 'GOAL_INVALID_TRANSITION')
      return commit(agent, data, 'block', { ...data.goal, revision: data.goal.revision + 1, phase: 'blocked', blockedReason: reason }, 'disarmed')
    },
    clear(agent, ref) {
      const data = goalState(agent)
      expect(data, ref)
      const tombstone = { id: data.goal.id, revision: data.goal.revision + 1 }
      agent.session.append({ type: 'goal/change', data: { operation: 'clear', cleared: tombstone } })
      data.goal = null
      data.activation = 'disarmed'
      return tombstone
    },
    remoteExportCreate(agent, request) {
      const created = goals.create(agent, request)
      return { ref: { id: created.id, revision: created.revision } }
    },
  }

  // ---- session controller ----------------------------------------------------------------------------------------
  const notModelled = name => () => { throw new Error(`sessionController.${name} is not modelled by the fake host`) }
  const sessionController = Object.fromEntries(SESSION_CONTROLLER_METHODS.map(name => [name, notModelled(name)]))
  Object.assign(sessionController, {
    async resolveAgent(sessionId) {
      const live = agents.get(sessionId)
      if (live !== undefined) return { agent: live }
      const data = stored.get(sessionId)
      if (data === undefined) return { error: Object.assign(new Error(`session ${sessionId} not found`), { code: 'session/not-found' }) }
      if (data.header.origin === 'subagent') return { error: Object.assign(new Error(`session ${sessionId} is owned by a subagent`), { code: 'session/agent-busy' }) }
      return { agent: load(sessionId).agent }
    },
    async create(request = {}) {
      const sessionId = request.sessionId ?? `session-${randomUUID()}`
      host.open({ id: sessionId, cwd: request.cwd, preset: request.agentPreset })
      return { sessionId, ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }) }
    },
    async prompt(request) {
      const found = await sessionController.resolveAgent(request.sessionId)
      if ('error' in found) throw found.error
      const message = { id: `prompt-${randomUUID()}`, role: 'user', content: request.content, source: { kind: 'user', rpcId: request.requestId ?? randomUUID() } }
      if (request.mode === 'steer') found.agent.steer(message)
      else found.agent.followup(message)
      return { accepted: true }
    },
    cancel(request) {
      agents.get(request.sessionId)?.cancel({ kind: 'user' })
      return { accepted: true }
    },
  })

  // ---- presets ---------------------------------------------------------------------------------------------------
  const planModeFor = (agent) => {
    const key = `${agent.id}:planMode`
    if (!presetServices.has(key)) {
      let on = false
      // As dsh-plan-mode PlanModeController: get answers { active }, set answers what happened.
      presetServices.set(key, {
        get: () => ({ active: on }),
        set: (_agent, value) => {
          if (on === (value === true)) return 'noop'
          on = value === true
          return 'committed'
        },
      })
    }
    return presetServices.get(key)
  }
  const agentPresets = {
    serviceFor(agent, name) {
      if (agents.get(agent?.id) !== agent) return undefined
      if (name === 'planMode') return planModeFor(agent)
      return undefined
    },
  }

  // ---- root context ----------------------------------------------------------------------------------------------
  const services = {
    agents,
    sessions: { get: id => (stored.has(id) ? sessionOf(id) : undefined), flush: async () => true },
    tools: rootTools,
    goals,
    sessionController,
    agentPresets,
    ...extra,
  }
  const root = {
    get(name) {
      if (PRESET_ONLY.has(name)) return undefined
      return held.has(name) ? undefined : services[name]
    },
    on,
    emit,
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => dispose?.()
    },
    inject(names, callback) {
      if (!names.every(name => services[name] !== undefined)) return
      const scope = Object.create(root)
      for (const name of names) scope[name] = services[name]
      callback(scope)
    },
    provide(name, service) { services[name] = service },
    logger: {
      warn: (...args) => warnings.push(args.join(' ')),
      info: () => {},
      debug: () => {},
      error: (...args) => warnings.push(args.join(' ')),
    },
    agents,
    sessions: services.sessions,
    tools: rootTools,
  }

  const host = {
    ctx: root,
    services,
    contained,
    warnings,
    requests,
    home,
    stored,
    /** Publish a root service held back at the start (`hold`). */
    publish(name) { held.delete(name) },
    /** Make a session and load it, as opening it in the app does. */
    open({ id = `session-${randomUUID()}`, cwd = process.cwd(), origin, parentSession, preset } = {}) {
      if (!stored.has(id)) stored.set(id, { header: { id, cwd, ...(origin === undefined ? {} : { origin }), ...(parentSession === undefined ? {} : { parentSession }), ...(preset === undefined ? {} : { preset }) }, events: [], roundsStarted: 0, activation: 'disarmed' })
      return load(id)
    },
    /** The test's handle on a loaded session; undefined when it is not loaded. */
    drive: id => loaded.get(id),
    /** The user types into a session. */
    say(id, text) {
      const drive = loaded.get(id) ?? load(id)
      drive.agent.followup({ id: `user-${randomUUID()}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
      return drive
    },
    /** Unload a session: it stays in the store, out of `agents`. */
    unload(id) {
      const drive = loaded.get(id)
      if (drive === undefined) return
      loaded.delete(id)
      emit('session/disposed', drive.agent.session)
    },
    /** One round of the goal round driver on an idle session. */
    goalRound(id) {
      const drive = loaded.get(id)
      const data = stored.get(id)
      if (drive === undefined || !data.goal || data.goal.phase !== 'active' || data.activation !== 'armed' || drive.agent.status !== 'idle') return false
      if (data.roundsStarted >= data.goal.maxGoalRounds) {
        goals.block(drive.agent, { id: data.goal.id, revision: data.goal.revision }, { code: 'round-limit', message: `used ${data.goal.maxGoalRounds} goal rounds` })
        return false
      }
      data.roundsStarted += 1
      drive.agent.followup({ id: `goal-${randomUUID()}`, role: 'user', content: [{ type: 'text', text: data.goal.objective }], source: { kind: 'goal' } })
      return true
    },
    /** The relay tool names an Agent's requests carry: registered ones plus what included registries show it. */
    toolsOf(id) {
      const agent = loaded.get(id).agent
      return [...registeredTools.keys(), ...includedRegistries.flatMap(registry => registry.getAll(agent).map(tool => tool.name))].filter(name => name.startsWith('relay_'))
    },
    /** Run a tool as a model call would, guards first; `signal` is the call's cancellation (DSH's exec.signal). */
    async callTool(id, name, input = {}, { signal = new AbortController().signal } = {}) {
      const drive = loaded.get(id)
      const execution = { agent: drive.agent, name, arguments: input, input, parent: null, signal }
      if (!drive.tools.admitted(name)) return { denied: `${name} is not offered to this session` }
      // An included tool this Agent does not see is unknown to it, as dsh-tools answers.
      const included = includedFor(name, drive.agent)
      if (included === undefined && registeredTools.get(name) === undefined && includedRegistries.some(registry => registry.get(name) !== undefined)) return { error: `unknown tool "${name}"` }
      const denied = drive.tools.checkGuards(execution)
      if (denied !== undefined) return { denied }
      const definition = registeredTools.get(name) ?? included
      if (definition === undefined) return { ok: true }
      return definition.execute(input, execution)
    },
    /** The host process ends and starts again over the same data: nothing is loaded and native subagents are gone. */
    restart(options = {}) {
      host.dispose()
      return createHost({ plugin, config, services: extra, home, store: stored, ...options })
    },
    /** The plugin reloads with `next` (saving the settings does this) while the Host and its loaded agents keep running. */
    reload(next) {
      for (const dispose of disposers.splice(0).reverse()) {
        try { dispose() } catch (error) { contained.push({ event: 'dispose', error }) }
      }
      config = next
      plugin.apply(root, config)
      host.remote = services.relay
      host.engine = services.relay?.engine
      return host
    },
    dispose() {
      for (const dispose of disposers.splice(0).reverse()) {
        try { dispose() } catch (error) { contained.push({ event: 'dispose', error }) }
      }
      loaded.clear()
    },
  }

  if (plugin !== undefined) {
    plugin.apply(root, config)
    host.remote = services.relay
    host.engine = services.relay?.engine
  }
  return host
}

export { AGENT_METHODS, GOAL_METHODS, SESSION_CONTROLLER_METHODS }
