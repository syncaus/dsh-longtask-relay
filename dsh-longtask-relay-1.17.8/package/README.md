# 长任务接力（longtask-relay）

把长任务变成一条**会话链**：真理源落在工作区文件里，每个会话只承担一个阶段；上下文逼近上限时自动收尾、开新会话、交接，旧会话退役。侧栏面板监控每条链和每个会话。

它不止管交接：真理源在宿主侧封存，功能是否通过由插件亲自跑验证命令判定，结束前有独立评审对照设计核验，最后由人在面板确认。集群模式先规划、再由你确认分组，多个会话并行推进——需要隔离的组在独立 git worktree 里做，完成后可自动合并。链可设 token 用量与估算费用预算；待办和后台会话的远程授权可经飞书侧挂子插件推送。

## 安装

同事按仓库的插件索引安装，索引里的每个版本钉在一个具体的提交上：

1. 在 DSH 里打开「插件」，在「实验性插件」下打开「自定义插件索引」；
2. 切到「发现」标签页，点「添加索引源」，填入 `https://cdn.jsdelivr.net/gh/syncaus/dsh-longtask-relay@main/market/index.json`（`raw.githubusercontent.com` 的同类地址在部分网络里连不上，DSH 会报「无法读取此索引」；镜像按 `@main` 缓存，发新版后可能延迟几分钟到几小时，要立刻拿到最新索引用 `https://ghproxy.net/https://raw.githubusercontent.com/syncaus/dsh-longtask-relay/main/market/index.json`）；
3. 选「长任务接力」→「安装」，确认框里核对仓库和提交（目录是仓库根，显示为空）。

更新方式是重新从索引装一次新登记的版本，不是 `git pull`。以 `link:` 装在本机 git 工作区的开发副本则相反：用面板或设置卡片里的自更新按钮（`git pull` + 重载插件）。

## 为什么需要它

DSH 自身的自动压缩（`compaction-basic`）能在上下文吃紧时把旧历史摘要掉，让会话继续跑；`goal-round-driver` 能让同一会话自动续轮。但压缩是有损的，反复压缩会让长任务越跑越差，而顶层会话之间没有父子关系，一个会话无法看到或接管另一个会话。

这个插件补的是中间那一步：**在压缩变成常态之前换一个干净的会话，并把「已经做到哪」交接过去**。

## 用法

在任意会话里让模型调用：

```
relay_start(objective: "把订单导出从 CSV 改成流式 XLSX，覆盖 3 个入口，全部有测试")
```

当前会话成为 `initializer`，必须先把真理源写出来：

```
<workspace>/.relay/<chainId>/
├── features.json   任务清单（既有条目的 id/title 不可改；新工作只能追加）
├── PLAN.md         链遵循的计划（计划模式批准过的计划原样写入；改动要同时在 decisions.md 写原因）
├── PROGRESS.md     Done / In progress / Next / Errors / Notes
├── HANDOFF.md      给下一个会话的短交接（开头是 <!-- relay:state --> 状态块）
├── history.md      交接历史：每次交接由插件自动追加上一份交接说明，可用 relay_recall 搜
├── decisions.md    决策台账（追加式：是什么 / 为什么 / 什么情况下算错）
└── traps.md        坑台账（追加式：踩过又费时间的坑，带具体命令或语法）
```

`features.json` 根部还放三条项目级命令，供所有条目引用：

| 字段 | 作用 |
|---|---|
| `statusCheck` | **对账命令**：把真理源里的说法和代码对一遍（解析路由 / 用例 / 迁移清单）。收尾与新会话启动都要跑它 |
| `verifyFast` | 每次收尾跑得起的快速校验收（秒级） |
| `verifyFull` | 完整校验，`relay_finish` 前跑 |

每条功能还带一个 `coverage` 字段，说明**验证到了多少**：`full`（端到端）、`partial`（只覆盖部分分支 / 平台 / 视口 / 子命令）、`smoke`（只证明它能响）。偏低的覆盖率默认不允许自动通过——必须由人在面板里点「接受」（模型工具不能写 `acceptedBy`）；标 `partial` / `smoke` 时还必须写 `rest`（未验证部分去了哪里：交给链内另一个功能继续验，或 deferred 到 issue / 后一条链 / 文档）。

这三条命令和覆盖率取值都与技术栈无关：Rust 的 `cargo test`、Java 的 `mvn verify`、前端 `tsc --noEmit`、Python 的 `pytest -q` 都能当 `verifyFast`/`verifyFull`。每条功能的 `verify` 可以写一条命令，也可以直接写 `statusCheck` / `verifyFast` / `verifyFull` 引用根上的命令。

**通过由插件判定，不由模型自报**（见下文「门禁」）：模型调用 `relay_checkpoint` 标 `passes=true` 时，插件在链的工作区里亲自执行这条功能的 `verify`，退出码为 0 才算通过，并把退出码、耗时、输出尾部和 git HEAD 记进该功能的 `verification` 字段；模型写的 `evidence` 只当备注。

**时间记录**：功能由插件判定通过时，`features.json` 的该条目会写入 `completedAt`（重开后清除，再次通过时写新的完成时间）；链真正进入 `done` 时，`relay.json` 写入 `finishedAt`。面板的功能列表与详情显示单个任务的完成时间（以及距任务链开始的用时），任务链详情、总览卡片和已结束列表显示任务链结束时间与总用时；旧链没有这两个字段时，从宿主审计里的 `feature.passed` / `chain.finished` 回读展示。进行中的任务链还会在左侧链列表、总览卡片、链详情头部与事实卡、功能列表和功能抽屉里显示预计结束时间与剩余时间（按最近几个已通过功能的耗时中位数估算，未计入等待、审批和交接；样本不足或没有未完成功能时不显示；链列表、总览卡片、功能行和事实卡悬停可看估算口径）。

之后每完成一个功能，模型调用 `relay_checkpoint` 记录进度。会话空闲且上下文比例越过阈值时，插件先发一条收尾指令（做完当前单元、写进度、跑验证），下一轮空闲创建新会话并投递交接说明；新会话从真理源重建上下文，而不是复制旧对话。交接说明里带一份未完成功能的紧凑清单（id、标题、verify、files、deps），并要求只读 `HANDOFF.md` 的 `relay:state` 块和 `PROGRESS.md` 尾部；`decisions.md` / `traps.md` / `history.md` 用 `relay_recall` 检索，不整份读，`PLAN.md` / `features.json` 只在需要时读。交接时，退役链头名下仍未完成的功能会交回主线（审计记 `delegation.reclaimed`），新链头的「我的任务」能看到；已通过但挂在退役主线腿上的功能保留负责人，作为主线历史显示。每次交接，插件把上一份交接说明自动追加到 `history.md`。

**并行与续跑**：`relay_spawn` 把一部分功能交给子会话并行做；子会话上下文吃紧时，插件让它收尾并把未完成的功能交还链（清掉分配、写 PROGRESS），而不是只能压缩。父会话可以用 `relay_control(action="reclaim")` 随时收回。自动续行统一交给 DSH 原生 goal（`goal-round-driver`）：链头、worker 和交接后的新会话都会得到一个原生 goal，轮次上限是 `goalRoundsPerHandoff`；目标用完轮次后按原生 block 处理，插件不再并行维护第二套自动续跑循环（旧版的 `autoContinue` / `maxAutoContinues` 已删除，配置里留着的旧值读到时丢弃）。

交接前会检查 `HANDOFF.md` 是否新鲜：没有 `relay:state` 块、或内容还是当前会话接手时的那一份（按内容比对，不看文件时间，所以切分支、拷贝工作区不会被当成重写），就先收尾并给 `staleHandoffMinutes` 的宽限；仍不新鲜才交接，交接说明里会明确写"上一份已陈旧，以 PROGRESS / features / git 为准"。

**跨链冲突**：同一个工作区里可以并存多条链（例如把一个仓库拆成两条互不相干的推进线）。范围是文件级的：两条链的未完成功能声明了同一路径（含目录前缀）时，就可能同时改同一个文件。插件只报告、不替你选——`relay_status`、面板列表/详情/会话横幅会带上 `conflicts`（对方链、撞上的路径、双方的功能 id），`relay_checkpoint` 的返回值里也带同一份，模型能转告你。处理办法是先暂停其中一条链，或把功能改到不重叠的范围。只比较 `cwd` 完全相同的两条链：不同工作区（哪怕目录互相嵌套）不检测。

## 集群模式

先把需求和计划谈清楚，再由你决定开几个会话并行做。

1. 输入 `/relay cluster <需求>`，或直接说「开集群模式」。当前会话成为主会话并进入计划模式，链的状态是「规划中」。
2. 主会话和你谈需求，用计划评审把计划交给你。你批准后，它把需求写进 `SPEC.md`、计划写进 `PLAN.md`，并拆出功能清单；每个功能标出会改哪些文件（`files`）和依赖哪些功能（`dependsOn`）。
3. 主会话用 `relay_propose` 提交启动方案：分几组、每组领哪些功能、用共用目录还是 worktree、理由。它只能提方案，不能自己开会话。
4. 启动方案有两个确认入口：主会话的输入框上方会出现「启动方案已就绪」启动条（点「启动 N 个并行会话」，再点一次确认）；面板里这条链的「启动方案」卡片顶部也有同一个按钮（点一次变「确认启动」）。面板里还可以把功能改到别的组、新建一组、留给主会话，或改隔离方式；两个共用目录的组文件范围重叠时，卡片上方会提示。也可以输入 `/relay launch`。没有阻碍（有来源基线时映射评审已通过、没有未解阻塞、worktree 组起步要用的文件都已提交）时由插件自动启动，自动启动不了才把启动卡片交给人并写明原因。
5. 各会话做完用 `relay_checkpoint` 回报，主会话复验后结束链。每个会话可以用 DSH 的子代理工具把自己的功能再拆开做。

几条规矩：

