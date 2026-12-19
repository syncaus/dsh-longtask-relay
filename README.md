# 长任务接力（longtask-relay）

把长任务变成一条**会话链**：真理源落在工作区文件里，每个会话只承担一个阶段；上下文逼近上限时自动收尾、开新会话、交接，旧会话退役。侧栏面板监控每条链和每个会话。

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

之后每完成一个功能，模型调用 `relay_checkpoint` 记录进度。会话空闲且上下文比例越过阈值时，插件先发一条收尾指令（做完当前单元、写进度、跑验证），下一轮空闲创建新会话并投递交接说明；新会话从真理源重建上下文，而不是复制旧对话。交接说明里带一份未完成功能的紧凑清单（id、标题、verify、files、deps），并要求只读 `HANDOFF.md` 的 `relay:state` 块和 `PROGRESS.md` 尾部；`decisions.md` / `traps.md` / `history.md` 用 `relay_recall` 检索，不整份读，`PLAN.md` / `features.json` 只在需要时读。交接时，退役链头名下仍未完成的功能会交回主线（审计记 `delegation.reclaimed`），新链头的「我的任务」能看到；已通过但挂在退役主线腿上的功能保留负责人，作为主线历史显示。每次交接，插件把上一份交接说明自动追加到 `history.md`。

**并行与续跑**：`relay_spawn` 把一部分功能交给子会话并行做；子会话上下文吃紧时，插件让它收尾并把未完成的功能交还链（清掉分配、写 PROGRESS），而不是只能压缩。父会话可以用 `relay_control(action="reclaim")` 随时收回。打开 `autoContinue` 后，链头空闲且没有 goal 驱动时会自动续跑下一个未委派的功能，超过 `maxAutoContinues` 记阻塞并暂停链。

交接前会检查 `HANDOFF.md` 是否新鲜：没有 `relay:state` 块、或内容还是当前会话接手时的那一份（按内容比对，不看文件时间，所以切分支、拷贝工作区不会被当成重写），就先收尾并给 `staleHandoffMinutes` 的宽限；仍不新鲜才交接，交接说明里会明确写"上一份已陈旧，以 PROGRESS / features / git 为准"。

**跨链冲突**：同一个工作区里可以并存多条链（例如把一个仓库拆成两条互不相干的推进线）。范围是文件级的：两条链的未完成功能声明了同一路径（含目录前缀）时，就可能同时改同一个文件。插件只报告、不替你选——`relay_status`、面板列表/详情/会话横幅会带上 `conflicts`（对方链、撞上的路径、双方的功能 id），`relay_checkpoint` 的返回值里也带同一份，模型能转告你。处理办法是先暂停其中一条链，或把功能改到不重叠的范围。只比较 `cwd` 完全相同的两条链：不同工作区（哪怕目录互相嵌套）不检测。

## 集群模式

先把需求和计划谈清楚，再由你决定开几个会话并行做。

1. 输入 `/relay cluster <需求>`，或直接说「开集群模式」。当前会话成为主会话并进入计划模式，链的状态是「规划中」。
2. 主会话和你谈需求，用计划评审把计划交给你。你批准后，它把需求写进 `SPEC.md`、计划写进 `PLAN.md`，并拆出功能清单；每个功能标出会改哪些文件（`files`）和依赖哪些功能（`dependsOn`）。
3. 主会话用 `relay_propose` 提交启动方案：分几组、每组领哪些功能、用共用目录还是 worktree、理由。它只能提方案，不能自己开会话。
4. 启动方案有两个确认入口：主会话的输入框上方会出现「启动方案已就绪」启动条（点「启动 N 个并行会话」，再点一次确认）；面板里这条链的「启动方案」卡片顶部也有同一个按钮（点一次变「确认启动」）。面板里还可以把功能改到别的组、新建一组、留给主会话，或改隔离方式；两个共用目录的组文件范围重叠时，卡片上方会提示。也可以输入 `/relay launch`。没有阻碍（有来源基线时映射评审已通过、没有未解阻塞、worktree 组时工作区干净）时由插件自动启动，自动启动不了才把启动卡片交给人并写明原因。
5. 各会话做完用 `relay_checkpoint` 回报，主会话复验后结束链。每个会话可以用 DSH 的子代理工具把自己的功能再拆开做。

几条规矩：

