# 长任务接力

验收页（`client.js::rpAcceptanceTab`）对只有只读文本校验（不执行代码或测试）的功能，除了风险列表外还在卡片顶部显示醒目的 `rp-textonly-banner` 提示（说明它只能证明文件这么写、不能证明能运行，并列出功能 id）；功能页抽屉与列表仍保留 `rpTextOnlyVerify` 红色提示，待办注意筛选仍把此类功能纳入。

## 它解决什么

一个长任务跑久了，上下文一定会满。DSH 的自动压缩会把旧历史摘要掉，让会话继续，但摘要是有损的：细节被压平、决策理由被丢掉，越往后越容易在同一个问题上反复。而顶层会话彼此独立，`list_agents` / `send_message` 只覆盖 subagent 树，一个会话看不到另一个会话在做什么，也无法把自己没做完的事交出去。

这个插件用「会话链」补上这段：一个任务对应一条链，链上有多个会话，同一时刻只有一个链头在推进；需要并行时链头可以委派 worker 各做一部分，worker 上下文吃紧会把未完成的功能交还链。上下文逼近上限时，当前会话先收尾（做完当前最小单元、写进度、跑验证），插件再开一个干净的新会话，把「真理源在哪里、做到第几步、下一步做什么」交给它。旧会话退役，不再自动工作。

## 真理源

链的全部长期记忆在工作区里：

```
<workspace>/.relay/<chainId>/
├── features.json   任务清单，JSON（根部含 statusCheck / verifyFast / verifyFull）
├── PLAN.md         链遵循的计划；计划模式批准过的计划原样写入，改动须同时在 decisions.md 记原因
├── PROGRESS.md     Done / In progress / Next / Errors / Notes
├── HANDOFF.md      给下一个会话的短交接（≤ 60 行，开头是 relay:state 状态块）
├── history.md      交接历史：插件每次交接自动追加上一份 HANDOFF 全文
├── decisions.md    决策台账，追加式
├── traps.md        坑台账，追加式
└── relay.json      插件维护的链元数据：会话列表、交接次数、状态、当前 blocker
```

`features.json` 的每条记录：

```json
{
  "id": "F001",
  "title": "登录接口返回 401 时前端跳转登录页",
  "priority": 1,
  "passes": false,
  "evidence": null,
  "verify": "pnpm test auth/redirect.spec.ts",
  "coverage": "full",
  "acceptedBy": null,
  "notes": ""
}
```

既有条目的 `id`、`title` 不可改，会话只能通过 `relay_checkpoint` 改 `passes`、`evidence`、`coverage`、`notes`（以及补一条空着的 `verify`）——否则「完成」的定义会被会话自己改写。`acceptedBy` 只有面板能写。

时间字段：功能由插件记录通过时，`lib/chain-store.js::patchFeatures` 在该条目写入 `completedAt`；重开清除，再次通过时写新的完成时间，之后的备注等编辑不会改它。链真正进入 `done` 时，`lib/engine.js::completeChain` 在链记录写入 `finishedAt`。面板的功能列表、详情、链详情、总览和已结束列表展示这些结束时间与用时；旧链缺少字段时，`lib/engine-views.js::finishedAtOf` 与 `detail` 从宿主审计的 `chain.finished` / `feature.passed` 回读。进行中的任务链还会显示预计结束时间：`lib/estimate.js::estimateChain` 按最近几个已通过功能的耗时中位数估算整链、每条并行轨道和每个未完成功能的完成时间；`lib/engine-views.js::liveEstimateFinishAt` 把整链预计时间写进 `status()` 的 `estimateFinishAt` 供左侧链列表和总览卡片使用，详情在 `estimate` 字段返回完整估算；`client.js` 只在 `active / initializing / reviewing` 状态的链上显示，暂停、规划中、待验收、已完成或失败的链不显示，剩余时间已过时显示「已超出估算」。等待、审批和交接的时间不计入，样本不足或没有未完成功能时不显示。

**门禁**：清单冻结后，`features.json`、`PLAN.md`、`SPEC.md` 和 `relay.json` 都在宿主侧封存，直接改文件会被记为篡改，链停住直到你在面板恢复或采纳。标通过时插件亲自执行 verify 命令，退出码 0 才算（命令首次执行前要你在面板批准）。`relay_finish` 在门禁全过后重跑全部命令，再开一个只读的评审会话对照 SPEC / PLAN 核验，评审通过后等你在面板「确认完成」。细节见 README 的「门禁」一节。

**发现新工作时**用 `relay_checkpoint` 的 `addFeatures`（追加，附 `reason`）。初始清单再用心也一定会漏：子系统、依赖、环境限制往往做到一半才浮出来。追加会写进 `PROGRESS.md`，让「当初没想到」这件事留下痕迹，同时不允许借机删条目或改标题。

### 三条项目级命令与两类台账

- `statusCheck`：把真理源里的说法和代码对一遍。它是**反漂移闸门**——手工累加的计数迟早会和代码不一致，交接时被当成事实引用。
- `verifyFast` / `verifyFull`：收尾跑前者，`relay_finish` 时插件自己跑后者。三条命令都来自项目自身，插件不假设语言或构建工具。
- `decisions.md`：每一个会改变交付物的判断（跳过某项、接受一处差异、某个取舍）都记「是什么 / 为什么 / 什么情况下算错」。下个会话据此不再重开讨论，也不会好心把它「修」掉。
- `traps.md`：踩过又费时间的坑，附确切命令或语法。同一类坑踩第二次的成本比写一条记录高得多。

### 阻塞分三类

| kind | 含义 | 插件行为 |
|---|---|---|
| `external` | 只有人能解（账号、机器、权限、只有 owner 能做的决定） | 链置为 `paused`，写下「谁、要做什么」，停止自动交接 |
| `code` | 自己修 | 只记录，链继续 |
| `decision` | 等一个选择 | 只记录，链继续 |

覆盖率 `coverage` 同理与项目类型无关：`full` / `partial` / `smoke` 描述的是**验证的深度**，不是某种测试技术。API 里只验了拒绝分支、UI 里只验了一个视口、CLI 里只验了一个子命令，都属于 `partial`。

