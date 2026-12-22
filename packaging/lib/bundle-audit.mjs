/** 随包闭包、入口和平台资产的静态审计，不依赖构建期编译器。 */
import {existsSync, readdirSync, statSync} from "node:fs"
import {join, relative} from "node:path"


export const REQUIRED_MAIN_ENTRIES = [
  'index.js',
  'host.js',
  'mcp.js',
  'search-worker.js',
  'usage-worker.js',
  'attachment-worker.js',
  'file-view-worker.js',
  'change-diff-worker.js',
  'office-worker.js',
  'archive-worker.js'
]


export const FORBIDDEN_RENDERER_AND_DEV_PACKAGES = [
  'react',
  'react-dom',
  'mermaid',
  '@lobehub/icons',
  '@pierre/diffs',
  'katex',
  'vitest',
  'eslint',
  'typescript',
  'patch-package',
  'electron-builder'
]


/** 打包后硬门禁：核查 unpacked 入口、关键原生/WASM 资产、禁用包零泄漏、自带 Node 完整。 */
export function verifyUnpackedBundle({
  resourcesDir,
  requiredExternalPackages,
  targetPlatformKey,
  runtimePlatformDir,
  pluginRoot
}) {
  const unpackedDir = pluginRoot || join(resourcesDir, 'app.asar.unpacked')
  const unpackedMainDir = join(unpackedDir, 'out', 'main')
  const unpackedNodeModules = join(unpackedDir, 'node_modules')

  const problems = []

  for (const entry of REQUIRED_MAIN_ENTRIES.map(entry => pluginRoot && entry === 'index.js' ? 'plugin-entry.js' : entry)) {
    if (!existsSync(join(unpackedMainDir, entry))) {
      problems.push(`app.asar.unpacked/out/main 缺少入口: ${entry}`)
    }
  }

  for (const relMainAsset of ['assets/pw-injected.js', 'assets/pw-injected.meta.json', 'assets/pw-injected.LICENSE']) {
    if (!existsSync(join(unpackedMainDir, relMainAsset))) {
      problems.push(`app.asar.unpacked/out/main 缺少浏览器定位资产: ${relMainAsset}`)
    }
  }

  for (const pkg of requiredExternalPackages) {
    const pkgJson = join(unpackedNodeModules, pkg, 'package.json')
    if (!existsSync(pkgJson)) {
      problems.push(`app.asar.unpacked/node_modules 缺少外部依赖: ${pkg}`)
    }
  }

  for (const relAsset of [
    'pdfjs-dist/cmaps',
    'pdfjs-dist/standard_fonts',
    'pdfjs-dist/wasm',
    'quickjs-wasi/quickjs.wasm',
    '@silvia-odwyer/photon-node/photon_rs_bg.wasm'
  ]) {
    if (!existsSync(join(unpackedNodeModules, relAsset))) {
      problems.push(`app.asar.unpacked/node_modules 缺少关键资产: ${relAsset}`)
    }
  }

  for (const forbidden of FORBIDDEN_RENDERER_AND_DEV_PACKAGES) {
    if (existsSync(join(unpackedNodeModules, forbidden))) {
      problems.push(`发现不应进入运行时的禁用包: ${forbidden}`)
    }
  }

  // TypeScript 声明与 @types 不得进入 unpacked 闭包
  const declarationLeaks = []
  const walkDeclarations = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === '@types') { declarationLeaks.push(relative(unpackedNodeModules, full).replaceAll('\\', '/')); continue }
        walkDeclarations(full)
      } else if (/\.(?:d\.[cm]?ts)$/i.test(entry.name)) {
        declarationLeaks.push(relative(unpackedNodeModules, full).replaceAll('\\', '/'))
      }
    }
  }
  if (existsSync(unpackedNodeModules)) walkDeclarations(unpackedNodeModules)
  if (declarationLeaks.length > 0) {
    problems.push(`app.asar.unpacked/node_modules 泄漏 TypeScript 声明（${declarationLeaks.length} 处）: ${declarationLeaks.slice(0, 5).join(', ')}`)
  }

  // 检查 pi-tui/native 只存在当前目标平台
  const piTuiNative = join(unpackedNodeModules, '@earendil-works', 'pi-tui', 'native')
  if (existsSync(piTuiNative)) {
    const expectedOs = targetPlatformKey.startsWith('win32') ? 'win32' : 'linux'
    for (const osEntry of readdirSync(piTuiNative, { withFileTypes: true })) {
      if (!osEntry.isDirectory()) continue
      if (osEntry.name !== expectedOs) {
        problems.push(`包含非目标平台原生目录: pi-tui/native/${osEntry.name}`)
      } else {
        const prebuildsDir = join(piTuiNative, osEntry.name, 'prebuilds')
        if (existsSync(prebuildsDir)) {
          for (const archEntry of readdirSync(prebuildsDir, { withFileTypes: true })) {
            if (archEntry.isDirectory() && archEntry.name !== targetPlatformKey) {
              problems.push(`包含非目标架构原生目录: pi-tui/native/${osEntry.name}/prebuilds/${archEntry.name}`)
            }
          }
        }
      }
    }
  }

  // 检查随包 Node 运行时
  if (runtimePlatformDir) {
    const binName = runtimePlatformDir.startsWith('win-') ? 'node.exe' : 'node'
    const nodeBin = join(resourcesDir, 'runtime', runtimePlatformDir, 'bin', binName)
    const runtimeManifest = join(resourcesDir, 'runtime', runtimePlatformDir, 'runtime.json')
    if (!existsSync(nodeBin) || statSync(nodeBin).size === 0) {
      problems.push(`缺少自带 Node 运行时二进制: ${nodeBin}`)
    }
    if (!existsSync(runtimeManifest)) {
      problems.push(`缺少自带 Node 清单: ${runtimeManifest}`)
    }
  }

  if (problems.length > 0) {
    throw new Error(`打包后产物审计失败:\n- ${problems.join('\n- ')}`)
  }
}
