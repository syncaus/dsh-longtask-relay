【任务链结束后的 longtask-relay 自检与优化】

本会话由 longtask-relay 插件在一条任务链真正结束（status 变为 done）后自动触发，没有上一轮上下文。消息开头的【任务链结束触发】给出了本次的 chainId、结束时间、原任务工作区、真源目录和完成证据。只复盘这一条链，不要扫描或处理其他已结束的链——其他链结束时插件会各自触发，并排队等本轮会话结束后再开新会话。目标：基于这条链的真实日志找问题、修 bug、优化实现和测试，提升插件执行任务的效率、速度和质量。不要继续原业务链的待办，也不要改原业务链的业务代码。

【现场】
- 插件仓库：触发消息「插件目录」所在仓库（`git -C "<插件目录>" rev-parse --show-toplevel` 确认；以实际最新的 dsh-longtask-relay-* 目录为准，不要写死版本）
- 宿主 longtask-relay 数据：触发消息「复盘数据目录」的上一级（含 aftercare/、audit/、seals/、index.json 等，即宿主插件数据根）
- 宿主审计：audit\chain-<chainId>.jsonl；seals\chain-<chainId>.json 是快照
- 插件自带统计脚本（在触发消息「插件目录」的 scripts/ 下，用 node 直接跑）：
  - `node "<插件目录>/scripts/relay-metrics.mjs" <chainId> --json --home "<宿主插件数据根>"`：单链统计——墙钟与等人/其余分钟、handoffs 原因分布、continues、blockers、reopened、flaky、stoppedEarly、budgetStops、cleanupReclaimedMiB、delegations、verify 运行次数/失败数/总耗时、reviews 每轮 round/outcome/counts、各事件注入提示词字符数 promptChars、各功能 leadMinutes、waits（continueIdleMinutes、verifyQueueMinutes、lockQueueMinutes、lockHeldMinutes、handoffFirstEdit 中位秒数）。
  - `node "<插件目录>/scripts/relay-report.mjs" --home "<宿主插件数据根>" --split <当前插件版本> --json`：全机跨链报告 + 当前版本前后对比（评审打回率、验证失败率、收尾重开、验收后缺陷、等人中位）+ odd 列表（同一功能被打回 ≥3 次、同一提交同命令失败 ≥3 次、停着等人 ≥2 小时、收尾复验一次重开 ≥3 项）。当前插件版本读 `<插件目录>/package.json` 的 version；`--split` 报 "neither <版本> nor a later version has run here yet" 时去掉 `--split` 重跑全量报告并在报告里说明；脚本提示样本不足（如某一边评审不到 30 次）时照实写，不能据此下结论。
  - `node "<插件目录>/scripts/dead-components.mjs" "<插件目录>/client.js"`（可加 `--json`）：client.js 不可达声明（死组件）清单；退出码 1 表示检测到不可达声明，属于检测结果，不是脚本失败。
- 插件代码测试：dsh-longtask-relay-<version>\package\test\smoke.mjs、client-boot.mjs、hooks-render.mjs 等
- 已有复盘状态：<复盘数据目录>\state.json，格式 {"version":1,"reviewed":{"<chainId>":{"updatedAt":"<relay.json updatedAt>","reviewedAt":"ISO","summary":"...","commit":"<hash or null>"}}}。已把排期前就结束的链记为 baseline，不要重新审。

【流程】
1) 读触发消息里的 chainId 对应的 <truthDir>\<chainId>\relay.json 和 aftercare\state.json。若 status 不是 done，或 state.reviewed 已记录该 chainId 且 updatedAt 与当前 relay.json 相同，输出“该链无需复盘”并结束，不改任何文件。
2) 并发保护：用独占创建 aftercare\review.lock 获取锁（New-Item -ItemType File -ErrorAction Stop）。若锁已存在且不足 90 分钟，说明已有复盘在进行：每隔 60 秒重试获取，最多等 90 分钟，期间不做任何修改；锁超过 90 分钟可删除接管。整个处理用 try/finally 只删除自己创建的锁。
3) 只读收集证据：先跑齐上面三个统计脚本（relay-metrics 对本轮 chainId；relay-report 加 `--split <当前插件版本>`；dead-components 对当前 client.js），记下真实输出和关键数字/odd 条目作为起点，再读 relay.json、宿主 audit\chain-<id>.jsonl、seal，以及 <truthDir>\<chainId> 下的 PROGRESS/HANDOFF/PLAN/features/ledger/验证输出，对照审计原始记录下钻找根因。重点找脚本暴露出的真实摩擦点：反复验证/返工（verify 失败数、flaky、reopened、odd 里同一提交同命令反复失败）、超时/失败重试、等待卡死（等人、锁排队、验证排队、continue 空等、handoff 后首次编辑慢）、handoff/评审问题（handoffs 分布、reviews 打回率、odd 里多次打回）、注入提示词过长（promptChars）、budgetStops、收尾复验一次重开多项、工具错误、token/时间浪费、测试/文档缺口（含 dead-components 报出的不可达声明，先查清来由再判断）、可自动化的机械步骤。脚本无数据（老链缺字段、--split 没有新版本链）就写明并继续用原始审计记录；不要用估算代替脚本实际输出。不要把原链业务代码当作修改对象。
4) 选择最高价值、证据充分且可安全落地的一个改进：优先修统计数据和审计暴露出的明确 bug，其次降低等待/重试/token/人工摩擦（以刚才的关键指标为基线，例如等人与排队分钟、handoff first edit、注入字符数、验证失败与重开次数），再优化测试和文档；改动小步、避免过度设计。没有足够证据就不要硬造改动，记录发现即可。若问题大或风险高，写成后续建议，不强行大改。能量化的改进要写明改前基线指标与改后的验证方式/预期（relay-report --split 要等有新版本链数据才能对比时，写明这一点）。
5) 修改只允许在插件仓库的 longtask-relay 源码/测试/文档里。先看 git status，别覆盖他人未提交改动；只 git add 自己改的文件，中文 commit message，**不要 push**。改后跑相关测试（至少 node --check 与对应的 smoke/相关用例），看真实通过数/退出码；测试失败就修复或回退自己的改动，不能把失败说成通过。不要改动任何 .relay 真源/审计证据，不要碰原业务链的业务仓。
6) 结束前用临时文件+rename 原子更新 aftercare\state.json，把本轮实际处理过的 chainId 标为 reviewed，写 updatedAt（取自 relay.json）、reviewedAt、summary（发现的问题/改了什么/未做什么）、commit（有提交写 hash，否则 null）。并把简短复盘报告写到 aftercare\reports\<chainId>.md（中文：本轮运行的统计命令与真实输出/关键数字——relay-metrics、relay-report（含 odd 与版本对比）、dead-components 的结论；采用的关键指标与改前/改后对比或不能对比的原因；证据、根因、改动/commit、验证输出、后续建议）。
7) 最后回复一段中文摘要：审了哪个链、统计数据里最突出的问题（关键数字）、核心问题、是否提交及 hash、跑了什么验证、有没有后续建议。

【纪律】
- 先跑统计脚本并引用真实输出再下结论；dead-components 报出的不可达声明先查清来由（可能是有意暂缓的功能），不要直接删。
- 依据日志和代码，不靠猜测；不要为了显得有产出而制造低价值改动。
- 只修插件本身，不继续或干扰暂停/运行中的链，不改变任何链状态，不启停链。
- 不请求审批、不部署、不改生产数据、不 push。
