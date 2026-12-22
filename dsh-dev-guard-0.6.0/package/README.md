# dev-guard（DSH 版）

跨项目的操作纪律插件，DeepSeek Harness（DSH）Host 插件。模型每次调用 `bash` / `pwsh` 工具前，插件按规则表检查命令文本，命中踩过坑的写法就拒绝，并告诉模型为什么、应该怎么改。装一次，所有项目生效。

规则表基于上游 [syncaus/dev-guard](https://github.com/syncaus/dev-guard) 0.6.0（连同出处），按 DSH / DeepSeek 的命令习惯调整；worktree-junction 因要读磁盘 `.git`，单独在 `lib/worktree-link.js`。

## 规则

规则表在 `lib/rules.js`，每条都带出处（哪条规则、哪次事故）。当前包含：

| id | 拦什么 |
|---|---|
| push-pipe | `git push` 后接管道（吞掉退出码，推送失败后续命令照跑）；带 `set -o pipefail` 放行；管道后用 `;` 接的最后一条命令只报 `${PIPESTATUS[0]}` 也放行；引号里的 `git push`（如 grep 模式）不算 |
| add-all | 不带明确路径的 `git add -A` / `git add .` / `--all`（`git add -A -- <文件>` 带明确路径参数时放行） |
| no-verify | `--no-verify` 跳过 git 钩子（`--no-verify-xxx` 这类别的参数不算） |
| checkout-dir | 对目录做 `git checkout` / `git restore`（`.`、以 `/` 结尾的路径） |
| rerun-full | `gh run rerun` 不带 `--failed` / `--job`（整轮重跑浪费 CI 额度） |
| bare-python | Windows 上 `python` 是应用商店占位程序时，Git Bash 里裸用 `python` |
| exit-after-pipe | `cmd \| tail; echo $?`（拿到的是 tail 的退出码）；用 `${PIPESTATUS[0]}` 或 pipefail 放行；管道最后一段不是过滤命令（`printf x \| sh hook.sh; echo $?`）也放行 |
| ps-text-write-bash | Windows 的 Git Bash 里经 `powershell`（Windows PowerShell 5.1）用 `Set-Content` / `Add-Content` / `Out-File` 写文件（中文 UTF-8 文件会被按 ANSI/GBK 写坏）；DSH 的 `pwsh` 7 默认 UTF-8，不拦 |
| psql-c-cjk | Windows 上本机 `psql -c` 带中文（写进库的是 `?`）；psql 在 `ssh "…"` 的引号参数里（远端执行）放行 |
| heredoc-backslash | Windows Git Bash 里不带引号的 heredoc（`<<EOF`）正文含 `\\`（被压成 `\`）；`<<'EOF'` 经实测不改写，放行 |
| heredoc-too-long | Windows 上超过约 8KB 的 heredoc（命令行被截断） |
| remote-pgrep-f | 经 ssh 在远端 `pgrep -f` / `pkill -f`（匹配到 ssh 自己的命令行） |
| docker-exec-no-i | `docker exec` 不带 `-i` 却喂 heredoc / 管道（输入被静默吞掉） |
| git-archive-crlf | Windows 上 `git archive` 不关 `core.autocrlf`（脚本带 CRLF 到 Linux 跑不了）；本地 `\| tar -x` 解包检查放行 |
| rebase-then-push | 变基与推送之间用分号（变基冲突停在中途也照推） |
| if-cond-pipe | `if` / `while` 条件里 git 命令接管道（判的是 tail 的退出码） |
| push-then-continue | 推送后用分号接推另一个远端 / 释放认领 / 删 worktree / 删分支 |
| reset-hard-undo | `git reset --hard HEAD~N` 撤提交（连带清掉未提交的改动） |
| closing-keyword-negated | 提交说明写 `Fixes #N` 又写「不关」（GitHub 照样关单） |
| remote-compose-up | 经 ssh 在服务器上 `docker compose up` 不带 `--no-deps`（沿依赖重建数据库等） |
| dq-backtick | `node -e "…"` / `python -c "…"` / `git commit -m "…"` 的双引号里有反引号（被当命令替换） |
| quotepath-pipe | `git diff --name-only` 等交给 `while read` / `xargs` 不关 `core.quotepath`（中文路径被转义） |
| msys-ref-path | Windows Git Bash 里 `git show origin/main:路径` 不带 `MSYS_NO_PATHCONV=1` |
| py-stdin-cjk | `python - <<EOF` 正文含中文，且会话开始时实测本机 python 从标准输入读脚本不按 UTF-8 解码（锚点失配）；实测按 UTF-8 解码的机器不启用 |
| git-ssh-command-empty | `GIT_SSH_COMMAND=` 空赋值（git 报 `cannot spawn`，pull / push 不执行） |
| mklink-relative | `cmd /c "mklink /J …"` 的目标写相对路径（按当前目录解析，写错也报成功，建出坏链接）；链接用相对路径、`/D` 不拦 |
| worktree-junction | 在 git worktree 里建指向外面的 junction（`mklink /J`、`New-Item -ItemType Junction`）：`git worktree remove` 会顺着它把目标目录里的文件删光 |
| bg-full-test | 接力链项目（当前目录下有 `.relay`）里用 `run_in_background` 跑不带文件、不分片的全量测试：交接后结果只通知已退役的旧会话，新链头拿不到 |
| read-credential-file | 用 cat / head / Get-Content 等读出口令、AK/SK、私钥文件的内容（只按路径引用，`ssh -i key.pem` 不拦） |

拒绝信息形如 `dev-guard [add-all]：…`，模型看到的是 `Error: dev-guard [add-all]：…`。按 id 在规则表里查出处。

匹配前先剥掉正文：Bash 工具剥 heredoc（`<<'EOF'` 到结束标记之间），PowerShell 工具剥 here-string 正文（`@'…'@` / `@"…"@`）。写进文档、提交说明的字样不会误拦；规则字段 `scope: 'full'` 表示这条本来就要看正文（heredoc-backslash、heredoc-too-long、py-stdin-cjk、closing-keyword-negated），默认只看命令；`scope: 'unquoted'` 再清空引号里的数据和注释，ssh / `bash -c` / `eval` 的引号参数和 `"$(…)"` 照留（push-pipe、exit-after-pipe、if-cond-pipe、no-verify、rerun-full、docker-exec-no-i、rebase-then-push、push-then-continue、reset-hard-undo、git-archive-crlf、bg-full-test）。PowerShell 工具按 PowerShell 的引号规则剥离：双引号里反引号是转义符（含行尾续行）、单引号里 `''` 是一个字面单引号，只有 `$(…)` 这类会执行的部分保留。提交说明、SQL、grep 模式里的字样因此不会误拦；要看引号里数据的规则（psql-c-cjk、dq-backtick、git-ssh-command-empty 等）仍看原文。

## 在 DSH 里的适配

- 规则表内部的工具名沿用上游的 `Bash` / `PowerShell`，`index.js` 把 DSH 模型可见的 `bash` / `pwsh` 工具映射过去。持久化变体 `dsh-tool-bash-persistent` / `dsh-tool-pwsh-persistent` 注册的工具名同样是 `bash` / `pwsh`，一并受管。
- 拒绝通过 `ctx.tools.guard()` 注册：它在 `tools/pre-execute` 策略之后评估，是单调拒绝，别的插件无法再把被拦命令放行；它只拦调用，不改变工具 schema 或其他插件的提示词。
- 前提条件在插件加载时算好：`windows` 看 Host 进程平台；`python-is-store-stub` 在本机 Windows 上跑 `where python`，第一项是 `WindowsApps` 占位程序才启用；`py-stdin-not-utf8` 在本机 Windows 上实测 `python` 从标准输入解码含中文脚本，不按 UTF-8 解码才启用（实测按 UTF-8 的机器不启用；外层探测脚本只有 ASCII）。查不到就不启用依赖前提的规则；`relay` 在规则命中前按本次调用的当前目录现查是否有 `.relay`，只用于后台调用。
- 经非本机执行宿主（如 SSH）执行的调用不套用依赖平台的前提：远端的平台不预先知道，宁可漏拦，不误拦。不依赖前提的规则照常生效。
- 规则自身或日志出错都不挡正常工作：规则异常时放行；写日志失败不影响拦截。
- 另外通过 `ctx.skills.register()` 注册 `harvest-rules` 技能（需要组合里有 skills 服务；没有时守卫照常工作）。
- 按 DeepSeek 模型在 DSH 里的实际命令习惯做的调整：
  - DSH 的 `pwsh` 工具固定运行 PowerShell 7，默认编码是 UTF-8，DeepSeek 常用 `Set-Content` / `Out-File` / `Add-Content -Encoding utf8` 写脚本和文档，没有 Windows PowerShell 5.1 的 ANSI/GBK 写坏问题，所以移除了上游的 `ps-text-write` 规则；`ps-text-write-bash` 只保留对 Windows PowerShell 5.1（`powershell`）的拦截，并限定 Windows。
  - DeepSeek 常用 PowerShell here-string（`@'…'@` / `@"…"@`）和带反引号转义的双引号字符串写进度文档、提交说明；匹配这些正文会被当成命令而误拦，因此新增 `stripPowerShellHereStrings` 和 PowerShell 引号语义（见上）。
  - `add-all` 放行带明确路径参数的 `git add -A <文件…>`（规则的本意是阻止全仓库暂存）；`git add -A`、`git add -A .`、`git add .` 等仍拦。
  - `git-archive-crlf` 放行本地 `| tar -x` 解包检查和引号里的字样，只拦会打到文件或送远端、又没关换行转换的 `git archive`。
  - 上游 `bg-server-no-timeout` 没有移植：上游依据是 Claude Code 无人值守会话里后台命令有默认 30 分钟时限；DSH 的 `run_in_background` 文档明确「不设后台执行超时」，默认值 30 分钟前提在 DSH 不存在，套用会误拦常驻开发服务。`bg-full-test` 保留并改写说明：DSH 交接不会杀死旧会话的后台任务，但结果只通知已退役的旧会话，新链头拿不到；会话关闭或宿主退出时任务也会停。
  - `worktree-junction` 是磁盘检查（读 `.git` 判断 linked worktree、识别 `mklink /J` 与 `New-Item -ItemType Junction`、处理同命令 `git worktree add`/`cd`/PowerShell 变量），DSH 版做成同步实现，只在本地执行宿主上查，远程宿主跳过；判不出来一律放行。`hitContext` 也按当前工具（Bash/PowerShell）的正文剥离与引号规则取命中片段。

## 拒绝日志

每次拒绝往 `~/.dev-guard/denials.log`（Windows 为 `%USERPROFILE%\.dev-guard\denials.log`）追加一行：`时间(ISO)<TAB>规则 id<TAB>命令前 200 字<TAB>命中片段`（命中处前后各约 80 字，后两栏里的换行、制表符换成空格），用来复盘各规则拦了多少次。写失败不影响拦截；DSH 版用 `appendFile` 追加，多会话并发写不会互相覆盖（无需上游的读改写版本重试）；文件不会自动清理。

## 安装

在 DSH 的「插件」页用「添加插件」选本插件目录（`package.json` 所在目录），或者：

```sh
dsh plugin --profile <profile 名> add file:D:/project/project-AiWork/dsh-plugins/dsh-dev-guard-0.6.0/package
```

装好后在「插件」页确认 `dev-guard` 行已启用，并在新会话里验证。

## 收集别的电脑上的规则

在那台电脑的 DSH 里说「收集本机规则」，会触发插件自带的 `harvest-rules` 技能：读本机的规则文件、记忆、项目 `AGENTS.md` 和任务链的坑，把能看命令文本判定的整理成新规则并补测试，问过你之后开 PR。

## 开发

```
node --test              # 跑全部测试（规则表、剥离函数、拒绝日志、guard 与技能注册）
node --check index.js
node --check lib/rules.js
```

加规则只改 `lib/rules.js`，并在 `test/rules.test.mjs` 补「该拦」「不该拦」各至少一例；有一条测试专门检查每条规则都有该拦的例子。

## 许可

MIT。规则与文案来自 [syncaus/dev-guard](https://github.com/syncaus/dev-guard)（MIT），DSH 适配部分同样以 MIT 发布。
