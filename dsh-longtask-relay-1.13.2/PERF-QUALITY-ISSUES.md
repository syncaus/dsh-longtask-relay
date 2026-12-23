# 长任务接力（dsh-longtask-relay）执行速度与质量改进建议

> 用途：可直接拆成 GitHub issue 的改进提案清单。
>
> 代码基线：`dsh-longtask-relay` 1.13.1，提交 `440160c9e991c03400dadd1936203c717f19ebce`。
> 数据快照：2026-12-23 读取本机 `~/.dsh/longtask-relay/audit/` 中 2026-12-20～2026-12-22 的 12 条已完成链审计日志。
> 状态：2026-12-23 已按本文 P0-1、P0-2、P0-3（显式勾选的全链信任）、P1-1、P1-2、P1-3、P2-1（展示与检测，未改 coverage 口径）落地代码与回归用例；未创建 GitHub issue。落地明细见文末「八、落地记录」。

## 一、结论摘要

**速度上最大的三笔开销都在插件自己身上，不是模型慢：**

1. **verify 缓存几乎从不命中**：12 条链共 341 次验证运行，只有 6 次复用；验证命令累计耗时 151 分钟。`verifyCacheKey` 把全仓内容指纹和整个真理源（`features.json` / `PLAN.md` / `SPEC.md`）的哈希都放进缓存 key，任何文件变动、甚至每次 `relay_checkpoint` 更新 `features.json` 都会让所有命令的缓存失效。
2. **baseline 试跑过重**：批准新 verify 命令后会按同一 900 秒超时预跑命令，且排在整条链的串行验证队列里。真实链里出现单条 baseline 跑 901.6 秒超时、454.7 秒、541.9 秒的情况，同一条命令在功能完成后只需 3～7 秒，期间堵住全链所有 worker 的验证。
3. **改测试文件就作废批准**：批准时把命令会执行的测试文件也算进封存哈希，worker 在开发/变异验证中改自己的测试就要重新等人批准，卡成 external blocker。一条链因此出现 5 次重新批准阻塞，78 分钟里 63 分钟在等人（81%）。

**质量上有四个缺口：**

4. feature 复审每次从零开始，不带上次 finding 和修复范围，导致同一个验收项可能连续两次判 mismatch、重开 3 个评审会话。
5. feature review 的 match 不校验审阅期间功能文件是否变化，共用工作区并发写入时可能记录陈旧结论。
6. 终审对 carried 功能只比较 `feature.files` 是否变化；功能自己的文件没动、但被别的功能改动的共享依赖影响时，不再强制逐条重核验收项。
7. 只读文本的 verify（`node -e` 读文档找关键字）仍记为 `coverage: full`，只在审计和给模型的回复里提示，验收人看不到；组合命令里混入这类检查时连 `verify.text-only` 都标不出来。

## 二、issue 一览

| 编号 | 优先级 | 类型 | 建议标题 | 主要收益 | 是否需需求方拍板 |
|---|---|---|---|---|---|
| P0-1 | P0 | 性能 | verify 缓存 key 绑定全仓指纹与真理源哈希，341 次运行仅 6 次复用 | 去掉大量重复验证，预计省 25%～40% 墙钟中的相当部分 | 否 |
| P0-2 | P0 | 性能 | baseline 试跑跑满超时并占住链级验证队列 | 消除 15 分钟级别的队列阻塞 | 否 |
| P0-3 | P0 | 性能/安全 | 修改测试文件即作废 verify 批准，worker 反复等人工重批 | 去掉主要人工等待来源（实测占 6～8 成墙钟） | 是（安全边界） |
| P1-1 | P1 | 质量/速度 | feature 复审不带上次 findings 与修复范围 | 减少重复 mismatch 与复审耗时 | 否 |
| P1-2 | P1 | 质量 | feature review verdict 未校验审阅期间文件是否变化 | 消除并发工作区下的陈旧 match | 否 |
| P1-3 | P1 | 质量 | 终审 carried 功能只看 `feature.files` 未变 | 堵住共享依赖改动后的漏审 | 否 |
| P2-1 | P2 | 质量/验收口径 | text-only verify 仍记 `coverage: full`，验收卡片不提示 | 让弱验证显式化 | 是（可见行为） |

建议提交顺序：P0-1、P0-2、P0-3 → P1-1、P1-2 → P1-3、P2-1。

## 三、数据口径