- 某一组依赖的功能不在任何组里、且还没通过时，这一组先不开，记为「待启动」；前置功能通过后插件自动把它开出来。常见用法是把地基功能留给主会话先做。
- 依赖关系跨了两个组的方案会被拒绝：有依赖的功能放进同一组按顺序做。`dependsOn` 写了不存在的编号、或几个功能互相等待的清单不能冻结、不能追加、集群不能启动（`dependencies_invalid`），拒绝信息写明是哪几项。
- 冲突提示也算上主会话自己要做的活：没进任何组的功能由主会话在同一个目录里做，和共用目录的组文件范围重叠时一样会提示。路径比较不分大小写，`./` 开头和工作区下的绝对路径按同一个位置算；`.` 表示整个工作区，和任何范围都算重叠。面板里的冲突、拒绝原因和「待启动」提示都由引擎按你当前的分组现算。
- 功能清单在启动那一刻冻结。规划阶段可以反复改清单、重新提交方案；启动之后再手改功能的 id 或标题会被拒绝。
- worktree 组会真的在独立的 git worktree（分支 `relay/<链>/<组>`）里开会话并行做；要求工作区是 git 仓库、它起步要用的文件都已提交（本组和它依赖的功能的 `files`；还没 `git add` 的新文件也算，截图、报告这类验证产物不算），没提交就等，提交后自动开。这些组会话和链头、交接会话、评审会话一样归入任务链所在的项目分组，不会因为组工作树的临时目录在工作区列表里另建分组；旧版本为组工作树建出的临时分组会在插件加载时把链内会话并入对应项目，空分组随后移除（目录和会话日志不动）。组的功能全部通过后，`autoMergeOnFinish`（默认开）在结束链时自动合并；关掉则在面板逐个组点「合并到工作区」。合并冲突转成链头的阻塞；功能全部通过、只差合并的组在 `relay_finish` 时自动合并。合并排进验证队列，不会在命令跑到一半时换掉工作区文件；合并后被重开且仍由原会话负责的功能保留 worktree 让它在原处改；组在子模块里的提交只要远端没有，删 worktree 前先搬进工作区的同一个子模块的 `refs/relay/`（仍要你推送）。没分组的功能依赖 worktree 组时（例如用户旅程），依赖全部通过且评审结束后先合并进工作区再通知主会话，不等到结束链（`autoMergeOnFinish` 关掉时不做）。
- DSH 默认沙箱下，worktree 组里的工作会话写不了仓库的 git 索引（`git add` / `git commit` 报 `index.lock: Permission denied`），也写不了主工作区的真理目录。所以组的提交由宿主代做：功能经 `relay_checkpoint` 通过时，宿主把该组工作树的改动提交到组分支（依赖目录、密钥文件、`.relay` 不提交，留在工作树里并在结果 `groupCommits` 里列出），合并后复验退回再返工的改动同样由宿主提交；工作会话的进度、traps、decisions 经 `relay_checkpoint` 的 `note`、`traps`、`decisions` 交上来，由插件写进主工作区的 `PROGRESS.md`、`traps.md`、`decisions.md`，委派提示词不再叫它直接写这些文件。
- 规划中的链不能暂停；规划时记的阻塞只显示、不改状态，但有未解除的阻塞时不能启动。规划会话上下文吃紧时也会收尾并自动交接给新的规划会话（链仍是「规划中」）；离开「规划中」只有两条路：启动，或删除这条链。
- 启动会给主会话和每个子会话各建一个原生 goal（不再受旧开关 `clusterGoals` / `seedGoalOnHandoff` 控制，旧配置键仍被接受但忽略），子会话不会跑一轮就停。子会话的 goal 跟着它的活走：手上没有未完成的功能、或链处于暂停时，它被暂停；链恢复运行且它还有活时恢复（只恢复插件暂停的，你手动暂停的不动）；链结束时标为完成；会话重新加载后恢复一次续行。子会话没加载时不处理，加载后补上。用户自己已经设在会话上的 goal 不会被覆盖。
- 链头交接后仍然是一条集群链：新链头接手监督。交接总会按 `goalRoundsPerHandoff` 给新链头建一个新 goal（你自己建的 goal 在 `inheritGoal` 开着时沿用剩余轮次），交接提示词会列出仍在跑的 worker 和它们未完成的功能，并要求复跑 verify；新链头的「任务」会话页签里的「下游会话」区块列出整条链的 worker（包括前任链头派出的）。worker 有功能通过时会收到一条 `<relay_worker_report>` 提醒去验收；只写进度、没有功能转通过的 checkpoint 不会打扰链头。worker 会话本身不会消失，也不重新洗牌。

## 链完成后的跟进会话

链真正进入 `done`（人工确认，或 `requireHumanFinish=false` 时评审通过）时，如果 `aftercareEnabled` 打开，插件把这条链排进跟进队列：在 `aftercareCwd`（留空用刚结束链的工作区）以 `aftercareAgentPreset` 开一个全新会话，把 `aftercarePromptFile` 的提示词连同 chainId、结束时间、原任务工作区、真源根目录和完成证据投递过去。等待评审或处于「待验收」的链不算结束，不会触发。多个链先后结束时同一时间只跑一个跟进会话，等当前跟进会话的回合结束（或会话被释放）再开下一个；创建会话或投递失败保留在队列里，默认每 60 秒重试一次、最多尝试 3 次，3 次仍失败就放弃这条链的自动跟进，并在该链留下「需要你处理」的待办和面板提示，可以自己打开跟进会话处理；失败条目会先退到队尾，后面的链不被它长期挡住。当前跟进会话运行满 60 分钟仍未结束时不再占着队列，后结束的链照常开始，超时的跟进会话作为待办提示；它之后真正结束时仍会被归档，不等它。宿主重启打断的、已经持久化投递尝试的跟进会以「继续」的幂等提醒续问，不重发完整提示词；只创建了会话但尚未尝试投递的条目（投递状态保存失败、创建后立即卸载或工作区归位失败）会在重试或恢复时先补归位，再向同一会话发送完整提示词，不新建第二个会话；跨多个共享同一 `<DSH_HOME>` 的 DSH 进程只有认领到 aftercare 职责的那个驱动队列，其余只读。职责持有者在启动和周期扫描时还会补触发历史链：所有已完成 `done`、但还没有 aftercare 记录（没有已触发、待跟进、进行中或超时/放弃记录）的链都会各排队跟进一次，包括开启 aftercare 之前就已结束的旧链；已有记录或未完成的链不会重复触发，不想给旧链补跟进请在开启前先确认。队列和已触发记录保存在 `<DSH_HOME>/longtask-relay/aftercare/trigger.json`（保留最近 200 个已触发 chainId），插件重载后继续未完成的触发。`aftercarePromptFile` 的相对路径相对 `<DSH_HOME>/longtask-relay/aftercare`。

## 工具

| 工具 | 作用 |
|---|---|
| `relay_start` | 开始一条链，当前会话成为 initializer；`mode: "cluster"` 以集群模式开始 |
| `relay_propose` | 集群模式下提交启动方案（分组、隔离方式、理由）；没有阻碍时自动启动，否则等人确认 |
| `relay_status` | 紧凑读出所有链的状态、进度、当前会话和在跑的 worker；`chainId` + `includeContext: true` 返回原始目标、常设裁定、链头连续性笔记（纠正 / 决策 / 风险 / 下一步）和证据缺口 |
| `relay_checkpoint` | 更新功能状态 / 备注 / 覆盖率（部分/冒烟覆盖必须写 `rest`）和链头连续性笔记 `continuity`（带 revision 乐观并发），追加发现的新功能，记录阻塞（可带 `options` / `recommend` / `userWords`），标记 `ready`，登记 `rulings`；`passes=true` 时由插件执行 verify 命令，退出码 0 才通过；开来源基线时还可 `excludeSources` 登记本链不做的编号；`commands` 可提议 `remoteGate` |
| `relay_audit` | 读链的审计日志；默认 20 条、detail 字符串截到 300 字符，`full=true` 取原文 |
| `relay_recall` | 按关键词检索链内记忆（PLAN / HANDOFF / history / PROGRESS / decisions / traps / features / audit） |
| `relay_diff` | 只读：链开始以来改了什么（不带 path 给改动文件、提交、未跟踪文件；带 path 给该文件的完整 diff） |
| `relay_lock` | 重活（全量测试、构建等）前先占位，轮到时通知、到期或释放后让路；默认的 `heavy` 按本机余量同时给几个会话（同一台电脑上的几个 DSH 合在一起算），续期（再次 acquire）只延长到期时间与刷新持有者，不重置最初占用时刻；按端口、数据库等另起名字的锁只有一个持有者；锁和排队记在宿主侧，重启不丢 |
| `relay_finish` | 申请结束链：功能没全部通过时被拒并列出剩余项；交付的文件（含功能 `files` 点到的文档）还没提交时先点名退回一次，提交后再来，或用 `uncommitted` 写明为什么不提交（验收页和飞书卡会列出来）；通过后插件重跑全部 verify 命令，再开独立评审会话核对设计，最后等人在面板确认 |
| `relay_review` | 只有插件开的评审会话能调：逐条给出 match / mismatch / missing、未覆盖的需求、来源文档里的遗漏需求（`originGaps`）、排除项判定和总结；match 需附读过的文件位置（`evidence`）和读取范围证据（`readScope` / `reran` / `unchecked`）；功能评审的 match 还要回答测试的前置数据和对端是不是替身（`setup: { data, peer, note }`） |
| `relay_spawn` | 把一部分功能交给新的子会话并行执行（仅链头会话可调用） |
| `relay_control` | 暂停 / 恢复自动接力、立即交接，或收回某个 worker 的未完成功能（`reclaim`）；删除链只保留在面板 |

## 斜杠命令

| 命令 | 作用 |
|---|---|
| `/relay` | 列出各条链，并指出当前会话属于哪条 |
| `/relay start <目标>` | 在当前会话开始一条链（等价于 `relay_start`） |
| `/relay cluster <需求>` | 以集群模式开始：先规划，再由你确认并行启动 |
| `/relay launch` | 按已提交的启动方案开出各组会话（等价于输入框上方的启动条和面板的「启动」） |
| `/relay pause` / `/relay resume` | 暂停 / 恢复当前会话的链；效果与面板按钮一致 |
| `/relay handoff` | 立即交接一次，效果与面板按钮一致；会话还在跑时会拒绝 |
| `/relay compact` | 用 DSH 原生 `compaction.compactNow` 压缩当前会话（会话需空闲），作为必须保留上下文时的兜底 |

命令不经过模型，直接由 Host 执行。

