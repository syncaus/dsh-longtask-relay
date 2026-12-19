// 读取随包发布的 harvest-rules 技能正文，注册到 DSH 的 skills 服务。
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const HARVEST_SKILL_FILE = fileURLToPath(new URL('../skills/harvest-rules/SKILL.md', import.meta.url))

/** 解析 SKILL.md 的 frontmatter（name / description）与正文。 */
export function loadHarvestSkill(file = HARVEST_SKILL_FILE) {
  const raw = readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(raw)
  if (!match) throw new Error(`${file} has no frontmatter`)
  const meta = {}
  for (const line of match[1].split('\n')) {
    const m = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line)
    if (m) meta[m[1]] = m[2].trim()
  }
  if (!meta.name || !meta.description) throw new Error(`${file} lacks name or description`)
  return { name: meta.name, description: meta.description, content: match[2].trim() }
}
