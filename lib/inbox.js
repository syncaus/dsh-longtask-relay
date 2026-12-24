/**
 * GitHub #41: everything a chain waits for a person on, as relayd sees it, and a watch that tells about each new one
 * once. The kinds follow the pane's inbox (`hooks/logic.ts::inboxItems`), less what only a window knows (its /clear).
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { acceptedRests } from './chain-store.js'
import { isProposalGuidanceBlocker } from './approval-guidance.js'

// An external blocker waits on something only a person does in the world (a login, a key, a device): 「要你动手」.
const BLOCKER = { external: '要你动手', code: '代码阻塞', decision: '待决策' }
const SOURCES_CONFIRM = { start: '开工前确认基线条目与通过线', baseline: '基线文件改过，重新确认', exclusions: '确认「本链不做」的条目' }
const COMMAND_STATUSES = new Set(['planning', 'active', 'paused', 'initializing'])
/** Mapping review states (`mappingReviewView`) that hold a cluster launch for the review or the planning session, not the person. */
const LAUNCH_HELD = new Set(['running', 'failed', 'unopened', 'interrupted'])
/** How many new items one scan tells; the rest are told at the next scans (a first run after an upgrade does not flood). */
export const NEW_PER_SCAN = 10
/** GitHub #68: kinds whose item is one list a chain keeps (its key follows the list): a changed list rewrites its card. */
const REWRITTEN = new Set(['commands', 'verify-proposal', 'coverage', 'rulings'])
/** How many lines of a list (commands, features) a notice carries. */
const LIST_MAX = 10
/** How much of a list of proposed commands one card carries, in characters: Feishu refuses a card over 30 KB. */
const PROPOSALS_SHOWN = 8000
/** GitHub #82 H8: what the pane says beside a command waiting for approval (hooks/logic.ts VERIFY_HINTS). */
const COMMAND_HINTS = { inTruthDir: '脚本在真理源目录里，是会话自己写的', shared: '所有功能共用这一个脚本', noChecks: '没看到测试或构建调用', textOnly: '只读文件文本找关键字，没执行它（证明文件这么写，不证明它能跑）', scriptChanged: '脚本在批准后改过，要重新批准' }
const commandLine = (entry) => {
  const hints = [...(entry.scriptChanged ? ['scriptChanged'] : []), ...(entry.hints ?? [])]
    .map(code => code === 'scriptChanged' && Array.isArray(entry.changedScripts) && entry.changedScripts.length > 0 ? `命令没变，引用的脚本改过：${entry.changedScripts.join('、')}` : COMMAND_HINTS[code])
    .filter(Boolean)
  // Review of 1.15.0 (M27): which files the approval seals, so the human sees what a later edit asks again for.
  const sealed = Array.isArray(entry.sealedFiles) ? `\n  封存：${entry.sealedFiles.join('、') || '无'}；没列出的文件（import 的模块、测试用例、依赖包）改了不会再问` : ''
  return (hints.length > 0 ? `${entry.command}\n  ⚠ ${hints.join('；')}` : entry.command) + sealed
}

/** 0.2.143: a proposed verify command as the human decides it: what replaces what, what is no longer checked, what is judged again. */
const proposalText = proposal => `${proposal.label ?? proposal.id} 想把验证命令改成：\n${proposal.command}${proposal.previous ? `\n原来：${proposal.previous}` : ''}${(proposal.drops ?? []).length > 0 ? `\n注意：这是替换不是追加，新命令里没有原来的 ${proposal.drops.join('、')}` : ''}${proposal.passes === true ? '\n它已经通过，批准后要按新命令重新验' : ''}`
/** 0.2.143: the proposed commands a card names by id ("F2 F5"), for turning those down; null when a word is none of them. */
export function pickProposals(text, items) {
  const words = String(text ?? '').split(/[\s,，、;；]+/).filter(Boolean)
  const picked = words.map(word => items.find(item => [item.id, item.label].some(name => String(name).toLowerCase() === word.toLowerCase())))
  return picked.length === 0 || picked.includes(undefined) ? null : [...new Set(picked)]
}

const shortId = id => String(id ?? '').replace(/^(chain|relay)-/, '').slice(0, 8)
/** A key part from a text: a blocker, an error or a delivery that changes is a new item, told again. */
const textKey = text => createHash('sha256').update(String(text)).digest('hex').slice(0, 8)
const listed = lines => [...lines.slice(0, LIST_MAX), ...(lines.length > LIST_MAX ? [`……另有 ${lines.length - LIST_MAX} 条，见面板`] : [])].join('\n')
/** GitHub #62: what the project's defaults file asks for, as the human approves it. */
export const defaultsText = pending => [
  `项目默认文件 ${pending.file} 待批准（批准后对这条链生效，冻结功能清单前要先定；内容不变的话，这个工作区以后的新链自动生效）：`,
  ...(pending.defaults?.standingRulings ? [`常设裁定：${pending.defaults.standingRulings}`] : []),
  ...(pending.defaults?.verifyTimeoutSeconds ? [`verify 超时：${pending.defaults.verifyTimeoutSeconds} 秒（设置页的值更大时用设置页的）`] : []),
  ...(pending.defaults?.planChecks ? [`冻结清单前插件运行：${pending.defaults.planChecks.join('；')}`] : []),
].join('\n')

