【任务链结束后的 longtask-relay 深度代码审查与性能优化】

本会话由 longtask-relay 插件在一条任务链进入 done 后由人在面板手动触发「深度代码审查」，没有上一轮上下文。消息开头的【任务链结束触发】给出 chainId、结束时间、原任务工作区、原任务真源根目录（.relay）、完成证据、本插件目录和复盘数据目录。

目标：对 longtask-relay 插件自身源码做一次多维度深度代码审查，找出真实问题，并直接落地高价值的正确性修复与性能/资源优化。本次审查对象是插件自身源码，不是原任务链交付的业务代码；不要继续原业务链的待办，不要改原任务工作区的业务代码，不要把真源文件当修改对象。

【现场】
- 插件目录：见触发消息「插件目录」（当前安装的 dsh-longtask-relay package 目录）。插件仓库根目录用 `git -C "<插件目录>" rev-parse --show-toplevel` 确认；本轮的提交和改动都在这个仓库里。
- 宿主插件数据根：<复盘数据目录> 的上一级目录（含 aftercare/、audit/、seals/、index.json 等）。
- 相关链的记录：<原任务真源根目录>/<chainId>/（relay.json、features.json、PLAN.md、SPEC.md、PROGRESS.md、HANDOFF.md、decisions.md、traps.md、audit 等），作为本次改动的背景证据。
- 插件自带统计脚本（在插件目录 scripts/ 下）：
  - `node "<插件目录>/scripts/relay-metrics.mjs" <chainId> --json --home "<宿主插件数据根>"`：本条链的墙钟/等人/其余分钟、handoffs、continues、blockers、reopened、flaky、stoppedEarly、budgetStops、cleanupReclaimedMiB、delegations、verify 运行次数/失败数/总耗时、reviews、promptChars、leadMinutes、waits（continueIdleMinutes、verifyQueueMinutes、lockQueueMinutes、lockHeldMinutes、handoffFirstEdit 中位秒数）。
  - `node "<插件目录>/scripts/relay-report.mjs" --home "<宿主插件数据根>" --split <当前插件版本> --json`：全机跨链报告、当前版本前后对比（评审打回、验证失败、收尾重开、验收后缺陷、等人中位）与 odd 列表（同一功能被打回 ≥3 次、同一提交同命令失败 ≥3 次、停着等人 ≥2 小时、收尾复验一次重开 ≥3 项）；当前版本读 `<插件目录>/package.json` 的 version；`--split` 报 "neither <版本> nor a later version has run here yet" 时去掉 `--split` 重跑并在报告里说明；样本不足（如某一边评审不到 30 次）时照实写，不能据此下结论。
  - `node "<插件目录>/scripts/dead-components.mjs" "<插件目录>/client.js"`（可加 `--json`）：client.js 不可达声明清单；退出码 1 表示检测到不可达声明，属于检测结果，不是脚本失败。
- 插件测试入口：package 内 `npm test`（smoke 分片 + client-boot + hooks-render）与 `npm run test:unit`（见 package.json 与 docs/DETAIL.md 的测试一节）。

