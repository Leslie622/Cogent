/**
 * 打包 Cogent Linux 容器运行时归档（evals/runs/runtime-cache/cogent-linux-bundle.tar.gz）。
 * 仅包含 out/main（不含 Electron 主进程 index.js 与 mcp.js）、evals/dist、package.json
 * 及 host.js 实际依赖的 external node_modules（保留 linux-x64 原生预编译，剔除 win32/darwin/arm64）。
 */
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..')
const outMainDir = join(repoRoot, 'out', 'main')
const evalsDistDir = join(repoRoot, 'evals', 'dist')
const nmDir = join(repoRoot, 'node_modules')
const cacheDir = join(repoRoot, 'evals', 'runs', 'runtime-cache')
const stageDir = join(cacheDir, 'stage')
const archivePath = join(cacheDir, 'cogent-linux-bundle.tar.gz')

/** electron.vite.config.ts 显式 external 与 preservePiModuleUrls 引用的包。 */
const EXPLICIT_EXTERNALS = [
  '@earendil-works/pi-coding-agent',
  '@earendil-works/pi-agent-core',
  '@earendil-works/pi-ai',
  '@earendil-works/pi-mcp',
  '@earendil-works/pi-tui',
  '@earendil-works/pi-codemode',
  '@earendil-works/pi-telemetry',
  'jiti',
  'quickjs-wasi',
  '@silvia-odwyer/photon-node',
]

const SKIP_PLATFORM_TOKENS = [
  'win32',
  'darwin',
  'freebsd',
  'android',
  'arm64',
  'ia32',
  'riscv64',
  's390x',
  'ppc64',
]

function isSkippedPlatformPath(relPath) {
  const norm = relPath.replaceAll('\\', '/').toLowerCase()
  if (!norm.includes('prebuilds/') && !norm.includes('win32') && !norm.includes('darwin') && !norm.includes('arm64')) {
    return false
  }
  if (norm.includes('linux-x64') || norm.includes('linux_x64')) return false
  return SKIP_PLATFORM_TOKENS.some((tok) => norm.includes(tok))
}

function collectDirectExternalPackages() {
  const builtin = new Set(builtinModules)
  const pkgs = new Set(EXPLICIT_EXTERNALS)
  const re = /(?:from\s+|import\s+|require\()["']([^."'/][^"']*)["']/g

  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (
        entry.name.endsWith('.js') &&
        entry.name !== 'index.js' &&
        entry.name !== 'mcp.js' &&
        entry.name !== 'pw-injected.js'
      ) {
        const txt = readFileSync(full, 'utf8')
        let match
        while ((match = re.exec(txt))) {
          const spec = match[1]
          if (spec.startsWith('node:') || builtin.has(spec) || spec.includes(' ')) continue
          const pkg = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]
          if (pkg === 'electron') continue
          if (existsSync(join(nmDir, pkg))) pkgs.add(pkg)
        }
      }
    }
  }
  walk(outMainDir)
  return pkgs
}

function collectTransitivePackages(roots) {
  const seen = new Set()
  const queue = [...roots]
  while (queue.length > 0) {
    const pkg = queue.shift()
    if (seen.has(pkg)) continue
    seen.add(pkg)
    const pj = join(nmDir, pkg, 'package.json')
    if (!existsSync(pj)) continue
    const meta = JSON.parse(readFileSync(pj, 'utf8'))
    const deps = { ...(meta.dependencies || {}), ...(meta.optionalDependencies || {}) }
    for (const dep of Object.keys(deps)) {
      if (dep === 'electron') continue
      if (dep.startsWith('@napi-rs/canvas-') || dep.startsWith('@img/sharp-')) continue
      if (dep.endsWith('-win32-x64') || dep.endsWith('-win32-arm64') || dep.includes('darwin') || dep.endsWith('-linux-arm64')) {
        continue
      }
      if (existsSync(join(nmDir, dep)) && !seen.has(dep)) queue.push(dep)
    }
  }
  return seen
}

