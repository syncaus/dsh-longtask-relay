// E07a (H09): a tool result of a session on a chain reaches the model as the host gave it; the plugin no longer runs
// the host's tool-result pruner after each result (the host prunes old results itself once past its compaction line).
// E07a (M01): /relay compact calls the host's compaction.compactNow directly; the host opens the agent's maintenance
// transaction itself, so the plugin wrapping it in another runMaintenance made every call refuse as busy.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chainWorld, settle } from './relay-world.mjs'

const BIG = Array.from({ length: 600 }, (_, at) => `line ${String(at + 1).padStart(3, '0')} ${'x'.repeat(36)}`).join('\n')

/** Wait for the trial verify run the freeze started, then run s1 until idle. */
async function ready(world) {
  for (const at = Date.now(); Date.now() - at < 30000 && world.chain().greenBeforeWork == null;) await new Promise(resolve => setTimeout(resolve, 50))
  await settle(3)
  const drive = world.host.drive('s1')
  for (let at = 0; at < 10 && drive.agent.status !== 'idle'; at += 1) {
    drive.step({ text: 'done' })
    await drive.endTurn()
    await settle(3)
  }
  assert.equal(drive.agent.status, 'idle', 's1 is idle')
}

/** A preset-only host service, as DSH web mounts toolResultPruner and compaction: only agentPresets.serviceFor finds it. */
function presetService(world, name, service) {
  const presets = world.host.services.agentPresets
  const serviceFor = presets.serviceFor.bind(presets)
  presets.serviceFor = (agent, wanted) => (wanted === name ? service : serviceFor(agent, wanted))
}

/** The /relay command handler the plugin registers with the host's command registry. */
function commandRegistry() {
  const handlers = new Map()
  return { handlers, service: { register(definition) { handlers.set(definition.name, definition.handler); return () => handlers.delete(definition.name) } } }
}

test('H09: a 26 KB tool result of a chain session is not pruned by the plugin', async () => {
  const world = await chainWorld({ idle: false })
  const pruned = []
  presetService(world, 'toolResultPruner', {
    config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 },
    measureContent: blocks => blocks.reduce((total, block) => total + (block.text?.length ?? 0), 0),
    pruneSession(session) {
      pruned.push(session.id)
      // As DSH's pruner does: keep the head and the tail of an oversized result.
      for (const event of session.events.filter(item => item.type === 'tool/result')) {
        const block = event.data.message.content[0]
        if (block.text.length > 8192) block.text = `${block.text.slice(0, 4096)}\n[pruned]\n${block.text.slice(-1024)}`
      }
      return { charsRemoved: 20000 }
    },
  })
  assert.ok(BIG.length > 26000)
  assert.equal(world.drive.agent.status, 'running')
  world.drive.step({ text: 'reading the file', toolResult: BIG })
  await settle(5)
  assert.deepEqual(pruned, [], 'the plugin does not run the pruner on a chain session')
  const results = world.drive.agent.session.events.filter(event => event.type === 'tool/result')
  assert.equal(results.at(-1)?.data.message.content[0].text, BIG, 'the result stays whole')
})

test('M01: /relay compact runs the host compaction once, without an outer maintenance transaction', async () => {
  const registry = commandRegistry()
  const world = await chainWorld({ services: { commands: registry.service } })
  const agent = world.drive.agent
  await ready(world)
  // The host's runMaintenance refuses a second transaction while one is open, as DSH's agent does.
  let open = false
  let opened = 0
  agent.runMaintenance = async (fn) => {
    if (open || agent.status !== 'idle') throw new Error(`agent "${agent.id}" already has active work`)
    open = true
    opened += 1
    try { return await fn(new AbortController().signal) } finally { open = false }
  }
  const calls = []
  presetService(world, 'compaction', {
    compactNow(target, signal, commandId) {
      calls.push({ target: target.id, signal: signal instanceof AbortSignal, commandId })
      try {
        return target.runMaintenance(async () => ({ shadowedSeqs: [1, 2, 3], shadowedTokenCount: 900, summarySeq: 4 }))
      } catch (error) {
        throw Object.assign(new Error('manual compaction requires an idle agent with no waking queued work', { cause: error }), { code: 'busy' })
      }
    },
  })
  const handler = registry.handlers.get('relay')
  assert.equal(typeof handler, 'function', 'the plugin registered /relay')
  const result = await handler({ commandId: 'cmd-1', agent, rawInput: 'compact', attachments: [], signal: new AbortController().signal })
  assert.equal(result.kind, 'success', result.text)
  assert.match(result.text, /^Compacted s1 on /)
  assert.equal(opened, 1, 'one maintenance transaction, the host\'s own')
  assert.deepEqual(calls, [{ target: 's1', signal: true, commandId: 'cmd-1' }])
})
