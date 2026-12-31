import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { lstat, realpath, access, mkdtemp, rm, readFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { assertFiltersRun, groupBranch, registeredWorktrees } from './worktree.js'
import { underPrefixes } from './verify.js'
import { gitAsync, withoutRepository } from './git.js'

async function git(cwd,...args) {
  const {stdout}=await gitAsync(['--literal-pathspecs',...args],{cwd,timeout:30000,maxBuffer:2**21})
  return stdout
}

export async function gitDirectories(cwd){
  const [dir,common]=(await git(cwd,'rev-parse','--path-format=absolute','--git-dir','--git-common-dir')).trim().split(/\r?\n/)
  if(!dir || !common)throw Error('无法确认 Git 元数据目录')
  return {dir,common}
}

// The checkout was just created. Read its pointer instead of spawning Git again.
export async function checkNewCheckout(tree){
  const pointer=await readFile(join(tree.path,'.git'),'utf8')
  if(!pointer.startsWith('gitdir: '))throw Error('工作树 Git 目录指针异常')
  const dir=resolve(tree.path,pointer.slice(8).trim())
  try{await access(tree.path,constants.W_OK)}catch{throw Error('工作目录不可写')}
  try{await access(dir,constants.W_OK)}catch{throw Error('宿主无法写入 Git 元数据目录')}
  try{
    await lstat(join(dir,'index.lock'))
    throw Error('Git 索引锁被占用')
  }catch(error){if(error.code!=='ENOENT')throw error}
}

// Host access only. A sandboxed worker must test from its own process too.
export async function deliveryCheck(cwd) {
  const {dir,common}=await gitDirectories(cwd)
  try { await access(cwd,constants.W_OK) } catch {return {common,issue:'工作目录不可写'}}
  try {
    await lstat(join(dir,'index.lock'))
    return {common,issue:'Git 索引正在加锁，请等待并核对占用进程'}
  }catch(e){if(e.code!=='ENOENT')return {common,issue:'Git 元数据无法读取'}}
  try{await git(cwd,'add','--dry-run','--','.')}
  catch(e){return {common,issue:/^the git filter /.test(e.stderr)?e.stderr.split('\n')[0]:/ENOSPC|no space/i.test(e.stderr)?'磁盘空间不足':'Git 元数据不可写或索引不可用'}}
  return {common}
}

const excluded=/(^|\/)(node_modules|\.pnpm-store|\.git|\.relay|\.env(?:\.[^/]*)?|\.cache|\.npmrc|\.yarn|dist|coverage)(\/|$)|\.(pem|key|pfx)$/i
const trackedExcluded=/(^|\/)(node_modules|\.pnpm-store|\.git|\.relay|\.env(?:\.[^/]*)?|\.cache|\.npmrc|\.yarn)(\/|$)|\.(pem|key|pfx)$/i
/**
 * What a group's worktree holds beyond its commit, and which of it the host may commit.
 * P52: build output git already tracks (dist/, coverage/) is the project's own; only new build output stays behind.
 * @param {string} root - the group's worktree.
 * @returns {Promise<{ paths: Array<string>, kept: (path: string) => boolean }>} every changed, deleted or new path, sorted.
 */
async function workOf(root) {
  const list = async (...flags) => new Set((await git(root, 'ls-files', ...flags, '-z')).split('\0').filter(Boolean))
  const tracked = await list('-m', '-d')
  const paths = [...new Set([...tracked, ...await list('-o', '--exclude-standard')])].sort()
  return { paths, kept: p => !(tracked.has(p) ? trackedExcluded : excluded).test(p) }
}
// A lost reply may be retried after restart. A receipt is evidence of a past
// commit only. Never stage or execute a verification command on this path.
export async function replayCandidate({chainId,groupId,cwd,tree,receipt,checkIdle}) {
  checkIdle()
  const branch=groupBranch(chainId,groupId)
  if(tree.branch!==branch || receipt.branch!==branch || receipt.commit!==tree.base ||
     !(await registeredWorktrees(cwd)).has(resolve(tree.path)) ||
     await realpath((await gitDirectories(tree.path)).common)!==await realpath((await gitDirectories(cwd)).common) ||
     (await git(tree.path,'branch','--show-current')).trim()!==branch ||
     (await git(tree.path,'log','-1','--format=%H %P')).trim()!==receipt.commit+' '+receipt.base ||
     (await git(tree.path,'status','--porcelain','-z','--untracked-files=all'))){
    throw Error('候选提交后工作树已变化，请重新预览')
  }
  checkIdle()
  return {...receipt,replayed:true}
}

export async function deliverCandidate({chainId,groupId,cwd,tree,files,expected,checkIdle,commands=[]}){
  const root=tree.path,branch=groupBranch(chainId,groupId)
  const inspect=async()=>{
    checkIdle()
    if(tree.branch!==branch || !(await registeredWorktrees(cwd)).has(resolve(root)) ||
      (await git(root,'branch','--show-current')).trim()!==branch ||
      (await git(root,'rev-parse','HEAD')).trim()!==tree.base)throw Error('工作树、目标分支或基线已变化，请手工核对')
    const {issue,common}=await deliveryCheck(root)
    if(issue)throw Error(issue)
    if(await realpath(common)!==await realpath((await gitDirectories(cwd)).common))throw Error('Git 仓库不匹配')
    if(await git(root,'diff','--cached','--name-only','-z'))throw Error('存在暂存内容，请先手工核对')
  }
  await inspect()
  if(!files?.length)throw Error('没有明确的组文件范围')
  const prefix=relative(root,tree.sessionCwd||root).replaceAll('\\','/')
  const {paths,kept}=await workOf(root)
  const list=paths.filter(kept)
  if(!list.length || list.length>200)throw Error('没有可交付文件或超过 200 项，请手工检查')
  const hash=createHash('sha256').update(JSON.stringify([chainId,groupId,branch,tree.base,list,commands]))
  const canonical=await realpath(root)
  for(const p of list){
    if(/[\x00-\x1f]/.test(p) || !underPrefixes(p,files.map(f=>prefix?prefix+'/'+f:f)))throw Error('存在组范围外文件，未提交 '+p)
    const path=join(root,p)
    const info=await lstat(path).catch(e=>{if(e.code!=='ENOENT')throw e})
    if(info && (!info.isFile() || await realpath(path)!==resolve(canonical,p)))throw Error('拒绝链接或特殊文件 '+p)
    hash.update(JSON.stringify([p,info?.mode]))
  }
  // Stage into a throwaway index for an exact diff, including untracked source.
  const scratch=await mkdtemp(join(tmpdir(),'relay-candidate-'))
  let preview,diff
  try{
    const env={...withoutRepository(process.env),GIT_INDEX_FILE:join(scratch,'index')}
    const stage=async(...args)=>(await gitAsync(['--literal-pathspecs',...args],{cwd:root,env,timeout:30000,maxBuffer:2**21})).stdout
    await stage('read-tree',tree.base)
    await stage('add','-A','--',...list)
    preview=(await stage('write-tree')).trim()
    diff=await stage('diff','--no-ext-diff','--no-textconv','--cached','--no-renames',tree.base)
    if(!diff || diff.length>80000 || /Binary files .* differ/.test(diff))throw Error('无可见差异、含二进制文件或差异过长，请人工核对')
  }finally{await rm(scratch,{recursive:true,force:true})}
  const digest=hash.update(preview).digest('hex')
  const manifest={branch,base:tree.base,files:list,digest}
  if(!expected)return {...manifest,commands,diff}
  if(expected!==digest)throw Error('候选内容已变化，请重新预览')
  await inspect()
  checkIdle()
  await git(root,'add','-A','--',...list)
  // Never include unrelated paths or a worker edit made after the preview.
  const staged=(await git(root,'diff','--cached','--no-renames','--name-only','-z')).split('\0').filter(Boolean).sort()
  if((await git(root,'write-tree')).trim()!==preview || JSON.stringify(staged)!==JSON.stringify(list) || await git(root,'diff','--name-only','-z','--',...list))throw Error('索引与候选不一致，保留现场，请手动核对')
  checkIdle()
  if((await git(root,'branch','--show-current')).trim()!==branch || (await git(root,'rev-parse','HEAD')).trim()!==tree.base)throw Error('目标已变化，未提交')
  await git(root,'commit','-m','Relay '+groupId+' reviewed candidate','--',...list)
  const [commit,parent,treeId]=(await git(root,'log','-1','--format=%H %P %T')).trim().split(' ')
  if(parent!==tree.base || treeId!==preview || (await git(root,'branch','--show-current')).trim()!==branch)throw Error('提交后校验不符，请保留现场检查 Git 钩子与目标分支，勿重试')
  return {...manifest,commit}
}

/**
 * Review of 1.15.0 (H04): under the host's default sandbox a worker in a worktree group cannot commit (the repository's
 * git directory is outside what it may write), so once one of the group's features passes the host commits what the
 * worktree holds to the group branch. Everything git shows as changed or new is committed, as the verify run saw it,
 * except what `excluded` names (dependencies, secrets, the truth directory): those stay where they are, listed in `left`.
 * Not on a worktree of this repository, or not on the group branch: refused, nothing staged.
 * @param {{ cwd: string, tree: { path: string, branch: string }, message: string }} input - the workspace, the group's worktree, the commit message.
 * @returns {Promise<{ committed: false, left: Array<string> } | { committed: true, commit: string, files: Array<string>, left: Array<string> }>} outcome.
 */
export async function commitGroupWork({ cwd, tree, message }) {
  const root = tree.path
  if (!(await registeredWorktrees(cwd)).has(resolve(root))) throw Error(`${root} is not a worktree of this repository`)
  if ((await git(root, 'branch', '--show-current')).trim() !== tree.branch) throw Error(`the worktree ${root} is not on the group branch ${tree.branch}`)
  if (await realpath((await gitDirectories(root)).common) !== await realpath((await gitDirectories(cwd)).common)) throw Error('Git 仓库不匹配')
  const { paths, kept } = await workOf(root)
  const files = paths.filter(kept)
  const left = paths.filter(p => !kept(p))
  if (files.length === 0) return { committed: false, left }
  await gitAsync(['--literal-pathspecs', 'add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], { cwd: root, input: files.join('\0'), timeout: 60000, maxBuffer: 2 ** 21 })
  // A machine without a git identity still gets the commit, under the plugin's name.
  const named = await git(root, 'var', 'GIT_AUTHOR_IDENT').then(() => true, () => false)
  await gitAsync(['--literal-pathspecs', ...(named ? [] : ['-c', 'user.name=DSH relay', '-c', 'user.email=relay@localhost']), 'commit', '-q', '-m', message, '--pathspec-from-file=-', '--pathspec-file-nul'], { cwd: root, input: files.join('\0'), timeout: 60000, maxBuffer: 2 ** 21 })
  return { committed: true, commit: (await git(root, 'rev-parse', 'HEAD')).trim(), files, left }
}

/**
 * Review of 1.15.0 (H04): bring a merged group's branch up to the workspace's commit in its worktree (fast-forward only),
 * for a worker reworking a feature the check after the merge reopened: the sandbox keeps it from `git merge`.
 * @param {{ tree: { path: string, branch: string }, commit: string }} input - the group's worktree and the workspace's commit.
 * @returns {Promise<void>} rejects when the worktree is not on its branch or cannot fast-forward.
 */
export async function fastForwardGroup({ tree, commit }) {
  if ((await git(tree.path, 'branch', '--show-current')).trim() !== tree.branch) throw Error(`the worktree ${tree.path} is not on the group branch ${tree.branch}`)
  await assertFiltersRun(tree.path, commit)
  await git(tree.path, 'merge', '--ff-only', '-q', commit)
}

/**
 * DSH #6 M11: merge the workspace's commit into a group's branch, in its worktree, for a worker whose features need what
 * another group brought there: the sandbox keeps the worker from `git merge`. One that cannot be merged leaves the
 * worktree as it was.
 * @param {{ tree: { path: string, branch: string }, commit: string }} input - the group's worktree and the workspace's commit.
 * @returns {Promise<void>} rejects when it could not be merged.
 */
export async function bringIntoGroup({ tree, commit }) {
  if ((await git(tree.path, 'branch', '--show-current')).trim() !== tree.branch) throw Error(`the worktree ${tree.path} is not on the group branch ${tree.branch}`)
  await assertFiltersRun(tree.path, commit)
  const named = await git(tree.path, 'var', 'GIT_AUTHOR_IDENT').then(() => true, () => false)
  try {
    await gitAsync([...(named ? [] : ['-c', 'user.name=DSH relay', '-c', 'user.email=relay@localhost']), 'merge', '--no-edit', '-q', commit], { cwd: tree.path, timeout: 120000, maxBuffer: 2 ** 21 })
  } catch (error) {
    await git(tree.path, 'merge', '--abort').catch(() => { /* it did not start */ })
    throw error
  }
}