- 12 条链：`1f6d2629`、`2ad8e96a`、`513f2707`、`6411e9b3`、`7ad1e971`、`7c6d7d82`、`840bc383`、`93d5e421`、`a5e417d1`、`a7ee7144`、`d76b4161`、`e5276028`。
- “验证总耗时”是审计记录里每条 `verify.baseline` / `verify.ran` / `verify.final` 的 `durationMs` 之和（含超时试跑，跳过 `stoppedEarly` 与 `reused` 的 0 秒运行），与墙钟可能重叠，故用“占墙钟比例”表示粗略量级。
- “复用”指运行记录里 `reused === true` 或带 `reusedParts`。
- “墙钟”从首条审计到 `chain.finished`，包含等人时间，不是纯机器耗时。
- 这些链运行于 1.12/1.13 前后的版本；每条结论都已对照基线 `440160c` 的当前源码核对。

## 四、issue 草案

### P0-1 verify 缓存 key 绑定全仓指纹与真理源哈希，341 次运行仅 6 次复用

**类型**：性能

**问题**

同一份代码上的 verify 结果几乎从不被复用，功能修一个小点、或任何一次 checkpoint 写完 `features.json`，所有命令全部重跑。

**证据**

- 12 条链汇总：341 次验证运行，`reused` 仅 6 次（全部在 `a5e417d1`）。验证累计 151.0 分钟，其中 baseline 61.2 分钟、功能验证 41.6 分钟、终验 48.1 分钟。
- 验证时间占墙钟比例较高的链：
  - `1f6d2629`：墙钟 96.1 分钟，验证 36.6 分钟（38%），79 次运行 0 次复用。两次 `verify.final`：第一次 18 条命令 451.9 秒（F004 一条失败）；修复 F004 后第二次仍把 18 条全部重跑，438.2 秒，`reused=0`。
  - `7c6d7d82`：墙钟 61.7 分钟，验证 26.3 分钟（43%）。
  - `a7ee7144`：墙钟 164.1 分钟，验证 41.1 分钟（25%），62 次运行 0 次复用；两次 `verify.final` 各 16 条全部重跑（317.9 秒、318.7 秒）。
- 复现判据：对比 `1f6d2629` 第二次 `verify.final` 的 18 条 `durationMs`，与第一次几乎逐条相同（例如 221.2 秒→221.3 秒），说明是真实重跑而非记录误差。

**根因**

- `package/lib/engine-verify.js` 的 `verifyCacheKey(cwd, command, fingerprint, chain, store)`：key 拼接了 `completeContentFingerprint(cwd, store.truthDir)`，以及 `features.json`、`PLAN.md`、`SPEC.md` 三个文件内容的 sha256。`runCommands` 每条命令前重算 `completeContentFingerprint`，命令成功且前后指纹一致才写缓存。
- 任何已跟踪/未跟踪/被忽略文件变化都会改变全仓指纹；每次 `relay_checkpoint` 都会改写 `features.json`（notes、evidence、verification、passes 等），所以真理源哈希在链运行期间几乎每次事件都变。
- `verifyResultCache` 只存在 Host 进程内存（`engine.js` 构造函数里 `new Map()`），重启即空；`baselineVerify` 里只有 `verifyFull` 的 baseline 会写缓存。
- 跨轮终验的 `engine.js` `carriedPasses(gate, earlier, wanted)` 还要求 `earlier.clean === true`（工作区相对 HEAD 无未提交改动）且 `verifyFull` 非空。批量任务链的 worker 通常不中途提交，这条路径基本走不到。

**建议方案**

1. 缓存 key 去掉真理源哈希；命令文本已经在 key 里，改 verify 命令本身就会变 key。环境变量、工作目录保留。
2. 指纹按命令作用域算：所属 feature 的 `files`、该命令会执行的脚本（`verify.js` 的 `verifyScripts` / `executedPaths`）、所属 feature 的 `dependsOn` 传递闭包。仓库里已有 `scopedFingerprint(cwd, prefixes)` 可复用。
3. 若改动文件落在所有 feature 的 `files` 之外（共享代码、配置、锁文件），回退为全仓指纹全量重跑——保留现在的保守性，与 `carriedPasses` 的 ownership 规则一致。
4. `carriedPasses` 改用运行时随 run 保存的内容快照（或命令级 fingerprint），不再依赖 `git clean`；或者由第 1～3 条统一接管。

**验收判据**

- 构造两条 `verify.final` 之间只改 F004 自己文件的用例：第二轮只真正执行 F004 对应的命令，其余命令记录 `reused: true`、`durationMs: 0`。
- 构造改动落在所有 feature `files` 之外的共享文件：所有相关命令必须重跑，缓存不得命中。
- 现有 smoke 中 verify 缓存、收尾复验、`carriedPasses` 用例全部通过。