## 更新

插件以 `link:` 方式装在 git 工作区里，所以“有新版本”直接看 git 上游：打开面板时比较本地 HEAD 与上游分支，落后时右上角显示「更新到 vX」，没有落后则显示当前版本号。

点击更新会执行 `git pull --ff-only`，然后禁用/启用一次本插件，让 Host 加载新代码。工作区有未提交改动时拒绝更新（避免覆盖本地修改）；没有上游分支或不在 git 里时只显示版本号，不提示更新。

## 门禁：防篡改、插件验证、独立评审、人工终验

模型和人都不能再靠改文件或一句「做完了」结束一条链。从功能清单冻结到链完成，要过四道关：

1. **真理源封存**。清单第一次被 `relay_checkpoint` 接受时（集群模式是启动那一刻），插件把 `features.json`、`PLAN.md`、`SPEC.md` 连同一直在维护的 `relay.json` 的规范化全文存一份到 `~/.dsh/longtask-relay/seals/`。同时插件用 DSH 原生 `agent.ctx.tools.guard()` 给链头、worker 和评审会话装上写前守卫：`write` / `edit` / `apply_patch` 直接改 `.relay/<chainId>/features.json` 或 `relay.json` 会被拒绝（`truth_source_protected`），必须走 `relay_checkpoint` / `relay_propose` / `relay_review`；shell 命令仍由封存兜底。之后插件每次读取都和这份封存比对（JSON 按键排序比，文本统一换行后比，git 换行转换不算改动）。发现不一致：
   - 记一条 `truth.tampered` 审计（附每个变更文件的封存/磁盘 sha256、行数变化和首处差异摘要；JSON 行数按两侧键排序后的文本统计，键序或缩进差异不会被算成整文件改写），面板「需要你处理」里出现这条链；
   - 引擎按封存版本判断（例如手写的 `status: "done"`、`passes: true`、`acceptedBy: "human"` 都不生效），磁盘上的改动原样保留作证据；
   - 这条链的所有工作区写入都被拒（`truth_tampered`），不监督、不交接，链头 goal 暂停；
   - 人在面板的篡改卡里对照两份内容，选「恢复封存版本」或「采纳磁盘改动」（必填理由，写进审计），链才继续。
   冻结时，清单里所有没有插件验证记录的 `passes: true` 一律打回 `false`，防止初始化会话在冻结前预置「已完成」。审计日志同时写一份到 `~/.dsh/longtask-relay/audit/`，面板和 `relay_audit` 读这份，工作区里的 `audit.jsonl` 被删改不影响记录。
2. **插件执行验证命令**。见上文：`passes=true` 时插件亲自跑 verify，退出码 0 才通过。插件是在 Host 进程里执行命令的，不在会话沙箱里，所以每条命令第一次执行前要由人在面板的「验证命令」卡里批准（`requireCommandApproval`）；未批准时 checkpoint 返回 `verify_unapproved`，命令已经写进 `features.json`，模型继续做别的、稍后重试。功能的 `verify` 为空时可以在同一次 checkpoint 里补一条，同样走「先落盘、再由人批准」。**已经存在的命令工具改不了**（返回 `verify_locked`）：要换命令只能手改 `features.json` 里的 `verify`，再在面板的篡改卡里「采纳磁盘改动」并重新批准这条命令。批准按「命令 + 它验证的功能」记：后来新增的功能复用一条已批准的命令，也要重新批准。worker 因为等这条批准而挂起 external 阻塞时，批准命令（或批准 verify 提案、面板直接设定 verify）会自动清掉该 worker 的这条阻塞、恢复它的 goal 并唤醒它，不再需要人再点一次「继续」；与之无关的阻塞（例如等密码、等本人回复）不会被清掉。
3. **finish 重跑 + 独立评审**。`relay_finish` 的门禁全过后，插件把所有功能的命令（去重）和 `verifyFull` 在当前状态下重跑一遍：某条功能的命令现在失败了，这条功能被重开（审计 `feature.regressed`），finish 被拒。终验每条命令都真跑，不取 checkpoint 时记下的缓存通过（缓存按「工作区内容指纹 + 目录 + 命令」存，只给 checkpoint 和 baseline 用）；终验自己的通过按内容指纹留着，同一份代码上再次收尾不重跑，合并后在同一份代码上真跑过的组验证也算；指纹变了，只有在设了 `verifyFull`、上次终验是在已提交的代码上通过、此后工作区没有任何文件变化、该命令的功能也没重新验证过时，才沿用上次终验的通过（`carriedPasses`），任何已跟踪或未跟踪文件变化都会使指纹变化而重新运行。`remoteGate` 和 `noCode` 功能的命令不沿用。全部通过后链进入「评审中」，插件在活着的链头下启动一个**原生 subagent 评审员**（`startActivation` provider `spawn`、`delivery: caller`、独立只读工具策略，不是任何实现过的会话；无原生 subagent 服务的宿主回退为单独顶层评审会话），给它 SPEC / PLAN / decisions 的路径和建链时记录的起点提交，要求它对照设计逐条判定 match / mismatch / missing，并列出设计里没有功能覆盖的需求，用 `relay_review` 提交：
   - 全部 match 且没有未覆盖需求 → 进入「待验收」；
   - 有不一致或缺失 → 对应功能重开（发现写进 notes 和 `REVIEW.md`），未覆盖需求写进 PROGRESS，链回到进行中并唤醒链头会话；
   - 连续 `maxReviewRounds` 轮没通过 → 不再开新评审，直接交给人决定。
   评审会话所有写工具都被拒（`reviewer_read_only`）；原生 subagent 评审员在评审结束、超时或被替换时随 activation 一起释放，不再留在侧栏。评审期间 checkpoint、交接、恢复都被拒；只有人能在面板暂停，等于取消这轮评审（链头会话不能自己取消评审）；被取消或没启动成功的评审不计入 `maxReviewRounds`。评审会话起不来，或评审回合结束没交结论时，插件先催它一次；第二次仍没交（或评审被父会话中止、被用户取消、出错、用完成本上限）时链暂停为 `review-failed`，面板和待办列表会提示原因，可以「重新评审」。最终复跑途中验证命令被改过时这次不算结束（`commands_changed`），什么都不重开，重新收尾即可；复跑途中 Host 被停止也不再误判功能。Host 不能新建会话且没有原生 subagent 服务时跳过评审直接待验收，面板标「未经独立评审」。
4. **人工终验**。「待验收」的链只能由人在面板点「确认完成」变成已完成（这时才完成链头 goal），或「驳回」（必填理由，发给链头会话，评审轮数清零）回到进行中。

**功能评审的 stale 重排**：功能通过后的只读评审提交 `match` 时，若该功能的 `files` 在评审期间变过，这次结论作废（审计 `feature-review.stale`，不计失败轮次）。插件不再立刻重开新会话，而是退避（指数增长，常量见 `lib/engine.js` 的 `FEATURE_REVIEW_STALE_*`），重排前等这些文件静默一段时间（`FEATURE_REVIEW_SETTLE_*`）；同一功能连续 stale 达到 `FEATURE_REVIEW_STALE_MAX` 后不再自动开新会话，记成「需要你处理」的评审待办（重启后仍保留），处理掉重叠写入后点「重开评审」恢复（清计数并重排），最终独立评审仍会重点核对没有单独通过的功能。规划提示要求 `files` 写具体文件或最小目录；冻结/追加和集群提案发现整目录前缀（以 `/` 结尾）时返回 `broadFiles` 警告，冻结或追加时记 `features.files-broad` 审计。

这几道关都可以在配置里关掉（`pluginVerify`、`requireCommandApproval`、`independentReview`、`requireHumanFinish`）。在面板里保存设置会写进宿主侧审计（`config.saved`）；直接改 profile 的 `cordis.patch.yml` 不经过插件，没有审计。

**保留的 DSH 边界**：独立的 Codex 常驻服务进程 / 终端状态栏资源 / `/hooks` 信任诊断不再需要——Host 常驻进程本身提供 Remote 与面板，事件直接在进程内订阅；`auth`（Codex 订阅/API Key 探测）、`headMode`（交互/托管线程形态）在 DSH 下已不再读取（见下文「已不再读取的旧设置」），因为 DSH 会话与登录由宿主原生管理；`autoUpdatePlugin` 的 GitHub 自动拉取构建由 DSH 插件管理/升级流程替代，面板保留 `link:` 工作区的 git 自更新按钮。关闭整个 DSH Host 后不会再后台执行，这与“DSH 会话运行在 Host 内”的原生边界一致。

## 部分验证的人工接受

`finish` 要求每条通过的功能要么 `coverage: full`，要么被人工接受。面板的「接受」/「接受全部」会把 `acceptedBy` 写成 `human` 并打上 `acceptedAt` 时间戳；手工编辑 `features.json` 写 `acceptedBy: "human"`（没有时间戳）不会被认可，必须从面板接受一次。结束链被拒不只报第一条阻塞：未通过、证据不足、部分验证未接受会一起列出。

## 面板

面板和会话里的「任务」页签是同一份数据的不同范围，互相可以跳转：

