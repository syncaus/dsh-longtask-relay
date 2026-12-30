/**
 * Long-task relay: keep one task moving across fresh sessions.
 *
 * The Host half owns the chain store, the supervisor, the handoff, the
 * model-facing tools, and the `relay` Remote namespace. The browser half
 * (client.js) adds the monitoring panel.
 */
import { Config, plainConfig, resolveConfig } from './lib/config.js'
import { handleRelayCommand } from './lib/command.js'
import { RelayEngine } from './lib/engine.js'
import { relayHome } from './lib/home.js'
import { relayUsageProjection } from './lib/projection.js'
import { unpricedCapIssue } from './lib/pricing.js'
import { RelayRemote, provideRelay } from './lib/remote.js'
import { registerTools } from './lib/tools.js'
import { applyNativeToolPolicy, installTruthGuard } from './lib/dsh-tool-policy.js'
import { handleApprovalRequest } from './lib/head-approval.js'
import { handleQuestionRequest } from './lib/head-questions.js'
import { startNotificationWatch } from './lib/notify-watch.js'
import { loadCredentials, watchCredentials } from './lib/secrets.js'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'

/** Plugin name registered with the Loader. */
export const name = 'longtask-relay'

/** Services this plugin requires; it stays pending while any is missing. */
export const inject = ['agents', 'sessions', 'tools']

export { Config }

/**
 * Register the relay engine, its tools, its Remote namespace, and its listeners.
 * @param {object} ctx - plugin context.
 * @param {object|undefined} config - row config, validated by {@link Config}.
 */
