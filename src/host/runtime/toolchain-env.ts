/** 仅前置包含专用入口的 bin；不修改系统 Node/Python 的 PATH 或全局库解析。 */
import { existsSync, readFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
export interface ToolchainLayout {
  ready: boolean; runtimeDir?: string; toolchainDir?: string; binDir?: string; nodeBin?: string; nodeToolsDir?: string; pythonOverlayBin?: string; pythonVersion?: string; lockId?: string; nodePackages: string[]; pythonPackages?: string[]
}
export function resolveToolchainLayout(runtimeDir: string | undefined): ToolchainLayout {
  if (runtimeDir === undefined) return { ready: false, nodePackages: [] }
  const target = process.platform === 'win32' ? 'win-x64' : `linux-${process.arch}`
  const root = process.env.COGENT_TOOLCHAIN_DIR ?? join(runtimeDir, 'toolchain', target)
  const file = join(root, 'runtime.json')
  if (!existsSync(file)) return { ready: false, runtimeDir, nodePackages: [] }
  const manifest = JSON.parse(readFileSync(file, 'utf8')) as { version?: number; lockId: string; nodePackages: Record<string, string>; pythonPackages: Record<string, string>; pythonVersion?: string }
  if (manifest.version !== 1 || !/^[a-f0-9]{64}$/.test(manifest.lockId)) throw new Error('托管工具链清单损坏')
  const nodeBin = join(runtimeDir, target, 'bin', process.platform === 'win32' ? 'node.exe' : 'node')
  const binDir = join(root, 'bin')
  const ready = existsSync(nodeBin) && existsSync(join(binDir, process.platform === 'win32' ? 'cogent-node.exe' : 'cogent-node'))
  const hasPython = existsSync(join(root, 'python', process.platform === 'win32' ? 'python.exe' : 'bin/python3'))
  return { ready, runtimeDir, toolchainDir: root, nodeBin, binDir, nodeToolsDir: join(root, 'node-tools'), ...(hasPython && { pythonOverlayBin: binDir, pythonVersion: manifest.pythonVersion }), lockId: manifest.lockId, nodePackages: Object.keys(manifest.nodePackages), pythonPackages: Object.keys(manifest.pythonPackages) }
}
export function applyToolchainEnvironment(layout: ToolchainLayout, env: NodeJS.ProcessEnv): { ready: boolean; changes: string[]; layout: ToolchainLayout } {
  if (!layout.ready || layout.binDir === undefined) return { ready: false, changes: [], layout }
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
  const entries = (env[pathKey] ?? '').split(delimiter).filter(Boolean)
  if (!entries.includes(layout.binDir)) env[pathKey] = [layout.binDir, ...entries].join(delimiter)
  env.COGENT_RUNTIME_READY = '1'; env.COGENT_NODE = layout.nodeBin; env.COGENT_NODE_TOOLS = layout.nodeToolsDir
  if (layout.pythonOverlayBin !== undefined) env.COGENT_PYTHON = join(layout.binDir, process.platform === 'win32' ? 'cogent-python.exe' : 'cogent-python')
  if (layout.toolchainDir !== undefined) env.COGENT_PYTHON_OVERLAY = join(layout.toolchainDir, 'overlay')
  return { ready: true, changes: [`专用入口：${layout.binDir}`], layout }
}
export function describeToolchain(layout: ToolchainLayout): string | null {
  if (!layout.ready) return null
  const python = layout.pythonVersion === undefined
    ? '- 完整 Python 环境尚未启用，可在设置→插件导入离线工具链或使用内网镜像下载。当前四格式生产请使用 Node 库。'
    : `- cogent-python：Python ${layout.pythonVersion}；库：${layout.pythonPackages?.join(', ')}。额外包用 cogent-python -m pip install，写入与版本绑定的 overlay。`
  return `Cogent 托管运行时：\n- cogent-node：随包 Node 22.23.5，支持 CJS/ESM；库：${layout.nodePackages.join(', ')}。\n${python}\n- 优先使用专用入口。系统 node/python3、项目 node_modules 与 venv 保持原解析。转换、渲染和公式重算统一调用 office_*。`
}