/** The options a blocker offers (stored already checked by `engine.js::blockerOptions`), or null. */
const optionsOf = blocker => (Array.isArray(blocker?.options) && blocker.options.length >= 2 ? blocker.options : null)
const CIRCLED = ['①', '②', '③', '④']
/** The option the session recommends (`engine.js::blockerRecommend`, index from 0), or null. */
const recommendOf = (blocker, options) => (options !== null && Number.isInteger(blocker?.recommend?.index) && blocker.recommend.index < options.length ? blocker.recommend : null)
/** The options under a blocker's text, numbered as their buttons are, the recommended one marked with why. */
const optionLines = (options, recommend = null) => (options === null ? '' : `\n${options.map((option, index) => `${CIRCLED[index]} ${option}${recommend?.index === index ? '（推荐）' : ''}`).join('\n')}${recommend === null ? '' : `\n推荐 ${CIRCLED[recommend.index]}：${recommend.why}`}`)
/**
 * GitHub #53: a blocker only the user's own words in the session answer: what to say, and where.
 */
const userWordsLines = (blocker, where, canSay) => [
  `要你在会话里亲口说（面板和飞书上的选择放行不了权限检查）：${blocker.action ?? ''}`,
  `在${where}里说：「${blocker.userWords}」`,
  ...(canSay ? [
    '也可以在下面的框里写你的原话，原样发进会话（等同你在会话里打字）',
  ] : []),
].join('\n')
const isPartial = feature => feature?.passes === true && typeof feature.coverage === 'string' && feature.coverage !== 'full' && feature.acceptedBy !== 'human' && feature.acceptedBy !== 'review'
/** The partial coverage feature reviews accepted, shown at the delivery: what the human did not sign one card at a time. */
const autoAccepted = detail => {
  const features = (detail?.features ?? []).filter(feature => feature.acceptedBy === 'review' && feature.coverage !== 'full')
  return features.length === 0 ? '' : `\n功能评审自动接受了这些部分覆盖（没验到的部分见各功能的证据）：\n${listed(features.map(feature => `${feature.id} ${feature.title ?? ''}`))}`
}
/** GitHub #104: one requirement of an origin document the baseline lacks, as one line. */
const originGapText = gap => `${gap.path ? `${gap.path} ` : ''}${gap.section ? `「${String(gap.section).slice(0, 80)}」` : ''}${gap.requirement ? ` ${String(gap.requirement).slice(0, 200)}` : '（整节没有基线条目）'}${gap.from === 'sections' ? '' : gap.from === 'mapping' ? '（映射评审）' : '（整体评审）'}`.trim()
/** GitHub #105: where the part a partial or smoke pass left unverified goes, as one line's tail. */
const restText = rest => rest == null ? '没写没验到部分的去向' : `没验到：${String(rest.what).slice(0, 150)} → ${rest.kind === 'feature' ? `本链 ${rest.ref}` : `别处 ${String(rest.ref).slice(0, 100)}`}`
/** GitHub #105: at the delivery, every accepted reduced coverage and where its unverified part goes. */
/** GitHub #106: the CI steps none of the chain's commands ran (lib/engine.js finishVerified), on the acceptance card. */
const ciGapsAtAccept = (detail) => {
  const gaps = Array.isArray(detail?.ciGaps) ? detail.ciGaps : []
  return gaps.length === 0 ? '' : `\nCI 有、本机收尾没跑的检查（只在 CI 上判，结束链时没验）：\n${listed(gaps.map(gap => `${gap.workflow} · ${gap.job} · ${gap.step}`))}`
}
/** GitHub #112: the commands of the finish that failed once and passed when run again alone. */
const flakyAtAccept = (detail) => {
  const flaky = Array.isArray(detail?.finishFlaky) ? detail.finishFlaky : []
  return flaky.length === 0 ? '' : `\n收尾复验时第一次失败、单独重跑通过的命令（按偶发算通过，没重开功能）：\n${listed(flaky.map(item => `${item.command}（第一次 exit ${item.exitCode ?? '无'}${typeof item.outputFile === 'string' ? `，输出 ${item.outputFile}` : ''}）`))}`
}
const restsAtAccept = (detail) => {
  const rests = acceptedRests(detail)
  return rests.length === 0 ? '' : `\n已接受的部分覆盖，没验到的部分去向：\n${listed(rests.map(item => `${item.id} ${item.title ?? ''}（${item.coverage}，${item.acceptedBy === 'review' ? '评审接受' : '你接受'}）${restText(item.rest)}`))}`
}
/** Why the plugin could not launch a plan by itself (`maybeAutoLaunch`), on the card the human launches it from. */
const autoFailed = plan => plan?.auto?.status === 'failed' ? `\n自动启动没成：${String(plan.auto.message ?? '').slice(0, 300)}` : ''
const handoffLimitNear = (chain) => {
  const cap = Number(chain?.maxHandoffs ?? 0)
  const used = Number(chain?.handoffCount ?? 0)
  return cap > 0 && (chain.pausedBy === 'handoff-limit' || used >= Math.floor(cap * 0.8) || cap - used <= 2)
}
/**
 * Log review (12-16): a head's blocker that waits on a session (`who` not human, no options to pick) while the chain goes
 * on, as workers' are below: a card for it asked the person for nothing. One that paused the chain (blocked=true) needs
 * the person to clear it, and is told; so does one of a chain still planning (GitHub #124 5.9): its plan is not launched past it.
 */
