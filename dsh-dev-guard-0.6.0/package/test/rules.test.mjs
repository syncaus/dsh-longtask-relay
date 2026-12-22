import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { check, hitContext, RULES, stripHeredocs, stripPowerShellHereStrings, stripQuotes } from '../lib/rules.js'
import { formatDenial, logDenial } from '../lib/denylog.js'

const NONE = new Set()
const STUB = new Set(['python-is-store-stub'])
const WIN = new Set(['windows'])
const NOT_UTF8 = new Set(['py-stdin-not-utf8'])
const RELAY = new Set(['relay'])
const LONG = 'x'.repeat(8000)

// [规则 id 或 null（放行）, 工具, 命令, 前提]
const CASES = [
  // push-pipe
  ['push-pipe', 'Bash', 'git push origin HEAD:main 2>&1 | tail -2 && git push aliyun HEAD:main'],
  ['push-pipe', 'Bash', 'cd x && git push origin --delete a b 2>&1 | grep -E err'],
  ['push-pipe', 'Bash', 'git -C ../repo push origin HEAD | tail -1'],
  ['push-pipe', 'Bash', 'git push origin HEAD &> /dev/null | cat'],
  [null, 'Bash', 'git push origin HEAD:main && git push aliyun HEAD:main'],
  [null, 'Bash', 'git push origin HEAD:main 2>&1 && git log | head'],
  [null, 'Bash', 'git push origin HEAD || echo fail'],
  [null, 'Bash', 'set -o pipefail; git push origin HEAD | tail -1'],
  [null, 'Bash', 'git push origin main; git log | head'],
  [null, 'Bash', 'node hooks/block-git-push-pipe.mjs < x.json | cut -c1-90'],
  [null, 'PowerShell', 'git push origin main | Select-Object -Last 2'],
  // #5 放行：管道后接的最后一条命令只报 ${PIPESTATUS[0]}；引号、注释里的 git push 不是命令
  [null, 'Bash', 'git push origin HEAD:main 2>&1 | tail -5; echo push_exit=${PIPESTATUS[0]}'],
  [null, 'Bash', 'git push origin HEAD 2>&1 | grep -v remote | tail -3; echo "push exit ${PIPESTATUS[0]}"'],
  [null, 'Bash', 'git push origin HEAD |& tail -1\necho "$PIPESTATUS"\n'],
  [null, 'Bash', `ssh host 'ps aux | grep -E "receive-pack|git push|index-pack" | grep -v grep'`],
  [null, 'Bash', 'grep -nE "git push|tail" notes.md | head'],
  [null, 'Bash', 'ls # 别写 git push origin x | tail'],
  [null, 'Bash', "cat > repro.mjs <<'EOF'\nconst c = 'git push origin HEAD | tail -1'\nEOF\nnode repro.mjs"],
  // #5 仍拦：PIPESTATUS 之后还有命令、取错下标、隔了命令、在子 shell 外、|| 之后
  ['push-pipe', 'Bash', 'git push origin HEAD:main 2>&1 | tail -3 && deploy'],
  ['push-pipe', 'Bash', 'git push origin HEAD | tail -3; deploy; echo ${PIPESTATUS[0]}'],
  ['push-pipe', 'Bash', 'echo "${PIPESTATUS[0]}"; git push origin HEAD | tail -1'],
  ['push-pipe', 'Bash', 'git push origin HEAD | tail -1; echo ${PIPESTATUS[0]}; git push backup HEAD'],
  ['push-pipe', 'Bash', 'git push origin HEAD | tail -3 && echo ${PIPESTATUS[0]} && deploy'],
  ['push-pipe', 'Bash', 'git push origin HEAD | tail -1\n[ "${PIPESTATUS[0]}" -eq 0 ] && deploy'],
  ['push-pipe', 'Bash', 'git push origin HEAD | tail -1 && deploy # ${PIPESTATUS[0]}'],
  ['push-pipe', 'Bash', 'git push origin HEAD 2>&1 | grep -q rejected || deploy; echo ${PIPESTATUS[0]}'],
  ['push-pipe', 'Bash', 'git push origin HEAD | tail -1; echo ${PIPESTATUS[1]}'],
  ['push-pipe', 'Bash', '(git push origin HEAD | tail -1); echo ${PIPESTATUS[0]}'],
  // #5 仍拦：引号剥法不能放走真推送
  ['push-pipe', 'Bash', 'git commit -m "a | b; c" && git push origin HEAD | tail -1'],
  ['push-pipe', 'Bash', 'out="$(git push origin HEAD 2>&1 | tail -3)" && deploy'],
  ['push-pipe', 'Bash', "# don't forget\ngit push origin HEAD | tail -3 && deploy"],
  ['push-pipe', 'Bash', "echo $'it\\'s' ; git push origin HEAD | tail -3 && deploy"],
  ['push-pipe', 'Bash', "ssh host 'cd /srv/repo && git push origin main 2>&1 | tail -3 && ./deploy.sh'"],
  ['push-pipe', 'Bash', 'bash -c "cd /srv/repo && git push origin main | tail -1 && deploy"'],
  ['push-pipe', 'Bash', 'bash -c "git push origin main | tail -1 && deploy"'],
  ['push-pipe', 'Bash', 'git push origin HEAD \\\n  | tail -3 && deploy'],
  ['push-pipe', 'Bash', 'echo y | git push origin HEAD | tail -1; echo ${PIPESTATUS[0]}'],
  ['push-pipe', 'Bash', '{ git push origin HEAD | tail -1; }; deploy'],
  [null, 'Bash', '{ git push origin HEAD | tail -1; }; echo ${PIPESTATUS[0]}'],
  [null, 'Bash', 'echo y | git push origin HEAD && deploy'],
  ['push-pipe', 'Bash', "echo 'open ; git push origin HEAD | tail -1"],
  // add-all
  ['add-all', 'Bash', 'git add -A'],
  ['add-all', 'Bash', 'git add .'],
  ['add-all', 'PowerShell', 'git add --all; git commit -m x'],
  ['add-all', 'Bash', 'git add src/a.ts . && git commit -m x'],
  ['add-all', 'PowerShell', 'git add -A .'],
  ['add-all', 'Bash', 'git add -A -- .'],
  ['add-all', 'PowerShell', 'git add -A . src/a.ts'],
  ['add-all', 'PowerShell', 'git add -A "."'],
  [null, 'Bash', 'git add src/a.ts ./b.ts'],
  [null, 'Bash', 'git add .gitignore .claude/settings.json'],
  [null, 'Bash', 'git add -A src/a.ts src/b.ts'],
  [null, 'PowerShell', 'git add -A market/index.json README.md'],
  [null, 'PowerShell', 'git add --all -- src/a.ts'],
  [null, 'PowerShell', "$msg = @'\n一次 git add . 会把凭据提交进仓库\ngit add -A\n'@\nSet-Content -Path notes.txt -Value $msg -Encoding utf8"],
  [null, 'PowerShell', "@'\ngit add -A\n'@ | Add-Content notes.md"],
  // no-verify
  ['no-verify', 'Bash', 'git commit -m "x" --no-verify'],
  ['no-verify', 'PowerShell', 'git push --no-verify origin main'],
  ['no-verify', 'Bash', `ssh host 'cd /srv/r && git push --no-verify origin main'`],
  [null, 'Bash', 'git commit -m "不再允许 --no-verify"'],
  [null, 'PowerShell', "git commit -m '不再允许 --no-verify'"],
  [null, 'Bash', 'git commit -m "说明 --no-verify 不许用"'.replace(' --no-verify', '')],
  // checkout-dir
  ['checkout-dir', 'Bash', 'git checkout -- .'],
  ['checkout-dir', 'Bash', 'git checkout -- apps/web/'],
  ['checkout-dir', 'Bash', 'git restore .'],
  [null, 'Bash', 'git checkout -- pnpm-lock.yaml'],
  [null, 'Bash', 'git checkout -b fix-1 origin/main'],
  [null, 'Bash', 'git checkout main'],
  // rerun-full
  ['rerun-full', 'Bash', 'gh run rerun 123456789'],
  [null, 'Bash', 'gh run rerun 123456789 --failed'],
  [null, 'Bash', 'gh run rerun --job 123'],
  [null, 'Bash', 'git commit -m "说明 gh run rerun 123 的代价"'],
  // bare-python（只在 python 是商店占位程序时生效）
  ['bare-python', 'Bash', 'python -c "print(1)"', STUB],
  ['bare-python', 'Bash', "cd x && python - <<'EOF'", STUB],
  [null, 'Bash', 'python -c "print(1)"', NONE],
  [null, 'Bash', 'backend/venv/Scripts/python.exe -m pytest', STUB],
  [null, 'PowerShell', 'python -c "print(1)"', STUB],
  // exit-after-pipe
  ['exit-after-pipe', 'Bash', 'npx tsc --noEmit 2>&1 | head -20; echo "exit=$?"'],
  ['exit-after-pipe', 'Bash', 'pytest -q | tail -5 && echo $?'],
  [null, 'Bash', 'npx tsc --noEmit > /tmp/tsc.log 2>&1; echo "exit=$?"'],
  [null, 'Bash', 'npx tsc --noEmit 2>&1 | head -20; echo "exit=${PIPESTATUS[0]}"'],
  [null, 'Bash', 'set -o pipefail; pytest | tail -5; echo $?'],
  [null, 'Bash', 'make || true; echo $?'],
  [null, 'Bash', 'grep -cE "foo|bar" app.log; echo "exit=$?"'],
  [null, 'Bash', `grep -E 'error|warn' build.log > out.txt; echo $?`],
  [null, 'Bash', 'node -e "console.log(1|2)"; echo $?'],
  ['exit-after-pipe', 'Bash', `grep -E 'a|b' x | wc -l; echo "exit=$?"`],
  // ps-text-write-bash（只在 Windows；DSH 的 pwsh 7 默认 UTF-8，不再拦 Set-Content / Out-File）
  [null, 'PowerShell', '(Get-Content a.md -Raw) -replace "x","y" | Set-Content a.md -Encoding utf8'],
  [null, 'PowerShell', '"hi" | Out-File notes.txt'],
  [null, 'PowerShell', 'Set-Content -Path $p -Value $t -Encoding utf8NoBOM'],
  [null, 'PowerShell', 'Get-Content a.md -TotalCount 5'],
  ['ps-text-write-bash', 'Bash', 'powershell -c "Get-Content a.md | Set-Content b.md"', WIN],
  [null, 'Bash', 'pwsh -NoProfile -Command "Set-Content -Path a.md -Value hi -Encoding utf8"', WIN],
  [null, 'Bash', 'powershell -c "Get-Content a.md | Set-Content b.md"', NONE],
  [null, 'Bash', 'grep -n Set-Content docs/notes.md'],
  // psql-c-cjk（只在 Windows）
  ['psql-c-cjk', 'Bash', `psql -U app -d app -c "UPDATE t SET title='追踪矩阵' WHERE id=1"`, WIN],
  ['psql-c-cjk', 'Bash', `ssh root@host "echo ok" && psql -U app -c "UPDATE t SET title='追踪矩阵'"`, WIN],
  [null, 'Bash', `ssh -i key root@host "cd /opt/app && docker compose exec -T postgres psql -U app -c \\"select * from t where name='原型'\\""`, WIN],
  [null, 'Bash', `ssh root@host 'psql -U app -c "select 1 from t where n=中文"'`, WIN],
  [null, 'Bash', `psql -U app -d app -c "UPDATE t SET title='追踪矩阵' WHERE id=1"`, NONE],
  [null, 'Bash', 'psql -U app -d app -c "SELECT count(*) FROM t"', WIN],
  [null, 'Bash', 'psql -U app -d app -f fix.sql', WIN],
  // heredoc-backslash（只在 Windows；只拦不带引号的定界符）
  // 实测（2026-12-14，本机 Git Bash，od -c 看字节）：<<'EOF' 原样保留两个反斜杠；<<EOF 把 \\ 压成 \；\n 两种都不变
  ['heredoc-backslash', 'Bash', "cat > re.ts <<EOF\nexport const R = /a\\\\b/\nEOF", WIN],
  ['heredoc-backslash', 'Bash', "python - <<-PY\n\tprint('a\\\\b')\n\tPY", WIN],
  [null, 'Bash', "cat > re.ts <<'EOF'\nexport const R = /a\\\\b/\nEOF", WIN],
  [null, 'Bash', "python - <<'EOF'\nprint('a\\nb')\nEOF", WIN],
  [null, 'Bash', "cat > a.txt <<EOF\nplain\nEOF\nnode -e 'x' # \\\\ 在结束标记之后", WIN],
  [null, 'Bash', 'echo a <<< "b\\\\c"', WIN],
  [null, 'Bash', "git commit -q -F - <<'EOF'\n说明第一行\n\n说明第二行\nEOF", WIN],
  [null, 'Bash', "cat > re.ts <<'EOF'\nexport const R = /a\\\\b/\nEOF", NONE],
  // git-ssh-command-empty
  ['git-ssh-command-empty', 'Bash', 'GIT_SSH_COMMAND= git pull -q --rebase origin main && git push -q origin HEAD:main'],
  ['git-ssh-command-empty', 'Bash', "cd x; GIT_SSH_COMMAND='' git push origin HEAD"],
  ['git-ssh-command-empty', 'Bash', 'export GIT_SSH_COMMAND='],
  [null, 'Bash', 'GIT_SSH_COMMAND="ssh -i ~/.ssh/k" git pull origin main'],
  [null, 'Bash', "GIT_SSH_COMMAND='ssh -o StrictHostKeyChecking=no' git push origin HEAD"],
  [null, 'Bash', 'echo $GIT_SSH_COMMAND'],
  // P17：heredoc 正文里的字样不算命令（写进文档、提交说明）
  [null, 'Bash', "cat >> traps.md <<'EOF'\n- 有人把 psql -c 中文 当命令；git push origin x | tail -1; echo $?\nEOF", WIN],
  [null, 'Bash', "cat > notes.md <<'EOF'\ngit add -A 与 git push --no-verify 都不要用\nEOF"],
  ['add-all', 'Bash', "git add -A <<'EOF'\nx\nEOF"],
  ['push-pipe', 'Bash', "cat > n.md <<'EOF'\nhello\nEOF\ngit push origin HEAD | tail -1"],
  // heredoc-too-long（只在 Windows）
  ['heredoc-too-long', 'Bash', `cat > big.txt <<'EOF'\n${LONG}\nEOF`, WIN],
  [null, 'Bash', `echo ${LONG}`, WIN],
  [null, 'Bash', "cat > small.txt <<'EOF'\nhello\nEOF", WIN],
  // remote-pgrep-f
  ['remote-pgrep-f', 'Bash', `ssh root@host 'while pgrep -f "deploy.sh"; do sleep 5; done'`],
  ['remote-pgrep-f', 'Bash', `ssh -i key root@host "pkill -f probe2"`],
  [null, 'Bash', `ssh root@host 'while kill -0 4242 2>/dev/null; do sleep 20; done'`],
  [null, 'Bash', 'pgrep -f vitest'],
  // docker-exec-no-i
  ['docker-exec-no-i', 'Bash', "docker exec pg psql -U app <<'SQL'\nSELECT 1;\nSQL"],
  ['docker-exec-no-i', 'Bash', 'cat fix.sql | docker exec pg psql -U app'],
  ['docker-exec-no-i', 'Bash', 'docker exec pg psql -U app < fix.sql'],
  [null, 'Bash', "docker exec -i pg psql -U app <<'SQL'\nSELECT 1;\nSQL"],
  [null, 'Bash', 'cat fix.sql | docker exec -i pg psql -U app'],
  [null, 'Bash', 'docker exec pg psql -U app -c "SELECT 1"'],
  [null, 'Bash', 'docker exec pg psql -U app -c "select 1 where a < b"'],
  // git-archive-crlf（只在 Windows）
  ['git-archive-crlf', 'Bash', 'git archive --format=tar.gz -o out.tar.gz HEAD', WIN],
  ['git-archive-crlf', 'PowerShell', 'git archive HEAD | ssh host "tar -xz -C /srv"', WIN],
  [null, 'Bash', 'git -c core.autocrlf=false -c core.eol=lf archive --format=tar.gz -o out.tar.gz HEAD', WIN],
  [null, 'Bash', 'git archive HEAD yubo-go | tar -x -C $tmp', WIN],
  [null, 'PowerShell', 'git archive HEAD yubo-go | tar -x -C $tmp', WIN],
  [null, 'PowerShell', "Select-String -Path deploy.ps1 -Pattern 'git archive'", WIN],
  [null, 'Bash', 'git archive --format=tar.gz -o out.tar.gz HEAD', NONE],
  // rebase-then-push
  ['rebase-then-push', 'Bash', 'git pull --rebase --autostash origin main; git push origin HEAD:main'],
  ['rebase-then-push', 'Bash', 'git rebase origin/main; git push -f origin fix-1'],
  [null, 'Bash', 'git pull -q --rebase origin main && git push -q origin HEAD:main'],
  [null, 'Bash', 'if git pull -q --rebase origin main; then git push origin HEAD:main; else echo REBASE_FAILED; fi'],
  [null, 'Bash', 'git commit -m "说明 git rebase x; git push y 的坑"'],
  // if-cond-pipe
  ['if-cond-pipe', 'Bash', 'if git pull --rebase origin main 2>&1 | tail -1; then git push origin HEAD:main; fi'],
  ['if-cond-pipe', 'Bash', 'while git fetch origin | grep -q x; do sleep 5; done'],
  [null, 'Bash', 'if git pull -q --rebase origin main; then git push origin HEAD:main; fi'],
  [null, 'Bash', 'if git diff --quiet || false; then echo clean; fi'],
  [null, 'Bash', 'if echo "$out" | grep -q ok; then echo yes; fi'],
  [null, 'Bash', 'if git grep -qE "foo|bar" -- src; then echo hit; fi'],
  [null, 'Bash', `while git log --grep='a|b' -1 >/dev/null; do sleep 1; done`],
  // push-then-continue
  ['push-then-continue', 'Bash', 'git push -q origin HEAD:main; git push aliyun HEAD:main'],
  ['push-then-continue', 'Bash', 'git push origin HEAD:main; python scripts/claim.py done task-1'],
  ['push-then-continue', 'Bash', 'git push origin HEAD:main; git worktree remove ../repo-r1; git branch -d r1'],
  [null, 'Bash', 'git push -q origin HEAD:main; echo "push exit $?"; git log -1 --oneline'],
  [null, 'Bash', 'git push origin HEAD:main && python scripts/claim.py done task-1'],
  [null, 'Bash', 'if git push origin HEAD:main; then python scripts/claim.py done task-1; fi'],
  [null, 'Bash', 'git commit -m "docs: 不要写 git push origin main; git push backup main"'],
  // reset-hard-undo
  ['reset-hard-undo', 'Bash', 'git reset --hard HEAD~1'],
  ['reset-hard-undo', 'PowerShell', 'git reset HEAD^ --hard'],
  [null, 'Bash', 'git reset --soft HEAD~1'],
  [null, 'Bash', 'git reset --hard origin/main'],
  [null, 'Bash', 'git commit -m "不要 git reset --hard HEAD~1"'],
  // closing-keyword-negated
  ['closing-keyword-negated', 'Bash', 'git commit -m "临时绕过（Fixes #676 待改回后关闭，本提交不关）"'],
  ['closing-keyword-negated', 'Bash', 'git commit -m "workaround, closes #12 later, do not close yet"'],
  [null, 'Bash', 'git commit -m "修复导出（Fixes #676）"'],
  [null, 'Bash', 'git commit -m "临时绕过，不关单（见 #676）"'],
  ['closing-keyword-negated', 'Bash', "git commit -F - <<'EOF'\n临时绕过\nFixes #12 待改回后关闭，本提交不关\nEOF"],
  [null, 'Bash', "git commit -F - <<'EOF'\n修复导出\nFixes #12\nEOF"],
  // remote-compose-up
  ['remote-compose-up', 'Bash', `ssh -i key root@host "cd /opt/app && docker compose up -d grafana backup"`],
  ['remote-compose-up', 'Bash', `ssh root@host 'docker compose up -d --remove-orphans'`],
  [null, 'Bash', `ssh root@host 'cd /opt/app && docker compose up -d --no-deps grafana'`],
  [null, 'Bash', `ssh root@host 'docker compose up -d --dry-run grafana'`],
  [null, 'Bash', 'docker compose up -d'],
  [null, 'Bash', `ssh root@host 'docker compose ps'`],
  // dq-backtick
  ['dq-backtick', 'Bash', 'node -e "const s = `x`; console.log(s)"'],
  ['dq-backtick', 'Bash', 'backend/venv/Scripts/python.exe -c "print(\'`a`\')"'],
  ['dq-backtick', 'Bash', 'git commit -q -m "docs: 订正 `foo.ts::bar`"'],
  [null, 'Bash', "node -e 'const s = `x`; console.log(s)'"],
  [null, 'Bash', 'node -e "console.log(\\`x\\`)"'],
  [null, 'Bash', 'node -e "console.log(1)" && echo `date`'],
  // quotepath-pipe
  ['quotepath-pipe', 'Bash', 'git diff --name-only base..HEAD | while read f; do grep -q "$f" docs/m.md && echo "$f"; done'],
  ['quotepath-pipe', 'Bash', 'git grep -l TODO | xargs wc -l'],
  [null, 'Bash', 'git -c core.quotepath=false diff --name-only base..HEAD | while read f; do echo "$f"; done'],
  [null, 'Bash', 'git diff --name-only base..HEAD | head -20'],
  [null, 'Bash', 'git ls-files -z | xargs -0 wc -l'],
  // msys-ref-path（只在 Windows）
  ['msys-ref-path', 'Bash', 'git show origin/main:.relay/sets/a.json | node x.mjs', WIN],
  [null, 'Bash', 'MSYS_NO_PATHCONV=1 git show origin/main:.relay/sets/a.json', WIN],
  [null, 'Bash', 'export MSYS_NO_PATHCONV=1; git show origin/main:docs/a.md', WIN],
  [null, 'Bash', 'git show HEAD:docs/a.md', WIN],
  [null, 'Bash', 'git show origin/main:.relay/sets/a.json', NONE],
  // no-verify（#8：--no-verify-xxx 不是 --no-verify）
  ['no-verify', 'Bash', 'git commit -m "x" --no-verify', NONE],
  [null, 'Bash', 'git commit --no-verify-xxx', NONE],
  [null, 'Bash', 'git commit -m "不要用 --no-verify"', NONE],
  // exit-after-pipe（#9：最后一段不是过滤命令时 $? 是真的）
  ['exit-after-pipe', 'Bash', 'pnpm test | tail -5; echo $?', NONE],
  [null, 'Bash', 'printf x | sh hook.sh; echo $?', NONE],
  [null, 'Bash', 'grep -cE "foo|bar" x; echo $?', NONE],
  // py-stdin-cjk（实测不按 UTF-8 解码才启用）
  ['py-stdin-cjk', 'Bash', "backend/venv/Scripts/python.exe - <<'EOF'\ns = open('a.md', encoding='utf-8').read()\nprint('锚点' in s)\nEOF", NOT_UTF8],
  [null, 'Bash', "PYTHONUTF8=1 backend/venv/Scripts/python.exe - <<'EOF'\nprint('锚点')\nEOF", NOT_UTF8],
  [null, 'Bash', "backend/venv/Scripts/python.exe - <<'EOF'\nprint('anchor')\nEOF", NOT_UTF8],
  [null, 'Bash', "backend/venv/Scripts/python.exe - <<'EOF'\nprint('锚点')\nEOF", NONE],
  [null, 'Bash', "backend/venv/Scripts/python.exe - <<'EOF'\nprint('锚点')\nEOF", WIN],
  // mklink-relative
  ['mklink-relative', 'PowerShell', 'cmd /c "mklink /J C:\\a\\link node_modules"', NONE],
  [null, 'Bash', 'cmd /c "mklink /J C:\\a\\link D:\\x\\node_modules"', NONE],
  [null, 'Bash', 'cmd /c "mklink /D C:\\a\\link relative"', NONE],
  [null, 'Bash', 'git commit -m "mklink /J C:\\a\\link relative"', NONE],
  // bg-full-test（只在接力链项目、后台执行时拦）
  ['bg-full-test', 'Bash', 'pnpm test', RELAY, { background: true }],
  ['bg-full-test', 'PowerShell', 'vitest run', RELAY, { background: true }],
  [null, 'Bash', 'pnpm test', RELAY, { background: false }],
  [null, 'Bash', 'pnpm test', NONE, { background: true }],
  [null, 'Bash', 'pnpm vitest run src/a.test.ts', RELAY, { background: true }],
  [null, 'Bash', 'pnpm vitest run --shard=1/4', RELAY, { background: true }],
  [null, 'Bash', 'git commit -m "后台别跑 pnpm test"', RELAY, { background: true }],
  // read-credential-file
  ['read-credential-file', 'Bash', 'cat docs/password.txt', NONE],
  ['read-credential-file', 'PowerShell', 'Get-Content C:\\Users\\me\\.ssh\\id_rsa', NONE],
  ['read-credential-file', 'Bash', 'head -n 1 config/secret.json', NONE],
  [null, 'Bash', 'ssh -i ~/.ssh/id_rsa user@host', NONE],
  [null, 'Bash', 'cat src/password.service.ts', NONE],
  [null, 'Bash', 'git commit -m "cat docs/password.txt"', NONE],
]

