/** 工作区根只接受本窗口原生目录选择或既有项目声明；文件查看/目录附件能力不会升级为工作区信任。 */
import type { IpcMainInvokeEvent, WebContents } from 'electron'
import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { assertLocalPath, localRealpath } from '../../../node/local-path'
import type { HostManager } from '../host/manager'
import { captureCaller } from './trusted'

interface Selection { contents: WebContents; generation: number; path: string; expires: number; check: () => void }
const canonical = (path: string): string => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)
const registries = new WeakMap<HostManager, WorkspaceSelections>()
export function workspaceSelections(host: HostManager): WorkspaceSelections {
  let registry = registries.get(host)
  if (registry === undefined) { registry = new WorkspaceSelections(host); registries.set(host, registry) }
  return registry
}

export class WorkspaceSelections {
  private readonly selections = new Map<string, Selection>()
  private readonly observed = new WeakSet<WebContents>()
  constructor(private readonly host: HostManager) {}
  private observe(contents: WebContents): void {
    if (this.observed.has(contents)) return
    this.observed.add(contents)
    const revoke = (): void => { for (const [key, entry] of this.selections) if (entry.contents === contents) this.selections.delete(key) }
    contents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => { if (mainFrame && !inPlace) revoke() })
    contents.on('render-process-gone', revoke)
    contents.once('destroyed', revoke)
  }
  async issue(event: IpcMainInvokeEvent, path: string): Promise<string> {
    const check = captureCaller(event, ['main']), generation = this.host.getGeneration()
    this.observe(event.sender)
    const real = await localRealpath(path)
    if (!(await stat(real)).isDirectory()) throw new Error('项目根必须是普通目录')
    check()
    if (generation !== this.host.getGeneration()) throw new Error('Host 已重启，请重新选择项目目录')
    for (const [key, entry] of this.selections) if (entry.expires < Date.now() || entry.generation !== generation) this.selections.delete(key)
    if (this.selections.size >= 128) this.selections.delete(this.selections.keys().next().value!)
    // 项目保存真实位置，选择时的 Junction 别名不能在保存后重新指向另一棵目录。
    this.selections.set(`${event.sender.id}:${canonical(real)}`, { contents: event.sender, generation, path: real, expires: Date.now() + 30 * 60_000, check })
    return real
  }
  async authorize(event: IpcMainInvokeEvent, method: string, raw: object): Promise<number> {
    const p = raw as { cwds?: unknown; cwd?: unknown; projectId?: unknown }
    const check = captureCaller(event, ['main']), generation = this.host.getGeneration()
    const paths = method === 'session.create' ? p.cwd === undefined ? [] : [p.cwd] : p.cwds
    if (!Array.isArray(paths) || (method !== 'session.create' && paths.length === 0) || paths.length > 64 || paths.some(path => typeof path !== 'string' || path.length === 0)) throw new Error('工作区目录参数不合法')
    const requested = paths as string[]
    requested.forEach(path => assertLocalPath(path))
    const unknown = requested.filter(path => {
      const entry = this.selections.get(`${event.sender.id}:${canonical(path)}`)
      return entry === undefined || entry.contents !== event.sender || entry.generation !== generation || entry.expires < Date.now()
    })
    const existing = unknown.length === 0 ? [] : (await this.host.requestAtGeneration('project.list', {}, generation)).flatMap(project => project.cwds)
    check()
    for (const path of requested) {
      const entry = this.selections.get(`${event.sender.id}:${canonical(path)}`)
      if (entry !== undefined && entry.contents === event.sender && entry.generation === generation && entry.expires >= Date.now()) {
        entry.check()
        const real = await localRealpath(entry.path)
        if (canonical(real) !== canonical(entry.path) || !(await stat(real)).isDirectory()) throw new Error('项目目录在选择后已变化，请重新选择')
      } else if (!existing.some(root => canonical(root) === canonical(path))) throw new Error('新增工作区目录必须先通过原生目录选择')
    }
    check()
    if (generation !== this.host.getGeneration()) throw new Error('Host 已重启，请重试项目变更')
    return generation
  }
}