- 某一组依赖的功能不在任何组里、且还没通过时，这一组先不开，记为「待启动」；前置功能通过后插件自动把它开出来。常见用法是把地基功能留给主会话先做。
- 依赖关系跨了两个组的方案会被拒绝：有依赖的功能放进同一组按顺序做。依赖了不存在的功能同样被拒绝。
- 冲突提示也算上主会话自己要做的活：没进任何组的功能由主会话在同一个目录里做，和共用目录的组文件范围重叠时一样会提示。路径比较不分大小写，`./` 开头和工作区下的绝对路径按同一个位置算；`.` 表示整个工作区，和任何范围都算重叠。面板里的冲突、拒绝原因和「待启动」提示都由引擎按你当前的分组现算。
- 功能清单在启动那一刻冻结。规划阶段可以反复改清单、重新提交方案；启动之后再手改功能的 id 或标题会被拒绝。
- worktree 组会真的在独立的 git worktree（分支 `relay/<链>/<组>`）里开会话并行做；要求工作区是 git 仓库、已跟踪文件没有未提交改动。组的功能全部通过后，`autoMergeOnFinish`（默认开）在结束链时自动合并；关掉则在面板逐个组点「合并到工作区」。合并冲突转成链头的阻塞；功能全部通过、只差合并的组在 `relay_finish` 时自动合并。没开成功的组可以在面板「重开这一组」。
- 规划中的链不能暂停；规划时记的阻塞只显示、不改状态，但有未解除的阻塞时不能启动。规划会话上下文吃紧时也会收尾并自动交接给新的规划会话（链仍是「规划中」）；离开「规划中」只有两条路：启动，或删除这条链。
- 开启 `clusterGoals`（默认开）时，启动会给主会话和每个子会话各建一个 goal，子会话不会跑一轮就停。子会话的 goal 跟着它的活走：手上没有未完成的功能、或链处于暂停时，它被暂停；链恢复运行且它还有活时恢复（只恢复插件暂停的，你手动暂停的不动）；链结束时标为完成；会话重新加载后恢复一次续行。子会话没加载时不处理，加载后补上。
- 链头交接后仍然是一条集群链：新链头接手监督。`clusterGoals` 开着时会按 `goalRoundsPerHandoff` 给新链头建一个 goal（不受 `seedGoalOnHandoff` 限制），交接提示词会列出仍在跑的 worker 和它们未完成的功能，并要求复跑 verify；新链头的「下游」页签列出整条链的 worker（包括前任链头派出的）。worker 有功能通过时会收到一条 `<relay_worker_report>` 提醒去验收；只写进度、没有功能转通过的 checkpoint 不会打扰链头。worker 会话本身不会消失，也不重新洗牌。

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
| `relay_lock` | 重活（全量测试、部署等）前加互斥锁，轮到时通知、到期或释放后让路；锁和排队记在宿主侧，重启不丢 |
| `relay_finish` | 申请结束链：功能没全部通过时被拒并列出剩余项；通过后插件重跑全部 verify 命令，再开独立评审会话核对设计，最后等人在面板确认 |
| `relay_review` | 只有插件开的评审会话能调：逐条给出 match / mismatch / missing、未覆盖的需求、来源文档里的遗漏需求（`originGaps`）、排除项判定和总结；match 需附读过的文件位置（`evidence`）和读取范围证据（`readScope` / `reran` / `unchecked`） |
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

命令不经过模型，直接由 Host 执行。

## 更新

插件以 `link:` 方式装在 git 工作区里，所以“有新版本”直接看 git 上游：打开面板时比较本地 HEAD 与上游分支，落后时右上角显示「更新到 vX」，没有落后则显示当前版本号。

点击更新会执行 `git pull --ff-only`，然后禁用/启用一次本插件，让 Host 加载新代码。工作区有未提交改动时拒绝更新（避免覆盖本地修改）；没有上游分支或不在 git 里时只显示版本号，不提示更新。

## 门禁：防篡改、插件验证、独立评审、人工终验

模型和人都不能再靠改文件或一句「做完了」结束一条链。从功能清单冻结到链完成，要过四道关：

1. **真理源封存**。清单第一次被 `relay_checkpoint` 接受时（集群模式是启动那一刻），插件把 `features.json`、`PLAN.md`、`SPEC.md` 连同一直在维护的 `relay.json` 的规范化全文存一份到 `~/.dsh/longtask-relay/seals/`。之后插件每次读取都和这份封存比对（JSON 按键排序比，文本统一换行后比，git 换行转换不算改动）。发现不一致：
   - 记一条 `truth.tampered` 审计，面板「需要你处理」里出现这条链；
   - 引擎按封存版本判断（例如手写的 `status: "done"`、`passes: true`、`acceptedBy: "human"` 都不生效），磁盘上的改动原样保留作证据；
   - 这条链的所有工作区写入都被拒（`truth_tampered`），不监督、不交接，链头 goal 暂停；
   - 人在面板的篡改卡里对照两份内容，选「恢复封存版本」或「采纳磁盘改动」（必填理由，写进审计），链才继续。
   冻结时，清单里所有没有插件验证记录的 `passes: true` 一律打回 `false`，防止初始化会话在冻结前预置「已完成」。审计日志同时写一份到 `~/.dsh/longtask-relay/audit/`，面板和 `relay_audit` 读这份，工作区里的 `audit.jsonl` 被删改不影响记录。
