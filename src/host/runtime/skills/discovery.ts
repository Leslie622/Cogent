/** 多源技能发现、真实路径去重与有界资源扫描。 */
import {
  loadSkillsFromDir
} from '@earendil-works/pi-coding-agent'
import {
  existsSync,
  readdirSync,
  realpathSync,
  statSync
} from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import type {
  SkillDiagnosticItem,
  SkillOrigin,
  SkillScope
} from '../../../protocol'
import { type PluginSkillRoot } from '../plugins/manifest'
import { diagnosticsToErrors, extractExtendedMeta, formatSkillSourceLabel, inspectInvalidSkillFile, translateSkillDiagnostic } from './frontmatter'
import { combineDescription, MAX_DESCRIPTION_CHARS } from './prompt'
import type { DiscoveredSkill, InvalidSkillRecord, SkillResourceScan } from './types'

export const MAX_RESOURCE_FILES = 100
interface SkillDiscoveryRoots { bundledDir?: string; pluginRoots?: (cwds: readonly string[]) => readonly PluginSkillRoot[]; userClaudeDir?: string; userEcoDir: string; userDir: string; customDirs: readonly string[] }


/** 附属文件统计扫描安全阀（仅统计超限数量与子目录分布，防止极端目录拖慢加载） */
export const MAX_RESOURCE_SCAN_COUNT = 5_000


/** 校验 target 严格位于 parentDir 内部（防符号链接或相对路径穿越删除） */
export function isStrictSubpath(parentDir: string, targetPath: string): boolean {
  const realParent = nativeRealpath(parentDir)
  const realTarget = nativeRealpath(targetPath)
  const prefix = realParent.endsWith(sep) ? realParent : `${realParent}${sep}`
  return realTarget !== realParent && realTarget.startsWith(prefix)
}


/** 安全取真实路径（遵守约定 §1.2 第 9 条：Windows 下用 realpathSync.native 展开 8.3 短名） */
export function nativeRealpath(targetPath: string): string {
  try {
    const real = realpathSync.native(targetPath)
    return process.platform === 'win32' ? real.toLowerCase() : real
  } catch {
    const absolute = resolve(targetPath)
    return process.platform === 'win32' ? absolute.toLowerCase() : absolute
  }
}


/**
 * 向上解析项目目录链至 `.git` worktree 根（返回顺序：远祖先 → 当前目录，使近者胜）。
 * 无 `.git` 标记时只包含当前目录本身（对标 zcode adapters/skills/roots.ts:74-86）。
 */
export function resolveProjectAncestors(cwd: string): string[] {
  const start = resolve(cwd)
  let worktreeRoot: string | null = null
  let cursor = start
  for (;;) {
    if (existsSync(join(cursor, '.git'))) {
      worktreeRoot = cursor
      break
    }
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  if (worktreeRoot === null) return [start]
  const dirs: string[] = []
  let current = start
  for (;;) {
    dirs.push(current)
    if (current === worktreeRoot || current === dirname(current)) break
    current = dirname(current)
  }
  return dirs.reverse()
}


/**
 * 扫描技能目录内的附属文件相对路径（不含 SKILL.md、隐藏目录、.git、node_modules，拒绝逃逸 symlink）。
 * 返回排序后的前 `limit` 条 POSIX 相对路径；若超出 `limit`，继续统计总数与被省略文件的子目录分布，避免静默截断。
 */
export function scanSkillResources(baseDir: string, limit: number = MAX_RESOURCE_FILES): SkillResourceScan {
  if (!existsSync(baseDir)) return { files: [], totalCount: 0, truncated: false, omittedBySubdir: {} }
  const realBase = nativeRealpath(baseDir)
  const files: string[] = []
  const omittedBySubdir: Record<string, number> = {}
  let totalCount = 0
  const visited = new Set<string>()
  const scanCap = Math.max(limit, MAX_RESOURCE_SCAN_COUNT)

  const walk = (dir: string): void => {
    const identity = nativeRealpath(dir)
    if (visited.has(identity)) return
    visited.add(identity)
    if (totalCount >= scanCap) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (totalCount >= scanCap) return
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const fullPath = join(dir, entry.name)
      const rel = relative(baseDir, fullPath).split(sep).join('/')
      if (rel === 'SKILL.md') continue
      try {
        const realPath = nativeRealpath(fullPath)
        const basePrefix = realBase.endsWith(sep) ? realBase : `${realBase}${sep}`
        if (realPath !== realBase && !realPath.startsWith(basePrefix)) continue
        const st = statSync(realPath)
        if (st.isDirectory()) {
          walk(fullPath)
        } else if (st.isFile()) {
          totalCount++
          if (files.length < limit) {
            files.push(rel)
          } else {
            const slash = rel.indexOf('/')
            const bucket = slash === -1 ? '.' : `${rel.slice(0, slash)}/`
            omittedBySubdir[bucket] = (omittedBySubdir[bucket] ?? 0) + 1
          }
        }
      } catch {
        continue
      }
    }
  }

  walk(baseDir)
  return { files, totalCount, truncated: totalCount > limit, omittedBySubdir }
}


/**
 * 列出技能目录内的附属文件相对路径（不含 SKILL.md、隐藏目录、.git、node_modules，拒绝逃逸 symlink）。
 * 返回排序后的 POSIX 相对路径数组，最多 `limit` 条。
 */
