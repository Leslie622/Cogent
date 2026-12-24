/**
 * 打包态与开发态的壳侧路径解析。
 *
 * 关键约束：Host（host.js）、对外 MCP（mcp.js）和 4 个 worker 由独立官方 Node 22
 * 执行，官方 Node 不支持读取 Electron app.asar 虚拟文件系统；因此打包期将
 * out/main/** 与运行闭包放入 app.asar.unpacked，本模块统一在 app.isPackaged
 * 下解析到 app.asar.unpacked/out/main/，开发态沿用 import.meta.dirname。
 *
 * 纯函数与 electron 薄壳拆分，便于单元测试无需 mock electron（同 host/runtime.ts）。
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import { desktopInstance } from './application/context'

export interface MainEntryResolveOptions {
  isPackaged: boolean
  resourcesPath: string
  mainDir: string
  entryName: string
}

export interface IconResolveOptions {
  isPackaged: boolean
  resourcesPath: string
  mainDir: string
  platform: NodeJS.Platform
  kind: 'window' | 'tray'
}

/** 解析 out/main 下供外部 Node 执行的入口路径（如 host.js / mcp.js）。 */
export function resolveMainEntryPath(options: MainEntryResolveOptions): string {
  if (options.isPackaged) {
    return join(options.resourcesPath, 'app.asar.unpacked', 'out', 'main', options.entryName)
  }
  return join(options.mainDir, options.entryName)
}

/** 解析图标文件候选路径；dev 态回退读取默认项目组图标目录。 */
export function resolveIconFilePath(options: IconResolveOptions): string {
  const fileName =
    options.platform === 'win32'
      ? options.kind === 'tray'
        ? 'tray.ico'
        : 'icon.ico'
      : options.kind === 'tray'
        ? 'tray.png'
        : 'icon.png'
  if (options.isPackaged) {
    return join(options.resourcesPath, 'icons', fileName)
  }
  return join(options.mainDir, '..', '..', 'packaging', 'icons', 'cogent', fileName)
}

export function resolveUnpackedMainEntry(entryName: string): string {
  const instance = desktopInstance()
  if (instance) return join(instance.mainRoot, entryName)
  return resolveMainEntryPath({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    mainDir: import.meta.dirname,
    entryName
  })
}

export function resolveExistingIconPath(kind: 'window' | 'tray'): string | null {
  const instance = desktopInstance()
  if (instance) {
    const candidate = join(instance.resourcesRoot, 'icons', process.platform === 'win32' ? kind === 'tray' ? 'tray.ico' : 'icon.ico' : kind === 'tray' ? 'tray.png' : 'icon.png')
    return existsSync(candidate) ? candidate : null
  }
  const candidate = resolveIconFilePath({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    mainDir: import.meta.dirname,
    platform: process.platform,
    kind
  })
  return existsSync(candidate) ? candidate : null
}

/** 解析随包内置技能目录（打包态：resources/skills；开发态：仓库根 resources/skills）。 */
export function resolveBundledSkillsPath(options: {
  isPackaged: boolean
  resourcesPath: string
  mainDir: string
}): string {
  if (options.isPackaged) {
    return join(options.resourcesPath, 'skills')
  }
  return join(options.mainDir, '..', '..', 'resources', 'skills')
}

/** 随包资源根（打包态：process.resourcesPath；开发态：仓库根 resources/） */
export function resolveResourcesDir(options: { isPackaged: boolean; resourcesPath: string; mainDir: string }): string {
  return options.isPackaged ? options.resourcesPath : join(options.mainDir, '..', '..', 'resources')
}

/** 随包内置插件目录（插件座 M1：resources/plugins；由 Host 以 COGENT_BUNDLED_PLUGINS_DIR 发现 bundled 层） */
export function resolveExistingBundledPluginsDir(): string | null {
  return resolveExistingResourceDir('plugins')
}

/** 随包图表库目录（对话内 HTML 可视化：resources/html-render；由 Host 以 COGENT_HTML_RENDER_DIR 按清单核验后内联） */
export function resolveExistingHtmlRenderDir(): string | null {
  return resolveExistingResourceDir('html-render')
}

/** 随包运行时资源根（Node 22 / node-tools / python overlay / office engines 的共同父目录；插件座 §6.3） */
export function resolveExistingRuntimeResourcesDir(): string | null {
  return resolveExistingResourceDir('runtime')
}

/** 随包外部浏览器 MV3 扩展目录（P6.1：resources/browser-extension） */
export function resolveExistingBrowserExtensionDir(): string | null {
  return resolveExistingResourceDir('browser-extension')
}

function resolveExistingResourceDir(name: string): string | null {
  const root = desktopInstance()?.resourcesRoot
    ?? resolveResourcesDir({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath, mainDir: import.meta.dirname })
  const candidate = join(root, name)
  return existsSync(candidate) ? candidate : null
}

const SOURCE_FONT_DIR = 'src/renderer/src/assets/fonts'

/**
 * 渲染端字体目录候选（对话内 HTML 可视化的受控字体与渲染端同源）。
 * 打包态只有一份：应用根目录（app.asar）里的渲染层构建产物，文件名带构建哈希，Electron 的 fs 可直接读。
 * 主进程代码在打包时整个放进 app.asar.unpacked（Host 由官方 Node 启动，读不了 asar），所以不能从主进程目录往上找。
 * 开发态渲染端由开发服务器提供、产物可能没有或过期，先看源字体目录。
 */
export function resolveRendererFontDirs(options: { isPackaged: boolean; mainDir: string; appPath: string }): string[] {
  const built = options.isPackaged ? join(options.appPath, 'out', 'renderer', 'assets') : join(options.mainDir, '..', 'renderer', 'assets')
  return options.isPackaged ? [built] : [join(options.mainDir, '..', '..', SOURCE_FONT_DIR), built]
}

export function rendererFontDirs(): string[] {
  const instance = desktopInstance()
  if (instance) {
    const built = join(instance.rendererRoot, 'assets')
    // IM3 开发描述符的 resourceRoot 指向源仓 resources；字体与开发服务器读取同一份源文件。
    return instance.rendererUrl ? [join(instance.resourcesRoot, '..', SOURCE_FONT_DIR), built] : [built]
  }
  return resolveRendererFontDirs({ isPackaged: app.isPackaged, mainDir: import.meta.dirname, appPath: app.getAppPath() })
}

export function resolveExistingBundledSkillsDir(): string | null {
  const instance = desktopInstance()
  if (instance) { const root = join(instance.resourcesRoot, 'skills'); return existsSync(root) ? root : null }
  const candidate = resolveBundledSkillsPath({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    mainDir: import.meta.dirname
  })
  return existsSync(candidate) ? candidate : null
}