外部阻塞如果不暂停，链会按压力继续开新会话，把交接预算烧在「换个会话再确认一次还是被挡住」上。

## 一次交接发生什么

1. 会话空闲且上下文比例越过 `handoffRatio`（或压缩次数达到 `handoffAfterCompactions`）。
2. 插件注入一条收尾指令：做完当前功能、重写 `PROGRESS.md`、跑一次验证、重写 `HANDOFF.md`，不要开始新功能。
3. 收尾轮结束、会话再次空闲（或模型调用 `relay_checkpoint(ready=true)`；`ready` 要求 `HANDOFF.md` 里已经有 `relay:state` 块，并且内容不再是本会话接手时的那一份，否则被拒绝，避免空交接或把上一棒的说明原样交下去）。
4. 插件创建新会话：同一工作目录、同一 preset，命名成「任务 · 接力 N」，加入任务链所在的项目分组。worktree 组、单独的评审会话与结束后的跟进会话也一样；宿主会按会话 id 把它们记入链头所在项目，不按临时工作树目录建新的顶层工作区。旧版本留下的这类临时工作区注册由 `lib/engine.js::adoptRelayWorktreeWorkspaces` 在加载时把链内会话并入对应项目，空分组移除，目录与会话日志不动。
5. 投递交接说明：目标、链 id、交接序号、真理源绝对路径、当前进度、下一件事、热身步骤（读三份文件、跑验证）、以及「一次只做一个功能」的规则。有原生 goals 服务时，插件总会按链目标和当前进度给新会话建一个 goal，交给原生 goal-round-driver 继续（旧的 `seedGoalOnHandoff` 开关只被兼容接受，不再起作用）。
6. 旧会话收到退役说明，其 goal 被暂停，不再参与判定。插件同时把旧会话写的 `HANDOFF.md` 全文追加到 `history.md`（带会话 id、交接原因、时间），所以更早的交接不会因为 `HANDOFF.md` 被覆盖而丢失；新会话用 `relay_recall` 按关键词检索这些历史，而不是全量读。

与目标模式、计划模式的关系：收尾指令发出后和交接开始时，插件取消旧会话 goal 的自动续行，防止旧会话在收尾后继续被目标轮驱动。新会话继承你自己建的 goal，轮次只给剩余部分（`inheritGoal`），没有剩余轮次就不继承并记一条阻塞；本插件建的 goal 不继承，每次交接重新建；本插件建的 goal 在每次会话加载时各恢复一次续行（`rearmGoalOnReload`，不是每次空闲都恢复），链进入评审 / 待验收时暂停，你在面板确认完成时标为完成，面板暂停 / 恢复链时同步暂停 / 恢复它。旧会话处于计划模式时新会话也以计划模式启动（`inheritPlanMode`），而计划模式下不能 `relay_start`（单任务模式；集群模式的 `relay_start` 反而把主会话切进计划模式，计划批准前 `relay_propose` 被拒），批准后的计划写进 `PLAN.md`。自动续行只由原生 goal-round-driver 驱动；插件自有的续跑回退仅在没有 goals 服务的旧宿主上生效。

链头会话的 goal 如果进入 `blocked`（例如轮次耗尽），插件把它记成 external 阻塞并暂停链；在目标条里恢复或清除 goal 后，这条阻塞会自动解除。`pauseOnExternalBlocker=false` 时只记录阻塞、继续交接，让新会话拿到新的轮次预算；这只适用于插件自己建的 goal。你自己建的 goal 处于 `blocked` 时，交接后会留下一条阻塞，不会换成新 goal。

交接说明只给路径和短摘要，不复制对话内容——让新会话从文件重建，而不是继承旧噪音。

## 什么时候会触发

| 条件 | 动作 |
|---|---|
| 上下文比例 ≥ `wrapupRatio`（默认 0.50） | 进入收尾 |
| 成功压缩 ≥ `handoffAfterCompactions` 且比例 ≥ `compactedRatioFloor` | 进入收尾（压缩过说明吃紧过） |
| 成功压缩 ≥ `hardCompactions`（默认 2） | 不等边界直接交接；若 HANDOFF 陈旧则先收尾 |
| 已收尾，且 `ready=true` / 比例 ≥ `handoffRatio`（默认 0.70）/ 空闲超 `wrapupTimeoutMinutes` / 陈旧宽限到期 | 交接（陈旧时交接说明带警告） |
| 链头有原生 goal 且仍有轮次（由 DSH goal-round-driver 驱动） | 新会话自动续跑下一个未委派功能；轮次耗尽由原生 goal 记 blocker，插件按原逻辑交接或等人处理 |
| worker 上下文比例 ≥ `wrapupRatio` 或压缩达到 `hardCompactions` | 让它收尾：当前功能只差验证和提交就做完再停（到 `handoffRatio` 为止），再用 `relay_checkpoint` 的 `returning` 报哪些没开始、哪些只差验证。这两类原样放回队列；做到一半的交回链头，链头收到 `<relay_worker_returned>` 拆分再派，拆出的部分排在同组后面几批之前 |

判定只在会话**完全空闲**（没有排队的下一步输入）时进行，所以不会打断正在输入的人类。每次判定之间有 `cooldownMs` 冷却；被冷却挡掉的判定会补一次，收尾后还会挂一个 `wrapupTimeoutMinutes` 的到期重评，插件重载时会按持久化的 `wrapupAt` 重新挂上。

## 与自动压缩的关系

`compaction-basic` 默认在窗口的 80% 处压缩。压缩之后压力会掉到很低，本插件看起来就「不该触发」了。所以强制交接线必须低于压缩线：默认 `handoffRatio` 0.70。如果你把压缩阈值调到 0.9，可以把 `handoffRatio` 调到 0.78，给收尾轮留出余量。

## 面板

