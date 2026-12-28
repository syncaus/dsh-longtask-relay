// L24: with the plugin installed, the relay-chain skill the prompts point to is in the host's skill registry, shows in a
// session's skill catalog, and the model's `skill` tool reads its body (DSH tools and panel, not the Claude edition's).
export const sources = ['L24']
export const config = { requireCommandApproval: false, featureReview: false }
export const timeout = 60

export default async (kit) => {
  const { ctx, model, waitFor, check } = kit
  const registry = ctx.get('skills')
  const skill = await registry?.get('relay-chain')
  check(skill !== undefined, 'the host skill registry has relay-chain')
  check(typeof skill?.content === 'string' && skill.content.includes('relay_checkpoint') && skill.content.includes('relay_finish'), 'its body names the DSH relay tools', skill?.content?.slice(0, 120))
  check(!/relayd|ExitPlanMode|Shift\+Tab/.test(skill?.content ?? ''), 'its body has nothing of the Claude edition')

  const agent = await kit.open()
  const asked = model.play(body => JSON.stringify(body.messages.slice(0, 3)).includes('SKILL-ASK'), [{ tool: 'skill', input: { name: 'relay-chain' } }, { text: 'read it' }])
  await kit.say(agent.id, 'SKILL-ASK: read the relay-chain skill')
  await waitFor(() => asked.steps.length === 0 && agent.status === 'idle', 'the turn', 30000)
  const first = kit.model.requests.find(record => record.session === agent.id)
  check(JSON.stringify(first?.body?.messages ?? []).includes('relay-chain'), 'the first request lists relay-chain in the session catalog')
  const results = model.requests.filter(record => record.session === agent.id).flatMap(record => kit.toolResults(record.body))
  check(results.some(text => text.includes('relay_checkpoint') && text.includes('Which tool, when')), 'the skill tool returned the body', results.map(text => text.slice(0, 80)))
}
