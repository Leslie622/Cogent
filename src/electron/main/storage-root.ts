/**
 * 第一方存储根（见 docs/模块/工作区与项目.md）：
 * `COGENT_HOME ?? ~/.cogent`，凭据/自定义 provider/会话/项目全在这一个根下。
 *
 * 为什么不用 userData：dev 态 userData 默认是 %APPDATA%\Electron（与一切 dev
 * 应用共用，易踩坑），且用户是开发者受众 —— 点文件夹可发现、可 grep、可整目录
 * 备份（~/.codex / ~/.zcode 同款惯例）。userData 退化为只装 Electron 自身缓存。
 *
 * migrateFromUserData：老版本把 credentials.json / custom-providers.json 存在
 * userData，首启搬一次（读出→写新→删旧）。**迁移不是复制**——删旧是避免双份
 * 分叉（用户改了旧文件却"不生效"是排障噩梦）。搬失败（磁盘/权限）抛给调用方，
 * 不静默：静默降级意味着 key 凭空消失。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { getStorageDirName } from '../../shared/brand'
import { writeAtomicFileSync } from '../../node/atomic-file'
import { desktopInstance } from './application/context'

export function storageRoot(): string {
  return desktopInstance()?.dataRoot ?? (process.env.COGENT_HOME || join(homedir(), getStorageDirName()))
}

/**
 * 原子覆盖写：先写同目录临时文件再 rename（Node 在 Windows 上带
 * MOVEFILE_REPLACE_EXISTING，同卷原子）。凭据/偏好/自定义 provider 全走此写法 ——
 * 直接 writeFileSync 覆盖目标，进程在写入中途崩溃/断电会留下截断文件，而截断的
 * credentials.json 在下次启动只能按损坏处理（key 全丢）。main和Host共用node层实现。
 */
export interface AtomicWriteOptions {
  /** POSIX 权限位（Windows 只读位之外无效）。含凭据/token 的文件传 0o600，避免同机其他用户可读。 */
  readonly mode?: number
}

export function writeFileAtomic(path: string, content: string, options: AtomicWriteOptions = {}): void {
  writeAtomicFileSync(path, content, options)
}

/** 确保目录存在且仅当前用户可进入（POSIX 0o700；不依赖调用方处于 AsyncLocalStorage 上下文中）。 */
export function ensureDir(dir: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (process.platform === 'win32') return
  try { chmodSync(dir, 0o700) } catch { /* 不支持 chmod 的挂载：目录已存在即可用 */ }
}

/** 确保根目录存在且仅当前用户可进入（各 store 落盘前调用） */
export function ensureRoot(): void {
  ensureDir(storageRoot())
}

/**
 * 旧 userData 文件迁移（首启一次性）：存在即搬运（内容原样），完成后删旧文件。
 * 幂等：新根已有同名文件时不搬（以新根为准），旧文件仍删（迁移完成态）。
 */
export function migrateFromUserData(fileName: string, userDataDir: string): void {
  if (desktopInstance() !== undefined) return
  const legacy = join(userDataDir, fileName)
  if (!existsSync(legacy)) return
  ensureRoot()
  const target = join(storageRoot(), fileName)
  if (!existsSync(target)) writeAtomicFileSync(target, readFileSync(legacy))
  rmSync(legacy)
}