侧栏的「长任务接力」列出这个 Host 已知的每条链：状态（或正在收尾 / 等待交接的阶段）、功能进度、交接次数、峰值上下文。需要人处理的事（等待审批或回答的会话、被阻塞的链、出错的链）集中在顶部。选中一条链可以看到它的接力轨道：主线会话按交接顺序排开，子会话挂在派发它的那一棒下面，每棒显示角色、是否在线、上下文占用与峰值、压缩次数和退役原因；下面是完整的功能清单、真理源文档（交接说明、进度、交接历史、决策、踩坑）和审计记录。按钮可以暂停/恢复自动交接、立即交接一次、调高交接上限（链因次数到顶暂停时出现）；删除放在详情底部的「危险操作」区，对暂停、规划中、完成、失败的链开放，而且链里不能有正在运行的会话。删除先展开后果清单，再把链目录（功能清单、进度、交接说明、审计）移入工作区的 `.relay/.trash/`，面板顶部的「任务链 / 最近删除」切换里，最近删除页可以恢复（恢复后保持暂停）或永久删除，没有删除记录时也会显示空状态；删除入口在详情底部的危险操作区。会话和 goal 保留，goal 在删除前暂停；会话的「下游」/「我的任务」会显示原链已删除。交接仍要在原位再点一次确认。

左侧导航的「总览」是打开面板的默认页面，也是所有任务链的一页式仪表盘：总体功能完成环、关键数字（进行中任务链、运行中会话、累计交接、待你处理）、全局共享的后台会话并发占用（与开新会话的门禁同源，可用时显示已占 / 上限；占用为 0 时并发卡片显示待命的 CPU 核心插画与引导文案；有后台会话占用后，中间的 CPU 核心按占用数向外辐射细的电路走线式射线，一条占用一条射线，每条射线末端连接一台迷你终端（小电脑屏幕，带提示符），未占用的名额以 CPU 周围的暗色节点显示；颜色随占用比例渐变，低占用为冷色、约半满转琥珀色、接近满员转红，占用下降时平滑退回冷色，满员时数字与状态点也转红提示排队）、进行中任务链的动态编排器（`client.js::rpOverviewPage` 把每条活动链画成「主控 → 执行 → 评审 → 验收」四段流程通道：活着的会话是节点，运行中的节点脉冲、对应连线有流动光点，没有活会话的阶段显示待命/等待确认/已暂停的占位节点；通道下方保留状态、进度、排队数与预计完成时间，暂停链不带动画，减少动效偏好下全部静止）以及已结束列表。打开面板后不再自动跳到最近处理的任务链；从会话标签等带链聚焦入口跳转时仍直接打开对应链。并发数字来自 Host 的 `capacityUsage()`（`listChains` 的 `capacity` 字段）：`maxConcurrentSessions` 按 Host 进程跨所有任务链计数，不含用户自己打开的初始会话，空闲会话不占名额；页面不自行推算上限。全部动效为 CSS 动画，并在 `prefers-reduced-motion: reduce` 下关闭。

对话页顶部的提醒气泡（`shell.overlay` 的 `relay-attention`）：插件只在对话页（`panelInfo.activePanelId === null`）显示常驻气泡，在接力面板和其他全局面板不显示。待处理事项只有一份判定：`watchDecisions` 实时观察 `approval/request` 与 `user-questions/request`，`attentionWatch` 每 5 秒轮询一次 `relay/listChains`；`attentionStateOf` 把原生请求与验证命令待批准、提案、验收、阻塞、worker 阻塞、待合并组等链级等待归一成同一份条目，模型自己处理的阻塞和已结束链的旧待办不计入；侧栏计数、对话提醒气泡、总览「待你处理」KPI、左栏待办计数和面板待办卡都从这一份结果派生（面板只按条目补充卡片数据，不再另判一次）。气泡显示总数、分类（等待授权 / 等待回答 / 其他待办）与首条原生请求摘要：「去处理」优先打开正在等待原生授权的会话，没有可跳转的原生请求时打开面板待办（等待授权/回答若会话不可解析仍会列在待办页，只是不提供跳转按钮）；有原生请求且总数大于 1 时提供「查看全部」进面板待办；「稍后」按当前待办集合的签名收起，待办清空或出现新事项后恢复。原生审批/回答仍由 DSH 原生输入区在发起请求的会话里渲染，气泡只负责提醒和跳转；动效遵循 `prefers-reduced-motion`。

会话里的「任务」页签（原「下游」与「我的任务」合并）按 DSH 0.4 会话视图规范展示三部分：根节点不再使用已移除的 `data-conversation-composer-overlay`，改为按新约定延伸到浮动输入区下方（`margin-block: 1px calc(-1 * var(--dsh-composer-height, 152px))`），内部滚动区末尾预留 `--dsh-composer-height` + 16px，根节点只负责布局、内部滚动区负责滚动；滚动区用 20px 左右内边距，卡片之间 12px、卡片内边距 12/16px；颜色、字体、圆角和边框全部用 DSH 主题 token（`--dsw-alias-*` / `--dsw-font-*` / `--dsw-radius-*`），浅色和深色主题都跟随宿主；标签按 DSH Tag 的 11/17 尺寸，按钮为 28px 高的小按钮，状态点与图标放在固定行盒中居中。内容为：紧凑的链上下文条（标题、模式、状态、规划 / 停滞 / 作业 / 冲突 / 阻塞等标签、功能 / 交接进度与「在面板中查看」）；「本会话」卡片（主线 / 子会话、角色、当前 / 已退役、计划模式、上级或交接后的后继会话、上下文 / 峰值 / 压缩次数、goal 阶段 / 激活说明 / 轮次与阻塞说明；goal 阶段取值 `active / paused / blocked / complete`，完成态用绿色）；「我负责的功能」只读列表（id、标题、通过状态、部分验证与人工 / 评审接受标签——接受状态复用插件的 `coverageAccepted` 判定，必须同时有 `acceptedBy` 与 `acceptedAt` 才算已接受，`relay/sessionView` 的 feature brief 会带上 `acceptedAt`；一行证据或验证命令）和链头的「下游会话」区块（子会话状态、等待授权 / 等待回答、上下文、功能、goal；按等待你 → 运行中 → 空闲 → 未加载排序，汇总标签分别计数空闲与未加载，已退役折叠）。等待授权 / 等待回答由 `usePendingDecisions` 实时驱动；数据来自 `relay/sessionView`，不新增 Host 接口。页签不提供收回、继续、接受部分验证、修改验证命令或审批 / 验收等写入操作，这些都留在面板；空 / 加载 / 失败可重试 / 原链已删除 / 不在链里都有对应状态。会话页签只注册一个 `conversation.view`（`relay-session`，标签「任务」），不在任务链里的会话只显示一张轻量引导卡。