---

### P0-2 baseline 试跑跑满超时并占住链级验证队列

**类型**：性能

**问题**

新 approve 的 verify 命令会在功能开工前被插件试跑一遍（OPT6：检测“没干活测试就绿了”）。对 feature 专属的新测试命令，这条试跑可能极慢，且排在整条链串行验证队列的最前面。

**证据**

- `7c6d7d82`（墙钟 61.7 分钟，验证占 26.3 分钟）：
  - F002 baseline：`901.6s`，`timedOut: true`（正好 900 秒超时）。命令 `cd apps/desktop && npx vitest run --project unit test test/batch18-f02-g2-lowrisk.test.ts`。
  - F006 baseline：`454.7s`，`exitCode: null`，`timedOut: false`。
  - 同一条 F002 命令在功能完成后再次试跑：`6.8s exit=0`；F006 同命令后来 `3.2s exit=1`、`4.2s exit=0`。
  - 该链 baseline 总耗时 1428.2 秒（23.8 分钟）；从审计时间看 F002 的 15 分钟试跑期间（17:13:22→17:28:23 本地），F004、F005 的 baseline 和所有 worker 的 `verify.ran` 都排在它后面。
- `a7ee7144`：baseline 总耗时 976.3 秒；F006 `362.2s`、F011 `541.9s`（均 `exitCode: null`、`timedOut: false`）。该链第一次 worker `verify.ran` 直到 approvals 后约 17 分钟才发生。

**根因**

- `package/lib/engine-verify.js` 的 `baselineVerify` 由 `approveCommands` 触发，对每个未通过 feature 的新命令调用 `runSerialized(chainId, ...)`，与 worker 真实 verify 共用同一条链级 lane，使用 `this.timeoutOf(chain)`（`config.js` 默认 `verifyTimeoutSeconds: 900`）。
- 功能刚获批准时其新测试文件还没写，feature 专属命令（如 `vitest run test/新文件.test.ts`）可能退化成跑整个 `--project unit` suite 或长时间挂起。该退化原因需按上面命令在本地复现确认；时间反差已由审计证实。
- trial 超时没有单独的“无结论”状态，只是不记 green；但时间已花掉并阻塞队列。

**建议方案**

1. 试跑前检查命令引用的测试路径是否存在（可复用 `verify.js` 的 `executedPaths` / `verifyScripts` 与 feature 的 `files`），新测试尚不存在时跳过 trial，记审计 `baseline.skipped` 并注明原因。
2. trial 使用独立短超时（建议默认 60～120 秒、可配置，如 `baselineTrialTimeoutSeconds`），超时记 `inconclusive`，不阻塞、不重试。
3. trial 不与真实 verify 共用一条串行 lane：要么放到单独 lane 并限制并发 1，要么只用空闲时段跑；`timeVerifyFull` 对 `verifyFull` 的刻意计时保留现行为。
4. 面板/状态里能看出哪些命令的 green-before-work 检查被跳过或超时。

**验收判据**

- 新测试文件不存在的 feature 命令被批准后，不产生分钟级 baseline 运行；不阻塞其他功能的 `verify.ran`。
- 测试文件已存在且确实“开工前已绿”的命令，仍能被识别并记 `greenBeforeWork`。
- trial 超时在审计中为 `inconclusive`，不计为通过，也不重复试跑。

---

### P0-3 修改测试文件即作废 verify 批准，worker 反复等人工重批

**类型**：性能 / 安全边界（需需求方拍板）

**问题**

worker 在链内写测试、修 mock、做变异验证是正常工作。当前批准把命令实际执行的测试文件也封存进哈希；测试文件一改，批准失效，worker 的 `relay_checkpoint passes=true` 返回 `verify_unapproved`，只能挂 external blocker 等人在面板重新批准。

**证据**

- 12 条链共记录 152 条命令批准（`commands.approved` 明细展开）；`blocker.set` 中原因含“重新批准 / 脚本 / 测试哈希”的共 7 次。
- `2ad8e96a`：墙钟 78 分钟（`relay-metrics`），其中 63 分钟计入等人（81%）。审计里 5 次 external blocker 全是同一模式：
  - “在 relay 面板批准 F001 与 F003 的 verify 命令（修改 apps/desktop/test/pack-lib.test.ts 使 F001 的 approvedScripts 哈希失效…）”
  - 后续“批准 F001 更新后的 verify 脚本（apps/desktop/test/pack-lib.test.ts 已改…哈希变化）”
  - “刷新/批准 F001 更新后的 verify 脚本哈希（apps/desktop/test/batch20-f01-asar-pack.test.ts 扩至 16 测试…）”
  - 该链 3 次 feature reopen、5 次阻塞全部发生在功能验证阶段。
