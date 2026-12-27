# 修复并优化 dsh-longtask-relay 1.17.5 的审查发现（集群执行计划）

## 目标
把 2026-12-27 审查中列出的全部 P1、P2、P3 问题与可落地优化点（`D:/project/project-AiWork/dsh-plugins/.tmp/review-fix-requirements.md` 的 F-01…F-14、O-1…O-9）在 `D:/project/project-AiWork/dsh-plugins` 仓库内修复，补齐独立回归测试并同步文档。保持纯 JS、ESM、无构建、不新增运行时依赖、不 push、不改其他插件或 profile。

## 成功判据
- 每个下文编号的功能都有对应代码改动和新增单测/回归测试，且通过插件 `relay_checkpoint passes=true` 的 verify 与独立评审。
- `dsh-longtask-relay-1.17.5/package` 下 `node test/run-smoke.mjs`、`node --test "test/unit/*.test.mjs"`、`node test/client-boot.mjs`、`node test/hooks-render.mjs` 全部通过（仅本机缺 live host/actionlint 的既有跳过项除外）。
- 链进入 done/待验收后检查 `~/.dsh/longtask-relay/audit/<chainId>.jsonl` 与面板状态，按实际运行日志继续修复发现的问题。

## 分组与文件所有权（worktree 隔离；组间 edits 不重叠；按合并顺序合入）
主会话（head）只负责规划、监督、最终整合与文档（README.md、docs/DETAIL.md、docs 相关测试、最终审查与验收），不直接改各组的实现文件。

### G1 引擎与门禁核心 — worktree
文件：`lib/engine.js`、`lib/engine-verify.js`、`lib/engine-copies.js`、`lib/verify.js`、`lib/engine-sources.js`、`lib/engine-origin.js`、`lib/engine-review.js`、`lib/prompts.js`、`lib/aftercare.js`、`lib/inbox.js`（及本组新增测试文件）。
- F01 统一收尾/副本/验证缓存的完整内容指纹（含 ignored 元数据、排除运行产物/真源）并把执行环境摘要（verifySandbox、壳、verifyPassEnv 实际值）纳入 finalPasses；设置变化/重载使旧通过失效。（P1-1）
- F02 `excludeSources` 新增项必须经人工确认才可冻结：用写后候选文档计算确认，`exclusions` 未确认时阻止冻结；映射评审提示不得声称人工已确认。（P1-2，engine-sources.js/engine.js/prompts.js）
- F03 修复验证取消：`runCommands` 循环开头、verifyResultCache 命中、共享 parts 捷径都检查 `signal.aborted`；`verifySandbox` 启动窗口的 abort/backstop 能及时终止 execution 并清理 `running`。（P2，engine-verify.js/verify.js）
- F04 ignored 指纹遍历异步化（扩跳过表/按需扫描，不阻塞宿主），收尾/评审路径改用异步 git/内容指纹（carriedPasses、workFingerprint、codeFingerprint/scopedFingerprint 等），副本缓存条目清理。（P2/P3、O-9）
- F05 feature 评审对没有 `files` 的功能退化用整体/代码指纹做 stale 校验；`inbox.isPartial` 与 `coverageAccepted` 口径统一。（P2/P3、O-6）
- F06 `NOT_DESIGN`/`namedDocuments` 按 README 规则排除 backlog/todo/issue/checklist/progress/notes/log/readme/指令文档及子目录变体，补测试。（P2）
- F09 aftercare：加 `engine.claims` duty 与唯一临时名+锁的原子保存；投递前持久化 requestId/投递中状态，恢复改发幂等续问；`completeChain` 把 enqueue 提前到 done 落盘后并加 done-未入队补偿扫描；同步 README 行为说明由 head 完成。（P2，aftercare.js + engine.js）

