/** Linux 适配器：XDG MIME + GIO 关联，启动由桌面启动器展开 Exec 字段。 */
import { constants } from 'node:fs'
import { access, readFile, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import {
  parseDesktopEntry,
  parseGioMime,
  selectLinuxApplications,
  type DesktopEntry
} from '../../../node/file-open-with/linux-desktop-entry'
import type { FileApplicationAdapter, NativeFileApplication } from '../../../node/file-open-with/contract'
import type { RunNative } from './windows'

const CLOCALE: NodeJS.ProcessEnv = { LC_ALL: 'C', LANG: 'C' }

/** 用户目录优先覆盖系统目录；Flatpak 导出的 desktop entry 也在同一 XDG 语义里。 */
function applicationRoots(): string[] {
  return [
    process.env.XDG_DATA_HOME || join(homedir(), '.local/share'),
    ...(process.env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(':'),
    join(homedir(), '.local/share/flatpak/exports/share'),
    '/var/lib/flatpak/exports/share'
  ].filter(isAbsolute).map(root => join(root, 'applications'))
}

async function canExecute(executable: string): Promise<boolean> {
  const candidates = isAbsolute(executable)
    ? [executable]
    : (process.env.PATH ?? '').split(':').filter(Boolean).map(root => join(root, executable))
  for (const path of candidates) {
    try {
      await access(path, constants.X_OK)
      return true
    } catch {
      /* 缺失可执行文件不是有效安装 */
    }
  }
  return false
}

/** desktop id 是相对路径的斜线换成连字符；上限防止异常目录树拖住菜单。 */
async function desktopFiles(roots: readonly string[]): Promise<Map<string, string>> {
  const files = new Map<string, string>()
  async function walk(root: string, relative = '', depth = 0): Promise<void> {
    if (depth > 8 || files.size > 8192) return
    const entries = await readdir(join(root, relative), { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const child = relative === '' ? entry.name : `${relative}/${entry.name}`
      if (entry.isDirectory()) await walk(root, child, depth + 1)
      else if (entry.name.endsWith('.desktop')) {
        const id = child.replaceAll('/', '-')
        if (!files.has(id)) files.set(id, join(root, child))
      }
    }
  }
  for (const root of roots) await walk(root)
  return files
}

async function loadEntries(ids: readonly string[], roots: readonly string[]): Promise<DesktopEntry[]> {
  const files = await desktopFiles(roots)
  const entries: DesktopEntry[] = []
  for (const id of ids) {
    const path = files.get(id)
    if (path === undefined) continue
    const fields = parseDesktopEntry(await readFile(path, 'utf8').catch(() => ''))
    entries.push({ path, id, fields })
  }
  return entries
}

export function createLinuxAdapter(
  run: RunNative,
  roots: readonly string[] = applicationRoots(),
  executable: (value: string) => Promise<boolean> = canExecute
): FileApplicationAdapter {
  return {
    async query(path): Promise<NativeFileApplication[]> {
      const mime = (await run('xdg-mime', ['query', 'filetype', path], CLOCALE)).trim()
      if (!/^[\w.+-]+\/[\w.+-]+$/.test(mime)) return []
      let ids: string[] = []
      let defaultId: string | null = null
      let defaultOnly = false
      try {
        const listing = parseGioMime(await run('gio', ['mime', mime], CLOCALE))
        ids = listing.ids
        defaultId = listing.defaultId
      } catch {
        // 精简桌面可能只有 xdg-utils：只显示能用 xdg-open 启动的默认项。
        const fallback = (await run('xdg-mime', ['query', 'default', mime], CLOCALE)).trim()
        if (!fallback.endsWith('.desktop')) return []
        await run('xdg-open', ['--version'], CLOCALE)
        ids = [fallback]
        defaultId = fallback
        defaultOnly = true
      }
      const applications = await selectLinuxApplications(await loadEntries(ids, roots), defaultId, executable)
      return defaultOnly ? applications.map(application => ({ ...application, launchKind: 'system-default' as const })) : applications
    },
    async open(application: NativeFileApplication, path: string): Promise<void> {
      // desktop 启动器负责 Exec 字段展开与 %f/%U 替换，不在 Node 里手写 shell 解析。
      if (application.launchKind === 'system-default') await run('xdg-open', [path], undefined, true)
      else await run('gio', ['launch', application.key, path])
    }
  }
}