- `d76b4161`：出现“在面板重新批准 F003 的 verify 命令……批准时封存了该测试”的 external blocker；`relay-metrics` 显示 57 分钟里 45 分钟在等人（79%），审计跨度里 blocker 类等待约 51 分钟。

**根因**

- `package/lib/engine-verify.js` 的 `commandsOf`：对每个命令、每个运行目录调用 `verify.js` 的 `executedPaths` 与 `verifyScripts(command, cwd, { strict: true })`，得到脚本路径及内容哈希，与 `guard.approvedScripts(chainId)` 里批准时封存的哈希比较；不一致即 `scriptChanged = true`、`approved = false`。
- `unapprovedNow` 返回“a script it runs changed after it was approved … a human approves it again in the relay panel”。
- `package/lib/engine.js` 的 `checkpoint` / worker goal 路径据此把 worker 记为等 `verify-approval` 的 blocker。

**建议方案（三选一，推荐 A 先落地、C 为长期方案）**

- **A. 显式全链信任选项**：面板批准命令时加勾选项“信任该命令到本链结束：本链内测试/脚本变动不再重新批准”，按命令记录在宿主侧封存并写审计。默认不勾选。在 `danger-full-access` / 跳过权限预设下，或对链头已批准的同一命令，可自动勾选（可配置）。
- **B. 缩小封存范围**：只封存 runner 入口与构建配置（`package.json` scripts、vitest/jest 配置、setup 文件、node_modules 可执行入口），不封存 feature 自己 `files` 里的测试文件。
- **C. 沙箱执行验证**：按 `GATES-DESIGN.md` 第 7 节方案 2，让验证命令在会话沙箱执行、插件读取退出码，从根上取消人工批准。

**风险 / 待拍板**

- 现状把测试文件算入批准是为了防止“人批准的命令字符串没变、但它执行的测试代码被模型改了”。A/B 都会在这个口子上放宽，必须由需求方确认接受；若不能接受，走 C。
- 建议 A 默认关闭，不影响现有安全默认值；文档和面板要写明勾选后的含义。

**验收判据**

- 勾选 A 后：worker 编辑自己的测试文件再 `relay_checkpoint passes=true`，无需人工批准即可运行 verify；审计有一条“批准沿用/自动重批”记录及变更脚本名。
- 默认未勾选时：改测试后仍要求重新批准（保持现状），且面板清楚显示是哪个文件改动作废了批准。
- 同一命令被多个 feature 复用时，信任范围与现有“按命令+用途”口径一致。

---

### P1-1 feature 复审不带上次 findings 与修复范围

**类型**：质量 / 速度

**问题**

feature review 判 mismatch 后功能重开，worker 修复再通过；第二次 feature review 是一个全新会话、全新提示词，不知道上次哪个验收项、哪个文件、什么原因被判失败，也不知道上次之后修了什么，只能从零把整个功能再读一遍。

**证据**

- `1f6d2629` 的 F002：10:38:50 第一次 feature review 判 mismatch（验收项 1：external-subagent approval-card 摘要里的换行要显示为多行）；10:45:21 worker 重过 verify，10:45:25 第二个评审会话开始，10:47:01 因**同一条验收项**再次判 mismatch；再次修复后 10:58:09 第三个评审会话才通过。同一个功能开了 3 个评审会话。
- 这条链 feature review 启动 22 次（通过 18、失败 4），累计评审墙钟 24.7 分钟，平均 67.4 秒、最长 228.9 秒。
- `a7ee7144` feature review 19 次（通过 17、失败 1、其他 1），累计 35.1 分钟，最长 659.8 秒。
- 12 条链合计：通过 86、失败 13、其他（timeout/skipped/orphaned 等）6。

**根因**

- `package/lib/engine-review.js` 的 `runFeatureReview` 每次重新 `startReviewerSession`，请求体只拼当前 `feature`、设计路径、`guardFiles`、`rulings`、`sources`；历史 verdict 仅用于判断 `lastPass` 的代码指纹/文件指纹未变时复用通过结果。
- `package/lib/prompts.js` 的 `renderFeatureReviewPrompt` 没有“上次评审结论 / 上次 findings / 自上次评审以来的 diff”字段。

