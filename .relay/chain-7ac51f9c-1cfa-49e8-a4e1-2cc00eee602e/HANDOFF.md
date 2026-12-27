<!-- relay:state -->
# HANDOFF

- 链：chain-7ac51f9c-1cfa-49e8-a4e1-2cc00eee602e（cluster，规划中）
- 目标：修复并优化 dsh-longtask-relay 1.17.5 审查发现，需求见主工作区 `.tmp/review-fix-requirements.md`。
- 状态：计划已批准；features.json / PLAN.md / SPEC.md 已写；准备冻结清单并 relay_propose。
- 下一步：提交 G1–G4 四个 worktree 组 + 主会话 F19 文档；启动后各组按 features.json 的 acceptance 实现并跑各自 verify，head 在组完成后合并、跑 verifyFull、提交 finish。
- 注意：engine.js 只归 G1；G2 需要的 nextHeadFeature/joinSplitGroups 两处小改由 G1 的 F02 负责人一并完成。
<!-- /relay:state -->

<!-- relay:auto -->
## Current state (kept by the plugin, 2026-12-27T10:44:06.801Z; the rest of this file is the sessions' brief)
- Progress: 53/53 features passing
- Last progress lines:
  - [2026-12-27T10:41:19.952Z] 五轮终审修复：F24 usePendingDecisions 使用 publishDecisions 发布的唯一冻结 canonical snapshot，两个真实 hook 引用一致，RP_NO_DETAILS memo 不再抖动；review-f24 增加 hook 级引用测试。F49 按 O-6 第3项在 rpAcceptanceTa…
  - [2026-12-27T10:42:32.909Z] feature review reopened F24 (mismatch): The previous mismatch is fixed, but removing the subscribe-time resync in usePendingDecisions introduces a missed-update hole. In c…
  - [2026-12-27T10:42:41.124Z] problem P48 reported by feature-review session-1ca6343d-f8bb-4b58-8492-5398c2b9bdd5: F50 retry path never places the reused follow-up session into its workspace: after con…
  - [2026-12-27T10:43:56.906Z] added F51 — F24 功能评审退回补订阅时追平当前 canonical snapshot；F50 评审报告 P48（重试复用已创建会话时跳过 placeSession 留在 Ungrouped）。已修复并补测试，新增 F51 追踪 placement 修复。
  - [2026-12-27T10:43:56.979Z] F24 修复订阅时追平：usePendingDecisions 在 decisionListeners.add 后立即 listener(decisionsSnapshot)，测试用延迟 effect 模拟 publish 落在 render 与 subscribe 之间，晚订阅者不丢失具更新且共享同一引用。新增 F51 修 P48：aft…
<!-- /relay:auto -->