面板数据每 5 秒从 Host 重新读取；会话的压缩次数来自一个每会话的投影，所以即使会话没被打开也能看到。

## 限制

- 链结构由插件记录，DSH 本身不维护顶层会话之间的关系。
- 新会话要重新付一遍 system prompt 和工具 schema 的成本。
- 未加载的会话没有实时上下文数字。
- DSH 重启后链自己接着走：`lib/engine.js::resumeChain` 对每条链重新安排评审、最终运行、映射评审，`reviveSessions` / `reviveSession` 经 `sessionController.resolveAgent` 加载链头和没退役的工作会话，失败记 `session.revive-failed` 和带原因的阻塞（面板解除后再加载）；加载时收件箱里已有的消息，宿主不会自己开始处理，由 `startLeftInbox` 把最后一条取出再送入来唤醒会话（和宿主的队列操作同一写法，每次加载一次），记 `session.queue-started`；宿主不认识、又没记过模型用量的工作会话（刚开好还没存盘，宿主就退出了）由 `replaceLostWorker` 把功能退回排队、换新会话，记 `worker.lost`，还在开组的归 `engine-cluster.js::resumeOpening`；原生评审员不随重启复活，`engine-review.js::reopenLostReview` 重开评审。同一台电脑上多个 DSH 时一条链只由认领它的那个写（`lib/owner.js` 的认领、`assertChainHere` / `assertChainWritable`，其余 DSH 的操作被拒为 `chain_elsewhere`），认领者退出后 `adoptOrphanedChains` 每 15 秒巡检接手。
- 插件重启后按 Host 级索引列链（`~/.dsh/longtask-relay/index.json`）；链文件已被删掉的索引条目会被跳过。索引文件损坏或丢失时，从 Host 的封印（`seals/`）重建活链索引，损坏的文件另存为 `index.json.corrupt-<时间戳>`。
- 一个 Host 进程内不同步到其他进程。
- 委派的 subagent 不能操作链。

## DSH 原生适配补充（对齐 Claude 版 0.2.128–0.2.132）

- 写盘失败在面板、飞书和通知里显示为可清除的「写盘失败」待办（`writeFaults` / `dismissWriteFault`），审计、收尾缓存、费用、评审状态、失败输出文件写入失败都会登记。
- 收尾复验先跑上一轮失败命令，再失败即停（`finishStopEarly`）；失败输出存 `.relay/<链>/verify-output/`；偶发失败单独重跑记 `verify.flaky` 并在验收卡片提示；跨轮只在设了 `verifyFull`、工作区自上次终验通过的提交起没有任何文件变化时，沿用上次终验的通过（`carriedPasses`；`remoteGate` 和 `noCode` 功能的命令不沿用，终验不取 checkpoint 缓存的通过）；收尾前检查磁盘余量（`finishMinFreeGiB`）；工作树组验证可独立排队并行（`verifyLanePerWorktree`）。
- 集群组 worktree 清理：结束链、链头空闲、插件启动和每小时检查已合并组；占用的 worktree 不再派给链头，委派排队等待；`.worktreeinclude` 把被忽略文件复制进新组 worktree；`worktreeSymlinkDirectories` / `worktreeSparsePaths` 控制主检出目录链接（Windows junction）与稀疏检出，删除前安全解除链接。
- 链头可用 `relay_control action=approve|deny` 回答本链工作会话的 DSH `approval/request`（`headApprovesWorkers`，默认关）；与人工的飞书卡片、DSH 原生审批界面同时等待，先回答者生效，其余的卡被收回（`lib/head-approval.js::handleApprovalRequest`）；链头 15 分钟没答退出，都答不了时按「不可用」结束、不授权。宿主问过审批却被拒或不可用的调用记 `session.permission-denied`（`lib/engine.js::noteDenied`），会话同一回合里提的阻塞改成只能在会话里回话。
- 费用/Token 上限到顶时除暂停与阻塞外，用 DSH 原生 `agent.cancel({ kind: 'hook' })` 取消该链活跃会话；DSH 没有 SDK 的 `maxBudgetUsd` 和 Claude 订阅额度窗口，这部分以 DSH 原生取消等价实现。
- 面板新增验证命令编辑（根命令与每个功能）、清空远端门禁、工作会话「继续」按钮、命令提示、验收汇总（CI 漏检与已接受部分覆盖去向）；统计用 `scripts/relay-metrics.mjs` 从 Host 审计日志读取。

## DSH 原生适配补充（对齐 Claude 版 0.2.133–0.2.134）

- 组分支提示按工作区 HEAD 之外的提交数判断：`branchCommitCount` 支持 `outside`，`settleMergedGroupsOnce` 传 `outside: 'HEAD'`；手工把分支合进工作区后 `ahead` 归零，清掉 `branchAhead` 与 `group <id>'s branch <branch> has …` 的 `lastError`；已清理但曾报告超前的组会在 `lookAfterGroups` / `lookAfterFinishedChains` 再次被检查以撤回提示。
- `autoPickRecommended`（默认开）：会话处于 DSH 完全访问权限预设（沙箱 `danger-full-access` + 审批 `never`）时，`relay_checkpoint` 里带 `options` 与 `recommend` 的阻塞直接采用推荐项，不向人提问；采用结果写 `blocker.auto-picked` 审计、转成 `userVisible` 裁定可在待确认裁定里推翻，checkpoint 结果带 `autoPicked`。判定走 DSH 原生 `permissionPresets.current/resolve`，不可用时回退 `sessionProjections` 的 `sandboxMode` / `approvalState` 投影（或 `sandboxPolicy.overrideOf` / `shell.sandboxMode` 与 `approval.config.policy`）。带 `does`（接受覆盖/豁免整体验证）的选项、需要 `userWords` 的阻塞仍等人。