**建议方案**

1. 在 `runFeatureReview` 里取该 feature 最近一次 `feature-review.failed`（或 reopen 记录）的 `verdict`、`findings`、时间、评审会话 id，传给 `renderFeatureReviewPrompt`。
2. 提示词加一段：上次未通过项与位置；要求先逐条核对旧 finding 在哪个 `file::symbol` 已修，再检查本次修复是否引入回归，未改动部分不要重新展开（除非新证据推翻旧结论）。
3. 同时告知上次评审之后的时间范围，引导评审员用 `relay_diff` 看增量；可选地附上 worker 上次修复说明与本次 verify 结果摘要。
4. 保持独立新会话（不复用写作者的会话），只传结论上下文。

**验收判据**

- 构造 reopen 两次的 fixture：第二次 feature review 的提示词包含上次 findings 与修复后 diff 范围；评审输出必须对旧 finding 给出已修/未修结论。
- 现有 feature review 通过、mismatch 重开、`reviewScope` 复用等 smoke 用例保持通过。
- 指标：同题重复 mismatch 次数、单功能复审轮次、feature review 累计时长下降。

---

### P1-2 feature review verdict 未校验审阅期间文件是否变化

**类型**：质量（并发一致性）

**问题**

集群共享工作区里，一个功能的评审进行时，其他 worker 仍在写同一目录。评审员读文件、写结论可能跨越多次改动；当前只有功能文件指纹被记录下来用于“部分覆盖是否被接受”，match 结论本身不校验审阅期间文件是否变过。

**证据**

- `package/lib/engine-review.js` 的 `runFeatureReview` 在 `register(sessionId)` 回调里对评审会话记录 `reviewScope = scopedFingerprint(reviewCwd ?? chain.cwd, feature.files)`。
- `submitFeatureReview` 收到 `match` 时：
  - 直接 `this.record(store, chain.chainId, { kind: 'feature-review.passed', ... })`；
  - 只在 `acceptReviewedCoverage` 前比较 `scopeNow === entry.reviewScope`，决定是否顺手接受 partial coverage；
  - 文件变了并不阻止 `feature-review.passed` 写入，也不重新排队评审。
- 共享工作区是常见模式：近期多条集群链的 `cluster.proposed` 都是多组共用同一工作区；评审与 worker 并发进行（审计里 `feature-review.started` 与 `verify.ran` 时间交叉）。

**建议方案**

1. `submitFeatureReview` 在记录任何 verdict（至少 match）前重算 `scopedFingerprint(entry.reviewCwd ?? chain.cwd, feature.files)`，与 `entry.reviewScope` 比较；不一致则记审计 `feature-review.stale`，不落 passed/reopened，不发 verdict 通知，重新 `queueFeatureReview`（延后一点避免忙等）。
2. 功能没有 `files` 时无法按文件判定：退化为 `codeFingerprint(cwd, truthDir)` 与评审注册时记录的 `reviewCode` 比较；若也没记录则按 stale 处理要求重审，或提示补 `files`。
3. stale 评审不消耗 `maxReviewRounds`，不覆盖已有通过/失败结论。

**验收判据**

- 单测/fixture：评审开始后修改该 feature `files` 中任一文件，再以 match 提交 `relay_review` → 不出现 `feature-review.passed`，出现 `feature-review.stale`，队列自动重开评审。
- 文件未变时行为与现在一致，原有 feature review 回归全部通过。

---

### P1-3 终审 carried 功能只看 `feature.files` 未变，共享依赖改动仍免逐条核验

**类型**：质量

**问题**

功能逐个通过评审后，终审会把“评审后自己列出的文件没变”的功能当作已审（carried），不再要求主评审逐条给 verdict。但一个功能的行为不只由它自己改的文件决定：别的功能后来改了它调用的共享 helper、配置或测试工具时，它的 `files` 可能完全没变，却被免除了逐条验收项重核。

**证据**

- `package/lib/engine-review.js` 的 `carriedReviews(chain, store, document)`：对最近一次 `feature-review.passed` 且 `feature.files` 非空的功能，比较 `await scopedFingerprintAsync(chain.cwd, feature.files)` 与当时保存的 `reviewScope`，相同就放进 `carried`。
- `startReview` 把 `carried` 传给 `renderReviewPrompt`；`package/lib/prompts.js` 的该模板写着：
  - “Already reviewed one by one, each on the files it has now (no verdict needed): …”
  - “Give one of them a verdict only for a problem across features that you find in it”
  - 并把 carried 功能从“Features to judge”列表里剔除。