2. **插件执行验证命令**。见上文：`passes=true` 时插件亲自跑 verify，退出码 0 才通过。插件是在 Host 进程里执行命令的，不在会话沙箱里，所以每条命令第一次执行前要由人在面板的「验证命令」卡里批准（`requireCommandApproval`）；未批准时 checkpoint 返回 `verify_unapproved`，命令已经写进 `features.json`，模型继续做别的、稍后重试。功能的 `verify` 为空时可以在同一次 checkpoint 里补一条，同样走「先落盘、再由人批准」。**已经存在的命令工具改不了**（返回 `verify_locked`）：要换命令只能手改 `features.json` 里的 `verify`，再在面板的篡改卡里「采纳磁盘改动」并重新批准这条命令。批准按「命令 + 它验证的功能」记：后来新增的功能复用一条已批准的命令，也要重新批准。
3. **finish 重跑 + 独立评审**。`relay_finish` 的门禁全过后，插件把所有功能的命令（去重）和 `verifyFull` 在当前状态下重跑一遍：某条功能的命令现在失败了，这条功能被重开（审计 `feature.regressed`），finish 被拒。全部通过后链进入「评审中」，插件新开一个**评审会话**（计划模式、只读，不是任何实现过的会话），给它 SPEC / PLAN / decisions 的路径和建链时记录的起点提交，要求它对照设计逐条判定 match / mismatch / missing，并列出设计里没有功能覆盖的需求，用 `relay_review` 提交：
   - 全部 match 且没有未覆盖需求 → 进入「待验收」；
   - 有不一致或缺失 → 对应功能重开（发现写进 notes 和 `REVIEW.md`），未覆盖需求写进 PROGRESS，链回到进行中并唤醒链头会话；
   - 连续 `maxReviewRounds` 轮没通过 → 不再开新评审，直接交给人决定。
   评审会话所有写工具都被拒（`reviewer_read_only`）。评审期间 checkpoint、交接、恢复都被拒；只有人能在面板暂停，等于取消这轮评审（链头会话不能自己取消评审）；被取消或没启动成功的评审不计入 `maxReviewRounds`。评审会话起不来时链暂停在「评审会话未能启动」，面板可以「重新评审」。Host 不能新建会话时跳过评审直接待验收，面板标「未经独立评审」。
4. **人工终验**。「待验收」的链只能由人在面板点「确认完成」变成已完成（这时才完成链头 goal），或「驳回」（必填理由，发给链头会话，评审轮数清零）回到进行中。

这几道关都可以在配置里关掉（`pluginVerify`、`requireCommandApproval`、`independentReview`、`requireHumanFinish`），改配置本身会写进宿主侧审计。

### 1.7.0 对齐上游 0.2.116 的新能力

- **功能级评审**（`featureReview`，默认开）：每个功能通过后，插件另开一个只读会话对照该功能的 `acceptance` 和设计单独审；不符就重开并把发现转告负责的会话。每条功能需要在 `features.json` 里写 `acceptance`（可观察的结果），`requireAcceptance` 默认开；功能评审判「符合」时部分覆盖（partial）自动接受，不再逐个等人。功能评审沿用同一份代码的结论，文件没变不重评。
- **整体评审增强**：待判功能超过 15 个时分段并行判（最多 4 段），主评审管需求覆盖与跨功能；每个 match 要附读过的文件和位置；评审用 `relay_diff` 看交付，先看被改过的测试文件有没有被放松；`relay_finish` 重跑时只重跑失败的命令，`finishProgress` 显示重跑进度。
- **来源基线**（`relay_start` 的 `sources`）：逐条列出原始需求、原文和通过线；开链时按导入模样自动确认，基线之后改过要人确认；冻结时每个编号须映射到功能（`sources`）或写进 `excludedSources`（附理由），漏一个拒绝冻结；编码前做一轮只读**映射评审**核对 `acceptance` 是否达到原文和通过线，第 3 轮仍不过放行并把未决意见交给终审。`ledger.json` 和跨链总账按功能状态计算。
- **项目默认文件** `.relay/defaults.json`：`standingRulings`、`verifyTimeoutSeconds`、`planChecks`；会话也能改它，所以内容要人在面板或 `decideProjectDefaults` 批准才生效，批准前清单不冻结。
- **验证命令增强**：只读命令免批；批准连同脚本指纹封存，脚本变了先回到待批，只在真要跑时问一次；会话可提议改命令（`decideVerifyProposal`）或改项目级命令（`commands`）；批准后先试跑一遍，未做就已通过的标「先绿」；`verifyFull` 超时单独报并给出台阶（调大超时、改命令、豁免一次 `waiveVerifyFull`）；`&&` 串联里同一代码上已通过的分段不重跑；共享工作区里只因别人未提交文件失败的验证记为暂存，那些文件变了自动重跑。
- **阻塞与裁定**：阻塞可带 2–4 个选项、`recommend` 推荐理由或 `userWords` 要用户亲口说的话；面板和工具都标推荐；选项可带动作（接受部分覆盖 / 豁免 verifyFull）；worker 的阻塞只记在它自己的会话上，不顶掉链头的问题；`relay_checkpoint` 的 `rulings` 登记待确认裁定（`decideRulings` 确认或写明替代做法驳回）；面板可设整条链的常设裁定（`setStandingRulings`），保存即通知在跑的会话。
- **工作会话与委派**：worker 上下文将满时把未完成的功能交回链头并通知拆分；委派超过本链 worker 平均能做完的数量会提醒；撞会话上限时委派排队等名额（宿主提供并发上限时）；退役会话可用 `relay_checkpoint` 只带 `note` 把资料转给当前链头。
- **worktree 组**：真开独立 worktree 会话并行，功能全部通过后自动合并（`autoMergeOnFinish`）或面板逐组合并；合并冲突转阻塞；功能全部通过只差合并的组由 `relay_finish` 自动合并；合并后重验。
- **面板新卡片**：来源基线确认、项目默认文件批准、会话提议（改验证命令 / 移出来源 / 评审与人已接受部分覆盖的分歧）、待确认裁定、工作会话阻塞（选项 / 推荐 / 原话 / 解除并转告）、常设裁定与 verifyFull 豁免、worktree 组合并 / 重开、finish 重跑进度展示。