test('规则表：该拦的拦、不该拦的放', () => {
  for (const [want, tool, command, conds, call] of CASES) {
    assert.deepEqual([command, check(tool, command, conds ?? NONE, call ?? { background: false })?.id ?? null], [command, want])
  }
})

test('stripHeredocs：剥正文与结束标记，保留命令行；未结束的剥到末尾', () => {
  assert.equal(stripHeredocs("cat <<'EOF'\na\nEOF\nls"), "cat <<'EOF'\nls")
  assert.equal(stripHeredocs('cat <<-X\n\tbody\n\tX\nls'), 'cat <<-X\nls')
  assert.equal(stripHeredocs("cat <<'EOF'\nEOF-not-end\nEOF\nls"), "cat <<'EOF'\nls")
  assert.equal(stripHeredocs("a <<A; b <<B\n1\nA\n2\nB\nls"), 'a <<A; b <<B\nls')
  assert.equal(stripHeredocs("cat <<'EOF'\nno end"), "cat <<'EOF'")
  assert.equal(stripHeredocs('cat <<< "x"\nls'), 'cat <<< "x"\nls')
})

test('stripPowerShellHereStrings：剥正文，保留开头行和结束行之后的代码；未结束剥到末尾', () => {
  assert.equal(stripPowerShellHereStrings("$m = @'\ngit add -A\n'@\nSet-Content a.txt $m"), "$m = @'\n\nSet-Content a.txt $m")
  assert.equal(stripPowerShellHereStrings('$m = @"\nline with git add -A\n"@ | Out-File a.txt'), '$m = @"\n | Out-File a.txt')
  assert.equal(stripPowerShellHereStrings("@'\nno end"), "@'")
  assert.equal(stripPowerShellHereStrings("Write-Host @'\nplain'@"), "Write-Host @'")
  assert.equal(stripPowerShellHereStrings("git add -A"), 'git add -A')
})

