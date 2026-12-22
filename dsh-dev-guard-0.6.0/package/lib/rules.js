// 规则表：每条是一次真实踩过的坑。加规则只改这个文件，并在 test/rules.test.mjs 里补「该拦」「不该拦」各至少一例。
// 字段：
//   id       稳定名，拒绝信息里带出，便于在 README 里查
//   tools    对哪个命令工具生效（规则内部用原插件的 Bash / PowerShell；DSH 的 bash / pwsh 由 index.js 映射）
//   when     可选的前提，由 index.js 在插件加载时算好（如 'python-is-store-stub'）；'relay' = 当前目录下有 .relay（接力链项目），后台执行时现查
//   background 只在工具以 run_in_background 执行时生效
//   scope    match / unless 作用于哪段文本：'command'（默认）= 剥掉 heredoc 正文后的命令；'full' = 含 heredoc 正文的全文。
//            只有本来就要看 heredoc 正文的规则才写 'full'，其余一律看命令，免得写进文档的字样误拦；
//            'unquoted' = 在 'command' 的基础上再清空引号里的数据和注释（见 stripQuotes），给「引号里的 | ; 只是参数」会误拦的规则用。
//            ssh / bash -c / eval 的引号参数、"$(…)" 照留，所以要看 -m "…" 说明、psql -c "…" 这类数据的规则不能用它
//   match    命中即拒绝的正则
//   unless   命中 match 但同时命中它就放行
//   message  拒绝时给模型看的话：说清为什么、改成什么
//   origin   出处：哪条规则、哪次事故（日期）

/** 一条命令的开头：行首，或空白 ; & | ( 之后（避免把文件名里的 git-push 之类当成命令） */
const AT = String.raw`(?:^|[\s;&|(])`
/** git 及它的全局选项（-C <目录>、-c <配置>、--xxx），后面接子命令 */
const GIT_WORD = String.raw`git(?:\s+-[Cc]\s+\S+|\s+--[\w-]+(?:=\S+)?)*\s+`
const GIT = String.raw`${AT}${GIT_WORD}`
/** 同一条命令内的参数：到 ; && || 换行为止；2>&1、&> 这类重定向里的 & 不算断开 */
const ARGS = String.raw`(?:[^;&|\n]|>&|&>)*`
/** 管道其余各段：单个 | 或 |& 相连，到 ; && || 换行 ) 为止（遇 ) 说明在子 shell 里，PIPESTATUS 出了子 shell 就不是这条管道的） */
const PIPE_REST = String.raw`&?(?:\|&|\|(?!\|)|>&|&>|[^;&|\n)])*`
/** 推送退出码：${PIPESTATUS[0]}、${PIPESTATUS}、$PIPESTATUS（[1] 起是后面各段的，不算） */
const PIPESTATUS0 = String.raw`\$(?:PIPESTATUS\b(?!\[)|\{PIPESTATUS(?:\[0\])?\})`
/** 一条命令开头的位置，跳过环境变量赋值、npx / pnpm exec / python -m 这类外壳和程序所在目录（pip install pytest 里的 pytest 不算） */
// 带值选项只认「空格接值」且值不以 - 开头，--filter=x 走后一支：同一段文本只有一种匹配法，免得回溯指数级变慢
const PM = String.raw`(?:pnpm|npm|yarn|bun)(?:\s+(?:--filter|-C) (?!-)\S+|\s+-\S+)*\s+`
const CMD = String.raw`(?:^|[;&|(\n"'])[ \t]*(?:\w+=\S*\s+)*(?:(?:npx|bunx|uvx|${PM}(?:exec|dlx|x)|(?:uv|poetry)\s+run|[^\s;&|"']*python3?(?:\.exe)?\s+-m|timeout\s+\S+|time|nohup)\s+(?:-\S+\s+)*)*(?:[^\s;&|"']*[/\\])?`
/** 一条命令到此结束（后面只剩重定向、分隔符或引号） */
const END = String.raw`(?=\s*(?:$|[;&|)"'\n]|\d?>))`

