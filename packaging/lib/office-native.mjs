/** 跨平台打包补齐被 npm 按宿主 OS 跳过的原生可选包；在隔离目录按根锁表 npm ci，不运行安装脚本。 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'

export function ensureOfficeNativeClosure({ projectRoot, closure, targetPlatformKey, cacheRoot }) {
  if (!['win32-x64', 'linux-x64', 'linux-arm64'].includes(targetPlatformKey)) throw new Error(`办公原生平台未支持：${targetPlatformKey}`)
  const [os, cpu] = targetPlatformKey.split('-')
  const names = [`@deepseek-ai/libreoffice-kit-${targetPlatformKey}${os === 'linux' ? '-glibc' : ''}`, `@napi-rs/canvas-${os}-${cpu}-${os === 'win32' ? 'msvc' : 'gnu'}`]
  const lock = JSON.parse(readFileSync(join(projectRoot, 'package-lock.json'), 'utf8'))
  const entries = Object.fromEntries(names.map(name => {
    const entry = lock.packages[`node_modules/${name}`]
    if (!entry?.integrity || !entry.resolved || !entry.version || Object.keys(entry.dependencies ?? {}).length > 0) throw new Error(`原生包缺少完整独立锁记录：${name}`)
    // optional/dev 是原应用依赖图的标记；在隔离分发工程中这两个目标包都是必需资产。
    const required = { ...entry }
    delete required.optional; delete required.dev; delete required.devOptional
    return [`node_modules/${name}`, required]
  }))
  const missing = names.filter(name => !closure.some(item => item.name === name && item.version === entries[`node_modules/${name}`].version))
  const allowedRoot = resolve(cacheRoot)
  const key = createHash('sha256').update(JSON.stringify([targetPlatformKey, entries])).digest('hex').slice(0, 16)
  const workspace = resolve(allowedRoot, `${targetPlatformKey}-${key}`)
  if (!workspace.startsWith(allowedRoot + sep)) throw new Error('原生包暂存目录越界')
  const marker = join(workspace, '.complete')
  if (missing.length > 0 && (!existsSync(marker) || missing.some(name => !existsSync(join(workspace, 'node_modules', name, 'package.json'))))) {
    mkdirSync(workspace, { recursive: true })
    const pkg = { name: 'cogent-office-native-stage', version: '1.0.0', private: true, dependencies: Object.fromEntries(names.map(name => [name, entries[`node_modules/${name}`].version])) }
    writeFileSync(join(workspace, 'package.json'), JSON.stringify(pkg))
    writeFileSync(join(workspace, 'package-lock.json'), JSON.stringify({ name: pkg.name, version: pkg.version, lockfileVersion: 3, requires: true, packages: { '': pkg, ...entries } }))
    // npm ci 的平台检查仍可能使用宿主 OS；跨平台时仅在此锁定、禁脚本的独立工程允许提取非宿主二进制。
    const args = ['ci', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', '--fetch-retries=0', ...(process.platform !== os || process.arch !== cpu ? ['--force'] : []), `--os=${os}`, `--cpu=${cpu}`, ...(os === 'linux' ? ['--libc=glibc'] : [])]
    let command = 'npm', commandArgs = args
    if (process.platform === 'win32') {
      const located = spawnSync('where.exe', ['npm.cmd'], { encoding: 'utf8', windowsHide: true })
      const entry = join(dirname(located.stdout.trim().split(/\r?\n/)[0]), 'node_modules/npm/bin/npm-cli.js')
      if (!existsSync(entry)) throw new Error('无法定位 npm CLI；请使用标准 Node/npm 安装进行打包')
      command = process.execPath; commandArgs = [entry, ...args]
    }
    const result = spawnSync(command, commandArgs, { cwd: workspace, windowsHide: true, stdio: 'inherit', timeout: 300_000 })
    if (result.status !== 0) throw new Error(`目标原生包准备失败：${result.error ?? result.status}`)
    writeFileSync(marker, key)
  }
  const selected = closure.filter(item => !/^@deepseek-ai\/libreoffice-kit-|^@napi-rs\/canvas-/.test(item.name) || names.includes(item.name) && item.version === entries[`node_modules/${item.name}`].version)
  for (const name of missing) {
    const sourceDir = join(workspace, 'node_modules', name)
    const pkg = JSON.parse(readFileSync(join(sourceDir, 'package.json'), 'utf8'))
    if (pkg.name !== name || pkg.version !== entries[`node_modules/${name}`].version) throw new Error(`目标原生包身份不符：${name}`)
    selected.push({ name, version: pkg.version, sourceDir, relativeDir: `node_modules/${name}` })
  }
  return selected
}