test('stripQuotes：清空引号里的数据和注释；会执行的部分照留；未闭合原样保留', () => {
  assert.equal(stripQuotes(`a 'x | y' b`), `a '' b`)
  assert.equal(stripQuotes(`echo "exit=\${PIPESTATUS[0]} $x|y $?"`), `echo "\${PIPESTATUS[0]}$x$?"`)
  assert.equal(stripQuotes(`echo "a \\" | b" | c`), `echo "" | c`)
  assert.equal(stripQuotes(`echo \\" | b`), `echo \\" | b`)
  assert.equal(stripQuotes(`echo "it's" 'a"b' | c`), `echo "" '' | c`)
  assert.equal(stripQuotes(`echo $'it\\'s' | c`), `echo $'' | c`)
  assert.equal(stripQuotes(`echo 'open | x`), `echo 'open | x`)
  assert.equal(stripQuotes(`ls # don't | x\necho 'a|b'`), `ls #\necho ''`)
  assert.equal(stripQuotes(`echo \${#a} 'x'`), `echo \${#a} ''`)
  assert.equal(stripQuotes(`x="$(a | b)" y="c|d"`), `x="$(a | b)" y=""`)
  assert.equal(stripQuotes(`ssh h 'a | grep "x|y"' | z 'q'`), `ssh h ' a | grep "" ' | z ''`)
  assert.equal(stripQuotes(`docker exec c sh -c "a | b 'p|q'"`), `docker exec c sh -c " a | b '' "`)
  assert.equal(stripQuotes('a \\\n| b \\x'), 'a  | b \\x')
})

