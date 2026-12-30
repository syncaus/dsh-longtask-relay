// U08: the panel follows the host theme (M46), keeps no code no entry reaches while what that code alone showed moves
// into the panel in use (L23), and six small interface faults are gone (X11). Each test is named after its source id.
// The page is rendered whole (RelayPage) on a React stand-in that keeps hook state, and driven through its buttons.
// The real-browser half of M46 (contrast, both themes) and X11's 420 px width are in test/live/scenarios/panel-theme.mjs.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { DEFAULT_CONFIG } from '../../lib/config.js'
import { waitingItems } from '../../lib/inbox.js'
import { analyse } from '../../scripts/dead-components.mjs'
import { loadClient } from './client-kit.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const clientSource = () => readFileSync(join(here, '..', '..', 'client.js'), 'utf8')

/** A React stand-in: hook state per component, effects after a render, a render again while state keeps changing. */
function fakeReact() {
  const stores = new Map()
  let store
  let cursor = 0
  let effects = []
  const storeFor = (component) => {
    if (!stores.has(component)) stores.set(component, { cells: [], dirty: false })
    return stores.get(component)
  }
  const same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, at) => Object.is(value, b[at]))
  const react = {
    Fragment: 'Fragment',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(initial) {
      const own = store
      const at = cursor++
      if (own.cells[at] === undefined) own.cells[at] = { value: typeof initial === 'function' ? initial() : initial }
      return [own.cells[at].value, (next) => { own.cells[at].value = typeof next === 'function' ? next(own.cells[at].value) : next; own.dirty = true }]
    },
    useRef(initial) {
      const at = cursor++
      if (store.cells[at] === undefined) store.cells[at] = { value: { current: initial } }
      return store.cells[at].value
    },
    useMemo(make, deps) {
      const at = cursor++
      if (store.cells[at] === undefined || !same(store.cells[at].deps, deps)) store.cells[at] = { value: make(), deps }
      return store.cells[at].value
    },
    useCallback(fn, deps) { return react.useMemo(() => fn, deps) },
    useEffect(fn, deps) {
      const at = cursor++
      const cell = store.cells[at]
      if (cell !== undefined && Array.isArray(deps) && same(cell.deps, deps)) return
      store.cells[at] = { deps }
      effects.push(fn)
    },
  }
  const render = (component, props) => {
    store = storeFor(component)
    cursor = 0
    effects = []
    store.dirty = false
    const tree = component(props)
    for (const effect of effects) effect()
    return tree
  }
  /** Render, then keep rendering while state changes (the page's reads resolve on later ticks). */
  react.settle = async (component, props = {}) => {
    let tree = render(component, props)
    for (let idle = 0, round = 0; idle < 3 && round < 40; round += 1) {
      await new Promise(resolve => setImmediate(resolve))
      if (storeFor(component).dirty) { tree = render(component, props); idle = 0 } else idle += 1
    }
    return tree
  }
  return react
}

/** Every node of a rendered tree; function components are not expanded (they own their hooks). */
function nodesOf(node, out = []) {
  if (node === null || node === undefined || node === false) return out
  if (Array.isArray(node)) { for (const child of node) nodesOf(child, out); return out }
  if (typeof node === 'object') {
    out.push(node)
    nodesOf(node.props?.children, out)
    nodesOf(node.children, out)
  }
  return out
}
function textOf(node) {
  return nodesOf(node).flatMap(item => [...(item.children ?? []), item.props?.children].flat()).filter(part => typeof part === 'string' || typeof part === 'number').join(' ')
}
const buttons = (tree, label) => nodesOf(tree).filter(node => node.type === 'button' && textOf(node).includes(label))
const byClass = (tree, cls) => nodesOf(tree).filter(node => typeof node.props?.className === 'string' && node.props.className.split(/\s+/).includes(cls))

