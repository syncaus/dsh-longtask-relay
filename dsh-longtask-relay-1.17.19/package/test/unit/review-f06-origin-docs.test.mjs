// F06: working documents (backlog, todo, issue, checklist, progress, notes, log, readme, instruction files) named by an
// objective or SPEC.md are not design documents, including subdirectory and case variants; real design documents still
// hold a chain without a source baseline, and a folder holding only working documents is not a design-document folder.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import '../../lib/engine.js'
import { holdsDocuments, namedDocuments, notDesignDocument, originMethods } from '../../lib/engine-origin.js'
import { tmpdir } from '../tmp.mjs'

function docsFolder(files) {
  const cwd = mkdtempSync(join(tmpdir(), 'relay-f06-docs-'))
  for (const file of files) {
    const path = join(cwd, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `# ${file}\n`)
  }
  return cwd
}

const WORKING = [
  'docs/TODO.md',
  'docs/README.md',
  'backlog.md',
  'docs/progress.md',
  'docs/todo.md',
  'docs/CHECKLIST.md',
  'docs/notes.md',
  'docs/log.md',
  'docs/issue.md',
  'docs/issues.md',
  'docs/open-issues-backlog.md',
  'docs/progress-notes.md',
  'notes/meeting-notes.md',
  'CLAUDE.md',
  'AGENTS.md',
  'docs/agents.md',
  'docs/codex.md',
  'GEMINI.md',
  'CHANGELOG.md',
  'docs/claude.md',
  'docs/backlog/feature.md',
]

const DESIGN = [
  'docs/design.md',
  'PRD.md',
  'docs/prd.md',
  'docs/architecture.md',
  'docs/requirements.md',
  'docs/task-queue-design.md',
  'docs/progress-bar-spec.md',
  'docs/issues-export-spec.md',
  'docs/specification.md',
  // DSH #6 B3: the file's own name decides before the folder's.
  'docs/notes/design-doc.md',
  'docs/issue-tracker/design.md',
  'docs/agents/prd.md',
  'docs/登录.md',
  'docs/api.md',
]

test('F06: namedDocuments excludes working and instruction documents by file or directory name, and keeps real design documents', (t) => {
  const cwd = docsFolder([...WORKING, ...DESIGN])
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  for (const path of WORKING) {
    assert.equal(notDesignDocument(path), true, `${path} is a working document`)
    assert.deepEqual(namedDocuments(cwd, `见 ${path} 的说明`), [], `${path} is not named as a design document`)
  }
  for (const path of DESIGN) {
    assert.equal(notDesignDocument(path), false, `${path} is a design document`)
    assert.deepEqual(namedDocuments(cwd, `见 ${path} 的说明`), [path], `${path} is named as a design document`)
  }
  // One objective naming both kinds: only the design documents come back, in the order first named.
  const mixed = `参照 ${[...WORKING, ...DESIGN].join('、')} 完成`
  assert.deepEqual(namedDocuments(cwd, mixed), DESIGN)
})

test('F06: a folder holding only working documents is not a design-document folder; one holding a design document is', (t) => {
  const cwd = docsFolder([
    'docs/mixed/design.md', 'docs/mixed/TODO.md', 'docs/mixed/README.md', 'docs/mixed/progress.md',
    'docs/working-only/TODO.md', 'docs/working-only/README.md', 'docs/working-only/progress.md', 'docs/working-only/backlog.md', 'docs/working-only/notes.md',
    'docs/backlog/feature.md',
    'notes/design-doc.md',
  ])
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  assert.equal(holdsDocuments(join(cwd, 'docs', 'mixed')), true, 'a folder with a design document counts')
  assert.equal(holdsDocuments(join(cwd, 'docs', 'working-only')), false, 'a folder with only working documents does not count')
  assert.deepEqual(namedDocuments(cwd, '按 docs/mixed/ 实现'), ['docs/mixed/'], 'the mixed folder is a design-document folder')
  assert.deepEqual(namedDocuments(cwd, '见 docs/working-only/ 了解'), [], 'the working-only folder is not a design-document folder')
  assert.equal(notDesignDocument('docs/working-only/TODO.md'), true)
  assert.equal(notDesignDocument('docs/working-only/README.md'), true)
  assert.deepEqual(namedDocuments(cwd, '按 docs/backlog/ 实现'), [], 'a backlog folder is a working-document directory')
  assert.deepEqual(namedDocuments(cwd, '按 notes/ 实现'), [], 'a notes folder is a working-document directory')
  assert.deepEqual(namedDocuments(cwd, '按 docs/notes/ 实现'), [], 'a notes folder under docs is a working-document directory')
})

test('F06: noBaselineHold still triggers on real design documents but not on objectives or SPEC.md naming only working documents', (t) => {
  const cwd = docsFolder(['docs/design.md', 'PRD.md', 'docs/TODO.md', 'docs/README.md', 'backlog.md', 'docs/progress.md', 'docs/mixed/design.md', 'docs/working-only/TODO.md'])
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const chainId = 'chain-f06'
  mkdirSync(join(cwd, '.relay', chainId), { recursive: true })
  const state = { record: {}, records: [] }
  const store = {
    truthDir: join(cwd, '.relay'),
    paths: id => ({ spec: join(cwd, '.relay', id, 'SPEC.md') }),
    update: (_id, fn) => fn(state.record),
  }
  const engine = { ...originMethods, fingerprints: new Map(), guard: { armed: () => false }, statusCache: null, record: (_store, _id, entry) => state.records.push(entry) }
  const chainFor = objective => ({ chainId, cwd, objective, status: 'planning' })

  // A real design document in the objective holds the freeze for the human's confirmation.
  const held = engine.noBaselineHold(chainFor('按 docs/design.md 与 PRD.md 实现'), store)
  assert.equal(held?.code, 'baseline_absent')
  assert.match(held.message, /docs\/design\.md/)
  assert.match(held.message, /PRD\.md/)
  assert.equal(state.record.noBaseline?.status, 'pending')
  assert.deepEqual(state.record.noBaseline.documents, ['docs/design.md', 'PRD.md'])

  // Only working documents, in the objective or in SPEC.md, never trigger the no-baseline hold.
  for (const objective of [
    '参照 docs/TODO.md、docs/README.md、backlog.md、docs/progress.md 完成',
    '按 docs/working-only/ 实现',
  ]) {
    delete state.record.noBaseline
    assert.equal(engine.noBaselineHold(chainFor(objective), store), undefined, `${objective} is not a design document`)
    assert.equal(state.record.noBaseline, undefined, 'nothing is put to the human')
  }
  writeFileSync(join(cwd, '.relay', chainId, 'SPEC.md'), '# 规格\n\n照 docs/TODO.md 与 docs/README.md 做。\n')
  delete state.record.noBaseline
  assert.equal(engine.noBaselineHold(chainFor('ship it'), store), undefined, 'a SPEC.md naming only working documents triggers no hold')
  // A design document named only in SPEC.md holds too.
  writeFileSync(join(cwd, '.relay', chainId, 'SPEC.md'), '# 规格\n\n细节见 docs/mixed/ 与 PRD.md。\n')
  delete state.record.noBaseline
  const fromSpec = engine.noBaselineHold(chainFor('ship it'), store)
  assert.equal(fromSpec?.code, 'baseline_absent')
  assert.deepEqual(state.record.noBaseline?.documents, ['docs/mixed/', 'PRD.md'])
})