test('stripQuotes：PowerShell 引号语义（反引号转义、单引号双写、$(…) 保留）', () => {
  assert.equal(stripQuotes('git commit -m "a`nb --no-verify"', true), 'git commit -m ""')
  assert.equal(stripQuotes('git commit -m "x `" --no-verify here"', true), 'git commit -m ""')
  assert.equal(stripQuotes("git commit -m 'it''s --no-verify'", true), "git commit -m ''")
  assert.equal(stripQuotes('git commit -m "see $(git reset --hard HEAD~1)"', true), 'git commit -m "see $(git reset --hard HEAD~1)"')
  assert.equal(stripQuotes('Write-Host "a`n b"; git add -A', true), 'Write-Host ""; git add -A')
})

test('check：PowerShell 双引号里带反引号转义的说明文字不误拦', () => {
  assert.equal(check('PowerShell', 'git commit -m "说明：不要用 --no-verify`n也不要用 git reset --hard HEAD~1"', NONE), undefined)
  assert.equal(check('PowerShell', 'git commit -m "x" --no-verify', NONE)?.id, 'no-verify')
  assert.equal(check('PowerShell', 'git reset --hard HEAD~1', NONE)?.id, 'reset-hard-undo')
})

test('hitContext：命中处前后各 80 字；超长命中段只留头尾', () => {
  const rule = RULES.find(r => r.id === 'add-all')
  assert.ok(hitContext(rule, 'echo hi && git add -A && echo done').includes('git add -A'))
  assert.equal(hitContext(rule, 'git status'), '')
  const longRule = { scope: 'command', match: /x+/ }
  const long = hitContext(longRule, `${'a'.repeat(90)}${'x'.repeat(300)}${'b'.repeat(90)}`)
  assert.ok(long.includes('x'.repeat(120)) && long.includes('…') && long.includes('x'.repeat(120)))
})