const chain = (id, extra = {}) => ({
  chainId: id, title: `chain ${id}`, objective: 'ship it', cwd: `D:/${id}`, status: 'active', mode: 'cluster',
  featuresTotal: 2, featuresDone: 1, handoffCount: 0, maxHandoffs: 32, coveragePartial: 0, blocker: null,
  currentSessionId: `head-${id}`, sessions: 3, updatedAt: '2026-12-24T00:00:00.000Z', ...extra,
})
const detailOf = (record, extra = {}) => ({
  chain: record,
  head: { goal: null, planMode: false, goalHeld: false, goalPausedByRelay: false },
  features: [
    { id: 'F1', title: 'one', passes: true, coverage: 'full', verify: 'npm test', acceptance: ['works'] },
    { id: 'F2', title: 'two', passes: false, coverage: 'full', verify: 'npm test', acceptance: ['works'], assignedSessionId: `worker-${record.chainId}` },
  ],
  commands: [],
  sessions: [
    { sessionId: `head-${record.chainId}`, role: 'initializer', loaded: true, running: false, pressureRatio: 0.1, peakRatio: 0.1 },
    // Idle, no blocker, holds F2: the one the panel can wake.
    { sessionId: `worker-${record.chainId}`, role: 'worker', parentSessionId: `head-${record.chainId}`, loaded: true, running: false, blocker: null, pressureRatio: 0.1, peakRatio: 0.1 },
    // A worker with a blocker: its card in the to-dos has buttons that grey while its chain is busy.
    { sessionId: `asker-${record.chainId}`, role: 'worker', parentSessionId: `head-${record.chainId}`, loaded: true, running: false, blocker: { kind: 'decision', who: 'human', action: `pick for ${record.chainId}` }, pressureRatio: 0.1, peakRatio: 0.1 },
  ],
  handoff: null,
  ...extra,
})

/**
 * Boot the panel page on two chains. `hold` names endpoints whose answer waits until released.
 * @returns {Promise<{ react: object, page: Function, requests: Array<{ endpoint: string, args: object }>, release: () => void, tree: () => Promise<object> }>}
 */
async function bootPage({ chains, details, hold = [], globals = {}, hostInbox = [] }) {
  const react = fakeReact()
  // listChains carries each chain's sessions and baseline view, as lib/engine-views.js listChains does.
  chains = chains.map(record => ({ sessionsDetail: details[record.chainId]?.sessions ?? [], sourcesView: details[record.chainId]?.sourcesView ?? null, ...record }))
  const requests = []
  const held = []
  const rpc = (endpoint, args) => {
    requests.push({ endpoint, args })
    if (hold.includes(endpoint)) return new Promise(resolve => held.push(() => resolve({ ok: true, value: { ok: true } })))
    if (endpoint === 'relay/listChains') return Promise.resolve({ ok: true, value: { chains, inbox: [...waitingItems(chains, { detail: chainId => details[chainId] }).map(item => ({ ...item, buttons: [] })), ...hostInbox] } })
    if (endpoint === 'relay/listDeleted') return Promise.resolve({ ok: true, value: { chains: [] } })
    if (endpoint === 'relay/chainDetail') return Promise.resolve({ ok: true, value: details[args.chainId] })
    if (endpoint === 'relay/checkUpdate') return Promise.resolve({ ok: true, value: { available: false } })
    return Promise.resolve({ ok: true, value: { ok: true } })
  }
  const { RelayPage } = loadClient(['RelayPage'], { rpc, react, lookup: () => undefined, globals: { setInterval: () => 1, clearInterval: () => undefined, ...globals } })
  const tree = () => react.settle(RelayPage, {})
  return { react, page: RelayPage, requests, release: () => { for (const go of held.splice(0)) go() }, tree }
}

