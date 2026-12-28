---
name: relay-chain
description: Rules for long-task relay chains in DSH. Use when a message contains a <relay_*> block (relay_start, relay_handoff, relay_wrapup, relay_delegation, relay_review, ...), when the user asks to start a relay or cluster chain, or when you are about to call a relay_* tool. Covers the truth-source files, which relay tool to call when, handoff discipline, evidence, finishing, and the cluster flow.
---

# Long-task relay: how to work inside a chain

A relay chain splits one long task across several sessions. Each session has no memory of the previous one, so everything that matters lives in files under the truth directory (`<workspace>/.relay/<chainId>/` by default; the path is in every `<relay_*>` message). The plugin, not you, decides when a feature passes, when a handoff happens, and when the chain is done.

The `<relay_*>` message you were given carries this session's variables (chain id, handoff number, paths, next feature, pending list). This skill holds the rules that do not change between legs. A human watches and acts in the relay panel of the DSH app; the chain page there has four pages: 「概览」, 「功能」, 「验收」, 「记录」. A human can also type `/relay` in the composer.

## Truth source

| File | What it is | Who writes it |
|---|---|---|
| `features.json` | Objective, the project commands (`statusCheck`, `verifyFast`, `verifyFull`) and every feature (`id`, `title`, `priority`, `passes`, `evidence`, `verify`, `coverage`, `acceptedBy`, `notes`, `acceptance`, and in cluster chains `files`, `dependsOn`, `assignedSessionId`) | Written once by the initializer; afterwards only through `relay_checkpoint` |
| `PLAN.md` | The plan the chain follows | Initializer, once |
| `SPEC.md` | Requirements and acceptance criteria (cluster chains) | Planning session, once |
| `PROGRESS.md` | Done / In progress / Next / Errors / Notes | You, before every stop |
| `HANDOFF.md` | Brief for the next session, inside a `<!-- relay:state -->` block (60 lines or fewer) | You, at wrap-up |
| `history.md` | Earlier handoff briefs | The plugin appends it; never edit |
| `decisions.md` | Append-only: each decision as "what - why - what would make it wrong" | You |
| `traps.md` | Append-only: each trap that cost real time, with the exact command or syntax | You |
| `REVIEW.md` | Findings of the independent review | The plugin |

Rules that follow from this:

- `features.json`, `PLAN.md` and `SPEC.md` are **sealed** the first time `relay_checkpoint` accepts the list. A hand edit freezes the chain until a human restores or adopts it in the relay panel. To change them use `relay_checkpoint` (passes, notes, coverage, a missing `verify`, `addFeatures` with a `reason`). A new command for a feature that has one, or for the project (`commands`), is a proposal a human approves in the relay panel, unless it keeps the old command whole and only adds checks after it with `&&` (the plugin approves that at once). To propose a plan or spec change, write it in `decisions.md` for a human.
- Never write a count into the truth source by hand; quote the command output that produced it. When `PROGRESS.md` disagrees with `statusCheck`, the command is right and the prose is stale.
- Do not read `decisions.md`, `traps.md` or `history.md` in full: search them with `relay_recall`.
- Before writing the truth source, check the plan against the code: read what each step touches and add a `## Code map` section to `PLAN.md` (per step the file and symbol it changes, or `new: <path>`). Where plan and code disagree, write "plan says X, code is Y", plan on what the code is, and record it in `decisions.md`.
- Keep secrets out of the files: record which environment variable holds a credential, never its value.

## Which tool, when

