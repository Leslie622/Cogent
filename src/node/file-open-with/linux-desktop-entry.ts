/** Linux desktop entry 与 GIO 输出的纯解析；启动交给桌面启动器，本模块不拼 Exec。 */
import type { NativeFileApplication } from './contract'

/** desktop entry 字段可能缺失，读取处按 undefined 处理，不假装一定有值。 */
export type DesktopFields = Record<string, string | undefined>

export interface DesktopEntry {
  /** desktop 文件绝对路径，作为 `gio launch` 的参数。 */
  path: string
  /** XDG desktop id（如 org.gnome.TextEditor.desktop），用于身份与默认匹配。 */
  id: string
  fields: DesktopFields
}

/** 只取 [Desktop Entry] 分组；Desktop Action 与注释不参与候选。 */
export function parseDesktopEntry(content: string): DesktopFields {
  const fields: DesktopFields = {}
  let inEntry = false
  for (const line of content.split(/\r?\n/)) {
    if (line.startsWith('[')) {
      inEntry = line.trim() === '[Desktop Entry]'
      continue
    }
    if (!inEntry || line.startsWith('#')) continue
    const match = /^([^=]+)=(.*)$/.exec(line)
    if (match !== null) fields[match[1].trim()] = match[2].trim()
  }
  return fields
}

export interface GioMimeListing {
  defaultId: string | null
  ids: string[]
}

/** `gio mime <mime>` 只给 desktop id；默认行与 Registered/Recommended 两组列表分别解析。 */
export function parseGioMime(text: string): GioMimeListing {
  const defaultId = /^Default application for .+:\s*(\S+\.desktop)\s*$/m.exec(text)?.[1] ?? null
  const ids = [...new Set([...text.matchAll(/^\s+(\S+\.desktop)\s*$/gm)].map(match => match[1]))]
  if (defaultId !== null && !ids.includes(defaultId)) ids.unshift(defaultId)
  return { defaultId, ids }
}

/**
 * 只保留能启动的桌面应用：Type=Application、未 Hidden、有名称，且 Exec 或 DBus 激活存在。
 * `canExecute` 由调用方注入（TryExec 指定时必须真实存在且可执行）。
 * 缺少 GIO 时调用方只传默认项并标 system-default，避免列出无法启动的候选。
 */
export async function selectLinuxApplications(
  entries: readonly DesktopEntry[],
  defaultId: string | null,
  canExecute: (executable: string) => Promise<boolean>
): Promise<NativeFileApplication[]> {
  const result: NativeFileApplication[] = []
  for (const entry of entries) {
    const fields = entry.fields
    if (fields.Type !== 'Application' || fields.Hidden === 'true' || !fields.Name) continue
    if (fields.TryExec !== undefined && !(await canExecute(fields.TryExec))) continue
    if (fields.Exec === undefined && fields.DBusActivatable !== 'true') continue
    const icon = fields.Icon ?? ''
    result.push({
      key: entry.path,
      identity: `linux-desktop:${entry.id}`,
      name: fields.Name.replace(/\\s/g, ' '),
      isDefault: entry.id === defaultId,
      // 主题名需要查图标目录，本轮只接受绝对路径，其余回退通用图标。
      ...(/^\//.test(icon) ? { iconPath: icon } : {})
    })
  }
  return result
}
