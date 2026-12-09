/** 办公工具的技能实读凭据：正文、根快照及 pi 代次变化后要求重新读取，主子会话共用。 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { LoadedSkillResult, SkillStore } from '../../skills/store'

export const OFFICE_PRODUCTION_SKILLS: ReadonlySet<string> = new Set(['pdf', 'docx', 'pptx', 'xlsx'])
export function officeStaticToolsEnabled(): boolean { return process.env.COGENT_OFFICE_STATIC_TOOLS !== '0' }
const rootsKey = (roots: readonly string[]) => JSON.stringify(roots.map(root => process.platform === 'win32' ? resolve(root).toLowerCase() : resolve(root)))

export class OfficeSkillGuard {
  private readonly reads = new Map<string, { sha256: string; filePath: string; roots: string; generation: object }>()
  constructor(private readonly store: SkillStore, private readonly roots: () => readonly string[], private readonly generation: () => object | undefined) {}
  record(skill: Pick<LoadedSkillResult, 'name' | 'pluginId'> & Partial<Pick<LoadedSkillResult, 'sourceSha256' | 'filePath' | 'truncated'>>): void {
    if (!OFFICE_PRODUCTION_SKILLS.has(skill.name) || skill.sourceSha256 === undefined || skill.filePath === undefined || skill.truncated) return
    const generation = this.generation()
    if (generation === undefined) return
    const ref = skill.pluginId === undefined ? skill.name : `${skill.pluginId}:${skill.name}`
    this.reads.set(ref, { sha256: skill.sourceSha256, filePath: skill.filePath, roots: rootsKey(this.roots()), generation })
  }
  active(): boolean {
    const roots = this.roots(), generation = this.generation(), snapshot = this.store.snapshotMany(roots)
    for (const [ref, read] of this.reads) {
      const current = this.store.findSkillByRef(snapshot, ref)
      if (current === undefined || read.generation !== generation || read.roots !== rootsKey(roots) || current.filePath !== read.filePath) { this.reads.delete(ref); continue }
      try {
        if (createHash('sha256').update(readFileSync(current.filePath)).digest('hex') === read.sha256) return true
      } catch { /* 禁用/卸载/写入中，旧凭据当次失效。 */ }
      this.reads.delete(ref)
    }
    return false
  }
  clear(): void { this.reads.clear() }
}
