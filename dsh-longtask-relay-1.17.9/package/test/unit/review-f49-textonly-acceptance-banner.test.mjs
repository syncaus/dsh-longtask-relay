// F49 (O-6 item 3): a passed feature whose verification only read file text gets a prominent alert banner at the top
// of the acceptance page, besides the existing risk list / feature hints.
import assert from 'node:assert/strict'
import test from 'node:test'
import { loadClient } from './client-kit.mjs'

function nodesOf(tree, out = []) {
  if (tree === null || tree === undefined || tree === false) return out
  if (Array.isArray(tree)) { for (const child of tree) nodesOf(child, out); return out }
  if (typeof tree !== 'object') return out
  out.push(tree)
  nodesOf(tree.children, out)
  if (tree.props && tree.props.children !== undefined) nodesOf(tree.props.children, out)
  return out
}
const textOf = node => (typeof node === 'string' || typeof node === 'number' ? String(node)
  : Array.isArray(node) ? node.map(textOf).join('')
    : node && typeof node === 'object' ? textOf(node.children ?? node.props?.children) : '')

function page(verifyTextOnly) {
  const client = loadClient(['rpCaps', 'rpGroupBlockedReason', 'rpAcceptanceTab', 'RpVerifySettings', 'RpVerifySettingRow'], {
    lookup: key => (key === 'rpTextOnlyAcceptanceBanner' ? '只读文本校验，不能证明能运行：{features}' : key === 'sep' ? ', ' : key),
  })
  const chain = { chainId: 'A', status: 'active', title: 'demo', featuresTotal: 1, featuresDone: 1, pausedBy: null, tamper: null, currentSessionId: 's1', sessionsDetail: [], waitingOn: [] }
  const features = [{ id: 'F1', title: 'one', passes: true, verify: 'node -e 0', coverage: 'full', acceptance: ['it runs'], notes: '', verifyTextOnly }]
  const detail = { chain, features, commands: [], sessions: [], problems: [], defects: [], truthDir: 'D:/a/.relay/A', verifyFull: '', uncommittedDelivery: null }
  const ctx = {
    act: async () => ({ ok: true }), busy: false, busyFor: () => false, chainsById: new Map([['A', chain]]), details: { A: detail }, finishEvidence: '', modal: null, tab: 'acceptance',
    openSession: () => undefined, openTab: () => undefined, say: () => undefined, setDrawer: () => undefined, setFinishEvidence: () => undefined, setModal: () => undefined,
    statusOf: () => ({ pill: 'run', label: 'x' }),
  }
  return { tree: client.rpAcceptanceTab(ctx, chain, detail), client }
}

test('F49 acceptance page shows a prominent alert banner for passed text-only verified features', () => {
  const { tree } = page(true)
  const nodes = nodesOf(tree)
  const banner = nodes.find(node => String(node?.props?.className ?? '').includes('rp-textonly-banner'))
  assert.ok(banner, 'the banner is rendered in the acceptance page')
  assert.equal(banner.props.role, 'alert')
  const text = textOf(banner)
  assert.ok(text.includes('只读文本校验') && text.includes('不能证明能运行'), `the banner text is rendered: ${text}`)
  assert.ok(text.includes('F1'), 'the banner names the feature')
  const firstGateList = nodes.findIndex(node => String(node?.props?.className ?? '').includes('rp-gate-list'))
  const bannerAt = nodes.indexOf(banner)
  assert.ok(firstGateList < 0 || bannerAt < firstGateList, 'the banner appears at the top of the card before the gates')
})

test('F49 acceptance page has no text-only banner when no passed feature is text-only verified', () => {
  const { tree } = page(false)
  assert.equal(nodesOf(tree).some(node => String(node?.props?.className ?? '').includes('rp-textonly-banner')), false)
})
