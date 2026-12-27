// F29: mergeCheckText knows waiting:'approval' (the merge check waits for a human to approve verify commands).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { loadClient } from './client-kit.mjs'

const { mergeCheckText } = loadClient(['mergeCheckText'], { lookup: () => undefined })
const source = readFileSync(new URL('../../client.js', import.meta.url), 'utf8')

test('F29 approval says it waits for command approval, names commands/features, and does not look like running progress', () => {
  const text = mergeCheckText({ waiting: 'approval', groups: ['G1', 'G2'], features: ['F1', 'F2'], commands: ['npm test', 'npm run lint'], done: 1, total: 3 })
  assert.ok(text.includes('G1, G2'), text)
  assert.ok(text.includes('在等验证命令批准'), text)
  assert.ok(text.includes('npm test, npm run lint'), text)
  assert.ok(text.includes('F1, F2'), text)
  assert.ok(!text.includes('正在复验'), text)
  assert.ok(!text.includes('1/3'), text)
})

test('F29 existing dependency/uncommitted/running texts are unchanged', () => {
  const dep = mergeCheckText({ waiting: 'dependencies', groups: ['G1'], files: ['C:\\repo\\dsh\\package.json'], done: 0, total: 2 })
  assert.ok(dep.includes('package.json') && dep.includes('装好依赖'), dep)
  assert.ok(!dep.includes('C:\\repo'), dep)
  const held = mergeCheckText({ waiting: 'uncommitted', groups: ['G1'], features: ['F3'], files: ['a.txt'], done: 1, total: 2 })
  assert.ok(held.includes('未提交的改动') && held.includes('F3') && held.includes('a.txt'), held)
  const running = mergeCheckText({ waiting: null, groups: ['G1'], done: 1, total: 3 })
  assert.ok(running.includes('正在复验') && running.includes(' · 1/3'), running)
})

test('F29 both Chinese and English dictionaries define mergeCheckApproval and mergeCheckText handles all four states', () => {
  assert.equal((source.match(/\bmergeCheckApproval\s*:/g) ?? []).length, 2, 'one Chinese and one English mergeCheckApproval entry')
  assert.ok(source.includes("check.waiting === 'approval' ? 'mergeCheckApproval'"))
})