### 1.8.0 对齐 Codex Relay 0.3.7 的全部能力

这一版把 `codex-relay` 0.3.7 的引擎与宿主能力按 DSH 原生机制补齐，不照搬 Codex 的线程/进程协议：

- **连续性笔记**：`relay_checkpoint.continuity`（`corrections` / `decisions` / `risks` / `next`，每次 ≤600 字，带 revision 防覆盖）只允许当前链头写；交接、续跑、规划交接和评审提示按角色注入（worker 不拿主线的 `next`），并声明只是数据、不授予权限。`relay_status(includeContext)` 与面板「链头笔记与证据缺口」卡片读回原始目标、常设裁定、笔记和 `evidenceGaps`（partial/smoke、缺证据说明、无插件成功运行记录）。
- **来源文档与无基线门禁**：目标或 `SPEC.md` 点名了设计文档（`.md/.txt/.rst/.adoc/.doc/.docx/.pdf` 或目录）而链没有来源基线时，第一次冻结/交接/集群启动会停在 `baseline_absent`，等人确认「不带基线」或先补基线；带基线时检查来源文档 1~3 级标题是否被基线条目的 `section` / `skip` 覆盖，映射评审与终审发现基线漏掉的需求会作为 `originGaps` 待办交给人决定纳入还是写明理由排除。确认基线时会记录每个来源文档的内容 hash（含 Markdown 的 `origin:` 文档），之后任一来源文档变化都会提示；核对清单时还会校验来源文档列表和缺口清单的快照，过期页面不能代替人做决定。
- **部分覆盖的去向**：`coverage=partial|smoke` 的通过必须带 `rest`（`what` + `kind: feature|deferred` + `ref`）；接受后在结束结果里返回 `acceptedPartialCoverage`，面板功能行与待办卡展示去向；新链开始时会提示同工作区其他链已接受的 deferred 覆盖，避免重复遗漏。
- **远程门禁与 CI 缺口**：`features.json` 根新增 `remoteGate`（在 `relay_finish` 本地命令全过后运行，失败或超时形成独立阻塞，可用同一份 `waiveVerifyFull` 豁免一次）；没有 `remoteGate` 时，结束结果列出只在 GitHub Actions 等 CI 里运行、没有本地 verify 的步骤 `ciGaps`；只做文本匹配的验证命令在 checkpoint 结果里标 `verifyTextOnly`。
- **审批与脚本绑定加固**：验证命令审批按 feature 的 `verifyCwd` 分别绑定根目录和每个 worktree 的脚本哈希与用途，面板把服务端给出的 `ref` 摘要原样回传；过期/变更的审批返回 `stale_approval`；审批检查读不到状态时 fail-closed；脚本在同秒内被改写也会因 `settled` 重新读取而被发现；upkeep / verifyFull 计时 / 基线试跑执行前再次复核审批；`planChecks` 在循环中复核项目默认文件是否已变。
- **规划会话交接**：规划会话上下文吃紧也会收尾并交接给新的规划会话（`<relay_planning_handoff>`），链保持 `planning`，交接失败不把规划链暂停；`handoffNow` 可用于规划链（仍要求新鲜的 `HANDOFF.md`）。
- **工作树候选提交与存储预算**：`worktreeRoot` 可放在仓库外，按卷预留 `worktreeReserveGiB`、每组预算 `worktreeBudgetGiB`、每链并发 `worktreeConcurrency` 排队；磁盘或名额不足的组 `waitsForSpace` 自动重试；工作区 Git 元数据不可写时，暂停链头后可对干净、空闲的 worktree 组「预览候选提交 → 确认提交候选」，只提交该组声明的文件范围并复验已批准命令；相同 digest 重复提交只核对回执，不重复提交或复验（`relay/groupCandidate`）。
- **评审证据与质量规则**：功能评审记录 `reviewEvidence`（`readScope` / `reran` / `unchecked`），有未核对项时 match 降为「待补证」；整体评审、分段评审与功能评审使用同一份封存 SPEC/PLAN 摘录；验收条目和交付审查加入弱验收检查（用户/管理员入口与可见结果、可配置项的地板键）；非 `userVisible` 裁定只记录不打扰人；`setStandingRulings`、`saveConfig`、`sayToSession`、`acceptChain` 等携带快照/修订号防旧页面覆盖；带 `userWords` 的阻塞只能由本人原话解除。
- **DSH 原生预算**：从 DSH 原生 `sessionProjections` 的 `tokenUsage` 读取会话累计用量（uncached input / cache read / cache write / output），按会话高水位增量记账，重试/重载不重复累计；`maxChainTokens`、`maxChainCostUsd`（按 DSH token 用量和 `inputUsdPerMillion` / `cachedUsdPerMillion` / `outputUsdPerMillion` 估算，不是账单金额）达限给链记 external 阻塞；`compactTokenLimit` 可直接压低用于收尾的有效上下文窗口，不改模型适配器配置；预算状态出现在面板、会话状态条和 `relay_status`。DSH 原生只上报 token 用量，不上报 USD 费用或订阅额度窗口；旧 Codex 的 `totalCostUsd` / `rateLimit` / `pauseAtUtilization` 不再进入本插件。
- **DSH 原生并发与工具限制**：`maxConcurrentSessions` 由插件统计自己开的后台/接力/评审会话（不含用户的初始会话）并在创建前预留名额，满了沿用 `delegationQueue` / 等待组自动重试；`workerMcp: "relay"` 通过 DSH 原生 `agent.ctx.tools.restrict` 隐藏 `mcp__` 工具；评审会话除计划模式外还用同一原生限制只保留只读工具与接力评审工具，不再只靠提示词。
- **通知与飞书侧挂**：`notifyEnabled` + `notifyWebhook`（含飞书/Lark 自定义机器人文本格式）/ `notifyCommand` 发送关注事项，状态记在宿主侧 `notified.json` 且 15 分钟去重；自建飞书应用可选配置 `feishuEnabled` / `feishuAppId` / `feishuAppSecret` / `feishuChatId` / `feishuApprovers`，由独立侧挂插件 `dsh-longtask-relay/feishu` 承载（见 `cordis.patch.yml` 的 `longtask-relay-feishu` 行）。侧挂共享一条长连接：接力待办卡片按按钮走与面板相同的 RelayRemote 操作；DSH 原生 `approval/request` 中属于接力链会话的授权请求会发成飞书卡片，只有 `feishuApprovers` 里的 `open_id` 能按，允许只返回一次性的 `allowed-once`，拒绝返回 `rejected`；取消、15 分钟超时、断线/未配置/未连接时 fail-closed 或回退 DSH 原生审批界面。后台会话默认 `workerApproval: never` 不会发起审批；要让侧挂接手后台授权，需要把该值设为 `ask` 或 `inherit`。依赖 `@larksuiteoapi/node-sdk`，SDK 只在侧挂里动态加载。
- **DSH 原生界面**：面板新增链头笔记、证据缺口、来源文档待办、远程门禁 / CI 缺口、部分覆盖去向、评审证据、候选提交、存储预算与共享组建议、预算与通知/飞书配置；输入框上方新增只读会话状态条（链状态、进度、交接数、上下文比例、tokens），相当于 DSH 界面里的状态栏。