/** The panel opens on its overview; the to-dos are one press away in the rail. */
const openInbox = async (app) => {
  const [nav] = byClass(await app.tree(), 'rp-nav-item').filter(node => textOf(node).includes('待办'))
  assert.ok(nav, 'the rail has the to-dos')
  nav.props.onClick()
  return app.tree()
}
const openChainPage = async (app, chainId) => {
  const row = byClass(await app.tree(), 'rp-chain-item').find(node => textOf(node).includes(`chain ${chainId}`))
  assert.ok(row, `the rail lists chain ${chainId}`)
  row.props.onClick()
  return app.tree()
}
/** The session cards of the records page; RpRecordsView is a component, so it is rendered here with the page's ctx. */
async function sessionCards(app) {
  const tree = await app.tree()
  const view = nodesOf(tree).find(node => typeof node.type === 'function' && node.type.name === 'RpRecordsView')
  assert.ok(view, 'the records tab is open')
  const records = view.type(view.props)
  const pageNode = nodesOf(records).find(node => typeof node.type === 'function' && node.type.name === 'RpRecordSessionsPage')
  assert.ok(pageNode, 'the records view shows the sessions page')
  return byClass(pageNode.type(pageNode.props), 'rp-session-card')
}
const openTab = async (app, label) => {
  const tab = byClass(await app.tree(), 'rp-tab').find(node => textOf(node).includes(label))
  assert.ok(tab, `the chain page has the ${label} tab`)
  tab.props.onClick()
  return app.tree()
}

