// F19: README / DETAIL keep the documented behaviour in step with the fixes of this delivery.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const read = name => readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8')
const readme = read('README.md')
const detail = read('docs/DETAIL.md')

test('F19: aftercare docs state attempts, timeout, retry ordering and idempotent resume', () => {
  const start = readme.indexOf('## 链完成后的复盘会话')
  assert.ok(start >= 0, 'README has the aftercare section')
  const section = readme.slice(start, readme.indexOf('\n## ', start + 1))
  assert.ok(section.includes('最多尝试 3 次'), 'attempt cap is documented')
  assert.ok(section.includes('60 分钟'), 'run timeout is documented')
  assert.ok(section.includes('退到队尾'), 'failed entries go to the back of the queue')
  assert.ok(section.includes('已经在做的不从头再做'), 'resume does not start the task over')
  assert.ok(section.includes('认领'), 'cross-process duty claim is documented')
  assert.ok(section.includes('深度代码审查') && section.includes('aftercareDeepPromptFile'), 'the deep code review tier is documented')
  assert.ok(detail.includes('aftercare') && detail.includes('最多 3 次') && detail.includes('60 分钟'), 'DETAIL states the same aftercare behaviour')
  assert.ok(detail.includes('深度代码审查') && detail.includes('aftercareDeepPromptFile'), 'DETAIL documents the deep code review tier')
})

test('F19: working-document exclusion rule lists subdirectory and instruction variants', () => {
  assert.ok(readme.includes('docs/TODO.md') && readme.includes('docs/README.md') && readme.includes('CLAUDE.md'), 'README names concrete variants')
  assert.ok(detail.includes('notDesignDocument') && detail.includes('docs/TODO.md') && detail.includes('AGENTS.md'), 'DETAIL names notDesignDocument and examples')
  for (const word of ['backlog', 'todo', 'issue', 'checklist', 'progress', 'notes', 'log', 'readme']) assert.ok(readme.toLowerCase().includes(word), `README names ${word}`)
})

test('F19: relay_lock heavy renewal wording matches keep-takenAt semantics', () => {
  const row = readme.split(/\r?\n/).find(line => line.startsWith('| `relay_lock`'))
  assert.ok(row !== undefined, 'README has the relay_lock row')
  assert.ok(row.includes('续期（再次 acquire）只延长到期时间'), 'row explains renewal')
  assert.ok(row.includes('不重置最初占用时刻'), 'row states takenAt is not reset')
})

test('F19: notifyCommand is documented as a credential and Windows cmd guard covers substring forms', () => {
  const row = readme.split(/\r?\n/).find(line => line.startsWith('| `notifyCommand`'))
  assert.ok(row !== undefined, 'README has the notifyCommand row')
  assert.ok(row.includes('LONGTASK_RELAY_NOTIFY_COMMAND'), 'credential reference is documented')
  assert.ok(row.includes('配置文件里没有明文'), 'no plaintext in config is documented')
  assert.ok(row.includes('%RELAY_NOTICE_TEXT:~0,120%') && row.includes('%RELAY_NOTICE_TEXT:a=b%'), 'substring and replacement forms are named')
  assert.ok(row.includes('Windows 上插件不执行它'), 'refusal on Windows is documented')
  assert.ok(readme.includes('旧版本写在配置里的 `feishuAppSecret`、`notifyWebhook`、`notifyCommand` 明文'), 'migration list includes notifyCommand')
})
