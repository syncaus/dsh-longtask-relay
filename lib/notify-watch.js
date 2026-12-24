/**
 * DSH-native attention notifications.
 *
 * The Web/Desktop panel already shows every waiting item. For people away from
 * the app, the same items can go out through a webhook or a local command.
 * State lives in `<DSH_HOME>/longtask-relay/notified.json` so a Host restart
 * does not resend items that were already delivered.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createNotifier } from './notify.js'

const SCAN_MS = 15_000
const NEW_PER_SCAN = 10

const clip = (text, max = 600) => {
  const value = String(text ?? '')
  return value.length > max ? `${value.slice(0, max)}…` : value
}
const textKey = text => createHash('sha256').update(String(text)).digest('hex').slice(0, 8)
const shortId = id => String(id ?? '').replace(/^chain-/, '').slice(0, 8)

/** Remove credentials and authorization headers from notification text. */
function redact(text) {
  return String(text ?? '')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]')
    .replace(/([?&](?:token|key|secret|access_token|password)=)[^&\s]+/gi, '$1[redacted]')
    .replace(/\b(?:sk|ghp|gho|xox[baprs])[-_][A-Za-z0-9_-]{10,}\b/g, '[redacted]')
}

/**
 * Collect what each live chain currently waits for a human to do.
 * @param {import('./engine.js').RelayEngine} engine - relay engine.
 * @returns {Array<{key: string, kind: string, chainId: string, title: string, text: string}>} items.
 */