const modelsOwn = chain => chain.blocker.kind !== 'external' && chain.blocker.who !== 'human' && optionsOf(chain.blocker) === null
  && chain.status !== 'planning' && !(chain.status === 'paused' && chain.pausedBy === 'blocked')
const errorOf = (chain) => {
  if (typeof chain?.lastError !== 'string' || chain.lastError.length === 0) return null
  // A session's blocked=true sets lastError to its note (pausedBy 'blocked'): the blocker's item already tells it (kadda
  // eddde125: every decision blocker also came as an error card).
  const echoes = chain.pausedBy === 'blocker' || chain.pausedBy === 'blocked' || chain.pausedBy === 'handoff-limit' || chain.lastError.startsWith('external blocker:')
  return chain.blocker != null && echoes ? null : chain.lastError
}

/**
 * What waits for a person.
 * @param {Array<object>} chains - `engine.status()`.
 * @param {{ detail: (chainId: string) => object|undefined, headGone: (chain: object) => boolean, resumeOf?: (relayId: string) => string|null, canSay?: (relayId: string) => boolean }} look - what a list summary lacks.
 * @returns {Array<{ key: string, kind: string, chainId: string|null, text: string, action?: object }>} one entry per thing to do;
 *   `action` names what a button may do with it and what it was shown (`commands`, `features`), so a press acts on that only.
 */
/** GitHub #94: how much the final review judged itself, and how much it took from the feature reviews (as the pane says). */
/** GitHub #98: the rulings still waiting for the person, user-visible ones first (hooks/logic.ts::pendingRulings). */
const pendingRulings = (detail) => {
  const all = (detail?.rulings ?? []).filter(ruling => ruling?.status === 'pending')
  return [...all.filter(ruling => ruling.userVisible === true), ...all.filter(ruling => ruling.userVisible !== true)]
}
const rulingLine = ruling => `${ruling.id} ${String(ruling.summary ?? '').slice(0, 300)}${ruling.ifWrong ? `（错了的代价：${String(ruling.ifWrong).slice(0, 150)}）` : ''}`
/** GitHub #98: at the delivery, the user-visible rulings nobody confirmed (they do not hold it). */
const unconfirmedAtAccept = (detail) => {
  const open = pendingRulings(detail).filter(ruling => ruling.userVisible === true)
  return open.length === 0 ? '' : `\n还有 ${open.length} 条改变用户可见行为的裁定没确认（不挡验收）：\n${listed(open.map(rulingLine))}`
}
/** #120 1.2: at the delivery, the reported problems nobody verified (they do not hold it; hooks/logic.ts::openProblemsAtAcceptText). */
const problemsAtAccept = (detail) => {
  const open = (detail?.problems ?? []).filter(problem => problem?.status === 'open')
  return open.length === 0 ? '' : `\n还有 ${open.length} 条发现的问题没核实（不挡验收）：\n${listed(open.map(problem => `${problem.id} ${String(problem.what ?? '').slice(0, 200)}`))}`
}
/** What each failed write lost (the pane's write fault text says the same). */
const WRITE_FAULT_WHAT = { audit: '审计记录', 'final-passes': '收尾已通过命令的缓存', cost: '会话花费（会话下次上报时补上）', 'review-state': '评审失败的状态', 'verify-output': '复验失败命令的输出文件' }

/** A chain's failed writes, as the panel and the Feishu card say them. */
export function writeFaultText(fault) {
  const whats = (fault.whats ?? []).map(what => WRITE_FAULT_WHAT[what] ?? what).join('、')
  return `写盘失败 ${fault.count ?? 1} 次，没保存下来的有：${whats}\n最近一次：${fault.reason ?? ''}\n先查磁盘空间和文件权限；没写进去的记录补不回来，看过后点「知道了」`
}
/** GitHub #98: "R3 R5 退款通知要在到账后发" as the rulings to overturn and the note (hooks/logic.ts::parseOverturn). */
export function parseOverturn(text, pendingIds) {
  const known = new Set(pendingIds)
  const ids = []
  let rest = String(text ?? '').trim()
  for (;;) {
    const match = /^([\w-]+(?:\.[\w-]+)*)\.?\s*[:：,，、;；.。]?\s*/.exec(rest)
    if (match === null || !known.has(match[1]) || match[0].length === 0) break
    ids.push(match[1])
    rest = rest.slice(match[0].length)
  }
  const note = rest.trim()
  return ids.length === 0 || note.length === 0 ? null : { ids: [...new Set(ids)], note }
}