**保留的 DSH 边界**：独立的 Codex relayd / 终端状态栏资源 / `/hooks` 信任诊断不再需要——Host 常驻进程本身提供 Remote 与面板，事件直接在进程内订阅；`auth`（Codex 订阅/API Key 探测）、`headMode`（交互/托管线程形态）在 DSH 下保留为兼容字段但不参与调度，因为 DSH 会话与登录由宿主原生管理；`autoUpdatePlugin` 的 GitHub 自动拉取构建由 DSH 插件管理/升级流程替代，面板保留 `link:` 工作区的 git 自更新按钮。关闭整个 DSH Host 后不会再后台执行，这与“DSH 会话运行在 Host 内”的原生边界一致。

## 部分验证的人工接受

`finish` 要求每条通过的功能要么 `coverage: full`，要么被人工接受。面板的「接受」/「接受全部」会把 `acceptedBy` 写成 `human` 并打上 `acceptedAt` 时间戳；手工编辑 `features.json` 写 `acceptedBy: "human"`（没有时间戳）不会被认可，必须从面板接受一次。结束链被拒不只报第一条阻塞：未通过、证据不足、部分验证未接受会一起列出。

## 面板

三个页面是同一份数据的三个范围，互相可以跳转：

- 侧栏「长任务接力」：顶部切换「任务链 / 最近删除」；任务链页最先显示「需要你处理」（等待审批 / 回答的会话、被阻塞的链、出错的链），左侧是链列表（模式：集群 / 单任务、状态或收尾 / 交接阶段、进度、交接次数、峰值上下文；规划中、等你确认启动的集群会额外标出「等你确认启动」），右侧是选中链的详情：接力轨道（主线会话按交接顺序排开，子会话挂在派发它的那一棒下面，每棒显示上下文占用、峰值、压缩次数、退役原因，点击打开会话）、功能清单（验证命令、证据、负责会话，可按通过状态筛选）、真理源文档（交接说明、进度、交接历史、决策、踩坑）和审计记录，以及暂停 / 恢复 / 立即交接 / 调高交接上限（链因交接次数到顶暂停时出现；删除在详情底部的危险操作区）；部分验证的功能可以在这里点「接受」。暂停的链会写明原因（手动、阻塞、交接失败、交接次数到顶）。只有人能解决的阻塞，做完后点「已处理，解除阻塞」即可让链继续（来自被阻塞 goal 的阻塞要在对应会话里恢复 goal）；功能全部通过后可以在这里填一段验证说明直接结束链，Host 仍会按 `relay_finish` 的规则复核；子会话卡住时可以「收回」它没做完的功能；真理源里可以按关键词搜索链内记忆（与 `relay_recall` 同一套检索）。交接要在原位再点一次确认；删除会先展开后果清单：链目录（功能清单、进度、交接说明、审计）移入 `.relay/.trash/`，可以在面板顶部的「最近删除」页里恢复，恢复后保持暂停，也可以永久删除；删除入口放在详情底部的「危险操作」区，不和暂停/交接混在一起。会话和 goal 不会删除，goal 会先暂停（会话当时没加载的话，下次打开时暂停）；进行中的链要先暂停，链里还有会话正在运行时不能删除。会话的「下游」/「我的任务」会显示原链已删除，而不是引导重新 `relay_start`。
- 会话标签「下游」（本会话派发出去的）：每个子会话的状态、上下文占用、负责的功能和通过情况、goal 阶段。
- 会话标签「我的任务」（本会话接到的）：本会话在链里的位置（主线 / 子会话、上级会话、是否已交接给下一棒）、负责的功能，以及当前 goal 的阶段、轮次和是否会自动继续。主线会话负责的是没有派给子会话的功能，也包括前任主线腿留下的已分配项（负责人会标出来）；子会话只看自己领到的功能。