export function attentionItems(engine) {
  const items = []
  const add = (chain, kind, text, title) => {
    const key = `${kind}:${chain.chainId}:${textKey(text)}`
    items.push({ key, kind, chainId: chain.chainId, title: `${title} · ${clip(chain.title ?? shortId(chain.chainId), 80)}`, text: clip(redact(text)) })
  }
  let chains = []
  try {
    chains = engine.status()
  } catch (error) {
    engine.warn(`notification scan could not read chains: ${error instanceof Error ? error.message : String(error)}`)
    return []
  }
  for (const chain of chains) {
    if (chain.truthMissing) continue
    const title = chain.title ?? shortId(chain.chainId)
    if (chain.tamper) {
      add(chain, 'tamper', `链 ${title}（${shortId(chain.chainId)}）的真理源在插件外被改动，等待你在接力面板选择「恢复封存版本」或填写理由「采纳磁盘改动」。`, '真理源被改动')
    }
    const blocker = chain.blocker
    if (blocker !== null && blocker !== undefined) {
      const head = `链 ${title}（${shortId(chain.chainId)}）`
      if (typeof blocker.userWords === 'string' && blocker.userWords.length > 0) {
        add(chain, 'user-words', `${head}\n${blocker.action ?? ''}\n需要用户原话：${blocker.userWords}\n在对应会话里由本人原话回复，或在接力面板发送并核对全文；按钮选择不等于授权。`, '需要你亲口回复')
      } else if (blocker.kind === 'external' || blocker.kind === 'decision') {
        const recommendedIndex = Number.isInteger(blocker.recommend?.index) ? blocker.recommend.index
          : Number.isInteger(blocker.recommend?.option) ? blocker.recommend.option - 1 : -1
        const options = Array.isArray(blocker.options) && blocker.options.length > 0
          ? `\n选项：${blocker.options.map((option, index) => `${index + 1}. ${typeof option === 'string' ? option : option.label}${recommendedIndex === index ? '（推荐）' : ''}`).join('；')}${blocker.recommend?.why ? `\n推荐理由：${blocker.recommend.why}` : ''}`
          : ''
        add(chain, 'blocker', `${head}\n${blocker.action ?? ''}${options}`, blocker.kind === 'external' ? '需要你处理' : '等待你决策')
      }
    }
    if (chain.status === 'awaiting_acceptance') {
      add(chain, 'accept', `链 ${title}（${shortId(chain.chainId)}）已完成验证和独立评审，等待你在接力面板「确认完成」或填写理由「驳回」。`, '等待验收')
    }
    if (chain.reviewFault) {
      add(chain, 'review-fault', `链 ${title}（${shortId(chain.chainId)}）的独立评审未能运行：${chain.reviewFault.reason ?? ''}。修正后可在接力面板「重新审查」。`, '评审没有运行')
    }
    if (chain.writeFault) {
      const fault = chain.writeFault
      add(chain, 'write-fault', `链 ${title}（${shortId(chain.chainId)}）写盘失败 ${fault.count ?? 1} 次，没保存下来的有：${(fault.whats ?? []).join('、')}。最近一次：${fault.reason ?? ''}。看过后在接力面板点「知道了」清除提示。`, '写盘失败')
    }
    if (chain.status === 'paused' && chain.pausedBy === 'session') {
      add(chain, 'resume', `链 ${title}（${shortId(chain.chainId)}）被会话暂停：${chain.pauseReason ?? ''}。在接力面板确认「继续」后才会恢复自动交接。`, '会话已暂停，等待恢复')
    }
    if (chain.pausedBy === 'handoff-limit') {
      add(chain, 'handoff-limit', `链 ${title}（${shortId(chain.chainId)}）已到交接上限 ${chain.maxHandoffs ?? 0} 次。在接力面板调高上限后继续。`, '交接次数到上限')
    }
    if (chain.commandsPending > 0) {
      let commands = []
      try {
        const detail = engine.detail(chain.chainId)
        commands = (detail.commands ?? []).filter(entry => !entry.approved && !entry.deferred).map(entry => entry.command)
      } catch { /* the count in status is enough */ }
      add(chain, 'commands', `链 ${title}（${shortId(chain.chainId)}）有 ${chain.commandsPending} 条验证命令等待批准：\n${commands.slice(0, 8).map(command => `- ${clip(command, 240)}`).join('\n') || '（打开接力面板查看）'}\n批准后可立即在本机执行，请核对命令和脚本。`, '验证命令待批准')
    }
    if (chain.verifyProposalsPending > 0) add(chain, 'verify-proposal', `链 ${title}（${shortId(chain.chainId)}）有 ${chain.verifyProposalsPending} 条验证命令修改提案等待批准。`, '验证命令提案')
    if (chain.sourceReleasesPending > 0) add(chain, 'source-release', `链 ${title}（${shortId(chain.chainId)}）有 ${chain.sourceReleasesPending} 条来源移出提案等待决定。`, '来源移除提案')
    if (chain.reviewDisputesPending > 0) add(chain, 'review-dispute', `链 ${title}（${shortId(chain.chainId)}）有 ${chain.reviewDisputesPending} 条评审与已接受覆盖的分歧等待决定。`, '评审争议')
    if (chain.rulingsPendingUserVisible > 0) add(chain, 'rulings', `链 ${title}（${shortId(chain.chainId)}）有 ${chain.rulingsPendingUserVisible} 条影响用户可见行为的裁定等待确认或推翻。`, '待确认裁定')
    if (chain.projectDefaultsPending) add(chain, 'project-defaults', `链 ${title}（${shortId(chain.chainId)}）读取到工作区项目默认文件 ${chain.projectDefaultsPending.file}，等待你批准或忽略后才会冻结清单。`, '项目默认文件待批准')
    if (chain.noBaselinePending) add(chain, 'no-baseline', `链 ${title}（${shortId(chain.chainId)}）点名了设计文档（${(chain.noBaselinePending.documents ?? []).join('、')}）但没有来源基线。确认不带基线，或先补基线，清单才能冻结。`, '没有来源基线')
    if (chain.originGapsPending && (chain.originGapsPending.items?.length ?? 0) > 0) add(chain, 'origin-gaps', `链 ${title}（${shortId(chain.chainId)}）发现来源文档里未被基线收录的需求 ${chain.originGapsPending.items.length} 条${chain.originGapsPending.more > 0 ? `（另有 ${chain.originGapsPending.more} 条）` : ''}，等待你决定交给链头纳入还是写明理由不纳入。`, '来源文档有遗漏需求')
    if (chain.launchPending) add(chain, 'launch', `链 ${title}（${shortId(chain.chainId)}）的集群方案已提出，等待你确认启动或修订分组。`, '集群方案待启动')
    if (Array.isArray(chain.waitingOn) && chain.waitingOn.includes('coverage')) {
      add(chain, 'coverage', `链 ${title}（${shortId(chain.chainId)}）有部分覆盖/冒烟覆盖的已通过功能等待确认接受。`, '部分验证待接受')
    }
  }
  return items
}