## 1.11.1 修正：非设计文档与权限边界

- `lib/engine-origin.js::namedDocuments` 通过 `notDesignDocument` 排除 backlog / todo / issue / checklist / progress / notes / log / readme / 指令文档（按文件名或目录名中的整词识别，含 `docs/TODO.md`、`docs/README.md`、`docs/backlog/`、`CLAUDE.md`、`AGENTS.md` 等子目录/大小写变体），这些普通工作文档被 objective 或 SPEC 点名时不再触发 `noBaselineHold`；真正的设计文档（design/spec/PRD 等）仍触发并等人在面板确认；文件名自己带这些词时不看上级目录（1.17.9）。
- `noBaselineHold` 的提示明确警告会话：不要直接编辑 `relay.json`、真理源文件或 Host 封印绕过等待，否则会被检测为篡改；普通工作文档应请人在面板确认「不带基线」。
- 完全访问权限下 shell 能改 Host 封印（`~/.dsh/longtask-relay/seals/`），插件无法阻止，只能靠权限预设/规则禁止；不要把完全访问预设给需要强防篡改保证的链。
- 链完成时停止链头活跃 turn：`lib/engine.js::completeChain` 在 `chain.finished` 之后，如果链头 agent 不是 idle 且提供 `cancel`，调用 `cancelAgent(head, 'chain finished')` 并记 `chain.head-stopped` 审计；同时对插件未接管的链头 goal 调用 `holdGoal(..., 'finished')` 只 disarm 不完成（保留「用户/模型自建 goal 不代完成」的规则）。`prompts.js` 的起始/集群启动/交接提示要求链头把提交推送、issue 回填/关闭、释放认领等交付动作在 `relay_finish` 前完成。

## DSH 原生适配补充（对齐 Claude 版 0.2.135）

- `lib/worktree.js::unlinkOutsideLinks` 在清理组 worktree 前遍历目录（不穿过链接），解除会话自己创建的指向 worktree 外部的符号链接/junction，避免 `git worktree remove` 或递归删除穿透到主检出；`cleanupGroupWorktree` 返回 `{ leftover, unlinked }`，`removeGroupWorktree` 同样先解除。
- `lib/engine-cluster.js::sessionsIn` / `tellCleanupFailed`：评审会话仍在组 worktree 中工作（`reviewCwd`）时暂缓清理并记 `cluster.cleanup-skipped`，评审空闲后的 `evaluate` 再调用 `lookAfterGroups`；清理失败记 `cluster.cleanup-failed` 并通知链头；成功清理的审计带 `unlinked` 列表。
- `lib/prompts.js` 委派提示要求 worker 不要自行从主检出链接目录，缺的在 worktree 内安装或建议项目配 `worktreeSymlinkDirectories` / `.worktreeinclude`；`renderFeatureReviewPrompt` 通过 `featureRulingLines` 带上点名本功能或 `splitFrom` 的裁定（含被推翻项与人的做法），并要求评审逐条说明是否落实。
- `lib/engine-cluster.js` 手工合并/收编组分支（`adoptMergedBranches`，非 finish 的 `recheck`）后在工作区重跑组验证并调用 `runUpkeep`（带 `after` 文案）；面板 `mergeGroup` 合并后运行 `runUpkeep`，收尾时的合并传 `upkeep: false`；`runUpkeep` 审计/进度/通知带上 `after`。
- `lib/engine-views.js::humanWaits`：功能的覆盖率为 partial 且功能评审正在运行/排队时，不再计入等待人工接受。

## DSH 原生适配补充（对齐 Claude 版 0.2.136–0.2.137）

- 0.2.136 面板标题：DSH 面板是浏览器界面，标题固定为「长任务接力」，不带链短 id；`.relay-head` 与 `.relay-head-main` 已用原生 `flex-wrap`，窄列宽下状态和版本整块换行，`.relay-version` 用 `text-overflow: ellipsis` 截断，不会和标题重叠。这一项由现有原生 CSS 布局覆盖，不改 `client.js`；Claude 的 Ink 终端标题布局在 DSH 没有对应物。
- 0.2.137 飞书卡片：`lib/feishu.js::createFeishu` 处理中的按键按 key 互斥（`acting`），连按只执行一次；成功结果除随回执返回外由 `finishCard` 单独写回卡片，写失败从 15 秒起翻倍重试最多 5 次，只重写卡片不重做操作；同一张卡片再次按到已处理过的快照返回「已经处理过了」和原结果卡；SDK 放弃长连接后 `onError` 清掉连接并按 15 秒起翻倍、最长 30 分钟等待后重建，`onReady` 重置退避；按到已不在等待或已处理过的项写 info 日志（`lib/engine.js::info`、`lib/feishu-service.js::startFeishuWatch`）。DSH 原有的过期卡片刷新、单个替代项就地重写、`approval/request` 原生回退保留；原生飞书连接器是账号工具（文档、消息），不处理自建应用卡片回调，卡片链路仍由侧挂的 Lark SDK 长连接承担。真实飞书未验。

## 面板操作不再由会话弹窗二次确认

- 人在接力面板批准验证命令/验证提案/项目默认值、确认启动或验收时，插件会自行通知并唤醒相关会话；会话不应再用 `ask_user_question` / `AskUserQuestion` 弹窗请人「点完再确认」，否则人必须在面板点一次、再回会话点一次。`lib/prompts.js::PANEL_ACTION_RULE` 写入初始化、交接、委派、集群规划四类提示；`lib/engine-verify.js` 的 `verify_proposed` / `verify_unapproved` 拒绝消息与 `lib/engine.js` 的 `verifyProposedNote` / `sourcesReleaseNote` 也提醒会话等待面板操作时不要扣住提问弹窗，应结束回合或做不依赖该项的工作。

## 链完成后的手动复盘（aftercare）