test('M46 面板调色板取宿主 --dsw-* 变量，不写死 color-scheme: dark', () => {
  const { RP_CSS } = loadClient(['RP_CSS'])
  assert.doesNotMatch(RP_CSS, /color-scheme:\s*dark/, '1.15.0 wrote color-scheme: dark on .rp-app')
  const palette = [...RP_CSS.matchAll(/\.rp-app \{\r?\n([\s\S]*?)\r?\n\}/g)].find(block => block[1].includes('--bg:'))
  assert.ok(palette, 'the .rp-app palette block is there')
  for (const name of ['--bg', '--surface', '--text', '--text-2', '--border', '--accent']) {
    const value = palette[1].match(new RegExp(`${name}:\\s*([^;]+);`))
    assert.ok(value, `${name} is set on .rp-app`)
    assert.match(value[1], /var\(--dsw-/, `${name} comes from the host's --dsw-* tokens, not a fixed color: ${value[1]}`)
  }
})

test('L23 从已注册的 slot 出发，client.js 没有走不到的声明', () => {
  const result = analyse(clientSource())
  assert.ok(result.declarations > 100, `the script saw the panel's declarations (${result.declarations})`)
  assert.ok(result.reached > 100, `and reached them from the slots (${result.reached})`)
  assert.deepEqual(result.dead.map(entry => `${entry.name} ${entry.from}-${entry.to}`), [], 'no declaration is unreachable')
})

test('L23 可达性脚本认得出走不到的组件（自检）', () => {
  const planted = clientSource().replace('        function RelayNavCount(', '        function PlantedDeadCard() { return null }\r\n        function RelayNavCount(')
  assert.deepEqual(analyse(planted).dead.map(entry => entry.name), ['PlantedDeadCard'])
})

test('L23 来源文档改过的提醒在概览与基线确认卡上都显示', async () => {
  const a = chain('a', { mode: 'single' })
  const confirm = { set: 'demo', file: '.relay/sets/demo.md', total: 3, items: [], originChanged: 'docs/prd.md', needsConfirm: 'changed', seen: 's1' }
  const app = await bootPage({ chains: [a], details: { a: detailOf(a, { sourcesView: confirm }) } })
  const overview = await openChainPage(app, 'a')
  const notices = byClass(overview, 'rp-notice').map(textOf).filter(text => text.includes('docs/prd.md'))
  assert.ok(notices.some(text => text.includes('来源文档改过')), `the overview says the source document changed: ${JSON.stringify(notices)}`)
  const card = byClass(overview, 'rp-card').find(node => textOf(node).includes('.relay/sets/demo.md'))
  assert.ok(card, 'the baseline confirmation card is on the page')
  assert.ok(textOf(card).includes('docs/prd.md'), 'and it names the changed source document')
})

test('链头有目标时任务链页照常打开，写出目标的状态和轮数（1.16.2 少了一个组件，整个面板崩掉）', async () => {
  const a = chain('a')
  const goal = { phase: 'active', activation: 'armed', roundsStarted: 3, maxGoalRounds: 16 }
  const app = await bootPage({ chains: [a], details: { a: detailOf(a, { head: { goal, planMode: false, goalHeld: false, goalPausedByRelay: false } }) } })
  const overview = await openChainPage(app, 'a')
  const pills = nodesOf(overview).find(node => typeof node.type === 'function' && node.type.name === 'GoalPills')
  assert.ok(pills, 'the chain page shows the goal of its head')
  assert.match(textOf(pills.type(pills.props)), /3\/16/)
})

test('L23 空闲且没有阻塞的工作会话，面板能让它继续', async () => {
  const a = chain('a')
  const app = await bootPage({ chains: [a], details: { a: detailOf(a) } })
  const overview = await openChainPage(app, 'a')
  const wake = buttons(overview, '继续这个工作会话')
  assert.equal(wake.length, 1, 'the overview offers to continue exactly the idle worker without a blocker')
  wake[0].props.onClick()
  await app.tree()
  assert.deepEqual(app.requests.filter(entry => entry.endpoint === 'relay/continueWorker').map(entry => JSON.parse(JSON.stringify(entry.args))), [{ chainId: 'a', sessionId: 'worker-a' }])
  // The sessions record page (the overview's 「查看轨迹」) carries the same button on that worker's card only.
  const track = buttons(await app.tree(), '查看轨迹')
  assert.equal(track.length, 1, 'the overview links to the session track')
  track[0].props.onClick()
  const cards = await sessionCards(app)
  assert.equal(cards.length, 3, 'the sessions page lists the head and both workers')
  assert.deepEqual(cards.map(card => buttons(card, '继续这个工作会话').length), [0, 1, 0], 'only the idle worker without a blocker can be continued')
})

test('X11 合并或结束链进行中，只置灰这条链的按钮', async () => {
  const a = chain('a')
  const b = chain('b')
  const app = await bootPage({ chains: [a, b], details: { a: detailOf(a), b: detailOf(b) }, hold: ['relay/continueWorker'] })
  let inbox = await openInbox(app)
  const cardOf = (tree, id) => byClass(tree, 'rp-card').find(node => textOf(node).includes(`pick for ${id}`))
  assert.ok(cardOf(inbox, 'a') && cardOf(inbox, 'b'), 'both chains have a worker card in the inbox')
  const wakeA = buttons(cardOf(inbox, 'a'), '继续')
  assert.ok(wakeA.length > 0, 'chain a\'s card has a button that runs an action')
  wakeA[0].props.onClick()
  inbox = await app.tree()
  const enabled = card => nodesOf(card).filter(node => node.type === 'button' && node.props.disabled !== true).length
  const disabled = card => nodesOf(card).filter(node => node.type === 'button' && node.props.disabled === true).length
  assert.ok(disabled(cardOf(inbox, 'a')) > 0, 'chain a\'s buttons are greyed while its action runs')
  assert.equal(disabled(cardOf(inbox, 'b')), 0, 'chain b\'s buttons stay usable')
  assert.ok(enabled(cardOf(inbox, 'b')) > 0)
  app.release()
  inbox = await app.tree()
  assert.equal(disabled(cardOf(inbox, 'a')), 0, 'chain a\'s buttons come back once it is done')
})

test('X11 P39 收件箱通用卡片的按钮只置灰所属的链', async () => {
  const a = chain('a')
  const b = chain('b')
  // A kind no rich card claims, so each chain gets the generic RpInboxCard with the host's buttons.
  const budget = id => ({ key: `budget:${id}`, kind: 'budget', chainId: id, text: `budget reached on ${id}`, buttons: [{ act: 'raise', label: '调高预算', style: 'primary' }] })
  const app = await bootPage({ chains: [a, b], details: { a: detailOf(a), b: detailOf(b) }, hold: ['relay/inboxAct'], hostInbox: [budget('a'), budget('b')] })
  // RpInboxCard is a component (it owns a hook): render each one with the page's ctx of that moment.
  const cards = async (tree) => Promise.all(nodesOf(tree).filter(node => typeof node.type === 'function' && node.type.name === 'RpInboxCard').map(node => app.react.settle(node.type, node.props)))
  const cardOf = (list, id) => list.find(node => textOf(node).includes(`budget reached on ${id}`))
  let inbox = await cards(await openInbox(app))
  assert.ok(cardOf(inbox, 'a') && cardOf(inbox, 'b'), 'both chains have a generic inbox card')
  const raiseA = buttons(cardOf(inbox, 'a'), '调高预算')
  assert.equal(raiseA.length, 1)
  raiseA[0].props.onClick()
  inbox = await cards(await app.tree())
  assert.deepEqual(app.requests.filter(entry => entry.endpoint === 'relay/inboxAct').map(entry => JSON.parse(JSON.stringify(entry.args))), [{ key: 'budget:a', act: 'raise', reason: '' }], 'inboxAct keeps its host arguments: no chainId added')
  assert.equal(buttons(cardOf(inbox, 'a'), '调高预算')[0].props.disabled, true, 'chain a\'s button greys while its action runs')
  assert.notEqual(buttons(cardOf(inbox, 'b'), '调高预算')[0].props.disabled, true, 'chain b\'s button stays usable')
  app.release()
  inbox = await cards(await app.tree())
  assert.notEqual(buttons(cardOf(inbox, 'a'), '调高预算')[0].props.disabled, true, 'chain a\'s button comes back once it is done')
})

test('X11 「结束链」的说明按链分开', async () => {
  const done = record => detailOf(record, { features: detailOf(record).features.map(feature => ({ ...feature, passes: true, verification: { exitCode: 0, command: 'npm test' } })) })
  const a = chain('a', { featuresDone: 2 })
  const b = chain('b', { featuresDone: 2 })
  const app = await bootPage({ chains: [a, b], details: { a: done(a), b: done(b) } })
  await openChainPage(app, 'a')
  let page = await openTab(app, '验收')
  const box = () => nodesOf(page).find(node => node.type === 'textarea' && node.props.className === 'rp-textarea')
  assert.ok(box(), 'chain a\'s acceptance tab has the finish note')
  box().props.onChange({ target: { value: 'verified chain a end to end' } })
  page = await app.tree()
  assert.equal(box().props.value, 'verified chain a end to end')
  await openChainPage(app, 'b')
  page = await openTab(app, '验收')
  assert.equal(box().props.value, '', 'chain b does not show chain a\'s note')
  await openChainPage(app, 'a')
  page = await openTab(app, '验收')
  assert.equal(box().props.value, 'verified chain a end to end', 'chain a keeps its own note')
})

test('X11 阻塞卡不直接印 human / model', async () => {
  // A model's blocker reaches the person only when it is external (lib/inbox.js modelsOwn).
  for (const [who, kind, want] of [['human', 'decision', '需要你：会话要等人处理'], ['model', 'external', '由会话自己去处理']]) {
    const a = chain('a', { mode: 'single', blocker: { kind, who, action: 'which queue' } })
    const app = await bootPage({ chains: [a], details: { a: detailOf(a, { sessions: detailOf(a).sessions.slice(0, 1) }) } })
    const card = byClass(await openInbox(app), 'rp-card').find(node => textOf(node).includes('which queue'))
    assert.ok(card, `the blocker card is in the inbox (${who})`)
    const text = textOf(card)
    assert.ok(!new RegExp(`：\\s*${who}\\b`).test(text), `the card does not print the record value "${who}": ${text}`)
    assert.ok(text.includes(want), `it says who acts in words (${who}): ${text}`)
  }
})

test('X11 没有人确认过的完成链不写「由你验收确认」', async () => {
  const unconfirmed = chain('a', { status: 'done', featuresDone: 2, review: { outcome: 'passed', skipped: 'disabled' } })
  const confirmed = chain('b', { status: 'done', featuresDone: 2, review: { outcome: 'passed', acceptedBy: 'human', acceptedAt: '2026-12-24T01:00:00.000Z' } })
  const passed = record => detailOf(record, { features: detailOf(record).features.map(feature => ({ ...feature, passes: true })) })
  const app = await bootPage({ chains: [unconfirmed, confirmed], details: { a: passed(unconfirmed), b: passed(confirmed) } })
  await openChainPage(app, 'a')
  let page = await openTab(app, '验收')
  assert.ok(!textOf(page).includes('由你验收确认'), 'a chain done with no one asked does not say a person accepted it')
  assert.ok(textOf(page).includes('没有经过人工确认'), 'it says it was done without a human confirmation')
  await openChainPage(app, 'b')
  page = await openTab(app, '验收')
  assert.ok(textOf(page).includes('由你验收确认'), 'a chain a person accepted says so')
})

test('X11 对话框 aria-modal，打开时焦点进去、关闭后回到原处', async () => {
  const focusLog = []
  const element = name => ({ name, isConnected: true, focus() { focusLog.push(name); document.activeElement = this }, contains: () => false, querySelector: () => null })
  const opener = element('opener')
  const field = element('modal field')
  const modal = { ...element('modal'), contains: node => node === field, querySelector: () => field }
  let modalOpen = false
  const document = {
    activeElement: opener,
    querySelector: selector => (selector === '.rp-modal' && modalOpen ? modal : null),
    querySelectorAll: () => [],
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }
  {
    const a = chain('a', { status: 'done', featuresDone: 2 })
    const app = await bootPage({ chains: [a], details: { a: detailOf(a) }, globals: { document } })
    await openChainPage(app, 'a')
    // Deleting a chain asks in the modal.
    const menuDelete = nodesOf(await app.tree()).find(node => node.type === 'button' && /删除/.test(textOf(node)))
    assert.ok(menuDelete, 'the chain page offers delete')
    modalOpen = true
    menuDelete.props.onClick()
    const tree = await app.tree()
    const dialog = byClass(tree, 'rp-modal')[0]
    assert.ok(dialog, 'the modal is open')
    assert.equal(dialog.props.role, 'dialog')
    assert.equal(dialog.props['aria-modal'], 'true', 'the modal says it is modal')
    assert.deepEqual(focusLog, ['modal field'], 'the focus went into the modal')
    const close = buttons(tree, '取消')[0] ?? buttons(tree, '关闭')[0]
    assert.ok(close, 'the modal can be closed')
    modalOpen = false
    close.props.onClick()
    await app.tree()
    assert.deepEqual(focusLog, ['modal field', 'opener'], 'the focus came back to where it was')
  }
})

test('P64 设置页先用缓存画表单、取回配置前用户改过的值不被冲掉，保存键仍可点；没改过的项取新值', async () => {
  const react = fakeReact()
  let answer = { config: { ...DEFAULT_CONFIG, maxHandoffs: 10, wrapupRatio: 0.6, handoffRatio: 0.8 }, editable: true, revision: 'r1' }
  const held = []
  let hold = false
  const rpc = (endpoint) => {
    if (endpoint === 'relay/getConfig') {
      const value = answer
      return hold ? new Promise(resolve => held.push(() => resolve({ ok: true, value }))) : Promise.resolve({ ok: true, value })
    }
    return Promise.resolve({ ok: true, value: { ok: true } })
  }
  const { RpSettingsForm } = loadClient(['RpSettingsForm'], { rpc, react, lookup: () => undefined })
  // The first visit fills the page's cache.
  const first = props => RpSettingsForm(props)
  await react.settle(first, { ctx: {} })
  // The second visit draws from the cache at once; its read is slow, and the person edits meanwhile.
  hold = true
  answer = { config: { ...DEFAULT_CONFIG, maxHandoffs: 10, wrapupRatio: 0.65, handoffRatio: 0.8 }, editable: true, revision: 'r2' }
  const second = props => RpSettingsForm(props)
  let tree = await react.settle(second, { ctx: {} })
  const field = () => nodesOf(tree).find(node => node.props?.id === 'rp-set-field-maxHandoffs')
  assert.equal(field().props.value, 10)
  field().props.onChange({ target: { value: '20' } })
  tree = await react.settle(second, { ctx: {} })
  assert.equal(buttons(tree, '保存')[0]?.props.disabled, false, 'the save button is enabled after the change')
  for (const go of held.splice(0)) go()
  tree = await react.settle(second, { ctx: {} })
  assert.equal(Number(field().props.value), 20, 'the edit outlives the read')
  assert.equal(nodesOf(tree).find(node => node.props?.id === 'rp-set-field-wrapupRatio')?.props.value, 0.65, 'a value not edited takes what came back')
  assert.equal(buttons(tree, '保存')[0]?.props.disabled, false, 'still savable')
})

test('DSH #7 9: a to-do about the walk or the lessons opens the acceptance page at its card, once', async () => {
  const cases = [['walk', { walkUndecided: 1, aftercareWalk: { outcome: 'done', sessionId: 'w1' } }, '.rp-main .rp-walk-card'], ['lessons', { lessonsUndecided: 1, aftercare: { outcome: 'done', sessionId: 'r1' } }, '.rp-main .rp-retro-card']]
  for (const [kind, extra, selector] of cases) {
    const scrolled = []
    let drawn = false
    const document = { querySelector: asked => (drawn ? { scrollIntoView: options => scrolled.push([asked, options.block]) } : null), addEventListener: () => undefined, removeEventListener: () => undefined }
    const a = chain('a', { status: 'done', featuresDone: 2, review: null, ...extra })
    const app = await bootPage({ chains: [a], details: { a: detailOf(a) }, globals: { document } })
    const inboxCard = nodesOf(await openInbox(app)).find(node => typeof node.type === 'function' && node.type.name === 'RpInboxCard')
    assert.ok(inboxCard, `${kind}: the to-do is there`)
    buttons(inboxCard.type(inboxCard.props), '打开')[0].props.onClick()
    await app.tree()
    assert.deepEqual(scrolled, [], `${kind}: nothing to scroll to until the card is drawn`)
    drawn = true
    assert.match(textOf(byClass(await app.tree(), 'rp-active').at(-1)), /验收/)
    await app.tree()
    assert.deepEqual(scrolled, [[selector, 'start']], `${kind}: once, not again at every refresh`)
    // Opened from the list instead, the page starts at its top.
    await openChainPage(app, 'a')
    assert.equal(scrolled.length, 1)
  }
})

test('Y01 验收弹窗和功能详情写明哪些功能沿用上次结果、没有真跑', async () => {
  const run = extra => ({ command: 'npm test', exitCode: 0, durationMs: 1200, at: '2026-12-24T00:00:00.000Z', head: 'a'.repeat(40), ...extra })
  const a = chain('a', { status: 'awaiting_acceptance', featuresDone: 2, review: { round: 1, outcome: 'passed', submittedAt: '2026-12-24T00:00:00.000Z' } })
  const features = [
    { id: 'F1', title: 'one', passes: true, coverage: 'full', verify: 'npm test', acceptance: ['works'], verification: run({ reusedFrom: 'b'.repeat(40) }) },
    { id: 'F2', title: 'two', passes: true, coverage: 'full', verify: 'npm test', acceptance: ['works'], verification: run({}) },
  ]
  const app = await bootPage({ chains: [a], details: { a: detailOf(a, { features }) } })
  const page = await openChainPage(app, 'a')
  const open = buttons(page, '确认完成').find(node => textOf(node).trim() === '确认完成')
  assert.ok(open, 'the chain page has an accept button')
  open.props.onClick()
  const modal = textOf(await app.tree())
  assert.match(modal, /其中 1 个功能的代码没有变化，沿用上次通过的结果，这次没有真跑：F1/)
  buttons(await app.tree(), '取消')[0].props.onClick()
  const detailText = async (id) => {
    byClass(await openTab(app, '功能'), 'rp-frow').find(node => textOf(node).includes(id)).props.onClick()
    const text = byClass(await app.tree(), 'rp-drawer').map(textOf).join(' ')
    byClass(await app.tree(), 'rp-drawer-close')[0].props.onClick()
    return text
  }
  assert.match(await detailText('F1'), /沿用上次通过的结果，这次没有真跑/)
  assert.doesNotMatch(await detailText('F2'), /沿用/)
})