export function listSkillResources(baseDir: string, limit: number = MAX_RESOURCE_FILES): string[] {
  return scanSkillResources(baseDir, limit).files
}
export function discoverSkills(roots: SkillDiscoveryRoots, cwds: readonly string[] = []): {
  /** 按短名求值后的有效集（同名后者覆盖前者） */
  skills: DiscoveredSkill[]
  /** 全部发现记录（含被同名覆盖的插件技能）：限定引用 `<pluginId>:<name>` 必须仍能精确命中被遮蔽的内置版 */
  allSkills: DiscoveredSkill[]
  invalidSkills: InvalidSkillRecord[]
  errors: string[]
} {
  const errors: string[] = []
  const byName = new Map<string, DiscoveredSkill>()
  const allSkills: DiscoveredSkill[] = []
  const invalidSkills: InvalidSkillRecord[] = []
  const realPaths = new Set<string>()
  const seenInvalidPaths = new Set<string>()

  const addDir = (dir: string, scope: SkillScope, origin: SkillOrigin, pluginId?: string): void => {
    if (!existsSync(dir)) return
    const { skills, diagnostics } = loadSkillsFromDir({ dir, source: scope })
    errors.push(...diagnosticsToErrors(diagnostics))
    const diagsByPath = new Map<string, SkillDiagnosticItem[]>()
    const orderedDiagPaths: string[] = []
    for (const diag of diagnostics) {
      if (diag.path === undefined) continue
      const key = nativeRealpath(diag.path)
      let list = diagsByPath.get(key)
      if (list === undefined) {
        list = []
        diagsByPath.set(key, list)
        orderedDiagPaths.push(diag.path)
      }
      const translated = translateSkillDiagnostic(diag.message)
      if (!list.some((item) => item.message === translated)) {
        list.push({ severity: 'warning', message: translated })
      }
    }

    const readonly = origin !== 'cogent'
    const eco = origin === 'agents' || origin === 'claude'
    const loadedRealPaths = new Set<string>()
    for (const skill of skills) {
      const realPath = nativeRealpath(skill.filePath)
      loadedRealPaths.add(realPath)
      if (realPaths.has(realPath)) continue
      const skillDiagnostics: SkillDiagnosticItem[] = [...(diagsByPath.get(realPath) ?? [])]
      const existing = byName.get(skill.name)
      if (existing !== undefined) {
        errors.push(`技能 "${skill.name}" 同名冲突：${skill.filePath} 覆盖 ${existing.filePath}`)
        const collisionMsg = `已覆盖低优先级同名技能（${formatSkillSourceLabel(existing.scope, existing.origin)}）`
        if (!skillDiagnostics.some((item) => item.message === collisionMsg)) {
          skillDiagnostics.push({ severity: 'warning', message: collisionMsg })
        }
      }
      const ext = extractExtendedMeta(skill.filePath)
      // 清单单条描述超限会在 <available_skills> 里被静默截断，尾部的触发词与分流提示直接丢失（2026-12-08 对照：
      // 四套内置办公技能均超限）。仅模型可调用的技能才进清单，逐枚给出通用告警，让内置/插件/用户技能同一口径可见。
      if (!skill.disableModelInvocation) {
        const length = combineDescription({ ...skill, ...ext }).length
        if (length > MAX_DESCRIPTION_CHARS) {
          const message = `描述（含 when_to_use）共 ${length} 字符，超出技能清单单条上限 ${MAX_DESCRIPTION_CHARS}，清单展示时尾部会被截断；请精简 description / when_to_use`
          if (!skillDiagnostics.some((item) => item.message === message)) skillDiagnostics.push({ severity: 'warning', message })
        }
      }
      const discovered: DiscoveredSkill = {
        ...skill,
        scope,
        origin,
        readonly,
        eco,
        ...(pluginId !== undefined && { pluginId }),
        ...ext,
        ...(skillDiagnostics.length > 0 && { diagnostics: skillDiagnostics })
      }
      byName.set(skill.name, discovered)
      allSkills.push(discovered)
      realPaths.add(realPath)
    }

    for (const rawPath of orderedDiagPaths) {
      const realPath = nativeRealpath(rawPath)
      if (loadedRealPaths.has(realPath) || realPaths.has(realPath) || seenInvalidPaths.has(realPath)) continue
      seenInvalidPaths.add(realPath)
      invalidSkills.push(
        inspectInvalidSkillFile(rawPath, dir, scope, origin, diagsByPath.get(realPath) ?? [])
      )
    }
  }

  // 1. bundled 内置技能层（最低优先级，垫底只读）
  if (roots.bundledDir !== undefined) {
    addDir(roots.bundledDir, 'bundled', 'bundled')
  }

  // 2. 插件技能根（每个目录即一枚技能；提供者已按 bundled → local → dev 排序，先到先得）
  for (const pluginRoot of roots.pluginRoots?.(cwds) ?? []) {
    addDir(pluginRoot.dir, pluginRoot.scope, 'plugin', pluginRoot.pluginId)
  }

  // 3. 用户生态（.claude → .agents）与用户自有（.cogent）
  if (roots.userClaudeDir !== undefined) {
    addDir(roots.userClaudeDir, 'user', 'claude')
  }
  addDir(roots.userEcoDir, 'user', 'agents')
  addDir(roots.userDir, 'user', 'cogent')

  // 3. 自定义额外只读目录
  for (const customDir of roots.customDirs) {
    addDir(customDir, 'user', 'custom')
  }

  // 4. 项目多根（次根先入、主根 cwds[0] 最后入；每根从 .git worktree 祖先逐级向下至该根）
  for (let i = cwds.length - 1;i >= 0;i--) {
    const ancestors = resolveProjectAncestors(cwds[i])
    for (const dir of ancestors) {
      addDir(join(dir, '.claude', 'skills'), 'project', 'claude')
      addDir(join(dir, '.agents', 'skills'), 'project', 'agents')
      addDir(join(dir, '.cogent', 'skills'), 'project', 'cogent')
    }
  }

  return { skills: [...byName.values()], allSkills, invalidSkills, errors }
}