- 手动触发：`lib/engine.js::completeChain` 不再自动入队，`lib/aftercare.js::AftercareTrigger` 去掉了启动/周期补扫（`sweep`）、`since` 与 `turnedOff`。面板在已完成的链上调用 `relay/triggerAftercare`（`lib/remote.js::RelayRemote#triggerAftercare` → `lib/engine.js::RelayEngine#triggerAftercare`），只对 `status === "done"` 且开启 `aftercareEnabled` 的链生效，先校验 `aftercarePromptFile` 可读，再从最近一条 `chain.finished` 审计取完成证据；同一 chainId 已在队列/进行中/超时/已触发过时拒绝重复触发，上次 `failed` 的链可以再次手动触发（候选状态里删掉失败的 `triggered` 记录后入队）。`aftercareEnabled` 默认关，`aftercarePromptFile` 留空读包内 `prompts/aftercare-review.md`，`aftercareCwd` 留空用刚结束链的工作区，`aftercareAgentPreset` 留空用宿主默认；设置面板「结束之后」可编辑。队列与已触发记录保存在 `<DSH_HOME>/longtask-relay/aftercare/trigger.json`（只保留最近 200 个已触发 chainId）。多个链串行，当前复盘会话 `turn/end`、`running→idle` 或 disposed 后才开下一个；创建会话或投递提示词失败保留 pending，默认每 60 秒重试一次、最多 3 次，3 次失败后放弃这次复盘并在链上留待人处理的待办（可在链页面点「重试复盘」重新排队），失败条目先退到队尾。单次复盘运行满 60 分钟仍未结束时让出队列、记超时待办，会话之后真正结束仍会归档。投递前持久化 requestId 与投递中状态；宿主重启打断的 active 复盘以幂等「继续」提示续问，不重发完整提示词；投递到一半被打断的（`renderContinue`）在「继续」之后附上完整任务，会话没收到过时照着做。`resume()` 写状态文件失败时按重试间隔再来一次。只创建会话、尚未尝试投递的条目（delivering 保存失败、创建后立即卸载、placeSession 失败或崩溃在归位前）持久化 `placementPending`/`prompting:false`：重试或恢复先补 `placeSession`（失败返回 false 时保留待归位状态并重试，第 3 次不再等归位，照样投递），确认归位后再持久化 `prompting:true` 并发完整提示词；只有已持久化投递尝试（`requestId`+`deliveringAt` 且非 `prompting:false`）的条目才走幂等续问。创建后卸载若无法保存 sessionId 会归档该孤儿会话。多个共享同一 `<DSH_HOME>` 的 DSH 进程通过 `engine.claims` 的 aftercare 职责认领，只有持有者驱动队列，状态文件用唯一临时名原子保存；另一进程收到手动触发时先只读共享状态判重，再把请求写到 `<DSH_HOME>/longtask-relay/aftercare/requests/<hash>.json`，职责持有者通过 `AftercareTrigger.processRequests`（启动 `resume()` 与 `requestMs` 定时器）接手入队并删除请求文件，写队列失败则保留文件下次再试；`index.js` 把 `session/event`、`agent/status`、`session/disposed` 交给触发模块，插件启动时 `resume()` 恢复未完成任务。第二档为深度代码审查：`relay/triggerAftercare(chainId, "deep")`（默认 `normal` 保持原复盘逻辑），深度提示词取 `aftercareDeepPromptFile`，留空读包内 `prompts/aftercare-deep-review.md`（多维度审查插件自身源码，只写报告 `reports/deep-<chainId>.md`，不改代码、不提交）；`AftercareTrigger` 的 pending/active/overdue 条目带 `level`，`triggered` 键用 `chainId`（普通）与 `chainId:deep`（深度）区分，旧状态缺 `level` 按普通档读取；两档共用串行队列但各自独立去重与失败重试，状态分别落在链记录的 `aftercare` 与 `aftercareDeep` 字段，面板、待办、飞书和链详情会话都按档位读取；`aftercareCwd` 留空时普通档用原链工作区、深度档用 `reports/`（在插件源码之外，宿主默认的文件策略不让它改源码），填了 `aftercareDeepPromptFile` 时用插件自身目录；`aftercareFaultText(record, level)` 与 `dismissAftercare(chainId, level)` 按档位区分文案与清除；`lib/engine-views.js::status` 给每条状态行加 `aftercareReady`（`this.aftercare !== null`），面板只在链已完成且该值为真时显示「开始复盘」，已有会话时显示「复盘进行中 / 查看复盘会话」，上次失败显示「重试复盘」；面板设置文案、故障待办文案同步改为手动触发。
- 再次复盘（#8 Q3）：`lib/aftercare.js::mayRepeat` 在 `chain.defects` 里有 `at` 晚于该档 `triggeredAt` 的缺陷时放行普通档，深度档和走查档不适用；面板用状态行的 `lastDefectAt` 与 `aftercare.startedAt` 比较，显示「再复盘一次」。

## 交付走查与评审单独选模型（#8）

- 第三档 `walk`：`lib/aftercare.js::AFTERCARE_FIELDS` 是档位到链记录字段的对照，`triggered` 键为 `chainId:walk`。入队时就定下结果文件（带随机号，写进 pending / active / overdue 条目和触发消息），读不到上一次的旧文件；工作目录总取链的工作区。会话结束（含超时之后才结束、会话被释放）由 `AftercareTrigger.settle` 调 `lib/delivery-walk.js::collectWalk`：`readWalk` 校验版本、条数、大小和类别，过长的文字截断；先写链记录 `chain.walk` 再放掉 active，同一文件重复收取不覆盖已有决定。没有可用结果时该档记 `no-result`；会话不是正常结束的（模型报错、被停止、会话关闭、超时后遇到重启）已写下的照收、记 `cut`；两种都标 `failedAt`，可以重试。
- 写报告的权限：报告目录在工作区外，宿主默认的 `workspace-write` 会直接拒绝写入。`AftercareTrigger.allowReports` 用宿主的 `sandboxPolicy.registerWritableRoot(session, 目录)` 只给这一个会话放行（普通档放行复盘数据目录，另两档只放行 `reports/`）；授权只在内存里，插件重载、宿主重启后由 `resume()` 重新给。Windows 上宿主只对写文件的工具生效，所以提示词要求不用命令行写。
- 走查开始前和结束后各取一次 `lib/verify.js::codeFingerprintAsync`，不同时 `noteWalkMoved` 在结果上注明，不还原代码。
- 登记：面板 → `relay/decideWalkFinding(chainId, id, defect, at)` → `reportDefect`（审计 `defect.reported` 多带 `kind`、`walk`）或审计 `walk.dismissed`；`at` 与当前走查不符、已决定过的都拒绝。未决定的条数在状态行 `walkUndecided`，待办种类 `walk`。
- `reviewModel`：`lib/review-model.js::reviewModelFor` 在开评审员前用宿主 `llm.resolveCallConfig` 预检，`startReviewerSession` 把它作为 `agentOptions` 交给原生子会话，独立会话用 `inheritModel`。预检失败、或评审中途 `turn/end` 的 `reason.kind` 为 `error`（`reviewModelStopped`）时，记 `chain.reviewModelFault`（只记错误代码，不记服务商原文）、审计 `review.model-fallback`、待办种类 `review-model`，并用链头的模型马上重审；同一设置一小时后再试，所选模型给出结论即清除。走查会话由 `applyWalkModel` 在发提示词之前切换模型，用不了时在 `aftercareWalk.modelFallback` 记下。面板的模型建议来自 `relay/listModels`。