- 也就是说主评审仍被要求看共享代码，但 carried 功能的每条 acceptance 不再强制核对。实际链里 carried 普遍触发（如 `1f6d2629` 终审 `match 17, carried 2`，`c79ca2f3` 第二轮 `carried 6`）。

**建议方案**

1. 扩展 carry 条件：除 `feature.files` 未变外，还要求该功能通过评审之后没有别的功能改动它可能依赖的共享文件。最保守是要求全仓 `codeFingerprint` 未变；折中是若其他 feature 的改动文件集合与 carried 功能的 `files` / `dependsOn` 无关才 carry。
2. 或者降低 carry 强度：仍不要求单独 verdict，但在终审提示词里把 carried 功能的 acceptance 项重新列出，要求主评审做抽查（每项至少看一个调用点/测试），有疑点就回退为逐条 verdict。
3. 保守方案会让终审变慢一些（多读几个文件），可只在共享文件有改动时取消 carry；记录 `carried` 时同时记录依据的指纹快照，便于审计。

**验收判据**

- fixture：A 功能通过并被评审 match；随后 B 功能修改 A 依赖的共享文件（不在 A 的 `files` 中）。终审提示词的待判列表必须包含 A（不被 carry）。
- 若 B 只改自己独立的文件、不触及 A 的任何文件/共享依赖，A 仍可 carry，终审耗时基本不变。

---

### P2-1 text-only verify 仍记 `coverage: full`，验收卡片不提示

**类型**：质量 / 验收口径（需需求方拍板）

**问题**

有些补证型功能的 verify 命令只是 `node -e` 读 markdown/配置文件找关键字，没有执行被测代码或测试。插件在审计里记 `verify.text-only`，也在 checkpoint 返回里提醒模型，但功能仍可以 `coverage: full` 通过并进入终审、人工确认；验收人看不到这层提示。组合命令（`node -e … && node script.mjs`）甚至不会被标记。

**证据**

- `package/lib/engine.js` 的 `checkpoint` 路径：`textOnly` 只调用 `this.record(..., { kind: 'verify.text-only', detail: { ids } })`，并把 `verifyTextOnly` / `verifyTextOnlyNote` 放进本次 checkpoint 返回给模型的响应。
- `package/lib/engine-verify.js` 的 `coverageCap` 只对 `hints.includes('inTruthDir') && hints.includes('noChecks')` 返回 `'self-proof'`，把 coverage 压到 smoke；`textOnly` hint 不触发 cap。
- `package/lib/engine-views.js`、`package/client.js` 中没有 `verifyTextOnly` / `verify.text-only` 的展示；验收卡片看不到，只有翻审计或模型当轮回复里能看到。
- 近期真实链里 `verify.text-only` 审计：
  - `d76b4161`：F004、F005（最终均 `feature.passed coverage=full`）。
  - `7ad1e971`：F003、F004（均 `coverage=full`，F003 还因复审通过两次）。
  - `840bc383`：F007、F008（均 `coverage=full`）。
  - `513f2707` 的 F003 verify 为 `node -e "…readFileSync('docs/testing/…')…" && node scripts/coverage/check-chain-plan.mjs --undo-check …`，同样是文档/计划文本检查，但不在 `verify.text-only` 列表里——当前检测只覆盖简单 inline/node 单脚本，组合命令漏检。

**建议方案**

1. 至少把 `verifyTextOnly` 纳入链状态投影（`engine-views.js` 的紧凑投影）并在面板验收卡片、`relay_status` 的待办/风险中显示“这几个功能的验证只读了文件文本”。
2. 口径上建议与 `self-proof` 对齐：text-only verify 通过时 coverage 记为 `smoke`（或打 `coverageCaps` 标记），需要人在面板接受或在验收时明确确认。
3. 扩展 `verify.js` 的 `textOnlyVerify`：对 `&&` 拆段后检查每一段是否都是文本读取型（inline 或只读脚本）；像 `check-chain-plan.mjs` 这种只读计划/文档的脚本也识别。
4. 若某些项目确实把文档检查当业务交付（补证类功能），允许该 feature 显式写 `coverage: smoke` + `rest` 说明，人工接受即可，不影响功能完成。

**风险 / 待拍板**

- 把 text-only 从 full 改为 smoke 会让这类功能多一次人工接受点击，改变用户可见验收行为；需需求方确认是否采用，或仅做面板展示不强制。

