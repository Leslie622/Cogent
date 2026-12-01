/**
 * 托管工具链环境投影：仅前置包含专用入口的 bin；不修改系统 Node/Python 的全局库解析。
 * 常态只读运行随包核心；仅在按需扩展时将 Python overlay 定址到用户可写目录 <STORAGE_ROOT>/runtime-overlay/<lockId>。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'

export interface ToolchainLayout {
  ready: boolean
  runtimeDir?: string
  toolchainDir?: string
  binDir?: string
  nodeBin?: string
  nodeVersion?: string
  nodeToolsDir?: string
  pythonOverlayBin?: string
  pythonVersion?: string
  officeBin?: string
  fontsDir?: string
  overlayDir?: string
  lockId?: string
  nodePackages: string[]
  pythonPackages?: string[]
}

function xmlEscape(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

function ensureLinuxFontconfigFile(fontsDir: string, storageRoot: string): string {
  const confPath = join(storageRoot, 'runtime-fonts.conf')
  const xml = [
    '<?xml version="1.0"?>',
    '<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">',
    '<fontconfig>',
    '  <dir>/usr/share/fonts</dir>',
    '  <dir>/usr/local/share/fonts</dir>',
    '  <dir prefix="xdg">fonts</dir>',
    '  <dir>~/.fonts</dir>',
    `  <dir>${xmlEscape(fontsDir)}</dir>`,
    '</fontconfig>',
    ''
  ].join('\n')
  mkdirSync(dirname(confPath), { recursive: true })
  if (!existsSync(confPath) || readFileSync(confPath, 'utf8') !== xml) {
    writeFileSync(confPath, xml, 'utf8')
  }
  return confPath
}

export function resolveToolchainLayout(runtimeDir: string | undefined, storageRoot?: string): ToolchainLayout {
  if (runtimeDir === undefined) return { ready: false, nodePackages: [] }
  const target = process.platform === 'win32' ? 'win-x64' : `linux-${process.arch}`
  const root = process.env.COGENT_TOOLCHAIN_DIR ?? join(runtimeDir, 'toolchain', target)
  const file = join(root, 'runtime.json')
  if (!existsSync(file)) return { ready: false, runtimeDir, nodePackages: [] }
  const manifest = JSON.parse(readFileSync(file, 'utf8')) as {
    version?: number
    lockId: string
    nodeVersion?: string
    nodePackages: Record<string, string>
    pythonPackages: Record<string, string>
    pythonVersion?: string
  }
  if ((manifest.version !== 2 && manifest.version !== 1) || !/^[a-f0-9]{64}$/.test(manifest.lockId)) {
    throw new Error('托管工具链清单损坏')
  }
  const ext = process.platform === 'win32' ? '.exe' : ''
  const nodeBin = join(runtimeDir, target, 'bin', `node${ext}`)
  const binDir = join(root, 'bin')
  const ready = existsSync(nodeBin) && existsSync(join(binDir, `cogent-node${ext}`))
  const hasPython = existsSync(join(root, 'python', process.platform === 'win32' ? 'python.exe' : 'bin/python3'))
  const officeCandidate = join(binDir, `cogent-office${ext}`)
  const fontsCandidate = join(root, 'fonts')
  const overlayDir = storageRoot !== undefined ? join(storageRoot, 'runtime-overlay', manifest.lockId) : undefined
  return {
    ready,
    runtimeDir,
    toolchainDir: root,
    nodeBin,
    nodeVersion: manifest.nodeVersion,
    binDir,
    nodeToolsDir: join(root, 'node-tools'),
    ...(hasPython && { pythonOverlayBin: binDir, pythonVersion: manifest.pythonVersion }),
    ...(existsSync(officeCandidate) && { officeBin: officeCandidate }),
    ...(existsSync(fontsCandidate) && { fontsDir: fontsCandidate }),
    ...(overlayDir !== undefined && { overlayDir }),
    lockId: manifest.lockId,
    nodePackages: Object.keys(manifest.nodePackages),
    pythonPackages: Object.keys(manifest.pythonPackages)
  }
}

export function applyToolchainEnvironment(
  layout: ToolchainLayout,
  env: NodeJS.ProcessEnv,
  storageRoot?: string
): { ready: boolean; changes: string[]; layout: ToolchainLayout } {
  if (!layout.ready || layout.binDir === undefined) return { ready: false, changes: [], layout }
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
  const entries = (env[pathKey] ?? '').split(delimiter).filter(Boolean)
  if (!entries.includes(layout.binDir)) env[pathKey] = [layout.binDir, ...entries].join(delimiter)
  env.COGENT_RUNTIME_READY = '1'
  env.COGENT_NODE = layout.nodeBin
  env.COGENT_NODE_TOOLS = layout.nodeToolsDir
  const ext = process.platform === 'win32' ? '.exe' : ''
  if (layout.pythonOverlayBin !== undefined) env.COGENT_PYTHON = join(layout.binDir, `cogent-python${ext}`)
  if (layout.officeBin !== undefined) env.COGENT_OFFICE = layout.officeBin
  if (layout.overlayDir !== undefined) env.COGENT_PYTHON_OVERLAY = layout.overlayDir
  if (layout.fontsDir !== undefined) {
    env.COGENT_OFFICE_FONTS_DIR = layout.fontsDir
    if (process.platform === 'linux' && storageRoot !== undefined && !env.FONTCONFIG_FILE) {
      env.FONTCONFIG_FILE = ensureLinuxFontconfigFile(layout.fontsDir, storageRoot)
    }
  }
  const changes = [`专用入口：${layout.binDir}`]
  if (layout.fontsDir !== undefined) changes.push(`随包字体：${layout.fontsDir}`)
  return { ready: true, changes, layout }
}

export function describeToolchain(layout: ToolchainLayout): string | null {
  if (!layout.ready) return null
  const nodeVersion = layout.nodeVersion ?? '22'
  const lines = [
    'Cogent 随包托管运行时（离线开箱即用）：',
    `- cogent-node：随包 Node ${nodeVersion}，支持 CJS/ESM；预装库：${layout.nodePackages.join(', ')}。注意：cogent-node 不含 npm，切勿调用 npm install；如确需额外第三方库，统一改走 cogent-python。`
  ]
  if (layout.pythonVersion !== undefined) {
    lines.push(
      `- cogent-python：随包 Python ${layout.pythonVersion}；预装核心库：${layout.pythonPackages?.join(', ') ?? ''}。常态以只读核心直跑；有网且确需预装集外冷门库时，用 cogent-python -m pip install 按需安装至用户隔离扩展区（受核心版本约束保护，不污染系统 Python）。`
    )
  }
  if (layout.officeBin !== undefined) {
    lines.push('- cogent-office：随包原生办公引擎 CLI（供技能脚本内部调用，禁止覆写原件）；模型直接执行转换、渲染与公式重算优先调用内置 office_convert / office_render / office_recalculate。')
  }
  if (layout.fontsDir !== undefined) {
    lines.push('- 随包开源中英文字体已注入原生办公引擎与 Python 环境（COGENT_OFFICE_FONTS_DIR），无网机器中文排版无需下载字体。')
  }
  lines.push('- 优先使用上述专用入口。系统 node/python3、项目 node_modules 与 venv 保持原解析。')
  return lines.join('\n')
}
