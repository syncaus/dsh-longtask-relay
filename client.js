/**
 * Browser half: the relay monitoring panel, the single session task tab,
 * the plugin page configuration card, and the conversation reminder bubble.
 *
 * Registered as a lazy module factory, so React comes from the harness module
 * table and no build step is involved. Data comes from the Host `relay` Remote
 * namespace through the existing `/api` RPC channel; nothing here reads files
 * or another plugin's DOM.
 *
 * The three surfaces are three scopes of the same data:
 * - the panel (`main` slot) lists every chain and shows one chain in full;
 * - the "任务" session tab shows where one session stands, what it owns, and
 *   the child sessions it delegated to.
 * Each tab links back to its chain in the panel, and the panel opens any
 * session, so a reader can move between the scopes without losing the chain.
 *
 * Colours, radii, and type sizes come from the host's `--dsw-alias-*` tokens,
 * so the pages follow the host theme. Component styles render as one `<style>`
 * element so unmounting removes them.
 */
window.__ModuleLoader__.load({
  id: 'dsh-longtask-relay',
  factory(require) {
    const React = require('react')
    const DSH_ICONS = require('@deepseek-ai/dsh-client-ui-primitives/client')
    /** The plugin's own relay logo (kept hand-drawn; all other glyphs come from the official library). */
    const RP_LOGO_SHAPES = [['rect', { x: 2.67, y: 9.33, width: 4.45, height: 4.45, rx: 1.33, strokeWidth: 1.05 }], ['rect', { x: 8.89, y: 2.22, width: 4.45, height: 4.45, rx: 1.33, strokeWidth: 1.05 }], ['path', { d: 'M4.89 9.33V7.65C4.89 5.87 5.95 4.45 7.73 4.45H8.33', strokeWidth: 1.2 }], ['path', { d: 'M8.2 3.07 9.73 4.45 8.2 5.82', strokeWidth: 1.05 }]]
    /** Relay panel glyph names mapped to the official DSH icon components. */
    const RP_ICON_NAMES = Object.freeze({
      overview: 'IconGaugeOutlineRegular',
      bolt: 'IconPlayOutlineRegular',
      layers: 'IconLayersOutlineRegular',
      inbox: 'IconMailUnreadOutlineRegular',
      sliders: 'IconSettingsOutlineRegular',
      trash: 'IconTrashOutlineRegular',
      chevD: 'IconChevronDownOutlineRegular',
      chevR: 'IconChevronRightOutlineRegular',
      check: 'IconCheckOutlineRegular',
      x: 'IconCloseOutlineRegular',
      alert: 'IconWarningTriangleOutlineRegular',
      info: 'IconInfoOutlineRegular',
      search: 'IconSearchOutlineRegular',
      pause: 'IconPauseOutlineRegular',
      play: 'IconPlayOutlineRegular',
      more: 'IconEllipsisOutlineRegular',
      chat: 'IconNewChatOutlineRegular',
      clock: 'IconClockOutlineRegular',
      doc: 'IconCopyOutlineRegular',
      chart: 'IconChecklistOutlineRegular',
      history: 'IconClockOutlineRegular',
      clipboard: 'IconPlanOutlineRegular',
      fileText: 'IconDeliverDocRegular',
      flag: 'IconPinOutlineRegular',
      shield: 'IconShieldOutlineRegular',
      log: 'IconFlatListOutlineRegular',
      handoff: 'IconBranchOutlineRegular',
      limit: 'IconRightUpOutlineRegular',
      refresh: 'IconRefreshOutlineRegular',
    })
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const POLL_MS = 5000
    /**
     * Version shown when the Host's update check has no answer yet or cannot
     * read the manifest (for example a long-running Host whose linked package
     * directory was renamed by a release). Must match package.json; the boot
     * test checks that.
     */
const PLUGIN_VERSION = '1.17.19'
    /** GitHub #124 5.4: a blocker as the panel shows it; a press sends this, so one drawn for another question is refused. */
    const blockerSeen = blocker => JSON.stringify([blocker?.kind ?? null, blocker?.action ?? null, blocker?.options ?? null, blocker?.userWords ?? null])
    /** Render an estimated amount given in integer nano-CNY (1e-9 CNY) as yuan with two decimals. */
    const formatCny = nano => `¥${(nano / 1e9).toFixed(2)}`

    const STRINGS = {
      panel: '长任务接力',
      refresh: '刷新',
      updateNow: '更新到 v{version}',
      updating: '更新中…',
      updateDone: '已更新，正在重载…',
      updateManual: '已更新（旧提交 {commit}），请到插件页重载一次',
      updateDirty: '工作区有未提交改动，先提交再更新',
      updateFailed: '更新失败',
      updateFailedWhy: '更新失败：{reason}',
      updateUpToDate: '已是最新，不用重载',
      updateRestart: '已拉取新代码（旧提交 {commit}），这个宿主不能热重载，重启 DSH 后生效',
      updateReloadFailed: '已拉取新代码，但重载失败：{reason}。旧提交是 {commit}；要回退，运行 git -C "{root}" reset --hard {commit}，再到插件页启用一次',
      updateForeign: '插件放在另一个 git 项目（{root}）里，「更新」不会去拉那个项目。请在插件页重新安装新版本，或把插件目录换成插件自己的 git 克隆',
      updateIncompatible: '新版本 {version} 要求 DSH {requires}，现在是 {runtime}，装上会加载不了，所以没有更新。升级 DSH 后再更新插件',
      updateHint: '从 git 上游拉取最新提交',
      updateBanner: '插件有新版本 v{latest}（当前 v{current}），更新后会自动重载',
      checkingUpdate: '检查更新…',
      copy: '复制',
      copied: '已复制',
      statActive: '进行中',
      statDone: '已完成',
      statSessions: '会话',
      statHandoffs: '交接',
      statChains: '任务链',
      statPaused: '已停止',
      statProgress: '功能进度',
      statContext: '最高上下文',
      statContextSub: '各会话的峰值',
      statBlocked: '被阻塞',
      statAttention: '待处理',
      statRunning: '运行中',
      jobChip: '后台作业 {n}',
      jobNote: '链头这一轮已经结束，但它起的后台作业还在跑：{labels}。这不是空闲，作业结束或你去看它的输出都行。',
      stallChip: '{n} 分钟无进展',
      stallNote: '链头在运行，但这条链已经 {n} 分钟既没更新真理源、也没有任何动作：可能卡在一条长命令或后台作业里。打开会话看它当前在等什么，必要时暂停这条链。',
      conflictChip: '跨链冲突',
      conflictNote: '这条链和「{title}」都在改这些路径：{paths}。先暂停其中一条链，别让两个会话同时改同一批文件。',
      chains: '任务链',
      filterEmpty: '这个筛选下没有内容',
      loading: '加载中…',
      failed: '读取失败',
      selectChain: '从列表选择一条链',
      selectChainBody: '这里显示它的接力轨道、功能清单、真理源文档和审计记录。',
      loadingDetail: '正在读取这条链的详情…',
      objective: '目标',
      progress: '进度',
      sessions: '会话',
      features: '功能清单',
      handoff: '交接说明',
      pause: '暂停',
      resume: '恢复',
      confirmHandoff: '确认交接',
      cancel: '取消',
      none: '无',
      pressure: '上下文',
      peak: '峰值',
      compactions: '压缩',
      contextMix: '构成 系统 {system} / 工具 {tools} / 消息 {messages}',
      partialCoverage: '部分验证',
      acceptedByHuman: '人工接受',
      acceptedByReview: '评审接受',
      acceptCoverage: '接受',
      revokeCoverage: '撤销接受',
      raiseHandoffHint: '把这条链的交接次数上限提高 8 次；上限在链启动时确定，随时可以调高',
      launchTitle: '启动方案',
      launchPlanning: '主会话正在规划：谈需求、交计划、写 SPEC.md 和 PLAN.md。计划批准后它会提交启动方案，由你在这里确认。',
      launchSessions: '个并行会话',
      launchShared: '共用目录',
      launchWorktree: 'worktree',
      launchWorktreeNote: '本期不开会话，由主会话顺序执行',
      launchKept: '留给主会话',
      launchNewGroup: '新建一组',
      launchByHuman: '人工调整',
      launchGo: '启动',
      launchConfirm: '确认启动',
      launchNote: '会按这些分组开出会话并开始执行',
      launchConfirmAsk: '确认按这份分组启动？',
      launchGroupsUnit: '组',
      launchFeaturesUnit: '个功能',
      launchDockTitle: '启动方案已就绪',
      launchDockNote: '按主会话提交的分组启动。要改分组，请在面板里改完直接在那里启动；也可以在本会话输入 /relay launch。',
      launchDockAdjust: '调整分组',
      launchDockConfirm: '按这份方案开出 {n} 个会话？',
      launchStarting: '正在启动…',
      launchDone: '已启动 {n} 个会话',
      launchFailedGroups: '未启动的组',
      launchLocalNote: '这里的调整只在面板点启动时生效；对话里的启动条用的是已提交的方案',
      launchGroupPicker: '分组',
      launchOverlap: '可能互相覆盖',
      launchUnknown: '没写文件范围',
      launchRefused: '现在不能启动',
      launchCheckFailed: '没能向引擎核对这份分组，稍后自动重试',
      launchPlanChanged: '启动方案已变更，已重新读取分组，请确认后再启动',
      issueCrossGroup: '依赖在另一组，放进同一组才能启动',
      issueMissingDep: '依赖的功能不存在',
      issueBlocker: '有未解除的阻塞，先解除',
      issueNotLoaded: '主会话没有加载，先打开它',
      issuePlanPending: '计划还没批准，先在主会话里批准',
      issueBusy: '这条链正在处理别的操作，稍后再试',
      issueNoPlan: '主会话还没提交启动方案',
      issueDelegated: '功能已经派给别的会话',
      issuePasses: '功能已经通过',
      issueDuplicate: '功能出现在两个组里',
      issueUnknownFeature: '功能不在清单里',
      attnLaunchGo: '去启动',
      launchWaitingTitle: '待启动的组',
      launchWaitingSub: '前置功能通过后自动开会话',
      launchWaitsFor: '等',
      launchWaitsNote: '通过后才开会话',
      paused_manual: '手动暂停',
      paused_blocker: '因阻塞暂停',
      paused_handoff_failed: '交接失败后暂停',
      paused_handoff_limit: '交接次数到顶',
      paused_blocked: '会话报告受阻',
      clearBlocker: '已做完，解除阻塞',
      goalBlockerHint: '这个阻塞来自被阻塞的目标：在对应会话里恢复目标后会自动解除。',
      reclaim: '收回',
      confirmReclaim: '确认收回',
      reclaimNote: '未完成的功能交还主线，子会话会收到停止通知。',
      search: '搜索',
      handoffStale: '交接说明还是上一棒写的，当前会话没有更新过。',
      handoffMissing: '交接说明里没有状态块，交接前会先让会话收尾补写。',
      filterChains: '筛选任务链',
      actionFailed: '操作没有成功',
      dismiss: '知道了',
      configTitle: '长任务接力设置',
      configNote: '修改会写进当前 profile 的 cordis.patch.yml，保存后插件按新配置重载。',
      save: '保存',
      reset: '还原',
      saved: '已保存，插件正在用新配置重载',
      rpFeishuTest: '发送测试卡片',
      rpFeishuTestHint: '按当前已保存的飞书设置发一张测试卡片到飞书会话；没发出去会写明原因',
      readonlyHost: '当前 Host 不能编辑 profile 配置',
      ratioOrder: '收尾比例必须低于强制交接比例',
      zoneWork: '正常工作',
      zoneWrapup: '收尾',
      zoneHandoff: '强制交接',
      tabSession: '任务',
      sessionPositionTitle: '本会话',
      sessionDownstreamTitle: '下游会话',
      sessionNoFeatures: '这个会话目前没有负责的功能。',
      sessionWaitApproval: '等待授权',
      sessionWaitQuestion: '等待回答',
      sessionWaitingYou: '等待你 {n}',
      sessionRetiredGroup: '已退役 {n}',
      noChainTitle: '当前会话不属于任何接力链',
      noChainBody: '从会话里调用 relay_start 开始一条链。',
      deletedChainTitle: '原任务链已删除',
      deletedChainBody: '「{title}」已于 {when} 移入最近删除。会话和目标保留；在面板里恢复后，链仍处于暂停状态。',
      openPanel: '打开长任务接力',
      noChildrenTitle: '还没有派发过子会话',
      noChildrenBody: '用 relay_spawn 把一部分功能交给新的子会话并行执行，这里会显示它们的执行情况。',
      noChildrenNotCurrent: '只有链的当前会话可以派发子会话，本会话已不是当前会话。',
      childrenClusterNote: '这些是集群链上的并行会话，包含前任链头派出的；链头交接后仍由你验收。',
      parentTitle: '上级会话',
      assignedTitle: '我负责的功能',
      mainlineTitle: '主线功能',
      mainlineNote: '没有派发给子会话的功能，由主线会话负责。',
      positionTitle: '我的位置',
      posMainline: '主线会话',
      posChild: '子会话',
      posCurrent: '当前接力会话',
      posSuccessor: '已交接给',
      open: '打开',
      openSession: '打开会话',
      viewInPanel: '在面板中查看',
      viewChain: '查看这条链',
      childCount: '子会话',
      audit: '审计',
      noAudit: '还没有审计记录',
      auditMaxHandoffs: '交接上限',
      unassigned: '未分派',
      rounds: '轮',
      roleLabel: '角色',
      statusLabel: '状态',
      featuresLabel: '功能',
      attention: '需要你处理',
      navAttentionAria: '{n} 项需要你处理',
      relayBubbleApprovalTitle: '任务链正在等待你授权',
      relayBubbleTitle: '任务链需要你处理',
      relayBubbleApprovals: '等待授权 {n}',
      relayBubbleQuestions: '等待回答 {n}',
      relayBubbleWaits: '其他待办 {n}',
      relayBubbleGo: '去处理',
      relayBubbleAll: '查看全部',
      relayBubbleLater: '稍后',
      relayBubbleLaterHint: '暂时收起，出现新事项时再提醒',
      relayBubbleAria: '任务链提醒：{n} 项等待处理',
      attnApproval: '等待审批',
      attnQuestion: '等待回答',
      confirm: '确认',
      status_reviewing: '评审中',
      status_awaiting_acceptance: '待验收',
      paused_review_failed: '评审没能完成',
      tamperTitle: '真理源在插件之外被改动',
      tamperSealDamaged: '封存文件本身损坏、读不出来，坏文件留在 {kept}。{restored}',
      tamperSealRestored: '已换回上一份完好的封存，批准和篡改记录都在。',
      tamperSealLost: '没有完好的副本，这条链的命令批准已丢失，需要重新批准。',
      tamperNote: '下列封存文件被直接改过（模型的文件工具或手工编辑）。这条链已停住，你裁决之前任何写入都会被拒绝。恢复：把封存版本写回磁盘；采纳：把磁盘上的内容当作新的封存版本，需要写明理由。',
      tamperSealed: '封存版本',
      tamperDisk: '磁盘上的版本',
      tamperMissing: '（文件已被删除）',
      tamperRestore: '恢复封存版本',
      tamperAdopt: '采纳磁盘改动',
      tamperReason: '为什么采纳这些改动（必填，写进审计）',
      attnTamper: '真理源被改动',
      commandsTrust: '信任所选命令到本链结束：本链内测试或脚本改动不再重新批准',
      commandsTrusted: '已全链信任',
      commandsMissing: '没有验证命令的功能',
        commandPending: '待批准',
      attnCommands: '验证命令待批准',
      attnCommandsCount: '{count} 条命令',
      attnSources: '来源基线待确认',
      attnDefaults: '项目默认文件待批准',
      attnVerifyProposal: '验证命令改动提议',
      attnSourceRelease: '来源移出提议',
      attnDisputes: '评审与已接受覆盖有分歧',
      attnRulings: '裁定待确认',
      attnWorkerBlocker: '工作会话阻塞',
      sourcesTitle: '来源基线',
      sourcesConfirmNote: '开链时导入的来源基线需要你确认；确认前清单不会冻结。基线之后改动过或排除项变了，也要重新确认。',
      sourcesConfirm: '确认来源基线',
      sourcesExcluded: '本链不做',
      sourcesOriginChanged: '基线生成之后来源文档改过，可能漏了新条目：{path}',
      defaultsTitle: '项目默认文件待批准',
      defaultsNote: '工作区里的 {file} 要你批准才生效（会话也能改它）；批准前清单不会冻结。',
      defaultsApprove: '批准并采用',
      defaultsIgnore: '这条链不用',
      verifyProposalApprove: '批准新命令',
      verifyProposalApproveAll: '批准全部 {count} 条提议',
      verifyProposalDeny: '拒绝',
      sourceReleaseApprove: '批准移出',
      sourceReleaseDeny: '拒绝',
      disputeReopen: '打回重开',
      disputeKeep: '维持通过',
      rulingsConfirm: '确认',
      rulingsConfirmAll: '全部确认',
      answerOption: '选择',
      recommended: '推荐',
      sayWords: '发送原话',
      sayWordsHint: '这项需要你在会话里亲口说。可以在下面原样发送给你的会话：',
      sayWordsPlaceholder: '要发送的原话',
      clearBlockerNote: '解除阻塞并转告会话（可选说明）',
      clearBlockerSend: '解除并转告',
      waiverButton: '豁免一次',
      mergeGroup: '合并到工作区',
      relaunchGroup: '重开这一组',
      queueTitle: '排队的派工',
      queueAside: '等的东西到了就自动开工',
      queuePlace: '第 {n} 位',
      queueUnqueue: '撤回给链头',
      queueFirst: '排到最前',
      queueWaitDependencies: '等 {ids} 通过',
      queueWaitMerge: '等组 {ids} 合进工作区',
      queueWaitBatch: '等 {group} 的上一批做完',
      queueWaitWorker: '等 {group} 正在干的会话做完',
      queueWaitRework: '等链头先处理 {ids}（退回或打回的功能）',
      queueWaitEarlier: '排在 {ids} 后面',
      queueWaitSlot: '等后台会话名额',
      queueBatchesLeft: '还有 {n} 批没开，前一批做完自动开',
      mergeCheckRunning: '{groups} 合进来后正在复验',
      mergeCheckDependencies: '{groups} 合进来后 {files} 变了：在工作区装好依赖，会自动接着复验',
      mergeCheckUncommitted: '{groups} 合进来后的复验在未提交的改动（{files}）上未能确认 {features}：提交或撤掉后自动再验一次',
      mergeCheckApproval: '{groups} 合进来后的复验在等验证命令批准：{commands}（涉及 {features}），批准后自动接着复验',
      holdFeature: '链头先放着：等 {id} 通过',
      holdGroup: '链头先放着：等组 {id} 合进工作区',
      holdShort: '先放着',
      busyStuck: '已占用 {n} 分钟，可能卡住了：重启 DSH 能解开，但所有链在跑的工作都会先停下',
      originGapsHandWarn: '链在等你验收：交给链头纳入 = 驳回这次验收，补完后整套评审和复验重来一遍。',
      originGapsReviewing: '评审中，现在只能选不纳入；要纳入，等评审结束再按。',
      featureReviewPending: '功能评审中',
      reviewRunning: '评审会话正在对照 SPEC.md / PLAN.md 核验交付，结论出来前链不会推进。',
      reviewRestart: '重新评审',
      reviewRound: '第 {n} 轮',
      reviewFailedNote: '上一轮评审没有通过，不一致的功能已重开，链头会话会继续修。',
      textOnlyVerifyTitle: '以下功能的验证只读取文件文本（不执行代码或测试），只能证明文件这么写，不能证明能运行：',
      reviewSkippedUnavailable: '未经独立评审：这个 Host 不能新建会话。',
      reviewSkippedDisabled: '独立评审已在配置里关闭，没有做设计核验。',
      reviewLimit: '评审已连续 {n} 轮未通过，需要你决定确认还是驳回。',
      acceptChain: '确认完成',
      rejectChain: '驳回',
      problemsTitle: '发现的问题',
      problemsCount: '问题 {n}',
      defectsCount: '缺陷 {n}',
      problemsNote: '工作会话或评审查到、但不属于手头这项工作的毛病：记在这里由链头核实去向；不挡验收，没核实的会列在验收页和飞书卡上。',
      problemsEmpty: '还没有上报的问题。',
      reportProblemPlaceholder: '报一个问题：哪里不对（只要现象）',
      reportProblemButton: '报问题',
      defectsTitle: '验收后发现的缺陷',
      defectPlaceholder: '记一个验收后发现的缺陷（写现象，知道是哪项功能就把编号写在最前面；只记录，用来看漏了多少）',
      defectButton: '记缺陷',
      reportedAs: '已记为 {id}',
      problemOpen: '没核实',
      problemDecided: '已核实',
      problemNotReal: '不成立',
      problemFeature: '本链功能',
      problemElsewhere: '范围外',
      openProblemsTitle: '还有没核实的问题：',
      uncommittedTitle: '有 {n} 个交付文件没提交',
      uncommittedReason: '链头的说明：{reason}',
      attemptsLabel: '失败计数',
      attemptsReviews: '评审退回 {n} 次',
      attemptsVerifies: '验证连败 {n} 次',
      attemptsReplans: '重新规划 {n} 次',
      attemptsReplan: '要重新规划',
      attemptsAsk: '等你定',
      finishVerifying: '收尾复验中',
      finishFailed: '已有 {n} 项没过：{names}',
      attnAccept: '待你验收',
      attnReview: '评审会话未能启动',
      attnWriteFault: '写盘失败',
      finishWhyBlocker: '阻塞已解除',
      finishWhyClear: '已经没有别的事挡着收尾',
      finishWhyMerged: '合并后的检查做完了',
      finishWhyCoverage: '部分覆盖已由人接受',
      finishWhyReviewed: '功能评审接受了 {id} 的部分覆盖',
      finishWhyReleased: '一条来源要求已移出这条链',
      finishWhyKept: '一条来源要求已决定保留',
      finishWhyBaseline: '来源基线已确认',
      finishWhyWaived: '这一次收尾已豁免整体验证',
      finishWhyCommands: '验证命令已批准',
      readScope_full: '看了全部相关代码',
      readScope_partial: '只看了一部分代码',
      readScope_none: '没有看工作区的代码',
      readScope_unknown: '评审没说看了多少代码',
      reviewOutcome_passed: '通过',
      reviewOutcome_failed: '不通过',
      reviewOutcome_uncovered: '有未覆盖的需求',
      verdict_match: '一致',
      verdict_carried: '沿用上一轮结论',
      verdict_parts: '分段评审',
      verdict_questionable: '理由不成立的排除项',
      verdict_mismatch: '不一致',
      verdict_missing: '缺失',
      verdict_uncovered: '未覆盖需求',
      verifiedByPlugin: '插件验证',
      verifyFailed: '验证未通过',
      questions: '个问题',
      decisionShort: '待决策',
      goalTitle: '当前目标',
      noGoal: '这个会话没有目标',
      goalArmed: '自动继续',
      goalDisarmed: '不自动继续',
      goalRounds: '轮次',
      goalRow: '目标',
      goalHeld: '续行已暂缓，等待交接',
      goalPausedWithChain: '随链暂停',
      goalBudget: '本会话的轮次额度',
      planModeChip: '计划模式',
      delete: '删除',
      confirmDelete: '移入最近删除',
      deleteBlocked: '先暂停这条链才能删除',
      deleteRunning: '有会话正在运行，等它这一轮结束再删除',
      deleteBusy: '正在收尾或处理其他操作，结束后再删除',
      deleteConfirmTitle: '删除这条任务链？',
      deleteKeepsSessions: '保留 {count} 个会话：{ids}。会话和目标不会被删除；目标会先暂停。',
      deleteGoalNote: '删除后这些会话不再受接力监管；恢复链后目标仍是暂停的。',
      deleteGitNote: '已提交的真理源会在工作区显示为删除；恢复后回来。',
      deleteTrashNote: '移入最近删除后可以恢复；永久删除不能从面板恢复。',
      deletedNotice: '已移入最近删除：「{title}」 · 保留 {count} 个会话',
      restore: '恢复',
      purge: '永久删除',
      deletedChainTag: '原链已删除',
      legs: '棒',
      unloadedNote: '未加载，没有实时数值',
      current: '当前',
      docs: '真理源',
      docTruncated: '内容较长，只显示最新的部分',
      workspace: '工作区',
      createdAt: '创建',
      updatedAt: '更新',
      currentSession: '当前会话',
      verify: '验证',
      evidence: '证据',
      owner: '负责',
      phaseWrapup: '收尾中',
      phaseReady: '已收尾，等待交接',
      phaseHandoff: '交接中',
      phaseHandoffWait: '交接在等后台会话名额',
      rpHandoffWaitSentence: '当前一棒已收尾，交接在等后台会话名额，空出来会自动交接：{reason}',
      timeNow: '刚刚',
      timeMin: '分钟前',
      timeHour: '小时前',
      timeDay: '天前',
      durMin: '分',
      durHour: '小时',
      durSec: '秒',
      sep: '，',
      status_active: '进行中',
      status_paused: '已暂停',
      status_initializing: '初始化',
      status_planning: '规划中',
      modeRelay: '单任务',
      modeCluster: '集群',
      modeRelayNote: '单任务：同一时刻由一个会话接力推进',
      modeClusterNote: '集群：先规划，再由你确认并行开多个会话',
      status_done: '已完成',
      status_failed: '失败',
      role_initializer: '初始化',
      role_worker: '执行',
      role_reviewer: '复核',
      role_aftercare: '跟进',
      reason_aftercare_done: '跟进已结束',
      reason_aftercare_timeout: '跟进超时',
      reason_aftercare_failed: '跟进没能开始',
      reason_aftercare_interrupted: '跟进被重启打断',
      reason_aftercare_no_result: '走查没有可用的结果',
      reason_aftercare_cut: '走查中途停了',
      reason_review_model_failed: '评审用的模型出错，已换回链头的模型重审',
      role_leader: '统筹',
      coverage_full: '完整验证',
      coverage_partial: '部分验证',
      coverage_error_path_only: '仅错误路径',
      coverage_smoke: '冒烟',
      blocker_external: '等待人工',
      blocker_code: '代码阻塞',
      blocker_decision: '待决策',
      goal_active: '进行中',
      goal_paused: '已暂停',
      goal_blocked: '被阻塞',
      goal_complete: '已完成',
      state_running: '运行中',
      state_idle: '空闲',
      state_unloaded: '未加载',
      state_retired: '已退役',
      reason_manual: '手动交接',
      reason_pressure: '上下文压力',
      reason_compaction: '压缩后占用',
      reason_compactions: '压缩次数',
      reason_checkpoint: '收尾完成',
      reason_timeout: '收尾超时',
      reason_goal_blocked: '目标被阻塞',
      reason_stale: '交接说明陈旧',
      reason_missing: '缺少交接说明',
      reason_recovered: '恢复未完成的交接',
      act_wrapup: '开始收尾',
      act_handoff: '交接',
      act_pause: '暂停',
      audit_chain_started: '链开始',
      audit_chain_paused: '链暂停',
      audit_chain_resumed: '链恢复',
      audit_chain_finished: '链完成',
      audit_feature_passed: '功能通过',
      audit_feature_reopened: '功能重开',
      audit_feature_assigned: '功能分派',
      audit_feature_added: '新增功能',
      audit_delegation_created: '派发子会话',
      audit_delegation_failed: '派发失败',
      audit_blocker_set: '记录阻塞',
      audit_blocker_cleared: '阻塞解除',
      audit_session_ready: '会话收尾完成',
      audit_session_permission: '继承权限预设',
      audit_goal_seeded: '建立目标',
      audit_goal_held: '暂缓目标续行',
      audit_goal_inherited: '继承目标',
      audit_goal_inherit_skipped: '未继承目标',
      audit_goal_rearmed: '恢复目标续行',
      audit_goal_completed: '目标完成',
      audit_goal_paused: '暂停目标',
      audit_goal_resumed: '恢复目标',
      audit_plan_inherited: '继承计划模式',
      audit_supervisor_decision: '监督判定',
      audit_handoff_started: '交接开始',
      audit_handoff_completed: '交接完成',
      audit_handoff_failed: '交接失败',
      audit_handoff_abandoned: '交接放弃',
      audit_handoff_recovered: '交接恢复',
      audit_handoff_limit_raised: '调高交接上限',
      audit_delegation_reclaimed: '收回子会话功能',
      audit_delegation_returned: '子会话交还功能',
      audit_features_drift: '功能清单被改动',
      audit_features_frozen: '功能清单冻结',
      audit_session_continued: '自动续跑',
      continuityTitle: '链头笔记与证据缺口',
      continuityNone: '链头还没有写下笔记（revision 0）。',
      continuityCorrections: '用户纠正与约束',
      continuityDecisions: '关键决策',
      continuityRisks: '未验证风险',
      continuityNext: '下一步',
      evidenceGapsTitle: '证据缺口',
      evidenceGapsSummary: '已通过 {passed}/{total}：部分/冒烟 {limited}，缺证据说明 {missing}，无插件成功运行 {unchecked}',
      restLabel: '未验证部分去向',
      reviewEvidenceLabel: '评审读取证据',
      originTitle: '来源文档与基线',
      noBaselineNote: '链头点名了这些设计文档，但没有来源基线：{documents}。确认不带基线后才能冻结清单。',
      noBaselineConfirm: '确认不带基线',
      originGapsHand: '交给链头纳入',
      originGapsDismiss: '不纳入本链',
      remoteGateLabel: '完成前远程门禁',
      verifyFullLabel: '整体验证 verifyFull',
      verifyFastLabel: '快速验证 verifyFast',
      verifyStatusLabel: '状态检查 statusCheck',
      verifyRemoteLabel: '远端门禁 remoteGate',
      verifySave: '保存命令',
      verifyClearRemote: '去掉远端门禁',
      verifyFeatureSummary: '改验证命令',
      verifyFeatureNote: '改这里直接视为已批准；已通过的功能会重开。',
      hint_inTruthDir: '脚本在真理源目录里，是会话自己写的',
      hint_shared: '所有功能共用这一个脚本',
      hint_noChecks: '没看到测试或构建调用',
      hint_textOnly: '只读文件文本找关键字，没执行它（证明文件这么写，不证明它能跑）',
      hint_scriptChanged: '命令没变，引用的脚本改过，要重新批准',
      commandSealed: '封存',
      commandSealedRest: '没列出的文件（import 的模块、测试用例、依赖包）改了不会再问',
      commandSealedNone: '无',
      continueWorker: '继续这个工作会话',
      continueWorkerTitle: '让空闲的工作会话立刻继续做它手上的功能',
      restMissing: '（没写没验到部分的去向）',
      ciGapsTitle: '只在 CI 跑的检查',
      flakyTitle: '收尾复验时第一次失败、单独重跑通过的命令（按偶发算通过，没重开功能）：',
      writeFaultTitle: '写盘失败',
      writeFaultUnknown: '未保存的记录',
      writeFaultWhat_audit: '审计记录',
      writeFaultWhat_finalPasses: '收尾已通过命令的缓存',
      writeFaultWhat_cost: '会话花费（会话下次上报时补上）',
      writeFaultWhat_reviewState: '评审失败的状态',
      writeFaultWhat_verifyOutput: '复验失败命令的输出文件',
      writeFaultHint: '先查磁盘空间和文件权限；没写进去的记录补不回来',
      storageTitle: '工作树空间',
      storageInfo: '可用并发 {available}，磁盘余量 {free} GiB，每组预算 {budget} GiB，保留 {reserve} GiB',
      storageShareable: '可改为共享目录的组：{groups}',
      waitSpace: '等待磁盘空间或工作树并发名额，稍后自动重试',
      waitSlot: '等待空闲的后台会话名额（maxConcurrentSessions），有名额后自动打开',
      waitClean: '等待主工作区未提交的改动提交或暂存（{files}），工作区干净后自动打开',
      waitVerify: '等待插件的验证命令跑完（它临时改动了 {files}），跑完后自动打开',
        groupCandidatePreview: '预览候选提交',
        groupCandidateAgain: '预览新的变更',
      groupCandidateCommit: '确认提交候选',
      groupCandidateVerify: '提交后复验',
      tokensLabel: 'Tokens',
      noUsageRecord: '无记录',
      balanceLabel: 'DeepSeek账号余额',
      chainCostLabel: '当前任务链消耗',
      costHint: '按 DSH 上报的 token 用量逐次请求估算（人民币）：DeepSeek 官方渠道（deepseek-account、官方 API key）按设置里的高峰单价计费，北京时间周一至周五 9:00–12:00、14:00–18:00（不含法定节假日）以外半价；其他渠道按高峰单价固定计费；改价只重算新算法下的记录，旧链保留原估算。不是账单金额，单价为 0 且无旧估算时费用不显示。内置 2026–2027 年法定节假日；其他年份仍按周末与时段判断，只有落在工作时段的法定节假日因缺表按高峰计费。',
      statusDockEmpty: '未被长任务接力管理',
      statusDockOpen: '打开接力面板',
      statusDockDone: '做完了：{n} 个功能全部通过，你已确认验收。结果在接力面板的「验收」页。',
      statusDockDoneNoHuman: '做完了：{n} 个功能全部通过，没有经过人工确认。结果在接力面板的「验收」页。',
    }

    const STRINGS_EN = {
      panel: 'Long-task relay',
      refresh: 'Refresh',
      updateNow: 'Update to v{version}',
      updating: 'Updating…',
      updateDone: 'Updated; reloading…',
      updateManual: 'Updated (previous commit {commit}); reload the plugin from its page once',
      updateDirty: 'The working tree has uncommitted changes; commit them first',
      updateFailed: 'Update failed',
      updateFailedWhy: 'Update failed: {reason}',
      updateUpToDate: 'Already up to date; nothing to reload',
      updateRestart: 'Pulled the new code (previous commit {commit}); this host cannot reload plugins live, so it applies after DSH restarts',
      updateReloadFailed: 'Pulled the new code, but the reload failed: {reason}. The previous commit is {commit}; to go back, run git -C "{root}" reset --hard {commit} and enable the plugin once on its page',
      updateForeign: 'The plugin sits inside another git project ({root}); updating will not pull that project. Reinstall the new version from the plugin page, or make the plugin directory its own git clone',
      updateIncompatible: 'Version {version} needs DSH {requires}; this is {runtime}, where it would not load, so it was not updated. Upgrade DSH first, then update the plugin',
      updateHint: 'Pull the newest commits from the git upstream',
      updateBanner: 'A newer plugin build is available: v{latest} (current v{current}); updating reloads it',
      checkingUpdate: 'Checking for updates…',
      copy: 'Copy',
      copied: 'Copied',
      statActive: 'active',
      statDone: 'done',
      statSessions: 'Sessions',
      statHandoffs: 'Handoffs',
      statChains: 'Chains',
      statPaused: 'Stopped',
      statProgress: 'Feature progress',
      statContext: 'Peak context',
      statContextSub: 'highest session peak',
      statBlocked: 'blocked',
      statAttention: 'Needs you',
      statRunning: 'running',
      jobChip: '{n} background job(s)',
      jobNote: 'The head finished its turn but the background job it started still runs: {labels}. This is not idle; wait for the job or read its output.',
      stallChip: 'no progress {n} min',
      stallNote: 'The chain head is running but has written nothing to the truth source and produced no event for {n} minutes: it may be stuck in one long command or background job. Open the conversation to see what it waits on, and pause the chain if it is stuck.',
      conflictChip: 'cross-chain conflict',
      conflictNote: 'This chain and "{title}" both work on {paths}. Pause one of them so two sessions do not edit the same files at once.',
      chains: 'Chains',
      filterEmpty: 'Nothing matches this filter',
      loading: 'Loading…',
      failed: 'Read failed',
      selectChain: 'Select a chain from the list',
      selectChainBody: 'Its relay track, feature list, truth-source documents, and audit log appear here.',
      loadingDetail: 'Reading this chain…',
      objective: 'Objective',
      progress: 'Progress',
      sessions: 'Sessions',
      features: 'Features',
      handoff: 'Handoff brief',
      pause: 'Pause',
      resume: 'Resume',
      confirmHandoff: 'Confirm handoff',
      cancel: 'Cancel',
      none: 'none',
      pressure: 'Context',
      peak: 'peak',
      compactions: 'Compactions',
      contextMix: 'Mix system {system} / tools {tools} / messages {messages}',
      partialCoverage: 'Partial proof',
      acceptedByHuman: 'Accepted by human',
      acceptedByReview: 'Accepted by review',
      acceptCoverage: 'Accept',
      revokeCoverage: 'Revoke',
      raiseHandoffHint: 'Raise the handoff cap of this chain by 8; the cap is set when the chain starts and can be raised at any time',
      launchTitle: 'Launch plan',
      launchPlanning: 'The main session is planning: requirements, the plan, SPEC.md and PLAN.md. Once the plan is approved it proposes a launch for you to confirm here.',
      launchSessions: 'parallel sessions',
      launchShared: 'Shared directory',
      launchWorktree: 'worktree',
      launchWorktreeNote: 'Not launched yet; the main session works these in order',
      launchKept: 'Kept by the main session',
      launchNewGroup: 'New group',
      launchByHuman: 'Adjusted by a human',
      launchGo: 'Launch',
      launchConfirm: 'Confirm launch',
      launchNote: 'Sessions are created for these groups and start working',
      launchConfirmAsk: 'Start with these groups?',
      launchGroupsUnit: 'groups',
      launchFeaturesUnit: 'features',
      launchDockTitle: 'Launch plan ready',
      launchDockNote: 'Starts the groups the main session proposed. To change them, edit in the panel and launch there; you can also run /relay launch here.',
      launchDockAdjust: 'Adjust groups',
      launchDockConfirm: 'Open {n} sessions with this plan?',
      launchStarting: 'Starting…',
      launchDone: 'Launched {n} sessions',
      launchFailedGroups: 'Groups not launched',
      launchLocalNote: 'These changes apply only when you launch from the panel; the launch bar runs the plan on record',
      launchGroupPicker: 'group',
      launchOverlap: 'May overwrite each other',
      launchUnknown: 'No file scope given',
      launchRefused: 'Cannot launch yet',
      launchCheckFailed: 'Could not check this grouping with the engine; retrying shortly',
      launchPlanChanged: 'The launch plan changed; the groups were reloaded, so check them again before launching',
      issueCrossGroup: 'depends on another group; put both in one group',
      issueMissingDep: 'depends on a feature that does not exist',
      issueBlocker: 'An open blocker must be cleared first',
      issueNotLoaded: 'The main session is not loaded; open it first',
      issuePlanPending: 'The plan is not approved yet; approve it in the main session',
      issueBusy: 'The chain is busy with another operation; try again shortly',
      issueNoPlan: 'The main session has not proposed a launch yet',
      issueDelegated: 'is already delegated to another session',
      issuePasses: 'already passes',
      issueDuplicate: 'appears in two groups',
      issueUnknownFeature: 'is not in the feature list',
      attnLaunchGo: 'Go start',
      launchWaitingTitle: 'Groups not opened yet',
      launchWaitingSub: 'Opened automatically once their dependencies pass',
      launchWaitsFor: 'waits for',
      launchWaitsNote: 'to pass before its session opens',
      paused_manual: 'Paused by hand',
      paused_blocker: 'Paused by a blocker',
      paused_handoff_failed: 'Paused after a failed handoff',
      paused_handoff_limit: 'Handoff limit reached',
      paused_blocked: 'Reported blocked by a session',
      clearBlocker: 'Done; clear the blocker',
      goalBlockerHint: 'This blocker follows a blocked goal: it clears once the goal is resumed in its session.',
      reclaim: 'Reclaim',
      confirmReclaim: 'Confirm reclaim',
      reclaimNote: 'Unfinished features return to the main line and the child is told to stop.',
      search: 'Search',
      handoffStale: 'The handoff brief was written by the previous leg; the current session has not updated it.',
      handoffMissing: 'The handoff brief has no state block; the session is asked to wrap up before a handoff.',
      filterChains: 'Filter chains',
      actionFailed: 'The action did not go through',
      dismiss: 'Dismiss',
      configTitle: 'Long-task relay settings',
      configNote: 'Saving writes the active profile cordis.patch.yml and reloads the plugin with the new values.',
      save: 'Save',
      reset: 'Reset',
      saved: 'Saved; the plugin is reloading with the new configuration',
      rpFeishuTest: 'Send test card',
      rpFeishuTestHint: 'Sends a test card to the Feishu chat with the saved Feishu settings; says why when it does not go out',
      readonlyHost: 'This Host cannot edit profile configuration',
      ratioOrder: 'The wrap-up ratio must be lower than the forced handoff ratio',
      zoneWork: 'Working',
      zoneWrapup: 'Wrap-up',
      zoneHandoff: 'Forced handoff',
      tabSession: 'Task',
      sessionPositionTitle: 'This session',
      sessionDownstreamTitle: 'Downstream sessions',
      sessionNoFeatures: 'This session has no features assigned right now.',
      sessionWaitApproval: 'Awaiting authorization',
      sessionWaitQuestion: 'Awaiting answer',
      sessionWaitingYou: '{n} waiting for you',
      sessionRetiredGroup: '{n} retired',
      noChainTitle: 'This session is not in a relay chain',
      noChainBody: 'Call relay_start from a session to open one.',
      deletedChainTitle: 'Its relay chain was deleted',
      deletedChainBody: '"{title}" was moved to deleted on {when}. The session and its goal stay; restoring it in the panel brings the chain back paused.',
      openPanel: 'Open long-task relay',
      noChildrenTitle: 'Nothing delegated yet',
      noChildrenBody: 'Use relay_spawn to hand part of the work to a fresh child session; its progress appears here.',
      noChildrenNotCurrent: 'Only the chain\'s current session can delegate, and this session is no longer current.',
      childrenClusterNote: 'These are the cluster\'s parallel sessions, including the ones a previous head launched; after a head handoff they are still yours to verify.',
      parentTitle: 'Parent session',
      assignedTitle: 'Features you own',
      mainlineTitle: 'Main-line features',
      mainlineNote: 'Features that were not delegated to a child stay with the main-line session.',
      positionTitle: 'Where this session stands',
      posMainline: 'Main-line session',
      posChild: 'Child session',
      posCurrent: 'Current relay session',
      posSuccessor: 'Handed over to',
      open: 'Open',
      openSession: 'Open session',
      viewInPanel: 'View in panel',
      viewChain: 'View chain',
      childCount: 'Children',
      audit: 'Audit',
      noAudit: 'No audit records yet',
      auditMaxHandoffs: 'handoff cap',
      unassigned: 'unassigned',
      rounds: 'rounds',
      roleLabel: 'Role',
      statusLabel: 'Status',
      featuresLabel: 'Features',
      attention: 'Needs your attention',
      navAttentionAria: '{n} items need your attention',
      relayBubbleApprovalTitle: 'A task chain is waiting for your authorization',
      relayBubbleTitle: 'A task chain needs you',
      relayBubbleApprovals: '{n} awaiting authorization',
      relayBubbleQuestions: '{n} awaiting an answer',
      relayBubbleWaits: '{n} other to-dos',
      relayBubbleGo: 'Resolve',
      relayBubbleAll: 'View all',
      relayBubbleLater: 'Later',
      relayBubbleLaterHint: 'Hide for now; remind again when something new arrives',
      relayBubbleAria: 'Task chain reminder: {n} waiting for you',
      attnApproval: 'Approval',
      attnQuestion: 'Question',
      confirm: 'Confirm',
      status_reviewing: 'In review',
      status_awaiting_acceptance: 'Awaiting acceptance',
      paused_review_failed: 'Review did not finish',
      tamperTitle: 'Truth source changed outside the plugin',
      tamperSealDamaged: 'The seal file itself is damaged and cannot be read; the bad copy is kept at {kept}. {restored}',
      tamperSealRestored: 'Its last good copy was put back: approvals and tamper records are kept.',
      tamperSealLost: 'No good copy was left: the command approvals of this chain are gone and need approving again.',
      tamperNote: 'These sealed files were edited directly (a model file tool or a hand edit). The chain stands still and every write is refused until you decide. Restore writes the sealed copy back; adopt makes the file on disk the new sealed copy and needs a reason.',
      tamperSealed: 'Sealed copy',
      tamperDisk: 'On disk',
      tamperMissing: '(file deleted)',
      tamperRestore: 'Restore sealed copy',
      tamperAdopt: 'Adopt the change',
      tamperReason: 'Why the change is accepted (required, audited)',
      attnTamper: 'Truth source changed',
      commandsTrust: 'Trust these commands until this chain ends: test or script changes in this chain will not ask for approval again',
      commandsTrusted: 'Trusted for this chain',
      commandsMissing: 'Features without a verify command',
        commandPending: 'Pending',
      attnCommands: 'Verify commands to approve',
      attnCommandsCount: '{count} commands',
      attnSources: 'Source baseline needs confirmation',
      attnDefaults: 'Project defaults need approval',
      attnVerifyProposal: 'Verify command proposal',
      attnSourceRelease: 'Source release proposal',
      attnDisputes: 'Review dispute to settle',
      attnRulings: 'Rulings to confirm',
      attnWorkerBlocker: 'Worker blocker',
      sourcesTitle: 'Source baseline',
      sourcesConfirmNote: 'The source baseline imported at the start needs your confirmation; the feature list is not frozen before it. A later change to the baseline or its exclusions also needs a new confirmation.',
      sourcesConfirm: 'Confirm source baseline',
      sourcesExcluded: 'Not in this chain',
      sourcesOriginChanged: 'The source document changed after the baseline was generated; items may be missing: {path}',
      defaultsTitle: 'Project defaults need approval',
      defaultsNote: 'The workspace file {file} takes effect only with your approval (sessions can edit it too); the feature list is not frozen before that.',
      defaultsApprove: 'Approve and use',
      defaultsIgnore: 'Do not use for this chain',
      verifyProposalApprove: 'Approve new command',
      verifyProposalApproveAll: 'Approve all {count} proposals',
      verifyProposalDeny: 'Reject',
      sourceReleaseApprove: 'Approve release',
      sourceReleaseDeny: 'Reject',
      disputeReopen: 'Reopen the feature',
      disputeKeep: 'Keep it passed',
      rulingsConfirm: 'Confirm',
      rulingsConfirmAll: 'Confirm all',
      answerOption: 'Choose',
      recommended: 'Recommended',
      sayWords: 'Send the words',
      sayWordsHint: 'This blocker waits for your own words in the session. You can send them verbatim here:',
      sayWordsPlaceholder: 'The words to send',
      clearBlockerNote: 'Clear and tell the session what you did (optional note)',
      clearBlockerSend: 'Clear and tell',
      waiverButton: 'Waive once',
      mergeGroup: 'Merge into workspace',
      relaunchGroup: 'Reopen this group',
      queueTitle: 'Delegations in line',
      queueAside: 'each starts by itself once what it waits for is there',
      queuePlace: '#{n}',
      queueUnqueue: 'Give back to the head',
      queueFirst: 'Move to the front',
      queueWaitDependencies: 'waits for {ids} to pass',
      queueWaitMerge: 'waits for group {ids} to be merged into the workspace',
      queueWaitBatch: 'waits for the batch of {group} before it',
      queueWaitWorker: 'waits for the session at work in {group}',
      queueWaitRework: 'waits for the head to deal with {ids} (given back or sent back)',
      queueWaitEarlier: 'stands behind {ids}',
      queueWaitSlot: 'waits for a session place',
      queueBatchesLeft: '{n} more batches, each opened once the one before it is done',
      mergeCheckRunning: 'Checking the workspace after merging {groups}',
      mergeCheckDependencies: 'Merging {groups} changed {files}: install the dependencies in the workspace, the check then goes on by itself',
      mergeCheckUncommitted: 'After merging {groups}, the check could not confirm {features} while the workspace had uncommitted changes ({files}): commit or undo them, then it runs again',
      mergeCheckApproval: 'After merging {groups}, the check waits for approval of the verify commands {commands} (features {features}); it goes on by itself once they are approved',
      holdFeature: 'Put off by the head until {id} passes',
      holdGroup: 'Put off by the head until group {id} is merged',
      holdShort: 'Put off',
      busyStuck: 'Held for {n} minutes, it may be stuck: restarting DSH frees it, and stops what every chain is running',
      originGapsHandWarn: 'The chain waits for your acceptance: handing these to the head rejects it, and the whole review and final run start over once they are done.',
      originGapsReviewing: 'Under review: for now you can only leave them out; to hand them over, wait for the review to end.',
      featureReviewPending: 'In feature review',
      reviewRunning: 'A review session is checking the delivery against SPEC.md / PLAN.md; the chain waits for its verdict.',
      reviewRestart: 'Restart review',
      reviewRound: 'Round {n}',
      reviewFailedNote: 'The last review did not pass; mismatched features were reopened and the head keeps working.',
      textOnlyVerifyTitle: 'These features passed on a verify that only reads file text (it runs no code or tests): it proves what the file says, not that it works:',
      reviewSkippedUnavailable: 'Not independently reviewed: this Host cannot open sessions.',
      reviewSkippedDisabled: 'Independent review is turned off in the settings; the design was not checked.',
      reviewLimit: 'The review failed {n} rounds in a row; confirm or reject it.',
      acceptChain: 'Confirm done',
      rejectChain: 'Reject',
      problemsTitle: 'Reported problems',
      problemsCount: 'Problems {n}',
      defectsCount: 'Defects {n}',
      problemsNote: 'Problems a working session or a reviewer saw outside the work at hand: the chain head verifies each; they do not hold acceptance, and the unverified ones are listed at acceptance and on the Feishu card.',
      problemsEmpty: 'No problems reported yet.',
      reportProblemPlaceholder: 'Report a problem: what is wrong',
      reportProblemButton: 'Report',
      defectsTitle: 'Defects found after acceptance',
      defectPlaceholder: 'Record a defect found after acceptance (what is wrong; put the feature id first if you know it)',
      defectButton: 'Record defect',
      reportedAs: 'Recorded as {id}',
      problemOpen: 'open',
      problemDecided: 'decided',
      problemNotReal: 'not real',
      problemFeature: 'feature of this chain',
      problemElsewhere: 'elsewhere',
      openProblemsTitle: 'Problems not verified yet:',
      uncommittedTitle: '{n} file(s) of the delivery are not committed',
      uncommittedReason: 'The chain head says: {reason}',
      attemptsLabel: 'Failures',
      attemptsReviews: '{n} review send-back(s)',
      attemptsVerifies: '{n} failed verify run(s) in a row',
      attemptsReplans: '{n} replan(s)',
      attemptsReplan: 'needs a replan',
      attemptsAsk: 'waits for you',
      finishVerifying: 'Final run after review',
      finishFailed: '{n} failed so far: {names}',
      attnAccept: 'Waiting for your acceptance',
      attnReview: 'Review session failed to start',
      attnWriteFault: 'Write failed',
      finishWhyBlocker: 'The blocker is cleared',
      finishWhyClear: 'Nothing stands in the way of the finish any more',
      finishWhyMerged: 'The check after the merge is over',
      finishWhyCoverage: 'A person accepted the partial coverage',
      finishWhyReviewed: 'The feature review accepted the partial coverage of {id}',
      finishWhyReleased: 'A source requirement was taken off this chain',
      finishWhyKept: 'A source requirement was kept',
      finishWhyBaseline: 'The source baseline is confirmed',
      finishWhyWaived: 'The full verification is waived for this finish',
      finishWhyCommands: 'The verify commands are approved',
      readScope_full: 'read all the code it concerns',
      readScope_partial: 'read part of the code',
      readScope_none: 'read no code in the workspace',
      readScope_unknown: 'the reviewer did not say how much code it read',
      reviewOutcome_passed: 'Passed',
      reviewOutcome_failed: 'Not passed',
      reviewOutcome_uncovered: 'Requirements not covered',
      verdict_match: 'Match',
      verdict_carried: 'Carried over from the last round',
      verdict_parts: 'Review parts',
      verdict_questionable: 'Exclusions that do not hold up',
      verdict_mismatch: 'Mismatch',
      verdict_missing: 'Missing',
      verdict_uncovered: 'Uncovered',
      verifiedByPlugin: 'Verified by plugin',
      verifyFailed: 'Verify failed',
      questions: 'questions',
      decisionShort: 'Decide',
      goalTitle: 'Goal',
      noGoal: 'This session has no goal',
      goalArmed: 'armed',
      goalDisarmed: 'not continuing',
      goalRounds: 'Rounds',
      goalRow: 'Goal',
      goalHeld: 'Continuation on hold until handoff',
      goalPausedWithChain: 'Paused with the chain',
      goalBudget: "This session's round budget",
      planModeChip: 'Plan mode',
      delete: 'Delete',
      confirmDelete: 'Move to deleted',
      deleteBlocked: 'Pause the chain before deleting it',
      deleteRunning: 'A session is running; wait for its turn to end before deleting',
      deleteBusy: 'A finish or another action is in progress; delete once it settles',
      deleteConfirmTitle: 'Delete this relay chain?',
      deleteKeepsSessions: 'Keep {count} sessions: {ids}. The sessions and their goals stay; the goals are paused first.',
      deleteGoalNote: 'After this, those sessions are no longer supervised; a restored chain still has its goals paused.',
      deleteGitNote: 'A committed truth source shows as a working-tree delete; restoring brings it back.',
      deleteTrashNote: 'It can be restored from deleted; a permanent delete cannot be undone from the panel.',
      deletedNotice: 'Moved to deleted: "{title}" · kept {count} sessions',
      restore: 'Restore',
      purge: 'Delete forever',
      deletedChainTag: 'chain deleted',
      legs: 'legs',
      unloadedNote: 'Not loaded; no live reading',
      current: 'current',
      docs: 'Truth source',
      docTruncated: 'Long document; only the newest part is shown',
      workspace: 'Workspace',
      createdAt: 'Created',
      updatedAt: 'Updated',
      currentSession: 'Current session',
      verify: 'Verify',
      evidence: 'Evidence',
      owner: 'Owner',
      phaseWrapup: 'Wrapping up',
      phaseReady: 'Wrapped up; waiting to hand off',
      phaseHandoff: 'Handing off',
      phaseHandoffWait: 'Handoff waits for a session place',
      rpHandoffWaitSentence: 'Wrapped up; the handoff waits for a background session place and goes on by itself: {reason}',
      timeNow: 'just now',
      timeMin: 'min ago',
      timeHour: 'h ago',
      timeDay: 'd ago',
      durMin: 'min',
      durHour: 'h',
      durSec: 's',
      sep: ', ',
      status_active: 'Active',
      status_paused: 'Paused',
      status_initializing: 'Initializing',
      status_planning: 'Planning',
      modeRelay: 'Single',
      modeCluster: 'Cluster',
      modeRelayNote: 'Single: one session carries the chain at a time',
      modeClusterNote: 'Cluster: plan first, then open several sessions in parallel',
      status_done: 'Done',
      status_failed: 'Failed',
      role_initializer: 'Initializer',
      role_worker: 'Worker',
      role_reviewer: 'Reviewer',
      role_aftercare: 'Follow-up',
      reason_aftercare_done: 'follow-up finished',
      reason_aftercare_timeout: 'follow-up timed out',
      reason_aftercare_failed: 'follow-up could not start',
      reason_aftercare_interrupted: 'follow-up cut off by a restart',
      reason_aftercare_no_result: 'walk ended without a usable result',
      reason_aftercare_cut: 'walk stopped short',
      reason_review_model_failed: 'review model failed; reviewed again on the head\'s model',
      role_leader: 'Leader',
      coverage_full: 'Full proof',
      coverage_partial: 'Partial proof',
      coverage_error_path_only: 'Error paths only',
      coverage_smoke: 'Smoke',
      blocker_external: 'Waiting on a human',
      blocker_code: 'Blocked by code',
      blocker_decision: 'Needs a decision',
      goal_active: 'Active',
      goal_paused: 'Paused',
      goal_blocked: 'Blocked',
      goal_complete: 'Complete',
      state_running: 'Running',
      state_idle: 'Idle',
      state_unloaded: 'Not loaded',
      state_retired: 'Retired',
      reason_manual: 'manual handoff',
      reason_pressure: 'context pressure',
      reason_compaction: 'usage after compaction',
      reason_compactions: 'compaction count',
      reason_checkpoint: 'wrap-up finished',
      reason_timeout: 'wrap-up timed out',
      reason_goal_blocked: 'goal blocked',
      reason_stale: 'stale handoff brief',
      reason_missing: 'no handoff brief',
      reason_recovered: 'recovered an unfinished handoff',
      act_wrapup: 'start wrap-up',
      act_handoff: 'hand off',
      act_pause: 'pause',
      audit_chain_started: 'Chain started',
      audit_chain_paused: 'Chain paused',
      audit_chain_resumed: 'Chain resumed',
      audit_chain_finished: 'Chain finished',
      audit_feature_passed: 'Feature passed',
      audit_feature_reopened: 'Feature reopened',
      audit_feature_assigned: 'Feature assigned',
      audit_feature_added: 'Feature added',
      audit_delegation_created: 'Child spawned',
      audit_delegation_failed: 'Spawn failed',
      audit_blocker_set: 'Blocker set',
      audit_blocker_cleared: 'Blocker cleared',
      audit_session_ready: 'Session wrapped up',
      audit_session_permission: 'Permission preset carried over',
      audit_goal_seeded: 'Goal seeded',
      audit_goal_held: 'Goal rounds held',
      audit_goal_inherited: 'Goal inherited',
      audit_goal_inherit_skipped: 'Goal not inherited',
      audit_goal_rearmed: 'Goal re-armed',
      audit_goal_completed: 'Goal completed',
      audit_goal_paused: 'Goal paused',
      audit_goal_resumed: 'Goal resumed',
      audit_plan_inherited: 'Plan mode carried over',
      audit_supervisor_decision: 'Supervisor decision',
      audit_handoff_started: 'Handoff started',
      audit_handoff_completed: 'Handoff completed',
      audit_handoff_failed: 'Handoff failed',
      audit_handoff_abandoned: 'Handoff abandoned',
      audit_handoff_recovered: 'Handoff recovered',
      audit_handoff_limit_raised: 'Handoff limit raised',
      audit_delegation_reclaimed: 'Features reclaimed',
      audit_delegation_returned: 'Features returned',
      audit_features_drift: 'Feature list drifted',
      audit_features_frozen: 'Feature list frozen',
      audit_session_continued: 'Auto-continued',
      continuityTitle: 'Head notes and evidence gaps',
      continuityNone: 'The head has not recorded notes yet (revision 0).',
      continuityCorrections: 'User corrections and constraints',
      continuityDecisions: 'Key decisions',
      continuityRisks: 'Unverified risks',
      continuityNext: 'Next step',
      evidenceGapsTitle: 'Evidence gaps',
      evidenceGapsSummary: 'Passed {passed}/{total}: partial/smoke {limited}, no evidence {missing}, no successful plugin run {unchecked}',
      restLabel: 'Where the unverified part goes',
      reviewEvidenceLabel: 'Review reading evidence',
      originTitle: 'Source documents and baseline',
      noBaselineNote: 'The chain names design documents but has no source baseline: {documents}. Confirm going without one before the list freezes.',
      noBaselineConfirm: 'Confirm no baseline',
      originGapsHand: 'Hand to the head',
      originGapsDismiss: 'Leave out of this chain',
      remoteGateLabel: 'Remote gate before finish',
      verifyFullLabel: 'Whole-project verifyFull',
      verifyFastLabel: 'Quick verifyFast',
      verifyStatusLabel: 'Status check statusCheck',
      verifyRemoteLabel: 'Remote gate remoteGate',
      verifySave: 'Save command',
      verifyClearRemote: 'Remove remote gate',
      verifyFeatureSummary: 'Change verify command',
      verifyFeatureNote: 'Changing it here counts as approved; a passing feature reopens.',
      hint_inTruthDir: 'the script is inside the truth directory, written by the session itself',
      hint_shared: 'every feature shares this one script',
      hint_noChecks: 'no test or build call seen',
      hint_textOnly: 'only reads file text for words; it does not run anything (proves what the file says, not that it works)',
      hint_scriptChanged: 'the command is unchanged but a script it runs has changed; approve it again',
      commandSealed: 'Sealed',
      commandSealedRest: 'a file not listed (an imported module, a test case, a dependency) can change without asking again',
      commandSealedNone: 'none',
      continueWorker: 'Continue this worker',
      continueWorkerTitle: 'Wake an idle worker to go on with the features it holds right now',
      restMissing: '(no rest written for the unverified part)',
      ciGapsTitle: 'Checks that only run in CI',
      flakyTitle: 'Commands that failed once in the final run and passed when run again alone (counted as passed, not reopened):',
      writeFaultTitle: 'Write failed',
      writeFaultUnknown: 'record not saved',
      writeFaultWhat_audit: 'audit records',
      writeFaultWhat_finalPasses: 'cached final-run passes',
      writeFaultWhat_cost: 'session cost (reported again next time)',
      writeFaultWhat_reviewState: 'failed review state',
      writeFaultWhat_verifyOutput: 'output file of a failed verify command',
      writeFaultHint: 'Check disk space and file permissions first; records that were not saved cannot be recovered',
      storageTitle: 'Worktree storage',
      storageInfo: 'Available places {available}, free disk {free} GiB, budget {budget} GiB each, reserve {reserve} GiB',
      storageShareable: 'Groups that could share the workspace: {groups}',
      waitSpace: 'Waiting for disk space or a worktree place; retries automatically',
      waitSlot: 'Waiting for a free background session place (maxConcurrentSessions); opens automatically once one frees',
      waitClean: 'Waiting for the workspace changes ({files}) to be committed or stashed; opens automatically once it is clean',
      waitVerify: 'Waiting for a verify run of the plugin to finish (it changed {files} for a while); opens automatically after',
        groupCandidatePreview: 'Preview candidate commit',
        groupCandidateAgain: 'Preview new changes',
      groupCandidateCommit: 'Commit candidate',
      groupCandidateVerify: 'Verify after commit',
      tokensLabel: 'Tokens',
      noUsageRecord: 'No record',
      balanceLabel: 'DeepSeek account balance',
      chainCostLabel: 'Current chain cost',
      costHint: 'Estimated in CNY from DSH token usage per request: DeepSeek official routes (deepseek-account, official API key) use the configured peak prices and half price outside Beijing time Monday–Friday 9:00–12:00 and 14:00–18:00 (excluding public holidays); other routes pay the peak price all day; a price change reprices only records under the new model, legacy chains keep their old estimates. Not a bill; hidden while the prices are 0 and no legacy estimate exists. Public holidays for 2026–2027 are built in; other years pay peak rates.',
      statusDockEmpty: 'Not managed by long-task relay',
      statusDockOpen: 'Open relay panel',
      statusDockDone: 'Done: all {n} features passed and you confirmed the delivery. The result is on the Acceptance page of the relay panel.',
      statusDockDoneNoHuman: 'Done: all {n} features passed, without a human confirmation. The result is on the Acceptance page of the relay panel.',
    }

    /** Status classes reused by the goal pill. */
    const GOAL_TONES = {
      active: 'active',
      paused: 'paused',
      blocked: 'failed',
      complete: 'done',
    }

    /** Unit labels for numeric settings, shared by both editors. */
    const CONFIG_UNITS = {
      minutes: { zh: '分钟', en: 'min' },
      seconds: { zh: '秒', en: 'seconds' },
      ms: { zh: '毫秒', en: 'ms' },
      gib: { zh: 'GiB', en: 'GiB' },
      cny: { zh: '元', en: 'CNY' },
      cnyPerM: { zh: '元 / 百万 token', en: 'CNY / M tokens' },
    }

    /**
     * Editable settings grouped by what the reader wants to change. Each
     * group lists its common fields first and keeps the rest under "更多选项".
     * `primary: true` marks a field shown without expanding; `secret: true`
     * marks a credential the Host masks on read.
     */
    const CONFIG_GROUPS = [
      {
        id: 'trigger',
        title: { zh: '接力怎么触发', en: 'How relay triggers' },
        desc: {
          zh: '上下文快用完时，会话先收尾写好交接说明，再交给新会话继续。',
          en: 'When context is running out, the session wraps up and writes a handoff brief before a fresh session takes over.',
        },
        fields: [
          { key: 'autoHandoff', label: { zh: '自动交接', en: 'Auto handoff' }, kind: 'boolean', primary: true,
            hint: { zh: '允许插件自动收尾与交接；关闭后只能手动发起交接。', en: 'Let the plugin wrap up and hand off on its own; when off, handoffs are manual only.' } },
          { key: 'wrapupRatio', label: { zh: '收尾比例', en: 'Wrap-up ratio' }, kind: 'number', ratio: true, step: 0.01, primary: true,
            hint: { zh: '0–1 之间。上下文占用到这里时，会话开始收尾；必须低于强制交接比例。', en: 'Between 0 and 1. The session starts wrapping up at this share of context; must be lower than the forced handoff ratio.' } },
          { key: 'handoffRatio', label: { zh: '强制交接比例', en: 'Forced handoff ratio' }, kind: 'number', ratio: true, step: 0.01, primary: true,
            hint: { zh: '0–1 之间。收尾后仍升到这个比例就强制交接；宿主自动压缩线更低时，插件自动把两条线压到它下面。', en: 'Between 0 and 1. A wrapped-up session still reaching this share hands off immediately; when the host compacts earlier, the plugin moves both lines below that by itself.' } },
          { key: 'maxHandoffs', label: { zh: '交接次数上限', en: 'Handoff limit' }, kind: 'int', min: 1, max: 1000, primary: true,
            hint: { zh: '新建链默认最多交接几次（1–1000）；已在跑的链可在详情里单独调高。', en: 'Default handoffs a new chain may use (1–1000); raise it per chain from the chain details.' } },
          { key: 'goalRoundsPerHandoff', label: { zh: '每棒轮次上限', en: 'Goal rounds per leg' }, kind: 'int', min: 1, primary: true,
            hint: { zh: '给链头、子会话和交接后的新会话分配的 goal 续轮上限。', en: 'Goal round budget given to the head, workers and each handoff successor.' } },
          { key: 'wrapupTimeoutMinutes', label: { zh: '收尾超时', en: 'Wrap-up timeout' }, kind: 'int', min: 1, unit: 'minutes', primary: true,
            hint: { zh: '收尾后空闲超过这么久仍没交接，就强制交接。', en: 'Hand off anyway when a wrapped-up session sits idle this long.' } },
          { key: 'staleHandoffMinutes', label: { zh: '陈旧交接宽限', en: 'Stale handoff grace' }, kind: 'int', min: 1, unit: 'minutes', primary: true,
            hint: { zh: '收尾后交接说明仍是旧的，最多再等这么久，然后带着提醒交接。', en: 'How long a wrapped-up session may take to refresh its handoff brief before the stale one is used with a warning.' } },
          { key: 'handoffAfterCompactions', label: { zh: '压缩后收尾的次数', en: 'Wrap-up after compactions' }, kind: 'int', min: 1,
            hint: { zh: '会话被压缩过几次后，达到压缩后收尾比例也会触发收尾。', en: 'After this many compactions, reaching the compacted floor also starts a wrap-up.' } },
          { key: 'compactedRatioFloor', label: { zh: '压缩后收尾比例', en: 'Compacted wrap-up floor' }, kind: 'number', ratio: true, step: 0.01,
            hint: { zh: '已压缩过的会话触发收尾的最低上下文比例（0–1）。', en: 'Lowest context share (0–1) that triggers a wrap-up once the session has been compacted.' } },
          { key: 'hardCompactions', label: { zh: '直接交接的压缩次数', en: 'Hard compaction handoff' }, kind: 'int', min: 1,
            hint: { zh: '压缩达到这个次数后，不等到边界，直接交接。', en: 'After this many compactions, hand off immediately without waiting for a boundary.' } },
          { key: 'compactTokenLimit', label: { zh: '提前收尾的 Token 上限', en: 'Early wrap-up token cap' }, kind: 'int', min: 0,
            hint: { zh: '0 表示按模型上下文窗口计算；填更小的值可提前触发收尾，不改模型自身的压缩配置。', en: '0 uses the model context window; a smaller value starts wrap-up earlier without changing the model compaction settings.' } },
          { key: 'stallMinutes', label: { zh: '无进展提示', en: 'Stall notice' }, kind: 'int', min: 1, unit: 'minutes',
            hint: { zh: '链头一直在跑却这么久没写真理源、也没有任何动作时，面板标出无进展；只提示，不暂停也不交接。', en: 'Flag the chain in the panel when its head keeps running without writing the truth source or doing anything for this long; notice only, no pause or handoff.' } },
          { key: 'cooldownMs', label: { zh: '判定间隔', en: 'Decision interval' }, kind: 'int', min: 0, unit: 'ms',
            hint: { zh: '同一会话两次判定的最小间隔，避免频繁检查。', en: 'Minimum time between two evaluations of the same session.' } },
          { key: 'notifyOldSession', label: { zh: '给旧会话留言', en: 'Note in the old session' }, kind: 'boolean',
            hint: { zh: '交接后在旧会话里留一条退役说明。', en: 'Leave a retirement note in the old session after handoff.' } },
          { key: 'inheritGoal', label: { zh: '新会话继承目标', en: 'Inherit goal' }, kind: 'boolean',
            hint: { zh: '交接时新会话沿用旧会话的 goal 目标与剩余轮次；关闭后改用链目标新建 goal。', en: 'A handoff successor keeps the retiring goal objective and remaining rounds; when off it starts a new goal from the chain objective.' } },
          { key: 'rearmGoalOnReload', label: { zh: '重启后恢复目标续行', en: 'Rearm goals after reload' }, kind: 'boolean',
            hint: { zh: 'DSH 重启或插件重载后，自动恢复本插件建的 goal 的续行；用户自己建的 goal 不受影响。', en: 'Rearm goals the plugin created after a DSH restart or plugin reload; your own goals are untouched.' } },
          { key: 'pauseGoalOnRetire', label: { zh: '退役时暂停旧目标', en: 'Pause the old goal on retire' }, kind: 'boolean',
            hint: { zh: '交接后暂停旧会话的 goal。', en: 'Pause the retiring session goal after a handoff.' } },
          { key: 'inheritPlanMode', label: { zh: '新会话继承计划模式', en: 'Inherit plan mode' }, kind: 'boolean',
            hint: { zh: '旧会话在计划模式时，接力会话和子会话也以计划模式启动；关闭后新会话退出计划模式。', en: 'Handoff and worker sessions start in plan mode when the old session was; when off the new session leaves plan mode.' } },
          { key: 'pauseOnExternalBlocker', label: { zh: '等待人工时暂停', en: 'Pause on external blocker' }, kind: 'boolean',
            hint: { zh: '遇到只有人能解决的阻塞时暂停这条链，不再消耗交接次数。', en: 'Pause the chain when a blocker needs a human, instead of spending handoffs.' } },
        ],
      },
      {
        id: 'sessions',
        title: { zh: '会话与并行', en: 'Sessions and parallelism' },
        desc: {
          zh: '交接后的新会话、子会话用什么权限和 preset，以及并行规模与工作树。',
          en: 'Permissions, presets and parallelism for handoff successors, workers and worktrees.',
        },
        fields: [
          { key: 'agentPreset', label: { zh: '新会话的 preset', en: 'Session preset' }, kind: 'text', primary: true,
            hint: { zh: '交接后的新会话与子会话默认使用的 agent preset；留空继承当前会话。', en: 'Agent preset for handoff successors and workers; empty inherits the current session.' } },
          { key: 'inheritPermission', label: { zh: '新会话继承权限预设', en: 'Inherit permission preset' }, kind: 'boolean', primary: true,
            hint: { zh: '接力会话和子会话沿用上一个会话的沙箱模式与审批策略；关闭后使用 DSH 默认预设。', en: 'Handoff successors and workers keep the previous sandbox mode and approval policy; when off they use the DSH default preset.' } },
          { key: 'workerApproval', label: { zh: '自建会话的审批', en: 'Approval for spawned sessions' }, kind: 'select', primary: true,
            options: [
              { value: 'inherit', label: { zh: '跟随继承的预设', en: 'Follow the inherited preset' } },
              { value: 'ask', label: { zh: '每次询问', en: 'Ask every time' } },
              { value: 'never', label: { zh: '从不询问', en: 'Never ask' } },
            ],
            hint: { zh: '在继承权限之后再覆盖审批策略：跟随预设不覆盖；每次询问在无人值守时会一直等；从不询问时越权操作直接失败并记为阻塞。开了「链头可批准」时工作会话、配了飞书审批人时插件开的所有会话改用 ask（每次询问），否则链头和飞书都收不到审批请求。', en: 'Overrides the approval policy after inheriting the preset: follow does not override; ask waits forever unattended; never fails elevated actions as a blocker. With "Head may approve" on (workers) or Feishu approvers set (every session the plugin opens) it becomes ask, or neither would get a request.' } },
          { key: 'maxConcurrentSessions', label: { zh: '后台会话并发上限', en: 'Background session limit' }, kind: 'int', min: 0, max: 16, primary: true,
            hint: { zh: '插件自行开的接力、工作、评审会话最多同时几个（1–16，0 = 按本机核数和内存自动定，2 到 8）；你自己的会话不计入，满了自动排队重试。', en: 'Most relay, worker and review sessions the plugin runs at once (1–16; 0 = set from this computer\'s cores and memory, 2 to 8); your own sessions do not count, and extra work queues and retries.' } },
          { key: 'maxClusterSessions', label: { zh: '集群最多分几组', en: 'Cluster group limit' }, kind: 'int', min: 1, max: 12, primary: true,
            hint: { zh: '集群模式一次最多开几个并行会话组（1–12）。', en: 'Most parallel groups one cluster launch may open (1–12).' } },
          { key: 'worktreeConcurrency', label: { zh: '工作树并发上限', en: 'Worktree concurrency' }, kind: 'int', min: 1, max: 12, primary: true,
            hint: { zh: '每条链同时活跃的独立工作树组数量（1–12）；空间或名额不足时自动排队重试。', en: 'Active dedicated-worktree groups per chain (1–12); groups queue and retry when space or slots run out.' } },
          { key: 'worktreeReserveGiB', label: { zh: '磁盘保留空间', en: 'Reserved disk space' }, kind: 'number', min: 0, step: 0.5, unit: 'gib', primary: true,
            hint: { zh: '工作树所在卷至少保留这么多空闲空间。', en: 'Free space kept on the worktree volume.' } },
          { key: 'workerMcp', label: { zh: '工作会话加载 MCP', en: 'MCP tools in worker sessions' }, kind: 'select',
            options: [
              { value: 'all', label: { zh: '全部加载', en: 'Load all' } },
              { value: 'relay', label: { zh: '仅接力工具', en: 'Relay tools only' } },
            ],
            hint: { zh: '仅接力工具：工作会话不加载用户 MCP 工具，上下文更小、启动更快，仍保留 DSH 内置工具；全部：加载所有 MCP。', en: 'Relay tools only: workers skip user MCP tools for a smaller, faster context while keeping DSH built-ins; all: load every MCP server.' } },
          { key: 'headApprovesWorkers', label: { zh: '链头可批准工作会话的越权请求', en: 'Head may approve worker requests' }, kind: 'boolean',
            hint: { zh: '开启后，工作会话等待批准的工具调用也会告诉链头，链头可用 relay_control 批准或拒绝；只限本链工作会话，不含提问，不记成长期规则。生产数据、凭证、主分支、部署发版仍应留给人；面板和飞书照旧可批，先到先算。「自建会话的审批」为 never 时工作会话自动改用 ask；为 inherit 时跟链头，链头是 never 就不生效，要改成 ask。', en: 'Workers tell the chain head about tool calls waiting for approval, and the head may approve or deny them via relay_control; limited to this chain workers, excludes questions, never saved as long-term rules. Leave production data, credentials, the main branch, deploys and releases to a human; the panel and Feishu can still approve, and the first answer counts. With "Approval for spawned sessions" on never the workers use ask instead; on inherit they follow the head, and when the head is on never nothing is asked: set it to ask.' } },
          { key: 'worktreeRoot', label: { zh: '工作树存放目录', en: 'Worktree root' }, kind: 'text',
            hint: { zh: '留空放在仓库旁边；也可以填仓库外的绝对路径。', en: 'Empty places worktrees beside the repository; an absolute path outside the repository is also accepted.' } },
          { key: 'worktreeSymlinkDirectories', label: { zh: '链接进工作树的目录', en: 'Linked directories' }, kind: 'text',
            hint: { zh: '相对仓库根的目录，逗号或空格分隔（如 node_modules dist）；新建组工作树时从主检出链接进去。', en: 'Repository-relative directories, comma or space separated (e.g. node_modules dist), linked from the main checkout into each new worktree.' } },
          { key: 'worktreeSparsePaths', label: { zh: '工作树稀疏检出目录', en: 'Sparse checkout paths' }, kind: 'text',
            hint: { zh: '相对仓库根的目录，逗号或空格分隔；填了只检出这些目录，留空检出全部。', en: 'Repository-relative directories, comma or space separated; only these are checked out when set, everything when empty.' } },
          { key: 'worktreeBudgetGiB', label: { zh: '每个工作树预算', en: 'Worktree budget' }, kind: 'number', min: 0.1, step: 0.5, unit: 'gib',
            hint: { zh: '按每组预计占用多少空间来估算能开几个并发工作树。', en: 'Estimated space per worktree used to size how many groups may run at once.' } },
        ],
      },
      {
        id: 'gates',
        title: { zh: '验证与门禁', en: 'Verification and gates' },
        desc: {
          zh: '功能怎样算通过、何时需要你确认，以及评审与复验的规则。',
          en: 'What counts as passing, when you must confirm, and how review and final verification run.',
        },
        fields: [
          { key: 'pluginVerify', label: { zh: '插件执行验证', en: 'Plugin runs verification' }, kind: 'boolean', primary: true,
            hint: { zh: '标通过时由插件执行 verify 命令，结束时重跑；关闭后回到看证据文本的旧规则。', en: 'The plugin runs each verify command on a pass claim and re-runs all at finish; when off, written evidence alone counts.' } },
          { key: 'requireCommandApproval', label: { zh: '验证命令需人工批准', en: 'Approve verify commands' }, kind: 'boolean', primary: true,
            hint: { zh: '每条 verify 命令首次执行前要你在面板批准（插件在会话沙箱外执行命令）。', en: 'Each verify command needs your approval in the panel before its first run (the plugin runs commands outside the session sandbox).' } },
          { key: 'verifyTimeoutSeconds', label: { zh: '验证命令超时', en: 'Verify timeout' }, kind: 'int', min: 5, max: 86400, unit: 'seconds', primary: true,
            hint: { zh: '单条 verify 命令最多跑多久（5–86400 秒）；超时杀掉进程树并按失败处理。', en: 'Longest a single verify command may run (5–86400 s) before its process tree is killed and counted as failed.' } },
          { key: 'finishMinFreeGiB', label: { zh: '收尾前最少空闲空间', en: 'Minimum free space before finish' }, kind: 'number', min: 0, step: 0.5, unit: 'gib', primary: true,
            hint: { zh: '结束链时工作区所在盘剩余少于这个数就不跑复验并直接说明；0 不检查。', en: 'Skip the final re-run and say so when the workspace volume has less free space than this; 0 disables the check.' } },
          { key: 'independentReview', label: { zh: '独立评审', en: 'Independent review' }, kind: 'boolean', primary: true,
            hint: { zh: 'finish 后开一个只读评审会话，对照 SPEC 与 PLAN 核验交付。', en: 'After finish, a fresh read-only review session checks the delivery against SPEC and PLAN.' } },
          { key: 'featureReview', label: { zh: '功能级评审', en: 'Feature review' }, kind: 'boolean', primary: true,
            hint: { zh: '每个功能通过后开只读会话单独审它，不符就重开（需开启独立评审）。', en: 'Review each passing feature in its own read-only session and reopen it on a mismatch (requires independent review).' } },
          { key: 'reviewModel', label: { zh: '评审用的模型', en: 'Review model' }, kind: 'text', primary: true, suggest: 'models',
            hint: { zh: '留空时评审跟链头用同一个模型。换一个模型来审，能看出写代码的模型自己看不到的问题；填「服务商/模型」，推理强度加空格写在后面。三种评审和交付走查都用它。注意：代码会发给这家服务商，并按它的价格计费。用不了时自动改用链头的模型，并提醒你。', en: 'Empty: reviews run on the chain head\'s model. Another model sees what the one that wrote the code does not. Enter provider/model, with a reasoning effort after a space; every review and the delivery walk use it. The code is sent to that provider and billed at its price. When it cannot be used, reviews go on with the head\'s model and you are told.' } },
          { key: 'maxReviewRounds', label: { zh: '评审轮数上限', en: 'Review round limit' }, kind: 'int', min: 1, max: 20, primary: true,
            hint: { zh: '独立评审连续不通过几轮后交给你决定（1–20）。', en: 'Failed review rounds before the decision goes to you (1–20).' } },
          { key: 'requireHumanFinish', label: { zh: '完成后需人工确认', en: 'Human sign-off' }, kind: 'boolean', primary: true,
            hint: { zh: '评审与复验通过后等你在面板确认完成；关闭后评审通过即完成。', en: 'Wait for your confirmation in the panel after review and final verification pass; when off the chain finishes once review passes.' } },
          { key: 'autoMergeOnFinish', label: { zh: '结束时自动合并 worktree 组', en: 'Merge worktrees on finish' }, kind: 'boolean', primary: true,
            hint: { zh: '功能全部通过、只差合并时由结束流程合并；关闭后在面板逐组合并。', en: 'The finish flow merges worktree groups once their features all pass and only merging is left; when off merge each group from the panel.' } },
          { key: 'requireHumanAcceptedCoverage', label: { zh: '部分验证需人工接受', en: 'Accept partial coverage' }, kind: 'boolean', primary: true,
            hint: { zh: '只做到部分验证的功能，要你接受后链才能完成。', en: 'Features verified only partly need your acceptance before the chain can finish.' } },
          { key: 'baselineTrialTimeoutSeconds', label: { zh: '验证试跑超时', en: 'Trial run timeout' }, kind: 'int', min: 5, max: 86400, unit: 'seconds',
            hint: { zh: '命令刚批准、功能开工前的试跑时限（5–86400 秒）；测试文件还没写好的命令会跳过试跑，verifyFull 仍用验证命令超时。', en: 'Time allowed for the baseline trial right after approval and before work starts (5–86400 s); commands without their test files yet are skipped, and verifyFull keeps the verify timeout.' } },
          { key: 'finishStopEarly', label: { zh: '复验先跑上次失败的命令', en: 'Retry failures first' }, kind: 'boolean',
            hint: { zh: '结束链复验时先跑上一轮失败的命令；仍然失败就停在这里、不跑其余命令。', en: 'At finish, run commands that failed last round first and stop there when they fail again.' } },
          { key: 'verifySandbox', label: { zh: '验证命令在链头沙箱里跑', en: 'Run verify commands in the head\'s sandbox' }, kind: 'boolean',
            hint: { zh: '开启后验证命令由宿主的壳（Windows 上是 PowerShell）按链头会话的沙箱策略执行，本次运行目录和它的临时目录另加为可写；Git Bash 语法的命令会失败，宿主没有壳或沙箱策略时不执行。', en: 'Verify commands run through the host\'s shell (PowerShell on Windows) under the head session\'s sandbox policy, with the run\'s folder and its temporary folder writable on top; a command written in Git Bash syntax fails, and without a host shell or sandbox policy nothing runs.' } },
          { key: 'verifyPassEnv', label: { zh: '放行给验证命令的环境变量', en: 'Environment variables passed to verify commands' }, kind: 'list',
            hint: { zh: '变量名，逗号或空格分隔（如 NPM_TOKEN GH_TOKEN）；插件按名字从宿主环境取值传给验证命令，不记录值。', en: 'Variable names, separated by commas or spaces (such as NPM_TOKEN GH_TOKEN); the plugin takes their values from the host\'s environment by name and never records them.' } },
          { key: 'verifyLanePerWorktree', label: { zh: '工作树分组的验证并行跑', en: 'Parallel verify per worktree' }, kind: 'boolean',
            hint: { zh: 'worktree 分组的验证不排在整条链的验证队列后面，同时跑几条按本机 CPU 和内存余量定；和别的命令同时跑时失败的，单独再跑一次才算数。', en: 'Worktree groups verify beside the rest of the chain instead of queuing behind it, as many at once as this computer has CPU and memory for; one that fails beside others runs again alone before it counts.' } },
          { key: 'finishCopies', label: { zh: '收尾复验同时用几份工作副本', en: 'Working copies for the final run' }, kind: 'int', min: 0, max: 8,
            hint: { zh: '结束链复验时，工作区和它的几份副本同时跑验证命令；0 = 按本机核数、内存、磁盘和预计时长自动定（8 核以下不开副本），1 = 只在工作区跑。命令要先批准时，副本里要装依赖的项目自动时不开副本；填 2 以上就是同意插件在副本里装依赖。副本里失败的会回工作区再跑一次，以工作区为准。', en: 'At finish, verify commands run in the workspace and in copies of it at once; 0 = set from this computer\'s cores, memory and disk and the expected time (no copies below 8 cores), 1 = the workspace alone. While commands need approval, a project whose copies need their dependencies installed gets none at 0; 2 or more allows the plugin to install them in the copies. What fails in a copy runs again in the workspace, which decides.' } },
          { key: 'requireAcceptance', label: { zh: '要求验收条目', en: 'Require acceptance items' }, kind: 'boolean',
            hint: { zh: '冻结或追加功能时，每个功能至少要有一条可观察的 acceptance 验收条目。', en: 'Every feature needs at least one observable acceptance item when the list is frozen or appended.' } },
          { key: 'requireStrongEvidence', label: { zh: '要求命令输出作证据', en: 'Require command-like evidence' }, kind: 'boolean',
            hint: { zh: '功能通过必须附带像命令结果的证据；验证只打印自由文本的项目可以关掉。', en: 'A pass claim must carry evidence that looks like a command result; turn it off for projects whose verification prints free-form prose.' } },
          { key: 'autoPickRecommended', label: { zh: '跳过权限时自动采用推荐项', en: 'Auto-pick recommended when approval is off' }, kind: 'boolean',
            hint: { zh: '会话以完全访问权限（不再询问审批）运行时，要人选的阻塞直接按会话推荐的选项走并记为可推翻的裁定；带接受部分覆盖或豁免整体验证的选项仍等人。', en: 'With full access (no approval prompts) the option the session recommends is taken for human-choice blockers and logged as an overturnable ruling; options that accept partial coverage or waive full verification still wait for you.' } },
        ],
      },
      {
        id: 'notify',
        title: { zh: '通知', en: 'Notifications' },
        desc: {
          zh: '有待办、阻塞或授权请求时怎么提醒你；站内面板始终显示，不需要设置。',
          en: 'How to reach you for pending items, blockers or approval requests; the in-panel inbox always shows them.',
        },
        fields: [
          { key: 'notifyEnabled', label: { zh: '启用外部通知', en: 'External notifications' }, kind: 'boolean', primary: true,
            hint: { zh: '有待办时通过 Webhook 或本机命令提醒；关掉只保留站内面板。', en: 'Send pending items through the webhook or local command; when off only the in-panel inbox shows them.' } },
          { key: 'notifyWebhook', label: { zh: '通知 Webhook', en: 'Notification webhook' }, kind: 'text', secret: true, primary: true,
            hint: { zh: 'POST JSON；飞书或 Lark 自定义机器人地址会自动按文本消息格式发送。地址存进 DSH 凭据服务，不写进配置文件。留空即关闭；已设置的值不回显。', en: 'Posts JSON; a Feishu or Lark custom bot URL automatically switches to text-message format. It is stored in the DSH credential service, not in the config file. Leave empty to turn off; a stored value is never shown again.' } },
          { key: 'notifyCommand', label: { zh: '通知命令', en: 'Notification command' }, kind: 'text', secret: true, primary: true,
            hint: { zh: '有待办时以 shell 执行，内容在 RELAY_NOTICE_* 环境变量里：调用一个脚本，在脚本里读环境变量（PowerShell $env:RELAY_NOTICE_TEXT），不要在命令行里写 %RELAY_NOTICE_TEXT% 或任何 %RELAY_NOTICE_...% 引用，包括 %RELAY_NOTICE_TEXT:~0,120% 这类子串写法和 %RELAY_NOTICE_TEXT:a=b% 这类替换写法（Windows 会把正文当命令执行，插件不执行这种命令，保存时也会警告）。留空即关闭；已设置的值不回显。', en: 'Run through the shell when something is waiting, with the content in RELAY_NOTICE_* variables: call a script and read them there (PowerShell $env:RELAY_NOTICE_TEXT); a command line with %RELAY_NOTICE_TEXT% or any %RELAY_NOTICE_...% reference is refused, including substring forms like %RELAY_NOTICE_TEXT:~0,120% and replacement forms like %RELAY_NOTICE_TEXT:a=b%, as Windows would run the text; saving warns too. Leave empty to turn off; a stored value is never shown again.' } },
          { key: 'feishuEnabled', label: { zh: '飞书侧挂', en: 'Feishu companion' }, kind: 'boolean', primary: true,
            hint: { zh: '用自建飞书应用把待办和 DSH 工具授权发成交互卡片，按钮经长连接回到本机；未连接或未配置审批人时回退到 DSH 原生界面。', en: 'Push pending items and DSH tool approvals as interactive cards through your own Feishu app; button presses return over the long connection. Falls back to the DSH native UI when disconnected or no approver is configured.' } },
          { key: 'feishuAppId', label: { zh: '飞书 App ID', en: 'Feishu App ID' }, kind: 'text',
            hint: { zh: '飞书开放平台自建应用的 App ID（cli_…）。', en: 'App ID of your self-built app on the Feishu open platform (cli_…).' } },
          { key: 'feishuAppSecret', label: { zh: '飞书 App Secret', en: 'Feishu App Secret' }, kind: 'text', secret: true,
            hint: { zh: '飞书应用密钥，存进 DSH 凭据服务，不写进配置文件。留空并保存即清除；已设置的值不回显。', en: 'Feishu app secret, stored in the DSH credential service, not in the config file. Save an empty value to clear it; a stored value is never shown again.' } },
          { key: 'feishuChatId', label: { zh: '飞书会话 ID', en: 'Feishu chat ID' }, kind: 'text',
            hint: { zh: '群 oc_… 或个人 ou_…；留空自动查找机器人所在的群。', en: 'Group oc_… or person ou_…; empty finds the bot group automatically.' } },
          { key: 'feishuApprovers', label: { zh: '飞书审批人 open_id', en: 'Feishu approvers' }, kind: 'text',
            hint: { zh: '允许按卡片和远程授权的 open_id（ou_…），逗号分隔；为空时远程授权回退到 DSH 原生界面。', en: 'open_ids (ou_…) allowed to press cards and approve remotely, comma separated; when empty remote approvals fall back to the DSH native UI.' } },
        ],
      },
      {
        id: 'budget',
        title: { zh: '费用与预算', en: 'Cost and budget' },
        desc: {
          zh: '只估算、不是账单：按 DSH 原生 token 用量与高峰单价计算；DeepSeek 官方渠道闲时自动半价（工作日北京时间 9:00–12:00、14:00–18:00 为高峰，法定节假日除外）。单价全为 0 且没有旧链估算时不显示费用。',
          en: 'Estimates only, not a bill: computed from DSH native token usage at the peak rates; DeepSeek official routes are half price off-peak (peak is Mon–Fri 09:00–12:00 and 14:00–18:00 Beijing time, public holidays excluded). Cost stays hidden while rates are 0 and no legacy chain has an estimate.',
        },
        fields: [
          { key: 'maxChainTokens', label: { zh: '单链 Token 上限', en: 'Chain token cap' }, kind: 'int', min: 0, primary: true,
            hint: { zh: '累计输入（含缓存）与输出 token 达到这个数就阻塞；0 表示不限。', en: 'Block the chain at this many cumulative input (including cache) and output tokens; 0 means no cap.' } },
          { key: 'maxChainCostCny', label: { zh: '单链费用上限', en: 'Chain cost cap' }, kind: 'number', min: 0, max: 1000000, step: 0.1, unit: 'cny', primary: true,
            hint: { zh: '估算费用达到这个数就阻塞；0 表示不限。', en: 'Block the chain when its estimated cost reaches this much; 0 means no cap.' } },
          { key: 'inputCnyPerMillion', label: { zh: '输入单价', en: 'Input rate' }, kind: 'number', min: 0, max: 1000000, step: 0.01, unit: 'cnyPerM', primary: true,
            hint: { zh: '高峰时每百万未缓存输入 token 的价格；官方渠道闲时按一半估算。', en: 'Peak price per million uncached input tokens; official routes pay half off-peak.' } },
          { key: 'cachedCnyPerMillion', label: { zh: '缓存输入单价', en: 'Cached input rate' }, kind: 'number', min: 0, max: 1000000, step: 0.01, unit: 'cnyPerM', primary: true,
            hint: { zh: '高峰时每百万缓存读取 token 的价格。', en: 'Peak price per million cached input tokens.' } },
          { key: 'outputCnyPerMillion', label: { zh: '输出单价', en: 'Output rate' }, kind: 'number', min: 0, max: 1000000, step: 0.01, unit: 'cnyPerM', primary: true,
            hint: { zh: '高峰时每百万输出 token 的价格。', en: 'Peak price per million output tokens.' } },
        ],
      },
      {
        id: 'aftercare',
        title: { zh: '结束之后', en: 'After a chain ends' },
        desc: {
          zh: '链真正完成后不会自动开新会话；需要时在面板的已完成任务里手动点「交付走查」（从用户入口走一遍交付的功能，只读，找到的问题由你确认）、「开始复盘」（查这条链跑得顺不顺、缺陷漏在哪一关）或「深度审查插件源码」（审查的是 longtask-relay 插件自己，不是这条链做出来的东西；只写报告，不改代码）。',
          en: 'A finished chain does not open a new session by itself; in the panel press “Walk the delivery” (walks what was delivered from the user\'s entries, read-only; you confirm what it finds), “Start follow-up” (how the chain ran, and where its defects slipped through) or “Deep review of the plugin source” (reviews the longtask-relay plugin itself, not what the chain delivered; writes a report and changes no code).',
        },
        fields: [
          { key: 'aftercareEnabled', label: { zh: '启用结束后复盘', en: 'Enable manual follow-up' }, kind: 'boolean', primary: true,
            hint: { zh: '打开后，已完成的链会在面板里显示「交付走查」「开始复盘」和「深度审查插件源码」三个按钮，点哪个才会开哪个新会话。同一时间只跑一个复盘会话，多个任务排队。', en: 'When on, finished chains show “Walk the delivery”, “Start follow-up” and “Deep review of the plugin source” in the panel; pressing one opens its session. One follow-up runs at a time; tasks queue.' } },
          { key: 'aftercarePromptFile', label: { zh: '提示词文件', en: 'Prompt file' }, kind: 'text', primary: true,
            hint: { zh: '普通复盘用的 UTF-8 文本文件，触发时将原文投递给新会话；相对路径相对 <DSH_HOME>/longtask-relay/aftercare。留空使用内置的复盘提示词。', en: 'UTF-8 text file for the normal follow-up, delivered verbatim to the new session; relative paths resolve under <DSH_HOME>/longtask-relay/aftercare. Required when manual follow-up is on.' } },
          { key: 'aftercareDeepPromptFile', label: { zh: '深度审查提示词文件', en: 'Deep review prompt file' }, kind: 'text', primary: true,
            hint: { zh: '留空使用内置的提示词（多维度审查 longtask-relay 插件源码，只写报告，不改代码）；想让它直接改代码，就在自己的提示词里写明；相对路径相对 <DSH_HOME>/longtask-relay/aftercare。', en: 'Empty uses the built-in prompt (multi-dimensional review of the longtask-relay source; writes a report and changes no code); to have it change the code, say so in a prompt of your own; relative paths resolve under <DSH_HOME>/longtask-relay/aftercare.' } },
          { key: 'aftercareCwd', label: { zh: '新会话工作目录', en: 'Working directory' }, kind: 'text', primary: true,
            hint: { zh: '绝对路径，两档共用；留空时普通复盘用刚结束那条链的工作区，深度审查用报告目录（这样改不到插件源码；用自己的提示词时是插件自身的目录）。', en: 'Absolute path shared by both tiers; empty uses the finished chain workspace for the normal follow-up, and for the deep review the report directory, from where it cannot change the plugin source (the plugin directory with a prompt of your own).' } },
          { key: 'aftercareAgentPreset', label: { zh: '新会话 preset', en: 'Session preset' }, kind: 'text', primary: true,
            hint: { zh: '留空使用宿主默认 preset。', en: 'Empty uses the host default preset.' } },
        ],
      },
      {
        id: 'advanced',
        title: { zh: '高级', en: 'Advanced' },
        desc: {
          zh: '真理源位置、提交要求，以及旧版本保留的兼容字段。',
          en: 'Truth source location, commit behavior and compatibility fields kept from earlier versions.',
        },
        fields: [
          { key: 'truthDir', label: { zh: '真理源目录', en: 'Truth source directory' }, kind: 'text', required: true, primary: true,
            hint: { zh: '工作区内保存任务定义、进度与交接说明的目录，相对工作区路径，默认 .relay。', en: 'Workspace-relative directory holding task definitions, progress and handoff notes; .relay by default.' } },
          { key: 'commitTruth', label: { zh: '要求提交真理源', en: 'Ask sessions to commit truth files' }, kind: 'boolean', primary: true,
            hint: { zh: '收尾与初始化提示里是否要求会话提交真理源文件。', en: 'Whether wrap-up and initialization prompts ask the session to commit truth-source files.' } },
        ],
      },
    ]

    /**
     * Build the locale dictionaries for CONFIG_GROUPS: group titles and
     * descriptions, field labels and hints, option labels and unit labels.
     * Keys are stable (`cfg_<field>_label` and so on) so both editors route
     * every visible string through the Client locale service.
     */
    const CONFIG_STRINGS = { zh: {}, en: {} }
    for (const lang of ['zh', 'en']) {
      for (const [unit, label] of Object.entries(CONFIG_UNITS)) CONFIG_STRINGS[lang][`cfg_unit_${unit}`] = label[lang]
      for (const group of CONFIG_GROUPS) {
        CONFIG_STRINGS[lang][`cfg_group_${group.id}_title`] = group.title[lang]
        if (group.desc !== undefined) CONFIG_STRINGS[lang][`cfg_group_${group.id}_desc`] = group.desc[lang]
        for (const field of group.fields) {
          CONFIG_STRINGS[lang][`cfg_${field.key}_label`] = field.label[lang]
          CONFIG_STRINGS[lang][`cfg_${field.key}_hint`] = field.hint[lang]
          for (const option of field.options ?? []) CONFIG_STRINGS[lang][`cfg_${field.key}_opt_${option.value}`] = option.label[lang]
        }
      }
    }

    const CSS = `
/* One spacing scale for every surface: blocks are separated by --relay-gap,
   cards are padded by --relay-pad, and list rows share one row rhythm. */
.relay-page, .relay-tab, .relay-config, .relay-launch-dock { --relay-hue: var(--dsw-alias-border-l3); --relay-tone: var(--dsw-alias-state-success-primary); --relay-ease: var(--ds-transition-duration, 0.2s) var(--ds-ease-in-out, ease-in-out); --relay-gap: 12px; --relay-pad: 12px; --relay-row: 6px; --relay-line: 18px; }
.relay-page { box-sizing: border-box; display: flex; flex-direction: column; width: 100%; min-width: 0; height: 100%; min-height: 0; overflow: hidden; container: relay / inline-size; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-size: 13px; }
.relay-scroll { flex: auto; min-height: 0; overflow-y: auto; scrollbar-gutter: stable; }
.relay-content { padding: 0 var(--relay-pad) calc(var(--relay-pad) + 4px); }
.relay-tab { box-sizing: border-box; height: 100%; overflow-y: auto; padding: var(--relay-pad) var(--relay-pad) 16px; container: relay / inline-size; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-size: 13px; }
.relay-head { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; padding-top: 16px; margin-bottom: var(--relay-gap); }
/* Title and the chain / trash switch form the left group; the version and the
   two icon actions sit on the right. */
.relay-head-main { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; flex: 1 1 auto; min-width: 0; }
.relay-title { flex: none; min-width: 0; margin: 0; font-size: 20px; font-weight: 500; line-height: 28px; white-space: nowrap; }
.relay-head-actions { display: flex; align-items: center; gap: 4px; flex: none; margin-left: auto; }
.relay-panel-tabs { display: flex; align-items: center; flex: none; }
/* Header readouts (account balance, selected chain's estimated cost): compact
   pills that wrap with the title row like the rest of the header. */
.relay-head-stat { box-sizing: border-box; display: inline-flex; align-items: center; gap: 5px; flex: none; height: 26px; max-width: 100%; padding: 0 10px; overflow: hidden; border: 1px solid var(--dsw-alias-border-l2); border-radius: 999px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font-size: 12px; font-weight: 600; line-height: 24px; white-space: nowrap; text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
.relay-head-stat-label { color: var(--dsw-alias-label-secondary); font-weight: 400; }
/* Pending-attention count on the sidebar's relay row: quiet inline number in
   the expanded sidebar, filled count bubble over the icon when collapsed
   (same pattern as the built-in review panel count). */
.relay-nav-count { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 16px; font-weight: 600; font-variant-numeric: tabular-nums; }
.relay-nav-count:not([data-wide]) { display: inline-block; box-sizing: border-box; min-width: 14px; padding: 0 3px; border-radius: 999px; background: var(--dsw-alias-state-business-primary); color: var(--dsw-alias-label-primary-foreground); font-size: 10px; line-height: 14px; text-align: center; }
.relay-visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.relay-version { min-width: 0; max-width: 240px; margin-right: 4px; overflow: hidden; color: var(--dsw-alias-label-tertiary); font-size: 12px; white-space: nowrap; text-overflow: ellipsis; }
/* Header actions are icon controls: a label would crowd the title row. */
/* A manual refresh spins until the Host answers (or 400ms, whichever is later). */
@keyframes relay-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .relay-icon-btn.is-busy svg { animation: none; } }
.relay-card.is-update { border-color: var(--relay-tone); }
.relay-update { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.relay-update-text { flex: 1; min-width: 0; }

/* One line per tile: the label and its number share a baseline, and the
   explanation sits under them, so the strip stays one thin band instead of
   three stacked lines above the chain list. */

.relay-card { box-sizing: border-box; min-width: 0; margin-bottom: var(--relay-gap); padding: var(--relay-pad); background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l2); border-radius: 10px; }
body:not([data-ds-dark-theme]) .relay-card { border-radius: 12px; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06); }
/* The scroll container and the detail column own the trailing space; a last
   card must not add a gap the reader cannot see past. */
.relay-content > .relay-card:last-child, .relay-detail > .relay-card:last-child { margin-bottom: 0; }
.relay-card-title { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; min-height: 24px; margin-bottom: 10px; font-weight: 600; }
.relay-card-title-text { display: inline-flex; align-items: center; gap: 6px; flex: none; white-space: nowrap; }
.relay-card-title-text svg { flex: none; color: var(--dsw-alias-label-secondary); }
.relay-card-sub { min-width: 0; margin-left: auto; overflow: hidden; color: var(--dsw-alias-label-secondary); font-size: 12px; font-weight: 400; text-overflow: ellipsis; white-space: nowrap; }
.relay-card-tools { display: flex; align-items: center; gap: 6px; margin-left: auto; }
.relay-card-tools + .relay-card-sub { margin-left: 0; }

.relay-btn { box-sizing: border-box; display: inline-flex; align-items: center; height: 24px; padding: 0 9px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; line-height: 22px; white-space: nowrap; cursor: pointer; transition: border-color var(--relay-ease), background-color var(--relay-ease); }
.relay-btn:hover:not(:disabled) { border-color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-interactive-bg-hover); }
.relay-btn:disabled { opacity: 0.45; cursor: default; }
.relay-btn.is-primary { border-color: var(--dsw-alias-border-l3); color: var(--dsw-alias-label-primary); font-weight: 600; }
.relay-btn.is-cta { height: 32px; padding: 0 16px; border-color: transparent; border-radius: 8px; background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); font-size: 13px; font-weight: 600; line-height: 30px; }
.relay-btn.is-cta:hover:not(:disabled) { border-color: transparent; background: var(--dsw-alias-button-primary-hover); }
.relay-btn.is-danger { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 55%, var(--dsw-alias-border-l2)); color: var(--dsw-alias-state-error-primary); font-weight: 600; }
.relay-btn.is-small { height: 20px; padding: 0 7px; font-size: 11px; line-height: 18px; }
.relay-page button:focus-visible, .relay-tab button:focus-visible, .relay-launch-dock button:focus-visible, .relay-config button:focus-visible, .relay-config input:focus-visible, .relay-config select:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }

/* Segmented switch: the selected button carries its own tint. A tinted track
   with a white selection disappeared on white cards, where the unselected
   buttons read as the selected one. */

.relay-status { display: inline-flex; align-items: center; flex: none; height: 18px; padding: 0 8px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 999px; font-size: 11px; font-weight: 600; line-height: 16px; white-space: nowrap; color: var(--dsw-alias-label-secondary); }
.relay-status.is-active, .relay-status.is-running { color: var(--dsw-alias-state-success-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 40%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent); }
.relay-status.is-paused, .relay-status.is-initializing, .relay-status.is-planning, .relay-status.is-warn { color: var(--dsw-alias-state-warn-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 40%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent); }
.relay-status.is-failed { color: var(--dsw-alias-state-error-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 40%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent); }
.relay-status.is-done { color: var(--dsw-alias-state-business-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 40%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent); }
.relay-status.is-unloaded { border-style: dashed; color: var(--dsw-alias-label-tertiary); }
.relay-chip { display: inline-flex; align-items: center; flex: none; height: 17px; padding: 0 6px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 5px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 11px; font-weight: 600; white-space: nowrap; }
.relay-chip.is-warn { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 35%, var(--dsw-alias-border-l2)); color: var(--dsw-alias-state-warn-primary); }
.relay-chip.is-error { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 35%, var(--dsw-alias-border-l2)); color: var(--dsw-alias-state-error-primary); }
.relay-chip.is-success { border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 35%, var(--dsw-alias-border-l2)); color: var(--dsw-alias-state-success-primary); }
.relay-gate.is-error { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, var(--dsw-alias-border-l2)); }
.relay-gate.is-warn { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 40%, var(--dsw-alias-border-l2)); }
.relay-gate.is-success { border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 40%, var(--dsw-alias-border-l2)); }
.relay-gate .relay-text.is-warn { color: var(--dsw-alias-state-warn-primary); }
.relay-gate-file { margin-top: 6px; }
.relay-gate-file > summary { cursor: pointer; font-size: 12px; }
.relay-gate-diff { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 8px; margin-top: 6px; }
.relay-gate-label { font-size: 11px; color: var(--dsw-alias-label-secondary); margin-bottom: 2px; }
.relay-gate-pre { margin: 0; max-height: 260px; overflow: auto; padding: 6px 8px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; background: var(--dsw-alias-bg-layer-2); font-size: 11px; line-height: 15px; white-space: pre-wrap; overflow-wrap: anywhere; }
.relay-chip.is-human { border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 35%, var(--dsw-alias-border-l2)); color: var(--dsw-alias-state-business-primary); }
.relay-chip.is-mode { border-style: dashed; color: var(--dsw-alias-label-tertiary); font-weight: 500; }
.relay-chip.is-cluster { border-style: solid; border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary) 45%, var(--dsw-alias-border-l2)); background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, transparent); color: var(--dsw-alias-state-business-primary); font-weight: 600; }
.relay-pills { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.relay-goal { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.relay-goal-bar { --relay-hue: var(--dsw-alias-brand-primary); max-width: 220px; }
.relay-facts .relay-facts-note { grid-column: 2; }

.relay-text { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; white-space: pre-wrap; overflow-wrap: anywhere; }
.relay-text.is-warn { color: var(--dsw-alias-state-warn-primary); }
.relay-mono { overflow: hidden; color: var(--dsw-alias-label-secondary); font-family: var(--dsw-font-family-mono, ui-monospace, monospace); font-size: 11.5px; text-overflow: ellipsis; white-space: nowrap; }
.relay-tag { color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 16px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.relay-error { display: flex; align-items: flex-start; gap: 7px; margin-bottom: var(--relay-gap); padding: 8px 10px; border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 35%, var(--dsw-alias-border-l2)); border-radius: 8px; background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 7%, var(--dsw-alias-bg-layer-1)); color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: var(--relay-line); overflow-wrap: anywhere; }
.relay-card .relay-error { margin: 8px 0 0; }

.relay-bar { height: 4px; border-radius: 999px; background: color-mix(in srgb, var(--dsw-alias-label-tertiary) 22%, transparent); overflow: hidden; }
.relay-bar-fill { height: 100%; border-radius: 999px; background: var(--relay-hue); transition: width var(--relay-ease); }
.relay-gauge.is-tone-success { --relay-tone: var(--dsw-alias-state-success-primary); }
.relay-gauge.is-tone-warn { --relay-tone: var(--dsw-alias-state-warn-primary); }
.relay-gauge.is-tone-error { --relay-tone: var(--dsw-alias-state-error-primary); }
.relay-gauge.is-tone-muted { --relay-tone: var(--dsw-alias-label-tertiary); }
.relay-gauge { position: relative; height: 6px; border-radius: 3px; background: color-mix(in srgb, var(--dsw-alias-label-tertiary) 22%, transparent); }
.relay-gauge-fill { position: absolute; top: 0; bottom: 0; left: 0; border-radius: 3px; background: var(--relay-tone); transition: width var(--relay-ease); }
.relay-gauge-tick { position: absolute; top: 0; bottom: 0; width: 1px; background: var(--dsw-alias-bg-layer-1); }
.relay-gauge-peak { position: absolute; top: -2px; bottom: -2px; width: 2px; margin-left: -1px; border-radius: 1px; background: var(--dsw-alias-label-primary); opacity: 0.6; }

.relay-attn { display: flex; flex-direction: column; margin: 0; padding: 0; list-style: none; }
.relay-attn-item { border-top: 1px solid var(--dsw-alias-border-l1); }
.relay-attn-item:first-child { border-top: none; }
/* One row per pending decision; the row itself is the action, so the text keeps
   the full width and only a chevron marks it as clickable. */
.relay-attn-row { display: grid; grid-template-columns: 84px minmax(0, 1fr) 14px; align-items: center; column-gap: 10px; box-sizing: border-box; width: calc(100% + 12px); margin: 0 -6px; padding: var(--relay-row) 6px; border: 0; border-radius: 7px; background: transparent; color: inherit; font: inherit; text-align: left; }
.relay-attn-item:first-child .relay-attn-row { padding-top: 0; }
.relay-attn-item:last-child .relay-attn-row { padding-bottom: 0; }
.relay-attn-row.is-action { cursor: pointer; }
.relay-attn-row.is-action:hover { background: var(--dsw-alias-interactive-bg-hover); }
.relay-attn-row.is-action:hover .relay-attn-go { color: var(--dsw-alias-label-primary); }
.relay-attn-kind { color: var(--dsw-alias-state-warn-primary); font-size: 12px; line-height: var(--relay-line); font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.relay-attn-item.is-error .relay-attn-kind { color: var(--dsw-alias-state-error-primary); }
.relay-attn-main { display: flex; flex-direction: column; min-width: 0; gap: 1px; }
/* A blocker's sentence can run to several lines; the attention row keeps two so
   one long external blocker cannot push the whole card down the page. */
.relay-attn-text { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; font-size: 12.5px; line-height: var(--relay-line); overflow-wrap: anywhere; }
.relay-attn-meta { overflow: hidden; color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 15px; text-overflow: ellipsis; white-space: nowrap; }
.relay-attn-go { color: var(--dsw-alias-label-tertiary); font-size: 15px; line-height: 1; text-align: right; }
.relay-card.is-attn { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 40%, var(--dsw-alias-border-l2)); }

.relay-split { display: grid; grid-template-columns: minmax(240px, 300px) minmax(0, 1fr); align-items: start; gap: var(--relay-gap); }
.relay-rail { position: sticky; top: 0; max-height: calc(100vh - 32px); margin-bottom: 0; padding: var(--relay-pad); overflow-y: auto; }
.relay-rows { display: flex; flex-direction: column; gap: 2px; margin: 0; padding: 0; list-style: none; }
:is(.relay-row, .relay-detail, .relay-card).is-active { --relay-hue: var(--dsw-alias-state-success-primary); }
:is(.relay-row, .relay-detail, .relay-card).is-paused, :is(.relay-row, .relay-detail, .relay-card).is-initializing, :is(.relay-row, .relay-detail, .relay-card).is-planning { --relay-hue: var(--dsw-alias-state-warn-primary); }
:is(.relay-row, .relay-detail, .relay-card).is-failed { --relay-hue: var(--dsw-alias-state-error-primary); }
:is(.relay-row, .relay-detail, .relay-card).is-done { --relay-hue: var(--dsw-alias-state-business-primary); }
/* A chain whose sessions are generating: the dot separates it from an idle
   active chain, which otherwise reads the same as any other running chain. */
@media (prefers-reduced-motion: reduce) { .relay-row-status.is-live::before { animation: none; } }

/* The section switch between the track and the feature list is a block of its
   own, so it keeps the same gap below it as any card above it. */
.relay-actions { display: flex; flex: none; flex-wrap: wrap; align-items: center; gap: 6px; }
.relay-actions.is-spaced { margin-top: 8px; }
.relay-confirm-note { flex-basis: 100%; color: var(--dsw-alias-state-error-primary); font-size: 11.5px; line-height: 16px; text-align: right; }
.relay-blocker { display: flex; align-items: flex-start; flex-wrap: wrap; gap: 6px; margin-top: 8px; padding: 6px 8px; border: 1px solid var(--dsw-alias-border-l2); border-left: 2px solid var(--dsw-alias-state-warn-primary); border-radius: 7px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 17px; overflow-wrap: anywhere; }
.relay-blocker.is-external { border-left-color: var(--dsw-alias-state-error-primary); }
.relay-blocker-kind { flex: none; color: var(--dsw-alias-state-warn-primary); font-weight: 600; }
.relay-blocker.is-external .relay-blocker-kind { color: var(--dsw-alias-state-error-primary); }
.relay-facts { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: 4px 12px; margin: 10px 0 0; font-size: 12px; line-height: 18px; }
.relay-facts dt { color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.relay-facts dd { display: flex; align-items: center; gap: 8px; min-width: 0; margin: 0; }
.relay-metas { display: grid; grid-template-columns: repeat(auto-fit, minmax(92px, 1fr)); gap: 6px; margin-top: 10px; }
.relay-meta { display: flex; flex-direction: column; min-width: 0; gap: 1px; padding: 5px 8px; border: 1px solid var(--dsw-alias-border-l2); border-left-width: 2px; border-radius: 7px; background: var(--dsw-alias-bg-layer-2); }
.relay-meta.is-brand { border-left-color: var(--dsw-alias-brand-primary); }
.relay-meta.is-success { border-left-color: var(--dsw-alias-state-success-primary); }
.relay-meta.is-warn { border-left-color: var(--dsw-alias-state-warn-primary); }
.relay-meta.is-error { border-left-color: var(--dsw-alias-state-error-primary); }
.relay-meta.is-business { border-left-color: var(--dsw-alias-state-business-primary); }
.relay-meta-value { color: var(--dsw-alias-label-primary); font-size: 14px; font-weight: 600; line-height: 19px; font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.relay-meta.is-success .relay-meta-value { color: var(--dsw-alias-state-success-primary); }
.relay-meta.is-warn .relay-meta-value { color: var(--dsw-alias-state-warn-primary); }
.relay-meta.is-error .relay-meta-value { color: var(--dsw-alias-state-error-primary); }
.relay-meta.is-business .relay-meta-value { color: var(--dsw-alias-state-business-primary); }
.relay-meta-label { color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 15px; white-space: nowrap; }

@keyframes relay-pulse { from { box-shadow: 0 0 0 0 color-mix(in srgb, var(--dsw-alias-state-success-primary) 55%, transparent); } to { box-shadow: 0 0 0 6px transparent; } }
@media (prefers-reduced-motion: reduce) { .relay-leg.is-running .relay-leg-dot { animation: none; } }
/* The button sits beside a 26px input, so it grows to the same height instead of
   hanging 2px short of it. */
.relay-finish { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-top: 8px; padding: 8px 10px; border: 1px solid color-mix(in srgb, var(--dsw-alias-state-success-primary) 40%, var(--dsw-alias-border-l2)); border-radius: 8px; background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 7%, var(--dsw-alias-bg-layer-1)); }
.relay-finish .relay-input { flex: 1 1 220px; width: auto; min-width: 0; max-width: 100%; }
.relay-blocker-text { flex: 1 1 200px; min-width: 0; }
/* Blocker actions and forms stay inside the blocker/card border: long option
   labels, notes and the recommended explanation wrap instead of overflowing. */
.relay-blocker-actions { display: flex; flex: 1 1 100%; flex-direction: column; align-items: stretch; gap: 6px; min-width: 0; max-width: 100%; }
.relay-blocker-actions > .relay-actions { flex: 1 1 auto; min-width: 0; max-width: 100%; }
.relay-blocker .relay-finish, .relay-blocker-actions .relay-finish, .relay-launch-group > .relay-finish { flex: 1 1 100%; box-sizing: border-box; min-width: 0; max-width: 100%; }
.relay-blocker .relay-input, .relay-blocker-actions .relay-input { min-width: 0; max-width: 100%; }
.relay-blocker .relay-btn, .relay-blocker-actions .relay-btn { box-sizing: border-box; height: auto; min-height: 24px; max-width: 100%; padding-top: 2px; padding-bottom: 2px; white-space: normal; text-align: left; line-height: 18px; overflow-wrap: anywhere; }
.relay-rail-tools { display: flex; flex-direction: column; gap: 6px; margin: 0 0 8px; }
.relay-section-line { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 14px; margin: 0 2px 10px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; font-variant-numeric: tabular-nums; }
.relay-section-line b { color: var(--dsw-alias-label-primary); font-size: 13px; }

.relay-list { display: flex; flex-direction: column; margin: 0; padding: 0; list-style: none; }
.relay-feature { display: grid; grid-template-columns: 16px 46px minmax(0, 1fr); align-items: baseline; column-gap: 8px; padding: var(--relay-row) 0; border-top: 1px solid var(--dsw-alias-border-l1); font-size: 12.5px; line-height: var(--relay-line); }
.relay-feature:first-child { border-top: none; padding-top: 0; }
.relay-check { color: var(--dsw-alias-label-tertiary); font-family: var(--dsw-font-family-mono, ui-monospace, monospace); font-size: 12px; }
.relay-feature.is-done .relay-check { color: var(--dsw-alias-state-success-primary); }
.relay-feature-title { overflow-wrap: anywhere; }
.relay-feature.is-done .relay-feature-title { color: var(--dsw-alias-label-secondary); }
.relay-feature-body { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
/* A verify command row: a chip and the command body. It is not the three-column feature
   grid, so it gets its own row instead of borrowing that layout. */
.relay-feature-tags { display: flex; flex-wrap: wrap; gap: 4px; }
.relay-feature-line { display: flex; gap: 6px; min-width: 0; color: var(--dsw-alias-label-tertiary); font-size: 11.5px; line-height: 16px; }
.relay-feature-line > * { min-width: 0; overflow-wrap: anywhere; }
.relay-feature-line > :first-child:not(:only-child) { flex: none; }
.relay-feature-line code { font-family: var(--dsw-font-family-mono, ui-monospace, monospace); font-size: 11px; }



.relay-empty { display: flex; flex-direction: column; gap: 8px; max-width: 620px; padding: 4px 2px; color: var(--dsw-alias-label-secondary); font-size: 12.5px; line-height: 19px; }
.relay-empty-title { margin: 0; color: var(--dsw-alias-label-primary); font-size: 14px; font-weight: 600; line-height: 20px; }

.relay-banner { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 14px; border-left: 3px solid var(--relay-hue); }
.relay-banner-main { display: flex; flex-direction: column; flex: 1 1 260px; min-width: 0; gap: 4px; }
.relay-banner-title { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; min-width: 0; }
.relay-banner-title b { min-width: 0; font-size: 13.5px; line-height: 19px; overflow-wrap: anywhere; }
.relay-banner-objective { overflow: hidden; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 17px; text-overflow: ellipsis; white-space: nowrap; }
.relay-banner-side { display: flex; align-items: center; flex: 0 1 300px; gap: 10px; min-width: 200px; }
.relay-banner-progress { display: flex; flex-direction: column; flex: 1; gap: 4px; min-width: 0; color: var(--dsw-alias-label-secondary); font-size: 11.5px; line-height: 16px; }
.relay-banner-progress b { color: var(--dsw-alias-label-primary); font-variant-numeric: tabular-nums; }
.relay-children { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); align-items: start; gap: var(--relay-gap); }
.relay-child { display: flex; flex-direction: column; gap: 8px; margin-bottom: 0; border-left: 3px solid var(--relay-hue); }
.relay-child.is-running { --relay-hue: var(--dsw-alias-state-success-primary); }
.relay-child.is-idle, .relay-child.is-waiting { --relay-hue: var(--dsw-alias-state-warn-primary); }
.relay-child.is-retired { --relay-hue: var(--dsw-alias-state-business-primary); }
.relay-child-top { display: flex; align-items: center; gap: 8px; min-width: 0; }
.relay-child-top .relay-mono { flex: 1; min-width: 0; color: var(--dsw-alias-label-primary); font-size: 12px; }
.relay-child .relay-metas { margin-top: 0; }
.relay-child-list { display: flex; flex-direction: column; gap: 3px; margin: 0; padding: 0; list-style: none; }
.relay-child-feature { display: grid; grid-template-columns: 14px 46px minmax(0, 1fr); align-items: baseline; column-gap: 6px; font-size: 12px; line-height: 17px; }
.relay-child-feature.is-done .relay-check { color: var(--dsw-alias-state-success-primary); }
.relay-child-feature.is-done > :last-child { color: var(--dsw-alias-label-secondary); }
.relay-gauge-row { display: flex; align-items: center; gap: 8px; color: var(--dsw-alias-label-secondary); font-size: 11.5px; line-height: 16px; font-variant-numeric: tabular-nums; }
.relay-gauge-row .relay-gauge { flex: 1; }
.relay-task-grid { display: grid; grid-template-columns: minmax(0, 320px) minmax(0, 1fr); align-items: start; gap: var(--relay-gap); }
.relay-task-grid > .relay-card, .relay-task-side > .relay-card:last-child { margin-bottom: 0; }
.relay-task-side { display: flex; flex-direction: column; min-width: 0; }

.relay-config { display: flex; flex-direction: column; gap: 4px; container: relay / inline-size; color: var(--dsw-alias-label-primary); font-size: 13px; }
.relay-config-title { font-size: 14px; font-weight: 600; line-height: 20px; }
.relay-config-note { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
.relay-zones { display: flex; height: 22px; margin: 10px 0 2px; overflow: hidden; border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; font-size: 11px; line-height: 20px; }
.relay-zone { box-sizing: border-box; min-width: 0; padding: 0 6px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-primary); }
.relay-zone.is-work { background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 18%, transparent); }
.relay-zone.is-wrapup { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 24%, transparent); }
.relay-zone.is-handoff { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 22%, transparent); }
.relay-zone-scale { display: flex; justify-content: space-between; color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 15px; font-variant-numeric: tabular-nums; }
.relay-group { display: flex; flex-direction: column; margin-top: 14px; }
.relay-group-title { margin: 0 0 4px; color: var(--dsw-alias-label-secondary); font-size: 12px; font-weight: 600; line-height: 17px; }
.relay-field { display: grid; grid-template-columns: minmax(0, 1fr) 150px; align-items: center; gap: 12px; padding: 8px 0; border-top: 1px solid var(--dsw-alias-border-l1); }
.relay-field-label { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.relay-field-name { display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 8px; font-size: 13px; line-height: 18px; }
.relay-field-key { color: var(--dsw-alias-label-tertiary); font-family: var(--dsw-font-family-mono, ui-monospace, monospace); font-size: 11px; }
.relay-field-hint { color: var(--dsw-alias-label-secondary); font-size: 11.5px; line-height: 16px; }
.relay-input { box-sizing: border-box; width: 100%; height: 26px; padding: 0 8px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; }
.relay-input:focus { border-color: var(--dsw-alias-label-secondary); }
.relay-input.is-invalid { border-color: var(--dsw-alias-state-error-primary); }
.relay-launch-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.relay-launch-name { font-size: 12.5px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.relay-launch-feature { display: flex; align-items: baseline; gap: 8px; padding: 3px 0; font-size: 12.5px; line-height: 18px; }
.relay-launch-feature > span:nth-child(2) { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.relay-launch-feature .relay-input { flex: none; width: auto; max-width: 45%; height: 22px; padding: 0 4px; }
.relay-launch-card { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 30%, var(--dsw-alias-border-l2)); }
.relay-launch-top { display: flex; align-items: flex-start; flex-wrap: wrap; gap: 8px 12px; margin-bottom: 8px; }
.relay-launch-top-main { flex: 1 1 220px; min-width: 0; }
.relay-launch-top-title { color: var(--dsw-alias-label-primary); font-size: 13px; font-weight: 600; line-height: 18px; }
.relay-launch-top-sub { margin-top: 2px; color: var(--dsw-alias-label-secondary); font-size: 11.5px; line-height: 16px; }
.relay-launch-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.relay-launch-confirm { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.relay-launch-ask { color: var(--dsw-alias-label-secondary); font-size: 11.5px; line-height: 16px; }
.relay-launch-note { color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 16px; }
/* Both cards above the composer share the built-in goal bar's dock column:
   same side clearance and dock insets, capped by the composer card's own max
   width, so the launch plan card, the status strip and the composer line up
   and shrink together on narrow windows (ui-goal GoalBar.module.css dock/bar
   rules, ui-conversation ConversationRoot.module.css width axis). */
.relay-launch-dock { box-sizing: border-box; width: calc(100% - var(--dsh-composer-side-clearance) - var(--dsh-composer-side-clearance) - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset)); max-width: calc(var(--dsh-composer-card-max-width) - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset)); margin: 0 auto; padding: var(--relay-pad); border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 30%, var(--dsw-alias-border-l2)); border-radius: 12px; background: color-mix(in srgb, var(--dsw-alias-brand-primary) 5%, var(--dsw-alias-bg-layer-1)); }
.relay-launch-dock-row { display: flex; align-items: flex-start; flex-wrap: wrap; gap: 10px 12px; }
.relay-launch-dock-main { flex: 1 1 240px; min-width: 0; }
.relay-launch-dock-title { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; color: var(--dsw-alias-label-primary); font-size: 12.5px; font-weight: 600; line-height: var(--relay-line); }
.relay-launch-dock-groups { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
.relay-launch-dock-groups .relay-chip { max-width: 100%; overflow: hidden; }
.relay-launch-dock-note { margin-top: 6px; color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 16px; }
.relay-launch-dock-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.relay-launch-dock .relay-error { margin: 8px 0 0; }
.relay-launch-dock .relay-blocker { margin-top: 6px; }
.relay-check-field { display: flex; justify-content: flex-end; }
.relay-switch { position: relative; flex: none; width: 32px; height: 18px; margin: 0; border: 0; border-radius: 9px; background: var(--dsw-alias-border-l3); appearance: none; -webkit-appearance: none; cursor: pointer; transition: background-color var(--relay-ease); }
.relay-switch::after { content: ''; position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 50%; background: var(--dsw-alias-bg-layer-1); transition: transform var(--relay-ease); }
.relay-switch:checked { background: var(--dsw-alias-brand-primary); }
.relay-switch:checked::after { transform: translateX(14px); }
.relay-switch:disabled { opacity: 0.45; cursor: default; }
.relay-config-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-top: 12px; }
.relay-config-status { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 17px; }
.relay-config-status.is-error { color: var(--dsw-alias-state-error-primary); }
.relay-config-status.is-ok { color: var(--dsw-alias-state-success-primary); }

@container relay (max-width: 900px) {
  /* Five tiles stop fitting their label and number side by side; three per
     row keeps both readable instead of ellipsizing the label. */
}
@container relay (max-width: 760px) {
  .relay-split { grid-template-columns: minmax(0, 1fr); }
  .relay-rail { position: static; max-height: 300px; margin-bottom: 0; }
  .relay-task-grid { grid-template-columns: minmax(0, 1fr); }
}
@container relay (max-width: 520px) {
  .relay-children { grid-template-columns: minmax(0, 1fr); }
  .relay-attn-row { grid-template-columns: minmax(0, 1fr) 14px; row-gap: 2px; }
  .relay-attn-kind { grid-column: 1 / -1; }
  .relay-field { grid-template-columns: minmax(0, 1fr); gap: 6px; }
  .relay-check-field { justify-content: flex-start; }
}

/* ==== 1.14 visual refresh: calmer surfaces, stronger hierarchy, clearer actions ==== */
.relay-page, .relay-tab { background: radial-gradient(1100px 420px at 12% -8%, color-mix(in srgb, var(--dsw-alias-brand-primary) 6%, transparent), transparent 70%), radial-gradient(900px 360px at 100% 0%, color-mix(in srgb, var(--dsw-alias-state-success-primary) 4%, transparent), transparent 68%), var(--dsw-alias-bg-base); }
.relay-content { padding: 0 clamp(12px, 1.4vw, 20px) 24px; }
.relay-scroll { scrollbar-width: thin; scrollbar-color: color-mix(in srgb, var(--dsw-alias-label-tertiary) 35%, transparent) transparent; }
.relay-head { position: sticky; top: 0; z-index: 30; margin: 0 calc(-1 * clamp(12px, 1.4vw, 20px)) var(--relay-gap); padding: 10px clamp(12px, 1.4vw, 20px); background: color-mix(in srgb, var(--dsw-alias-bg-base) 86%, transparent); border-bottom: 1px solid color-mix(in srgb, var(--dsw-alias-border-l2) 55%, transparent); backdrop-filter: blur(14px) saturate(1.15); }
.relay-brand { display: flex; align-items: center; gap: 10px; min-width: 0; }
.relay-brand-mark { flex: none; display: grid; place-items: center; width: 32px; height: 32px; border-radius: 10px; color: var(--dsw-alias-label-primary-foreground); background: linear-gradient(135deg, var(--dsw-alias-brand-primary), color-mix(in srgb, var(--dsw-alias-state-business-primary) 72%, var(--dsw-alias-brand-primary))); box-shadow: 0 3px 10px color-mix(in srgb, var(--dsw-alias-brand-primary) 28%, transparent); }
.relay-brand-text { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.relay-title { font-size: 19px; font-weight: 650; line-height: 23px; letter-spacing: -0.01em; }
.relay-brand-sub { overflow: hidden; color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 15px; white-space: nowrap; text-overflow: ellipsis; }
.relay-head-stat { height: 26px; border-color: color-mix(in srgb, var(--dsw-alias-border-l2) 80%, transparent); background: color-mix(in srgb, var(--dsw-alias-bg-layer-1) 78%, transparent); backdrop-filter: blur(8px); }

.relay-card { padding: 14px; border-radius: 14px; border-color: color-mix(in srgb, var(--dsw-alias-border-l2) 82%, transparent); background: color-mix(in srgb, var(--dsw-alias-bg-layer-1) 96%, transparent); transition: border-color var(--relay-ease), box-shadow var(--relay-ease); }
body:not([data-ds-dark-theme]) .relay-card { box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04), 0 4px 14px rgba(0, 0, 0, 0.025); }
.relay-card:hover { border-color: color-mix(in srgb, var(--dsw-alias-border-l3) 72%, var(--dsw-alias-border-l2)); }
.relay-card-title { margin-bottom: 11px; letter-spacing: -0.005em; }
.relay-card-sub { padding: 1px 8px; border-radius: 999px; background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 80%, transparent); color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 17px; }


.relay-card.is-attn { padding: 14px 16px; border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 38%, var(--dsw-alias-border-l2)); background: linear-gradient(135deg, color-mix(in srgb, var(--dsw-alias-state-warn-primary) 7%, var(--dsw-alias-bg-layer-1)), var(--dsw-alias-bg-layer-1) 58%); }
.relay-card.is-attn .relay-card-title-text { color: var(--dsw-alias-state-warn-primary); }
.relay-card.is-attn .relay-card-title-text::before { content: ''; width: 7px; height: 7px; margin-right: 2px; border-radius: 50%; background: currentColor; box-shadow: 0 0 0 3px color-mix(in srgb, currentColor 16%, transparent); }
.relay-card.is-attn .relay-card-sub { color: var(--dsw-alias-state-warn-primary); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent); }
.relay-attn-row { grid-template-columns: 92px minmax(0, 1fr) 16px; padding: 8px 8px; border-radius: 9px; }
.relay-attn-item .relay-attn-row { padding: 8px 8px; }
.relay-attn-item .relay-attn-kind { font-weight: 600; }
.relay-attn-row.is-action:hover { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 9%, transparent); }
.relay-attn-item.is-error .relay-attn-row.is-action:hover { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent); }
.relay-attn-text { font-size: 12.5px; }

.relay-split { grid-template-columns: minmax(250px, 320px) minmax(0, 1fr); gap: 14px; }
.relay-rail { top: 58px; max-height: calc(100vh - 86px); border-radius: 14px; background: color-mix(in srgb, var(--dsw-alias-bg-layer-1) 86%, transparent); backdrop-filter: blur(10px); }
.relay-rail-tools { gap: 7px; }

.relay-metas { grid-template-columns: repeat(auto-fit, minmax(104px, 1fr)); gap: 8px; margin-top: 12px; }
.relay-meta { padding: 7px 10px; border-radius: 9px; background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 82%, transparent); transition: transform var(--relay-ease), background-color var(--relay-ease); }
.relay-meta:hover { transform: translateY(-1px); background: var(--dsw-alias-bg-layer-2); }
.relay-meta-value { font-size: 15px; font-weight: 650; }
.relay-facts { margin-top: 12px; padding-top: 10px; border-top: 1px dashed color-mix(in srgb, var(--dsw-alias-border-l2) 85%, transparent); gap: 6px 12px; }

.relay-feature { align-items: start; column-gap: 10px; padding: 10px 10px; border-top: none; border-radius: 10px; transition: background-color var(--relay-ease), box-shadow var(--relay-ease); }
.relay-feature:first-child { padding-top: 10px; }
.relay-feature + .relay-feature { margin-top: 3px; }
.relay-feature:hover { background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 70%, transparent); }
.relay-feature.is-hold { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 6%, transparent); box-shadow: inset 3px 0 0 var(--dsw-alias-state-warn-primary); }
.relay-check { font-size: 13px; line-height: 18px; }
.relay-feature.is-open .relay-check { color: var(--dsw-alias-brand-primary); }
.relay-feature-title { color: var(--dsw-alias-label-primary); font-size: 12.5px; font-weight: 550; line-height: 18px; }
.relay-feature.is-done .relay-feature-title { color: var(--dsw-alias-label-secondary); font-weight: 500; }
.relay-feature-tags { gap: 5px; }
.relay-gate.is-warn, .relay-gate.is-error, .relay-gate.is-success { border-left-width: 3px; }

.relay-btn { border-radius: 8px; transition: border-color var(--relay-ease), background-color var(--relay-ease), color var(--relay-ease), transform var(--relay-ease), box-shadow var(--relay-ease); }
.relay-btn:hover:not(:disabled) { transform: translateY(-0.5px); }
.relay-btn.is-cta { background: linear-gradient(135deg, var(--dsw-alias-button-primary-fill), color-mix(in srgb, var(--dsw-alias-button-primary-fill) 82%, var(--dsw-alias-brand-primary))); box-shadow: 0 3px 10px color-mix(in srgb, var(--dsw-alias-brand-primary) 24%, transparent); }
.relay-btn.is-cta:hover:not(:disabled) { box-shadow: 0 4px 14px color-mix(in srgb, var(--dsw-alias-brand-primary) 30%, transparent); }
.relay-input { border-radius: 8px; background: color-mix(in srgb, var(--dsw-alias-bg-layer-1) 74%, var(--dsw-alias-bg-base)); transition: border-color var(--relay-ease), box-shadow var(--relay-ease); }
.relay-input:focus { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 55%, var(--dsw-alias-border-l2)); box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent); outline: none; }
.relay-chip { border-radius: 6px; }

@container relay (max-width: 900px) {
  .relay-split { grid-template-columns: minmax(230px, 270px) minmax(0, 1fr); gap: 12px; }
}
@container relay (max-width: 760px) {
  .relay-head { position: static; padding-top: 12px; }
  .relay-rail { position: static; max-height: 320px; }
  .relay-brand-sub { display: none; }
}
@container relay (max-width: 520px) {
  .relay-content { padding-left: 10px; padding-right: 10px; }
  .relay-card { padding: 12px; border-radius: 12px; }
  .relay-feature { grid-template-columns: 16px 40px minmax(0, 1fr); column-gap: 7px; padding: 9px 6px; }
  .relay-attn-row { grid-template-columns: minmax(0, 1fr) 14px; }
  .relay-attn-item .relay-attn-row { padding: 8px 4px; }
}
@keyframes relay-exec-pulse { 0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--relay-exec-tone) 34%, transparent); } 70% { box-shadow: 0 0 0 6px transparent; } 100% { box-shadow: 0 0 0 0 transparent; } }
@media (prefers-reduced-motion: reduce) { .relay-exec-dot { animation: none !important; } }
[data-relay-card] { scroll-margin-top: 100px; }
[data-relay-card]:empty { display: none; }
@container relay (max-width: 760px) {
  [data-relay-card] { scroll-margin-top: 12px; }
}
`

        const RP_STRINGS = {
          "rpBrand": "长任务接力",
          "rpInbox": "待办",
          "rpInProgress": "进行中",
          "rpEnded": "已结束",
          "rpSettings": "设置",
          "rpTrash": "回收站",
          "machineLine": "本机 {cores} 核 · {memory} GB 内存 · 后台会话上限 {limit}{auto} · 验证命令在跑 {running} 条、在等 {waiting} 条",
          "machineAuto": "（自动）",
          "machineWait": "整机在跑 {running} 条验证命令，{waiting} 条在等：{why}",
          "machineWaits_cpu": "CPU 有余量",
          "machineWaits_memory": "空闲内存",
          "machineWaits_alone": "轮到它单独跑",
          "machineWaits_turn": "轮到它",
          "finishDirectories": "{n} 个目录同时跑",
          "rpSettingsSub": "长任务接力的全局配置。改动会写入 profile 并记录审计，插件按新配置重载；进行中的链继续运行，新配置作用于后续判定。",
          "rpSaveApply": "保存并生效",
          "rpSaving": "保存中…",
          "rpDiscardChanges": "放弃更改",
          "rpUnsavedCount": "已修改 {n} 项，尚未保存",
          "rpFixIssues": "请先修正标出的问题",
          "rpGroupChanged": "已修改 {n} 项",
          "rpModified": "已修改",
          "rpMoreOptions": "更多选项",
          "rpHideOptions": "收起",
          "rpSecretSet": "已设置",
          "rpSecretSetAction": "设置",
          "rpSecretNotSet": "未设置",
          "rpSecretChange": "更换",
          "rpSecretClear": "清除",
          "rpSecretCancel": "取消",
          "rpSecretNewPlaceholder": "输入新的值",
          "rpSecretSetPlaceholder": "输入要设置的值",
          "cfgErrRequired": "此项必填",
          "cfgErrNumber": "请输入数字",
          "cfgErrInt": "请输入整数",
          "cfgErrRatio": "需大于 0 且小于 1",
          "cfgErrRange": "需在 {min} 到 {max} 之间",
          "cfgErrMin": "不能小于 {min}",
          "cfgErrMax": "不能大于 {max}",
          "cfgErrTruthDir": "请输入工作区内的相对目录，不能以盘符或斜杠开头，也不能包含 ..",
          "cfgErrUrl": "请输入 http:// 或 https:// 开头的地址",
          "cfgErrReviewModel": "填「服务商/模型」，例如 deepseek/deepseek-reasoner；要指定推理强度时，在后面加一个空格再写",
          "rpWalkAftercareTimeout": "交付走查会话跑了 {min} 分钟还没结束，已不再占着复盘队列；它结束后结果照样会收进来，去会话里看看它是不是卡住了",
          "rpWalkAftercareFailed": "交付走查会话没能开始（试了 {n} 次）：{reason}；修好后可以在链页面点「重试走查」",
          "rpWalkAftercareInterrupted": "宿主重启打断了交付走查，让它接着做的提示没送到：{reason}；可以在链页面点「重试走查」",
          "rpWalkAftercareNoResult": "交付走查结束了，但没有可用的结果：{reason}；去会话里看它做到哪，或在链页面点「重试走查」",
          "rpWalkAftercareCut": "交付走查中途停了：{reason}；只收到停下之前写好的部分，可以在链页面点「重试走查」重走一遍",
          "rpTagWalkAftercare": "交付走查",
          "rpAftercareWalkRun": "交付走查",
          "rpAftercareWalkRetry": "重试走查",
          "rpAftercareWalkInProgress": "走查进行中",
          "rpAftercareWalkOpen": "查看走查会话",
          "rpAftercareWalkStartHint": "新开会话，从用户入口逐条走这条链交付的功能，只读不改；找到的问题先列给你确认",
          "rpAftercareWalkOpenHint": "打开这次交付走查的会话",
          "rpAftercareWalkQueued": "已提交交付走查，稍后会在新会话里开始",
          "rpAftercareAgain": "再复盘一次",
          "rpAftercareAgainHint": "上次复盘之后又登记了缺陷，再复盘一次查它们漏在哪一关",
          "walkTitle": "交付走查结果",
          "walkNote": "走查会话找到的问题，登记之后才算缺陷，并计入漏出率。",
          "walkCounts": "走了 {n} 条旅程，其中 {ran} 条实际启动过；{left} 条没走",
          "walkNone": "没有找到问题",
          "walkMoved": "走查期间代码有改动，下面的问题可能已经不在了，登记前先核对",
          "walkFallback": "评审用的模型 {model} 用不了，这次走查用的是默认模型",
          "walkNotChecked": "没走的旅程",
          "walkRegister": "登记为缺陷",
          "walkDismiss": "不是问题",
          "walkRegistered": "已登记 {id}",
          "walkDismissed": "不是问题",
          "walkSteps": "怎么重现",
          "walkEvidence": "证据",
          "walkRan": "实际重现过",
          "walkRead": "只读了代码",
          "walkKindNoEntry": "没有入口",
          "walkKindNoEffect": "点了没结果",
          "walkKindBroken": "连起来断了",
          "walkKindFake": "靠假数据通过",
          "walkKindOther": "其他",
          "retroTitle": "复盘结果",
          "retroNone": "复盘结束了，但没有可以显示的结论：{reason}。去复盘会话里看",
          "retroLater": "最近一次复盘没有留下新的结论（{reason}），下面是更早一次的",
          "retroNoReport": "没有找到报告文件，去复盘会话里看",
          "retroSkipped": "另有 {n} 条教训格式不对或太长，没有列出，见报告",
          "lessonsNote": "「采用」会把这条写进项目默认文件 {file}，之后新开的链，干活的会话和评审员都照着做；现在正在跑的链不变。",
          "lessonsNow": "这个文件现在的内容",
          "lessonsEmpty": "还没有内容",
          "lessonsBroken": "{file} 现在用不了，修好后才能采用：{issue}",
          "lessonsAdopted": "{file} 有改动，插件不会替你提交到 git；要撤回，直接改这个文件",
          "lessonsUnapproved": "这个文件里有你还没批准过的内容，下一条链开始时会先请你批准",
          "lessonAdopt": "采用",
          "lessonDismiss": "不要",
          "lessonAdoptedPill": "已采用",
          "lessonDismissedPill": "不要",
          "lessonShownOnly": "只供参考，不写进项目",
          "lessonPutRequirement": "长期要求",
          "lessonPutPlanCheck": "计划检查命令（以后每条链的功能清单定稿前自动运行，不通过就不能定稿）",
          "lessonPutPlugin": "给插件的建议",
          "rpAudit_retro_collected": "收到复盘结果",
          "rpAudit_lesson_adopted": "采用复盘教训",
          "rpAudit_lesson_dismissed": "复盘教训标为不要",
          "rpUpdatedNow": "刚刚更新",
          "rpUpdated": "更新于",
          "rpFinishedAt": "完成时间",
          "rpFinishedShort": "完成",
          "rpChainEndedAt": "结束时间",
          "rpElapsed": "用时",
          "rpChainElapsed": "已用时",
          "rpTaskTime": "时间记录",
          "rpTaskNotFinished": "尚未完成",
          "rpTaskTimeUnknown": "完成时间未知",
          "rpSinceChainStart": "距任务链开始",
          "rpEstimateFinish": "预计结束",
          "rpEstimateShort": "预计",
          "rpFeatureEstimate": "预计完成",
          "rpEstimateLeft": "预计剩余",
          "rpEstimateIn": "约 {d} 后",
          "rpEstimateOverdue": "已超出估算",
          "rpEstimateHint": "按最近通过功能的耗时估算，未计入等待、审批和交接，仅供参考。",
          "rpInboxSub": "有些事只有你能定，处理完会话会自动继续。",
          "rpRailUpdate": "更新到 v{version}",
          "rpBlocksProgress": "挡住进展",
          "rpActionDone": "已处理",
          "rpOffline": "连接中断，数据可能不是最新",
          "rpGenericItemHint": "这条待办需要打开链查看完整信息后再处理。",
          "rpGroup": "并行组",
          "rpGoFeatures": "去功能页处理",
          "rpHeaderPendingPartial": "部分验证待接受 {n}",
          "edit": "编辑",
          "rpWaiting": "待启动",
          "launchSharedNote": "共用当前工作目录，改动直接落在工作区",
          "mainSessionSelf": "主会话自己做",
          "mergedLabel": "已合并",
          "rpMergeConflict": "合并冲突",
          "rpInboxCount": "{n} 件需要你处理或验收。",
          "rpTierAct": "要你处理",
          "rpTierAccept": "等你验收",
          "rpTierInfo": "只需知悉",
          "rpTierActHint": "需要你批准、决定或出手；挡住进展的排在前面",
          "rpTierAcceptHint": "工作已做完，等你确认收尾",
          "rpTierInfoHint": "不用决定，可以留到有空再看",
          "rpNoChains": "还没有任务链",
          "rpNoChainsBody": "在任意会话里让模型调用 relay_start，或输入 /relay cluster <需求> 开始一条链。",
          "rpAllDone": "都处理完了，点左侧任意一条链去看看，或等下一次需要你。",
          "rpLoading": "正在读取…",
          "rpPlanFoot": "规划中 · 方案待确认",
          "rpChain": "任务链",
          "rpFeaturesPassed": "功能已通过",
          "rpWaitLaunch": "等你确认启动",
          "rpLaunchReady": "启动方案已就绪：{groups} 组、{features} 项功能，等你确认或调整",
          "rpLaunchReadyGeneric": "启动方案已就绪，等你确认或调整",
          "rpPlanning": "规划中",
          "rpPlanningSentence": "正在和你确认需求与计划",
          "rpPlanningSub": "规划中 · 方案由主会话提交",
          "rpPlanningEmpty": "主会话还在规划；计划批准后会在这里提交启动方案。",
          "rpInitializing": "启动中",
          "rpInitializingSentence": "正在创建链头会话",
          "rpAwaiting": "待验收",
          "rpAwaitingSentence": "独立评审与最终复验已通过，等你确认完成",
          "rpAwaitingSentenceSkipped": "交付已通过验证，等你确认完成",
          "rpAwaitingSentenceLimit": "评审打回了 {n} 轮，到了上限，不再评审；最后一轮之后改的代码没有评审过，等你确认完成",
          "rpReviewing": "评审中",
          "rpReviewingSentence": "独立评审第 {n} 轮进行中；通过后会再跑一遍全部验证",
          "rpReviewingFinal": "独立评审通过，正在最终复验",
          "rpDone": "已完成",
          "rpDoneSentence": "{time} 验收通过",
          "rpDoneSentenceNoHuman": "{time} 完成，没有经过人工确认",
          "rpFailed": "失败",
          "rpFailedSentence": "链运行失败",
          "rpPausedReview": "已暂停 · 评审未完成",
          "rpPausedReviewSentence": "独立评审没有给出结论：{reason}",
          "rpPausedLimit": "已暂停 · 等你决定",
          "rpPausedLimitSentence": "已连续交接 {n} 次，到达上限",
          "rpPausedBlocker": "已暂停 · 等你处理",
          "rpPaused": "已暂停",
          "rpPausedByUser": "你暂停了自动推进",
          "rpPausedSentence": "已暂停自动推进",
          "rpWaitYou": "等你处理",
          "rpDoing": "进行中",
          "rpDoingSentence": "正在推进「{title}」· 第 {n} 棒",
          "rpDoingGeneric": "正在推进当前任务",
          "rpIdleSentence": "本轮完成，等自动继续下一项",
          "rpJobsSentence": "后台作业运行中：{n} 个",
          "rpStallSentence": "已 {n} 分钟没有新进展（仍在运行）",
          "rpUnloadedSentence": "会话未加载",
          "rpReadyFinish": "全部功能已通过，可以发起收尾",
          "rpNeedYou": "等你",
          "rpFinishing": "正在收尾复验",
          "rpBlockedTamper": "真源被外部改动，先恢复或采纳后才能操作",
          "rpCoverageLocked": "评审中、待验收或已完成时不能接受或撤销部分验证",
          "rpGroupNeedsPass": "组内功能全部通过后才能合并",
          "rpGroupNeedsOpen": "只在链进行中或已暂停、且没有收尾或其他操作占用时可操作",
          "rpRelaunchTaken": "组内功能已通过或已委派，不能重开",
          "rpTagApproveCommands": "批准验证命令",
          "rpCommandsQuestion": "允许这 {n} 条验证命令在这台电脑上运行吗？",
          "rpCommandsWhy": "插件会在会话之外执行它们，用退出码判定对应功能是否做完。命令能读写你的文件、运行测试。",
          "rpWorkDir": "工作目录",
          "rpApproveN": "批准这 {n} 条",
          "rpApproveTrustedN": "批准这 {n} 条并信任",
          "rpViewEach": "逐条看",
          "rpCommandsRemembered": "批准的命令会被记住，换命令需要重新批准",
          "rpTrustSummary": "高级：在本任务内信任这组命令",
          "rpTrustHint": "默认关闭。信任按命令记录，只对当前这条链有效；高风险命令（部署、发布等）不建议勾选。",
          "rpTagAcceptCoverage": "接受部分验证",
          "rpCoverageQuestion": "这 {n} 项功能只验证了一部分，可以接受吗？",
          "rpCoverageWhy": "它们已经通过插件验证，但没有覆盖全部场景。接受后计入完成；之后仍可在功能详情里撤销。",
          "rpAcceptN": "接受这 {n} 项",
          "rpCoverageNote": "接受是对验证范围的确认，不是对实现质量的背书",
          "rpNoRestNote": "未填写未验证部分的去向",
          "rpView": "查看",
          "rpTagVerifyProposals": "验证提案待批准",
          "rpProposalsQuestion": "会话想为这 {n} 项功能新增或更换验证命令，批准吗？",
          "rpProposalsWhy": "验证命令决定插件怎样判定功能做完。先核对新命令与旧命令的差别，再决定是否批准。",
          "rpProposalsSummary": "{n} 条验证提案待批准",
          "rpPreviousCommand": "原命令",
          "rpBatchAllOrNothing": "任何一项已变化，整批都不生效，需要重新核对",
          "rpTagSourceRelease": "来源释放",
          "rpReleasesQuestion": "会话想让这 {n} 项功能不再对照设计文档里的要求，同意吗？",
          "rpReleasesWhy": "同意后，独立评审不会再按这些来源要求检查对应功能。",
          "rpReleasesSummary": "{n} 项来源释放待决定",
          "rpTagDisputes": "功能复查异议",
          "rpDisputesQuestion": "复查对 {n} 项已接受的功能有异议，要退回重做吗？",
          "rpDisputesWhy": "这些功能已按部分验证接受，但之后的复查认为它们不合格。",
          "rpDisputesSummary": "{n} 项功能复查异议待决定",
          "rpTagRulings": "确认决定",
          "rpRulingsQuestion": "会话替你做了 {n} 个决定，确认还是推翻？",
          "rpRulingsWhy": "它在完全访问权限下按推荐项自动做了这些决定，事后需要你过目。推翻会立刻告诉链头怎么做；不确认不会拦住链继续。",
          "rpRulingsSummary": "{n} 个决定等你确认",
          "rpRulingsMeta": "只列出需要你过目的决定",
          "rpOverturn": "推翻",
          "rpOverturnButton": "推翻并告诉链头",
          "rpOverturnModalTitle": "推翻这个决定",
          "rpOverturnModalSub": "告诉链头应该怎么做。它会收到你的新做法，并在后续实现与功能复查里落实。",
          "rpOverturnNote": "你的做法（必填）",
          "rpOverturnPlaceholder": "例如：保留 v1 回调兼容层，至少覆盖旧版 iOS 客户端。",
          "rpTagLaunch": "确认启动方案",
          "rpLaunchQuestion": "启动方案已就绪：{n} 组，启动吗？",
          "rpLaunchWhy": "主会话把需求拆成了可并行的组。打开方案可以调整分组与隔离方式，再确认启动。",
          "rpLaunchSummary": "启动方案待确认",
          "rpOpenPlan": "查看方案并启动",
          "rpLaunchFoot": "可在方案里调整分组与隔离方式",
          "rpWorktree": "独立 worktree",
          "rpSharedDir": "共用目录",
          "rpItems": "项",
          "rpItemsCount": "{n} 项",
          "rpTagBlocker": "只有你能做",
          "rpBlockerQuestion": "这件事只有你能做",
          "rpBlockerWho": "需要你：{who}",
          "rpBlockerWhoHuman": "需要你：会话要等人处理后才能继续。",
          "rpBlockerWhoModel": "由会话自己去处理这件事。",
          "rpIdleWorker": "工作会话 {id} 空闲且没有阻塞，手上还有 {features} 没做完。插件会在停滞时限后叫醒它，也可以现在让它继续。",
          "rpTagWorker": "后台会话等你",
          "rpWorkerQuestion": "后台会话「{id}」卡住了",
          "rpWorkerSummary": "后台会话卡住了",
          "rpGoSession": "去会话",
          "rpContinueWorker": "让它继续",
          "rpReclaimWorker": "收回未完成功能",
          "rpTagAccept": "待验收",
          "rpAcceptQuestion": "独立评审已通过，验收这条链吗？",
          "rpAcceptWhy": "共 {n} 项功能。确认前请核对验收证据、部分验证说明与仍然存在的风险。",
          "rpAcceptSummary": "独立评审已通过，等你验收",
          "rpAcceptSummarySkipped": "交付已通过验证，等你验收",
          "rpAcceptSummaryLimit": "评审打回了 {n} 轮，到了上限，不再评审；最后一轮之后改的代码没有评审过，等你验收",
          "rpOpenAcceptance": "查看并验收",
          "rpAcceptFoot": "确认或驳回都在验收页完成",
          "rpStatFeatures": "{done} / {total} 功能通过",
          "rpStatNoReview": "未经独立评审",
          "rpStatReview": "独立评审 · 第 {n} 轮通过",
          "rpStatReviewLimit": "独立评审 · 第 {n} 轮仍没通过（到上限）",
          "rpStatPartial": "{n} 项部分验证",
          "rpPartialCount": "{n} 项为部分验证",
          "rpTagWriteFault": "写盘失败",
          "rpWriteFaultHint": "请检查磁盘空间。",
          "rpGotIt": "知道了",
          "rpTagAftercare": "复盘会话",
          "rpAftercareTimeout": "链结束后的复盘会话跑了 {min} 分钟还没结束，已不再占着复盘队列，后面触发的复盘照常开始；去会话里看看它是不是卡在审批或提问上",
          "rpAftercareFailed": "链结束后的复盘会话没能开始（试了 {n} 次）：{reason}；修好后可以在链页面点「重试复盘」",
          "rpAftercareInterrupted": "宿主重启打断了链结束后的复盘会话，让它接着做的提示没送到：{reason}；去会话里让它接着做",
          "rpAftercareRun": "开始复盘",
          "rpAftercareRetry": "重试复盘",
          "rpAftercareInProgress": "复盘进行中",
          "rpAftercareOpen": "查看复盘会话",
          "rpAftercareStartHint": "手动开一个新会话，按提示词复盘这条已完成的链",
          "rpAftercareOpenHint": "打开这次复盘的会话",
          "rpAftercareQueued": "已提交复盘，稍后会在新会话里开始",
          "rpTagDeepAftercare": "深度审查",
          "rpDeepAftercareTimeout": "链结束后的深度审查会话跑了 {min} 分钟还没结束，已不再占着复盘队列，后面触发的复盘照常开始；去会话里看看它是不是卡在审批或提问上",
          "rpDeepAftercareFailed": "链结束后的深度审查会话没能开始（试了 {n} 次）：{reason}；修好后可以在链页面点「重试深度审查」",
          "rpDeepAftercareInterrupted": "宿主重启打断了链结束后的深度审查会话，让它接着做的提示没送到：{reason}；去会话里让它接着做",
          "rpAftercareDeepRun": "深度审查插件源码",
          "rpAftercareDeepRetry": "重试深度审查",
          "rpAftercareDeepInProgress": "深度审查进行中",
          "rpAftercareDeepOpen": "查看深度审查",
          "rpAftercareDeepStartHint": "新开会话，审查 longtask-relay 插件自己的源码，不是这条链做出来的东西；只写报告，不改代码（设置里换了自己的提示词时按那份来）",
          "rpAftercareDeepOpenHint": "打开这次深度审查的会话",
          "rpAftercareDeepQueued": "已提交深度审查，稍后会在新会话里开始",
          "rpTagTamper": "任务定义被改动",
          "rpTamperQuestion": "受保护的任务文件被改动，链已停住。要恢复原版，还是采用磁盘上的改动？",
          "rpTamperWhy": "这些文件被插件封存过；直接改文件不会生效。磁盘上的改动会原样保留作证据，由你决定恢复还是采用。",
          "rpTamperSummary": "受保护的任务文件被改动",
          "rpViewDiffAndResolve": "查看差异并处理",
          "rpTamperFoot": "采用磁盘改动需要填写理由",
          "rpTagReviewFailed": "评审未完成",
          "rpReviewFailedQuestion": "独立评审没有给出结论，要重新评审吗？",
          "rpReviewFailedSummary": "独立评审没有给出结论",
          "rpReviewFailedShort": "评审失败",
          "rpReviewEndDone": "评审结束，等你验收",
          "rpReviewEndSkipped": "这次交付没有经过独立评审（{why}），等你验收",
          "rpReviewSkippedDisabledShort": "设置里关着",
          "rpReviewSkippedUnavailableShort": "评审会话没能打开",
          "rpReviewFinalVerdict": "最后一轮的结论：",
          "rpPauseCancelReview": "取消评审并暂停",
          "rpFinishPaused": "链暂停着，先恢复，或先处理「待办」里让它停下的事",
          "rpReviewFailedMeta": "被取消或没启动成功的评审不计入评审轮数",
          "rpTagHandoffLimit": "交接次数到上限",
          "rpHandoffLimitQuestion": "这条链已交接 {n} 次，到达上限。要提高到多少？",
          "rpHandoffLimitWhy": "提高上限后链会继续推进；这只是上限，不是目标。",
          "rpHandoffLimitSummary": "交接次数到达上限",
          "rpHandoffLimitMeta": "也可以保持暂停，稍后再处理",
          "rpRaiseTo": "提高到 {n} 并继续",
          "rpStayPaused": "保持暂停",
          "rpTagMerge": "合并完成组",
          "rpMergeQuestion": "第 {id} 组的功能已全部通过，合并到主工作区吗？",
          "rpMergeWhy": "组「{title}」在独立 worktree 里完成，合并后主工作区才会包含这些改动；冲突会记成阻塞。",
          "rpMergeSummary": "第 {id} 组已完成，可以合并",
          "rpMergeNow": "合并到主工作区",
          "rpMergeMeta": "结束链时若开启自动合并，也会自动合并",
          "rpSourcesQuestion": "确认这条链对照的来源和排除项吗？",
          "rpSourcesSummary": "来源基线待确认",
          "rpSourcesMeta": "确认后独立评审会按这些来源检查交付",
          "rpDefaultsQuestion": "工作区建议了这些默认验证命令，采用到这条链吗？",
          "rpDefaultsSummary": "项目默认值待确认",
          "rpNoBaselineQuestion": "任务提到了设计文档但没有来源基线，要确认不带基线继续吗？",
          "rpNoBaselineSummary": "是否不带来源基线继续",
          "rpOriginQuestion": "设计文档里还有 {n} 条需求没有对应功能，怎么处理？",
          "rpOriginWhy": "交给链头会补进任务清单并留下记录；本轮不做需要写明理由。",
          "rpOriginSummary": "设计里有需求没有列入任务",
          "rpOriginModalTitle": "本轮不做这些需求",
          "rpOriginModalSub": "写明为什么不在本轮处理。理由会记进决策台账，并告诉链头。",
          "rpOriginReason": "理由（必填）",
          "rpOriginPlaceholder": "例如：不在本季度范围内，已登记到后续计划。",
          "rpDecisionApproval": "会话在等你批准",
          "rpDecisionQuestion": "会话在等你回答",
          "rpSession": "会话",
          "rpNativeApprovalNote": "在会话里完成原生审批或回答；面板只做提醒",
          "rpNoVerifyYet": "还没有登记验证命令；会话标记通过时可以补一条。",
          "rpFirstRunNeedsApproval": "第一次运行前需要你在待办里批准；命令在会话沙箱之外执行。",
          "rpVerifyHint": "退出码为 0 才算通过；模型写的 evidence 只作备注。",
          "rpVerifyTextOnlyHint": "只读了文件文本，未证明代码能运行。",
          "rpTextOnlyAcceptanceBanner": "注意：以下功能的通过只来自只读文本校验（不执行代码或测试），只能证明文件这么写，不能证明能运行：{features}",
          "rpVerifyWay": "验证方式",
          "rpVerifyFull": "整体校验",
          "rpLastRun": "插件最近一次运行结果",
          "rpExitCode": "退出码",
          "rpOutputSaved": "完整输出保存在",
          "rpRunAfterApproval": "批准后，会话下一次标记通过时插件会执行这条命令。",
          "rpRunAfterPass": "会话实现后标记通过时，插件会在宿主中执行验证命令。",
          "rpNoRunRecord": "已通过，但没有插件运行记录（旧规则或宿主未提供）。",
          "rpRunReusedShort": "沿用结果",
          "rpRunReused": "代码没有变化，沿用上次通过的结果，这次没有真跑。",
          "rpRunPartsReused": "这条命令有 {n} 段在同一轮验证里已经跑过，没有重复跑。",
          "rpAcceptModalReused": "其中 {n} 个功能的代码没有变化，沿用上次通过的结果，这次没有真跑：{ids}",
          "rpAcceptanceItems": "验收条目",
          "rpNoAcceptanceItems": "这条功能没有登记验收条目。",
          "rpCoverageScope": "覆盖率与验证范围",
          "rpCoverageFull": "完整：覆盖了全部验收条目或端到端路径。",
          "rpCoverageNone": "还没有覆盖率记录；通过验证后由插件判定。",
          "rpGreenBeforeWork": "这条功能在会话动手前就已经通过验证。",
          "rpNoteAccepted": "你已接受",
          "rpNotePendingAccept": "待你接受",
          "rpNoteReviewing": "评审中",
          "rpPillPendingAccept": "待接受",
          "rpPillReturned": "评审退回 {n} 次",
          "rpPillVerifyFailed": "验证失败 {n} 次",
          "rpTextOnlyVerify": "只读文本校验",
  "rpEvidenceProcess": "证据与过程",
  "rpReviewSummary": "评审说明",
  "rpTruthMissingTitle": "真值目录已不在磁盘",
  "rpTruthMissingBody": "这条链的工作区真值目录已被归档或移走，详细内容无法再读取；下面是从封存副本保留的功能统计。",
          "rpAttemptsReviews": "评审退回 {n} 次",
          "rpAttemptsVerifies": "验证失败 {n} 次",
          "rpAttemptsReplans": "重新规划 {n} 次",
          "rpSelfEvidence": "自报证据",
          "rpNotes": "备注",
          "rpDepsScope": "依赖与范围",
          "rpFiles": "涉及文件",
          "rpNotDeclared": "未声明",
          "rpDependsOn": "前置功能",
          "rpFeatureDetail": "功能详情",
          "rpEditVerify": "编辑验证命令…",
          "rpEditVerifyHint": "保存即视为你批准了这条命令（记入审计）。已经通过的功能如果换了命令，会被重新打开，原来的验证记录和人工接受一并清空。",
          "rpProgressTitle": "做到哪了",
          "rpClickCellHint": "点击功能格看详情",
          "rpPassed": "已通过",
          "rpAllFeatures": "查看全部功能",
          "rpFpPass": "完整通过",
          "rpFpPartial": "部分验证已接受",
          "rpFpRun": "进行中",
          "rpFpWait": "等你处理",
          "rpFpAttn": "需关注",
          "rpFpTodo": "未开始",
          "rpCellPass": "完整通过",
          "rpCellPartial": "部分验证，你已接受",
          "rpCellRun": "进行中",
          "rpCellWaitCoverage": "待你接受部分验证",
          "rpCellWaitVerify": "等你批准验证命令",
          "rpCellAttn": "需关注：评审退回或反复失败",
          "rpCellTodo": "未开始",
          "rpNowTitle": "当前进展",
          "rpNext": "接下来",
          "rpNoneNext": "没有待推进的功能",
          "rpGoAcceptance": "去验收页",
          "rpTrackTitle": "推进概况",
          "rpViewTrack": "查看轨迹",
          "rpLegsCount": "共 {n} 个会话",
          "rpFollowUpsCount": "结束后跟进 {n} 个",
          "rpHandoffsCount": "已交接 {n} 次",
          "rpCurrentContext": "当前上下文 {n}%",
          "rpCurrent": "当前",
          "rpRisks": "提醒",
          "rpConflictTitle": "跨链文件冲突",
          "rpConflictWith": "与「{title}」改了同一批文件",
          "rpDeliveryState": "交付状态",
          "rpDoneTitle": "验收通过，链已完成",
          "rpDoneTitleNoHuman": "链已完成，没有经过人工确认",
          "rpWaitAccept": "等待验收",
          "rpAwaitingTitle": "交付已完成，等你确认",
          "rpReviewState": "评审状态",
          "rpReviewTitleShort": "独立评审进行中",
          "rpPausedState": "已暂停",
          "rpFailedState": "已失败",
          "rpNeedYouOverline": "等你处理",
          "rpEstimate": "估算",
          "rpFeatures": "功能",
          "rpOverview": "概览",
          "rpRecords": "记录",
          "rpAcceptance": "验收",
          "rpMore": "更多操作",
          "rpHeadSession": "链头会话",
          "rpOpenHeadSession": "打开链头会话",
          "rpHandoffNow": "立即交接一次…",
          "rpRaiseLimit": "提高交接上限 +8",
          "rpBudgetNotify": "调整预算与通知",
          "rpDeleteChain": "删除链…",
          "rpDeleteNeedPause": "需先暂停",
          "rpPurgeTitle": "永久删除这条链？",
          "rpPurgeSub": "删除后无法恢复。",
          "rpPurgeWarn": "链目录、功能清单、进度、交接说明与审计记录都会被移除；会话与 goal 不删除。此操作不能用「恢复」找回。",
          "rpPurgeButton": "永久删除",
          "rpRestoredNotice": "已恢复「{title}」，恢复后保持暂停",
          "rpPurgedNotice": "已永久删除「{title}」",
          "rpApprovedCommands": "已批准验证命令",
          "rpAcceptedCoverage": "已接受部分验证",
          "rpDecidedRulings": "已记下你的决定",
          "rpAcceptedChain": "已确认完成，链进入已完成",
          "rpRejectedChain": "已驳回并退回修改，评审轮数清零",
          "rpHandoffModalTitle": "立即交接一次？",
          "rpHandoffModalSub": "当前会话会先收尾，插件会开一个干净的新会话并把交接说明投递过去。",
          "rpPauseCancelsReview": "暂停评审中的链会取消这轮评审；恢复后重新评审",
          "rpPauseReviewTitle": "暂停会取消正在跑的评审",
          "rpPauseReviewCancels": "这轮评审会停下作废，评审会话退出；作废的这轮不计入评审失败轮数。",
          "rpPauseReviewReopens": "按「恢复」后会重新开一轮评审，不用链头再提交结束。",
          "rpPausedReviewNotice": "已暂停，评审已取消；恢复后重新评审",
          "rpAcceptModalTitle": "确认完成「{title}」？",
          "rpAcceptModalSub": "你将要确认的：",
          "rpAcceptModalFeatures": "{done} / {total} 项功能通过",
          "rpAcceptModalReview": "独立评审：",
          "rpAcceptModalFinal": "最终复验：评审后重跑全部验证命令与整体校验通过",
          "rpAcceptModalWarn": "确认后链变为已完成，链头会话停止；不能撤回，也不能再驳回。记录会保留在「已结束」里随时复查。",
          "rpRejectButton": "驳回，退回修改",
          "rpRejectModalTitle": "驳回「{title}」",
          "rpRejectModalSub": "写清哪里不符合要求。意见会发给链头会话，链回到进行中，评审轮数清零。",
          "rpRejectReason": "驳回理由（必填）",
          "rpRejectPlaceholder": "例如：F09 的日志回填没有验证，不能接受冒烟覆盖；请补测后再提交。",
          "rpReasonRequired": "这一项必须填写才能继续。",
          "rpWaiveOnce": "豁免这一次整体校验",
          "rpWaiveButton": "豁免这一次",
          "rpWaiveModalTitle": "豁免这一次整体校验",
          "rpWaiveModalSub": "只对下一次结束生效，理由会写进审计。不豁免就退回修复。",
          "rpWaiveReason": "豁免理由（必填）",
          "rpWaivePlaceholder": "例如：CI 外部服务今天不可用，失败与本次改动无关。",
          "rpWaivedOnce": "整体校验已豁免一次",
          "rpHumanConfirm": "人工确认",
          "rpGateDone": "功能完成",
          "rpGateReview": "独立评审",
          "rpGateFinal": "最终复验",
          "rpRoundN": "第 {n} 轮",
          "rpReviewPassedShort": "通过",
          "rpReviewUncoveredShort": "有未覆盖需求",
          "rpReviewRunningShort": "进行中",
          "rpReviewPassedRound": "第 {n} 轮通过",
          "rpGateReviewUnknown": "已跳过",
          "rpNotStarted": "尚未开始",
          "rpRunningShort": "进行中",
          "rpFinalPassedShort": "通过",
          "rpVerifyFailedShort": "未通过",
          "rpFinalNotSettled": "尚未完成",
          "rpFinalPassedDesc": "评审通过后重跑全部验证命令与整体校验。",
          "rpFinalRerunDesc": "交付前重跑了全部验证命令与整体校验。",
          "rpFinalAfterReview": "等独立评审通过后再开始，避免审出来的问题还要多跑一遍复验。",
          "rpFinalLater": "所有功能通过并进入收尾后才会开始；评审通过后重跑全部验证命令与整体校验。",
          "rpFinalNotSettledDesc": "评审已通过，最终复验尚未全部通过或仍在进行；失败的功能会被重开，整体校验失败可以申请豁免一次。",
          "rpFinalUnreviewed": "未经过独立评审，直接进入最终复验。",
          "rpFinalGateReady": "通过独立评审与最终复验后才会轮到你确认。",
          "rpFinalGateWait": "前置步骤完成后才轮到你确认。",
          "rpConfirmWarning": "确认后这条链完成，链头会话停止，不能撤回；驳回会退回给链头会话并清零评审轮数。",
          "rpAcceptedByHuman": "由你验收确认；确认后链变为已完成，链头会话停止。",
          "rpAcceptedStrip": "已完成验收 · 链头会话已停止 · 验收档案保留可复查",
          "rpDoneNoHuman": "没有经过人工确认就完成了：收尾通过时设置里不要求人工确认。",
          "rpDoneNoHumanStrip": "已完成 · 链头会话已停止 · 档案保留可复查",
          "rpAcceptanceSub": "功能全部通过后进入独立评审，评审通过后再做最终复验，最后由你确认。",
          "rpAcceptanceDoneSub": "这条链已经完成；交付档案保留可复查。",
          "rpAcceptanceAwaitSub": "所有功能已通过，独立评审与最终复验已通过。确认后这条链完成，链头会话停止。",
          "rpAcceptanceAwaitSubUnreviewed": "所有功能已通过，最终复验已通过；{review}。确认后这条链完成，链头会话停止。",
          "rpAcceptanceReviewSub": "独立评审正在进行；通过后插件会重跑全部验证命令与整体校验。",
          "rpAcceptanceReviewFailSub": "独立评审没有给出结论，链已暂停；可以重新评审。",
          "rpStatusOfAcceptance": "当前状态",
          "rpNeedKnow": "需要你知道的情况",
          "rpNoRisks": "没有需要特别说明的未验证部分或风险。",
          "rpVerifySettings": "验证设置（高级）",
          "rpVerifyLocked": "评审中、待验收、已完成或真源被篡改时不能修改验证命令。",
          "rpAcceptFootNote": "验收是最后一道关：确认后链进入已完成，记录不可改写",
          "rpRemainFeatures": "还有 {n} 项功能未通过，全部通过后才会进入独立评审。",
          "rpPendingCoverageGate": "有 {n} 项部分验证待你接受，可以在待办里或功能页里确认。",
          "rpPartialAcceptedGate": "有 {n} 项为部分验证，均已由你接受。",
          "rpAllPassedGate": "所有功能均已通过插件验证。",
          "rpReviewLater": "所有功能通过并进入收尾后才会开始；评审不通过会把对应功能重开。",
          "rpFilterAll": "全部",
          "rpFilterOpen": "未通过",
          "rpFilterPending": "待接受",
          "rpFilterWatch": "需关注",
          "rpFilterPass": "已通过",
          "rpSearchFeatures": "搜索功能编号或标题",
          "rpNoFeatures": "还没有功能清单。",
          "rpFeaturesFoot": "点任意一行打开功能详情：验收条目、验证命令与插件运行结果、覆盖率和未验证部分的去向。",
          "rpPassedCount": "已通过 {n}",
          "rpNotPassed": "未通过",
          "rpPassedShort": "已通过",
          "rpRecDocs": "进度与交接文档",
          "rpRecAudit": "审计记录",
          "rpRecSessions": "会话轨迹",
          "rpNoSessions": "还没有会话记录。",
          "role_head": "主线",
          "rpRecGroupProgress": "进度与交接",
          "rpRecGroupPlan": "计划与决定",
          "rpRecGroupAudit": "审计",
          "rpRecGroupSessions": "会话轨迹",
          "rpRecProgress": "进度",
          "rpRecHandoff": "交接说明",
          "rpRecHistory": "交接历史",
          "rpRecPlan": "计划",
          "rpRecSpec": "需求说明",
          "rpRecDecisions": "决定",
          "rpRecTraps": "踩坑",
          "rpRecRulings": "常设裁定",
          "rpRecEmptyProgress": "还没有进度记录",
          "rpRecEmptyHandoff": "还没有交接说明",
          "rpRecEmptyHistory": "还没有交接历史",
          "rpRecEmptyPlan": "还没有计划",
          "rpRecEmptySpec": "还没有需求说明",
          "rpRecEmptyDecisions": "还没有决策记录",
          "rpRecEmptyTraps": "还没有踩坑记录",
          "rpRecSearchPlaceholder": "跨文档搜索：进度、交接、计划、决定、踩坑、审计",
          "rpRecSearch": "搜索",
          "rpRecSearching": "搜索中…",
          "rpRecSearchClear": "清除搜索",
          "rpRecSearchResults": "搜索结果",
          "rpRecSearchNone": "没有匹配的内容",
          "rpRecSearchCount": "{n} 处匹配",
          "rpRecSearchShown": "显示 {returned} / {total} 处",
          "rpRecSearchTruncated": "匹配较多，只显示前 {n} 处；缩小关键词能看得更准",
          "rpRecSearchHint": "输入关键词搜索跨文档内容，命中项会标明来源文档，点击即可跳转。",
          "rpRecSearchFailed": "搜索失败",
          "rpRecSearchSource": "来源",
          "rpCopyPath": "复制路径",
          "rpCopied": "已复制",
          "rpRecRulingsNote": "整条链有效的长期指令。保存后会通知正在运行的会话并写审计；清空保存可取消。",
          "rpRecRulingsPlaceholder": "例如：测试全绿可直接推 main",
          "rpRecRulingsSave": "保存裁定",
          "rpRecRulingsSaved": "常设裁定已保存",
          "rpRecRulingsCurrent": "当前文本",
          "rpRecRulingsNone": "还没有常设裁定，可在下方填写。",
          "rpRecRulingsUpdatedAt": "最近保存：{time}",
          "rpRecRulingsCount": "{n} / 4000",
          "rpActorHuman": "你",
          "rpActorSystem": "系统",
          "rpActorHost": "宿主",
          "rpActorSession": "会话",
          "rpRecAuditAll": "全部",
          "rpRecAuditKey": "关键",
          "rpRecAuditIssues": "异常",
          "rpRecAuditCount": "共 {n} 条",
          "rpRecAuditShown": "已显示 {n} 条",
          "rpRecAuditLoadMore": "加载更多",
          "rpRecAuditLoading": "正在读取审计记录…",
          "rpRecAuditLoadingMore": "正在加载…",
          "rpRecAuditNoMore": "已经到最早的记录（最多读 500 条）",
          "rpRecAuditRaw": "原始记录与字段",
          "rpRecAuditRawKind": "原始 kind",
          "rpRecAuditFields": "字段",
          "rpRecAuditNoDetail": "没有附加字段",
          "rpRecAuditFilterEmpty": "这个分类下没有记录",
          "rpRecAuditFailed": "读取审计记录失败",
          "rpRecAuditMax": "已显示最新 {n} 条（单次最多 500 条）",
          "rpRecAuditCommands": "条命令",
          "rpRecAuditGroups": "组",
          "rpGoalNone": "无目标",
          "rpGoalRounds": "{started}/{max} 轮",
          "rpSessionCurrent": "当前",
          "rpSessionGoal": "目标阶段",
          "rpSessionContext": "上下文占用",
          "rpSessionPeak": "峰值",
          "rpSessionCompactions": "压缩次数",
          "rpSessionDuration": "存活时长",
          "rpSessionRetire": "退役原因",
          "rpSessionNotRetired": "—",
          "rpAudit_approval_decided_by_head": "链头裁定审批",
          "rpAudit_approval_remote": "远程审批请求",
          "rpAudit_approval_told_head": "已告知链头审批",
          "rpAudit_blocker_answered": "已回复阻塞",
          "rpAudit_blocker_auto_picked": "自动采用推荐项",
          "rpAudit_blocker_user_said": "你回复了阻塞",
          "rpAudit_chain_awaiting_acceptance": "等待验收",
          "rpAudit_chain_budget_stopped": "预算到顶停止",
          "rpAudit_chain_busy_stuck": "忙碌卡住",
          "rpAudit_chain_context": "上下文快照",
          "rpAudit_chain_deleted": "删除链",
          "rpAudit_chain_final_failed": "最终复验失败",
          "rpAudit_chain_finish_held": "收尾暂缓",
          "rpAudit_chain_finish_nudged": "提醒收尾",
          "rpAudit_chain_finish_requested": "发起收尾",
          "rpAudit_chain_head_stopped": "链头会话停止",
          "rpAudit_chain_rejected": "验收驳回",
          "rpAudit_chain_uncommitted_delivery": "带着没提交的文件收尾",
          "rpAudit_chain_restored": "恢复链",
          "rpAudit_cluster_auto_launch": "自动启动并行组",
          "rpAudit_cluster_auto_launch_failed": "自动启动失败",
          "rpAudit_cluster_branch_ahead": "分支有未合并提交",
          "rpAudit_cluster_branch_gone": "分支已消失",
          "rpAudit_cluster_candidate_checked": "检查提交候选",
          "rpAudit_cluster_candidate_committed": "提交候选改动",
          "rpAudit_cluster_cleanup_failed": "清理工作树失败",
          "rpAudit_cluster_cleanup_incomplete": "工作树清理未完成",
          "rpAudit_cluster_cleanup_reclaimed": "回收工作树清理",
          "rpAudit_cluster_cleanup_skipped": "跳过工作树清理",
          "rpAudit_cluster_conflict_early": "发现文件冲突",
          "rpAudit_cluster_group_failed": "并行组失败",
          "rpAudit_cluster_group_launched": "并行组已启动",
          "rpAudit_cluster_group_reopened": "并行组已重开",
          "rpAudit_cluster_group_waiting": "并行组等待启动",
          "rpAudit_cluster_launched": "并行组已启动",
          "rpAudit_cluster_merge_conflict": "合并冲突",
          "rpAudit_cluster_merge_reopened": "合并后重开",
          "rpAudit_cluster_merged": "并行组已合并",
          "rpAudit_cluster_batches_queued": "分批排队",
          "rpAudit_cluster_proposed": "提交启动方案",
          "rpAudit_cluster_worktree_created": "创建工作树",
          "rpAudit_cluster_worktree_removed": "移除工作树",
          "rpAudit_commands_approved": "批准验证命令",
          "rpAudit_continuity_updated": "更新连续性笔记",
          "rpAudit_coverage_accepted": "接受部分验证",
          "rpAudit_coverage_capped": "覆盖率封顶",
          "rpAudit_defaults_applied": "采用项目默认值",
          "rpAudit_defaults_changed": "项目默认值变更",
          "rpAudit_defaults_found": "发现项目默认值",
          "rpAudit_defaults_ignored": "忽略项目默认值",
          "rpAudit_defaults_invalid": "项目默认值无效",
          "rpAudit_defect_reported": "登记验收后缺陷",
          "rpAudit_walk_collected": "收到交付走查结果",
          "rpAudit_walk_dismissed": "走查问题标为不是问题",
          "rpAudit_review_model_fallback": "评审模型用不了，改用链头的模型",
          "rpAudit_delegation_dequeued": "子会话出队",
          "rpAudit_delegation_queued": "子会话排队",
          "rpAudit_delegation_unqueued": "取消子会话排队",
          "rpAudit_delegation_moved_first": "排到最前",
          "rpAudit_delegation_batch_given": "接着做下一批",
          "rpAudit_feature_review_adopted": "采用功能评审结论",
          "rpAudit_feature_review_deferred": "功能评审延后",
          "rpAudit_feature_review_disputed": "功能评审有争议",
          "rpAudit_feature_review_failed": "功能评审未通过",
          "rpAudit_feature_review_orphaned": "功能评审会话失联",
          "rpAudit_feature_review_passed": "功能评审通过",
          "rpAudit_feature_review_reused": "复用功能评审",
          "rpAudit_feature_review_scope": "功能评审范围",
          "rpAudit_feature_review_skipped": "跳过功能评审",
          "rpAudit_feature_review_stale": "功能评审已过期",
          "rpAudit_feature_review_started": "功能评审开始",
          "rpAudit_feature_review_superseded": "功能评审被替代",
          "rpAudit_feature_review_timeout": "功能评审超时",
          "rpAudit_feature_environment_suspected": "怀疑环境问题",
          "rpAudit_feature_precondition": "功能前置条件",
          "rpAudit_feature_regressed": "功能回归失败",
          "rpAudit_feature_held": "先放着",
          "rpAudit_feature_hold_ended": "不用再等",
          "rpAudit_lock_queued": "排锁",
          "rpAudit_lock_taken": "拿到锁",
          "rpAudit_lock_released": "放开锁",
          "rpAudit_lock_left": "不排锁了",
          "rpAudit_feature_replan_asked": "请求重新规划",
          "rpAudit_feature_replan_decided": "已决定重新规划",
          "rpAudit_feature_replan_needed": "需要重新规划",
          "rpAudit_feature_replanned": "已重新规划",
          "rpAudit_feature_unverified_reset": "重置未验证的通过状态",
          "rpAudit_feature_verify_proposed": "提议验证命令",
          "rpAudit_feature_verify_set": "修改验证命令",
          "rpAudit_features_fingerprint_restored": "恢复功能清单指纹",
          "rpAudit_goal_released": "释放目标",
          "rpAudit_handoff_first_edit": "交接后首次编辑",
          "rpAudit_handoff_hosted": "托管交接",
          "rpAudit_handoff_hosted_refused": "托管交接被拒",
          "rpAudit_handoff_waiting": "等待交接",
          "rpAudit_mapping_review_restarted": "重启映射评审",
          "rpAudit_mapping_review_skipped": "跳过映射评审",
          "rpAudit_mapping_review_started": "映射评审开始",
          "rpAudit_mapping_review_superseded": "映射评审被替代",
          "rpAudit_mapping_review_unopened": "映射评审未开启",
          "rpAudit_plan_checks_ran": "运行计划检查",
          "rpAudit_problems_decided": "已裁定上报问题",
          "rpAudit_problems_reported": "上报问题",
          "rpAudit_review_carry_dropped": "终审沿用结论失效",
          "rpAudit_review_conclude_failed": "评审结论写入失败",
          "rpAudit_review_failed": "评审失败",
          "rpAudit_review_nudged": "催评审交结论",
          "rpAudit_review_main_submitted": "主评审已提交",
          "rpAudit_review_part_started": "分项评审开始",
          "rpAudit_review_part_submitted": "分项评审已提交",
          "rpAudit_review_part_waiting": "分项评审等待中",
          "rpAudit_review_parts_resumed": "分项评审已恢复",
          "rpAudit_review_requested": "请求评审",
          "rpAudit_review_restarted": "重启评审",
          "rpAudit_review_cancelled": "评审被暂停取消",
          "rpAudit_review_resumed": "评审已恢复",
          "rpAudit_review_skipped": "跳过评审",
          "rpAudit_review_started": "评审开始",
          "rpAudit_review_submitted": "评审已提交",
          "rpAudit_review_superseded": "评审被替代",
          "rpAudit_review_waiting": "等待评审",
          "rpAudit_rulings_recorded": "登记裁定",
          "rpAudit_rulings_set": "设置常设裁定",
          "rpAudit_session_model": "切换模型",
          "rpAudit_session_note": "给会话留言",
          "rpAudit_session_note_delivered": "留话送到",
          "rpAudit_session_permission_denied": "宿主拒绝的操作",
          "rpAudit_session_queue_started": "重启前排队的话，接着处理",
          "rpAudit_sources_absent": "来源文档缺失",
          "rpAudit_sources_absent_confirmed": "确认来源缺失",
          "rpAudit_sources_confirmed": "确认来源基线",
          "rpAudit_sources_drops_confirmed": "确认来源排除项",
          "rpAudit_sources_excluded": "登记来源排除项",
          "rpAudit_sources_ledger_ignored": "忽略来源台账",
          "rpAudit_sources_origin_gaps": "来源缺口",
          "rpAudit_sources_release_proposed": "提议解除来源约束",
          "rpAudit_truth_committed": "提交真理源",
          "rpAudit_truth_sealed": "封存真理源",
          "rpAudit_truth_tampered": "真理源被篡改",
          "rpAudit_upkeep_ran": "例行维护",
          "rpAudit_verify_baseline": "验证基线试跑",
          "rpAudit_verify_copies": "分目录同时复验",
          "rpAudit_verify_baseline_skipped": "跳过基线试跑",
          "rpAudit_verify_final": "最终复验",
          "rpAudit_verify_final_moved": "最终复验顺延",
          "rpAudit_verify_final_skipped": "跳过最终复验",
          "rpAudit_verify_flaky": "验证偶发失败",
          "rpAudit_verify_full_timed": "整体验证耗时",
          "auditFullTook": "{n} 秒（上限 {limit} 秒）",
          "auditFullTimedOut": "跑到上限 {limit} 秒还没完，被停下",
          "rpAudit_verify_full_waived": "豁免整体校验",
          "rpAudit_verify_full_waiver_set": "记录整体校验豁免",
          "rpAudit_verify_held": "验证暂缓",
          "rpAudit_verify_held_dropped": "暂缓验证取消",
          "rpAudit_verify_held_failed": "暂缓验证失败",
          "rpAudit_verify_held_passed": "暂缓验证通过",
          "rpAudit_verify_ran": "运行验证命令",
          "rpAudit_verify_remote_waived": "豁免远程门禁",
          "rpAudit_verify_text_only": "仅文本校验",
          "rpAudit_verify_uncovered": "验证未覆盖项",
          "rpAudit_verify_waited": "等待验证",
          "rpAudit_worker_answered": "已回复子会话阻塞",
          "rpAudit_worker_retired": "子会话退役",
          "rpAudit_worker_lost": "宿主没存下的子会话，换新会话",
          "rpAudit_worker_returned": "子会话交还功能",
          "rpSessionRunning": "运行中",
          "rpSessionIdle": "空闲",
          "rpSessionRetired": "已退役",
          "rpContext": "上下文",
          "rpPeak": "峰值",
          "rpCompactions": "压缩",
          "rpOpenSession": "打开会话 ↗",
          "rpTrashSub": "删除的链会先移入工作区的 .relay/.trash/，可以在这里恢复；恢复后保持暂停。会话与 goal 不由插件删除。",
          "rpTrashCount": "{n} 条记录",
          "rpTrashEmpty": "回收站是空的。从链的「⋯ › 删除链」移入的链会出现在这里。",
          "rpTrashNote": "永久删除会移除链目录与记录，无法找回；正在运行会话的链要先暂停并等会话停下，才能删除。",
          "rpTrashProgress": "删除时已通过",
          "rpDeletedAt": "删除",
          "rpWaitApproval": "等你批准 {n} 条验证命令",
          "rpWaitCoverage": "{n} 项只验证了一部分，等你确认接受",
          "rpOpenChain": "打开这条链",
          "rpChainPending": "本链待办",
          "rpChainPendingAside": "和待办页是同一份卡",
          "rpAwaitApproveShort": "等你批准",
          "rpNotVerified": "尚未验证",
          "rpOpenReviewer": "打开评审会话",
          "rpFinishTitle": "可以发起收尾",
          "rpFinishWhy": "先进入独立评审，通过后再做最终复验。插件会校验并重跑全部验证命令。",
          "rpFinishPlaceholder": "用一段话说明这次交付验证了什么（必填）",
          "rpStartFinish": "发起独立评审与最终复验",
          "rpAcceptedAt": "验收于",
          "rpClose": "关闭",
          "rpHandoffNote": "会话正在跑时会被拒绝；交接后当前会话退役，新会话接手。",
          "rpUsedFor": "用于",
          "rpLaunchQuestionGeneric": "启动方案已就绪，确认启动吗？",
          "rpParallelGroups": "并行组",
          "rpNavOverview": "总览",
          "rpOvEyebrow": "全景总览",
          "rpOvTitle": "任务总览",
          "rpOvSub": "所有任务链的进度、会话与并发，一屏看清。",
          "rpOvRingLabel": "整体功能完成",
          "rpOvRingSub": "{done} / {total} 项功能",
          "rpOvLeadActive": "{n} 条任务链正在推进",
          "rpOvLeadQuiet": "当前没有进行中的任务链",
          "rpOvLeadEmpty": "还没有任务链，开始第一条后这里会实时跳动。",
          "rpOvChipActive": "进行中 {n}",
          "rpOvChipAttention": "待你处理 {n}",
          "rpOvChipDone": "已完成 {n}",
          "rpOvGoInbox": "去待办处理",
          "rpOvKpiChains": "进行中任务链",
          "rpOvKpiChainsSub": "共 {total} 条任务链",
          "rpOvKpiSessions": "运行中会话",
          "rpOvKpiSessionsSub": "共 {total} 个会话",
          "rpOvKpiHandoffs": "累计交接",
          "rpOvKpiHandoffsSub": "跨会话接力次数",
          "rpOvKpiAttention": "待你处理",
          "rpOvKpiAttentionSub": "需要你确认或处理",
          "rpOvKpiAttentionClear": "暂无待你处理",
          "rpOvCapTitle": "后台会话并发",
          "rpOvCapBadge": "全局共享",
          "rpOvCapBusy": "占用 {used} · 空闲 {free}",
          "rpOvCapFull": "已满 · 新的工作会自动排队",
          "rpOvCapIdleTitle": "席位已就绪，等待任务出发",
          "rpOvCapIdleSub": "当前没有后台会话在跑；启动接力后，这里会自动点亮对应的席位。",
          "rpOvCapNote": "所有任务链共用这一组名额；你自己打开的对话不计入，满了会排队，有空位时自动继续。",
  "rpOvActiveTitle": "进行中的任务链",
    "rpOrchTitle": "任务编排器",
    "rpOrchSub": "随会话状态实时流动",
    "rpOrchNowTask": "当前任务",
    "rpOrchNowStage": "当前阶段",
    "rpOrchParallelLabel": "并行任务",
    "rpOrchParallelCount": "{n} 项并行",
    "rpWorkflow": "工作流",
    "rpWfTitle": "功能工作流",
    "rpWfSub": "按前置依赖排列，高亮当前路径；拖动平移，点击节点看详情",
    "rpWfFit": "适应",
    "rpWfZoomIn": "放大",
    "rpWfZoomOut": "缩小",
    "rpWfLegendRun": "运行中",
    "rpWfLegendWait": "等你处理",
    "rpWfLegendFail": "失败",
    "rpWfLegendDone": "已通过",
    "rpWfLegendIdle": "待执行",
    "rpWfRunning": "运行中",
    "rpWfWaiting": "等待继续",
    "rpWfBlocked": "等待前置",
    "rpWfTodo": "待执行",
    "rpWfHeld": "已挂起",
    "rpWfIdle": "未加载",
    "rpWfUnassigned": "未分配会话",
    "rpWfEmpty": "还没有功能清单；规划完成后这里会生成工作流。",
    "rpCountdownTitle": "任务结束倒计时",
    "rpCountdownLabel": "距预计结束",
    "rpCountdownLeft": "还剩",
    "rpCountdownDue": "原预计 {time}",
    "rpCountdownNone": "当前阶段暂无结束估算",
    "rpOrchStageHead": "主控",
  "rpOrchStageRun": "执行",
  "rpOrchStageReview": "评审",
  "rpOrchStageGate": "验收",
  "rpOrchStandby": "待命",
    "rpOrchReviewing": "评审中",
    "rpOrchReviewPassed": "已通过",
    "rpOrchVerifying": "最终复验",
    "rpOrchDone": "已完成",
    "rpOrchAwaitAccept": "待你确认",
  "rpOrchBlocked": "已暂停",
          "rpOvDoneTitle": "已结束的任务链",
          "rpOvModeCluster": "集群",
          "rpOvModeSingle": "单任务",
          "rpOvTrackLabel": "会话轨道",
          "rpOvMetricHandoffs": "交接",
          "rpOvMetricSessions": "会话",
          "rpOvQueued": "排队中 {n}",
          "rpOvQuietTitle": "当前没有进行中的任务链",
          "rpOvQuietSub": "已结束的任务链列在下方；要开始新任务，在会话里调用 relay_start 或输入 /relay cluster。"
        }
        const RP_STRINGS_EN = {
          "rpBrand": "Longtask Relay",
          "rpInbox": "Inbox",
          "rpInProgress": "Active",
          "rpEnded": "Finished",
          "rpSettings": "Settings",
          "rpTrash": "Trash",
          "machineLine": "This computer: {cores} cores · {memory} GB memory · up to {limit} background sessions{auto} · verify commands: {running} running, {waiting} waiting",
          "machineAuto": " (automatic)",
          "machineWait": "Verify commands on this computer: {running} running, {waiting} waiting for {why}",
          "machineWaits_cpu": "free CPU",
          "machineWaits_memory": "free memory",
          "machineWaits_alone": "a turn alone",
          "machineWaits_turn": "their turn",
          "finishDirectories": "{n} directories at once",
          "rpSettingsSub": "Global settings for Longtask Relay. Changes are written to the profile and audited, then the plugin reloads; running chains keep going and the new values apply to later decisions.",
          "rpSaveApply": "Save and apply",
          "rpSaving": "Saving…",
          "rpDiscardChanges": "Discard changes",
          "rpUnsavedCount": "{n} changed, not saved yet",
          "rpFixIssues": "Fix the highlighted fields first",
          "rpGroupChanged": "{n} changed",
          "rpModified": "Modified",
          "rpMoreOptions": "More options",
          "rpHideOptions": "Collapse",
          "rpSecretSet": "Set",
          "rpSecretSetAction": "Set",
          "rpSecretNotSet": "Not set",
          "rpSecretChange": "Change",
          "rpSecretClear": "Clear",
          "rpSecretCancel": "Cancel",
          "rpSecretNewPlaceholder": "Enter a new value",
          "rpSecretSetPlaceholder": "Enter a value",
          "cfgErrRequired": "This field is required",
          "cfgErrNumber": "Enter a number",
          "cfgErrInt": "Enter a whole number",
          "cfgErrRatio": "Must be greater than 0 and less than 1",
          "cfgErrRange": "Must be between {min} and {max}",
          "cfgErrMin": "Must be at least {min}",
          "cfgErrMax": "Must be at most {max}",
          "cfgErrTruthDir": "Enter a relative directory inside the workspace, without a drive letter, leading slash or ..",
          "cfgErrUrl": "Enter an address starting with http:// or https://",
          "cfgErrReviewModel": "Enter provider/model, e.g. deepseek/deepseek-reasoner; for a reasoning effort add it after a space",
          "rpWalkAftercareTimeout": "The walk of the delivery has run {min} minutes without ending; it no longer holds the follow-up queue, and its result is still taken up when it ends. Look in the session whether it is stuck",
          "rpWalkAftercareFailed": "The walk of the delivery could not start ({n} tries): {reason}; fix the cause and press “Retry walk” on the chain page",
          "rpWalkAftercareInterrupted": "A Host restart cut off the walk of the delivery, and the prompt to go on was not delivered: {reason}; press “Retry walk” on the chain page",
          "rpWalkAftercareNoResult": "The walk of the delivery ended without a usable result: {reason}; see in its session how far it got, or press “Retry walk” on the chain page",
          "rpWalkAftercareCut": "The walk of the delivery stopped short: {reason}; only what it had written is kept, and “Retry walk” on the chain page walks it again",
          "rpTagWalkAftercare": "Delivery walk",
          "rpAftercareWalkRun": "Walk the delivery",
          "rpAftercareWalkRetry": "Retry walk",
          "rpAftercareWalkInProgress": "Walk running",
          "rpAftercareWalkOpen": "Open walk",
          "rpAftercareWalkStartHint": "Open a fresh session that walks what this chain delivered from the user's entries, read-only; you confirm what it finds",
          "rpAftercareWalkOpenHint": "Open the session of this walk",
          "rpAftercareWalkQueued": "Walk submitted; it starts in a fresh session shortly",
          "rpAftercareAgain": "Follow up again",
          "rpAftercareAgainHint": "Defects were registered after the last follow-up; run it again to find where they slipped through",
          "walkTitle": "What the walk found",
          "walkNote": "Findings count as defects, and in the escape rate, only once you register them.",
          "walkCounts": "{n} journeys walked, {ran} of them actually run; {left} not walked",
          "walkNone": "Nothing found",
          "walkMoved": "The code changed during the walk; check that a finding still holds before you register it",
          "walkFallback": "The review model {model} could not be used; this walk ran on the default model",
          "walkNotChecked": "Not walked",
          "walkRegister": "Register as defect",
          "walkDismiss": "Not a problem",
          "walkRegistered": "Registered as {id}",
          "walkDismissed": "Not a problem",
          "walkSteps": "Steps",
          "walkEvidence": "Evidence",
          "walkRan": "Reproduced",
          "walkRead": "Read only",
          "walkKindNoEntry": "No entry",
          "walkKindNoEffect": "No effect",
          "walkKindBroken": "Broken chain",
          "walkKindFake": "Passed on fake data",
          "walkKindOther": "Other",
          "retroTitle": "What the follow-up concluded",
          "retroNone": "The follow-up ended without a conclusion to show: {reason}. Look in its session",
          "retroLater": "The latest follow-up left no new conclusion ({reason}); this is from an earlier one",
          "retroNoReport": "No report file was found; look in the session of the follow-up",
          "retroSkipped": "{n} more lessons were malformed or too long and are not listed; see the report",
          "lessonsNote": "Adopt writes the lesson into the project defaults file {file}: in every chain started later, the working sessions and the reviewers follow it. Chains already running do not change.",
          "lessonsNow": "What the file holds now",
          "lessonsEmpty": "Nothing yet",
          "lessonsBroken": "{file} cannot be used now; fix it before adopting: {issue}",
          "lessonsAdopted": "{file} has changes; the plugin does not commit them to git for you. To take a lesson back, edit the file",
          "lessonsUnapproved": "The file holds content you have not approved; the next chain asks you to approve it first",
          "lessonAdopt": "Adopt",
          "lessonDismiss": "Not needed",
          "lessonAdoptedPill": "Adopted",
          "lessonDismissedPill": "Not needed",
          "lessonShownOnly": "For information; not written to the project",
          "lessonPutRequirement": "Standing requirement",
          "lessonPutPlanCheck": "Plan check command (runs in every later chain before its feature list is final, which waits until it passes)",
          "lessonPutPlugin": "Suggestion for the plugin",
          "rpAudit_retro_collected": "Follow-up result taken up",
          "rpAudit_lesson_adopted": "Lesson adopted",
          "rpAudit_lesson_dismissed": "Lesson not needed",
          "rpUpdatedNow": "Updated just now",
          "rpUpdated": "Updated",
          "rpFinishedAt": "Finished at",
          "rpFinishedShort": "Done",
          "rpChainEndedAt": "Ended at",
          "rpElapsed": "Duration",
          "rpChainElapsed": "Elapsed",
          "rpTaskTime": "Timing",
          "rpTaskNotFinished": "Not finished yet",
          "rpTaskTimeUnknown": "Completion time unknown",
          "rpSinceChainStart": "Since chain start",
          "rpEstimateFinish": "Est. finish",
          "rpEstimateShort": "Est.",
          "rpFeatureEstimate": "Est. done",
          "rpEstimateLeft": "Time left",
          "rpEstimateIn": "in about {d}",
          "rpEstimateOverdue": "past the estimate",
          "rpEstimateHint": "Estimated from recent passed features' durations; waits, approvals and handoffs are not counted — an approximation.",
          "rpInboxSub": "Some things only you can settle; sessions continue once handled.",
          "rpRailUpdate": "Update to v{version}",
          "rpBlocksProgress": "Blocking progress",
          "rpActionDone": "Done",
          "rpOffline": "Connection lost; data may be stale",
          "rpGenericItemHint": "Open the chain to see the full context before acting on this item.",
          "rpGroup": "Group",
          "rpGoFeatures": "Open features",
          "rpHeaderPendingPartial": "Partial proof pending {n}",
          "edit": "Edit",
          "rpWaiting": "Waiting",
          "launchSharedNote": "Shares the current workspace; edits land directly in it",
          "mainSessionSelf": "Main session",
          "mergedLabel": "Merged",
          "rpMergeConflict": "Merge conflict",
          "rpInboxCount": "{n} items need your action or acceptance. ",
          "rpTierAct": "Needs you",
          "rpTierAccept": "Awaiting acceptance",
          "rpTierInfo": "For your information",
          "rpTierActHint": "Approvals, decisions or actions; blocking items come first",
          "rpTierAcceptHint": "Work is done, waiting for your sign-off",
          "rpTierInfoHint": "Nothing to decide; read when convenient",
          "rpNoChains": "No chains yet",
          "rpNoChainsBody": "Ask the model to call relay_start in any session, or type /relay cluster <need>.",
          "rpAllDone": "All caught up. Pick a chain on the left, or wait for the next thing that needs you.",
          "rpLoading": "Loading…",
          "rpPlanFoot": "Planning · awaiting your confirmation",
          "rpChain": "Chain",
          "rpFeaturesPassed": "features passed",
          "rpWaitLaunch": "Awaiting launch confirmation",
          "rpLaunchReady": "Launch plan ready: {groups} groups, {features} features — confirm or adjust",
          "rpLaunchReadyGeneric": "Launch plan ready — confirm or adjust",
          "rpPlanning": "Planning",
          "rpPlanningSentence": "Working out requirements and plan with you",
          "rpPlanningSub": "Planning · plan is proposed by the head",
          "rpPlanningEmpty": "The head is still planning; the launch plan will be proposed here once the plan is approved.",
          "rpInitializing": "Starting",
          "rpInitializingSentence": "Creating the head session",
          "rpAwaiting": "Awaiting acceptance",
          "rpAwaitingSentence": "Independent review and final run passed — confirm to finish",
          "rpAwaitingSentenceSkipped": "Delivery passed verification — confirm to finish",
          "rpAwaitingSentenceLimit": "The review sent it back {n} rounds and reached the limit; changes after the last round were not reviewed — confirm to finish",
          "rpReviewing": "Reviewing",
          "rpReviewingSentence": "Independent review round {n} is running; all checks run again afterwards",
          "rpReviewingFinal": "Review passed — running the final verification",
          "rpDone": "Done",
          "rpDoneSentence": "Accepted {time}",
          "rpDoneSentenceNoHuman": "Done {time}, without a human confirmation",
          "rpFailed": "Failed",
          "rpFailedSentence": "The chain failed",
          "rpPausedReview": "Paused · review unfinished",
          "rpPausedReviewSentence": "Independent review gave no verdict: {reason}",
          "rpPausedLimit": "Paused · your call",
          "rpPausedLimitSentence": "Handed off {n} times — the cap is reached",
          "rpPausedBlocker": "Paused · needs you",
          "rpPaused": "Paused",
          "rpPausedByUser": "You paused automatic handoff",
          "rpPausedSentence": "Automatic handoff is paused",
          "rpWaitYou": "Needs you",
          "rpDoing": "Running",
          "rpDoingSentence": "Working on “{title}” · leg {n}",
          "rpDoingGeneric": "Making progress",
          "rpIdleSentence": "This turn finished; waiting to continue automatically",
          "rpJobsSentence": "Background jobs running: {n}",
          "rpStallSentence": "No progress for {n} minutes (still running)",
          "rpUnloadedSentence": "Session not loaded",
          "rpReadyFinish": "All features pass — ready to finish",
          "rpNeedYou": "Needs you",
          "rpFinishing": "Final verification running",
          "rpBlockedTamper": "The truth source was changed outside the plugin; restore or adopt it before acting",
          "rpCoverageLocked": "Partial coverage cannot be accepted or revoked while reviewing, awaiting acceptance or done",
          "rpGroupNeedsPass": "The group can be merged once all its features pass",
          "rpGroupNeedsOpen": "Available only while the chain is active or paused and no finish or other action holds it",
          "rpRelaunchTaken": "The group cannot be reopened: a feature already passed or is delegated",
          "rpTagApproveCommands": "Approve verify commands",
          "rpCommandsQuestion": "Allow these {n} verify commands to run on this machine?",
          "rpCommandsWhy": "The plugin runs them outside the session and uses the exit code to decide whether a feature is done. Commands can read and write your files and run tests.",
          "rpWorkDir": "Working directory",
          "rpApproveN": "Approve {n}",
          "rpApproveTrustedN": "Approve {n} as trusted",
          "rpViewEach": "Inspect each",
          "rpCommandsRemembered": "Approved commands are remembered; changing a command needs a new approval",
          "rpTrustSummary": "Advanced: trust this set of commands for this chain",
          "rpTrustHint": "Off by default. Trust is recorded per command and applies only to this chain; avoid it for risky commands (deploy, release…).",
          "rpTagAcceptCoverage": "Accept partial coverage",
          "rpCoverageQuestion": "These {n} features are only partly verified. Accept them?",
          "rpCoverageWhy": "They passed plugin verification but do not cover every scenario. Accepting counts them as done; you can still revoke it in the feature details.",
          "rpAcceptN": "Accept {n}",
          "rpCoverageNote": "Accepting confirms the verification scope, not the quality of the implementation",
          "rpNoRestNote": "No destination stated for the untested part",
          "rpView": "View",
          "rpTagVerifyProposals": "Verify proposal",
          "rpProposalsQuestion": "The session wants new verify commands for {n} features. Approve them?",
          "rpProposalsWhy": "Verify commands decide how the plugin judges a feature. Compare the new and previous commands before approving.",
          "rpProposalsSummary": "{n} verify proposals waiting",
          "rpPreviousCommand": "Previous command",
          "rpBatchAllOrNothing": "If any item changed, none are approved; review them again",
          "rpTagSourceRelease": "Source release",
          "rpReleasesQuestion": "The session wants {n} features no longer checked against the design documents. Agree?",
          "rpReleasesWhy": "Once agreed, the independent review stops checking those requirements for the features.",
          "rpReleasesSummary": "{n} source releases waiting",
          "rpTagDisputes": "Review dispute",
          "rpDisputesQuestion": "The review disputes {n} accepted features. Send them back?",
          "rpDisputesWhy": "These features were accepted with partial coverage, but a later review found them not good enough.",
          "rpDisputesSummary": "{n} review disputes waiting",
          "rpTagRulings": "Confirm decisions",
          "rpRulingsQuestion": "The session made {n} decisions for you. Confirm or overturn them?",
          "rpRulingsWhy": "It auto-picked these under full-access permissions. Overturning tells the head what to do instead; ignoring does not block the chain.",
          "rpRulingsSummary": "{n} decisions waiting",
          "rpRulingsMeta": "Only decisions that need your eyes",
          "rpOverturn": "Overturn",
          "rpOverturnButton": "Overturn and tell the head",
          "rpOverturnModalTitle": "Overturn this decision",
          "rpOverturnModalSub": "Tell the head what to do instead. It receives your instruction for the remaining work and the feature review.",
          "rpOverturnNote": "What to do instead (required)",
          "rpOverturnPlaceholder": "e.g. Keep the v1 callback compatibility layer for old iOS clients.",
          "rpTagLaunch": "Launch plan",
          "rpLaunchQuestion": "Launch plan ready: {n} groups. Start?",
          "rpLaunchWhy": "The head split the work into parallel groups. Open the plan to regroup or change isolation before confirming.",
          "rpLaunchSummary": "Launch plan needs confirmation",
          "rpOpenPlan": "Open plan and launch",
          "rpLaunchFoot": "Regroup or change isolation in the plan",
          "rpWorktree": "dedicated worktree",
          "rpSharedDir": "shared directory",
          "rpItems": "items",
          "rpItemsCount": "{n} items",
          "rpTagBlocker": "Only you can do this",
          "rpBlockerQuestion": "This one needs you",
          "rpBlockerWho": "You need to: {who}",
          "rpBlockerWhoHuman": "Needs you: the session cannot go on until a person acts on this.",
          "rpBlockerWhoModel": "The session itself is to act on this.",
          "rpIdleWorker": "Worker {id} is idle with no blocker and still holds {features}. The plugin wakes it after the stall time; you can wake it now.",
          "rpTagWorker": "Worker waiting",
          "rpWorkerQuestion": "Background session “{id}” is stuck",
          "rpWorkerSummary": "A background session is stuck",
          "rpGoSession": "Open session",
          "rpContinueWorker": "Continue it",
          "rpReclaimWorker": "Reclaim open features",
          "rpTagAccept": "Acceptance",
          "rpAcceptQuestion": "Independent review passed. Accept this chain?",
          "rpAcceptWhy": "{n} features in total. Check the evidence, partial-coverage notes and remaining risks before confirming.",
          "rpAcceptSummary": "Independent review passed — awaiting your acceptance",
          "rpAcceptSummarySkipped": "Delivery passed verification — awaiting your acceptance",
          "rpAcceptSummaryLimit": "The review sent it back {n} rounds and reached the limit; changes after the last round were not reviewed — awaiting your acceptance",
          "rpOpenAcceptance": "Review and accept",
          "rpAcceptFoot": "Accepting or rejecting happens on the acceptance tab",
          "rpStatFeatures": "{done} / {total} features passed",
          "rpStatNoReview": "no independent review",
          "rpStatReview": "review round {n} passed",
          "rpStatReviewLimit": "review round {n} did not pass (limit reached)",
          "rpStatPartial": "{n} partial coverage",
          "rpPartialCount": "{n} partial coverage",
          "rpTagWriteFault": "Write failed",
          "rpWriteFaultHint": "Check the free disk space.",
          "rpGotIt": "Got it",
          "rpTagAftercare": "Follow-up",
          "rpAftercareTimeout": "The follow-up session after the finish has run {min} minutes without ending; it no longer holds the follow-up queue, and follow-ups triggered later start as usual. Check whether it waits on an approval or a question",
          "rpAftercareFailed": "The follow-up session after the finish could not start ({n} tries): {reason}; fix the cause and press “Retry follow-up” on the chain page",
          "rpAftercareInterrupted": "A Host restart cut off the follow-up session after the finish, and the prompt to go on was not delivered: {reason}; tell it to go on in the session",
          "rpAftercareRun": "Start follow-up",
          "rpAftercareRetry": "Retry follow-up",
          "rpAftercareInProgress": "Follow-up running",
          "rpAftercareOpen": "Open follow-up",
          "rpAftercareStartHint": "Open a fresh session to follow up on this finished chain with the configured prompt",
          "rpAftercareOpenHint": "Open the follow-up session of this chain",
          "rpAftercareQueued": "Follow-up submitted; it starts in a fresh session shortly",
          "rpTagDeepAftercare": "Deep review",
          "rpDeepAftercareTimeout": "The deep review session after the finish has run {min} minutes without ending; it no longer holds the follow-up queue, and follow-ups triggered later start as usual. Check whether it waits on an approval or a question",
          "rpDeepAftercareFailed": "The deep review session after the finish could not start ({n} tries): {reason}; fix the cause and press “Retry deep review” on the chain page",
          "rpDeepAftercareInterrupted": "A Host restart cut off the deep review session after the finish, and the prompt to go on was not delivered: {reason}; tell it to go on in the session",
          "rpAftercareDeepRun": "Deep review of the plugin source",
          "rpAftercareDeepRetry": "Retry deep review",
          "rpAftercareDeepInProgress": "Deep review running",
          "rpAftercareDeepOpen": "Open deep review",
          "rpAftercareDeepStartHint": "Open a fresh session that reviews the source of the longtask-relay plugin itself, not what this chain delivered; it writes a report and changes no code (a prompt of your own in the settings decides otherwise)",
          "rpAftercareDeepOpenHint": "Open the deep review session of this chain",
          "rpAftercareDeepQueued": "Deep review submitted; it starts in a fresh session shortly",
          "rpTagTamper": "Protected files changed",
          "rpTamperQuestion": "Protected task files were changed and the chain is stopped. Restore the sealed version or adopt the files on disk?",
          "rpTamperWhy": "These files are sealed by the plugin; editing them directly does not take effect. Disk changes are kept as evidence for your decision.",
          "rpTamperSummary": "Protected task files were changed",
          "rpViewDiffAndResolve": "Review diff and resolve",
          "rpTamperFoot": "Adopting disk changes requires a reason",
          "rpTagReviewFailed": "Review unfinished",
          "rpReviewFailedQuestion": "The independent review gave no verdict. Run it again?",
          "rpReviewFailedSummary": "Independent review gave no verdict",
          "rpReviewFailedShort": "Review failed",
          "rpReviewEndDone": "Review finished — awaiting your acceptance",
          "rpReviewEndSkipped": "This delivery had no independent review ({why}) — awaiting your acceptance",
          "rpReviewSkippedDisabledShort": "turned off in settings",
          "rpReviewSkippedUnavailableShort": "the review session could not be opened",
          "rpReviewFinalVerdict": "Verdict of the last round: ",
          "rpPauseCancelReview": "Cancel review and pause",
          "rpFinishPaused": "The chain is paused: resume it, or clear what stopped it in To-dos first",
          "rpReviewFailedMeta": "Cancelled or unstarted reviews do not count toward the round cap",
          "rpTagHandoffLimit": "Handoff cap reached",
          "rpHandoffLimitQuestion": "The chain has handed off {n} times and reached the cap. Raise it to how many?",
          "rpHandoffLimitWhy": "Raising the cap lets the chain continue; it is a cap, not a target.",
          "rpHandoffLimitSummary": "Handoff cap reached",
          "rpHandoffLimitMeta": "Or stay paused and decide later",
          "rpRaiseTo": "Raise to {n} and continue",
          "rpStayPaused": "Stay paused",
          "rpTagMerge": "Merge ready",
          "rpMergeQuestion": "Group {id} passed every feature. Merge it into the workspace?",
          "rpMergeWhy": "Group “{title}” finished in a dedicated worktree. Merging brings its changes into the workspace; conflicts become a blocker.",
          "rpMergeSummary": "Group {id} is done and ready to merge",
          "rpMergeNow": "Merge into workspace",
          "rpMergeMeta": "The finish flow auto-merges too when auto-merge is on",
          "rpSourcesQuestion": "Confirm the sources and exclusions this chain is checked against?",
          "rpSourcesSummary": "Source baseline needs confirmation",
          "rpSourcesMeta": "The independent review will check against these sources",
          "rpDefaultsQuestion": "The workspace suggests these default verify commands. Use them for this chain?",
          "rpDefaultsSummary": "Project defaults need confirmation",
          "rpNoBaselineQuestion": "The task names design documents but has no source baseline. Continue without one?",
          "rpNoBaselineSummary": "Continue without a source baseline?",
          "rpOriginQuestion": "The design documents have {n} requirements not covered by features. What should happen?",
          "rpOriginWhy": "Handing them to the head adds them to the feature list with a record; leaving them out needs a reason.",
          "rpOriginSummary": "Design requirements missing from the features",
          "rpOriginModalTitle": "Leave these requirements out",
          "rpOriginModalSub": "State why they are not handled now. The reason is recorded in decisions.md and shown to the head.",
          "rpOriginReason": "Reason (required)",
          "rpOriginPlaceholder": "e.g. Out of scope for this quarter; tracked for a later plan.",
          "rpDecisionApproval": "Session needs your approval",
          "rpDecisionQuestion": "Session needs your answer",
          "rpSession": "Session",
          "rpNativeApprovalNote": "Answer the native approval or question in the session; the panel only reminds you",
          "rpNoVerifyYet": "No verify command is recorded yet; the session can add one when it marks the feature passed.",
          "rpFirstRunNeedsApproval": "First run needs your approval in the inbox; commands run outside the session sandbox.",
          "rpVerifyHint": "Exit code 0 counts as passed; model-written evidence is only a note.",
          "rpVerifyTextOnlyHint": "Only reads file text; does not prove the code runs.",
          "rpTextOnlyAcceptanceBanner": "Warning: these features passed only on a text-only verify (no code or tests ran): it proves what the file says, not that it works: {features}",
          "rpVerifyWay": "Verification",
          "rpVerifyFull": "full verification",
          "rpLastRun": "Last plugin run",
          "rpExitCode": "exit code",
          "rpOutputSaved": "Full output is saved under",
          "rpRunAfterApproval": "The plugin runs it when the session next marks the feature passed.",
          "rpRunAfterPass": "The plugin runs it in the Host when the session marks the feature passed.",
          "rpNoRunRecord": "Passed, but no plugin run is recorded (legacy rule or older Host).",
          "rpRunReusedShort": "Earlier result",
          "rpRunReused": "The code did not change: this is the result of the earlier passing run, nothing ran this time.",
          "rpRunPartsReused": "{n} part(s) of this command had already run in the same verification round and were not run twice.",
          "rpAcceptModalReused": "{n} of the features kept their earlier passing result because the code did not change; nothing ran for them this time: {ids}",
          "rpAcceptanceItems": "Acceptance items",
          "rpNoAcceptanceItems": "No acceptance items are recorded for this feature.",
          "rpCoverageScope": "Coverage and scope",
          "rpCoverageFull": "Full: covers every acceptance item or the end-to-end path.",
          "rpCoverageNone": "No coverage recorded yet; decided by the plugin after verification.",
          "rpGreenBeforeWork": "This feature already passed before the session started on it.",
          "rpNoteAccepted": "accepted by you",
          "rpNotePendingAccept": "needs your acceptance",
          "rpNoteReviewing": " reviewing",
          "rpPillPendingAccept": "needs acceptance",
          "rpPillReturned": "sent back {n}×",
          "rpPillVerifyFailed": "verify failed {n}×",
          "rpTextOnlyVerify": "text-only verify",
  "rpEvidenceProcess": "Evidence and history",
  "rpReviewSummary": "Review summary",
  "rpTruthMissingTitle": "Truth directory is gone",
  "rpTruthMissingBody": "This chain's workspace truth directory was archived or moved, so its details can no longer be read. The feature statistics below come from the sealed copy.",
          "rpAttemptsReviews": "review send-backs {n}",
          "rpAttemptsVerifies": "verify failures {n}",
          "rpAttemptsReplans": "replans {n}",
          "rpSelfEvidence": "Self-reported evidence",
          "rpNotes": "Notes",
          "rpDepsScope": "Dependencies and scope",
          "rpFiles": "Files",
          "rpNotDeclared": "Not declared",
          "rpDependsOn": "Depends on",
          "rpFeatureDetail": "Feature details",
          "rpEditVerify": "Edit verify command…",
          "rpEditVerifyHint": "Saving counts as your approval (audited). A passing feature gets reopened when its command changes; earlier verification and human acceptance are cleared.",
          "rpProgressTitle": "Where it stands",
          "rpClickCellHint": "click a cell for details",
          "rpPassed": "passed",
          "rpAllFeatures": "All features",
          "rpFpPass": "Passed",
          "rpFpPartial": "Partial accepted",
          "rpFpRun": "In progress",
          "rpFpWait": "Needs you",
          "rpFpAttn": "Needs attention",
          "rpFpTodo": "Not started",
          "rpCellPass": "passed",
          "rpCellPartial": "partial coverage accepted",
          "rpCellRun": "in progress",
          "rpCellWaitCoverage": "partial coverage needs acceptance",
          "rpCellWaitVerify": "verify command needs approval",
          "rpCellAttn": "needs attention: sent back or failing",
          "rpCellTodo": "not started",
          "rpNowTitle": "Current progress",
          "rpNext": "Up next",
          "rpNoneNext": "Nothing left to push",
          "rpGoAcceptance": "Go to acceptance",
          "rpTrackTitle": "Relay track",
          "rpViewTrack": "View track",
          "rpLegsCount": "{n} sessions",
          "rpFollowUpsCount": "{n} follow-ups after the finish",
          "rpHandoffsCount": "{n} handoffs",
          "rpCurrentContext": "context {n}%",
          "rpCurrent": "current",
          "rpRisks": "Heads-up",
          "rpConflictTitle": "Cross-chain file conflict",
          "rpConflictWith": "touches the same files as “{title}”",
          "rpDeliveryState": "Delivery",
          "rpDoneTitle": "Accepted — chain finished",
          "rpDoneTitleNoHuman": "Chain finished without a human confirmation",
          "rpWaitAccept": "Awaiting acceptance",
          "rpAwaitingTitle": "Delivery done — awaiting your confirmation",
          "rpReviewState": "Review",
          "rpReviewTitleShort": "Independent review running",
          "rpPausedState": "Paused",
          "rpFailedState": "Failed",
          "rpNeedYouOverline": "Needs you",
          "rpEstimate": "Estimate",
          "rpFeatures": "Features",
          "rpOverview": "Overview",
          "rpRecords": "Records",
          "rpAcceptance": "Acceptance",
          "rpMore": "More actions",
          "rpHeadSession": "Head session",
          "rpOpenHeadSession": "Open head session",
          "rpHandoffNow": "Hand off now…",
          "rpRaiseLimit": "Raise handoff cap +8",
          "rpBudgetNotify": "Budget and notifications",
          "rpDeleteChain": "Delete chain…",
          "rpDeleteNeedPause": "pause first",
          "rpPurgeTitle": "Permanently delete this chain?",
          "rpPurgeSub": "This cannot be undone.",
          "rpPurgeWarn": "The chain directory, features, progress, handoff notes and audit are removed; sessions and goals are not deleted. Restore cannot bring it back.",
          "rpPurgeButton": "Delete permanently",
          "rpRestoredNotice": "Restored “{title}”; it stays paused",
          "rpPurgedNotice": "Permanently deleted “{title}”",
          "rpApprovedCommands": "Verify commands approved",
          "rpAcceptedCoverage": "Partial coverage accepted",
          "rpDecidedRulings": "Your decisions were recorded",
          "rpAcceptedChain": "Confirmed — the chain is done",
          "rpRejectedChain": "Rejected and sent back; review rounds reset",
          "rpHandoffModalTitle": "Hand off now?",
          "rpHandoffModalSub": "The current session wraps up first; the plugin opens a fresh session and delivers the handoff brief to it.",
          "rpPauseCancelsReview": "Pausing a reviewing chain cancels this review round; it is reviewed again on resume",
          "rpPauseReviewTitle": "Pausing cancels the running review",
          "rpPauseReviewCancels": "This review round stops and is dropped, and its reviewer session ends; the dropped round does not count as a failed one.",
          "rpPauseReviewReopens": "Resume opens a new review round; the head does not need to finish again.",
          "rpPausedReviewNotice": "Paused; the review was cancelled and runs again on resume",
          "rpAcceptModalTitle": "Confirm “{title}” as done?",
          "rpAcceptModalSub": "What you are confirming:",
          "rpAcceptModalFeatures": "{done} / {total} features passed",
          "rpAcceptModalReview": "Independent review: ",
          "rpAcceptModalFinal": "Final run: all verify commands and full verification passed after the review",
          "rpAcceptModalWarn": "The chain becomes done and the head session stops. This cannot be undone or rejected later. The record stays under Finished for review.",
          "rpRejectButton": "Reject and send back",
          "rpRejectModalTitle": "Reject “{title}”",
          "rpRejectModalSub": "Say what does not meet the requirement. The head receives it, the chain returns to active and review rounds reset.",
          "rpRejectReason": "Reason (required)",
          "rpRejectPlaceholder": "e.g. F09 log backfill is unverified; smoke coverage is not acceptable here.",
          "rpReasonRequired": "This field is required.",
          "rpWaiveOnce": "Waive full verification once",
          "rpWaiveButton": "Waive it once",
          "rpWaiveModalTitle": "Waive full verification once",
          "rpWaiveModalSub": "Applies to the next finish only; the reason is audited. Without a waiver the failure has to be fixed.",
          "rpWaiveReason": "Reason (required)",
          "rpWaivePlaceholder": "e.g. The external CI is down today and unrelated to this change.",
          "rpWaivedOnce": "Full verification waived once",
          "rpHumanConfirm": "Human confirmation",
          "rpGateDone": "Features done",
          "rpGateReview": "Independent review",
          "rpGateFinal": "Final run",
          "rpRoundN": "round {n}",
          "rpReviewPassedShort": "passed",
          "rpReviewUncoveredShort": "uncovered requirements",
          "rpReviewRunningShort": "running",
          "rpReviewPassedRound": "round {n} passed",
          "rpGateReviewUnknown": "skipped",
          "rpNotStarted": "not started",
          "rpRunningShort": "running",
          "rpFinalPassedShort": "passed",
          "rpVerifyFailedShort": "failed",
          "rpFinalNotSettled": "not settled",
          "rpFinalPassedDesc": "All verify commands and full verification were re-run after the review passed.",
          "rpFinalRerunDesc": "All verify commands and full verification were re-run before delivery.",
          "rpFinalAfterReview": "Starts after the independent review passes, so findings do not cost an extra run.",
          "rpFinalLater": "Starts once every feature passes and the chain is finishing: review first, then all verify commands and full verification.",
          "rpFinalNotSettledDesc": "Review passed but the final run has not fully passed or is still going; failed features reopen and a failing full verification can be waived once.",
          "rpFinalUnreviewed": "No independent review ran; going straight to the final run.",
          "rpFinalGateReady": "You confirm only after review and the final run pass.",
          "rpFinalGateWait": "Your confirmation comes after the earlier steps.",
          "rpConfirmWarning": "The chain becomes done and the head stops; this cannot be withdrawn. Rejecting sends it back to the head and resets review rounds.",
          "rpAcceptedByHuman": "Accepted by you; the chain is done and the head session stopped.",
          "rpAcceptedStrip": "Accepted · head session stopped · delivery record stays reviewable",
          "rpDoneNoHuman": "Done without a human confirmation: the settings did not ask for one when the finish passed.",
          "rpDoneNoHumanStrip": "Done · head session stopped · delivery record stays reviewable",
          "rpAcceptanceSub": "When every feature passes, the independent review runs, then the final verification, and finally you confirm.",
          "rpAcceptanceDoneSub": "This chain is done; its delivery record stays available.",
          "rpAcceptanceAwaitSub": "Every feature passed, the independent review passed and the final run passed. Confirming finishes the chain and stops the head.",
          "rpAcceptanceAwaitSubUnreviewed": "Every feature passed and the final run passed; {review}. Confirming finishes the chain and stops the head.",
          "rpAcceptanceReviewSub": "The independent review is running; when it passes, all verify commands and full verification run again.",
          "rpAcceptanceReviewFailSub": "The independent review gave no verdict and the chain is paused; you can run it again.",
          "rpStatusOfAcceptance": "current state",
          "rpNeedKnow": "What you should know",
          "rpNoRisks": "No extra notes on untested parts or risks.",
          "rpVerifySettings": "Verify settings (advanced)",
          "rpVerifyLocked": "Verify commands cannot change while reviewing, awaiting acceptance, done, or while the truth source is tampered.",
          "rpAcceptFootNote": "Acceptance is the last gate: confirming finishes the chain and makes the record final",
          "rpRemainFeatures": "{n} features have not passed yet; the independent review starts once all pass.",
          "rpPendingCoverageGate": "{n} partial-coverage features need your acceptance, from the inbox or the features tab.",
          "rpPartialAcceptedGate": "{n} features have partial coverage, all accepted by you.",
          "rpAllPassedGate": "Every feature passed plugin verification.",
          "rpReviewLater": "Starts once all features pass and the chain is finishing; findings reopen the affected features.",
          "rpFilterAll": "All",
          "rpFilterOpen": "Open",
          "rpFilterPending": "Needs acceptance",
          "rpFilterWatch": "Attention",
          "rpFilterPass": "Passed",
          "rpSearchFeatures": "Search id or title",
          "rpNoFeatures": "No features yet.",
          "rpFeaturesFoot": "Click a row for details: acceptance items, verify command and plugin run, coverage and where untested parts went.",
          "rpPassedCount": "{n} passed",
          "rpNotPassed": "Not passed",
          "rpPassedShort": "Passed",
          "rpRecDocs": "Progress and handoff",
          "rpRecAudit": "Audit log",
          "rpRecSessions": "Session track",
          "rpNoSessions": "No sessions recorded yet.",
          "role_head": "Mainline",
          "rpRecGroupProgress": "Progress & handoff",
          "rpRecGroupPlan": "Plan & decisions",
          "rpRecGroupAudit": "Audit",
          "rpRecGroupSessions": "Session track",
          "rpRecProgress": "Progress",
          "rpRecHandoff": "Handoff brief",
          "rpRecHistory": "Handoff history",
          "rpRecPlan": "Plan",
          "rpRecSpec": "Spec",
          "rpRecDecisions": "Decisions",
          "rpRecTraps": "Traps",
          "rpRecRulings": "Standing rulings",
          "rpRecEmptyProgress": "No progress notes yet",
          "rpRecEmptyHandoff": "No handoff brief yet",
          "rpRecEmptyHistory": "No handoff history yet",
          "rpRecEmptyPlan": "No plan yet",
          "rpRecEmptySpec": "No spec yet",
          "rpRecEmptyDecisions": "No decisions recorded yet",
          "rpRecEmptyTraps": "No traps recorded yet",
          "rpRecSearchPlaceholder": "Search progress, handoffs, plan, decisions, traps, audit",
          "rpRecSearch": "Search",
          "rpRecSearching": "Searching…",
          "rpRecSearchClear": "Clear search",
          "rpRecSearchResults": "Search results",
          "rpRecSearchNone": "Nothing matches",
          "rpRecSearchCount": "{n} matches",
          "rpRecSearchShown": "Showing {returned} / {total}",
          "rpRecSearchTruncated": "Many matches; only the first {n} are shown. Narrow the keywords for precision.",
          "rpRecSearchHint": "Search across documents. Each hit names its source document; click it to jump there.",
          "rpRecSearchFailed": "Search failed",
          "rpRecSearchSource": "Source",
          "rpCopyPath": "Copy path",
          "rpCopied": "Copied",
          "rpRecRulingsNote": "Long-lived instructions for the whole chain. Saving notifies live sessions and is audited; save an empty text to clear it.",
          "rpRecRulingsPlaceholder": "e.g. push to main when all tests pass",
          "rpRecRulingsSave": "Save rulings",
          "rpRecRulingsSaved": "Standing rulings saved",
          "rpRecRulingsCurrent": "Current text",
          "rpRecRulingsNone": "No standing rulings yet; write them below.",
          "rpRecRulingsUpdatedAt": "Last saved: {time}",
          "rpRecRulingsCount": "{n} / 4000",
          "rpActorHuman": "You",
          "rpActorSystem": "System",
          "rpActorHost": "Host",
          "rpActorSession": "Session",
          "rpRecAuditAll": "All",
          "rpRecAuditKey": "Key",
          "rpRecAuditIssues": "Issues",
          "rpRecAuditCount": "{n} records",
          "rpRecAuditShown": "{n} shown",
          "rpRecAuditLoadMore": "Load more",
          "rpRecAuditLoading": "Reading the audit log…",
          "rpRecAuditLoadingMore": "Loading…",
          "rpRecAuditNoMore": "Oldest records reached (up to 500 are read)",
          "rpRecAuditRaw": "Raw record and fields",
          "rpRecAuditRawKind": "Raw kind",
          "rpRecAuditFields": "Fields",
          "rpRecAuditNoDetail": "No extra fields",
          "rpRecAuditFilterEmpty": "No records in this category",
          "rpRecAuditFailed": "Could not read the audit log",
          "rpRecAuditMax": "Newest {n} records shown (500 at most per read)",
          "rpRecAuditCommands": "commands",
          "rpRecAuditGroups": "groups",
          "rpGoalNone": "No goal",
          "rpGoalRounds": "{started}/{max} rounds",
          "rpSessionCurrent": "Current",
          "rpSessionGoal": "Goal phase",
          "rpSessionContext": "Context used",
          "rpSessionPeak": "Peak",
          "rpSessionCompactions": "Compactions",
          "rpSessionDuration": "Lifetime",
          "rpSessionRetire": "Retire reason",
          "rpSessionNotRetired": "—",
          "rpAudit_approval_decided_by_head": "Head decided approval",
          "rpAudit_approval_remote": "Remote approval requested",
          "rpAudit_approval_told_head": "Head notified of approval",
          "rpAudit_blocker_answered": "Blocker answered",
          "rpAudit_blocker_auto_picked": "Recommended option auto-picked",
          "rpAudit_blocker_user_said": "You answered a blocker",
          "rpAudit_chain_awaiting_acceptance": "Awaiting acceptance",
          "rpAudit_chain_budget_stopped": "Stopped at budget limit",
          "rpAudit_chain_busy_stuck": "Stuck while busy",
          "rpAudit_chain_context": "Context snapshot",
          "rpAudit_chain_deleted": "Chain deleted",
          "rpAudit_chain_final_failed": "Final verification failed",
          "rpAudit_chain_finish_held": "Finish held",
          "rpAudit_chain_finish_nudged": "Finish nudged",
          "rpAudit_chain_finish_requested": "Finish requested",
          "rpAudit_chain_head_stopped": "Head session stopped",
          "rpAudit_chain_rejected": "Acceptance rejected",
          "rpAudit_chain_uncommitted_delivery": "Finishing with uncommitted files",
          "rpAudit_chain_restored": "Chain restored",
          "rpAudit_cluster_auto_launch": "Auto-launched groups",
          "rpAudit_cluster_auto_launch_failed": "Auto-launch failed",
          "rpAudit_cluster_branch_ahead": "Branch has unmerged commits",
          "rpAudit_cluster_branch_gone": "Branch gone",
          "rpAudit_cluster_candidate_checked": "Candidate changes checked",
          "rpAudit_cluster_candidate_committed": "Candidate changes committed",
          "rpAudit_cluster_cleanup_failed": "Worktree cleanup failed",
          "rpAudit_cluster_cleanup_incomplete": "Worktree cleanup incomplete",
          "rpAudit_cluster_cleanup_reclaimed": "Worktree cleanup reclaimed",
          "rpAudit_cluster_cleanup_skipped": "Worktree cleanup skipped",
          "rpAudit_cluster_conflict_early": "File conflict found",
          "rpAudit_cluster_group_failed": "Group failed",
          "rpAudit_cluster_group_launched": "Group launched",
          "rpAudit_cluster_group_reopened": "Group reopened",
          "rpAudit_cluster_group_waiting": "Group waiting to launch",
          "rpAudit_cluster_launched": "Groups launched",
          "rpAudit_cluster_merge_conflict": "Merge conflict",
          "rpAudit_cluster_merge_reopened": "Reopened after merge",
          "rpAudit_cluster_merged": "Group merged",
          "rpAudit_cluster_batches_queued": "Batches queued",
          "rpAudit_cluster_proposed": "Launch plan proposed",
          "rpAudit_cluster_worktree_created": "Worktree created",
          "rpAudit_cluster_worktree_removed": "Worktree removed",
          "rpAudit_commands_approved": "Verify commands approved",
          "rpAudit_continuity_updated": "Continuity notes updated",
          "rpAudit_coverage_accepted": "Partial coverage accepted",
          "rpAudit_coverage_capped": "Coverage capped",
          "rpAudit_defaults_applied": "Project defaults applied",
          "rpAudit_defaults_changed": "Project defaults changed",
          "rpAudit_defaults_found": "Project defaults found",
          "rpAudit_defaults_ignored": "Project defaults ignored",
          "rpAudit_defaults_invalid": "Project defaults invalid",
          "rpAudit_defect_reported": "Post-acceptance defect reported",
          "rpAudit_walk_collected": "Delivery walk result taken up",
          "rpAudit_walk_dismissed": "Walk finding marked not a problem",
          "rpAudit_review_model_fallback": "Review model unusable; head's model used",
          "rpAudit_delegation_dequeued": "Worker dequeued",
          "rpAudit_delegation_queued": "Worker queued",
          "rpAudit_delegation_unqueued": "Worker removed from queue",
          "rpAudit_delegation_moved_first": "Moved to the front of the line",
          "rpAudit_delegation_batch_given": "Given its next batch",
          "rpAudit_feature_review_adopted": "Feature review adopted",
          "rpAudit_feature_review_deferred": "Feature review deferred",
          "rpAudit_feature_review_disputed": "Feature review disputed",
          "rpAudit_feature_review_failed": "Feature review failed",
          "rpAudit_feature_review_orphaned": "Feature reviewer orphaned",
          "rpAudit_feature_review_passed": "Feature review passed",
          "rpAudit_feature_review_reused": "Feature review reused",
          "rpAudit_feature_review_scope": "Feature review scope",
          "rpAudit_feature_review_skipped": "Feature review skipped",
          "rpAudit_feature_review_stale": "Feature review stale",
          "rpAudit_feature_review_started": "Feature review started",
          "rpAudit_feature_review_superseded": "Feature review superseded",
          "rpAudit_feature_review_timeout": "Feature review timed out",
          "rpAudit_feature_environment_suspected": "Environment issue suspected",
          "rpAudit_feature_precondition": "Feature precondition",
          "rpAudit_feature_regressed": "Feature regressed",
          "rpAudit_feature_held": "Feature put off",
          "rpAudit_feature_hold_ended": "No longer put off",
          "rpAudit_lock_queued": "Queued for a lock",
          "rpAudit_lock_taken": "Lock taken",
          "rpAudit_lock_released": "Lock released",
          "rpAudit_lock_left": "Left the lock queue",
          "rpAudit_feature_replan_asked": "Replan requested",
          "rpAudit_feature_replan_decided": "Replan decided",
          "rpAudit_feature_replan_needed": "Replan needed",
          "rpAudit_feature_replanned": "Feature replanned",
          "rpAudit_feature_unverified_reset": "Unverified pass reset",
          "rpAudit_feature_verify_proposed": "Verify command proposed",
          "rpAudit_feature_verify_set": "Verify command changed",
          "rpAudit_features_fingerprint_restored": "Feature fingerprint restored",
          "rpAudit_goal_released": "Goal released",
          "rpAudit_handoff_first_edit": "First edit after handoff",
          "rpAudit_handoff_hosted": "Hosted handoff",
          "rpAudit_handoff_hosted_refused": "Hosted handoff refused",
          "rpAudit_handoff_waiting": "Waiting to hand off",
          "rpAudit_mapping_review_restarted": "Mapping review restarted",
          "rpAudit_mapping_review_skipped": "Mapping review skipped",
          "rpAudit_mapping_review_started": "Mapping review started",
          "rpAudit_mapping_review_superseded": "Mapping review superseded",
          "rpAudit_mapping_review_unopened": "Mapping review not opened",
          "rpAudit_plan_checks_ran": "Plan checks ran",
          "rpAudit_problems_decided": "Reported problem decided",
          "rpAudit_problems_reported": "Problem reported",
          "rpAudit_review_carry_dropped": "Final-review carry dropped",
          "rpAudit_review_conclude_failed": "Review conclusion write failed",
          "rpAudit_review_failed": "Review failed",
          "rpAudit_review_nudged": "Review nudged for a verdict",
          "rpAudit_review_main_submitted": "Main review submitted",
          "rpAudit_review_part_started": "Review part started",
          "rpAudit_review_part_submitted": "Review part submitted",
          "rpAudit_review_part_waiting": "Review part waiting",
          "rpAudit_review_parts_resumed": "Review parts resumed",
          "rpAudit_review_requested": "Review requested",
          "rpAudit_review_restarted": "Review restarted",
          "rpAudit_review_cancelled": "Review cancelled by a pause",
          "rpAudit_review_resumed": "Review resumed",
          "rpAudit_review_skipped": "Review skipped",
          "rpAudit_review_started": "Review started",
          "rpAudit_review_submitted": "Review submitted",
          "rpAudit_review_superseded": "Review superseded",
          "rpAudit_review_waiting": "Waiting for review",
          "rpAudit_rulings_recorded": "Rulings recorded",
          "rpAudit_rulings_set": "Standing rulings set",
          "rpAudit_session_model": "Model switched",
          "rpAudit_session_note": "Note left for session",
          "rpAudit_session_note_delivered": "Note delivered",
          "rpAudit_session_permission_denied": "Tool call refused by the host",
          "rpAudit_session_queue_started": "What was queued before the restart is taken up",
          "rpAudit_sources_absent": "Source documents missing",
          "rpAudit_sources_absent_confirmed": "Missing sources confirmed",
          "rpAudit_sources_confirmed": "Source baseline confirmed",
          "rpAudit_sources_drops_confirmed": "Source exclusions confirmed",
          "rpAudit_sources_excluded": "Source excluded",
          "rpAudit_sources_ledger_ignored": "Source ledger ignored",
          "rpAudit_sources_origin_gaps": "Source gaps",
          "rpAudit_sources_release_proposed": "Source release proposed",
          "rpAudit_truth_committed": "Truth source committed",
          "rpAudit_truth_sealed": "Truth source sealed",
          "rpAudit_truth_tampered": "Truth source tampered",
          "rpAudit_upkeep_ran": "Upkeep ran",
          "rpAudit_verify_baseline": "Baseline verification trial",
          "rpAudit_verify_copies": "Final run in several directories",
          "rpAudit_verify_baseline_skipped": "Baseline trial skipped",
          "rpAudit_verify_final": "Final verification",
          "rpAudit_verify_final_moved": "Final verification deferred",
          "rpAudit_verify_final_skipped": "Final verification skipped",
          "rpAudit_verify_flaky": "Verification was flaky",
          "rpAudit_verify_full_timed": "Full verification timed",
          "auditFullTook": "{n} s (limit {limit} s)",
          "auditFullTimedOut": "still running at the {limit} s limit and stopped",
          "rpAudit_verify_full_waived": "Full verification waived",
          "rpAudit_verify_full_waiver_set": "Full-check waiver recorded",
          "rpAudit_verify_held": "Verification held",
          "rpAudit_verify_held_dropped": "Held verification dropped",
          "rpAudit_verify_held_failed": "Held verification failed",
          "rpAudit_verify_held_passed": "Held verification passed",
          "rpAudit_verify_ran": "Verify commands ran",
          "rpAudit_verify_remote_waived": "Remote gate waived",
          "rpAudit_verify_text_only": "Text-only check",
          "rpAudit_verify_uncovered": "Verification uncovered items",
          "rpAudit_verify_waited": "Waited for verification",
          "rpAudit_worker_answered": "Worker blocker answered",
          "rpAudit_worker_retired": "Worker retired",
          "rpAudit_worker_lost": "Worker the host never saved; a new one takes over",
          "rpAudit_worker_returned": "Worker returned features",
          "rpSessionRunning": "running",
          "rpSessionIdle": "idle",
          "rpSessionRetired": "retired",
          "rpContext": "context",
          "rpPeak": "peak",
          "rpCompactions": "compactions",
          "rpOpenSession": "Open session ↗",
          "rpTrashSub": "Deleted chains move to .relay/.trash/ in the workspace and can be restored here; restored chains stay paused. Sessions and goals are not deleted by the plugin.",
          "rpTrashCount": "{n} records",
          "rpTrashEmpty": "Trash is empty. Chains deleted via “⋯ › Delete chain” appear here.",
          "rpTrashNote": "Permanent deletion removes the chain directory and records for good; a chain with a running session must be paused and settled first.",
          "rpTrashProgress": "passed when deleted",
          "rpDeletedAt": "deleted",
          "rpWaitApproval": "Awaiting approval of {n} verify commands",
          "rpWaitCoverage": "{n} features only partly verified — acceptance needed",
          "rpOpenChain": "Open this chain",
          "rpChainPending": "This chain needs you",
          "rpChainPendingAside": "same cards as the inbox",
          "rpAwaitApproveShort": "needs approval",
          "rpNotVerified": "Not verified",
          "rpOpenReviewer": "Open reviewer",
          "rpFinishTitle": "Ready to finish",
          "rpFinishWhy": "The independent review comes first, then the final verification re-runs all verify commands.",
          "rpFinishPlaceholder": "Describe how the delivery was verified (required)",
          "rpStartFinish": "Start review and final verification",
          "rpAcceptedAt": "Accepted at",
          "rpClose": "Close",
          "rpHandoffNote": "Refused while the session is running; after the handoff the old session retires and a new one takes over.",
          "rpUsedFor": "for",
          "rpLaunchQuestionGeneric": "Launch plan is ready — start it?",
          "rpParallelGroups": "Parallel groups",
          "rpNavOverview": "Overview",
          "rpOvEyebrow": "LIVE OVERVIEW",
          "rpOvTitle": "Task overview",
          "rpOvSub": "Progress, sessions and concurrency across every chain, in one screen.",
          "rpOvRingLabel": "Overall progress",
          "rpOvRingSub": "{done} / {total} features",
          "rpOvLeadActive": "{n} active chains",
          "rpOvLeadQuiet": "No active chains right now",
          "rpOvLeadEmpty": "No chains yet. Start the first one and this page will come alive.",
          "rpOvChipActive": "{n} active",
          "rpOvChipAttention": "{n} for you",
          "rpOvChipDone": "{n} done",
          "rpOvGoInbox": "Open inbox",
          "rpOvKpiChains": "Active chains",
          "rpOvKpiChainsSub": "{total} chains in total",
          "rpOvKpiSessions": "Running sessions",
          "rpOvKpiSessionsSub": "{total} sessions in total",
          "rpOvKpiHandoffs": "Handoffs",
          "rpOvKpiHandoffsSub": "Relays across sessions",
          "rpOvKpiAttention": "Needs you",
          "rpOvKpiAttentionSub": "Waiting for your decision",
          "rpOvKpiAttentionClear": "Nothing waits for you",
          "rpOvCapTitle": "Background session slots",
          "rpOvCapBadge": "Shared across chains",
          "rpOvCapBusy": "{used} in use · {free} free",
          "rpOvCapFull": "Full · new work queues automatically",
          "rpOvCapIdleTitle": "All slots are ready for the first task",
          "rpOvCapIdleSub": "No background sessions are running yet. Starting a relay lights up its slot here automatically.",
          "rpOvCapNote": "Every chain draws from this one pool. Conversations you open yourself are not counted; work that finds it full queues and resumes when a slot frees.",
  "rpOvActiveTitle": "Active chains",
    "rpOrchTitle": "Orchestrator",
    "rpOrchSub": "Live flow follows the sessions",
    "rpOrchNowTask": "Current task",
    "rpOrchNowStage": "Current step",
    "rpOrchParallelLabel": "Parallel tasks",
    "rpOrchParallelCount": "{n} in parallel",
    "rpWorkflow": "Workflow",
    "rpWfTitle": "Feature workflow",
    "rpWfSub": "Ordered by dependencies, active path highlighted; drag to pan, click a node for details",
    "rpWfFit": "Fit",
    "rpWfZoomIn": "Zoom in",
    "rpWfZoomOut": "Zoom out",
    "rpWfLegendRun": "Running",
    "rpWfLegendWait": "Needs you",
    "rpWfLegendFail": "Failed",
    "rpWfLegendDone": "Passed",
    "rpWfLegendIdle": "Queued",
    "rpWfRunning": "Running",
    "rpWfWaiting": "Waiting",
    "rpWfBlocked": "Waiting on dependencies",
    "rpWfTodo": "Queued",
    "rpWfHeld": "Held",
    "rpWfIdle": "Not loaded",
    "rpWfUnassigned": "No session",
    "rpWfEmpty": "No features yet; the workflow appears here once planning finishes.",
    "rpCountdownTitle": "Task finish countdown",
    "rpCountdownLabel": "Time to estimated finish",
    "rpCountdownLeft": "in",
    "rpCountdownDue": "Was due {time}",
    "rpCountdownNone": "No finish estimate for this stage",
    "rpOrchStageHead": "Control",
  "rpOrchStageRun": "Execute",
  "rpOrchStageReview": "Review",
  "rpOrchStageGate": "Acceptance",
  "rpOrchStandby": "Standby",
    "rpOrchReviewing": "In review",
    "rpOrchReviewPassed": "Passed",
    "rpOrchVerifying": "Final verification",
    "rpOrchDone": "Done",
    "rpOrchAwaitAccept": "Awaiting sign-off",
  "rpOrchBlocked": "Paused",
          "rpOvDoneTitle": "Finished chains",
          "rpOvModeCluster": "Cluster",
          "rpOvModeSingle": "Single",
          "rpOvTrackLabel": "Session track",
          "rpOvMetricHandoffs": "Handoffs",
          "rpOvMetricSessions": "Sessions",
          "rpOvQueued": "{n} queued",
          "rpOvQuietTitle": "No active chains right now",
          "rpOvQuietSub": "Finished chains are listed below. To start new work, call relay_start in a session or type /relay cluster."
        }
        const RP_CSS = `.rp-app, .rp-app * { box-sizing: border-box; }
.rp-app { font-family: var(--font); font-size: 13.5px; line-height: 1.55; color: var(--text); -webkit-font-smoothing: antialiased; }
:where(.rp-app) :where(button, input, textarea, select) { font: inherit; }
.rp-app input, .rp-app textarea, .rp-app select { color: inherit; }
.rp-app button { cursor: pointer; }
.rp-app ::selection { background: color-mix(in srgb, var(--accent) 25%, transparent); }
.rp-app * { scrollbar-width: thin; scrollbar-color: color-mix(in srgb, var(--text-3) 50%, transparent) transparent; }

/* 长任务接力 · 面板设计预览（独立静态原型，不依赖现有插件前端） */



.rp-app {
  /* M46: the palette is the host's. Every color below is derived from DSH's --dsw-alias-* tokens, which the host
     switches between its light and dark themes (body[data-ds-dark-theme]), and color-scheme is inherited from the host
     (html { color-scheme }), so the panel follows whichever theme the person picked. Raised surfaces step from the layer
     towards the label color, so they lift in both themes. */
  --bg: var(--dsw-alias-bg-base);
  --rail: color-mix(in srgb, var(--dsw-alias-label-primary) 3%, var(--dsw-alias-bg-base));
  --surface: var(--dsw-alias-bg-layer-1);
  --surface-2: color-mix(in srgb, var(--dsw-alias-label-primary) 5%, var(--dsw-alias-bg-layer-1));
  --surface-3: color-mix(in srgb, var(--dsw-alias-label-primary) 9%, var(--dsw-alias-bg-layer-1));
  --border: var(--dsw-alias-border-l2);
  --border-2: var(--dsw-alias-border-l4);
  --text: var(--dsw-alias-label-primary);
  --text-2: var(--dsw-alias-label-secondary);
  --text-3: var(--dsw-alias-label-tertiary);
  --accent: var(--dsw-alias-link);
  --accent-hover: color-mix(in srgb, var(--accent) 70%, var(--dsw-alias-label-primary));
  --accent-strong: var(--dsw-alias-button-primary-fill);
  --accent-strong-hover: var(--dsw-alias-button-primary-hover);
  --on-primary: var(--dsw-alias-label-primary-foreground);
  --accent-soft: color-mix(in srgb, var(--accent) 10%, transparent);
  --accent-border: color-mix(in srgb, var(--accent) 30%, transparent);
  /* State colors: the host's state tokens. Red text is lifted towards the label color to keep 4.5:1 on its own tint. */
  --green: var(--dsw-alias-state-success-primary);
  --green-strong: var(--dsw-alias-state-success-primary);
  --green-strong-hover: var(--dsw-alias-state-success-secondary);
  --green-soft: color-mix(in srgb, var(--green-strong) 10%, transparent);
  --green-border: color-mix(in srgb, var(--green-strong) 30%, transparent);
  --amber: var(--dsw-alias-state-warn-primary);
  --amber-soft: color-mix(in srgb, var(--amber) 12%, transparent);
  --amber-border: color-mix(in srgb, var(--amber) 30%, transparent);
  --red: color-mix(in srgb, var(--dsw-alias-state-error-primary) 80%, var(--dsw-alias-label-primary));
  --red-strong: var(--dsw-alias-state-error-primary);
  --red-strong-hover: color-mix(in srgb, var(--red-strong) 88%, var(--dsw-alias-label-primary));
  --red-soft: color-mix(in srgb, var(--red-strong) 10%, transparent);
  --red-border: color-mix(in srgb, var(--red-strong) 30%, transparent);
  --violet: var(--dsw-alias-state-done-primary);
  --violet-soft: color-mix(in srgb, var(--violet) 10%, transparent);
  --violet-border: color-mix(in srgb, var(--violet) 30%, transparent);
  --shadow-sm: 0 1px 2px rgba(0, 0, 0, .35);
  --shadow-md: 0 18px 48px rgba(0, 0, 0, .55);
  --radius: 12px;
  --font: var(--dsw-font-family, "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", sans-serif);
  --mono: var(--dsw-font-family-mono, "Cascadia Code", "JetBrains Mono", Consolas, monospace);
}
/* The light theme's tertiary label, link, green and amber are made for large or decorative marks and read below 4.5:1 as
   small text on white; as text they are deepened towards the label color. */
body:not([data-ds-dark-theme]) .rp-app {
  --text-3: color-mix(in srgb, var(--dsw-alias-label-tertiary) 75%, var(--dsw-alias-label-primary));
  --accent: color-mix(in srgb, var(--dsw-alias-link) 80%, var(--dsw-alias-label-primary));
  --green: color-mix(in srgb, var(--dsw-alias-state-success-primary) 55%, var(--dsw-alias-label-primary));
  --amber: color-mix(in srgb, var(--dsw-alias-state-warn-label) 55%, var(--dsw-alias-label-primary));
}
/* The older relay-* cards inside the panel color their text with those host tokens directly; inside the panel they get
   the deepened values (set on the descendants, where the panel variables are already resolved, so nothing refers back
   to itself). */
body:not([data-ds-dark-theme]) .rp-app * {
  --dsw-alias-label-tertiary: var(--text-3);
  --dsw-alias-link: var(--accent);
  --dsw-alias-state-business-primary: var(--accent);
  --dsw-alias-state-success-primary: var(--green);
  --dsw-alias-state-warn-primary: var(--amber);
  --dsw-alias-state-error-primary: var(--red);
}
.rp-app { position: relative; display: flex; height: 100%; min-height: 0; overflow: hidden; container: rp / inline-size; }
.rp-shell { display: flex; width: 100%; height: 100%; min-height: 0; overflow: hidden; }

/* ───────── rail ───────── */
.rp-rail {
  width: 304px; flex: 0 0 304px;
  background: var(--rail);
  border-right: 1px solid var(--border);
  display: flex; flex-direction: column; min-height: 0;
}
.rp-rail-head { display: flex; align-items: center; gap: 10px; padding: 20px 20px 14px; }
.rp-brand-mark {
  width: 28px; height: 28px; border-radius: 8px; background: var(--accent-strong); color: var(--on-primary);
  display: grid; place-items: center; flex: none;
  box-shadow: 0 2px 8px rgba(0, 0, 0, .35);
}
.rp-brand-mark svg { width: 17px; height: 17px; }
.rp-brand-name { font-size: 14.5px; font-weight: 650; letter-spacing: .01em; }
.rp-rail-version { margin-left: auto; font-size: 11.5px; color: var(--text-3); font-variant-numeric: tabular-nums; }

.rp-rail-nav { padding: 2px 12px 10px; }
.rp-nav-item {
  display: flex; align-items: center; gap: 10px; width: 100%;
  padding: 9px 10px; border-radius: 9px; border: 1px solid transparent; background: transparent;
  color: var(--text); font-size: 13.5px; font-weight: 550; text-align: left;
  transition: background .15s, border-color .15s, box-shadow .15s;
}
.rp-nav-item:hover { background: var(--surface-3); }
.rp-nav-item.rp-active { background: var(--surface); border-color: var(--border); box-shadow: var(--shadow-sm); font-weight: 650; }
.rp-nav-item .rp-ico { color: var(--text-2); }
.rp-nav-item.rp-active .rp-ico { color: var(--accent); }
.rp-nav-count {
  margin-left: auto; min-width: 21px; padding: 1px 7px; text-align: center;
  background: var(--amber); color: var(--on-primary); font-size: 11.5px; font-weight: 650;
  border-radius: 999px; line-height: 1.5; font-variant-numeric: tabular-nums;
}
.rp-nav-count.rp-zero { background: var(--surface-3); color: var(--text-3); }

.rp-rail-body { flex: 1; overflow-y: auto; padding: 2px 10px 12px; }
.rp-rail-label {
  display: flex; align-items: center; justify-content: space-between;
  padding: 8px 10px 6px; font-size: 11.5px; font-weight: 600; color: var(--text-3); letter-spacing: .02em;
}
.rp-rail-label button { background: none; border: none; padding: 0 2px; color: var(--text-3); display: inline-flex; align-items: center; gap: 3px; font-size: 11.5px; }
.rp-rail-label button:hover { color: var(--text-2); }
.rp-chain-item {
  display: block; width: 100%; text-align: left; color: var(--text);
  border: 1px solid transparent; background: transparent; border-radius: 10px;
  padding: 9px 10px 10px; margin-bottom: 1px;
  transition: background .15s, border-color .15s, box-shadow .15s;
}
.rp-chain-item:hover { background: var(--surface-3); }
.rp-chain-item.rp-active { background: var(--surface); border-color: var(--border-2); box-shadow: var(--shadow-sm); }
.rp-ci-top { display: flex; align-items: center; gap: 8px; }
.rp-ci-title { flex: 1; min-width: 0; font-size: 13.5px; font-weight: 600; line-height: 1.4; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rp-ci-chip { flex: none; font-size: 11px; font-weight: 600; line-height: 1.6; padding: 0 6px; border-radius: 6px; white-space: nowrap; }
.rp-ci-chip.rp-act { color: var(--amber); background: var(--amber-soft); }
.rp-ci-chip.rp-accept { color: var(--amber); background: var(--amber-soft); }
.rp-ci-chip.rp-paused { color: var(--amber); background: var(--amber-soft); }
.rp-ci-sub { display: flex; align-items: center; gap: 5px; margin-top: 3px; font-size: 12px; color: var(--text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rp-ci-repo { color: var(--text-3); flex: none; }
.rp-ci-dot { color: var(--text-3); flex: none; }
.rp-ci-foot { display: flex; align-items: center; gap: 8px; margin-top: 7px; padding-left: 0; }
.rp-ci-bar { flex: 1; height: 4px; border-radius: 999px; background: var(--border); overflow: hidden; }
.rp-ci-bar i { display: block; height: 100%; border-radius: 999px; background: var(--accent); }
.rp-ci-bar.rp-done i { background: var(--green); }
.rp-ci-bar.rp-muted i { background: var(--text-3); }
.rp-ci-bar.rp-warn i { background: var(--amber); }
.rp-ci-bar.rp-fail i { background: var(--red); }
.rp-ci-bar.rp-plan i { background: var(--text-3); }
.rp-ci-frac { flex: none; font-size: 11px; color: var(--text-3); font-variant-numeric: tabular-nums; }
.rp-ci-frac.rp-quiet { font-style: normal; }
.rp-ci-eta { flex: none; font-size: 11px; color: var(--text-3); font-variant-numeric: tabular-nums; white-space: nowrap; }
.rp-rail-sep { height: 1px; background: var(--border); margin: 10px 6px 2px; }
.rp-ended-wrap { padding-top: 2px; }
.rp-ended-toggle { display: flex; align-items: center; gap: 6px; width: 100%; padding: 8px 10px; background: none; border: none; color: var(--text-3); font-size: 11.5px; font-weight: 600; letter-spacing: .02em; }
.rp-ended-toggle:hover { color: var(--text-2); }
.rp-ended-toggle .rp-ico { transition: transform .15s; }
.rp-ended-toggle.rp-open .rp-ico { transform: rotate(90deg); }
.rp-ended-count { margin-left: auto; }

.rp-rail-foot { border-top: 1px solid var(--border); padding: 8px 12px 10px; display: flex; flex-direction: column; gap: 1px; }
.rp-rail-foot-btn { display: flex; align-items: center; gap: 9px; width: 100%; padding: 7px 9px; background: none; border: none; border-radius: 8px; color: var(--text-2); font-size: 12.5px; text-align: left; }
.rp-rail-foot-btn:hover { background: var(--surface-3); color: var(--text); }
.rp-rail-foot-btn.rp-active { background: var(--surface); color: var(--text); font-weight: 600; box-shadow: var(--shadow-sm); }
.rp-rail-foot-btn.rp-active .rp-ico { color: var(--accent); }
.rp-rail-foot-btn .rp-count-quiet { margin-left: auto; font-size: 11.5px; color: var(--text-3); }

/* ───────── main / page ───────── */
.rp-main { flex: 1; min-width: 0; overflow-y: auto; background: var(--bg); --rp-card-bg: linear-gradient(180deg, color-mix(in srgb, var(--surface-2) 58%, var(--surface)) 0%, var(--surface) 64%); --rp-card-border: color-mix(in srgb, var(--border-2) 36%, var(--border)); --rp-card-radius: 16px; --rp-card-shadow: 0 1px 2px rgba(0, 0, 0, .32), 0 16px 30px -26px rgba(0, 0, 0, .8); }
.rp-page { max-width: 940px; margin: 0 auto; padding: 32px 44px 80px; }
.rp-page-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
.rp-page-title { margin: 0; font-size: 22px; font-weight: 680; letter-spacing: -.01em; line-height: 1.35; }
.rp-page-sub { margin: 6px 0 0; font-size: 13px; color: var(--text-2); line-height: 1.6; }
.rp-updated { flex: none; padding-top: 7px; font-size: 12px; color: var(--text-3); white-space: nowrap; display: inline-flex; align-items: center; gap: 5px; }
.rp-updated .rp-live-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--green); }

.rp-ico { width: 16px; height: 16px; flex: none; }
.rp-ico.rp-status-ring { box-sizing: border-box; border: 1.5px solid currentColor; border-radius: 50%; }
.rp-ico.rp-sm { width: 14px; height: 14px; }
.rp-ico.rp-xs { width: 12px; height: 12px; }

/* ───────── tier / cards ───────── */
.rp-tier { margin-top: 28px; }
.rp-tier-head { display: flex; align-items: baseline; gap: 8px; padding: 0 2px; margin-bottom: 10px; }
.rp-tier-title { font-size: 13px; font-weight: 650; color: var(--text); }
.rp-tier-count { font-size: 12px; color: var(--text-3); font-variant-numeric: tabular-nums; }
.rp-tier-hint { margin-left: auto; font-size: 12px; color: var(--text-3); }

.rp-card { background: var(--rp-card-bg, var(--surface)); border: 1px solid var(--rp-card-border, var(--border)); border-radius: var(--rp-card-radius, var(--radius)); box-shadow: var(--rp-card-shadow, var(--shadow-sm)); padding: 18px 20px 16px; margin-bottom: 12px; }
.rp-card.rp-tight { padding-bottom: 14px; }
.rp-card-eyebrow { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; margin-bottom: 10px; font-size: 12px; color: var(--text-3); min-height: 20px; }
.rp-tag { display: inline-flex; align-items: center; gap: 4px; flex: none; font-size: 11.5px; font-weight: 600; line-height: 1.7; padding: 1px 8px; border-radius: 6px; background: var(--accent-soft); color: var(--accent); white-space: nowrap; }
.rp-tag.rp-amber { background: var(--amber-soft); color: var(--amber); }
.rp-tag.rp-green { background: var(--green-soft); color: var(--green); }
.rp-tag.rp-red { background: var(--red-soft); color: var(--red); }
.rp-tag.rp-violet { background: var(--violet-soft); color: var(--violet); }
.rp-tag.rp-neutral { background: var(--surface-3); color: var(--text-2); }
.rp-eyebrow-chain { color: var(--text-2); font-weight: 550; font-size: 12px; }
.rp-eyebrow-sep { color: var(--text-3); }
.rp-eyebrow-wait { margin-left: auto; display: inline-flex; align-items: center; gap: 8px; color: var(--text-3); font-size: 12px; white-space: nowrap; }
.rp-block-chip { color: var(--amber); background: var(--amber-soft); border-radius: 5px; padding: 0 6px; font-size: 11px; font-weight: 600; line-height: 1.7; }
.rp-card-title { margin: 0 0 5px; font-size: 15.5px; font-weight: 650; line-height: 1.5; color: var(--text); letter-spacing: -.003em; }
.rp-card-why { margin: 0 0 12px; font-size: 13px; line-height: 1.65; color: var(--text-2); max-width: 74ch; }

.rp-evidence-box { background: var(--surface-2); border: 1px solid var(--border); border-radius: 9px; overflow: hidden; margin: 10px 0 14px; }
.rp-cmd-row { display: flex; align-items: baseline; gap: 14px; padding: 9px 12px; }
.rp-cmd-row + .rp-cmd-row { border-top: 1px solid var(--border); }
.rp-cmd-row code { flex: 1; min-width: 0; font-family: var(--mono); font-size: 12px; line-height: 1.55; color: var(--text); overflow-wrap: anywhere; }
.rp-cmd-use { flex: none; font-size: 12px; color: var(--text-3); white-space: nowrap; }
.rp-evidence-note { padding: 7px 12px; font-size: 11.5px; color: var(--text-3); border-top: 1px solid var(--border); background: var(--surface-2); }

.rp-item-row { display: flex; align-items: flex-start; gap: 10px; padding: 10px 12px; }
.rp-item-row + .rp-item-row { border-top: 1px solid var(--border); }
.rp-item-main { flex: 1; min-width: 0; }
.rp-item-name { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; font-size: 13px; font-weight: 550; line-height: 1.5; color: var(--text); }
.rp-item-fid { font-family: var(--mono); font-size: 11.5px; font-weight: 500; color: var(--text-3); }
.rp-item-desc { margin-top: 3px; font-size: 12px; line-height: 1.6; color: var(--text-2); }
.rp-item-desc .rp-to { color: var(--text-3); }
.rp-item-side { flex: none; display: flex; align-items: center; gap: 8px; padding-top: 1px; }

.rp-pill { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; font-weight: 600; line-height: 1.75; padding: 0 8px; border-radius: 999px; background: var(--surface-3); color: var(--text-2); white-space: nowrap; }
.rp-pill.rp-green { background: var(--green-soft); color: var(--green); }
.rp-pill.rp-amber { background: var(--amber-soft); color: var(--amber); }
.rp-pill.rp-blue { background: var(--accent-soft); color: var(--accent); }
.rp-pill.rp-red { background: var(--red-soft); color: var(--red); }
.rp-pill.rp-gray { background: var(--surface-3); color: var(--text-2); }

.rp-ruling-row { display: flex; align-items: flex-start; gap: 10px; padding: 11px 12px; }
.rp-ruling-row + .rp-ruling-row { border-top: 1px solid var(--border); }
.rp-ruling-num { flex: none; width: 18px; height: 18px; margin-top: 1px; border-radius: 50%; background: var(--border); color: var(--text-2); font-size: 11px; font-weight: 650; display: grid; place-items: center; }
.rp-ruling-main { flex: 1; min-width: 0; }
.rp-ruling-title { font-size: 13px; font-weight: 550; line-height: 1.5; color: var(--text); }
.rp-ruling-why { margin-top: 3px; font-size: 12px; line-height: 1.6; color: var(--text-2); }
.rp-ruling-why .rp-lbl { color: var(--text-3); }
.rp-ruling-actions { flex: none; display: flex; align-items: center; gap: 4px; padding-top: 0; }

.rp-card-foot { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
.rp-card-actions { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.rp-wait-meta { margin-left: auto; font-size: 12px; color: var(--text-3); white-space: nowrap; }

.rp-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; border: 1px solid transparent; border-radius: 8px; padding: 7px 13px; font-size: 13px; font-weight: 600; line-height: 1.35; white-space: nowrap; transition: background .15s, border-color .15s, box-shadow .15s, color .15s; }
.rp-btn:focus-visible, .rp-link-btn:focus-visible, .rp-icon-btn:focus-visible, .rp-chain-item:focus-visible, .rp-nav-item:focus-visible, .rp-tab:focus-visible, .rp-filter-chip:focus-visible, .rp-frow:focus-visible, .rp-rail-foot-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.rp-btn-primary { background: var(--accent-strong); color: var(--on-primary); box-shadow: 0 1px 2px rgba(0, 0, 0, .35); }
.rp-btn-primary:hover { background: var(--accent-strong-hover); }
.rp-btn-secondary { background: var(--surface); border-color: var(--border-2); color: var(--text); }
.rp-btn-secondary:hover { background: var(--surface-2); border-color: var(--border-2); }
.rp-btn-ghost { background: transparent; color: var(--text-2); padding: 6px 8px; font-weight: 550; }
.rp-btn-ghost:hover { background: var(--surface-3); color: var(--text); }
.rp-btn-success { background: var(--green-strong); color: var(--on-primary); }
.rp-btn-success:hover { background: var(--green-strong-hover); }
.rp-btn-danger-outline { background: var(--surface); border-color: var(--red-border); color: var(--red); }
.rp-btn-danger-outline:hover { background: var(--red-soft); }
.rp-btn-danger { background: var(--red-strong); color: var(--on-primary); }
.rp-btn-danger:hover { background: var(--red-strong-hover); }
.rp-btn-sm { padding: 4px 9px; font-size: 12px; border-radius: 7px; }
.rp-btn:disabled { opacity: .65; cursor: default; }
.rp-link-btn { background: none; border: none; padding: 0; margin: 0; font-size: 12.5px; font-weight: 550; color: var(--accent); }
.rp-link-btn:hover { text-decoration: underline; }
.rp-link-btn.rp-muted { color: var(--text-2); font-weight: 500; }

details.rp-adv { margin-top: 10px; }
details.rp-adv > summary { list-style: none; cursor: pointer; display: inline-flex; align-items: center; gap: 4px; font-size: 12px; color: var(--text-3); user-select: none; }
details.rp-adv > summary::-webkit-details-marker { display: none; }
details.rp-adv > summary:hover { color: var(--text-2); }
details.rp-adv > summary .rp-chev { transition: transform .15s; }
details.rp-adv[open] > summary .rp-chev { transform: rotate(90deg); }
.rp-adv-box { margin-top: 8px; padding: 9px 12px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface-2); font-size: 12px; color: var(--text-2); line-height: 1.65; }
.rp-adv-box label { display: flex; align-items: flex-start; gap: 7px; cursor: pointer; }
.rp-adv-box input { margin-top: 3px; }
.rp-adv-box .rp-hint { color: var(--text-3); margin-top: 2px; }

.rp-summary-chips { display: flex; flex-wrap: wrap; gap: 6px; margin: 2px 0 12px; }
.rp-chip-stat { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; color: var(--text-2); background: var(--surface-2); border: 1px solid var(--border); border-radius: 7px; padding: 3px 9px; }
.rp-chip-stat .rp-ico { color: var(--green); }
.rp-chip-stat.rp-amber .rp-ico { color: var(--amber); }

.rp-receipt { display: flex; align-items: center; gap: 8px; padding: 10px 14px; margin-bottom: 12px; font-size: 12.5px; color: var(--text-2); background: var(--green-soft); border: 1px dashed var(--green-border); border-radius: 10px; }
.rp-receipt .rp-ico { color: var(--green); }

.rp-section-note { font-size: 12px; color: var(--text-3); }
.rp-empty-ok { display: flex; align-items: center; gap: 10px; padding: 16px 18px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); color: var(--text-2); font-size: 13px; }

/* ───────── workspace header ───────── */
.rp-ws-head { margin-bottom: 18px; }
.rp-ws-title-row { display: flex; align-items: flex-start; gap: 12px; }
.rp-ws-title { flex: 1; min-width: 0; margin: 0; font-size: 21px; font-weight: 680; line-height: 1.38; letter-spacing: -.01em; }
.rp-ws-controls { flex: none; display: flex; align-items: center; gap: 6px; }
.rp-icon-btn { width: 31px; height: 31px; border-radius: 8px; border: 1px solid var(--border); background: var(--surface); color: var(--text-2); display: inline-grid; place-items: center; padding: 0; }
.rp-icon-btn:hover { background: var(--surface-2); color: var(--text); }
.rp-ws-controls .rp-btn { padding: 6px 12px; font-size: 12.5px; }
.rp-ws-menu { position: relative; }
.rp-ws-menu > summary { list-style: none; cursor: pointer; }
.rp-ws-menu > summary::-webkit-details-marker { display: none; }
.rp-menu-pop { position: absolute; right: 0; top: 36px; z-index: 30; min-width: 188px; background: var(--surface); border: 1px solid var(--border); border-radius: 10px; box-shadow: var(--shadow-md); padding: 5px; }
.rp-menu-item { display: flex; align-items: center; gap: 8px; width: 100%; padding: 7px 9px; border: none; background: none; border-radius: 7px; font-size: 12.5px; color: var(--text); text-align: left; white-space: nowrap; }
.rp-menu-item .rp-ico { width: 16px; height: 16px; color: var(--text-2); flex: none; }
.rp-menu-item:hover { background: var(--surface-2); }
.rp-menu-item.rp-danger { color: var(--red); }
.rp-menu-item.rp-danger .rp-ico { color: var(--red); }
.rp-menu-item.rp-disabled { color: var(--text-3); cursor: default; }
.rp-menu-item.rp-disabled .rp-ico { color: var(--text-3); }
.rp-menu-item.rp-disabled:hover { background: var(--surface-2); }
.rp-menu-tag { margin-left: auto; font-size: 11px; font-weight: 500; line-height: 1.65; color: var(--text-3); background: var(--surface-2); border: 1px solid var(--border); border-radius: 5px; padding: 0 5px; white-space: nowrap; }
.rp-menu-sep { height: 1px; background: var(--border); margin: 4px 3px; }
.rp-menu-hint { padding: 4px 9px 6px; font-size: 11px; color: var(--text-3); }

.rp-ws-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; margin-top: 5px; font-size: 12px; color: var(--text-3); }
.rp-repo-chip { font-family: var(--mono); font-size: 11.5px; color: var(--text-2); background: var(--surface-3); border-radius: 6px; padding: 1px 7px; }
.rp-ws-status-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-top: 15px; }
.rp-status-pill { display: inline-flex; align-items: center; gap: 5px; flex: none; font-size: 12px; font-weight: 650; line-height: 1.7; padding: 1px 9px; border-radius: 6px; }
.rp-status-pill.rp-act { background: var(--amber-soft); color: var(--amber); }
.rp-status-pill.rp-run { background: var(--accent-soft); color: var(--accent); }
.rp-status-pill.rp-ok { background: var(--green-soft); color: var(--green); }
.rp-status-pill.rp-pause { background: var(--surface-3); color: var(--text-2); }
.rp-status-pill.rp-done { background: var(--green-soft); color: var(--green); }
.rp-ws-sentence { font-size: 14px; font-weight: 600; line-height: 1.5; color: var(--text); }
.rp-ws-progress { display: flex; align-items: center; gap: 10px; margin-top: 10px; }
.rp-ws-bar { flex: none; width: 300px; max-width: 42%; height: 6px; border-radius: 999px; background: var(--surface-3); overflow: hidden; }
.rp-ws-bar i { display: block; height: 100%; border-radius: 999px; background: var(--accent); }
.rp-ws-bar.rp-done i { background: var(--green); }
.rp-ws-bar.rp-muted i { background: var(--text-3); }
.rp-ws-bar.rp-plan i { background: var(--text-3); }
.rp-ws-frac { font-size: 12.5px; color: var(--text-2); font-weight: 550; white-space: nowrap; font-variant-numeric: tabular-nums; }
.rp-ws-sub { display: flex; align-items: center; flex-wrap: wrap; gap: 5px 7px; margin-top: 8px; font-size: 12px; color: var(--text-3); }
.rp-ws-sub .rp-sep { color: var(--text-3); }
.rp-tabs { display: flex; gap: 24px; margin-top: 18px; border-bottom: 1px solid var(--border); }
.rp-tab { position: relative; display: inline-flex; align-items: center; gap: 6px; margin-bottom: -1px; padding: 0 1px 10px; background: none; border: none; border-bottom: 2px solid transparent; color: var(--text-2); font-size: 13.5px; font-weight: 550; }
.rp-tab:hover { color: var(--text); }
.rp-tab.rp-active { color: var(--text); font-weight: 650; border-bottom-color: var(--accent); }
.rp-tab-count { font-size: 11px; font-weight: 600; color: var(--text-3); background: var(--surface-3); border-radius: 999px; padding: 0 6px; line-height: 1.65; }
.rp-tab-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--amber); display: inline-block; }

/* ───────── overview ───────── */
.rp-section-title { display: flex; align-items: center; gap: 8px; margin: 24px 2px 10px; font-size: 13px; font-weight: 650; color: var(--text); }
.rp-section-title .rp-count { font-weight: 550; font-size: 12px; color: var(--text-3); }
.rp-section-title .rp-aside { margin-left: auto; font-weight: 400; font-size: 12px; color: var(--text-3); }
.rp-now-card { padding: 16px 20px; }
.rp-now-grid { display: flex; gap: 28px; align-items: flex-start; }
.rp-now-main { flex: 1; min-width: 0; }
.rp-now-side { flex: none; width: 200px; padding-left: 22px; border-left: 1px solid var(--border); }
.rp-overline { font-size: 11.5px; font-weight: 600; color: var(--text-3); letter-spacing: .02em; margin-bottom: 5px; }
.rp-now-title { display: flex; align-items: center; gap: 8px; font-size: 15px; font-weight: 650; line-height: 1.45; }
.rp-now-title .rp-fid { font-family: var(--mono); font-size: 12px; font-weight: 500; color: var(--text-3); }
.rp-now-verify { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-top: 8px; font-size: 12px; color: var(--text-3); }
.rp-now-verify code { font-family: var(--mono); font-size: 12px; color: var(--text); background: var(--surface-2); border: 1px solid var(--border); border-radius: 6px; padding: 2px 7px; overflow-wrap: anywhere; }
.rp-now-report { margin-top: 12px; padding-left: 11px; border-left: 2px solid var(--border); font-size: 12.5px; line-height: 1.65; color: var(--text-2); }
.rp-now-report .rp-time { color: var(--text-3); white-space: nowrap; }
.rp-next-list { display: flex; flex-direction: column; gap: 7px; }
.rp-next-item { display: flex; align-items: center; flex-wrap: wrap; gap: 5px 6px; font-size: 12.5px; color: var(--text-2); line-height: 1.5; }
.rp-next-item .rp-fid { font-family: var(--mono); font-size: 11px; color: var(--text-3); }
.rp-next-more { font-size: 12px; color: var(--text-3); padding-top: 1px; }

.rp-track-card { padding: 13px 18px; display: flex; align-items: center; flex-wrap: wrap; gap: 8px 10px; }
.rp-track-main { display: flex; align-items: center; gap: 9px; font-size: 13px; color: var(--text-2); }
.rp-track-main strong { color: var(--text); font-weight: 650; }
.rp-track-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); flex: none; }
.rp-track-dot.rp-pause { background: var(--text-3); box-shadow: 0 0 0 3px var(--surface-3); }
.rp-track-more { margin-left: auto; }
.rp-notice { display: flex; align-items: flex-start; gap: 10px; padding: 11px 14px; border-radius: 10px; border: 1px solid var(--border); background: var(--surface); margin-bottom: 8px; font-size: 12.5px; line-height: 1.6; color: var(--text-2); }
.rp-notice .rp-ico { margin-top: 1px; }
.rp-notice.rp-amber { background: var(--amber-soft); border-color: var(--amber-border); }
.rp-notice.rp-amber .rp-ico { color: var(--amber); }
.rp-notice.rp-red { background: var(--red-soft); border-color: var(--red-border); }
.rp-notice.rp-red .rp-ico { color: var(--red); }
.rp-notice.rp-green { background: var(--green-soft); border-color: var(--green-border); }
.rp-notice.rp-green .rp-ico { color: var(--green); }
.rp-notice strong { color: var(--text); font-weight: 650; }
.rp-notice .rp-grow { flex: 1; min-width: 0; }

/* planning workspace */
.rp-plan-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; margin: 4px 0 10px; }
.rp-plan-summary { font-size: 14px; font-weight: 600; line-height: 1.55; color: var(--text); }
.rp-plan-sub { margin-top: 4px; font-size: 12.5px; color: var(--text-2); line-height: 1.6; }
.rp-plan-actions { flex: none; display: flex; align-items: center; gap: 8px; }
.rp-plan-preflight { display: flex; align-items: flex-start; gap: 8px; padding: 9px 12px; margin-bottom: 14px; font-size: 12.5px; line-height: 1.6; color: var(--amber); background: var(--amber-soft); border: 1px solid var(--amber-border); border-radius: 9px; }
.rp-plan-preflight .rp-ico { margin-top: 2px; }
.rp-plan-preflight.rp-ok { color: var(--green); background: var(--green-soft); border-color: var(--green-border); }
.rp-group-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr)); gap: 12px; margin-bottom: 12px; }
.rp-group-card { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; box-shadow: var(--shadow-sm); padding: 14px 14px 10px; display: flex; flex-direction: column; min-width: 0; }
.rp-group-card.rp-waiting { border-color: var(--amber-border); background: var(--amber-soft); }
.rp-gc-head { display: flex; align-items: center; gap: 7px; }
.rp-gc-id { font-family: var(--mono); font-size: 11px; font-weight: 650; color: var(--text-2); background: var(--surface-3); border-radius: 5px; padding: 1px 5px; }
.rp-gc-title { font-size: 13.5px; font-weight: 650; line-height: 1.45; min-width: 0; margin-top: 8px; overflow-wrap: anywhere; color: var(--text); }
.rp-gc-head .rp-gc-title { margin-top: 0; flex: 1; }
.rp-gc-head > .rp-pill { margin-left: auto; flex: 0 1 auto; min-width: 0; display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rp-gc-state { margin-left: auto; flex: none; font-size: 11px; font-weight: 600; color: var(--amber); background: var(--amber-soft); border-radius: 5px; padding: 0 6px; line-height: 1.7; white-space: nowrap; }
.rp-gc-iso { margin-top: 10px; }
.rp-iso-toggle { display: inline-flex; border: 1px solid var(--border); border-radius: 8px; background: var(--surface-2); padding: 2px; gap: 1px; }
.rp-iso-toggle button { border: none; background: transparent; font-size: 11.5px; font-weight: 550; color: var(--text-2); padding: 3px 9px; border-radius: 6px; line-height: 1.5; white-space: nowrap; }
.rp-iso-toggle button.rp-on { background: var(--surface); color: var(--text); font-weight: 650; box-shadow: var(--shadow-sm); }
.rp-gc-feats { margin-top: 10px; display: flex; flex-direction: column; gap: 1px; }
.rp-gf-row { display: flex; align-items: center; gap: 7px; padding: 6px 2px; border-top: 1px solid var(--border); font-size: 12.5px; line-height: 1.5; min-width: 0; }
.rp-gc-feats .rp-gf-row:first-child { border-top: none; }
.rp-gf-fid { font-family: var(--mono); font-size: 11px; color: var(--text-3); flex: none; }
.rp-gf-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text); }
.rp-gf-more { flex: none; }
.rp-gf-more > summary { list-style: none; cursor: pointer; color: var(--text-3); width: 22px; height: 22px; border-radius: 6px; display: grid; place-items: center; }
.rp-gf-more > summary::-webkit-details-marker { display: none; }
.rp-gf-more > summary:hover { background: var(--surface-3); color: var(--text-2); }
.rp-gf-menu { position: absolute; z-index: 20; background: var(--surface); border: 1px solid var(--border); border-radius: 9px; box-shadow: var(--shadow-md); padding: 4px; min-width: 150px; }
.rp-gf-more { position: relative; }
.rp-gf-menu button { display: block; width: 100%; text-align: left; border: none; background: none; padding: 6px 8px; border-radius: 6px; font-size: 12px; white-space: nowrap; }
.rp-gf-menu button:hover { background: var(--surface-2); }
.rp-gc-dep { margin-top: 8px; font-size: 11.5px; color: var(--amber); line-height: 1.55; display: flex; gap: 5px; }
.rp-gc-dep .rp-ico { margin-top: 2px; flex: none; }
.rp-group-main { margin-top: 12px; }
.rp-group-main .rp-group-card { background: var(--rail); }
.rp-gc-empty { padding: 10px 2px 4px; font-size: 12px; color: var(--text-3); }
.rp-launched-row { display: flex; align-items: center; gap: 8px; }

/* ───────── features ───────── */
.rp-filter-bar { display: flex; align-items: center; gap: 12px; margin: 18px 0 10px; flex-wrap: wrap; }
.rp-filters { display: inline-flex; flex-wrap: wrap; gap: 2px; background: var(--surface-3); border-radius: 9px; padding: 3px; }
.rp-filter-chip { border: none; background: transparent; border-radius: 7px; padding: 4px 10px; font-size: 12px; font-weight: 550; color: var(--text-2); line-height: 1.5; white-space: nowrap; }
.rp-filter-chip:hover { color: var(--text); }
.rp-filter-chip.rp-active { background: var(--surface); color: var(--text); font-weight: 650; box-shadow: var(--shadow-sm); }
.rp-filter-chip .rp-n { color: var(--text-3); font-weight: 550; margin-left: 3px; font-variant-numeric: tabular-nums; }
.rp-search-box { margin-left: auto; display: flex; align-items: center; gap: 6px; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 5px 9px; width: 210px; color: var(--text-3); }
.rp-search-box input { border: none; outline: none; background: transparent; width: 100%; font-size: 12.5px; color: var(--text); }
.rp-search-box input::placeholder { color: var(--text-3); }
.rp-fcard { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); box-shadow: var(--shadow-sm); overflow: hidden; }
.rp-frow { display: flex; align-items: center; gap: 10px; width: 100%; padding: 10px 14px; background: none; border: none; text-align: left; color: var(--text); }
.rp-frow + .rp-frow { border-top: 1px solid var(--border); }
.rp-frow:hover { background: var(--surface-2); }
.rp-frow[hidden] { display: none; }
.rp-fi { flex: none; width: 18px; height: 18px; border-radius: 50%; display: grid; place-items: center; }
.rp-fi.rp-pass { background: var(--green-soft); color: var(--green); }
.rp-fi.rp-run { background: var(--accent-soft); color: var(--accent); }
.rp-fi.rp-todo { background: var(--surface); border: 1.5px solid var(--border-2); color: transparent; }
.rp-fi.rp-wait { background: var(--amber-soft); color: var(--amber); }
.rp-fi.rp-attn { background: var(--red-soft); color: var(--red); }
.rp-fi .rp-ico { width: 11px; height: 11px; }
.rp-fi.rp-todo .rp-ico { display: none; }
.rp-fid-cell { flex: none; width: 34px; font-family: var(--mono); font-size: 11.5px; color: var(--text-3); }
.rp-ftitle { flex: 1; min-width: 0; font-size: 13px; font-weight: 550; line-height: 1.5; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rp-fcoverage { flex: none; width: 112px; display: flex; justify-content: flex-start; }
.rp-fnote { flex: none; width: 118px; font-size: 11.5px; color: var(--text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rp-fnote.rp-amber { color: var(--amber); font-weight: 550; }
.rp-fnote.rp-red { color: var(--red); font-weight: 600; }
.rp-fnote.rp-green { color: var(--green); }
.rp-fnote.rp-blue { color: var(--accent); font-weight: 550; }
.rp-fowner { flex: none; width: 62px; font-size: 11.5px; color: var(--text-3); white-space: nowrap; text-align: right; }
.rp-ftime { flex: none; width: 108px; font-size: 11.5px; color: var(--text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
.rp-fchevron { flex: none; color: var(--text-3); display: inline-flex; }
.rp-feature-foot { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-top: 10px; padding: 0 2px; font-size: 12px; color: var(--text-3); }

/* ───────── 做到哪了：功能进度条带 ───────── */
.rp-fp-card { padding: 16px 20px 13px; }
.rp-fp-grid { display: grid; grid-template-columns: repeat(var(--fp-cols, 13), minmax(0, 1fr)); gap: 11px 7px; }
.rp-fp-cell { display: flex; flex-direction: column; align-items: stretch; gap: 5px; min-width: 0; padding: 2px 0 0; border: none; background: none; border-radius: 6px; cursor: pointer; text-align: center; }
.rp-fp-bar { display: block; height: 8px; border-radius: 999px; background: var(--border-2); transition: filter .15s; }
.rp-fp-id { font-family: var(--mono); font-size: 10.5px; line-height: 1.25; letter-spacing: -.01em; color: var(--text-3); }
.rp-fp-cell:hover .rp-fp-bar { filter: brightness(.92); }
.rp-fp-cell:hover .rp-fp-id { color: var(--text); }
.rp-fp-cell:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
.rp-fp-pass .rp-fp-bar, .rp-fp-dot.rp-pass { background: var(--green); }
.rp-fp-partial .rp-fp-bar, .rp-fp-dot.rp-partial { background: repeating-linear-gradient(135deg, var(--green) 0 4px, color-mix(in srgb, var(--green) 42%, transparent) 4px 8px); }
.rp-fp-run .rp-fp-bar, .rp-fp-dot.rp-run { background: var(--accent); }
.rp-fp-wait .rp-fp-bar, .rp-fp-dot.rp-wait { background: var(--amber); }
.rp-fp-attn .rp-fp-bar, .rp-fp-dot.rp-attn { background: var(--red); }
.rp-fp-todo .rp-fp-bar, .rp-fp-dot.rp-todo { background: var(--border-2); }
.rp-fp-dot.rp-todo { box-shadow: inset 0 0 0 1px var(--border-2); }
.rp-fp-pass .rp-fp-id, .rp-fp-partial .rp-fp-id, .rp-fp-run .rp-fp-id { color: var(--text-2); }
.rp-fp-wait .rp-fp-id { color: var(--amber); font-weight: 600; }
.rp-fp-attn .rp-fp-id { color: var(--red); font-weight: 600; }
.rp-fp-legend { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 14px; margin-top: 13px; font-size: 12px; color: var(--text-2); }
.rp-fp-leg { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; }
.rp-fp-dot { display: inline-block; width: 8px; height: 8px; border-radius: 3px; flex: none; }
.rp-fp-count { margin-left: 1px; font-weight: 650; color: var(--text); font-variant-numeric: tabular-nums; }
.rp-fp-all { margin-left: auto; white-space: nowrap; }

/* ───────── acceptance ───────── */
.rp-acc-card { padding: 4px 22px 8px; margin-top: 18px; }
.rp-acc-head { padding: 16px 0 13px; border-bottom: 1px solid var(--border); }
.rp-acc-head-row { display: flex; align-items: center; gap: 8px; }
.rp-acc-title { font-size: 15px; font-weight: 650; margin: 0; }
.rp-acc-sub { margin: 5px 0 0; font-size: 12.5px; color: var(--text-2); line-height: 1.6; }
.rp-gate { display: flex; align-items: flex-start; gap: 11px; padding: 14px 0; border-bottom: 1px solid var(--border); }
.rp-gate:last-child { border-bottom: none; }
.rp-gate-ico { flex: none; width: 22px; height: 22px; border-radius: 50%; display: grid; place-items: center; margin-top: 1px; }
.rp-gate-ico.rp-done { background: var(--green-soft); color: var(--green); }
.rp-gate-ico.rp-todo { background: var(--surface-3); color: var(--text-3); }
.rp-gate-ico.rp-doing { background: var(--accent-soft); color: var(--accent); }
.rp-gate-ico.rp-fail { background: var(--red-soft); color: var(--red); }
.rp-gate-ico .rp-ico { width: 13px; height: 13px; }
.rp-gate-body { flex: 1; min-width: 0; }
.rp-gate-top { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 10px; }
.rp-gate-name { font-size: 13.5px; font-weight: 650; color: var(--text); min-width: 0; }
.rp-gate-num { font-size: 12px; color: var(--text-3); font-weight: 500; margin-left: 2px; }
.rp-gate-result { margin-left: auto; display: inline-flex; align-items: center; gap: 5px; font-size: 12.5px; font-weight: 600; color: var(--green); white-space: nowrap; }
.rp-gate-result.rp-muted { color: var(--text-3); font-weight: 500; }
.rp-gate-result.rp-small { font-weight: 550; }
.rp-gate-desc { margin-top: 4px; font-size: 12.5px; line-height: 1.65; color: var(--text-2); }
.rp-gate-desc .rp-sep { color: var(--text-3); margin: 0 4px; }
.rp-gate-desc strong { color: var(--text); font-weight: 600; }
.rp-gate-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 12px; }
.rp-gate-actions .rp-hint { font-size: 12px; color: var(--text-3); }
.rp-gate-4 { padding-bottom: 16px; }
.rp-acc-risk-title { margin: 18px 0 8px; font-size: 13px; font-weight: 650; display: flex; align-items: center; gap: 8px; }
.rp-risk-card { background: var(--rp-card-bg, var(--surface)); border: 1px solid var(--rp-card-border, var(--border)); border-radius: var(--rp-card-radius, var(--radius)); box-shadow: var(--rp-card-shadow, var(--shadow-sm)); padding: 5px 18px; margin-bottom: 12px; }
.rp-risk-item { display: flex; align-items: flex-start; gap: 9px; padding: 10px 0; font-size: 12.5px; line-height: 1.65; color: var(--text-2); }
.rp-risk-item + .rp-risk-item { border-top: 1px solid var(--border); }
.rp-risk-item .rp-ico { margin-top: 2px; color: var(--text-3); }
.rp-risk-item.rp-amber .rp-ico { color: var(--amber); }
.rp-risk-item .rp-r-main { flex: 1; min-width: 0; }
.rp-risk-item strong { color: var(--text); font-weight: 600; }
.rp-risk-item .rp-r-action { flex: none; }
details.rp-acc-details { margin-bottom: 14px; }
details.rp-acc-details > summary { list-style: none; cursor: pointer; display: flex; align-items: center; gap: 6px; font-size: 12.5px; font-weight: 550; color: var(--text-2); padding: 4px 2px; user-select: none; }
details.rp-acc-details > summary::-webkit-details-marker { display: none; }
details.rp-acc-details > summary .rp-chev { transition: transform .15s; color: var(--text-3); }
details.rp-acc-details[open] > summary .rp-chev { transform: rotate(90deg); }
details.rp-acc-details .rp-details-body { margin-top: 8px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 14px 18px; font-size: 12.5px; line-height: 1.7; color: var(--text-2); }
.rp-details-body code { font-family: var(--mono); font-size: 12px; background: var(--surface-2); border: 1px solid var(--border); border-radius: 5px; padding: 1px 5px; }
.rp-verify-settings-row { display: flex; align-items: center; gap: 10px; padding: 8px 0; }
.rp-verify-settings-row + .rp-verify-settings-row { border-top: 1px solid var(--border); }
.rp-vs-name { flex: none; width: 88px; font-family: var(--mono); font-size: 12px; color: var(--text-2); }
.rp-vs-code { flex: 1; min-width: 0; font-family: var(--mono); font-size: 12px; overflow-wrap: anywhere; color: var(--text); }
.rp-acc-footer { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-top: 4px; padding: 12px 2px 4px; }
.rp-acc-footer .rp-note { font-size: 12px; color: var(--text-3); }
.rp-done-strip { display: flex; align-items: center; gap: 8px; margin-top: 2px; padding: 10px 12px; border-radius: 9px; background: var(--green-soft); border: 1px solid var(--green-border); color: var(--green); font-size: 12.5px; font-weight: 600; }
.rp-evidence-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 22px; }
.rp-evidence-grid .rp-eg-lbl { font-size: 11.5px; color: var(--text-3); }
.rp-evidence-grid .rp-eg-val { font-size: 12.5px; color: var(--text); margin-top: 1px; }

/* ───────── records ───────── */
.rp-records-layout { display: flex; gap: 18px; align-items: flex-start; margin-top: 16px; }
.rp-records-nav { flex: none; width: 176px; display: flex; flex-direction: column; gap: 1px; position: sticky; top: 16px; }
.rp-rec-group { font-size: 11px; font-weight: 600; color: var(--text-3); padding: 10px 8px 4px; }
.rp-rec-item { display: flex; align-items: center; gap: 7px; text-align: left; padding: 6px 9px; border: none; background: none; border-radius: 7px; font-size: 12.5px; color: var(--text-2); line-height: 1.5; }
.rp-rec-item:hover { background: var(--surface-3); color: var(--text); }
.rp-rec-item.rp-active { background: var(--surface); color: var(--text); font-weight: 650; box-shadow: var(--shadow-sm); }
.rp-rec-item.rp-active .rp-ico { color: var(--accent); }
.rp-records-content { flex: 1; min-width: 0; }
.rp-rec-tools { display: flex; align-items: center; gap: 10px; margin-bottom: 10px; }
.rp-rec-tools .rp-search-box { margin-left: 0; flex: 1; width: auto; }
.rp-doc-card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); box-shadow: var(--shadow-sm); padding: 18px 22px 22px; }
.rp-doc-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }
.rp-doc-head h2 { margin: 0; font-size: 14.5px; font-weight: 650; }
.rp-doc-path { margin-left: auto; font-family: var(--mono); font-size: 11px; color: var(--text-3); }
.rp-md { font-size: 13px; line-height: 1.75; color: var(--text-2); }
.rp-md h1 { font-size: 16px; margin: 2px 0 10px; color: var(--text); font-weight: 650; }
.rp-md h2 { font-size: 13.5px; margin: 16px 0 5px; color: var(--text); font-weight: 650; }
.rp-md p { margin: 0 0 8px; }
.rp-md ul { margin: 2px 0 10px; padding-left: 19px; }
.rp-md li { margin: 2px 0; }
.rp-md code { font-family: var(--mono); font-size: 12px; background: var(--surface-2); border: 1px solid var(--border); border-radius: 5px; padding: 1px 5px; color: var(--text); }
.rp-md pre { background: var(--surface-2); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; overflow: auto; margin: 6px 0 10px; }
.rp-md pre code { border: none; background: none; padding: 0; font-size: 12px; line-height: 1.6; }
.rp-audit-line { display: flex; gap: 12px; padding: 9px 0; font-size: 12.5px; line-height: 1.6; }
.rp-audit-line + .rp-audit-line { border-top: 1px solid var(--border); }
.rp-audit-time { flex: none; width: 86px; color: var(--text-3); font-size: 11.5px; font-variant-numeric: tabular-nums; padding-top: 1px; }
.rp-audit-text { flex: 1; color: var(--text-2); }
.rp-audit-text strong { color: var(--text); font-weight: 600; }
.rp-audit-actor { flex: none; font-size: 11.5px; color: var(--text-3); }
.rp-session-row { display: flex; align-items: center; gap: 10px; padding: 11px 0; font-size: 12.5px; }
.rp-session-row + .rp-session-row { border-top: 1px solid var(--border); }
.rp-session-role { flex: none; width: 120px; font-weight: 550; color: var(--text); }
.rp-session-meta { flex: 1; color: var(--text-2); }
.rp-session-badge { flex: none; }
.rp-rec-empty { padding: 22px; text-align: center; color: var(--text-3); font-size: 12.5px; }
.rp-doc-file { font-family: var(--mono); font-size: 11px; color: var(--text-3); background: var(--surface-2); border: 1px solid var(--border); border-radius: 5px; padding: 1px 6px; }
.rp-doc-meta { margin-left: auto; display: flex; align-items: center; gap: 6px; min-width: 0; max-width: 65%; }
.rp-doc-meta .rp-doc-path { margin-left: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rp-copy-path { flex: none; }
.rp-md h3 { font-size: 13px; margin: 13px 0 4px; color: var(--text); font-weight: 650; }
.rp-md h4 { font-size: 12.5px; margin: 12px 0 4px; color: var(--text); font-weight: 650; }
.rp-md ol { margin: 2px 0 10px; padding-left: 22px; }
.rp-md blockquote { margin: 6px 0 10px; padding: 6px 12px; border-left: 3px solid var(--border-2); color: var(--text-3); }
.rp-md hr { border: none; border-top: 1px solid var(--border); margin: 14px 0; }
.rp-md a { color: var(--accent); text-decoration: underline; text-underline-offset: 2px; }
.rp-md strong { color: var(--text); font-weight: 650; }
.rp-md em { font-style: italic; }
.rp-rec-tools { flex-wrap: wrap; }
.rp-rec-tools .rp-search-box { min-width: 220px; }
.rp-rec-tools .rp-btn { flex: none; }
.rp-rulings-form { display: flex; flex-direction: column; gap: 8px; }
.rp-rulings-input { min-height: 150px; line-height: 1.7; resize: vertical; }
.rp-rulings-foot { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.rp-rulings-note { font-size: 12px; line-height: 1.6; }
.rp-rulings-note.rp-ok { color: var(--green); }
.rp-rulings-note.rp-err { color: var(--red); }
.rp-rec-filter-bar { margin: 4px 0 8px; }
.rp-audit-list, .rp-rec-hits { list-style: none; margin: 0; padding: 0; }
.rp-audit-line { align-items: flex-start; }
.rp-audit-summary { color: var(--text-2); overflow-wrap: anywhere; }
.rp-audit-line.is-error .rp-audit-summary strong { color: var(--red); }
.rp-audit-line.is-key .rp-audit-summary strong { color: var(--green); }
.rp-audit-line.is-warn .rp-audit-summary strong { color: var(--amber); }
.rp-audit-detail { margin-top: 4px; }
.rp-audit-detail > summary { list-style: none; cursor: pointer; display: inline-flex; align-items: center; gap: 4px; font-size: 11.5px; color: var(--text-3); user-select: none; }
.rp-audit-detail > summary::-webkit-details-marker { display: none; }
.rp-audit-detail > summary::before { content: '▸'; font-size: 10px; transition: transform .15s; }
.rp-audit-detail[open] > summary::before { transform: rotate(90deg); }
.rp-audit-detail > summary:hover { color: var(--text-2); }
.rp-audit-raw { margin-top: 6px; padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface-2); font-family: var(--mono); font-size: 11.5px; line-height: 1.65; color: var(--text-2); overflow-wrap: anywhere; }
.rp-audit-json { margin: 6px 0 0; padding: 0; border: none; background: none; white-space: pre-wrap; max-height: 240px; overflow: auto; font-family: var(--mono); font-size: 11.5px; line-height: 1.6; color: var(--text-2); }
.rp-audit-foot { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; padding-top: 12px; }
.rp-session-card { padding: 13px 0; }
.rp-session-card + .rp-session-card { border-top: 1px solid var(--border); }
.rp-session-head { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; }
.rp-session-role { font-size: 13px; font-weight: 650; color: var(--text); }
.rp-session-id { font-family: var(--mono); font-size: 11.5px; color: var(--text-3); }
.rp-session-open { margin-left: auto; }
.rp-session-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 8px 14px; margin-top: 10px; }
.rp-session-stat { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.rp-session-stat-k { font-size: 11px; color: var(--text-3); }
.rp-session-stat-v { font-size: 12.5px; color: var(--text-2); line-height: 1.5; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
.rp-session-extra { display: flex; flex-wrap: wrap; gap: 4px 14px; margin-top: 8px; font-size: 11.5px; line-height: 1.6; color: var(--text-3); }
.rp-rec-hits { margin-top: 2px; }
.rp-hit-li + .rp-hit-li { border-top: 1px solid var(--border); }
.rp-hit { display: flex; flex-direction: column; gap: 3px; width: 100%; padding: 10px 4px; border: none; background: none; text-align: left; color: var(--text-2); border-radius: 7px; }
.rp-hit:hover { background: var(--surface-2); }
.rp-hit-where { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; font-family: var(--mono); font-size: 11px; color: var(--text-3); }
.rp-hit-text { font-size: 12.5px; line-height: 1.65; color: var(--text-2); overflow-wrap: anywhere; }
.rp-rail-update { border: 1px solid var(--accent-border); background: var(--accent-soft); color: var(--accent); border-radius: 6px; padding: 1px 6px; font-size: 11px; line-height: 1.6; white-space: nowrap; }
.rp-ci-live { flex: none; width: 6px; height: 6px; border-radius: 50%; background: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
.rp-inbox-stats { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 16px; margin-top: 12px; padding: 0 2px; font-size: 12px; color: var(--text-3); }
.rp-inbox-stat { display: inline-flex; align-items: baseline; gap: 5px; white-space: nowrap; }
.rp-inbox-stat-v { color: var(--text-2); font-weight: 600; font-variant-numeric: tabular-nums; }
.rp-all-done { margin-top: 20px; padding: 20px 22px; }
.rp-all-chain-list { display: flex; flex-direction: column; gap: 2px; margin-top: 6px; }
.rp-all-chain { display: flex; align-items: center; gap: 10px; width: 100%; padding: 9px 4px; border: none; border-top: 1px solid var(--border); background: none; text-align: left; color: var(--text); }
.rp-all-chain:hover { background: var(--surface-2); }
.rp-all-chain-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.rp-all-chain-title { font-size: 13px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rp-all-chain-sentence { font-size: 12px; color: var(--text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rp-all-chain-go { flex: none; color: var(--text-3); display: inline-flex; }
.rp-handoff-limit { display: flex; align-items: center; gap: 10px; margin: 4px 0 12px; font-size: 12.5px; color: var(--text-2); }
.rp-frow-wrap { display: flex; align-items: center; gap: 4px; }
.rp-frow-wrap + .rp-frow-wrap { border-top: 1px solid var(--border); }
.rp-frow-wrap .rp-frow { flex: 1; min-width: 0; }
.rp-finline-accept { flex: none; margin-right: 10px; }
.rp-verify-command { display: flex; align-items: flex-start; gap: 8px; }
.rp-verify-command .rp-code-block { flex: 1; min-width: 0; }
.rp-problems-card { margin-top: 12px; padding: 16px 20px 18px; }
.rp-problem-list { display: flex; flex-direction: column; gap: 2px; margin-bottom: 8px; }
.rp-problem-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; padding: 7px 0; font-size: 12.5px; line-height: 1.6; color: var(--text-2); }
.rp-problem-row + .rp-problem-row { border-top: 1px solid var(--border); }
.rp-problem-row .rp-r-main { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.rp-problem-form { display: flex; align-items: center; gap: 8px; }
.rp-problem-input { flex: 1; min-width: 0; width: auto; }
.rp-settings-intro { flex: 1; min-width: 0; }
.rp-settings-version { display: inline-flex; align-items: center; height: 24px; padding: 0 9px; border: 1px solid var(--border); border-radius: 999px; background: var(--surface); font-family: var(--mono); font-size: 11.5px; color: var(--text-3); white-space: nowrap; }
.rp-settings-form { padding-bottom: 12px; }
.rp-settings-form .rp-sg:first-of-type { margin-top: 14px; }
.rp-settings-form .rp-set-ctl .rp-text-input { width: min(280px, 42vw); }
.rp-settings-form .rp-set-ctl .rp-num-input { width: 108px; }
.rp-settings-form [aria-invalid="true"] { border-color: var(--red); }
.rp-settings-form .rp-set-row.is-invalid .rp-num-input:focus,
.rp-settings-form .rp-set-row.is-invalid .rp-text-input:focus { border-color: var(--red); box-shadow: 0 0 0 3px color-mix(in srgb, var(--red) 22%, transparent); }
.rp-settings-form .rp-secret-ctl { display: inline-flex; align-items: center; justify-content: flex-end; gap: 6px; flex-wrap: wrap; }
.rp-settings-form .rp-secret-input { width: min(220px, 42vw); }
.rp-settings-form .rp-secret-clear { color: var(--red); }
.rp-settings-form .rp-secret-clear:hover:not(:disabled) { background: var(--red-soft); color: var(--red); }
.rp-set-bar { position: sticky; bottom: 0; display: flex; align-items: center; flex-wrap: wrap; gap: 10px; margin-top: 14px; padding: 12px 16px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); box-shadow: var(--shadow-md); z-index: 5; }
.rp-set-bar .rp-set-status { flex: 1 1 160px; min-width: 0; font-size: 12px; line-height: 1.55; color: var(--text-3); }
.rp-set-bar .rp-set-status.rp-ok { color: var(--green); }
.rp-set-bar .rp-set-status.rp-err { color: var(--red); }
.rp-verify-settings-row { flex-wrap: wrap; }
.rp-verify-settings-row .rp-vs-input { flex: 1; min-width: 140px; width: auto; }
.rp-verify-settings-row .rp-btn { flex: none; }
.rp-plan-workspace { margin-top: 4px; }
.rp-plan-actions .rp-hint { max-width: 280px; white-space: normal; text-align: right; }
.rp-gc-iso { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 10px; }
.rp-gf-select { width: auto; min-width: 92px; max-width: 148px; padding: 2px 6px; font-size: 11.5px; }
.rp-group-card .rp-card-foot { margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--border); }
.rp-group-card .rp-gc-feats .rp-gf-row .rp-ico { color: var(--green); }
.rp-verify-settings-row .rp-vs-code { color: var(--text); }
.rp-verify-settings-row .rp-link-btn { flex: none; font-size: 11.5px; }

/* ───────── drawer ───────── */
.rp-drawer-scrim { position: absolute; inset: 0; z-index: 40; background: rgba(0, 0, 0, .55); }
.rp-drawer { position: absolute; top: 0; right: 0; bottom: 0; z-index: 41; width: 500px; max-width: 94vw; background: var(--surface); box-shadow: -8px 0 40px rgba(0, 0, 0, .5); display: flex; flex-direction: column; }
.rp-drawer-head { flex: none; padding: 20px 22px 14px; border-bottom: 1px solid var(--border); display: flex; align-items: flex-start; gap: 10px; }
.rp-drawer-title-wrap { flex: 1; min-width: 0; }
.rp-drawer-eyebrow { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; font-size: 11.5px; color: var(--text-3); flex-wrap: wrap; }
.rp-drawer-title { margin: 0; font-size: 18px; font-weight: 680; line-height: 1.4; letter-spacing: -.005em; }
.rp-drawer-title .rp-fid { font-family: var(--mono); font-size: 12.5px; font-weight: 500; color: var(--text-3); margin-right: 6px; }
.rp-drawer-close { flex: none; }
.rp-drawer-body { flex: 1; overflow-y: auto; padding: 6px 22px 22px; }
.rp-d-section { padding: 15px 0; border-bottom: 1px solid var(--border); }
.rp-d-section:last-child { border-bottom: none; }
.rp-d-label { font-size: 11.5px; font-weight: 600; color: var(--text-3); letter-spacing: .02em; margin-bottom: 7px; }
.rp-d-text { font-size: 13px; line-height: 1.7; color: var(--text-2); margin: 0; }
.rp-accept-list { display: flex; flex-direction: column; gap: 6px; }
.rp-accept-item { display: flex; align-items: flex-start; gap: 8px; font-size: 12.5px; line-height: 1.6; color: var(--text); }
.rp-accept-item .rp-ico { width: 14px; height: 14px; margin-top: 3px; color: var(--green); }
.rp-accept-item .rp-ico.rp-pending { color: var(--text-3); }
.rp-code-block { display: flex; align-items: flex-start; gap: 8px; background: var(--surface-2); border: 1px solid var(--border); border-radius: 8px; padding: 9px 11px; font-family: var(--mono); font-size: 12px; line-height: 1.6; color: var(--text); overflow-wrap: anywhere; }
.rp-code-block + .rp-hint { margin-top: 6px; }
.rp-hint { font-size: 12px; color: var(--text-3); line-height: 1.6; }
.rp-verify-result { background: var(--surface-2); border: 1px solid var(--border); border-radius: 9px; overflow: hidden; }
.rp-vr-head { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 10px; padding: 9px 12px; border-bottom: 1px solid var(--border); font-size: 12px; color: var(--text-2); }
.rp-vr-head .rp-ok { color: var(--green); font-weight: 650; display: inline-flex; align-items: center; gap: 4px; }
.rp-vr-head .rp-meta { color: var(--text-3); }
.rp-vr-head .rp-head-sha { margin-left: auto; font-family: var(--mono); font-size: 11px; color: var(--text-3); }
.rp-vr-out { margin: 0; padding: 10px 12px; font-family: var(--mono); font-size: 11.5px; line-height: 1.7; color: var(--text-2); white-space: pre-wrap; overflow-wrap: anywhere; }
.rp-pill-row { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.rp-kv { display: grid; grid-template-columns: 72px 1fr; gap: 6px 10px; font-size: 12.5px; line-height: 1.65; }
.rp-kv dt { color: var(--text-3); }
.rp-kv dd { margin: 0; color: var(--text); }
.rp-drawer-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding-top: 16px; }
.rp-drawer-actions .rp-spacer { flex: 1; }
.rp-attempt-note { display: flex; align-items: flex-start; gap: 7px; padding: 8px 10px; border-radius: 8px; background: var(--amber-soft); border: 1px solid var(--amber-border); font-size: 12px; color: var(--amber); line-height: 1.6; }
.rp-attempt-note .rp-ico { margin-top: 1px; }

/* ───────── settings / trash ───────── */
.rp-set-top { display: flex; align-items: center; gap: 14px; padding: 14px 18px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); box-shadow: var(--shadow-sm); margin-top: 18px; }
.rp-set-top .rp-mark { width: 34px; height: 34px; border-radius: 9px; background: var(--accent-soft); color: var(--accent); display: grid; place-items: center; flex: none; }
.rp-set-top .rp-st-main { flex: 1; min-width: 0; }
.rp-set-top .rp-st-title { font-size: 13.5px; font-weight: 650; display: flex; align-items: center; gap: 8px; }
.rp-set-top .rp-st-sub { font-size: 12px; color: var(--text-3); margin-top: 2px; }
.rp-set-top .rp-btn { flex: none; }
.rp-sg { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); box-shadow: var(--shadow-sm); margin-top: 12px; overflow: hidden; }
.rp-sg-head { display: flex; align-items: flex-start; gap: 12px; padding: 14px 18px 12px; }
.rp-sg-head-main { flex: 1; min-width: 0; }
.rp-sg-title { font-size: 13.5px; font-weight: 650; margin: 0; }
.rp-sg-desc { margin: 3px 0 0; font-size: 12px; color: var(--text-3); line-height: 1.55; }
.rp-sg-changed { flex: none; margin-top: 1px; padding: 1px 8px; border: 1px solid var(--accent-border); border-radius: 999px; background: var(--accent-soft); color: var(--accent); font-size: 11.5px; font-weight: 600; line-height: 1.6; white-space: nowrap; }
.rp-set-row { display: flex; align-items: center; gap: 18px; padding: 12px 18px; border-top: 1px solid var(--border); }
.rp-set-row.is-modified { box-shadow: inset 2px 0 0 var(--accent); }
.rp-set-row.is-invalid { background: color-mix(in srgb, var(--red-strong) 6%, transparent); }
.rp-set-row.is-invalid:hover { background: color-mix(in srgb, var(--red-strong) 9%, transparent); }
.rp-set-left { flex: 1; min-width: 0; }
.rp-set-label { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 13px; font-weight: 550; color: var(--text); line-height: 1.5; cursor: pointer; }
.rp-set-dot { flex: none; width: 6px; height: 6px; border-radius: 50%; background: var(--accent); }
.rp-set-help { margin-top: 2px; font-size: 12px; color: var(--text-3); line-height: 1.55; }
.rp-set-error { margin-top: 4px; font-size: 12px; color: var(--red); line-height: 1.55; }
.rp-set-ctl { flex: none; display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 8px; }
.rp-sg-more { display: flex; align-items: center; gap: 6px; width: 100%; padding: 10px 18px; border: 0; border-top: 1px solid var(--border); background: transparent; color: var(--text-2); font-size: 12.5px; font-weight: 550; text-align: left; }
.rp-sg-more:hover { background: color-mix(in srgb, var(--surface-2) 55%, transparent); color: var(--text); }
.rp-sg-more .rp-ico { color: var(--text-3); transition: transform .15s ease; }
.rp-sg-more.rp-open .rp-ico { transform: rotate(90deg); }
.rp-sg-more-count { color: var(--text-3); font-weight: 400; font-variant-numeric: tabular-nums; }
.rp-sg-more-changed { margin-left: auto; color: var(--accent); font-size: 11.5px; font-weight: 600; white-space: nowrap; }
.rp-switch { position: relative; display: inline-block; width: 34px; height: 20px; flex: none; }
.rp-switch input { opacity: 0; width: 0; height: 0; position: absolute; }
.rp-switch span { position: absolute; inset: 0; background: var(--border-2); border-radius: 999px; transition: background .15s; cursor: pointer; }
.rp-switch span::after { content: ""; position: absolute; width: 16px; height: 16px; left: 2px; top: 2px; background: var(--text-3); border-radius: 50%; box-shadow: 0 1px 2px rgba(0,0,0,.35); transition: transform .15s; }
.rp-switch input:checked + span { background: var(--accent-strong); box-shadow: none; }
.rp-switch input:checked + span::after { transform: translateX(14px); background: var(--on-primary); }
.rp-num-input { width: 76px; border: 1px solid var(--border-2); border-radius: 7px; padding: 5px 8px; text-align: right; font-size: 13px; background: var(--surface); font-variant-numeric: tabular-nums; }
.rp-num-input:focus, .rp-text-input:focus, .rp-search-box:focus-within { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 22%, transparent); }
.rp-unit { font-size: 12px; color: var(--text-3); white-space: nowrap; }
.rp-text-input { width: 210px; border: 1px solid var(--border-2); border-radius: 7px; padding: 5px 9px; font-size: 12.5px; background: var(--surface); }
.rp-secret-value { display: inline-flex; align-items: center; font-size: 12px; color: var(--text-3); background: var(--surface-2); border: 1px solid var(--border); border-radius: 6px; padding: 3px 8px; white-space: nowrap; }
.rp-secret-value.rp-set { color: var(--green); border-color: var(--green-border); background: var(--green-soft); }

.rp-trash-card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); box-shadow: var(--shadow-sm); margin-top: 18px; overflow: hidden; }
.rp-trash-row { display: flex; align-items: center; gap: 14px; padding: 15px 18px; }
.rp-trash-row + .rp-trash-row { border-top: 1px solid var(--border); }
.rp-trash-main { flex: 1; min-width: 0; }
.rp-trash-title { font-size: 13.5px; font-weight: 600; color: var(--text); }
.rp-trash-sub { margin-top: 3px; font-size: 12px; color: var(--text-3); display: flex; flex-wrap: wrap; gap: 4px 8px; align-items: center; }
.rp-trash-actions { flex: none; display: flex; gap: 6px; }

/* ───────── modal / toast ───────── */
.rp-modal-scrim { position: absolute; inset: 0; z-index: 60; background: rgba(0, 0, 0, .62); display: grid; place-items: center; padding: 24px; }
.rp-modal { width: 460px; max-width: 100%; background: var(--surface); border-radius: 14px; box-shadow: 0 24px 64px rgba(0, 0, 0, .55); padding: 22px 22px 18px; }
.rp-modal-title { margin: 0 0 6px; font-size: 16px; font-weight: 680; line-height: 1.45; }
.rp-modal-sub { margin: 0 0 12px; font-size: 12.5px; color: var(--text-2); line-height: 1.65; }
.rp-modal-list { margin: 0 0 14px; padding: 0; list-style: none; background: var(--surface-2); border: 1px solid var(--border); border-radius: 9px; overflow: hidden; }
.rp-modal-list li { display: flex; align-items: flex-start; gap: 8px; padding: 9px 12px; font-size: 12.5px; line-height: 1.6; color: var(--text); }
.rp-modal-list li + li { border-top: 1px solid var(--border); }
.rp-modal-list li .rp-ico { width: 14px; height: 14px; margin-top: 2px; color: var(--green); }
.rp-modal-list li .rp-ico.rp-amber { color: var(--amber); }
.rp-modal-warn { display: flex; align-items: flex-start; gap: 7px; padding: 9px 11px; margin-bottom: 14px; border-radius: 8px; background: var(--amber-soft); border: 1px solid var(--amber-border); color: var(--amber); font-size: 12px; line-height: 1.6; }
.rp-modal-warn .rp-ico { margin-top: 1px; }
.rp-modal-field { margin-bottom: 14px; }
.rp-modal-field label { display: block; font-size: 12px; font-weight: 600; color: var(--text-2); margin-bottom: 5px; }
.rp-textarea { width: 100%; min-height: 86px; resize: vertical; border: 1px solid var(--border-2); border-radius: 9px; padding: 9px 11px; font-size: 13px; line-height: 1.6; background: var(--surface); }
.rp-textarea:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 22%, transparent); }
.rp-modal-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; }
.rp-modal-error { margin: -6px 0 10px; font-size: 12px; color: var(--red); }
.rp-toast { position: absolute; z-index: 80; left: 50%; bottom: 26px; transform: translateX(-50%); background: #43454a; color: #fff; font-size: 12.5px; line-height: 1.5; padding: 8px 14px; border: 1px solid var(--border-2); border-radius: 9px; box-shadow: 0 8px 28px rgba(0,0,0,.45); max-width: 80vw; }

/* toast-free helper */
.rp-spacer { flex: 1; }
.rp-muted { color: var(--text-3); }
.rp-mono { font-family: var(--mono); }
.rp-mt0 { margin-top: 0; }
.rp-nobreak { white-space: nowrap; }

/* ───────── responsive ───────── */
@container rp (max-width: 1180px) {
  .rp-rail { width: 268px; flex-basis: 268px; }
  .rp-page { padding: 28px 30px 72px; }
  .rp-fnote { display: none; }
}
@container rp (max-width: 900px) {
  .rp-shell { flex-direction: column; height: auto; min-height: 0; overflow: visible; }
  .rp-rail { width: 100%; flex: none; border-right: none; border-bottom: 1px solid var(--border); max-height: none; }
  .rp-rail-nav { padding-bottom: 6px; }
  .rp-rail-body { overflow: visible; }
  .rp-rail-foot { flex-direction: row; border-top: 1px solid var(--border); padding: 6px 12px; gap: 4px; }
  .rp-rail-foot-btn { width: auto; padding: 7px 9px; }
  .rp-main { overflow: visible; }
  .rp-page { padding: 22px 18px 56px; }
  .rp-now-grid { flex-direction: column; gap: 16px; }
  .rp-now-side { width: 100%; padding-left: 0; padding-top: 14px; border-left: none; border-top: 1px solid var(--border); }
  .rp-plan-head { flex-direction: column; }
  .rp-fcoverage { width: 96px; }
  .rp-fowner { display: none; }
  .rp-records-layout { flex-direction: column; }
  .rp-records-content { width: 100%; }
  .rp-records-nav { position: static; width: 100%; flex-direction: row; flex-wrap: wrap; }
  .rp-rec-group { width: 100%; padding-top: 4px; }
  .rp-ws-title { font-size: 18px; }
  .rp-ws-bar { max-width: 34%; }
}
@container rp (max-width: 620px) {
  .rp-frow { padding: 10px 10px; gap: 7px; }
  .rp-fcoverage { width: auto; }
  .rp-fnote { display: none; }
  .rp-ftime { display: none; }
  .rp-fp-grid { grid-template-columns: repeat(6, minmax(0, 1fr)) !important; }
  .rp-fp-all { margin-left: 0; }
  .rp-filter-bar { align-items: stretch; }
  .rp-search-box { width: 100%; margin-left: 0; }
  .rp-evidence-grid { grid-template-columns: 1fr; }
  .rp-now-card { padding: 14px 14px; }
  .rp-card { padding: 15px 14px 13px; }
  .rp-acc-card { padding: 2px 14px 6px; }
  .rp-gate-result { margin-left: 0; }
}
@container rp (max-width: 700px) {
  .rp-settings-head { flex-direction: column; align-items: flex-start; gap: 10px; }
  .rp-settings-actions { padding-top: 0; }
  .rp-sg-head { padding: 13px 16px 11px; }
  .rp-set-row { flex-direction: column; align-items: stretch; gap: 8px; padding: 12px 16px; }
  .rp-set-ctl { justify-content: flex-start; }
  .rp-settings-form .rp-set-ctl .rp-text-input, .rp-settings-form .rp-secret-input { flex: 1 1 180px; width: 100%; max-width: 100%; }
  .rp-settings-form .rp-set-ctl .rp-num-input { width: 140px; }
  .rp-settings-form .rp-secret-ctl { justify-content: flex-start; }
  .rp-sg-more { padding: 10px 16px; }
  .rp-set-bar { padding: 10px 12px; }
  .rp-set-bar .rp-set-status { flex-basis: 100%; }
}
@media (prefers-reduced-motion: reduce) { .rp-app *, .rp-app *::before, .rp-app *::after { transition: none !important; animation: none !important; } }

/* host additions for the new panel */
.rp-status-pill.rp-fail { background: var(--red-soft); color: var(--red); }
.rp-ws-bar.rp-warn i { background: var(--amber); }
.rp-ws-bar.rp-fail i { background: var(--red); }
.rp-ico-slot { display: inline-flex; width: 14px; height: 14px; flex: none; margin-top: 3px; color: var(--green); }
.rp-ico-slot.rp-pending { color: var(--text-3); }
.rp-ico-slot .rp-ico { width: 14px; height: 14px; }
.rp-inline-code { font-family: var(--mono); font-size: 11.5px; line-height: 1.5; color: var(--text); background: var(--surface-2); border: 1px solid var(--border); border-radius: 5px; padding: 1px 5px; overflow-wrap: anywhere; }
.rp-small { font-size: 11.5px; }
.rp-amber-text { color: var(--amber); }
.rp-menu-item:disabled { opacity: .55; cursor: default; }
.rp-menu-item.rp-disabled:hover { background: transparent; }
.rp-card.rp-compat .relay-card,
.rp-dialog-compat .relay-card { margin: 0; padding: 0; border: none; border-radius: 0; background: transparent; box-shadow: none; }
.rp-card.rp-compat .relay-card + .relay-card { margin-top: 12px; }
.rp-dialog-compat .relay-card-title { margin-bottom: 8px; }
.rp-settings .relay-config-title, .rp-settings .relay-config-note { display: none; }
.rp-settings .relay-config { gap: 10px; }
.rp-compat .relay-input { box-sizing: border-box; max-width: 100%; padding: 4px 8px; border: 1px solid var(--border-2); border-radius: 7px; background: var(--surface); color: var(--text); font-size: 12.5px; }
.rp-compat .relay-btn { height: 26px; padding: 0 10px; border-radius: 7px; font-size: 12px; }
.rp-compat .relay-btn.is-small { height: 22px; padding: 0 8px; font-size: 11.5px; }
.rp-compat .relay-blocker-actions .relay-btn,
.rp-compat .relay-blocker-actions .relay-btn.is-small { height: auto; min-height: 24px; padding: 4px 9px; white-space: normal; text-align: left; line-height: 1.45; overflow-wrap: anywhere; }
.rp-compat .relay-text { color: var(--text-2); }
.rp-adv-box .relay-finish { display: flex; flex-direction: column; gap: 6px; }
.rp-adv-box .relay-input { width: 100%; min-height: 36px; }
.rp-compat .relay-pills { margin: 6px 0; }
.rp-records-compat .relay-card { margin: 0; }
.rp-compat .relay-card.relay-config { padding: 0; }
.rp-drawer .rp-drawer-verify { margin-top: 8px; }
.rp-drawer .rp-drawer-actions { flex-wrap: wrap; }
`

    return {
      inject: ['connection', 'slots', 'locale', 'layout', 'uiWorkspace', 'remote'],
      apply(ctx) {
        const ALL_STRINGS = { ...STRINGS, ...RP_STRINGS, ...CONFIG_STRINGS.zh }
        const ALL_STRINGS_EN = { ...STRINGS_EN, ...RP_STRINGS_EN, ...CONFIG_STRINGS.en }
        /** Locale lookup when the service accepted the namespace; null otherwise. */
        let lookup = null
        try {
          if (typeof ctx.locale?.register === 'function') {
            // L20: the host throws on a second register of the same namespace; the effect
            // unregisters on disable so re-enabling without a page reload registers again.
            ctx.effect(() => ctx.locale.register('relay', { zh: ALL_STRINGS, en: ALL_STRINGS_EN }), 'relay: locale dictionaries')
            if (typeof ctx.locale?.bind === 'function') {
              const bound = ctx.locale.bind('relay')
              if (typeof bound === 'function') lookup = bound
            }
          }
        } catch {
          /* keep the built-in strings */
        }

        /** Resolve one UI string. */
        const t = (key) => {
          if (lookup !== null) {
            const value = lookup(key)
            if (typeof value === 'string' && value.length > 0) return value
          }
          return ALL_STRINGS[key] ?? key
        }

        /**
         * Label for a value the Host sends as an identifier (a status, a role,
         * an audit kind). Unknown values show as they are instead of a key.
         */
        const label = (prefix, value) => {
          if (typeof value !== 'string' || value.length === 0) return ''
          const key = `${prefix}_${value.replace(/[^A-Za-z0-9]/g, '_')}`
          return ALL_STRINGS[key] === undefined ? value : t(key)
        }

        /**
         * One refused launch in the reader's language; codes this build does not
         * know keep the Host's sentence. Shared by the panel card and the launch
         * bar above the composer, so both explain a refusal the same way.
         */
        const launchIssueText = (issue, groupNameAt) => {
          const nameAt = index => (typeof index === 'number' && typeof groupNameAt === 'function' ? groupNameAt(index) : '')
          const pair = `${issue.feature} -> ${issue.dependency}`
          if (issue.code === 'cross-group-dependency') return `${pair} (${nameAt(issue.index)} / ${nameAt(issue.dependencyIndex)}): ${t('issueCrossGroup')}`
          if (issue.code === 'missing-dependency') return `${pair}: ${t('issueMissingDep')}`
          if (issue.code === 'blocker') return `${t('issueBlocker')}: ${issue.action ?? ''}`
          if (issue.code === 'not-loaded') return t('issueNotLoaded')
          if (issue.code === 'plan-pending') return t('issuePlanPending')
          if (issue.code === 'busy') return t('issueBusy')
          if (issue.code === 'no-plan') return t('issueNoPlan')
          if (issue.code === 'feature-delegated') return `${issue.feature}: ${t('issueDelegated')}`
          if (issue.code === 'feature-passes') return `${issue.feature}: ${t('issuePasses')}`
          if (issue.code === 'duplicate-feature') return `${issue.feature}: ${t('issueDuplicate')}`
          if (issue.code === 'unknown-feature') return `${issue.feature}: ${t('issueUnknownFeature')}`
          return issue.message ?? issue.code
        }

        /** Conflicts of the grouping the Host last checked, as rows both launch surfaces show. */
        const launchConflictRows = judged => (Array.isArray(judged?.conflicts) ? judged.conflicts : []).map((conflict, index) => (conflict.kind === 'overlap'
          ? { key: `overlap:${index}`, kind: 'launchOverlap', text: `${(conflict.features ?? []).join(' / ')}: ${conflict.path === '' ? '.' : conflict.path}` }
          : { key: `unknown:${index}`, kind: 'launchUnknown', text: (conflict.features ?? []).join(', ') }))

        /**
         * Invoke one Host Remote method.
         * Transport failures reject; business failures arrive as `{ ok: false }`.
         */
        const call = (endpoint, args) => ctx.connection.rpc.call('/api', endpoint, { args: args ?? {} })
          .then((result) => {
            // L13 panel-20: the plugin's own refusals (a bare code, lib/chain-store.js RelayError) say why in their
            // message; a Host failure keeps its namespaced code (gateway/…, remote-access/…).
            if (!result.ok) throw new Error(result.error.details?.source === 'longtask-relay' || !String(result.error.code).includes('/') ? result.error.message : `${result.error.code}: ${result.error.message}`)
            return result.value
          })

        /** The npm package name this bundle is installed under, for detail slots. */
        const PACKAGE_NAME = 'dsh-longtask-relay'

        /** Message of a caught failure. */
        const messageOf = failure => (failure instanceof Error ? failure.message : String(failure))

        /**
         * M47: the panel's one poller. Every view that keeps data fresh subscribes a job with its period; one timer runs
         * the jobs that are due, and only while the page is visible: a hidden tab stops it, and showing the tab again runs
         * every job at once.
         */
        const rpPoll = { jobs: new Set(), timer: null, watching: false, onVisibility: null }
        const rpVisible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden'
        const rpRunJob = (entry) => {
          entry.ticks = 0
          try { entry.job() } catch { /* one failing view does not stop the others */ }
        }
        function rpPollSync() {
          const want = rpPoll.jobs.size > 0 && rpVisible()
          if (want && rpPoll.timer === null) {
            rpPoll.timer = setInterval(() => {
              if (!rpVisible()) { rpPollSync(); return }
              // A job runs every `every` ticks of POLL_MS.
              for (const entry of rpPoll.jobs) {
                entry.ticks += 1
                if (entry.ticks >= entry.every) rpRunJob(entry)
              }
            }, POLL_MS)
          } else if (!want && rpPoll.timer !== null) {
            clearInterval(rpPoll.timer)
            rpPoll.timer = null
          }
        }
        /** F16: the visibilitychange listener lives only while a job is subscribed; the last unsubscribe or a plugin unload removes it. */
        function rpPollAttach() {
          if (rpPoll.watching || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return
          rpPoll.watching = true
          rpPoll.onVisibility = () => {
            rpPollSync()
            if (rpVisible()) for (const entry of rpPoll.jobs) rpRunJob(entry)
          }
          document.addEventListener('visibilitychange', rpPoll.onVisibility)
        }
        function rpPollDetach(force = false) {
          if (!force && rpPoll.jobs.size > 0) return
          if (rpPoll.timer !== null) {
            clearInterval(rpPoll.timer)
            rpPoll.timer = null
          }
          if (rpPoll.watching) {
            if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') document.removeEventListener('visibilitychange', rpPoll.onVisibility)
            rpPoll.watching = false
            rpPoll.onVisibility = null
          }
          if (force) rpPoll.jobs.clear()
        }
        if (typeof ctx.effect === 'function') {
          try { ctx.effect(() => () => { rpPollDetach(true) }, 'relay: panel poller listener') } catch { /* no effect scope */ }
        }
        /**
         * Run `job` now and then every `periodMs` while the page is visible.
         * @returns {() => void} unsubscribe.
         */
        function rpSubscribe(job, periodMs = POLL_MS) {
          rpPollAttach()
          const entry = { job, every: Math.max(1, Math.round(periodMs / POLL_MS)), ticks: 0 }
          rpPoll.jobs.add(entry)
          if (rpVisible()) rpRunJob(entry)
          rpPollSync()
          return () => {
            rpPoll.jobs.delete(entry)
            rpPollSync()
            rpPollDetach()
          }
        }

        /**
         * M47: read through the one poller's cache. Reads that are the same call share one request while it runs. The
         * Host's revisioned reads (listChains, chainDetail, sessionView) get the revision of the last answer back: while
         * nothing changed the Host answers `{ unchanged: true }` without the content, and the caller gets the very
         * object it had (React keeps the page as it is).
         */
        const rpReads = { inflight: new Map(), revisions: new Map(), written: new Map(), seq: 0 }
        const RP_REVISIONED = new Set(['relay/listChains', 'relay/chainDetail', 'relay/sessionView'])
        function rpReadAborted() {
          const error = new Error('relay read cancelled')
          error.name = 'AbortError'
          return error
        }
        function rpRead(endpoint, args = {}, { share = true, signal } = {}) {
          if (signal?.aborted) return Promise.reject(rpReadAborted())
          const key = `${endpoint} ${JSON.stringify(args)}`
          // A read after an action (share false) must not take an answer asked for before the action.
          const running = share ? rpReads.inflight.get(key) : undefined
          if (running !== undefined) return running
          // F16: a read takes a ticket; a response that comes back after a newer read already wrote the revision cache
          // never overwrites it, and its caller gets the newer cached answer instead.
          const ticket = ++rpReads.seq
          const revisioned = RP_REVISIONED.has(endpoint)
          const kept = revisioned ? rpReads.revisions.get(key) : undefined
          const request = call(endpoint, kept === undefined ? args : { ...args, since: kept.revision })
          let read
          read = new Promise((resolve, reject) => {
            let settled = false
            const onAbort = () => {
              if (settled) return
              settled = true
              if (typeof signal?.removeEventListener === 'function') signal.removeEventListener('abort', onAbort)
              reject(rpReadAborted())
            }
            if (signal !== undefined && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true })
            request.then((answer) => {
              if (settled) return
              settled = true
              if (typeof signal?.removeEventListener === 'function') signal.removeEventListener('abort', onAbort)
              const unchanged = kept !== undefined && answer?.unchanged === true && answer.revision === kept.revision
              const hasRevision = answer !== null && typeof answer === 'object' && typeof answer.revision === 'string'
              const prior = rpReads.written.get(key) ?? 0
              if (revisioned) {
                const current = rpReads.revisions.get(key)
                const staleConfirmation = unchanged && kept !== undefined && current !== undefined && current.revision !== kept.revision
                if (unchanged) {
                  // F16: an unchanged confirmation only confirms the cached revision it started from; if another
                  // answer already moved the cache to a different revision it is stale and must not suppress that one.
                  if (!staleConfirmation && ticket > prior) rpReads.written.set(key, ticket)
                } else if (hasRevision && ticket >= prior) {
                  rpReads.written.set(key, ticket)
                  rpReads.revisions.set(key, { revision: answer.revision, value: answer })
                }
              }
              if (unchanged) {
                const current = rpReads.revisions.get(key)
                if (current !== undefined && (kept === undefined || current.revision !== kept.revision)) resolve(current.value)
                else resolve(kept?.value ?? answer)
              } else if (revisioned && prior > ticket && rpReads.revisions.has(key)) resolve(rpReads.revisions.get(key).value)
              else resolve(answer)
            }, (failure) => {
              if (settled) return
              settled = true
              if (typeof signal?.removeEventListener === 'function') signal.removeEventListener('abort', onAbort)
              reject(failure)
            })
          })
          rpReads.inflight.set(key, read)
          const forget = () => { if (rpReads.inflight.get(key) === read) rpReads.inflight.delete(key) }
          read.then(forget, forget)
          return read
        }

        /** Focus another session, when the shell can navigate. */
        const openSession = (sessionId) => {
          if (typeof sessionId !== 'string' || sessionId.length === 0) return
          try {
            ctx.uiWorkspace.openSession(sessionId)
          } catch {
            /* navigation unavailable */
          }
        }

        /**
         * Which chain the panel should show next.
         * A session tab sets it before switching to the panel; a mounted panel
         * hears it through the listener, an unmounted one reads it on mount.
         */
        const focus = { chainId: null, listeners: new Set(), inbox: false, inboxListeners: new Set() }

        /** Switch to the relay panel without selecting a chain. */
        const openRelayPanel = () => {
          try {
            ctx.layout.selectPanel('relay')
          } catch {
            /* the shell cannot switch panels */
          }
        }

        /** Switch to the relay panel with one chain selected. */
        const showChainInPanel = (chainId) => {
          if (typeof chainId !== 'string' || chainId.length === 0) return
          // A mounted panel takes the request through its listener; only an
          // unmounted one has to find it waiting when it mounts.
          focus.chainId = focus.listeners.size === 0 ? chainId : null
          for (const listener of focus.listeners) {
            try {
              listener(chainId)
            } catch {
              /* one listener must not block the switch */
            }
          }
          openRelayPanel()
        }

        /** Switch to the relay panel on its inbox (used by the conversation reminder). */
        const showInboxInPanel = () => {
          focus.inbox = focus.inboxListeners.size === 0
          for (const listener of focus.inboxListeners) {
            try {
              listener()
            } catch {
              /* one listener must not block the switch */
            }
          }
          openRelayPanel()
        }

        /**
         * The supervisor's two pressure lines, as ratios.
         * The defaults match `lib/config.js`; the running values replace them
         * once `relay/getConfig` answers.
         */
        const thresholds = { wrapup: 0.5, handoff: 0.7, loaded: false }

        /** Read the running thresholds once per page load. */
        const loadThresholds = () => {
          if (thresholds.loaded) return
          thresholds.loaded = true
          call('relay/getConfig')
            .then((value) => {
              const config = value?.config ?? {}
              if (typeof config.wrapupRatio === 'number') thresholds.wrapup = config.wrapupRatio
              if (typeof config.handoffRatio === 'number') thresholds.handoff = config.handoffRatio
            })
            .catch(() => { thresholds.loaded = false })
        }

        /** Whole percent of a 0–1 ratio. */
        const pct = ratio => Math.round((Number.isFinite(ratio) ? ratio : 0) * 100)

        /** P37: a session's own lines as the plugin computed them (under the host's compaction line), else the configured ones. */
        const linesOf = session => (typeof session?.wrapupRatio === 'number' && typeof session?.handoffRatio === 'number'
          ? { wrapup: session.wrapupRatio, handoff: session.handoffRatio }
          : thresholds)

        /** A session id short enough for a row; the full id stays in `title`. */
        const shortId = (id) => {
          if (typeof id !== 'string') return ''
          const bare = id.replace(/^session-/, '')
          return bare.length > 10 ? bare.slice(0, 8) : bare
        }

        /** One ISO timestamp in the reader's local format. */
        const stamp = (iso) => {
          const at = typeof iso === 'string' ? Date.parse(iso) : Number.NaN
          return Number.isFinite(at) ? new Date(at).toLocaleString() : (typeof iso === 'string' ? iso : '')
        }

        /** Token count in thousands. */
        const kilo = value => (typeof value === 'number' && value > 0 ? `${Math.round(value / 1000)}k` : '')

        /** How long ago an ISO timestamp was. */
        const ago = (iso) => {
          const at = typeof iso === 'string' ? Date.parse(iso) : Number.NaN
          if (!Number.isFinite(at)) return ''
          const seconds = Math.max(0, Math.round((Date.now() - at) / 1000))
          if (seconds < 60) return t('timeNow')
          if (seconds < 3600) return `${Math.floor(seconds / 60)} ${t('timeMin')}`
          if (seconds < 86400) return `${Math.floor(seconds / 3600)} ${t('timeHour')}`
          return `${Math.floor(seconds / 86400)} ${t('timeDay')}`
        }

        /** Time between two ISO timestamps, in hours and minutes. */
        const span = (from, to) => {
          const start = typeof from === 'string' ? Date.parse(from) : Number.NaN
          const end = typeof to === 'string' ? Date.parse(to) : Date.now()
          if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return ''
          const minutes = Math.round((end - start) / 60000)
          if (minutes < 60) return `${minutes} ${t('durMin')}`
          return `${Math.floor(minutes / 60)} ${t('durHour')} ${minutes % 60} ${t('durMin')}`
        }

        /** Elapsed time for the timing readouts: seconds under a minute, seconds and minutes under an hour, then hours and minutes. */
        const elapsedText = (from, to) => {
          const start = typeof from === 'string' ? Date.parse(from) : Number.NaN
          const end = typeof to === 'string' ? Date.parse(to) : Date.now()
          if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return ''
          const seconds = Math.floor((end - start) / 1000)
          if (seconds < 60) return `${seconds} ${t('durSec')}`
          const minutes = Math.floor(seconds / 60)
          if (minutes < 60) return `${minutes} ${t('durMin')} ${seconds % 60} ${t('durSec')}`
          return `${Math.floor(minutes / 60)} ${t('durHour')} ${minutes % 60} ${t('durMin')}`
        }

        /** Local date and time for a timestamp. */
        const clock = (iso) => {
          const date = typeof iso === 'string' ? new Date(iso) : null
          if (date === null || Number.isNaN(date.getTime())) return ''
          const time = date.toLocaleTimeString([], { hour12: false })
          if (date.toDateString() === new Date().toDateString()) return time
          const two = value => String(value).padStart(2, '0')
          return `${two(date.getMonth() + 1)}-${two(date.getDate())} ${time.slice(0, 5)}`
        }

        /** Local date/time without seconds, for a projected end time. */
        const clockMin = (iso) => {
          const text = clock(iso)
          return /^\d{1,2}:\d{2}:\d{2}$/.test(text) ? text.slice(0, text.lastIndexOf(':')) : text
        }

        /** How long until an estimated instant: a duration, or that the estimate has already passed. */
        const untilText = (iso) => {
          const at = typeof iso === 'string' ? Date.parse(iso) : Number.NaN
          if (!Number.isFinite(at)) return ''
          if (at <= Date.now()) return t('rpEstimateOverdue')
          return t('rpEstimateIn').replace('{d}', span(new Date().toISOString(), iso))
        }

        /** The compact estimate shown in a row: the projected time, or that the estimate has passed. */
        const estimateShortText = (iso, labelKey = 'rpEstimateShort') => {
          const at = typeof iso === 'string' ? Date.parse(iso) : Number.NaN
          if (!Number.isFinite(at)) return ''
          if (at <= Date.now()) return t('rpEstimateOverdue')
          return `${t(labelKey)} ${clockMin(iso)}`
        }

        /** Only a chain that is working now shows a finish estimate. */
        const ESTIMATE_STATUSES = ['active', 'initializing', 'reviewing']
        const estimateShownFor = chain => ESTIMATE_STATUSES.includes(chain?.status)

        /** The estimated finish instant of a chain that is working now; null for any other chain. */
        const estimateAtOf = (chain, detail) => {
          if (!estimateShownFor(chain)) return null
          const at = detail?.estimate?.finishAt
          return typeof at === 'string' && at.length > 0 ? at : null
        }

        /** The estimated finish instant carried by a chain summary (the rail and overview lists). */
        const summaryEstimateAt = (chain) => {
          if (!estimateShownFor(chain)) return null
          const at = chain?.estimateFinishAt
          return typeof at === 'string' && at.length > 0 ? at : null
        }

        /** Last folder of a path. */
        const folderOf = path => (typeof path === 'string' ? path.split(/[\\/]/).filter(Boolean).pop() ?? path : '')

        /** One of retired, unloaded, running, idle; null when the Host sent no liveness. */
        const stateOf = (session) => {
          if (session === null || session === undefined) return null
          if (session.retiredAt !== null && session.retiredAt !== undefined) return 'retired'
          if (session.loaded === false) return 'unloaded'
          if (session.running === undefined) return null
          return session.running ? 'running' : 'idle'
        }

        /**
         * The chain error worth showing next to its blocker.
         * A pause the blocker caused writes the same sentence into `lastError`;
         * a failed handoff or a session's own blocked note is a separate problem.
         */
        const errorOf = (chain) => {
          if (typeof chain.lastError !== 'string' || chain.lastError.length === 0) return null
          const hasBlocker = chain.blocker !== null && chain.blocker !== undefined
          const echoes = chain.pausedBy === 'blocker' || chain.pausedBy === 'handoff-limit' || chain.lastError.startsWith('external blocker:')
          if (hasBlocker && echoes) return null
          return chain.lastError
        }

        /** A chain's failed writes, worded for the human who has to dismiss them. */
        const writeFaultText = (fault) => {
          const names = { audit: 'audit', 'final-passes': 'finalPasses', cost: 'cost', 'review-state': 'reviewState', 'verify-output': 'verifyOutput' }
          const whats = (Array.isArray(fault?.whats) ? fault.whats : []).map(what => t(`writeFaultWhat_${names[what] ?? 'audit'}`)).join(t('sep'))
          const count = fault?.count ?? 1
          return `${t('writeFaultTitle')} ${count} · ${whats || t('writeFaultUnknown')}\n${fault?.reason ?? ''}\n${t('writeFaultHint')}`
        }

        /** The step between working and handed off that an active chain is in. */
        const phaseOf = (chain) => {
          if (chain.status !== 'active') return null
          if (chain.handoffPending === true) return 'phaseHandoff'
          if (chain.handoffWaiting != null) return 'phaseHandoffWait'
          if (typeof chain.readyAt === 'string') return 'phaseReady'
          if (typeof chain.wrapupAt === 'string') return 'phaseWrapup'
          return null
        }

        /**
         * The chip for a head that is running but has written nothing: without it
         * an active chain and a chain stuck in one long command look the same.
         */
        const stallChip = (chain) => {
          const stall = chain.stall
          if (stall === null || stall === undefined) return null
          return h('span', {
            className: 'relay-chip is-warn',
            title: t('stallNote').replace('{n}', String(stall.minutes)),
          }, t('stallChip').replace('{n}', String(stall.minutes)))
        }

        /**
         * The chip for paths another chain in the same workspace is also building.
         * The plugin only reports it: the human decides which chain to pause.
         */
        const conflictChip = (chain) => {
          const conflicts = Array.isArray(chain.conflicts) ? chain.conflicts : []
          if (conflicts.length === 0) return null
          const [first] = conflicts
          return h('span', {
            className: 'relay-chip is-error',
            title: t('conflictNote')
              .replace('{title}', String(first.title ?? first.chainId))
              .replace('{paths}', (first.paths ?? []).join(', ')),
          }, conflicts.length === 1 ? t('conflictChip') : `${t('conflictChip')} +${conflicts.length - 1}`)
        }

        /**
         * The chip for a head that ended its turn while its own background job
         * still runs: reporting that as idle made the chain look abandoned.
         */
        const jobChip = (chain) => {
          const jobs = chain.jobs
          if (jobs === null || jobs === undefined || jobs.running === 0) return null
          return h('span', {
            className: 'relay-chip',
            title: t('jobNote').replace('{labels}', (jobs.labels ?? []).join('\n')),
          }, t('jobChip').replace('{n}', String(jobs.running)))
        }

        /**
         * Pending human decisions, keyed by request.
         * The built-in composer card stays the answering surface; these
         * handlers only observe so the panel can list and link to them.
         */
        const pendingDecisions = new Map()
        const decisionListeners = new Set()
        // F24: one canonical published snapshot, shared by every hook caller (badge, bubble, page) until the next change.
        let decisionsSnapshot = Object.freeze([])

        /** Push the current decision list to every mounted listener. */
        function publishDecisions() {
          const snapshot = Object.freeze([...pendingDecisions.values()])
          decisionsSnapshot = snapshot
          for (const listener of decisionListeners) {
            try {
              listener(snapshot)
            } catch {
              /* one listener must not break the stream */
            }
          }
        }

        /** One host pending interaction (approval, question, plan review) as a panel decision entry. */
        function decisionOf(interaction) {
          if (interaction?.kind === 'approval') {
            const shown = interaction.displayReason
            const active = ctx.locale?.getSnapshot?.()?.active
            const localized = shown !== null && typeof shown === 'object' ? (shown[active] ?? shown.en) : shown
            return {
              key: interaction.key,
              kind: 'approval',
              sessionId: interaction.sessionId,
              title: String(localized ?? interaction.reason ?? interaction.toolName ?? ''),
              detail: interaction.toolName ?? '',
            }
          }
          const questions = Array.isArray(interaction?.questions) ? interaction.questions : []
          const first = questions[0]
          return {
            key: interaction.key,
            kind: 'question',
            sessionId: interaction.sessionId,
            title: first === undefined ? t('attnQuestion') : String(first.question ?? first.title ?? ''),
            detail: questions.length > 1 ? `${questions.length} ${t('questions')}` : '',
          }
        }

        /**
         * L20: read the host's own list of pending approvals and questions
         * (uiSession.pendingInteractions, one per session: the one its composer answers)
         * instead of intercepting the request events. The subscription lives in an
         * injecting scope, so disabling the plugin drops it and re-enabling subscribes again.
         */
        /** The session id a remote-event handler runs for, when resolvable. */
        function scopeSessionId(scope) {
          try {
            return ctx.get('sessions')?.scopeOf?.(scope) ?? null
          } catch {
            return null
          }
        }

        function watchDecisions() {
          // L20: DSH's own pending-interactions list is the native source; hosts without it
          // (older DSH, or a bare remote) still report requests through the remote events.
          const legacy = () => {
            let remote
            try {
              remote = ctx.get('remote')
            } catch {
              return
            }
            if (remote === undefined || typeof remote.$on !== 'function') return
            const track = (key, entry, next) => {
              pendingDecisions.set(key, entry)
              publishDecisions()
              const settled = typeof next === 'function' ? next() : undefined
              const drop = () => {
                if (pendingDecisions.delete(key)) publishDecisions()
              }
              if (settled !== undefined && typeof settled.finally === 'function') settled.finally(drop)
              else drop()
              return settled
            }
            remote.$on('approval/request', function (request, next) {
              const sessionId = scopeSessionId(this)
              const key = `approval:${sessionId ?? 'unknown'}:${request?.callId ?? Math.random().toString(36).slice(2)}`
              return track(key, {
                key,
                kind: 'approval',
                sessionId,
                title: request?.displayReason ?? request?.reason ?? request?.toolName ?? '',
                detail: request?.toolName ?? '',
              }, next)
            })
            remote.$on('user-questions/request', function (request, next) {
              const sessionId = scopeSessionId(this)
              const questions = Array.isArray(request?.questions) ? request.questions : []
              const key = `question:${sessionId ?? 'unknown'}:${Date.now().toString(36)}`
              const first = questions[0]
              return track(key, {
                key,
                kind: 'question',
                sessionId,
                title: first === undefined ? t('attnQuestion') : String(first.question ?? first.title ?? ''),
                detail: questions.length > 1 ? `${questions.length} ${t('questions')}` : '',
              }, next)
            })
          }
          if (typeof ctx.inject !== 'function') {
            legacy()
            return
          }
          ctx.inject(['uiSession'], (scope) => {
            scope.effect(() => {
              const source = scope.uiSession?.pendingInteractions
              if (source === undefined || typeof source.subscribe !== 'function') {
                legacy()
                return () => {}
              }
              const sync = () => {
                pendingDecisions.clear()
                for (const interaction of source.getSnapshot().values()) {
                  const entry = decisionOf(interaction)
                  pendingDecisions.set(entry.key, entry)
                }
                publishDecisions()
              }
              const stop = source.subscribe(sync)
              sync()
              return () => {
                stop()
                pendingDecisions.clear()
                publishDecisions()
              }
            }, 'relay: pending decisions')
          })
        }

        /** Subscribe a component to the pending decision list. */
        function usePendingDecisions() {
          const [list, setList] = useState(decisionsSnapshot)
          useEffect(() => {
            const listener = snapshot => setList(snapshot)
            decisionListeners.add(listener)
            // F24 rework: catch up on a publish that landed between render and this subscription, using the same
            // canonical snapshot (React bails on identical state; other callers keep the identical reference).
            listener(decisionsSnapshot)
            return () => { decisionListeners.delete(listener) }
          }, [])
          return list
        }

        /**
         * What waits for the human, counted from the cards the panel lists (rpBuildItems over the host's inbox, H18, M36):
         * the sidebar badge, the conversation reminder, the overview figures and the panel inbox all read this, so they
         * agree with each other and with what Feishu and the webhook tell. Information cards (a write fault) are on the
         * page but not counted. `signature` changes whenever the pending items change, letting a dismissed reminder
         * return when something new arrives; a host item is told by its key (its text may carry a running time).
         */
        // F24: one stable empty details object for the sidebar badge and the bubble (and any other caller without
        // details), so the items memo sees the same key on every poll instead of a fresh object each call.
        const RP_NO_DETAILS = Object.freeze({})
        function attentionStateOf(chains, decisions, inbox, details = RP_NO_DETAILS) {
          const onPage = rpBuildItems(Array.isArray(chains) ? chains : [], details, Array.isArray(decisions) ? decisions : [], inbox)
          const items = onPage.filter(item => item.tier !== 'info')
          const asked = items.filter(item => item.kind === 'decision').map(({ decision }) => ({
            key: String(decision.key), kind: decision.kind, sessionId: decision.sessionId ?? null, title: typeof decision.title === 'string' ? decision.title.trim() : '',
          }))
          const waits = items.filter(item => item.kind !== 'decision')
            .map(item => ({ key: `${item.id}:${item.hostItems?.map(one => one.key).join(',') ?? item.summary}`, kind: item.kind, chainId: item.chainId }))
          return {
            total: items.length,
            approvals: asked.filter(item => item.kind !== 'question'),
            questions: asked.filter(item => item.kind === 'question'),
            waits,
            onPage,
            signature: [...asked, ...waits].map(item => item.key).join('|'),
          }
        }

        /** One light listChains poll shared by the sidebar badge and the conversation reminder. */
        const attentionWatch = { chains: [], inbox: [], loaded: false, stopPoll: null, listeners: new Set() }

        /** F16: same list, element by element (an unchanged revisioned answer hands back the very same array). */
        function rpSameShallow(left, right) {
          if (left === right) return true
          if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
          for (let index = 0; index < left.length; index += 1) if (left[index] !== right[index]) return false
          return true
        }

        /** F16: the same deleted-chain rows (fresh objects with the same fields count as the same list). */
        function rpSameDeleted(left, right) {
          if (left === right) return true
          if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
          try { return JSON.stringify(left) === JSON.stringify(right) } catch { return false }
        }

        function publishAttentionWatch() {
          for (const listener of [...attentionWatch.listeners]) {
            try {
              listener(attentionWatch.chains, attentionWatch.inbox)
            } catch {
              /* one listener must not break the watch */
            }
          }
        }

        async function refreshAttentionChains() {
          try {
            const listed = await rpRead('relay/listChains')
            if (Array.isArray(listed?.chains)) {
              const nextChains = listed.chains
              const nextInbox = Array.isArray(listed?.inbox) ? listed.inbox : []
              // F16: after the first answer, an unchanged poll keeps the references and wakes nobody: the badge and the bubble are not drawn again.
              if (attentionWatch.loaded && rpSameShallow(attentionWatch.chains, nextChains) && rpSameShallow(attentionWatch.inbox, nextInbox)) return
              attentionWatch.loaded = true
              attentionWatch.chains = nextChains
              attentionWatch.inbox = nextInbox
              publishAttentionWatch()
            }
          } catch {
            /* keep the last known count; the panel shows read errors itself */
          }
        }

        function subscribeAttentionChains(listener) {
          attentionWatch.listeners.add(listener)
          listener(attentionWatch.chains, attentionWatch.inbox)
          if (attentionWatch.stopPoll === null) attentionWatch.stopPoll = rpSubscribe(() => { void refreshAttentionChains() })
          return () => {
            attentionWatch.listeners.delete(listener)
            if (attentionWatch.listeners.size === 0 && attentionWatch.stopPoll !== null) {
              attentionWatch.stopPoll()
              attentionWatch.stopPoll = null
              // F16: the poll stopped; the next subscriber's first answer is published once even if it matches the stale arrays.
              attentionWatch.loaded = false
            }
          }
        }

        /** Subscribe a component to the shared poll: the chains and the host's to-dos. */
        function useAttentionWatch() {
          const [watched, setWatched] = useState(() => ({ chains: attentionWatch.chains, inbox: attentionWatch.inbox }))
          useEffect(() => subscribeAttentionChains((chains, inbox) => setWatched(current => (current.chains === chains && current.inbox === inbox ? current : { chains, inbox }))), [])
          return watched
        }

        /**
         * Sidebar bubble: shows how many items on the relay panel are waiting
         * for the human. Pending approvals/questions arrive through the live
         * decision watcher; chain waits come from the shared listChains poll.
         */
        function RelayNavCount({ wide }) {
          const decisions = usePendingDecisions()
          const { chains, inbox } = useAttentionWatch()
          const count = attentionStateOf(chains, decisions, inbox).total
          if (count <= 0) return null
          const text = t('navAttentionAria').replace('{n}', String(count))
          return h(React.Fragment, {},
            h('style', { 'data-plugin': 'longtask-relay' }, CSS),
            h('span', { className: 'relay-nav-count', 'data-wide': wide ? '' : undefined, title: text },
              h('span', { 'aria-hidden': true }, count > 99 ? '99+' : String(count)),
              h('span', { className: 'relay-visually-hidden' }, text)))
        }

        const RELAY_BUBBLE_CSS = `
.relay-attn-bubble { position: fixed; top: calc(var(--dsh-frame-overlay-top, 20px) + 8px); left: 50%; z-index: 1100; display: flex; align-items: center; flex-wrap: wrap; gap: 10px 12px; width: max-content; max-width: min(680px, calc(100vw - 28px)); padding: 10px 12px 10px 14px; border-radius: var(--dsw-radius-lg, 14px); border: 1px solid var(--dsw-alias-border-l3, rgba(255, 255, 255, .18)); background: var(--dsw-alias-toast-bg, #202632); color: var(--dsw-alias-toast-label, #f3f5f9); box-shadow: var(--dsw-shadow-lv3, 0 16px 44px rgba(0, 0, 0, .45)); font-family: var(--dsw-font-family, "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif); font-size: 13px; line-height: 1.5; transform: translateX(-50%); animation: relay-attn-in .32s cubic-bezier(.2, .8, .2, 1) backwards; }
.relay-attn-bubble, .relay-attn-bubble * { box-sizing: border-box; }
.relay-attn-icon { display: grid; place-items: center; flex: none; width: 32px; height: 32px; border-radius: 10px; color: var(--dsw-alias-state-warn-primary, #f59e0b); background: color-mix(in srgb, currentColor 18%, transparent); box-shadow: 0 0 0 0 color-mix(in srgb, currentColor 40%, transparent); animation: relay-attn-breathe 2.4s ease-in-out infinite; }
.relay-attn-icon .rp-ico { width: 17px; height: 17px; flex: none; }
.relay-attn-body { flex: 1 1 180px; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.relay-attn-title { display: flex; align-items: center; gap: 7px; font-size: 13px; font-weight: 650; line-height: 1.4; letter-spacing: .005em; }
.relay-attn-count { display: inline-flex; align-items: center; justify-content: center; flex: none; min-width: 19px; height: 19px; padding: 0 6px; border-radius: 999px; background: var(--dsw-alias-state-warn-primary, #f59e0b); color: #1b1405; font-size: 11px; font-weight: 700; line-height: 1; font-variant-numeric: tabular-nums; }
.relay-attn-sub { display: block; max-width: 430px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; line-height: 1.5; opacity: .76; }
.relay-attn-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; flex: none; margin-left: auto; }
.relay-attn-btn { appearance: none; -webkit-appearance: none; display: inline-flex; align-items: center; justify-content: center; height: 28px; padding: 0 12px; border-radius: 999px; border: 1px solid transparent; font: inherit; font-size: 12px; font-weight: 600; line-height: 1; white-space: nowrap; cursor: pointer; transition: background-color .16s ease, border-color .16s ease, color .16s ease, box-shadow .16s ease, transform .14s ease, opacity .16s ease; }
.relay-attn-go { background: var(--dsw-alias-button-primary-fill, #f3f5f9); color: var(--dsw-alias-label-primary-foreground, #11151d); box-shadow: 0 2px 10px rgba(0, 0, 0, .3); }
.relay-attn-go:hover { background: var(--dsw-alias-button-primary-hover, #e5eaf3); transform: translateY(-1px); }
.relay-attn-all { background: rgba(255, 255, 255, .08); border-color: rgba(255, 255, 255, .2); color: inherit; }
.relay-attn-all:hover { background: rgba(255, 255, 255, .15); border-color: rgba(255, 255, 255, .3); }
.relay-attn-later { background: transparent; color: inherit; opacity: .68; padding: 0 8px; }
.relay-attn-later:hover { opacity: 1; background: rgba(255, 255, 255, .08); }
.relay-attn-btn:active { transform: translateY(0) scale(.97); }
.relay-attn-btn:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, #7aaaff); outline-offset: 2px; }
@keyframes relay-attn-in { from { opacity: 0; transform: translate(-50%, -10px) scale(.96); } to { opacity: 1; transform: translate(-50%, 0) scale(1); } }
@keyframes relay-attn-breathe { 0%, 100% { opacity: 1; box-shadow: 0 0 0 0 color-mix(in srgb, currentColor 36%, transparent); } 50% { opacity: .82; box-shadow: 0 0 0 4px transparent; } }
@media (prefers-reduced-motion: reduce) { .relay-attn-bubble, .relay-attn-icon, .relay-attn-btn { animation: none !important; transition: none !important; } }
@media (max-width: 560px) { .relay-attn-bubble { width: auto; max-width: calc(100vw - 20px); } .relay-attn-actions { width: 100%; justify-content: flex-end; } .relay-attn-sub { max-width: 100%; } }
`

        /**
         * Conversation reminder: a persistent bubble over the app frame while
         * a task chain waits for the human. It only reminds and navigates:
         * native approvals are still answered in the requesting session, and
         * plugin-level waits still use the panel's inbox cards. Hidden on the
         * relay panel itself (the inbox is already there), on other global
         * panels, and after "later" until a new or changed item arrives.
         */
        function RelayAttentionBubble() {
          const decisions = usePendingDecisions()
          const { chains, inbox } = useAttentionWatch()
          const readPanelId = () => {
            try {
              const snapshot = ctx.layout?.panelInfo?.getSnapshot?.()
              return typeof snapshot?.activePanelId === 'string' ? snapshot.activePanelId : null
            } catch {
              return null
            }
          }
          const [panelId, setPanelId] = useState(readPanelId)
          const [dismissed, setDismissed] = useState(null)
          useEffect(() => {
            let info
            try {
              info = ctx.layout?.panelInfo
            } catch {
              info = undefined
            }
            if (info === undefined || info === null || typeof info.subscribe !== 'function' || typeof info.getSnapshot !== 'function') return undefined
            const update = () => {
              try {
                const snapshot = info.getSnapshot()
                setPanelId(typeof snapshot?.activePanelId === 'string' ? snapshot.activePanelId : null)
              } catch {
                /* keep the last known panel */
              }
            }
            update()
            return info.subscribe(update)
          }, [])
          const state = attentionStateOf(chains, decisions, inbox)
          useEffect(() => {
            if (state.total === 0 && dismissed !== null) setDismissed(null)
          }, [state.total, dismissed])
          if (state.total <= 0 || panelId !== null || dismissed === state.signature) return null
          const onlyApprovals = state.approvals.length > 0 && state.questions.length === 0 && state.waits.length === 0
          const title = onlyApprovals ? t('relayBubbleApprovalTitle') : t('relayBubbleTitle')
          const parts = []
          if (state.approvals.length > 0) parts.push(t('relayBubbleApprovals').replace('{n}', String(state.approvals.length)))
          if (state.questions.length > 0) parts.push(t('relayBubbleQuestions').replace('{n}', String(state.questions.length)))
          if (state.waits.length > 0) parts.push(t('relayBubbleWaits').replace('{n}', String(state.waits.length)))
          const focusItem = [...state.approvals, ...state.questions].find(item => item.sessionId !== null) ?? state.approvals[0] ?? state.questions[0] ?? null
          const detail = focusItem !== null && focusItem.title.length > 0 ? focusItem.title : ''
          const breakdown = parts.join(' · ')
          const subtitle = detail === '' ? breakdown : `${breakdown} · ${detail}`
          const pendingDecisions = state.approvals.length + state.questions.length
          const go = () => {
            if (focusItem !== null && focusItem.sessionId !== null) openSession(focusItem.sessionId)
            else showInboxInPanel()
          }
          return h(React.Fragment, null,
            h('style', { 'data-plugin': 'longtask-relay-bubble' }, RELAY_BUBBLE_CSS),
            h('div', { className: 'relay-attn-bubble', role: 'alert', 'aria-live': 'polite', 'aria-label': t('relayBubbleAria').replace('{n}', String(state.total)) },
              h('span', { className: 'relay-attn-icon', 'aria-hidden': true }, rpIcon('alert')),
              h('span', { className: 'relay-attn-body' },
                h('span', { className: 'relay-attn-title' }, title, h('span', { className: 'relay-attn-count' }, String(state.total))),
                h('span', { className: 'relay-attn-sub', title: subtitle }, subtitle)),
              h('span', { className: 'relay-attn-actions' },
                h('button', { type: 'button', className: 'relay-attn-btn relay-attn-go', onClick: go }, t('relayBubbleGo')),
                pendingDecisions > 0 && state.total > 1
                  ? h('button', { type: 'button', className: 'relay-attn-btn relay-attn-all', onClick: showInboxInPanel }, t('relayBubbleAll'))
                  : null,
                h('button', { type: 'button', className: 'relay-attn-btn relay-attn-later', title: t('relayBubbleLaterHint'), onClick: () => setDismissed(state.signature) }, t('relayBubbleLater')))))
        }

        /**
         * Reader for the account Remote namespace. `remote.account` is a
         * separate Cordis service that a plugin without the dependency cannot
         * reach through ctx.get; it is captured inside an injecting scope, as
         * the built-in account consumers do. Null while unavailable.
         */
        let readAccountBalance = null
        const accountBalanceWaiters = new Set()
        if (typeof ctx.inject === 'function') {
          try {
            ctx.inject(['locale', 'accountUi', 'remote', 'remote:account'], (scope) => {
              scope.effect(() => {
                readAccountBalance = async () => {
                  const activeLocale = scope.locale?.getSnapshot?.()?.active
                  const locale = typeof activeLocale === 'string' && activeLocale.length > 0 ? activeLocale : 'zh'
                  // The account UI owns the client metadata (the real build
                  // version, locale and UTC offset) that Platform accepts.
                  const metadata = typeof scope.accountUi?.clientMetadata === 'function'
                    ? scope.accountUi.clientMetadata(locale)
                    : { version: '0.0.0', locale, timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60 }
                  return scope.remote.account.getBalance(metadata)
                }
                for (const wake of accountBalanceWaiters) wake()
                return () => { readAccountBalance = null }
              }, 'relay: account balance reader')
            })
          } catch {
            /* the balance stays hidden when the account namespace is unavailable */
          }
        }

        /**
         * DeepSeek account balance (recharge + bonus wallets), read through
         * DSH's account Remote. Optional: a signed-out or older Host simply
         * shows no balance chip; failures never disturb the relay data.
         */
        function useAccountBalance(active) {
          const [balance, setBalance] = useState(null)
          useEffect(() => {
            if (!active) return undefined
            let cancelled = false
            const load = async () => {
              try {
                if (readAccountBalance === null) return
                const result = await readAccountBalance()
                if (cancelled || result?.ok !== true || result.value?.status !== 'ready') return
                const totals = new Map()
                for (const wallet of [...(result.value.value ?? []), ...(result.value.bonusWallets ?? [])]) {
                  const amount = Number(wallet?.balance)
                  if (typeof wallet?.currency !== 'string' || !Number.isFinite(amount)) continue
                  totals.set(wallet.currency, (totals.get(wallet.currency) ?? 0) + amount)
                }
                if (totals.size === 0) return
                setBalance([...totals.entries()].map(([currency, amount]) => ({
                  currency,
                  text: `${currency === 'CNY' ? '¥' : currency === 'USD' ? '$' : `${currency} `}${amount.toFixed(2)}`,
                })))
              } catch {
                /* the balance is optional decoration */
              }
            }
            const wake = () => { void load() }
            accountBalanceWaiters.add(wake)
            const stop = rpSubscribe(() => { void load() }, 60000)
            return () => { cancelled = true; accountBalanceWaiters.delete(wake); stop() }
          }, [active])
          return balance
        }

        /** Sidebar and card-title icon. */
        function RelayIcon({ size = 14 }) {
          return h('svg', {
            viewBox: '0 0 24 24',
            width: size,
            height: size,
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.8,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'aria-hidden': true,
          },
            h('rect', { x: 4, y: 14, width: 6.67, height: 6.67, rx: 2, strokeWidth: 1.7 }),
            h('rect', { x: 13.33, y: 3.33, width: 6.67, height: 6.67, rx: 2, strokeWidth: 1.7 }),
            h('path', { d: 'M7.33 14V11.47C7.33 8.8 8.93 6.67 11.6 6.67H12.5' }),
            h('path', { d: 'M12.3 4.6 14.6 6.67 12.3 8.73', strokeWidth: 1.7 }),
          )
        }

        /** Card title: a label, optional controls, and a trailing count. */
        function CardTitle({ children, sub, tools, icon = false }) {
          return h('div', { className: 'relay-card-title' },
            h('span', { className: 'relay-card-title-text' }, icon ? h(RelayIcon, { size: 14 }) : null, children),
            tools === undefined || tools === null ? null : h('span', { className: 'relay-card-tools' }, tools),
            sub === undefined || sub === null ? null : h('span', { className: 'relay-card-sub' }, sub),
          )
        }

        /** Button that copies a text and confirms it for a moment. */
        function CopyButton({ text, children, small = true }) {
          const [copied, setCopied] = useState(false)
          const timerRef = useRef(null)
          const aliveRef = useRef(true)
          // F16/F25: the reset timer and the clipboard callback go with the component: a promise that resolves
          // after unmount neither sets state nor schedules a fresh timer.
          useEffect(() => {
            aliveRef.current = true
            return () => {
              aliveRef.current = false
              if (timerRef.current !== null) clearTimeout(timerRef.current)
              timerRef.current = null
            }
          }, [timerRef])
          const copy = () => {
            try {
              void Promise.resolve(navigator.clipboard?.writeText(text))
                .then(() => {
                  if (!aliveRef.current) return
                  setCopied(true)
                  if (timerRef.current !== null) clearTimeout(timerRef.current)
                  timerRef.current = setTimeout(() => { timerRef.current = null; if (aliveRef.current) setCopied(false) }, 1600)
                })
                .catch(() => undefined)
            } catch {
              /* clipboard unavailable */
            }
          }
          return h('button', { type: 'button', className: `relay-btn${small ? ' is-small' : ''}`, onClick: copy },
            copied ? t('copied') : children)
        }

        /**
         * Button that asks once more before a consequential action.
         * The second step replaces the first in place and steps back on its own.
         */
        function ConfirmButton({ children, confirmLabel, note, onConfirm, disabled, title, primary = false, small = false }) {
          const [armed, setArmed] = useState(false)
          useEffect(() => {
            if (!armed) return undefined
            const timer = setTimeout(() => setArmed(false), 6000)
            return () => clearTimeout(timer)
          }, [armed])
          if (!armed || disabled) {
            return h('button', {
              type: 'button',
              className: `relay-btn${primary ? ' is-primary' : ''}${small ? ' is-small' : ''}`,
              disabled,
              title,
              onClick: () => setArmed(true),
            }, children)
          }
          return h(React.Fragment, {},
            h('button', {
              type: 'button',
              className: `relay-btn is-danger${small ? ' is-small' : ''}`,
              onClick: () => { setArmed(false); onConfirm() },
            }, confirmLabel),
            h('button', { type: 'button', className: `relay-btn${small ? ' is-small' : ''}`, onClick: () => setArmed(false) }, t('cancel')),
            note === undefined ? null : h('span', { className: 'relay-confirm-note' }, note),
          )
        }

        /** Pill for a session's liveness; nothing when the Host sent none. */
        function StatePill({ session }) {
          const state = stateOf(session)
          if (state === null) return null
          return h('span', { className: `relay-status is-${state === 'retired' ? 'done' : state}` }, label('state', state))
        }

        /** The Host's sign-off test: only a stamped human or feature-review acceptance counts. */
        const coverageAccepted = feature => (feature.acceptedBy === 'human' || feature.acceptedBy === 'review')
          && typeof feature.acceptedAt === 'string'

        /** Inline editor for one verify command; the Host approves a command a human typed here. */
        function VerifyEdit({ chainId, featureId, label, value, busy, onAct, submitLabel, clearLabel, allowEmpty = false, disabled = false }) {
          const [text, setText] = useState(typeof value === 'string' ? value : '')
          useEffect(() => { setText(typeof value === 'string' ? value : '') }, [value])
          const trimmed = text.trim()
          const locked = disabled === true
          return h('form', {
            className: 'relay-finish',
            onSubmit: (event) => {
              event.preventDefault()
              if (locked || busy || (!allowEmpty && trimmed.length === 0)) return
              void onAct('relay/setVerify', { chainId, featureId, command: trimmed })
            },
          },
            label === undefined ? null : h('span', { className: 'relay-text' }, label),
            h('textarea', {
              className: 'relay-input',
              rows: 1,
              value: text,
              'aria-label': label ?? featureId,
              disabled: locked || busy === true,
              title: locked ? t('rpVerifyLocked') : undefined,
              onChange: event => setText(event.target.value),
            }),
            h('div', { className: 'relay-actions' },
              h('button', { type: 'submit', className: 'relay-btn is-small', disabled: locked || busy || (!allowEmpty && trimmed.length === 0), title: locked ? t('rpVerifyLocked') : undefined }, submitLabel ?? t('verifySave')),
              clearLabel === undefined
                ? null
                : h('button', {
                  type: 'button',
                  className: 'relay-btn is-small',
                  disabled: locked || busy,
                  title: locked ? t('rpVerifyLocked') : undefined,
                  onClick: () => { void onAct('relay/setVerify', { chainId, featureId, command: '' }) },
                }, clearLabel),
            ),
          )
        }

        /** Last fetched text per chain and document, so a revisit renders at once. */
        const docCache = new Map()

        /** A chain's sessions as the overview counts them; the follow-ups after its finish, which its detail lists too, apart. */
        const rpSessionsText = (chain, sessions) => {
          const after = sessions.filter(session => session.role === 'aftercare').length
          const own = t('rpLegsCount').replace('{n}', String(sessions.length - after || chain.sessions || 0))
          return after === 0 ? own : `${own} · ${t('rpFollowUpsCount').replace('{n}', String(after))}`
        }

        /** Audit kind in plain language; new kinds use the rpAudit_ table. */
        const rpAuditKind = (kind) => {
          if (typeof kind !== 'string' || kind.length === 0) return ''
          const key = `rpAudit_${kind.replace(/[^A-Za-z0-9]/g, '_')}`
          return ALL_STRINGS[key] === undefined ? label('audit', kind) : t(key)
        }

        /** Why a finish was asked for or held: the engine writes English fragments (nudgeFinish), said here in the reader's language. */
        const FINISH_WHY = {
          'cleared the blocker': 'finishWhyBlocker',
          'stands in the way of the finish any more': 'finishWhyClear',
          'is over': 'finishWhyMerged',
          'accepted the partial coverage': 'finishWhyCoverage',
          'released a source': 'finishWhyReleased',
          'kept a source': 'finishWhyKept',
          'confirmed the source baseline': 'finishWhyBaseline',
          'waived verifyFull for one finish': 'finishWhyWaived',
          'approved verify commands': 'finishWhyCommands',
        }
        const finishWhy = (why) => {
          const reviewed = /^accepted the partial coverage of (\S+)$/.exec(why)
          if (reviewed !== null) return t('finishWhyReviewed').replace('{id}', reviewed[1])
          return Object.hasOwn(FINISH_WHY, why) ? t(FINISH_WHY[why]) : why
        }

        /** One readable line for an audit record. */
        function auditDetail(record) {
          const detail = record.detail ?? {}
          const joined = parts => parts.filter(part => typeof part === 'string' && part.length > 0).join(' ')
          const text = (value, max = 180) => {
            if (typeof value !== 'string') return ''
            const clean = value.replace(/\s+/g, ' ').trim()
            return clean.length > max ? `${clean.slice(0, max)}…` : clean
          }
          const ids = value => Array.isArray(value) ? value.filter(item => typeof item === 'string').join(', ') : ''
          const count = (value, unit) => Array.isArray(value) ? `${value.length} ${unit}` : ''
          const roundOutcome = [detail.round !== undefined ? `${t('reviewRound').replace('{n}', String(detail.round))}` : '', detail.outcome !== undefined ? label('reviewOutcome', detail.outcome) || String(detail.outcome) : '', detail.counts ? Object.entries(detail.counts).filter(([, value]) => typeof value === 'number' && value > 0).map(([key, value]) => `${label('verdict', key)} ${value}`).join(' · ') : '']
          switch (record.kind) {
            case 'chain.started': return joined([`${t('auditMaxHandoffs')} ${detail.maxHandoffs ?? '?'}`, detail.mode === 'cluster' ? 'cluster' : ''])
            case 'chain.finished': return text(detail.evidence)
            case 'chain.uncommitted-delivery': return `${detail.count ?? 0} · ${text(ids(detail.files))} · ${text(detail.reason)}`
            case 'chain.finish-requested': return joined([detail.featuresTotal !== undefined ? `${detail.featuresTotal} ${t('rpFeatures')}` : '', text(detail.evidence)])
            case 'chain.finish-nudged': return finishWhy(text(detail.why ?? detail.reason))
            case 'chain.paused':
            case 'chain.resumed': return text(detail.reason ?? detail.why)
            case 'feature.passed': return joined([detail.id, label('coverage', detail.coverage), text(detail.evidence)])
            case 'feature.reopened': return joined([detail.id, detail.by ? `← ${detail.by}` : '', text(detail.verdict)])
            case 'feature.regressed': return joined([detail.id, detail.command ? text(detail.command, 120) : '', detail.exitCode !== undefined ? `exit ${detail.exitCode}` : ''])
            case 'feature.assigned': return `${detail.id} → ${typeof detail.to === 'string' ? shortId(detail.to) : t('unassigned')}`
            case 'feature.added': return joined([detail.id, detail.reason])
            case 'feature.verify-set': return joined([ids(detail.ids), text(detail.command, 120)])
            case 'feature.verify-proposed': return joined([count(detail.proposals, t('rpFeatures')), text(detail.command, 120)])
            case 'feature-review.started': return joined([detail.id, typeof detail.sessionId === 'string' ? shortId(detail.sessionId) : ''])
            case 'feature-review.passed': return joined([detail.id, text(detail.summary)])
            case 'feature-review.failed': return joined([detail.id, text(detail.verdict), Array.isArray(detail.findings) ? text(detail.findings.join('；')) : ''])
            case 'feature-review.scope': return joined([detail.id, label('readScope', detail.readScope)])
            case 'feature-review.reused': return joined([detail.id, text(detail.why)])
            case 'feature-review.deferred': return joined([detail.id, text(detail.waitingFor)])
            case 'feature-review.stale': return joined([detail.id, t('rpAudit_feature_review_stale')])
            case 'feature-review.disputed': return joined([detail.id, text(detail.reason)])
            case 'delegation.created': return `${shortId(detail.childSessionId)}: ${(detail.features ?? []).join(', ')}`
            case 'delegation.queued': return joined([(detail.features ?? []).join(', '), detail.position !== undefined ? `#${detail.position}` : ''])
            case 'delegation.failed': return detail.error ?? ''
            case 'delegation.dequeued': case 'delegation.batch-given': return `${shortId(detail.sessionId)}: ${(detail.features ?? []).join(', ')}`
            case 'delegation.unqueued': return joined([(detail.features ?? []).join(', '), detail.reason])
            case 'delegation.moved-first': return (detail.features ?? []).join(', ')
            case 'cluster.batches-queued': return joined([detail.id, (detail.batches ?? []).map(batch => batch.join(', ')).join(' | ')])
            case 'feature.held': return joined([detail.id, holdText({ until: detail.until, why: detail.why })])
            case 'feature.hold-ended': return joined([detail.id, detail.heldMinutes === undefined ? detail.reason : `${detail.heldMinutes} min`])
            case 'lock.queued': return joined([detail.name, `#${detail.position}`])
            case 'lock.taken': case 'lock.left': return joined([detail.name, `${Math.round((detail.waitedMs ?? 0) / 60_000)} min`])
            case 'lock.released': return joined([detail.name, detail.heldMs === undefined ? '' : `${Math.round(detail.heldMs / 60_000)} min`])
            case 'delegation.reclaimed': return `${shortId(detail.sessionId)}: ${(detail.features ?? []).join(', ')}`
            case 'blocker.set': return joined([label('blocker', detail.kind), text(detail.action)])
            case 'blocker.cleared': return joined([label('blocker', detail.kind), text(detail.note ?? detail.why)])
            case 'blocker.answered': return joined([detail.choice !== undefined ? String(detail.choice) : '', text(detail.action)])
            case 'blocker.auto-picked': return joined([text(detail.action), text(detail.why)])
            case 'goal.seeded': return `${detail.rounds ?? '?'} ${t('rounds')}`
            case 'goal.inherited': return joined([`${detail.rounds ?? '?'} ${t('rounds')}`, typeof detail.from === 'string' ? shortId(detail.from) : ''])
            case 'goal.paused':
            case 'goal.held': return joined([shortId(detail.sessionId), text(detail.why)])
            case 'goal.resumed':
            case 'goal.completed':
            case 'goal.released': return shortId(detail.sessionId)
            case 'plan.inherited': return shortId(detail.sessionId)
            case 'session.permission': return `${shortId(detail.sessionId)}: ${detail.preset ?? ''}`
            case 'session.permission-denied': return `${shortId(detail.sessionId)}: ${(Array.isArray(detail.tools) ? detail.tools : []).map(item => joined([item?.tool, text(item?.input, 120)])).join('；')}`
            case 'session.continued': return joined([shortId(detail.sessionId), detail.feature ?? '', detail.manual === true ? 'manual' : ''])
            case 'session.model': return joined([shortId(detail.sessionId), text(detail.model ?? detail.to ?? '')])
            case 'session.note': return joined([shortId(detail.to), detail.chars !== undefined ? `${detail.chars}` : ''])
            case 'supervisor.decision': return joined([
              label('act', detail.action),
              label('reason', detail.reason ?? detail.by),
              typeof detail.ratio === 'number' ? `${pct(detail.ratio)}%` : '',
            ])
            case 'handoff.started': return joined([`${shortId(detail.from)} →`, label('reason', detail.reason)])
            case 'handoff.completed': return `${shortId(detail.from)} → ${shortId(detail.to)}`
            case 'handoff.failed': return detail.error ?? ''
            case 'verify.ran': return joined([count(detail.features, t('rpFeatures')), count(detail.runs, 'runs')])
            case 'verify.baseline': return joined([text(detail.command, 110), detail.exitCode !== undefined ? `exit ${detail.exitCode}` : '', typeof detail.durationMs === 'number' ? `${Math.round(detail.durationMs / 100) / 10}s` : ''])
            case 'verify.final': return count(detail.runs, 'runs')
            case 'verify.full-timed': return joined([text(detail.command, 110), detail.exitCode != null ? `exit ${detail.exitCode}` : '', t(detail.timedOut === true ? 'auditFullTimedOut' : 'auditFullTook').replace('{n}', String(Math.round((detail.durationMs ?? 0) / 1000))).replace('{limit}', String(detail.timeoutSeconds ?? '?'))])
            case 'verify.flaky': return joined([detail.id, text(detail.command, 100)])
            case 'verify.text-only': return ids(detail.ids)
            case 'verify.uncovered': return joined([detail.id, count(detail.files, 'files')])
            case 'verify.waited': return typeof detail.waitedMs === 'number' ? `${Math.round(detail.waitedMs / 1000)}s` : ''
            case 'commands.approved': return count(detail.approvals, t('rpRecAuditCommands'))
            case 'coverage.accepted': return joined([ids(detail.ids), detail.coverage ? label('coverage', detail.coverage) : '', detail.by === 'human' ? t('rpActorHuman') : text(detail.by)])
            case 'coverage.capped': return joined([detail.id, label('coverage', detail.coverage)])
            case 'rulings.recorded': return ids(detail.ids)
            case 'rulings.set': return text(detail.text)
            case 'review.submitted': return joined(roundOutcome)
            case 'review.requested': return detail.round !== undefined ? t('reviewRound').replace('{n}', String(detail.round)) : ''
            case 'review.started': return joined([detail.round !== undefined ? t('reviewRound').replace('{n}', String(detail.round)) : '', typeof detail.sessionId === 'string' ? shortId(detail.sessionId) : ''])
            case 'review.failed':
            case 'review.skipped':
            case 'review.restarted':
            case 'review.cancelled':
            case 'review.resumed':
            case 'review.waiting': return joined([detail.round !== undefined ? t('reviewRound').replace('{n}', String(detail.round)) : '', text(detail.reason ?? detail.error ?? '')])
            case 'review.part-started':
            case 'review.part-submitted': return joined([detail.round !== undefined ? t('reviewRound').replace('{n}', String(detail.round)) : '', detail.part !== undefined ? `#${detail.part}` : '', count(detail.features, t('rpFeatures'))])
            case 'cluster.proposed': return joined([detail.groups !== undefined ? `${detail.groups} ${t('rpRecAuditGroups')}` : '', detail.conflicts ? `${detail.conflicts} conflicts` : ''])
            case 'cluster.auto-launch':
            case 'cluster.launched': return detail.results ? count(detail.results, t('rpRecAuditGroups')) : detail.groups !== undefined ? `${detail.groups} ${t('rpRecAuditGroups')}` : ''
            case 'cluster.group-launched':
            case 'cluster.group-failed':
            case 'cluster.group-reopened':
            case 'cluster.group-waiting': return joined([detail.id, typeof detail.sessionId === 'string' ? shortId(detail.sessionId) : '', text(detail.error ?? detail.reason ?? '')])
            case 'cluster.merged':
            case 'cluster.merge-conflict':
            case 'cluster.merge-reopened': return joined([detail.id, text(detail.error ?? detail.reason ?? '')])
            case 'cluster.worktree-created':
            case 'cluster.worktree-removed': return joined([detail.id, text(detail.path ?? '', 120)])
            case 'cluster.candidate-committed':
            case 'cluster.candidate-checked': return joined([detail.id, text(detail.sha ?? detail.head ?? '', 40)])
            case 'worker.retired': return joined([shortId(detail.sessionId), label('reason', detail.reason)])
            case 'worker.answered': return joined([shortId(detail.sessionId), detail.choice !== undefined ? String(detail.choice) : ''])
            case 'worker.lost':
            case 'worker.returned': return joined([shortId(detail.sessionId), (detail.features ?? []).join(', ')])
            case 'truth.tampered': return count(detail.files, 'files')
            case 'truth.sealed': return detail.features !== undefined ? `${detail.features} ${t('rpFeatures')}` : ''
            case 'truth.restored': return count(detail.files, 'files')
            case 'continuity.updated': return joined([detail.revision !== undefined ? `r${detail.revision}` : '', Array.isArray(detail.fields) ? detail.fields.join(', ') : ''])
            case 'defect.reported': case 'walk.dismissed': case 'lesson.adopted': case 'lesson.dismissed': return joined([detail.id, text(detail.what)])
            case 'walk.collected': return t('walkCounts').replace('{n}', String(detail.checked ?? 0)).replace('{ran}', String(detail.ran ?? 0)).replace('{left}', String(detail.notChecked ?? 0))
            case 'review.model-fallback': return joined([detail.model, text(detail.reason)])
            case 'problems.reported': return joined([detail.id, text(detail.what)])
            case 'problems.decided': return joined([detail.id, text(detail.verdict)])
            case 'sources.absent': return joined([count(detail.documents, 'docs')])
            case 'sources.confirmed': return joined([detail.documents !== undefined ? count(detail.documents, 'docs') : '', detail.id ?? ''])
            case 'sources.excluded': return joined([detail.id, text(detail.reason)])
            case 'sources.release-proposed': return joined([detail.id, text(detail.reason)])
            case 'defaults.applied':
            case 'defaults.changed':
            case 'defaults.found':
            case 'defaults.ignored':
            case 'defaults.invalid': return joined([text(detail.file ?? '', 100), text(detail.issue ?? '')])
            case 'session.ready':
            default: return ''
          }
        }

        /** Colour class for one audit kind. */
        function auditTone(kind, detail) {
          if (typeof kind !== 'string') return ''
          if (kind.endsWith('.failed') || kind.endsWith('.timed') || (kind === 'verify.full-timed' && detail?.timedOut === true) || kind === 'blocker.set' || kind === 'truth.tampered' || kind === 'cluster.merge-conflict' || kind === 'chain.final-failed' || kind === 'chain.budget-stopped' || kind === 'chain.rejected' || kind === 'chain.head-stopped' || kind === 'chain.busy-stuck' || kind === 'chain.finish-held') return 'is-error'
          if (kind === 'feature.passed' || kind === 'chain.finished' || kind === 'handoff.completed' || kind === 'delegation.created' || kind === 'chain.awaiting-acceptance' || kind === 'commands.approved' || kind === 'rulings.set' || kind === 'coverage.accepted' || kind === 'verify.final' || kind === 'review.submitted' || kind === 'review.passed' || kind === 'cluster.merged' || kind === 'cluster.launched' || kind === 'chain.started' || kind === 'chain.restored') return 'is-key'
          if (kind.startsWith('supervisor.') || kind === 'chain.paused' || kind === 'session.ready' || kind === 'feature.reopened' || kind === 'feature.regressed' || kind === 'feature-review.failed' || kind === 'session.permission-denied' || kind === 'verify.flaky' || kind === 'verify.full-waived' || kind.startsWith('blocker.') || kind === 'handoff.failed' || kind === 'delegation.failed') return 'is-warn'
          return ''
        }

        /**
         * A sealed truth file changed outside the plugin. The chain stands still
         * until the human restores the sealed copy or adopts the change with a reason.
         */
        function TamperCard({ chain, detail, onAct, busy }) {
          const [reason, setReason] = useState('')
          const files = Array.isArray(detail.tamperDetail?.files) ? detail.tamperDetail.files : []
          return h('section', { className: 'relay-card relay-gate is-error' },
            h(CardTitle, { sub: detail.tamperDetail?.detectedAt ? ago(detail.tamperDetail.detectedAt) : '' }, t('tamperTitle')),
            detail.tamperDetail?.sealDamaged ? h('div', { className: 'relay-text' }, t('tamperSealDamaged').replace('{kept}', String(detail.tamperDetail.sealDamaged.kept ?? '-')).replace('{restored}', t(detail.tamperDetail.sealDamaged.restored ? 'tamperSealRestored' : 'tamperSealLost'))) : null,
            h('div', { className: 'relay-text' }, t('tamperNote')),
            files.map(file => h('details', { key: file.file, className: 'relay-gate-file' },
              h('summary', {}, h('span', { className: 'relay-mono' }, file.file)),
              h('div', { className: 'relay-gate-diff' },
                h('div', {},
                  h('div', { className: 'relay-gate-label' }, t('tamperSealed')),
                  h('pre', { className: 'relay-gate-pre' }, file.sealed ?? ''),
                ),
                h('div', {},
                  h('div', { className: 'relay-gate-label' }, t('tamperDisk')),
                  h('pre', { className: 'relay-gate-pre' }, file.disk === null ? t('tamperMissing') : file.disk),
                ),
              ),
            )),
            h('div', { className: 'relay-actions' },
              h(ConfirmButton, {
                primary: true,
                disabled: busy,
                confirmLabel: t('confirm'),
                onConfirm: () => { void onAct('relay/resolveTamper', { chainId: chain.chainId, action: 'restore' }) },
              }, t('tamperRestore')),
            ),
            h('form', {
              className: 'relay-finish',
              onSubmit: (event) => {
                event.preventDefault()
                if (reason.trim().length > 0) void onAct('relay/resolveTamper', { chainId: chain.chainId, action: 'adopt', reason: reason.trim(), seen: Object.fromEntries(files.map(file => [file.file, file.diskSha256 ?? null])) })
              },
            },
              h('input', {
                className: 'relay-input',
                value: reason,
                placeholder: t('tamperReason'),
                'aria-label': t('tamperReason'),
                onChange: event => setReason(event.target.value),
              }),
              h('button', { type: 'submit', className: 'relay-btn', disabled: busy || reason.trim().length === 0 }, t('tamperAdopt')),
            ),
          )
        }

        /** Everything about the selected chain. */
        /**
         * The launch proposal of a planning cluster chain.
         * The model only proposes; this card is where a human regroups the
         * features, picks the isolation, and starts the sessions.
         */
        function LaunchCard({ chain, detail, onAct, busy }) {
          const plan = detail.launchPlan ?? null
          const features = Array.isArray(detail.features) ? detail.features : []
          const proposed = Array.isArray(plan?.groups) ? plan.groups : []
          const [groups, setGroups] = useState(proposed)
          // A new proposal replaces whatever was regrouped locally, and any
          // half-armed confirmation belongs to the old plan.
          useEffect(() => {
            setGroups(proposed)
            setArmed(false)
          }, [plan?.proposedAt])
          // The Host judges every regrouping: refusals, overlaps, and which groups
          // will wait. One rule set, so the card cannot disagree with the launch.
          const payload = groups.map(group => ({ title: group.title, features: group.features, isolation: group.isolation, reason: group.reason }))
          // Everything the judgement depends on: the grouping, and the chain state the
          // Host checks (blocker, plan approval, the main session being loaded, the list).
          const [attempt, setAttempt] = useState(0)
          const payloadKey = JSON.stringify([
            payload,
            chain.blocker?.action ?? null,
            detail.head?.planMode === true,
            (Array.isArray(detail.sessions) ? detail.sessions : []).find(session => session.sessionId === chain.currentSessionId)?.loaded === true,
            features.map(feature => [feature.id, feature.passes === true, feature.assignedSessionId ?? null, feature.files ?? [], feature.dependsOn ?? []]),
            attempt,
          ])
          const [preview, setPreview] = useState(null)
          useEffect(() => {
            if (payload.length === 0) return undefined
            let live = true
            let retry
            call('relay/previewCluster', { chainId: chain.chainId, groups: payload })
              .then((value) => { if (live) setPreview({ key: payloadKey, value: value ?? {} }) })
              .catch(() => {
                // A failed check is not a refusal: say so and ask again.
                if (!live) return
                setPreview({ key: payloadKey, failed: true })
                retry = setTimeout(() => setAttempt(current => current + 1), 3000)
              })
            return () => { live = false; clearTimeout(retry) }
          }, [chain.chainId, payloadKey])
          const [armed, setArmed] = useState(false)
          // The panel's `busy` covers every action; this one keeps the label
          // honest while this card's own launch is in flight.
          const [launching, setLaunching] = useState(false)
          // The second step steps back on its own, like the other confirmations.
          useEffect(() => {
            if (!armed) return undefined
            const timer = setTimeout(() => setArmed(false), 8000)
            return () => clearTimeout(timer)
          }, [armed])
          if (proposed.length === 0) {
            return h('section', { className: 'rp-card' },
              h('div', { className: 'rp-overline' }, t('launchTitle')),
              h('div', { className: 'rp-hint', style: { marginTop: '4px' } }, t('launchPlanning')),
            )
          }
          const limit = detail.maxClusterSessions ?? 4
          const titleOf = id => features.find(feature => feature.id === id)?.title ?? ''
          const grouped = new Set(groups.flatMap(group => group.features))
          const kept = features.filter(feature => !feature.passes && !grouped.has(feature.id)
            && (feature.assignedSessionId === null || feature.assignedSessionId === undefined))
          const move = (featureId, target) => setGroups((current) => {
            const next = current.map(group => ({ ...group, features: group.features.filter(id => id !== featureId) }))
            if (target === 'new') {
              next.push({ id: `new-${featureId}-${Date.now()}`, title: titleOf(featureId) || featureId, features: [featureId], isolation: 'shared', reason: t('launchByHuman') })
            } else if (target !== 'keep') {
              const group = next.find(candidate => candidate.id === target)
              if (group !== undefined) group.features = [...group.features, featureId]
            }
            return next.filter(group => group.features.length > 0)
          })
          const isolate = (groupId, isolation) => setGroups(current => current.map(group => (group.id === groupId ? { ...group, isolation } : group)))
          const sharedCount = groups.filter(group => group.isolation === 'shared').length
          // Until the Host has judged this exact grouping, nothing can be launched.
          const current = preview !== null && preview.key === payloadKey ? preview : null
          const judged = current !== null && current.failed !== true ? current.value : null
          const groupName = index => groups[index]?.title ?? ''
          const issues = Array.isArray(judged?.issues) ? judged.issues : []
          const conflicts = launchConflictRows(judged)
          const waiting = new Map((Array.isArray(judged?.waiting) ? judged.waiting : []).map(item => [item.index, item.waitsFor ?? []]))
          const picker = (featureId, value) => h('select', {
            className: 'rp-text-input rp-gf-select',
            value,
            disabled: busy,
            'aria-label': `${featureId} ${t('launchGroupPicker')}`,
            onChange: event => move(featureId, event.target.value),
          },
            groups.map(group => h('option', { key: group.id, value: group.id }, group.title)),
            h('option', { value: 'keep' }, t('launchKept')),
            groups.length < limit ? h('option', { value: 'new' }, t('launchNewGroup')) : null,
          )
          const featureLine = (featureId, value) => h('div', { key: featureId, className: 'rp-gf-row' },
            h('span', { className: 'rp-gf-fid' }, featureId),
            h('span', { className: 'rp-gf-title', title: titleOf(featureId) }, titleOf(featureId)),
            picker(featureId, value),
          )
          const startLabel = sharedCount > 0 ? `${t('launchGo')} ${sharedCount} ${t('launchSessions')}` : t('launchGo')
          const canLaunch = !busy && !launching && groups.length > 0 && judged !== null && issues.length === 0
          // Regrouping only lives in this card: the launch bar runs the stored plan.
          const edited = JSON.stringify(payload) !== JSON.stringify(proposed.map(group => ({
            title: group.title,
            features: group.features,
            isolation: group.isolation,
            reason: group.reason,
          })))
          const askText = sharedCount > 0 ? t('launchDockConfirm').replace('{n}', String(sharedCount)) : t('launchConfirmAsk')
          return h('section', {
            className: 'rp-plan-workspace',
            onKeyDown: (event) => {
              if (event.key === 'Escape' && armed) {
                event.stopPropagation()
                setArmed(false)
              }
            },
          },
            h('div', { className: 'rp-plan-head' },
              h('div', {},
                h('div', { className: 'rp-plan-summary' }, t('launchTitle')),
                h('div', { className: 'rp-plan-sub' }, `${groups.length} ${t('launchGroupsUnit')} · ${grouped.size} ${t('launchFeaturesUnit')} · ${sharedCount} ${t('launchSessions')}`),
                h('div', { className: 'rp-hint', style: { marginTop: '4px' } }, edited ? t('launchLocalNote') : t('launchNote'))),
              h('div', { className: 'rp-plan-actions' },
              armed
                ? h(React.Fragment, {},
                  h('span', { className: 'rp-hint rp-amber-text', 'aria-live': 'polite' }, askText),
                  h('button', {
                    type: 'button',
                    className: 'rp-btn rp-btn-primary',
                    autoFocus: true,
                    disabled: busy || !canLaunch,
                    onClick: () => {
                      setArmed(false)
                      setLaunching(true)
                      void Promise.resolve(onAct('relay/launchCluster', { chainId: chain.chainId, groups: payload }))
                        .finally(() => setLaunching(false))
                    },
                  }, launching ? t('launchStarting') : t('launchConfirm')),
                  h('button', { type: 'button', className: 'rp-btn rp-btn-secondary', disabled: busy, onClick: () => setArmed(false) }, t('cancel')))
                : h('button', {
                  type: 'button',
                  className: 'rp-btn rp-btn-primary',
                  disabled: !canLaunch,
                  title: issues.length > 0 ? launchIssueText(issues[0], groupName) : undefined,
                  onClick: () => setArmed(true),
                }, launching ? t('launchStarting') : startLabel)),
            ),
            typeof plan.note === 'string' && plan.note.length > 0 ? h('p', { className: 'rp-card-why' }, plan.note) : null,
            current !== null && current.failed === true
              ? h('div', { className: 'rp-notice rp-amber' }, rpIcon('alert', 'sm'), h('div', { className: 'rp-grow' }, t('launchCheckFailed')))
              : null,
            issues.length > 0 ? h('div', { className: 'rp-notice rp-red' }, rpIcon('alert', 'sm'), h('div', { className: 'rp-grow' },
              ...issues.map((issue, index) => h('div', { key: `issue:${index}` }, `${t('launchRefused')}：${launchIssueText(issue, groupName)}`)))) : null,
            conflicts.length > 0 ? h('div', { className: 'rp-notice rp-amber' }, rpIcon('alert', 'sm'), h('div', { className: 'rp-grow' },
              ...conflicts.map(conflict => h('div', { key: conflict.key }, `${t(conflict.kind)}：${conflict.text}`)))) : null,
            judged?.storage && typeof judged.storage === 'object'
              ? h('div', { className: 'rp-hint', style: { marginBottom: '8px' } },
                `${t('storageTitle')}: ${judged.storage.warning ?? t('storageInfo')
                  .replace('{available}', String(judged.storage.available ?? 0))
                  .replace('{free}', String(((judged.storage.free ?? 0) / 1024 ** 3).toFixed(1)))
                  .replace('{budget}', String(judged.storage.budget ?? 0))
                  .replace('{reserve}', String(judged.storage.reserve ?? 0))}`)
              : null,
            Array.isArray(judged?.shareable) && judged.shareable.length > 0
              ? h('div', { className: 'rp-hint', style: { marginBottom: '8px' } }, t('storageShareable').replace('{groups}', judged.shareable.join(', ')))
              : null,
            h('div', { className: 'rp-group-grid' }, groups.map((group, index) => h('div', { key: group.id, className: `rp-group-card${waiting.has(index) ? ' rp-waiting' : ''}` },
              h('div', { className: 'rp-gc-head' },
                h('span', { className: 'rp-gc-id' }, group.id ?? `G${index + 1}`),
                waiting.has(index) ? h('span', { className: 'rp-gc-state' }, t('rpWaiting')) : null,
              ),
              h('div', { className: 'rp-gc-title' }, group.title),
              h('div', { className: 'rp-gc-iso' },
                h('div', { className: 'rp-iso-toggle', role: 'group', 'aria-label': t('launchTitle') },
                  ['shared', 'worktree'].map(mode => h('button', {
                    key: mode, type: 'button', className: group.isolation === mode ? 'rp-on' : '', 'aria-pressed': group.isolation === mode, disabled: busy,
                    onClick: () => isolate(group.id, mode),
                  }, t(mode === 'shared' ? 'launchShared' : 'launchWorktree')))),
                h('div', { className: 'rp-hint', style: { marginTop: '5px' } }, group.isolation === 'worktree' ? t('launchWorktreeNote') : t('launchSharedNote'))),
              typeof group.reason === 'string' && group.reason.length > 0 ? h('div', { className: 'rp-hint', style: { marginTop: '6px' } }, group.reason) : null,
              h('div', { className: 'rp-gc-feats' }, group.features.map(featureId => featureLine(featureId, group.id))),
              waiting.has(index) ? h('div', { className: 'rp-gc-dep' }, rpIcon('clock', 'sm'), h('span', {}, `${t('launchWaitsFor')} ${waiting.get(index).join(', ')} ${t('launchWaitsNote')}`)) : null,
            ))),
            kept.length === 0
              ? null
              : h('div', { className: 'rp-group-main' },
                h('div', { className: 'rp-group-card' },
                  h('div', { className: 'rp-gc-head' }, h('span', { className: 'rp-gc-title' }, t('launchKept')), h('span', { className: 'rp-gc-state' }, t('mainSessionSelf'))),
                  h('div', { className: 'rp-gc-feats' }, kept.map(feature => featureLine(feature.id, 'keep'))),
                ),
              ),
          )
        }

        /** #127: what a feature the head put off waits for. */
        function holdText(hold) {
          const until = hold.until ?? {}
          return `${t(until.feature ? 'holdFeature' : 'holdGroup').replace('{id}', until.feature ?? until.group ?? '')}${hold.why ? ` · ${hold.why}` : ''}`
        }

        const holdOf = (chain, id) => (Array.isArray(chain?.holds) ? chain.holds : []).find(hold => hold.id === id) ?? null

        const firstOf = items => `${items.slice(0, 5).join(', ')}${items.length > 5 ? ` +${items.length - 5}` : ''}`

        /** #126: what a delegation in line waits for (lib/engine-delegation.js delegationWait). */
        function queueWaitText({ wait, batch }) {
          const key = {
            dependencies: 'queueWaitDependencies', merge: 'queueWaitMerge', worker: batch === true ? 'queueWaitBatch' : 'queueWaitWorker',
            rework: 'queueWaitRework', earlier: 'queueWaitEarlier',
          }[wait?.kind] ?? 'queueWaitSlot'
          return t(key).replace('{ids}', (wait?.ids ?? []).join(', ')).replace('{group}', wait?.group ?? '')
        }

        /** #127: how far the check after a merge is, or what it waits for (lib/engine-merge-check.js mergeCheckView). */
        function mergeCheckText(check) {
          const key = check.waiting === 'dependencies' ? 'mergeCheckDependencies' : check.waiting === 'uncommitted' ? 'mergeCheckUncommitted' : check.waiting === 'approval' ? 'mergeCheckApproval' : 'mergeCheckRunning'
          const files = (check.files ?? []).map(file => (check.waiting === 'dependencies' ? file.split(/[\\/]/).pop() : file))
          const text = t(key).replace('{groups}', firstOf(check.groups ?? [])).replace('{features}', firstOf(check.features ?? [])).replace('{files}', firstOf(files)).replace('{commands}', firstOf(check.commands ?? []))
          return key === 'mergeCheckRunning' && check.total > 0 ? `${text} · ${check.done ?? 0}/${check.total}` : text
        }

        /** #126: the delegations in line, each with what it waits for; a person takes one out of the line or moves it to the front. */
        function QueueCard({ chain, onAct, busy }) {
          const queue = Array.isArray(chain.delegationQueue) ? chain.delegationQueue : []
          if (queue.length === 0) return null
          const over = ['done', 'failed'].includes(chain.status)
          return h('div', { className: 'rp-section' },
            h('div', { className: 'rp-section-title' }, h('span', {}, t('queueTitle')), h('span', { className: 'rp-count' }, String(queue.length)), h('span', { className: 'rp-aside' }, t('queueAside'))),
            queue.map(entry => h('div', { key: entry.id ?? String(entry.position), className: 'rp-notice' }, rpIcon('clock'),
              h('div', { className: 'rp-grow' }, `${t('queuePlace').replace('{n}', String(entry.position))}${entry.group ? ` · ${entry.group}` : ''} · ${(entry.features ?? []).join(', ')} · ${queueWaitText(entry)}`),
              over || typeof entry.id !== 'string' ? null : h(RpConfirmButton, { key: 'unqueue', label: t('queueUnqueue'), confirmLabel: t('confirm'), disabled: busy === true, onConfirm: () => { void onAct('relay/changeQueue', { chainId: chain.chainId, id: entry.id }) } }),
              over || typeof entry.id !== 'string' || !(entry.position > 1) ? null : h('button', { key: 'first', type: 'button', className: 'rp-btn rp-btn-secondary rp-btn-sm', disabled: busy === true, onClick: () => { void onAct('relay/changeQueue', { chainId: chain.chainId, id: entry.id, first: true }) } }, t('queueFirst')),
            )),
          )
        }

        /**
         * Groups of a launched cluster that still wait for a dependency.
         * Without this they would vanish from the panel between the launch
         * and the moment the Host opens their session.
         */
        function WaitingGroupsCard({ chain, detail, onAct, busy }) {
          const plan = detail.launchPlan ?? null
          const results = Array.isArray(plan?.results) ? plan.results : []
          if (results.length === 0) return null
          const groups = Array.isArray(plan.groups) ? plan.groups : []
          const features = Array.isArray(detail.features) ? detail.features : []
          const caps = rpCaps(chain, detail)
          return h('div', { className: 'rp-group-grid' },
            results.map((result) => {
              const group = groups.find(candidate => candidate.id === result.id)
              const groupFeatures = Array.isArray(group?.features) ? group.features : []
              const taken = groupFeatures.length > 0 && groupFeatures.every(id => {
                const feature = features.find(entry => entry.id === id)
                return feature !== undefined && (feature.passes === true || (typeof feature.assignedSessionId === 'string' && feature.assignedSessionId.length > 0))
              })
              const worktree = group?.isolation === 'worktree'
              const merged = result.merge?.status === 'merged'
              return h('div', { key: result.id, className: `rp-group-card${result.waiting === true ? ' rp-waiting' : ''}` },
                h('div', { className: 'rp-gc-head' },
                  h('span', { className: 'rp-gc-id' }, result.id),
                  result.waiting === true
                    ? rpPill(t('rpWaiting'), 'amber')
                    : result.launched === true
                      ? rpPill(shortId(result.sessionId ?? '') || t('rpSessionRunning'), 'blue')
                      : rpPill(String(result.reason ?? t('rpFailed')), 'red'),
                ),
                h('div', { className: 'rp-gc-title' }, group?.title ?? result.id),
                h('div', { className: 'rp-gc-iso' },
                  h('span', { className: 'rp-hint' }, worktree ? t('launchWorktreeNote') : t('launchSharedNote')),
                  merged ? rpPill(t('mergedLabel'), 'green') : null,
                  result.merge?.status === 'conflict'
                    ? rpPill(`${t('rpMergeConflict')}: ${(result.merge.files ?? []).join(', ')}`, 'red')
                    : null,
                ),
                // X09: a wait for a session place or a commit is said in the panel's language; the engine's English reason is not shown for it.
                typeof result.reason === 'string' && result.reason.length > 0 && result.launched !== true
                  && !(result.waiting === true && (result.waitsForSlot === true || result.waitsForClean === true))
                  ? h('div', { className: 'rp-hint', style: { marginTop: '6px' } }, result.reason)
                  : null,
                result.waiting === true
                  ? h('div', { className: 'rp-gc-dep' }, rpIcon('clock', 'sm'), h('span', {}, (result.waitsFor ?? []).length > 0
                    ? `${t('launchWaitsFor')} ${result.waitsFor.join(', ')}`
                    : result.waitsForSlot === true
                      ? t('waitSlot')
                      : result.waitsForClean === true
                        ? t(result.duringVerify === true ? 'waitVerify' : 'waitClean').replace('{files}', (result.files ?? []).slice(0, 5).join(', '))
                        : t('waitSpace')))
                  : null,
                h('div', { className: 'rp-gc-feats' }, groupFeatures.map(id => {
                  const feature = features.find(entry => entry.id === id)
                  return h('div', { key: id, className: 'rp-gf-row' },
                    h('span', { className: 'rp-gf-fid' }, id),
                    h('span', { className: 'rp-gf-title' }, feature?.title ?? ''),
                    feature?.passes === true ? rpIcon('check', 'sm') : null)
                })),
                (() => {
                  const left = (Array.isArray(chain.delegationQueue) ? chain.delegationQueue : []).filter(entry => entry.batch === true && entry.group === result.id).length
                  return left === 0 ? null : h('div', { className: 'rp-hint' }, t('queueBatchesLeft').replace('{n}', String(left)))
                })(),
                (() => {
                  const actions = []
                  if (worktree && result.launched === true && !merged && typeof onAct === 'function') {
                    actions.push(h(RpConfirmButton, { key: 'merge', label: t('mergeGroup'), confirmLabel: t('confirm'), disabled: busy === true || caps.canMergeGroups[result.id] !== true, title: rpGroupBlockedReason(chain, detail, result, caps, 'merge'), onConfirm: () => { void onAct('relay/mergeGroup', { chainId: chain.chainId, groupId: result.id }) } }))
                  }
                  if (result.launched === false && result.waiting !== true && !taken && typeof onAct === 'function') {
                    actions.push(h('button', { key: 'relaunch', type: 'button', className: 'rp-btn rp-btn-secondary rp-btn-sm', disabled: busy === true || caps.canRelaunchGroups[result.id] !== true, title: rpGroupBlockedReason(chain, detail, result, caps, 'relaunch'), onClick: () => { void onAct('relay/relaunchGroup', { chainId: chain.chainId, groupId: result.id }) } }, t('relaunchGroup')))
                  }
                  if (worktree && result.launched === true && !merged && typeof onAct === 'function') {
                    actions.push(h(CandidateControl, { key: 'candidate', chain, result, onAct, busy }))
                  }
                  return actions.length === 0
                    ? null
                    : h('div', { className: 'rp-card-foot' }, h('div', { className: 'rp-card-actions' }, actions))
                })(),
              )
            }),
          )
        }

        /**
         * Paused worktree group candidate commit: preview first, then commit
         * with the digest, which also verifies the approved commands.
         */
        function CandidateControl({ chain, result, onAct, busy }) {
          const [preview, setPreview] = useState(null)
          const [working, setWorking] = useState(false)
          const [receipt, setReceipt] = useState(null)
          const existing = result.candidateReceipt ?? receipt
          if (chain.status !== 'paused' || result.merge?.status === 'merged') return null
          if (existing?.commit && existing.verification === '已批准的命令通过') {
            return h('div', { className: 'rp-card-actions' },
              rpPill(`commit ${String(existing.commit).slice(0, 10)}`, 'green'),
              h('span', { className: 'rp-hint' }, String(existing.verification)),
            )
          }
          const run = async (expected) => {
            setWorking(true)
            try {
              const outcome = await onAct('relay/groupCandidate', {
                chainId: chain.chainId,
                groupId: result.id,
                ...(expected === undefined ? {} : { expected }),
              })
              if (outcome?.ok === true && expected === undefined) setPreview(outcome.value ?? null)
              else if (outcome?.ok === true) {
                setPreview(null)
                if (outcome.value?.commit) setReceipt(outcome.value)
              }
            } finally {
              setWorking(false)
            }
          }
          return h(React.Fragment, {},
            existing?.commit
              ? h('div', { className: 'rp-card-actions' },
                rpPill(`commit ${String(existing.commit).slice(0, 10)}`, 'amber'),
                h('span', { className: 'rp-hint rp-amber-text' }, String(existing.verification ?? '')),
              )
              : null,
            preview === null
              ? h('button', {
                type: 'button',
                className: 'rp-btn rp-btn-secondary rp-btn-sm',
                disabled: busy === true || working,
                onClick: () => { void run() },
              }, existing?.commit ? t('groupCandidateAgain') : t('groupCandidatePreview'))
              : h('div', { className: 'rp-card-actions' },
                rpPill(`${(preview.files ?? []).length} files · ${String(preview.digest ?? '').slice(0, 10)}`, 'gray'),
                h(RpConfirmButton, { label: t('groupCandidateCommit'), confirmLabel: t('confirm'), disabled: busy === true || working, onConfirm: () => { void run(preview.digest) } }),
              ),
          )
        }

        /**
         * A blocker's human actions: pick one of the offered options, send the
         * user's own words, or clear it with an optional note.
         */
        function BlockerActions({ chainId, sessionId, blocker, busy, onAct, targetSessionId = null }) {
          const [note, setNote] = useState('')
          const [words, setWords] = useState('')
          if (blocker === null || blocker === undefined) return null
          const options = Array.isArray(blocker.options) ? blocker.options : []
          const recommend = blocker.recommend !== null && typeof blocker.recommend === 'object' ? blocker.recommend : null
          const recIndex = recommend === null ? -1 : (Number.isInteger(recommend.index) ? recommend.index : Number.isInteger(recommend.option) ? recommend.option - 1 : -1)
          const userWords = typeof blocker.userWords === 'string' && blocker.userWords.trim().length > 0
          const optionLabel = (option) => {
            if (typeof option === 'string') return option
            const label = typeof option?.label === 'string' ? option.label : ''
            if (option?.does && typeof option.does === 'object') {
              if (typeof option.does.acceptCoverage === 'string') return `${label}（${t('acceptCoverage')} ${option.does.acceptCoverage}）`
              if (typeof option.does.waiveVerifyFull === 'string') return `${label}（${t('waiverButton')}：${option.does.waiveVerifyFull}）`
            }
            return label
          }
          // `sessionId` names the blocker's owner (a worker session, or null for
          // the chain itself); `target` is the session the human's words go to.
          const owner = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null
          const target = owner ?? targetSessionId ?? null
          if (userWords) {
            return h('div', { className: 'relay-blocker-actions' },
              h('div', { className: 'relay-text is-warn' }, t('sayWordsHint')),
              h('form', {
                className: 'relay-finish',
                onSubmit: (event) => {
                  event.preventDefault()
                  if (words.trim().length > 0) void onAct('relay/sayToSession', { chainId, sessionId: owner, text: words.trim(), seen: blockerSeen(blocker), target })
                },
              },
                h('input', {
                  className: 'relay-input',
                  value: words,
                  placeholder: t('sayWordsPlaceholder'),
                  'aria-label': t('sayWordsPlaceholder'),
                  onChange: event => setWords(event.target.value),
                }),
                h('button', { type: 'submit', className: 'relay-btn is-primary', disabled: busy || words.trim().length === 0 }, t('sayWords')),
              ),
            )
          }
          if (options.length > 0) {
            return h('div', { className: 'relay-blocker-actions' },
              h('div', { className: 'relay-actions' }, options.map((option, index) => h('button', {
                key: `option-${index}`,
                type: 'button',
                className: `relay-btn is-small${index === recIndex ? ' is-primary' : ''}`,
                disabled: busy,
                title: index === recIndex ? `${t('recommended')}: ${recommend.why ?? ''}` : undefined,
                onClick: () => { void onAct('relay/answerBlocker', { chainId, sessionId: owner, choice: index, seen: blockerSeen(blocker) }) },
              }, `${t('answerOption')} ${index + 1}: ${optionLabel(option)}${index === recIndex ? `（${t('recommended')}）` : ''}`))),
              recommend !== null ? h('div', { className: 'relay-text' }, `${t('recommended')}：${recommend.why ?? ''}`) : null,
            )
          }
          return h('form', {
            className: 'relay-finish',
            onSubmit: (event) => {
              event.preventDefault()
              void onAct('relay/clearBlocker', { chainId, ...(owner === null ? {} : { sessionId: owner }), seen: blockerSeen(blocker), note: note.trim() })
            },
          },
            owner === null
              ? h('input', {
                className: 'relay-input',
                value: note,
                placeholder: t('clearBlockerNote'),
                'aria-label': t('clearBlockerNote'),
                onChange: event => setNote(event.target.value),
              })
              : null,
            h('button', { type: 'submit', className: 'relay-btn is-small', disabled: busy }, owner === null ? t('clearBlockerSend') : t('clearBlocker')),
          )
        }

        function ContinuityCard({ detail }) {
          const notes = detail.continuity
          const gaps = detail.evidenceGaps
          if ((notes === null || notes === undefined) && (gaps === null || gaps === undefined)) return null
          const rows = notes === null || notes === undefined
            ? []
            : [
              [t('continuityCorrections'), notes.corrections],
              [t('continuityDecisions'), notes.decisions],
              [t('continuityRisks'), notes.risks],
              [t('continuityNext'), notes.next],
            ].filter(([, value]) => typeof value === 'string' && value.trim().length > 0)
          const passed = gaps?.passed ?? 0
          const total = gaps?.total ?? 0
          const hasGaps = typeof gaps === 'object' && gaps !== null && passed > 0
          return h('section', { className: 'rp-continuity-body' },
            h(CardTitle, { sub: notes?.revision !== undefined ? `revision ${notes.revision}` : undefined }, t('continuityTitle')),
            rows.length === 0
              ? h('p', { className: 'relay-text' }, t('continuityNone'))
              : h('dl', { className: 'relay-facts' }, rows.flatMap(([label, value]) => [h('dt', { key: `${label}-k` }, label), h('dd', { key: `${label}-v` }, h('span', { className: 'relay-text' }, value))])),
            hasGaps
              ? h('p', { className: 'relay-text' },
                `${t('evidenceGapsTitle')}: ${t('evidenceGapsSummary')
                  .replace('{passed}', String(gaps.passed))
                  .replace('{total}', String(total))
                  .replace('{limited}', String(gaps.limited?.count ?? 0))
                  .replace('{missing}', String(gaps.missingEvidence?.count ?? 0))
                  .replace('{unchecked}', String(gaps.withoutSuccessfulRun?.count ?? 0))}`)
              : null,
          )
        }

        /**
         * Last view seen per session.
         * The tab body unmounts when the user switches tabs, so without this
         * every revisit would flash the loading state before the same data
         * came back. Cached data renders first, then the poll confirms it.
         */
        const sessionViewCache = new Map()

        /**
         * Load one session's place in its chain.
         * `undefined` until the first answer arrives, `null` when the session
         * is in no chain.
         */
        function useSessionView(sessionId) {
          const key = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null
          // F18: the view and its error belong to the session they were read for. A reused component that switches
          // sessionId shows the new session's own cache (or the loading state), never the previous session's data.
          const [stored, setStored] = useState(() => ({ sessionId: key, view: sessionViewCache.get(key ?? sessionId) }))
          const [errorState, setErrorState] = useState(() => ({ sessionId: key, error: null }))
          const [reloads, setReloads] = useState(0)
          useEffect(() => {
            if (key === null) {
              setStored(previous => (previous.sessionId === null && previous.view === null ? previous : { sessionId: null, view: null }))
              setErrorState(previous => (previous.sessionId === null && previous.error === null ? previous : { sessionId: null, error: null }))
              return undefined
            }
            let live = true
            // A different session reuses this component; show that session's
            // own cache instead of the previous session's data.
            const cached = sessionViewCache.get(key)
            setStored(previous => (previous.sessionId === key && previous.view === cached ? previous : { sessionId: key, view: cached }))
            setErrorState(previous => (previous.sessionId === key && previous.error === null ? previous : { sessionId: key, error: null }))
            loadThresholds()
            const load = () => {
              rpRead('relay/sessionView', { sessionId: key })
                .then((value) => {
                  if (!live) return
                  const next = value ?? null
                  sessionViewCache.set(key, next)
                  setStored(previous => (previous.sessionId === key && previous.view === next ? previous : { sessionId: key, view: next }))
                  setErrorState(previous => (previous.sessionId === key && previous.error === null ? previous : { sessionId: key, error: null }))
                })
                .catch((failure) => { if (live) setErrorState({ sessionId: key, error: messageOf(failure) }) })
            }
            const stop = rpSubscribe(load)
            return () => { live = false; stop() }
          }, [key, reloads])
          const view = stored.sessionId === key ? stored.view : (key === null ? null : sessionViewCache.get(key))
          const error = errorState.sessionId === key ? errorState.error : null
          return { view, error, reload: () => setReloads(current => current + 1) }
        }

        /* ───────── the single conversation tab: this session's place, features and downstream sessions ───────── */

        /* Session tab: follows DSH's conversation-view contract and theme tokens:
           the root extends under the composer, its own scroll area keeps clear of
           the composer height, 20px horizontal inset, 4/6/8/12/16px rhythm, host
           type scale and surfaces. */
        const RELAY_SESSION_CSS = `
.relay-session-root { isolation: isolate; container: relay-session / inline-size; display: flex; flex-direction: column; box-sizing: border-box; width: 100%; z-index: 1; flex: 1 1 0; min-height: 0; margin-block: 1px calc(-1 * var(--dsh-composer-height, 152px)); overflow: hidden; background: transparent; color: var(--dsw-alias-label-primary); font: var(--dsw-font-xxs-12); -webkit-font-smoothing: antialiased; }
.relay-session-root, .relay-session-root * { box-sizing: border-box; }
.relay-session-root :where(button) { font: inherit; }
.relay-session-scroll { flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; padding: 12px 20px calc(var(--dsh-composer-height, 152px) + 16px); overscroll-behavior-y: none; scrollbar-width: thin; scrollbar-color: var(--dsw-alias-border-l3) transparent; }
.relay-session-content { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.relay-session-root .rp-card { margin: 0; background: var(--dsw-alias-bg-layer-2); border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); }
.relay-session-root .rp-grow { flex: 1; min-width: 0; overflow-wrap: anywhere; }

/* Icons: fixed boxes, centred in their own line box so they never ride high. */
.relay-session-root .rp-ico { width: 16px; height: 16px; flex: none; }
.relay-session-root .rp-ico.rp-sm { width: 14px; height: 14px; }

/* Status tags: DSH Tag geometry (11/17, 1px 8px, pill radius) with state tints. */
.relay-session-root .rp-pill, .relay-session-root .rp-status-pill, .relay-session-root .rp-tag { display: inline-flex; align-items: center; gap: 4px; padding: 1px 8px; border-radius: 999px; font: var(--dsw-font-xxxs-strong-11); font-weight: 500; line-height: 17px; white-space: nowrap; }
.relay-session-root .rp-pill.rp-blue, .relay-session-root .rp-status-pill.rp-run, .relay-session-root .rp-tag.rp-violet { color: var(--dsw-alias-state-business-primary); background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, transparent); }
.relay-session-root .rp-pill.rp-green, .relay-session-root .rp-status-pill.rp-done { color: var(--dsw-alias-state-success-primary); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent); }
.relay-session-root .rp-pill.rp-amber, .relay-session-root .rp-status-pill.rp-act { color: var(--dsw-alias-state-warn-primary); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent); }
.relay-session-root .rp-pill.rp-red, .relay-session-root .rp-status-pill.rp-fail { color: var(--dsw-alias-state-error-primary); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); }
.relay-session-root .rp-pill.rp-gray, .relay-session-root .rp-status-pill.rp-pause, .relay-session-root .rp-tag.rp-neutral { color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-module-platform); }
.relay-session-root .rp-session-count { display: inline-flex; align-items: center; height: 18px; padding: 0 6px; border-radius: 999px; background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-secondary); font: var(--dsw-font-xxxs-strong-11); font-variant-numeric: tabular-nums; white-space: nowrap; }
.relay-session-root .rp-session-dot { display: inline-block; flex: none; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.relay-session-root .rp-session-dot-live { animation: relay-session-pulse 1.8s ease-in-out infinite; }

/* Compact buttons: DSH Button sm metrics (28px high, 12/18, 8px radius, hairline outline). */
.relay-session-root .rp-btn { display: inline-flex; align-items: center; justify-content: center; gap: 4px; height: 28px; padding: 0 10px; border: 0.5px solid transparent; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-primary); font: var(--dsw-font-xxs-strong-12); font-weight: 500; line-height: 18px; white-space: nowrap; cursor: pointer; transition: background-color 120ms var(--ds-ease-in-out), box-shadow 120ms var(--ds-ease-in-out); }
.relay-session-root .rp-btn-secondary { box-shadow: inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsw-alias-border-l3); }
.relay-session-root .rp-btn:active { background: var(--dsw-alias-interactive-bg-active); }
.relay-session-root .rp-btn:focus-visible, .relay-session-root .rp-link-btn:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.relay-session-root .rp-link-btn { margin: 0; padding: 0; border: 0; background: none; color: var(--dsw-alias-state-business-primary); font: var(--dsw-font-xxs-strong-12); font-weight: 500; cursor: pointer; }
@media (hover: hover) {
  .relay-session-root .rp-btn-secondary:hover { background: var(--dsw-alias-interactive-bg-hover); }
  .relay-session-root .rp-link-btn:hover { text-decoration: underline; }
}

/* Notices: 18px line box, 16px icon centred on the first line (1px top offset). */
.relay-session-root .rp-notice { display: flex; align-items: flex-start; gap: 8px; padding: 8px 10px; border-radius: var(--dsw-radius-sm); font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-secondary); }
.relay-session-root .rp-notice > .rp-ico { margin-top: 1px; }
.relay-session-root .rp-notice.rp-red { color: var(--dsw-alias-state-error-primary); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); }
.relay-session-root .rp-notice.rp-amber { color: var(--dsw-alias-state-warn-primary); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent); }

/* Progress bars: 4px hairlines on the host surface tokens. */
.relay-session-root .rp-ws-bar { position: relative; display: block; flex: 1 1 160px; min-width: 80px; height: 4px; border-radius: 999px; background: color-mix(in srgb, var(--dsw-alias-label-tertiary) 20%, transparent); overflow: hidden; }
.relay-session-root .rp-ws-bar > i { display: block; height: 100%; border-radius: 999px; background: var(--dsw-alias-state-business-primary); transition: width 180ms var(--ds-ease-in-out); }
.relay-session-root .rp-ws-bar.rp-done > i { background: var(--dsw-alias-state-success-primary); }
.relay-session-root .rp-ws-bar.rp-warn > i { background: var(--dsw-alias-state-warn-primary); }
.relay-session-root .rp-ws-bar.rp-fail > i { background: var(--dsw-alias-state-error-primary); }
.relay-session-root .rp-ws-bar.rp-muted > i { background: var(--dsw-alias-label-tertiary); }

/* Chain header */
.rp-session-chain { padding: 12px 16px; }
.rp-session-chain-head { display: flex; align-items: flex-start; gap: 12px; }
.rp-session-chain-main { flex: 1; min-width: 0; }
.rp-session-chain-tags { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 6px; margin-bottom: 6px; }
.rp-session-chain-title { margin: 0; font: var(--dsw-font-s-strong-14); font-weight: 500; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.rp-session-chain-objective { margin: 2px 0 0; font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rp-session-chain-head > .rp-btn { flex: none; }
.rp-session-progress { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; margin-top: 10px; }
.rp-session-progress-text { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 2px 8px; flex: none; font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-tertiary); white-space: nowrap; font-variant-numeric: tabular-nums; }
.rp-session-progress-text b { color: var(--dsw-alias-label-secondary); font-weight: 500; }

/* Cards and this-session block */
.rp-session-card { padding: 12px 16px; }
.rp-session-card-head { display: flex; align-items: center; gap: 8px; min-width: 0; margin-bottom: 8px; }
.rp-session-card-title { margin: 0; font: var(--dsw-font-xs-strong-13); font-weight: 500; color: var(--dsw-alias-label-primary); }
.rp-session-card-note { margin: 0 0 8px; font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-tertiary); }
.rp-session-pills { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 6px; }
.rp-session-context { display: flex; flex-direction: column; gap: 6px; margin-top: 10px; padding-top: 10px; border-top: 0.5px solid var(--dsw-alias-border-l1); }
.rp-session-context-row { display: flex; align-items: center; gap: 8px; min-width: 0; }
.rp-session-k { flex: none; font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-tertiary); white-space: nowrap; }
.rp-session-v { flex: none; min-width: 34px; text-align: right; font: var(--dsw-font-xxs-strong-12); font-weight: 500; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
.rp-session-gauge { flex: 1 1 80px; min-width: 60px; }
.rp-session-meta { display: flex; flex-wrap: wrap; gap: 2px 10px; font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
.rp-session-relation { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; margin-top: 8px; padding-top: 8px; border-top: 0.5px solid var(--dsw-alias-border-l1); }
.rp-session-rel-id { display: inline-flex; align-items: center; height: 20px; padding: 0 6px; border-radius: var(--dsw-radius-xs); background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-secondary); font: 11px/14px var(--ds-font-family-code); }
.rp-session-relation > .rp-btn { margin-left: auto; }
.rp-session-goal-section { min-width: 0; margin-top: 10px; padding-top: 10px; border-top: 0.5px solid var(--dsw-alias-border-l1); }
.rp-session-goal-block { min-width: 0; }
.rp-session-subhead { margin: 0 0 6px; font: var(--dsw-font-xxs-strong-12); font-weight: 500; color: var(--dsw-alias-label-tertiary); }
.rp-session-muted { font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-tertiary); }
.rp-session-goal-bar { display: block; flex: none; width: 100%; height: 3px; margin-top: 6px; }
.rp-session-goal-note { margin-top: 8px; padding: 6px 8px; }

/* Owned features: 20px first line, 16px icon box centred on that line. */
.rp-session-feature-bar { display: block; flex: none; width: 100%; height: 4px; margin-bottom: 8px; }
.rp-session-feature-list { display: flex; flex-direction: column; margin: 0; padding: 0; list-style: none; }
.rp-session-feature { display: flex; align-items: flex-start; gap: 8px; padding: 8px 0; border-top: 0.5px solid var(--dsw-alias-border-l1); }
.rp-session-feature:first-child { padding-top: 0; border-top: none; }
.rp-session-feature:last-child { padding-bottom: 0; }
.rp-session-feature-check { display: inline-flex; align-items: center; justify-content: center; flex: none; width: 16px; height: 20px; color: var(--dsw-alias-label-tertiary); }
.rp-session-feature-check .rp-ico { width: 14px; height: 14px; }
.rp-session-feature-check.is-done { color: var(--dsw-alias-state-success-primary); }
.rp-session-feature-main { flex: 1; min-width: 0; }
.rp-session-feature-title { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 6px; margin: 0; font: var(--dsw-font-xs-13); line-height: 20px; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.rp-session-feature.is-done .rp-session-feature-title { color: var(--dsw-alias-label-secondary); }
.rp-session-feature-title .rp-fid, .rp-session-child-feature .rp-fid { flex: none; font: 11px/17px var(--ds-font-family-code); color: var(--dsw-alias-label-tertiary); white-space: nowrap; }
.rp-session-feature-tags { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 4px; }
.rp-session-proof { display: flex; align-items: baseline; gap: 6px; min-width: 0; margin-top: 2px; font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-tertiary); }
.rp-session-proof-k { flex: none; }
.rp-session-proof code { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 0; border: none; background: transparent; font: 12px/18px var(--ds-font-family-code); color: var(--dsw-alias-label-secondary); }
.rp-session-empty-line { padding: 2px 0 0; font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-tertiary); }

/* Downstream sessions */
.rp-session-downstream { margin-top: 4px; min-width: 0; }
.rp-session-downstream-head { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; margin: 0 0 8px; }
.rp-session-downstream-title { margin: 0; display: inline-flex; align-items: center; gap: 6px; font: var(--dsw-font-xs-strong-13); font-weight: 500; color: var(--dsw-alias-label-primary); }
.rp-session-downstream-summary { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 6px; margin-left: auto; }
.rp-session-cluster-note { margin: 0 0 8px; font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-tertiary); }
.rp-session-children-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 12px; align-items: start; }
.rp-session-child { display: flex; flex-direction: column; gap: 8px; min-width: 0; padding: 12px 14px; }
.rp-session-child-head { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 6px; min-width: 0; }
.rp-session-child-id { margin-right: 2px; font: 12px/18px var(--ds-font-family-code); font-weight: 500; color: var(--dsw-alias-label-primary); }
.rp-session-child-open { margin-left: auto; }
.rp-session-child-context { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
.rp-session-child-context .rp-ws-bar { flex: 1 1 80px; min-width: 60px; height: 3px; }
.rp-session-child-context .rp-session-v { min-width: 0; }
.rp-session-child-features { min-width: 0; }
.rp-session-child-feature-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 4px; font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-tertiary); }
.rp-session-child-feature-list { display: flex; flex-direction: column; gap: 2px; margin: 0; padding: 0; list-style: none; }
.rp-session-child-feature { display: flex; align-items: baseline; gap: 6px; min-width: 0; font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-secondary); }
.rp-session-child-feature-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rp-session-child-feature.is-done .rp-session-child-feature-title, .rp-session-child-feature.is-done .rp-fid { color: var(--dsw-alias-label-tertiary); }
.rp-session-child .rp-session-goal-bar { height: 3px; margin-top: 6px; }
.rp-session-child .rp-session-goal-note { margin-top: 6px; padding: 6px 8px; }
.rp-session-retired { margin-top: 4px; }
.rp-session-retired > summary { width: fit-content; padding: 2px 0; font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-tertiary); cursor: pointer; user-select: none; }
@media (hover: hover) { .rp-session-retired > summary:hover { color: var(--dsw-alias-label-secondary); } }
.rp-session-retired .rp-session-children-grid { margin-top: 8px; opacity: .72; }
.rp-session-downstream-empty { margin-top: 4px; padding: 0; border: none; background: transparent; }
.rp-session-downstream-empty b { display: block; margin-bottom: 2px; font: var(--dsw-font-xxs-strong-12); font-weight: 500; color: var(--dsw-alias-label-secondary); }
.rp-session-downstream-empty span { display: block; font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-tertiary); }

/* Loading, error, empty and deleted states */
.rp-session-state { padding: 16px; }
.rp-session-state-row { display: flex; align-items: flex-start; gap: 12px; }
.rp-session-state-ico { display: grid; place-items: center; flex: none; width: 32px; height: 32px; margin-top: 4px; border-radius: var(--dsw-radius-sm); background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, transparent); color: var(--dsw-alias-state-business-primary); }
.rp-session-state-body { flex: 1; min-width: 0; }
.rp-session-state-title { margin: 0 0 2px; font: var(--dsw-font-s-strong-14); font-weight: 500; color: var(--dsw-alias-label-primary); }
.rp-session-state-text { margin: 0; font: var(--dsw-font-xxs-12); color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.rp-session-state-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
.rp-session-skeleton { display: flex; flex-direction: column; gap: 8px; }
.rp-session-sk { height: 12px; border-radius: var(--dsw-radius-xs); background: linear-gradient(90deg, var(--dsw-alias-bg-skeleton) 25%, var(--dsw-alias-border-l2) 50%, var(--dsw-alias-bg-skeleton) 75%); background-size: 200% 100%; animation: relay-session-sk 1.4s linear infinite; }
.rp-session-sk-title { width: 42%; height: 16px; }
.rp-session-sk-short { width: 62%; }
@keyframes relay-session-pulse { 0%, 100% { opacity: 1; } 50% { opacity: .45; } }
@keyframes relay-session-sk { from { background-position: 200% 0; } to { background-position: -200% 0; } }

@container relay-session (max-width: 720px) {
  .rp-session-children-grid { grid-template-columns: minmax(0, 1fr); }
}
@container relay-session (max-width: 640px) {
  .rp-session-chain-head { flex-direction: column; gap: 8px; }
  .rp-session-chain-head > .rp-btn { align-self: flex-start; }
  .rp-session-chain-objective { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; white-space: normal; }
  .rp-session-downstream-summary { margin-left: 0; }
}
@media (prefers-reduced-motion: reduce) {
  .relay-session-root, .relay-session-root *, .relay-session-root *::before, .relay-session-root *::after { animation: none !important; transition: none !important; }
}
`

        /** Frame of the conversation tab: DSH's conversation-view contract (extends under the composer, own scroll area, host tokens). */
        function sessionShell(...children) {
          return h('div', { className: 'relay-session-root rp-session-app' },
            h('style', { 'data-plugin': 'longtask-relay' }, RELAY_SESSION_CSS),
            h('div', { className: 'relay-session-scroll' },
              h('div', { className: 'relay-session-content' }, ...children)))
        }

        function sessionStatePill(state) {
          if (state === null || state === undefined) return null
          const tone = state === 'running' ? 'rp-blue' : state === 'idle' ? 'rp-green' : 'rp-gray'
          return h('span', { className: `rp-pill ${tone}` },
            h('span', { className: `rp-session-dot${state === 'running' ? ' rp-session-dot-live' : ''}`, 'aria-hidden': true }),
            label('state', state) || state)
        }

        function sessionGoalTone(phase) {
          if (phase === 'active') return 'rp-blue'
          if (phase === 'complete') return 'rp-green'
          if (phase === 'blocked') return 'rp-red'
          return 'rp-gray'
        }

        /** Goal phase, activation and round budget, shared by this session and its children. */
        function sessionGoalLine(goal, { held = false, pausedByRelay = false } = {}) {
          if (goal === null || goal === undefined) return null
          const activation = pausedByRelay && goal.phase === 'paused'
            ? t('goalPausedWithChain')
            : held ? t('goalHeld') : (goal.activation === 'armed' ? t('goalArmed') : t('goalDisarmed'))
          const started = Number.isFinite(goal.roundsStarted) ? goal.roundsStarted : 0
          const max = Number.isFinite(goal.maxGoalRounds) ? goal.maxGoalRounds : 0
          const ratio = max > 0 ? Math.max(0, Math.min(100, Math.round((started / max) * 100))) : 0
          return h('div', { className: 'rp-session-goal-block' },
            h('div', { className: 'rp-session-pills' },
              h('span', { className: `rp-pill ${sessionGoalTone(goal.phase)}` }, label('goal', goal.phase) || goal.phase || ''),
              h('span', { className: `rp-pill ${goal.activation === 'armed' ? 'rp-green' : 'rp-gray'}` }, activation),
              h('span', { className: 'rp-pill rp-gray' }, `${t('goalRounds')} ${started}/${max}`)),
            max > 0 ? h('div', { className: 'rp-ws-bar rp-session-goal-bar' }, h('i', { style: { width: `${ratio}%` } })) : null,
            typeof goal.blockedMessage === 'string' && goal.blockedMessage.length > 0
              ? h('div', { className: 'rp-notice rp-amber rp-session-goal-note' }, rpIcon('alert'), h('div', { className: 'rp-grow' }, goal.blockedMessage))
              : null)
        }

        /** One feature this session owns: pass state, partial-coverage note and a one-line proof. */
        function sessionFeatureRow(feature) {
          const pass = feature.passes === true
          const coverage = typeof feature.coverage === 'string' ? feature.coverage : null
          const partial = pass && coverage !== null && coverage !== 'full'
          // The engine's gate also requires the acceptance stamp; an acceptedBy written without acceptedAt is not accepted.
          const acceptedBy = coverageAccepted(feature) && (feature.acceptedBy === 'human' || feature.acceptedBy === 'review') ? feature.acceptedBy : null
          const acceptedTone = acceptedBy === 'human' ? 'green' : acceptedBy === 'review' ? 'blue' : 'amber'
          const proof = pass ? (typeof feature.evidence === 'string' ? feature.evidence : '') : (typeof feature.verify === 'string' ? feature.verify : '')
          const coverageText = acceptedBy !== null
            ? `${label('coverage', coverage)} · ${t(acceptedBy === 'human' ? 'acceptedByHuman' : 'acceptedByReview')}`
            : label('coverage', coverage)
          return h('li', { key: feature.id, className: `rp-session-feature${pass ? ' is-done' : ''}` },
            h('span', { className: `rp-session-feature-check${pass ? ' is-done' : ''}`, 'aria-hidden': true }, rpIcon(pass ? 'check' : 'circle', 'sm')),
            h('div', { className: 'rp-session-feature-main' },
              h('div', { className: 'rp-session-feature-title' },
                h('span', { className: 'rp-fid' }, feature.id),
                h('span', {}, feature.title || '')),
              partial ? h('div', { className: 'rp-session-feature-tags' }, rpPill(coverageText, acceptedTone)) : null,
              proof.trim() !== ''
                ? h('div', { className: 'rp-session-proof', title: proof },
                  h('span', { className: 'rp-session-proof-k' }, pass ? t('evidence') : t('verify')),
                  h('code', {}, proof.trim()))
                : null))
        }

        /** One child session card: identity, live state, context, owned features and goal. */
        function sessionChildCard(child, wait, { retired = false } = {}) {
          const state = stateOf(child) ?? 'idle'
          const owned = Array.isArray(child.featureList)
            ? child.featureList
            : (Array.isArray(child.features) ? child.features.map(id => ({ id, title: '', passes: false })) : [])
          const passed = Number.isFinite(child.featuresPassed) ? child.featuresPassed : owned.filter(feature => feature.passes === true).length
          const peak = Number.isFinite(child.peakRatio) ? child.peakRatio : 0
          const pressure = Number.isFinite(child.pressureRatio) ? child.pressureRatio : 0
          const reading = state === 'retired' ? peak : pressure
          const lines = linesOf(child)
          const tone = state === 'retired' || state === 'unloaded' ? 'rp-muted' : reading >= lines.handoff ? 'rp-fail' : reading >= lines.wrapup ? 'rp-warn' : ''
          const role = typeof child.role === 'string' ? label('role', child.role) : ''
          const waitKind = wait?.kind === 'approval' || wait?.kind === 'question' ? wait.kind : null
          return h('article', { key: child.sessionId, className: `rp-card rp-session-child${retired ? ' is-retired' : ''}` },
            h('div', { className: 'rp-session-child-head' },
              h('span', { className: 'rp-session-child-id', title: child.sessionId }, shortId(child.sessionId)),
              role !== '' ? h('span', { className: 'rp-pill rp-gray' }, role) : null,
              sessionStatePill(state),
              waitKind !== null
                ? h('span', { className: 'rp-pill rp-amber', title: typeof wait.title === 'string' ? wait.title : '' },
                  h('span', { className: 'rp-session-dot rp-session-dot-live', 'aria-hidden': true }),
                  waitKind === 'approval' ? t('sessionWaitApproval') : t('sessionWaitQuestion'))
                : null,
              child.planMode === true ? h('span', { className: 'rp-pill rp-amber' }, t('planModeChip')) : null,
              h('button', { type: 'button', className: 'rp-btn rp-btn-secondary rp-btn-sm rp-session-child-open', onClick: () => openSession(child.sessionId) }, t('openSession'))),
            state === 'unloaded'
              ? h('div', { className: 'rp-session-muted' }, t('unloadedNote'))
              : h('div', { className: 'rp-session-child-context' },
                h('span', { className: 'rp-session-k' }, state === 'retired' ? t('peak') : t('pressure')),
                h('div', { className: `rp-ws-bar ${tone}` }, h('i', { style: { width: `${pct(reading)}%` } })),
                h('span', { className: 'rp-session-v' }, `${pct(reading)}%`),
                state !== 'retired' && peak > 0 ? h('span', null, `${t('peak')} ${pct(peak)}%`) : null,
                Number.isFinite(child.compactions) && child.compactions > 0 ? h('span', null, `${t('compactions')} ${child.compactions}`) : null),
            owned.length > 0
              ? h('div', { className: 'rp-session-child-features' },
                h('div', { className: 'rp-session-child-feature-head' },
                  h('span', null, t('featuresLabel')),
                  h('span', { className: 'rp-session-count' }, `${passed}/${owned.length}`)),
                h('ul', { className: 'rp-session-child-feature-list' }, owned.map(feature => h('li', {
                  key: feature.id,
                  className: `rp-session-child-feature${feature.passes === true ? ' is-done' : ''}`,
                }, h('span', { className: 'rp-fid' }, feature.id), h('span', { className: 'rp-session-child-feature-title' }, feature.title || '')))))
              : null,
            child.goal !== null && child.goal !== undefined ? sessionGoalLine(child.goal) : null)
        }

        /** Session tab: where this session stands, what it owns, and the sessions it delegated to. */
        function SessionTab({ sessionId }) {
          const { view, error, reload } = useSessionView(sessionId)
          const decisions = usePendingDecisions()
          const retry = h('button', { type: 'button', className: 'rp-link-btn', onClick: reload }, t('refresh'))
          if (view === undefined) {
            return sessionShell(error !== null
              ? h('div', { className: 'rp-card rp-session-state' },
                h('div', { className: 'rp-notice rp-red', role: 'alert', style: { margin: 0 } },
                  rpIcon('alert'), h('div', { className: 'rp-grow' }, `${t('failed')} · ${error}`), retry))
              : h('div', { className: 'rp-card rp-session-state' },
                h('div', { className: 'rp-session-skeleton', role: 'status', 'aria-label': t('loading') },
                  h('div', { className: 'rp-session-sk rp-session-sk-title' }),
                  h('div', { className: 'rp-session-sk' }),
                  h('div', { className: 'rp-session-sk rp-session-sk-short' }))))
          }
          if (view !== null && view.deleted !== undefined) {
            const deleted = view.deleted
            const title = typeof deleted.title === 'string' && deleted.title.length > 0 ? deleted.title : deleted.chainId
            const body = t('deletedChainBody').replace('{title}', title).replace('{when}', stamp(deleted.deletedAt))
            return sessionShell(h('div', { className: 'rp-card rp-session-state' },
              h('div', { className: 'rp-session-state-row' },
                h('span', { className: 'rp-session-state-ico', 'aria-hidden': true }, rpIcon('trash')),
                h('div', { className: 'rp-session-state-body' },
                  h('h2', { className: 'rp-session-state-title' }, t('deletedChainTitle')),
                  h('p', { className: 'rp-session-state-text' }, body),
                  h('div', { className: 'rp-session-state-actions' }, rpBtn(t('openPanel'), openRelayPanel, 'rp-btn-secondary rp-btn-sm'))))))
          }
          if (view === null || view.chain === null || view.chain === undefined) {
            return sessionShell(h('div', { className: 'rp-card rp-session-state' },
              h('div', { className: 'rp-session-state-row' },
                h('span', { className: 'rp-session-state-ico', 'aria-hidden': true }, rpIcon('logo')),
                h('div', { className: 'rp-session-state-body' },
                  h('h2', { className: 'rp-session-state-title' }, t('noChainTitle')),
                  h('p', { className: 'rp-session-state-text' }, t('noChainBody')),
                  h('div', { className: 'rp-session-state-actions' }, rpBtn(t('openPanel'), openRelayPanel, 'rp-btn-secondary rp-btn-sm'))))))
          }

          const chain = view.chain
          const self = view.self ?? {}
          const parent = view.parent ?? null
          const delegated = parent !== null && parent !== undefined
          const features = delegated
            ? (Array.isArray(view.assignedFeatures) ? view.assignedFeatures : [])
            : (Array.isArray(view.mainlineFeatures)
              ? view.mainlineFeatures
              : (Array.isArray(view.openFeatures) ? view.openFeatures : []))
          const passedFeatures = features.filter(feature => feature.passes === true).length
          const state = stateOf(self)
          const currentId = chain.currentSessionId
          const isCurrent = currentId === sessionId
          const handedOver = !delegated && state === 'retired' && typeof currentId === 'string' && !isCurrent
          const goal = self.goal ?? null
          const held = isCurrent && view.head?.goalHeld === true
          const pausedByRelay = isCurrent && view.head?.goalPausedByRelay === true
          const chainTotal = Number.isFinite(chain.featuresTotal) ? chain.featuresTotal : 0
          const chainDone = Number.isFinite(chain.featuresDone) ? chain.featuresDone : 0
          const chainPct = chainTotal > 0 ? Math.max(0, Math.min(100, Math.round((chainDone / chainTotal) * 100))) : 0
          const chainTone = chain.status === 'done' ? 'done'
            : chain.status === 'failed' ? 'fail'
              : chain.status === 'paused' ? ((chain.blocker !== null && chain.blocker !== undefined) || chain.pausedBy === 'review-failed' || chain.pausedBy === 'handoff-limit' ? 'act' : 'pause')
                : chain.status === 'awaiting_acceptance' ? 'act' : 'run'
          const chainBarTone = chain.status === 'done' ? 'rp-done' : chain.status === 'failed' ? 'rp-fail' : (chain.status === 'paused' && chain.blocker !== null && chain.blocker !== undefined) ? 'rp-warn' : ''
          const phase = phaseOf(chain)
          const conflicts = Array.isArray(chain.conflicts) ? chain.conflicts : []
          const jobsRunning = chain.jobs !== null && chain.jobs !== undefined && Number.isFinite(chain.jobs.running) ? chain.jobs.running : 0
          const featureDone = passedFeatures
          const featureTotal = features.length
          const featurePct = featureTotal > 0 ? Math.round((featureDone / featureTotal) * 100) : 0

          // Pending approvals/questions by session: children waiting for the human sort first and get a clear pill.
          const waitingBySession = new Map()
          for (const decision of Array.isArray(decisions) ? decisions : []) {
            const sid = decision?.sessionId
            if (typeof sid !== 'string' || sid.length === 0) continue
            const prior = waitingBySession.get(sid)
            if (prior === undefined || decision.kind === 'approval') waitingBySession.set(sid, decision)
          }
          const children = Array.isArray(view.children) ? view.children : []
          const childState = child => stateOf(child) ?? 'idle'
          const rank = child => {
            if (waitingBySession.has(child.sessionId)) return 0
            const stateName = childState(child)
            return stateName === 'running' ? 1 : stateName === 'idle' ? 2 : stateName === 'unloaded' ? 3 : 4
          }
          const liveChildren = children.filter(child => childState(child) !== 'retired').sort((a, b) => rank(a) - rank(b) || (a.index ?? 0) - (b.index ?? 0))
          const retiredChildren = children.filter(child => childState(child) === 'retired').sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
          const waitingCount = liveChildren.filter(child => waitingBySession.has(child.sessionId)).length
          const runningCount = liveChildren.filter(child => !waitingBySession.has(child.sessionId) && childState(child) === 'running').length
          const idleCount = liveChildren.filter(child => !waitingBySession.has(child.sessionId) && childState(child) === 'idle').length
          const unloadedCount = liveChildren.filter(child => !waitingBySession.has(child.sessionId) && childState(child) === 'unloaded').length
          const inherited = chain.mode === 'cluster' && isCurrent && children.some(child => typeof child.parentSessionId === 'string' && child.parentSessionId !== sessionId)

          const tags = [
            h('span', { key: 'status', className: `rp-status-pill rp-${chainTone}` }, label('status', chain.status) || chain.status || ''),
            h('span', { key: 'mode', className: `rp-tag ${chain.mode === 'cluster' ? 'rp-violet' : 'rp-neutral'}` }, chain.mode === 'cluster' ? t('modeCluster') : t('modeRelay')),
          ]
          if (phase !== null) tags.push(h('span', { key: 'phase', className: 'rp-pill rp-amber', title: chain.handoffWaiting?.reason }, t(phase)))
          if (view.head?.planMode === true) tags.push(h('span', { key: 'plan-mode', className: 'rp-pill rp-amber' }, t('planModeChip')))
          if (chain.stall !== null && chain.stall !== undefined) {
            tags.push(h('span', { key: 'stall', className: 'rp-pill rp-amber', title: t('stallNote').replace('{n}', String(chain.stall.minutes ?? '?')) }, t('stallChip').replace('{n}', String(chain.stall.minutes ?? '?'))))
          }
          if (jobsRunning > 0) {
            tags.push(h('span', { key: 'jobs', className: 'rp-pill rp-blue', title: t('jobNote').replace('{labels}', Array.isArray(chain.jobs.labels) ? chain.jobs.labels.join('\n') : '') }, t('jobChip').replace('{n}', String(jobsRunning))))
          }
          if (conflicts.length > 0) {
            const first = conflicts[0]
            tags.push(h('span', {
              key: 'conflicts', className: 'rp-pill rp-amber',
              title: t('conflictNote').replace('{title}', String(first.title ?? first.chainId ?? '')).replace('{paths}', Array.isArray(first.paths) ? first.paths.join(', ') : ''),
            }, conflicts.length === 1 ? t('conflictChip') : `${t('conflictChip')} +${conflicts.length - 1}`))
          }
          if (chain.blocker !== null && chain.blocker !== undefined) {
            tags.push(h('span', { key: 'blocker', className: `rp-pill ${chain.blocker.kind === 'external' ? 'rp-red' : 'rp-amber'}`, title: typeof chain.blocker.action === 'string' ? chain.blocker.action : '' }, label('blocker', chain.blocker.kind) || chain.blocker.kind || ''))
          }

          const header = h('section', { className: 'rp-card rp-session-chain', 'aria-label': chain.title || chain.chainId },
            h('div', { className: 'rp-session-chain-head' },
              h('div', { className: 'rp-session-chain-main' },
                h('div', { className: 'rp-session-chain-tags' }, ...tags),
                h('h1', { className: 'rp-session-chain-title' }, chain.title || chain.chainId),
                typeof chain.objective === 'string' && chain.objective.length > 0
                  ? h('p', { className: 'rp-session-chain-objective', title: chain.objective }, chain.objective)
                  : null),
              rpBtn(t('viewInPanel'), () => showChainInPanel(chain.chainId), 'rp-btn-secondary rp-btn-sm')),
            h('div', { className: 'rp-session-progress' },
              h('div', { className: `rp-ws-bar ${chainBarTone}` }, h('i', { style: { width: `${chainPct}%` } })),
              h('div', { className: 'rp-session-progress-text' },
                h('span', null, `${t('featuresLabel')} `, h('b', null, `${chainDone}/${chainTotal}`)),
                h('span', null, `${t('statHandoffs')} `, h('b', null, `${chain.handoffCount ?? 0}/${chain.maxHandoffs ?? 0}`)))))

          const retired = state === 'retired'
          const reading = retired ? (Number.isFinite(self.peakRatio) ? self.peakRatio : 0) : (Number.isFinite(self.pressureRatio) ? self.pressureRatio : 0)
          const peak = Number.isFinite(self.peakRatio) ? self.peakRatio : 0
          const lines = linesOf(self)
          const gaugeTone = state === 'unloaded' || retired ? 'rp-muted' : reading >= lines.handoff ? 'rp-fail' : reading >= lines.wrapup ? 'rp-warn' : ''
          const selfParts = [
            h('span', { key: 'position', className: `rp-pill ${delegated ? 'rp-blue' : 'rp-gray'}` }, delegated ? t('posChild') : t('posMainline')),
            typeof self.role === 'string' && label('role', self.role) !== '' ? h('span', { key: 'role', className: 'rp-pill rp-gray' }, label('role', self.role)) : null,
            isCurrent ? h('span', { key: 'current', className: 'rp-pill rp-amber' }, t('posCurrent')) : null,
            self.planMode === true ? h('span', { key: 'plan-mode', className: 'rp-pill rp-amber' }, t('planModeChip')) : null,
            retired && typeof self.retireReason === 'string' && self.retireReason.length > 0 ? h('span', { key: 'retire', className: 'rp-pill rp-gray', title: self.retireReason }, label('reason', self.retireReason) || self.retireReason) : null,
          ].filter(Boolean)
          const selfCard = h('section', { className: 'rp-card rp-session-card', 'aria-label': t('sessionPositionTitle') },
            h('div', { className: 'rp-session-card-head' },
              h('h2', { className: 'rp-session-card-title' }, t('sessionPositionTitle')),
              sessionStatePill(state)),
            h('div', { className: 'rp-session-pills' }, ...selfParts),
            state !== null
              ? h('div', { className: 'rp-session-context' },
                state === 'unloaded'
                  ? h('div', { className: 'rp-session-muted' }, t('unloadedNote'))
                  : h('div', { className: 'rp-session-context-row' },
                    h('span', { className: 'rp-session-k' }, retired ? t('peak') : t('pressure')),
                    h('div', { className: `rp-ws-bar rp-session-gauge ${gaugeTone}` }, h('i', { style: { width: `${pct(reading)}%` } })),
                    h('span', { className: 'rp-session-v' }, `${pct(reading)}%`)),
                state !== 'unloaded' && !retired && (peak > reading || (Number.isFinite(self.compactions) && self.compactions > 0))
                  ? h('div', { className: 'rp-session-meta' },
                    peak > reading ? h('span', null, `${t('peak')} ${pct(peak)}%`) : null,
                    Number.isFinite(self.compactions) && self.compactions > 0 ? h('span', null, `${t('compactions')} ${self.compactions}`) : null)
                  : null,
                delegated
                  ? h('div', { className: 'rp-session-relation' },
                    h('span', { className: 'rp-session-k' }, t('parentTitle')),
                    h('span', { className: 'rp-session-rel-id', title: parent.sessionId }, shortId(parent.sessionId)),
                    stateOf(parent) !== null ? sessionStatePill(stateOf(parent)) : null,
                    h('button', { type: 'button', className: 'rp-btn rp-btn-secondary rp-btn-sm', onClick: () => openSession(parent.sessionId) }, t('open')))
                  : null,
                handedOver
                  ? h('div', { className: 'rp-session-relation' },
                    h('span', { className: 'rp-session-k' }, t('posSuccessor')),
                    h('span', { className: 'rp-session-rel-id', title: currentId }, shortId(currentId)),
                    h('button', { type: 'button', className: 'rp-btn rp-btn-secondary rp-btn-sm', onClick: () => openSession(currentId) }, t('open')))
                  : null)
              : null,
            h('div', { className: 'rp-session-goal-section' },
              h('div', { className: 'rp-session-subhead' }, t('goalTitle')),
              goal === null ? h('div', { className: 'rp-session-muted' }, t('noGoal')) : sessionGoalLine(goal, { held, pausedByRelay })))

          const featureTone = featureTotal > 0 && featureDone === featureTotal ? 'rp-done' : ''
          const featuresCard = h('section', { className: 'rp-card rp-session-card', 'aria-label': delegated ? t('assignedTitle') : t('mainlineTitle') },
            h('div', { className: 'rp-session-card-head' },
              h('h2', { className: 'rp-session-card-title' }, delegated ? t('assignedTitle') : t('mainlineTitle')),
              h('span', { className: 'rp-session-count' }, `${featureDone}/${featureTotal}`)),
            delegated ? null : h('p', { className: 'rp-session-card-note' }, t('mainlineNote')),
            h('div', { className: `rp-ws-bar rp-session-feature-bar ${featureTone}` }, h('i', { style: { width: `${featurePct}%` } })),
            featureTotal === 0
              ? h('div', { className: 'rp-session-empty-line' }, t('sessionNoFeatures'))
              : h('ul', { className: 'rp-session-feature-list' }, features.map(sessionFeatureRow)))

          let downstream = null
          if (children.length > 0) {
            const summary = []
            if (waitingCount > 0) summary.push(h('span', { key: 'waiting', className: 'rp-pill rp-amber' }, t('sessionWaitingYou').replace('{n}', String(waitingCount))))
            if (runningCount > 0) summary.push(h('span', { key: 'running', className: 'rp-pill rp-blue' }, `${t('statRunning')} ${runningCount}`))
            if (idleCount > 0) summary.push(h('span', { key: 'idle', className: 'rp-pill rp-gray' }, `${label('state', 'idle') || 'idle'} ${idleCount}`))
            if (unloadedCount > 0) summary.push(h('span', { key: 'unloaded', className: 'rp-pill rp-gray' }, `${label('state', 'unloaded') || 'unloaded'} ${unloadedCount}`))
            downstream = h('section', { className: 'rp-session-downstream', 'aria-label': t('sessionDownstreamTitle') },
              h('div', { className: 'rp-session-downstream-head' },
                h('h2', { className: 'rp-session-downstream-title' }, t('sessionDownstreamTitle'), h('span', { className: 'rp-session-count' }, String(children.length))),
                summary.length > 0 ? h('div', { className: 'rp-session-downstream-summary' }, ...summary) : null),
              inherited ? h('p', { className: 'rp-session-cluster-note' }, t('childrenClusterNote')) : null,
              h('div', { className: 'rp-session-children-grid' },
                liveChildren.map(child => sessionChildCard(child, waitingBySession.get(child.sessionId)))),
              retiredChildren.length > 0
                ? h('details', { className: 'rp-session-retired' },
                  h('summary', null, t('sessionRetiredGroup').replace('{n}', String(retiredChildren.length))),
                  h('div', { className: 'rp-session-children-grid' },
                    retiredChildren.map(child => sessionChildCard(child, waitingBySession.get(child.sessionId), { retired: true }))))
                : null)
          } else if (!delegated) {
            downstream = h('section', { className: 'rp-session-downstream-empty', 'aria-label': t('sessionDownstreamTitle') },
              h('b', null, t('noChildrenTitle')),
              h('span', null, isCurrent ? t('noChildrenBody') : t('noChildrenNotCurrent')))
          }

          const failure = error !== null
            ? h('div', { className: 'rp-notice rp-red rp-session-notice', role: 'alert' },
              rpIcon('alert'), h('div', { className: 'rp-grow' }, `${t('failed')} · ${error}`), retry)
            : null

          return sessionShell(
            failure,
            header,
            selfCard,
            featuresCard,
            downstream,
          )
        }

        /**
         * Launch bar above the composer of the planning chain's head.
         * The panel stays the place to regroup features; this bar starts the
         * plan on record without leaving the conversation. It is a human
         * action only: no tool reaches `launchCluster`.
         */
        function ClusterLaunchDock({ sessionId, session }) {
          const id = typeof sessionId === 'string' && sessionId.length > 0
            ? sessionId
            : (typeof session?.sessionId === 'string' ? session.sessionId : null)
          const { view } = useSessionView(id)
          const chain = view?.chain ?? null
          const pending = chain !== null && chain.status === 'planning' && chain.launchPending === true
            && chain.currentSessionId === id
          const [detail, setDetail] = useState(null)
          const [checked, setChecked] = useState(null)
          const [armed, setArmed] = useState(false)
          const [busy, setBusy] = useState(false)
          const [actionError, setActionError] = useState(null)
          // P41: previewCluster is not revisioned; a ticket makes an older poll answer unable to overwrite a newer one.
          const previewSeq = useRef(0)
          // P46: a response from an earlier session/chain must not write into the reused dock instance.
          const liveRef = useRef({ mounted: true, sessionId: id, chainId: null })
          liveRef.current.sessionId = id
          liveRef.current.chainId = chain?.chainId ?? null
          // What the last launch did. Kept until the session view stops calling
          // the chain planning, so the bar reports the outcome instead of
          // offering the launch again.
          const [outcome, setOutcome] = useState(null)
          const finished = outcome !== null && chain !== null && outcome.chainId === chain.chainId
          useEffect(() => {
            const stale = outcome !== null && chain !== null && outcome.chainId !== chain.chainId
            if (!pending || stale) {
              setDetail(null)
              setChecked(null)
              setArmed(false)
              setBusy(false)
              setActionError(null)
              if (outcome !== null) setOutcome(null)
              return undefined
            }
            // A finished launch stops the reads: the chain is active now, and
            // re-reading it would draw the bar again before the session view
            // catches up.
            if (outcome !== null) return undefined
            liveRef.current.mounted = true
            let live = true
            setDetail(null)
            setChecked(null)
            setArmed(false)
            setBusy(false)
            setActionError(null)
            // Two independent reads: a failed check must not hide the bar, it only
            // disables the start button until the next poll.
            const load = () => {
              rpRead('relay/chainDetail', { chainId: chain.chainId })
                .then((next) => { if (live) setDetail(next ?? null) })
                .catch(() => { /* the next poll retries */ })
              const previewTicket = ++previewSeq.current
              rpRead('relay/previewCluster', { chainId: chain.chainId })
                .then((preview) => { if (live && previewTicket === previewSeq.current) setChecked(preview ?? {}) })
                .catch(() => { if (live && previewTicket === previewSeq.current) setChecked({ failed: true }) })
            }
            const stop = rpSubscribe(load)
            return () => { live = false; liveRef.current.mounted = false; stop() }
          }, [pending, chain?.chainId, outcome])
          useEffect(() => {
            if (!armed) return undefined
            const timer = setTimeout(() => setArmed(false), 8000)
            return () => clearTimeout(timer)
          }, [armed])
          if (!pending || detail === null) return null
          const groups = Array.isArray(detail.launchPlan?.groups) ? detail.launchPlan.groups : []
          if (groups.length === 0) return null
          const featureCount = groups.reduce((sum, group) => sum + (Array.isArray(group.features) ? group.features.length : 0), 0)
          const shared = groups.filter(group => group.isolation === 'shared').length
          const worktree = groups.length - shared
          const issues = finished ? [] : (Array.isArray(checked?.issues) ? checked.issues : [])
          const conflicts = finished ? [] : launchConflictRows(checked)
          const groupName = index => groups[index]?.title ?? ''
          const checkFailed = !finished && checked?.failed === true
          const launchable = !busy && checked !== null && !checkFailed && issues.length === 0
          const askText = shared > 0 ? t('launchDockConfirm').replace('{n}', String(shared)) : t('launchConfirmAsk')
          const results = finished ? outcome.results : []
          const launched = results.filter(result => result.launched === true)
          const failed = results.filter(result => result.launched !== true && result.waiting !== true)
          const waiting = results.filter(result => result.waiting === true)
          const launchLabel = busy ? t('launchStarting') : (shared > 0 ? `${t('launchGo')} ${shared} ${t('launchSessions')}` : t('launchGo'))
          const start = () => {
            const started = { sessionId: id, chainId: chain.chainId }
            const isCurrent = () => liveRef.current.mounted && liveRef.current.sessionId === started.sessionId && liveRef.current.chainId === started.chainId
            setArmed(false)
            setBusy(true)
            setActionError(null)
            // F18: send the groups as the bar drew them, in the same shape inbox.js / feishu-actions.js use.
            const seen = JSON.stringify(groups.map(group => group.features ?? []))
            call('relay/launchCluster', { chainId: chain.chainId, seen })
              .then((result) => {
                if (isCurrent()) setOutcome({ chainId: started.chainId, results: Array.isArray(result?.results) ? result.results : [] })
              })
              .catch((failure) => {
                if (!isCurrent()) return
                const why = messageOf(failure)
                // The stored plan moved after the bar drew its groups: read detail and preview again and say so.
                if (/launch plan\b.*changed since it was shown/.test(why)) {
                  setActionError(t('launchPlanChanged'))
                  setChecked(null)
                  rpRead('relay/chainDetail', { chainId: chain.chainId }, { share: false })
                    .then((next) => { if (isCurrent()) setDetail(next ?? null) })
                    .catch(() => { /* the poll retries */ })
                  const previewTicket = ++previewSeq.current
                  rpRead('relay/previewCluster', { chainId: chain.chainId }, { share: false })
                    .then((preview) => { if (isCurrent() && previewTicket === previewSeq.current) setChecked(preview ?? {}) })
                    .catch(() => { if (isCurrent() && previewTicket === previewSeq.current) setChecked({ failed: true }) })
                  return
                }
                setActionError(why)
              })
              .finally(() => { if (isCurrent()) setBusy(false) })
          }
          return h('section', {
            className: 'relay-launch-dock',
            role: 'region',
            'aria-label': t('launchDockTitle'),
            onKeyDown: (event) => {
              if (event.key === 'Escape' && armed) {
                event.stopPropagation()
                setArmed(false)
              }
            },
          },
            h('style', { 'data-plugin': 'longtask-relay' }, CSS),
            h('div', { className: 'relay-launch-dock-row' },
              h('div', { className: 'relay-launch-dock-main' },
                h('div', { className: 'relay-launch-dock-title' },
                  h('span', {}, t('launchDockTitle')),
                  h('span', { className: 'relay-chip is-human' }, `${groups.length} ${t('launchGroupsUnit')}`),
                  h('span', { className: 'relay-tag' }, `${featureCount} ${t('launchFeaturesUnit')} · ${shared} ${t('launchSessions')}`),
                ),
                h('div', { className: 'relay-launch-dock-groups' },
                  groups.map(group => h('span', { key: group.id, className: 'relay-chip' }, `${group.title} · ${group.features.length}`)),
                ),
              ),
              h('div', { className: 'relay-launch-dock-actions' },
                finished
                  ? h('span', { className: 'relay-tag' }, t('launchDone').replace('{n}', String(launched.length)))
                  : armed
                    ? h(React.Fragment, {},
                      h('span', { className: 'relay-launch-ask', 'aria-live': 'polite' }, askText),
                      h('button', {
                        type: 'button',
                        className: 'relay-btn is-cta',
                        autoFocus: true,
                        disabled: busy || !launchable,
                        onClick: start,
                      }, busy ? t('launchStarting') : t('launchConfirm')),
                      h('button', { type: 'button', className: 'relay-btn', disabled: busy, onClick: () => setArmed(false) }, t('cancel')))
                    : h(React.Fragment, {},
                      h('button', {
                        type: 'button',
                        className: 'relay-btn is-cta',
                        disabled: !launchable,
                        title: issues.length > 0 ? launchIssueText(issues[0], groupName) : (checkFailed ? t('launchCheckFailed') : undefined),
                        onClick: () => setArmed(true),
                      }, launchLabel),
                      h('button', { type: 'button', className: 'relay-btn', onClick: () => showChainInPanel(chain.chainId) }, t('launchDockAdjust')))),
            ),
            // The notes explain the plan, so they take the full width instead of
            // wrapping inside the column the launch buttons leave over.
            worktree > 0
              ? h('div', { className: 'relay-launch-dock-note' }, `${worktree} ${t('launchGroupsUnit')} · ${t('launchWorktreeNote')}`)
              : null,
            h('div', { className: 'relay-launch-dock-note' }, t('launchDockNote')),
            finished
              ? h(React.Fragment, {},
                failed.length === 0
                  ? null
                  : h('div', { className: 'relay-blocker is-external' },
                    h('span', { className: 'relay-blocker-kind' }, t('launchFailedGroups')),
                    h('span', { className: 'relay-blocker-text' }, `${failed.map(result => result.id).join(', ')}${typeof failed[0].reason === 'string' && failed[0].reason.length > 0 ? ` — ${failed[0].reason}` : ''}`),
                  ),
                waiting.length === 0
                  ? null
                  : h('div', { className: 'relay-blocker is-code' },
                    h('span', { className: 'relay-blocker-kind' }, t('launchWaitingTitle')),
                    h('span', { className: 'relay-blocker-text' }, waiting.map(result => `${result.id} (${(result.waitsFor ?? []).join(', ')})`).join(', ')),
                  ))
              : h(React.Fragment, {},
                checkFailed
                  ? h('div', { className: 'relay-blocker is-code' }, h('span', { className: 'relay-blocker-text' }, t('launchCheckFailed')))
                  : null,
                issues.map((issue, index) => h('div', { key: `issue:${index}`, className: 'relay-blocker is-external' },
                  h('span', { className: 'relay-blocker-kind' }, t('launchRefused')),
                  h('span', { className: 'relay-blocker-text' }, launchIssueText(issue, groupName)),
                )),
                conflicts.map(conflict => h('div', { key: conflict.key, className: 'relay-blocker is-code' },
                  h('span', { className: 'relay-blocker-kind' }, t(conflict.kind)),
                  h('span', { className: 'relay-blocker-text' }, conflict.text),
                )),
                actionError === null ? null : h('div', { className: 'relay-error', role: 'alert' }, `${t('actionFailed')}: ${actionError}`)),
          )
        }

        /**
         * The DSH-native equivalent of the Codex status line: a compact strip
         * above the composer showing the current session's chain progress,
         * handoff count, context pressure and token usage. It is read-only and
         * never wakes a chain.
         */
        function RelayStatusDock({ sessionId, session }) {
          const id = typeof sessionId === 'string' && sessionId.length > 0
            ? sessionId
            : (typeof session?.sessionId === 'string' ? session.sessionId : null)
          const { view } = useSessionView(id)
          const chain = view?.chain ?? null
          if (chain === null) return null
          const self = view.self ?? (Array.isArray(view.sessions) ? view.sessions.find(entry => entry.sessionId === id) : null)
          const pressure = self?.pressureRatio
          const totalTokens = chain.tokens ?? 0
          const parts = [
            `${t('featuresLabel')} ${chain.featuresDone ?? 0}/${chain.featuresTotal ?? 0}`,
            `${t('statHandoffs')} ${chain.handoffCount ?? 0}/${chain.maxHandoffs ?? 0}`,
          ]
          if (typeof pressure === 'number') parts.push(`${t('pressure')} ${pct(pressure)}%`)
          if (totalTokens > 0) parts.push(`${t('tokensLabel')} ${kilo(totalTokens)}`)
          return h('section', {
            className: 'relay-launch-dock',
            role: 'region',
            'aria-label': t('panel'),
          },
            h('style', { 'data-plugin': 'longtask-relay' }, CSS),
            h('div', { className: 'relay-launch-dock-row' },
              h('div', { className: 'relay-launch-dock-main' },
                h('span', { className: `relay-status is-${chain.status}` }, label('status', chain.status)),
                h('span', { className: 'relay-launch-dock-title' }, chain.title || chain.chainId),
                h('span', { className: 'relay-tag' }, parts.join(` ${t('sep')} `)),
              ),
              h('button', {
                type: 'button',
                className: 'relay-btn is-small',
                onClick: () => showChainInPanel(chain.chainId),
              }, t('statusDockOpen')),
            ),
            chain.status === 'done'
              ? h('div', { className: 'relay-launch-dock-note' }, t(chain.review?.acceptedBy === 'human' ? 'statusDockDone' : 'statusDockDoneNoHuman').replace('{n}', String(chain.featuresDone ?? 0)))
              : null,
          )
        }

        /** Last config payload, so the plugin page does not flash its form. */
        const configCache = { value: null, editable: false, revision: null }

        /** The context window split by the two ratios being edited. */
        function ZoneBar({ wrapup, handoff }) {
          const low = Math.max(0, Math.min(1, wrapup))
          const high = Math.max(low, Math.min(1, handoff))
          return h('div', {},
            h('div', { className: 'relay-zones', 'aria-hidden': true },
              h('div', { className: 'relay-zone is-work', style: { width: `${low * 100}%` } }, t('zoneWork')),
              h('div', { className: 'relay-zone is-wrapup', style: { width: `${(high - low) * 100}%` } }, t('zoneWrapup')),
              h('div', { className: 'relay-zone is-handoff', style: { width: `${(1 - high) * 100}%` } }, t('zoneHandoff')),
            ),
            h('div', { className: 'relay-zone-scale' },
              h('span', {}, '0%'),
              h('span', {}, `${t('zoneWrapup')} ${pct(low)}%${t('sep')}${t('zoneHandoff')} ${pct(high)}%`),
              h('span', {}, '100%'),
            ),
          )
        }

        /** The masked marker relay/getConfig returns for a stored credential. */
        const CONFIG_SECRET_SET = '(set)'
        /** A list field (verifyPassEnv) as the text its input shows. */
        const configText = value => (Array.isArray(value) ? value.join(' ') : value ?? '')
        /** P64: what the page read back, with the keys the person edited since `shown` was drawn kept over it. */
        function keepEdits(edited, shown, next) {
          if (edited === null || shown === null) return next
          const keys = Object.keys(edited).filter(key => JSON.stringify(edited[key]) !== JSON.stringify(shown[key]))
          return keys.length === 0 ? next : { ...next, ...Object.fromEntries(keys.map(key => [key, edited[key]])) }
        }
        /** Every editable field, in display order. */
        const CONFIG_FIELDS = CONFIG_GROUPS.flatMap(group => group.fields)

        /** One field's client-side problem in the reader's language, or null. */
        const configFieldIssue = (field, value) => {
          if (field.kind === 'number' || field.kind === 'int') {
            if (value === '' || value === undefined || value === null) return t('cfgErrRequired')
            if (typeof value !== 'number' || !Number.isFinite(value)) return t('cfgErrNumber')
            if (field.kind === 'int' && !Number.isInteger(value)) return t('cfgErrInt')
            // Ratios: the Host accepts any share strictly between 0 and 1.
            if (field.ratio === true) return value > 0 && value < 1 ? null : t('cfgErrRatio')
            if (field.min !== undefined && field.max !== undefined && (value < field.min || value > field.max)) {
              return t('cfgErrRange').replace('{min}', String(field.min)).replace('{max}', String(field.max))
            }
            if (field.min !== undefined && value < field.min) return t('cfgErrMin').replace('{min}', String(field.min))
            if (field.max !== undefined && value > field.max) return t('cfgErrMax').replace('{max}', String(field.max))
            return null
          }
          if (field.kind === 'text') {
            const text = typeof value === 'string' ? value : ''
            if (field.required === true && text.trim() === '') return t('cfgErrRequired')
            if (field.key === 'truthDir' && text.trim() !== '' && (/^([A-Za-z]:|[\\/])/.test(text.trim()) || text.split(/[\\/]/).includes('..'))) return t('cfgErrTruthDir')
            if (field.key === 'reviewModel' && text.trim() !== '' && !/^[^\s/]+\/\S+(\s+\S+)?$/.test(text.trim())) return t('cfgErrReviewModel')
            if (field.key === 'notifyWebhook' && text !== '' && text !== CONFIG_SECRET_SET && !/^https?:\/\/\S+$/.test(text)) return t('cfgErrUrl')
          }
          return null
        }

        /** All field problems for one candidate config, including the cross-field rules. */
        const configIssuesOf = (config) => {
          const issues = {}
          if (config === null || config === undefined) return issues
          for (const field of CONFIG_FIELDS) {
            const issue = configFieldIssue(field, config[field.key])
            if (issue !== null) issues[field.key] = issue
          }
          const wrapup = config.wrapupRatio
          const handoff = config.handoffRatio
          if (issues.wrapupRatio === undefined && issues.handoffRatio === undefined
            && typeof wrapup === 'number' && Number.isFinite(wrapup)
            && typeof handoff === 'number' && Number.isFinite(handoff) && wrapup >= handoff) {
            issues.wrapupRatio = t('ratioOrder')
            issues.handoffRatio = t('ratioOrder')
          }
          return issues
        }

        /** Keys whose value differs from the loaded baseline. */
        const configChangedKeys = (config, baseline) => {
          if (config === null || config === undefined || baseline === null || baseline === undefined) return []
          return CONFIG_FIELDS
            .filter(field => JSON.stringify(config[field.key]) !== JSON.stringify(baseline[field.key]))
            .map(field => field.key)
        }

        /**
         * Shared configuration editor state for the Plugins page card and the
         * relay panel settings page: load, drafts for numeric inputs, inline
         * validation, discarding local edits and saving with the revision guard.
         */
        function useConfigEditor() {
          const [config, setConfig] = useState(() => configCache.value)
          const [baseline, setBaseline] = useState(() => configCache.value)
          const [drafts, setDrafts] = useState({})
          const [editable, setEditable] = useState(() => configCache.editable)
          const [error, setError] = useState(null)
          const [status, setStatus] = useState(null)
          const [loading, setLoading] = useState(() => configCache.value === null)
          const [busy, setBusy] = useState(false)
          const inFlight = useRef(false)

          const load = useCallback(async (keep = false) => {
            try {
              const value = await call('relay/getConfig')
              const next = value?.config ?? {}
              const shown = configCache.value
              configCache.value = next
              configCache.editable = value?.editable === true
              configCache.revision = typeof value?.revision === 'string' ? value.revision : null
              if (typeof next.wrapupRatio === 'number') thresholds.wrapup = next.wrapupRatio
              if (typeof next.handoffRatio === 'number') thresholds.handoff = next.handoffRatio
              setConfig(previous => (keep ? keepEdits(previous, shown, next) : next))
              setBaseline(next)
              if (!keep) setDrafts({})
              setEditable(configCache.editable)
              setError(null)
            } catch (failure) {
              setError(messageOf(failure))
            } finally {
              setLoading(false)
            }
          }, [])

          // Mount once: callers trigger a reload explicitly through `load`.
          useEffect(() => { void load(true) }, [load])

          const setField = useCallback((key, value) => {
            setStatus(null)
            setConfig(previous => ({ ...(previous ?? {}), [key]: value }))
          }, [])

          /** Numeric inputs keep their raw text while editing, so "0." or "0.50" survives a keystroke. */
          const setNumberField = useCallback((key, raw) => {
            setStatus(null)
            setDrafts(previous => ({ ...previous, [key]: raw }))
            const trimmed = raw.trim()
            // "0.4." is a number in progress: judge the digits already typed, keep the raw text on screen.
            const finished = trimmed.endsWith('.') ? trimmed.slice(0, -1) : trimmed
            const parsed = finished === '' ? '' : Number(finished)
            setConfig(previous => ({ ...(previous ?? {}), [key]: trimmed === '' ? '' : (Number.isFinite(parsed) ? parsed : raw) }))
          }, [])

          const discard = useCallback(() => {
            setStatus(null)
            setDrafts({})
            setConfig(baseline)
          }, [baseline])

          const save = useCallback(async () => {
            if (config === null || config === undefined || editable !== true) return false
            if (inFlight.current) return false
            const problems = configIssuesOf(config)
            if (Object.keys(problems).length > 0) {
              setStatus({ kind: 'error', text: Object.values(problems)[0] })
              return false
            }
            inFlight.current = true
            setBusy(true)
            setStatus(null)
            const cleaned = { ...config }
            for (const field of CONFIG_FIELDS) {
              const value = cleaned[field.key]
              if (field.kind === 'number' || field.kind === 'int') {
                if (typeof value !== 'number' || !Number.isFinite(value) || (field.kind === 'int' && !Number.isInteger(value))) delete cleaned[field.key]
              }
              if ((field.kind === 'text' || field.kind === 'select') && typeof value !== 'string') delete cleaned[field.key]
              if (field.kind === 'boolean' && typeof value !== 'boolean') delete cleaned[field.key]
              // A list (verifyPassEnv) is edited as text: names split by commas or spaces when it is saved.
              if (field.kind === 'list') {
                if (typeof value === 'string') cleaned[field.key] = value.split(/[\s,]+/).filter(Boolean)
                else if (!Array.isArray(value)) delete cleaned[field.key]
              }
            }
            try {
              const answer = await call('relay/saveConfig', { config: cleaned, ...(configCache.revision === null ? {} : { revision: configCache.revision }) })
              // M41: saved, with what the plugin warns about (a notify command that names %RELAY_NOTICE_TEXT%).
              const warnings = Array.isArray(answer?.warnings) ? answer.warnings : []
              setStatus(warnings.length === 0 ? { kind: 'ok', text: t('saved') } : { kind: 'error', text: [t('saved'), ...warnings].join('；') })
              await load()
              return true
            } catch (failure) {
              setStatus({ kind: 'error', text: messageOf(failure) })
              return false
            } finally {
              inFlight.current = false
              setBusy(false)
            }
          }, [config, editable, load])

          const dirty = config !== null && config !== undefined && JSON.stringify(config) !== JSON.stringify(baseline)
          const issues = configIssuesOf(config)
          return {
            config, baseline, drafts: drafts ?? {}, editable, error, status, loading, busy, dirty, issues,
            valid: Object.keys(issues).length === 0,
            setField, setNumberField, discard, save, load, setStatus,
          }
        }

        /** The plugin page's configuration card, registered in `plugins.bundle.config`. */
        function PluginConfigCard({ view, showUpdate = true }) {
          const editor = useConfigEditor()
          const [editingSecret, setEditingSecret] = useState(null)
          const { update, busy: updateBusy, note: updateNote, run: runUpdate } = usePluginUpdate()

          if (view !== 'page') return null

          const { config, baseline, editable, error, status, loading, busy, dirty, issues, valid } = editor
          const changed = new Set(configChangedKeys(config, baseline))
          const firstIssue = Object.values(issues)[0] ?? null

          const control = (field) => {
            const locked = !editable || busy
            const value = config[field.key]
            const issue = issues[field.key]
            if (field.kind === 'boolean') {
              return h('div', { className: 'relay-check-field' },
                h('input', {
                  id: `relay-field-${field.key}`,
                  className: 'relay-switch',
                  type: 'checkbox',
                  role: 'switch',
                  checked: config[field.key] === true,
                  disabled: locked,
                  onChange: event => editor.setField(field.key, event.target.checked),
                }))
            }
            if (field.kind === 'select') {
              return h('select', {
                id: `relay-field-${field.key}`,
                className: 'relay-input',
                value: typeof value === 'string' ? value : '',
                disabled: locked,
                onChange: event => editor.setField(field.key, event.target.value),
              }, field.options.map(option => h('option', { key: option.value, value: option.value }, t(`cfg_${field.key}_opt_${option.value}`))))
            }
            if (field.secret === true) {
              const stored = baseline === null || baseline === undefined ? undefined : baseline[field.key]
              const isSet = value === CONFIG_SECRET_SET
              const active = editingSecret === field.key || (typeof value === 'string' && value !== '' && value !== stored && value !== CONFIG_SECRET_SET)
              if (!active) {
                return h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                  h('span', { style: { fontSize: '12px', color: isSet ? 'var(--dsw-alias-state-success-primary, #22c55e)' : 'var(--dsw-alias-label-tertiary, #8a8f98)' } }, isSet ? t('rpSecretSet') : t('rpSecretNotSet')),
                  h('button', { type: 'button', className: 'relay-btn', disabled: locked, onClick: () => setEditingSecret(field.key) }, isSet ? t('rpSecretChange') : t('rpSecretSetAction')),
                  isSet ? h('button', { type: 'button', className: 'relay-btn is-danger', disabled: locked, onClick: () => { editor.setField(field.key, ''); setEditingSecret(null) } }, t('rpSecretClear')) : null)
              }
              return h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                h('input', {
                  id: `relay-field-${field.key}`,
                  className: 'relay-input',
                  type: 'password',
                  autoComplete: 'off',
                  value: value === CONFIG_SECRET_SET ? '' : (typeof value === 'string' ? value : ''),
                  placeholder: isSet ? t('rpSecretNewPlaceholder') : t('rpSecretSetPlaceholder'),
                  disabled: locked,
                  onChange: event => editor.setField(field.key, event.target.value === '' && stored === CONFIG_SECRET_SET ? CONFIG_SECRET_SET : event.target.value),
                }),
                h('button', { type: 'button', className: 'relay-btn', disabled: busy, onClick: () => { editor.setField(field.key, stored); setEditingSecret(null) } }, t('rpSecretCancel')))
            }
            const shown = Object.prototype.hasOwnProperty.call(editor.drafts, field.key) ? editor.drafts[field.key] : configText(value)
            return h('input', {
              id: `relay-field-${field.key}`,
              className: `relay-input${issue !== undefined ? ' is-invalid' : ''}`,
              type: 'text',
              inputMode: field.kind === 'int' ? 'numeric' : (field.kind === 'number' ? 'decimal' : undefined),
              autoComplete: 'off',
              value: shown,
              disabled: locked,
              'aria-invalid': issue !== undefined ? 'true' : undefined,
              onChange: event => field.kind === 'text' || field.kind === 'list' ? editor.setField(field.key, event.target.value) : editor.setNumberField(field.key, event.target.value),
            })
          }

          const body = (() => {
            if (loading && config === null) return h('div', { className: 'relay-config-note' }, t('loading'))
            if (error !== null) return h('div', { className: 'relay-error' }, `${t('failed')}: ${error}`)
            if (config === null) return null
            const wrapup = typeof config.wrapupRatio === 'number' ? config.wrapupRatio : 0
            const handoff = typeof config.handoffRatio === 'number' ? config.handoffRatio : 0
            return h('div', {},
              h(ZoneBar, { wrapup, handoff }),
              CONFIG_GROUPS.map(group => h('div', { key: group.id, className: 'relay-group' },
                h('div', { className: 'relay-group-title' }, t(`cfg_group_${group.id}_title`)),
                group.fields.map(field => h('div', { key: field.key, className: 'relay-field' },
                  h('label', { className: 'relay-field-label', htmlFor: `relay-field-${field.key}` },
                    h('span', { className: 'relay-field-name' },
                      t(`cfg_${field.key}_label`),
                      h('span', { className: 'relay-field-key' }, `${field.key}${changed.has(field.key) ? ' •' : ''}`),
                    ),
                    h('span', { className: 'relay-field-hint' }, t(`cfg_${field.key}_hint`)),
                  ),
                  control(field),
                )),
              )),
              h('div', { className: 'relay-config-actions' },
                h('button', { type: 'button', className: 'relay-btn is-primary', disabled: !editable || busy || !valid || !dirty, onClick: () => { void editor.save().then((ok) => { if (ok) setEditingSecret(null) }) } }, t('save')),
                h('button', { type: 'button', className: 'relay-btn', disabled: busy || !dirty, onClick: () => { setEditingSecret(null); editor.discard() } }, t('reset')),
                status !== null || firstIssue !== null
                  ? h('span', { className: `relay-config-status ${status === null || status.kind !== 'ok' ? 'is-error' : 'is-ok'}` }, status !== null ? status.text : firstIssue)
                  : null,
                status === null && !editable
                  ? h('span', { className: 'relay-config-status' }, t('readonlyHost'))
                  : null,
              ),
            )
          })()

          return h('div', { className: 'relay-config' },
            h('style', { 'data-plugin': 'longtask-relay' }, CSS),
            h('div', { className: 'relay-config-title' }, t('configTitle')),
            h('div', { className: 'relay-config-note' }, t('configNote')),
            showUpdate
              ? (update === null
                ? h('div', { className: 'relay-config-status' }, t('checkingUpdate'))
                : update.available
                  ? h('div', { className: 'relay-update' },
                    h('span', { className: 'relay-update-text' },
                      t('updateBanner')
                        .replace('{current}', update.currentVersion ?? '?')
                        .replace('{latest}', update.latestVersion ?? '?')),
                    updateNote === null ? null : h('span', { className: 'relay-version' }, updateNote),
                    h('button', {
                      type: 'button',
                      className: 'relay-btn is-primary',
                      disabled: updateBusy,
                      onClick: () => { void runUpdate() },
                    }, updateBusy ? t('updating') : t('updateNow').replace('{version}', update.latestVersion ?? '')),
                  )
                  : h('div', { className: 'relay-config-status' }, `v${update.currentVersion ?? PLUGIN_VERSION}`))
              : null,
            body,
          )
        }

        /**
         * Last panel payload, so reopening the panel renders before the poll.
         * `chains === null` means nothing has loaded yet.
         */
        const panelCache = { chains: null, deleted: null, detail: null, selectedId: null, details: {}, capacity: null, inbox: null, machine: null }

        /**
         * F16: refreshes carry a ticket; one older than what was last written writes neither the page nor the panel cache.
         * DSH #6 M4: not "only the newest one": with an answer slower than the 5 s poll none was the newest any more, and
         * the page stood still. A non-shared refresh holds an AbortController that the next non-shared refresh (or leaving
         * the panel) aborts. `trashAsked`: the refresh that asked for the trash list, until one as new has read it (L12).
         */
        const rpRefreshState = { seq: 0, written: 0, controller: null, view: 'overview', trashAsked: 0 }
        function rpRefreshAbort() {
          rpRefreshState.seq += 1
          rpRefreshState.written = rpRefreshState.seq
          if (rpRefreshState.controller !== null) {
            rpRefreshState.controller.abort()
            rpRefreshState.controller = null
          }
        }

        /** L21: why a plugin inside another project's git tree does not update, and how to update it instead. */
        const rpForeignNote = root => t('updateForeign').replace('{root}', () => root ?? '?')

        /** DSH #6 U1: the newer version does not run on this DSH. */
        const rpIncompatibleNote = value => t('updateIncompatible').replace('{version}', () => value.latestVersion ?? '?').replace('{requires}', () => value.incompatible.requires).replace('{runtime}', () => value.incompatible.runtimeVersion)

        /**
         * M45: pull the upstream commits and reload the plugin with one `setPluginEnabled(id, true)` (the Host reloads
         * the files of an entry enabled again; a disable first would leave the plugin off when the second call failed).
         * A reload that does not apply names the commit before the pull and the command that goes back to it.
         * @returns {Promise<{ note: string, reload: boolean }>} what to tell the person; reload: the page reloads.
         */
        async function rpApplyUpdate() {
          let result
          try {
            result = await call('relay/applyUpdate')
          } catch (failure) {
            return { note: t('updateFailedWhy').replace('{reason}', () => messageOf(failure)), reload: false }
          }
          if (result?.ok !== true) {
            if (result?.reason === 'dirty') return { note: t('updateDirty'), reload: false }
            if (result?.reason === 'foreign-repo') return { note: rpForeignNote(result.repoRoot), reload: false }
            if (result?.reason === 'incompatible') return { note: rpIncompatibleNote(result), reload: false }
            return { note: t('updateFailedWhy').replace('{reason}', () => result?.message ?? result?.reason ?? '?'), reload: false }
          }
          if (result.upToDate === true) return { note: t('updateUpToDate'), reload: false }
          const commit = typeof result.previousCommit === 'string' ? result.previousCommit.slice(0, 12) : '?'
          const back = (key, reason = '') => t(key).replace('{reason}', () => reason).replaceAll('{commit}', commit).replace('{root}', () => result.repoRoot ?? '.')
          if (typeof result.entryId !== 'string') return { note: back('updateManual'), reload: false }
          let change
          try {
            change = await call('pluginManager/setPluginEnabled', { id: result.entryId, enabled: true })
          } catch (failure) {
            return { note: back('updateReloadFailed', messageOf(failure)), reload: false }
          }
          if (change?.application === 'applied') return { note: t('updateDone'), reload: true }
          if (change?.application === 'restart-required') return { note: back('updateRestart'), reload: false }
          const why = change?.error === undefined ? String(change?.application ?? '?') : `${change.error.code}${change.error.diagnostic ? ` (${change.error.diagnostic})` : ''}`
          return { note: back('updateReloadFailed', why), reload: false }
        }

        /**
         * F16: one session-level answer for relay/checkUpdate. Mounting the panel, the settings card or the detail
         * action again reuses it for UPDATE_CHECK_TTL_MS instead of running `git fetch` each time; a failed check is
         * not cached, so the next mount tries again.
         */
        const UPDATE_CHECK_TTL_MS = 15 * 60 * 1000
        const updateCheck = { value: null, at: 0, pending: null }
        function rpCheckUpdate({ force = false } = {}) {
          if (!force && updateCheck.value !== null && Date.now() - updateCheck.at < UPDATE_CHECK_TTL_MS) return Promise.resolve(updateCheck.value)
          if (!force && updateCheck.pending !== null) return updateCheck.pending
          const pending = call('relay/checkUpdate').then((value) => {
            // DSH #6 L14: a check git could not make is an answer too, and no reason to wait before the next one.
            if (updateCheck.pending === pending && value?.reason !== 'git-error') {
              updateCheck.value = value
              updateCheck.at = Date.now()
            }
            return value
          })
          const clear = () => { if (updateCheck.pending === pending) updateCheck.pending = null }
          pending.then(clear, clear)
          updateCheck.pending = pending
          return pending
        }

        /**
         * Shared plugin self-update state: checks through the session cache, then applies a
         * fast-forward and reloads the plugin (rpApplyUpdate).
         * @param {boolean} [enabled] - false skips the git check entirely, so a
         *   detail action mounted on other plugins' pages does not fetch.
         */
        function usePluginUpdate(enabled = true) {
          const [update, setUpdate] = useState(null)
          const [busy, setBusy] = useState(false)
          const [note, setNote] = useState(null)
          useEffect(() => {
            if (!enabled) return undefined
            let live = true
            rpCheckUpdate()
              .then((value) => {
                if (!live) return
                setUpdate(value)
                if (value?.reason === 'foreign-repo') setNote(rpForeignNote(value.repoRoot))
                else if (value?.incompatible !== undefined) setNote(rpIncompatibleNote(value))
              })
              .catch(() => { /* an update check never breaks the panel */ })
            return () => { live = false }
          }, [enabled])
          const run = useCallback(async () => {
            setBusy(true)
            setNote(null)
            try {
              const { note: said, reload } = await rpApplyUpdate()
              setNote(said)
              if (reload) window.location.reload()
            } finally {
              setBusy(false)
            }
          }, [])
          return { update, busy, note, run }
        }

        /**
         * `plugins.detail.actions` entry: the update control at the head of this
         * bundle's detail page, beside the page's own switch and uninstall.
         * The page renders this list for every detail page, so a subject that is
         * not this bundle returns null before the git check even starts.
         */
        function UpdateAction({ subject }) {
          const mine = subject?.kind === 'bundle' && subject.pkg?.name === PACKAGE_NAME
          const { update, busy, note, run } = usePluginUpdate(mine)
          if (!mine || update === null || !update.available) return null
          return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
            note === null
              ? null
              : h('span', { style: { color: 'var(--dsw-alias-label-tertiary, inherit)', fontSize: '12px' } }, note),
            h('button', {
              type: 'button',
              disabled: busy,
              style: {
                padding: '3px 10px',
                borderRadius: '6px',
                border: '1px solid var(--dsw-alias-border-l2, #555)',
                background: 'var(--dsw-alias-bg-elevated, transparent)',
                color: 'var(--dsw-alias-label-primary, inherit)',
                fontSize: '12px',
                cursor: busy ? 'default' : 'pointer',
              },
              onClick: () => { void run() },
            }, busy ? t('updating') : t('updateNow').replace('{version}', update.latestVersion ?? '')),
          )
        }

        /** The panel: every chain on the left, one chain in full on the right. */
        /* ─────────────────────────────────────────────────────────────────
         * New panel (the approved redesign): shared helpers, status model,
         * inbox items and cards. The old panel components above stay in the
         * bundle for the session tabs, the docks and the settings card; a few
         * complex action cards are embedded inside `.rp-compat` containers.
         * ───────────────────────────────────────────────────────────────── */

        /**
         * One official DSH icon (16px box; small variants shrink it through CSS).
         * The glyphs come from the host's shared ui-theme sprite, so they follow its
         * stroke weights, aspect ratios and currentColor behaviour.
         */
        function rpIcon(name, extra = '') {
          if (name === 'circle') return h('span', { className: `rp-ico rp-status-ring${extra ? ` rp-${extra}` : ''}`, 'aria-hidden': true })
          if (name === 'logo') {
            return h('svg', {
              className: `rp-ico${extra ? ` rp-${extra}` : ''}`,
              viewBox: '0 0 16 16',
              fill: 'none',
              stroke: 'currentColor',
              strokeWidth: 1.7,
              strokeLinecap: 'round',
              strokeLinejoin: 'round',
              'aria-hidden': true,
            }, RP_LOGO_SHAPES.map(([tagName, attrs], index) => h(tagName, { key: String(index), ...attrs })))
          }
          const Icon = DSH_ICONS[RP_ICON_NAMES[name] ?? RP_ICON_NAMES.info]
          return h(Icon, { size: extra === 'sm' ? 14 : extra === 'xs' ? 12 : 16, className: `rp-ico${extra ? ` rp-${extra}` : ''}` })
        }

        /** Capacity-card glyph: a small CPU chip with pins and a breathing die. */
        function rpCapGlyph() {
          return h('svg', { className: 'rp-ov-cap-glyph', viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true, focusable: 'false' },
            h('rect', { className: 'rp-ov-cap-chip', x: 4.2, y: 4.2, width: 7.6, height: 7.6, rx: 1.8, stroke: 'currentColor', strokeWidth: 1.3 }),
            h('rect', { className: 'rp-ov-cap-core', x: 6.4, y: 6.4, width: 3.2, height: 3.2, rx: .8, fill: 'currentColor' }),
            h('path', { className: 'rp-ov-cap-pins', d: 'M6 1.6v1.6M10 1.6v1.6M6 12.8v1.6M10 12.8v1.6M1.6 6h1.6M1.6 10h1.6M12.8 6h1.6M12.8 10h1.6', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round' }))
        }

        /** CPU chip parts for the capacity illustrations: pins, body and die, optionally labelled. */
        function rpCapCpu(cx, cy, size, label) {
          const half = size / 2
          const gap = size * 0.26
          const len = size * 0.12
          const n = value => Number(value.toFixed(1))
          let pins = ''
          for (const off of [-gap, 0, gap]) {
            pins += `M${n(cx + off)} ${n(cy - half - len)}L${n(cx + off)} ${n(cy - half + 0.5)}M${n(cx + off)} ${n(cy + half + len)}L${n(cx + off)} ${n(cy + half - 0.5)}`
            pins += `M${n(cx - half - len)} ${n(cy + off)}L${n(cx - half + 0.5)} ${n(cy + off)}M${n(cx + half + len)} ${n(cy + off)}L${n(cx + half - 0.5)} ${n(cy + off)}`
          }
          const die = Number((size * 0.52).toFixed(1))
          const dieHalf = die / 2
          return h('g', { className: 'rp-ov-cpu' },
            h('path', { className: 'rp-ov-cpu-pins', d: pins }),
            h('rect', { className: 'rp-ov-cpu-body', x: cx - half, y: cy - half, width: size, height: size, rx: Number((size * 0.2).toFixed(1)) }),
            h('rect', { className: 'rp-ov-cpu-die', x: Number((cx - dieHalf).toFixed(1)), y: Number((cy - dieHalf).toFixed(1)), width: die, height: die, rx: Number((size * 0.11).toFixed(1)) }),
            ...(label === true ? [h('text', { className: 'rp-ov-cpu-label', x: cx, y: Number((cy + size * 0.06).toFixed(1)), textAnchor: 'middle', fontSize: Number((size * 0.17).toFixed(1)) }, 'CPU')] : []))
        }

        /**
         * Colour of the capacity illustration by load: accent at rest, warming to
         * amber around half full, then red as every place is taken. Moving back
         * down the scale cools it down again (CSS transitions the colour).
         */
        function rpCapacityTone(used, max) {
          const ratio = max > 0 ? Math.min(1, Math.max(0, used / max)) : 0
          const warm = Math.min(1, ratio * 2)
          const hot = Math.max(0, ratio * 2 - 1)
          const base = warm <= 0 ? 'var(--accent)' : warm >= 1 ? 'var(--amber)' : `color-mix(in oklab, var(--amber) ${Math.round(warm * 100)}%, var(--accent))`
          return hot <= 0 ? base : hot >= 1 ? 'var(--red)' : `color-mix(in oklab, var(--red) ${Math.round(hot * 100)}%, ${base})`
        }

        /**
         * Busy-capacity illustration: a compact CPU fanning out one circuit-trace
         * ray per running background session, with quiet dots for the remaining
         * places. It sits beside the capacity meter instead of across the card.
         * Amber when every place is taken.
         */
        function rpCapRays(used, max, full) {
          const cx = 105
          const cy = 82
          const rx = 82
          const ry = 58
          const sockets = []
          for (let i = 0; i < max; i++) {
            const angle = (-90 + (360 / max) * i) * Math.PI / 180
            sockets.push(h('circle', {
              key: `socket-${i}`,
              className: `rp-ov-socket${i < used ? ' rp-ov-socket-on' : ''}`,
              cx: Number((cx + Math.cos(angle) * 27).toFixed(1)),
              cy: Number((cy + Math.sin(angle) * 27).toFixed(1)),
              r: i < used ? 1.9 : 1.5,
            }))
          }
          // Slots are spaced by arc length so the ring reads evenly instead of
          // bunching up at the sides.
          const samples = 720
          let prevX = cx
          let prevY = cy - ry
          let total = 0
          const perimeter = []
          for (let i = 1; i <= samples; i++) {
            const a = -Math.PI / 2 + i * Math.PI * 2 / samples
            const x = cx + Math.cos(a) * rx
            const y = cy + Math.sin(a) * ry
            total += Math.hypot(x - prevX, y - prevY)
            perimeter.push({ at: total, x, y })
            prevX = x
            prevY = y
          }
          const slots = []
          for (let i = 0; i < max; i++) {
            const target = total * i / max
            const point = i === 0 ? { x: cx, y: cy - ry } : (perimeter.find(entry => entry.at >= target) ?? perimeter[perimeter.length - 1])
            slots.push({ x: Number(point.x.toFixed(1)), y: Number(point.y.toFixed(1)) })
          }
          const lit = new Set()
          const active = Math.min(used, max)
          for (let i = 0; i < active; i++) {
            lit.add(used >= max ? i : Math.round(i * max / used) % max)
          }
          const nodeScale = used > 10 ? 0.72 : used > 6 ? 0.86 : 1
          const rays = []
          const nodes = []
          const freeDots = []
          for (let i = 0; i < max; i++) {
            const nx = slots[i].x
            const ny = slots[i].y
            const dx = nx - cx
            const dy = ny - cy
            const len = Math.hypot(dx, dy)
            const ux = dx / len
            const uy = dy / len
            if (lit.has(i)) {
              const side = i % 2 === 0 ? 1 : -1
              const sx = cx + ux * 25
              const sy = cy + uy * 25
              const ex = nx - ux * 12 * nodeScale
              const ey = ny - uy * 12 * nodeScale
              const bend = Math.min(34, len * 0.52)
              const bx = cx + ux * bend - uy * side * 3.5
              const by = cy + uy * bend + ux * side * 3.5
              const d = `M${sx.toFixed(1)} ${sy.toFixed(1)} L${bx.toFixed(1)} ${by.toFixed(1)} L${ex.toFixed(1)} ${ey.toFixed(1)}`
              const order = rays.length
              rays.push(
                h('g', { key: `ray-${i}`, className: 'rp-ov-ray', style: { '--rp-ray-i': String(order) } },
                  h('path', { className: 'rp-ov-ray-halo', d, pathLength: 100 }),
                  h('path', { className: 'rp-ov-ray-line', d, pathLength: 100 }),
                  h('path', { className: 'rp-ov-ray-flow', d, pathLength: 100 })))
              nodes.push(
                h('g', { key: `node-${i}`, className: 'rp-ov-ray-node', style: { transform: `translate(${nx}px, ${ny}px) scale(${nodeScale})`, '--rp-ray-i': String(order) } },
                  h('circle', { className: 'rp-ov-node-halo', cx: 0, cy: -1, r: 12 }),
                  h('path', { className: 'rp-ov-node-stand', d: 'M-2.2 7 V9 M2.2 7 V9 M-5.5 9.6 H5.5' }),
                  h('rect', { className: 'rp-ov-node-screen', x: -11, y: -8, width: 22, height: 15, rx: 3.5 }),
                  h('path', { className: 'rp-ov-node-prompt', d: 'M-6.2 -2.6 L-3.6 -0.4 L-6.2 1.8' }),
                  h('path', { className: 'rp-ov-node-cursor', d: 'M-1.6 -2.8 V2' })))
            } else {
              freeDots.push(h('circle', { key: `free-slot-${i}`, className: 'rp-ov-free-slot', cx: nx, cy: ny, r: 2 }))
            }
          }
          return h('svg', { className: `rp-ov-rays${full ? ' rp-ov-rays-full' : ''}`, viewBox: '0 0 210 164', 'aria-hidden': true, focusable: 'false' },
            h('circle', { className: 'rp-ov-rays-aura', cx, cy, r: 40 }),
            h('ellipse', { className: 'rp-ov-rays-track', cx, cy, rx, ry }),
            h('g', null, ...freeDots),
            h('g', null, ...sockets),
            h('g', null, ...rays),
            h('g', null, ...nodes),
            rpCapCpu(cx, cy, 38, true))
        }

        /** Empty-capacity illustration: the same CPU at rest, ringed by its unlit sockets. */
        function rpCapIdleArt(max) {
          const cx = 66
          const cy = 38
          const sockets = []
          for (let i = 0; i < max; i++) {
            const angle = (-90 + (360 / max) * i) * Math.PI / 180
            sockets.push(h('circle', {
              key: `idle-socket-${i}`,
              className: 'rp-ov-idle-socket',
              cx: Number((cx + Math.cos(angle) * 25).toFixed(1)),
              cy: Number((cy + Math.sin(angle) * 25).toFixed(1)),
              r: 1.7,
            }))
          }
          return h('svg', { className: 'rp-ov-idle-art', viewBox: '0 0 132 76', 'aria-hidden': true, focusable: 'false' },
            h('defs', null, h('radialGradient', { id: 'rp-ov-idle-glow-grad' },
              h('stop', { offset: '0%', style: { stopColor: 'var(--accent)', stopOpacity: '.3' } }),
              h('stop', { offset: '100%', style: { stopColor: 'var(--accent)', stopOpacity: '0' } }))),
            h('circle', { className: 'rp-ov-idle-glow', cx, cy, r: 30 }),
            ...sockets,
            rpCapCpu(cx, cy, 28, true))
        }

        const rpTag = (text, tone) => h('span', { className: `rp-tag${tone ? ` rp-${tone}` : ''}` }, text)
        const rpPill = (text, tone) => h('span', { className: `rp-pill${tone ? ` rp-${tone}` : ''}` }, text)
        const rpBtn = (label, onClick, cls = 'rp-btn-secondary', extra = {}) => h('button', { type: 'button', className: `rp-btn ${cls}`, onClick, ...extra }, label)
        const rpLink = (label, onClick, cls = '', extra = {}) => h('button', { type: 'button', className: `rp-link-btn${cls ? ` ${cls}` : ''}`, onClick, ...extra }, label)
        const rpRepo = chain => folderOf(chain?.cwd ?? '') || ''
        const rpShortTitle = (text, max = 44) => {
          const value = String(text ?? '')
          return value.length > max ? `${value.slice(0, max - 1)}…` : value
        }

        /** Does this chain need its full detail to describe what waits for a human? */
        function rpNeedsDetail(chain) {
          // Finished chains carry stale detail fields (old commands, partial coverage…); only the rail needs their summary.
          if (chain.status === 'done' || chain.status === 'failed') return false
          if ((Array.isArray(chain.waitingOn) && chain.waitingOn.length > 0)) return true
          if ((chain.commandsPending ?? 0) > 0 || (chain.verifyProposalsPending ?? 0) > 0 || (chain.sourceReleasesPending ?? 0) > 0) return true
          if ((chain.reviewDisputesPending ?? 0) > 0 || (chain.rulingsPendingUserVisible ?? 0) > 0) return true
          if (chain.projectDefaultsPending != null || chain.noBaselinePending != null || chain.originGapsPending != null) return true
          if (chain.tamper != null || chain.blocker != null || chain.writeFault != null || chain.launchPending === true) return true
          if (chain.status === 'awaiting_acceptance' || chain.pausedBy === 'review-failed' || chain.pausedBy === 'handoff-limit') return true
          if ((chain.sessionsDetail ?? []).some(session => session.blocker != null && session.blockerGuidance !== true)) return true
          return false
        }

        const rpPartialPending = feature => feature.passes === true
          && typeof feature.coverage === 'string' && feature.coverage !== 'full'
          && !coverageAccepted(feature)

        /** Y01: whether a recorded run is an earlier pass taken over, not a run of its own. */
        const rpRunReused = run => run?.reused === true || typeof run?.reusedFrom === 'string'

        /** GitHub #124 5.1: what brought a delivery to the person: a review that let it through, or no review of the code as it is now. */
        function rpReviewEndText(review) {
          if (review?.limitReached === true) return t('rpAcceptSummaryLimit').replace('{n}', String(review.failedRounds ?? review.round ?? '?'))
          if (review?.skipped != null) return t('rpReviewEndSkipped').replace('{why}', t(review.skipped === 'disabled' ? 'rpReviewSkippedDisabledShort' : 'rpReviewSkippedUnavailableShort'))
          return t('rpReviewEndDone')
        }

        /** H18: the review gate of the acceptance page once delivered: a review that reached its limit did not pass, and says so. */
        function rpReviewGateResult(review) {
          if (review === null || review === undefined) return '✓ ' + t('rpGateReviewUnknown')
          if (review.limitReached === true) return '⚠ ' + t('rpStatReviewLimit').replace('{n}', String(review.failedRounds ?? review.round ?? '?'))
          if (review.skipped) return '✓ ' + (review.skipped === 'disabled' ? t('reviewSkippedDisabled') : t('reviewSkippedUnavailable'))
          return '✓ ' + t('rpReviewPassedRound').replace('{n}', String(review.round ?? '?'))
        }

        /** X02: a person's pause from the panel is written `manual` (lib/engine.js setPaused); older records said human, panel or nothing. */
        const rpPausedByPerson = chain => ['manual', 'human', 'panel'].includes(chain.pausedBy) || chain.pausedBy == null

        /**
         * F17: what a human may do to this chain now. The Host projects these on every status row and detail chain
         * (lib/engine-views.js chainCapabilities); when a fixture carries no projection, the very same conditions are
         * worked out here, so every button reads one predicate.
         */
        function rpCaps(chain, detail) {
          const status = String(chain?.status ?? '')
          const tamper = chain?.tamper !== null && chain?.tamper !== undefined
          const finishing = chain?.finishing === true
          const busy = chain?.busy !== null && chain?.busy !== undefined && chain?.busy !== false
          const features = Array.isArray(detail?.features) ? detail.features : []
          const sessions = Array.isArray(detail?.sessions) ? detail.sessions : (Array.isArray(chain?.sessionsDetail) ? chain.sessionsDetail : [])
          const running = sessions.some(session => session?.running === true)
          const projected = key => (typeof chain?.[key] === 'boolean' ? chain[key] : null)
          const plan = detail?.launchPlan ?? chain?.launchPlan ?? null
          const groups = Array.isArray(plan?.groups) ? plan.groups : []
          const settled = (status === 'active' || status === 'paused') && !tamper && !finishing
          const open = settled && !busy
          const passing = id => features.some(feature => feature.id === id && feature.passes === true)
          const canMergeGroups = {}
          const canRelaunchGroups = {}
          for (const result of Array.isArray(plan?.results) ? plan.results : []) {
            const group = groups.find(entry => entry.id === result.id)
            const ids = Array.isArray(group?.features) ? group.features : []
            canMergeGroups[result.id] = settled && group?.isolation === 'worktree' && result.launched === true
              && typeof result.worktree?.path === 'string' && result.merge?.status !== 'merged' && ids.every(passing)
            const taken = ids.some((id) => {
              const feature = features.find(entry => entry.id === id)
              return feature === undefined || feature.passes === true
                || (typeof feature.assignedSessionId === 'string' && feature.assignedSessionId.length > 0)
            })
            canRelaunchGroups[result.id] = open && chain?.mode === 'cluster' && group !== undefined
              && result.launched === false && result.waiting !== true && !taken
          }
          const editable = !tamper && !['reviewing', 'awaiting_acceptance', 'done'].includes(status)
          const projectedMerge = chain?.canMergeGroups !== null && typeof chain?.canMergeGroups === 'object' && !Array.isArray(chain.canMergeGroups) ? chain.canMergeGroups : null
          const projectedRelaunch = chain?.canRelaunchGroups !== null && typeof chain?.canRelaunchGroups === 'object' && !Array.isArray(chain.canRelaunchGroups) ? chain.canRelaunchGroups : null
          return {
            canPause: projected('canPause') ?? (!tamper && !finishing && ['active', 'initializing', 'paused', 'reviewing'].includes(status)),
            canDelete: projected('canDelete') ?? (!finishing && !busy && !running && (tamper || chain?.truthMissing === true || !['active', 'initializing', 'reviewing'].includes(status))),
            canMergeGroups: projectedMerge ?? canMergeGroups,
            canRelaunchGroups: projectedRelaunch ?? canRelaunchGroups,
            coverageEditable: projected('coverageEditable') ?? editable,
            verifyEditable: projected('verifyEditable') ?? editable,
          }
        }

        /** F17: why a group's merge or reopen button is off, in the reader's words. */
        function rpGroupBlockedReason(chain, detail, result, caps, action) {
          if (action === 'merge' ? caps.canMergeGroups[result.id] === true : caps.canRelaunchGroups[result.id] === true) return undefined
          if (chain?.tamper !== null && chain?.tamper !== undefined) return t('rpBlockedTamper')
          if (!['active', 'paused'].includes(String(chain?.status ?? '')) || chain?.finishing === true || (chain?.busy !== null && chain?.busy !== undefined && chain?.busy !== false)) return t('rpGroupNeedsOpen')
          if (action === 'merge') return t('rpGroupNeedsPass')
          return t('rpRelaunchTaken')
        }

        /** The chain's state in plain words, derived from the list summary, its detail and its pending items. */
        function rpChainStatus(chain, detail, chainItems) {
          const pendingAct = chainItems.filter(item => item.tier === 'act')
          const pendingAccept = chainItems.filter(item => item.tier === 'accept')
          const total = chain.featuresTotal ?? 0
          const done = chain.featuresDone ?? 0
          const pctDone = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0
          const bead = (chain.handoffCount ?? 0) + 1
          const session = (detail?.sessions ?? chain.sessionsDetail ?? []).find(item => item.sessionId === chain.currentSessionId)
          const sessionState = stateOf(session ?? null)
          const base = {
            barPct: pctDone,
            frac: total > 0 ? `${done}/${total}` : '—',
            railChip: null,
            railChipCls: '',
            canPause: ['active', 'paused', 'reviewing'].includes(chain.status),
            pausedByUser: chain.status === 'paused' && rpPausedByPerson(chain),
          }
          if (chain.status === 'planning') {
            const plan = detail?.launchPlan ?? null
            const groups = Array.isArray(plan?.groups) ? plan.groups.length : null
            const features = Array.isArray(detail?.features) ? detail.features.length : null
            if (chain.launchPending === true) {
              const sentence = groups !== null && features !== null
                ? t('rpLaunchReady').replace('{groups}', String(groups)).replace('{features}', String(features))
                : t('rpLaunchReadyGeneric')
              return { ...base, label: t('rpWaitLaunch'), pill: 'act', sentence, railChip: t('rpWaitLaunch'), railChipCls: 'act', railSub: t('rpWaitLaunch'), planFoot: true, canPause: false }
            }
            return { ...base, label: t('rpPlanning'), pill: 'run', sentence: t('rpPlanningSentence'), railSub: t('rpPlanningSentence'), planFoot: true, canPause: false }
          }
          if (chain.status === 'initializing') {
            return { ...base, label: t('rpInitializing'), pill: 'run', sentence: t('rpInitializingSentence'), railSub: t('rpInitializingSentence'), canPause: false }
          }
          if (chain.status === 'awaiting_acceptance') {
            const skipped = chain.review?.skipped !== undefined || (chain.review?.outcome !== undefined && chain.review?.outcome !== 'passed' && chain.review?.outcome !== 'uncovered')
            const sentence = chain.review?.limitReached === true
              ? t('rpAwaitingSentenceLimit').replace('{n}', String(chain.review.failedRounds ?? chain.review.round ?? '?'))
              : skipped ? t('rpAwaitingSentenceSkipped') : t('rpAwaitingSentence')
            return { ...base, label: t('rpAwaiting'), pill: 'act', barCls: 'done', sentence, railChip: t('rpAwaiting'), railChipCls: 'accept', railSub: sentence, canPause: false }
          }
          if (chain.status === 'reviewing') {
            const review = chain.review ?? null
            const afterReview = review !== null && (review.outcome === 'passed' || review.outcome === 'uncovered' || review.skipped === 'unavailable')
            const progress = detail?.finishProgress ?? chain.finishProgress ?? null
            const sentence = afterReview
              ? `${t('rpReviewingFinal')}${progress ? ` ${progress.done}/${progress.total}` : ''}`
              : t('rpReviewingSentence').replace('{n}', String(review?.round ?? 0))
            return { ...base, label: t('rpReviewing'), pill: 'run', sentence, railSub: sentence, canPause: true }
          }
          if (chain.status === 'done') {
            const sentence = t(chain.review?.acceptedBy === 'human' ? 'rpDoneSentence' : 'rpDoneSentenceNoHuman').replace('{time}', stamp(chain.finishedAt) || stamp(chain.updatedAt) || stamp(chain.createdAt) || '')
            return { ...base, label: t('rpDone'), pill: 'done', barCls: 'done', sentence, railSub: sentence, canPause: false, terminal: true }
          }
          if (chain.status === 'failed') {
            const sentence = errorOf(chain) || chain.pauseReason || chain.lastError || t('rpFailedSentence')
            return { ...base, label: t('rpFailed'), pill: 'fail', barCls: 'fail', sentence, railSub: sentence, canPause: false, terminal: true }
          }
          if (chain.status === 'paused') {
            if (chain.pausedBy === 'review-failed') {
              const reason = errorOf(chain) || chain.lastError || chain.review?.error || chain.pauseReason || ''
              const sentence = t('rpPausedReviewSentence').replace('{reason}', reason).trim()
              return { ...base, label: t('rpPausedReview'), pill: 'act', barCls: 'muted', sentence, railChip: t('rpNeedYou'), railChipCls: 'paused', railSub: t('rpPausedReview'), canPause: true }
            }
            // P13: the engine pauses at the cap with an external blocker of its own; the line still says the cap.
            if (chain.pausedBy === 'handoff-limit') {
              const sentence = t('rpPausedLimitSentence').replace('{n}', String(chain.handoffCount ?? chain.maxHandoffs ?? 0))
              return { ...base, label: t('rpPausedLimit'), pill: 'act', barCls: 'warn', sentence, railChip: t('rpNeedYou'), railChipCls: 'paused', railSub: sentence, canPause: true }
            }
            if (chain.blocker != null) {
              const sentence = chain.blocker.action || chain.blocker.kind || chain.pauseReason || t('rpPausedSentence')
              return { ...base, label: t('rpPausedBlocker'), pill: 'act', barCls: 'warn', sentence, railChip: t('rpNeedYou'), railChipCls: 'paused', railSub: sentence, canPause: true }
            }
            const manual = rpPausedByPerson(chain)
            const sentence = manual ? t('rpPausedByUser') : (chain.pauseReason || chain.lastError || t('rpPausedSentence'))
            return { ...base, label: t('rpPaused'), pill: 'pause', barCls: 'muted', sentence, railSub: sentence, canPause: true }
          }
          // active / initializing-like: what is the human waiting on first?
          if (pendingAct.length > 0) {
            const first = pendingAct[0]
            const sentence = first.summary || t('rpNeedYou')
            return { ...base, label: t('rpWaitYou'), pill: 'act', barCls: 'warn', sentence, railChip: t('rpNeedYou'), railChipCls: 'act', railSub: sentence, canPause: true }
          }
          if (chain.finishing === true || (chain.status === 'active' && (chain.finishProgress ?? null) !== null && chain.review != null)) {
            const progress = detail?.finishProgress ?? chain.finishProgress ?? null
            const sentence = `${t('rpReviewingFinal')}${progress ? ` ${progress.done}/${progress.total}` : ''}`
            return { ...base, label: t('rpDoing'), pill: 'run', sentence, railSub: sentence, canPause: true }
          }
          if (chain.handoffWaiting != null) {
            const sentence = t('rpHandoffWaitSentence').replace('{reason}', () => String(chain.handoffWaiting.reason ?? ''))
            return { ...base, label: t('rpDoing'), pill: 'run', sentence, railSub: sentence, canPause: true }
          }
          const features = Array.isArray(detail?.features) ? detail.features : []
          const current = features.find(feature => feature.passes !== true && holdOf(chain, feature.id) === null && (feature.assignedSessionId == null || feature.assignedSessionId === chain.currentSessionId))
            ?? features.find(feature => feature.passes !== true) ?? null
          if (chain.stall != null) {
            const sentence = t('rpStallSentence').replace('{n}', String(chain.stall.minutes ?? '?'))
            return { ...base, label: t('rpDoing'), pill: 'run', sentence, railSub: sentence, canPause: true }
          }
          if (chain.jobs != null && (chain.jobs.running ?? 0) > 0) {
            const sentence = t('rpJobsSentence').replace('{n}', String(chain.jobs.running))
            return { ...base, label: t('rpDoing'), pill: 'run', sentence, railSub: sentence, canPause: true }
          }
          if (pendingAccept.length > 0 && chain.status === 'active' && (chain.featuresDone ?? 0) >= (chain.featuresTotal ?? 0) && (chain.featuresTotal ?? 0) > 0) {
            const sentence = t('rpReadyFinish')
            return { ...base, label: t('rpDoing'), pill: 'run', barCls: 'done', sentence, railSub: sentence, canPause: true }
          }
          if (current !== null && sessionState === 'running') {
            const sentence = t('rpDoingSentence').replace('{title}', current.title || current.id).replace('{n}', String(bead))
            return { ...base, label: t('rpDoing'), pill: 'run', sentence, railSub: sentence, canPause: true }
          }
          if (sessionState === 'running') {
            const sentence = t('rpDoingGeneric')
            return { ...base, label: t('rpDoing'), pill: 'run', sentence, railSub: sentence, canPause: true }
          }
          if (sessionState === 'idle') {
            return { ...base, label: t('rpDoing'), pill: 'run', sentence: t('rpIdleSentence'), railSub: t('rpIdleSentence'), canPause: true }
          }
          if (sessionState === 'unloaded' || session === undefined) {
            return { ...base, label: t('rpDoing'), pill: 'run', sentence: t('rpUnloadedSentence'), railSub: t('rpUnloadedSentence'), canPause: true }
          }
          return { ...base, label: t('rpDoing'), pill: 'run', sentence: t('rpDoingGeneric'), railSub: t('rpDoingGeneric'), canPause: true }
        }

        /** F16: statusOf is asked for every chain several times per render; remember the last answer per chain until its inputs change. */
        const rpStatusMemo = new Map()
        /** DSH #6 L13: the remembered texts are in one language: what tells it from the other. */
        const rpLanguage = () => t('rpInbox')
        function rpCachedStatus(chain, detail, chainItems) {
          const entry = rpStatusMemo.get(chain.chainId)
          if (entry !== undefined && entry.chain === chain && entry.detail === detail && entry.items === chainItems && entry.language === rpLanguage()) return entry.status
          const status = rpChainStatus(chain, detail, chainItems)
          rpStatusMemo.set(chain.chainId, { chain, detail, items: chainItems, language: rpLanguage(), status })
          return status
        }

        /** F16: the inbox items of one chain, filtered once per inbox array. */
        const rpItemsOfChainMemo = { inbox: null, byChain: new Map() }
        function rpItemsOfChain(inbox, chainId) {
          if (rpItemsOfChainMemo.inbox !== inbox) {
            rpItemsOfChainMemo.inbox = inbox
            rpItemsOfChainMemo.byChain = new Map()
          }
          let items = rpItemsOfChainMemo.byChain.get(chainId)
          if (items === undefined) {
            items = inbox.filter(item => item.chainId === chainId)
            rpItemsOfChainMemo.byChain.set(chainId, items)
          }
          return items
        }

        /** M42: only the details of chains still needed are kept; a stale one would keep a handled to-do on the page. */
        function rpKeepDetails(previous, needed) {
          return Object.fromEntries([...needed].filter(chainId => previous[chainId] !== undefined).map(chainId => [chainId, previous[chainId]]))
        }

        /**
         * Everything waiting for a human, across chains, most actionable first.
         * Each descriptor carries what its card needs; actions call the Remote in `ctx`.
         * H18: the panel's to-do cards, from the items the host scans for every place a person is told (listChains
         * `inbox`, lib/inbox.js inboxScan) plus the pending approvals and questions. A kind the panel knows gets its rich
         * card; any other comes as a generic card with the item's text and buttons.
         */
        /** F16: rpBuildItems is pure over its four inputs; the page, the sidebar badge and the bubble share one result until an input changes. */
        // F24: one memo per details object. The sidebar badge and bubble call without details (the shared
        // RP_NO_DETAILS); the page passes its live details object. They no longer evict each other's entry.
        const rpItemsMemos = new WeakMap()
        function rpBuildItems(chains, details, decisions, inbox) {
          const memoKey = details !== null && typeof details === 'object' ? details : RP_NO_DETAILS
          const memo = rpItemsMemos.get(memoKey)
          if (memo !== undefined && memo.chains === chains && memo.decisions === decisions && memo.inbox === inbox && memo.language === rpLanguage()) return memo.items
          const items = []
          for (const decision of decisions) {
            if (decision === null || decision === undefined) continue
            // H14: a head's question the host lists as a to-do (answerable here) is not shown twice.
            if (decision.kind === 'question' && decision.sessionId != null && (Array.isArray(inbox) ? inbox : []).some(item => item?.kind === 'question' && item.action?.sessionId === decision.sessionId)) continue
            // One whose session is not known is listed all the same, without a session to open.
            const owner = decision.sessionId == null ? undefined : chains.find(chain => (chain.sessionsDetail ?? []).some(session => session.sessionId === decision.sessionId)
              || (details[chain.chainId]?.sessions ?? []).some(session => session.sessionId === decision.sessionId))
            const approval = decision.kind === 'approval'
            items.push({
              id: `decision:${decision.key}`,
              tier: 'act', kind: 'decision', priority: 0,
              chainId: owner?.chainId ?? null, chainTitle: owner?.title ?? '', repo: owner !== undefined ? rpRepo(owner) : '',
              summary: approval ? t('rpDecisionApproval') : t('rpDecisionQuestion'),
              decision,
            })
          }
          const hostItems = Array.isArray(inbox) ? inbox : []
          for (const chain of chains) {
            const detail = details[chain.chainId] ?? null
            const base = { chainId: chain.chainId, chainTitle: chain.title || chain.chainId, repo: rpRepo(chain) }
            const waitingOn = new Set(Array.isArray(chain.waitingOn) ? chain.waitingOn : [])
            const blockKeyByKind = { commands: 'commands', proposals: 'verify-proposals', coverage: 'coverage', releases: 'source-releases', disputes: 'review-disputes', defaults: 'project-defaults', noBaseline: 'no-baseline', sources: 'sources', merge: 'merge' }
            const blockByKind = { tamper: true, reviewFailed: true, handoffLimit: true, blocker: true, worker: true }
            const push = (tier, kind, extra = {}) => {
              const blocking = blockByKind[kind] === true || (blockKeyByKind[kind] !== undefined && waitingOn.has(blockKeyByKind[kind]))
              const blockLabel = extra.blockLabel ?? (blocking ? t('rpBlocksProgress') : undefined)
              items.push({ tier, kind, id: `${kind}:${chain.chainId}${extra.suffix ?? ''}`, ...base, ...extra, ...(blockLabel !== undefined ? { blockLabel } : {}) })
            }
            const own = hostItems.filter(item => item.chainId === chain.chainId)
            const used = new Set()
            /** The host's items this rich card stands for, taken when `ok` (its data is there); false when there are none. */
            const claim = (pred, ok = true) => {
              const found = own.filter(item => !used.has(item.key) && pred(item))
              if (found.length === 0 || !ok) return false
              for (const item of found) used.add(item.key)
              return true
            }
            const sessions = Array.isArray(detail?.sessions) ? detail.sessions : (chain.sessionsDetail ?? [])
            const features = Array.isArray(detail?.features) ? detail.features : []
            const finished = chain.status === 'done' || chain.status === 'failed'
            if (finished) {
              const staleFault = chain.writeFault ?? null
              if (staleFault != null) push('info', 'writeFault', { summary: writeFaultText(staleFault).split('\n')[0], fault: staleFault })
              // L04: each tier's follow-up that timed out, failed or was cut off, until the person dismisses it.
              for (const [level, tier] of Object.entries(RP_TIERS)) {
                const aftercare = chain[tier.field] ?? null
                const faulty = aftercare != null && aftercare.dismissedAt == null && tier.faults[aftercare.outcome] !== undefined
                if (!claim(item => item.kind === 'aftercare' && (item.action?.level ?? 'normal') === level, faulty)) continue
                const summary = t(tier.faults[aftercare.outcome]).replace('{min}', String(Math.round((aftercare.timeoutMs ?? 3600000) / 60000)))
                  .replace('{n}', String(aftercare.attempts ?? 3)).replace('{reason}', String(aftercare.reason ?? ''))
                push('act', 'aftercare', { suffix: level === 'normal' ? '' : `:${level}`, priority: 1, summary, sessionId: typeof aftercare.sessionId === 'string' ? aftercare.sessionId : null, level })
              }
            } else {
              if (claim(item => item.kind === 'tamper' && item.action?.type !== 'delete-chain')) {
                push('act', 'tamper', {
                  priority: 0, summary: t('rpTamperSummary'),
                  files: Array.isArray(chain.tamper?.files) ? chain.tamper.files : (Array.isArray(detail?.tamperDetail?.files) ? detail.tamperDetail.files.map(file => file.file) : []),
                })
              }
              if (claim(item => item.kind === 'review' && item.action?.type === 'restart-review')) {
                push('act', 'reviewFailed', { priority: 0, summary: t('rpReviewFailedSummary'), reason: errorOf(chain) || chain.lastError || chain.review?.error || chain.pauseReason || '' })
              }
              if (claim(item => item.kind === 'handoff-limit', chain.pausedBy === 'handoff-limit')) {
                push('act', 'handoffLimit', { priority: 0, summary: t('rpHandoffLimitSummary'), count: chain.handoffCount ?? 0, max: chain.maxHandoffs ?? 0 })
              }
              if (claim(item => item.kind === 'blocker' && item.action?.sessionId == null && item.action?.type !== 'resume-goal', chain.blocker != null)) {
                push('act', 'blocker', { priority: 0, summary: chain.blocker.action || label('blocker', chain.blocker.kind), blocker: chain.blocker, goalOwned: false })
              }
              if (claim(item => item.kind === 'launch')) push('act', 'launch', { priority: 0, summary: t('rpLaunchSummary'), plan: detail?.launchPlan ?? null })
              if (claim(item => item.kind === 'review' && item.action?.type === 'accept')) push('accept', 'accept', { summary: rpReviewEndText(chain.review) })
              if (detail !== null) {
                const pendingCommands = (Array.isArray(detail.commands) ? detail.commands : []).filter(entry => entry.approved !== true && entry.deferred !== true)
                if (claim(item => item.kind === 'commands', pendingCommands.length > 0)) {
                  push('act', 'commands', { summary: t('rpWaitApproval').replace('{n}', String(pendingCommands.length)), commands: pendingCommands, all: Array.isArray(detail.commands) ? detail.commands : [], missing: Array.isArray(detail.missingVerify) ? detail.missingVerify : [] })
                }
                const proposals = Array.isArray(detail.verifyProposals) ? detail.verifyProposals : []
                if (claim(item => item.kind === 'verify-proposal', proposals.length > 0)) push('act', 'proposals', { summary: t('rpProposalsSummary').replace('{n}', String(proposals.length)), proposals })
                const releases = Array.isArray(detail.sourceReleases) ? detail.sourceReleases : []
                if (claim(item => item.kind === 'source-release', releases.length > 0)) push('act', 'releases', { summary: t('rpReleasesSummary').replace('{n}', String(releases.length)), releases })
                const disputes = Array.isArray(detail.reviewDisputes) ? detail.reviewDisputes : []
                if (claim(item => item.kind === 'review-dispute', disputes.length > 0)) push('act', 'disputes', { summary: t('rpDisputesSummary').replace('{n}', String(disputes.length)), disputes })
                const coverage = features.filter(feature => rpPartialPending(feature) && feature.reviewPending !== true)
                if (claim(item => item.kind === 'coverage', coverage.length > 0)) push('act', 'coverage', { summary: t('rpWaitCoverage').replace('{n}', String(coverage.length)), features: coverage })
                const rulings = (Array.isArray(detail.rulings) ? detail.rulings : []).filter(ruling => ruling.status === 'pending')
                if (claim(item => item.kind === 'rulings', rulings.length > 0)) push('act', 'rulings', { summary: t('rpRulingsSummary').replace('{n}', String(rulings.length)), rulings })
                const defaults = detail.projectDefaultsPending ?? chain.projectDefaultsPending ?? null
                if (claim(item => item.kind === 'project-defaults', defaults != null)) push('act', 'defaults', { summary: t('rpDefaultsSummary'), pending: defaults })
                const noBaseline = detail.noBaselinePending ?? chain.noBaselinePending ?? null
                if (claim(item => item.kind === 'no-baseline', noBaseline != null)) push('act', 'noBaseline', { summary: t('rpNoBaselineSummary'), pending: noBaseline })
                const origin = detail.originGapsPending ?? chain.originGapsPending ?? null
                if (claim(item => item.kind === 'origin-gaps', origin != null)) push('act', 'origin', { summary: t('rpOriginSummary'), pending: origin })
                // Groups done and waiting for their merge: the panel's own (a merge is pressed here only); the host's
                // to-do for the same (autoMergeOnFinish off) is this card.
                claim(item => item.kind === 'merge')
                const groups = Array.isArray(detail.launchPlan?.results) ? detail.launchPlan.results : []
                const passing = new Set(features.filter(feature => feature.passes === true).map(feature => feature.id))
                for (const result of groups) {
                  if (result?.launched !== true || result.worktree === undefined || result.merge?.status === 'merged') continue
                  const group = (detail.launchPlan?.groups ?? []).find(candidate => candidate.id === result.id)
                  const ids = Array.isArray(group?.features) ? group.features : []
                  if (ids.length > 0 && ids.every(id => passing.has(id)) && !items.some(item => item.id === `merge:${chain.chainId}:${result.id}`)) {
                    push('accept', 'merge', { suffix: `:${result.id}`, summary: t('rpMergeSummary').replace('{id}', result.id), result, group })
                  }
                }
              } else if (waitingOn.has('merge')) {
                // The light poll carries only how many groups wait.
                for (let index = 0; index < Math.max(1, Math.trunc(chain.mergesPending ?? 1)); index += 1) {
                  push('accept', 'merge', { suffix: `:?${index}`, summary: t('rpMergeSummary').replace('{id}', '') })
                }
              }
              const sourcesView = chain.sourcesView ?? detail?.sourcesView ?? null
              if (claim(item => item.kind === 'sources', sourcesView?.needsConfirm != null)) push('act', 'sources', { summary: t('rpSourcesSummary'), view: sourcesView })
              for (const session of sessions) {
                if (session?.blocker == null) continue
                if (claim(item => item.kind === 'blocker' && item.action?.sessionId === session.sessionId)) {
                  push('act', 'worker', { suffix: `:${session.sessionId}`, priority: 1, summary: session.blocker.action || t('rpWorkerSummary'), session, blocker: session.blocker })
                }
              }
              const fault = detail?.writeFault ?? chain.writeFault ?? null
              if (claim(item => item.kind === 'write-fault', fault != null)) push('info', 'writeFault', { summary: writeFaultText(fault).split('\n')[0], fault })
            }
            // Every other item the host tells (a head not loaded, a stopped goal, a failed handoff, a budget reached…):
            // one generic card per kind and session, with the host's text and buttons.
            const rest = new Map()
            for (const item of own) {
              if (used.has(item.key)) continue
              const group = `${item.kind}:${item.action?.sessionId ?? ''}`
              rest.set(group, [...(rest.get(group) ?? []), item])
            }
            for (const [group, list] of rest) {
              push(list[0].kind === 'write-fault' ? 'info' : 'act', 'inbox', { suffix: `:${group}`, priority: 0, summary: String(list[0].text ?? '').split('\n')[0], hostItems: list })
            }
          }
          const order = { act: 0, accept: 1, info: 2 }
          items.sort((a, b) => (order[a.tier] - order[b.tier]) || ((a.priority ?? 1) - (b.priority ?? 1)))
          rpItemsMemos.set(memoKey, { chains, decisions, inbox, language: rpLanguage(), items })
          return items
        }

        /** The card of the acceptance page a to-do is settled on: the page opens there, not at its top. */
        const RP_ITEM_CARDS = { walk: '.rp-walk-card', lessons: '.rp-retro-card' }

        /** H18: a to-do the host tells that has no card of its own here: its text, and its buttons (pressed through relay/inboxAct). */
        function RpInboxCard({ item, ctx }) {
          const [notes, setNotes] = useState({})
          const list = Array.isArray(item.hostItems) ? item.hostItems : []
          return h('article', { key: item.id, className: 'rp-card' },
            rpCardHead(item, t('rpNeedYou'), 'amber'),
            ...list.map(entry => h('div', { key: entry.key, className: 'rp-inbox-entry' },
              h('p', { className: 'rp-card-why', style: { whiteSpace: 'pre-wrap' } }, String(entry.text ?? '')),
              (entry.buttons ?? []).some(button => button.reason === true)
                ? h('textarea', { className: 'rp-textarea', rows: 2, value: notes[entry.key] ?? '', disabled: ctx.busy, placeholder: (entry.buttons ?? []).find(button => button.reason === true)?.placeholder ?? '', 'aria-label': t('rpNeedYou'), onChange: event => setNotes(current => ({ ...current, [entry.key]: event.target.value })) })
                : null,
              h('div', { className: 'rp-card-foot' },
                h('div', { className: 'rp-card-actions' },
                  ...(entry.buttons ?? []).map(button => rpBtn(button.label, () => { void ctx.act('relay/inboxAct', { key: entry.key, act: button.act, reason: button.reason === true ? (notes[entry.key] ?? '') : '' }, item.chainId) }, button.style === 'primary' ? 'rp-btn-primary' : button.style === 'danger' ? 'rp-btn-danger' : 'rp-btn-secondary', { key: button.act, disabled: ctx.busy })),
                  item.chainId != null ? rpBtn(t('rpOpenChain'), () => ctx.openChain(item.chainId, undefined, RP_ITEM_CARDS[entry.kind]), 'rp-btn-ghost', { key: 'open' }) : null)))))
        }

        /** Feature progress state key for one feature (same data as the feature tab). */
        function rpFeatureKey(feature) {
          const partial = typeof feature.coverage === 'string' && feature.coverage !== 'full'
          if (feature.passes === true) return partial && !coverageAccepted(feature) ? 'wait' : (partial ? 'partial' : 'pass')
          const attempts = feature.attempts ?? null
          if (feature.reviewPending === true) return 'run'
          if (attempts !== null && ((attempts.reviews ?? 0) > 0 || (attempts.verifies ?? 0) > 0 || attempts.hold != null)) return 'attn'
          if (feature.verifyTextOnly === true) return 'attn'
          return 'todo'
        }

        const RP_FP_LABELS = { pass: 'rpFpPass', partial: 'rpFpPartial', run: 'rpFpRun', wait: 'rpFpWait', attn: 'rpFpAttn', todo: 'rpFpTodo' }
        const RP_FP_ORDER = ['pass', 'partial', 'run', 'wait', 'attn', 'todo']

        /** 「做到哪了」: one cell per feature, driven by the same detail data as the feature tab. */
        function rpProgressCard(chain, detail, ctx) {
          const list = Array.isArray(detail?.features) ? detail.features : []
          if (list.length === 0) return null
          const pendingCommandIds = new Set((Array.isArray(detail?.commands) ? detail.commands : [])
            .filter(entry => entry.approved !== true && entry.deferred !== true)
            .flatMap(entry => Array.isArray(entry.features) ? entry.features : []))
          const counts = {}
          let passed = 0
          const cells = list.map((feature) => {
            let key = rpFeatureKey(feature)
            if (key === 'todo' && pendingCommandIds.has(feature.id)) key = 'wait'
            counts[key] = (counts[key] ?? 0) + 1
            if (key === 'pass' || key === 'partial') passed += 1
            const reason = key === 'wait' ? (feature.passes === true ? t('rpCellWaitCoverage') : t('rpCellWaitVerify'))
              : key === 'attn' ? t('rpCellAttn') : key === 'run' ? t('rpCellRun') : key === 'pass' ? t('rpCellPass') : key === 'partial' ? t('rpCellPartial') : t('rpCellTodo')
            const label = `${feature.id} ${feature.title ?? ''} · ${reason}`
            return h('button', {
              key: feature.id, type: 'button', className: `rp-fp-cell rp-fp-${key}`,
              title: label, 'aria-label': label,
              onClick: () => ctx.setDrawer({ chainId: chain.chainId, featureId: feature.id }),
            }, h('span', { className: 'rp-fp-bar' }), h('span', { className: 'rp-fp-id' }, feature.id))
          })
          const cols = Math.min(list.length, 13)
          return h(React.Fragment, null,
            h('div', { className: 'rp-section-title' },
              h('span', {}, t('rpProgressTitle')),
              h('span', { className: 'rp-count' }, t('rpItemsCount').replace('{n}', String(list.length))),
              h('span', { className: 'rp-aside' }, `${passed} / ${list.length} ${t('rpPassed')} · ${t('rpClickCellHint')}`),
            ),
            h('div', { className: 'rp-card rp-fp-card' },
              h('div', { className: 'rp-fp-grid', style: { '--rp-fp-cols': String(cols), '--fp-cols': String(cols) } }, cells),
              h('div', { className: 'rp-fp-legend' },
                RP_FP_ORDER.filter(key => (counts[key] ?? 0) > 0).map(key => h('span', { key, className: 'rp-fp-leg' },
                  h('i', { className: `rp-fp-dot rp-${key}` }),
                  h('span', {}, t(RP_FP_LABELS[key])),
                  h('b', { className: 'rp-fp-count' }, String(counts[key])),
                )),
                rpLink(`${t('rpAllFeatures')} ▸`, () => ctx.openTab('features'), 'rp-fp-all'),
              ),
            ),
          )
        }

        /* ───────── inbox cards ───────── */
        function rpCardHead(item, text, tone) {
          const ctx = item._ctx
          const repo = item.repo ? `（${item.repo}）` : ''
          return h('div', { className: 'rp-card-eyebrow' },
            rpTag(text, tone),
            h('span', { className: 'rp-eyebrow-sep' }, '·'),
            item.chainId !== null && item.chainId !== undefined
              ? h('button', { type: 'button', className: 'rp-link-btn rp-eyebrow-chain', title: item.chainTitle, onClick: () => ctx.openChain(item.chainId) }, item.chainTitle)
              : h('span', { className: 'rp-eyebrow-chain', title: item.chainTitle }, item.chainTitle || t('rpSession')),
            repo ? h('span', { className: 'rp-muted' }, repo) : null,
            h('span', { className: 'rp-eyebrow-wait' }, item.blockLabel ? h('span', { className: 'rp-block-chip' }, item.blockLabel) : null),
          )
        }

        function rpCommandsCard(item, ctx) {
          const pending = item.commands
          const withRefs = pending.every(entry => typeof entry.ref === 'string' && entry.ref.length > 0)
          const trusted = ctx.trust?.[item.chainId] === true
          const setTrusted = value => ctx.setTrust(item.chainId, value)
          const chainDetail = ctx.details[item.chainId] ?? null
          const useLabel = (entry) => [
            ...(Array.isArray(entry.features) ? entry.features : []).map((id) => {
              const feature = (chainDetail?.features ?? []).find(candidate => candidate.id === id)
              return feature ? `${t('rpUsedFor')} ${id} ${rpShortTitle(feature.title ?? '', 22)}`.trim() : `${t('rpUsedFor')} ${id}`
            }),
            ...(entry.full === true ? [t('verifyFullLabel')] : []),
            ...(entry.remote === true ? [t('remoteGateLabel')] : []),
          ].join('、')
          return h('article', { key: item.id, className: 'rp-card' },
            rpCardHead(item, t('rpTagApproveCommands'), ''),
            h('h3', { className: 'rp-card-title' }, t('rpCommandsQuestion').replace('{n}', String(pending.length))),
            h('p', { className: 'rp-card-why' }, t('rpCommandsWhy')),
            h('div', { className: 'rp-evidence-box' },
              pending.map((entry) => {
                const notes = [
                  ...(entry.scriptChanged === true ? [`${t('hint_scriptChanged')}${Array.isArray(entry.changedScripts) && entry.changedScripts.length > 0 ? `：${entry.changedScripts.join(t('sep'))}` : ''}`] : []),
                  ...((Array.isArray(entry.hints) ? entry.hints : []).map(code => t(`hint_${code}`))),
                  ...(entry.trusted === true ? [t('commandsTrusted')] : []),
                ]
                return h('div', { key: entry.command, className: 'rp-cmd-item' },
                  h('div', { className: 'rp-cmd-row' },
                    h('code', {}, `$ ${entry.command}`),
                    h('span', { className: 'rp-cmd-use', title: useLabel(entry) }, useLabel(entry))),
                  notes.length > 0 ? h('div', { className: 'rp-evidence-note rp-amber-text' }, notes.join('；')) : null,
                  // Review of 1.15.0 (M27): which files the approval seals, so the human sees what a later edit asks again for.
                  Array.isArray(entry.sealedFiles) ? h('div', { className: 'rp-evidence-note' }, `${t('commandSealed')}：${entry.sealedFiles.join(t('sep')) || t('commandSealedNone')}；${t('commandSealedRest')}`) : null,
                )
              }),
              item.missing.length > 0 ? h('div', { className: 'rp-evidence-note' }, `${t('commandsMissing')}: ${item.missing.join(', ')}`) : null,
              h('div', { className: 'rp-evidence-note' }, `${t('rpWorkDir')}：${item.repo || '—'}`),
            ),
            h('div', { className: 'rp-card-foot' },
              h('div', { className: 'rp-card-actions' },
                rpBtn(t(trusted ? 'rpApproveTrustedN' : 'rpApproveN').replace('{n}', String(pending.length)), () => {
                  setTrusted(false)
                  void ctx.act('relay/approveCommands', {
                    chainId: item.chainId,
                    commands: pending.map(entry => entry.command),
                    ...(withRefs ? { refs: pending.map(entry => entry.ref) } : {}),
                    ...(trusted ? { trust: true } : {}),
                  })
                }, 'rp-btn-primary', { disabled: ctx.busy || pending.length === 0 }),
                rpLink(t('rpViewEach'), () => ctx.openChain(item.chainId, 'features')),
              ),
              h('span', { className: 'rp-wait-meta' }, t('rpCommandsRemembered')),
            ),
            h('details', { className: 'rp-adv' },
              h('summary', {}, rpIcon('chevR', 'sm'), h('span', {}, t('rpTrustSummary'))),
              h('div', { className: 'rp-adv-box' },
                h('label', {}, h('input', { type: 'checkbox', checked: trusted, disabled: ctx.busy, onChange: event => setTrusted(Boolean(event.target?.checked)) }), ' ', h('span', {}, t('commandsTrust'))),
                h('div', { className: 'rp-hint' }, t('rpTrustHint')),
              ),
            ),
          )
        }

        function rpCoverageCard(item, ctx) {
          const chain = ctx.chainsById?.get?.(item.chainId) ?? null
          const detail = ctx.details?.[item.chainId] ?? null
          const caps = rpCaps(chain, detail)
          const locked = caps.coverageEditable !== true
          return h('article', { key: item.id, className: 'rp-card' },
            rpCardHead(item, t('rpTagAcceptCoverage'), 'amber'),
            h('h3', { className: 'rp-card-title' }, t('rpCoverageQuestion').replace('{n}', String(item.features.length))),
            h('p', { className: 'rp-card-why' }, t('rpCoverageWhy')),
            h('div', { className: 'rp-evidence-box' },
              item.features.map(feature => {
                const rest = feature.rest && typeof feature.rest === 'object'
                  ? `${feature.rest.what ?? ''} → ${feature.rest.kind === 'feature' ? `${t('featuresLabel')} ${feature.rest.ref}` : feature.rest.ref}`
                  : (typeof feature.rest === 'string' ? feature.rest : '')
                return h('div', { key: feature.id, className: 'rp-item-row' },
                  h('div', { className: 'rp-item-main' },
                    h('div', { className: 'rp-item-name' }, h('span', { className: 'rp-item-fid' }, feature.id), feature.title, rpPill(label('coverage', feature.coverage), 'amber')),
                    h('div', { className: 'rp-item-desc' }, rest ? `${t('restLabel')}：${rest}` : t('rpNoRestNote')),
                  ),
                  h('div', { className: 'rp-item-side' }, rpLink(t('rpView'), () => ctx.setDrawer({ chainId: item.chainId, featureId: feature.id }))),
                )
              }),
            ),
            h('div', { className: 'rp-card-foot' },
              h('div', { className: 'rp-card-actions' },
                rpBtn(t('rpAcceptN').replace('{n}', String(item.features.length)), () => {
                  void ctx.act('relay/acceptCoverageMany', { chainId: item.chainId, featureIds: item.features.map(feature => feature.id) })
                }, 'rp-btn-primary', { disabled: ctx.busy || item.features.length === 0 || locked, title: locked ? t(chain?.tamper != null ? 'rpBlockedTamper' : 'rpCoverageLocked') : undefined }),
              ),
              h('span', { className: 'rp-wait-meta' }, t('rpCoverageNote')),
            ),
          )
        }

        function rpProposalsCard(item, ctx) {
          const list = item.proposals
          return h('article', { key: item.id, className: 'rp-card' },
            rpCardHead(item, t('rpTagVerifyProposals'), ''),
            h('h3', { className: 'rp-card-title' }, t('rpProposalsQuestion').replace('{n}', String(list.length))),
            h('p', { className: 'rp-card-why' }, t('rpProposalsWhy')),
            h('div', { className: 'rp-evidence-box' },
              list.map(entry => h('div', { key: entry.id, className: 'rp-item-row' },
                h('div', { className: 'rp-item-main' },
                  h('div', { className: 'rp-item-name' }, h('span', { className: 'rp-item-fid' }, entry.id), entry.label ?? entry.id),
                  h('div', { className: 'rp-item-desc' }, h('code', { className: 'rp-inline-code' }, entry.command)),
                  typeof entry.previous === 'string' && entry.previous.length > 0 && entry.previous !== entry.command
                    ? h('div', { className: 'rp-item-desc rp-muted' }, `${t('rpPreviousCommand')}：${entry.previous}`)
                    : null,
                  Array.isArray(entry.drops) && entry.drops.length > 0 ? h('div', { className: 'rp-item-desc rp-amber-text' }, entry.drops.join('; ')) : null,
                ),
                h('div', { className: 'rp-item-side' },
                  rpBtn(t('verifyProposalApprove'), () => { void ctx.act('relay/decideVerifyProposal', { chainId: item.chainId, featureId: entry.id, approve: true, seen: entry.command }) }, 'rp-btn-secondary rp-btn-sm', { disabled: ctx.busy }),
                  rpBtn(t('verifyProposalDeny'), () => { void ctx.act('relay/decideVerifyProposal', { chainId: item.chainId, featureId: entry.id, approve: false, seen: entry.command }) }, 'rp-btn-ghost rp-btn-sm', { disabled: ctx.busy }),
                ),
              )),
            ),
            list.length > 1
              ? h('div', { className: 'rp-card-foot' },
                h('div', { className: 'rp-card-actions' },
                  rpBtn(t('verifyProposalApproveAll').replace('{count}', String(list.length)), () => {
                    void ctx.act('relay/approveVerifyProposals', { chainId: item.chainId, items: list.map(entry => ({ id: entry.id, seen: entry.command })) })
                  }, 'rp-btn-primary', { disabled: ctx.busy }),
                ),
                h('span', { className: 'rp-wait-meta' }, t('rpBatchAllOrNothing')),
              )
              : null,
          )
        }

        function rpSimpleProposalsCard(item, ctx) {
          if (item.kind === 'releases') {
            return h('article', { key: item.id, className: 'rp-card' },
              rpCardHead(item, t('rpTagSourceRelease'), 'amber'),
              h('h3', { className: 'rp-card-title' }, t('rpReleasesQuestion').replace('{n}', String(item.releases.length))),
              h('p', { className: 'rp-card-why' }, t('rpReleasesWhy')),
              h('div', { className: 'rp-evidence-box' }, item.releases.map(entry => h('div', { key: entry.key, className: 'rp-item-row' },
                h('div', { className: 'rp-item-main' },
                  h('div', { className: 'rp-item-name' }, h('span', { className: 'rp-item-fid' }, entry.id ?? ''), entry.feature ?? ''),
                  h('div', { className: 'rp-item-desc' }, entry.reason ?? ''),
                ),
                h('div', { className: 'rp-item-side' },
                  rpBtn(t('sourceReleaseApprove'), () => { void ctx.act('relay/decideSourceRelease', { chainId: item.chainId, key: entry.key, approve: true }) }, 'rp-btn-secondary rp-btn-sm', { disabled: ctx.busy }),
                  rpBtn(t('sourceReleaseDeny'), () => { void ctx.act('relay/decideSourceRelease', { chainId: item.chainId, key: entry.key, approve: false }) }, 'rp-btn-ghost rp-btn-sm', { disabled: ctx.busy }),
                ),
              ))),
            )
          }
          return h('article', { key: item.id, className: 'rp-card' },
            rpCardHead(item, t('rpTagDisputes'), 'amber'),
            h('h3', { className: 'rp-card-title' }, t('rpDisputesQuestion').replace('{n}', String(item.disputes.length))),
            h('p', { className: 'rp-card-why' }, t('rpDisputesWhy')),
            h('div', { className: 'rp-evidence-box' }, item.disputes.map(entry => h('div', { key: entry.featureId, className: 'rp-item-row' },
              h('div', { className: 'rp-item-main' },
                h('div', { className: 'rp-item-name' }, h('span', { className: 'rp-item-fid' }, entry.featureId), entry.verdict ?? ''),
                typeof entry.findings === 'string' && entry.findings.length > 0 ? h('div', { className: 'rp-item-desc' }, entry.findings) : null,
              ),
              h('div', { className: 'rp-item-side' },
                rpBtn(t('disputeReopen'), () => { void ctx.act('relay/decideReviewDispute', { chainId: item.chainId, featureId: entry.featureId, reopen: true }) }, 'rp-btn-secondary rp-btn-sm', { disabled: ctx.busy }),
                rpBtn(t('disputeKeep'), () => { void ctx.act('relay/decideReviewDispute', { chainId: item.chainId, featureId: entry.featureId, reopen: false }) }, 'rp-btn-ghost rp-btn-sm', { disabled: ctx.busy }),
              ),
            ))),
          )
        }

        function rpRulingsCard(item, ctx) {
          const list = item.rulings
          return h('article', { key: item.id, className: 'rp-card' },
            rpCardHead(item, t('rpTagRulings'), 'violet'),
            h('h3', { className: 'rp-card-title' }, t('rpRulingsQuestion').replace('{n}', String(list.length))),
            h('p', { className: 'rp-card-why' }, t('rpRulingsWhy')),
            h('div', { className: 'rp-evidence-box' }, list.map((ruling, index) => h('div', { key: ruling.id, className: 'rp-ruling-row' },
              h('span', { className: 'rp-ruling-num' }, String(index + 1)),
              h('div', { className: 'rp-ruling-main' },
                h('div', { className: 'rp-ruling-title' }, h('span', { className: 'rp-item-fid' }, ruling.id), ' ', ruling.summary ?? ''),
                ruling.why ? h('div', { className: 'rp-ruling-why' }, ruling.why) : null,
              ),
              h('div', { className: 'rp-ruling-actions' },
                rpBtn(t('rulingsConfirm'), () => { void ctx.act('relay/decideRulings', { chainId: item.chainId, ids: [ruling.id], confirm: true, seen: { [ruling.id]: ruling.seen } }) }, 'rp-btn-secondary rp-btn-sm', { disabled: ctx.busy }),
                rpBtn(t('rpOverturn'), () => ctx.setModal({ type: 'overturn', chainId: item.chainId, rulingId: ruling.id, rulingSeen: ruling.seen, text: '', error: null }), 'rp-btn-ghost rp-btn-sm', { disabled: ctx.busy }),
              ),
            ))),
            h('div', { className: 'rp-card-foot' },
              h('div', { className: 'rp-card-actions' },
                rpBtn(t('rulingsConfirmAll'), () => { void ctx.act('relay/decideRulings', { chainId: item.chainId, ids: list.map(ruling => ruling.id), confirm: true, seen: Object.fromEntries(list.map(ruling => [ruling.id, ruling.seen])) }) }, 'rp-btn-primary', { disabled: ctx.busy || list.length === 0 }),
              ),
              h('span', { className: 'rp-wait-meta' }, t('rpRulingsMeta')),
            ),
          )
        }

        function rpLaunchItemCard(item, ctx) {
          const plan = item.plan
          const groups = Array.isArray(plan?.groups) ? plan.groups : []
          return h('article', { key: item.id, className: 'rp-card' },
            rpCardHead(item, t('rpTagLaunch'), ''),
            h('h3', { className: 'rp-card-title' }, groups.length > 0 ? t('rpLaunchQuestion').replace('{n}', String(groups.length)) : t('rpLaunchQuestionGeneric')),
            h('p', { className: 'rp-card-why' }, t('rpLaunchWhy')),
            groups.length > 0 ? h('div', { className: 'rp-evidence-box' }, groups.map(group => h('div', { key: group.id, className: 'rp-item-row' },
              h('div', { className: 'rp-item-main' },
                h('div', { className: 'rp-item-name' }, h('span', { className: 'rp-item-fid' }, group.id), group.title ?? '', h('span', { className: 'rp-muted rp-small' }, `${group.isolation === 'worktree' ? t('rpWorktree') : t('rpSharedDir')} · ${t('rpItemsCount').replace('{n}', String((group.features ?? []).length))}`)),
                h('div', { className: 'rp-item-desc' }, (group.features ?? []).map(id => { const feature = (item.plan?.features ?? []).find(entry => entry.id === id); return feature ? `${id} ${feature.title ?? ''}` : id }).join('　·　')),
              ),
            ))) : null,
            h('div', { className: 'rp-card-foot' },
              h('div', { className: 'rp-card-actions' },
                rpBtn(t('rpOpenPlan'), () => ctx.openChain(item.chainId, 'overview'), 'rp-btn-primary'),
              ),
              h('span', { className: 'rp-wait-meta' }, t('rpLaunchFoot')),
            ),
          )
        }

        /** X11: who must act, in words; the record's own values (human, model) are not shown as they are. */
        const rpBlockerWhoText = who => (who === 'human' ? t('rpBlockerWhoHuman') : who === 'model' ? t('rpBlockerWhoModel') : t('rpBlockerWho').replace('{who}', who))

        function rpBlockerCard(item, ctx) {
          const blocker = item.blocker
          const goalOwned = item.goalOwned === true
          return h('article', { key: item.id, className: 'rp-card' },
            rpCardHead(item, label('blocker', blocker.kind) || t('rpTagBlocker'), blocker.kind === 'external' ? 'red' : 'amber'),
            h('h3', { className: 'rp-card-title' }, blocker.action || t('rpBlockerQuestion')),
            blocker.who ? h('p', { className: 'rp-card-why' }, rpBlockerWhoText(blocker.who)) : null,
            goalOwned
              ? h('div', { className: 'rp-notice rp-amber' }, rpIcon('alert'), h('div', { className: 'rp-grow' }, t('goalBlockerHint')))
              : h('div', { className: 'rp-compat' }, h(BlockerActions, {
                chainId: item.chainId, sessionId: null, blocker, busy: ctx.busy,
                onAct: (endpoint, args) => ctx.act(endpoint, args), targetSessionId: ctx.chainsById.get(item.chainId)?.currentSessionId ?? null,
              })),
            h('div', { className: 'rp-card-foot' },
              h('div', { className: 'rp-card-actions' },
                rpBtn(t('rpOpenChain'), () => ctx.openChain(item.chainId), 'rp-btn-ghost rp-btn-sm'),
              ),
            ),
          )
        }

        function rpWorkerCard(item, ctx) {
          const session = item.session
          const blocker = item.blocker
          return h('article', { key: item.id, className: 'rp-card' },
            rpCardHead(item, t('rpTagWorker'), 'amber'),
            h('h3', { className: 'rp-card-title' }, t('rpWorkerQuestion').replace('{id}', shortId(session.sessionId))),
            h('p', { className: 'rp-card-why' }, blocker.action || ''),
            h('div', { className: 'rp-compat' }, h(BlockerActions, {
              chainId: item.chainId, sessionId: session.sessionId, blocker, busy: ctx.busy,
              onAct: (endpoint, args) => ctx.act(endpoint, args), targetSessionId: session.sessionId,
            })),
            h('div', { className: 'rp-card-foot' },
              h('div', { className: 'rp-card-actions' },
                rpBtn(t('rpGoSession'), () => ctx.openSession(session.sessionId), 'rp-btn-secondary rp-btn-sm'),
                rpBtn(t('rpContinueWorker'), () => { void ctx.act('relay/continueWorker', { chainId: item.chainId, sessionId: session.sessionId }) }, 'rp-btn-ghost rp-btn-sm', { disabled: ctx.busy }),
                h(RpConfirmButton, { key: 'reclaim', label: t('rpReclaimWorker'), confirmLabel: t('confirm'), disabled: ctx.busy, onConfirm: () => { void ctx.act('relay/reclaimWorker', { chainId: item.chainId, sessionId: session.sessionId }) } }),
              ),
            ),
          )
        }

        function rpAcceptCard(item, ctx) {
          const chain = ctx.chainsById.get(item.chainId)
          const detail = ctx.details[item.chainId] ?? null
          const features = detail?.features ?? []
          const partial = features.filter(feature => feature.passes === true && typeof feature.coverage === 'string' && feature.coverage !== 'full')
          const review = chain?.review ?? null
          return h('article', { key: item.id, className: 'rp-card rp-tight' },
            rpCardHead(item, t('rpTagAccept'), 'green'),
            // H18: a review that reached its limit, or none, did not pass: the card says what brought the delivery here.
            h('h3', { className: 'rp-card-title' }, review?.limitReached === true || review?.skipped != null ? rpReviewEndText(review) : t('rpAcceptQuestion')),
            h('p', { className: 'rp-card-why' }, t('rpAcceptWhy').replace('{n}', String(features.length || chain?.featuresTotal || 0))),
            h('div', { className: 'rp-summary-chips' },
              h('span', { className: 'rp-chip-stat' }, rpIcon('check', 'xs'), t('rpStatFeatures').replace('{done}', String(chain?.featuresDone ?? 0)).replace('{total}', String(chain?.featuresTotal ?? features.length))),
              h('span', { className: 'rp-chip-stat' }, rpIcon('check', 'xs'), review === null || review.skipped !== undefined ? t('rpStatNoReview') : review.limitReached === true ? t('rpStatReviewLimit').replace('{n}', String(review.failedRounds ?? review.round ?? '?')) : t('rpStatReview').replace('{n}', String(review.round ?? '?'))),
              partial.length > 0 ? h('span', { className: 'rp-chip-stat rp-amber' }, rpIcon('info', 'xs'), t('rpStatPartial').replace('{n}', String(partial.length))) : null,
            ),
            h('div', { className: 'rp-card-foot' },
              h('div', { className: 'rp-card-actions' },
                rpBtn(t('rpOpenAcceptance'), () => ctx.openChain(item.chainId, 'acceptance'), 'rp-btn-primary'),
              ),
              h('span', { className: 'rp-wait-meta' }, t('rpAcceptFoot')),
            ),
          )
        }

        function rpWriteFaultCard(item, ctx) {
          return h('article', { key: item.id, className: 'rp-card rp-tight' },
            rpCardHead(item, t('rpTagWriteFault'), 'neutral'),
            h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: '10px' } },
              h('div', { className: 'rp-item-main' },
                h('h3', { className: 'rp-card-title', style: { fontSize: '14px', marginBottom: '3px' } }, item.summary),
                h('p', { className: 'rp-card-why', style: { marginBottom: '0', fontSize: '12.5px' } }, (item.fault?.reason ?? '') + ' ' + t('rpWriteFaultHint')),
              ),
              rpBtn(t('rpGotIt'), () => { void ctx.act('relay/dismissWriteFault', { chainId: item.chainId }) }, 'rp-btn-secondary rp-btn-sm', { disabled: ctx.busy }),
            ),
          )
        }

        /** L04: a finished chain's follow-up that timed out, failed or was cut off. */
        /** The manual follow-ups of a finished chain: where each keeps its record, and its words. */
        const RP_TIERS = {
          normal: {
            field: 'aftercare', tag: 'rpTagAftercare', run: 'rpAftercareRun', retry: 'rpAftercareRetry', running: 'rpAftercareInProgress', open: 'rpAftercareOpen',
            startHint: 'rpAftercareStartHint', openHint: 'rpAftercareOpenHint', queued: 'rpAftercareQueued',
            faults: { timeout: 'rpAftercareTimeout', failed: 'rpAftercareFailed', interrupted: 'rpAftercareInterrupted' },
          },
          deep: {
            field: 'aftercareDeep', tag: 'rpTagDeepAftercare', run: 'rpAftercareDeepRun', retry: 'rpAftercareDeepRetry', running: 'rpAftercareDeepInProgress', open: 'rpAftercareDeepOpen',
            startHint: 'rpAftercareDeepStartHint', openHint: 'rpAftercareDeepOpenHint', queued: 'rpAftercareDeepQueued',
            faults: { timeout: 'rpDeepAftercareTimeout', failed: 'rpDeepAftercareFailed', interrupted: 'rpDeepAftercareInterrupted' },
          },
          walk: {
            field: 'aftercareWalk', tag: 'rpTagWalkAftercare', run: 'rpAftercareWalkRun', retry: 'rpAftercareWalkRetry', running: 'rpAftercareWalkInProgress', open: 'rpAftercareWalkOpen',
            startHint: 'rpAftercareWalkStartHint', openHint: 'rpAftercareWalkOpenHint', queued: 'rpAftercareWalkQueued',
            faults: { timeout: 'rpWalkAftercareTimeout', failed: 'rpWalkAftercareFailed', interrupted: 'rpWalkAftercareInterrupted', 'no-result': 'rpWalkAftercareNoResult', cut: 'rpWalkAftercareCut' },
          },
        }

        function rpAftercareCard(item, ctx) {
          const level = RP_TIERS[item.level] === undefined ? 'normal' : item.level
          return h('article', { key: item.id, className: 'rp-card rp-tight' },
            rpCardHead(item, t(RP_TIERS[level].tag), 'amber'),
            h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: '10px' } },
              h('div', { className: 'rp-item-main' },
                h('p', { className: 'rp-card-why', style: { marginBottom: '0', fontSize: '12.5px' } }, item.summary),
              ),
              item.sessionId ? rpBtn(t('rpGoSession'), () => ctx.openSession(item.sessionId), 'rp-btn-secondary rp-btn-sm') : null,
              rpBtn(t('rpGotIt'), () => { void ctx.act('relay/dismissAftercare', { chainId: item.chainId, level }) }, 'rp-btn-secondary rp-btn-sm', { disabled: ctx.busy }),
            ),
          )
        }

        function rpTamperCard(item, ctx) {
          return h('article', { key: item.id, className: 'rp-card' },
            rpCardHead(item, t('rpTagTamper'), 'red'),
            h('h3', { className: 'rp-card-title' }, t('rpTamperQuestion')),
            h('p', { className: 'rp-card-why' }, t('rpTamperWhy')),
            h('div', { className: 'rp-evidence-box' },
              (item.files ?? []).map(file => h('div', { key: file, className: 'rp-cmd-row' }, h('code', {}, file))),
            ),
            h('div', { className: 'rp-card-foot' },
              h('div', { className: 'rp-card-actions' },
                rpBtn(t('rpViewDiffAndResolve'), () => ctx.setModal({ type: 'dialog', title: t('rpTamperQuestion'), chainId: item.chainId, dialog: 'tamper' }), 'rp-btn-primary'),
              ),
              h('span', { className: 'rp-wait-meta' }, t('rpTamperFoot')),
            ),
          )
        }

        function rpReviewFailedCard(item, ctx) {
          return h('article', { key: item.id, className: 'rp-card' },
            rpCardHead(item, t('rpTagReviewFailed'), 'red'),
            h('h3', { className: 'rp-card-title' }, t('rpReviewFailedQuestion')),
            h('p', { className: 'rp-card-why' }, item.reason || ''),
            h('div', { className: 'rp-card-foot' },
              h('div', { className: 'rp-card-actions' },
                rpBtn(t('reviewRestart'), () => { void ctx.act('relay/restartReview', { chainId: item.chainId }) }, 'rp-btn-primary', { disabled: ctx.busy }),
                rpBtn(t('rpOpenChain'), () => ctx.openChain(item.chainId), 'rp-btn-ghost', { disabled: ctx.busy }),
              ),
              h('span', { className: 'rp-wait-meta' }, t('rpReviewFailedMeta')),
            ),
          )
        }

        function RpHandoffLimitCard({ item, ctx }) {
          const chain = ctx.chainsById.get(item.chainId)
          const currentMax = chain?.maxHandoffs ?? item.max ?? 32
          const suggested = Math.min(1000, currentMax + 8)
          const [target, setTarget] = useState(String(suggested))
          useEffect(() => { setTarget(String(suggested)) }, [suggested])
          const parsed = Number(target)
          const valid = Number.isInteger(parsed) && parsed > currentMax && parsed <= 1000
          return h('article', { key: item.id, className: 'rp-card' },
            rpCardHead(item, t('rpTagHandoffLimit'), 'amber'),
            h('h3', { className: 'rp-card-title' }, t('rpHandoffLimitQuestion').replace('{n}', String(item.max || item.count || 32))),
            h('p', { className: 'rp-card-why' }, t('rpHandoffLimitWhy')),
            h('div', { className: 'rp-handoff-limit' },
              h('label', {}, t('rpRaiseLimit')),
              h('input', {
                type: 'number', className: 'rp-num-input', min: currentMax + 1, max: 1000, value: target, disabled: ctx.busy,
                'aria-label': t('rpRaiseLimit'), onChange: event => setTarget(event.target.value),
              })),
            h('div', { className: 'rp-card-foot' },
              h('div', { className: 'rp-card-actions' },
                rpBtn(t('rpRaiseTo').replace('{n}', String(valid ? parsed : suggested)), () => { if (valid) void ctx.act('relay/raiseHandoffLimit', { chainId: item.chainId, maxHandoffs: parsed }) }, 'rp-btn-primary', { disabled: ctx.busy || !valid || currentMax >= 1000 }),
                rpBtn(t('rpStayPaused'), () => ctx.openChain(item.chainId), 'rp-btn-ghost'),
              ),
              h('span', { className: 'rp-wait-meta' }, t('rpHandoffLimitMeta')),
            ),
          )
        }

        /**
         * L23: delegated workers that sit idle with no blocker while they still hold open features. The Host
         * wakes them after stallMinutes; the panel's button does it now (K36, relay/continueWorker).
         */
        function rpIdleWorkers(chain, detail) {
          if (chain.status !== 'active') return []
          const features = Array.isArray(detail?.features) ? detail.features : []
          const sessions = Array.isArray(detail?.sessions) ? detail.sessions : []
          return sessions
            .filter(session => typeof session.parentSessionId === 'string' && session.parentSessionId.length > 0 && (session.blocker === null || session.blocker === undefined) && stateOf(session) === 'idle')
            .map(session => ({ session, open: features.filter(feature => feature.assignedSessionId === session.sessionId && feature.passes !== true) }))
            .filter(entry => entry.open.length > 0)
        }

        const rpContinueWorkerBtn = (ctx, chainId, sessionId) => rpBtn(t('continueWorker'), () => { void ctx.act('relay/continueWorker', { chainId, sessionId }) }, 'rp-btn-secondary rp-btn-sm', { disabled: ctx.busy, title: t('continueWorkerTitle') })

        function rpSourcesCard(item, ctx) {
          const view = item.view ?? {}
          const items = Array.isArray(view.items) ? view.items : []
          return h('article', { key: item.id, className: 'rp-card' },
            rpCardHead(item, t('sourcesTitle'), 'amber'),
            h('h3', { className: 'rp-card-title' }, t('rpSourcesQuestion')),
            h('p', { className: 'rp-card-why' }, t('sourcesConfirmNote')),
            typeof view.originChanged === 'string' && view.originChanged.length > 0
              ? h('div', { className: 'rp-notice rp-amber' }, rpIcon('alert'), h('div', { className: 'rp-grow' }, t('sourcesOriginChanged').replace('{path}', view.originChanged)))
              : null,
            h('div', { className: 'rp-evidence-box' },
              h('div', { className: 'rp-item-row' }, h('div', { className: 'rp-item-main' },
                h('div', { className: 'rp-item-name' }, h('span', { className: 'rp-item-fid' }, view.set ?? ''), `${items.length || view.total || 0} ${t('rpItems')}`),
                h('div', { className: 'rp-item-desc rp-mono' }, view.file ?? ''),
                items.slice(0, 8).map(entry => h('div', { key: entry.id, className: 'rp-item-desc' }, `${entry.id} ${entry.title ?? ''}${typeof entry.bar === 'string' && entry.bar.length > 0 ? ` — ${entry.bar}` : ''}`)),
                Array.isArray(view.excluded) && view.excluded.length > 0 ? h('div', { className: 'rp-item-desc rp-muted' }, `${t('sourcesExcluded')}: ${view.excluded.map(entry => entry?.id ?? String(entry)).join(', ')}`) : null,
              )),
            ),
            h('div', { className: 'rp-card-foot' },
              h('div', { className: 'rp-card-actions' },
                rpBtn(t('sourcesConfirm'), () => { void ctx.act('relay/confirmSources', { chainId: item.chainId, seen: view.seen }) }, 'rp-btn-primary', { disabled: ctx.busy }),
              ),
              h('span', { className: 'rp-wait-meta' }, t('rpSourcesMeta')),
            ),
          )
        }

        function rpDefaultsCard(item, ctx) {
          const pending = item.pending ?? {}
          const defaults = pending.defaults ?? {}
          return h('article', { key: item.id, className: 'rp-card' },
            rpCardHead(item, t('defaultsTitle'), 'amber'),
            h('h3', { className: 'rp-card-title' }, t('rpDefaultsQuestion')),
            h('p', { className: 'rp-card-why' }, t('defaultsNote').replace('{file}', pending.file ?? '.relay/defaults.json')),
            h('div', { className: 'rp-evidence-box' },
              typeof defaults.standingRulings === 'string' && defaults.standingRulings.length > 0 ? h('div', { className: 'rp-item-row' }, h('div', { className: 'rp-item-main' }, h('div', { className: 'rp-item-desc' }, defaults.standingRulings))) : null,
              Array.isArray(defaults.planChecks) && defaults.planChecks.length > 0 ? h('div', { className: 'rp-item-row' }, h('div', { className: 'rp-item-main' }, h('div', { className: 'rp-item-desc rp-mono' }, defaults.planChecks.join('　')))) : null,
              Number.isFinite(defaults.verifyTimeoutSeconds) ? h('div', { className: 'rp-evidence-note' }, `verifyTimeoutSeconds: ${defaults.verifyTimeoutSeconds}`) : null,
            ),
            h('div', { className: 'rp-card-foot' },
              h('div', { className: 'rp-card-actions' },
                rpBtn(t('defaultsApprove'), () => { void ctx.act('relay/decideProjectDefaults', { chainId: item.chainId, approve: true }) }, 'rp-btn-primary', { disabled: ctx.busy }),
                rpBtn(t('defaultsIgnore'), () => { void ctx.act('relay/decideProjectDefaults', { chainId: item.chainId, approve: false }) }, 'rp-btn-secondary', { disabled: ctx.busy }),
              ),
            ),
          )
        }

        function rpNoBaselineCard(item, ctx) {
          const pending = item.pending ?? {}
          const docs = Array.isArray(pending.documents) ? pending.documents : []
          return h('article', { key: item.id, className: 'rp-card' },
            rpCardHead(item, t('originTitle'), 'amber'),
            h('h3', { className: 'rp-card-title' }, t('rpNoBaselineQuestion')),
            h('p', { className: 'rp-card-why' }, t('noBaselineNote').replace('{documents}', docs.join(t('sep')))),
            h('div', { className: 'rp-card-foot' },
              h('div', { className: 'rp-card-actions' },
                rpBtn(t('noBaselineConfirm'), () => { void ctx.act('relay/confirmNoBaseline', { chainId: item.chainId, seen: JSON.stringify(docs) }) }, 'rp-btn-primary', { disabled: ctx.busy }),
                rpBtn(t('rpOpenChain'), () => ctx.openChain(item.chainId), 'rp-btn-ghost'),
              ),
            ),
          )
        }

        function rpOriginCard(item, ctx) {
          const pending = item.pending ?? {}
          const gaps = Array.isArray(pending.items) ? pending.items : []
          const status = ctx.chainsById.get(item.chainId)?.status
          return h('article', { key: item.id, className: 'rp-card' },
            rpCardHead(item, t('originTitle'), 'amber'),
            h('h3', { className: 'rp-card-title' }, t('rpOriginQuestion').replace('{n}', String(gaps.length + (pending.more ?? 0)))),
            h('p', { className: 'rp-card-why' }, status === 'reviewing' ? t('originGapsReviewing') : status === 'awaiting_acceptance' ? t('originGapsHandWarn') : t('rpOriginWhy')),
            h('div', { className: 'rp-evidence-box' }, gaps.slice(0, 8).map((entry, index) => h('div', { key: String(index), className: 'rp-item-row' },
              h('div', { className: 'rp-item-main' }, h('div', { className: 'rp-item-desc' }, `${entry.section ?? ''}: ${entry.requirement ?? ''}`)),
            ))),
            h('div', { className: 'rp-card-foot' },
              h('div', { className: 'rp-card-actions' },
                status === 'reviewing' ? null : rpBtn(t('originGapsHand'), () => { void ctx.act('relay/decideOriginGaps', { chainId: item.chainId, hand: true, seen: JSON.stringify(gaps) }) }, 'rp-btn-primary', { disabled: ctx.busy }),
                rpBtn(t('originGapsDismiss'), () => ctx.setModal({ type: 'origin', chainId: item.chainId, items: gaps, text: '', error: null }), 'rp-btn-secondary', { disabled: ctx.busy }),
              ),
            ),
          )
        }

        function rpMergeCard(item, ctx) {
          const group = item.group ?? {}
          const groupId = typeof item.result?.id === 'string' ? item.result.id : ''
          const chain = ctx.chainsById?.get?.(item.chainId) ?? null
          const detail = ctx.details?.[item.chainId] ?? null
          const caps = rpCaps(chain, detail)
          const allowed = groupId !== '' && caps.canMergeGroups[groupId] === true
          const reason = groupId === '' ? undefined : rpGroupBlockedReason(chain ?? {}, detail, { id: groupId }, caps, 'merge')
          return h('article', { key: item.id, className: 'rp-card rp-tight' },
            rpCardHead(item, t('rpTagMerge'), ''),
            h('h3', { className: 'rp-card-title' }, t('rpMergeQuestion').replace('{id}', groupId !== '' ? groupId : '?')),
            h('p', { className: 'rp-card-why' }, t('rpMergeWhy').replace('{title}', group.title ?? (groupId !== '' ? groupId : '?'))),
            h('div', { className: 'rp-card-foot' },
              h('div', { className: 'rp-card-actions' },
                h(RpConfirmButton, { key: 'merge', label: t('rpMergeNow'), confirmLabel: t('confirm'), primary: true, disabled: ctx.busy || groupId === '' || !allowed, title: reason, onConfirm: () => { if (groupId !== '') void ctx.act('relay/mergeGroup', { chainId: item.chainId, groupId }) } }),
                rpBtn(t('rpOpenChain'), () => ctx.openChain(item.chainId), 'rp-btn-ghost'),
              ),
              h('span', { className: 'rp-wait-meta' }, t('rpMergeMeta')),
            ),
          )
        }

        function rpDecisionCard(item, ctx) {
          const decision = item.decision
          return h('article', { key: item.id, className: 'rp-card' },
            rpCardHead(item, decision.kind === 'approval' ? t('attnApproval') : t('attnQuestion'), 'amber'),
            h('h3', { className: 'rp-card-title' }, decision.title || decision.detail || t('rpDecisionApproval')),
            decision.detail ? h('p', { className: 'rp-card-why' }, decision.detail) : null,
            h('div', { className: 'rp-card-foot' },
              h('div', { className: 'rp-card-actions' },
                typeof decision.sessionId === 'string' && decision.sessionId.length > 0
                  ? rpBtn(t('rpGoSession'), () => ctx.openSession(decision.sessionId), 'rp-btn-primary')
                  : null,
              ),
              h('span', { className: 'rp-wait-meta' }, t('rpNativeApprovalNote')),
            ),
          )
        }

        function rpGenericCard(item, ctx) {
          return h('article', { key: item.id, className: 'rp-card rp-tight' },
            rpCardHead(item, t('rpNeedYou'), 'amber'),
            h('h3', { className: 'rp-card-title' }, item.summary || t('rpNeedYou')),
            h('p', { className: 'rp-card-why' }, t('rpGenericItemHint')),
            h('div', { className: 'rp-card-foot' },
              h('div', { className: 'rp-card-actions' },
                item.chainId !== null && item.chainId !== undefined
                  ? rpBtn(t('rpOpenChain'), () => ctx.openChain(item.chainId), 'rp-btn-primary')
                  : null),
            ),
          )
        }

        /** Small two-step confirmation in the new button style, for low-frequency group actions. */
        function RpConfirmButton({ label, confirmLabel, onConfirm, disabled = false, primary = false, title }) {
          const [armed, setArmed] = useState(false)
          useEffect(() => {
            if (!armed) return undefined
            const timer = setTimeout(() => setArmed(false), 8000)
            return () => clearTimeout(timer)
          }, [armed])
          const cls = primary ? 'rp-btn rp-btn-primary rp-btn-sm' : 'rp-btn rp-btn-secondary rp-btn-sm'
          if (!armed) return h('button', { type: 'button', className: cls, disabled, title, onClick: () => setArmed(true) }, label)
          return h(React.Fragment, null,
            h('button', { type: 'button', className: cls, disabled, title, onClick: () => { setArmed(false); onConfirm() } }, confirmLabel),
            h('button', { type: 'button', className: 'rp-btn rp-btn-ghost rp-btn-sm', disabled, onClick: () => setArmed(false) }, t('cancel')),
          )
        }

        /** One card for one inbox item. */
        function rpItemCard(item, ctx) {
          if (typeof item.chainId === 'string' && typeof ctx.busyFor === 'function') ctx = { ...ctx, busy: ctx.busyFor(item.chainId) }
          item = { ...item, _ctx: ctx }
          switch (item.kind) {
            case 'decision': return rpDecisionCard(item, ctx)
            case 'commands': return rpCommandsCard(item, ctx)
            case 'coverage': return rpCoverageCard(item, ctx)
            case 'proposals': return rpProposalsCard(item, ctx)
            case 'releases':
            case 'disputes': return rpSimpleProposalsCard(item, ctx)
            case 'rulings': return rpRulingsCard(item, ctx)
            case 'launch': return rpLaunchItemCard(item, ctx)
            case 'blocker': return rpBlockerCard(item, ctx)
            case 'worker': return rpWorkerCard(item, ctx)
            case 'accept': return rpAcceptCard(item, ctx)
            case 'writeFault': return rpWriteFaultCard(item, ctx)
            case 'aftercare': return rpAftercareCard(item, ctx)
            case 'tamper': return rpTamperCard(item, ctx)
            case 'reviewFailed': return rpReviewFailedCard(item, ctx)
            case 'handoffLimit': return h(RpHandoffLimitCard, { key: item.id ?? item.key, item, ctx })
            case 'sources': return rpSourcesCard(item, ctx)
            case 'defaults': return rpDefaultsCard(item, ctx)
            case 'noBaseline': return rpNoBaselineCard(item, ctx)
            case 'origin': return rpOriginCard(item, ctx)
            case 'merge': return rpMergeCard(item, ctx)
            case 'inbox': return h(RpInboxCard, { key: item.id ?? item.key, item, ctx })
            default: return rpGenericCard(item, ctx)
          }
        }

        /* Motion layer: short, purposeful micro-animations; scoped to .rp-app and disabled by prefers-reduced-motion. */
        const RP_MOTION_CSS = `
@keyframes rp-fade-in { from { opacity: 0; } to { opacity: 1; } }
@keyframes rp-page-in { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } }
@keyframes rp-rise { from { opacity: 0; transform: translateY(7px); } to { opacity: 1; transform: none; } }
@keyframes rp-card-in { from { opacity: 0; transform: translateY(6px) scale(.992); } to { opacity: 1; transform: none; } }
@keyframes rp-cell-in { from { opacity: 0; transform: translateY(5px) scaleX(.55); } to { opacity: 1; transform: none; } }
@keyframes rp-bar-grow { from { transform: scaleX(0); } to { transform: scaleX(1); } }
@keyframes rp-drawer-in { from { opacity: 0; transform: translateX(26px); } to { opacity: 1; transform: none; } }
@keyframes rp-scrim-in { from { opacity: 0; } to { opacity: 1; } }
@keyframes rp-modal-in { from { opacity: 0; transform: translateY(10px) scale(.96); } to { opacity: 1; transform: none; } }
@keyframes rp-menu-in { from { opacity: 0; transform: translateY(-5px) scale(.97); } to { opacity: 1; transform: none; } }
@keyframes rp-badge-pop { 0% { transform: scale(.72); } 60% { transform: scale(1.16); } 100% { transform: scale(1); } }
@keyframes rp-live { 0%, 100% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--green) 50%, transparent); opacity: 1; } 50% { box-shadow: 0 0 0 4px transparent; opacity: .55; } }
@keyframes rp-dot-breathe { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: .45; transform: scale(.8); } }
@keyframes rp-chip-breathe { 0%, 100% { box-shadow: 0 0 0 0 transparent; } 50% { box-shadow: 0 0 0 2px color-mix(in srgb, currentColor 16%, transparent); } }
@keyframes rp-wait-breathe { 0%, 100% { opacity: 1; } 50% { opacity: .62; } }
/* 8px repeat along 135deg is 11.314px horizontally: one full shift loops seamlessly. */
@keyframes rp-stripes { to { background-position: 11.314px 0; } }
@keyframes rp-loading { from { background-position: -40% 0; } to { background-position: 140% 0; } }
@keyframes rp-soft-pulse { 0%, 100% { opacity: 1; } 50% { opacity: .62; } }

/* page / tab / list entrances: backwards fill so hover transforms still work afterwards */
.rp-page { animation: rp-page-in .28s cubic-bezier(.2,.7,.2,1) backwards; }
.rp-page > *, .rp-tab-body > * { animation: rp-rise .34s cubic-bezier(.2,.7,.2,1) backwards; }
.rp-page > *:nth-child(2), .rp-tab-body > *:nth-child(2) { animation-delay: 35ms; }
.rp-page > *:nth-child(3), .rp-tab-body > *:nth-child(3) { animation-delay: 70ms; }
.rp-page > *:nth-child(4), .rp-tab-body > *:nth-child(4) { animation-delay: 105ms; }
.rp-page > *:nth-child(5), .rp-tab-body > *:nth-child(5) { animation-delay: 140ms; }
.rp-page > *:nth-child(6), .rp-tab-body > *:nth-child(6) { animation-delay: 170ms; }
.rp-page > *:nth-child(n+7), .rp-tab-body > *:nth-child(n+7) { animation-delay: 190ms; }
.rp-tier { animation: none !important; }
.rp-tier > .rp-card { animation: rp-card-in .36s cubic-bezier(.2,.7,.2,1) backwards; }
.rp-tier > .rp-card:nth-child(2) { animation-delay: 40ms; }
.rp-tier > .rp-card:nth-child(3) { animation-delay: 80ms; }
.rp-tier > .rp-card:nth-child(4) { animation-delay: 115ms; }
.rp-tier > .rp-card:nth-child(5) { animation-delay: 145ms; }
.rp-tier > .rp-card:nth-child(n+6) { animation-delay: 170ms; }
.rp-notice, .rp-receipt, .rp-empty-ok, .rp-done-strip { animation: rp-rise .3s cubic-bezier(.2,.7,.2,1) backwards; }

/* rail */
.rp-brand-mark { transition: transform .25s cubic-bezier(.34,1.56,.64,1), box-shadow .25s ease; }
.rp-brand-mark:hover { transform: rotate(-8deg) scale(1.06); }
.rp-nav-item, .rp-rail-foot-btn, .rp-ended-toggle { transition: background-color .16s ease, color .16s ease, border-color .16s ease, box-shadow .16s ease, transform .16s ease; }
.rp-rail-foot-btn:hover { transform: translateX(2px); }
.rp-nav-count { transition: transform .2s ease, background-color .2s ease; }
.rp-nav-count:not(.rp-zero) { animation: rp-badge-pop .4s cubic-bezier(.34,1.56,.64,1); }
.rp-chain-item { position: relative; transition: background-color .18s ease, border-color .18s ease, box-shadow .18s ease, transform .16s ease; }
.rp-chain-item::before { content: ""; position: absolute; left: 0; top: 11px; bottom: 11px; width: 3px; border-radius: 3px; background: var(--accent); opacity: 0; transform: scaleY(.4); transition: opacity .2s ease, transform .22s cubic-bezier(.34,1.56,.64,1); }
.rp-chain-item:hover { transform: translateX(2px); }
.rp-chain-item.rp-active { box-shadow: 0 2px 12px rgba(0, 0, 0, .35), var(--shadow-sm); }
.rp-chain-item.rp-active::before { opacity: 1; transform: none; }
.rp-chain-item.rp-active:hover { transform: none; }
.rp-ci-chip.rp-act, .rp-ci-chip.rp-paused { animation: rp-chip-breathe 2.8s ease-in-out infinite; }
.rp-ci-chip.rp-accept { animation: rp-chip-breathe 3.6s ease-in-out infinite; }
.rp-ci-bar i, .rp-ws-bar i { transform-origin: left center; animation: rp-bar-grow .75s cubic-bezier(.2,.8,.2,1) backwards; transition: width .6s cubic-bezier(.2,.8,.2,1), background-color .35s ease; }

/* interactive surfaces */
.rp-btn { transition: background-color .16s ease, border-color .16s ease, color .16s ease, box-shadow .18s ease, transform .14s ease; }
.rp-btn:not(.rp-btn-ghost):hover:not(:disabled) { transform: translateY(-1px); }
.rp-btn:not(.rp-btn-ghost):hover:not(:disabled) { box-shadow: 0 4px 12px rgba(0, 0, 0, .35); }
.rp-btn-primary:hover:not(:disabled) { box-shadow: 0 5px 14px rgba(0, 0, 0, .4); }
.rp-btn:active:not(:disabled) { transform: translateY(0) scale(.97); }
.rp-link-btn { transition: color .15s ease, opacity .15s ease; }
.rp-link-btn:active { opacity: .6; }
.rp-icon-btn { transition: background-color .16s ease, color .16s ease, border-color .16s ease, transform .16s ease; }
.rp-icon-btn:hover { transform: translateY(-1px); }
.rp-icon-btn:active { transform: scale(.94); }
.rp-ws-menu[open] > summary { background: var(--surface-3); }
.rp-menu-pop { animation: rp-menu-in .16s ease-out both; transform-origin: top right; }
.rp-menu-item { transition: background-color .14s ease, color .14s ease, padding-left .14s ease; }
.rp-menu-item:hover:not(:disabled) { padding-left: 12px; }
.rp-tab { transition: color .18s ease, border-color .22s ease; }
.rp-tab:hover { color: var(--text); }
.rp-tab-dot { animation: rp-dot-breathe 1.9s ease-in-out infinite; }
.rp-filter-chip { transition: background-color .18s ease, color .18s ease, box-shadow .18s ease; }
.rp-search-box { transition: border-color .18s ease, box-shadow .18s ease; }
.rp-frow { transition: background-color .16s ease; }
.rp-frow .rp-fchevron { transition: transform .18s ease, color .18s ease; }
.rp-frow:hover .rp-fchevron { transform: translateX(3px); color: var(--accent); }
.rp-fcard { transition: border-color .2s ease, box-shadow .2s ease; }
.rp-fcard:hover { border-color: var(--border-2); box-shadow: 0 6px 18px rgba(0, 0, 0, .32); }
.rp-rec-item { transition: background-color .16s ease, color .16s ease, padding-left .16s ease; }
.rp-rec-item:hover { padding-left: 12px; }
.rp-session-row { transition: background-color .16s ease; }

/* cards & notices */
.rp-card { transition: border-color .2s ease, box-shadow .22s ease, transform .2s ease; }
.rp-card:hover { border-color: var(--border-2); box-shadow: 0 8px 22px rgba(0, 0, 0, .34); transform: translateY(-1px); }
.rp-drawer .rp-d-section { animation: rp-rise .3s cubic-bezier(.2,.7,.2,1) backwards; }
.rp-drawer .rp-d-section:nth-child(2) { animation-delay: 30ms; }
.rp-drawer .rp-d-section:nth-child(3) { animation-delay: 55ms; }
.rp-drawer .rp-d-section:nth-child(4) { animation-delay: 80ms; }
.rp-drawer .rp-d-section:nth-child(5) { animation-delay: 100ms; }
.rp-drawer .rp-d-section:nth-child(n+6) { animation-delay: 115ms; }
.rp-drawer-scrim { animation: rp-scrim-in .2s ease-out both; }
.rp-drawer { animation: rp-drawer-in .3s cubic-bezier(.2,.8,.2,1) both; }
.rp-modal-scrim { animation: rp-scrim-in .18s ease-out both; }
.rp-modal { animation: rp-modal-in .24s cubic-bezier(.2,.8,.2,1) both; }
.rp-updated .rp-live-dot { animation: rp-live 2.2s ease-in-out infinite; }

/* status signals */
.rp-status-pill { transition: background-color .25s ease, color .25s ease; }
.rp-status-pill.rp-act::before, .rp-status-pill.rp-run::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; flex: none; animation: rp-dot-breathe 2s ease-in-out infinite; }
.rp-status-pill.rp-ok::before, .rp-status-pill.rp-done::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; flex: none; }
.rp-block-chip { transition: background-color .2s ease; }
.rp-menu-tag { transition: background-color .2s ease; }

/* 做到哪了: cells sweep in with a small stagger; state blocks carry their own motion */
.rp-fp-cell { animation: rp-cell-in .34s cubic-bezier(.2,.8,.2,1) backwards; transition: transform .18s ease; }
.rp-fp-cell:hover { transform: translateY(-2px); }
.rp-fp-cell:active { transform: translateY(0) scale(.96); }
.rp-fp-cell:nth-child(2) { animation-delay: 18ms; }
.rp-fp-cell:nth-child(3) { animation-delay: 36ms; }
.rp-fp-cell:nth-child(4) { animation-delay: 54ms; }
.rp-fp-cell:nth-child(5) { animation-delay: 72ms; }
.rp-fp-cell:nth-child(6) { animation-delay: 90ms; }
.rp-fp-cell:nth-child(7) { animation-delay: 108ms; }
.rp-fp-cell:nth-child(8) { animation-delay: 126ms; }
.rp-fp-cell:nth-child(9) { animation-delay: 144ms; }
.rp-fp-cell:nth-child(10) { animation-delay: 162ms; }
.rp-fp-cell:nth-child(11) { animation-delay: 180ms; }
.rp-fp-cell:nth-child(12) { animation-delay: 198ms; }
.rp-fp-cell:nth-child(n+13) { animation-delay: 212ms; }
.rp-fp-bar { transition: transform .18s ease, filter .18s ease, background-color .3s ease; }
.rp-fp-cell:hover .rp-fp-bar { transform: scaleY(1.35); filter: brightness(1.05); }
.rp-fp-run .rp-fp-bar { animation: rp-wait-breathe 1.9s ease-in-out infinite; }
.rp-fp-wait .rp-fp-bar { animation: rp-wait-breathe 2.6s ease-in-out infinite; }
.rp-fp-attn .rp-fp-bar { animation: rp-wait-breathe 1.5s ease-in-out infinite; }
.rp-fp-partial .rp-fp-bar { background-size: 11.314px 100%; animation: rp-stripes .62s linear infinite; }
.rp-fp-leg { transition: transform .16s ease; }
.rp-fp-leg:hover { transform: translateY(-1px); }

/* manual refresh: a slim loading bar at the top of the pane */
.rp-main { position: relative; }
.rp-main[data-refreshing="true"]::before { content: ""; position: sticky; top: 0; display: block; height: 2px; margin-bottom: -2px; z-index: 20; background: linear-gradient(90deg, transparent, var(--accent), transparent); background-size: 40% 100%; background-repeat: no-repeat; animation: rp-loading .9s linear infinite; }

/* real-data polish: long chain titles, feature names and verify commands must never squeeze the layout */
.rp-cmd-row { align-items: flex-start; }
.rp-cmd-row code { flex: 1 1 0; min-width: 0; }
.rp-cmd-use { flex: 0 1 auto; max-width: 42%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rp-eyebrow-chain { display: inline-block; max-width: clamp(160px, 42%, 360px); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; vertical-align: bottom; }
.rp-ws-title { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
.rp-card-title, .rp-now-title, .rp-item-name, .rp-ruling-why, .rp-card-why { overflow-wrap: anywhere; }
.rp-fp-id { white-space: nowrap; }
.rp-tier-head { flex-wrap: wrap; }
.rp-review-details > summary { cursor: pointer; color: var(--accent); font-size: 12px; font-weight: 550; width: fit-content; }
.rp-review-details .rp-review-text { margin-top: 5px; white-space: pre-wrap; overflow-wrap: anywhere; }
@container rp (max-width: 640px) { .rp-cmd-use { display: none; } .rp-eyebrow-chain { max-width: 46vw; } }

/* restored legacy capabilities: balance/cost readouts, chain filter, KPI strip, facts, track and settings link */
@keyframes rp-rotate { to { transform: rotate(360deg); } }
.rp-rail-head-actions { margin-left: auto; display: inline-flex; align-items: center; gap: 4px; }
.rp-rail-refresh { width: 22px; height: 22px; border-radius: 6px; border: 1px solid transparent; }
.rp-rail-refresh:hover:not(:disabled) { background: var(--surface-3); border-color: var(--border); }
.rp-rail-refresh:disabled { opacity: .65; cursor: default; }
.rp-spinning .rp-ico { animation: rp-rotate 1s linear infinite; }
.rp-usage { margin: 0 12px 10px; padding: 9px 11px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface); display: flex; flex-direction: column; gap: 5px; }
.rp-usage-row { display: flex; align-items: baseline; gap: 8px; min-width: 0; font-size: 12px; }
.rp-usage-k { color: var(--text-3); white-space: nowrap; }
.rp-usage-v { margin-left: auto; color: var(--text); font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rp-usage-v span + span { margin-left: 6px; }
.rp-rail-search { padding: 0 12px 10px; }
.rp-rail-search input { box-sizing: border-box; width: 100%; height: 30px; padding: 0 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); color: var(--text); font: inherit; font-size: 12px; outline: none; transition: border-color .16s ease, box-shadow .16s ease; }
.rp-rail-search input::placeholder { color: var(--text-3); }
.rp-rail-search input:focus { border-color: var(--accent-border); box-shadow: 0 0 0 2px var(--accent-soft); }
.rp-rail-empty { padding: 14px 6px; color: var(--text-3); font-size: 12px; }
.rp-kpis { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 10px; margin-bottom: 16px; }
.rp-kpi { display: flex; flex-direction: column; gap: 2px; padding: 10px 12px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface); }
.rp-kpi-value { font-size: 17px; font-weight: 650; color: var(--text); font-variant-numeric: tabular-nums; line-height: 1.3; }
.rp-kpi-label { font-size: 11.5px; color: var(--text-3); }
@container rp (max-width: 980px) { .rp-kpis { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
.rp-ws-objective { margin: 6px 0 0; color: var(--text-2); font-size: 12.5px; line-height: 1.6; overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.rp-facts-card { padding: 14px 18px; }
.rp-facts-card .relay-facts { margin: 0; padding-top: 0; border-top: none; }
.rp-facts-card .relay-mono { max-width: min(520px, 60vw); }
.rp-continuity .relay-card-title { margin-bottom: 8px; }
.rp-cmd-item + .rp-cmd-item { border-top: 1px solid var(--border); }
.rp-cmd-item .rp-evidence-note { border-top: none; background: transparent; padding-top: 0; }
.rp-track-wrap .relay-track { margin: 0; }
.rp-settings-actions { display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap; padding-top: 3px; }
.rp-update .rp-btn { flex: none; }

@media (prefers-reduced-motion: reduce) {
  .rp-app *, .rp-app *::before, .rp-app *::after { animation: none !important; transition: none !important; }
}
/* Motion polish: short, purposeful transitions and entrances; live states breathe; reduced-motion turns it all off. */
.rp-page { animation-duration: .2s; }
.rp-page > *, .rp-tab-body > * { animation-duration: .22s; }
.rp-page > *:nth-child(2), .rp-tab-body > *:nth-child(2) { animation-delay: 20ms; }
.rp-page > *:nth-child(3), .rp-tab-body > *:nth-child(3) { animation-delay: 40ms; }
.rp-page > *:nth-child(4), .rp-tab-body > *:nth-child(4) { animation-delay: 60ms; }
.rp-page > *:nth-child(n+5), .rp-tab-body > *:nth-child(n+5) { animation-delay: 80ms; }
.rp-tier > .rp-card { animation-duration: .22s; }
.rp-tier > .rp-card:nth-child(2) { animation-delay: 25ms; }
.rp-tier > .rp-card:nth-child(3) { animation-delay: 50ms; }
.rp-tier > .rp-card:nth-child(4) { animation-delay: 75ms; }
.rp-tier > .rp-card:nth-child(n+5) { animation-delay: 95ms; }
.rp-notice, .rp-receipt, .rp-empty-ok, .rp-done-strip { animation-duration: .18s; }
.rp-drawer { animation-duration: .22s; }
.rp-modal { animation-duration: .2s; }
.rp-drawer .rp-d-section { animation-duration: .2s; }
.rp-fp-cell { animation-duration: .22s; }
.rp-nav-count:not(.rp-zero) { animation-duration: .32s; }
.rp-brand-mark:hover { transform: rotate(-5deg) scale(1.05); }
.rp-inbox-stats { animation: rp-fade-in .2s ease both; }
.rp-all-done, .rp-problems-card, .rp-doc-card, .rp-rulings-form, .rp-verify-settings, .rp-settings-form > .rp-sg { animation: rp-rise .2s cubic-bezier(.2,.7,.2,1) backwards; }
.rp-plan-head, .rp-group-grid > .rp-group-card { animation: rp-card-in .2s cubic-bezier(.2,.7,.2,1) backwards; }
.rp-group-grid > .rp-group-card:nth-child(2) { animation-delay: 30ms; }
.rp-group-grid > .rp-group-card:nth-child(3) { animation-delay: 55ms; }
.rp-group-grid > .rp-group-card:nth-child(n+4) { animation-delay: 75ms; }
.rp-set-bar { animation: rp-modal-in .18s cubic-bezier(.2,.7,.2,1) both; }
.rp-set-row, .rp-verify-settings-row, .rp-frow-wrap, .rp-problem-row { transition: background-color .15s ease; }
.rp-set-row:hover, .rp-verify-settings-row:hover, .rp-frow-wrap:hover, .rp-problem-row:hover { background: color-mix(in srgb, var(--surface-2) 55%, transparent); }
.rp-finline-accept { transition: transform .14s ease, box-shadow .14s ease; }
.rp-finline-accept:hover:not(:disabled) { transform: translateY(-1px); box-shadow: 0 4px 12px rgba(0, 0, 0, .3); }
.rp-audit-line, .rp-session-card, .rp-hit-li { animation: rp-rise .18s cubic-bezier(.2,.7,.2,1) backwards; }
.rp-audit-line:nth-child(2), .rp-hit-li:nth-child(2), .rp-session-card:nth-child(2) { animation-delay: 20ms; }
.rp-audit-line:nth-child(3), .rp-hit-li:nth-child(3), .rp-session-card:nth-child(3) { animation-delay: 35ms; }
.rp-hit { transition: background-color .15s ease, transform .15s ease; }
.rp-hit:hover { transform: translateX(2px); }
.rp-audit-detail[open] .rp-audit-raw { animation: rp-fade-in .18s ease both; }
.rp-acc-details[open] .rp-details-body { animation: rp-rise .18s ease both; }
.rp-audit-detail > summary::before { transition: transform .15s ease; }
/* Running-state motion: live work is visibly alive; paused and finished states stay calm. */
@keyframes rp-run-ring { 0%, 100% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--accent) 55%, transparent); opacity: 1; } 50% { box-shadow: 0 0 0 5px transparent; opacity: .6; } }
@keyframes rp-run-sweep { 0% { transform: translateX(-110%); opacity: .15; } 45% { opacity: .85; } 100% { transform: translateX(260%); opacity: .15; } }
@keyframes rp-run-bar { 0% { background-position: 0 -120%; } 100% { background-position: 0 220%; } }
@keyframes rp-run-glow { 0%, 100% { box-shadow: inset 0 0 0 1px transparent, 0 0 0 0 transparent; } 50% { box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent) 28%, transparent), 0 0 0 3px color-mix(in srgb, var(--accent) 8%, transparent); } }
.rp-app .rp-ci-live { animation: rp-run-ring 1.8s ease-in-out infinite; }
.rp-chain-item.rp-running::after { content: ""; position: absolute; inset: 0; border-radius: 10px; pointer-events: none; animation: rp-run-glow 2.4s ease-in-out infinite; }
.rp-app .rp-ci-chip.rp-paused { animation: none; }
.rp-app .rp-status-pill.rp-run { animation: rp-run-glow 2.2s ease-in-out infinite; }
.rp-now-card.rp-running { position: relative; overflow: hidden; border-color: color-mix(in srgb, var(--accent) 30%, var(--border)); }
.rp-now-card.rp-running::after { content: ""; position: absolute; inset: 0 auto 0 0; width: 3px; background: linear-gradient(180deg, transparent, var(--accent), transparent); background-size: 100% 220%; animation: rp-run-bar 2.4s linear infinite; opacity: .9; pointer-events: none; }
.rp-now-card.rp-running .rp-overline:first-child::before { content: ""; display: inline-block; width: 6px; height: 6px; margin-right: 6px; border-radius: 50%; background: var(--accent); vertical-align: middle; animation: rp-dot-breathe 1.8s ease-in-out infinite; }
.rp-ws-bar.rp-live-bar i { position: relative; overflow: hidden; }
.rp-ws-bar.rp-live-bar i::after { content: ""; position: absolute; inset: 0; width: 42%; background: linear-gradient(90deg, transparent, rgba(255, 255, 255, .5), transparent); animation: rp-run-sweep 1.9s ease-in-out infinite; }
.rp-fi.rp-run { animation: rp-run-ring 1.8s ease-in-out infinite; }
.rp-fi.rp-wait { animation: rp-wait-breathe 2.4s ease-in-out infinite; }
.rp-fi.rp-attn { animation: rp-dot-breathe 1.6s ease-in-out infinite; }
.rp-fp-run .rp-fp-bar { animation: rp-run-glow 1.8s ease-in-out infinite; }
.rp-fp-pass .rp-fp-bar,
.rp-fp-run .rp-fp-bar,
.rp-fp-wait .rp-fp-bar,
.rp-fp-attn .rp-fp-bar { position: relative; overflow: hidden; }
.rp-fp-pass .rp-fp-bar::after,
.rp-fp-run .rp-fp-bar::after,
.rp-fp-wait .rp-fp-bar::after,
.rp-fp-attn .rp-fp-bar::after { content: ""; position: absolute; top: 0; bottom: 0; left: 0; width: 45%; background: linear-gradient(90deg, transparent, rgba(255, 255, 255, .5), transparent); animation: rp-run-sweep 1.7s ease-in-out infinite; pointer-events: none; }
.rp-fp-pass .rp-fp-bar::after { animation-duration: 3.6s; }
.rp-fp-run .rp-fp-bar::after { animation-duration: 1.7s; }
.rp-fp-wait .rp-fp-bar::after { animation-duration: 2.6s; }
.rp-fp-attn .rp-fp-bar::after { animation-duration: 1.25s; }
.rp-session-card.rp-session-running { background: color-mix(in srgb, var(--accent) 7%, transparent); border-radius: 8px; }
.rp-session-running .rp-session-head .rp-pill.rp-blue:first-of-type::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; animation: rp-dot-breathe 1.6s ease-in-out infinite; }
@media (prefers-reduced-motion: reduce) {
  .rp-app *, .rp-app *::before, .rp-app *::after { animation: none !important; transition: none !important; }
}
`

        /* Overview home: every motion is decorative, scoped to the page and turned off by prefers-reduced-motion. */
        const RP_OVERVIEW_CSS = `
@keyframes rp-ov-drift-a { 0% { transform: translate3d(-6%, -4%, 0) scale(1); } 50% { transform: translate3d(12%, 10%, 0) scale(1.16); } 100% { transform: translate3d(-4%, 12%, 0) scale(1.04); } }
@keyframes rp-ov-drift-b { 0% { transform: translate3d(6%, 4%, 0) scale(1.04); } 50% { transform: translate3d(-10%, -8%, 0) scale(1.2); } 100% { transform: translate3d(4%, -12%, 0) scale(.96); } }
@keyframes rp-ov-stars { to { background-position: 18px 18px; } }
@keyframes rp-ov-spin { to { transform: rotate(360deg); } }
@keyframes rp-ov-spin-rev { to { transform: rotate(-360deg); } }
@keyframes rp-ov-ring-draw { from { stroke-dashoffset: 402.12; } to { stroke-dashoffset: var(--rp-ov-o); } }
@keyframes rp-ov-orbit-breathe { 0%, 100% { opacity: .55; transform: scale(.94); } 50% { opacity: .95; transform: scale(1.06); } }
@keyframes rp-ov-live-ring { 0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--green) 60%, transparent); } 70%, 100% { box-shadow: 0 0 0 5px transparent; } }
@keyframes rp-ov-card-in { from { opacity: 0; transform: translateY(10px) scale(.97); } to { opacity: 1; transform: none; } }
@keyframes rp-ov-border-flow { from { background-position: 200% 0; } to { background-position: -200% 0; } }
@keyframes rp-ov-eq { 0%, 100% { transform: scaleY(.3); } 50% { transform: scaleY(1); } }
@keyframes rp-ov-sweep { 0% { transform: translateX(-120%); } 55% { opacity: .8; } 100% { transform: translateX(260%); } }
@keyframes rp-ov-dot-pulse { 0%, 100% { opacity: 1; } 50% { opacity: .35; } }
@keyframes rp-ov-core-breathe { 0%, 100% { transform: scale(.96); } 50% { transform: scale(1.04); } }
@keyframes rp-ov-ray-draw { from { stroke-dashoffset: 100; } to { stroke-dashoffset: 0; } }
@keyframes rp-ov-ray-flow { from { stroke-dashoffset: 100; } to { stroke-dashoffset: 0; } }
@keyframes rp-ov-rays-aura { 0%, 100% { opacity: .12; transform: scale(.92); } 50% { opacity: .22; transform: scale(1.06); } }
@keyframes rp-ov-cpu-breathe { 0%, 100% { transform: scale(.985); } 50% { transform: scale(1.035); } }
@keyframes rp-ov-node-ping { 0% { opacity: .3; transform: scale(.7); } 70%, 100% { opacity: 0; transform: scale(1.7); } }
@keyframes rp-ov-cursor-blink { 0%, 55% { opacity: 1; } 56%, 100% { opacity: .15; } }
@keyframes rp-ov-idle-glow { 0%, 100% { opacity: .6; transform: scale(.92); } 50% { opacity: 1; transform: scale(1.06); } }
@keyframes rp-orch-flow { from { background-position: 200% 50%; } to { background-position: 0% 50%; } }
@keyframes rp-orch-packet { 0% { left: -2%; opacity: 0; } 15% { opacity: 1; } 85% { opacity: 1; } 100% { left: 100%; opacity: 0; } }
@keyframes rp-orch-node-pulse { 0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--accent) 55%, transparent); } 70%, 100% { box-shadow: 0 0 0 6px transparent; } }
@keyframes rp-orch-ambient { 0%, 100% { opacity: .35; transform: translate3d(0, 0, 0); } 50% { opacity: .65; transform: translate3d(10%, 18%, 0); } }
.rp-rail-nav { display: flex; flex-direction: column; gap: 2px; }
/* One surface system for every overview block: hero is the focal 18px card; KPI, capacity, chain, quiet and empty share the 16px card recipe; finished rows use the compact 14px step; nested banners use 12px. */
.rp-ov-page { --rp-ov-card-bg: linear-gradient(180deg, color-mix(in srgb, var(--surface-2) 58%, var(--surface)) 0%, var(--surface) 64%); --rp-ov-card-border: color-mix(in srgb, var(--border-2) 36%, var(--border)); --rp-ov-card-radius: 16px; --rp-ov-card-shadow: 0 1px 2px rgba(0, 0, 0, .32), 0 16px 30px -26px rgba(0, 0, 0, .8); --rp-ov-card-hover-border: color-mix(in srgb, var(--accent) 40%, var(--border)); --rp-ov-card-hover-shadow: 0 16px 32px -20px rgba(0, 0, 0, .85), 0 0 0 1px color-mix(in srgb, var(--accent) 10%, transparent); --rp-ov-soft-panel: linear-gradient(120deg, color-mix(in srgb, var(--surface-2) 52%, var(--surface)), color-mix(in srgb, var(--violet) 6%, var(--surface))); }

/* hero */
.rp-ov-hero { position: relative; overflow: hidden; display: flex; align-items: center; gap: 26px; padding: 26px 28px; border-radius: 18px; border: 1px solid color-mix(in srgb, var(--accent) 18%, var(--border)); background: radial-gradient(120% 150% at 0% 0%, color-mix(in srgb, var(--accent) 16%, transparent), transparent 56%), radial-gradient(110% 130% at 100% 100%, color-mix(in srgb, var(--violet) 15%, transparent), transparent 60%), linear-gradient(135deg, color-mix(in srgb, var(--accent) 7%, var(--surface)) 0%, var(--surface) 54%, color-mix(in srgb, var(--violet) 6%, var(--surface)) 100%); box-shadow: 0 20px 44px -28px rgba(0, 0, 0, .85), inset 0 1px 0 rgba(255, 255, 255, .06); }
.rp-ov-hero::before, .rp-ov-hero::after { content: ""; position: absolute; z-index: 0; pointer-events: none; border-radius: 50%; }
.rp-ov-hero::before { width: 300px; height: 300px; left: -110px; top: -170px; background: radial-gradient(circle, color-mix(in srgb, var(--accent) 50%, transparent) 0%, transparent 66%); opacity: .55; animation: rp-ov-drift-a 18s ease-in-out infinite alternate; }
.rp-ov-hero::after { width: 340px; height: 340px; right: -130px; bottom: -230px; background: radial-gradient(circle, color-mix(in srgb, var(--violet) 48%, transparent) 0%, transparent 66%); opacity: .5; animation: rp-ov-drift-b 22s ease-in-out infinite alternate; }
.rp-ov-hero-bg { position: absolute; inset: 0; z-index: 0; pointer-events: none; background-image: radial-gradient(rgba(255, 255, 255, .14) 1px, transparent 1.4px); background-size: 18px 18px; opacity: .32; -webkit-mask-image: linear-gradient(105deg, rgba(0, 0, 0, .9) 0%, rgba(0, 0, 0, .35) 45%, transparent 78%); mask-image: linear-gradient(105deg, rgba(0, 0, 0, .9) 0%, rgba(0, 0, 0, .35) 45%, transparent 78%); animation: rp-ov-stars 14s linear infinite; }
.rp-ov-hero > *:not(.rp-ov-hero-bg) { position: relative; z-index: 1; }
.rp-ov-hero-main { flex: 1; min-width: 0; }
.rp-ov-eyebrow { display: inline-flex; align-items: center; gap: 7px; font-size: 10.5px; font-weight: 700; letter-spacing: .16em; color: var(--accent); text-transform: uppercase; }
.rp-ov-eyebrow-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--green); flex: none; animation: rp-ov-live-ring 2.2s ease-out infinite; }
.rp-ov-title { margin: 8px 0 0; font-size: 28px; font-weight: 720; letter-spacing: -.02em; line-height: 1.2; color: var(--text); }
.rp-ov-sub { margin: 8px 0 0; font-size: 13px; line-height: 1.65; color: var(--text-2); max-width: 46ch; }
.rp-ov-lead { margin-top: 14px; font-size: 14px; font-weight: 650; line-height: 1.5; color: var(--text); }
.rp-ov-countdown { display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 9px; min-width: 0; margin-top: 10px; padding: 3px 0 3px 10px; border-left: 2px solid var(--accent); }
.rp-ov-countdown-label { font-size: 11px; font-weight: 650; letter-spacing: .03em; color: var(--text-3); white-space: nowrap; }
.rp-ov-countdown-time { font-size: 20px; font-weight: 720; line-height: 1.15; letter-spacing: .01em; color: var(--text); font-variant-numeric: tabular-nums; }
.rp-ov-countdown-meta { min-width: 0; font-size: 11.5px; line-height: 1.5; color: var(--text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rp-ov-countdown-overdue { border-left-color: var(--amber); }
.rp-ov-countdown-overdue .rp-ov-countdown-label, .rp-ov-countdown-overdue .rp-ov-countdown-time { color: var(--amber); }
.rp-ov-countdown-muted { border-left-color: var(--border-2); }
.rp-ov-countdown-muted .rp-ov-countdown-label { color: var(--text-3); }
.rp-ov-eta-live { font-variant-numeric: tabular-nums; font-weight: 600; color: var(--text-2); white-space: nowrap; }
.rp-ov-eta-delta { font-variant-numeric: tabular-nums; font-weight: 600; color: var(--text-2); white-space: nowrap; }
.rp-ov-eta-delta.is-overdue { color: var(--amber); }
.rp-ov-chips { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 13px; }
.rp-ov-chip { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; border: 1px solid var(--border); background: color-mix(in srgb, var(--surface-2) 72%, transparent); color: var(--text-2); font-size: 12px; font-weight: 600; line-height: 1.55; white-space: nowrap; font-variant-numeric: tabular-nums; }
.rp-ov-chip i { width: 6px; height: 6px; border-radius: 50%; background: currentColor; flex: none; }
.rp-ov-chip.rp-blue { color: var(--accent); border-color: var(--accent-border); background: var(--accent-soft); }
.rp-ov-chip.rp-green { color: var(--green); border-color: var(--green-border); background: var(--green-soft); }
.rp-ov-chip.rp-amber { color: var(--amber); border-color: var(--amber-border); background: var(--amber-soft); }
.rp-ov-chip.rp-amber i { animation: rp-ov-dot-pulse 1.5s ease-in-out infinite; }
button.rp-ov-chip { cursor: pointer; transition: transform .16s ease, background-color .16s ease, border-color .16s ease, box-shadow .16s ease; }
button.rp-ov-chip:hover { transform: translateY(-1px); box-shadow: 0 4px 12px rgba(0, 0, 0, .3); }
button.rp-ov-chip:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.rp-ov-orbit-wrap { position: relative; flex: none; width: 184px; height: 184px; display: grid; place-items: center; }
.rp-ov-orbit-glow { position: absolute; inset: 16%; border-radius: 50%; background: radial-gradient(circle, color-mix(in srgb, var(--accent) 42%, transparent), transparent 68%); pointer-events: none; animation: rp-ov-orbit-breathe 3.8s ease-in-out infinite; }
.rp-ov-orbit { position: relative; width: 100%; height: 100%; overflow: visible; }
.rp-ov-halo { fill: color-mix(in srgb, #0a0d14 58%, transparent); stroke: rgba(255, 255, 255, .06); stroke-width: 1; }
.rp-ov-dash { fill: none; stroke: color-mix(in srgb, var(--accent) 42%, transparent); stroke-width: 1.1; stroke-dasharray: 2 7; }
.rp-ov-dash-2 { stroke: color-mix(in srgb, var(--violet) 46%, transparent); stroke-dasharray: 1 9; }
.rp-ov-ring-track { fill: none; stroke: rgba(255, 255, 255, .09); stroke-width: 9; }
.rp-ov-ring-progress { fill: none; stroke: url(#rp-ov-grad); stroke-width: 9; stroke-linecap: round; filter: drop-shadow(0 0 6px rgba(122, 170, 255, .55)); animation: rp-ov-ring-draw 1.25s cubic-bezier(.2, .8, .2, 1) backwards; }
.rp-ov-sat { fill: var(--accent); filter: drop-shadow(0 0 5px var(--accent)); }
.rp-ov-sat-b { fill: var(--violet); filter: drop-shadow(0 0 5px var(--violet)); }
.rp-ov-spin-slow { transform-box: view-box; transform-origin: 90px 90px; animation: rp-ov-spin 22s linear infinite; }
.rp-ov-spin-rev { transform-box: view-box; transform-origin: 90px 90px; animation: rp-ov-spin-rev 32s linear infinite; }
.rp-ov-orbit-center { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 1px; pointer-events: none; text-align: center; }
.rp-ov-orbit-value { font-size: 30px; font-weight: 720; letter-spacing: -.02em; line-height: 1.15; color: var(--text); font-variant-numeric: tabular-nums; text-shadow: 0 2px 16px rgba(122, 170, 255, .35); }
.rp-ov-orbit-value small { margin-left: 1px; font-size: 15px; font-weight: 650; color: var(--text-2); }
.rp-ov-orbit-label { font-size: 10.5px; font-weight: 600; letter-spacing: .03em; color: var(--text-2); }
.rp-ov-orbit-sub { font-size: 10.5px; color: var(--text-3); font-variant-numeric: tabular-nums; }

/* KPI tiles */
.rp-ov-kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin-top: 14px; }
.rp-ov-kpi { position: relative; overflow: hidden; display: flex; flex-direction: column; gap: 3px; padding: 14px 16px 13px; border-radius: var(--rp-ov-card-radius); border: 1px solid var(--rp-ov-card-border); background: var(--rp-ov-card-bg); box-shadow: var(--rp-ov-card-shadow); animation: rp-ov-card-in .5s cubic-bezier(.2, .8, .2, 1) backwards; animation-delay: calc(var(--rp-ov-i, 0) * 70ms + 110ms); transition: transform .2s ease, border-color .2s ease, box-shadow .2s ease; }
.rp-ov-kpi::before { content: ""; position: absolute; inset: 0 0 auto 0; height: 2px; background: linear-gradient(90deg, transparent, var(--rp-ov-tone, var(--accent)), transparent); opacity: .75; }
.rp-ov-kpi:hover { transform: translateY(-2px); border-color: var(--rp-ov-card-hover-border); box-shadow: var(--rp-ov-card-hover-shadow); }
.rp-ov-tone-blue { --rp-ov-tone: var(--accent); }
.rp-ov-tone-green { --rp-ov-tone: var(--green); }
.rp-ov-tone-violet { --rp-ov-tone: var(--violet); }
.rp-ov-tone-amber { --rp-ov-tone: var(--amber); }
.rp-ov-tone-gray { --rp-ov-tone: var(--text-3); }
.rp-ov-kpi-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 11.5px; font-weight: 600; color: var(--text-3); }
.rp-ov-kpi-ico { width: 28px; height: 28px; display: grid; place-items: center; border-radius: 9px; background: color-mix(in srgb, var(--rp-ov-tone, var(--accent)) 14%, transparent); color: var(--rp-ov-tone, var(--accent)); flex: none; transition: transform .22s cubic-bezier(.34, 1.56, .64, 1); }
.rp-ov-kpi:hover .rp-ov-kpi-ico { transform: scale(1.1) rotate(-4deg); }
.rp-ov-kpi-value { margin-top: 2px; font-size: 26px; font-weight: 720; line-height: 1.2; letter-spacing: -.02em; color: var(--text); font-variant-numeric: tabular-nums; }
.rp-ov-kpi-sub { font-size: 11.5px; line-height: 1.5; color: var(--text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

/* shared background-session capacity */
.rp-ov-cap { position: relative; overflow: hidden; margin-top: 14px; padding: 16px 18px 14px; border-radius: var(--rp-ov-card-radius); border: 1px solid var(--rp-ov-card-border); background: var(--rp-ov-card-bg); box-shadow: var(--rp-ov-card-shadow); animation: rp-ov-card-in .5s cubic-bezier(.2, .8, .2, 1) backwards; animation-delay: 380ms; }
.rp-ov-cap::before { content: ""; position: absolute; top: 0; left: 0; right: 0; height: 2px; pointer-events: none; background: linear-gradient(90deg, transparent, var(--accent), var(--violet), transparent); opacity: .5; }
.rp-ov-cap-head { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.rp-ov-cap-ico { width: 28px; height: 28px; border-radius: 9px; display: grid; place-items: center; background: linear-gradient(135deg, color-mix(in srgb, var(--accent) 20%, transparent), color-mix(in srgb, var(--violet) 16%, transparent)); color: var(--accent); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent) 24%, transparent); flex: none; }
.rp-ov-cap-glyph { width: 18px; height: 18px; display: block; overflow: visible; }
.rp-ov-cap-glyph .rp-ov-cap-core { transform-box: fill-box; transform-origin: center; animation: rp-ov-core-breathe 2.8s ease-in-out infinite; }

.rp-ov-cap-title { font-size: 13.5px; font-weight: 650; color: var(--text); }
.rp-ov-cap-badge { display: inline-flex; align-items: center; padding: 1px 8px; border-radius: 999px; font-size: 10.5px; font-weight: 650; letter-spacing: .02em; color: var(--accent); background: var(--accent-soft); border: 1px solid var(--accent-border); white-space: nowrap; }
.rp-ov-cap-figure { margin-left: auto; display: inline-flex; align-items: baseline; gap: 4px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.rp-ov-cap-figure b { font-size: 20px; font-weight: 720; line-height: 1.2; color: var(--text); transition: color .7s ease; }
.rp-ov-cap-figure span { font-size: 12px; font-weight: 600; color: var(--text-3); }
.rp-ov-cap-figure.rp-ov-cap-full b { color: var(--red); }
/* Busy pool: a CPU at the centre fans out one thin circuit-trace ray per running background session. */
.rp-ov-ray-stage { position: relative; display: flex; align-items: center; gap: 20px; margin-top: 10px; padding: 2px 0 0; }
.rp-ov-ray-art { position: relative; z-index: 1; flex: 0 0 196px; min-width: 0; display: block; }
.rp-ov-rays { display: block; width: 100%; height: auto; overflow: visible; }
.rp-ov-rays-aura { color: var(--rp-ray-tone, var(--accent)); fill: currentColor; filter: blur(10px); transform-box: fill-box; transform-origin: center; transition: color .7s ease; animation: rp-ov-rays-aura 4.2s ease-in-out infinite; }
.rp-ov-rays-track { fill: none; stroke: color-mix(in srgb, var(--rp-ray-tone, var(--accent)) 16%, transparent); stroke-width: 1; stroke-dasharray: 2 7; stroke-linecap: round; transition: stroke .7s ease; }
.rp-ov-free-slot { fill: color-mix(in srgb, var(--rp-ray-tone, var(--accent)) 42%, transparent); transition: fill .7s ease; }
.rp-ov-socket { fill: color-mix(in srgb, var(--text-3) 40%, transparent); transition: fill .7s ease; }
.rp-ov-socket.rp-ov-socket-on { color: var(--rp-ray-tone, var(--accent)); fill: currentColor; opacity: .8; filter: drop-shadow(0 0 3px currentColor); transition: color .7s ease; }
.rp-ov-ray { color: var(--rp-ray-tone, var(--accent)); transition: transform .55s cubic-bezier(.2, .8, .2, 1), color .7s ease; }
.rp-ov-ray-halo { fill: none; stroke: currentColor; stroke-width: 4; stroke-linecap: round; stroke-linejoin: round; opacity: .1; }
.rp-ov-ray-line { fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; stroke-dasharray: 100; stroke-dashoffset: 0; animation: rp-ov-ray-draw .7s cubic-bezier(.2, .8, .2, 1) both; animation-delay: calc(var(--rp-ray-i, 0) * 55ms + 40ms); }
.rp-ov-ray-flow { fill: none; stroke: color-mix(in srgb, var(--text) 82%, currentColor); stroke-width: 1.4; stroke-linecap: round; stroke-dasharray: 9 91; animation: rp-ov-ray-flow 2.6s linear infinite; animation-delay: calc(var(--rp-ray-i, 0) * -.36s); opacity: .95; }
.rp-ov-ray-node { color: var(--rp-ray-tone, var(--accent)); transition: transform .55s cubic-bezier(.2, .8, .2, 1), color .7s ease; }
.rp-ov-node-halo { fill: currentColor; opacity: .12; transform-box: fill-box; transform-origin: center; animation: rp-ov-node-ping 2.8s ease-out infinite; animation-delay: calc(var(--rp-ray-i, 0) * -.4s); }
.rp-ov-node-screen { fill: color-mix(in srgb, var(--surface) 86%, currentColor); stroke: currentColor; stroke-width: 1.4; filter: drop-shadow(0 0 3px color-mix(in srgb, currentColor 55%, transparent)); }
.rp-ov-node-prompt { fill: none; stroke: currentColor; stroke-width: 1.3; stroke-linecap: round; stroke-linejoin: round; }
.rp-ov-node-cursor { fill: none; stroke: color-mix(in srgb, currentColor 70%, var(--text)); stroke-width: 1.4; stroke-linecap: round; animation: rp-ov-cursor-blink 1.2s steps(1) infinite; animation-delay: calc(var(--rp-ray-i, 0) * -.16s); }
.rp-ov-node-stand { fill: none; stroke: color-mix(in srgb, currentColor 82%, transparent); stroke-width: 1.3; stroke-linecap: round; }
.rp-ov-cpu { color: var(--rp-ray-tone, var(--accent)); transform-box: fill-box; transform-origin: center; animation: rp-ov-cpu-breathe 3.4s ease-in-out infinite; transition: color .7s ease; }
.rp-ov-cpu-pins { fill: none; stroke: color-mix(in srgb, currentColor 62%, var(--text-2)); stroke-width: 1.8; stroke-linecap: round; }
.rp-ov-cpu-body { fill: color-mix(in srgb, currentColor 20%, var(--surface-2)); stroke: color-mix(in srgb, currentColor 74%, transparent); stroke-width: 1.4; filter: drop-shadow(0 6px 14px color-mix(in srgb, currentColor 38%, transparent)); }
.rp-ov-cpu-die { fill: color-mix(in srgb, currentColor 10%, var(--surface)); stroke: color-mix(in srgb, currentColor 48%, transparent); stroke-width: 1; }
.rp-ov-cpu-label { fill: color-mix(in srgb, currentColor 62%, var(--text)); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-weight: 700; letter-spacing: 1px; }

.rp-ov-ray-copy { position: relative; z-index: 1; flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; align-items: flex-start; gap: 10px; }
.rp-ov-cap-status { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; font-weight: 600; line-height: 1.45; color: var(--text); transition: color .7s ease; }
.rp-ov-cap-status i { width: 6px; height: 6px; border-radius: 50%; background: var(--green); flex: none; transition: background-color .7s ease; }
.rp-ov-cap-status.rp-ov-cap-full { color: var(--red); }
.rp-ov-cap-status.rp-ov-cap-full i { background: var(--red); animation: rp-ov-dot-pulse 1.4s ease-in-out infinite; }
.rp-ov-slot-meter { display: flex; align-items: stretch; gap: 4px; width: 100%; height: 8px; }
.rp-ov-slot { flex: 1 1 0; min-width: 3px; border-radius: 3px; background: color-mix(in srgb, var(--text-3) 18%, transparent); transition: background-color .7s ease, box-shadow .7s ease; }
.rp-ov-slot.rp-ov-slot-on { background: var(--rp-ray-tone, var(--accent)); box-shadow: 0 0 8px color-mix(in srgb, var(--rp-ray-tone, var(--accent)) 50%, transparent); }
.rp-ov-cap-hint { display: block; font-size: 11.5px; line-height: 1.6; color: var(--text-3); }
/* Empty pool: the same CPU at rest, ringed by unlit sockets, with a short invitation. */
.rp-ov-cap-idle-body { position: relative; display: flex; align-items: center; gap: 16px; margin-top: 10px; padding: 2px 0 0; overflow: hidden; animation: rp-ov-card-in .5s cubic-bezier(.2, .8, .2, 1) backwards; animation-delay: 440ms; }
.rp-ov-cap-idle-art { position: relative; z-index: 1; flex: none; width: 132px; height: 76px; display: block; }
.rp-ov-idle-art { --rp-ray-tone: var(--accent); display: block; width: 100%; height: 100%; overflow: visible; }
.rp-ov-idle-glow { fill: url(#rp-ov-idle-glow-grad); transform-box: fill-box; transform-origin: center; animation: rp-ov-idle-glow 5s ease-in-out infinite; }
.rp-ov-idle-socket { fill: color-mix(in srgb, var(--text-3) 42%, transparent); }

.rp-ov-cap-idle-copy { position: relative; z-index: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.rp-ov-cap-idle-copy b { font-size: 13px; font-weight: 650; letter-spacing: .005em; line-height: 1.45; color: var(--text); }
.rp-ov-cap-idle-copy > span { font-size: 11.5px; line-height: 1.65; color: var(--text-3); }
.rp-ov-cap-idle-copy .rp-ov-cap-hint { margin-top: 2px; font-size: 11.5px; line-height: 1.6; }

/* sections, active chain cards and the finished list */
.rp-ov-sec-head { display: flex; align-items: center; gap: 8px; margin: 26px 2px 12px; }
.rp-ov-sec-head h2 { margin: 0; display: inline-flex; align-items: center; gap: 7px; font-size: 13.5px; font-weight: 680; letter-spacing: .01em; color: var(--text); }
.rp-ov-sec-head h2::before { content: ""; width: 3px; height: 13px; border-radius: 3px; background: linear-gradient(180deg, var(--accent), var(--violet)); }
.rp-ov-sec-done h2::before { background: var(--green); }
.rp-ov-sec-count { padding: 0 7px; border-radius: 999px; background: var(--surface-3); color: var(--text-2); font-size: 11px; font-weight: 650; line-height: 1.7; font-variant-numeric: tabular-nums; }
.rp-ov-sec-aside { margin-left: auto; font-size: 11.5px; color: var(--text-3); }
.rp-ov-chain { position: relative; display: flex; flex-direction: column; align-items: stretch; width: 100%; overflow: hidden; padding: 16px 18px 14px; border-radius: var(--rp-ov-card-radius); border: 1px solid var(--rp-ov-card-border); background: var(--rp-ov-card-bg); color: var(--text); text-align: left; box-shadow: var(--rp-ov-card-shadow); animation: rp-ov-card-in .52s cubic-bezier(.2, .8, .2, 1) backwards; animation-delay: calc(var(--rp-ov-i, 0) * 65ms + 180ms); transition: transform .22s ease, border-color .22s ease, box-shadow .22s ease; }
.rp-ov-chain::before { content: ""; position: absolute; top: 0; left: 0; right: 0; height: 2px; pointer-events: none; background: linear-gradient(90deg, transparent, color-mix(in srgb, var(--rp-ov-accent, var(--accent)) 82%, transparent), transparent); opacity: .55; }
.rp-ov-chain-act { --rp-ov-accent: var(--amber); }
.rp-ov-chain-pause { --rp-ov-accent: var(--text-3); }
.rp-ov-chain-act::before, .rp-ov-chain-pause::before { opacity: .72; }
.rp-ov-chain:hover { transform: translateY(-2px); border-color: var(--rp-ov-card-hover-border); box-shadow: var(--rp-ov-card-hover-shadow); }
.rp-ov-chain:active { transform: translateY(-1px) scale(.995); }
.rp-ov-chain:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.rp-ov-chain-live::before { content: ""; position: absolute; top: 0; left: 0; right: 0; height: 2px; background: linear-gradient(90deg, transparent, var(--accent), var(--violet), transparent); background-size: 200% 100%; animation: rp-ov-border-flow 3.2s linear infinite; opacity: .9; pointer-events: none; }
.rp-ov-chain-top { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.rp-ov-chain-when { margin-left: auto; font-size: 11px; color: var(--text-3); white-space: nowrap; }
.rp-ov-eq { display: inline-flex; align-items: flex-end; gap: 2px; height: 12px; flex: none; }
.rp-ov-eq i { display: block; width: 2.5px; height: 100%; border-radius: 2px; background: var(--accent); transform-origin: bottom; animation: rp-ov-eq 1s ease-in-out infinite; animation-delay: calc(var(--rp-ov-i, 0) * -0.18s); opacity: .9; }
.rp-ov-chain-title { margin-top: 10px; font-size: 16px; font-weight: 680; line-height: 1.4; letter-spacing: -.005em; color: var(--text); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
.rp-ov-chain-sentence { margin-top: 4px; font-size: 12.5px; line-height: 1.55; color: var(--text-2); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
.rp-ov-chain-meta { display: flex; align-items: center; gap: 5px; min-width: 0; margin-top: 8px; font-size: 11.5px; color: var(--text-3); }
.rp-ov-chain-repo { flex: none; max-width: 55%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 0 6px; border-radius: 5px; border: 1px solid var(--border); background: var(--surface-2); color: var(--text-2); font-family: var(--mono); line-height: 1.65; }
.rp-ov-chain-obj { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rp-ov-dot { color: var(--text-3); flex: none; }
.rp-ov-chain-progress { display: flex; align-items: center; gap: 10px; margin-top: 12px; }
.rp-ov-bar { position: relative; flex: 1; min-width: 0; height: 6px; border-radius: 999px; background: var(--surface-3); overflow: hidden; }
.rp-ov-bar i { position: relative; display: block; height: 100%; border-radius: inherit; overflow: hidden; background: linear-gradient(90deg, var(--accent), var(--violet)); transform-origin: left center; animation: rp-bar-grow .8s cubic-bezier(.2, .8, .2, 1) backwards; transition: width .6s cubic-bezier(.2, .8, .2, 1), background-color .35s ease; }
.rp-ov-bar.rp-done i { background: linear-gradient(90deg, var(--green), #4ade80); }
.rp-ov-bar.rp-warn i { background: linear-gradient(90deg, var(--amber), #fcd34d); }
.rp-ov-bar.rp-fail i { background: linear-gradient(90deg, var(--red-strong), var(--red)); }
.rp-ov-bar.rp-muted i, .rp-ov-bar.rp-plan i { background: var(--text-3); }
.rp-ov-bar i.rp-ov-bar-live::after { content: ""; position: absolute; inset: 0; width: 46%; background: linear-gradient(90deg, transparent, rgba(255, 255, 255, .6), transparent); animation: rp-ov-sweep 1.9s ease-in-out infinite; }
.rp-ov-frac { flex: none; font-size: 11.5px; font-weight: 600; color: var(--text-2); font-variant-numeric: tabular-nums; }
.rp-ov-leg { display: inline-flex; align-items: center; gap: 5px; height: 22px; padding: 0 8px; border-radius: 999px; border: 1px solid var(--border); background: var(--surface-2); color: var(--text-2); font-size: 11px; font-weight: 600; line-height: 1; white-space: nowrap; }
.rp-ov-leg.rp-run { color: var(--accent); border-color: var(--accent-border); background: var(--accent-soft); }
.rp-ov-leg.rp-retired { opacity: .42; }
.rp-ov-chain-foot { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 12px; margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--border); font-size: 11.5px; color: var(--text-3); }
.rp-ov-chain-foot b { color: var(--text-2); font-weight: 600; font-variant-numeric: tabular-nums; }
.rp-ov-chain-go { margin-left: auto; display: inline-flex; color: var(--text-3); transition: transform .2s ease, color .2s ease; }
.rp-ov-chain:hover .rp-ov-chain-go { color: var(--accent); transform: translateX(3px); }
.rp-ov-queue { display: inline-flex; align-items: center; gap: 4px; color: var(--amber); font-weight: 600; }

/* Orchestrator: every active chain is one live pipeline lane in a shared flow canvas. */
.rp-orch { position: relative; overflow: hidden; padding: 12px 14px 2px; border-radius: 18px; border: 1px solid color-mix(in srgb, var(--accent) 20%, var(--rp-ov-card-border)); background: linear-gradient(180deg, color-mix(in srgb, var(--surface-2) 72%, var(--surface)) 0%, color-mix(in srgb, var(--surface) 88%, #0b1020) 100%); box-shadow: var(--rp-ov-card-shadow); }
.rp-orch::before { content: ""; position: absolute; inset: 0; pointer-events: none; background-image: linear-gradient(rgba(140, 170, 255, .09) 1px, transparent 1px), linear-gradient(90deg, rgba(140, 170, 255, .09) 1px, transparent 1px); background-size: 26px 26px; -webkit-mask-image: radial-gradient(120% 100% at 12% 0%, rgba(0, 0, 0, .95), transparent 78%); mask-image: radial-gradient(120% 100% at 12% 0%, rgba(0, 0, 0, .95), transparent 78%); }
.rp-orch::after { content: ""; position: absolute; width: 320px; height: 320px; right: -80px; top: -160px; border-radius: 50%; pointer-events: none; background: radial-gradient(circle, color-mix(in srgb, var(--violet) 22%, transparent), transparent 68%); animation: rp-orch-ambient 7s ease-in-out infinite; }
.rp-orch-bar { position: relative; z-index: 1; display: flex; align-items: center; flex-wrap: wrap; gap: 6px 10px; margin-bottom: 8px; padding: 0 2px; }
.rp-orch-title { display: inline-flex; align-items: center; gap: 7px; font-size: 12px; font-weight: 700; letter-spacing: .04em; color: var(--text); }
.rp-orch-title-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--green); flex: none; animation: rp-ov-live-ring 2.2s ease-out infinite; }
.rp-orch-sub { font-size: 11px; color: var(--text-3); }
.rp-orch-legend { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 5px; margin-left: auto; font-size: 10.5px; font-weight: 600; letter-spacing: .02em; color: var(--text-3); }
.rp-orch-legend-arrow { color: color-mix(in srgb, var(--accent) 70%, transparent); }
.rp-orch-lanes { position: relative; z-index: 1; display: flex; flex-direction: column; gap: 0; }
.rp-orch .rp-ov-chain.rp-orch-lane { padding: 10px 0; border: 0; border-radius: 0; background: transparent; box-shadow: none; animation: none; }
.rp-orch .rp-ov-chain.rp-orch-lane + .rp-ov-chain.rp-orch-lane { border-top: 1px solid color-mix(in srgb, var(--border) 72%, transparent); }
.rp-orch .rp-ov-chain.rp-orch-lane::before { display: none; }
.rp-orch .rp-ov-chain.rp-orch-lane:hover { transform: none; border-color: transparent; box-shadow: none; background: transparent; }
.rp-orch .rp-ov-chain.rp-orch-lane:active { transform: none; }
.rp-orch .rp-ov-chain.rp-orch-lane:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; border-radius: 8px; }
.rp-orch-lane .rp-ov-chain-top { width: 100%; }
.rp-orch-lane .rp-ov-chain-title { margin-top: 6px; font-size: 14px; line-height: 1.35; }
.rp-orch-lane .rp-ov-chain-sentence { margin-top: 2px; font-size: 11.5px; line-height: 1.5; }
.rp-orch-lane .rp-ov-chain-meta { margin-top: 5px; font-size: 11px; }
.rp-orch-lane .rp-ov-chain-repo { line-height: 1.45; }
.rp-orch-now { display: flex; flex-direction: column; gap: 3px; min-width: 0; margin-top: 7px; padding: 1px 0 1px 10px; border-left: 2px solid color-mix(in srgb, var(--accent) 60%, transparent); }
.rp-orch-now-idle { border-left-color: color-mix(in srgb, var(--text-3) 55%, transparent); }
.rp-orch-now-wait { border-left-color: var(--amber); }
.rp-orch-now-fail { border-left-color: var(--red); }
.rp-orch-now-head { display: flex; align-items: center; gap: 6px; min-width: 0; }
.rp-orch-now-label { font-size: 10.5px; font-weight: 650; letter-spacing: .03em; color: var(--text-3); }
.rp-orch-now-fid { flex: none; padding: 0 5px; border-radius: 5px; background: var(--accent-soft); border: 1px solid var(--accent-border); color: var(--accent); font-family: var(--mono); font-size: 10px; font-weight: 600; line-height: 1.55; }
.rp-orch-now-state { margin-left: auto; flex: none; font-size: 10.5px; font-weight: 650; color: var(--text-3); white-space: nowrap; }
.rp-orch-now-run .rp-orch-now-state { color: var(--accent); }
.rp-orch-now-wait .rp-orch-now-state { color: var(--amber); }
.rp-orch-now-fail .rp-orch-now-state { color: var(--red); }
.rp-orch-now-title { font-size: 13px; font-weight: 640; line-height: 1.4; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rp-orch-now-verify { display: flex; align-items: baseline; gap: 6px; min-width: 0; font-size: 11px; line-height: 1.5; color: var(--text-3); }
.rp-orch-now-verify-lbl { flex: none; }
.rp-orch-now-verify code { min-width: 0; font-family: var(--mono); font-size: 11px; color: var(--text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rp-orch-now-detail { min-width: 0; font-size: 11px; line-height: 1.5; color: var(--text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rp-orch-task-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 5px 16px; min-width: 0; }
.rp-orch-task { display: flex; align-items: center; gap: 6px; min-width: 0; }
.rp-orch-task-title { flex: 1 1 auto; min-width: 0; font-size: 12.5px; font-weight: 600; line-height: 1.45; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rp-orch-task-more { flex: none; font-size: 10px; font-weight: 600; color: var(--text-3); }
.rp-orch-task-state { flex: none; font-size: 10.5px; font-weight: 650; color: var(--text-3); white-space: nowrap; }
.rp-orch-task-run .rp-orch-task-state { color: var(--accent); }
.rp-orch-task-wait .rp-orch-task-state { color: var(--amber); }
.rp-orch-task-fail .rp-orch-task-state { color: var(--red); }
.rp-orch-task-more-line { grid-column: 1 / -1; font-size: 11px; line-height: 1.4; color: var(--text-3); }
.rp-orch-pipeline { --rp-orch-head: 16px; display: grid; grid-template-columns: minmax(0, 1fr) 34px minmax(0, 1fr) 34px minmax(0, 1fr) 34px minmax(0, 1fr); align-items: stretch; width: 100%; min-width: 0; margin-top: 8px; padding: 2px 0 0; border: 0; border-radius: 0; background: transparent; overflow: hidden; }
.rp-orch-stage { position: relative; display: flex; flex-direction: column; min-width: 0; padding-top: var(--rp-orch-head); }
.rp-orch-stage-label { position: absolute; top: 0; left: 2px; line-height: 12px; font-size: 10px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: var(--text-3); white-space: nowrap; }
.rp-orch-stage-nodes { display: flex; flex-direction: column; justify-content: center; flex: 1 1 auto; gap: 6px; min-width: 0; }
.rp-orch-link { position: relative; display: flex; align-items: center; align-self: stretch; min-width: 0; min-height: 16px; margin: var(--rp-orch-head) 0 0; }
.rp-orch-link-line { position: relative; display: block; width: 100%; height: 2px; border-radius: 999px; background: repeating-linear-gradient(90deg, color-mix(in srgb, var(--text-3) 42%, transparent) 0 4px, transparent 4px 8px); opacity: .7; }
.rp-orch-link-lit .rp-orch-link-line { background: linear-gradient(90deg, color-mix(in srgb, var(--accent) 35%, transparent), color-mix(in srgb, var(--accent) 80%, transparent)); opacity: .9; }
.rp-orch-link-live .rp-orch-link-line { background: linear-gradient(90deg, transparent, var(--accent), var(--violet), transparent); background-size: 200% 100%; animation: rp-orch-flow 1.8s linear infinite; }
.rp-orch-packet { position: absolute; top: 50%; left: -2%; width: 5px; height: 5px; margin-top: -2.5px; border-radius: 50%; background: var(--accent); box-shadow: 0 0 8px var(--accent); animation: rp-orch-packet 1.8s linear infinite; }
.rp-orch-node.rp-ov-leg { box-sizing: border-box; width: 100%; height: auto; min-height: 30px; padding: 4px 8px; border-radius: 9px; justify-content: flex-start; gap: 6px; white-space: normal; text-align: left; font-weight: 550; background: color-mix(in srgb, var(--surface-2) 78%, transparent); }
.rp-orch-node-ico { display: inline-flex; flex: none; color: var(--text-3); }
.rp-orch-node-text { display: flex; flex-direction: column; min-width: 0; gap: 1px; }
.rp-orch-node-role { font-size: 11px; font-weight: 650; line-height: 1.25; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rp-orch-node-state { font-size: 10px; line-height: 1.2; color: var(--text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rp-orch-node-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--text-3); flex: none; margin-left: auto; }
.rp-orch-node.rp-idle .rp-orch-node-dot { background: var(--green); }
.rp-orch-node.rp-run { color: var(--accent); border-color: var(--accent-border); background: var(--accent-soft); box-shadow: 0 0 0 1px color-mix(in srgb, var(--accent) 18%, transparent), 0 0 14px color-mix(in srgb, var(--accent) 18%, transparent); }
.rp-orch-node.rp-run .rp-orch-node-dot { background: var(--accent); animation: rp-orch-node-pulse 1.8s ease-out infinite; }
.rp-orch-node.rp-run .rp-orch-node-ico { color: var(--accent); }
.rp-orch-node.rp-run .rp-orch-node-state { color: color-mix(in srgb, var(--accent) 76%, var(--text-2)); }
.rp-orch-ghost { box-sizing: border-box; display: inline-flex; align-items: center; gap: 6px; width: 100%; min-height: 30px; padding: 4px 8px; border-radius: 9px; border: 1px dashed color-mix(in srgb, var(--text-3) 38%, transparent); background: color-mix(in srgb, var(--surface) 45%, transparent); }
.rp-orch-ghost .rp-orch-node-role { color: var(--text-2); }
.rp-orch-ghost .rp-orch-node-dot { opacity: .5; }
.rp-orch-ghost.rp-orch-wait { border-color: var(--amber-border); background: var(--amber-soft); }
.rp-orch-ghost.rp-orch-wait .rp-orch-node-dot { background: var(--amber); animation: rp-ov-dot-pulse 1.5s ease-in-out infinite; }
.rp-orch-ghost.rp-orch-wait .rp-orch-node-state { color: var(--amber); }
.rp-orch-ghost.rp-orch-active { border-color: var(--accent-border); background: var(--accent-soft); }
.rp-orch-ghost.rp-orch-active .rp-orch-node-dot { background: var(--accent); animation: rp-orch-node-pulse 1.8s ease-out infinite; }
.rp-orch-ghost.rp-orch-active .rp-orch-node-state { color: var(--accent); }
.rp-orch-ghost.rp-orch-done { border-color: color-mix(in srgb, var(--green) 35%, transparent); background: color-mix(in srgb, var(--green) 8%, transparent); }
.rp-orch-ghost.rp-orch-done .rp-orch-node-dot { background: var(--green); opacity: .8; }
.rp-orch-ghost.rp-orch-done .rp-orch-node-state { color: var(--green); }
.rp-orch-lane .rp-ov-chain-progress { margin-top: 7px; }
.rp-orch-lane .rp-ov-bar { height: 5px; }
.rp-orch-lane .rp-ov-chain-foot { margin-top: 6px; padding-top: 6px; font-size: 11px; line-height: 1.5; }
.rp-ov-done-list { display: flex; flex-direction: column; overflow: hidden; border-radius: var(--rp-ov-card-radius); border: 1px solid var(--rp-ov-card-border); background: var(--rp-ov-card-bg); box-shadow: var(--rp-ov-card-shadow); animation: rp-ov-card-in .5s cubic-bezier(.2, .8, .2, 1) backwards; animation-delay: 160ms; }
.rp-ov-done-row { display: flex; align-items: center; gap: 10px; width: 100%; padding: 11px 16px; border: 0; border-radius: 0; background: transparent; color: var(--text); text-align: left; transition: background-color .18s ease; }
.rp-ov-done-row + .rp-ov-done-row { border-top: 1px solid color-mix(in srgb, var(--border) 72%, transparent); }
.rp-ov-done-row:hover { background: color-mix(in srgb, var(--surface-2) 52%, transparent); }
.rp-ov-done-row:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.rp-ov-done-title { flex: 1; min-width: 0; font-size: 13px; font-weight: 600; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rp-ov-done-meta { flex: none; font-size: 11.5px; color: var(--text-3); font-variant-numeric: tabular-nums; white-space: nowrap; }
.rp-ov-done-row .rp-ico { color: var(--text-3); flex: none; transition: color .18s ease, transform .18s ease; }
.rp-ov-done-row:hover .rp-ico { color: var(--accent); transform: translateX(2px); }
.rp-ov-quiet { display: flex; align-items: center; gap: 12px; margin-top: 14px; padding: 16px 18px; border-radius: var(--rp-ov-card-radius); border: 1px solid var(--rp-ov-card-border); background: var(--rp-ov-soft-panel); box-shadow: var(--rp-ov-card-shadow); animation: rp-ov-card-in .5s cubic-bezier(.2, .8, .2, 1) backwards; }
.rp-ov-quiet-ico { width: 28px; height: 28px; border-radius: 9px; display: grid; place-items: center; background: var(--accent-soft); color: var(--accent); flex: none; }
.rp-ov-quiet b { display: block; margin-bottom: 3px; font-size: 13px; font-weight: 650; color: var(--text); }
.rp-ov-quiet > div > span { display: block; font-size: 12px; line-height: 1.65; color: var(--text-2); }
.rp-ov-empty { margin-top: 14px; padding: 24px 26px; border-radius: var(--rp-ov-card-radius); border: 1px solid var(--rp-ov-card-border); background: var(--rp-ov-soft-panel); box-shadow: var(--rp-ov-card-shadow); animation: rp-ov-card-in .5s cubic-bezier(.2, .8, .2, 1) backwards; }
.rp-ov-empty h2 { margin: 0 0 6px; font-size: 15px; font-weight: 650; color: var(--text); }
.rp-ov-empty .rp-card-why { margin-bottom: 10px; }

/* Chain workflow: feature-DAG canvas in a dedicated tab; the overview orchestrator stays compact. */
@keyframes rp-wf-dash { to { stroke-dashoffset: -22; } }
.rp-wf { display: flex; flex-direction: column; gap: 10px; min-width: 0; animation: rp-rise .22s cubic-bezier(.2, .7, .2, 1) backwards; }
.rp-wf-head { display: flex; align-items: flex-start; flex-wrap: wrap; gap: 8px 12px; }
.rp-wf-heading { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 240px; }
.rp-wf-heading b { font-size: 13.5px; font-weight: 650; color: var(--text); }
.rp-wf-heading span { font-size: 11.5px; line-height: 1.5; color: var(--text-3); }
.rp-wf-tools { display: inline-flex; align-items: center; gap: 4px; flex: none; }
.rp-wf-tool { display: inline-flex; align-items: center; justify-content: center; min-width: 26px; height: 26px; padding: 0 8px; border-radius: 7px; border: 1px solid var(--border); background: var(--surface); color: var(--text-2); font-size: 12px; font-weight: 600; cursor: pointer; transition: background-color .15s ease, color .15s ease, border-color .15s ease; }
.rp-wf-tool:hover { background: var(--surface-2); color: var(--text); }
.rp-wf-tool:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.rp-wf-zoom-pct { min-width: 44px; text-align: center; font-size: 11.5px; color: var(--text-3); font-variant-numeric: tabular-nums; }
.rp-wf-legend { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 14px; font-size: 11px; color: var(--text-3); }
.rp-wf-legend span { display: inline-flex; align-items: center; gap: 5px; }
.rp-wf-legend i { width: 7px; height: 7px; border-radius: 50%; background: var(--text-3); flex: none; }
.rp-wf-legend .is-run i { background: var(--accent); }
.rp-wf-legend .is-wait i { background: var(--amber); }
.rp-wf-legend .is-fail i { background: var(--red); }
.rp-wf-legend .is-done i { background: var(--green); }
.rp-wf-viewport { position: relative; overflow: auto; border-radius: 14px; border: 1px solid var(--rp-card-border, var(--border)); background-color: color-mix(in srgb, var(--surface) 76%, var(--bg)); background-image: radial-gradient(color-mix(in srgb, var(--text) 8%, transparent) 1px, transparent 1.2px); background-size: 18px 18px; cursor: grab; scrollbar-width: thin; user-select: none; }
.rp-wf-viewport:active { cursor: grabbing; }
.rp-wf-zoom { position: relative; }
.rp-wf-canvas { position: absolute; top: 0; left: 0; transform-origin: top left; }
.rp-wf-edges { position: absolute; inset: 0; pointer-events: none; overflow: visible; }
.rp-wf-edge { fill: none; stroke: color-mix(in srgb, var(--text-3) 32%, transparent); stroke-width: 1.5; stroke-linecap: round; vector-effect: non-scaling-stroke; }
.rp-wf-edge-done { stroke: color-mix(in srgb, var(--green) 60%, transparent); }
.rp-wf-edge-pass { stroke: color-mix(in srgb, var(--accent) 60%, transparent); }
.rp-wf-edge-wait { stroke: color-mix(in srgb, var(--amber) 65%, transparent); }
.rp-wf-edge-fail { stroke: color-mix(in srgb, var(--red) 65%, transparent); }
.rp-wf-edge-run { stroke: var(--accent); stroke-dasharray: 5 6; animation: rp-wf-dash 1s linear infinite; }
.rp-wf-node { position: absolute; box-sizing: border-box; display: flex; flex-direction: column; align-items: flex-start; gap: 4px; margin: 0; padding: 10px 11px; border-radius: 12px; border: 1px solid var(--rp-card-border, var(--border)); background: var(--rp-card-bg, linear-gradient(180deg, var(--surface-2), var(--surface))); color: var(--text); text-align: left; font: inherit; cursor: pointer; overflow: hidden; box-shadow: 0 1px 2px rgba(0, 0, 0, .24); transition: border-color .18s ease, box-shadow .18s ease, opacity .18s ease, transform .16s ease; }
.rp-wf-node:hover { border-color: var(--border-2); box-shadow: 0 8px 18px -8px rgba(0, 0, 0, .5); transform: translateY(-1px); }
.rp-wf-node:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.rp-wf-node-head { display: flex; align-items: center; gap: 6px; width: 100%; min-width: 0; }
.rp-wf-node-fid { flex: none; padding: 0 5px; border-radius: 5px; border: 1px solid var(--border); background: var(--surface-2); color: var(--text-2); font-family: var(--mono); font-size: 10px; font-weight: 600; line-height: 1.6; }
.rp-wf-node-status { margin-left: auto; flex: none; display: inline-flex; align-items: center; gap: 4px; padding: 0 6px; border-radius: 999px; border: 1px solid transparent; background: var(--surface-3); color: var(--text-2); font-size: 10px; font-weight: 650; line-height: 1.65; white-space: nowrap; }
.rp-wf-node-run .rp-wf-node-status::before { content: ""; width: 5px; height: 5px; border-radius: 50%; background: currentColor; animation: rp-ov-dot-pulse 1.4s ease-in-out infinite; }
.rp-wf-node-title { width: 100%; font-size: 12.5px; font-weight: 640; line-height: 1.4; color: var(--text); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
.rp-wf-node-meta { width: 100%; font-size: 10.5px; line-height: 1.45; color: var(--text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rp-wf-node-verify { width: 100%; font-family: var(--mono); font-size: 10px; line-height: 1.45; color: var(--text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rp-wf-node-run { border-color: color-mix(in srgb, var(--accent) 58%, var(--border)); background: linear-gradient(180deg, color-mix(in srgb, var(--accent) 15%, var(--surface-2)) 0%, color-mix(in srgb, var(--accent) 5%, var(--surface)) 100%); box-shadow: 0 0 0 1px color-mix(in srgb, var(--accent) 16%, transparent), 0 0 20px color-mix(in srgb, var(--accent) 16%, transparent); }
.rp-wf-node-run .rp-wf-node-status { background: var(--accent-soft); border-color: var(--accent-border); color: var(--accent); }
.rp-wf-node-wait { border-color: color-mix(in srgb, var(--amber) 45%, var(--border)); background: linear-gradient(180deg, color-mix(in srgb, var(--amber) 11%, var(--surface-2)) 0%, color-mix(in srgb, var(--amber) 4%, var(--surface)) 100%); }
.rp-wf-node-wait .rp-wf-node-status { background: var(--amber-soft); border-color: var(--amber-border); color: var(--amber); }
.rp-wf-node-fail { border-color: color-mix(in srgb, var(--red) 50%, var(--border)); background: linear-gradient(180deg, color-mix(in srgb, var(--red) 11%, var(--surface-2)) 0%, color-mix(in srgb, var(--red) 4%, var(--surface)) 100%); }
.rp-wf-node-fail .rp-wf-node-status { background: var(--red-soft); border-color: var(--red-border); color: var(--red); }
.rp-wf-node-done { border-color: color-mix(in srgb, var(--green) 28%, var(--border)); }
.rp-wf-node-done .rp-wf-node-status { background: var(--green-soft); border-color: var(--green-border); color: var(--green); }
.rp-wf-node-ready { border-color: color-mix(in srgb, var(--accent) 30%, var(--border)); }
.rp-wf-node-ready .rp-wf-node-status { background: var(--accent-soft); color: var(--accent); }
.rp-wf-node-idle { opacity: .82; }
.rp-wf-node-dim { opacity: .42; }
.rp-wf-node-dim:hover { opacity: .9; }
.rp-wf-empty { display: flex; align-items: center; gap: 8px; padding: 14px 16px; border-radius: 12px; border: 1px dashed var(--border); color: var(--text-3); font-size: 12px; line-height: 1.5; }

@container rp (max-width: 1020px) {
  .rp-ov-hero { gap: 16px; padding: 22px 20px; }
  .rp-ov-orbit-wrap { width: 158px; height: 158px; }
}
@container rp (max-width: 720px) {
  .rp-ov-kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@container rp (max-width: 560px) {
  .rp-ov-hero { flex-direction: column; align-items: flex-start; }
  .rp-ov-orbit-wrap { align-self: center; width: 150px; height: 150px; }
  .rp-ov-title { font-size: 24px; }
  .rp-ov-orbit-value { font-size: 25px; }
  .rp-orch { padding: 10px 12px 2px; }
  .rp-orch-legend { display: none; }
  .rp-orch .rp-ov-chain.rp-orch-lane { padding: 8px 0; }
  .rp-orch-pipeline { grid-template-columns: minmax(0, 1fr) 22px minmax(0, 1fr) 22px minmax(0, 1fr) 22px minmax(0, 1fr); padding: 2px 0 0; }
  .rp-ov-kpi { padding: 12px 13px 11px; }
  .rp-ov-kpi-value { font-size: 23px; }
  .rp-ov-cap-idle-body { gap: 10px; padding: 10px 12px 10px 8px; }
  .rp-ov-cap-idle-art { width: 104px; height: 60px; }
  .rp-ov-ray-stage { gap: 12px; }
  .rp-ov-ray-art { flex-basis: 148px; }
}
@media (prefers-reduced-motion: reduce) {
  .rp-app *, .rp-app *::before, .rp-app *::after { animation: none !important; transition: none !important; }
}
`

        /* ───────── rail, inbox page, overview, features, records, drawer ───────── */
        const RP_OV_RING_R = 64
        const RP_OV_RING_C = Number((2 * Math.PI * RP_OV_RING_R).toFixed(2))

        /** Live countdown to an estimated finish instant; ticks once a second while mounted. */
        function RpCountdown({ at, variant = 'inline', chainTitle = '' }) {
          const target = typeof at === 'string' ? Date.parse(at) : Number.NaN
          const valid = Number.isFinite(target)
          const [now, setNow] = useState(() => Date.now())
          useEffect(() => {
            if (!valid || typeof requestAnimationFrame !== 'function' || typeof cancelAnimationFrame !== 'function') return undefined
            let frame = 0
            let second = Math.floor(Date.now() / 1000)
            const step = () => {
              const current = Date.now()
              const next = Math.floor(current / 1000)
              if (next !== second) {
                second = next
                setNow(current)
              }
              frame = requestAnimationFrame(step)
            }
            frame = requestAnimationFrame(step)
            return () => cancelAnimationFrame(frame)
          }, [at, valid])
          if (!valid) return null
          const diff = target - now
          const overdue = diff <= 0
          const total = overdue ? Math.floor(-diff / 1000) : Math.ceil(diff / 1000)
          const hours = Math.floor(total / 3600)
          const minutes = Math.floor((total % 3600) / 60)
          const seconds = total % 60
          const two = value => String(value).padStart(2, '0')
          const digits = hours > 0 ? `${two(hours)}:${two(minutes)}:${two(seconds)}` : `${two(minutes)}:${two(seconds)}`
          const finishTime = clockMin(at)
          const hint = `${t('rpEstimateFinish')} ${stamp(at)} · ${t('rpEstimateHint')}`
          if (variant === 'hero') {
            const meta = overdue ? t('rpCountdownDue').replace('{time}', finishTime) : `${t('rpEstimateFinish')} ${finishTime}`
            return h('div', { className: `rp-ov-countdown${overdue ? ' rp-ov-countdown-overdue' : ''}`, title: hint },
              h('span', { className: 'rp-ov-countdown-label' }, overdue ? t('rpEstimateOverdue') : t('rpCountdownLabel')),
              h('strong', { className: 'rp-ov-countdown-time' }, digits),
              h('span', { className: 'rp-ov-countdown-meta' }, `${meta}${chainTitle !== '' ? ` · ${chainTitle}` : ''}`))
          }
          return h('span', { className: `rp-ov-eta-delta${overdue ? ' is-overdue' : ''}`, title: hint },
            `${overdue ? t('rpEstimateOverdue') : t('rpCountdownLeft')} ${digits}`)
        }

        /** The overview home: every chain at a glance, with live motion. Purely presentational over the panel payload. */
        function rpOverviewPage(ctx) {
          const chains = Array.isArray(ctx.chains) ? ctx.chains : []
          const active = chains.filter(chain => chain.status !== 'done' && chain.status !== 'failed')
          const ended = chains.filter(chain => chain.status === 'done' || chain.status === 'failed')
          const doneCount = ended.filter(chain => chain.status === 'done').length
          const attention = ctx.attention.total
          const featuresDone = chains.reduce((sum, chain) => sum + (Number.isFinite(chain.featuresDone) ? chain.featuresDone : 0), 0)
          const featuresTotal = chains.reduce((sum, chain) => sum + (Number.isFinite(chain.featuresTotal) ? chain.featuresTotal : 0), 0)
          const overall = featuresTotal > 0 ? Math.max(0, Math.min(100, Math.round((featuresDone / featuresTotal) * 100))) : 0
          const ringOffset = Number((RP_OV_RING_C * (1 - overall / 100)).toFixed(2))
          const sessionsAll = chains.flatMap(chain => (Array.isArray(chain.sessionsDetail) ? chain.sessionsDetail : []))
          const runningSessions = sessionsAll.filter(session => session.running === true && (session.retiredAt === null || session.retiredAt === undefined)).length
          const totalSessions = chains.reduce((sum, chain) => sum + (Array.isArray(chain.sessionsDetail) ? chain.sessionsDetail.length : (Number.isFinite(chain.sessions) ? chain.sessions : 0)), 0)
          const handoffs = chains.reduce((sum, chain) => sum + (Number.isFinite(chain.handoffCount) ? chain.handoffCount : 0), 0)
          const lead = active.length > 0
            ? t('rpOvLeadActive').replace('{n}', String(active.length))
            : (chains.length > 0 ? t('rpOvLeadQuiet') : t('rpOvLeadEmpty'))
          const estimateEntries = active.map(chain => ({ chain, at: summaryEstimateAt(chain) })).filter(entry => entry.at !== null)
          const upcomingEstimates = estimateEntries.filter(entry => Date.parse(entry.at) > Date.now()).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
          const overdueEstimates = estimateEntries.filter(entry => Date.parse(entry.at) <= Date.now()).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
          const heroEstimate = upcomingEstimates[0] ?? overdueEstimates[0] ?? null

          const chips = [
            { key: 'active', tone: 'rp-blue', text: t('rpOvChipActive').replace('{n}', String(active.length)), onClick: null },
            { key: 'attention', tone: attention > 0 ? 'rp-amber' : 'rp-gray', text: t('rpOvChipAttention').replace('{n}', String(attention)), onClick: attention > 0 ? () => ctx.setView('inbox') : null, title: t('rpOvGoInbox') },
            { key: 'done', tone: 'rp-green', text: t('rpOvChipDone').replace('{n}', String(doneCount)), onClick: null },
          ]
          const hero = h('section', { className: 'rp-ov-hero', 'aria-label': t('rpOvTitle') },
            h('div', { className: 'rp-ov-hero-bg', 'aria-hidden': true }),
            h('div', { className: 'rp-ov-hero-main' },
              h('div', { className: 'rp-ov-eyebrow' }, h('span', { className: 'rp-ov-eyebrow-dot' }), t('rpOvEyebrow')),
              h('h1', { className: 'rp-ov-title' }, t('rpOvTitle')),
              h('p', { className: 'rp-ov-sub' }, t('rpOvSub')),
              h('div', { className: 'rp-ov-lead' }, lead),
              heroEstimate !== null
                ? h(RpCountdown, { key: 'hero-countdown', at: heroEstimate.at, variant: 'hero', chainTitle: rpShortTitle(heroEstimate.chain.title || heroEstimate.chain.chainId, 24) })
                : active.length > 0
                  ? h('div', { className: 'rp-ov-countdown rp-ov-countdown-muted' },
                    h('span', { className: 'rp-ov-countdown-label' }, t('rpCountdownTitle')),
                    h('span', { className: 'rp-ov-countdown-meta' }, t('rpCountdownNone')))
                  : null,
              h('div', { className: 'rp-ov-chips' }, ...chips.map(chip => (chip.onClick !== null
                ? h('button', { key: chip.key, type: 'button', className: `rp-ov-chip ${chip.tone}`, title: chip.title, onClick: chip.onClick },
                  h('i', { 'aria-hidden': true }), chip.text)
                : h('span', { key: chip.key, className: `rp-ov-chip ${chip.tone}` }, h('i', { 'aria-hidden': true }), chip.text)))),
            ),
            h('div', { className: 'rp-ov-orbit-wrap' },
              h('div', { className: 'rp-ov-orbit-glow', 'aria-hidden': true }),
              h('svg', { className: 'rp-ov-orbit', viewBox: '0 0 180 180', role: 'img', 'aria-label': `${t('rpOvRingLabel')} ${overall}%` },
                h('defs', null, h('linearGradient', { id: 'rp-ov-grad', x1: '0', y1: '0', x2: '1', y2: '1' },
                  h('stop', { offset: '0%', stopColor: '#7aaaff' }),
                  h('stop', { offset: '55%', stopColor: '#a78bfa' }),
                  h('stop', { offset: '100%', stopColor: '#22c55e' }))),
                h('circle', { className: 'rp-ov-halo', cx: 90, cy: 90, r: 87 }),
                h('g', { className: 'rp-ov-spin-slow' },
                  h('circle', { className: 'rp-ov-dash', cx: 90, cy: 90, r: 82 }),
                  h('circle', { className: 'rp-ov-sat', cx: 90, cy: 8, r: 2.6 })),
                h('g', { className: 'rp-ov-spin-rev' },
                  h('circle', { className: 'rp-ov-dash rp-ov-dash-2', cx: 90, cy: 90, r: 75 }),
                  h('circle', { className: 'rp-ov-sat rp-ov-sat-b', cx: 165, cy: 90, r: 2.2 })),
                h('circle', { className: 'rp-ov-ring-track', cx: 90, cy: 90, r: RP_OV_RING_R }),
                h('circle', {
                  className: 'rp-ov-ring-progress', cx: 90, cy: 90, r: RP_OV_RING_R, transform: 'rotate(-90 90 90)',
                  strokeDasharray: `${RP_OV_RING_C} ${RP_OV_RING_C}`, strokeDashoffset: ringOffset, style: { '--rp-ov-o': String(ringOffset) },
                }),
              ),
              h('div', { className: 'rp-ov-orbit-center' },
                h('div', { className: 'rp-ov-orbit-value' }, String(overall), h('small', null, '%')),
                h('div', { className: 'rp-ov-orbit-label' }, t('rpOvRingLabel')),
                h('div', { className: 'rp-ov-orbit-sub' }, t('rpOvRingSub').replace('{done}', String(featuresDone)).replace('{total}', String(featuresTotal))),
              ),
            ),
          )

          const kpiItems = [
            { key: 'chains', tone: 'rp-ov-tone-blue', icon: 'layers', label: t('rpOvKpiChains'), value: active.length, sub: t('rpOvKpiChainsSub').replace('{total}', String(chains.length)) },
            { key: 'sessions', tone: runningSessions > 0 ? 'rp-ov-tone-green' : 'rp-ov-tone-gray', icon: 'bolt', label: t('rpOvKpiSessions'), value: runningSessions, sub: t('rpOvKpiSessionsSub').replace('{total}', String(totalSessions)) },
            { key: 'handoffs', tone: 'rp-ov-tone-violet', icon: 'handoff', label: t('rpOvKpiHandoffs'), value: handoffs, sub: t('rpOvKpiHandoffsSub') },
            { key: 'attention', tone: attention > 0 ? 'rp-ov-tone-amber' : 'rp-ov-tone-green', icon: 'inbox', label: t('rpOvKpiAttention'), value: attention, sub: attention > 0 ? t('rpOvKpiAttentionSub') : t('rpOvKpiAttentionClear') },
          ]
          const kpiRow = chains.length > 0
            ? h('div', { className: 'rp-ov-kpis' }, ...kpiItems.map((item, index) => h('div', { key: item.key, className: `rp-ov-kpi ${item.tone}`, style: { '--rp-ov-i': String(index) } },
              h('div', { className: 'rp-ov-kpi-head' }, h('span', null, item.label), h('span', { className: 'rp-ov-kpi-ico' }, rpIcon(item.icon))),
              h('div', { className: 'rp-ov-kpi-value' }, String(item.value)),
              h('div', { className: 'rp-ov-kpi-sub' }, item.sub))))
            : null

          // The capacity figure comes from the Host's own gate, so the overview and the refusal can never disagree.
          const cap = ctx.capacity
          const hasCap = cap !== null && cap !== undefined && Number.isFinite(cap.max) && cap.max > 0 && Number.isFinite(cap.used)
          let capCard = null
          if (hasCap) {
            const max = Math.round(cap.max)
            const used = Math.max(0, Math.round(cap.used))
            const free = Math.max(0, max - used)
            const full = used >= max
            const idle = used === 0
            capCard = h('section', { className: `rp-ov-cap${idle ? ' rp-ov-cap-idle' : ''}`, 'aria-label': t('rpOvCapTitle') },
              h('div', { className: 'rp-ov-cap-head' },
                h('span', { className: 'rp-ov-cap-ico' }, rpCapGlyph()),
                h('span', { className: 'rp-ov-cap-title' }, t('rpOvCapTitle')),
                h('span', { className: 'rp-ov-cap-badge' }, t('rpOvCapBadge')),
                h('span', { className: `rp-ov-cap-figure${full ? ' rp-ov-cap-full' : ''}` }, h('b', null, String(used)), h('span', null, `/ ${max}`)),
              ),
              idle
                ? h('div', { className: 'rp-ov-cap-idle-body' },
                  h('span', { className: 'rp-ov-cap-idle-art', 'aria-hidden': true }, rpCapIdleArt(max)),
                  h('div', { className: 'rp-ov-cap-idle-copy' },
                    h('b', null, t('rpOvCapIdleTitle')),
                    h('span', null, t('rpOvCapIdleSub')),
                    h('span', { className: 'rp-ov-cap-hint' }, t('rpOvCapNote'))))
                : h('div', { className: 'rp-ov-ray-stage', role: 'img', 'aria-label': t('rpOvCapBusy').replace('{used}', String(used)).replace('{free}', String(free)), style: { '--rp-ray-tone': rpCapacityTone(used, max) } },
                  h('span', { className: 'rp-ov-ray-art', 'aria-hidden': true }, rpCapRays(used, max, full)),
                  h('div', { className: 'rp-ov-ray-copy' },
                    h('span', { className: `rp-ov-cap-status${full ? ' rp-ov-cap-full' : ''}` }, h('i', { 'aria-hidden': true }), full ? t('rpOvCapFull') : t('rpOvCapBusy').replace('{used}', String(used)).replace('{free}', String(free))),
                    h('div', { className: 'rp-ov-slot-meter', 'aria-hidden': true },
                      ...Array.from({ length: max }, (_, i) => h('span', { key: `slot-${i}`, className: `rp-ov-slot${i < used ? ' rp-ov-slot-on' : ''}` }))),
                    h('span', { className: 'rp-ov-cap-hint' }, t('rpOvCapNote')))),
            )
          }

          /** One live session drawn as a node of an orchestration lane. */
          const orchSessionNode = (session, sessionIndex, tasks = []) => {
            const state = stateOf(session) ?? 'idle'
            const role = typeof session.role === 'string' ? session.role : ''
            const roleText = label('role', role) || t('rpActorSession')
            const stateText = label('state', state) || state
            const stateClass = state === 'running' ? 'run' : state
            const icon = role === 'reviewer' ? 'shield' : role === 'worker' ? 'bolt' : role === 'leader' ? 'handoff' : 'chat'
            const task = tasks[0] ?? null
            const stateLine = task === null ? stateText : `${stateText} · ${task.id}${tasks.length > 1 ? ` +${tasks.length - 1}` : ''}`
            const taskTitle = task === null ? '' : ` · ${task.id} ${task.title ?? ''}`.trimEnd()
            return h('span', {
              key: session.sessionId ?? `orch-${role}-${sessionIndex}`,
              className: `rp-ov-leg rp-orch-node rp-${stateClass}${state === 'running' ? ' rp-orch-node-live' : ''}`,
              'data-role': role,
              title: `${roleText} · ${stateText}${taskTitle}`,
            },
            h('span', { className: 'rp-orch-node-ico', 'aria-hidden': true }, rpIcon(icon, 'xs')),
            h('span', { className: 'rp-orch-node-text' },
              h('span', { className: 'rp-orch-node-role' }, roleText),
              h('span', { className: 'rp-orch-node-state' }, stateLine)),
            h('span', { className: 'rp-orch-node-dot', 'aria-hidden': true }))
          }
          /** A stage with no live session: shows what that stage waits for. */
          const orchGhostNode = (key, roleText, stateText, tone = '') => h('span', {
            key, className: `rp-orch-node rp-orch-ghost${tone === '' ? '' : ` rp-orch-${tone}`}`,
          },
          h('span', { className: 'rp-orch-node-text' },
            h('span', { className: 'rp-orch-node-role' }, roleText),
            h('span', { className: 'rp-orch-node-state' }, stateText)),
          h('span', { className: 'rp-orch-node-dot', 'aria-hidden': true }))
          const orchStage = (key, labelText, nodes) => h('span', { key, className: `rp-orch-stage rp-orch-stage-${key}` },
            h('span', { className: 'rp-orch-stage-label' }, labelText),
            h('span', { className: 'rp-orch-stage-nodes' }, ...nodes))
          const orchLink = (key, live, lit) => h('span', {
            key, className: `rp-orch-link${live ? ' rp-orch-link-live' : ''}${lit ? ' rp-orch-link-lit' : ''}`, 'aria-hidden': true,
          }, h('span', { className: 'rp-orch-link-line' }), live ? h('span', { className: 'rp-orch-packet' }) : null)

          const chainCard = (chain, index) => {
            const status = ctx.statusOf(chain)
            const detail = ctx.details?.[chain.chainId] ?? null
            const features = Array.isArray(detail?.features) ? detail.features : []
            const sessions = (Array.isArray(chain.sessionsDetail) ? chain.sessionsDetail : []).slice().sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
            const liveSessions = sessions.filter(session => session.retiredAt === null || session.retiredAt === undefined)
            const runningNow = liveSessions.some(session => session.running === true)
            const peak = sessions.reduce((max, session) => Math.max(max, Number.isFinite(session.peakRatio) ? session.peakRatio : 0), 0)
            const repo = rpRepo(chain)
            const title = chain.title || chain.chainId
            const queued = Array.isArray(chain.delegationQueue) ? chain.delegationQueue.length : 0
            const sessionCount = Number.isFinite(chain.sessions) ? chain.sessions : sessions.length
            const estimateAt = summaryEstimateAt(chain)
            const headSessions = liveSessions.filter(session => ['initializer', 'head', 'leader'].includes(session.role))
            const reviewerSessions = liveSessions.filter(session => session.role === 'reviewer')
            const workerSessions = liveSessions.filter(session => !headSessions.includes(session) && session.role !== 'reviewer')
            const tasksOfSession = session => features.filter(feature => feature.passes !== true && feature.assignedSessionId === session.sessionId)
            const runningTaskEntries = []
            for (const session of liveSessions) {
              if (session.running !== true) continue
              const tasks = tasksOfSession(session)
              if (tasks.length > 0) runningTaskEntries.push({ session, feature: tasks[0], more: tasks.length - 1 })
            }
            const parallelTasks = runningTaskEntries.length > 1 ? runningTaskEntries.slice(0, 4) : []
            const currentFeature = runningTaskEntries[0]?.feature
              ?? features.find(feature => feature.passes !== true && holdOf(chain, feature.id) === null && (feature.assignedSessionId == null || feature.assignedSessionId === chain.currentSessionId))
              ?? features.find(feature => feature.passes !== true)
              ?? null
            const stageList = (list, ghost, prefix) => {
              const nodes = list.slice(0, 4).map((session, sessionIndex) => orchSessionNode(session, sessionIndex, tasksOfSession(session)))
              if (list.length > 4) nodes.push(orchGhostNode(`${prefix}-more`, t('rpActorSession'), `+${list.length - 4}`))
              if (nodes.length === 0) nodes.push(ghost)
              return nodes
            }
            const review = chain.review ?? null
            const afterReview = review !== null && typeof review === 'object'
              && (review.outcome === 'passed' || review.outcome === 'uncovered' || review.skipped === 'unavailable')
            const finishProgress = detail?.finishProgress ?? chain.finishProgress ?? null
            const finalVerify = chain.finishing === true
              || afterReview
              || (chain.status === 'active' && finishProgress !== null && review !== null)
            let phase = 1
            if (chain.status === 'planning') phase = 0
            else if (chain.status === 'awaiting_acceptance') phase = 3
            else if (chain.status === 'reviewing') phase = afterReview ? 3 : 2
            else if (finalVerify) phase = 3
            const verifyingNow = finalVerify && chain.status !== 'awaiting_acceptance' && chain.status !== 'paused'
            const featureTotal = Number.isFinite(chain.featuresTotal) ? chain.featuresTotal : 0
            const featureDone = Number.isFinite(chain.featuresDone) ? chain.featuresDone : 0
            const allFeaturesPassed = featureTotal > 0 && featureDone >= featureTotal
            const gateSub = chain.status === 'awaiting_acceptance' ? t('rpOrchAwaitAccept')
              : chain.status === 'paused' ? t('rpOrchBlocked')
                : verifyingNow
                  ? (finishProgress !== null && finishProgress.total !== undefined
                    ? `${t('rpOrchVerifying')} ${finishProgress.done ?? '?'}/${finishProgress.total ?? '?'}`
                    : t('rpOrchVerifying'))
                  : chain.status === 'reviewing' ? t('rpOrchReviewing')
                    : t('rpOrchStandby')
            const gateTone = chain.status === 'awaiting_acceptance' || chain.status === 'paused' ? 'wait'
              : verifyingNow || chain.status === 'reviewing' ? 'active' : ''
            const taskVisible = chain.status === 'active' && status.pill === 'run'
            const featureTask = taskVisible && chain.finishing !== true && currentFeature !== null
            const taskSession = featureTask && currentFeature.assignedSessionId != null
              ? sessions.find(session => session.sessionId === currentFeature.assignedSessionId) ?? null
              : sessions.find(session => session.sessionId === chain.currentSessionId) ?? null
            const taskSessionState = stateOf(taskSession)
            const pendingCommands = Array.isArray(detail?.commands)
              ? detail.commands.filter(entry => entry.approved !== true && entry.deferred !== true)
              : []
            const commandWaiting = featureTask && pendingCommands.some(entry => (entry.features ?? []).includes(currentFeature.id))
            const verificationFailed = featureTask && currentFeature.verification !== null && typeof currentFeature.verification === 'object'
              && currentFeature.verification.exitCode !== undefined && currentFeature.verification.exitCode !== 0
            const jobsRunning = chain.jobs != null && (chain.jobs.running ?? 0) > 0
            const taskStateOf = (feature, session) => {
              const sessionState = stateOf(session)
              const waiting = pendingCommands.some(entry => (entry.features ?? []).includes(feature.id))
              const failed = feature.verification !== null && typeof feature.verification === 'object'
                && feature.verification.exitCode !== undefined && feature.verification.exitCode !== 0
              if (waiting) return { tone: 'wait', text: t('rpAwaitApproveShort') }
              if (failed) return { tone: 'fail', text: t('verifyFailed') }
              if (sessionState === 'running') return { tone: 'run', text: label('state', 'running') || t('rpOrchStandby') }
              return { tone: 'idle', text: sessionState === null ? t('rpOrchStandby') : (label('state', sessionState) || t('rpOrchStandby')) }
            }
            const parallelView = parallelTasks.map(entry => ({ ...entry, state: taskStateOf(entry.feature, entry.session) }))
            const parallelTone = parallelView.some(entry => entry.state.tone === 'wait') ? 'wait'
              : parallelView.some(entry => entry.state.tone === 'fail') ? 'fail'
                : parallelView.some(entry => entry.state.tone === 'run') ? 'run' : 'idle'
            let taskTone = 'idle'
            let taskStateText = t('rpOrchStandby')
            if (taskVisible) {
              if (commandWaiting) {
                taskTone = 'wait'
                taskStateText = t('rpAwaitApproveShort')
              } else if (verificationFailed) {
                taskTone = 'fail'
                taskStateText = t('verifyFailed')
              } else if (chain.finishing === true) {
                taskTone = 'run'
                taskStateText = t('rpOrchReviewing')
              } else if (taskSessionState === 'running') {
                taskTone = 'run'
                taskStateText = label('state', 'running') || t('rpOrchStandby')
              } else if (jobsRunning) {
                taskTone = 'run'
                taskStateText = t('rpJobsSentence').replace('{n}', String(chain.jobs.running))
              } else {
                taskStateText = taskSessionState === null ? t('rpOrchStandby') : (label('state', taskSessionState) || t('rpOrchStandby'))
              }
            }
            const taskTitle = featureTask ? (currentFeature.title || currentFeature.id) : status.sentence
            const taskVerify = featureTask && typeof currentFeature.verify === 'string' ? currentFeature.verify : ''
            const jobLabels = !featureTask && jobsRunning && Array.isArray(chain.jobs.labels)
              ? chain.jobs.labels.filter(labelText => typeof labelText === 'string' && labelText.length > 0).join(' · ')
              : ''
            const taskBlock = taskVisible
              ? parallelView.length > 1
                ? h('span', { className: `rp-orch-now rp-orch-now-parallel rp-orch-now-${parallelTone}` },
                  h('span', { className: 'rp-orch-now-head' },
                    h('span', { className: 'rp-orch-now-label' }, t('rpOrchParallelLabel')),
                    h('span', { className: 'rp-orch-now-state' }, t('rpOrchParallelCount').replace('{n}', String(runningTaskEntries.length)))),
                  h('span', { className: 'rp-orch-task-list' },
                    ...parallelView.map(({ feature, more, state }) => h('span', {
                      key: feature.id,
                      className: `rp-orch-task rp-orch-task-${state.tone}`,
                      title: `${feature.id} ${feature.title ?? ''}${typeof feature.verify === 'string' && feature.verify !== '' ? ` · ${t('rpVerifyWay')} ${feature.verify}` : ''}`,
                    },
                    h('span', { className: 'rp-orch-now-fid' }, feature.id),
                    h('span', { className: 'rp-orch-task-title' }, feature.title || feature.id),
                    more > 0 ? h('span', { className: 'rp-orch-task-more' }, `+${more}`) : null,
                    h('span', { className: 'rp-orch-task-state' }, state.text))),
                    runningTaskEntries.length > parallelView.length
                      ? h('span', { className: 'rp-orch-task-more-line' }, t('rpOrchParallelCount').replace('{n}', String(runningTaskEntries.length - parallelView.length)))
                      : null))
                : h('span', { className: `rp-orch-now rp-orch-now-${taskTone}` },
                  h('span', { className: 'rp-orch-now-head' },
                    h('span', { className: 'rp-orch-now-label' }, featureTask ? t('rpOrchNowTask') : t('rpOrchNowStage')),
                    featureTask ? h('span', { className: 'rp-orch-now-fid' }, currentFeature.id) : null,
                    h('span', { className: 'rp-orch-now-state' }, taskStateText)),
                  h('span', { className: 'rp-orch-now-title', title: taskTitle }, taskTitle),
                  taskVerify !== ''
                    ? h('span', { className: 'rp-orch-now-verify', title: taskVerify }, h('span', { className: 'rp-orch-now-verify-lbl' }, t('rpVerifyWay')), h('code', {}, taskVerify))
                    : jobLabels !== '' ? h('span', { className: 'rp-orch-now-detail', title: jobLabels }, jobLabels) : null)
              : h('span', { className: 'rp-ov-chain-sentence' }, status.sentence)
            const runDone = workerSessions.length === 0 && allFeaturesPassed && phase >= 2
            const runGhost = orchGhostNode('run-idle', t('rpOrchStageRun'), runDone ? t('rpOrchDone') : queued > 0 ? t('rpOvQueued').replace('{n}', String(queued)) : t('rpOrchStandby'), runDone ? 'done' : queued > 0 ? 'wait' : '')
            const reviewRunning = chain.status === 'reviewing' && !afterReview && reviewerSessions.length === 0
            const reviewDone = afterReview && reviewerSessions.length === 0
            const reviewGhost = orchGhostNode('review-idle', t('rpOrchStageReview'), reviewRunning ? t('rpOrchReviewing') : reviewDone ? t('rpOrchReviewPassed') : t('rpOrchStandby'), reviewRunning ? 'active' : reviewDone ? 'done' : '')
            const pipeline = h('span', { className: 'rp-orch-pipeline', role: 'group', 'aria-label': `${t('rpOvTrackLabel')}: ${title}` },
              orchStage('head', t('rpOrchStageHead'), stageList(headSessions, orchGhostNode('head-idle', t('rpOrchStageHead'), t('rpOrchStandby')), 'head')),
              orchLink('head-run', runningNow && phase >= 1, phase >= 1),
              orchStage('run', t('rpOrchStageRun'), stageList(workerSessions, runGhost, 'run')),
              orchLink('run-review', runningNow && phase >= 2, phase >= 2),
              orchStage('review', t('rpOrchStageReview'), stageList(reviewerSessions, reviewGhost, 'review')),
              orchLink('review-gate', (runningNow || verifyingNow) && phase >= 3, phase >= 3),
              orchStage('gate', t('rpOrchStageGate'), [orchGhostNode('gate-node', t('rpOrchStageGate'), gateSub, gateTone)]))
            return h('button', {
              key: chain.chainId, type: 'button',
              className: `rp-ov-chain rp-orch-lane rp-ov-chain-${status.pill}${runningNow ? ' rp-ov-chain-live' : ''}`,
              style: { '--rp-ov-i': String(index) },
              onClick: () => ctx.openChain(chain.chainId),
              'aria-label': `${t('rpOpenChain')}: ${title}`,
            },
            h('span', { className: 'rp-ov-chain-top' },
              h('span', { className: `rp-status-pill rp-${status.pill}` }, status.label),
              h('span', { className: `rp-tag ${chain.mode === 'cluster' ? 'rp-violet' : 'rp-neutral'}` }, chain.mode === 'cluster' ? t('rpOvModeCluster') : t('rpOvModeSingle')),
              h('span', { className: 'rp-ov-chain-when' }, ago(chain.updatedAt)),
              runningNow ? h('span', { className: 'rp-ov-eq', 'aria-hidden': true }, [0, 1, 2, 3, 4].map(i => h('i', { key: String(i), style: { '--rp-ov-i': String(i) } }))) : null),
            h('span', { className: 'rp-ov-chain-title' }, title),
            taskBlock,
            repo !== '' || (typeof chain.objective === 'string' && chain.objective.length > 0)
              ? h('span', { className: 'rp-ov-chain-meta' },
                repo !== '' ? h('span', { className: 'rp-ov-chain-repo' }, repo) : null,
                repo !== '' && typeof chain.objective === 'string' && chain.objective.length > 0 ? h('span', { className: 'rp-ov-dot' }, '·') : null,
                typeof chain.objective === 'string' && chain.objective.length > 0 ? h('span', { className: 'rp-ov-chain-obj' }, chain.objective) : null)
              : null,
            pipeline,
            h('span', { className: 'rp-ov-chain-progress' },
              h('span', { className: `rp-ov-bar${status.barCls ? ` rp-${status.barCls}` : ''}` }, h('i', { className: runningNow ? 'rp-ov-bar-live' : '', style: { width: `${status.barPct}%` } })),
              h('span', { className: 'rp-ov-frac' }, status.frac),
            ),
            h('span', { className: 'rp-ov-chain-foot' },
              h('span', null, t('rpOvMetricHandoffs'), ' ', h('b', null, String(chain.handoffCount ?? 0))),
              h('span', null, t('rpOvMetricSessions'), ' ', h('b', null, String(sessionCount))),
              h('span', null, t('rpPeak'), ' ', h('b', null, `${Math.round(peak * 100)}%`)),
              typeof chain.createdAt === 'string' ? h('span', null, t('rpChainElapsed'), ' ', h('b', null, elapsedText(chain.createdAt))) : null,
              estimateAt === null ? null : h('span', { key: `eta-${chain.chainId}`, className: 'rp-ov-eta-live' },
                `${t('rpEstimateFinish')} ${clockMin(estimateAt)} · `,
                h(RpCountdown, { at: estimateAt, variant: 'inline' })),
              queued > 0 ? h('span', { className: 'rp-ov-queue' }, t('rpOvQueued').replace('{n}', String(queued))) : null,
              h('span', { className: 'rp-ov-chain-go', 'aria-hidden': true }, rpIcon('chevR', 'sm')),
            ))
          }

          const stageLegend = [t('rpOrchStageHead'), t('rpOrchStageRun'), t('rpOrchStageReview'), t('rpOrchStageGate')]
          const activeSection = active.length > 0
            ? h('section', { key: 'active', className: 'rp-ov-active' },
              h('div', { className: 'rp-ov-sec-head' },
                h('h2', null, t('rpOvActiveTitle')),
                h('span', { className: 'rp-ov-sec-count' }, String(active.length)),
                h('span', { className: 'rp-ov-sec-aside' }, t('rpUpdatedNow'))),
              h('div', { className: 'rp-orch' },
                h('div', { className: 'rp-orch-bar' },
                  h('span', { className: 'rp-orch-title' }, h('span', { className: 'rp-orch-title-dot', 'aria-hidden': true }), t('rpOrchTitle')),
                  h('span', { className: 'rp-orch-sub' }, t('rpOrchSub')),
                  h('span', { className: 'rp-orch-legend', 'aria-hidden': true }, ...stageLegend.flatMap((name, legendIndex) => (legendIndex === 0
                    ? [h('span', { key: `legend-${legendIndex}` }, name)]
                    : [h('span', { key: `legend-arrow-${legendIndex}`, className: 'rp-orch-legend-arrow' }, '→'), h('span', { key: `legend-${legendIndex}` }, name)])))),
                h('div', { className: 'rp-orch-lanes' }, ...active.map(chainCard))))
            : null
          const loadingFirst = ctx.loading === true && chains.length === 0 && ctx.error === null
          const quiet = loadingFirst
            ? h('div', { className: 'rp-ov-quiet' },
              h('span', { className: 'rp-ov-quiet-ico' }, rpIcon('clock')),
              h('div', null, h('b', null, t('rpLoading'))))
            : active.length === 0 && chains.length > 0
            ? h('div', { className: 'rp-ov-quiet' },
              h('span', { className: 'rp-ov-quiet-ico' }, rpIcon('check')),
              h('div', null, h('b', null, t('rpOvQuietTitle')), h('span', null, t('rpOvQuietSub'))))
            : null
          const empty = !loadingFirst && ctx.error === null && chains.length === 0
            ? h('div', { className: 'rp-card rp-ov-empty' },
              h('h2', null, t('rpNoChains')),
              h('p', { className: 'rp-card-why' }, t('rpNoChainsBody')),
              h('div', { className: 'rp-code-block' }, h('span', { className: 'rp-muted' }, '$'), h('span', null, 'relay_start(objective: "…")　/　/relay cluster <需求>')))
            : null
          const doneSection = ended.length > 0
            ? h('section', { key: 'ended', className: 'rp-ov-ended' },
              h('div', { className: 'rp-ov-sec-head rp-ov-sec-done' },
                h('h2', null, t('rpOvDoneTitle')),
                h('span', { className: 'rp-ov-sec-count' }, String(ended.length))),
              h('div', { className: 'rp-ov-done-list' }, ...ended.map((chain, index) => {
                const status = ctx.statusOf(chain)
                const endedAt = chain.finishedAt ?? chain.updatedAt
                return h('button', {
                  key: chain.chainId, type: 'button', className: 'rp-ov-done-row', style: { '--rp-ov-i': String(index) },
                  onClick: () => ctx.openChain(chain.chainId), 'aria-label': `${t('rpOpenChain')}: ${chain.title || chain.chainId}`,
                },
                h('span', { className: `rp-status-pill rp-${status.pill}` }, status.label),
                h('span', { className: 'rp-ov-done-title' }, chain.title || chain.chainId),
                h('span', { className: 'rp-ov-done-meta' }, `${status.frac} · ${t('rpFinishedShort')} ${stamp(endedAt)}${typeof chain.createdAt === 'string' ? ` · ${t('rpElapsed')} ${elapsedText(chain.createdAt, endedAt)}` : ''}`),
                rpIcon('chevR', 'sm'))
              })))
            : null

          return h('div', { className: 'rp-page rp-ov-page' },
            rpBanners(ctx),
            hero,
            kpiRow,
            capCard,
            quiet,
            activeSection,
            empty,
            doneSection,
          )
        }

        /** GitHub #129: this computer, the session limit it leads to, and the verify commands on it; null from a host that does not say. */
        function rpMachineText(machine) {
          if (machine === null || machine === undefined) return null
          return t('machineLine').replace('{cores}', String(machine.cores)).replace('{memory}', String(machine.memoryGb)).replace('{limit}', String(machine.sessionLimit))
            .replace('{auto}', machine.sessionLimitAuto === true ? t('machineAuto') : '').replace('{running}', String(machine.running?.length ?? 0)).replace('{waiting}', String(machine.waiting?.length ?? 0))
        }

        /** GitHub #129: what the verify commands that wait for room on this computer wait for; null when none does. */
        function rpMachineWaitText(machine) {
          const waiting = machine?.waiting ?? []
          if (waiting.length === 0) return null
          const why = ['cpu', 'memory', 'alone'].includes(waiting[0].waitsFor) ? waiting[0].waitsFor : 'turn'
          return t('machineWait').replace('{running}', String(machine.running?.length ?? 0)).replace('{waiting}', String(waiting.length)).replace('{why}', t(`machineWaits_${why}`))
        }

        /** GitHub #129: that a final run goes on in several directories at once. */
        function rpDirectories(progress) {
          return progress?.directories > 1 ? ` · ${t('finishDirectories').replace('{n}', String(progress.directories))}` : ''
        }

        /** #3: one child of its page, never spread: a banner that comes or goes would move what follows and mount it anew, with what was typed there lost. */
        function rpBanners(ctx) {
          const out = []
          if (ctx.error !== null && ctx.error !== undefined) {
            out.push(h('div', { key: 'read-error', className: 'rp-notice rp-red' }, rpIcon('alert'),
              h('div', { className: 'rp-grow' }, `${t('rpOffline')} · ${ctx.error}`),
              rpLink(t('refresh'), () => { void ctx.refreshNow() })))
          }
          if (ctx.actionError !== null && ctx.actionError !== undefined) {
            out.push(h('div', { key: 'action-error', className: 'rp-notice rp-red', role: 'alert' }, rpIcon('alert'),
              h('div', { className: 'rp-grow' }, `${t('actionFailed')}: ${ctx.actionError}`),
              rpLink(t('dismiss'), () => ctx.setActionError(null))))
          }
          if (ctx.flash !== null && ctx.flash !== undefined) {
            out.push(h('div', { key: 'flash', className: 'rp-receipt' }, rpIcon('check', 'sm'), h('span', {}, ctx.flash)))
          }
          return out
        }

        function rpRail(ctx) {
          const total = ctx.attention.total
          const needle = String(ctx.chainSearch ?? '').trim().toLowerCase()
          const matches = chain => needle === '' || [chain.title, chain.objective, chain.cwd].some(text => typeof text === 'string' && text.toLowerCase().includes(needle))
          const active = ctx.chains.filter(chain => chain.status !== 'done' && chain.status !== 'failed')
          const ended = ctx.chains.filter(chain => chain.status === 'done' || chain.status === 'failed')
          const shownActive = active.filter(matches)
          const shownEnded = ended.filter(matches)
          const showEnded = ctx.endedOpen || needle !== ''
          const waitingIds = new Set(ctx.inbox.filter(item => item.tier === 'act').map(item => item.chainId))
          const ordered = [...shownActive].sort((a, b) => (waitingIds.has(b.chainId) ? 1 : 0) - (waitingIds.has(a.chainId) ? 1 : 0))
          const selectedCost = ctx.selectedChain?.estimatedCnyNano ?? 0
          const selectedTokens = ctx.selectedChain?.tokens ?? 0
          const balance = Array.isArray(ctx.balance) ? ctx.balance : []
          const itemHtml = (chain) => {
            const status = ctx.statusOf(chain)
            const selected = ctx.view === 'chain' && ctx.selectedId === chain.chainId
            const repo = rpRepo(chain)
            const stepDetail = ctx.details[chain.chainId] ?? null
            const stepSessions = Array.isArray(stepDetail?.sessions) ? stepDetail.sessions : (Array.isArray(chain.sessionsDetail) ? chain.sessionsDetail : [])
            // A finished chain can have its old head session reused (and running) by the person; the chain itself is over.
            const terminal = chain.status === 'done' || chain.status === 'failed'
            const runningNow = !terminal && stepSessions.some(session => session.sessionId === chain.currentSessionId && session.running === true)
            const estimateAt = summaryEstimateAt(chain)
            const foot = status.planFoot
              ? h('div', { className: 'rp-ci-foot' }, h('span', { className: 'rp-ci-frac rp-quiet' }, t('rpPlanFoot')))
              : h('div', { className: 'rp-ci-foot' },
                h('span', { className: `rp-ci-bar${status.barCls ? ` rp-${status.barCls}` : ''}` }, h('i', { style: { width: `${status.barPct}%` } })),
                h('span', { className: 'rp-ci-frac' }, status.frac),
                estimateAt === null ? null : h('span', { className: 'rp-ci-eta', title: `${t('rpEstimateFinish')} ${stamp(estimateAt)} · ${untilText(estimateAt)} · ${t('rpEstimateHint')}` }, estimateShortText(estimateAt)))
            return h('button', { key: chain.chainId, type: 'button', className: `rp-chain-item${selected ? ' rp-active' : ''}${runningNow ? ' rp-running' : ''}`, onClick: () => ctx.openChain(chain.chainId) },
              h('div', { className: 'rp-ci-top' },
                runningNow ? h('span', { className: 'rp-ci-live', 'aria-label': t('rpSessionRunning') }) : null,
                h('span', { className: 'rp-ci-title' }, chain.title || chain.chainId),
                status.railChip ? h('span', { className: `rp-ci-chip rp-${status.railChipCls}` }, status.railChip) : null,
              ),
              h('div', { className: 'rp-ci-sub' },
                repo ? h('span', { className: 'rp-ci-repo' }, repo) : null,
                repo ? h('span', { className: 'rp-ci-dot' }, '·') : null,
                h('span', {}, status.railSub || status.sentence),
              ),
              foot,
            )
          }
          return h('aside', { className: 'rp-rail' },
            h('div', { className: 'rp-rail-head' },
              h('span', { className: 'rp-brand-mark' }, rpIcon('logo')),
              h('span', { className: 'rp-brand-name' }, t('rpBrand')),
              h('span', { className: 'rp-rail-head-actions' },
                h('span', { className: 'rp-rail-version' }, `v${PLUGIN_VERSION}`),
                ctx.update !== null && ctx.update !== undefined && ctx.update.available === true
                  ? h('button', { type: 'button', className: 'rp-rail-update', title: t('updateHint'), onClick: () => ctx.setView('settings') }, t('rpRailUpdate').replace('{version}', ctx.update.latestVersion ?? ''))
                  : null,
                h('button', {
                  type: 'button', className: `rp-icon-btn rp-rail-refresh${ctx.refreshing ? ' rp-spinning' : ''}`,
                  title: t('refresh'), 'aria-label': t('refresh'), disabled: ctx.refreshing, onClick: () => { void ctx.refreshNow() },
                }, rpIcon('refresh', 'xs')),
              ),
            ),
            h('div', { className: 'rp-rail-nav' },
              h('button', { type: 'button', className: `rp-nav-item${ctx.view === 'overview' ? ' rp-active' : ''}`, onClick: () => ctx.setView('overview') },
                rpIcon('overview'), h('span', {}, t('rpNavOverview'))),
              h('button', { type: 'button', className: `rp-nav-item${ctx.view === 'inbox' ? ' rp-active' : ''}`, onClick: () => ctx.setView('inbox') },
                rpIcon('inbox'), h('span', {}, t('rpInbox')),
                h('span', { key: String(total), className: `rp-nav-count${total === 0 ? ' rp-zero' : ''}` }, String(total))),
            ),
            h('div', { className: 'rp-usage' },
              h('div', { className: 'rp-usage-row', title: t('balanceLabel') },
                h('span', { className: 'rp-usage-k' }, t('balanceLabel')),
                h('span', { className: 'rp-usage-v' }, balance.length > 0 ? balance.map(item => h('span', { key: item.currency }, item.text)) : '—')),
              h('div', { className: 'rp-usage-row', title: t('costHint') },
                h('span', { className: 'rp-usage-k' }, t('chainCostLabel')),
                h('span', { className: 'rp-usage-v' }, ctx.selectedChain === null ? '—' : selectedCost > 0 ? formatCny(selectedCost) : (selectedTokens > 0 ? formatCny(0) : t('noUsageRecord')))),
            ),
            ctx.chains.length > 0
              ? h('div', { className: 'rp-rail-search' },
                h('input', {
                  type: 'search', value: ctx.chainSearch ?? '', placeholder: t('filterChains'), 'aria-label': t('filterChains'),
                  onChange: event => ctx.setChainSearch?.(event.target.value),
                }))
              : null,
            h('div', { className: 'rp-rail-body' },
              h('div', { className: 'rp-rail-label' }, h('span', {}, t('rpInProgress')), h('span', {}, String(active.length))),
              ordered.map(itemHtml),
              (needle !== '' && shownActive.length === 0 && shownEnded.length === 0)
                ? h('div', { className: 'rp-rail-empty' }, t('filterEmpty'))
                : null,
              h('div', { className: 'rp-rail-sep' }),
              h('div', { className: 'rp-ended-wrap' },
                h('button', { type: 'button', className: `rp-ended-toggle${showEnded ? ' rp-open' : ''}`, onClick: () => ctx.setEndedOpen(!ctx.endedOpen) },
                  rpIcon('chevR', 'sm'), h('span', {}, t('rpEnded')), h('span', { className: 'rp-ended-count' }, String(ended.length))),
                showEnded ? shownEnded.map(itemHtml) : null,
              ),
            ),
            h('div', { className: 'rp-rail-foot' },
              h('button', { type: 'button', className: `rp-rail-foot-btn${ctx.view === 'settings' ? ' rp-active' : ''}`, onClick: () => ctx.setView('settings') }, rpIcon('sliders'), h('span', {}, t('rpSettings'))),
              h('button', { type: 'button', className: `rp-rail-foot-btn${ctx.view === 'trash' ? ' rp-active' : ''}`, onClick: () => ctx.setView('trash') }, rpIcon('trash'), h('span', {}, t('rpTrash')), ctx.deleted.length > 0 ? h('span', { className: 'rp-count-quiet' }, String(ctx.deleted.length)) : null),
            ),
          )
        }

        function rpInboxPage(ctx) {
          const total = ctx.attention.total
          const activeChains = ctx.chains.filter(chain => chain.status !== 'done' && chain.status !== 'failed')
          const sessionsOf = chain => (Array.isArray(chain.sessionsDetail) ? chain.sessionsDetail : [])
          const featureDone = ctx.chains.reduce((sum, chain) => sum + (chain.featuresDone ?? 0), 0)
          const featureTotal = ctx.chains.reduce((sum, chain) => sum + (chain.featuresTotal ?? 0), 0)
          const sessionCount = ctx.chains.reduce((sum, chain) => sum + (chain.sessions ?? sessionsOf(chain).length), 0)
          const peak = ctx.chains.reduce((max, chain) => Math.max(max, ...sessionsOf(chain).map(session => session.peakRatio ?? 0)), 0)
          const kpiItems = [
            { key: 'chains', label: t('statChains'), value: String(ctx.chains.length) },
            { key: 'attention', label: t('statAttention'), value: String(total) },
            { key: 'progress', label: t('statProgress'), value: `${featureDone}/${featureTotal}` },
            { key: 'sessions', label: t('statSessions'), value: String(sessionCount) },
            { key: 'context', label: t('statContext'), value: `${pct(peak)}%` },
          ]
          const tierBlock = (tier, titleKey, hintKey) => {
            const list = ctx.inbox.filter(item => item.tier === tier)
            if (list.length === 0) return null
            return h('section', { key: tier, className: 'rp-tier' },
              h('div', { className: 'rp-tier-head' },
                h('span', { className: 'rp-tier-title' }, t(titleKey)),
                h('span', { className: 'rp-tier-count' }, String(list.length)),
                h('span', { className: 'rp-tier-hint' }, t(hintKey)),
              ),
              list.map(item => rpItemCard(item, ctx)),
            )
          }
          return h('div', { className: 'rp-page' },
            rpBanners(ctx),
            h('div', { className: 'rp-page-head' },
              h('div', {},
                h('h1', { className: 'rp-page-title' }, t('rpInbox')),
                h('p', { className: 'rp-page-sub' }, `${total > 0 ? t('rpInboxCount').replace('{n}', String(total)) : ''}${t('rpInboxSub')}`),
              ),
              h('span', { className: 'rp-updated' }, h('span', { className: 'rp-live-dot' }), t('rpUpdatedNow')),
            ),
            ctx.chains.length > 0
              ? h('div', { className: 'rp-inbox-stats' }, kpiItems.map(item => h('span', { key: item.key, className: 'rp-inbox-stat' },
                h('span', { className: 'rp-inbox-stat-k' }, item.label),
                h('b', { className: 'rp-inbox-stat-v' }, item.value))))
              : null,
            ctx.loading && ctx.chains.length === 0 ? h('div', { className: 'rp-empty-ok', style: { marginTop: '20px' } }, t('rpLoading')) : null,
            ctx.inbox.length > 0
              ? [tierBlock('act', 'rpTierAct', 'rpTierActHint'), tierBlock('accept', 'rpTierAccept', 'rpTierAcceptHint'), tierBlock('info', 'rpTierInfo', 'rpTierInfoHint')]
              : (!ctx.loading && ctx.error === null
                ? (ctx.chains.length === 0
                  ? h('div', { className: 'rp-card', style: { marginTop: '20px', padding: '22px' } },
                    h('h2', { style: { margin: '0 0 6px', fontSize: '15px' } }, t('rpNoChains')),
                    h('p', { className: 'rp-card-why', style: { marginBottom: '8px' } }, t('rpNoChainsBody')),
                    h('div', { className: 'rp-code-block' }, h('span', { className: 'rp-muted' }, '$'), h('span', {}, 'relay_start(objective: "…")　/　/relay cluster <需求>')))
                  : h('div', { className: 'rp-card rp-all-done' },
                    h('div', { className: 'rp-empty-ok', style: { border: 'none', padding: '0 0 8px' } }, rpIcon('check'), h('span', {}, t('rpAllDone'))),
                    activeChains.length === 0
                      ? null
                      : h('div', { className: 'rp-all-chain-list' }, activeChains.map(chain => {
                        const status = ctx.statusOf(chain)
                        return h('button', { key: chain.chainId, type: 'button', className: 'rp-all-chain', onClick: () => ctx.openChain(chain.chainId) },
                          h('span', { className: `rp-status-pill rp-${status.pill}` }, status.label),
                          h('span', { className: 'rp-all-chain-main' },
                            h('span', { className: 'rp-all-chain-title' }, chain.title || chain.chainId),
                            h('span', { className: 'rp-all-chain-sentence' }, status.sentence)),
                          h('span', { className: 'rp-all-chain-go' }, rpIcon('chevR', 'sm')),
                        )
                      }))))
                : null),
          )
        }

        /** Thin progress bar in the hue of its surrounding status. */
        function Bar({ done, total }) {
          const width = total > 0 ? Math.round((done / total) * 100) : 0
          return h('div', { className: 'relay-bar', 'aria-hidden': true },
            h('div', { className: 'relay-bar-fill', style: { width: `${width}%` } }))
        }

        /**
         * Pill and chip for a session's goal, with the round budget as a bar;
         * nothing when it has none. `held` and `pausedByRelay` explain why a
         * disarmed goal is not continuing: the plugin did it on purpose.
         */
        function GoalPills({ goal, held = false, pausedByRelay = false }) {
          if (goal === null || goal === undefined) return null
          const activation = pausedByRelay && goal.phase === 'paused'
            ? t('goalPausedWithChain')
            : held ? t('goalHeld') : (goal.activation === 'armed' ? t('goalArmed') : t('goalDisarmed'))
          return h('div', { className: 'relay-goal' },
            h('div', { className: 'relay-pills' },
              h('span', { className: `relay-status is-${GOAL_TONES[goal.phase] ?? 'paused'}` }, label('goal', goal.phase)),
              h('span', { className: `relay-chip${goal.activation === 'armed' ? '' : ' is-warn'}` }, activation),
              h('span', { className: 'relay-tag' }, `${t('goalRounds')} ${goal.roundsStarted ?? 0}/${goal.maxGoalRounds ?? 0}`),
            ),
            h('div', { className: 'relay-goal-bar' }, h(Bar, { done: goal.roundsStarted ?? 0, total: goal.maxGoalRounds ?? 0 })),
          )
        }

        function rpOverviewTab(ctx, chain, detail) {
          const here = ctx.itemsOfChain(chain.chainId)
          const cards = here.filter(item => item.tier === 'act' || item.tier === 'accept')
          if (chain.status === 'planning') {
            const parts = []
            if (cards.length > 0) parts.push(h('div', { key: 'pending', className: 'rp-section' },
              h('div', { className: 'rp-section-title' }, h('span', {}, t('rpChainPending')), h('span', { className: 'rp-count' }, String(cards.length))),
              cards.map(item => rpItemCard(item, ctx)),
            ))
            const hasPlan = detail.launchPlan !== null && detail.launchPlan !== undefined
            parts.push(h('div', { key: 'plan' },
              hasPlan
                ? [h(LaunchCard, { key: 'launch', chain, detail, onAct: ctx.actRaw, busy: ctx.busy }), h(WaitingGroupsCard, { key: 'groups', chain, detail, onAct: ctx.actRaw, busy: ctx.busy })]
                : h('div', { className: 'rp-empty-ok', style: { border: 'none', padding: '8px 0' } }, h('span', {}, t('rpPlanningEmpty'))),
            ))
            return h(React.Fragment, null, ...parts)
          }

          const features = Array.isArray(detail.features) ? detail.features : []
          const current = features.find(feature => feature.passes !== true && holdOf(chain, feature.id) === null && (feature.assignedSessionId == null || feature.assignedSessionId === chain.currentSessionId))
            ?? features.find(feature => feature.passes !== true) ?? null
          const currentIndex = current === null ? -1 : features.indexOf(current)
          const next = (currentIndex >= 0 ? features.slice(currentIndex + 1) : features).filter(feature => feature.passes !== true).slice(0, 3)
          const sessions = Array.isArray(detail.sessions) ? detail.sessions : []
          const currentSession = sessions.find(session => session.sessionId === chain.currentSessionId) ?? null
          const head = detail.head ?? {}
          const headGoal = head.goal ?? null
          const pendingCommands = Array.isArray(detail.commands) ? detail.commands.filter(entry => entry.approved !== true && entry.deferred !== true) : []
          const commandWaiting = current !== null && pendingCommands.some(entry => (entry.features ?? []).includes(current.id))
          const review = chain.review ?? null
          const afterReview = review !== null && (review.outcome === 'passed' || review.outcome === 'uncovered' || review.skipped === 'unavailable')
          let overlineKey = 'rpDoing'
          let titleText = current !== null ? current.title : t('rpDoingGeneric')
          let fid = current !== null ? current.id : null
          let verifyText = current !== null && typeof current.verify === 'string' ? current.verify : ''
          if (chain.status === 'done') { overlineKey = 'rpDeliveryState'; titleText = t(chain.review?.acceptedBy === 'human' ? 'rpDoneTitle' : 'rpDoneTitleNoHuman'); fid = null; verifyText = '' }
          else if (chain.status === 'awaiting_acceptance') { overlineKey = 'rpWaitAccept'; titleText = t('rpAwaitingTitle'); fid = null; verifyText = '' }
          else if (chain.status === 'reviewing') { overlineKey = 'rpReviewState'; titleText = afterReview ? t('rpReviewingFinal') : t('rpReviewTitleShort'); fid = null; verifyText = '' }
          else if (chain.status === 'paused') { overlineKey = 'rpPausedState'; titleText = chain.blocker?.action || chain.pauseReason || chain.lastError || t('rpPausedSentence'); fid = null; verifyText = '' }
          else if (chain.status === 'failed') { overlineKey = 'rpFailedState'; titleText = errorOf(chain) || t('rpFailedSentence'); fid = null; verifyText = '' }
          else if (chain.status === 'active' && cards.some(item => item.tier === 'act')) {
            const first = cards.find(item => item.tier === 'act')
            overlineKey = 'rpNeedYouOverline'; titleText = first?.summary || t('rpNeedYou'); fid = null; verifyText = ''
          }
          else if (chain.finishing === true) { overlineKey = 'rpReviewState'; titleText = t('rpReviewingFinal'); fid = null; verifyText = '' }
          const report = detail.continuity?.next || (current?.notes && typeof current.notes === 'string' ? current.notes : '') || ''
          const finishProgress = detail.finishProgress ?? chain.finishProgress ?? null
          const nextPills = (feature) => {
            if (rpPartialPending(feature)) return rpPill(t('rpPillPendingAccept'), 'amber')
            const attempts = feature.attempts ?? null
            if (attempts !== null && (attempts.reviews ?? 0) > 0) return rpPill(t('rpPillReturned').replace('{n}', String(attempts.reviews)), 'red')
            if (attempts !== null && attempts.hold === 'replan') return rpPill(t('attemptsReplan'), 'red')
            if (attempts !== null && attempts.hold === 'ask') return rpPill(t('attemptsAsk'), 'red')
            if (holdOf(chain, feature.id) !== null) return rpPill(t('holdShort'), 'gray')
            return null
          }
          const verifyState = current === null ? null
            : commandWaiting ? rpPill(t('rpAwaitApproveShort'), 'amber')
            : current.verification && typeof current.verification === 'object'
              ? rpPill(current.verification.exitCode === 0 ? t('verifiedByPlugin') : t('verifyFailed'), current.verification.exitCode === 0 ? 'green' : 'red')
            : current.passes === true ? rpPill(t('rpPassedShort'), 'green') : rpPill(t('rpNotVerified'), 'gray')
          const machineWait = chain.status === 'done' || chain.status === 'failed' ? null : rpMachineWaitText(ctx.machine)
          const nowRunning = overlineKey === 'rpDoing' || overlineKey === 'rpReviewState'
          const nowCard = h('div', { className: `rp-card rp-now-card${nowRunning ? ' rp-running' : ''}` },
            h('div', { className: 'rp-now-grid' },
              h('div', { className: 'rp-now-main' },
                h('div', { className: 'rp-overline' }, t(overlineKey)),
                h('div', { className: 'rp-now-title' }, fid !== null ? h('span', { className: 'rp-fid' }, fid) : null, titleText),
                verifyText !== '' || verifyState !== null
                  ? h('div', { className: 'rp-now-verify' }, h('span', {}, t('rpVerifyWay')), verifyText !== '' ? h('code', {}, verifyText) : null, verifyState)
                  : null,
                report !== '' ? h('div', { className: 'rp-now-report' }, report) : null,
                finishProgress !== null && (chain.status === 'reviewing' || chain.finishing === true)
                  ? h('div', { className: 'rp-now-report' }, `${finishProgress.done ?? '?'} / ${finishProgress.total ?? '?'}${rpDirectories(finishProgress)}${finishProgress.command ? ` · ${finishProgress.command}` : ''}`)
                  : null,
                machineWait !== null ? h('div', { className: 'rp-now-report' }, machineWait) : null,
              ),
              h('div', { className: 'rp-now-side' },
                h('div', { className: 'rp-overline' }, t('rpNext')),
                h('div', { className: 'rp-next-list' },
                  next.length === 0
                    ? [h('div', { key: 'none', className: 'rp-next-more' }, t('rpNoneNext')),
                      (chain.status === 'awaiting_acceptance' || (chain.status === 'active' && chain.featuresDone === chain.featuresTotal && (chain.featuresTotal ?? 0) > 0))
                        ? h('div', { key: 'accept', className: 'rp-next-item' }, rpLink(`${t('rpGoAcceptance')} ▸`, () => ctx.openTab('acceptance')))
                        : null]
                    : next.map(feature => h('div', { key: feature.id, className: 'rp-next-item' },
                      h('span', { className: 'rp-fid' }, feature.id), h('span', {}, feature.title), nextPills(feature))),
                ),
              ),
            ),
          )
          const trackText = chain.status === 'planned' ? ''
            : `${rpSessionsText(chain, sessions)} · ${t('rpHandoffsCount').replace('{n}', String(chain.handoffCount ?? 0))}`
          const notices = []
          const seenConflict = new Set()
          for (const conflict of Array.isArray(chain.conflicts) ? chain.conflicts : []) {
            if (seenConflict.has(conflict.chainId)) continue
            seenConflict.add(conflict.chainId)
            const paths = Array.isArray(conflict.paths) ? conflict.paths.join(', ') : ''
            notices.push(h('div', { key: `conflict:${conflict.chainId}`, className: 'rp-notice rp-amber' }, rpIcon('alert'),
              h('div', { className: 'rp-grow' }, h('strong', {}, t('rpConflictTitle')), `：${t('rpConflictWith').replace('{title}', conflict.title ?? conflict.chainId)}${paths ? ` · ${paths}` : ''}`),
              conflict.chainId ? rpLink(t('rpView'), () => ctx.openChain(conflict.chainId)) : null))
          }
          // L23: the source document changed after the baseline was made (said only; it blocks nothing).
          const originChanged = detail.sourcesView?.originChanged
          if (typeof originChanged === 'string' && originChanged.length > 0) notices.push(h('div', { key: 'origin', className: 'rp-notice rp-amber' }, rpIcon('alert'), h('div', { className: 'rp-grow' }, t('sourcesOriginChanged').replace('{path}', originChanged))))
          for (const { session, open } of rpIdleWorkers(chain, detail)) {
            notices.push(h('div', { key: `idle:${session.sessionId}`, className: 'rp-notice rp-amber' }, rpIcon('clock'),
              h('div', { className: 'rp-grow' }, t('rpIdleWorker').replace('{id}', shortId(session.sessionId)).replace('{features}', open.map(feature => feature.id).join(', '))),
              rpContinueWorkerBtn(ctx, chain.chainId, session.sessionId)))
          }
          if (chain.mergeCheck != null) notices.push(h('div', { key: 'merge-check', className: `rp-notice${chain.mergeCheck.waiting == null ? '' : ' rp-amber'}` }, rpIcon('clock'), h('div', { className: 'rp-grow' }, mergeCheckText(chain.mergeCheck))))
          if ((chain.busyMinutes ?? 0) >= 10) notices.push(h('div', { key: 'busy', className: 'rp-notice rp-amber' }, rpIcon('clock'), h('div', { className: 'rp-grow' }, `${typeof chain.busy === 'string' ? `${chain.busy} · ` : ''}${t('busyStuck').replace('{n}', String(chain.busyMinutes))}`)))
          if (chain.stall != null) notices.push(h('div', { key: 'stall', className: 'rp-notice rp-amber' }, rpIcon('clock'), h('div', { className: 'rp-grow' }, t('stallNote').replace('{n}', String(chain.stall.minutes ?? '?')))))
          if (chain.jobs != null && (chain.jobs.running ?? 0) > 0) {
            notices.push(h('div', { key: 'jobs', className: 'rp-notice' }, rpIcon('clock'),
              h('div', { className: 'rp-grow' }, `${t('rpJobsSentence').replace('{n}', String(chain.jobs.running))}${Array.isArray(chain.jobs.labels) && chain.jobs.labels.length > 0 ? `（${chain.jobs.labels.join(' · ')}）` : ''}`)))
          }
          if (errorOf(chain) !== null && !['paused', 'failed'].includes(chain.status)) notices.push(h('div', { key: 'error', className: 'rp-notice rp-red' }, rpIcon('alert'), h('div', { className: 'rp-grow' }, errorOf(chain))))
          if ((Array.isArray(detail.finishFlaky) ? detail.finishFlaky.length : 0) > 0) {
            notices.push(h('div', { key: 'flaky', className: 'rp-notice rp-amber' }, rpIcon('info'), h('div', { className: 'rp-grow' }, `${t('flakyTitle')}：${detail.finishFlaky.map(item => `${item.command}（${item.exitCode ?? '?'}）`).join('；')}`)))
          }
          if ((Array.isArray(detail.defects) ? detail.defects.length : 0) > 0) {
            notices.push(h('div', { key: 'defects', className: 'rp-notice rp-amber' }, rpIcon('info'), h('div', { className: 'rp-grow' }, `${t('defectsTitle')} · ${detail.defects.length}：${detail.defects.slice(-3).map(defect => `${defect.id}${defect.feature ? ` · ${defect.feature}` : ''} · ${String(defect.what ?? '').slice(0, 120)}`).join('；')}`)))
          }
          const continuityCard = (detail.continuity !== null && detail.continuity !== undefined) || (detail.evidenceGaps !== null && detail.evidenceGaps !== undefined)
            ? h('div', { className: 'rp-card rp-compat rp-continuity' }, h(ContinuityCard, { detail }))
            : null
          const chainEndedAt = typeof chain.finishedAt === 'string' && chain.finishedAt.length > 0
            ? chain.finishedAt
            : (chain.status === 'done' || chain.status === 'failed') ? chain.updatedAt : null
          const chainElapsed = typeof chain.createdAt === 'string'
            ? elapsedText(chain.createdAt, chainEndedAt ?? undefined)
            : ''
          const estimateAt = estimateAtOf(chain, detail)
          const factsCard = h('div', { className: 'rp-card rp-compat rp-facts-card' },
            h('dl', { className: 'relay-facts' },
              h('dt', {}, t('workspace')),
              h('dd', {},
                h('span', { className: 'relay-mono', title: chain.cwd }, chain.cwd ?? '—'),
                typeof chain.cwd === 'string' && chain.cwd.length > 0 ? h(CopyButton, { text: chain.cwd }, t('copy')) : null),
              h('dt', {}, t('createdAt')),
              h('dd', {}, typeof chain.createdAt === 'string' ? stamp(chain.createdAt) : '—'),
              h('dt', {}, t('rpChainEndedAt')),
              h('dd', {}, chainEndedAt !== null ? stamp(chainEndedAt) : t('rpInProgress')),
              h('dt', {}, chainEndedAt !== null ? t('rpElapsed') : t('rpChainElapsed')),
              h('dd', {}, chainElapsed || '—'),
              estimateAt === null ? null : h('dt', {}, t('rpEstimateFinish')),
              estimateAt === null ? null : h('dd', { title: t('rpEstimateHint') }, h('span', {}, stamp(estimateAt)), h('span', { className: 'relay-tag' }, untilText(estimateAt))),
              h('dt', {}, t('currentSession')),
              h('dd', {},
                currentSession === null
                  ? h('span', { className: 'relay-tag' }, t('none'))
                  : h(React.Fragment, {},
                    h('span', { className: 'relay-mono', title: currentSession.sessionId }, shortId(currentSession.sessionId)),
                    h(StatePill, { session: currentSession }),
                    h('button', { type: 'button', className: 'relay-btn is-small', onClick: () => ctx.openSession(currentSession.sessionId) }, t('open')))),
              headGoal === null ? null : h('dt', {}, t('goalRow')),
              headGoal === null ? null : h('dd', {},
                h(GoalPills, { goal: headGoal, held: head.goalHeld === true, pausedByRelay: head.goalPausedByRelay === true }),
                h('span', { className: 'relay-tag' }, t('goalBudget'))),
              headGoal === null || typeof headGoal.blockedMessage !== 'string' || headGoal.blockedMessage.length === 0
                ? null
                : h('dd', { className: 'relay-facts-note' }, h('div', { className: 'relay-text' }, headGoal.blockedMessage)),
              h('dt', {}, t('updatedAt')),
              h('dd', {},
                h('span', { title: chain.updatedAt }, ago(chain.updatedAt) || stamp(chain.updatedAt) || '—'),
                typeof chain.createdAt === 'string'
                  ? h('span', { className: 'relay-tag', title: chain.createdAt }, `${t('createdAt')} ${ago(chain.createdAt)}`)
                  : null),
            ),
          )
          return h(React.Fragment, null,
            cards.length > 0 ? h('div', { className: 'rp-section' },
              h('div', { className: 'rp-section-title' }, h('span', {}, t('rpChainPending')), h('span', { className: 'rp-count' }, String(cards.length)), h('span', { className: 'rp-aside' }, t('rpChainPendingAside'))),
              cards.map(item => rpItemCard(item, ctx)),
            ) : null,
            rpProgressCard(chain, detail, ctx),
            h('div', { className: 'rp-section-title' }, h('span', {}, t('rpNowTitle'))),
            nowCard,
            h('div', { className: 'rp-section-title' }, h('span', {}, t('rpTrackTitle'))),
            h('div', { className: 'rp-card rp-track-card' },
              h('div', { className: 'rp-track-main' }, h('span', { className: `rp-track-dot${chain.status === 'paused' ? ' rp-pause' : ''}` }), trackText),
              rpLink(`${t('rpViewTrack')} ▸`, () => ctx.openRecords('sessions'), 'rp-track-more'),
            ),
            (chain.mode === 'cluster' && Array.isArray(detail.launchPlan?.results) && detail.launchPlan.results.length > 0)
              ? h('div', { className: 'rp-section' },
                h('div', { className: 'rp-section-title' }, h('span', {}, t('rpParallelGroups'))),
                h(WaitingGroupsCard, { chain, detail, onAct: ctx.actRaw, busy: ctx.busy }),
              )
              : null,
            h(QueueCard, { chain, onAct: ctx.actRaw, busy: ctx.busy }),
            continuityCard,
            factsCard,
            notices.length > 0 ? h('div', { className: 'rp-section' },
              h('div', { className: 'rp-section-title' }, h('span', {}, t('rpRisks'))),
              notices,
            ) : null,
          )
        }

        /* ───────── features tab ───────── */
        const RP_FILTERS = [
          { id: 'all', key: 'rpFilterAll' },
          { id: 'open', key: 'rpFilterOpen' },
          { id: 'partial', key: 'rpFilterPending' },
          { id: 'watch', key: 'rpFilterWatch' },
          { id: 'done', key: 'rpFilterPass' },
        ]

        /** Features that need attention: failures, send-backs, replans, running reviews or text-only proofs. */
        function rpFeatureNeedsWatch(feature) {
          if (feature.passes === true) return false
          const attempts = feature.attempts ?? null
          if (feature.reviewPending === true || feature.verifyTextOnly === true) return true
          if (feature.reviewEvidence !== undefined && feature.reviewEvidence !== null) return true
          return attempts !== null && ((attempts.reviews ?? 0) > 0 || (attempts.verifies ?? 0) > 0 || attempts.hold !== undefined && attempts.hold !== null)
        }

        function rpFeatureMatches(feature, filter, search) {
          const needle = String(search ?? '').trim().toLowerCase()
          if (needle.length > 0 && !`${feature.id} ${feature.title ?? ''}`.toLowerCase().includes(needle)) return false
          if (filter === 'open') return feature.passes !== true
          if (filter === 'partial') return rpPartialPending(feature)
          if (filter === 'watch') return rpFeatureNeedsWatch(feature)
          if (filter === 'done') return feature.passes === true
          return true
        }

        function rpFeatureCounts(features) {
          return {
            all: features.length,
            open: features.filter(feature => feature.passes !== true).length,
            partial: features.filter(rpPartialPending).length,
            watch: features.filter(rpFeatureNeedsWatch).length,
            done: features.filter(feature => feature.passes === true).length,
          }
        }

        function rpFeaturesTab(ctx, chain, detail) {
          const features = Array.isArray(detail.features) ? detail.features : []
          const counts = rpFeatureCounts(features)
          const estimate = detail.estimate && typeof detail.estimate === 'object' ? detail.estimate : null
          const featureEstimates = estimate?.features && typeof estimate.features === 'object' ? estimate.features : {}
          const estimateOn = estimateAtOf(chain, detail) !== null
          const pendingCommandIds = new Set((Array.isArray(detail.commands) ? detail.commands : [])
            .filter(entry => entry.approved !== true && entry.deferred !== true)
            .flatMap(entry => Array.isArray(entry.features) ? entry.features : []))
          const caps = rpCaps(chain, detail)
          return h(React.Fragment, null,
            h('div', { className: 'rp-filter-bar' },
              h('div', { className: 'rp-filters', role: 'tablist' },
                RP_FILTERS.map(def => h('button', {
                  key: def.id, type: 'button', role: 'tab',
                  'aria-selected': ctx.featureFilter === def.id ? 'true' : 'false',
                  className: `rp-filter-chip${ctx.featureFilter === def.id ? ' rp-active' : ''}`,
                  onClick: () => ctx.setFilter(def.id),
                }, t(def.key), h('span', { className: 'rp-n' }, String(counts[def.id])))),
              ),
              h('label', { className: 'rp-search-box' }, rpIcon('search', 'sm'),
                h('input', {
                  type: 'search', value: ctx.featureSearch, placeholder: t('rpSearchFeatures'), 'aria-label': t('rpSearchFeatures'),
                  onChange: event => ctx.setSearch(event.target.value),
                })),
            ),
            features.length === 0
              ? h('div', { className: 'rp-empty-ok', style: { marginTop: '12px' } }, rpIcon('info'), h('span', {}, t('rpNoFeatures')))
              : (() => {
                const shown = features.filter(feature => rpFeatureMatches(feature, ctx.featureFilter, ctx.featureSearch))
                if (shown.length === 0) return h('div', { className: 'rp-empty-ok', style: { marginTop: '12px' } }, h('span', {}, t('filterEmpty')))
                return h('div', { className: 'rp-fcard' }, shown.map(feature => {
                  let key = rpFeatureKey(feature)
                  if (key === 'todo' && pendingCommandIds.has(feature.id)) key = 'wait'
                  const partial = typeof feature.coverage === 'string' && feature.coverage !== 'full'
                  const accepted = coverageAccepted(feature)
                  const attempts = feature.attempts ?? null
                  let note = ''
                  let noteCls = ''
                  if (feature.passes === true && partial) {
                    note = !accepted ? t('rpNotePendingAccept') : feature.acceptedBy === 'review' ? t('acceptedByReview') : t('rpNoteAccepted')
                    noteCls = accepted ? 'green' : 'amber'
                  } else if (feature.passes !== true) {
                    if (attempts !== null && (attempts.reviews ?? 0) > 0) { note = t('rpPillReturned').replace('{n}', String(attempts.reviews)); noteCls = 'red' }
                    else if (attempts !== null && (attempts.verifies ?? 0) > 0) { note = t('rpPillVerifyFailed').replace('{n}', String(attempts.verifies)); noteCls = 'red' }
                    else if (attempts !== null && attempts.hold === 'replan') { note = t('attemptsReplan'); noteCls = 'red' }
                    else if (attempts !== null && attempts.hold === 'ask') { note = t('attemptsAsk'); noteCls = 'red' }
                    else if (holdOf(chain, feature.id) !== null) note = holdText(holdOf(chain, feature.id))
                    else if (feature.reviewPending === true) { note = t('rpNoteReviewing'); noteCls = 'blue' }
                    else if (feature.reviewEvidence !== undefined && feature.reviewEvidence !== null) { note = t('rpNoteReviewing'); noteCls = 'blue' }
                    else if (feature.verifyTextOnly === true) { note = t('rpTextOnlyVerify'); noteCls = 'red' }
                    else if (pendingCommandIds.has(feature.id)) { note = t('rpAwaitApproveShort'); noteCls = 'amber' }
                  }
                  const cov = !partial ? (feature.coverage === 'full' ? rpPill(label('coverage', 'full'), 'green') : null) : rpPill(label('coverage', feature.coverage), 'amber')
                  const iconName = key === 'pass' || key === 'partial' ? 'check' : key === 'wait' || key === 'run' ? 'clock' : key === 'attn' ? 'alert' : 'circle'
                  const doneAt = feature.passes === true && typeof feature.completedAt === 'string' ? feature.completedAt : null
                  const projected = doneAt === null && estimateOn ? featureEstimates[feature.id] : null
                  const projectedAt = projected && typeof projected.finishAt === 'string' && projected.finishAt.length > 0 ? projected.finishAt : null
                  return h('div', { key: feature.id, className: 'rp-frow-wrap' },
                    h('button', { type: 'button', className: 'rp-frow', onClick: () => ctx.setDrawer({ chainId: chain.chainId, featureId: feature.id }) },
                      h('span', { className: `rp-fi rp-${key === 'partial' ? 'pass' : key === 'wait' ? 'wait' : key}` }, rpIcon(iconName)),
                      h('span', { className: 'rp-fid-cell' }, feature.id),
                      h('span', { className: 'rp-ftitle' }, feature.title ?? ''),
                      h('span', { className: 'rp-fcoverage' }, cov),
                      h('span', { className: `rp-fnote${noteCls ? ` rp-${noteCls}` : ''}` }, note),
                      h('span', {
                        className: 'rp-ftime',
                        title: doneAt !== null ? `${t('rpFinishedAt')} ${stamp(doneAt)}` : projectedAt === null ? undefined : `${t('rpFeatureEstimate')} ${stamp(projectedAt)}${projected?.overdue === true ? ` · ${t('rpEstimateOverdue')}` : ''} · ${t('rpEstimateHint')}`,
                      }, doneAt !== null ? `${t('rpFinishedShort')} ${clock(doneAt)}` : projectedAt === null ? '' : estimateShortText(projectedAt)),
                      h('span', { className: 'rp-fowner' }, feature.assignedSessionId ? shortId(feature.assignedSessionId) : ''),
                      h('span', { className: 'rp-fchevron' }, rpIcon('chevR', 'sm')),
                    ),
                    feature.passes === true && partial && !accepted
                      ? h('button', { type: 'button', className: 'rp-btn rp-btn-secondary rp-btn-sm rp-finline-accept', disabled: ctx.busy || caps.coverageEditable !== true, title: caps.coverageEditable === true ? undefined : t(chain?.tamper != null ? 'rpBlockedTamper' : 'rpCoverageLocked'), onClick: () => { void ctx.act('relay/acceptCoverage', { chainId: chain.chainId, featureId: feature.id, accepted: true }) } }, t('acceptCoverage'))
                      : null,
                  )
                }))
              })(),
            h('div', { className: 'rp-feature-foot' },
              h('span', {}, t('rpFeaturesFoot')),
              h('span', {}, `${t('rpItemsCount').replace('{n}', String(features.length))} · ${t('rpPassedCount').replace('{n}', String(counts.done))}`)),
          )
        }

        /* ───────── records tab ───────── */
        const RP_RECORD_DOCS = {
          progress: { name: 'progress', file: 'PROGRESS.md', label: 'rpRecProgress', empty: 'rpRecEmptyProgress' },
          handoff: { name: 'handoff', file: 'HANDOFF.md', label: 'rpRecHandoff', empty: 'rpRecEmptyHandoff' },
          history: { name: 'history', file: 'history.md', label: 'rpRecHistory', empty: 'rpRecEmptyHistory' },
          plan: { name: 'plan', file: 'PLAN.md', label: 'rpRecPlan', empty: 'rpRecEmptyPlan' },
          spec: { name: 'spec', file: 'SPEC.md', label: 'rpRecSpec', empty: 'rpRecEmptySpec' },
          decisions: { name: 'decisions', file: 'decisions.md', label: 'rpRecDecisions', empty: 'rpRecEmptyDecisions' },
          traps: { name: 'traps', file: 'traps.md', label: 'rpRecTraps', empty: 'rpRecEmptyTraps' },
        }

        const RP_RECORD_HITS = {
          'PROGRESS.md': { page: 'progress', label: 'rpRecProgress' },
          'HANDOFF.md': { page: 'handoff', label: 'rpRecHandoff' },
          'history.md': { page: 'history', label: 'rpRecHistory' },
          'PLAN.md': { page: 'plan', label: 'rpRecPlan' },
          'SPEC.md': { page: 'spec', label: 'rpRecSpec' },
          'decisions.md': { page: 'decisions', label: 'rpRecDecisions' },
          'traps.md': { page: 'traps', label: 'rpRecTraps' },
          'features.json': { tab: 'features', label: 'rpFeatures' },
          'audit.jsonl': { page: 'audit', label: 'rpRecAudit' },
        }

        /** Inline markdown (code spans, bold, emphasis, http links) rendered as React nodes, never HTML. */
        function rpInline(text) {
          const nodes = []
          let rest = String(text ?? '')
          let index = 0
          while (rest.length > 0) {
            const match = rest.match(/(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\[[^\]\n]+\]\([^)\s]+\)|\*[^*\s\n][^*\n]*\*)/)
            if (match === null) {
              nodes.push(rest)
              break
            }
            if (match.index > 0) {
              nodes.push(rest.slice(0, match.index))
              rest = rest.slice(match.index)
              continue
            }
            const token = match[0]
            if (token.startsWith('`')) nodes.push(h('code', { key: `c${index++}` }, token.slice(1, -1)))
            else if (token.startsWith('**') || token.startsWith('__')) nodes.push(h('strong', { key: `b${index++}` }, token.slice(2, -2)))
            else if (token.startsWith('[')) {
              const link = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/)
              if (link !== null && /^https?:\/\//i.test(link[2])) nodes.push(h('a', { key: `a${index++}`, href: link[2], target: '_blank', rel: 'noreferrer' }, link[1]))
              else nodes.push(token)
            } else nodes.push(h('em', { key: `i${index++}` }, token.slice(1, -1)))
            rest = rest.slice(token.length)
          }
          return nodes
        }

        /** A compact read-only markdown reader for the truth-source documents. */
        function rpMarkdown(source) {
          const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n')
          const blocks = []
          let i = 0
          let key = 0
          const startsBlock = line => /^\s*(```|#{1,6}\s|[-*+]\s+|\d+[.)]\s+|>)/.test(line)
          while (i < lines.length) {
            const line = lines[i]
            if (/^\s*$/.test(line)) { i += 1; continue }
            if (/^\s*```/.test(line)) {
              const lang = line.trim().slice(3).trim()
              const body = []
              i += 1
              while (i < lines.length && !/^\s*```/.test(lines[i])) { body.push(lines[i]); i += 1 }
              if (i < lines.length) i += 1
              blocks.push(h('pre', { key: `pre${key++}` }, h('code', lang.length > 0 ? { className: `language-${lang}` } : null, body.join('\n'))))
              continue
            }
            const heading = line.match(/^(#{1,6})\s+(.*)$/)
            if (heading !== null) {
              const Tag = `h${Math.min(heading[1].length, 4)}`
              blocks.push(h(Tag, { key: `h${key++}` }, ...rpInline(heading[2])))
              i += 1
              continue
            }
            if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
              blocks.push(h('hr', { key: `hr${key++}` }))
              i += 1
              continue
            }
            if (/^\s*>/.test(line)) {
              const quote = []
              while (i < lines.length && /^\s*>/.test(lines[i])) { quote.push(lines[i].replace(/^\s*>\s?/, '')); i += 1 }
              blocks.push(h('blockquote', { key: `q${key++}` }, ...rpMarkdown(quote.join('\n'))))
              continue
            }
            if (/^\s*[-*+]\s+/.test(line)) {
              const items = []
              while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
                let item = lines[i].replace(/^\s*[-*+]\s+/, '')
                i += 1
                while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*[-*+]\s+/.test(lines[i])) { item += ` ${lines[i].trim()}`; i += 1 }
                items.push(h('li', { key: `li${key++}` }, ...rpInline(item)))
              }
              blocks.push(h('ul', { key: `ul${key++}` }, ...items))
              continue
            }
            if (/^\s*\d+[.)]\s+/.test(line)) {
              const items = []
              while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
                let item = lines[i].replace(/^\s*\d+[.)]\s+/, '')
                i += 1
                while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*\d+[.)]\s+/.test(lines[i])) { item += ` ${lines[i].trim()}`; i += 1 }
                items.push(h('li', { key: `li${key++}` }, ...rpInline(item)))
              }
              blocks.push(h('ol', { key: `ol${key++}` }, ...items))
              continue
            }
            const paragraph = [line]
            i += 1
            while (i < lines.length && !/^\s*$/.test(lines[i]) && !startsBlock(lines[i])) { paragraph.push(lines[i].trim()); i += 1 }
            blocks.push(h('p', { key: `p${key++}` }, ...rpInline(paragraph.join(' '))))
          }
          return blocks
        }

        /** Copy the truth-source directory without leaving the records page. */
        function RpCopyPath({ text, labelKey = 'rpCopyPath' }) {
          const [copied, setCopied] = useState(false)
          const timerRef = useRef(null)
          const aliveRef = useRef(true)
          // F16/F25: the reset timer and the clipboard callback go with the component: a promise that resolves
          // after unmount neither sets state nor schedules a fresh timer.
          useEffect(() => {
            aliveRef.current = true
            return () => {
              aliveRef.current = false
              if (timerRef.current !== null) clearTimeout(timerRef.current)
              timerRef.current = null
            }
          }, [timerRef])
          const copy = () => {
            try {
              void Promise.resolve(navigator.clipboard?.writeText(text))
                .then(() => {
                  if (!aliveRef.current) return
                  setCopied(true)
                  if (timerRef.current !== null) clearTimeout(timerRef.current)
                  timerRef.current = setTimeout(() => { timerRef.current = null; if (aliveRef.current) setCopied(false) }, 1600)
                })
                .catch(() => undefined)
            } catch { /* clipboard unavailable */ }
          }
          return h('button', { type: 'button', className: 'rp-btn rp-btn-secondary rp-btn-sm rp-copy-path', title: text, onClick: copy },
            rpIcon(copied ? 'check' : 'doc', 'sm'), copied ? t('rpCopied') : t(labelKey))
        }

        function rpMarkdownDoc({ docId, chainId, detail, text, truncated, error }) {
          const def = RP_RECORD_DOCS[docId] ?? RP_RECORD_DOCS.progress
          const freshness = def.name === 'handoff' ? detail.handoffFreshness ?? null : null
          const body = error !== null
            ? h('div', { className: 'rp-notice rp-red' }, rpIcon('alert', 'sm'), h('span', {}, `${t('failed')}: ${error}`))
            : text === undefined
              ? h('div', { className: 'rp-rec-empty' }, t('loading'))
              : text.trim().length === 0
                ? h('div', { className: 'rp-rec-empty' }, t(def.empty))
                : h('div', { className: 'rp-md' }, ...rpMarkdown(text))
          return h('div', { className: 'rp-doc-card' },
            h('div', { className: 'rp-doc-head' },
              h('h2', {}, t(def.label)),
              h('span', { className: 'rp-doc-file' }, def.file),
              typeof detail.truthDir === 'string' && detail.truthDir.length > 0
                ? h('div', { className: 'rp-doc-meta' },
                  h('span', { className: 'rp-doc-path', title: detail.truthDir }, detail.truthDir),
                  h(RpCopyPath, { text: detail.truthDir }))
                : null,
            ),
            freshness !== null && freshness.fresh === false
              ? h('div', { className: 'rp-notice rp-amber', style: { marginBottom: '10px' } }, rpIcon('alert', 'sm'), h('span', {}, freshness.reason === 'missing' ? t('handoffMissing') : t('handoffStale')))
              : null,
            truncated === true ? h('div', { className: 'rp-notice rp-amber', style: { marginBottom: '10px' } }, rpIcon('info', 'sm'), h('span', {}, t('docTruncated'))) : null,
            body,
          )
        }

        /** One truth-source document as its own read-only page. */
        function RpRecordDocPage({ chainId, detail, docId }) {
          const def = RP_RECORD_DOCS[docId] ?? RP_RECORD_DOCS.progress
          const updatedAt = detail.chain?.updatedAt ?? ''
          const [fetched, setFetched] = useState(() => docCache.get(`${chainId}:${def.name}`) ?? null)
          const [error, setError] = useState(null)
          useEffect(() => {
            let live = true
            setError(null)
            setFetched(docCache.get(`${chainId}:${def.name}`) ?? null)
            call('relay/chainDoc', { chainId, name: def.name })
              .then((value) => {
                if (!live) return
                const next = { text: typeof value?.text === 'string' ? value.text : '', truncated: value?.truncated === true }
                docCache.set(`${chainId}:${def.name}`, next)
                setFetched(next)
              })
              .catch((failure) => { if (live) setError(messageOf(failure)) })
            return () => { live = false }
          }, [chainId, def.name, updatedAt])
          return rpMarkdownDoc({ docId, chainId, detail, text: fetched?.text, truncated: fetched?.truncated === true, error })
        }

        /** Standing rulings: the one editable entry under Plan & decisions. */
        function RpRecordRulingsPage({ ctx, chain, detail }) {
          const current = typeof detail.standingRulings?.text === 'string' ? detail.standingRulings.text : ''
          const [text, setText] = useState(current)
          const [note, setNote] = useState(null)
          useEffect(() => { setText(current) }, [current])
          const trimmed = text.trim()
          const dirty = trimmed !== current.trim()
          const submit = async (event) => {
            event.preventDefault()
            if (ctx.busy || !dirty) return
            setNote(null)
            const result = await ctx.act('relay/setStandingRulings', { chainId: chain.chainId, text: trimmed, seen: JSON.stringify(detail.standingRulings ?? null) })
            setNote(result?.ok ? { tone: 'ok', text: t('rpRecRulingsSaved') } : { tone: 'err', text: result?.failure ?? t('failed') })
          }
          return h('div', { className: 'rp-doc-card' },
            h('div', { className: 'rp-doc-head' }, h('h2', {}, t('rpRecRulings')), h('span', { className: 'rp-doc-file' }, t('rpRecRulingsCurrent'))),
            h('p', { className: 'rp-hint', style: { marginBottom: '10px' } }, t('rpRecRulingsNote')),
            typeof detail.standingRulings?.at === 'string' && detail.standingRulings.at.length > 0
              ? h('div', { className: 'rp-hint', style: { marginBottom: '6px' } }, t('rpRecRulingsUpdatedAt').replace('{time}', stamp(detail.standingRulings.at)))
              : null,
            current.trim().length === 0 ? h('div', { className: 'rp-rec-empty', style: { padding: '8px 0 14px', textAlign: 'left' } }, t('rpRecRulingsNone')) : null,
            h('form', { className: 'rp-rulings-form', onSubmit: submit },
              h('textarea', {
                className: 'rp-textarea rp-rulings-input',
                value: text,
                maxLength: 4000,
                placeholder: t('rpRecRulingsPlaceholder'),
                'aria-label': t('rpRecRulingsPlaceholder'),
                onChange: (event) => { setText(event.target.value); setNote(null) },
              }),
              h('div', { className: 'rp-rulings-foot' },
                h('span', { className: 'rp-hint' }, t('rpRecRulingsCount').replace('{n}', String(text.length))),
                note === null ? null : h('span', { className: `rp-rulings-note rp-${note.tone}` }, note.text),
                h('span', { className: 'rp-spacer' }),
                h('button', { type: 'submit', className: 'rp-btn rp-btn-primary', disabled: ctx.busy || !dirty }, t('rpRecRulingsSave')),
              ),
            ),
          )
        }

        /** Who did it, in the reader's words; session actors resolve to their role when known. */
        function rpAuditActor(actor, sessions) {
          if (typeof actor !== 'string' || actor.length === 0) return ''
          if (actor === 'human') return t('rpActorHuman')
          if (actor === 'system') return t('rpActorSystem')
          if (actor === 'host') return t('rpActorHost')
          if (/^session-/.test(actor)) {
            const found = (Array.isArray(sessions) ? sessions : []).find(session => session.sessionId === actor)
            const role = found ? label('role', found.role) : ''
            return role.length > 0 ? `${role} ${shortId(actor)}` : `${t('rpActorSession')} ${shortId(actor)}`
          }
          return actor
        }

        const rpAuditRecordsCache = new Map()

        /** The audit log as a timeline: plain-language event, expandable raw record, type filter and paging. */
        function RpRecordAuditPage({ chainId, detail }) {
          const cached = rpAuditRecordsCache.get(chainId) ?? null
          const [limit, setLimit] = useState(cached?.limit ?? 100)
          const [records, setRecords] = useState(cached?.records ?? null)
          const [error, setError] = useState(null)
          const [filter, setFilter] = useState('all')
          const [loadingMore, setLoadingMore] = useState(false)
          useEffect(() => {
            let live = true
            setError(null)
            const load = () => rpRead('relay/chainAudit', { chainId, limit })
              .then((value) => {
                if (!live) return
                const next = Array.isArray(value) ? value : []
                rpAuditRecordsCache.set(chainId, { records: next, limit })
                setRecords(next)
                setError(null)
                setLoadingMore(false)
              })
              .catch((failure) => { if (live) { setError(messageOf(failure)); setLoadingMore(false) } })
            const stop = rpSubscribe(load, 15_000)
            return () => { live = false; stop() }
          }, [chainId, limit])
          const all = records === null ? [] : records.slice().reverse()
          const isKey = record => auditTone(record.kind, record.detail) === 'is-key'
          const isIssue = record => ['is-error', 'is-warn'].includes(auditTone(record.kind, record.detail))
          const rows = all.filter(record => (filter === 'all' ? true : filter === 'key' ? isKey(record) : isIssue(record)))
          const options = [
            { id: 'all', label: t('rpRecAuditAll'), count: all.length },
            { id: 'key', label: t('rpRecAuditKey'), count: all.filter(isKey).length },
            { id: 'issues', label: t('rpRecAuditIssues'), count: all.filter(isIssue).length },
          ]
          const hasMore = records !== null && records.length >= limit && limit < 500
          const body = error !== null
            ? h('div', { className: 'rp-notice rp-red' }, rpIcon('alert', 'sm'), h('span', {}, `${t('rpRecAuditFailed')}: ${error}`))
            : records === null
              ? h('div', { className: 'rp-rec-empty' }, t('rpRecAuditLoading'))
              : all.length === 0
                ? h('div', { className: 'rp-rec-empty' }, t('noAudit'))
                : rows.length === 0
                  ? h('div', { className: 'rp-rec-empty' }, t('rpRecAuditFilterEmpty'))
                  : h('ul', { className: 'rp-audit-list' }, rows.map((record, index) => h('li', {
                    key: `${record.at ?? ''}-${index}`,
                    className: `rp-audit-line ${auditTone(record.kind, record.detail)}`,
                  },
                    h('span', { className: 'rp-audit-time', title: stamp(record.at) }, clock(record.at)),
                    h('div', { className: 'rp-audit-text' },
                      h('div', { className: 'rp-audit-summary' },
                        h('strong', {}, rpAuditKind(record.kind)),
                        auditDetail(record).length > 0 ? h('span', {}, ` · ${auditDetail(record)}`) : null,
                      ),
                      h('details', { className: 'rp-audit-detail' },
                        h('summary', {}, t('rpRecAuditRaw')),
                        h('div', { className: 'rp-audit-raw' },
                          h('div', {}, `${t('rpRecAuditRawKind')}: ${String(record.kind ?? '')}`),
                          typeof record.actor === 'string' && record.actor.length > 0 ? h('div', {}, `actor: ${record.actor}`) : null,
                          record.detail === undefined || record.detail === null
                            ? h('div', {}, t('rpRecAuditNoDetail'))
                            : h('pre', { className: 'rp-audit-json' }, JSON.stringify(record.detail, null, 2)),
                        ),
                      ),
                    ),
                    h('span', { className: 'rp-audit-actor', title: typeof record.actor === 'string' ? record.actor : '' }, rpAuditActor(record.actor, detail.sessions)),
                  )))
          return h('div', { className: 'rp-doc-card' },
            h('div', { className: 'rp-doc-head' },
              h('h2', {}, t('rpRecAudit')),
              records === null ? null : h('span', { className: 'rp-doc-path' }, t('rpRecAuditCount').replace('{n}', String(records.length))),
            ),
            h('div', { className: 'rp-filter-bar rp-rec-filter-bar' },
              h('div', { className: 'rp-filters', role: 'group', 'aria-label': t('rpRecAudit') },
                options.map(option => h('button', {
                  key: option.id, type: 'button', className: `rp-filter-chip${filter === option.id ? ' rp-active' : ''}`,
                  'aria-pressed': filter === option.id, onClick: () => setFilter(option.id),
                }, option.label, h('span', { className: 'rp-n' }, String(option.count))))),
            ),
            body,
            records !== null && records.length > 0
              ? h('div', { className: 'rp-audit-foot' },
                h('span', { className: 'rp-hint' }, t('rpRecAuditShown').replace('{n}', String(records.length))),
                h('span', { className: 'rp-spacer' }),
                limit >= 500
                  ? h('span', { className: 'rp-hint' }, t('rpRecAuditMax').replace('{n}', String(records.length)))
                  : hasMore
                    ? h('button', { type: 'button', className: 'rp-btn rp-btn-secondary rp-btn-sm', disabled: loadingMore, onClick: () => { setLoadingMore(true); setLimit(value => Math.min(500, value + 100)) } }, loadingMore ? t('rpRecAuditLoadingMore') : t('rpRecAuditLoadMore'))
                    : h('span', { className: 'rp-hint' }, t('rpRecAuditNoMore')),
              )
              : null,
          )
        }

        /** Every session of the chain, reviewers included, with the process numbers kept out of the main pages. */
        function RpRecordSessionsPage({ ctx, chain, detail }) {
          const sessions = Array.isArray(detail.sessions) ? detail.sessions : []
          const idle = new Set(rpIdleWorkers(chain, detail).map(entry => entry.session.sessionId))
          return h('div', { className: 'rp-doc-card' },
            h('div', { className: 'rp-doc-head' },
              h('h2', {}, t('rpRecSessions')),
              h('span', { className: 'rp-doc-path' }, `${rpSessionsText(chain, sessions)} · ${t('rpHandoffsCount').replace('{n}', String(chain.handoffCount ?? 0))}`),
            ),
            sessions.length === 0
              ? h('div', { className: 'rp-rec-empty' }, t('rpNoSessions'))
              : h('div', { className: 'rp-session-list' }, sessions.map((session) => {
                const state = stateOf(session)
                const loaded = session.loaded !== false
                const goal = session.goal ?? (session.sessionId === chain.currentSessionId ? detail.head?.goal ?? null : null)
                const goalText = goal === null || goal === undefined
                  ? t('rpGoalNone')
                  : [label('goal', goal.phase) || String(goal.phase ?? ''), goal.roundsStarted !== undefined && goal.maxGoalRounds !== undefined ? t('rpGoalRounds').replace('{started}', String(goal.roundsStarted)).replace('{max}', String(goal.maxGoalRounds)) : ''].filter(part => part.length > 0).join(' · ')
                const retireText = state === 'retired' ? (label('reason', session.retireReason) || label('state', 'retired')) : t('rpSessionNotRetired')
                const tokens = kilo(session.pressureTokens)
                const windowSize = kilo(session.contextWindow)
                const usage = loaded && tokens !== '' && windowSize !== '' ? ` (${tokens}/${windowSize})` : ''
                const lasted = span(session.joinedAt, state === 'retired' ? session.retiredAt : undefined)
                const mix = session.contextBreakdown
                const mixText = value => (typeof value === 'number' && value > 0 ? kilo(value) || String(Math.round(value)) : '0')
                const mixLine = mix === null || mix === undefined
                  ? null
                  : t('contextMix').replace('{system}', mixText(mix.systemTokens)).replace('{tools}', mixText(mix.toolsTokens)).replace('{messages}', mixText(mix.messageTokens))
                const stats = [
                  [t('rpSessionGoal'), goalText],
                  [t('rpSessionContext'), loaded ? `${pct(session.pressureRatio)}%${usage}` : label('state', 'unloaded')],
                  [t('rpSessionPeak'), `${pct(session.peakRatio)}%`],
                  [t('rpSessionCompactions'), String(session.compactions ?? 0)],
                  [t('rpSessionDuration'), lasted.length > 0 ? lasted : '—'],
                  [t('rpSessionRetire'), retireText],
                ]
                return h('div', { key: session.sessionId, className: `rp-session-card${state === 'running' ? ' rp-session-running' : state === 'idle' ? ' rp-session-idle' : ''}` },
                  h('div', { className: 'rp-session-head' },
                    h('span', { className: 'rp-session-role' }, label('role', session.role) || t('rpActorSession')),
                state === null ? null : rpPill(label('state', state), state === 'running' ? 'blue' : 'gray'),
                    session.sessionId === chain.currentSessionId ? rpPill(t('rpSessionCurrent'), 'blue') : null,
                    h('span', { className: 'rp-session-id', title: session.sessionId }, shortId(session.sessionId)),
                    h('button', { type: 'button', className: 'rp-btn rp-btn-secondary rp-btn-sm rp-session-open', title: session.sessionId, onClick: () => ctx.openSession(session.sessionId) }, t('rpOpenSession')),
                    idle.has(session.sessionId) ? rpContinueWorkerBtn(ctx, chain.chainId, session.sessionId) : null,
                  ),
                  h('div', { className: 'rp-session-stats' }, stats.map(([name, value]) => h('div', { key: name, className: 'rp-session-stat' },
                    h('span', { className: 'rp-session-stat-k' }, name),
                    h('span', { className: 'rp-session-stat-v' }, value),
                  ))),
                  mixLine === null
                    ? null
                    : h('div', { className: 'rp-session-extra' }, h('span', {}, mixLine)),
                )
              })),
          )
        }

        /** Records tab shell: grouped directory on the left, global search and one page per entry on the right. */
        function RpRecordsView({ ctx, chain, detail }) {
          const known = ['progress', 'handoff', 'history', 'plan', 'spec', 'decisions', 'traps', 'rulings', 'audit', 'sessions']
          const active = known.includes(ctx.recordsSub) ? ctx.recordsSub : 'progress'
          const [query, setQuery] = useState('')
          const [hits, setHits] = useState(null)
          const [searchError, setSearchError] = useState(null)
          const [searching, setSearching] = useState(false)
          const ticket = useRef(0)
          useEffect(() => {
            ticket.current += 1
            setQuery('')
            setHits(null)
            setSearchError(null)
            setSearching(false)
          }, [chain.chainId])
          const runSearch = () => {
            const words = query.trim()
            setSearchError(null)
            if (words.length === 0) { setHits(null); return }
            const mine = ++ticket.current
            setSearching(true)
            call('relay/recall', { chainId: chain.chainId, query: words })
              .then((value) => {
                if (mine !== ticket.current) return
                const matches = Array.isArray(value?.matches) ? value.matches : []
                setHits({
                  total: typeof value?.total === 'number' ? value.total : matches.length,
                  returned: typeof value?.returned === 'number' ? value.returned : matches.length,
                  truncated: value?.truncated === true,
                  matches,
                })
                setSearching(false)
              })
              .catch((failure) => {
                if (mine !== ticket.current) return
                setSearchError(messageOf(failure))
                setSearching(false)
              })
          }
          const clearSearch = () => {
            ticket.current += 1
            setQuery('')
            setHits(null)
            setSearchError(null)
            setSearching(false)
          }
          const jumpToHit = (hit) => {
            const target = RP_RECORD_HITS[String(hit?.file ?? '')] ?? null
            setHits(null)
            if (target === null) return
            if (target.tab !== undefined) { ctx.openTab(target.tab); return }
            ctx.setRecordsSub(target.page)
          }
          const groups = [
            { id: 'progress', label: t('rpRecGroupProgress'), entries: [
              { id: 'progress', icon: 'chart', label: t('rpRecProgress') },
              { id: 'handoff', icon: 'handoff', label: t('rpRecHandoff') },
              { id: 'history', icon: 'history', label: t('rpRecHistory') },
            ] },
            { id: 'plan', label: t('rpRecGroupPlan'), entries: [
              { id: 'plan', icon: 'clipboard', label: t('rpRecPlan') },
              ...(detail.mode === 'cluster' ? [{ id: 'spec', icon: 'fileText', label: t('rpRecSpec') }] : []),
              { id: 'decisions', icon: 'flag', label: t('rpRecDecisions') },
              { id: 'traps', icon: 'alert', label: t('rpRecTraps') },
              { id: 'rulings', icon: 'shield', label: t('rpRecRulings') },
            ] },
            { id: 'audit', label: t('rpRecGroupAudit'), entries: [{ id: 'audit', icon: 'log', label: t('rpRecAudit') }] },
            { id: 'sessions', label: t('rpRecGroupSessions'), entries: [{ id: 'sessions', icon: 'chat', label: t('rpRecSessions') }] },
          ]
          let content = null
          if (searchError !== null) {
            content = h('div', { className: 'rp-doc-card' }, h('div', { className: 'rp-notice rp-red' }, rpIcon('alert', 'sm'), h('span', {}, `${t('rpRecSearchFailed')}: ${searchError}`)))
          } else if (hits !== null) {
            content = h('div', { className: 'rp-doc-card rp-search-results' },
              h('div', { className: 'rp-doc-head' },
                h('h2', {}, t('rpRecSearchResults')),
                h('span', { className: 'rp-doc-path' }, t('rpRecSearchCount').replace('{n}', String(hits.total))),
              ),
              hits.truncated ? h('div', { className: 'rp-notice rp-amber' }, rpIcon('info', 'sm'), h('span', {}, t('rpRecSearchTruncated').replace('{n}', String(hits.matches.length)))) : null,
              h('p', { className: 'rp-hint', style: { margin: '4px 0 10px' } }, `${t('rpRecSearchShown').replace('{returned}', String(hits.returned)).replace('{total}', String(hits.total))} · ${t('rpRecSearchHint')}`),
              hits.matches.length === 0
                ? h('div', { className: 'rp-rec-empty' }, t('rpRecSearchNone'))
                : h('ul', { className: 'rp-rec-hits' }, hits.matches.map((hit, index) => {
                  const file = String(hit?.file ?? '')
                  const target = RP_RECORD_HITS[file] ?? null
                  const source = target === null ? file : t(target.label)
                  return h('li', { key: `${file}:${hit?.line ?? ''}:${index}`, className: 'rp-hit-li' },
                    h('button', { type: 'button', className: 'rp-hit', onClick: () => jumpToHit(hit) },
                      h('span', { className: 'rp-hit-where' },
                        h('span', { className: 'rp-pill rp-gray' }, source),
                        h('span', {}, typeof hit?.line === 'number' ? `${file}:${hit.line}` : file)),
                      h('span', { className: 'rp-hit-text' }, String(hit?.text ?? '')),
                    ))
                })),
            )
          } else if (RP_RECORD_DOCS[active] !== undefined) {
            content = h(RpRecordDocPage, { key: `${chain.chainId}:${active}`, chainId: chain.chainId, detail, docId: active })
          } else if (active === 'rulings') {
            content = h(RpRecordRulingsPage, { key: chain.chainId, ctx, chain, detail })
          } else if (active === 'audit') {
            content = h(RpRecordAuditPage, { key: `${chain.chainId}:audit`, chainId: chain.chainId, detail })
          } else {
            content = h(RpRecordSessionsPage, { key: chain.chainId, ctx, chain, detail })
          }
          return h('div', { className: 'rp-records-layout' },
            h('nav', { className: 'rp-records-nav', 'aria-label': t('rpRecords') },
              ...groups.flatMap(group => [
                h('div', { key: `g:${group.id}`, className: 'rp-rec-group' }, group.label),
                ...group.entries.map(entry => h('button', {
                  key: entry.id, type: 'button', className: `rp-rec-item${active === entry.id ? ' rp-active' : ''}`,
                  'aria-current': active === entry.id ? 'page' : undefined,
                  onClick: () => { setHits(null); setSearchError(null); ctx.setRecordsSub(entry.id) },
                }, rpIcon(entry.icon, 'sm'), h('span', {}, entry.label))),
              ]),
            ),
            h('div', { className: 'rp-records-content' },
              h('form', { className: 'rp-rec-tools', role: 'search', onSubmit: (event) => { event.preventDefault(); runSearch() } },
                h('label', { className: 'rp-search-box' },
                  rpIcon('search', 'sm'),
                  h('input', {
                    type: 'search', value: query, 'aria-label': t('rpRecSearchPlaceholder'), placeholder: t('rpRecSearchPlaceholder'),
                    onChange: (event) => setQuery(event.target.value),
                  }),
                ),
                h('button', { type: 'submit', className: 'rp-btn rp-btn-secondary rp-btn-sm', disabled: searching || query.trim().length === 0 }, searching ? t('rpRecSearching') : t('rpRecSearch')),
                query.length > 0 || hits !== null ? h('button', { type: 'button', className: 'rp-btn rp-btn-ghost rp-btn-sm', onClick: clearSearch }, t('rpRecSearchClear')) : null,
              ),
              content,
            ),
          )
        }

        /**
         * The chain's feature graph: one node per feature, placed in columns by
         * dependsOn so parallel work sits side by side and dependency edges are
         * visible. Live state comes from the same detail fields as the feature
         * list, so the canvas updates on the panel's normal poll.
         */
        function RpWorkflowTab({ ctx, chain, detail }) {
          const [scale, setScale] = useState(1)
          const viewportRef = useRef(null)
          const dragRef = useRef(null)
          const features = Array.isArray(detail?.features) ? detail.features : []
          const byId = new Map(features.map(feature => [feature.id, feature]))
          const sessions = Array.isArray(detail?.sessions) ? detail.sessions : (Array.isArray(chain.sessionsDetail) ? chain.sessionsDetail : [])
          const sessionById = new Map(sessions.map(session => [session.sessionId, session]))
          const pendingCommands = Array.isArray(detail?.commands)
            ? detail.commands.filter(entry => entry.approved !== true && entry.deferred !== true)
            : []
          const visualOf = (feature) => {
            if (feature.passes === true) {
              if (feature.reviewPending === true) return { tone: 'run', label: t('rpReviewing') }
              return { tone: 'done', label: t('rpPassedShort') }
            }
            if (pendingCommands.some(entry => (entry.features ?? []).includes(feature.id))) return { tone: 'wait', label: t('rpAwaitApproveShort') }
            const verification = feature.verification !== null && typeof feature.verification === 'object' ? feature.verification : null
            if (verification !== null && verification.exitCode !== undefined && verification.exitCode !== 0) return { tone: 'fail', label: t('verifyFailed') }
            if (holdOf(chain, feature.id) !== null) return { tone: 'wait', label: t('rpWfHeld') }
            if (feature.reviewPending === true) return { tone: 'run', label: t('rpReviewing') }
            const session = feature.assignedSessionId != null ? sessionById.get(feature.assignedSessionId) : null
            const sessionState = stateOf(session)
            if (sessionState === 'running') return { tone: 'run', label: t('rpWfRunning') }
            if (chain.status === 'paused') return { tone: 'wait', label: t('rpPaused') }
            if (sessionState === 'idle') return { tone: 'wait', label: t('rpWfWaiting') }
            if (sessionState === 'unloaded') return { tone: 'idle', label: t('rpWfIdle') }
            const deps = Array.isArray(feature.dependsOn) ? feature.dependsOn.filter(id => id !== feature.id && byId.has(id)) : []
            if (!deps.every(id => byId.get(id)?.passes === true)) return { tone: 'idle', label: t('rpWfBlocked') }
            return { tone: 'ready', label: t('rpWfTodo') }
          }
          const MAX_ROWS = 3
          const NODE_W = 210
          const NODE_H = 116
          const COL_GAP = 52
          const ROW_GAP = 18
          const PAD = 20
          const placed = new Map()
          const counts = []
          const order = features.map(feature => feature.id)
          const remaining = new Set(order)
          while (remaining.size > 0) {
            let id = order.find(candidate => remaining.has(candidate)
              && (byId.get(candidate).dependsOn ?? []).filter(dep => dep !== candidate && byId.has(dep)).every(dep => placed.has(dep)))
            if (id === undefined) id = order.find(candidate => remaining.has(candidate))
            const feature = byId.get(id)
            let col = 0
            for (const dep of (Array.isArray(feature.dependsOn) ? feature.dependsOn : [])) {
              if (dep !== id && placed.has(dep)) col = Math.max(col, placed.get(dep).col + 1)
            }
            while ((counts[col] ?? 0) >= MAX_ROWS) col += 1
            const row = counts[col] ?? 0
            counts[col] = row + 1
            placed.set(id, { col, row })
            remaining.delete(id)
          }
          const columns = counts.length
          const rows = Math.max(1, ...counts)
          const layoutW = PAD * 2 + Math.max(1, columns) * NODE_W + Math.max(0, columns - 1) * COL_GAP
          const layoutH = PAD * 2 + rows * NODE_H + Math.max(0, rows - 1) * ROW_GAP
          const positions = new Map()
          for (const [id, slot] of placed) {
            positions.set(id, { x: PAD + slot.col * (NODE_W + COL_GAP), y: PAD + slot.row * (NODE_H + ROW_GAP), w: NODE_W, h: NODE_H })
          }
          const items = features.map(feature => ({ feature, position: positions.get(feature.id), visual: visualOf(feature) })).filter(item => item.position !== undefined)
          const itemById = new Map(items.map(item => [item.feature.id, item]))
          const edges = []
          for (const item of items) {
            for (const depId of (Array.isArray(item.feature.dependsOn) ? item.feature.dependsOn : [])) {
              if (depId === item.feature.id) continue
              const dep = itemById.get(depId)
              if (dep === undefined) continue
              const x1 = dep.position.x + dep.position.w
              const y1 = dep.position.y + dep.position.h / 2
              const x2 = item.position.x
              const y2 = item.position.y + item.position.h / 2
              const dx = x2 > x1 ? Math.max(30, (x2 - x1) * 0.45) : 30
              const d = `M${x1} ${y1} C${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
              const depTone = dep.visual.tone
              const tone = item.visual.tone === 'fail' ? 'fail'
                : item.visual.tone === 'wait' ? 'wait'
                  : item.visual.tone === 'run' ? 'run'
                    : item.visual.tone === 'done' && depTone === 'done' ? 'done'
                      : depTone === 'done' && item.visual.tone === 'ready' ? 'pass' : 'idle'
              edges.push({ key: `${depId}->${item.feature.id}`, d, tone })
            }
          }
          // Highlight the path feeding the features currently being worked on or waiting.
          const seeds = new Set(items.filter(entry => ['run', 'wait', 'fail', 'ready'].includes(entry.visual.tone)).map(entry => entry.feature.id))
          const pathIds = new Set(seeds)
          const stack = [...seeds]
          while (stack.length > 0) {
            const id = stack.pop()
            for (const depId of (Array.isArray(byId.get(id)?.dependsOn) ? byId.get(id).dependsOn : [])) {
              if (byId.has(depId) && !pathIds.has(depId)) {
                pathIds.add(depId)
                stack.push(depId)
              }
            }
          }
          const hasSeeds = pathIds.size > 0
          const clampScale = value => Math.max(0.45, Math.min(1.4, Math.round(value * 100) / 100))
          useEffect(() => {
            const viewport = viewportRef.current
            if (viewport === null || viewport === undefined) return undefined
            const width = Number(viewport.clientWidth)
            if (!(width > 0)) return undefined
            const next = clampScale(Math.min(1, (width - 2) / layoutW, 440 / layoutH))
            setScale(current => Math.abs(current - next) > 0.01 ? next : current)
            return undefined
          }, [layoutW, layoutH])
          if (features.length === 0) {
            return h('div', { className: 'rp-wf-empty' }, rpIcon('layers'), h('span', null, t('rpWfEmpty')))
          }
          const fit = () => {
            const viewport = viewportRef.current
            const width = viewport !== null && viewport !== undefined && Number(viewport.clientWidth) > 0 ? Number(viewport.clientWidth) : layoutW + 24
            setScale(clampScale(Math.min(1, width / layoutW, 440 / layoutH)))
          }
          const onViewportDown = (event) => {
            if (event.button !== 0) return
            const target = event.target
            if (target !== null && target !== undefined && typeof target.closest === 'function' && target.closest('button') !== null) return
            const viewport = viewportRef.current
            if (viewport === null || viewport === undefined) return
            dragRef.current = { x: event.clientX, y: event.clientY, left: viewport.scrollLeft, top: viewport.scrollTop }
          }
          const onViewportMove = (event) => {
            const drag = dragRef.current
            const viewport = viewportRef.current
            if (drag === null || drag === undefined || viewport === null || viewport === undefined) return
            viewport.scrollLeft = drag.left - (event.clientX - drag.x)
            viewport.scrollTop = drag.top - (event.clientY - drag.y)
          }
          const onViewportUp = () => { dragRef.current = null }
          const viewportHeight = Math.min(440, Math.max(160, Math.round(layoutH * scale)))
          return h('div', { className: 'rp-wf' },
            h('div', { className: 'rp-wf-head' },
              h('div', { className: 'rp-wf-heading' },
                h('b', null, t('rpWfTitle')),
                h('span', null, t('rpWfSub'))),
              h('div', { className: 'rp-wf-tools' },
                h('button', { type: 'button', className: 'rp-wf-tool', title: t('rpWfZoomOut'), 'aria-label': t('rpWfZoomOut'), onClick: () => setScale(value => clampScale(value - 0.1)) }, '−'),
                h('span', { className: 'rp-wf-zoom-pct' }, `${Math.round(scale * 100)}%`),
                h('button', { type: 'button', className: 'rp-wf-tool', title: t('rpWfZoomIn'), 'aria-label': t('rpWfZoomIn'), onClick: () => setScale(value => clampScale(value + 0.1)) }, '+'),
                h('button', { type: 'button', className: 'rp-wf-tool rp-wf-fit', title: t('rpWfFit'), onClick: fit }, t('rpWfFit')))),
            h('div', { className: 'rp-wf-legend' },
              h('span', { className: 'is-run' }, h('i', { 'aria-hidden': true }), t('rpWfLegendRun')),
              h('span', { className: 'is-wait' }, h('i', { 'aria-hidden': true }), t('rpWfLegendWait')),
              h('span', { className: 'is-fail' }, h('i', { 'aria-hidden': true }), t('rpWfLegendFail')),
              h('span', { className: 'is-done' }, h('i', { 'aria-hidden': true }), t('rpWfLegendDone')),
              h('span', { className: 'is-idle' }, h('i', { 'aria-hidden': true }), t('rpWfLegendIdle'))),
            h('div', {
              className: 'rp-wf-viewport',
              ref: viewportRef,
              style: { height: `${viewportHeight}px` },
              onMouseDown: onViewportDown, onMouseMove: onViewportMove, onMouseUp: onViewportUp, onMouseLeave: onViewportUp,
            },
            h('div', { className: 'rp-wf-zoom', style: { width: `${Math.round(layoutW * scale)}px`, height: `${Math.round(layoutH * scale)}px` } },
              h('div', { className: 'rp-wf-canvas', style: { width: `${layoutW}px`, height: `${layoutH}px`, transform: `scale(${scale})` } },
                h('svg', { className: 'rp-wf-edges', width: layoutW, height: layoutH, viewBox: `0 0 ${layoutW} ${layoutH}`, 'aria-hidden': true, focusable: 'false' },
                  ...edges.map(edge => h('path', { key: edge.key, className: `rp-wf-edge rp-wf-edge-${edge.tone}`, d: edge.d }))),
                ...items.map(({ feature, position, visual }) => {
                  const session = feature.assignedSessionId != null ? sessionById.get(feature.assignedSessionId) : null
                  const sessionText = session !== null && session !== undefined
                    ? `${label('role', session.role) || t('rpActorSession')} · ${shortId(session.sessionId)}`
                    : feature.assignedSessionId != null ? `${t('rpActorSession')} · ${shortId(feature.assignedSessionId)}` : t('rpWfUnassigned')
                  const verifyText = typeof feature.verify === 'string' && feature.verify.trim().length > 0
                    ? feature.verify.trim()
                    : (typeof feature.verification?.command === 'string' ? feature.verification.command.trim() : '')
                  const dim = hasSeeds && !pathIds.has(feature.id) && (visual.tone === 'done' || visual.tone === 'idle')
                  return h('button', {
                    key: feature.id,
                    type: 'button',
                    className: `rp-wf-node rp-wf-node-${visual.tone}${dim ? ' rp-wf-node-dim' : ''}${pathIds.has(feature.id) ? ' rp-wf-node-path' : ''}`,
                    style: { left: `${position.x}px`, top: `${position.y}px`, width: `${position.w}px`, height: `${position.h}px` },
                    title: `${feature.id} ${feature.title ?? ''}`,
                    'aria-label': `${feature.id} ${feature.title ?? ''} · ${visual.label}`,
                    onClick: () => { if (typeof ctx.setDrawer === 'function') ctx.setDrawer({ chainId: chain.chainId, featureId: feature.id }) },
                  },
                  h('span', { className: 'rp-wf-node-head' },
                    h('span', { className: 'rp-wf-node-fid' }, feature.id),
                    h('span', { className: 'rp-wf-node-status' }, visual.label)),
                  h('span', { className: 'rp-wf-node-title' }, feature.title || feature.id),
                  h('span', { className: 'rp-wf-node-meta' }, sessionText),
                  h('span', { className: 'rp-wf-node-verify', title: verifyText }, verifyText || '—'))
                })))))
        }

        function rpRecordsTab(ctx, chain, detail) {
          return h(RpRecordsView, { ctx, chain, detail })
        }

        /* ───────── feature drawer ───────── */
        function rpDrawer(ctx) {
          const target = ctx.drawer
          if (target === null || target === undefined) return null
          const chain = ctx.chainsById.get(target.chainId)
          const detail = ctx.details[target.chainId] ?? null
          const feature = detail === null ? null : (detail.features ?? []).find(item => item.id === target.featureId) ?? null
          if (chain === undefined || detail === null || feature === null) return null
          const key = rpFeatureKey(feature)
          const caps = rpCaps(chain, detail)
          const coverageLocked = caps.coverageEditable !== true
          const verifyLocked = caps.verifyEditable !== true
          const tampered = chain.tamper !== null && chain.tamper !== undefined
          const coverageReason = coverageLocked ? t(tampered ? 'rpBlockedTamper' : 'rpCoverageLocked') : undefined
          const verifyReason = verifyLocked ? t(tampered ? 'rpBlockedTamper' : 'rpVerifyLocked') : undefined
          const drawerError = typeof target.error === 'string' && target.error.length > 0 ? target.error : null
          const updateDrawer = (patch) => {
            if (typeof ctx.setDrawer !== 'function') return
            ctx.setDrawer(prev => (prev === null || prev === undefined || prev.chainId !== target.chainId || prev.featureId !== target.featureId ? prev : { ...prev, ...patch }))
          }
          // F17: a drawer action's failure is shown inside the drawer; the page banner sits behind the drawer scrim.
          const inDrawer = async (endpoint, args) => {
            if (typeof target.error === 'string' && target.error.length > 0) updateDrawer({ error: null })
            let outcome
            try {
              outcome = await ctx.act(endpoint, args)
            } catch (failure) {
              outcome = { ok: false, failure: messageOf(failure) }
            }
            if (outcome?.ok !== true) updateDrawer({ error: outcome?.failure || t('actionFailed') })
            return outcome
          }
          const partial = typeof feature.coverage === 'string' && feature.coverage !== 'full'
          const accepted = coverageAccepted(feature)
          const humanAccepted = feature.acceptedBy === 'human' && typeof feature.acceptedAt === 'string'
          const attempts = feature.attempts ?? {}
          const run = feature.verification ?? null
          const pendingCommands = Array.isArray(detail.commands) ? detail.commands.filter(entry => entry.approved !== true && entry.deferred !== true) : []
          const commandWaiting = pendingCommands.some(entry => (entry.features ?? []).includes(feature.id))
          const statusPill = feature.passes === true ? rpPill(t('rpPassedShort'), 'green') : key === 'attn' ? rpPill(t('rpFilterWatch'), 'red') : key === 'wait' ? rpPill(t('rpNotPassed'), 'amber') : key === 'run' ? rpPill(t('rpNotPassed'), 'blue') : rpPill(t('rpNotPassed'), 'gray')
          const verify = typeof feature.verify === 'string' && feature.verify.length > 0 ? feature.verify : ''
          const verifyPill = feature.passes === true
            ? (run !== null ? rpPill(run.exitCode === 0 ? t('verifiedByPlugin') : t('verifyFailed'), run.exitCode === 0 ? 'green' : 'red') : rpPill(t('rpPassedShort'), 'green'))
            : commandWaiting ? rpPill(t('commandPending'), 'amber') : rpPill(t('rpNotVerified'), 'gray')
          const acceptance = Array.isArray(feature.acceptance) ? feature.acceptance : []
          const restText = feature.rest && typeof feature.rest === 'object'
            ? `${feature.rest.what ?? ''} → ${feature.rest.kind === 'feature' ? `${t('featuresLabel')} ${feature.rest.ref}` : feature.rest.ref}`
            : (typeof feature.rest === 'string' ? feature.rest : '')
          const covTone = partial ? 'amber' : (feature.coverage === 'full' ? 'green' : 'gray')
          const sections = []
          if (holdOf(chain, feature.id) !== null) sections.push(h('div', { key: 'hold', className: 'rp-notice' }, rpIcon('clock'), h('div', { className: 'rp-grow' }, holdText(holdOf(chain, feature.id)))))
          const featureDoneAt = feature.passes === true && typeof feature.completedAt === 'string' ? feature.completedAt : null
          const featurePassed = feature.passes === true
          const featureEstimate = feature.passes !== true && estimateAtOf(chain, detail) !== null && detail.estimate?.features && typeof detail.estimate.features === 'object' ? detail.estimate.features[feature.id] : null
          const featureEstimateAt = featureEstimate && typeof featureEstimate.finishAt === 'string' && featureEstimate.finishAt.length > 0 ? featureEstimate.finishAt : null
          sections.push(h('section', { key: 'timing', className: 'rp-d-section' },
            h('div', { className: 'rp-d-label' }, t('rpTaskTime')),
            featurePassed
              ? (featureDoneAt === null
                ? h('div', { key: 'unknown', className: 'rp-hint' }, t('rpTaskTimeUnknown'))
                : h('dl', { key: 'done', className: 'rp-kv' },
                  h('dt', {}, t('rpFinishedAt')), h('dd', {}, stamp(featureDoneAt)),
                  typeof chain.createdAt === 'string'
                    ? h(React.Fragment, null,
                      h('dt', {}, t('rpSinceChainStart')), h('dd', {}, elapsedText(chain.createdAt, featureDoneAt)))
                    : null))
              : [
                h('div', { key: 'open', className: 'rp-hint' }, t('rpTaskNotFinished')),
                featureEstimateAt === null ? null : h('dl', { key: 'est', className: 'rp-kv' },
                  h('dt', {}, t('rpFeatureEstimate')), h('dd', {}, stamp(featureEstimateAt)),
                  h('dt', {}, t('rpEstimateLeft')), h('dd', {}, featureEstimate?.overdue === true || Date.parse(featureEstimateAt) <= Date.now() ? t('rpEstimateOverdue') : untilText(featureEstimateAt))),
              ],
          ))
          sections.push(h('section', { key: 'acceptance', className: 'rp-d-section' },
            h('div', { className: 'rp-d-label' }, t('rpAcceptanceItems')),
            acceptance.length === 0
              ? h('div', { className: 'rp-hint' }, t('rpNoAcceptanceItems'))
              : h('div', { className: 'rp-accept-list' }, acceptance.map((item, index) => h('div', { key: String(index), className: 'rp-accept-item' }, h('span', { className: `rp-ico-slot${feature.passes === true ? '' : ' rp-pending'}` }, rpIcon('check')), h('span', {}, String(item))))),
          ))
          sections.push(h('section', { key: 'verify', className: 'rp-d-section' },
            h('div', { className: 'rp-d-label' }, t('rpVerifyWay')),
            verify === '' ? h('div', { className: 'rp-hint' }, t('rpNoVerifyYet'))
              : h('div', { className: 'rp-verify-command' },
                h('div', { className: 'rp-code-block' }, h('span', { className: 'rp-muted' }, '$'), h('span', {}, verify)),
                h(RpCopyPath, { text: verify, labelKey: 'copy' })),
            h('div', { className: 'rp-hint', style: { marginTop: '7px', display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
              verifyPill,
              h('span', {}, commandWaiting ? t('rpFirstRunNeedsApproval') : (feature.verifyTextOnly === true ? t('rpVerifyTextOnlyHint') : t('rpVerifyHint'))),
            ),
          ))
          sections.push(h('section', { key: 'run', className: 'rp-d-section' },
            h('div', { className: 'rp-d-label' }, t('rpLastRun')),
            run !== null && typeof run === 'object'
              ? [h('div', { key: 'vr', className: 'rp-verify-result' },
                h('div', { className: 'rp-vr-head' },
                  h('span', { className: 'rp-ok' }, rpIcon('check', 'xs'), `${t('rpExitCode')} ${run.exitCode ?? '—'}`),
                  run.durationMs !== undefined ? h('span', { className: 'rp-meta' }, `${Math.round(Number(run.durationMs) / 100) / 10}s`) : null,
                  run.at !== undefined ? h('span', { className: 'rp-meta' }, stamp(run.at)) : null,
                  typeof run.head === 'string' && run.head.length > 0 ? h('span', { className: 'rp-head-sha' }, `HEAD ${run.head.slice(0, 8)}`) : null,
                  rpRunReused(run) ? rpPill(t('rpRunReusedShort'), 'amber') : null,
                ),
                rpRunReused(run) ? h('div', { className: 'rp-hint' }, t('rpRunReused'))
                  : Array.isArray(run.reusedParts) && run.reusedParts.length > 0 ? h('div', { className: 'rp-hint' }, t('rpRunPartsReused').replace('{n}', String(run.reusedParts.length))) : null,
                typeof run.command === 'string' && run.command.length > 0 ? h('div', { className: 'rp-evidence-note' }, run.command) : null,
                (() => {
                  const out = [run.output, run.outputTail, run.tail, run.stdout, run.stderr].find(value => typeof value === 'string' && value.length > 0)
                  return out !== undefined ? h('pre', { className: 'rp-vr-out' }, out.length > 4000 ? `${out.slice(-4000)}` : out) : null
                })(),
              ),
              typeof detail.truthDir === 'string' ? h('div', { key: 'hint', className: 'rp-hint', style: { marginTop: '6px' } }, `${t('rpOutputSaved')} .relay/${chain.chainId}/verify-output/`) : null]
              : h('div', { className: 'rp-hint' }, commandWaiting ? t('rpRunAfterApproval') : feature.passes === true ? t('rpNoRunRecord') : t('rpRunAfterPass')),
          ))
          sections.push(h('section', { key: 'coverage', className: 'rp-d-section' },
            h('div', { className: 'rp-d-label' }, t('rpCoverageScope')),
            partial
              ? [h('div', { key: 'pills', className: 'rp-pill-row' }, rpPill(label('coverage', feature.coverage), 'amber'), accepted ? rpPill(feature.acceptedBy === 'review' ? t('acceptedByReview') : t('rpNoteAccepted'), 'green') : rpPill(t('rpNotePendingAccept'), 'amber'), feature.acceptedAt ? h('span', { className: 'rp-hint' }, stamp(feature.acceptedAt)) : null),
                typeof feature.notes === 'string' && feature.notes.trim().length > 0 ? h('p', { key: 'notes', className: 'rp-d-text', style: { marginTop: '8px' } }, feature.notes) : null,
                restText !== '' ? h('p', { key: 'rest', className: 'rp-d-text', style: { marginTop: '6px' } }, `${t('restLabel')}：${restText}`) : null,
                feature.greenBeforeWork !== null && feature.greenBeforeWork !== undefined ? h('p', { key: 'green', className: 'rp-hint', style: { marginTop: '6px' } }, t('rpGreenBeforeWork')) : null]
              : h('div', { className: 'rp-hint' }, feature.coverage === 'full' ? t('rpCoverageFull') : t('rpCoverageNone')),
          ))
          const reviewEvidence = feature.reviewEvidence && typeof feature.reviewEvidence === 'object' ? feature.reviewEvidence : null
          sections.push(h('section', { key: 'process', className: 'rp-d-section' },
            h('div', { className: 'rp-d-label' }, t('rpEvidenceProcess')),
            reviewEvidence !== null ? h('div', { className: 'rp-hint', style: { marginBottom: '6px' } }, t('reviewEvidenceLabel'), '：', [
              `readScope=${reviewEvidence.readScope ?? 'unknown'}`,
              `reran=${reviewEvidence.reran === true ? 'yes' : 'no'}`,
              ...(Array.isArray(reviewEvidence.unchecked) && reviewEvidence.unchecked.length > 0 ? [`unchecked=${reviewEvidence.unchecked.join(' / ')}`] : []),
            ].join(' · ')) : null,
            attemptNote(attempts),
            h('div', { className: 'rp-hint' }, `${t('rpAttemptsReviews').replace('{n}', String(attempts.sentBack ?? attempts.reviews ?? 0))} · ${t('rpAttemptsVerifies').replace('{n}', String(attempts.verifies ?? 0))} · ${t('rpAttemptsReplans').replace('{n}', String(attempts.replans ?? 0))}`),
            typeof feature.evidence === 'string' && feature.evidence.trim().length > 0 ? h('p', { className: 'rp-d-text', style: { marginTop: '8px' } }, `${t('rpSelfEvidence')}：${feature.evidence}`) : null,
            typeof feature.notes === 'string' && partial === false && feature.notes.trim().length > 0 ? h('p', { className: 'rp-d-text', style: { marginTop: '8px' } }, `${t('rpNotes')}：${feature.notes}`) : null,
          ))
          const files = Array.isArray(feature.files) ? feature.files : []
          const deps = Array.isArray(feature.dependsOn) ? feature.dependsOn : []
          const launchGroups = Array.isArray(detail.launchPlan?.groups) ? detail.launchPlan.groups : []
          const featureGroup = launchGroups.find(group => Array.isArray(group.features) && group.features.includes(feature.id)) ?? null
          sections.push(h('section', { key: 'scope', className: 'rp-d-section' },
            h('div', { className: 'rp-d-label' }, t('rpDepsScope')),
            h('dl', { className: 'rp-kv' },
              featureGroup === null ? null : h(React.Fragment, null, h('dt', {}, t('rpGroup')), h('dd', {}, `${featureGroup.id ?? ''} ${featureGroup.title ?? ''}${featureGroup.isolation === 'worktree' ? ` · ${t('launchWorktree')}` : ` · ${t('launchShared')}`}`)),
              h('dt', {}, t('rpFiles')), h('dd', {}, files.length === 0 ? h('span', { className: 'rp-muted' }, t('rpNotDeclared')) : files.map(file => h('code', { key: file, className: 'rp-inline-code' }, file))),
              h('dt', {}, t('rpDependsOn')), h('dd', {}, deps.length === 0 ? h('span', { className: 'rp-muted' }, t('none')) : deps.map(id => h('span', { key: id, className: 'rp-pill rp-gray' }, id))),
            ),
          ))
          const actions = []
          if (feature.passes === true && partial) {
            if (humanAccepted) {
              actions.push(rpBtn(t('revokeCoverage'), () => { void inDrawer('relay/acceptCoverage', { chainId: chain.chainId, featureId: feature.id, accepted: false }) }, 'rp-btn-secondary rp-btn-sm', { disabled: ctx.busy || coverageLocked, title: coverageReason }))
            } else {
              actions.push(rpBtn(t('acceptCoverage'), () => { void inDrawer('relay/acceptCoverage', { chainId: chain.chainId, featureId: feature.id, accepted: true }) }, 'rp-btn-primary rp-btn-sm', { disabled: ctx.busy || coverageLocked, title: coverageReason }))
            }
          }
          if (typeof feature.assignedSessionId === 'string' && feature.assignedSessionId.length > 0) actions.push(rpBtn(t('rpGoSession'), () => ctx.openSession(feature.assignedSessionId), 'rp-btn-secondary rp-btn-sm'))
          sections.push(h('div', { key: 'actions', className: 'rp-drawer-actions' }, ...actions, h('span', { className: 'rp-spacer' }),
            h('details', { className: 'rp-adv rp-drawer-verify' },
              h('summary', {}, rpIcon('chevR', 'sm'), h('span', {}, t('rpEditVerify'))),
              h('div', { className: 'rp-adv-box' },
                h('div', { className: 'rp-hint', style: { marginBottom: '6px' } }, t('rpEditVerifyHint')),
                h('div', { className: 'rp-compat' }, h(VerifyEdit, { chainId: chain.chainId, featureId: feature.id, label: undefined, value: verify, busy: ctx.busy, onAct: inDrawer, disabled: verifyLocked })),
                verifyLocked ? h('div', { className: 'rp-hint', style: { marginTop: '6px' } }, verifyReason) : null,
              ),
            )))
          return h(React.Fragment, null,
            h('div', { className: 'rp-drawer-scrim', onClick: () => ctx.setDrawer(null) }),
            h('aside', { className: 'rp-drawer', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('rpFeatureDetail'), tabIndex: -1 },
              h('div', { className: 'rp-drawer-head' },
                h('div', { className: 'rp-drawer-title-wrap' },
                  h('div', { className: 'rp-drawer-eyebrow' },
                    h('button', { type: 'button', className: 'rp-link-btn', onClick: () => ctx.openChain(chain.chainId) }, chain.title || chain.chainId),
                    h('span', {}, '·'), h('span', {}, rpRepo(chain)),
                  ),
                  h('h2', { className: 'rp-drawer-title' }, h('span', { className: 'rp-fid' }, feature.id), feature.title),
                  h('div', { className: 'rp-pill-row', style: { marginTop: '7px' } },
                    statusPill,
                    partial ? rpPill(label('coverage', feature.coverage), 'amber') : (feature.coverage === 'full' ? rpPill(label('coverage', 'full'), 'green') : null),
                    accepted ? rpPill(feature.acceptedBy === 'review' ? t('acceptedByReview') : t('rpNoteAccepted'), 'green') : null,
                    feature.assignedSessionId ? h('span', { className: 'rp-hint' }, `${t('owner')}：${shortId(feature.assignedSessionId)}`) : null,
                  ),
                ),
                h('button', { type: 'button', className: 'rp-icon-btn rp-drawer-close', 'aria-label': t('rpClose'), onClick: () => ctx.setDrawer(null) }, rpIcon('x')),
              ),
              h('div', { className: 'rp-drawer-body' },
                drawerError === null ? null : h('div', { key: 'drawer-error', className: 'rp-notice rp-amber', role: 'alert' }, rpIcon('alert'), h('div', { className: 'rp-grow' }, `${t('actionFailed')}: ${drawerError}`)),
                ...sections),
            ),
          )
        }

        function attemptNote(attempts) {
          const parts = []
          if ((attempts.reviews ?? 0) > 0) parts.push(t('attemptsReviews').replace('{n}', String(attempts.reviews)))
          if ((attempts.verifies ?? 0) > 0) parts.push(t('attemptsVerifies').replace('{n}', String(attempts.verifies)))
          if (attempts.hold === 'replan') parts.push(t('attemptsReplan'))
          if (attempts.hold === 'ask') parts.push(t('attemptsAsk'))
          return parts.length === 0 ? null : h('div', { className: 'rp-attempt-note', style: { marginBottom: '8px' } }, rpIcon('alert', 'sm'), h('span', {}, parts.join(' · ')))
        }

        /* ───────── chain workspace (header + tabs) ───────── */
        function rpChainPage(ctx, chain, detail) {
          const status = ctx.statusOf(chain)
          const items = ctx.itemsOfChain(chain.chainId)
          const here = items.filter(item => item.tier === 'act' || item.tier === 'accept')
          const features = Array.isArray(detail.features) ? detail.features : []
          const activeTab = ctx.tab
          const paused = chain.status === 'paused'
          // F17: pause/resume and delete follow the Host's own conditions (lib/engine-views.js chainCapabilities).
          const caps = rpCaps(chain, detail)
          const tampered = chain.tamper !== null && chain.tamper !== undefined
          const pauseDisabled = ctx.busy || caps.canPause !== true
          const pauseTitle = pauseDisabled
            ? (tampered ? t('rpBlockedTamper') : (chain.finishing === true ? t('rpFinishing') : undefined))
            : (chain.status === 'reviewing' ? t('rpPauseCancelsReview') : undefined)
          const sessions = Array.isArray(detail.sessions) ? detail.sessions : (chain.sessionsDetail ?? [])
          const partialPendingCount = features.filter(feature => rpPartialPending(feature)).length
          const runningSessions = sessions.filter(session => session.running === true).length
          const deleteBlocked = caps.canDelete === true
            ? null
            : runningSessions > 0
              ? 'deleteRunning'
              : (chain.finishing === true || (chain.busy !== null && chain.busy !== undefined && chain.busy !== false) ? 'deleteBusy' : 'deleteBlocked')
          const currentSession = sessions.find(session => session.sessionId === chain.currentSessionId) ?? null
          const closeMenu = (event) => { const menu = event?.currentTarget?.closest?.('details'); if (menu) menu.open = false }

          const controls = []
          // F17: whether pause/resume is allowed comes from Host projection/rpCaps only (never rpChainStatus.canPause).
          // A status where pause applies still shows the control disabled with its reason (tamper/finishing/busy/projected).
          if (caps.canPause || ['active', 'initializing', 'paused', 'reviewing'].includes(chain.status)) {
            controls.push(h('button', {
              key: 'pause', type: 'button', className: 'rp-btn rp-btn-secondary', disabled: pauseDisabled,
              title: pauseTitle,
              // P52: pausing a review cancels it; the person reads that, and that a resume reviews again, before it happens.
              onClick: () => {
                if (chain.status === 'reviewing') ctx.setModal({ type: 'pause-review', chainId: chain.chainId })
                else void ctx.act('relay/setPaused', { chainId: chain.chainId, paused: !paused })
              },
            }, rpIcon(paused ? 'play' : 'pause', 'sm'), h('span', {}, paused ? t('resume') : chain.status === 'reviewing' ? t('rpPauseCancelReview') : t('pause'))))
          }
          if (chain.currentSessionId && chain.status !== 'done') {
            controls.push(h('button', { key: 'session', type: 'button', className: 'rp-btn rp-btn-secondary', onClick: () => ctx.openSession(chain.currentSessionId) },
              rpIcon('chat', 'sm'), h('span', {}, t('rpHeadSession'))))
          }
          // The tiers after a finished chain are started by hand from here; none opens on its own.
          if (chain.status === 'done' && chain.aftercareReady === true) {
            for (const level of ['walk', 'normal', 'deep']) {
              const tier = RP_TIERS[level]
              const aftercare = chain[tier.field] ?? null
              const aftercareOpenable = aftercare !== null && typeof aftercare.sessionId === 'string' && aftercare.sessionId.length > 0
                && ['running', 'done', 'timeout', 'interrupted', 'no-result', 'cut'].includes(aftercare.outcome)
              // DSH #8: a walk without a result may be started again, and a retrospective once a defect was registered after it.
              const again = level === 'normal' && aftercare?.outcome === 'done' && String(chain.lastDefectAt ?? '') > String(aftercare.startedAt ?? '')
              const startable = !aftercareOpenable || again || (level === 'walk' && ['interrupted', 'no-result', 'cut'].includes(aftercare.outcome))
              if (aftercareOpenable) {
                controls.push(h('button', { key: `aftercare-${level}`, type: 'button', className: 'rp-btn rp-btn-secondary',
                  title: t(tier.openHint), onClick: () => ctx.openSession(aftercare.sessionId) },
                  rpIcon('chat', 'sm'), h('span', {}, t(aftercare.outcome === 'running' ? tier.running : tier.open))))
              }
              if (startable) {
                controls.push(h('button', { key: `aftercare-${level}-start`, type: 'button', className: 'rp-btn rp-btn-secondary', disabled: ctx.busy,
                  title: t(again ? 'rpAftercareAgainHint' : tier.startHint),
                  onClick: () => { void ctx.act('relay/triggerAftercare', { chainId: chain.chainId, level }) } },
                  rpIcon('refresh', 'sm'), h('span', {}, t(again ? 'rpAftercareAgain' : aftercare === null ? tier.run : tier.retry))))
              }
            }
          }
          const menuItems = []
          if (chain.currentSessionId) {
            menuItems.push(h('button', { key: 'session', type: 'button', className: 'rp-menu-item', onClick: (event) => { closeMenu(event); ctx.openSession(chain.currentSessionId) } }, rpIcon('chat', 'sm'), t('rpOpenHeadSession')))
          }
          if (['active', 'initializing'].includes(chain.status) && chain.finishing !== true) {
            menuItems.push(h('button', { key: 'handoff', type: 'button', className: 'rp-menu-item', onClick: (event) => { closeMenu(event); ctx.setModal({ type: 'handoff', chainId: chain.chainId, error: null }) } }, rpIcon('handoff', 'sm'), t('rpHandoffNow')))
          }
          if (!['done', 'planning', 'awaiting_acceptance'].includes(chain.status) && (chain.maxHandoffs ?? 0) < 1000) {
            menuItems.push(h('button', {
              key: 'limit', type: 'button', className: 'rp-menu-item', disabled: ctx.busy,
              title: t('raiseHandoffHint'),
              onClick: (event) => { closeMenu(event); void ctx.act('relay/raiseHandoffLimit', { chainId: chain.chainId, maxHandoffs: Math.min(1000, (chain.maxHandoffs ?? 32) + 8) }) },
            }, rpIcon('limit', 'sm'), t('rpRaiseLimit')))
          }
          menuItems.push(h('button', { key: 'settings', type: 'button', className: 'rp-menu-item', onClick: (event) => { closeMenu(event); ctx.setView('settings') } }, rpIcon('sliders', 'sm'), t('rpBudgetNotify')))
          menuItems.push(h('div', { key: 'sep', className: 'rp-menu-sep' }))
          if (deleteBlocked === null) {
            menuItems.push(h('button', { key: 'delete', type: 'button', className: 'rp-menu-item rp-danger', disabled: ctx.busy, onClick: (event) => { closeMenu(event); ctx.setModal({ type: 'delete', chainId: chain.chainId }) } }, rpIcon('trash', 'sm'), t('rpDeleteChain')))
          } else {
            menuItems.push(h('button', { key: 'delete', type: 'button', className: 'rp-menu-item rp-disabled', disabled: true, title: t(deleteBlocked) }, rpIcon('trash', 'sm'), t('rpDeleteChain'), h('span', { className: 'rp-menu-tag' }, t(deleteBlocked))))
          }
          controls.push(h('details', { key: 'menu', className: 'rp-ws-menu' },
            h('summary', { className: 'rp-icon-btn', title: t('rpMore'), 'aria-label': t('rpMore') }, rpIcon('more')),
            h('div', { className: 'rp-menu-pop' }, ...menuItems),
          ))

          const subParts = []
          const estimateAt = estimateAtOf(chain, detail)
          if (status.planFoot) subParts.push(t('rpPlanningSub'))
          else {
            if ((chain.estimatedCnyNano ?? 0) > 0 || (chain.tokens ?? 0) > 0) subParts.push(`${t('chainCostLabel')} ${formatCny(chain.estimatedCnyNano ?? 0)}`)
            if ((chain.tokens ?? 0) > 0) subParts.push(`${kilo(chain.tokens)} tokens`)
            subParts.push(`${rpSessionsText(chain, sessions)} · ${t('rpHandoffsCount').replace('{n}', String(chain.handoffCount ?? 0))}`)
            if (estimateAt !== null) subParts.push(`${t('rpEstimateFinish')} ${clockMin(estimateAt)} · ${untilText(estimateAt)}`)
            if (partialPendingCount > 0) subParts.push(t('rpHeaderPendingPartial').replace('{n}', String(partialPendingCount)))
            if (currentSession?.pressureRatio !== undefined && currentSession?.loaded !== false && chain.status !== 'done') subParts.push(t('rpCurrentContext').replace('{n}', String(pct(currentSession.pressureRatio))))
            if (chain.finishing === true) subParts.push(t('rpFinishing'))
          }

          const tabDefs = [
            { id: 'overview', label: t('rpOverview'), dot: here.length > 0 && activeTab !== 'overview' },
            { id: 'features', label: t('rpFeatures'), count: features.length, dot: false },
            { id: 'workflow', label: t('rpWorkflow'), count: null, dot: false },
            { id: 'acceptance', label: t('rpAcceptance'), count: null, dot: chain.status === 'awaiting_acceptance' },
            { id: 'records', label: t('rpRecords'), count: null, dot: false },
          ]
          const body = activeTab === 'features' ? rpFeaturesTab(ctx, chain, detail)
            : activeTab === 'workflow' ? h(RpWorkflowTab, { ctx, chain, detail })
              : activeTab === 'acceptance' ? rpAcceptanceTab(ctx, chain, detail)
                : activeTab === 'records' ? rpRecordsTab(ctx, chain, detail)
                  : rpOverviewTab(ctx, chain, detail)

          const total = chain.featuresTotal ?? features.length
          const done = chain.featuresDone ?? features.filter(feature => feature.passes === true).length

          return h(React.Fragment, null,
            h('div', { className: 'rp-ws-head' },
              h('div', { className: 'rp-ws-title-row' },
                h('h1', { className: 'rp-ws-title', title: chain.title || chain.chainId }, chain.title || chain.chainId),
                h('div', { className: 'rp-ws-controls' }, ...controls),
              ),
              h('div', { className: 'rp-ws-meta' },
                rpRepo(chain) ? h('span', { className: 'rp-repo-chip' }, rpRepo(chain)) : null,
                h('span', {}, '·'), h('span', {}, `chain ${String(chain.chainId).slice(0, 10)}`), h('span', {}, '·'),
                h('span', {}, chain.status === 'done'
                  ? `${t('rpChainEndedAt')} ${stamp(chain.finishedAt || chain.updatedAt) || '—'}${typeof chain.createdAt === 'string' ? ` · ${t('rpElapsed')} ${elapsedText(chain.createdAt, chain.finishedAt || chain.updatedAt)}` : ''}`
                  : `${t('rpUpdated')} ${ago(chain.updatedAt) || stamp(chain.updatedAt) || '—'}${typeof chain.createdAt === 'string' ? ` · ${t('rpChainElapsed')} ${elapsedText(chain.createdAt)}` : ''}`),
              ),
              typeof chain.objective === 'string' && chain.objective.trim().length > 0 && chain.objective.trim() !== String(chain.title ?? '').trim()
                ? h('p', { className: 'rp-ws-objective', title: chain.objective }, chain.objective)
                : null,
              h('div', { className: 'rp-ws-status-row' },
                h('span', { className: `rp-status-pill rp-${status.pill}` }, status.label),
                h('span', { className: 'rp-ws-sentence' }, status.sentence),
              ),
              status.planFoot
                ? null
                : h('div', { className: 'rp-ws-progress' },
                  h('span', { className: `rp-ws-bar rp-${status.barCls || 'accent'}${status.pill === 'run' ? ' rp-live-bar' : ''}` }, h('i', { style: { width: `${status.barPct}%` } })),
                  h('span', { className: 'rp-ws-frac' }, total > 0 ? `${done} / ${total} ${t('rpFeaturesPassed')}` : t('rpNoFeatures')),
                ),
              subParts.length > 0 ? h('div', { className: 'rp-ws-sub' }, ...subParts.flatMap((part, index) => (index === 0 ? [h('span', { key: `p${index}` }, part)] : [h('span', { key: `s${index}`, className: 'rp-sep' }, '·'), h('span', { key: `p${index}` }, part)]))) : null,
              h('div', { className: 'rp-tabs', role: 'tablist' },
                tabDefs.map(def => h('button', {
                  key: def.id, type: 'button', role: 'tab', 'aria-selected': activeTab === def.id ? 'true' : 'false',
                  className: `rp-tab${activeTab === def.id ? ' rp-active' : ''}`,
                  onClick: () => ctx.openTab(def.id),
                }, def.label, def.count !== null && def.count !== undefined ? h('span', { className: 'rp-tab-count' }, String(def.count)) : null, def.dot ? h('span', { className: 'rp-tab-dot' }) : null)),
              ),
            ),
            h('div', { className: 'rp-tab-body' }, body),
          )
        }

        /* ───────── acceptance tab ───────── */
        function rpGateIco(state) {
          const icon = state === 'done' ? 'check' : state === 'fail' ? 'alert' : state === 'doing' ? 'clock' : 'info'
          return h('span', { className: `rp-gate-ico rp-${state}` }, rpIcon(icon))
        }

        const RP_LESSON_PUTS = { requirement: 'lessonPutRequirement', 'plan-check': 'lessonPutPlanCheck', plugin: 'lessonPutPlugin' }

        /** DSH #9 Q5: what the retrospective concluded, where its report is, and its lessons, each waiting for a person. */
        function rpRetroCard(ctx, chain, retro) {
          const issue = chain.aftercare?.outcome === 'done' ? chain.aftercare.resultIssue : undefined
          if (retro == null && typeof issue !== 'string') return null
          const card = (...rows) => h('div', { className: 'rp-card rp-problems-card rp-retro-card' }, h('div', { className: 'rp-doc-head' }, h('h2', {}, t('retroTitle'))), ...rows)
          if (retro == null) return card(h('p', { className: 'rp-card-why' }, t('retroNone').replace('{reason}', issue)))
          const lessons = Array.isArray(retro.lessons) ? retro.lessons : []
          const now = retro.defaults ?? null
          const file = now?.file ?? '.relay/defaults.json'
          const adopted = lessons.filter(lesson => lesson.decision?.adopted === true)
          const held = [...(now?.standingRulings ? [now.standingRulings] : []), ...(now?.planChecks ?? [])]
          const decide = (id, adopt) => { void ctx.act('relay/decideLesson', { chainId: chain.chainId, id, adopt, at: retro.at, seen: now?.seen ?? '' }) }
          return card(
            typeof issue === 'string' ? h('div', { className: 'rp-hint' }, t('retroLater').replace('{reason}', issue)) : null,
            h('p', { className: 'rp-card-why' }, retro.summary),
            typeof retro.report === 'string'
              ? h('div', { className: 'rp-hint' }, h('span', { className: 'rp-mono', style: { wordBreak: 'break-all' } }, retro.report), ' ', h(RpCopyPath, { text: retro.report }))
              : h('div', { className: 'rp-hint' }, t('retroNoReport')),
            now !== null && lessons.some(lesson => lesson.decision === undefined && lesson.put !== 'plugin') ? h('p', { className: 'rp-card-why' }, t('lessonsNote').replace('{file}', file)) : null,
            now?.issue !== undefined ? h('div', { className: 'rp-hint' }, t('lessonsBroken').replace('{file}', file).replace('{issue}', now.issue)) : null,
            lessons.length === 0 ? null : h('div', { className: 'rp-problem-list' }, lessons.map(lesson => h('div', { key: lesson.id, className: 'rp-problem-row' },
              h('div', { className: 'rp-r-main' },
                h('span', { className: 'rp-item-fid' }, lesson.id), ` · ${t(RP_LESSON_PUTS[lesson.put] ?? 'lessonPutPlugin')}${lesson.defects?.length > 0 ? ` · ${lesson.defects.join(' ')}` : ''} · `,
                h('span', lesson.put === 'plan-check' ? { className: 'rp-mono' } : {}, lesson.text)),
              lesson.decision !== undefined
                ? rpPill(t(lesson.decision.adopted ? 'lessonAdoptedPill' : 'lessonDismissedPill'), lesson.decision.adopted ? 'green' : 'amber')
                : lesson.put === 'plugin'
                  ? h('span', { className: 'rp-muted' }, t('lessonShownOnly'))
                  : h('div', { className: 'rp-card-actions' },
                    rpBtn(t('lessonAdopt'), () => decide(lesson.id, true), 'rp-btn-primary rp-btn-sm', { disabled: ctx.busy || now?.issue !== undefined }),
                    rpBtn(t('lessonDismiss'), () => decide(lesson.id, false), 'rp-btn-secondary rp-btn-sm', { disabled: ctx.busy })),
            ))),
            Number(retro.skipped ?? 0) > 0 ? h('div', { className: 'rp-hint' }, t('retroSkipped').replace('{n}', String(retro.skipped))) : null,
            now !== null && now.issue === undefined
              ? h('details', {}, h('summary', { className: 'rp-muted' }, t('lessonsNow')), held.length === 0 ? h('p', {}, t('lessonsEmpty')) : held.map((text, at) => h('p', { key: `held-${at}`, style: { whiteSpace: 'pre-wrap' } }, text)))
              : null,
            adopted.length > 0 ? h('div', { className: 'rp-hint' }, t('lessonsAdopted').replace('{file}', file)) : null,
            adopted.at(-1)?.decision.approved === false ? h('div', { className: 'rp-hint' }, t('lessonsUnapproved')) : null,
          )
        }

        const RP_WALK_KINDS = { 'no-entry': 'walkKindNoEntry', 'no-effect': 'walkKindNoEffect', 'broken-chain': 'walkKindBroken', 'fake-path': 'walkKindFake', other: 'walkKindOther' }

        /** DSH #8 Q2: what the walk through the delivery found, each finding waiting for a person to decide it. */
        function rpWalkCard(ctx, chain, walk) {
          const findings = Array.isArray(walk.findings) ? walk.findings : []
          const checked = Array.isArray(walk.checked) ? walk.checked : []
          const left = Array.isArray(walk.notChecked) ? walk.notChecked : []
          const decide = (id, defect) => { void ctx.act('relay/decideWalkFinding', { chainId: chain.chainId, id, defect, at: walk.at }) }
          const fallback = chain.aftercareWalk?.modelFallback
          return h('div', { className: 'rp-card rp-problems-card rp-walk-card' },
            h('div', { className: 'rp-doc-head' },
              h('h2', {}, t('walkTitle')),
              h('span', { className: 'rp-doc-path' }, t('walkCounts').replace('{n}', String(checked.length)).replace('{ran}', String(checked.filter(item => item.how === 'ran').length)).replace('{left}', String(left.length)))),
            walk.summary ? h('p', { className: 'rp-card-why' }, walk.summary) : null,
            findings.length > 0 ? h('p', { className: 'rp-card-why' }, t('walkNote')) : null,
            walk.codeMoved === true ? h('div', { className: 'rp-hint' }, t('walkMoved')) : null,
            typeof fallback === 'string' ? h('div', { className: 'rp-hint' }, t('walkFallback').replace('{model}', fallback)) : null,
            findings.length === 0
              ? h('div', { className: 'rp-hint', style: { marginBottom: '8px' } }, t('walkNone'))
              : h('div', { className: 'rp-problem-list' }, findings.map(finding => h('div', { key: finding.id, className: 'rp-problem-row' },
                h('div', { className: 'rp-r-main' },
                  h('span', { className: 'rp-item-fid' }, finding.id), finding.feature ? ` · ${finding.feature}` : '', ` · ${t(RP_WALK_KINDS[finding.kind] ?? 'walkKindOther')} · ${finding.what}`,
                  h('details', {},
                    h('summary', { className: 'rp-muted' }, `${t('walkSteps')} · ${t('walkEvidence')} · ${t(finding.confidence === 'ran' ? 'walkRan' : 'walkRead')}`),
                    finding.steps ? h('p', { style: { whiteSpace: 'pre-wrap' } }, `${t('walkSteps')}：${finding.steps}`) : null,
                    finding.evidence ? h('p', { style: { whiteSpace: 'pre-wrap' } }, `${t('walkEvidence')}：${finding.evidence}`) : null)),
                finding.decision === undefined
                  ? h('div', { className: 'rp-card-actions' },
                    rpBtn(t('walkRegister'), () => decide(finding.id, true), 'rp-btn-primary rp-btn-sm', { disabled: ctx.busy }),
                    rpBtn(t('walkDismiss'), () => decide(finding.id, false), 'rp-btn-secondary rp-btn-sm', { disabled: ctx.busy }))
                  : rpPill(finding.decision.defect === null ? t('walkDismissed') : t('walkRegistered').replace('{id}', finding.decision.defect), finding.decision.defect === null ? 'green' : 'amber'),
              ))),
            left.length > 0
              ? h('details', {}, h('summary', { className: 'rp-muted' }, `${t('walkNotChecked')} · ${left.length}`),
                left.map((item, at) => h('div', { key: `left-${at}`, className: 'rp-hint' }, `${item.journey}：${item.why}`)))
              : null,
          )
        }

        /** Reported problems and post-acceptance defects, in the new panel's own styling. */
        function RpProblemsCard({ ctx, chain, detail }) {
          const [what, setWhat] = useState('')
          const problems = Array.isArray(detail.problems) ? detail.problems : []
          const defects = Array.isArray(detail.defects) ? detail.defects : []
          const isDone = chain.status === 'done'
          const canReport = chain.status !== 'failed'
          const placeholder = isDone ? t('defectPlaceholder') : t('reportProblemPlaceholder')
          const submitLabel = isDone ? t('defectButton') : t('reportProblemButton')
          const outcome = problem => problem.status !== 'decided'
            ? t('problemOpen')
            : problem.verdict === 'not_real'
              ? `${t('problemNotReal')}${problem.reason ? `：${problem.reason}` : ''}`
              : problem.verdict === 'feature'
                ? `${t('problemFeature')} ${problem.feature ?? ''}`
                : `${t('problemElsewhere')} ${problem.ref ?? ''}`
          const submit = async (event) => {
            event.preventDefault()
            const text = what.trim()
            if (text.length === 0) return
            const result = await ctx.act('relay/reportProblem', { chainId: chain.chainId, what: text })
            if (result?.ok === true) setWhat('')
          }
          return h('div', { className: 'rp-card rp-problems-card' },
            h('div', { className: 'rp-doc-head' },
              h('h2', {}, isDone ? `${t('problemsTitle')} · ${t('defectsTitle')}` : t('problemsTitle')),
              h('span', { className: 'rp-doc-path' }, [t('problemsCount').replace('{n}', String(problems.length)), ...(defects.length > 0 ? [t('defectsCount').replace('{n}', String(defects.length))] : [])].join(' · ')),
            ),
            h('p', { className: 'rp-card-why' }, t('problemsNote')),
            problems.length === 0
              ? h('div', { className: 'rp-hint', style: { marginBottom: '8px' } }, t('problemsEmpty'))
              : h('div', { className: 'rp-problem-list' }, problems.map(problem => h('div', { key: problem.id, className: 'rp-problem-row' },
                h('div', { className: 'rp-r-main' },
                  h('span', { className: 'rp-item-fid' }, problem.id), ' ', problem.what ?? '',
                  problem.where ? h('span', { className: 'rp-muted' }, ` (${problem.where})`) : null),
                rpPill(problem.status === 'decided' ? `${t('problemDecided')} · ${outcome(problem)}` : outcome(problem), problem.status === 'decided' ? 'green' : 'amber'),
              ))),
            isDone && defects.length > 0
              ? h('div', { className: 'rp-problem-list' }, defects.slice(-12).map(defect => h('div', { key: `defect:${defect.id}`, className: 'rp-problem-row' },
                h('div', { className: 'rp-r-main' }, h('span', { className: 'rp-item-fid' }, defect.id), defect.feature ? ` · ${defect.feature}` : '', ` · ${String(defect.what ?? '').slice(0, 200)}`),
                rpPill(t('defectsTitle'), 'amber'),
              )))
              : null,
            canReport
              ? h('form', { className: 'rp-problem-form', onSubmit: submit },
                h('input', {
                  className: 'rp-text-input rp-problem-input', value: what, placeholder, 'aria-label': placeholder,
                  onChange: event => setWhat(event.target.value),
                }),
                h('button', { type: 'submit', className: 'rp-btn rp-btn-secondary rp-btn-sm', disabled: ctx.busy || what.trim().length === 0 }, submitLabel))
              : null,
          )
        }

        /** One root verification command, editable in place; saving goes through setVerify as before. */
        function RpVerifySettingRow({ ctx, chainId, slot, labelKey, value, disabled, locked = disabled, allowEmpty = false }) {
          const current = typeof value === 'string' ? value : ''
          const [editing, setEditing] = useState(false)
          const [text, setText] = useState(current)
          useEffect(() => { if (!editing) setText(current) }, [current, editing])
          // P36/F52: only the chain lock closes an open editor; transient ctx.busy disables controls but keeps the draft.
          useEffect(() => { if (locked === true) setEditing(false) }, [locked])
          const save = async (next) => {
            const outcome = await ctx.act('relay/setVerify', { chainId, featureId: slot, command: next.trim() })
            if (outcome?.ok === true) setEditing(false)
          }
          return h('div', { className: 'rp-verify-settings-row' },
            h('span', { className: 'rp-vs-name' }, t(labelKey)),
            editing
              ? h(React.Fragment, null,
                h('input', { className: 'rp-text-input rp-vs-input', value: text, disabled: ctx.busy || disabled || locked, 'aria-label': t(labelKey), onChange: event => setText(event.target.value) }),
                h('button', { type: 'button', className: 'rp-btn rp-btn-primary rp-btn-sm', disabled: ctx.busy || disabled || locked || (!allowEmpty && text.trim().length === 0), onClick: () => { void save(text) } }, t('save')),
                h('button', { type: 'button', className: 'rp-btn rp-btn-secondary rp-btn-sm', disabled: ctx.busy || disabled || locked, onClick: () => { setText(current); setEditing(false) } }, t('cancel')))
              : h(React.Fragment, null,
                h('code', { className: 'rp-vs-code' }, current.trim().length > 0 ? current : t('none')),
                allowEmpty && current.trim().length > 0
                  ? h('button', { type: 'button', className: 'rp-link-btn', disabled: disabled || locked, onClick: () => { void save('') } }, t('verifyClearRemote'))
                  : null,
                h('button', { type: 'button', className: 'rp-btn rp-btn-secondary rp-btn-sm', disabled: disabled || locked, onClick: () => { setEditing(true); setText(current) } }, t('edit'))),
          )
        }

        function RpVerifySettings({ ctx, chain, detail }) {
          const editable = rpCaps(chain, detail).verifyEditable === true
          const fields = [
            ['@full', 'verifyFullLabel', detail.verifyFull],
            ['@fast', 'verifyFastLabel', detail.verifyFast],
            ['@status', 'verifyStatusLabel', detail.statusCheck],
            ['@remote', 'verifyRemoteLabel', detail.remoteGate],
          ]
          return h('div', { className: 'rp-verify-settings' },
            fields.map(([slot, key, value]) => h(RpVerifySettingRow, {
              key: slot, ctx, chainId: chain.chainId, slot, labelKey: key, value, disabled: ctx.busy || !editable, locked: !editable, allowEmpty: slot === '@remote',
            })),
          )
        }

        function rpAcceptanceTab(ctx, chain, detail) {
          const features = Array.isArray(detail.features) ? detail.features : []
          const total = chain.featuresTotal ?? features.length
          const done = chain.featuresDone ?? features.filter(feature => feature.passes === true).length
          const allPass = total > 0 && done === total
          const review = chain.review ?? null
          const status = chain.status
          const awaiting = status === 'awaiting_acceptance'
          const doneStatus = status === 'done'
          const reviewing = status === 'reviewing'
          const failedStart = status === 'paused' && chain.pausedBy === 'review-failed'
          const failed = status === 'failed'
          const afterReview = review !== null && (review.outcome === 'passed' || review.outcome === 'uncovered' || review.skipped === 'unavailable' || review.skipped === 'disabled')
          const partial = features.filter(feature => feature.passes === true && typeof feature.coverage === 'string' && feature.coverage !== 'full')
          const pendingCoverage = partial.filter(feature => !coverageAccepted(feature))
          const flaky = Array.isArray(detail.finishFlaky) ? detail.finishFlaky : []
          const ciGaps = Array.isArray(detail.ciGaps) ? detail.ciGaps : []
          const finishProgress = detail.finishProgress ?? chain.finishProgress ?? null
          const counts = review?.counts ?? null
          const openProblems = (Array.isArray(detail.problems) ? detail.problems : []).filter(problem => problem?.status !== 'decided')
          const sessionsList = Array.isArray(detail.sessions) ? detail.sessions : []
          const reviewer = review?.sessionId ? sessionsList.find(session => session.sessionId === review.sessionId) : null
          const verdicts = counts === null ? null : [
            h('span', { key: 'match', className: 'rp-pill rp-green' }, `${t('verdict_match')} ${counts.match ?? 0}`),
            (counts.mismatch ?? 0) > 0 ? h('span', { key: 'mismatch', className: 'rp-pill rp-amber' }, `${t('verdict_mismatch')} ${counts.mismatch}`) : null,
            (counts.missing ?? 0) > 0 ? h('span', { key: 'missing', className: 'rp-pill rp-amber' }, `${t('verdict_missing')} ${counts.missing}`) : null,
            (counts.uncovered ?? 0) > 0 ? h('span', { key: 'uncovered', className: 'rp-pill rp-amber' }, `${t('verdict_uncovered')} ${counts.uncovered}`) : null,
          ]
          const failedNames = [...new Set((Array.isArray(finishProgress?.failed) ? finishProgress.failed : []).flatMap(item => (Array.isArray(item?.features) && item.features.length > 0 ? item.features : [t('rpVerifyFull')])))]
          // GitHub #124 5.10: a chain paused by a human, a handoff limit or a blocker cannot be finished from here until resumed.
          const finishBlocked = status === 'paused' && !['session', 'blocked'].includes(chain.pausedBy ?? '')
          const finishable = allPass && pendingCoverage.length === 0 && !doneStatus && !awaiting && !reviewing && !failedStart && !failed && chain.tamper == null && !finishBlocked
          const editableVerify = rpCaps(chain, detail).verifyEditable === true

          const gate1State = allPass && pendingCoverage.length === 0 ? 'done' : (failed ? 'fail' : (allPass ? 'doing' : 'doing'))
          const gate1Result = allPass && pendingCoverage.length === 0 ? '✓' : `${done} / ${total}`
          const gate1Desc = total === 0
            ? t('rpNoFeatures')
            : !allPass
              ? (failed ? (errorOf(chain) || t('rpFailedSentence')) : t('rpRemainFeatures').replace('{n}', String(total - done)))
              : pendingCoverage.length > 0
                ? t('rpPendingCoverageGate').replace('{n}', String(pendingCoverage.length))
                : partial.length > 0
                  ? t('rpPartialAcceptedGate').replace('{n}', String(partial.length))
                  : t('rpAllPassedGate')

          // H18: a review that reached its limit, was skipped or left no record did not pass; the page says nothing else.
          const reviewPassed = review != null && review.limitReached !== true && review.skipped == null
          let gate2State = 'todo'
          let gate2Result = t('rpNotStarted')
          if (doneStatus || awaiting) { gate2State = 'done'; gate2Result = rpReviewGateResult(review) }
          else if (failedStart || review?.outcome === 'failed') { gate2State = 'fail'; gate2Result = t('rpReviewFailedShort') }
          else if (reviewing) { gate2State = afterReview || review?.outcome === 'passed' ? 'done' : 'doing'; gate2Result = afterReview || review?.outcome === 'passed' ? '✓ ' + t('rpReviewPassedShort') : t('rpReviewRunningShort') }
          else if (review !== null && review.outcome === 'passed' && !doneStatus) { gate2State = 'done'; gate2Result = '✓ ' + t('rpReviewPassedShort') }
          const gate2Desc = []
          if (failedStart || (review?.outcome === 'failed' && !reviewing)) {
            gate2Desc.push(t('reviewFailedNote'))
            if (review?.summary) gate2Desc.push(review.summary)
            if (review?.error) gate2Desc.push(review.error)
          } else if (reviewing && !afterReview) {
            gate2Desc.push(t('reviewRunning'))
          } else if (review !== null) {
            if (review.skipped === 'unavailable') gate2Desc.push(t('reviewSkippedUnavailable'))
            if (review.skipped === 'disabled') gate2Desc.push(t('reviewSkippedDisabled'))
            if (review.limitReached === true) gate2Desc.push(t('reviewLimit').replace('{n}', String(review.round ?? 0)))
            if (verdicts !== null) gate2Desc.push(h('div', { key: 'verdicts', className: 'rp-pill-row', style: { marginTop: '5px' } }, ...verdicts))
            if (typeof review.summary === 'string' && review.summary.length > 0) {
              const summaryText = `${review.limitReached === true ? t('rpReviewFinalVerdict') : ''}${review.summary}`
              gate2Desc.push(review.summary.length > 180
                ? h('details', { key: 'summary', className: 'rp-review-details', style: { marginTop: '5px' } },
                  h('summary', {}, t('rpReviewSummary')),
                  h('div', { className: 'rp-review-text' }, summaryText))
                : h('div', { key: 'summary', style: { marginTop: '5px' } }, summaryText))
            }
            if (reviewer !== null) gate2Desc.push(h('div', { key: 'reviewer', style: { marginTop: '5px' } }, rpLink(`${t('rpOpenReviewer')} ${shortId(reviewer.sessionId)} ↗`, () => ctx.openSession(reviewer.sessionId))))
          } else if (!doneStatus && !awaiting) {
            gate2Desc.push(t('rpReviewLater'))
          }

          let gate3State = 'todo'
          let gate3Result = t('rpNotStarted')
          if (doneStatus || awaiting) { gate3State = 'done'; gate3Result = '✓ ' + (doneStatus || !reviewing ? t('rpFinalPassedShort') : t('rpFinalPassedShort')) }
          else if (reviewing && afterReview) { gate3State = 'doing'; gate3Result = finishProgress ? `${finishProgress.done ?? '?'}/${finishProgress.total ?? '?'}` : t('rpRunningShort') }
          else if (chain.finishing === true || finishProgress !== null) { gate3State = 'doing'; gate3Result = finishProgress ? `${finishProgress.done ?? '?'}/${finishProgress.total ?? '?'}` : t('rpRunningShort') }
          else if (status === 'active' && review !== null && review.outcome === 'passed') { gate3State = 'doing'; gate3Result = t('rpFinalNotSettled') }
          else if (failed && afterReview) { gate3State = 'fail'; gate3Result = t('rpVerifyFailedShort') }
          const gate3Desc = []
          if (doneStatus || awaiting) gate3Desc.push(t(reviewPassed ? 'rpFinalPassedDesc' : 'rpFinalRerunDesc'))
          else if (reviewing && afterReview) {
            gate3Desc.push(t('finishVerifying') + (finishProgress ? ` ${finishProgress.done}/${finishProgress.total}${rpDirectories(finishProgress)}${finishProgress.command ? ` · ${finishProgress.command}` : ''}` : ''))
            if (failedNames.length > 0) gate3Desc.push(h('div', { key: 'failed', className: 'rp-amber-text' }, t('finishFailed').replace('{n}', String(failedNames.length)).replace('{names}', failedNames.slice(0, 10).join('、'))))
          } else if (reviewing) gate3Desc.push(t('rpFinalAfterReview'))
          else if (status === 'active' && review !== null && review.outcome === 'passed') gate3Desc.push(t('rpFinalNotSettledDesc'))
          else gate3Desc.push(t('rpFinalLater'))
          if (review?.skipped === 'unavailable' && status === 'active' && review?.outcome === undefined) gate3Desc.push(t('rpFinalUnreviewed'))
          if (flaky.length > 0) gate3Desc.push(h('div', { key: 'flaky', className: 'rp-amber-text' }, `${t('flakyTitle')} ${flaky.map(item => `${item.command}（${item.exitCode ?? '?'}${typeof item.outputFile === 'string' ? ` → ${item.outputFile}` : ''}）`).join('；')}`))
          if (detail.verifyFullWaiver != null) gate3Desc.push(h('div', { key: 'waiver', className: 'rp-muted' }, `${t('rpWaivedOnce')}：${detail.verifyFullWaiver.reason ?? ''}`))
          if ((typeof detail.verifyFull === 'string' && detail.verifyFull.trim().length > 0) || (typeof detail.remoteGate === 'string' && detail.remoteGate.trim().length > 0)) {
            const canWaive = !['reviewing', 'awaiting_acceptance', 'done', 'failed'].includes(status)
            if (canWaive) gate3Desc.push(h('div', { key: 'waive', style: { marginTop: '5px' } }, rpLink(`${t('rpWaiveOnce')}…`, () => ctx.setModal({ type: 'waive', chainId: chain.chainId, text: '', error: null }))))
          }

          // X11: only a chain a person confirmed says so; requireHumanFinish off completes it with no one asked.
          const humanAccepted = review?.acceptedBy === 'human'
          const gate4State = doneStatus && humanAccepted ? 'done' : 'todo'
          const gate4 = h('div', { className: 'rp-gate rp-gate-4' },
            rpGateIco(gate4State),
            h('div', { className: 'rp-gate-body' },
              h('div', { className: 'rp-gate-top' }, h('span', { className: 'rp-gate-name' }, t('rpHumanConfirm'))),
              doneStatus
                ? [h('div', { key: 'desc', className: 'rp-gate-desc' }, t(humanAccepted ? 'rpAcceptedByHuman' : 'rpDoneNoHuman')),
                  humanAccepted
                    ? h('div', { key: 'strip', className: 'rp-done-strip' }, rpIcon('check', 'sm'), h('span', {}, t('rpAcceptedStrip')))
                    : h('div', { key: 'strip', className: 'rp-gate-desc' }, t('rpDoneNoHumanStrip'))]
                : awaiting
                  ? [h('div', { key: 'desc', className: 'rp-gate-desc' }, t('rpConfirmWarning')),
                    h('div', { key: 'actions', className: 'rp-gate-actions' },
                      rpBtn(t('acceptChain'), () => ctx.setModal({ type: 'accept', chainId: chain.chainId, error: null }), 'rp-btn-primary', { disabled: ctx.busy }),
                      rpBtn(t('rpRejectButton'), () => ctx.setModal({ type: 'reject', chainId: chain.chainId, text: '', error: null }), 'rp-btn-secondary', { disabled: ctx.busy }),
                    )]
                  : h('div', { className: 'rp-gate-desc' }, allPass && pendingCoverage.length === 0 ? t('rpFinalGateReady') : t('rpFinalGateWait')),
            ),
          )

          const riskItems = []
          for (const feature of partial) {
            const rest = feature.rest && typeof feature.rest === 'object'
              ? `${feature.rest.what ?? ''} → ${feature.rest.kind === 'feature' ? `${t('featuresLabel')} ${feature.rest.ref}` : feature.rest.ref}`
              : (typeof feature.rest === 'string' ? feature.rest : '')
            const accepted = coverageAccepted(feature)
            riskItems.push(h('div', { key: `partial:${feature.id}`, className: 'rp-risk-item rp-amber' }, rpIcon('info'),
              h('div', { className: 'rp-r-main' }, h('strong', {}, `${feature.id} ${feature.title ?? ''}`), ` — ${label('coverage', feature.coverage)}（${rest || t('restMissing')}）${accepted ? ` · ${feature.acceptedBy === 'review' ? t('acceptedByReview') : t('rpNoteAccepted')}` : ` · ${t('rpNotePendingAccept')}`}`),
              rpLink(t('rpView'), () => ctx.setDrawer({ chainId: chain.chainId, featureId: feature.id }), 'rp-r-action')))
          }
          for (const feature of features) {
            const { sentBack = 0, replans = 0 } = feature.attempts ?? {}
            if (sentBack === 0 && replans === 0) continue
            const often = [...(sentBack > 0 ? [t('rpAttemptsReviews').replace('{n}', String(sentBack))] : []), ...(replans > 0 ? [t('rpAttemptsReplans').replace('{n}', String(replans))] : [])]
            riskItems.push(h('div', { key: `attempts:${feature.id}`, className: 'rp-risk-item' }, rpIcon('info'),
              h('div', { className: 'rp-r-main' }, h('strong', {}, `${feature.id} ${feature.title ?? ''}`), ` — ${often.join(' · ')}`),
              rpLink(t('rpView'), () => ctx.setDrawer({ chainId: chain.chainId, featureId: feature.id }), 'rp-r-action')))
          }
          if (flaky.length > 0) riskItems.push(h('div', { key: 'flaky', className: 'rp-risk-item rp-amber' }, rpIcon('alert'), h('div', { className: 'rp-r-main' }, h('strong', {}, t('flakyTitle')), `：${flaky.map(item => item.command).join('；')}`)))
          if (ciGaps.length > 0) riskItems.push(h('div', { key: 'ci', className: 'rp-risk-item rp-amber' }, rpIcon('info'), h('div', { className: 'rp-r-main' }, h('strong', {}, t('ciGapsTitle')), `：${ciGaps.map(gap => `${gap.workflow} · ${gap.job} · ${gap.step}`).join('；')}`)))
          const textOnly = features.filter(feature => feature.passes === true && feature.verifyTextOnly === true)
          if (textOnly.length > 0) riskItems.push(h('div', { key: 'textonly', className: 'rp-risk-item rp-amber' }, rpIcon('info'), h('div', { className: 'rp-r-main' }, h('strong', {}, t('textOnlyVerifyTitle')), `：${textOnly.map(feature => feature.id).join(t('sep'))}`)))
          // O-6 / F49: make text-only verification prominent at the top of the acceptance page, not only in the risk list.
          const textOnlyNotice = textOnly.length > 0
            ? h('div', { className: 'rp-notice rp-amber rp-textonly-banner', role: 'alert', style: { margin: '8px 0' } }, rpIcon('alert'), h('span', { className: 'rp-grow' }, t('rpTextOnlyAcceptanceBanner').replace('{features}', textOnly.map(feature => feature.id).join(t('sep')))))
            : null
          const loose = detail.uncommittedDelivery ?? null
          if (awaiting && loose !== null) riskItems.push(h('div', { key: 'uncommitted', className: 'rp-risk-item rp-amber' }, rpIcon('alert'), h('div', { className: 'rp-r-main' }, h('strong', {}, t('uncommittedTitle').replace('{n}', String(loose.count ?? loose.files.length))), `：${loose.files.slice(0, 10).join(t('sep'))}${(loose.count ?? 0) > 10 ? '…' : ''}。${t('uncommittedReason').replace('{reason}', () => String(loose.reason ?? ''))}`)))
          if (awaiting && openProblems.length > 0) riskItems.push(h('div', { key: 'problems', className: 'rp-risk-item rp-amber' }, rpIcon('alert'), h('div', { className: 'rp-r-main' }, h('strong', {}, t('openProblemsTitle')), `：${openProblems.map(problem => `${problem.id} ${problem.what ?? ''}`).join('；')}`)))
          const defects = Array.isArray(detail.defects) ? detail.defects : []
          if (defects.length > 0) riskItems.push(h('div', { key: 'defects', className: 'rp-risk-item rp-amber' }, rpIcon('info'), h('div', { className: 'rp-r-main' }, h('strong', {}, t('defectsTitle')), `：${defects.slice(-12).map(defect => `${defect.id}${defect.feature ? ` · ${defect.feature}` : ''} · ${String(defect.what ?? '').slice(0, 200)}`).join('；')}`)))
          if (riskItems.length === 0) {
            riskItems.push(h('div', { key: 'none', className: 'rp-risk-item' }, rpIcon('info'), h('div', { className: 'rp-r-main' }, t('rpNoRisks'))))
          }

          const head = h('div', { className: 'rp-acc-head' },
            (() => {
              const status = ctx.statusOf(chain)
              const tone = status.pill === 'ok' || status.pill === 'done' ? 'green' : status.pill === 'fail' ? 'red' : status.pill === 'act' ? 'amber' : status.pill === 'run' ? 'blue' : 'gray'
              return h('div', { className: 'rp-acc-head-row' }, h('h2', { className: 'rp-acc-title' }, t('rpAcceptance')), rpPill(status.label, tone))
            })(),
            h('p', { className: 'rp-acc-sub' }, doneStatus ? t('rpAcceptanceDoneSub') : awaiting ? (reviewPassed ? t('rpAcceptanceAwaitSub') : t('rpAcceptanceAwaitSubUnreviewed').replace('{review}', rpReviewEndText(review))) : reviewing ? t('rpAcceptanceReviewSub') : failedStart ? t('rpAcceptanceReviewFailSub') : t('rpAcceptanceSub')),
          )
          const gate = (key, state, name, num, result, desc, extra) => h('div', { key, className: 'rp-gate' },
            rpGateIco(state),
            h('div', { className: 'rp-gate-body' },
              h('div', { className: 'rp-gate-top' }, h('span', { className: 'rp-gate-name' }, name), num ? h('span', { className: 'rp-gate-num' }, num) : null, h('span', { className: `rp-gate-result${state === 'done' ? '' : ' rp-muted'}` }, result)),
              h('div', { className: 'rp-gate-desc' }, ...(Array.isArray(desc) ? desc : [desc])),
              extra ?? null,
            ),
          )

          const finishForm = finishable ? h('div', { className: 'rp-card', style: { marginTop: '12px' } },
            h('div', { className: 'rp-overline' }, t('rpFinishTitle')),
            h('p', { className: 'rp-card-why', style: { marginTop: '4px' } }, t('rpFinishWhy')),
            h('div', { className: 'rp-modal-field', style: { marginBottom: '10px' } },
              h('textarea', { className: 'rp-textarea', placeholder: t('rpFinishPlaceholder'), 'aria-label': t('rpFinishPlaceholder'), value: ctx.finishEvidence, onChange: event => ctx.setFinishEvidence(event.target.value) })),
            h('div', { className: 'rp-card-actions' }, rpBtn(t('rpStartFinish'), () => { void ctx.act('relay/finishChain', { chainId: chain.chainId, evidence: String(ctx.finishEvidence ?? '').trim() }) }, 'rp-btn-primary', { disabled: ctx.busy || String(ctx.finishEvidence ?? '').trim().length === 0 })),
          ) : (!doneStatus && !awaiting && !reviewing && !failedStart && !failed && chain.tamper == null && allPass && pendingCoverage.length === 0 && finishBlocked)
            ? h('div', { className: 'rp-card rp-notice rp-amber', style: { marginTop: '12px' } }, rpIcon('info'), h('span', { className: 'rp-grow' }, t('rpFinishPaused')))
            : null
          const reviewRestart = (reviewing || failedStart)
            ? h('div', { className: 'rp-gate-actions rp-compat', style: { padding: '0 0 10px 32px' } },
              h(ConfirmButton, {
                disabled: ctx.busy, confirmLabel: t('confirm'),
                onConfirm: () => { void ctx.act('relay/restartReview', { chainId: chain.chainId }) },
              }, t('reviewRestart')))
            : null

          return h(React.Fragment, null,
            h('div', { className: 'rp-card rp-acc-card' },
              head,
              textOnlyNotice,
              h('div', { className: 'rp-gate-list' },
                gate('g1', gate1State, t('rpGateDone'), `${done} / ${total}`, gate1Result, gate1Desc,
                  allPass && pendingCoverage.length === 0 ? null : h('div', { key: 'g1-go', className: 'rp-gate-actions' }, rpLink(`${t('rpGoFeatures')} ▸`, () => ctx.openTab('features')))),
                gate('g2', gate2State, t('rpGateReview'), review !== null ? t('rpRoundN').replace('{n}', String(review.round ?? 0)) : null, gate2Result, gate2Desc.length > 0 ? gate2Desc : t('rpReviewLater')),
                gate('g3', gate3State, t('rpGateFinal'), null, gate3Result, gate3Desc.length > 0 ? gate3Desc : t('rpFinalLater')),
                gate4,
              ),
              reviewRestart,
            ),
            finishForm,
            h('div', { className: 'rp-risk-title' }, t('rpNeedKnow')),
            h('div', { className: 'rp-risk-card' }, ...riskItems),
            h('details', { className: 'rp-acc-details' },
              h('summary', {}, rpIcon('chevR', 'sm'), h('span', {}, t('rpVerifySettings'))),
              h('div', { className: 'rp-details-body' },
                editableVerify
                  ? h(RpVerifySettings, { ctx, chain, detail })
                  : h('div', { className: 'rp-hint' }, t('rpVerifyLocked')),
              ),
            ),
            detail.walk != null ? rpWalkCard(ctx, chain, detail.walk) : null,
            rpRetroCard(ctx, chain, detail.retro),
            h(RpProblemsCard, { ctx, chain, detail }),
            h('div', { className: 'rp-acc-footer' }, h('span', { className: 'rp-note' }, t('rpAcceptFootNote'))),
          )
        }

        /* ───────── modal ───────── */
        function rpModalField(ctx, labelText, placeholder) {
          return h('div', { className: 'rp-modal-field' },
            h('label', { htmlFor: 'rp-modal-text' }, labelText),
            h('textarea', {
              id: 'rp-modal-text', className: 'rp-textarea', placeholder,
              value: ctx.modal.text ?? '',
              onChange: event => ctx.setModal({ ...ctx.modal, text: event.target.value, error: null }),
            }),
          )
        }

        function rpModal(ctx) {
          const modal = ctx.modal
          if (modal === null || modal === undefined) return null
          if (typeof modal.chainId === 'string' && typeof ctx.busyFor === 'function') ctx = { ...ctx, busy: ctx.busyFor(modal.chainId) }
          const close = () => ctx.setModal(null)
          const fail = text => ctx.setModal({ ...ctx.modal, error: text })
          const fieldError = ctx.modal.error ? h('div', { className: 'rp-modal-error', role: 'alert' }, ctx.modal.error) : null
          // DSH #6 L16: an answer that comes after this dialog gave way to another says nothing in that one.
          const here = change => prev => (prev?.type === modal.type && prev.chainId === modal.chainId ? change(prev) : prev ?? null)
          const submitWith = async (endpoint, args, validate) => {
            const problem = validate !== undefined ? validate() : null
            if (problem) { fail(problem); return }
            const outcome = await ctx.act(endpoint, args)
            if (outcome?.ok === true) ctx.setModal(here(() => null))
            else if (outcome?.ok === false) ctx.setModal(here(prev => ({ ...prev, error: outcome.failure || t('actionFailed') })))
          }
          let body = null
          let title = ''
          let subtitle = null
          if (modal.type === 'accept') {
            const chain = ctx.chainsById.get(modal.chainId)
            const detail = ctx.details[modal.chainId] ?? null
            const review = chain?.review ?? null
            title = t('rpAcceptModalTitle').replace('{title}', chain?.title ?? '')
            subtitle = t('rpAcceptModalSub')
            const features = detail?.features ?? []
            const partial = features.filter(feature => feature.passes === true && typeof feature.coverage === 'string' && feature.coverage !== 'full')
            const reused = features.filter(feature => rpRunReused(feature.verification)).map(feature => feature.id)
            body = h(React.Fragment, null,
              h('ul', { className: 'rp-modal-list' },
                h('li', {}, rpIcon('check', 'xs'), h('span', {}, t('rpAcceptModalFeatures').replace('{done}', String(chain?.featuresDone ?? 0)).replace('{total}', String(chain?.featuresTotal ?? features.length)), partial.length > 0 ? `（${t('rpPartialCount').replace('{n}', String(partial.length))}）` : '')),
                h('li', {}, rpIcon('check', 'xs'), h('span', {}, t('rpAcceptModalReview'), ' ', review === null || review.skipped !== undefined || review.limitReached === true ? rpReviewEndText(review) : t('rpStatReview').replace('{n}', String(review.round ?? '?')))),
                h('li', {}, rpIcon('check', 'xs'), h('span', {}, t('rpAcceptModalFinal'))),
                reused.length > 0 ? h('li', {}, rpIcon('alert', 'xs'), h('span', {}, t('rpAcceptModalReused').replace('{n}', String(reused.length)).replace('{ids}', `${reused.slice(0, 20).join('、')}${reused.length > 20 ? '…' : ''}`))) : null,
              ),
              h('div', { className: 'rp-modal-warn' }, rpIcon('alert', 'sm'), h('span', {}, t('rpAcceptModalWarn'))),
              fieldError,
              h('div', { className: 'rp-modal-actions' },
                rpBtn(t('cancel'), close, 'rp-btn-secondary'),
                rpBtn(t('acceptChain'), () => { void submitWith('relay/acceptChain', { chainId: modal.chainId, ...(typeof review?.submittedAt === 'string' ? { seen: review.submittedAt } : {}) }) }, 'rp-btn-primary', { disabled: ctx.busy }),
              ),
            )
          } else if (modal.type === 'reject') {
            const chain = ctx.chainsById.get(modal.chainId)
            title = t('rpRejectModalTitle').replace('{title}', chain?.title ?? '')
            subtitle = t('rpRejectModalSub')
            body = h(React.Fragment, null,
              rpModalField(ctx, t('rpRejectReason'), t('rpRejectPlaceholder')),
              fieldError,
              h('div', { className: 'rp-modal-actions' },
                rpBtn(t('cancel'), close, 'rp-btn-secondary'),
                rpBtn(t('rejectChain'), () => { void submitWith('relay/rejectChain', { chainId: modal.chainId, reason: String(modal.text ?? '').trim() }, () => (String(modal.text ?? '').trim().length === 0 ? t('rpReasonRequired') : null)) }, 'rp-btn-danger', { disabled: ctx.busy }),
              ),
            )
          } else if (modal.type === 'pause-review') {
            title = t('rpPauseReviewTitle')
            subtitle = ctx.chainsById.get(modal.chainId)?.title ?? ''
            body = h(React.Fragment, null,
              h('ul', { className: 'rp-modal-list' },
                h('li', {}, rpIcon('alert', 'xs'), h('span', {}, t('rpPauseReviewCancels'))),
                h('li', {}, rpIcon('check', 'xs'), h('span', {}, t('rpPauseReviewReopens'))),
              ),
              fieldError,
              h('div', { className: 'rp-modal-actions' },
                rpBtn(t('cancel'), close, 'rp-btn-secondary'),
                rpBtn(t('rpPauseCancelReview'), () => {
                  void (async () => {
                    const outcome = await ctx.act('relay/setPaused', { chainId: modal.chainId, paused: true })
                    if (outcome?.ok !== true) { ctx.setModal(prev => (prev === null ? null : { ...prev, error: outcome?.failure || t('actionFailed') })); return }
                    ctx.setModal(null)
                    ctx.say(t('rpPausedReviewNotice'))
                  })()
                }, 'rp-btn-danger', { disabled: ctx.busy }),
              ),
            )
          } else if (modal.type === 'handoff') {
            title = t('rpHandoffModalTitle')
            subtitle = t('rpHandoffModalSub')
            body = h(React.Fragment, null,
              h('div', { className: 'rp-modal-warn' }, rpIcon('alert', 'sm'), h('span', {}, t('rpHandoffNote'))),
              fieldError,
              h('div', { className: 'rp-modal-actions' },
                rpBtn(t('cancel'), close, 'rp-btn-secondary'),
                rpBtn(t('confirmHandoff'), () => { void submitWith('relay/handoffNow', { chainId: modal.chainId }) }, 'rp-btn-primary', { disabled: ctx.busy }),
              ),
            )
          } else if (modal.type === 'delete') {
            const chain = ctx.chainsById.get(modal.chainId)
            const detail = ctx.details[modal.chainId] ?? null
            const sessions = Array.isArray(detail?.sessions) ? detail.sessions : []
            title = t('deleteConfirmTitle')
            subtitle = chain?.title ?? ''
            body = h(React.Fragment, null,
              detail?.truthDir ? h('div', { className: 'rp-modal-sub rp-mono' }, detail.truthDir) : null,
              h('ul', { className: 'rp-modal-list' },
                h('li', {}, rpIcon('check', 'xs'), h('span', {}, t('deleteKeepsSessions').replace('{count}', String(sessions.length)).replace('{ids}', sessions.map(session => shortId(session.sessionId)).filter(Boolean).join(' · ') || t('none')))),
                h('li', {}, rpIcon('check', 'xs'), h('span', {}, t('deleteGoalNote'))),
                h('li', {}, rpIcon('check', 'xs'), h('span', {}, t('deleteGitNote'))),
                h('li', {}, rpIcon('check', 'xs'), h('span', {}, t('deleteTrashNote'))),
              ),
              fieldError,
              h('div', { className: 'rp-modal-actions' },
                rpBtn(t('cancel'), close, 'rp-btn-secondary'),
                rpBtn(t('confirmDelete'), () => {
                  void (async () => {
                    let outcome
                    try {
                      outcome = await ctx.act('relay/deleteChain', { chainId: modal.chainId })
                    } catch (failure) {
                      outcome = { ok: false, failure: messageOf(failure) }
                    }
                    // F17: a refused delete says why inside the confirmation; the page banner is behind the scrim.
                    if (outcome?.ok === true) { ctx.setModal(here(() => null)); ctx.afterDelete() }
                    else ctx.setModal(here(prev => ({ ...prev, error: outcome?.failure || t('actionFailed') })))
                  })()
                }, 'rp-btn-danger', { disabled: ctx.busy }),
              ),
            )
          } else if (modal.type === 'purge') {
            title = t('rpPurgeTitle')
            subtitle = t('rpPurgeSub')
            body = h(React.Fragment, null,
              h('div', { className: 'rp-modal-warn' }, rpIcon('alert', 'sm'), h('span', {}, t('rpPurgeWarn'))),
              fieldError,
              h('div', { className: 'rp-modal-actions' },
                rpBtn(t('cancel'), close, 'rp-btn-secondary'),
                rpBtn(t('rpPurgeButton'), () => { void submitWith('relay/purgeChain', { chainId: modal.chainId }) }, 'rp-btn-danger', { disabled: ctx.busy }),
              ),
            )
          } else if (modal.type === 'waive') {
            title = t('rpWaiveModalTitle')
            subtitle = t('rpWaiveModalSub')
            body = h(React.Fragment, null,
              rpModalField(ctx, t('rpWaiveReason'), t('rpWaivePlaceholder')),
              fieldError,
              h('div', { className: 'rp-modal-actions' },
                rpBtn(t('cancel'), close, 'rp-btn-secondary'),
                rpBtn(t('rpWaiveButton'), () => { void submitWith('relay/waiveVerifyFull', { chainId: modal.chainId, reason: String(modal.text ?? '').trim() }, () => (String(modal.text ?? '').trim().length === 0 ? t('rpReasonRequired') : null)) }, 'rp-btn-primary', { disabled: ctx.busy }),
              ),
            )
          } else if (modal.type === 'overturn') {
            title = t('rpOverturnModalTitle')
            subtitle = t('rpOverturnModalSub')
            body = h(React.Fragment, null,
              rpModalField(ctx, t('rpOverturnNote'), t('rpOverturnPlaceholder')),
              fieldError,
              h('div', { className: 'rp-modal-actions' },
                rpBtn(t('cancel'), close, 'rp-btn-secondary'),
                rpBtn(t('rpOverturnButton'), () => { void submitWith('relay/decideRulings', { chainId: modal.chainId, ids: [modal.rulingId], confirm: false, note: String(modal.text ?? '').trim(), seen: { [modal.rulingId]: modal.rulingSeen } }, () => (String(modal.text ?? '').trim().length === 0 ? t('rpReasonRequired') : null)) }, 'rp-btn-primary', { disabled: ctx.busy }),
              ),
            )
          } else if (modal.type === 'origin') {
            title = t('rpOriginModalTitle')
            subtitle = t('rpOriginModalSub')
            body = h(React.Fragment, null,
              rpModalField(ctx, t('rpOriginReason'), t('rpOriginPlaceholder')),
              fieldError,
              h('div', { className: 'rp-modal-actions' },
                rpBtn(t('cancel'), close, 'rp-btn-secondary'),
                rpBtn(t('originGapsDismiss'), () => {
                  void submitWith('relay/decideOriginGaps', { chainId: modal.chainId, hand: false, reason: String(modal.text ?? '').trim(), seen: JSON.stringify(modal.items ?? []) }, () => (String(modal.text ?? '').trim().length === 0 ? t('rpReasonRequired') : null))
                }, 'rp-btn-primary', { disabled: ctx.busy }),
              ),
            )
          } else if (modal.type === 'dialog') {
            const chain = ctx.chainsById.get(modal.chainId)
            const detail = ctx.details[modal.chainId] ?? null
            title = modal.title || ''
            body = h(React.Fragment, null,
              chain !== undefined && detail !== null
                ? h('div', { className: 'rp-compat rp-dialog-compat' }, h(TamperCard, { chain, detail, onAct: ctx.actRaw, busy: ctx.busy }))
                : h('div', { className: 'rp-hint' }, t('rpLoading')),
              h('div', { className: 'rp-modal-actions' }, rpBtn(t('rpClose'), close, 'rp-btn-secondary')),
            )
          }
          if (body === null) return null
          return h('div', { className: 'rp-modal-scrim', onClick: event => { if (event.target === event.currentTarget) close() } },
            h('div', { className: 'rp-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': title, tabIndex: -1 },
              h('h3', { className: 'rp-modal-title' }, title),
              subtitle !== null ? h('p', { className: 'rp-modal-sub' }, subtitle) : null,
              body,
            ),
          )
        }

        /* ───────── settings & trash pages ───────── */
        /** DSH #8 Q1: the Host's models, offered while typing one; without an answer the field is typed freely. */
        function RpModelOptions({ id }) {
          const [models, setModels] = useState([])
          useEffect(() => {
            let live = true
            call('relay/listModels').then((answer) => { if (live && Array.isArray(answer?.models)) setModels(answer.models) }, () => {})
            return () => { live = false }
          }, [])
          return h('datalist', { id }, models.map(model => h('option', { key: model.value, value: model.value }, model.name)))
        }

        /** L17: the settings page's Feishu test card (relay/feishuTest → the sidecar's sendTest): sent, or why not. */
        function RpFeishuTest() {
          const [busy, setBusy] = useState(false)
          const [result, setResult] = useState(null)
          const send = async () => {
            setBusy(true)
            setResult(null)
            try {
              const answer = await call('relay/feishuTest')
              setResult({ ok: answer?.ok === true, text: String(answer?.message ?? '') })
            } catch (failure) {
              setResult({ ok: false, text: messageOf(failure) })
            } finally {
              setBusy(false)
            }
          }
          return h('div', { className: 'rp-set-row' },
            h('div', { className: 'rp-set-left' },
              h('div', { className: 'rp-set-label' }, t('rpFeishuTest')),
              h('div', { className: 'rp-set-help' }, t('rpFeishuTestHint')),
              result === null ? null : h('div', { className: `rp-rulings-note rp-${result.ok ? 'ok' : 'err'}`, role: 'status' }, result.text)),
            h('div', { className: 'rp-set-ctl' },
              h('button', { type: 'button', className: 'rp-btn rp-btn-secondary rp-btn-sm', disabled: busy, onClick: send }, t('rpFeishuTest'))))
        }

        /**
         * The plugin settings page in the workbench layout. It shares the
         * config editor state, inline validation and save path with the bundle
         * config card, and groups fields by intent: common fields come first,
         * the rest sit under "More options".
         */
        function RpSettingsForm({ ctx }) {
          const editor = useConfigEditor()
          const [expanded, setExpanded] = useState({})
          const [editingSecret, setEditingSecret] = useState(null)
          const expandedMap = expanded !== null && typeof expanded === 'object' ? expanded : {}

          if (editor.loading && editor.config === null) {
            return h('div', { className: 'rp-card', style: { marginTop: '14px', padding: '18px' } }, h('div', { className: 'rp-hint' }, t('loading')))
          }
          if (editor.error !== null) {
            return h('div', { className: 'rp-notice rp-red', style: { marginTop: '14px' } }, rpIcon('alert', 'sm'), h('div', { className: 'rp-grow' }, `${t('failed')}: ${editor.error}`), rpLink(t('refresh'), () => { void editor.load() }))
          }
          const config = editor.config
          if (config === null || config === undefined) return null
          const baseline = editor.baseline ?? {}
          const { editable, busy, dirty, issues, valid, status } = editor
          const changedKeys = configChangedKeys(config, baseline)
          const changedSet = new Set(changedKeys)
          const locked = !editable || busy

          const rowFor = (field) => {
            const id = `rp-set-field-${field.key}`
            const value = config[field.key]
            const issue = issues[field.key]
            const modified = changedSet.has(field.key)
            const describedBy = issue === undefined ? undefined : `${id}-err`
            let control = null
            if (field.kind === 'boolean') {
              control = h('label', { className: 'rp-switch' },
                h('input', { id, type: 'checkbox', role: 'switch', checked: value === true, disabled: locked, 'aria-describedby': describedBy, onChange: event => editor.setField(field.key, event.target.checked) }),
                h('span', { 'aria-hidden': true }))
            } else if (field.kind === 'select') {
              control = h('select', { id, className: 'rp-text-input', value: typeof value === 'string' ? value : '', disabled: locked, 'aria-describedby': describedBy, onChange: event => editor.setField(field.key, event.target.value) },
                field.options.map(option => h('option', { key: option.value, value: option.value }, t(`cfg_${field.key}_opt_${option.value}`))))
            } else if (field.secret === true) {
              const stored = baseline[field.key]
              const isSet = value === CONFIG_SECRET_SET
              const active = editingSecret === field.key || (typeof value === 'string' && value !== '' && value !== stored && value !== CONFIG_SECRET_SET)
              if (!active) {
                control = h('div', { className: 'rp-secret-ctl' },
                  h('span', { className: `rp-secret-value${isSet ? ' rp-set' : ''}` }, isSet ? t('rpSecretSet') : t('rpSecretNotSet')),
                  h('button', { type: 'button', className: 'rp-btn rp-btn-secondary rp-btn-sm', disabled: locked, onClick: () => setEditingSecret(field.key) }, isSet ? t('rpSecretChange') : t('rpSecretSetAction')),
                  isSet ? h('button', { type: 'button', className: 'rp-btn rp-btn-ghost rp-btn-sm rp-secret-clear', disabled: locked, onClick: () => { setEditingSecret(null); editor.setField(field.key, '') } }, t('rpSecretClear')) : null)
              } else {
                control = h('div', { className: 'rp-secret-ctl' },
                  h('input', { id, className: 'rp-text-input rp-secret-input', type: 'password', autoComplete: 'off', value: value === CONFIG_SECRET_SET ? '' : (typeof value === 'string' ? value : ''), placeholder: isSet ? t('rpSecretNewPlaceholder') : t('rpSecretSetPlaceholder'), disabled: locked, 'aria-invalid': issue === undefined ? undefined : 'true', 'aria-describedby': describedBy, onChange: event => editor.setField(field.key, event.target.value === '' && stored === CONFIG_SECRET_SET ? CONFIG_SECRET_SET : event.target.value) }),
                  h('button', { type: 'button', className: 'rp-btn rp-btn-ghost rp-btn-sm', disabled: busy, onClick: () => { editor.setField(field.key, stored); setEditingSecret(null) } }, t('rpSecretCancel')))
              }
            } else {
              const hasDraft = Object.prototype.hasOwnProperty.call(editor.drafts, field.key)
              const shown = hasDraft ? editor.drafts[field.key] : configText(value)
              control = h('input', {
                id,
                className: field.kind === 'text' || field.kind === 'list' ? 'rp-text-input' : 'rp-num-input',
                type: 'text',
                inputMode: field.kind === 'int' ? 'numeric' : (field.kind === 'number' ? 'decimal' : undefined),
                autoComplete: 'off',
                spellCheck: false,
                value: shown,
                list: field.suggest === 'models' ? `${id}-models` : undefined,
                disabled: locked,
                'aria-invalid': issue === undefined ? undefined : 'true',
                'aria-describedby': describedBy,
                onChange: event => field.kind === 'text' || field.kind === 'list' ? editor.setField(field.key, event.target.value) : editor.setNumberField(field.key, event.target.value),
              })
              if (field.suggest === 'models') control = h(React.Fragment, {}, control, h(RpModelOptions, { id: `${id}-models` }))
            }
            return h('div', { key: field.key, className: `rp-set-row${modified ? ' is-modified' : ''}${issue === undefined ? '' : ' is-invalid'}` },
              h('div', { className: 'rp-set-left' },
                h('label', { className: 'rp-set-label', htmlFor: id }, t(`cfg_${field.key}_label`), modified ? h('span', { className: 'rp-set-dot', title: t('rpModified'), 'aria-hidden': true }) : null),
                h('div', { className: 'rp-set-help' }, t(`cfg_${field.key}_hint`)),
                issue === undefined ? null : h('div', { id: `${id}-err`, className: 'rp-set-error', role: 'alert' }, issue)),
              h('div', { className: 'rp-set-ctl' }, control, field.unit === undefined ? null : h('span', { className: 'rp-unit' }, t(`cfg_unit_${field.unit}`))),
            )
          }

          const groups = CONFIG_GROUPS.map((group) => {
            const common = group.fields.filter(field => field.primary === true)
            const extra = group.fields.filter(field => field.primary !== true)
            const groupChanged = group.fields.filter(field => changedSet.has(field.key)).length
            const hiddenChanged = extra.filter(field => changedSet.has(field.key)).length
            const extraInvalid = extra.some(field => issues[field.key] !== undefined)
            const open = expandedMap[group.id] === true || extraInvalid
            return h('section', { key: group.id, className: 'rp-sg' },
              h('div', { className: 'rp-sg-head' },
                h('div', { className: 'rp-sg-head-main' },
                  h('h2', { className: 'rp-sg-title' }, t(`cfg_group_${group.id}_title`)),
                  group.desc === undefined ? null : h('p', { className: 'rp-sg-desc' }, t(`cfg_group_${group.id}_desc`))),
                groupChanged > 0 ? h('span', { className: 'rp-sg-changed' }, t('rpGroupChanged').replace('{n}', String(groupChanged))) : null),
              common.map(rowFor),
              extra.length === 0 ? null : h('div', { className: 'rp-sg-more-wrap' },
                open ? extra.map(rowFor) : null,
                h('button', { type: 'button', className: `rp-sg-more${open ? ' rp-open' : ''}`, 'aria-expanded': open ? 'true' : 'false', onClick: () => setExpanded(previous => ({ ...(previous !== null && typeof previous === 'object' ? previous : {}), [group.id]: !((previous !== null && typeof previous === 'object' && previous[group.id] === true) || extraInvalid) })) },
                  rpIcon('chevR', 'sm'),
                  h('span', {}, open ? t('rpHideOptions') : t('rpMoreOptions')),
                  h('span', { className: 'rp-sg-more-count' }, String(extra.length)),
                  hiddenChanged > 0 && !open ? h('span', { className: 'rp-sg-more-changed' }, t('rpGroupChanged').replace('{n}', String(hiddenChanged))) : null)),
              group.fields.some(field => field.key === 'feishuAppId') ? h(RpFeishuTest, { key: 'feishu-test' }) : null)
          })

          const changedCount = changedKeys.length
          const showBar = dirty || busy || status !== null
          return h('div', { className: 'rp-settings-form' },
            editable ? null : h('div', { className: 'rp-notice', style: { marginTop: '14px' } }, rpIcon('info', 'sm'), h('div', { className: 'rp-grow' }, t('readonlyHost'))),
            groups,
            showBar ? h('div', { className: 'rp-set-bar' },
              status !== null
                ? h('span', { className: `rp-set-status rp-rulings-note rp-${status.kind === 'ok' ? 'ok' : 'err'}`, role: 'status' }, status.text)
                : h('span', { className: 'rp-set-status' }, `${t('rpUnsavedCount').replace('{n}', String(changedCount))}${valid ? '' : ` · ${t('rpFixIssues')}`}`),
              h('span', { className: 'rp-spacer' }),
              h('button', { type: 'button', className: 'rp-btn rp-btn-secondary rp-btn-sm', disabled: busy || !dirty, onClick: () => { setEditingSecret(null); editor.discard() } }, t('rpDiscardChanges')),
              h('button', { type: 'button', className: 'rp-btn rp-btn-primary rp-btn-sm', disabled: !editable || busy || !dirty || !valid, onClick: () => { void editor.save().then((ok) => { if (ok) setEditingSecret(null) }) } }, busy ? t('rpSaving') : t('rpSaveApply')),
            ) : null,
          )
        }

        function rpSettingsPage(ctx) {
          const update = ctx.update ?? null
          return h('div', { className: 'rp-page' },
            rpBanners(ctx),
            h('div', { className: 'rp-page-head rp-settings-head' },
              h('div', { className: 'rp-settings-intro' },
                h('h1', { className: 'rp-page-title' }, t('rpSettings')),
                h('p', { className: 'rp-page-sub' }, t('rpSettingsSub')),
                rpMachineText(ctx.machine) !== null ? h('p', { className: 'rp-page-sub' }, rpMachineText(ctx.machine)) : null),
              h('div', { className: 'rp-settings-actions' },
                h('span', { className: 'rp-settings-version' }, `v${update?.currentVersion ?? PLUGIN_VERSION}`))),
            update !== null && update.available === true
              ? h('div', { className: 'rp-notice rp-update', style: { marginTop: '14px' } }, rpIcon('refresh'),
                h('div', { className: 'rp-grow' },
                  h('span', {}, t('updateBanner').replace('{current}', update.currentVersion ?? '?').replace('{latest}', update.latestVersion ?? '?')),
                  ctx.updateNote ? h('span', { className: 'rp-muted' }, ` · ${ctx.updateNote}`) : null),
                rpBtn(ctx.updateBusy ? t('updating') : t('updateNow').replace('{version}', update.latestVersion ?? ''), () => { void ctx.runUpdate() }, 'rp-btn-primary rp-btn-sm', { disabled: ctx.updateBusy, title: t('updateHint') }))
              : ctx.updateNote
                ? h('div', { className: 'rp-notice', style: { marginTop: '14px' } }, rpIcon('info'), h('div', { className: 'rp-grow' }, ctx.updateNote))
                : null,
            h(RpSettingsForm, { ctx }),
          )
        }

        function rpTrashPage(ctx) {
          return h('div', { className: 'rp-page' },
            rpBanners(ctx),
            h('div', { className: 'rp-page-head' },
              h('div', {}, h('h1', { className: 'rp-page-title' }, t('rpTrash')), h('p', { className: 'rp-page-sub' }, t('rpTrashSub'))),
              h('span', { className: 'rp-updated' }, t('rpTrashCount').replace('{n}', String(ctx.deleted.length))),
            ),
            ctx.deleted.length === 0
              ? h('div', { className: 'rp-empty-ok', style: { marginTop: '20px' } }, rpIcon('trash', 'sm'), h('span', {}, t('rpTrashEmpty')))
              : h('div', { className: 'rp-trash-card' }, ctx.deleted.map(item => h('div', { key: item.chainId, className: 'rp-trash-row' },
                h('span', { className: 'rp-fi rp-todo', style: { background: 'var(--surface-3)', border: 'none', color: 'var(--text-3)' } }, rpIcon('trash', 'sm')),
                h('div', { className: 'rp-trash-main' },
                  h('div', { className: 'rp-trash-title' }, item.title || item.chainId),
                  h('div', { className: 'rp-trash-sub' },
                    item.cwd ? h('span', { className: 'rp-repo-chip' }, folderOf(item.cwd)) : null,
                    h('span', {}, `${t('rpTrashProgress')} ${item.featuresDone ?? 0}/${item.featuresTotal ?? 0}`),
                    h('span', {}, '·'), h('span', {}, `${stamp(item.deletedAt) || '—'} ${t('rpDeletedAt')}`),
                  ),
                ),
                h('div', { className: 'rp-trash-actions' },
                  rpBtn(t('restore'), () => {
                    void (async () => { const outcome = await ctx.act('relay/restoreChain', { chainId: item.chainId }); if (outcome?.ok === true) ctx.afterRestore(item.chainId) })()
                  }, 'rp-btn-secondary rp-btn-sm', { disabled: ctx.busyFor(item.chainId) }),
                  rpBtn(t('purge'), () => ctx.setModal({ type: 'purge', chainId: item.chainId }), 'rp-btn-danger-outline rp-btn-sm', { disabled: ctx.busyFor(item.chainId) }),
                ),
              ))),
            h('div', { className: 'rp-notice', style: { marginTop: '14px' } }, rpIcon('info'), h('div', { className: 'rp-grow' }, t('rpTrashNote'))),
          )
        }

        function rpChainLoading(ctx, chain, detail) {
          if (chain !== null && chain !== undefined && chain.truthMissing === true) {
            return h('div', { className: 'rp-page' },
              rpBanners(ctx),
              h('div', { className: 'rp-ws-head' },
                h('div', { className: 'rp-ws-title-row' },
                  h('h1', { className: 'rp-ws-title', title: chain.title || chain.chainId }, chain.title || chain.chainId),
                  h('div', { className: 'rp-ws-controls' }, h('button', { type: 'button', className: 'rp-btn rp-btn-secondary', onClick: () => ctx.setView('inbox') }, rpIcon('chevR', 'sm'), h('span', {}, t('rpInbox')))),
                ),
                h('div', { className: 'rp-ws-meta' },
                  rpRepo(chain) ? h('span', { className: 'rp-repo-chip' }, rpRepo(chain)) : null,
                  h('span', {}, '·'), h('span', {}, `chain ${String(chain.chainId).slice(0, 10)}`), h('span', {}, '·'),
                  h('span', {}, chain.status === 'done'
                    ? `${t('rpChainEndedAt')} ${stamp(chain.finishedAt || chain.updatedAt) || '—'}${typeof chain.createdAt === 'string' ? ` · ${t('rpElapsed')} ${elapsedText(chain.createdAt, chain.finishedAt || chain.updatedAt)}` : ''}`
                    : `${t('rpUpdated')} ${ago(chain.updatedAt) || stamp(chain.updatedAt) || '—'}${typeof chain.createdAt === 'string' ? ` · ${t('rpChainElapsed')} ${elapsedText(chain.createdAt)}` : ''}`),
                ),
              ),
              h('div', { className: 'rp-card' },
                h('div', { className: 'rp-overline' }, t('rpTruthMissingTitle')),
                h('p', { className: 'rp-card-why', style: { marginTop: '4px' } }, t('rpTruthMissingBody')),
                h('div', { className: 'rp-kpis', style: { marginTop: '12px', marginBottom: '0' } },
                  h('div', { className: 'rp-kpi' }, h('span', { className: 'rp-kpi-value' }, `${chain.featuresDone ?? 0}/${chain.featuresTotal ?? 0}`), h('span', { className: 'rp-kpi-label' }, t('statProgress'))),
                  h('div', { className: 'rp-kpi' }, h('span', { className: 'rp-kpi-value' }, String(chain.coveragePartial ?? 0)), h('span', { className: 'rp-kpi-label' }, t('partialCoverage'))),
                  h('div', { className: 'rp-kpi' }, h('span', { className: 'rp-kpi-value' }, String(chain.sessions ?? 0)), h('span', { className: 'rp-kpi-label' }, t('statSessions'))),
                ),
              ),
            )
          }
          return h('div', { className: 'rp-page' },
            rpBanners(ctx),
            h('div', { className: 'rp-ws-head' },
              h('div', { className: 'rp-ws-title-row' }, h('h1', { className: 'rp-ws-title' }, chain?.title || t('rpChain')), h('div', { className: 'rp-ws-controls' }, h('button', { type: 'button', className: 'rp-btn rp-btn-secondary', onClick: () => { void ctx.refreshNow() } }, t('refresh')))),
            ),
            h('div', { className: 'rp-card' }, h('div', { className: 'rp-hint' }, detail === null ? t('loadingDetail') : t('rpLoading'))),
          )
        }

        /* ───────── the new RelayPage ───────── */
        function RelayPage() {
          const initialFocus = focus.chainId ?? null
          const [chains, setChains] = useState(() => panelCache.chains ?? [])
          const [hostInbox, setHostInbox] = useState(() => panelCache.inbox ?? [])
          const [machine, setMachine] = useState(() => panelCache.machine)
          const [deleted, setDeleted] = useState(() => panelCache.deleted ?? [])
          const [details, setDetails] = useState(() => panelCache.details ?? {})
          const [capacity, setCapacity] = useState(() => panelCache.capacity ?? null)
          const [selectedId, setSelectedId] = useState(() => initialFocus ?? panelCache.selectedId ?? null)
          const [view, setView] = useState(() => (initialFocus !== null ? 'chain' : 'overview'))
          const [tab, setTab] = useState('overview')
          const [recordsSub, setRecordsSub] = useState('progress')
          const [drawer, setDrawer] = useState(null)
          const [modal, setModal] = useState(null)
          const [endedOpen, setEndedOpen] = useState(false)
          const [error, setError] = useState(null)
          const [loading, setLoading] = useState(() => panelCache.chains === null)
          // X11: what is running, per chain ('*' for an action that names none); a merge or a finish that takes
          // minutes greys only its own chain's buttons.
          const [busyKeys, setBusyKeys] = useState({})
          const [actionError, setActionError] = useState(null)
          const [flash, setFlash] = useState(null)
          const [featureFilter, setFeatureFilter] = useState('all')
          const [featureSearch, setFeatureSearch] = useState('')
          const [chainSearch, setChainSearch] = useState('')
          // M43: 「信任」 is ticked per chain and goes with one approval only.
          const [trust, setTrustMap] = useState({})
          const setTrust = useCallback((chainId, value) => {
            setTrustMap((current) => {
              const next = { ...current }
              if (value) next[chainId] = true
              else delete next[chainId]
              return next
            })
          }, [])
          // X11: the finish note is kept per chain, so another chain's page does not show it.
          const [finishEvidenceOf, setFinishEvidenceOf] = useState({})
          const [refreshing, setRefreshing] = useState(false)
          const [, setClockTick] = useState(0)
          const selectedRef = useRef(initialFocus ?? panelCache.selectedId ?? null)
          rpRefreshState.view = view
          const chainsRef = useRef(chains)
          chainsRef.current = chains
          const detailsRef = useRef(details)
          detailsRef.current = details
          const flashRef = useRef(null)
          const endedAutoRef = useRef(false)
          const decisions = usePendingDecisions()
          const balance = useAccountBalance(true)
          const { update, busy: updateBusy, note: updateNote, run: runUpdate } = usePluginUpdate()

          const say = useCallback((text) => {
            setFlash(text)
            if (flashRef.current !== null) clearTimeout(flashRef.current)
            flashRef.current = setTimeout(() => { setFlash(current => (current === text ? null : current)) }, 3200)
          }, [])

          const refresh = useCallback(async (polled, options = {}) => {
            // M47: the poller's reads share a running request; a refresh after an action asks anew.
            const share = polled === true
            // F16: an answer older than the one on the page is dropped.
            const seq = ++rpRefreshState.seq
            let signal
            const live = () => seq > rpRefreshState.written && signal?.aborted !== true
            if (options.deleted === true) rpRefreshState.trashAsked = seq
            let controller = null
            if (!share) {
              if (typeof AbortController === 'function') {
                controller = new AbortController()
                if (rpRefreshState.controller !== null && rpRefreshState.controller !== controller) rpRefreshState.controller.abort()
                rpRefreshState.controller = controller
              } else if (rpRefreshState.controller !== null) {
                rpRefreshState.controller.abort()
                rpRefreshState.controller = null
              }
            }
            signal = controller === null ? undefined : controller.signal
            const readOptions = signal === undefined ? { share } : { share, signal }
            try {
              const listed = await rpRead('relay/listChains', {}, readOptions)
              if (!live()) return false
              const next = Array.isArray(listed?.chains) ? listed.chains : []
              const nextInbox = Array.isArray(listed?.inbox) ? listed.inbox : []
              const nextCapacity = listed?.capacity ?? null
              const selectedBefore = selectedRef.current
              let wanted = selectedBefore
              let selectionChanged = false
              if (wanted === null || wanted === undefined || !next.some(chain => chain.chainId === wanted)) {
                wanted = next.length === 0 ? null : next[0].chainId
                selectionChanged = true
              }
              const previousDeleted = panelCache.deleted
              let nextDeleted
              // F16: the trash list is read on demand (first load, after a trash action, on a manual refresh, or while
              // the trash is open), not on every poll; an unchanged list keeps the array the page already has.
              const wantDeleted = rpRefreshState.trashAsked > 0 || previousDeleted === null || rpRefreshState.view === 'trash'
              if (wantDeleted) {
                try {
                  const listedTrash = await rpRead('relay/listDeleted', {}, readOptions)
                  if (!live()) return false
                  const trashChains = Array.isArray(listedTrash?.chains) ? listedTrash.chains : []
                  nextDeleted = previousDeleted !== null && previousDeleted !== undefined && rpSameDeleted(previousDeleted, trashChains) ? previousDeleted : trashChains
                } catch (failure) {
                  if (!live()) return false
                  /* keep the last known deleted list */
                }
              }
              const needed = new Set()
              if (wanted !== null && wanted !== undefined) needed.add(wanted)
              // Active chains fetch their detail too: the overview orchestrator names the task each session is on.
              for (const chain of next) if (chain.status === 'active' || rpNeedsDetail(chain)) needed.add(chain.chainId)
              // H18: a chain the host has a to-do for gets its detail, so its rich card has what it shows.
              for (const item of nextInbox) if (typeof item.chainId === 'string' && next.some(chain => chain.chainId === item.chainId && chain.status !== 'done' && chain.status !== 'failed')) needed.add(item.chainId)
              const previous = panelCache.details ?? detailsRef.current ?? {}
              const merged = rpKeepDetails(previous, needed)
              await Promise.all([...needed].map(async (chainId) => {
                try {
                  const answer = await rpRead('relay/chainDetail', { chainId }, readOptions)
                  if (answer !== null && typeof answer === 'object') merged[chainId] = answer
                } catch {
                  /* keep the previous detail for this chain */
                }
              }))
              if (!live()) return false
              // Opened while this one was on its way: its detail stays until its own refresh is in.
              const opened = selectedRef.current
              if (opened !== null && opened !== undefined && merged[opened] === undefined && panelCache.details?.[opened] !== undefined) merged[opened] = panelCache.details[opened]
              // M47: details that did not change keep the very object, so the page is not drawn again for them.
              const details = Object.keys(merged).length === Object.keys(previous).length && Object.keys(merged).every(chainId => merged[chainId] === previous[chainId]) ? previous : merged
              rpRefreshState.written = seq
              if (selectionChanged && selectedRef.current === selectedBefore) {
                selectedRef.current = wanted
                panelCache.selectedId = wanted
                setSelectedId(wanted)
              }
              panelCache.chains = next
              panelCache.inbox = nextInbox
              panelCache.capacity = nextCapacity
              if (nextDeleted !== undefined) {
                panelCache.deleted = nextDeleted
                if (seq >= rpRefreshState.trashAsked) rpRefreshState.trashAsked = 0
              }
              panelCache.details = details
              panelCache.detail = details[selectedRef.current] ?? null
              panelCache.machine = listed?.machine ?? null
              setChains(next)
              setHostInbox(nextInbox)
              setCapacity(nextCapacity)
              if (nextDeleted !== undefined && nextDeleted !== previousDeleted) setDeleted(nextDeleted)
              setDetails(details)
              setMachine(panelCache.machine)
              setError(null)
              setLoading(false)
              return true
            } catch (failure) {
              // A poll that shared a read an action's refresh gave up: that refresh's successor brings the answer.
              if (!live() || failure?.name === 'AbortError') return false
              setError(messageOf(failure))
              setLoading(false)
              return false
            }
          }, [])

          const refreshNow = useCallback(async () => {
            setRefreshing(true)
            try {
              await Promise.all([refresh(false, { deleted: true }), new Promise(resolve => setTimeout(resolve, 250))])
            } finally {
              setRefreshing(false)
            }
          }, [refresh])

          // The card the chain page is opened at; its detail may still have to load.
          const anchorRef = useRef(null)
          useEffect(() => {
            const card = anchorRef.current === null ? null : document.querySelector(`.rp-main ${anchorRef.current}`)
            if (card === null) return
            anchorRef.current = null
            card.scrollIntoView({ block: 'start' })
          })

          const openChain = useCallback((chainId, nextTab, card) => {
            if (typeof chainId !== 'string' || chainId.length === 0) return
            anchorRef.current = card ?? null
            selectedRef.current = chainId
            panelCache.selectedId = chainId
            setSelectedId(chainId)
            setView('chain')
            setDrawer(null)
            setModal(null)
            const target = chainsRef.current.find(chain => chain.chainId === chainId)
            const fallback = target !== undefined && ['awaiting_acceptance', 'done', 'reviewing'].includes(target.status) ? 'acceptance' : 'overview'
            setTab(typeof nextTab === 'string' ? nextTab : fallback)
            void refresh()
          }, [refresh])

          useEffect(() => {
            focus.chainId = null
            const openInbox = () => {
              focus.inbox = false
              setView('inbox')
              setDrawer(null)
              setModal(null)
              void refresh()
            }
            focus.listeners.add(openChain)
            focus.inboxListeners.add(openInbox)
            if (focus.inbox) {
              focus.inbox = false
              setView('inbox')
            }
            loadThresholds()
            const stop = rpSubscribe(() => {
              // Relative times (remaining, elapsed) advance even when a poll answers "unchanged" and React keeps the data objects.
              if (chainsRef.current.some(chain => summaryEstimateAt(chain) !== null)) setClockTick(value => value + 1)
              void refresh(true)
            })
            return () => {
              focus.listeners.delete(openChain)
              focus.inboxListeners.delete(openInbox)
              stop()
              rpRefreshAbort()
              if (flashRef.current !== null) clearTimeout(flashRef.current)
            }
          }, [openChain, refresh])

          // With no active chain the ended list is opened once on first load; after that the toggle alone decides.
          useEffect(() => {
            if (endedAutoRef.current || loading) return
            endedAutoRef.current = true
            const hasActive = chains.some(chain => chain.status !== 'done' && chain.status !== 'failed')
            if (!hasActive && chains.length > 0) setEndedOpen(true)
          }, [loading, chains])

          useEffect(() => {
            if (typeof document === 'undefined') return undefined
            const closeMenus = (event) => {
              document.querySelectorAll('details.rp-ws-menu[open]').forEach((node) => {
                if (!node.contains(event.target)) node.open = false
              })
            }
            const onKey = (event) => {
              if (event.key !== 'Escape') return
              document.querySelectorAll('details.rp-ws-menu[open]').forEach((node) => { node.open = false })
              setModal(null)
              setDrawer(null)
            }
            document.addEventListener('click', closeMenus)
            document.addEventListener('keydown', onKey)
            return () => {
              document.removeEventListener('click', closeMenus)
              document.removeEventListener('keydown', onKey)
            }
          }, [])

          // X11: a dialog (the modal, or the feature drawer) takes the focus when it opens, and the focus goes back to
          // where it was once the last one closes.
          const dialogOpen = modal !== null || drawer !== null
          const returnFocusRef = useRef(null)
          useEffect(() => {
            if (typeof document === 'undefined') return
            if (dialogOpen) {
              if (returnFocusRef.current === null) returnFocusRef.current = document.activeElement
              const box = document.querySelector('.rp-modal') ?? document.querySelector('.rp-drawer')
              if (box !== null && !box.contains(document.activeElement)) (box.querySelector('textarea, input, select, button:not([disabled]), [href], [tabindex="0"]') ?? box).focus()
              return
            }
            const back = returnFocusRef.current
            returnFocusRef.current = null
            if (back !== null && back !== undefined && back.isConnected && typeof back.focus === 'function') back.focus()
          }, [dialogOpen, modal?.type, drawer])

          const act = useCallback(async (endpoint, args, busyChainId) => {
            const owner = typeof busyChainId === 'string' && busyChainId.length > 0 ? busyChainId : args?.chainId
            const busyKey = typeof owner === 'string' && owner.length > 0 ? owner : '*'
            const markBusy = step => setBusyKeys((current) => {
              const next = { ...current, [busyKey]: (current[busyKey] ?? 0) + step }
              if (next[busyKey] <= 0) delete next[busyKey]
              return next
            })
            markBusy(1)
            let failure = null
            let value = null
            try {
              value = await call(endpoint, args)
              if (value !== null && typeof value === 'object' && value.ok === false) failure = value.message ?? value.code ?? endpoint
            } catch (caught) {
              failure = messageOf(caught)
            }
            markBusy(-1)
            setActionError(failure)
            if (failure === null && value !== null && typeof value === 'object') {
              if (endpoint === 'relay/deleteChain') say(t('deletedNotice'))
              else if (endpoint === 'relay/restoreChain') say(t('rpRestoredNotice').replace('{title}', value.title ?? ''))
              else if (endpoint === 'relay/purgeChain') say(t('rpPurgedNotice').replace('{title}', value.title ?? ''))
              else if (endpoint === 'relay/approveCommands') say(t('rpApprovedCommands'))
              else if (endpoint === 'relay/acceptCoverage' || endpoint === 'relay/acceptCoverageMany') say(t('rpAcceptedCoverage'))
              else if (endpoint === 'relay/decideRulings') say(t('rpDecidedRulings'))
              else if (endpoint === 'relay/acceptChain') say(t('rpAcceptedChain'))
              else if (endpoint === 'relay/rejectChain') say(t('rpRejectedChain'))
              else if (endpoint === 'relay/triggerAftercare') say(t((RP_TIERS[args?.level] ?? RP_TIERS.normal).queued))
              else say(t('rpActionDone'))
            }
            await refresh(false, { deleted: endpoint === 'relay/deleteChain' || endpoint === 'relay/restoreChain' || endpoint === 'relay/purgeChain' })
            return { ok: failure === null, value, failure }
          }, [refresh, say])

          const attention = attentionStateOf(chains, decisions, hostInbox, details)
          const inbox = attention.onPage
          const chainsById = new Map(chains.map(chain => [chain.chainId, chain]))
          const selectedChain = selectedId === null || selectedId === undefined ? null : (chainsById.get(selectedId) ?? null)
          const selectedDetail = selectedId === null || selectedId === undefined ? null : (details[selectedId] ?? null)
          const busyFor = chainId => (busyKeys['*'] ?? 0) > 0 || (typeof chainId === 'string' && (busyKeys[chainId] ?? 0) > 0)
          const busy = busyFor(selectedId)
          const finishEvidence = typeof selectedId === 'string' ? (finishEvidenceOf[selectedId] ?? '') : ''
          const setFinishEvidence = (text) => {
            if (typeof selectedId !== 'string') return
            setFinishEvidenceOf(current => ({ ...current, [selectedId]: text }))
          }
          const ctx = {
            chains, details, deleted, capacity, attention, inbox, decisions, chainsById, busy, busyFor, error, actionError, flash, loading,
            featureFilter, featureSearch, chainSearch, trust, finishEvidence, recordsSub, endedOpen, refreshing,
            balance, update, updateBusy, updateNote, machine,
            view, selectedId, selectedChain, selectedDetail, tab, drawer, modal,
            act,
            actRaw: (endpoint, args) => act(endpoint, args),
            openChain,
            openSession,
            openTab: (next) => { anchorRef.current = null; setTab(next); setDrawer(null) },
            openRecords: (sub) => { setRecordsSub(sub); setTab('records') },
            setView: (next) => { anchorRef.current = null; setView(next); setDrawer(null); setModal(null); if (next === 'trash') void refresh(false, { deleted: true }) },
            setRecordsSub,
            setEndedOpen,
            setDrawer,
            setModal,
            setFilter: setFeatureFilter,
            setSearch: setFeatureSearch,
            setTrust,
            setFinishEvidence,
            setActionError,
            refreshNow,
            runUpdate,
            setChainSearch,
            say,
            itemsOfChain: (chainId) => rpItemsOfChain(inbox, chainId),
            statusOf: (chain) => rpCachedStatus(chain, details[chain.chainId] ?? null, rpItemsOfChain(inbox, chain.chainId)),
            afterDelete: () => { setView('inbox'); setDrawer(null) },
            afterRestore: (chainId) => { setView('inbox') },
          }

          let main = null
          if (view === 'settings') main = rpSettingsPage(ctx)
          else if (view === 'trash') main = rpTrashPage(ctx)
          else if (view === 'overview') main = rpOverviewPage(ctx)
          else if (view === 'chain') {
            if (selectedChain !== null && selectedDetail !== null) {
              main = h('div', { className: 'rp-page' },
                rpBanners(ctx),
                rpChainPage(ctx, selectedChain, selectedDetail),
              )
            } else main = rpChainLoading(ctx, selectedChain, selectedDetail)
          } else main = rpInboxPage(ctx)

          return h('div', { className: 'rp-app' },
            h('style', { 'data-plugin': 'longtask-relay' }, `${CSS}\n${RP_CSS}\n${RP_MOTION_CSS}\n${RP_OVERVIEW_CSS}`),
            h('div', { className: 'rp-shell' },
              rpRail(ctx),
              h('main', { key: `${view}:${selectedId ?? ''}:${view === 'chain' ? tab : ''}`, className: 'rp-main', 'data-refreshing': refreshing ? 'true' : undefined }, main),
            ),
            rpDrawer(ctx),
            rpModal(ctx),
          )
        }

        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'dsh-longtask-relay',
        }, PluginConfigCard))

        // A `link:` bundle has no registry spec, so the page's own update
        // control never appears for it; this puts the update button at the head
        // of its detail page instead, beside the switch and uninstall.
        ctx.slots.inject('plugins.detail.actions', () => ctx.slots.register({
          name: 'plugins.detail.actions',
          id: 'relay-update',
          locale: 'relay',
        }, UpdateAction))

        // One session tab: where this session stands, what it owns, and its downstream sessions.
        ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view',
          id: 'relay-session',
          locale: 'relay',
          label: () => t('tabSession'),
        }, SessionTab))

        // The launch bar above the composer: the planning head confirms the
        // parallel launch without opening the panel. Renders nothing outside
        // that state, so the composer stays untouched for every other chain.
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock',
          id: 'relay-launch',
          order: 10,
          locale: 'relay',
        }, ClusterLaunchDock))

        // Above the built-in goal bar (order 10) and queue dock (order 20): the
        // strip tracks the chain, so it stays at the head of the context stack.
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock',
          id: 'relay-status',
          order: 8,
          locale: 'relay',
        }, RelayStatusDock))

        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: 'relay',
        }, RelayPage))

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: 'relay',
          order: 10,
          label: () => t('panel'),
        }, RelayIcon))

        // Trailing count for the relay row: the bubble counts everything on the
        // panel that waits for the human, including live approval/question asks.
        ctx.slots.inject('sidebar.panellist.trailing', () => ctx.slots.register({
          name: 'sidebar.panellist.trailing',
          id: 'relay',
          order: 10,
          locale: 'relay',
        }, RelayNavCount))

        // Frame-wide reminder over the conversation: the same pending items as
        // the sidebar badge, shown as a bubble that can jump to answer them.
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'relay-attention',
          order: 10,
          locale: 'relay',
        }, RelayAttentionBubble))

        // Observe (never intercept) the approval and question streams so the
        // panel can list pending decisions for sessions nobody is looking at.
        // Optional: a failure here must not take the panel down with it.
        try {
          watchDecisions()
        } catch {
          /* decision tracking stays unavailable */
        }
      },
    }
  },
})