- 左侧导航的「总览」是打开面板的默认页面，把所有任务链汇总在一页：总体功能完成环与关键数字、全局共享的后台会话并发占用、进行中任务链的卡片（状态、进度、会话轨道、排队数）和已结束列表。并发占用与开新会话时的门禁同源（`maxConcurrentSessions` 跨所有链计数，按 Host 进程共享，不含你自己打开的会话）；占用为 0 时并发卡片显示待命中的轨道插画和引导文案，有后台会话占用后显示对应数量的席位格子；页面动画在系统开启 `prefers-reduced-motion` 时关闭。从会话标签或待办入口跳转时仍直接打开对应的链或待办页。
- 对话页顶部的提醒气泡：有事项等你处理时（DSH 原生工具授权 / 提问，或验证命令待批准、验收、阻塞等任务链待办），在对话页顶部浮出常驻气泡，显示数量与分类；「去处理」优先打开正在等待原生授权的会话，否则打开面板待办；「查看全部」进面板待办；「稍后」收起，出现新事项时再出现。在接力面板或其他全局面板不显示。数据与侧栏计数气泡、总览「待你处理」和面板待办同源（同一份待办判定；模型自己处理的阻塞、已结束链的旧待办不计入）；原生审批仍回到发起请求的会话里作答，气泡只负责提醒和跳转。
- 侧栏「长任务接力」：顶部切换「任务链 / 最近删除」；任务链页最先显示「需要你处理」（等待审批 / 回答的会话、被阻塞的链、出错的链），左侧是链列表（模式：集群 / 单任务、状态或收尾 / 交接阶段、进度、交接次数、峰值上下文、预计结束时间；规划中、等你确认启动的集群会额外标出「等你确认启动」），右侧是选中链的详情：接力轨道（主线会话按交接顺序排开，子会话挂在派发它的那一棒下面，每棒显示上下文占用、峰值、压缩次数、退役原因，点击打开会话）、功能清单（验证命令、证据、负责会话，可按通过状态筛选）、真理源文档（交接说明、进度、交接历史、决策、踩坑）和审计记录，以及暂停 / 恢复 / 立即交接 / 调高交接上限（链因交接次数到顶暂停时出现；删除在详情底部的危险操作区）；部分验证的功能可以在这里点「接受」。暂停的链会写明原因（手动、阻塞、交接失败、交接次数到顶）。只有人能解决的阻塞，做完后点「已做完，解除阻塞」即可让链继续（来自被阻塞 goal 的阻塞要在对应会话里恢复 goal）；功能全部通过后可以在这里填一段验证说明直接结束链，Host 仍会按 `relay_finish` 的规则复核；子会话卡住时可以「收回」它没做完的功能；真理源里可以按关键词搜索链内记忆（与 `relay_recall` 同一套检索）。交接要在原位再点一次确认；删除会先展开后果清单：链目录（功能清单、进度、交接说明、审计）移入 `.relay/.trash/`，可以在面板顶部的「最近删除」页里恢复，恢复后保持暂停，也可以永久删除；删除入口放在详情底部的「危险操作」区，不和暂停/交接混在一起。会话和 goal 不会删除，goal 会先暂停（会话当时没加载的话，下次打开时暂停）；进行中的链要先暂停，链里还有会话正在运行时不能删除。会话的「下游」/「我的任务」会显示原链已删除，而不是引导重新 `relay_start`。
- 会话页签「任务」（原来的「下游」和「我的任务」合并为这一页，会话里只保留一个页签）：顶部是紧凑的链上下文条（标题、模式、状态、规划模式 / 停滞 / 作业 / 冲突 / 阻塞等标签、进度、交接与「在面板中查看」）；「本会话」卡片显示位置（主线 / 子会话、角色、当前 / 已退役、计划模式）、上级或交接后的后继会话、上下文占用 / 峰值 / 压缩次数，以及 goal 的阶段、激活说明和轮次；「我负责的功能」只读列出功能 id、标题、通过状态、部分验证 / 人工接受或评审接受标签（接受状态与插件的验收门禁同源，必须有 `acceptedAt` 才算已接受），以及一行证据或验证命令。主线会话负责的是没有派给子会话的功能（包括前任主线腿仍持有的已分配项），子会话只看自己领到的功能。链头还显示「下游会话」区块：每个子会话的状态、等待授权 / 等待回答、上下文、负责的功能和 goal，按等待你 → 运行中 → 空闲 → 未加载排序，已退役折叠；点击「打开会话」进入子会话，「在面板中查看」进入该链面板。复杂操作（收回、继续、接受部分验证、修改验证命令、审批命令与验收）不在会话页签里做，统一留在面板；页签遵循 DSH 会话视图规范与主题 token：根节点按 DSH 0.4 新约定延伸到浮动输入区下方，自己的滚动区末尾预留 `--dsh-composer-height` + 16px；滚动区左右内边距 20px，卡片间距 12px、卡片内边距 12/16px；字体用 DSH 的 12/18 基准、13/20 正文与 14/22 标题；标签按 DSH Tag 的 11/17 尺寸，小按钮 28px 高；颜色、圆角和边框全部用 `--dsw-alias-*` / `--dsw-font-*` / `--dsw-radius-*`，自动跟随浅色与深色主题；图标放在固定行盒内居中；动效遵循 `prefers-reduced-motion`。

「任务」页签的「在面板中查看」跳到面板并选中这条链；不属于任何接力链的会话只显示一张轻量引导卡。

集群链还在规划、且主会话已提交启动方案时，主会话的输入框上方会出现「启动方案」启动条：显示组数、功能数、每组标题和启动后开几个会话，按钮是「启动 N 个并行会话」（点一次变「确认启动」）。它在对话里就能完成启动，按的是主会话已提交的方案；要改分组就用旁边的「调整分组」跳到面板。面板里同一个启动按钮在链路详情「启动方案」卡片顶部，不在分组列表底部。

「需要你处理」里的「等你确认启动」会跳到这条链，动作按钮是「去启动」。

链列表的状态有三种在看：**运行中**（链头正在生成）、**空闲**（真的没人在跑）、**后台运行**（链头这一轮结束了，但它起的后台作业还在跑）。第三种最容易被误读成停住，所以卡片上还会标出作业数，悬停能看到作业标签；`relay_status` 里对应 `jobs` 字段，`/relay status` 也会写出来。

## 配置

在 profile 的 `cordis.patch.yml` 里覆盖：

