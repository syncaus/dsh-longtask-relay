// F39/P26: the uncommitted merge-check notice covers both a failed command and an exit-0 pass that could not be
// confirmed on the dirty workspace: it says the result could not be confirmed, never that the features failed.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { loadClient } from './client-kit.mjs'

const { mergeCheckText } = loadClient(['mergeCheckText'], { lookup: () => undefined })
const source = readFileSync(new URL('../../client.js', import.meta.url), 'utf8')

test('F39 uncommitted merge-check wording is neutral (could not confirm) and names groups, features and files', () => {
  const text = mergeCheckText({ waiting: 'uncommitted', groups: ['G1', 'G2'], features: ['F1', 'F2'], files: ['a.txt'], done: 1, total: 2 })
  assert.ok(text.includes('G1, G2'), text)
  assert.ok(text.includes('F1, F2'), text)
  assert.ok(text.includes('a.txt'), text)
  assert.ok(text.includes('未提交的改动'), text)
  assert.ok(text.includes('未能确认'), text)
  assert.equal(text.includes('没过'), false, 'an exit-0 dirty pass is not described as failed: ' + text)
  assert.equal(text.includes('失败'), false)
})

test('F39 both Chinese and English mergeCheckUncommitted dictionaries are neutral', () => {
  const entries = [...source.matchAll(/mergeCheckUncommitted:\s*'([^']*)'/g)].map(match => match[1])
  assert.equal(entries.length, 2, 'one Chinese and one English entry')
  for (const entry of entries) {
    assert.ok(entry.includes('{groups}') && entry.includes('{features}') && entry.includes('{files}'))
    assert.equal(/没过|failed|失败/.test(entry), false, `neutral wording expected: ${entry}`)
    assert.match(entry, /未能确认|could not confirm/)
  }
})