export const RULES = [
  {
    id: 'push-pipe',
    tools: ['Bash'],
    scope: 'unquoted', // grep -E "receive-pack|git push" 这类引号里的字样不是推送（#5）
    // 放行（#5）：管道后用 ; 或换行接的下一条命令引用了 ${PIPESTATUS[0]}，且它是整段最后一条命令——只是把推送的退出码报出来，后面没有会被带着执行的命令。
    // 判定后再接命令（[ "${PIPESTATUS[0]}" = 0 ] && deploy）也拦：看不出后续是否真受它约束，宁可让模型改用 pipefail。
    // 管道包在 { …; } 里不影响 PIPESTATUS，照放；推送不是管道第一段（echo y | git push | tail）时 [0] 不是推送的，一律拦
    match: new RegExp(String.raw`(?:(?<!\|)\|&?\s*${GIT_WORD}push\b${ARGS}\|(?!\|)|${GIT}push\b${ARGS}\|(?!\|)(?!${PIPE_REST}(?:;\s*\}\s*)?(?:;|\n)\s*[^;&|\n]*${PIPESTATUS0}[^;&|\n]*;?\s*$))`),
    unless: /set\s+-o\s+pipefail/,
    message: 'git push 后面接了管道（| tail 等），管道会吞掉推送的退出码：推送被拒时后面的 && 照样执行。去掉管道直接推；要截输出就在命令开头加 set -o pipefail;。只想看退出码时，可以在整条命令最后单独接一句 echo "push_exit=${PIPESTATUS[0]}"。',
    origin: '2026-12-13：推 GitHub 被拒，| tail 吞掉退出码，&& 继续把另一个远端推了上去，两边 main 分叉；2026-12-15 #5 放行 PIPESTATUS 与引号里的字样',
  },
  {
    id: 'add-all',
    tools: ['Bash', 'PowerShell'],
    // 带明确路径参数时放行（git add -A -- src/a.js 只作用于给出的路径）；只拦不带路径或路径为 . / * 的整仓库暂存。
    match: new RegExp(String.raw`${GIT}add\b${ARGS}?\s(?:-A|--all|\.)(?=$|[\s;&|])(?=(?:(?:[ \t]+(?:-[^\s;&|]+|\d*[<>]{1,2}[^\s;&|]*))*[ \t]*(?:['"]?(?:\.\/?|\*)['"]?)?[ \t]*(?=$|[;&|\n)])|[^;&|\n]*?[ \t]['"]?(?:\.\/?|\*)['"]?(?=$|[ \t;&|\n)])))`),
    message: '不要用 git add -A / git add . / --all：会把别的窗口或工具留下的改动一起提交。写明要暂存的文件。',
    origin: '个人全局规则第 9 节；多窗口共用工作区时把别人未提交的改动带进自己的提交（2026-09-24）',
  },
  {
    id: 'no-verify',
    tools: ['Bash', 'PowerShell'],
    scope: 'unquoted', // git commit -m "不再允许 --no-verify" 里的是说明文字
    match: new RegExp(String.raw`${GIT}(?:commit|push|merge|rebase|am|cherry-pick)\b${ARGS}\s--no-verify(?![\w-])`), // --no-verify-xxx 是别的参数（#8）；后面是 ) 或引号的仍拦
    message: '不要用 --no-verify 跳过钩子。钩子拦下就修掉它报的问题；修不掉就停下来说明原因。',
    origin: '个人全局规则第 10 节；2026-10-04 用 --no-verify 绕过 pre-push 门禁的违规',
  },
  {
    id: 'checkout-dir',
    tools: ['Bash', 'PowerShell'],
    match: new RegExp(String.raw`${GIT}(?:checkout|restore)\b${ARGS}?\s(?:\.|\*|[^\s;&|]+/)(?=$|[\s;&|])`),
    message: '不要对目录（. 或以 / 结尾的路径）做 git checkout / restore：会冲掉别的窗口未提交的改动。只恢复具体文件。',
    origin: '个人全局规则第 13 节「恢复时只 checkout 单个文件」',
  },
  {
    id: 'rerun-full',
    tools: ['Bash', 'PowerShell'],
    scope: 'unquoted', // git commit -m "… gh run rerun 123" 里的是说明文字
    match: new RegExp(String.raw`${AT}gh\s+run\s+rerun\b`),
    unless: /--failed\b|--job\b/,
    message: 'gh run rerun 不带 --failed 会整轮重跑所有 job，浪费 Actions 额度。用 gh run rerun <id> --failed 只重跑失败的。',
    origin: '2026-12-12：一天整轮重跑 5 次，私有仓库 Actions 额度用光，CI 全部停摆',
  },
  {
    id: 'bare-python',
    tools: ['Bash'],
    when: 'python-is-store-stub',
    match: new RegExp(String.raw`${AT}python3?(?:\.exe)?(?=$|[\s;&|<>])`),
    message: '这台 Windows 上的 python 是应用商店占位程序，在 Git Bash 里会挂到超时。用项目 venv 的完整路径（如 backend/venv/Scripts/python.exe）或 py。',
    origin: '一条长任务链的踩坑记录：python - <<EOF 两次把整条命令挂到超时（2026-12-12）',
  },
  {
    id: 'exit-after-pipe',
    tools: ['Bash'],
    scope: 'unquoted', // grep -cE "foo|bar" x; echo $? 里的 | 是数据（#5）
    // 管道后的扫描遇下一个单独的 | 就停（从最后一个 | 起匹配即可），否则几千段的管道会从每个 | 各扫一遍到结尾
    // 只拦管道最后一段是过滤命令（tail / head / grep / wc …）的：最后一段就是要看退出码的命令时（printf x | sh hook.sh > log; echo $?），$? 正是它的，放行
    match: new RegExp(String.raw`(?<!\|)\|(?!\|)\s*(?:head|tail|grep|egrep|fgrep|rg|sed|awk|cut|sort|uniq|wc|tee|tr|cat|less|more|jq|column|nl|fold|rev)\b(?:[^;&|\n]|\|\||>&|&>)*(?:;|&&)\s*echo\b[^;&\n]*\$\?`),
    unless: /set\s+-o\s+pipefail/,
    message: '管道后面 echo $? 拿到的是最后一段（tail / head / grep）的退出码，恒为 0，不是前面命令的。要退出码就别接管道：cmd > 日志文件 2>&1; echo "exit=$?"，再读日志；非要管道就用 ${PIPESTATUS[0]} 或开头加 set -o pipefail;。',
    origin: '个人记忆「管道吞掉退出码」：2026-08-13 三处门禁报 exit=0 实为没测到；2026-08-27 tsc | head 读成 0，真值 2，假绿混到生产',
  },
  {
    id: 'ps-text-write-bash',
    tools: ['Bash'],
    when: 'windows',
    // DSH 的 pwsh 工具固定是 PowerShell 7（默认 UTF-8），不再有 5.1 的 ANSI/GBK 写坏问题；只拦 Git Bash 里调用的 Windows PowerShell 5.1。
    match: new RegExp(String.raw`${AT}powershell(?:\.exe)?\b[^\n]*\b(?:Set-Content|Add-Content|Out-File)\b`, 'i'),
    message: '不要经 powershell（Windows PowerShell 5.1）用 Set-Content / Add-Content / Out-File 写文件：含中文的 UTF-8 文件会被按 ANSI（GBK）读写而损坏。写文件用 Write / Edit 工具；DSH 的 pwsh 7 默认 UTF-8，可以直接用。',
    origin: '原 ps-text-write（2026-06-10）：Windows PowerShell 5.1 按 GBK 写坏中文 UTF-8 文件',
  },
  {
    id: 'psql-c-cjk',
    tools: ['Bash', 'PowerShell'],
    when: 'windows',
    match: new RegExp(String.raw`${AT}psql(?:\.exe)?\b[^\n]*?\s-c\s+[^\n]*[\u4e00-\u9fff]`),
    // psql \u51fa\u73b0\u5728 ssh \u7684\u5f15\u53f7\u53c2\u6570\u91cc = \u5728\u8fdc\u7aef\uff08Linux\uff09\u6267\u884c\uff0c\u6ca1\u6709\u672c\u673a\u4ee3\u7801\u9875\u95ee\u9898\u3002\u4f9d\u636e\uff1a\u4ee3\u7801\u9875\u8f6c\u7801\u53ea\u53d1\u751f\u5728\u672c\u673a psql.exe \u8bfb\u547d\u4ee4\u884c\u65f6\uff0c
    // \u8fdc\u7aef\u62ff\u5230\u7684\u662f ssh \u8f6c\u53d1\u7684 UTF-8 \u5b57\u8282\u3002\u5b58\u7591\uff1a\u6ca1\u80fd\u5bf9\u771f\u5b9e\u8fdc\u7aef\u5b9e\u6d4b\u4e2d\u6587\u56de\u663e\u662f\u5426\u4fdd\u771f\uff0c\u6545\u6309\u300cpsql \u5728 ssh \u5f15\u53f7\u53c2\u6570\u5185\u300d\u5224\u8fdc\u7aef\u653e\u884c
    unless: new RegExp(String.raw`${AT}ssh\b${ARGS}\s["'][^"'\n]*\bpsql\b`),
    message: 'Windows 下 psql -c 里的中文会被按系统代码页转码，写进库的是 ? 或乱码，而且返回 UPDATE 1 看起来成功。把 SQL 写进 .sql 文件（Write 工具，UTF-8）再 psql -f。',
    origin: '个人记忆「psql 中文」：一次修库把中文内容写成了全 ?，psql 照样报成功',
  },
  {
    id: 'heredoc-backslash',
    tools: ['Bash'],
    when: 'windows',
    scope: 'full',
    // 只拦不带引号的定界符（<<EOF）且正文里有 \\ 的行。2026-12-14 在本机 Git Bash 实测（od -c 看字节）：
    //   <<'EOF' 写入 a\\b \n 得 a\\b \n（两个反斜杠原样保留）；<<EOF 写入同样内容得 a\b \n（\\ 被压成 \，\n 仍是反斜杠加 n、不变真换行）；
    //   命令经 Bash 工具传到 bash 这一层不改反斜杠（printf '%s' 'a\\b' 得两个反斜杠）。所以引号定界放行，\n 不拦
    match: /(?<!<)<<-?[ \t]*([A-Za-z_]\w*)\b[^\n]*\n(?:(?![ \t]*\1[ \t]*(?:\n|$))[^\n]*\n)*?(?![ \t]*\1[ \t]*(?:\n|$))[^\n]*\\\\/,
    message: 'Windows 的 Git Bash 里不带引号的 heredoc（<<EOF）会把 \\\\ 压成 \\，正则和测试字符串会被写坏且到运行时才报。把定界符加引号（<<\'EOF\'，bash 不处理反斜杠），或用 Write / Edit 工具写文件再执行。',
    origin: '个人全局规则第 13 节；2026-09-29 一轮栽三次，2026-12 长任务链又栽两次；2026-12-14 复盘 P20：实测引号定界不受影响，收窄到不带引号的定界符',
  },
  {
    id: 'heredoc-too-long',
    scope: 'full',
    tools: ['Bash'],
    when: 'windows',
    match: /^(?=[\s\S]*<<)[\s\S]{7500,}$/,
    message: 'Windows 命令行有长度上限，超过约 8KB 的 heredoc 会被截断，报 unexpected EOF（报错行号大于实际行数）。整文件用 Write 工具写，脚本先写进临时目录再执行。',
    origin: '个人记忆「heredoc 长度上限」：8KB 以上的 cat > / python - heredoc 被截断，拆段重试也不行',
  },
  {
    id: 'remote-pgrep-f',
    tools: ['Bash', 'PowerShell'],
    match: new RegExp(String.raw`${AT}ssh\b[^\n]*?\bp(?:grep|kill)\s+(?:-\w+\s+)*-\w*f\b`),
    message: '经 ssh 在远端用 pgrep -f / pkill -f 会匹配到 ssh 自己那条 bash -c 命令行（它也含这段字符串）：pgrep 永远等不到结束，pkill 会把连接自己杀掉。先拿到目标进程的 pid，再用 kill -0 <pid> 轮询。',
    origin: '个人全局规则第 13 节；部署时等远端进程结束永远等不到、pkill -f 把 ssh 连接杀掉（exit 255）',
  },
  {
    id: 'docker-exec-no-i',
    tools: ['Bash', 'PowerShell'],
    scope: 'unquoted', // psql -c "… where a < b" 里的 < 是 SQL
    match: new RegExp(String.raw`(?:${AT}docker\s+exec\b(?![^\n<|]*?\s-[a-zA-Z]*i[a-zA-Z]*\b)[^\n|]*?(?:<<|<\s*\S)|\|\s*docker\s+exec\b(?![^\n]*?\s-[a-zA-Z]*i[a-zA-Z]*\b))`),
    message: 'docker exec 不带 -i 时标准输入不会转进容器：heredoc 或管道喂的内容被整段吞掉，命令读到 EOF 立刻退出，无输出、退出码 0，看起来像成功。加 -i（docker exec -i ...）。',
    origin: '个人记忆：docker exec 喂 psql heredoc 没加 -i，事务根本没跑，回查表才发现',
  },
  {
    id: 'git-archive-crlf',
    tools: ['Bash', 'PowerShell'],
    when: 'windows',
    scope: 'unquoted', // Select-String -Pattern 'git archive' 这类引号里的字样不是命令
    match: new RegExp(String.raw`${GIT}archive\b`),
    // 放行本地解包检查（git archive HEAD ... | tar -x）：CRLF 不影响本地阅读/编译；打文件或送往远端才需要关换行转换。
    unless: /core\.autocrlf=false|\|\s*tar(?:\.exe)?\b[^\n|]*\s-[a-zA-Z]*x[a-zA-Z]*\b/,
    message: 'Windows 上 core.autocrlf=true 时 git archive 也会把文件转成 CRLF，打出去的 .sh / Dockerfile 在 Linux 上执行报 illegal option 或 $\'\\r\'。加 -c core.autocrlf=false -c core.eol=lf：git -c core.autocrlf=false -c core.eol=lf archive ...',
    origin: '个人记忆「git archive CRLF」：2026-08-12 部署文档站，docker build 在 RUN sh xxx.sh 处 exit 2',
  },
  {
    id: 'rebase-then-push',
    tools: ['Bash'],
    scope: 'unquoted', // 提交说明里写的 git rebase x; git push y 不是命令
    match: new RegExp(String.raw`${GIT}(?:pull\b${ARGS}--rebase\b|rebase\b)${ARGS};(?!\s*then\b)[^\n]*?${GIT}push\b`),
    message: '变基和推送之间用了分号：变基冲突停在中途时，推送照样执行，把半截历史推上去。写成 git pull --rebase ... && git push ...，或 if git pull --rebase ...; then git push ...; fi。',
    origin: '个人记忆「推送前守住变基」：2026-10-08 变基冲突停在中途，分号后的推送把只含前一个提交的 HEAD 推上了主分支，后一个提交漏推',
  },
  {
    id: 'if-cond-pipe',
    tools: ['Bash'],
    scope: 'unquoted', // if git grep -qE "foo|bar" 里的 | 是数据（#5）
    match: new RegExp(String.raw`${AT}(?:if|while|until)\s+(?:!\s+)?git\b[^;\n]*?(?<!\|)\|(?!\|)[^;\n]*;\s*(?:then|do)\b`),
    unless: /set\s+-o\s+pipefail/,
    message: 'if / while 的条件里 git 命令接了管道：判的是管道最后一段（tail / grep）的退出码，git 失败也当成功。把 git 单独放进条件，输出另行处理。',
    origin: '个人记忆「推送前守住变基」：2026-10-10 if git pull --rebase ... | tail -1; then 判成功，变基冲突照样推了半截',
  },
  {
    id: 'push-then-continue',
    tools: ['Bash'],
    scope: 'unquoted', // 提交说明里写的 git push a; git push b 不是命令
    match: new RegExp(String.raw`${GIT}push\b${ARGS};(?!\s*then\b)[^\n]*?(?:${GIT}(?:push|worktree\s+remove|branch\s+-[dD])\b|claim\.py\s+done\b)`),
    message: '推送后面用分号接了「推另一个远端 / 释放认领 / 删 worktree / 删分支」：推送被拒（门禁跑的几分钟里别人先推了是常态）时这些照样执行。用 && 串起来，或放进 if git push ...; then ...; fi 的成功分支。',
    origin: '个人记忆「推送前守住变基」：2026-10-13 主仓库拒收后另一个远端照收、认领照放，两边分叉；2026-10-14 推送失败后 worktree 和分支照删，提交只剩悬空对象',
  },
  {
    id: 'reset-hard-undo',
    tools: ['Bash', 'PowerShell'],
    scope: 'unquoted', // git commit -m "不要 git reset --hard HEAD~1" 里的是说明文字
    match: new RegExp(String.raw`${GIT}reset\b(?=${ARGS}\s--hard\b)(?=${ARGS}\sHEAD(?:~|\^|@\{))`),
    message: '用 git reset --hard HEAD~N 撤提交会连带清掉工作区里所有未提交的改动，无从恢复。撤提交用 git reset --soft HEAD~N（改动留在暂存区），要丢的文件再单独删。',
    origin: '个人记忆「撤探针提交别用 reset --hard」：2026-10-11 撤一个临时探针提交，把 6 个文件的未提交改动一起清掉，只能重做',
  },
  {
    id: 'closing-keyword-negated',
    scope: 'full', // 提交说明常写在 -F - <<'EOF' / "$(cat <<'EOF'" 的正文里
    tools: ['Bash', 'PowerShell'],
    match: new RegExp(String.raw`${GIT}commit\b(?=[\s\S]*\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+#\d+)(?=[\s\S]*(?:不关|不结案|暂不关|后再关|后关闭|do not close|don't close))`, 'i'),
    message: '提交说明里写了 Fixes / Closes / Resolves #N，又写了「不关」：GitHub 只认关键字加编号，推到默认分支就会关掉这个 Issue，不看后面的限定语。不结案的提交只写 (#N) 或「见 #N」。',
    origin: '个人记忆「Fixes 关键字会关单」：2026-11-10 说明写「Fixes #N 待改回后关闭，本提交不关」，推送后 Issue 立即被关',
  },
  {
    id: 'remote-compose-up',
    tools: ['Bash', 'PowerShell'],
    match: new RegExp(String.raw`${AT}ssh\b[^\n]*?\bdocker(?:\s+compose|-compose)\b[^\n]*?\sup\b`),
    unless: /--no-deps\b|--dry-run\b/,
    message: '经 ssh 在服务器上 docker compose up 不带 --no-deps：不写服务名会拉起全部服务，写了服务名也会沿 depends_on 重建它依赖的数据库、缓存、网关和在线服务。加 --no-deps；先用 --dry-run 看清会动哪些容器。',
    origin: '某项目规则「蓝绿部署硬规则」：2026-09-21 在生产服务器 up -d 两个监控服务，连带重建了数据库、缓存、网关和在线色',
  },
  {
    id: 'dq-backtick',
    tools: ['Bash'],
    match: new RegExp(String.raw`(?:(?:^|[\s;&|(/\\])(?:node|python3?|py|ruby|perl)(?:\.exe)?\s+(?:-\S+\s+)*-[ec]|${GIT}commit\b${ARGS}?\s-m)\s+"(?:[^"\\]|\\.)*?(?<!\\)\``),
    message: '双引号字符串里的反引号会被 bash 当成命令替换执行：内容静默消失或报 syntax error。node -e / python -c 的脚本用单引号包，或先用 Write 写成文件再执行；提交说明里要反引号就用 git commit -F <文件>。',
    origin: '一条长任务链的踩坑记录（2026-12-09 两次）：node -e "..." 里写 markdown 反引号，内容被吞掉',
  },
  {
    id: 'quotepath-pipe',
    tools: ['Bash'],
    match: new RegExp(String.raw`${GIT}(?:diff\b${ARGS}--name-(?:only|status)\b|grep\b${ARGS}\s-[a-zA-Z]*l\b|ls-files\b|status\b${ARGS}--porcelain\b)${ARGS}(?<!\|)\|(?!\|)\s*(?:while\b|xargs\b)`),
    unless: /core\.quotepath=(?:false|off|0)|\s-z\b/,
    message: 'git 默认把非 ASCII（如中文）路径转义并加引号输出，交给 while read / xargs 的是一串 "\\346\\241..."，后面的脚本找不到文件。写成 git -c core.quotepath=false ...，或用 -z 配合 xargs -0。',
    origin: '一条长任务链的踩坑记录（2026-12-09）：git diff --name-only 的中文路径喂给核对脚本，脚本报「目标不存在」退出 2',
  },
  {
    id: 'msys-ref-path',
    tools: ['Bash'],
    when: 'windows',
    match: new RegExp(String.raw`${GIT}(?:show|cat-file)\b${ARGS}\s[\w.-]+/[\w./-]*:[^\s;&|]+`),
    unless: /MSYS_NO_PATHCONV=1/,
    message: 'Windows 的 Git Bash 会把 origin/main:路径 这种参数当成路径列表转换（变成 origin\\main;路径），git 报 ambiguous argument。前面加 MSYS_NO_PATHCONV=1。',
    origin: '一条长任务链的踩坑记录；2026-12-13 读 origin/main 上的基线文件又栽一次',
  },
  {
    id: 'py-stdin-cjk',
    scope: 'full',
    tools: ['Bash'],
    // 前提由 index.js 在插件加载时实测：把含中文的脚本经标准输入喂给 python，解出来不是 UTF-8 才启用（#9：Python 3.12/3.14 实测按 UTF-8 解码，不启用）
    when: 'py-stdin-not-utf8',
    // 中文须在 python heredoc 的正文里（到结束标记行为止），后面别的 heredoc、git commit -m 里的中文不算（#9）
    match: new RegExp(String.raw`(?:^|[\s;&|(/\\])(?:python3?|py)(?:\.exe)?\s+(?:-\S+\s+)*-\s*<<-?[ \t]*['"]?([A-Za-z_]\w*)(?!\w)['"]?[^\n]*\n(?:(?!^\t*\1\r?$)[\s\S])*?[一-鿿]`, 'm'),
    unless: /PYTHONUTF8=1|PYTHONIOENCODING=utf-?8|-X\s*utf8/i,
    message: '这台机器上 python 从标准输入（python - <<EOF）读脚本不按 UTF-8 解码（会话开始时实测过），heredoc 里的中文锚点会变成乱码、替换命中 0 次且不报错。前面加 PYTHONUTF8=1，或把脚本写成 .py 文件再执行；改含中文的源码优先用 Edit 工具。',
    origin: '一条长任务链的踩坑记录（2026-12-10）：heredoc 喂 python 改中文文件，锚点全部失配；2026-12-20 #9 改为实测前提并只看 python heredoc 正文',
  },
  {
    id: 'git-ssh-command-empty',
    tools: ['Bash'],
    match: /(?:^|[\s;&|(])GIT_SSH_COMMAND=(?:""|'')?(?=\s|$)/,
    message: 'GIT_SSH_COMMAND= 后面是空值（空白或直接接命令）：git 会把空串当成要执行的 ssh 程序，报 cannot spawn : No such file or directory，pull / push 一个都不执行，而后面的命令照常往下走。要用就写完整值（GIT_SSH_COMMAND="ssh -i key" git ...），不用就整个去掉。',
    origin: '2026-12-13 复盘 P19：后台命令 GIT_SSH_COMMAND= git pull ... && git push ... 报 cannot spawn，推送没发生，随后另一条命令照样释放了任务认领',
  },
  {
    id: 'mklink-relative',
    tools: ['Bash', 'PowerShell'],
    // mklink 是 cmd 内建命令，只看 cmd /c 里的（提交说明里的字样不算）。只拦 /J 且目标是相对路径的：
    // 2026-12-22 实测，链接写相对路径没问题；/D 的相对目标本来就按链接所在目录解析，是正常用法。目标以变量开头的看不出，放行
    match: new RegExp(String.raw`${AT}cmd(?:\.exe)?\s+(?:/{1,2}\w+\s+)*?/{1,2}c\s[^\n]*?\bmklink\s+/{1,2}J\s+(?:\\?"[^"\n]*"|'[^'\n]*'|[^\s"'&|;]+)\s+(?:\\?"|')?(?![A-Za-z]:)[\w.]`, 'i'),
    message: 'mklink /J 的目标写了相对路径：它按 cmd 的当前目录解析，不是按链接所在目录；写错了照样报成功，建出的是坏链接，后面才报找不到模块。目标写带盘符的绝对路径（C:\\...）。',
    origin: '#4：2026-12-14 复盘，worktree 复用另一个 worktree 的依赖时建出坏链接，测试报找不到模块；2026-12-22 实测确认目标按当前目录解析、返回码 0',
  },
  {
    id: 'bg-full-test',
    tools: ['Bash', 'PowerShell'],
    when: 'relay', // 普通会话里后台跑测试是正常用法，只在接力链项目里拦：交接后结果通知给已退役的旧会话，新链头拿不到
    background: 'any',
    scope: 'unquoted', // git commit -m "后台别跑 pnpm test" 里的是说明文字
    // 只认后面全是选项的（没有文件、没有 -k / -t 的值）：带了位置参数就当作指定了范围，放行
    match: new RegExp(String.raw`${CMD}(?:vitest\s+run|jest|py\.?test|${PM}(?:run\s+)?test(?![\w:-]))(?:\s+-\S*)*${END}`),
    unless: /--shard\b/,
    message: '接力链里不要后台跑全量测试：交接后后台任务的结果只通知已退役的旧会话，新链头拿不到；会话关闭或宿主退出时任务也会被停。改成前台分片跑（vitest run --shard=1/4，或分批写明测试文件），或推任务分支交给 CI。',
    origin: '#4：2026-12-14 接力链复盘，后台跑 30 分钟以上的 vitest 全量，交接时结果全无；DSH 适配：后台任务通知旧会话、旧会话退役即丢失结果',
  },
  {
    id: 'read-credential-file',
    tools: ['Bash', 'PowerShell'],
    // 读出内容的命令 + 凭证样的文件：名字含 password / aksk / secret / credential 的文本类文件，或私钥、证书文件。
    // 源码（password.service.ts）不算；ssh -i key.pem 这类按路径引用不算（不是读出内容的命令）
    match: new RegExp(String.raw`${AT}(?:cat|type|head|tail|less|more|bat|strings|xxd|od|base64|Get-Content|gc)(?:\.exe)?\s${ARGS}?(?:[^\s'";&|]*(?:password|passwd|aksk|secret|credential)[^\s'";&|/\\]*\.(?:txt|json|csv|ini|cfg|conf|env|ya?ml)\b|[^\s'";&|]*\.(?:pem|key|pfx|p12)\b|\bid_(?:rsa|ecdsa|ed25519)\b(?!\.pub))`, 'i'),
    message: '这是凭证文件（口令、AK/SK、私钥）：只按路径引用（ssh -i <路径>、由程序自己读），不要把内容读进对话。读出来的内容会留在会话记录和日志里。确实需要其中的值，请需求方本人提供或自己在终端里执行。',
    origin: '2026-12-20 复盘：一条长任务链为登录演示账号读了桌面上的口令文件，随后用拿到的口令作废了 7 个演示后台账号的动态码；规则本是「凭证只按路径引用」',
  },
]

/**
 * 剥掉 heredoc 正文（含结束标记行），保留写着 <<'X' 的那一行。
 * 写进文档、喂给 git commit -F - 的文字不是要执行的命令，不应命中针对命令写法的规则。
 * 结束标记找不到时，剥到文本末尾（bash 也是这样处理的）。
 */
export function stripHeredocs(command) {
  const out = []
  const pending = []
  for (const line of command.split('\n')) {
    if (pending.length > 0) {
      const { tag, dash } = pending[0]
      const cmp = (dash ? line.replace(/^\t+/, '') : line).replace(/\r$/, '')
      if (cmp === tag) pending.shift()
      continue
    }
    out.push(line)
    for (const m of line.matchAll(/(?<!<)<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([A-Za-z_]\w*))/g)) {
      pending.push({ tag: (m[2] ?? m[3] ?? m[4]), dash: m[1] === '-' })
    }
  }
  return out.join('\n')
}