两个会话标签顶部都显示所属的链，「在面板中查看」跳到面板并选中这条链。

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
| `handoffRatio` | `0.70` | 收尾后仍到这个比例就强制交接；**必须低于 `compaction-basic` 的 `thresholdRatio`** |
| `handoffAfterCompactions` | `1` | 压缩过几次后，低比例也触发收尾 |
| `compactedRatioFloor` | `0.50` | 配合上一项的比例下限 |
| `hardCompactions` | `2` | 压缩达到几次后不等边界直接交接 |
| `compactTokenLimit` | `0` | 0 用模型上下文窗口；填更小的 token 数可提前触发收尾，不改模型适配器自身的压缩配置 |
| `maxHandoffs` | `32` | 单链交接上限 |
| `cooldownMs` | `5000` | 同一会话两次判定之间的最小间隔 |
| `wrapupTimeoutMinutes` | `10` | 收尾后空闲多久仍然强制交接 |
| `staleHandoffMinutes` | `5` | 收尾后多久内必须写出新鲜的 HANDOFF；到期仍陈旧就带着警告交接 |
| `stallMinutes` | `15` | 链头一直在跑，却这么久既没写真理源、也没有任何会话动作（消息、工具调用、后台作业事件）时，面板和 `relay_status` 标出「N 分钟无进展」（多半卡在一条长命令或后台作业里）；只做提示，不暂停、不交接 |
| `autoContinue` | `false` | 链头空闲且无 goal 驱动时，自动续跑下一个功能；`autoHandoff` 关闭时不生效 |
| `maxAutoContinues` | `20` | 每个会话自动续跑的次数上限，到顶记阻塞并暂停 |
| `commitTruth` | `true` | 收尾/初始化提示里是否要求提交真理源；关掉只记录 sha256 |
| `agentPreset` | 空 | 新会话使用的 preset；空表示继承当前会话 |
| `inheritPermission` | `true` | 接力会话和子会话沿用上一个会话的权限预设（沙箱模式 + 审批策略，例如完全权限）；关掉后新会话用 DSH 设置里的默认预设。上一个会话是自定义组合（不对应任何预设）时不继承 |
| `workerApproval` | `never` | 继承预设之后再覆盖审批策略：`inherit` 不覆盖；`ask` 每次询问，无人值守时会一直等；`never` 不询问，需要升级权限的操作直接失败并记为阻塞 |
| `pauseGoalOnRetire` | `true` | 交接后暂停旧会话的 goal |
| `seedGoalOnHandoff` | `false` | 交接后给新会话建一个 goal，让目标轮驱动继续跑；需要目标服务可用。集群链的链头例外：`clusterGoals` 开着时，交接总会给新链头建 goal |
| `goalRoundsPerHandoff` | `16` | 给新会话 goal 分配的续轮上限 |
| `inheritGoal` | `true` | 交接时新会话沿用你自己建的 goal，轮次只给剩余部分（上限减已用轮次），整条链共用一份轮次预算；插件按 `seedGoalOnHandoff` 建的 goal 不继承；关掉后不继承 |
| `rearmGoalOnReload` | `true` | Host 重启或插件重载后，恢复本插件建的 goal 的自动续行；用户自己建的 goal 不动 |
| `maxClusterSessions` | `4` | 集群模式一次启动最多分几组 |
| `worktreeRoot` | 空 | 工作树存放目录；留空放在仓库旁，可填仓库外的绝对路径 |
| `worktreeReserveGiB` | `5` | 工作树所在卷保留的空闲空间 |
| `worktreeBudgetGiB` | `2` | 每个工作树的估算预算，用于计算可用并发 |
| `worktreeConcurrency` | `3` | 每条链同时活跃的独立工作树组上限 |
| `clusterGoals` | `true` | 集群启动时给主会话和每个子会话各建一个 goal；集群链交接时也给新链头建一个 |
| `inheritPlanMode` | `true` | 旧会话处于计划模式时，接力会话和子会话也以计划模式启动 |
| `notifyOldSession` | `true` | 交接后给旧会话留一条退役说明 |
| `pauseOnExternalBlocker` | `true` | 遇到「只有人能解」的阻塞（`kind=external`）时暂停该链 |
| `requireStrongEvidence` | `true` | 只在 `pluginVerify` 关闭时生效：通过的功能是否必须带「像命令结果」的证据 |
| `requireHumanAcceptedCoverage` | `true` | 低覆盖率是否必须由人确认；把部分覆盖当常态的项目可关掉 |
| `pluginVerify` | `true` | 标通过时由插件执行 verify 命令、finish 时重跑全部命令；关掉后回到「看证据文本」的旧规则 |
| `requireCommandApproval` | `true` | 每条 verify 命令首次执行前要人在面板批准（插件在会话沙箱外执行命令） |
| `verifyTimeoutSeconds` | `900` | 单条 verify 命令的超时，超时杀掉进程树并按失败处理 |
| `independentReview` | `true` | finish 后开一个只读评审会话，对照 SPEC / PLAN 核验交付 |
| `featureReview` | `true` | 每个功能通过后开只读会话单独审它；不符即重开（需 `independentReview`） |
| `requireAcceptance` | `true` | 冻结功能和追加功能时每个功能至少一条 `acceptance` 验收条目 |
| `autoMergeOnFinish` | `true` | 功能全部通过、只差合并时由结束流程合并 worktree 组；关掉则在面板逐组合并 |
| `maxReviewRounds` | `3` | 评审连续不通过几轮后不再开新评审，交给人决定 |
| `requireHumanFinish` | `true` | 评审通过后等人在面板确认完成；关掉后评审通过即完成 |
| `maxConcurrentSessions` | `4` | 插件自建的后台/接力/评审会话并发上限；不含用户的初始会话，满了自动排队重试 |
| `workerMcp` | `all` | `relay` 时工作会话通过 DSH 工具限制隐藏 `mcp__*` MCP 工具，保留内置工具 |
| `maxChainTokens` | `0` | 单链累计 token 上限（来自 DSH `tokenUsage` 投影），0 不限 |
| `maxChainCostUsd` | `0` | 单链估算费用上限（USD）；按 DSH 原生 token 用量和下面单价估算，不是账单金额 |
| `inputUsdPerMillion` / `cachedUsdPerMillion` / `outputUsdPerMillion` | `0` | 估算费用用的每百万 token 单价（USD） |
| `notifyEnabled` | `true` | 是否启用 Webhook / 本机命令 / 飞书外部通知开关（站内面板不受影响） |
| `notifyWebhook` | 空 | POST JSON 的 Webhook；飞书/Lark 自定义机器人地址自动按文本消息格式发送 |
| `notifyCommand` | 空 | 有待办时执行的本机 shell 命令，`RELAY_NOTICE_*` 环境变量带内容 |
| `feishuEnabled` / `feishuAppId` / `feishuAppSecret` / `feishuChatId` / `feishuApprovers` | 关闭 / 空 | 自建飞书应用长连接待办卡片；`feishuChatId` 留空自动找机器人所在群；`feishuApprovers` 是允许按按钮的 `ou_…` 列表 |

