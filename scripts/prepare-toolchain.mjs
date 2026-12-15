/**
 * 按锁表 v3 装配随包工具链（Node 工具箱 + CPython + 二进制 wheel + .ttf 字体 + 声明式 Windows Shell）。
 * 运行时不依赖 reference/；Python 无头裁剪与 RECORD 校验统一走 scripts/toolchain/prune.mjs；
 * Shell 源码归档不进入 resources/runtime/，由 fetch-sources 独立产出长期合规制品。
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { cp, mkdir, readFile, writeFile, rename, rm, readdir, chmod, realpath, unlink } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, resolve, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { unzipSync } from 'fflate'
import { collectRuntimeClosure } from '../packaging/runtime-closure.mjs'
import { ensureOfficeNativeClosure } from '../packaging/lib/office-native.mjs'
import { toolchainIdentity } from './toolchain/identity.mjs'
import { readToolchainLock } from './toolchain/lock.mjs'
import { assembleMsys2Shell, FALLBACK_COMMANDS } from './toolchain/msys2.mjs'
import { applyPythonPruneRules, rebuildBundledDistRecords, verifyPythonRecords, parseRecordCsv, serializeRecordRows } from './toolchain/prune.mjs'
import { assembleOfficeEngines } from './toolchain/office-engines.mjs'
import { writeOfficeCompliance } from './toolchain/office-compliance.mjs'

const repo = resolve(fileURLToPath(import.meta.url), '../..')
const flag = name => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1] }
const target = flag('--target') ?? (process.platform === 'win32' ? 'win-x64' : `linux-${process.arch}`)
const lock = readToolchainLock(repo)
const spec = lock.python.targets[target]
if (!spec) throw new Error(`未支持平台 ${target}`)
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const lockId = await toolchainIdentity(repo)
const allowedRoot = process.argv.includes('--isolated') ? join(repo, 'tmp/toolchain-builds') : join(repo, 'resources/runtime/toolchain')
const destination = resolve(join(allowedRoot, target))
const staging = `${destination}.staging-${process.pid}`
const cache = join(repo, 'tmp/toolchain-downloads')
const tarBin = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar'

// 删除仅限已解析并核验过的构建目录；绝不把用户路径送入递归清理。
async function removeBuildDirectory(directory) {
  const checked = resolve(directory)
  if (!checked.startsWith(allowedRoot + sep)) throw new Error(`构建清理越界：${checked}`)
  await rm(checked, { recursive: true, force: true })
}
await mkdir(cache, { recursive: true })
await mkdir(staging, { recursive: true })

async function download(url, sha256, fileName, fallbackUrls = []) {
  const file = join(cache, fileName)
  if (existsSync(file) && digest(await readFile(file)) === sha256) return file
  const pacmanFile = join(cache, 'pacman', fileName)
  if (existsSync(pacmanFile) && digest(await readFile(pacmanFile)) === sha256) return pacmanFile
  if (process.argv.includes('--offline')) throw new Error(`离线缓存缺少 ${fileName}`)
  const mirror = process.env.COGENT_RUNTIME_MIRROR
  const candidates = mirror
    ? [`${mirror.replace(/\/$/, '')}/${fileName}`]
    : [url, ...fallbackUrls.filter(u => u && u !== url)]
  let lastError
  for (const resolvedUrl of candidates) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const response = await fetch(resolvedUrl, {
          redirect: 'follow',
          signal: AbortSignal.timeout(300_000)
        })
        if (!response.ok) throw new Error(`下载 ${fileName}: HTTP ${response.status}`)
        const bytes = Buffer.from(await response.arrayBuffer())
        if (digest(bytes) !== sha256) throw new Error(`SHA-256 不符：${fileName}`)
        await writeFile(`${file}.tmp`, bytes)
        await rename(`${file}.tmp`, file)
        return file
      } catch (error) {
        lastError = error
        console.warn(`[toolchain] 下载 ${fileName} 失败 (${resolvedUrl} 第 ${attempt}/2 次)：${error instanceof Error ? error.message : String(error)}`)
        if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 1500))
      }
    }
  }
  throw lastError
}

async function walk(dir, fn) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isSymbolicLink()) {
      const resolved = await realpath(full)
      if (!resolved.startsWith(resolve(staging) + sep) && !resolved.startsWith(resolve(destination) + sep)) {
        throw new Error(`运行时链接越界 ${full}`)
      }
      const bytes = await readFile(resolved)
      await unlink(full)
      await writeFile(full, bytes)
      await chmod(full, 0o755)
      await fn(full)
      continue
    }
    if (entry.isDirectory()) await walk(full, fn)
    else await fn(full)
  }
}

/** 清理 node-tools 中无运行时作用的 .d.ts/.map/@types，降低 Windows 小文件安装与杀软扫描开销。 */
async function pruneNodeToolsDevFiles(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === '@types') { await rm(full, { recursive: true, force: true }); continue }
      await pruneNodeToolsDevFiles(full)
      continue
    }
    if (/\.(?:d\.[cm]?ts|[cm]?js\.map|ts\.map)$/i.test(entry.name)) {
      await rm(full, { force: true })
    }
  }
}