## 教训带给下一条链（#9）

- 评审收到常设裁定（Q4）：`lib/prompts.js::reviewRulingLines` 把 `chain.standingRulings` 写进映射、功能、整体和整体分段四种评审提示。映射评审只查验收条目有没有与要求矛盾；整体评审连已单独评审过的功能也核对，因为要求可能比那次评审新。正在进行的评审不会收到中途改的裁定，由后面的整体评审补上。
- 复盘结果（Q5）：普通档入队时也定下结果文件（`reports/retro-<链>-<随机号>.json`），`AftercareTrigger.settle` 调 `lib/lessons.js::collectRetro` 收进 `chain.retro`。没有可用的结果不算失败（自己写的提示词不知道这个文件），原因记在 `chain.aftercare.resultIssue`，链页面显示。报告路径只认和结果文件在同一目录下、确实存在的。
- 决定教训：面板 → `relay/decideLesson(chainId, id, adopt, at, seen)` → `lib/project-defaults.js::addToDefaults`。`seen` 是面板显示时文件内容的摘要，不一致就拒绝；先写文件再记决定，中途断开后重按会认出已写入的那一行。写入后重新读一遍，用不了就还原。只有原内容已批准过或原来没有文件时，才替新内容记批准。审计 `retro.collected`、`lesson.adopted`、`lesson.dismissed`，待办种类 `lessons`。
- 漏在哪一关（#10 Q6）：结果文件的 `gates` 列出每个缺陷漏在哪一关，`readRetro` 只认提示词里的五个名字，链上没有的缺陷不收；写进审计 `retro.collected` 的 `gates`，再次复盘的结果在统计时合并。
- 按模型统计（#10 Q6）：`scripts/relay-report-models.mjs::figuresByModel` 只读审计。会话当时的模型取 `session.model` 里不晚于那一刻的最后一条；没有功能评审的功能，评审模型取最后一次没被打回的整体评审；没写功能的缺陷只在那条链只有一个模型时才算到模型上。`--split` 的缺陷对比按功能通过的时间分前后，不按缺陷登记的时间。
- 再次复盘保留已决定的教训，来源缺陷都已决定过的不再提议；没决定的旧草稿换成新的。

## DSH 原生适配补充（对齐 Claude 版 0.2.145–0.2.147）

- 用户旅程与依赖检查：新增 `lib/journeys.js`（`changesPages`、`unwalkedPages`、`setupProblem`、`stoodIn`、`standInLines`）与 `lib/dependencies.js`（`dependencyProblems`、`neverMet`、`wayBack`）。`lib/chain-store.js::normalizeFeatures`/`appendFeatures`/`checkAppend` 保留并校验 `journey`/`noJourney`，追加前先整体校验再写；`lib/engine.js::checkpoint` 在冻结/追加时返回 `journeys_missing`/`dependencies_invalid`，`lib/engine-mapping.js` 与 `lib/engine-cluster.js` 的冻结、预检、提案、启动走同一套检查。冻结后追加的页面不再查旅程；旧清单里走不通的 `dependsOn` 不再让 `nextFeature` 白等。
- 功能评审的 `setup`：`relay_review` 工具 schema 增加 `setup: { data: 'real'|'seeded', peer: 'real'|'mocked', note }`；`lib/engine-review.js::submitFeatureReview` 对 `setupAsked` 的新评审员校验必答、替身必须写 `note`、旅程本身不得靠替身；`feature-review.passed` 审计带 `setup`。`renderReviewPrompt` 把只有替身证明且没有旅程经过的功能交给最终评审核对，最终评审还跨功能核对写入方与读取方；`renderFeatureReviewPrompt` 把旅程经过功能中只靠替身证明的项列给旅程评审。`featureReviewLanes` 仍是 DSH 自己的并行实现；一组功能最后一次功能评审结束时调用 `mergeForDependents`。
- DSH 原生评审员不经过 SDK 回合，而是 `turn/end` + `subagent.startActivation`：`index.js` 把 `turn/end` 交给 `lib/engine-review.js::reviewerTurnEnded`，正常回合结束但未交结论时走 `lookAfterReviewer` 催一次（记 `review.nudged`、`verdictAskedAt`），第二次或成本上限已用完时 `failSplitReview` 暂停为 `review-failed`；中止/出错/释放仍走原有 `reviewerStopped`。`lib/engine.js::evaluate` 对 `role === 'reviewer'` 的空闲会话也调用 `lookAfterReviewer`，重启后重新安排打开的评审员。
- 交接后的费用记账（#122）：DSH 没有 Claude SDK 的 `maxBudgetUsd` 查询参数，`lib/engine.js::openingHeads` 记录提示已发出但尚未写进链记录的交接新链头，`membershipForSession` 据此把首轮用量和费用上限归属到链；登记完成或失败后清掉 `openingHeads`。
- 收尾与 worktree（#124）：`finishVerified` 拒绝 `commands_changed`/`host_stopping`，整体验证已豁免时不再误判被重写的文件，未提交时通过的缓存提交后归到新提交；子模块内容计入 `lib/verify.js` 的 `contentMap`/`codeFingerprint`/`scopedFingerprint`/`filesChangedSince`/`workspacePaths`，`touchesPrefixes` 识别指向子模块内文件的 `files`；`lib/worktree.js::trackedChanges` 在按功能范围检查时计入未 `git add` 的新文件（验证产物不算），`cleanupGroupWorktree` 通过 `bringSubmoduleCommits` 把远端没有的子模块提交搬到工作区 `refs/relay/`。`lib/engine-cluster.js::mergeGroup` 在验证队列里合并并复查状态，`reopenMergedGroup` 处理合并后被重开的功能，`mergeForDependents` 在依赖都通过且功能评审结束后提前合并，清理时保留仍有原会话负责未通过功能的 worktree。
- 面板、飞书与指标：`lib/inbox.js::waitingItems`、`client.js` 的 `rpBuildItems`/`rpChainStatus`/`rpAcceptCard`/`rp-review` 卡片按「评审结束」「到轮数上限未评审」「没有独立评审」区分验收说明；`modelsOwn` 把规划中链的链头阻塞放进待办；阻塞动作带 `blockerSeen`（`lib/remote.js::assertSeen`、`lib/engine.js::sayToSession`），看过后变了的阻塞拒绝执行；暂停评审中的链按钮为「取消评审并暂停」；链被手动/上限暂停时验收页说明不能直接结束。`scripts/relay-metrics.mjs::humanWaits` 按实际抵达验收的时间计等人，同一链的链头阻塞跨交接合并，`chainMetrics` 跳过 `reused` 的验证结果。`lib/notify.js::createNotifier` 超时时在 Windows 结束进程树。Claude 版常驻服务进程与 `sdk-host` 等专用进程的修复没有 DSH 对应物，不移植。