**重要**：两个比例分工不同 —— `wrapupRatio`（默认 0.50）开始收尾，`handoffRatio`（默认 0.70）在收尾之后仍然到点就强制交接；前者必须小于后者，配置校验会拒绝反过来的组合。`compaction-basic` 默认在上下文窗口的 0.8 处压缩，如果它先压缩，压力会被降到很低，本插件就不会触发。请保证 `handoffRatio < compaction.thresholdRatio`（默认 0.70 < 0.80），或者把压缩阈值调到 0.9、把 `handoffRatio` 调到 0.78。

## 证据与阻塞的规矩

- **`passes` 由插件验证**：默认（`pluginVerify` 开）由插件执行 verify 命令判定，见「门禁」。关掉 `pluginVerify` 时退回旧规则：`evidence` 里要出现命令、退出码或计数，`relay_checkpoint` 写入 `passes=true` 时先挡一道（`evidence_too_weak`），`relay_finish` 再复核一遍。
- **数字不许手写**：真理源里的计数必须来自 `statusCheck` 的输出引用，否则下一棒会把过时数字当事实。
- **阻塞分三类**：`external`（等人：账号、机器、只有 owner 能做的决定）、`code`（等自己修）、`decision`（等一个选择）。`external` 会暂停链并写下「谁要做哪件事才解开」，避免继续开新会话空转；链头的 goal 会随链一起暂停，否则目标轮会绕过暂停继续给会话发指令。面板解除阻塞时一并恢复这个 goal。
- **与桌面端目标功能的关系**：目标（goal）管一个会话内的自动续轮，接力管换会话，两者串行互补。开启 `seedGoalOnHandoff` 后，交接会给新会话按链目标和当前进度建一个 goal，新会话由目标轮驱动继续，而不是跑完交接说明就停住。反过来，链头会话的 goal 进入 `blocked` 时（例如轮次耗尽），链会被记为 external 阻塞并暂停；在目标条里恢复或清除 goal 后，链的这条阻塞会立即解除（不再等下一次空闲评估），恢复链时也会马上核对 goal 并清理这类过期阻塞。对插件按 `seedGoalOnHandoff` 建的 goal，把 `pauseOnExternalBlocker` 关掉时只记录阻塞、继续交接，让新会话重新拿到轮次预算。
- **发现新工作只能追加**：`relay_checkpoint` 的 `addFeatures` 需要 `reason`，追加动作会写进 `PROGRESS.md`，让「初始化时没想到」这件事留下痕迹。

