/**
 * 「在 {应用} 中打开」服务：查询系统文件关联、启动前重查并匹配同一应用。
 *
 * 信任边界：查询结果来自系统适配器但仍按不可信输入校验；renderer 只拿到不透明 id，
 * 打开时重新枚举并按同一 id 规则匹配，应用卸载/关联变化/伪造 id 都不会启动别的程序。
 * 文件类型底线（可执行类后缀）由 IPC 入口的 `assertSystemOpenAllowed` 负责，本模块只做路径形状校验。
 */
import { execFile, spawn } from 'node:child_process'
import { isAbsolute, win32 } from 'node:path'
import { promisify } from 'node:util'
import type { FileApplicationInfo } from '../../../shared/file-view-methods'
import {
  applicationId,
  deduplicateApplications,
  isApplicationId,
  sanitizeApplications,
  toFileApplicationInfo,
  type FileApplicationAdapter
} from '../../../node/file-open-with/contract'
import { createWindowsAdapter, type RunNative } from './windows'
import { createLinuxAdapter } from './linux'
import { createMacAdapter } from './mac'
import { readFileIconDataUrl } from './icons'

const exec = promisify(execFile)

/** 子进程统一入口：固定超时与输出上限；可能等待阅读器退出的启动器只等 spawn。 */
export const runNative: RunNative = async (command, args, env, detached) => {
  if (detached === true) {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true })
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', reject)
    })
    child.unref()
    return ''
  }
  const { stdout } = await exec(command, args, {
    encoding: 'utf8',
    timeout: 15_000,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
    env: env === undefined ? process.env : { ...process.env, ...env }
  })
  return stdout
}

export function createNativeAdapter(platform: NodeJS.Platform = process.platform): FileApplicationAdapter {
  if (platform === 'win32') return createWindowsAdapter(runNative)
  if (platform === 'linux') return createLinuxAdapter(runNative)
  if (platform === 'darwin') return createMacAdapter(runNative)
  throw new Error('当前平台不支持查询系统打开方式')
}

export interface FileOpenWithService {
  query(path: string): Promise<FileApplicationInfo[]>
  open(appId: string, path: string): Promise<void>
}

const QUERY_CACHE_TTL_MS = 60_000
const QUERY_CACHE_MAX_ENTRIES = 128

function queryCacheKey(path: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    // Windows SHAssocEnumHandlers 仅按扩展名枚举关联应用；同扩展名共享短时缓存，避免每次点文件都拉起 PowerShell + csc 编译。
    const ext = win32.extname(path).toLowerCase()
    return ext !== '' ? `ext:${ext}` : `path:${win32.normalize(path).toLowerCase()}`
  }
  return `path:${path}`
}

export function createFileOpenWithService(options: {
  adapter?: FileApplicationAdapter
  getIcon?: (path: string) => Promise<string | null>
  platform?: NodeJS.Platform
  cacheTtlMs?: number
  now?: () => number
} = {}): FileOpenWithService {
  const adapter = options.adapter ?? createNativeAdapter()
  const getIcon = options.getIcon ?? readFileIconDataUrl
  const platform = options.platform ?? process.platform
  const cacheTtlMs = options.cacheTtlMs ?? QUERY_CACHE_TTL_MS
  const now = options.now ?? Date.now
  const cache = new Map<string, { expiresAt: number; apps: FileApplicationInfo[] }>()
  const inflight = new Map<string, Promise<FileApplicationInfo[]>>()
  const fetchApplications = async (path: string): Promise<FileApplicationInfo[]> => {
    const applications = deduplicateApplications(sanitizeApplications(await adapter.query(path, { includeIcons: true })))
    return Promise.all(applications.map(async (application) => {
      const icon = application.iconDataUrl
        ?? (application.iconPath === undefined || application.iconPath === null
          ? null
          : await getIcon(application.iconPath).catch(() => null))
      return toFileApplicationInfo(application, icon)
    }))
  }
  return {
    async query(path) {
      const key = queryCacheKey(path, platform)
      const currentTime = now()
      const cached = cache.get(key)
      if (cached !== undefined) {
        if (cached.expiresAt > currentTime) {
          // 命中后移至末尾实现 LRU 续期
          cache.delete(key)
          cache.set(key, cached)
          return cached.apps
        }
        cache.delete(key)
      }
      const running = inflight.get(key)
      if (running !== undefined) return running
      const task = (async () => {
        try {
          const apps = await fetchApplications(path)
          if (cacheTtlMs > 0) {
            cache.delete(key)
            cache.set(key, { expiresAt: now() + cacheTtlMs, apps })
            while (cache.size > QUERY_CACHE_MAX_ENTRIES) {
              const oldest = cache.keys().next().value
              if (oldest === undefined) break
              cache.delete(oldest)
            }
          }
          return apps
        } catch (error) {
          // 查询失败不写入缓存，用户稍后打开菜单仍可重试。
          console.warn('[file-open-with] 查询系统关联失败', String(error))
          return []
        } finally {
          inflight.delete(key)
        }
      })()
      inflight.set(key, task)
      return task
    },
    async open(appId, path) {
      if (!isApplicationId(appId)) throw new Error('打开方式标识不合法')
      const absolute = process.platform === 'win32' ? win32.isAbsolute(path) : isAbsolute(path)
      if (typeof path !== 'string' || path.length === 0 || path.length > 32768 || path.includes('\0') || !absolute) throw new Error('打开目标必须是本机绝对路径')
      // 打开时始终绕过缓存重新枚举身份，不重复解码图标，守住应用卸载/关联变化的信任边界。
      const applications = deduplicateApplications(sanitizeApplications(await adapter.query(path, { includeIcons: false })))
      const application = applications.find(item => applicationId(item.key) === appId)
      if (application === undefined) throw new Error('该应用已不可用，请重新选择打开方式')
      await adapter.open(application, path)
    }
  }
}
