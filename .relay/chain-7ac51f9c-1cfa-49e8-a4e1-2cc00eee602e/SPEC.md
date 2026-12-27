# SPEC

## 目标
修复并优化长任务接力插件 `dsh-longtask-relay` 1.17.5 的审查发现。完整需求、位置、触发条件、修复建议和验收要求见主工作区文件：

`D:/project/project-AiWork/dsh-plugins/.tmp/review-fix-requirements.md`

（该文件在链工作区被 gitignore，但所有 worktree 组与评审均可按绝对路径读取。）

所有改动位于 `D:/project/project-AiWork/dsh-plugins/dsh-longtask-relay-1.17.5/package`。保持纯 JavaScript / ESM、无构建步骤、不新增运行时依赖、不修改其他插件或 profile、不 push。

## 交付物
- `features.json` 列出的 F01–F19 全部功能通过（每个功能有对应实现与新增 `test/unit/review-fXX-*.test.mjs` 回归测试）。
- 同步更新 `dsh-longtask-relay-1.17.5/package/README.md`、`docs/DETAIL.md` 与文档契约测试。
- 根 `verifyFull`（smoke + 全部 unit + client-boot + hooks-render）通过；插件独立评审通过；最终由人确认验收。
- 链完成后检查 `~/.dsh/longtask-relay/audit/<chainId>.jsonl` 与运行日志，发现的新问题继续修复并复验。

## 关键约束
- 不削弱既有门禁：H03 checkpoint 缓存不得用于收尾；carriedPasses 只在已提交且无变化时沿用；reviewer 只读；人工确认/命令审批语义不被绕过（本链由人确认无基线基线，命令审批设置已按用户要求关闭）。
- 兼容旧链旧数据（缺新字段时保守重跑/按旧语义读取，不崩溃）。
- 所有行为变化或无法完成的事项记入 `decisions.md`，并在交付说明列出。

## 分组与文件所有权（详见 PLAN.md 与 features.json 的 files）
- G1 引擎与门禁核心：F01–F06、F09（lib/engine*.js、verify.js、prompts.js、aftercare.js、inbox.js）。
- G2 集群/委托/合并复验：F07、F08、F10、F11（lib/engine-cluster.js、engine-delegation.js、engine-merge-check.js、worktree.js、dsh-tool-policy.js）。
- G3 通知/认领/锁/对外契约：F12–F15（notify*.js、feishu*.js、owner.js、locks.js、machine.js、push-state.js、secrets.js、remote.js、git.js、end-tree.js）。
- G4 面板与客户端：F16–F18（client.js、lib/engine-views.js）。
- Head：F19 文档与最终整合、验收、运行日志复查。

## 验收标准
每个功能的具体验收条目见 `features.json` 的 `acceptance` 字段与需求文件的「验收与交付要求」。任何功能若改变用户可见行为，必须同步提示词/文档/文案并在 `decisions.md` 记录裁定内容、理由与错了的代价。