## 与目标模式、计划模式的配合

- 收尾指令发出后和交接开始时，插件会取消旧会话 goal 的自动续行（只取消续行，goal 本身的阶段不变），避免旧会话在收尾后又被目标轮推着继续干活，或在新会话已经启动时多跑一轮。
- 交接时新会话继承旧会话的 goal：你自己建的 goal 会被继承，目标不变、轮次只给剩余部分；本会话显示的是它拿到的剩余额度。旧 goal 轮次用完时不继承，链记一条阻塞等你处理。插件按 `seedGoalOnHandoff` 建的 goal 不继承，每次交接照旧按 `goalRoundsPerHandoff` 新建；集群链例外：`clusterGoals` 开着时，即使 `seedGoalOnHandoff` 是关的，交接也会给新链头建 goal，否则没人验收 worker。你的 goal 处于阻塞或被你暂停时，不会被换成新建的 goal；阻塞的 goal 在交接后还会留下一条阻塞，等你处理。`inheritGoal` 关掉后回到 `seedGoalOnHandoff` 的旧行为（集群链仍按 `clusterGoals` 建链头 goal）。
- 本插件建的 goal 在 Host 重启或插件重载后会被恢复自动续行；用户自己建的 goal 不动。链进入评审或待验收时，链头 goal 先暂停；人在面板确认完成时，本插件建的 goal 一并标为完成；评审不通过或被驳回时 goal 恢复。
- 在面板里暂停一条链会同时暂停链头会话的 goal，恢复链时把这个 goal 一并恢复；会话自己调用 `relay_control` 暂停链不动 goal。
- 旧会话处于计划模式时，接力会话和子会话也以计划模式启动。
- 计划模式下 `relay_start` 会被拒绝：先把计划做完并批准，再开链。批准后的计划写进 `PLAN.md`，`features.json` 据此拆分。
- 面板和两个会话标签页会标出处于计划模式的会话；链详情的「目标」一行显示当前会话 goal 的阶段、轮次用量，以及续行是被插件暂缓（等待交接）还是随链暂停。

## 已知限制

- 顶层会话之间没有父子关系，链结构完全由插件记录；手动归档会话会让链出现悬空引用。
- 新会话会重新支付一遍 system prompt 与工具 schema 的成本。
- 封存只防工作区里的改动。会话拿到完全访问权限时，它也能改 `~/.dsh` 下的封存和审计；防这种情况只能靠沙箱权限。
- 验证命令在 Host 进程里执行，不受会话沙箱约束：被批准的是命令字符串，命令实际跑的测试代码模型可以改。所以封存挡得住直接改真理源，挡不住借测试代码去改宿主侧文件。详见 GATES-DESIGN.md 第 4、7 节。
- 插件验证只证明 verify 命令退出码为 0，命令本身测得够不够由人在批准命令时把关；评审会话的结论仍是模型判断，最后由人工终验兜底。
- 评审会话通过 DSH 原生 `tools.restrict` 只保留只读工具与评审工具，并叠加计划模式；没有工具服务时仍会降级到只读提示词约束。
- 在工作区里 `git checkout` 到旧提交、或手工改了封存文件，都会被当成篡改：这是有意的，由人选择恢复还是采纳。
- 未加载的会话没有实时上下文数值，面板显示「未加载」。
- 一个 Host 进程内的运行态不跨进程共享：峰值压力、判定冷却、交接中的忙标记。压缩次数、收尾时间、`ready` 和链结构都持久化在链文件里，重启或重载后恢复，不会重复收尾。
- 委派给 subagent 的调用会被工具拒绝。
- worktree 组要求工作区是 git 仓库、已跟踪文件没有未提交改动；合并后的 worktree 和分支不会自动删除。规划会话上下文吃紧时会交接给新的规划会话；子会话上下文吃紧时把未完成的功能交回链头。
- 独立 Codex relayd / 终端状态栏 / `/hooks` 信任诊断 / 订阅额度探测由 DSH 宿主原生的常驻会话、Remote、面板、状态条和登录管理替代；`auth`、`headMode` 保留为兼容字段但不参与调度。DSH 原生只提供 `tokenUsage`，不提供 USD 账单或订阅额度窗口，费用上限仅按配置单价估算。关闭整个 DSH Host 后不会后台执行。
- 飞书侧挂需要配置自建飞书应用并安装 SDK，并确保 bundle 的 `longtask-relay-feishu` 行已加载；未配置时只走站内面板与 Webhook / 命令通知。真实飞书长连接与按钮回传仍需在配置后实机验证。DSH 原生审批中只有接力链会话的 `approval/request` 会进入飞书远程授权卡片，审批人以外的用户、过期卡片和断开连接的请求都不会被放行；普通问答 `user-questions/request` 仍留在 DSH 原生界面。
