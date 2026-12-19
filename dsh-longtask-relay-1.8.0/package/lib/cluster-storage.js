import { statSync,statfsSync,realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { parse, dirname, join, relative, resolve, isAbsolute, sep, basename } from 'node:path'
import { statfs, stat, realpath, lstat, mkdir, opendir } from 'node:fs/promises'
import { createHash } from 'node:crypto'

const GiB = 1024 ** 3
const inside = (root, path) => {
  const rel = relative(root, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

// Probe an existing ancestor without creating a directory during preview.
export async function volume(path) {
  let dir = resolve(path)
  while (true) {
    try {
      const info = await stat(dir)
      if (!info.isDirectory()) throw new Error('工作树目录不是文件夹')
      const fs = await statfs(dir)
      return {free: fs.bavail * fs.bsize, path: resolve(await realpath(dir), relative(dir, path))}
    } catch (error) {
      if (error.code !== 'ENOENT' || dirname(dir) === dir) throw error
      dir = dirname(dir)
    }
  }
}

export async function storagePlan(config, active = 0, adjacent) {
  const root = config.worktreeRoot || adjacent
  if (!root) return
  const {free, path} = await volume(root)
  const reserve = config.worktreeReserveGiB
  const budget = config.worktreeBudgetGiB
  const capacity = Math.max(0, Math.floor((free / GiB - reserve) / budget))
  const available = Math.max(0, Math.min(config.worktreeConcurrency, capacity) - active)
  return {path, free, reserve, budget, active, available,...(!config.worktreeRoot?{adjacent:true}:{})}
}

export async function worktreeTarget(root, base, suffix) {
  if (!base) return root + suffix
  const canonical = await realpath(root)
  if (inside(canonical, (await volume(base)).path)) throw new Error('工作树存放目录必须在仓库之外')
  await mkdir(base, {recursive:true})
  const folder = await realpath(base)
  if (inside(canonical, folder)) throw new Error('工作树目录指向当前仓库')
  const key = createHash('sha256').update(canonical).digest('hex').slice(0, 10)
  const target = join(folder, basename(root) + '-' + key + suffix)
  if (dirname(target) !== folder) throw new Error('工作树名称无效')
  return target
}

// Do not follow links into package stores or other workspaces. Report logical
// bytes, not the amount deleting a hard-linked checkout would reclaim.
export async function measureTree(path, limit = 250000) {
  let bytes = 0, entries = 0, partial = false
  async function visit(folder) {
    for await (const entry of await opendir(folder)) {
      if (++entries > limit) { partial = true; break }
      if (entry.isSymbolicLink()) continue
      const child = join(folder,entry.name)
      try {
        if (entry.isDirectory()) await visit(child)
        else if (entry.isFile()) bytes += (await lstat(child)).size
      } catch { partial = true }
      if (entries > limit) break
    }
  }
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('工作树不可用')
  await visit(path)
  return {bytes,partial}
}

// Resolve existing ancestors first so junctions and nested mount points use the actual device.
export function diskGuard(config, {cwd, tree, common, cache, temp=tmpdir()}, probe=inspectDisk) {
  const buckets=new Map()
  const reserve=config.worktreeReserveGiB
  const budget=config.worktreeBudgetGiB
  const paths=[['工作树',tree,reserve+budget],['Git',common||cwd,Math.min(0.25,reserve)],['临时目录',temp,reserve],['缓存',cache,reserve]]
  for(const [name,path,need] of paths){
    if(!path)continue
    try{
      const {device,free}=probe(path)
      if(device==null || !Number.isFinite(free))throw Error('unknown')
      const row=buckets.get(device) || {paths:[],free,need:0}
      row.paths.push(name)
      row.need=Math.max(row.need,need)
      row.free=Math.min(row.free,free)
      buckets.set(device,row)
    }catch{return name+'容量未知，请检查目录和磁盘后重试'}
  }
  return [...buckets.values()].filter(x=>x.free<x.need*GiB)
    .map(x=>x.paths.join('/')+'所在卷剩余 '+(x.free/GiB).toFixed(2)+' GiB，需要 '+x.need+' GiB，请释放空间后重试').join('；')
}

function inspectDisk(path){
  let dir=resolve(path)
  for(;;){
    try{
      const stat=statSync(dir)
      if(!stat.isDirectory())throw Error('not directory')
      const fs=statfsSync(dir)
      return {device:stat.dev||parse(realpathSync(dir)).root,free:fs.bavail*fs.bsize}
    }catch(err){
      if(err.code!=='ENOENT'||dirname(dir)===dir)throw err
      dir=dirname(dir)
    }
  }
}

export function clusterDisks(config,cwd,tree){
  const cache=config.worktreeRoot ? join(config.worktreeRoot,'.pnpm-store') : process.env.npm_config_store_dir || process.env.npm_config_cache
  return {cwd,tree,cache}
}
export const noSpace=run=>run?.exitCode!==0 && /\bENOSPC\b|no space left on device|磁盘空间不足/i.test(run?.outputTail||'')