### G2 集群、委托与合并复验 — worktree
文件：`lib/engine-cluster.js`、`lib/engine-delegation.js`、`lib/engine-merge-check.js`、`lib/worktree.js`、`lib/dsh-tool-policy.js`（及本组新增测试文件）。
- F07（P1-4）`workerMcp` 每次 spawn/propose/排队条目固化到 worker 会话快照；`applyNativeToolPolicy` 只读该 session 快照（缺失回退旧链值/配置）；重载不改变旧 worker 的 MCP 限制。
- F08 集群合并/依赖/worktree 启动规则：`mergePassedGroups` 任一失败即停后续组；`autoMergeOnFinish=false` 时 `delegationWait` 与 `nextHeadFeature` 的无条件未合并等待（engine-delegation.js 改动 + engine.js 对应改动由 G1 F02 一并完成并测试）；拆分的追加功能跨组依赖仍等待；`trackedChanges` 范围未知时也将未跟踪新文件计入脏检查；`mergeForDependents` busy 重试可清理。
- F09 集群崩溃恢复与清理：`resumeOpening` 按已投递首批/队列判断 `owns`，保留已收简报的 worker 并接回批次；leftover 目录纳入后续清理谓词并重试；`seedClusterWorkerGoal` 在记账失败后可回填认领已有插件 goal。
- F10 合并后复验：`left/held/retried` 带 `groupId`，多组 held 重试各回其组，首组重开不丢别组待重验；脏工作区上命令成功记录内容指纹并在干净后复验或标 stale；未批准跳过的 `skipped` 持久化并在批准后自动重验/收尾门禁可见。
- F11 集群启动门禁：`launchIssues` 对 `sourcesConfirmation` 返回 `exclusions` 同样拒绝启动（与 G1 F02 形成完整闭环，测试可在本组独立模拟 confirmed.excludedHash 不一致）。

**跨组 engine.js 处理**：`engine.js` 只归 G1。G2 的 F08 需要的 `nextHeadFeature`/`joinSplitGroups` 两处 engine.js 小改动，由 G1 并入 F02 完成并测试；G2 只改 `engine-delegation.js`/`engine-cluster.js`/`worktree.js`，其测试不依赖 G1 未合并的 engine.js 改动（直接测 `delegationWait`/`unmergedGroupsOf`/`trackedChanges` 行为）。

### G3 通知、认领/锁、权限安全与对外契约 — worktree
文件：`lib/notify.js`、`lib/notify-watch.js`、`lib/feishu-service.js`、`lib/feishu.js`、`lib/owner.js`、`lib/locks.js`、`lib/machine.js`、`lib/push-state.js`、`lib/secrets.js`、`lib/remote.js`、`lib/git.js`、`lib/end-tree.js`（及本组新增测试文件）。
- F12 通知安全与清理：Windows cmd 防护覆盖 `%RELAY_NOTICE_*%` 子串/替换语法（含 `:`/`=` 等），不执行不安全命令并警告；非 Windows 通知命令以独立进程组启动，超时 SIGTERM→SIGKILL 并兜底 resolve、不卡死 inbox watch；README/文案口径同步（head 做 README）。（P2）
- F13 认领/锁/共享状态：`ChainClaims.claim` 用原子 rename 或 withFileLock 消除 TOCTOU；`notify-watch`/`feishu-service` 定时回调 try/catch 包裹 claim 并退避告警；`RelayLocks.load` 区分 ENOENT 与读取/解析失败，失败时不覆盖原文件；`give` 续期保留首次 `takenAt`（另设 renewedAt），修正 heldMs；`AloneCommands` 锁内读改写；`machine.freeMemoryGb` macOS 异步缓存采样。（P2/P3）
- F14 权限与安全边界：`relay/groupCandidate` 移出 `READ_METHODS`/只读豁免，非主人被 personOnly 拒并记 `remote.refused`；git 守卫补 `commit.gpgsign=false`/`tag.gpgsign=false` 并拒绝或规避仓库配置中的 merge driver/filter/textconv 等外部程序；统一 `notifyCommand` 凭据口径（纳入凭据服务迁移或明确非凭据/调整回显与文案），不向日志泄漏值；`notify()` 返回值与 JSDoc 一致。（P1-3、P2、P3）
- F15 对外契约小缺陷：`push-state` git 查询失败/超时返回未知而非 0/0 并缓存未知；`feishu.js` 按真实 SDK 契约判定连接就绪，running 但 idle/failed 超阈值能记录并重建；失败回执改用带重试的 finishCard，断线时 patch 不静默；必要时同步本地测试替身。（P3）