/**
 * Scan and notify. Returns a disposer.
 * @param {object} ctx - plugin context.
 * @param {import('./engine.js').RelayEngine} engine - relay engine.
 * @param {string} home - relay host home (where notified.json lives).
 * @returns {() => void} stop function.
 */
export function startNotificationWatch(ctx, engine, home) {
  const enabled = () => engine.config.notifyEnabled !== false
    && ((engine.config.notifyWebhook ?? '') !== '' || (engine.config.notifyCommand ?? '') !== '')
  const notifier = createNotifier({
    config: () => engine.config,
    warn: message => engine.warn(message),
    info: () => {},
  })
  const path = join(home, 'notified.json')
  /** @type {Map<string, {at: string, kind: string}>} */
  let told = new Map()
  const load = () => {
    try {
      if (existsSync(path)) told = new Map(Object.entries(JSON.parse(readFileSync(path, 'utf8'))))
    } catch (error) {
      engine.warn(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const save = () => {
    try {
      mkdirSync(home, { recursive: true })
      writeFileSync(`${path}.tmp`, `${JSON.stringify(Object.fromEntries(told), null, 2)}\n`)
      renameSync(`${path}.tmp`, path)
    } catch (error) {
      engine.warn(`cannot save notification state: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  load()
  let timer
  let running = false
  let disposed = false
  // Review of 1.15.0 (H15, V06c): one DSH on this computer tells; another DSH on the same data takes over once it is
  // gone, from the state it left.
  const duty = `notify-${createHash('sha256').update(resolve(home)).digest('hex').slice(0, 12)}`
  let onDuty = false
  const scan = async () => {
    if (disposed || running || !enabled()) return
    const held = engine.claims.claim(duty)
    if (held && !onDuty) load()
    onDuty = held
    if (!held) return
    running = true
    try {
      const items = attentionItems(engine)
      const present = new Set(items.map(item => item.key))
      let changed = false
      // Items that no longer wait are forgotten, so a later recurrence is told again.
      for (const key of [...told.keys()]) {
        if (!present.has(key)) {
          told.delete(key)
          changed = true
        }
      }
      let fresh = 0
      for (const item of items) {
        if (told.has(item.key)) continue
        if (fresh >= NEW_PER_SCAN) break
        fresh += 1
        const outcome = await notifier.deliver(item)
        if (outcome === 'sent' || outcome === 'held') {
          told.set(item.key, { at: new Date().toISOString(), kind: item.kind })
          changed = true
        }
        if (!enabled()) break
      }
      if (changed) save()
    } catch (error) {
      engine.warn(`notification scan failed: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      running = false
    }
  }
  const scheduleSoon = () => {
    if (disposed) return
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => { timer = undefined; void scan() }, 1200)
    timer.unref?.()
  }
  const interval = setInterval(() => { void scan() }, SCAN_MS)
  interval.unref?.()
  const initial = setTimeout(() => { void scan() }, 2500)
  initial.unref?.()
  const oldNotice = engine.onNotice
  engine.onNotice = () => scheduleSoon()
  return () => {
    disposed = true
    clearInterval(interval)
    clearTimeout(initial)
    if (timer !== undefined) clearTimeout(timer)
    engine.onNotice = oldNotice
    engine.claims.release(duty)
  }
}
