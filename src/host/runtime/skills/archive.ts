/** 技能导入导出：后台归档准入、受控失败回滚和字节预算。 */
import {
  parseFrontmatter
} from '@earendil-works/pi-coding-agent'
import { zipSync } from 'fflate'
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  fstatSync,
  renameSync,
  rmSync,
  statSync
} from 'node:fs'
import { basename, dirname, extname, isAbsolute, join } from 'node:path'
import { writeAtomicFileSync } from '../../../node/atomic-file'
import type {
  SkillImportResult,
  SkillScope
} from '../../../protocol'
import { type ArchiveExtract } from '../archive/client'
import { isStrictSubpath, listSkillResources } from './discovery'
import { asNonEmptyString, invalid, validateDescription, validateSkillName } from './frontmatter'
import type { DiscoveredSkill } from './types'



/** zip 导入安全护栏（对齐 zcode zip-source 防护线） */
export const MAX_IMPORT_ZIP_BYTES = 50 * 1024 * 1024

export const MAX_IMPORT_UNZIPPED_BYTES = 100 * 1024 * 1024

export const MAX_IMPORT_SINGLE_FILE_BYTES = 10 * 1024 * 1024

export const MAX_IMPORT_FILE_COUNT = 1000


/** 校验待导入目录内所有节点，拒绝任何 symlink 逃逸 */
export function assertNoSymlinks(dir: string): void {
  const entries = readdirSync(dir, { withFileTypes: true })
  for (const entry of entries) {
    const fullPath = join(dir, entry.name)
    const st = lstatSync(fullPath)
    if (st.isSymbolicLink()) {
      invalid([`导入源包含符号链接（已拒绝）：${entry.name}`])
    }
    if (st.isDirectory()) assertNoSymlinks(fullPath)
  }
}
interface SkillArchiveContext { writableDirFor(scope: 'user' | 'project', cwd?: string): string; findSkill(scope: SkillScope, cwd: string | undefined, name: string): DiscoveredSkill; extract: ArchiveExtract }
export class SkillArchive {
  constructor(private readonly context: SkillArchiveContext) { }


  /**
   * 从本地目录或 `.zip` 压缩包安全导入技能（skills.import 委托）：
   * - 支持单个技能目录（根含 SKILL.md）或包含多个技能子目录的根目录；
   * - ZIP 由 Worker 逐块写私有 staging，实际预算和完整性通过后才扫描；目录拒绝符号链接；
   * - 每候选先完整复制再 rename 发布，失败恢复旧目录；多技能不宣称整批崩溃原子。
   */
  async importFromPath(
    scope: 'user' | 'project',
    cwd: string | undefined,
    sourcePath: string,
    overwrite: boolean = false,
    signal?: AbortSignal
  ): Promise<SkillImportResult> {
    signal?.throwIfAborted()
    if (!isAbsolute(sourcePath) || !existsSync(sourcePath)) {
      invalid([`导入路径不存在：${sourcePath}`])
    }
    const targetRoot = this.context.writableDirFor(scope, cwd)
    mkdirSync(targetRoot, { recursive: true })
    const stagingRoot = join(targetRoot, `.staging-import-${randomUUID()}`)
    mkdirSync(stagingRoot, { mode: 0o700 })
    const committed: Array<{ destination: string; backup?: string }> = []

    try {
      const st = statSync(sourcePath)
      let inspectRoot = stagingRoot
      if (st.isDirectory()) {
        assertNoSymlinks(sourcePath)
        inspectRoot = join(stagingRoot, 'src')
        cpSync(sourcePath, inspectRoot, { recursive: true, dereference: false })
      } else if (st.isFile() && extname(sourcePath).toLowerCase() === '.zip') {
        if (st.size > MAX_IMPORT_ZIP_BYTES) {
          invalid([`压缩包超过 ${Math.round(MAX_IMPORT_ZIP_BYTES / 1024 / 1024)}MB 上限`])
        }
        inspectRoot = join(stagingRoot, 'unzipped')
        try {
          await this.context.extract({
            sourcePath, destination: inspectRoot, limits: {
              compressedBytes: MAX_IMPORT_ZIP_BYTES,
              entries: MAX_IMPORT_FILE_COUNT, entryBytes: MAX_IMPORT_SINGLE_FILE_BYTES, totalBytes: MAX_IMPORT_UNZIPPED_BYTES
            }, signal
          })
        } catch (error) { invalid([`压缩包解压失败：${error instanceof Error ? error.message : String(error)}`]) }
      } else {
        invalid(['仅支持导入本地技能目录或 .zip 压缩包'])
      }
      signal?.throwIfAborted()
      assertNoSymlinks(inspectRoot)

      // 定位所有候选技能目录（根含 SKILL.md，或扫描一层/多层子目录中的 SKILL.md）
      const skillDirs = this.findImportableSkillDirs(inspectRoot)
      if (skillDirs.length === 0) {
        invalid(['导入源中未找到任何包含有效 SKILL.md 的技能目录'])
      }

      // 校验每个技能目录的 frontmatter 与名称唯一性
      const candidates: Array<{ name: string; dir: string }> = []
      const seenNames = new Set<string>()
      for (const dir of skillDirs) {
        const skillFile = join(dir, 'SKILL.md')
        const { frontmatter } = parseFrontmatter<Record<string, unknown>>(readFileSync(skillFile, 'utf8'))
        const name = asNonEmptyString(frontmatter.name) ?? basename(dir)
        const nameErrors = validateSkillName(name)
        if (nameErrors.length > 0) invalid([`${skillFile}: ${nameErrors.join('；')}`])
        const desc = typeof frontmatter.description === 'string' ? frontmatter.description : ''
        const descError = validateDescription(desc)
        if (descError !== undefined) invalid([`${skillFile}: ${descError}`])
        if (seenNames.has(name)) invalid([`导入包内存在重复技能名 "${name}"`])
        seenNames.add(name)
        candidates.push({ name, dir })
      }

      const imported: string[] = []
      const skipped: string[] = []
      mkdirSync(targetRoot, { recursive: true })

      for (const candidate of candidates) {
        signal?.throwIfAborted()
        const destDir = join(targetRoot, candidate.name)
        if (existsSync(destDir) && !overwrite) { skipped.push(candidate.name); continue }
        const prepared = join(stagingRoot, `candidate-${candidate.name}`)
        cpSync(candidate.dir, prepared, { recursive: true, dereference: false })
        assertNoSymlinks(prepared)
        signal?.throwIfAborted()
        const backupDir = join(targetRoot, `.backup-${candidate.name}-${randomUUID()}`)
        const replacing = existsSync(destDir)
        if (replacing) renameSync(destDir, backupDir)
        try { renameSync(prepared, destDir) }
        catch (error) {
          if (replacing) renameSync(backupDir, destDir)
          throw error
        }
        committed.push({ destination: destDir, ...(replacing && { backup: backupDir }) })
        imported.push(candidate.name)
      }

      if (imported.length === 0 && skipped.length > 0) {
        invalid([`同名技能已存在（${skipped.join('、')}），如需替换请勾选覆盖导入`])
      }
      // 全批成功才释放替换备份；这提供受控失败回滚，不宣称跨目录崩溃原子。
      signal?.throwIfAborted()
      for (const item of committed) if (item.backup !== undefined) {
        try { rmSync(item.backup, { recursive: true, force: true }) }
        catch (error) { process.stderr.write(`[skills] 旧导入备份回收失败：${error instanceof Error ? error.message : String(error)}\n`) }
      }
      return { imported, skipped }
    } catch (error) {
      const failures: unknown[] = [error]
      for (const item of committed.toReversed()) {
        try { rmSync(item.destination, { recursive: true, force: true }); if (item.backup !== undefined) renameSync(item.backup, item.destination) }
        catch (rollbackError) { failures.push(rollbackError) }
      }
      if (failures.length > 1) throw new AggregateError(failures, '技能导入失败，部分备份须手工恢复')
      throw error
    } finally {
      rmSync(stagingRoot, { recursive: true, force: true })
    }
  }


