/**
 * Turn a Feishu card button press into the same RelayRemote operations the
 * in-app panel uses. Authority was already checked by lib/feishu.js (host id,
 * approver open_id, current item snapshot and card buttons).
 */
import { parseOverturn, pickProposals } from './inbox.js'

/**
 * @param {import('./remote.js').RelayRemote} remote - relay Remote service.
 * @param {object} item - current inbox item the card showed.
 * @param {string} act - button action.
 * @param {{ reason?: string, by?: string }} [extra] - form text and approver id.
 * @returns {Promise<string>} user-visible outcome.
 */
export async function actOnCard(remote, item, act, { reason = '', by = '' } = {}) {
  const action = item.action
  const chainId = item.chainId
  const run = value => Promise.resolve(value)
  switch (action?.type) {
    case 'accept':
      if (act === 'reject') {
        await run(remote.rejectChain(chainId, reason))
        return '已驳回'
      }
      await run(remote.acceptChain(chainId, action.seen))
      return '已验收'
    case 'restart-review':
      await run(remote.restartReview(chainId))
      return '已重新开评审'
    case 'launch':
      await run(remote.launchCluster(chainId, undefined, action.seen))
      return '已按计划启动'
    case 'approve-commands':
      await run(remote.approveCommands(chainId, action.commands, action.refs))
      return `已批准 ${action.commands.length} 条命令`
    case 'verify-proposal':
      await run(remote.decideVerifyProposal(chainId, action.featureId, act === 'approve', action.seen ?? action.command))
      return act === 'approve' ? '已批准' : '已拒绝'
    case 'verify-proposals': {
      const items = Array.isArray(action.items) ? action.items : []
      if (items.length === 0) throw new Error('这张卡片没有列出可处理的验证命令提案')
      if (act === 'approve-all') {
        await run(remote.approveVerifyProposals(chainId, items.map(entry => ({ id: entry.id, seen: entry.command }))))
        return `已批准 ${items.length} 条：${items.map(entry => entry.label).join('、')}`
      }
      if (act !== 'deny-some' && act !== 'deny' && act !== 'approve') throw new Error(`未知操作 ${act}`)
      if (act === 'approve' || act === 'deny') {
        // 旧版卡片（整组批准/拒绝）仍可按原样处理。
        await run(remote.decideVerifyProposals(chainId, items, act === 'approve'))
        return act === 'approve' ? `已批准 ${items.length} 条提案` : `已拒绝 ${items.length} 条提案`
      }
      const denied = pickProposals(reason, items)
      if (denied === null) throw new Error(`要写卡片上列出的编号，用空格分开：${items.map(entry => entry.label).join(' ')}`)
      for (const entry of denied) await run(remote.decideVerifyProposal(chainId, entry.id, false, entry.command))
      return `已拒绝 ${denied.map(entry => entry.label).join('、')}${denied.length < items.length ? '，其余的另发一张卡' : ''}`
    }
    case 'user-words': {
      const text = act === 'say-as-is' ? action.words : reason
      await run(remote.sayToSession(chainId, action.sessionId ?? null, text, `feishu:${by}`, action.seen, action.target))
      return act === 'say-as-is' ? '已把这句话原样发进会话' : '已把你的原话发进会话'
    }
    case 'source-release':
      await run(remote.decideSourceRelease(chainId, action.key, act === 'approve'))
      return act === 'approve' ? '已移出' : '已保留'
    case 'confirm-sources':
      await run(remote.confirmSources(chainId, action.seen))
      return '已确认'
    case 'accept-coverage': {
      // M32: only the features the card lists (not every partial one, not one still under review).
      const listed = Array.isArray(action.features) ? action.features.filter(id => typeof id === 'string') : []
      if (listed.length === 0) throw new Error('这张卡片没有列出要接受的功能，去面板看')
      const done = await run(remote.acceptCoverageMany(chainId, listed))
      const accepted = Number(done?.accepted ?? listed.length)
      return accepted === listed.length ? `已接受列出的 ${accepted} 个功能的部分覆盖` : `接受了 ${accepted} 个；其余 ${listed.length - accepted} 个已被删除、已接受或不再是部分覆盖，没有动`
    }
    case 'clear-blocker':
      await run(remote.clearBlocker(chainId, reason, action.sessionId, action.seen))
      return reason ? '已清除阻塞，并把说明转告会话' : '已清除阻塞'
    case 'answer-blocker': {
      const choice = Number(/^choose:(\d+)$/.exec(act)?.[1] ?? NaN)
      const picked = await run(remote.answerBlocker(chainId, action.sessionId ?? null, choice, action.seen))
      return `已选 ${['①', '②', '③', '④'][choice] ?? choice + 1}：${picked.option}${picked.told ? '' : '（会话不在线，已记进 decisions.md，下一棒会读到）'}`
    }
    case 'answer-question': {
      const choice = /^choose:(\d+)$/.exec(act)
      if (choice === null && act !== 'answer') throw new Error(`未知操作 ${act}`)
      const done = await run(remote.answerQuestion(chainId, action.id, choice === null ? null : Number(choice[1]), reason))
      return choice === null ? '回答已发回链头' : `已选 ${['①', '②', '③', '④'][Number(choice[1])] ?? Number(choice[1]) + 1}：${done.answer.answers[0].selected[0]}，已发回链头`
    }
    case 'resume':
      await run(remote.setPaused(chainId, false))
      return '已继续'
    case 'project-defaults':
      await run(remote.decideProjectDefaults(chainId, act === 'approve'))
      return act === 'approve' ? '已批准' : '这条链不用'
    case 'no-baseline':
      await run(remote.confirmNoBaseline(chainId, action.seen))
      return '已确认不带基线'
    case 'origin-gaps':
      await run(remote.decideOriginGaps(chainId, act === 'hand', reason, action.seen))
      return act === 'hand' ? '已交给链头' : '已记为不纳入'
    case 'review-dispute':
      await run(remote.decideReviewDispute(chainId, action.featureId, act === 'reopen'))
      return act === 'reopen' ? '已重开' : '已维持'
    case 'rulings': {
      if (act === 'confirm') {
        const done = await run(remote.decideRulings(chainId, action.ids, true, undefined, `feishu:${by}`))
        return `已确认 ${done.decided.length} 条裁定`
      }
      if (action.confirmOnly === true) throw new Error('链已结束，裁定只能确认')
      const parsed = parseOverturn(reason, action.pending ?? action.ids)
      if (parsed === null) throw new Error('要先写待确认的编号（空格分开），再写说明')
      const done = await run(remote.decideRulings(chainId, parsed.ids, false, parsed.note, `feishu:${by}`))
      return `已推翻 ${done.decided.join('、')}${done.told ? '，说明已发给链头' : '，链头不在线，等它回来补发'}`
    }
    case 'raise-handoff-limit':
      await run(remote.raiseHandoffLimit(chainId, action.to))
      return `交接上限改为 ${action.to}`
    case 'open-head':
      await run(remote.openHead(chainId))
      return '已在后台打开链头会话'
    case 'resume-goal': {
      const resumed = await run(remote.resumeGoal(chainId, action.sessionId))
      return `已恢复目标并继续${resumed?.maxGoalRounds ? `（轮数上限 ${resumed.maxGoalRounds}）` : ''}`
    }
    case 'delete-chain':
      await run(remote.deleteChain(chainId))
      return '已删除这条链'
    case 'retry-review':
      await run(remote.retryReview(chainId, action.what))
      return '已重开评审'
    case 'raise-budget':
      await run(remote.raiseBudget(action.field, action.to))
      return `${action.field} 已调到 ${action.to}`
    case 'planning-note': {
      const done = await run(remote.answerPlanning(chainId, reason))
      return reason ? `已清掉，答复${done.told ? '已发给链头' : '等链头回来再发'}` : '已清掉'
    }
    case 'dismiss-write-fault':
      await run(remote.dismissWriteFault(chainId))
      return '已清除写盘失败的提示'
    case 'dismiss-review-model':
      await run(remote.dismissReviewModelFault(chainId))
      return '已清除评审模型的提示'
    case 'dismiss-aftercare':
      await run(remote.dismissAftercare(chainId, action.level))
      return action.level === 'deep' ? '已清除深度审查的提示' : action.level === 'walk' ? '已清除交付走查的提示' : '已清除复盘会话的提示'
    default:
      throw new Error(`unknown action ${action?.type}`)
  }
}