/**
 * 剥掉 PowerShell here-string 正文（@'…'@ / @"…"@），保留开头行与结束行上结束符之后的代码。
 * DSH 的 pwsh 工具里，提交说明、进度文档、脚本内容常写在 here-string 里，里面的命令字样不是要执行的命令。
 * 结束符必须位于行首（PowerShell 语法）；找不到时剥到文本末尾。
 */
export function stripPowerShellHereStrings(command) {
  const out = []
  let quote = null
  for (const raw of command.split('\n')) {
    const line = raw.replace(/\r$/, '')
    if (quote !== null) {
      if (line.startsWith(quote + '@')) {
        out.push(line.slice(2))
        quote = null
      }
      continue
    }
    out.push(line)
    const m = /@(['"])\s*$/.exec(line)
    if (m) quote = m[1]
  }
  return out.join('\n')
}

/** 引号参数是要执行的命令的那些命令：ssh 远端命令、bash/sh -c 脚本、eval（前面须是空白；段首时补一个空格再判） */
const CODE_ARG_CMD = /\s(?:ssh|bash|sh|zsh|eval)(?:\.exe)?\s/
/** 分开命令的字符：之后是新的一段，重新判 CODE_ARG_CMD */
const SEPS = [';', '&', '|', '\n', '(']

/**
 * 清掉命令里的「数据」，留下要执行的部分，给 scope 'unquoted' 的规则用：
 * - 引号里的内容清空、引号保留（grep -E 'a|b' → grep -E ''）；双引号里的 ${…}、$name、$? 等会展开，照留
 * - 注释（词首的 # 到行尾）清空，只留 #
 * 往「多拦」的方向保守处理：
 * - ssh / bash -c / sh -c / eval 的引号参数是要执行的命令：保留，只对里面再剥一层；前后补空格，让规则的 AT 认出开头的命令
 * - 行尾续行（\ 加换行）换成空格，和 bash 一样把两行接成一条命令
 * - 双引号里有 $(…) 或反引号（命令替换会执行）：整段保留
 * - 未闭合的引号：从引号起原样保留
 * 转义：引号外和双引号里的 \ 转义下一个字符；$'…' 里的 \' 不结束字符串
 */
export function stripQuotes(text, powershell = false) {
  let out = ''
  // 当前这段命令从 out 的 segStart 起；segCode = 这段已出现 ssh / bash 等；scanned = 已判到 out 的哪里（只判新增部分，免得引号多时平方级变慢）
  let segStart = 0
  let segCode = false
  let scanned = 0
  const add = (s) => {
    out += s
    const k = Math.max(...SEPS.map(ch => s.lastIndexOf(ch)))
    if (k >= 0) { segStart = scanned = out.length - s.length + k + 1; segCode = false }
  }
  const inCodeArg = () => {
    if (!segCode) {
      const from = Math.max(segStart, scanned - 12) // 往回多看 12 个字符，盖住跨在两次判之间的 eval.exe 加前后空白
      segCode = CODE_ARG_CMD.test((from === segStart ? ' ' : '') + out.slice(from))
      scanned = out.length
    }
    return segCode
  }
  let i = 0
  while (i < text.length) {
    const c = text[i]
    if (!powershell && c === '\\') { add(text[i + 1] === '\n' ? ' ' : text.slice(i, i + 2)); i += 2; continue }
    // PowerShell 的反引号是转义符而不是命令替换；行尾反引号是续行。
    if (powershell && c === '`') {
      const next = text[i + 1]
      if (next === '\r' && text[i + 2] === '\n') { add(' '); i += 3; continue }
      if (next === '\n') { add(' '); i += 2; continue }
      add(text.slice(i, i + 2))
      i += 2
      continue
    }
    if (c === '#' && /(?:^|[\s;&|(])$/.test(out.slice(-1))) {
      const nl = text.indexOf('\n', i)
      add('#')
      i = nl < 0 ? text.length : nl
      continue
    }
    if (c === "'" || c === '"') {
      const end = closingQuote(text, i, c === '"' || out.endsWith('$'), powershell)
      if (end < 0) { add(text.slice(i)); break }
      const inner = text.slice(i + 1, end)
      if (inCodeArg()) add(c + ' ' + stripQuotes(inner) + ' ' + c)
      else if (powershell) {
        // PowerShell 双引号里的 $(…) 会执行命令，保守保留；普通字符串（含 `n 等转义）是数据，清空。
        if (c === '"' && /\$\(/.test(inner)) add(c + inner + c)
        else add(c + c)
      }
      else if (c === '"' && /\$\(|`/.test(inner)) add(c + inner + c)
      else if (c === '"') add(c + (inner.match(/\$\{[^}]{0,100}\}|\$(?:\w+|[?#@!*$-])/g) ?? []).join('') + c)
      else add(c + c)
      i = end + 1
      continue
    }
    add(c)
    i++
  }
  return out
}

/** 从 start 处的引号找到配对的结束引号；escapes = 里面的 \ 转义下一个字符（Bash 双引号、$'…'）。找不到返回 -1 */
function closingQuote(text, start, escapes, powershell = false) {
  const q = text[start]
  for (let j = start + 1; j < text.length; j++) {
    if (powershell) {
      // PowerShell：双引号里反引号转义下一个字符；单引号里 '' 表示一个字面单引号
      if (q === "'") {
        if (text[j] === "'") {
          if (text[j + 1] === "'") { j++; continue }
          return j
        }
        continue
      }
      if (text[j] === '`') { j++; continue }
      if (text[j] === '"') return j
      continue
    }
    if (text[j] === q) return j
    if (escapes && text[j] === '\\') j++
  }
  return -1
}

/** 命中的第一条规则；没有就是 undefined。conditions 是会话开始时算出的前提，call 是这次工具调用的后台执行和 timeout。 */
export function check(tool, command, conditions, call = { background: false }) {
  const bare = tool === 'PowerShell' ? stripPowerShellHereStrings(command) : stripHeredocs(command)
  let unquoted
  return RULES.find(r => {
    if (!r.tools.includes(tool)) return false
    if (r.when !== undefined && !conditions.has(r.when)) return false
    if (r.background !== undefined && !call.background) return false
    const text = r.scope === 'full' ? command : r.scope === 'unquoted' ? (unquoted ??= stripQuotes(bare, tool === 'PowerShell')) : bare
    return r.match.test(text) && !(r.unless?.test(text) ?? false)
  })
}

/**
 * 规则命中的片段，给拒绝日志用（#7）：命中处前后各 80 字；命中段超过 240 字时只留头尾各 120 字。
 * 取的是规则实际匹配的文本，所以 heredoc 正文、引号里的数据按规则的 scope 可能已被剥掉。
 */
export function hitContext(rule, command, tool = 'Bash') {
  const bare = tool === 'PowerShell' ? stripPowerShellHereStrings(command) : stripHeredocs(command)
  const text = rule.scope === 'full' ? command : rule.scope === 'unquoted' ? stripQuotes(bare, tool === 'PowerShell') : bare
  const m = rule.match.exec(text)
  if (!m) return ''
  const end = m.index + m[0].length
  const hit = m[0].length > 240 ? `${m[0].slice(0, 120)} … ${m[0].slice(-120)}` : m[0]
  return text.slice(Math.max(0, m.index - 80), m.index) + hit + text.slice(end, end + 80)
}