### G4 面板与客户端 — worktree
文件：`client.js`、`lib/engine-views.js`（及本组新增测试文件）。
- F16 刷新竞态与轮询减负：`refresh` 加单调请求序号（只有最新响应写 state/panelCache），`rpRead` 旧响应不得回退 revision 缓存；`listDeleted` 按需或纳入 revision；attention 发布浅比较；`rpBuildItems/statusOf` memo；`visibilitychange` 监听与复制按钮 timer 清理；`checkUpdate` 会话级节流/手动刷新才 fetch。（P2/P3、O-3、O-9）
- F17 可执行性判定统一与错误可见：Host 投影 `canPause/canDelete/canMergeGroups/canRelaunchGroups/coverageEditable/verifyEditable`（`lib/engine-views.js` 产出，面板读取）或前端与 Host 完全同源谓词；tampered active 链可删除/不可暂停并说明；组合并/重开按钮按组内 passes、链状态、busy/finishing 禁用；覆盖接受/撤销与验证命令编辑在 drawer/inline/设置页按 reviewing/awaiting_acceptance/done 锁定且 failed 允许 setVerify；删除确认框与抽屉错误在局部/遮罩之上可见；worker 收回/merge 立即合并二次确认。（P2、O-1、O-7）
- F18 待办与启动条等交互：`rpItemCard` 的 handoffLimit/inbox 分支加唯一 key（所有列表项保证 key）；`ClusterLaunchDock` 启动时带 `seen: JSON.stringify(groups.map(g => g.features ?? []))` 并在计划变化被拒后刷新提示；`t('openSession')` 改用已有 `open` 或补字典；概览 active 且全过时只渲染一个「去验收」；`useSessionView` 按 sessionId 重置避免旧数据首帧（如宿主不重挂）。（P2/P3）

### Head（主会话）
- F19 文档同步：README.md（aftercare 3 次放弃/60 分钟超时/退队尾、NOT_DESIGN 工作文档规则、notifyCommand 凭据口径、relay_lock heavy 共享语义等）、docs/DETAIL.md 与 docs.test 断言同步；默认不改用户可见门禁语义，如实现确有需要改变文案/错误码，在 decisions.md 记裁定并在交付说明单列。
- 整合、冲突处理、合并后全量门禁、最终评审与人工验收确认、运行日志分析与后续修复。

## 隔离、启动与合并顺序
- 全部使用 worktree 隔离；profile 已设 `worktreeSymlinkDirectories: "dsh-longtask-relay-1.17.5/package/node_modules"`、`requireCommandApproval: false`，因此各 worktree 可直接跑 node 测试；组起步所需文件都已提交（HEAD f1f6b31，工作树干净）。
- 合并顺序建议 G1 → G2 → G3 → G4（G1 的引擎改动先入；G2/G3/G4 文件互不重叠，按此顺序可减少后合并组的重验范围）。
- 功能 verify 用各功能专属新增单测文件（`test/unit/review-fXX-*.test.mjs`），在 `dsh-longtask-relay-1.17.5/package` 下运行；根 verifyFast 为 `client-boot + hooks-render`，verifyFull 为 `run-smoke.mjs + 全部 unit + client-boot + hooks-render`（超时 900s 内完成）。

## 数据/接口与边界约定
- 不改既有 `relay_*` 工具入参/出参兼容性（只新增字段或内部字段）；`relay/groupCandidate` 权限归类修正；finalPasses/verification 新增字段向后兼容旧链（缺字段按旧语义或保守重跑）；已冻结链旧数据读取不得崩溃。
- 修复必须保持现有正确语义：H03 checkpoint 缓存不用于收尾、carriedPasses 仅已提交且无变化才沿用、reviewer 只读、审批/人工门禁不被绕过；任何有意行为变化写入 decisions.md 并在交付单列。
- 无法在限定时间完成或风险过高的可选项（如 feishu 真实 SDK 契约、git plumbing 大改）先做可测试的最小修复并记录 residual；不得悄悄删除功能或改弱门禁。

## 验收步骤
1. 每个功能由所属组实现并通过自己的 verify；提交 `relay_checkpoint passes=true`。
2. head 复核实现与测试，处理组间冲突/合并，合并后运行根 verifyFull，任何回归先修复再重跑。
3. `relay_finish` 由插件重跑全部 verify 并启动独立评审；不一致项重开修复，通过后到验收门禁。
4. 完成后读取 `~/.dsh/longtask-relay/audit/chain-7ac51f9c-1cfa-49e8-a4e1-2cc00eee602e.jsonl` 与面板/插件运行日志，找出运行中暴露的新问题并回到对应文件继续修复、测试与复验。