/** 按 PEP 427 展开 wheel 全部文件（含 .data/{purelib,platlib,data,scripts}），并把 RECORD 中 .data/ 内部路径改写为安装后的相对路径；headers 不安装也不登记。 */
async function extractWheelPep427(wheelBytes, { siteDir, pythonRoot, isWindows }) {
  const entries = unzipSync(wheelBytes)
  const scriptsDir = join(pythonRoot, isWindows ? 'Scripts' : 'bin')
  const installTarget = rawName => {
    if (rawName.startsWith('/') || rawName.includes('\\') || rawName.split('/').some(part => part === '..')) {
      throw new Error(`wheel 路径非法：${rawName}`)
    }
    const parts = rawName.split('/')
    let dest
    let executable = false
    if (parts[0].endsWith('.data') && parts.length >= 3) {
      const scheme = parts[1]
      const rest = parts.slice(2).join('/')
      if (scheme === 'purelib' || scheme === 'platlib') {
        dest = join(siteDir, rest)
      } else if (scheme === 'data') {
        dest = join(pythonRoot, rest)
      } else if (scheme === 'scripts') {
        dest = join(scriptsDir, rest)
        executable = !isWindows
      } else if (scheme === 'headers') {
        return null
      } else {
        throw new Error(`wheel 包含不支持的 .data 安装类别：${rawName}`)
      }
    } else {
      dest = join(siteDir, rawName)
    }
    return { dest, executable, recordPath: relative(siteDir, dest).split(sep).join('/') }
  }
  const pathMap = new Map()
  const planned = []
  for (const [rawName, bytes] of Object.entries(entries)) {
    if (rawName.endsWith('/')) continue
    const target = installTarget(rawName)
    if (!target) continue
    pathMap.set(rawName, target.recordPath)
    planned.push({ rawName, bytes, ...target })
  }
  for (const item of planned) {
    await mkdir(dirname(item.dest), { recursive: true })
    if (item.rawName.endsWith('.dist-info/RECORD')) {
      const rows = parseRecordCsv(Buffer.from(item.bytes).toString('utf8'))
        .map(fields => {
          const mapped = pathMap.get(fields[0])
          if (!mapped) {
            if (/^[^/]+\.data\/headers\//.test(fields[0])) return null
            throw new Error(`RECORD 条目 ${fields[0]} 在 wheel 中无对应文件`)
          }
          return [mapped, ...fields.slice(1)]
        })
        .filter(Boolean)
      await writeFile(item.dest, serializeRecordRows(rows), 'utf8')
      continue
    }
    await writeFile(item.dest, item.bytes)
    if (item.executable) await chmod(item.dest, 0o755)
  }
}

/** 下载并装配随包 TrueType .ttf 字体、许可证与 Linux Fontconfig 模板。 */
async function assembleBundledFonts(stagingDir) {
  const fontsDir = join(stagingDir, 'fonts')
  await mkdir(fontsDir, { recursive: true })
  const installedFonts = []

  for (const item of lock.fonts) {
    if (item.kind === 'file' || item.kind === 'license') {
      const cached = await download(item.url, item.sha256, item.file)
      const dest = join(fontsDir, item.file)
      await cp(cached, dest)
      if (item.kind === 'file') {
        const magic = (await readFile(dest)).subarray(0, 4).toString('hex')
        if (magic !== '00010000' && magic !== '74727565') {
          throw new Error(`随包字体 ${item.file} 不是 TrueType 轮廓（magic=${magic}），ReportLab TTFont 无法嵌入`)
        }
        installedFonts.push(item.file)
      }
    } else if (item.kind === 'tar.gz') {
      const cached = await download(item.url, item.sha256, item.archive)
      const scratch = join(stagingDir, `.font-unpack-${process.pid}`)
      await mkdir(scratch, { recursive: true })
      try {
        const unpack = spawnSync(tarBin, ['-xzf', cached, '-C', scratch], { windowsHide: true, encoding: 'utf8' })
        if (unpack.status !== 0) throw new Error(`字体归档解包失败 ${item.archive}: ${unpack.stderr}`)
        for (const ex of item.extract) {
          const src = join(scratch, ex.from)
          const dest = join(fontsDir, ex.to)
          await cp(src, dest)
          if (ex.to.toLowerCase().endsWith('.ttf')) {
            const magic = (await readFile(dest)).subarray(0, 4).toString('hex')
            if (magic !== '00010000' && magic !== '74727565') {
              throw new Error(`随包字体 ${ex.to} 不是 TrueType 轮廓（magic=${magic}）`)
            }
            installedFonts.push(ex.to)
          }
        }
      } finally {
        await rm(scratch, { recursive: true, force: true })
      }
    }
  }

  return installedFonts.sort()
}

try {
  const rootNodePackages = lock.node.packages.map(p => p.name)
  const tools = join(staging, 'node-tools')
  await mkdir(tools, { recursive: true })
  const nodeVersions = {}
  const nativeTarget = target === 'win-x64' ? 'win32-x64' : target
  const rawNodeClosure = collectRuntimeClosure({ rootPackages: rootNodePackages, projectRoot: repo })
  const nodeClosure = ensureOfficeNativeClosure({
    projectRoot: repo,
    closure: rawNodeClosure,
    targetPlatformKey: nativeTarget,
    cacheRoot: join(repo, 'tmp', 'toolchain-downloads', 'native-cache')
  })
  for (const item of nodeClosure) {
    await cp(item.sourceDir, join(tools, item.relativeDir), { recursive: true, dereference: true })
    if (rootNodePackages.includes(item.name)) nodeVersions[item.name] = item.version
  }
  await pruneNodeToolsDevFiles(join(tools, 'node_modules'))
  await writeFile(join(tools, 'package.json'), JSON.stringify({ private: true, dependencies: nodeVersions }, null, 2) + '\n')
  for (const name of ['esm-loader.mjs', 'esm-register.mjs']) {
    await cp(join(repo, 'scripts/toolchain', name), join(tools, name))
  }

  const pyArchiveName = `cpython-${lock.python.version}+${lock.python.release}-${spec.pythonTarget}-install_only_stripped.tar.gz`
  const archive = await download(
    `https://github.com/astral-sh/python-build-standalone/releases/download/${lock.python.release}/${encodeURIComponent(pyArchiveName)}`,
    spec.pythonSha256,
    pyArchiveName
  )
  const unpack = spawnSync(tarBin, ['-xzf', archive, '-C', staging], { windowsHide: true, encoding: 'utf8' })
  if (unpack.status !== 0) throw new Error(unpack.stderr || 'Python 解包失败')

  const isWindows = target.startsWith('win')
  const python = join(staging, 'python')
  const pyMinor = lock.python.version.split('.').slice(0, 2).join('.')
  const site = isWindows ? join(python, 'Lib/site-packages') : join(python, `lib/python${pyMinor}/site-packages`)
  await mkdir(site, { recursive: true })
  // python 归档自带的 pip 其 RECORD 与落盘不一致（缺 Scripts 启动器、distlib 哈希不同），先按实际落盘重建再叠加 wheel。
  for (const item of rebuildBundledDistRecords(site, { pythonRoot: python, target })) console.log(`rebuilt ${item.distInfo}/RECORD (${item.entries} entries)`)

  for (const wheel of spec.wheels) {
    const wheelPath = await download(wheel.url, wheel.sha256, wheel.filename)
    await extractWheelPep427(await readFile(wheelPath), { siteDir: site, pythonRoot: python, isWindows })
  }
  const prune = applyPythonPruneRules({ pythonRoot: python, sitePackages: site, target, pythonVersion: lock.python.version })
  const records = verifyPythonRecords(site, { pythonRoot: python, target, pythonVersion: lock.python.version })
  if (!records.ok) throw new Error(`Python RECORD 完整性校验失败：\n${records.problems.join('\n')}`)
  console.log(JSON.stringify({ prune: prune.ruleBreakdown, prunedBytes: prune.removedBytes, prunedFiles: prune.removedFiles.length, records: { packages: records.packages, entries: records.entries, unverified: records.unverified } }))

  const installedFonts = await assembleBundledFonts(staging)
  const officeEngines = await assembleOfficeEngines({ lock, target, staging, download, tarBin })
  await writeOfficeCompliance({ repo, lock, target, staging })

  const pythonPackageVersions = Object.fromEntries(
    Object.entries(lock.python.packages)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, meta]) => [meta.name, meta.version])
  )
  await writeFile(
    join(staging, 'constraints.txt'),
    Object.entries(pythonPackageVersions).map(([name, version]) => `${name}==${version}`).join('\n') + '\n'
  )
  await writeFile(join(staging, 'lock-id'), lockId + '\n')
  await cp(join(repo, 'scripts/toolchain/python-entry.py'), join(staging, 'python-entry.py'))
  await cp(join(repo, 'scripts/toolchain/office-entry.mjs'), join(staging, 'office-entry.mjs'))
  await writeFile(
    join(python, isWindows ? 'Lib/EXTERNALLY-MANAGED' : `lib/python${pyMinor}/EXTERNALLY-MANAGED`),
    '[externally-managed]\nError=Use cogent-python; additional packages belong in the private overlay.\n'
  )

  const bin = join(staging, 'bin')
  await mkdir(bin, { recursive: true })
  const fallback = join(staging, 'fallback-bin')
  await mkdir(fallback, { recursive: true })
  let shell
  if (target === 'win-x64') {
    const csc = process.env.COGENT_CSC ?? 'C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe'
    const shim = join(bin, 'cogent-node.exe')
    const result = spawnSync(csc, ['/nologo', '/target:exe', '/platform:x64', `/out:${shim}`, join(repo, 'scripts/toolchain/entry.cs')], {
      windowsHide: true,
      encoding: 'utf8'
    })
    if (result.status !== 0) throw new Error(`Windows .exe 入口构建失败：${result.stdout} ${result.stderr}`)
    await cp(shim, join(bin, 'cogent-python.exe'))
    await cp(shim, join(bin, 'cogent-office.exe'))
    for (const command of FALLBACK_COMMANDS) await cp(shim, join(fallback, `${command}.exe`))
    shell = await assembleMsys2Shell({ repo, lock, staging, download, tarBin })
  } else {
    await writeFile(
      join(bin, 'cogent-node'),
      '#!/bin/sh\nset -eu\nbase=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)\nexport NODE_PATH="$base/node-tools/node_modules"\nexec "${COGENT_NODE:-$base/../../' + target + '/bin/node}" --import "$base/node-tools/esm-register.mjs" "$@"\n'
    )
    await writeFile(
      join(bin, 'cogent-python'),
      '#!/bin/sh\nset -eu\nbase=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)\nunset PYTHONHOME\nexport PYTHONNOUSERSITE=1 PYTHONDONTWRITEBYTECODE=1\nexec "$base/python/bin/python3" "$base/python-entry.py" "$@"\n'
    )
    await writeFile(
      join(bin, 'cogent-office'),
      '#!/bin/sh\nset -eu\nbase=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)\nif [ -z "${COGENT_OFFICE_FONTS_DIR:-}" ] && [ -d "$base/fonts" ]; then export COGENT_OFFICE_FONTS_DIR="$base/fonts"; fi\nexec "${COGENT_NODE:-$base/../../' + target + '/bin/node}" "$base/office-entry.mjs" "$@"\n'
    )
    await chmod(join(bin, 'cogent-node'), 0o755)
    await chmod(join(bin, 'cogent-python'), 0o755)
    await chmod(join(bin, 'cogent-office'), 0o755)
    for (const command of FALLBACK_COMMANDS) {
      const isPip = command === 'pip' || command === 'pip3'
      const entry = command === 'node' ? 'cogent-node' : 'cogent-python'
      await writeFile(join(fallback, command), '#!/bin/sh\nset -eu\nbase=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)\nexec "$base/bin/' + entry + '" ' + (isPip ? '-m pip ' : '') + '"$@"\n')
      await chmod(join(fallback, command), 0o755)
    }
  }

  const files = {}
  await walk(staging, async file => {
    const bytes = await readFile(file)
    files[relative(staging, file).replaceAll('\\', '/')] = { sha256: digest(bytes), bytes: bytes.length }
  })
  const manifest = {
    version: 2,
    target,
    lockId,
    nodeVersion: lock.node.version,
    pythonVersion: lock.python.version,
    nodePackages: nodeVersions,
    pythonPackages: pythonPackageVersions,
    fonts: installedFonts,
    officeEngines,
    ...(shell ? { shell } : {}),
    files
  }
  await writeFile(join(staging, 'runtime.json'), JSON.stringify(manifest, null, 2) + '\n')
  let backup
  if (existsSync(destination)) {
    const manifestPath = join(destination, 'runtime.json')
    if (existsSync(manifestPath)) {
      const old = JSON.parse(await readFile(manifestPath, 'utf8'))
      if (old.lockId !== lockId && !process.argv.includes('--replace')) {
        throw new Error('已有其他版本；重建时请传 --replace')
      }
    }
    // 先整目录改名而非原地递归删除：Windows 上若有进程占用 cogent-node/dll，rename 直接拒绝，避免把原目录删成残缺状态。
    backup = `${destination}.old-${process.pid}`
    await rename(destination, backup).catch(error => {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`现有工具链目录被占用，请先关闭 Cogent / npm run dev 或占用进程：${message}`)
    })
  }
  await mkdir(dirname(destination), { recursive: true })
  try {
    await rename(staging, destination)
  } catch (error) {
    if (backup && existsSync(backup) && !existsSync(destination)) await rename(backup, destination).catch(() => {})
    throw error
  }
  if (backup) await removeBuildDirectory(backup)

  // 清理历史遗留的轻底座目录（若存在），确保只有一套完整工具链。
  const legacyBootstrap = resolve(join(repo, 'resources/runtime/bootstrap', target))
  if (existsSync(legacyBootstrap) && legacyBootstrap.startsWith(resolve(join(repo, 'resources/runtime/bootstrap')) + sep)) {
    await rm(legacyBootstrap, { recursive: true, force: true })
  }

  console.log(JSON.stringify({ destination, target, lockId, files: Object.keys(files).length, fonts: installedFonts.length }))
} catch (error) {
  await removeBuildDirectory(staging)
  throw error
}