**验收判据**

- 用 `node -e` 读文档找关键字的 verify 通过后：coverage 不是 full（或验收卡片显式有“仅文本验证”告警与待确认项）。
- 组合式只读文本命令也能被 `textOnlyVerify` 识别并记录。
- 真正执行代码/测试的 verify 不受影响，现有 `coverageCap` self-proof 用例保持通过。

## 五、附录：12 条链明细

| 链（前缀） | 墙钟（分） | 验证耗时（分） | 占墙钟 | 验证运行次数 | 复用次数 | feature 评审 通过/失败/其他 | feature reopened |
|---|---:|---:|---:|---:|---:|---|---:|
| 1f6d2629 | 96.1 | 36.6 | 38% | 79 | 0 | 18 / 4 / 0 | 4 |
| 2ad8e96a | 77.0 | 3.1 | 4% | 17 | 0 | 3 / 3 / 0 | 3 |
| 513f2707 | 114.9 | 7.4 | 6% | 11 | 0 | 3 / 0 / 0 | 0 |
| 6411e9b3 | 27.6 | 2.1 | 8% | 22 | 0 | 6 / 1 / 0 | 1 |
| 7ad1e971 | 71.5 | 1.4 | 2% | 17 | 0 | 5 / 1 / 0 | 1 |
| 7c6d7d82 | 61.7 | 26.3 | 43% | 34 | 0 | 9 / 2 / 1 | 2 |
| 840bc383 | 52.0 | 10.5 | 20% | 27 | 0 | 8 / 0 / 0 | 0 |
| 93d5e421 | 84.4 | 6.0 | 7% | 15 | 0 | 4 / 0 / 0 | 1 |
| a5e417d1 | 582.3 | 3.5 | 1% | 23 | 6 | 5 / 1 / 3 | 1 |
| a7ee7144 | 164.1 | 41.1 | 25% | 62 | 0 | 17 / 1 / 1 | 2 |
| d76b4161 | 55.3 | 2.4 | 4% | 17 | 0 | 5 / 0 / 0 | 0 |
| e5276028 | 83.3 | 10.6 | 13% | 17 | 0 | 4 / 0 / 0 | 0 |
| **合计** | — | **151.0** | — | **341** | **6** | **86 / 13 / 6** | — |

补充说明：

- `a5e417d1` 墙钟 582 分钟主要是链外等待（隔夜/长时间空闲），验证占比低，不代表其运行快。
- `a7ee7144`、`1f6d2629` 的两次 `verify.final` 均为第二轮全量重跑，已在 P0-1 说明。
- `d76b4161` 的 `relay-metrics` 统计“等人”45/57 分钟（79%）；`2ad8e96a` 63/78 分钟（81%），其 5 次 external blocker 均为测试修改触发的重新批准（见 P0-3）。

## 六、附录：复现与复核方法

单条链的等待/验证/评审/交接汇总可用插件自带脚本复现（在插件 package 目录下执行也可）：

```sh
node dsh-longtask-relay-1.13.1/package/scripts/relay-metrics.mjs <chainId 或前缀> --home "$HOME/.dsh/longtask-relay"
```

要按事件核对原始证据，读 `~/.dsh/longtask-relay/audit/<chainId>.jsonl`：

- `verify.baseline`：`detail.command`、`detail.features`、`detail.exitCode`、`detail.timedOut`、`detail.durationMs`。
- `verify.ran`：`detail.features` 与 `detail.runs[]`（每条命令的 `exitCode`、`durationMs`、`reused`、`reusedParts`、`head`）。
- `verify.final`：`detail.runs[]`，对比相邻两次 final 的 `durationMs` 可看是否重跑。
- `feature-review.started` / `feature-review.passed` / `feature-review.failed` / `feature-review.stale`（建议新增）：按 `detail.id` + `sessionId` 对齐算评审耗时与结论。
- `blocker.set` / `blocker.cleared`：`detail.action` 里写明是否因“重新批准 / 脚本 / 测试哈希变化”。
- `commands.approved`：`detail.approvals[]`，每条命令的 `uses`、`scripts`。

源码复核入口（均按函数名定位，不写行号）：