/** GitHub #124 5.1: what brought a delivery to the person: a review that let it through, or no review of the code as it is now. */
function reviewEnd(review) {
  if (review?.limitReached === true) return `评审打回了 ${review.failedRounds} 轮，到了上限，不再评审；最后一轮之后改的代码没有评审过，等你验收`
  if (review?.skipped != null) return `这次交付没有经过独立评审（${review.skipped === 'disabled' ? '设置里关着' : '评审会话没能打开'}），等你验收`
  return '评审结束，等你验收'
}
/** GitHub #124 5.4: a blocker as the pane shows it (lib/remote.js blockerSeen). */
export function blockerSeen(blocker) {
  return JSON.stringify([blocker?.kind ?? null, blocker?.action ?? null, blocker?.options ?? null, blocker?.userWords ?? null])
}
function reviewReach(review) {
  const counts = review?.counts
  if (counts == null) return ''
  if (review.limitReached === true) return `\n最后一轮：${Number(counts.mismatch ?? 0)} 项不对、${Number(counts.missing ?? 0)} 项没做`
  const carried = Number(counts.carried ?? 0)
  const judged = Number(counts.match ?? 0) + Number(counts.mismatch ?? 0) + Number(counts.missing ?? 0) - carried
  const parts = Number(counts.parts ?? 0) > 0 ? `（分 ${counts.parts} 段并行判）` : ''
  return carried > 0 ? `\n整体评审逐项判了 ${judged} 个功能${parts}；另 ${carried} 个沿用单功能评审的符合结论（文件没变过）` : `\n整体评审逐项判了 ${judged} 个功能${parts}`
}