## 后台会话名额（1.17.14）

- `lib/engine.js::createSession` 建好会话就记进 `freshSessions`，到它的 `turn/start` 事件才去掉（`noteActivity` 的 `type`）；改名、设权限写的事件不算。不会开始的会话在失败处去掉：派工失败、交接失败、评审员没发提示词、`cancelAgent`。
- `lib/engine.js::placeRefusal`：有交接在等名额时，派工（`spawn`、`drainDelegations`）和组（`openClusterGroup`）先不开。`handoffWaiting` 说明哪条链在等：最近三次重试内试过，或者链头从那次之后一直在跑同一轮（那时重试会跳过）。交接自己走 `capacityRefusal`。
- `status()`、`detail()`、`relay_status` 带 `handoffWaiting: { since, reason }`；面板由 `client.js` 的 `phaseOf` 和 `rpChainStatus` 显示。

## 测试

- `npm test`：`test/run-smoke.mjs` 把 `test/smoke.mjs` 按 `RELAY_SMOKE_SHARD=k/n` 分片并行跑（片数 `RELAY_SMOKE_SHARDS`，默认 4），核对各片声明数一致、执行数加起来等于声明数，任一片失败或中途退出就非 0；之后跑 `test/client-boot.mjs`、`test/hooks-render.mjs`。
- `npm run test:unit`（即 `node --test "test/unit/*.test.mjs"`）：`test/host.mjs` 是照 DSH 0.3.0-rc.4 源码约束写的假宿主（事件回调里同步投递或改 goal 抛重入错误、消息缺 `source.kind` 抛错、`restrictable` 是 `Set`、计划模式只在预设里、只给宿主真有的方法），方法白名单在 `test/host-surface.mjs`，设了 `DSH_LIVE_HOST` 时对照宿主源码核对；插件当前声明兼容 DSH 0.4.0-rc.1，并在真实 0.4 宿主上做过加载与界面走查。标 `todo` 的用例是 1.15.0 的已知问题，修好对应功能时去掉 `todo`。
- 真宿主场景（`test/live`）：真的 DSH、真的插件、宿主进程里的假模型服务，不花钱，不碰 `~/.dsh`。
  - 装宿主：`node test/live/install.mjs [目录]`，目录默认 `DSH_LIVE_HOST`，再默认 `test/live/.host`（不进 git）。装 `@deepseek-ai/dsh@0.4.0-rc.1`，本机 Node 不满足宿主的 engines 时下载对应版本放进 `<目录>/node`。
  - 跑场景：`DSH_LIVE_HOST=<目录> node test/live/run.mjs <场景…>`，或 `--all`、`--list`。全部断言成立退出 0；有不成立的退出 1，打印 `live.log` 和宿主日志尾部，保留运行目录并打印路径；没装宿主退出 75 并说明原因。`LIVE_PLUGIN=<目录>` 换成别的插件源码（比如旧版本）跑同一场景，`LIVE_KEEP=1` 通过时也保留运行目录，`DSH_LIVE_NODE` 指定别的 Node。
  - 每个场景一个临时目录，里面是独立的 `DSH_HOME` 和一个 git 工作区；宿主进程留下的子进程在结束时清掉。
  - 写场景：`test/live/scenarios/<名字>.mjs` 导出 `default(kit)` 或 `phases: [...]`（每一段是同一个 `DSH_HOME` 上新起的宿主进程，即重启），可选 `hosts`（同时开几个宿主）、`config`（插件配置）、`timeout`（每段秒数）、`sources`（覆盖的审查编号）。`kit` 见 `test/live/driver/index.js`：`model.play` 给假模型排答案（含 `{ error }` 报错、`{ maxTokens: true }` 到输出上限），`requestsOf(sessionId)` 数每个会话的请求，`panel(method, …)` 调面板用的 `relay` 远程服务，`check`/`equal` 记断言，`save`/`load` 跨重启带数据，`signal`/`waitSignal` 让两个宿主互相等。共用的开链、按链记录扮演各角色的假模型在 `test/live/lib.mjs`。
- CI：`.github/workflows/test.yml` 在 Windows 上装宿主后跑 `npm test`、全部单元测试和全部场景，另有一个 job 用 actionlint 检查工作流。