```yaml
- id: longtask-relay
  name: 'dsh-longtask-relay'
  config:
    handoffRatio: 0.70
    wrapupRatio: 0.50
    maxHandoffs: 32
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `truthDir` | `.relay` | 真理源目录，相对工作区 |
| `autoHandoff` | `true` | 是否允许自动交接 |
| `wrapupRatio` | `0.50` | 进入收尾的上下文比例（留一半窗口给收尾本身） |
| `handoffRatio` | `0.70` | 收尾后仍到这个比例就强制交接；宿主压缩线更低时插件自动下调（见下文「收尾线、换棒线与宿主压缩线」） |
| `handoffAfterCompactions` | `1` | 压缩过几次后，低比例也触发收尾 |
| `compactedRatioFloor` | `0.50` | 配合上一项的比例下限 |
| `hardCompactions` | `2` | 压缩达到几次后不等边界直接交接 |
| `compactTokenLimit` | `0` | 0 用模型上下文窗口；填更小的 token 数可提前触发收尾，不改模型适配器自身的压缩配置 |
| `maxHandoffs` | `32` | 单链交接上限 |
| `cooldownMs` | `5000` | 同一会话两次判定之间的最小间隔 |
| `wrapupTimeoutMinutes` | `10` | 收尾后空闲多久仍然强制交接（被人打断的时间不算） |
| `staleHandoffMinutes` | `5` | 收尾后多久内必须写出新鲜的 HANDOFF；到期仍陈旧就带着警告交接 |
| `stallMinutes` | `15` | 链头一直在跑，却这么久既没写真理源、也没有任何会话动作（消息、工具调用、后台作业事件）时，面板和 `relay_status` 标出「N 分钟无进展」（多半卡在一条长命令或后台作业里）；只做提示，不暂停、不交接 |
| `commitTruth` | `true` | 收尾/初始化提示里是否要求提交真理源；关掉只记录 sha256 |
| `agentPreset` | 空 | 新会话使用的 preset；空表示继承当前会话 |
| `inheritPermission` | `true` | 接力会话和子会话沿用上一个会话的权限预设（沙箱模式 + 审批策略，例如完全权限）；关掉后新会话用 DSH 设置里的默认预设。上一个会话是自定义组合（不对应任何预设）时不继承 |
| `workerApproval` | `never` | 继承预设之后再覆盖审批策略：`inherit` 不覆盖；`ask` 每次询问，无人值守时会一直等；`never` 不询问，需要升级权限的操作由宿主直接拒绝（宿主问过审批却被拒或没人能答的调用，插件记审计 `session.permission-denied`，会话同一回合里提的阻塞随之改成只能在会话里回话、不再给面板按钮）；开了「链头可批准」时工作会话、配了飞书审批人时插件开的所有会话改用 `ask`，否则宿主不发审批请求、链头和飞书都收不到 |
| `headApprovesWorkers` | `false` | 工作会话等待批准的工具调用也告诉链头，链头可用 `relay_control action=approve/deny` 批准或拒绝（只限本链工作会话，不含提问，不记成长期规则）；链头、飞书卡片和 DSH 会话里的网页审批卡同时等，先答的算，其余的卡被收回（飞书卡写明是谁答的）；链头 15 分钟没答就退出这场比赛，所有人都答不了时按「不可用」结束、不授权。DSH 下通过原生 `approval/request` 衔接；`workerApproval` 为 `never` 时工作会话自动改用 `ask`，为 `inherit` 且链头是 `never` 时不生效，要改成 `ask` |
| `autoPickRecommended` | `true` | 会话以 DSH 完全访问权限预设（沙箱 `danger-full-access` + 审批 `never`，不再询问审批）运行时，要人选的阻塞（带选项和推荐项）直接采用会话推荐的选项，不等人；选了什么记成用户可见裁定，事后可在待确认裁定里推翻。带 `acceptCoverage` / `waiveVerifyFull` 动作的选项仍等人 |
| `pauseGoalOnRetire` | `true` | 交接后暂停旧会话的 goal |
| `goalRoundsPerHandoff` | `16` | 给链头、worker 和交接后的新会话分配的 goal 续轮上限 |
| `inheritGoal` | `true` | 交接时新会话沿用你自己建的 goal，轮次只给剩余部分（上限减已用轮次）；插件建的 goal 不继承，每次交接新建；关掉后统一新建 |
| `rearmGoalOnReload` | `true` | Host 重启或插件重载后，恢复本插件建的 goal 的自动续行；用户自己建的 goal 不动 |
| `maxClusterSessions` | `4` | 集群模式一次启动最多分几组 |
| `worktreeRoot` | 空 | 工作树存放目录；留空放在仓库旁，可填仓库外的绝对路径 |
| `worktreeSymlinkDirectories` | 空 | 相对仓库根、逗号或空格分隔的目录（如 `node_modules dist`）；建组 worktree 时从主检出链接进去（Windows 用 junction），清理前先解除链接，不会顺着链接删主检出 |
| `worktreeSparsePaths` | 空 | 相对仓库根、逗号或空格分隔的目录；填了用 cone 模式稀疏检出这些目录，留空检出全部 |
| `worktreeReserveGiB` | `5` | 工作树所在卷保留的空闲空间 |
| `worktreeBudgetGiB` | `2` | 每个工作树的估算预算，用于计算可用并发 |
| `worktreeConcurrency` | `3` | 每条链同时活跃的独立工作树组上限 |
| `inheritPlanMode` | `true` | 旧会话处于计划模式时，接力会话和子会话也以计划模式启动 |
| `notifyOldSession` | `true` | 交接后给旧会话留一条退役说明 |
| `pauseOnExternalBlocker` | `true` | 遇到「只有人能解」的阻塞（`kind=external`）时暂停该链 |
| `requireStrongEvidence` | `true` | 只在 `pluginVerify` 关闭时生效：通过的功能是否必须带「像命令结果」的证据 |
| `requireHumanAcceptedCoverage` | `true` | 低覆盖率是否必须由人确认；把部分覆盖当常态的项目可关掉 |
| `pluginVerify` | `true` | 标通过时由插件执行 verify 命令、finish 时重跑全部命令；关掉后回到「看证据文本」的旧规则 |
| `requireCommandApproval` | `true` | 每条 verify 命令首次执行前要人在面板批准（插件在会话沙箱外执行命令） |
| `verifyTimeoutSeconds` | `900` | 单条 verify 命令的超时，超时杀掉进程树并按失败处理 |
| `baselineTrialTimeoutSeconds` | `120` | 命令刚批准、功能开工前插件先试跑一次 verify 命令（看它在开工前是不是已经能过、能不能跑起来），这是试跑的时限；测试文件还没写好的命令直接跳过试跑。`verifyFull` 计时仍用 `verifyTimeoutSeconds` |
| `finishMinFreeGiB` | `5` | 结束链前工作区所在盘至少要剩这么多 GiB，不够就不跑复验、直接说明原因；`0` 不检查 |
| `finishStopEarly` | `true` | 结束链复验时先跑上一轮失败的命令；仍失败就停在那里，其余命令这轮不跑、对应功能不重开（反正要先修） |
| `verifyLanePerWorktree` | `true` | worktree 组的验证在该组自己的目录里并行跑，不再排在整条链的验证队列后面。同时跑几条由本机余量决定：前两条直接跑（4 核以下的电脑一条），再多要整机 CPU 占用低于 75%；空闲内存不够就等。和别的命令同时跑时失败的（抢端口、抢数据库、太慢超时），单独再跑一次才算数，单独能过的 7 天内都单独跑 |
| `finishCopies` | `0` | 结束链复验时，验证命令在工作区和它的几份副本（临时 git worktree，跑完删掉，放在 `worktreeRoot` 或仓库旁边）里同时跑。`0` = 自动：按核数、内存、磁盘定，最多 4 份，8 核以下或预计不到 10 分钟时不开副本；`1` = 只在工作区跑。命令要先批准时（默认），副本里还得装依赖的项目自动时不开副本；填 2 以上就是同意插件在副本里按锁文件装依赖（如 `npm ci`）。开了 `verifySandbox` 不用副本。有子模块，或缺被 git 忽略的本机配置（`.env*`、`*.local.*`，没写进 `.worktreeinclude`）时也不开副本。副本里失败的回工作区再跑一次，以工作区为准；有 2 条命令是工作区能过、副本不过，这条链此后不再用副本 |
| `verifySandbox` | `false` | 验证命令改由宿主自己的壳（Windows 上是 PowerShell）按链头会话的沙箱策略执行：沙箱模式和工作区取链头会话的，本次运行的目录和它的临时目录另加为可写。限制见下文「验证命令的执行环境」 |
| `verifyPassEnv` | `[]` | 验证命令默认拿不到的环境变量里，要放行给它的变量名列表（如 `["NPM_TOKEN"]`），见下文「验证命令的执行环境」 |
| `independentReview` | `true` | finish 后开一个只读评审会话，对照 SPEC / PLAN 核验交付 |
| `featureReview` | `true` | 每个功能通过后开只读会话单独审它；不符即重开（需 `independentReview`） |
| `requireAcceptance` | `true` | 冻结功能和追加功能时每个功能至少一条 `acceptance` 验收条目 |
| `autoMergeOnFinish` | `true` | 功能全部通过、只差合并时由结束流程合并 worktree 组；关掉则在面板逐组合并 |
| `maxReviewRounds` | `3` | 评审连续不通过几轮后不再开新评审，交给人决定 |
| `requireHumanFinish` | `true` | 评审通过后等人在面板确认完成；关掉后评审通过即完成 |
| `maxConcurrentSessions` | `0` | 插件自建的后台/接力/评审会话并发上限；**所有任务链共用一个池**（按 Host 进程），不含用户自己打开的初始会话，满了自动排队重试。`0` = 按本机自动定：核数与「(总内存 − 4 GB) / 2 GB」取小的，夹在 2 到 8；也可填 1 到 16 |
| `workerMcp` | `all` | `relay` 时工作会话通过 DSH 工具限制隐藏 `mcp__*` MCP 工具，保留内置工具 |
| `maxChainTokens` | `0` | 单链累计 token 上限（来自 DSH `tokenUsage` 投影），0 不限 |
| `maxChainCostCny` | `0` | 单链估算费用上限（人民币元）；按 DSH 原生 token 用量、下面配置的高峰单价与 DeepSeek 官方渠道闲时半价估算，不是账单金额 |
| `inputCnyPerMillion` / `cachedCnyPerMillion` / `outputCnyPerMillion` | `0` | 估算费用用的每百万 token 高峰单价（人民币元） |
| `notifyEnabled` | `true` | Webhook 与本机命令两种外部通知的开关；飞书不看它，由 `feishuEnabled` 单独开关（站内面板不受影响） |
| `notifyWebhook` | 空 | POST JSON 的 Webhook；飞书/Lark 自定义机器人地址自动按文本消息格式发送。地址带令牌，存进 DSH 凭据服务（引用名 `LONGTASK_RELAY_NOTIFY_WEBHOOK`），配置文件里没有明文 |
| `notifyCommand` | 空 | 有待办时执行的本机 shell 命令，内容在 `RELAY_NOTICE_KIND` / `_CHAIN` / `_TITLE` / `_TEXT` / `_JSON` 环境变量里。命令写成调用一个脚本，在脚本里读环境变量（例：`pwsh -File D:\notify.ps1`，脚本里用 `$env:RELAY_NOTICE_TEXT`；或 `node notify.mjs`，用 `process.env.RELAY_NOTICE_TEXT`）。命令里可能带令牌，按凭据处理：存进 DSH 凭据服务（引用名 `LONGTASK_RELAY_NOTIFY_COMMAND`），配置文件里没有明文，面板读回只显示 `(set)`。不要在命令行里引用 `%RELAY_NOTICE_TEXT%` 或任何通知变量：Windows 的 cmd 会先把 `%…%` 变量引用展开进命令行再解析，正文（来自模型写的阻塞说明、链目标）里 `&` 后面的内容会被当命令执行；`%RELAY_NOTICE_TEXT%` 以及 `%RELAY_NOTICE_TEXT:~0,120%`、`%RELAY_NOTICE_TEXT:a=b%` 这类子串、替换写法都算，保存时设置页给警告，Windows 上插件不执行它 |
| `feishuEnabled` / `feishuAppId` / `feishuAppSecret` / `feishuChatId` / `feishuApprovers` | `true` / 空 / 空 / 空 / 空 | 自建飞书应用长连接待办卡片；`feishuEnabled` 是总开关，App ID 和 App Secret 都填了才真正连接；`feishuAppSecret` 存进 DSH 凭据服务（引用名 `LONGTASK_RELAY_FEISHU_APP_SECRET`），配置文件里没有明文；`feishuChatId` 留空自动找机器人所在群；`feishuApprovers` 是允许按按钮的 `ou_…` 列表，留空时没有人能按待办卡片的按钮，也不发远程授权卡；`feishuEnabled` 默认开，没填 App ID / Secret 时不连接 |
| `aftercareEnabled` | `false` | 链变为 `done` 后自动开一个跟进会话，见「链完成后的跟进会话」 |
| `aftercarePromptFile` | 空 | 跟进会话的提示词文件（UTF-8）；相对路径相对 `<DSH_HOME>/longtask-relay/aftercare`；开启时必填 |
| `aftercareCwd` | 空 | 跟进会话的工作目录（绝对路径）；留空用刚结束链的工作区 |
| `aftercareAgentPreset` | 空 | 跟进会话的 agent preset；留空用宿主默认 |

**保存设置**：面板保存时只把和默认值不同的项写进 profile 的 `cordis.patch.yml`。数值项（比例、上限、超时、预算、单价）是热配置，保存后立即生效、插件不重启，正在跑的验证命令照常跑完；改开关或文字项会让宿主重载插件。旧版本写在配置里的 `feishuAppSecret`、`notifyWebhook`、`notifyCommand` 明文，插件启动时自动迁进 DSH 凭据服务并从配置里删掉（这一次插件会重载）；没有凭据服务的宿主仍存在配置里。面板读回的密钥（含 `notifyCommand`）只显示 `(set)`。

**不合法的组合保存时被拒绝，并说明原因**：`wrapupRatio` 不低于 `handoffRatio`；`handoffRatio` 不低于宿主 `compaction-basic` 的 `thresholdRatio`（含 `modelPolicies` 里各模型的阈值，宿主关了自动压缩 `auto: false` 时不查）；打开 `aftercareEnabled` 却没填 `aftercarePromptFile`。

**已不再读取的旧设置**：`autoUpdatePlugin`（Claude 版面板的自动更新）、`auth`、`headMode`（Claude 版常驻服务进程的会话凭据与链头托管方式）、`seedGoalOnHandoff`、`clusterGoals`（有原生 goals 服务后每个会话都会建 goal）、`autoContinue`、`maxAutoContinues`（插件自己的催促续跑，DSH 0.3 由原生 goal 续行）。旧配置里写着它们也照常加载，读到即忽略，设置页不显示，保存时不再写回。

**费用估算口径**：DSH 只上报 token 用量，金额是插件估算，不是账单。`relayUsage` 会话投影按每次模型调用（同一 turn/step 的重试尝试替换一次，`llm/retry-started` 关闭旧尝试）归集用量，并用请求发起时刻（`step/start` 或重试开始）判定高峰/闲时。DeepSeek 官方渠道（`deepseek-account`、`deepseek-official`）适用官方峰谷规则：北京时间周一至周五（不含中国法定节假日）9:00–12:00、14:00–18:00 为高峰；其余时段以及周末、法定节假日全天为闲时，按配置单价的一半计费。其他渠道、拿不到时间或渠道的用量按配置的高峰单价固定计费。国家法定节假日表内置 2026–2027 年（国办发明电〔2025〕7号、〔2026〕10号），没有节假日表的年份（2028 年起，直到补表）仍按周末和上面的时段判断，工作日夜间照样半价，只有当年法定节假日落在工作日的 9:00–12:00、14:00–18:00 因无法得知而按高峰计费；每年国务院通知发布后在 `lib/pricing.js` 的 `WEEKDAY_HOLIDAYS` 补表。上下文压缩时的摘要请求（`compaction/summary` 的用量）同样计入用量和费用；链上会话开的 DSH 原生子代理，用量计入所属链的上限，到顶时一并取消。金额内部是整数纳元（1e-9 元）。旧版本按 USD 单价估算的链保留原估算（按 1 CNY = 0.15 USD 折成人民币），只有升级后的新用量走新算法和当前单价；旧 USD 配置字段（`maxChainCostUsd`、`inputUsdPerMillion`、`cachedUsdPerMillion`、`outputUsdPerMillion`）仍可读，旧单价按“原值视为闲时价”换算成人民币高峰价（`× 2 / 0.15`），旧上限按 `÷ 0.15` 折算成人民币。

**重要**：两个比例分工不同 —— `wrapupRatio`（默认 0.50）开始收尾，`handoffRatio`（默认 0.70）在收尾之后仍然到点就强制交接；前者必须小于后者，配置校验会拒绝反过来的组合。

**收尾线、换棒线与宿主压缩线**：三条线必须是「收尾线 < 换棒线 < 宿主压缩线」——宿主先压缩的话，压力被降下去，插件就不再收尾、换棒。宿主 `compaction-basic` 的压缩线不是固定的 0.8，而是 `min(窗口 × thresholdRatio, 窗口 − 输出预留 − headroomTokens)`（默认 `thresholdRatio` 0.8、`headroomTokens` 65,536，输出预留是这次请求的 `maxTokens`），按它自己估的 token 数判断。插件每次评估时按同一公式、同一会话当前的模型路由（含 `modelPolicies` 里该模型的覆盖）算出宿主压缩线，并取宿主估数与上次请求用量中较大的一个作压力：

- 换棒线 = `min(handoffRatio, 宿主压缩线 × 0.9)`（留一成给一步里突然变大的工具结果）；
- 收尾线 = `min(wrapupRatio, 换棒线 × wrapupRatio / handoffRatio)`（保持配置的比例，默认 5/7）。

默认配置下：

| 窗口 / 输出预留 | 宿主压缩线 | 换棒线 | 收尾线 |
|---|---|---|---|
| 1,048,576 / 256,000 | 69.3 % | 62.4 % | 44.6 % |
| 200,000 / 32,000 | 51.2 % | 46.1 % | 32.9 % |
| 128,000 / 8,000 | 42.6 % | 38.3 % | 27.4 % |

宿主关掉自动压缩（`auto: false`）或拿不到它的设置时，按配置的两个比例。`compactTokenLimit` 再把窗口压小时，两条线按压小后的窗口算，仍不高于宿主压缩线。

## 证据与阻塞的规矩

- **`passes` 由插件验证**：默认（`pluginVerify` 开）由插件执行 verify 命令判定，见「门禁」。关掉 `pluginVerify` 时退回旧规则：`evidence` 里要出现命令、退出码或计数，`relay_checkpoint` 写入 `passes=true` 时先挡一道（`evidence_too_weak`），`relay_finish` 再复核一遍。
- **数字不许手写**：真理源里的计数必须来自 `statusCheck` 的输出引用，否则下一棒会把过时数字当事实。
- **阻塞分三类**：`external`（等人：账号、机器、只有 owner 能做的决定）、`code`（等自己修）、`decision`（等一个选择）。`external` 会暂停链并写下「谁要做哪件事才解开」，避免继续开新会话空转；链头的 goal 会随链一起暂停，否则目标轮会绕过暂停继续给会话发指令。面板解除阻塞时一并恢复这个 goal。
- **与桌面端目标功能的关系**：目标（goal）管一个会话内的自动续轮，接力管换会话，两者串行互补。有原生 goals 服务时，链头、worker 和交接后的新会话总会按链目标和当前进度建一个 goal，新会话由目标轮驱动继续；插件自己的自动续跑回退只在宿主没有 goals 服务时生效。反过来，链头会话的 goal 进入 `blocked` 时（例如轮次耗尽），链会被记为 external 阻塞并暂停；在目标条里恢复或清除 goal 后，链的这条阻塞会立即解除（不再等下一次空闲评估），恢复链时也会马上核对 goal 并清理这类过期阻塞。对插件建的 goal，把 `pauseOnExternalBlocker` 关掉时只记录阻塞、继续交接，让新会话重新拿到轮次预算。
- **发现新工作只能追加**：`relay_checkpoint` 的 `addFeatures` 需要 `reason`，追加动作会写进 `PROGRESS.md`，让「初始化时没想到」这件事留下痕迹。

## 与目标模式、计划模式的配合

- 收尾指令发出后和交接开始时，插件会取消旧会话 goal 的自动续行（只取消续行，goal 本身的阶段不变），避免旧会话在收尾后又被目标轮推着继续干活，或在新会话已经启动时多跑一轮。
- 交接时新会话继承旧会话的 goal：你自己建的 goal 会被继承，目标不变、轮次只给剩余部分；本会话显示的是它拿到的剩余额度。旧 goal 轮次用完时不继承，链记一条阻塞等你处理。插件建的 goal 不继承，每次交接都按 `goalRoundsPerHandoff` 新建（链头、worker 一律如此，不论旧配置 `seedGoalOnHandoff` / `clusterGoals`）。你的 goal 处于阻塞或被你暂停时，不会被换成新建的 goal；阻塞的 goal 在交接后还会留下一条阻塞，等你处理。`inheritGoal` 关掉后一律新建链 goal。
- DSH 重启后不需要有人点开会话：插件启动时对每条在做事的链，经宿主的 `sessionController.resolveAgent` 加载链头和没退役的工作会话（宿主晚于插件发布这个服务时每秒找一次、最多 30 秒；审计 `session.revived`）；加载失败就给链头记一条等人的阻塞、给工作会话记一条阻塞，写明宿主回的原因，在面板「已做完，解除阻塞」后再加载一次（`session.revive-failed`）。重启前你发给会话、还在排队的话，宿主只放回队列、不会开始处理；插件加载会话后让它按原来的顺序接着处理（`session.queue-started`）；你停下的会话和暂停的链除外。重启时在评审的链，评审员（原生子代理不随重启复活）重新开评审，已出结论但最终运行没跑完的接着跑；映射评审被打断的重跑。同一台电脑上开着多个 DSH 时，一条链只由认领它的那个驱动，其他 DSH 对它只读，操作被拒并说明是哪个进程在驱动；认领的进程退出后，别的 DSH 在 15 秒一次的巡检里接手。
- 本插件建的 goal 在 Host 重启或插件重载后会被恢复自动续行（每次会话加载各恢复一次）；用户自己建的 goal 不动。链进入评审或待验收时，链头 goal 先暂停；人在面板确认完成时，本插件建的 goal 一并标为完成；评审不通过或被驳回时 goal 恢复。
- 在面板里暂停一条链会同时暂停链头会话的 goal，恢复链时把这个 goal 一并恢复；会话自己调用 `relay_control` 暂停链不动 goal。
- 链完成（`done`）时插件会取消仍在运行的链头当前 turn（审计 `chain.head-stopped`），避免面板显示结束而对话框还在跑；链头自己的交付动作（提交推送、回填/关闭 issue、释放认领）要在 `relay_finish` 前完成。用户/模型自建的 goal 插件不完成它，只保持暂停/disarm，不会再自动续轮。
- 旧会话处于计划模式时，接力会话和子会话也以计划模式启动。
- 计划模式下单任务模式的 `relay_start` 会被拒绝：先把计划做完并批准，再开链。批准后的计划写进 `PLAN.md`，`features.json` 据此拆分。集群模式相反：`relay_start` 会把主会话切进计划模式，计划批准前 `relay_propose` 被拒，面板启动也被拒并说明计划还没批准；集群启动后的子会话不继承计划模式。
- 面板和会话「任务」页签会标出处于计划模式的会话；链详情的「目标」一行显示当前会话 goal 的阶段、轮次用量，以及续行是被插件暂缓（等待交接）还是随链暂停。

## 1.15.0 审查修复后用户看得到的变化

括号里是审查清单（`.relay/sets/review-1.15.0.md`）的编号。

- DSH 重启后，进行中的链自己接着走：链头和工作会话被加载，评审重开，没跑完的最终运行接着跑；加载不了时出一条写明原因的待办；工作会话刚开好、宿主还没存盘就退出的，自动换一个新会话接手，不用人处理；重启前你发给会话、还在排队的话，重启后接着处理（H05）。
- 同一台电脑上开着多个 DSH 时，一条链只由认领它的那个驱动，其余 DSH 只读、操作被拒并说明；认领者退出后 15 秒一次的巡检里被接手（H15）。
- 收尾时的最终运行每条命令真跑，不再取 checkpoint 缓存的通过；`remoteGate` 和 `noCode` 功能的命令从不沿用旧通过（H03）。
- 集群链的主会话被切进计划模式，计划批准前不能提交启动方案，面板启动也被拒；单任务的 `relay_start` 在计划模式下被拒（H10）。
- 带审批的工具调用由链头、飞书卡片、DSH 会话里的网页审批卡同时等，先答的算、其余的卡被收回；被拒的调用记审计，同一回合里提的阻塞改成要你在会话里回话（H14）。
- `workerApproval=never` 时，只要链头可批准或配好了飞书审批人，相应的会话改用 `ask`，否则宿主在问之前就拒绝，没人收得到请求（M14、X01）。
- `feishuEnabled` 默认 `true`，只有 App ID 和 App Secret 都填了才连接；`notifyEnabled` 只管 Webhook 和本机命令，不管飞书（X07、L30）。
- 评审员回合结束没交结论，先催一次，第二次还没交就把链暂停为 `review-failed`，可「重新评审」（H13）。
- 设置里的数值项保存后热生效、插件不重启；改开关和文字项才重载（M26）。
- 在会话里按停止，会杀掉这次调用正在跑的验证命令，不再等它跑完后写通过（M06）。
- 包里带 `skills/relay-chain/SKILL.md`，启动时注册为运行时技能（L24）。
- 收尾时沿用上次最终运行结果、这次没有真跑的功能，在验收弹窗和功能详情里写明（Y01）。
- 单独开会话的评审员从第一轮起就用链头当前的沙箱和审批设置，功能评审员也一样（Y05）。

## 已知限制

**0.2.128–0.2.132 移植补充**：写盘失败（审计、收尾缓存、费用、评审状态、失败输出文件）会在面板「需要你处理」、飞书卡片和 Webhook 通知里出现，点「知道了」清除；收尾复验先跑上轮失败命令，仍失败即停（`finishStopEarly`），失败输出写到 `.relay/<链>/verify-output/`，偶发失败单独重跑并记 `verify.flaky` / 面板验收提示；`maxChainCostCny` / `maxChainTokens` 到顶时用 DSH 原生 `agent.cancel({ kind: 'hook' })` 立即取消该链活跃会话并记 `chain.budget-stopped` 审计。面板新增验证命令编辑（`verifyFull` / `verifyFast` / `statusCheck` / `remoteGate` 及清空远端门禁、每个功能的验证命令）、工作会话「继续」按钮、验证命令提示、验收卡片的 CI 漏检与已接受部分覆盖汇总。链头批准工作会话通过 DSH 原生 `approval/request` 桥接，人工与链头谁先作答谁生效。统计等待/复验/交接待办可用 `node scripts/relay-metrics.mjs <chainId> [--json] [--home <dir>]`（DSH 从 Host 审计日志统计；Claude 的会话 JSONL/USD 字段在 DSH 不存在）。

**0.2.133–0.2.134 移植补充**：组分支被合并（含手工 `git merge`）后，只统计工作区 `HEAD` 还没有的提交（`git rev-list base..branch ^HEAD`）；工作区已手工合入全部提交时撤回「合并后又多了 N 个提交」的提示并清掉对应的 `lastError`。跳过权限模式（DSH 完全访问权限预设：`permissionPresets.current/resolve`，回退 `sandboxMode` / `approvalState` 原生投影）下，`checkpoint` 中带推荐项且无副作用的阻塞按推荐项自动采用，记 `blocker.auto-picked` 审计与用户可见裁定；选项带接受覆盖/豁免整体验证动作或需要用户原话的仍等人。

**跳过权限与 no-baseline 提示（1.11.1）**：路径或文件名属于 backlog / todo / issue / checklist / progress / notes / log / readme / 指令文档（按文件名或目录名中的整词识别，含 `docs/TODO.md`、`docs/README.md`、`backlog.md`、`docs/progress.md` 等子目录写法；`CLAUDE.md`、`AGENTS.md` 等指令文档同样排除）的，不再被 `namedDocuments` 当作设计文档，不触发 `noBaselineHold`；真正的设计文档（如 `docs/design.md`、`PRD.md`）仍照常要求人在面板确认不带基线。`noBaselineHold` 的消息明确要求会话不要直接改 `relay.json`、真理源文件或 Host 封印来绕过等待，确实只是普通工作文档时请人在面板确认。

**0.2.135 移植补充**：清理合并组 worktree 前先解除会话自建的指向 worktree 外的链接（符号链接/junction），不会顺着链接删除主检出；有评审会话仍在 worktree 内工作时暂缓清理，等它空闲再清；清理失败记 `cluster.cleanup-failed` 并通知链头；委派提示要求 worker 不要自己建链接，缺的目录在 worktree 内安装或通过 `worktreeSymlinkDirectories` / `.worktreeinclude` 配置。功能评审提示带上点名本功能或其 `splitFrom` 的裁定（含被推翻项及人要求的新做法）；手工合并/收编组分支后在工作区重跑组验证并运行 statusCheck/verifyFast（收尾时的合并除外）；部分覆盖的功能评审在跑或排队时不再提前报等人接受。

**0.2.136–0.2.137 移植补充**：面板沿用浏览器原生 flex 换行，标题不带链短 id；飞书侧挂连按只执行一次，成功结果单独写回卡片并在失败时从 15 秒起翻倍重试最多 5 次（不重做操作），同一张卡片再次按到已处理项返回原结果，长连接被 SDK 放弃后按 15 秒起翻倍、最长 30 分钟重建并在就绪后重置退避，过期或重复按键写日志；DSH 原生审批回退与过期卡片刷新逻辑不变。

- 顶层会话之间没有父子关系，链结构完全由插件记录；手动归档会话会让链出现悬空引用。
- 新会话会重新支付一遍 system prompt 与工具 schema 的成本。
- 「只有人能做」的面板动作（批准、验收、采纳、确认裁定、暂停、保存设置等，`relay/*` 里除读取以外的全部方法）在宿主端按调用者把关：插件读 DSH 网关给这次调用的调用者（`principalOf(ctx.invocation)`），不是本机主人的调用者（例如 LiveShare 的旁观者）一律拒绝，并记一条 `remote.refused` 审计，写明调用者；主人做的动作审计记 `human`；飞书侧挂代人按的按钮在宿主进程内调用、不经网关，按主人处理（`feishuApprovers` 管谁能按）。这条边界管不到：会话的 shell 以你的系统用户身份运行，能读 `<DSH_HOME>/.credentials.yaml` 自己签出登录 Cookie，用它发的调用在宿主看来就是主人本人，插件分不出来（宿主文档也写明这是约定不是边界）；同一个宿主进程里的其他插件直接调用 `relay` 服务也不经过网关，不带调用者。要防这两种，只能不给链会话完全访问权限或在沙箱里跑。
- 封存只防工作区里的改动。会话拿到完全访问权限时，它也能用 shell 直接改 `.relay/<链>/relay.json`、真理源文件和 `~/.dsh/longtask-relay/seals/` 下的封存与审计；改写封印会让防篡改检测失效，防这种情况只能靠沙箱/权限预设（不要给链会话完全访问权限，或在规则里明确禁止）。遇到 `no-baseline` 等待时只能由人在面板确认或删除链，不要直接改文件。
- 验证命令在 Host 进程里执行，默认不受会话沙箱约束（`verifySandbox` 打开后受链头会话的沙箱约束，见下）：被批准的是命令字符串，命令实际跑的测试代码模型可以改。所以封存挡得住直接改真理源，挡不住借测试代码去改宿主侧文件。这是验证命令由插件在宿主侧执行带来的固有边界，要收紧用 `verifySandbox`。

**验证命令的执行环境（审查 1.15.0 M27、M28、L08、L09）**：

- **用哪个壳**：Windows 上宿主给模型的是 PowerShell（`pwsh` 工具），所以在 Windows 上新开的链（开链时宿主的壳是 PowerShell）记下 `verifyShell: "pwsh"`，验证命令按宿主 `pwsh` 工具的方式执行（同一个 PowerShell、`-NoLogo -NoProfile -NonInteractive -Command`、同样的 UTF-8 输出设置）；模型在 `pwsh` 工具里试通的命令原样记下即可。最后一条原生程序的退出码原样传出（`exit 75` 仍表示缺前置条件）。之前开的链照旧用 Git Bash（没装时 cmd.exe），Linux、macOS 用 `sh`；开链提示、交接与派活提示都写明这条链用哪个壳。批准命令时把它当时用的壳一起封存，此后这条命令一直在那个壳里跑。
- **壳语法错的命令直接换**：一条从没成功跑过的命令，失败原因是壳解析不了它（bash 的 `syntax error`、PowerShell 的 `ParserError`、cmd 的 `was unexpected at this time`），这次失败不计入失败次数；模型用 `features[].verify` 交上改正后的写法，直接替换旧命令，不走等人批准的提案。`requireCommandApproval` 开着时，新命令第一次执行前仍要人批准（与任何新命令一样）。

- **清掉的环境变量**：名字里含 `KEY`、`PASSWORD`、`SECRET`、`TOKEN`（不分大小写）的变量，和所有 `DSH_` 开头的变量，验证命令都拿不到（宿主的模型接口密钥 `DEEPSEEK_API_KEY` 就在其中）；规则与宿主给自己子进程用的 `scrubbedParentEnv` 相同。`PATH`、`HOME`、语言区域、代理变量照常保留。`RELAY_BASE`（链起点提交）由插件显式传入。
- **需要时怎么放行**：在设置里把变量名写进 `verifyPassEnv`（例如 `["NPM_TOKEN", "GH_TOKEN"]`），插件按名字从宿主环境取值显式传给验证命令；只按名字放行，插件不记录、不打印变量的值。
- **批准封存什么**：批准卡里每条命令列出这次封存的文件（`sealedFiles`：命令行上直接写到的脚本，`npm test` 这类是 `package.json`）。这些文件内容变了，命令要人重新批准。没列出的文件——脚本 `import` / `require` 的模块、测试目录里的用例、依赖包、数据文件——改了**不会**再问；要连它们一起把关，就把它们写在命令行上，或打开 `verifySandbox` 限制命令能碰的范围。
- **进程清理**：宿主有 `subprocess` 服务时（Linux、macOS 上按 `sh` 执行的命令，Windows 上按宿主 PowerShell 执行的命令），命令和它启动的全部进程在宿主的受管范围里跑，超时或命令结束后连脱离父进程的后台服务一起停掉，结果末尾写明 `the command left processes running … stopped`。Windows 上仍按 Git Bash / cmd.exe 执行的命令（旧链、按 Git Bash 批准的命令）用 `taskkill /T` 杀进程树：Git Bash（msys）启动的程序会脱离宿主的 Job，父进程已退出的后台服务**清不掉**；超时、或命令退出后仍有进程占着输出时，结果末尾写明 `ran through Git Bash … a background service it started is not stopped when it ends`（不占输出的脱离进程插件看不出来，不另提示）。找不到 `taskkill` 时只结束命令自己的进程，宿主不退出，日志告警。
- **`verifySandbox` 的限制**：命令由宿主的壳解释——Windows 上是 PowerShell，按 Git Bash 语法写的命令（`VAR=x cmd`、`test -f`）会失败；Windows 沙箱只做到部分隔离；要写家目录、工作区外（链头会话目录、本次运行目录和它的临时目录以外）或联网的命令会被沙箱拒绝；每条命令多约 1 秒启动开销。宿主没有 `shell` 或 `sandboxPolicy` 服务时命令不执行（记为失败并说明原因），不会退回沙箱外执行。
- 插件验证只证明 verify 命令退出码为 0，命令本身测得够不够由人在批准命令时把关；评审会话的结论仍是模型判断，最后由人工终验兜底。
- 评审会话通过 DSH 原生 `tools.restrict` 只保留只读工具与评审工具，并叠加计划模式；没有工具服务时仍会降级到只读提示词约束。
- 在工作区里 `git checkout` 到旧提交、或手工改了封存文件，都会被当成篡改：这是有意的，由人选择恢复还是采纳。
- 未加载的会话没有实时上下文数值，面板显示「未加载」。
- 一个 Host 进程内的运行态不跨进程共享：峰值压力、判定冷却、交接中的忙标记。压缩次数、收尾时间、`ready` 和链结构都持久化在链文件里，重启或重载后恢复，不会重复收尾。
- 委派给 subagent 的调用会被工具拒绝。
- worktree 组要求工作区是 git 仓库、它起步要用的文件都已提交（未 `git add` 的新文件也算，验证产物不算）；合并后的 worktree 和分支会在 worker 空闲、没有评审会话占用且原会话不再负责被重开的功能时自动清理（有新提交、未提交改动、子模块提交搬不走或清理失败时保留并在审计说明）。规划会话上下文吃紧时会交接给新的规划会话；子会话上下文吃紧时把未完成的功能交回链头。
- 独立 Codex 后台进程 / 终端状态栏 / `/hooks` 信任诊断 / 订阅额度探测由 DSH 宿主原生的常驻会话、Remote、面板、状态条和登录管理替代；`auth`、`headMode` 已不再读取（旧配置里写着也照常加载，读到即忽略）。DSH 原生只提供 `tokenUsage`，不提供账单或订阅额度窗口，费用上限仅按配置单价估算（人民币高峰价，DeepSeek 官方渠道闲时半价）；账号余额是真实余额。关闭整个 DSH Host 后不会后台执行。
- 飞书侧挂需要配置自建飞书应用并安装 SDK，并确保 bundle 的 `longtask-relay-feishu` 行已加载；未配置时只走站内面板与 Webhook / 命令通知。真实飞书长连接与按钮回传仍需在配置后实机验证。DSH 原生审批中只有接力链会话的 `approval/request` 会进入飞书远程授权卡片，审批人以外的用户、过期卡片和断开连接的请求都不会被放行；问答 `user-questions/request` 只有链头会话的会进接力待办（面板、飞书卡片，人在任一处答都算），其余会话的仍留在 DSH 原生界面；工作会话和评审员没有提问工具（工作会话改提带选项的阻塞）。

**跨链报告（0.2.141–0.2.144 移植补充）**：`node scripts/relay-report.mjs [--split <版本>] [--json] [--home <dir>]` 读取 DSH 自己的 host audit（`<home>/longtask-relay/audit/<chainId>.jsonl` 或 `--home` 指向的 relay home）和各链的 `chain.context`（插件版本、去敏设置）以及 `session.model`（DSH 原生 `agent.model.current()` 与 `request/context`），按版本对比耗时、等人、评审打回、验证失败和事后缺陷。DSH 没有 Claude 版常驻服务进程的日志文件，也没有 USD 费用字段：没有 `chain.context` 的老链版本显示「未知」，费用不进入报告；等人的口径只算必须等人处理才能继续的时间（code blocker、partial coverage 待接受不计）。同理 `relay-metrics.mjs` 只读 DSH host audit。

**0.2.145–0.2.147 移植补充**：同步 Claude 上游 #122、#123、#124。用户旅程：改页面的功能（按 `files` 判断）必须被一条标了 `journey` 的旅程功能经过，或在 `noJourney` 写明理由，否则清单不能冻结、集群不能启动（`journeys_missing`）；旅程从什么都没做过的新账号走到用户看到结果，`dependsOn` 列出经过的功能，验证命令不替用户写他自己做的数据；清单冻结后追加的页面不再查这一条。功能评审必答测试前置数据与对端是不是替身（`setup`），替身那一段转给经过它的旅程或最终评审；规划、映射评审、最终评审和提示词补上页面操作结果、跨功能写入方/读取方成对核对（`lib/journeys.js`、`lib/rules.js`、`lib/prompts.js`）。`dependsOn` 写错编号或互相等待时拒绝冻结、追加、启动，旧清单里走不通的依赖不再白等（`lib/dependencies.js`）。子模块内容（提交、改动、新文件、`files` 写在子模块里）计入内容/代码/范围指纹与工作区路径比较；组 worktree 保留子模块提交。收尾复跑途中命令被改、代码改动但整体验证已豁免、Host 停止都不再误判功能；未提交时记下的通过提交后归到新提交；合并排进验证队列，合并后重开的功能留给原会话；表格/面板/飞书/指标按无评审、到轮数上限、暂停原因、链头自有阻塞、过期按键与实际运行次数修正。DSH 没有按查询下发的 SDK 费用硬停；新链头首轮查询的用量在交接登记完成前通过 `openingHeads` 归属到链（`membershipForSession`），费用上限照常统计。评审回合结束没交结论时按 DSH 原生 `turn/end` → `reviewerTurnEnded` 催一次（`review.nudged`），第二次暂停等「重新评审」；飞书/Webhook 通知命令超时在 Windows 上连子进程一起结束。

**0.2.148 移植补充**（claude-longtask-relay #125、#126、#127）：

- **一组功能分几批派。** 开组时按依赖顺序切批，一批约 3–4 个普通功能（验收条目多于 3 条或涉及文件多于 4 个的算两个以上），再按本链工作会话的实际完成量在 2–6 之间调。第一批给组里第一个会话，其余排队：前一个会话做完、上下文还没用到收尾线的一半，就由它接着做下一批，否则换新会话。组里有退回或评审打回的功能时，后面的批次等链头处理完再开。每批在等什么、组还有几批没开，看面板，那里也能撤回或排到最前。工作会话上下文将满时，没开始的和只差验证的功能原样放回队列，只有做到一半的交回链头拆分。
- **合并后的复验在后台跑，不占住链。** 组合进工作区后，插件把受影响功能的验证命令逐条再跑一遍，这期间照样派工、交接，重启 DSH 也接着跑；进度在面板的「合并后复验」。合并改了锁文件，就等工作区装好依赖再跑；没过时工作区还有未提交的改动，就等提交后再跑一次才算数。结束链要等它跑完。
- **合并先后。** 提案可以带 `mergeOrder`（按组标题写），自动合并照它来，排在后面的组等前面的合完；两个组之间的冲突只在出现新文件时再报。
- **链头可以把功能先放着。** `relay_checkpoint` 的 `hold` 写明等哪个功能通过、或等哪个组合并；条件满足前它的目标不为这个功能续跑，满足时发一次提醒。会话在排锁时目标也停着；工作会话排锁超过一小时，告诉链头一次。锁的排队和占用时间记进审计，`scripts/relay-metrics.mjs` 有合计。
- **给正在干活的工作会话留话**：`relay_control` 的 `continue` 带 `note`，对方在忙就排到这一轮结束后送达。
- **一次报多个功能通过**：通过的照记，没过的列在 `failedPasses`。选项替人说「我已…」「我会…」的会被退回；要人动手的事用不带选项的阻塞，按钮是「已做完，解除阻塞」。
- **合并后没过的功能还在原会话名下时**，宿主先把它的分支快进到合并后的工作区再交还给它改；沙箱里的会话不用自己 `git merge`。两个组的冲突由链头在工作区解决。
- **验证命令和插件自己的 git 不再继承 `GIT_DIR` 这类变量**，结束一条验证命令时连它启动的子进程一起结束。
- 没有移植「对话转到后台、换了会话号后仍可留话」：DSH 的会话不换号。

**0.2.150–0.2.151 移植补充**（claude-longtask-relay #129）：按电脑配置用满资源，不用自己调参数。

- **验证命令按余量同时跑。** 每个 DSH 进程各自看整机的 CPU 和空闲内存决定下一条开不开；别的 DSH 和别的程序占掉的都算在内。命令仍由宿主的 `subprocess` 服务（或沙箱、PowerShell）执行，停止按钮在等余量时也有效。`remoteGate` 不占名额。
- **`relay_lock` 的 `heavy` 按余量给多个会话**，几个 DSH 进程看同一个锁文件，合在一起算。
- **后台会话上限默认按本机定**，验证命令和 worktree 组默认同时跑，收尾可分几个目录同时复验（见设置表）。
- 没有移植「checkpoint 通过的结果直接用于收尾」：这一版收尾每条命令真跑（H03）。

**给自定义 relay skill/链头会话的提示**：DSH 包自带 `skills/relay-chain/SKILL.md`，插件启动时把它注册为运行时技能（`index.js` 的 `skills` 注入），提示词让会话读的就是它。如项目自己给链头另配了 relay skill，应包含：发现范围外问题时用 `relay_checkpoint`/`relay_review` 的 `problems: [{what, where, evidence}]` 上报，链头用 `problemDecisions` 三选一（`not_real` 写 reason、`feature` 指向未通过功能、`elsewhere` 写 ref）；单个功能评审退回或 verify 连续失败达 3 次需用 `replan: [{id, cause, change}]` 或 `addFeatures` 的 `splitFrom` 重新规划，重新规划 2 次后再到上限由插件挂问人阻塞；功能评审退回计入 `reviews`、checkpoint 报通过但 verify 不过计入 `verifies`，超时/#96 暂挂/缺依赖/收尾复验失败不计。工具 schema（`tools.js`）与内置 prompts 已含这些字段说明。