export function waitingItems(chains, look) {
  const items = []
  const add = (chainId, kind, suffix, text, action) => items.push({ key: `${kind}:${chainId ?? '-'}${suffix === '' ? '' : `:${suffix}`}`, kind, chainId, text, ...(action === undefined ? {} : { action }) })
  for (const chain of chains) {
    const id = chain.chainId
    if (chain.status === 'done' || chain.status === 'failed') continue
    let detail
    const detailOf = () => (detail ??= look.detail(id) ?? null)
    // GitHub #45: a chain whose directory went with its workspace has nothing left to answer but its deletion.
    if (chain.truthMissing === true) {
      add(id, 'tamper', 'gone', '这条链的目录已经不在了（工作区被删了？），它还占着原来的会话，那个会话开不了新链；在面板「链」页删掉它')
      continue
    }
    // GitHub #108: a planning chain whose head window is gone is taken over too.
    if (!['reviewing', 'awaiting_acceptance'].includes(chain.status) && look.headGone(chain)) add(id, 'head-gone', '', '链头会话未打开，链停在那里；在 DSH 里打开它接着做，或在面板交给后台链头')
    if (chain.tamper != null) {
      // Review of 1.15.0 (P11): a damaged seal file is said so, with where the bad copy is kept.
      const damaged = chain.tamper.sealDamaged
      const changed = (chain.tamper.files ?? []).join(', ')
      add(id, 'tamper', '', damaged != null
        ? `封存文件损坏，读不出来（坏文件留在 ${damaged.kept ?? '原处，复制不出来'}）；${damaged.restored ? '已换回上一份完好的封存' : '没有完好的副本，批准已丢失'}${changed ? `；另有真理源在插件外被改：${changed}` : ''}。链已停住，在面板恢复或采纳后继续`
        : `真理源在插件外被改：${changed}；在面板处理`)
    }
    if (chain.status === 'awaiting_acceptance') add(id, 'review', `accept:${textKey(chain.review?.submittedAt ?? chain.review?.summary ?? '')}`, `${reviewEnd(chain.review)}${chain.review?.summary ? `\n${chain.review.limitReached === true ? '最后一轮的结论：' : ''}${String(chain.review.summary).slice(0, 600)}` : ''}${reviewReach(chain.review)}${typeof chain.review?.requirementsCheck === 'string' && chain.review.requirementsCheck.length > 0 ? `\n需求覆盖核对：${chain.review.requirementsCheck.slice(0, 300)}` : ''}${(chain.review?.uncovered ?? []).length > 0 ? `\n评审提出：\n${listed(chain.review.uncovered)}` : ''}${(chain.review?.questionable ?? []).length > 0 ? `\n评审认为这些「本链不做」理由站不住（验收即认定成立）：\n${listed(chain.review.questionable.map(item => `${item.id}：${item.why}`))}` : ''}${autoAccepted(detailOf())}${restsAtAccept(detailOf())}${ciGapsAtAccept(detailOf())}${flakyAtAccept(detailOf())}${chain.originGapsPending != null ? `\n来源文档里还有 ${chain.originGapsPending.items.length + (chain.originGapsPending.more ?? 0)} 条基线没收的要求没决定（不挡验收，见「来源文档有、基线没收」那条待办）` : ''}${unconfirmedAtAccept(detailOf())}${problemsAtAccept(detailOf())}`, { type: 'accept', ...(typeof chain.review?.submittedAt === 'string' ? { seen: chain.review.submittedAt } : {}) })
    else if (chain.status === 'paused' && chain.pausedBy === 'review-failed') add(id, 'review', 'restart', chain.lastError ?? '评审没能启动，或者没交结论就停了', { type: 'restart-review' })
    // GitHub #93: the final review waits for a session place for as long as it takes; the person can make room.
    else if (chain.status === 'reviewing' && chain.review?.waitingForPlace != null) add(id, 'review', 'waiting', `整体评审在等后台会话名额：${String(chain.review.waitingForPlace.reason ?? '').slice(0, 300)}`)
    // A launch the mapping review still holds (running, or the planning session must revise and propose again) is not the
    // person's to press yet: its card would only be refused. It comes once the review lets the list be frozen.
    if (chain.launchPending === true && !LAUNCH_HELD.has(chain.mappingReview?.status)) {
      // GitHub #82 H8: the card shows each group's features and follows them: a plan regrouped since is a new card.
      const groups = (detailOf()?.launchPlan?.groups ?? []).map((group, index) => `${group.title ?? `组 ${index + 1}`}：${(group.features ?? []).join('、')}`)
      const groupShapes = (detailOf()?.launchPlan?.groups ?? []).map(group => group.features ?? [])
      add(id, 'launch', groups.length > 0 ? textKey(groups.join('\n')) : '', `${groups.length || '若干'} 组并行会话等你确认启动${groups.length > 0 ? `\n${listed(groups)}` : ''}${autoFailed(detailOf()?.launchPlan)}`, { type: 'launch', seen: JSON.stringify(groupShapes) })
    }
    if (COMMAND_STATUSES.has(chain.status) && Number(chain.commandsPending ?? 0) > 0) {
      const entries = (detailOf()?.commands ?? []).filter(entry => entry.approved !== true && entry.deferred !== true)
      const commands = entries.map(entry => entry.command)
      // The key follows the list (a list that changes is a new item, its card shows it); a press approves only the lines shown.
      // GitHub #82 H8: with what the pane says beside each (a script changed since it was approved, among others).
      const lines = entries.map(commandLine)
      if (commands.length > 0) {
        const shown = entries.slice(0, LIST_MAX)
        const refs = shown.map(entry => entry.ref)
        add(id, 'commands', textKey(lines.join('\n')), `${commands.length} 条验证命令等你批准：\n${listed(lines)}`, {
          type: 'approve-commands',
          commands: shown.map(entry => entry.command),
          ...(refs.every(ref => typeof ref === 'string' && ref.length > 0) ? { refs } : {}),
        })
      }
    }
    const pendingVerifyProposals = COMMAND_STATUSES.has(chain.status) && Number(chain.verifyProposalsPending ?? 0) > 0
      ? (detailOf()?.verifyProposals ?? [])
      : []
    if (pendingVerifyProposals.length > 0) {
      // 0.2.143 (codex-relay #8): several at once are one card, approved with one press; the key follows all of them, a press decides the ones shown.
      const proposals = pendingVerifyProposals
      if (proposals.length === 1) add(id, 'verify-proposal', `${proposals[0].id}:${textKey(proposals[0].command)}`, proposalText(proposals[0]), { type: 'verify-proposal', featureId: proposals[0].id, command: proposals[0].command, seen: proposals[0].command })
      else if (proposals.length > 1) {
        const texts = proposals.slice(0, LIST_MAX).map(proposalText)
        while (texts.length > 1 && texts.join('').length > PROPOSALS_SHOWN) texts.pop()
        const more = proposals.length - texts.length
        add(id, 'verify-proposal', textKey(JSON.stringify(proposals.map(proposal => [proposal.id, proposal.command]))),
          [`${proposals.length} 条验证命令变更等你批准`, ...texts, ...(more > 0 ? [`……另有 ${more} 条，处理完这些再列出来；也可以去面板看`] : [])].join('\n\n'),
          { type: 'verify-proposals', items: proposals.slice(0, texts.length).map(proposal => ({ id: proposal.id, label: proposal.label ?? proposal.id, command: proposal.command })), more })
      }
    }
    // GitHub #51: a source a session proposes to take off a feature (same words as the pane's releaseText).
    if (COMMAND_STATUSES.has(chain.status) && Number(chain.sourceReleasesPending ?? 0) > 0) {
      for (const entry of detailOf()?.sourceReleases ?? []) {
        const where = entry.kind === 'deferred' ? `转交 ${entry.ref ?? ''}` : entry.kind === 'dropped' ? '整个集合不做' : '本链不做'
        add(id, 'source-release', entry.key, `${entry.feature} 不再交付 ${entry.id}，改为${where}：${entry.reason}\n批准后 ${entry.id} 从 ${entry.feature} 的来源移出并记进排除清单`, { type: 'source-release', key: entry.key })
      }
    }
    const confirm = chain.sourcesView?.needsConfirm
    // GitHub #82 H8: the card follows the baseline and the exclusions it confirms: changed again since, it is a new card.
    if (confirm != null) {
      const view = chain.sourcesView
      const excluded = (view.excluded ?? []).map(entry => entry.id)
      add(id, 'sources', textKey(JSON.stringify([confirm, view.items ?? [], view.excluded ?? []])), `${SOURCES_CONFIRM[confirm] ?? confirm}\n${view.file ?? ''}：${view.total ?? (view.items ?? []).length} 条${excluded.length > 0 ? `，本链不做：${excluded.join('、')}` : ''}`, { type: 'confirm-sources', seen: view.seen })
    }
    if (Number(chain.coveragePartial ?? 0) > 0) {
      // A feature its review may still reopen is not the person's to accept yet: its card comes after the verdict.
      const features = (detailOf()?.features ?? []).filter(feature => isPartial(feature) && feature.reviewPending !== true)
      if (features.length > 0) add(id, 'coverage', textKey(features.map(feature => `${feature.id}:${feature.coverage}`).join('\n')), `${features.length} 个功能只验证了一部分，等你接受：\n${listed(features.map(feature => `${feature.id} ${feature.title ?? ''}（${feature.coverage}${feature.coverageCap != null && feature.rest == null ? '' : `；${restText(feature.rest)}`}）`))}`, { type: 'accept-coverage', features: features.slice(0, LIST_MAX).map(feature => feature.id) })
    }
    // A blocker with options is answered with one of them (the pick goes back to the session that asked); the key follows the options too.
    const canSay = id => look.canSay !== undefined ? look.canSay(id) === true : look.resumeOf?.(id) != null
    if (chain.blocker != null && typeof chain.blocker.userWords === 'string') {
      add(id, 'blocker', textKey(`words:${chain.blocker.action ?? ''}:${chain.blocker.userWords}`), userWordsLines(chain.blocker, '链头会话', canSay(chain.currentSessionId)), { type: 'user-words', say: canSay(chain.currentSessionId), words: chain.blocker.userWords, seen: blockerSeen(chain.blocker), target: chain.currentSessionId })
    } else if (chain.blocker != null && !modelsOwn(chain)) {
      const options = optionsOf(chain.blocker)
      const recommend = recommendOf(chain.blocker, options)
      add(id, 'blocker', textKey(`${chain.blocker.kind}:${chain.blocker.action ?? ''}${options === null ? '' : `:${options.join('\n')}`}`), `${BLOCKER[chain.blocker.kind] ?? chain.blocker.kind}：${chain.blocker.action ?? ''}${optionLines(options, recommend)}`, options === null ? { type: 'clear-blocker', seen: blockerSeen(chain.blocker) } : { type: 'answer-blocker', options, ...(recommend === null ? {} : { recommended: recommend.index }), seen: blockerSeen(chain.blocker) })
    }
    for (const session of chain.sessionsDetail ?? []) {
      const own = session.blocker
      const ownOptions = optionsOf(own)
      if (own == null || session.retiredAt != null || (own.kind !== 'external' && own.who !== 'human' && ownOptions === null)) continue
      if (chain.blocker != null && chain.blocker.action === own.action) continue
      // A worker's "approve my verify proposal" blocker duplicates the proposal itself; the proposal is the one to-do.
      if (isProposalGuidanceBlocker(session, pendingVerifyProposals)) continue
      if (typeof own.userWords === 'string') {
        add(id, 'blocker', `${session.sessionId}:${textKey(`words:${own.action ?? ''}:${own.userWords}`)}`, userWordsLines(own, `工作会话 ${shortId(session.sessionId)}`, canSay(session.sessionId)), { type: 'user-words', say: canSay(session.sessionId), sessionId: session.sessionId, words: own.userWords, seen: blockerSeen(own), target: session.sessionId })
        continue
      }
      const ownRecommend = recommendOf(own, ownOptions)
      add(id, 'blocker', `${session.sessionId}:${textKey(`${own.action ?? ''}${ownOptions === null ? '' : `:${ownOptions.join('\n')}`}`)}`, `工作会话 ${shortId(session.sessionId)} ${own.kind === 'external' ? '要你动手' : '等人'}：${own.action ?? ''}${optionLines(ownOptions, ownRecommend)}`, ownOptions === null ? { type: 'clear-blocker', sessionId: session.sessionId, seen: blockerSeen(own) } : { type: 'answer-blocker', options: ownOptions, sessionId: session.sessionId, ...(ownRecommend === null ? {} : { recommended: ownRecommend.index }), seen: blockerSeen(own) })
    }
    // GitHub #54: a feature review found a feature wrong after the human accepted its partial coverage.
    if (Number(chain.reviewDisputesPending ?? 0) > 0) {
      for (const dispute of detailOf()?.reviewDisputes ?? []) {
        add(id, 'review-dispute', `${dispute.featureId}:${textKey(dispute.findings ?? '')}`, `评审认为 ${dispute.featureId} ${dispute.verdict === 'missing' ? '缺失' : '不符'}，但你已接受它的部分覆盖：\n${String(dispute.findings ?? '').slice(0, 600)}\n重开就交回去改；维持就按你的接受算通过`, { type: 'review-dispute', featureId: dispute.featureId })
      }
    }
    // GitHub #98: rulings sessions made on their own: one card, rewritten as the list changes; nobody waits for it.
    if (Number(chain.rulingsPending ?? 0) > 0 && chain.status !== 'done' && chain.status !== 'failed') {
      const rulings = pendingRulings(detailOf())
      if (rulings.length > 0) {
        const visible = rulings.filter(ruling => ruling.userVisible === true).length
        add(id, 'rulings', textKey(rulings.map(ruling => `${ruling.id}:${ruling.at}:${ruling.summary}`).join('\n')), `${rulings.length} 条待确认裁定${visible > 0 ? `（${visible} 条改变用户可见行为）` : ''}，会话按推荐先做了，不挡进度：\n${listed(rulings.map(rulingLine))}\n确认列出的这些，或填编号和说明推翻（说明发给链头返工）`, { type: 'rulings', ids: rulings.slice(0, LIST_MAX).map(ruling => ruling.id), pending: rulings.map(ruling => ruling.id) })
      }
    }
    // GitHub #62: the workspace's .relay/defaults.json waits for the human before the list is frozen.
    if (chain.projectDefaultsPending != null) add(id, 'project-defaults', textKey(JSON.stringify(chain.projectDefaultsPending)), defaultsText(chain.projectDefaultsPending), { type: 'project-defaults' })
    // GitHub #104: design documents named without a baseline hold the freeze; the origin documents' requirements the baseline lacks.
    if (chain.noBaselinePending != null) add(id, 'no-baseline', textKey(chain.noBaselinePending.documents.join('\n')), `目标或 SPEC.md 点名了 ${chain.noBaselinePending.documents.join('、')}，但这条链没带来源基线：功能清单只会按会话自己的转述验收，文档里有、清单没有的要求没有关卡能发现。\n确认不带基线后清单才冻结（之前会话仍可做不需要冻结清单的事）。要带基线：让会话先写基线，再用 relay_start sources 重新开链。`, { type: 'no-baseline', seen: JSON.stringify(chain.noBaselinePending.documents ?? []) })
    if (chain.originGapsPending != null) add(id, 'origin-gaps', textKey(JSON.stringify(chain.originGapsPending.items)), `来源文档里有、基线没收的要求 ${chain.originGapsPending.items.length + (chain.originGapsPending.more ?? 0)} 条：\n${listed(chain.originGapsPending.items.map(originGapText))}${chain.originGapsPending.more > 0 ? `\n……另有 ${chain.originGapsPending.more} 条` : ''}\n交给链头纳入 = 让它补进基线并映射到功能（或写理由排除）；不纳入 = 记进 decisions.md，本链不做`, { type: 'origin-gaps', seen: JSON.stringify(chain.originGapsPending.items ?? []) })
    // GitHub #56: a session paused its own chain: why, and a resume button.
    if (chain.status === 'paused' && chain.pausedBy === 'session') add(id, 'session-pause', textKey(chain.pauseReason ?? ''), `链头自己暂停了这条链：${chain.pauseReason ?? '（没写原因）'}\n处理好后按「继续」`, { type: 'resume' })
    // The text holds no running count: the card stays pressable from handoff to handoff; reaching the cap is a new item.
    if (handoffLimitNear(chain)) {
      const reached = chain.pausedBy === 'handoff-limit'
      add(id, 'handoff-limit', `${reached ? 'reached' : 'near'}:${chain.maxHandoffs ?? 0}`, reached ? `交接次数已到上限 ${chain.maxHandoffs ?? 0} 次，链已暂停` : `交接次数快到上限 ${chain.maxHandoffs ?? 0} 次`, { type: 'raise-handoff-limit', to: Number(chain.maxHandoffs ?? 0) + 5 })
    }
    const error = errorOf(chain)
    // GitHub #43: an independent review could not open its session (same text as the pane's reviewFaultText).
    if (chain.reviewFault != null) {
      const fault = chain.reviewFault
      const what = String(fault.what ?? '').replace(/^the mapping review$/, '映射评审').replace(/^the review of (\S+)$/, '$1 的功能评审')
      add(id, 'review-fault', textKey(`${fault.what}|${fault.reason}`), `${what || '独立评审'}没有运行${Number(fault.count ?? 1) > 1 ? `（已 ${fault.count} 次）` : ''}：${fault.reason}${fault.install === true ? '。多半是插件安装损坏，重装插件后评审才会跑' : ''}`)
    }
    // A write that failed and was only logged (a full disk): what it lost is written nowhere else.
    if (chain.writeFault != null) add(id, 'write-fault', textKey(chain.writeFault.at), writeFaultText(chain.writeFault), { type: 'dismiss-write-fault' })
    if (error !== null && !(chain.status === 'paused' && chain.pausedBy === 'review-failed')) add(id, 'error', textKey(error), error)
  }
  return items
}