function readJsonVersion(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')).version ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

function getGitSha() {
  try {
    return execFileSync('git', ['-C', repoRoot, 'rev-parse', '--short=12', 'HEAD'], { encoding: 'utf8' }).trim()
  } catch {
    return 'unknown'
  }
}

function main() {
  if (!existsSync(join(outMainDir, 'host.js'))) {
    throw new Error(`找不到 ${join(outMainDir, 'host.js')}，请先在根目录执行 npm run build`)
  }
  if (!existsSync(join(evalsDistDir, 'cogent-runner.js'))) {
    throw new Error(`找不到 ${join(evalsDistDir, 'cogent-runner.js')}，请先执行 npm --prefix evals run build`)
  }

  rmSync(stageDir, { recursive: true, force: true })
  mkdirSync(stageDir, { recursive: true })
  mkdirSync(join(stageDir, 'out', 'main'), { recursive: true })
  mkdirSync(join(stageDir, 'evals', 'dist'), { recursive: true })
  mkdirSync(join(stageDir, 'node_modules'), { recursive: true })

  // 1. 拷贝 out/main（跳过 Electron 主进程 index.js 与对外 mcp.js）
  cpSync(outMainDir, join(stageDir, 'out', 'main'), {
    recursive: true,
    filter: (src) => {
      const norm = src.replaceAll('\\', '/')
      return !norm.endsWith('/out/main/index.js') && !norm.endsWith('/out/main/mcp.js')
    },
  })

  // 2. 拷贝 evals/dist
  cpSync(evalsDistDir, join(stageDir, 'evals', 'dist'), { recursive: true })

  // 3. 写入最小 ESM package.json（根 + evals）
  const rootPkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'))
  writeFileSync(
    join(stageDir, 'package.json'),
    JSON.stringify({ name: 'cogent-eval-runtime', version: rootPkg.version ?? '0.0.0', type: 'module', private: true }, null, 2),
    'utf8',
  )
  writeFileSync(
    join(stageDir, 'evals', 'package.json'),
    JSON.stringify({ name: '@cogent/evals-runtime', version: '0.1.0', type: 'module', private: true }, null, 2),
    'utf8',
  )

  // 4. 拷贝 external 依赖与传递依赖（跳过非 linux-x64 平台 prebuild）
  const direct = collectDirectExternalPackages()
  const allPkgs = collectTransitivePackages(direct)
  for (const pkg of [...allPkgs].sort()) {
    const src = join(nmDir, pkg)
    const dst = join(stageDir, 'node_modules', pkg)
    if (!existsSync(src)) continue
    mkdirSync(dirname(dst), { recursive: true })
    cpSync(src, dst, {
      recursive: true,
      dereference: true,
      filter: (s) => !isSkippedPlatformPath(s.slice(src.length)),
    })
  }

  // 5. 写入 manifest.json
  const manifest = {
    builtAt: new Date().toISOString(),
    gitSha: getGitSha(),
    cogentVersion: rootPkg.version ?? 'unknown',
    piVersion: readJsonVersion(join(nmDir, '@earendil-works', 'pi-coding-agent', 'package.json')),
    directPackages: [...direct].sort(),
    totalPackages: allPkgs.size,
  }
  writeFileSync(join(stageDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')

  // 6. 用 Python tarfile 打包（Windows bsdtar 处理海量小文件偶发卡顿，且确保 POSIX 路径）
  rmSync(archivePath, { force: true })
  const harborPy = join(repoRoot, 'evals', '.venv-harbor', 'Scripts', 'python.exe')
  const pyBin = existsSync(harborPy) ? harborPy : 'python3'
  const packPy = [
    'import os, sys, tarfile',
    'stage, out = sys.argv[1], sys.argv[2]',
    'count = 0',
    'with tarfile.open(out, "w:gz", format=tarfile.GNU_FORMAT, compresslevel=1) as tf:',
    '    for root, dirs, files in os.walk(stage):',
    '        dirs.sort(); files.sort()',
    '        for name in files:',
    '            full = os.path.join(root, name)',
    '            rel = os.path.relpath(full, stage).replace("\\\\", "/")',
    '            info = tf.gettarinfo(full, arcname=rel)',
    '            info.uid = 0; info.gid = 0; info.uname = "root"; info.gname = "root"',
    '            info.mode = 0o755 if ("/bin/" in rel or rel.endswith(".sh")) else 0o644',
    '            with open(full, "rb") as f:',
    '                tf.addfile(info, f)',
    '            count += 1',
    'print(f"TAR_FILES={count}")',
  ].join('\n')
  execFileSync(pyBin, ['-c', packPy, stageDir, archivePath], { stdio: 'inherit' })
  rmSync(stageDir, { recursive: true, force: true })

  const sizeMb = (statSync(archivePath).size / 1024 / 1024).toFixed(2)
  console.log(`Built ${archivePath} (${sizeMb} MB), packages=${allPkgs.size}, git=${manifest.gitSha}, pi=${manifest.piVersion}`)
}

main()