export function apply(ctx, config) {
  // M26: the numeric settings arrive as volatile references (lib/config.js VOLATILE_KEYS); the engine reads plain values.
  const resolved = resolveConfig(plainConfig(config))
  // #121 M1: the plugin version goes into each chain's audit (chain.context); read the package's own version, never change it here.
  let pluginVersion
  try {
    const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version
    if (typeof version === 'string' && version.length > 0) pluginVersion = version
  } catch { /* an installation without a readable manifest notes no version */ }
  const engine = new RelayEngine(ctx, resolved, { locksPath: join(relayHome(), 'locks.json'), alonePath: join(relayHome(), 'alone-commands.json'), copiesPath: join(relayHome(), 'check-copies.json'), ...(pluginVersion === undefined ? {} : { runsAs: { plugin: pluginVersion } }) })
  engine.applyToolPolicy = agent => applyNativeToolPolicy(ctx, engine, agent)
  ctx.effect(() => installTruthGuard(ctx, engine), 'longtask-relay truth guard')
  // M09: a profile edited by hand can still carry an unpriced CNY cap; say so in the log the host keeps.
  const unpriced = unpricedCapIssue(resolved)
  if (unpriced !== undefined) engine.warn(unpriced)
  // M26: a numeric setting saved from the panel is committed into the running plugin instead of restarting it (a verify
  // command that runs goes on); the engine reads its settings where it uses them, so the new value applies from here on.
  ctx.on('loader/volatile-update', (paths) => {
    const names = paths.map(path => path[0]).filter(key => typeof key === 'string' && key in resolved)
    let next
    try {
      next = resolveConfig(plainConfig(config))
    } catch (error) {
      engine.warn(`settings not applied, the running values stay: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    for (const key of names) engine.config[key] = next[key]
    engine.statusCache = null
    engine.info?.(`settings applied without a restart: ${names.join(', ')}`)
  })
  // L16: the Feishu secret and the webhook address are kept in the Host's credential service (lib/secrets.js).
  ctx.effect(() => {
    const off = watchCredentials(ctx, engine)
    void loadCredentials(ctx, engine).catch(error => engine.warn(`could not read the stored credentials: ${error instanceof Error ? error.message : String(error)}`))
    return off
  }, 'longtask-relay credentials')
  ctx.effect(() => startNotificationWatch(ctx, engine, relayHome()), 'longtask-relay notifications')

  /** Read DSH's replay-aware cumulative token usage for one session, if available. */
  const readUsage = (session) => {
    const projections = ctx.get('sessionProjections')
    if (typeof projections?.getProjections !== 'function') return null
    try {
      const snapshot = projections.getProjections(session, ['tokenUsage', 'relayUsage'])
      const usage = snapshot?.values?.tokenUsage
      const billing = snapshot?.values?.relayUsage
      if (usage !== undefined && usage !== null) {
        return { breakdown: usage, ...(billing === undefined || billing === null ? {} : { billing }) }
      }
    } catch (error) {
      engine.warn(`could not read token usage for ${session.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
    return null
  }
  /** Hot-path samples are buffered and written at most once per throttle window; durable boundaries flush at once. */
  // H01: called from listeners and microtasks nobody waits for; DSH exits on an uncaught error, so a failed write
  // (a tampered chain, a busy relay.json, a full disk) only warns here.
  const noteUsage = (session, { immediate = false } = {}) => {
    try {
      const report = readUsage(session)
      if (report === null) return
      if (immediate) engine.noteUsage(session.id, { ...report, session })
      else engine.queueUsage(session.id, { ...report, session })
    } catch (error) {
      engine.warn(`could not record token usage for ${session?.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** H06: run `work` once the session event being published is out, where DSH takes deliveries and goal changes again. */
  const afterEvent = (session, work) => {
    queueMicrotask(() => {
      try {
        work()
      } catch (error) {
        engine.warn(`could not supervise ${session.id} after its event: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
  }

  const remote = new RelayRemote(engine)
  provideRelay(ctx, remote)

  ctx.effect(() => {
    registerTools(ctx, engine)
    const offJobs = engine.observeJobs?.(ctx.get('jobs'))
    const offApproval = ctx.on('approval/request', (request, next) => handleApprovalRequest(ctx, engine, request, () => next()), { prepend: true })
    // H14: a head's ask_user_question also waits in the relay to-dos; the first answer counts.
    const offQuestion = ctx.on('user-questions/request', (request, next) => handleQuestionRequest(engine, request, next), { prepend: true })
    const lookAfterFinished = () => {
      void engine.lookAfterFinishedChains().catch(error => engine.warn(`could not look after finished chains: ${error instanceof Error ? error.message : String(error)}`))
    }
    lookAfterFinished()
    try {
      engine.aftercare?.resume()
    } catch (error) {
      engine.warn(`could not resume aftercare triggers: ${error instanceof Error ? error.message : String(error)}`)
    }
    const cleanupTimer = setInterval(lookAfterFinished, 60 * 60 * 1000)
    cleanupTimer.unref?.()

    // Re-discovery: a restarted Host has no in-memory membership, so opening a
    // session re-reads the workspace truth index and makes its chain visible.
    const offCreated = ctx.on('agent/created', ({ agent }) => {
      try {
        engine.sessionLoaded(agent.id, agent)
        engine.pauseGoalForDeletedSession(agent)
        const located = engine.locate(agent.session)
        // #121 M1: which model the session runs on, in its chain's audit (what the agent's model choice says).
        if (located !== undefined) {
          try {
            const current = agent.model?.current?.()
            if (typeof current?.model === 'string') engine.noteModel(agent.id, current.model, { ...(typeof current.provider === 'string' ? { provider: current.provider } : {}), ...(typeof current.reasoningEffort === 'string' ? { effort: current.reasoningEffort } : {}) })
          } catch (error) {
            engine.warn(`could not note the model of ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        // A session that is already idle emits no further idle event, so a goal
        // left disarmed by a restart would never be looked at without this. A loaded
        // worker is idle too and would otherwise never be looked at.
        if (located !== undefined) engine.scheduleEvaluate(agent.id, 2000)
        // A reload in the middle of a wrap-up re-attaches its deadline here.
        engine.scheduleWrapupDeadline(agent)
        if (located !== undefined) {
          engine.applyToolPolicy?.(agent)
          noteUsage(agent.session, { immediate: true })
        }
      } catch (error) {
        engine.warn(`could not locate ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    })

    // H13 / M13: a reviewer about to close its turn without a verdict is asked here; steering at this boundary makes the
    // host run another step of the same turn (a follow-up from turn/end would throw: that event is still publishing).
    const offStopping = ctx.on('agent/turn-stopping', ({ agent }) => {
      try {
        // M04: the step's usage counts first, so a reviewer of a chain at its cap is stopped for the budget, not asked
        // for another round.
        if (engine.openReviewerEntry(agent.id) !== undefined) noteUsage(agent.session, { immediate: true })
        engine.reviewerTurnStopping(agent)
      } catch (error) {
        engine.warn(`could not ask reviewer ${agent?.id} for its verdict: ${error instanceof Error ? error.message : String(error)}`)
      }
    })

    const offStatus = ctx.on('agent/status', ({ agent, status }) => {
      try {
        engine.aftercare?.noteStatus(agent, status)
      } catch (error) {
        engine.warn(`could not note aftercare status for ${agent?.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (status !== 'idle') return
      noteUsage(agent.session, { immediate: true })
      // Notices that arrived while the session was working are delivered together as one turn.
      // P43: after the status change is published, not from inside it, so DSH does not refuse the delivery.
      afterEvent(agent, () => {
        engine.flushNotices(agent.id)
        void engine.evaluate(agent).catch((error) => {
          engine.warn(`supervisor failed for ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
        })
      })
    })

    // H14 native-11: tool calls the host refused in a session's turn (dsh-user-approval's approval/asked + approval/decided
    // pair, outcome rejected or unavailable), noted on the chain when the turn ends. Kept only for the turn under way.
    const turnApprovals = new Map()
    const noteApprovalEvent = (session, event) => {
      if (event.type === 'turn/start') turnApprovals.set(session.id, { startedAt: new Date().toISOString(), calls: new Map(), asked: new Map(), denied: [] })
      const turn = turnApprovals.get(session.id)
      if (turn === undefined) return
      const data = event.data ?? {}
      if (event.type === 'tool/call' && typeof data.callId === 'string') turn.calls.set(data.callId, typeof data.arguments === 'string' ? data.arguments : '')
      if (event.type === 'approval/asked' && typeof data.id === 'string') turn.asked.set(data.id, data)
      if (event.type === 'approval/decided' && (data.outcome === 'rejected' || data.outcome === 'unavailable')) {
        const asked = turn.asked.get(data.id)
        if (asked !== undefined) turn.denied.push({ tool: asked.toolName, input: (turn.calls.get(asked.callId) ?? asked.reason ?? '').slice(0, 300) })
      }
      if (event.type !== 'turn/end') return
      turnApprovals.delete(session.id)
      if (turn.denied.length > 0) engine.noteDenied(session.id, turn.denied, turn.startedAt)
    }

    const offEvent = ctx.on('session/event', (session, event) => {
      try {
        noteApprovalEvent(session, event)
      } catch (error) {
        engine.warn(`could not note the refused tool calls of ${session?.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
      try {
        engine.aftercare?.noteEvent(session, event)
      } catch (error) {
        engine.warn(`could not note aftercare event for ${session?.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
      // #121 M1: a model choice can change only its reasoning effort between steps (no new request/context then);
      // note what the live agent's native model choice says on every event, cheap because noteModel de-duplicates.
      try {
        const live = ctx.get('agents')?.get?.(session.id)
        const current = live?.model?.current?.()
        if (typeof current?.model === 'string') {
          engine.noteModel(session.id, current.model, {
            ...(typeof current.provider === 'string' ? { provider: current.provider } : {}),
            ...(typeof current.reasoningEffort === 'string' ? { effort: current.reasoningEffort } : {}),
          })
        }
      } catch (error) {
        engine.warn(`could not note the model of ${session.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
      // #121 M1: DSH writes the route a request really used into `request/context`; keep the model noted with the provider.
      if (event.type === 'request/context' && typeof event.data?.model === 'string') {
        try {
          const live = ctx.get('agents')?.get?.(session.id)
          const current = live?.model?.current?.()
          engine.noteModel(session.id, event.data.model, {
            ...(typeof event.data.provider === 'string' && event.data.provider.length > 0 ? { provider: event.data.provider } : {}),
            ...(typeof current?.reasoningEffort === 'string' ? { effort: current.reasoningEffort } : {}),
          })
        } catch (error) {
          engine.warn(`could not note the model of ${session.id}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      // A chain head at work is doing this: every message, tool call, and job
      // event counts as progress even when no checkpoint has landed yet.
      engine.noteActivity(session.id, event.type)
      if (event.type === 'tool/call' && typeof event.data?.name === 'string') {
        try { engine.noteToolUses(session.id, [event.data.name]) } catch (error) {
          engine.warn(`could not note the tool call of ${session.id}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      // A head can stay in one turn for hundreds of tool steps; judge the context at step
      // boundaries too, so the wrap-up line is reached mid-turn instead of after the turn ends.
      // H06: DSH refuses a delivery (steer, followup, inject) or a goal change made while one of the session's events is
      // being published; the step's work runs right after the publication, before the next step claims its inbox.
      if ((event.type === 'assistant/message' || event.type === 'tool/result') && engine.members.has(session.id)) {
        afterEvent(session, () => {
          const live = ctx.get('agents')?.get?.(session.id)
          if (live === undefined || live.status === 'idle') return
          // Deliver held notices at the next step boundary: actionable ones by steer, informational
          // ones by inject, instead of each waiting for (and waking) a separate follow-up turn.
          engine.flushNotices(session.id)
          void engine.evaluate(live, { step: true }).catch((error) => {
            engine.warn(`step supervision failed for ${session.id}: ${error instanceof Error ? error.message : String(error)}`)
          })
        })
      }
      if (event.type === 'user/message' && event.data?.source?.kind === 'user') engine.clearUserInterrupt(session.id)
      if (event.type === 'turn/start' || (event.type === 'user/message' && ['user', 'relay'].includes(event.data?.source?.kind))) engine.noteTurnWords(session.id, event)
      if (event.type === 'turn/end') {
        const reason = event.data?.reason
        if (reason?.kind === 'aborted' && reason.reason?.kind === 'user') engine.noteUserInterrupt(session.id, session)
        else engine.turnEndedNormally(session.id)
        // H07: the look at the idle that follows decides whether the goal the driver stopped goes on.
        engine.noteTurnEnd(session.id, reason)
        // M04: the turn's usage is written first, so a review the budget stopped is not judged as one left unanswered.
        queueMicrotask(() => {
          noteUsage(session, { immediate: true })
          try {
            engine.reviewerTurnEnded(session.id, reason)
          } catch (error) {
            engine.warn(`could not record the ended turn of reviewer ${session.id}: ${error instanceof Error ? error.message : String(error)}`)
          }
        })
      }
      if (event.type === 'assistant/message' || event.type === 'assistant/attempt' || event.type === 'llm/retry-started') {
        queueMicrotask(() => noteUsage(session))
      }
      if (event.type === 'goal/change') {
        // Resuming or clearing a blocked goal must clear the chain's mirrored
        // blocker at once; no idle event follows a goal change. Pausing the chain may pause the goal: after the event.
        afterEvent(session, () => engine.reconcileGoalBlockerForSession(session.id))
        return
      }
      if (event.type !== 'compaction/end') return
      if (event.data?.error !== undefined) return
      engine.noteCompaction(session.id)
    })

    // A disposed session leaves no chain behind: drop its per-session caches
    // so a long-lived Host does not keep state for every session ever opened.
    const offDisposed = ctx.on('session/disposed', (session) => {
      turnApprovals.delete(session.id)
      try {
        engine.reviewerStopped(session.id, 'its session was disposed')
      } catch (error) {
        engine.warn(`could not record the disposed reviewer ${session.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
      try {
        engine.forgetSession(session.id)
      } catch (error) {
        engine.warn(`could not forget disposed session ${session.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
      try {
        engine.aftercare?.sessionDisposed(session.id)
      } catch (error) {
        engine.warn(`could not release aftercare session ${session.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    })

    // DSH keeps agents alive across a plugin reload; re-install the native tool
    // policy on live relay sessions instead of waiting for a new agent/created.
    for (const agent of ctx.agents?.list?.() ?? []) {
      try {
        if (engine.locate(agent.session) !== undefined) engine.applyToolPolicy?.(agent)
      } catch (error) {
        engine.warn(`could not re-apply the tool policy for ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
      // M14/X01: a settings change reloads the plugin; a running session it opened takes the new approval policy.
      try {
        engine.reapplyApprovalPolicy(agent)
      } catch (error) {
        engine.warn(`could not re-apply the approval policy for ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    return () => {
      offJobs?.()
      offApproval?.()
      offQuestion?.()
      clearInterval(cleanupTimer)
      offCreated()
      offStopping()
      offStatus()
      offEvent()
      offDisposed()
      engine.dispose()
    }
  }, 'longtask-relay lifecycle')

  // `/relay` is the human entry point from the composer; the command itself
  // never reaches the model, and stays optional so a composition without the
  // command registry still runs.
  // Adopt the temporary top-level workspaces earlier versions opened for worktree groups: their sessions join the
  // project of the chain, and the temporary registrations leave the sidebar. Runs when the optional service is there.
  ctx.inject(['workspaceRegistry'], () => {
    void engine.adoptRelayWorktreeWorkspaces().catch(error => engine.warn(`could not adopt relay worktree workspaces: ${error instanceof Error ? error.message : String(error)}`))
  })
  ctx.inject(['commands'], (scope) => {
    scope.effect(() => {
      const dispose = scope.commands.register({
        name: 'relay',
        description: 'Start or inspect a long-task relay chain',
        input: { hint: '[start <objective> | cluster <objective> | launch | status | pause | resume | handoff | compact]' },
        handler: invocation => handleRelayCommand(engine, invocation),
      })
      return () => dispose()
    }, 'longtask-relay command')
  })

  // The prompts send sessions to the `relay-chain` skill; it ships in the package (skills/relay-chain/SKILL.md) and is
  // registered as a runtime skill, so every session sees it in its skill list. Optional like the command above.
  ctx.inject(['skills'], (scope) => {
    scope.effect(() => {
      try {
        const raw = readFileSync(new URL('./skills/relay-chain/SKILL.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
        const parts = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(raw)
        const description = /^description: (.+)$/m.exec(parts?.[1] ?? '')?.[1]
        if (parts === null || description === undefined) throw new Error('SKILL.md has no front matter with a description')
        return scope.skills.register({ name: 'relay-chain', description, source: 'runtime', provider: 'longtask-relay', content: parts[2].trimEnd() })
      } catch (error) {
        engine.warn(`could not register the relay-chain skill: ${error instanceof Error ? error.message : String(error)}`)
        return undefined
      }
    }, 'longtask-relay skill')
  })

  // An idle chain head emits no idle event after a reload, so a chain that was
  // already ready (or wrapped up) would sit still until someone typed again.
  engine.resumeEvaluations()

  // The cost estimate folds each attempt's usage; the projection is optional so a composition without projections
  // still runs.
  ctx.inject(['sessionProjections'], (scope) => {
    let usageHandle
    scope.effect(() => {
      void Promise.resolve(scope.sessionProjections.register(relayUsageProjection()))
        .then((registered) => { usageHandle = registered })
        .catch((error) => {
          engine.warn(`usage projection registration failed: ${error instanceof Error ? error.message : String(error)}`)
        })
      return () => {
        usageHandle?.dispose?.()
      }
    }, 'longtask-relay projection')
  })
}