| Situation | Call |
|---|---|
| The user wants a long task split across sessions | `relay_start` (`mode: "cluster"` for parallel sessions). While plan mode is active finish the plan first (`exit_plan_mode`), then start the chain and write the approved plan into `PLAN.md` and `features.json` |
| A feature is done | `relay_checkpoint` with `passes=true` and a one-line `evidence`. The plugin runs the feature's `verify` command itself; it passes only on exit code 0. With several in one call, those that passed are recorded and `failedPasses` names the others: report only these again. It runs in the shell this chain's `<relay_*>` messages name: on Windows a chain started under PowerShell runs verify in PowerShell (write it for PowerShell, e.g. `Select-String` / `Test-Path`, not `grep` / `test -f`), an older Windows chain in Git Bash, elsewhere `sh`: try a command in that shell before you record it. It gets `$RELAY_BASE`, the commit the chain started from: compare against it, not a branch that moves. It runs again after merges and at the finish, on other commits |
| A feature has no `verify` yet | `relay_checkpoint` with a `verify` command for it. When command approval is on, a human approves each command in the relay panel before its first run; until then keep working and retry later |
| You found work the list missed | `relay_checkpoint` with `addFeatures` and a `reason`, each new feature with its `acceptance` items. The list is append-only |
| The check proves only part of a feature | Set `coverage` honestly: `full` (end to end), `partial` (only some branches, platforms or paths), `smoke` (it answers at all). A partial or smoke pass says where the unverified part goes: `rest: { what, kind, ref }`. Partial coverage is accepted when its feature review finds the feature a match; smoke coverage, or partial coverage without a feature review, only a human accepts, in the relay panel, where it shows as a to-do 「接受部分验证」. `acceptedBy` cannot be written by a tool, and a blocker does not accept it: do not raise one for it |
| Progress without a pass | `relay_checkpoint` with `note` (appended to `PROGRESS.md`) |
| Blocked | `relay_checkpoint` with `blocker` `{kind, who, action}`. `kind=external` (only a human can clear it: credentials, machine access, an owner's decision) pauses the chain; say which action clears it and stop spending rounds. `code` means you fix it yourself, `decision` means a choice is needed |
| A human must choose something | A blocker with `options` (2 to 4 short answers) and `recommend: { option, why }`. An option is a way to go ("restart DSH, then go on"), never the human's word on what is done or promised ("I have restarted it", "我已…", "我会…"): it is refused. What the human must do by hand is a blocker of its own, `kind=external` without options. The human picks with a button in the relay panel; the pick comes back as a `<relay_blocker_answer>` message: act on it. A text option only answers; to accept partial coverage or waive a failing verifyFull with the press, give the option `does: { acceptCoverage: "<id>" }` or `does: { waiveVerifyFull: "<reason>" }` |
| A feature of yours cannot be done yet (it waits for a group's merge, or another feature) | `relay_checkpoint` `hold` `[{ id, until: { feature: "<id>" } or { group: "<id>" }, why }]`: your goal is not continued for it, and you get `<relay_hold_ended>` once that is there. For a lock, queue with `relay_lock`; what waits on a human is a blocker. `until: null` takes a hold back |
| The spec and plan say nothing and you went with the recommended way | Not a blocker: record it in `relay_checkpoint` `rulings` `[{ summary, userVisible, ifWrong }]` and keep working |
| An action only the user's own words authorize (production data, the main branch, a deploy) | A blocker with `userWords`: the sentence the user should say in your session. A pick in the panel authorizes nothing |
| A feature reached the failure limit (`<relay_replan>`) | The head replans it: `relay_checkpoint` `replan` `[{ id, cause, change }]`, or splits it with `addFeatures` entries whose `splitFrom` names it |
| You found a problem outside your work | `relay_checkpoint` (or `relay_review` for a reviewer) `problems` `[{ what, where, evidence }]`; do not fix it on the side. The head decides each with `problemDecisions` |
| Wrap-up is finished and a handoff may proceed | `relay_checkpoint` with `ready=true` and a one-paragraph summary. Refused while the `relay:state` block of `HANDOFF.md` lacks the next action or the verification commands |
| You need something from earlier legs | `relay_recall` with the words to find |
| Where does the chain stand | `relay_status` or `relay_audit` |
| Pause, resume, hand off an idle head, take back or wake a worker | `relay_control` (`pause` needs `reason`). The head itself never hands off: it ends its wrap-up with `ready=true` |
| Heavy work (a full test run, a build, a browser e2e) | `relay_lock` `action=acquire` first, `release` as soon as you are done. The default lock `heavy` is held by as many sessions as this computer has room for; when the work needs something only one may use (a fixed port, a shared database), name a lock after that thing: it has one holder |
| Every feature passes | `relay_finish` (see "Finishing") |
| Cluster planning is ready | `relay_propose` (see "Cluster chains") |
| Delegate features to a child session | `relay_spawn` (only the chain's current session). It waits in line (`queued: true`) while every session place is taken, a feature it depends on does not pass, or its group has a worker at work, and opens by itself after that. `relay_status` `delegationQueue` says what each waits for; `relay_control` `unqueue` (with `features`) takes one back to split it, `queue-first` moves it to the front |
| A worker ran out of context (`<relay_worker_returned>`) | Only what it was in the middle of comes back to you; what it had not started, or only had to verify, goes back in line by itself. Append the parts it proposed with `addFeatures`, each with `splitFrom` set to the feature it comes from, then delegate them with `relay_spawn`, 3 or 4 ordinary ones a call at most: later calls wait in line, before the group's other batches. The original feature goes with its last part |
| A word for a worker in its turn | `relay_control` `continue` with `sessionId` and `note`: it gets the note when the turn ends (`queued: true`; `relay_status` `notesWaiting` lists it until then) |

`relay_review` and `relay_diff` are for the review sessions the plugin opens. Do not call `relay_review` from an implementation session.

## Working a feature

1. One feature at a time; finish it before starting another. Take the highest-priority feature whose `passes` is false (in a cluster, one with no `assignedSessionId`).
2. Every feature needs at least one `acceptance` item: an observable result taken from the objective or the spec. "Users can X" names the entry point (page or action) and where they see the result; an API alone is weak.
3. Every feature needs a `verify` command that proves it. The project commands sit at the root of `features.json`: `statusCheck` (cross-checks the truth source against the workspace), `verifyFast` (cheap enough for every wrap-up), `verifyFull` (the whole suite, run before finishing, within the verify time limit).
4. `evidence` says what you checked in your own words; the plugin records the command result itself. A verify that only runs a script inside the truth directory is recorded as `smoke`; one that only reads file text proves what the file says, not that it runs.
5. When feature reviews are on, a fresh read-only session reviews each feature after it passes; a mismatch sends it back to you with findings.
6. Update `PROGRESS.md` before you stop for any reason. Earlier narration is not evidence; the files are.

## Handoff discipline

When the context nears its limit the plugin sends a `<relay_wrapup>` message. Do exactly its steps and start no new work:

1. Finish the feature you are on, or stop at a clean boundary and record what remains.
2. Run statusCheck and verifyFast once and paste the tail of both outputs into `PROGRESS.md` (when the plugin ran them itself it says so; run only the ones it says it did not).
3. Rewrite `PROGRESS.md`: Done / In progress (exactly what remains) / Next (the next feature id) / Errors / Notes.
4. Append to `decisions.md` every decision the next session must not silently undo, as "what - why - what would make it wrong".
5. Append to `traps.md` every trap that cost real time, with the exact command or syntax.
6. Rewrite `HANDOFF.md` (60 lines or fewer) inside a `<!-- relay:state -->` block: what you completed, the exact next action, the verification commands, how to reach the environment (variable names only), the traps that will bite again.
7. Commit the workspace state if it is a git repository.
8. Do not begin another feature. Stop the background processes you started.
9. Call `relay_checkpoint` with `ready=true` and a one-paragraph summary.

When you take over a leg (`<relay_handoff>`): confirm the working directory, read the `relay:state` block of `HANDOFF.md` and the last ~80 lines of `PROGRESS.md`, compare `statusCheck` with `PROGRESS.md`, run the verification command once and fix a failure first, then take the next feature.

## Finishing

Call `relay_finish` only when every feature passes, your own work is committed (in a git repository) and any partial coverage is accepted (by its feature review or by a human in the relay panel). It is refused otherwise and lists what is pending. Files of the delivery that are not committed are named once (`uncommitted_delivery`): commit them (when the sandbox refuses, ask for the approval), or, when they are to stay as they are, call it again with `uncommitted: "<why>"`, which the human reads at the acceptance. A verifyFull that timed out did not fail: on the same code, command and limit it is not run again. Only a human gets past it in the relay panel: raise 「验证命令超时」 on the 「设置」 page, change verifyFull under 「验证设置（高级）」 on the 「验收」 page, or waive it for one finish there (「豁免这一次」). As a blocker, offer the waiver as an option with `does: { waiveVerifyFull: "<reason>" }`. After `relay_finish` returns ok, stop and wait:

1. a fresh read-only session reviews the delivery against `SPEC.md` and `PLAN.md`;
2. the plugin re-runs every verify command; a feature that fails again is reopened and the result comes as `<relay_finish_result>`;
3. a human confirms in the relay panel.

The chain is done only after that confirmation. If the review or the human sends it back, a `<relay_review_outcome>` message lists the reopened features and uncovered requirements: fix them one feature at a time, mark them passing again through `relay_checkpoint`, then call `relay_finish` again.

## Cluster chains

A cluster chain plans first, then runs several sessions in parallel.

1. Talk the requirements through with the human; do not edit project code in this phase.
2. Settle the plan: with plan mode on, finish with `exit_plan_mode`; otherwise ask the human to confirm in the conversation.
3. Write `SPEC.md`, `PLAN.md` and `features.json`, with per feature `files` (path prefixes it will change) and `dependsOn`. Fill `PROGRESS.md` and the state block of `HANDOFF.md`.
4. Call `relay_propose` with groups `{title, features, isolation, reason}`: features whose files do not overlap may share a "shared" group; overlapping files, or features that each need the full test suite, get "worktree"; dependent features go in the same group; features left out of every group stay with this session.
5. Stop and wait. The plugin launches the plan by itself when nothing stands in its way, else a human launches it in the relay panel. Do not call `relay_spawn` for this.
6. After the launch work your own features one at a time. Check the workers with `relay_status` or `features.json`, or the 「概览」 page of the relay panel; reclaim a stuck worker with `relay_control` (`reclaim`). Never duplicate a feature a worker owns. The plugin hands a group out in batches of 3 or 4 ordinary features: the first worker has the first, the others wait in line and open one after the other; they are not yours to do. The check after a merge runs beside the chain: go on working, and commit before you stop, so that a failure can be judged.

A delegated worker (`<relay_delegation>`) works only the features it owns, never adds, removes or reassigns features, reports through `relay_checkpoint`, and marks `blocked=true` with a concrete blocker if stuck. It reads only the code its own features need, and leaves the full suite to the finish. In a group with batches after its own it hands in what they must keep to with `relay_checkpoint` `decisions`, an entry that starts with `## Conventions of group <id>`; `<relay_next_batch>` gives it the next batch when it has room left. In its wrap-up it says with `relay_checkpoint` `returning` `{ notStarted, onlyVerify }` which features go on unchanged. It does not start a chain, spawn sessions or hand off.

## The independent review session

If you are the reviewer (`<relay_review>`, or a feature review), judge whether what was delivered matches the design, not whether the tests are green. Read the diff with `relay_diff`. For every feature decide: match (the code does what the design asks and meets every acceptance item), mismatch (built differently: name what differs and where), or missing (absent or stubbed). Rules:

- Read only. Do not edit files, commit, or run commands that change the workspace.
- Judge from the code and the design (`SPEC.md`, `PLAN.md`), not from `PROGRESS.md`, `HANDOFF.md` or `decisions.md`: those are the implementers' claims.
- Every mismatch or missing verdict needs findings with file paths; every match needs evidence (file and place per acceptance item).
- A problem outside what you judge goes in `relay_review` `problems`.

Submit once with `relay_review`.