test('拒绝日志：一行 = 时间、规则 id、命令前 200 字、命中片段；追加不覆盖；写失败不抛', async () => {
  const line = formatDenial('add-all', 'git add -A\n' + 'x'.repeat(300), 'git add -A\n\tmore', new Date('2026-12-14T00:00:00Z'))
  const [t, id, cmd, hit] = line.trimEnd().split('\t')
  assert.equal(t, '2026-12-14T00:00:00.000Z')
  assert.equal(id, 'add-all')
  assert.equal(cmd.length, 200)
  assert.equal(cmd.startsWith('git add -A x'), true)
  assert.equal(hit, 'git add -A more')

  const dir = await mkdtemp(join(tmpdir(), 'dev-guard-log-'))
  try {
    const file = join(dir, 'nested', 'denials.log')
    await logDenial('add-all', 'git add -A', 'git add -A', file)
    await logDenial('rerun-full', 'gh run rerun 1', 'gh run rerun 1', file)
    const lines = (await readFile(file, 'utf8')).trimEnd().split('\n')
    assert.deepEqual(lines.map(l => l.split('\t')[1]), ['add-all', 'rerun-full'])
    assert.deepEqual(lines.map(l => l.split('\t')[3]), ['git add -A', 'gh run rerun 1'])

    const blocker = join(dir, 'blocker')
    await writeFile(blocker, 'not a directory', 'utf8')
    await logDenial('x', 'y', '', join(blocker, 'denials.log')) // 写失败：不抛
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('每条规则都至少有一个该拦的例子（新规则不能没测试就进表）', () => {
  const covered = new Set(CASES.map(c => c[0]).filter(Boolean))
  assert.deepEqual(RULES.filter(r => !covered.has(r.id)).map(r => r.id), [])
})

test('check：PowerShell 默认剥 here-string，full 规则仍看全文', () => {
  const cmd = "$msg = @'\ngit add -A\ngit push origin main | tail -1\n'@\nSet-Content -Path a.txt -Value $msg"
  assert.equal(check('PowerShell', cmd, NONE), undefined)
  const commit = "git commit -F - <<'EOF'\n临时绕过（Fixes #12 待改回后关闭，本提交不关）\nEOF"
  assert.equal(check('PowerShell', commit, NONE)?.id, 'closing-keyword-negated')
})