  /** 在待导入目录中收集技能根（目录含 SKILL.md 即止步不继续下钻） */
  private findImportableSkillDirs(root: string): string[] {
    const found: string[] = []
    const walk = (dir: string, depth: number): void => {
      if (depth > 4) return
      if (existsSync(join(dir, 'SKILL.md'))) {
        found.push(dir)
        return
      }
      let entries
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        if (entry.name.startsWith('.') || entry.name === '__MACOSX' || entry.name === 'node_modules') continue
        walk(join(dir, entry.name), depth + 1)
      }
    }
    walk(root, 0)
    return found
  }


  /** 将指定技能整目录打包导出为标准 `.zip` 压缩包（含 SKILL.md 与全部附属文件） */
  exportToZip(scope: SkillScope, cwd: string | undefined, name: string, destinationPath: string): void {
    if (!isAbsolute(destinationPath)) invalid([`导出目标必须是绝对路径：${destinationPath}`])
    const skill = this.context.findSkill(scope, cwd, name)
    const files: Record<string, Uint8Array> = {}
    const prefix = skill.name
    let bytes = 0
    const add = (key: string, path: string): void => {
      const fd = openSync(path, 'r')
      let value: Buffer
      try {
        const info = fstatSync(fd)
        const budget = Math.min(MAX_IMPORT_SINGLE_FILE_BYTES, MAX_IMPORT_UNZIPPED_BYTES - bytes)
        if (!info.isFile() || info.size > budget) invalid(['技能导出超过单文件或总字节预算'])
        const parts: Buffer[] = []
        let size = 0
        for (;;) {
          const part = Buffer.alloc(Math.min(64 * 1024, budget - size + 1))
          const count = readSync(fd, part)
          if (count === 0) break
          size += count
          if (size > budget) invalid(['技能导出期间文件超过字节预算'])
          parts.push(part.subarray(0, count))
        }
        value = Buffer.concat(parts, size)
      } finally { closeSync(fd) }
      bytes += value.length; files[key] = new Uint8Array(value)
    }
    add(`${prefix}/SKILL.md`, skill.filePath)
    for (const rel of listSkillResources(skill.baseDir, MAX_IMPORT_FILE_COUNT)) {
      const fullPath = join(skill.baseDir, ...rel.split('/'))
      if (!isStrictSubpath(skill.baseDir, fullPath)) invalid(['技能导出资源已越出根目录'])
      add(`${prefix}/${rel}`, fullPath)
    }
    const zipped = zipSync(files, { level: 6 })
    if (zipped.length > MAX_IMPORT_ZIP_BYTES) invalid(['技能导出压缩包超过字节预算'])
    mkdirSync(dirname(destinationPath), { recursive: true })
    writeAtomicFileSync(destinationPath, zipped)
  }
}