/**
 * Tell about each new waiting item once; say when one is gone. What was told survives a restart in `<home>/notified.json`.
 * @param {{ home: string, scan: () => Array<object>, onNew: (item: object) => Promise<object|void>|void, onAgain?: (item: object, kept: object) => Promise<object|null>|null, onGone: (key: string, kept: object) => void, onReplace?: (item: object, kept: object) => Promise<object|void>, warn: (text: string) => void, info?: (text: string) => void }} options -
 *   `onNew` may resolve to what to keep for the item (a card's message id); `onAgain` is asked at every scan about an item
 *   told before and may resolve to more to keep (a card sent late); `onGone` gets what was kept.
 * @returns {{ run: () => void, items: () => Map<string, object>, scanned: () => boolean }} run scans now; items are the ones waiting at the last
 *   scan; scanned says whether a scan has run.
 */
export function createInboxWatch({ home, scan, onNew, onAgain = () => null, onGone, onReplace, warn, info = () => {} }) {
  const path = join(home, 'notified.json')
  /** @type {Map<string, object>} key → what was kept when it was told */
  let told = new Map()
  try {
    if (existsSync(path)) told = new Map(Object.entries(JSON.parse(readFileSync(path, 'utf8'))))
  } catch (error) {
    warn(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}; every waiting item is told again`)
  }
  let current = new Map()
  /** Keys whose `onNew` / `onAgain` has not settled yet. */
  const busy = new Set()
  let primed = existsSync(path)
  const save = () => {
    try { writeFileSync(`${path}.tmp`, `${JSON.stringify(Object.fromEntries(told), null, 2)}\n`); renameSync(`${path}.tmp`, path) } catch (error) { warn(`cannot write ${path}: ${error instanceof Error ? error.message : String(error)}`) }
  }
  let ran = false
  return {
    items: () => current,
    scanned: () => ran,
    run() {
      let found
      try {
        found = scan()
      } catch (error) {
        warn(`inbox scan failed: ${error instanceof Error ? error.message : String(error)}`)
        return
      }
      current = new Map(found.map(item => [item.key, item]))
      ran = true
      let changed = !primed
      primed = true
      // GitHub #68: a list that grew or shrank (the commands, the partial coverage of a chain) is the same to-do; its card
      // is rewritten in place by the item that replaces it, not settled and sent again.
      const replaced = new Map()
      for (const [key, kept] of told) {
        if (current.has(key)) continue
        told.delete(key)
        changed = true
        const [kind, chainId] = key.split(':')
        // 0.2.143: an older version told each proposed command on a card of its own: the list takes over one of them, the rest are settled.
        if (REWRITTEN.has(kind) && !busy.has(key) && !replaced.has(`${kind}:${chainId}`)) { replaced.set(`${kind}:${chainId}`, [key, kept]); continue }
        info(`inbox: gone ${key}`)
        try { onGone(key, kept) } catch (error) { warn(`inbox: ${key} gone, but: ${error instanceof Error ? error.message : String(error)}`) }
      }
      const keep = (key, work) => {
        busy.add(key)
        Promise.resolve()
          .then(work)
          .then((kept) => {
            if (kept == null) return
            // The item went while this was on its way: what was kept (a card just sent) is settled like any gone item's.
            if (!told.has(key)) { onGone(key, kept); return }
            // Nothing new to keep (a notice still off while its switch is): the file is not written again at every scan.
            const before = told.get(key)
            if (Object.entries(kept).every(([name, value]) => before[name] === value)) return
            told.set(key, { ...before, ...kept })
            save()
          })
          .catch(error => warn(`inbox: telling ${key} failed: ${error instanceof Error ? error.message : String(error)}`))
          .finally(() => busy.delete(key))
      }
      let fresh = 0
      for (const item of found) {
        if (busy.has(item.key)) continue
        if (told.has(item.key)) {
          const kept = told.get(item.key)
          let again = null
          try { again = onAgain(item, kept) } catch (error) { warn(`inbox: ${item.key}: ${error instanceof Error ? error.message : String(error)}`) }
          if (again != null) keep(item.key, () => again)
          continue
        }
        const before = replaced.get(`${item.kind}:${item.chainId}`)
        if (before !== undefined && typeof onReplace === 'function') {
          replaced.delete(`${item.kind}:${item.chainId}`)
          told.set(item.key, { at: new Date().toISOString() })
          changed = true
          info(`inbox: ${before[0]} is now ${item.key}`)
          keep(item.key, () => onReplace(item, before[1]))
          continue
        }
        if (fresh >= NEW_PER_SCAN) continue
        fresh += 1
        told.set(item.key, { at: new Date().toISOString() })
        changed = true
        info(`inbox: new ${item.key}`)
        keep(item.key, () => onNew(item))
      }
      for (const [key, kept] of replaced.values()) {
        info(`inbox: gone ${key}`)
        try { onGone(key, kept) } catch (error) { warn(`inbox: ${key} gone, but: ${error instanceof Error ? error.message : String(error)}`) }
      }
      if (changed) save()
    },
  }
}