- 缓存与 baseline：`package/lib/engine-verify.js` → `verifyCacheKey`、`runCommands`、`baselineVerify`、`commandsOf`、`unapprovedNow`、`coverageCap`。
- 终验跨轮复用：`package/lib/engine.js` → `finishVerified`、`carriedPasses`、`checkpoint` 中的 text-only 处理。
- 评审与携带：`package/lib/engine-review.js` → `runFeatureReview`、`submitFeatureReview`、`carriedReviews`、`startReview`。
- 提示词：`package/lib/prompts.js` → `renderFeatureReviewPrompt`、`renderReviewPrompt`。
- 指纹/脚本解析/文本型命令判定：`package/lib/verify.js` → `completeContentFingerprint`、`contentFingerprint`、`scopedFingerprint`、`verifyScripts`、`executedPaths`、`textOnlyVerify`。
- 默认配置：`package/lib/config.js` → `verifyTimeoutSeconds`（900）、`verifyLanePerWorktree`（false）、`maxConcurrentSessions`（4）等。

## 七、落地顺序建议

1. 先做 P0-1、P0-2：纯性能与队列调度修复，不改验收口径，可在近期真实链上直接量出验证耗时下降。
2. P0-3 需要需求方在三种批准口径里选一个；若选 A，建议默认关闭、仅在显式勾选或缺省权限预设下启用，并在 `GATES-DESIGN.md` 记录安全边界变化。
3. P1-1、P1-2 是评审逻辑的小改动，质量收益直接，可与 P0 并行开发。
4. P1-3、P2-1 改变终审工作量或用户可见验收口径，建议先记录为 issue，等需求方确认后再排期。

## 八、落地记录（2026-12-23）

| 编号 | 状态 | 改动要点 | 回归用例（`package/test/smoke.mjs`） |
|---|---|---|---|
| P0-1 | 已实现 | `verifyCacheKey` 去掉真理源哈希；新增 `verifyCommandFingerprint` / `verifyScopeOf`（按所属功能、dependsOn 闭包、命令执行脚本 + 所有功能未认领文件 + ignored 文件计算指纹；根命令/无 files 回退全仓）；`runCommands` 用命令级指纹读写缓存 | `verify cache: scoped to feature files, survives truth writes and unrelated feature files, invalidates on shared or ignored changes` |
| P0-2 | 已实现 | 新增配置 `baselineTrialTimeoutSeconds`（默认 120）；feature 命令试跑前检查 `executedPaths`，输入文件未写好记 `verify.baseline-skipped` 不跑；trial 用短超时，`verifyFull` 计时仍用 `verifyTimeoutSeconds` | `baseline trial skips feature commands whose test is not written yet and uses the short trial timeout` |
| P0-3 | 已实现（显式选项，默认关） | seal 新增 `trustedCommands`；面板待批命令卡新增「信任所选命令到本链结束」勾选，`approveCommands(..., trust)` 写宿主侧封存与审计；被信任命令的脚本/测试改动不再作废批准；未勾选行为不变 | `explicit chain trust: a trusted command keeps its approval when its test changes; untrusted still asks again` |
| P1-1 | 已实现 | `runFeatureReview` 把上次 `feature-review.failed` / `disputed` 的 verdict、findings、时间传给 `renderFeatureReviewPrompt`，要求先核对旧 finding 再查回归 | `feature review re-review carries the previous findings and asks to check the fix first` + prompt 单测 |
| P1-2 | 已实现 | `submitFeatureReview` 收到 match 时用评审开始目录的 `reviewScopeCwd` 重算 `scopedFingerprint(feature.files)`，不一致记 `feature-review.stale`、丢弃结论并重新排队，不计失败轮次；注册会话时持久化 `reviewScopeCwd` | `feature review: a match submitted after a feature file changed during review is stale and re-reviewed, not recorded` |
| P1-3 | 已实现 | `carriedReviews` 增加条件：当前全仓 `codeFingerprint` 必须等于该功能评审记录里的 `code`，否则不携带、交终审逐条判断 | `final review carries a feature only while the whole workspace code is unchanged since its feature review` |
| P2-1 | 部分实现（待需求方确认口径） | `textOnlyVerify` 覆盖 `&&` 组合的纯文本读取命令；`detail.features[].verifyTextOnly` 暴露标记；验收卡片新增「只读文本验证」告警。**未**把 text-only 的 coverage 从 full 降为 smoke（会改变验收行为，需需求方确认） | `text-only verify: compound read-only checks are detected, a code-running part is not, and the detail exposes the flag` |

验证命令（在 `package` 目录下）：

```sh
node test/smoke.mjs && node test/client-boot.mjs && node test/hooks-render.mjs
```

2026-12-23 实跑结果：`smoke.mjs` 525/525 通过，`client-boot.mjs` 通过，`hooks-render.mjs` 通过。