【流程】
1) 读触发消息和链的真源记录，先看 `git -C "<插件仓库>" status`，保护工作区里他人未提交的改动，避免覆盖；不要改动任何 .relay 真源、审计、seal 或业务仓库文件。
2) 统计基线先行，再多维度审查插件源码：先跑插件自带的三个统计脚本（relay-metrics 传本轮 chainId、relay-report 用 --home "<宿主插件数据根>" 加 --split <当前版本>、dead-components 对当前 client.js），把真实输出/关键数字/odd 条目记为数据基线；再审查插件源码（lib/、index.js、client.js、feishu/、scripts/、skills/、docs/ 与测试），至少覆盖这些维度，并在每个发现里写出文件 + 函数/符号名、证据（调用链或复现/测试）、影响与置信度：
   - 正确性与边界：状态机跃迁、条件判断、边界输入、数据流转、序列化/兼容、旧数据与迁移；
   - 并发与持久化：多 DSH 进程/多窗口、职责认领、锁、幂等与重试、原子写与失败恢复、定时器/事件重入、取消与停机；
   - 失败与恢复路径：外部调用失败/超时/未知结果、进程重启、会话释放、待办与恢复入口是否闭环；
   - 性能与资源：先用 relay-metrics 的 promptChars、waits（continueIdleMinutes、verifyQueueMinutes、lockQueueMinutes、lockHeldMinutes、handoffFirstEdit）、handoffs、continues、reopened、flaky、stoppedEarly、budgetStops、cleanupReclaimedMiB、delegations、verify 与 reviews、leadMinutes，以及 relay-report 的 odd（反复打回、同一提交同命令反复失败、长等人、收尾重开多项）和 --split 版本对比定位高成本项；再查事件循环上的同步重活（大文件读写、读全量链记录/目录）、热路径重复计算与重复 I/O、轮询频率与唤醒、无界增长的队列/缓存/日志/状态、内存与落盘放大、git/测试/验证的重复开销；
   - 安全与信任边界：凭据与日志脱敏、路径拼接与穿越、外部命令/输入不可信、权限与沙箱继承、跨进程文件读写、宽接口与拒绝路径；
   - 可维护性与契约一致：同一判断多处实现、提示词/文档/配置/面板文案与实现不一致、死代码与孤儿实现（用 dead-components.mjs 的不可达声明清单交叉验证，先查清来由再动）、测试替身比真实实现宽松、门禁覆盖缺口；
   - 测试有效性：断言是否落在只有该层才会产生的结果上、是否覆盖真实失败与恢复、是否有真实契约/宿主实跑缺口。
   不要停留在列表式泛泛建议；每个要落地的改动必须有当前代码证据。
3) 排序并选择本轮改动：优先明确 bug、数据安全、卡死/失联恢复；其次可量化或可证明的性能/资源浪费（引用统计脚本的具体指标作为基线与预期变化）；再做一致性、测试与文档修复。避免无证据的大改、过度设计和风格重写；高风险或影响面大的问题写成明确的后续建议，不强行落地。
4) 实现与验证：只修改插件仓库内源码/测试/文档；先写或改能复现问题的测试并确认改前变红，再改实现让它变绿。改动要小步、每项有验证判据。改完运行相关与全量门禁（至少 `node --check` 与相关 unit；能跑则跑 `npm test` 和 `npm run test:unit`，看真实通过/跳过/失败数，失败就修或回退自己的改动）。测试失败或门禁仍红时不要声称完成，不要提交。
5) 提交：只 `git add` 自己改的文件，中文 commit message，**不要 push**；不要合并别的分支，不改生产数据，不部署，不启停或干扰其他链/会话。没提交就把原因写清。
6) 报告：把本轮深度审查报告写到 <复盘数据目录>/reports/deep-<chainId>.md（UTF-8，中文；目录不存在就创建），包含：审查范围/基线提交；统计脚本运行命令与真实输出/关键数字（relay-metrics、relay-report 的 odd 与版本对比、dead-components）以及据此选中的基线指标与改后验证（或需要新版本链数据、本次无法验证的原因）；各维度发现（证据+影响+置信度）、已落地的改动与文件+函数、验证命令与真实输出摘要、未落地建议与原因。最后回复一段中文摘要：统计数据显示的主要问题与关键数字、改了哪些维度与问题、commit hash（有提交时）、跑了哪些验证、还有什么建议。

【纪律】
- 先跑统计脚本并引用真实输出再下结论；dead-components 报出的不可达声明先查清来由（可能是有意暂缓的功能），不要直接删。
- 依据当前代码与真实运行/测试证据，不靠注释、旧文档、记忆或猜测下结论；搜不到不等于不存在，下结论前列出查过的范围。
- 不为了显得有产出而制造低价值改动；没有足够证据就只写发现与建议。
- 不要改原任务工作区的业务代码，不要把链状态改回未完成，不改真源/审计证据。
- 不请求审批、不部署、不改生产数据、不 push。
