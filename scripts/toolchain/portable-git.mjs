/** 官方 PortableGit 整包装配与源码闭包核验；运行时准备与发行合规门禁分别报告。 */
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile, cp } from 'node:fs/promises'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

export const FALLBACK_COMMANDS = ['python3', 'python', 'pip3', 'pip', 'node']
export const PORTABLE_GIT_REQUIRED_FILES = [
  'usr/bin/bash.exe', 'usr/bin/sh.exe', 'usr/bin/msys-2.0.dll',
  'usr/bin/find.exe', 'usr/bin/sort.exe', 'usr/bin/sed.exe', 'usr/bin/awk.exe',
  'usr/bin/tar.exe', 'usr/bin/cp.exe', 'usr/bin/mkdir.exe',
  'ucrt64/bin/git.exe', 'etc/package-versions.txt', 'LICENSE.txt'
]

export function packageVersions(text) {
  const packages = new Map()
  for (const line of text.trim().split(/\r?\n/)) {
    const [name, version] = line.trim().split(/\s+/)
    if (!name || !version) throw new Error(`PortableGit 包版本行非法：${line}`)
    const previous = packages.get(name)
    if (previous && previous !== version) throw new Error(`PortableGit 包版本冲突：${name}`)
    packages.set(name, version)
  }
  return [...packages].map(([name, version]) => ({ name, version })).sort((a, b) => a.name.localeCompare(b.name))
}

/** 不凭 URL 存在就声称源码齐备；发行时同时核对实际组件清单、锁定归档和落盘文件。 */
export function sourceClosureProblems(index, actualPackages, sourceExists) {
  const problems = []
  const entries = new Map((index.packages ?? []).map(item => [`${item.name} ${item.version}`, item]))
  for (const item of actualPackages) {
    const key = `${item.name} ${item.version}`
    const source = entries.get(key)
    if (!source) { problems.push(`未登记源码来源：${key}`); continue }
    if (!source.archive || !/^[a-f0-9]{64}$/.test(source.sha256 ?? '') || !sourceExists(source.archive)) {
      problems.push(`缺少锁定对应源码：${key}`)
    }
    for (const extra of source.extraSources ?? []) {
      if (!extra.archive || !/^[a-f0-9]{64}$/.test(extra.sha256 ?? '') || !sourceExists(extra.archive)) {
        problems.push(`缺少对应构建脚本或补丁：${key}/${extra.archive ?? '<unknown>'}`)
      }
    }
  }
  for (const key of entries.keys()) {
    if (!actualPackages.some(item => `${item.name} ${item.version}` === key)) problems.push(`源码索引包含非当前组件：${key}`)
  }
  return problems
}

export async function assemblePortableGit({ repo, staging, spec, download }) {
  if (process.platform !== 'win32') throw new Error('PortableGit 自解压归档必须在 Windows 构建宿主上装配')
  const archive = await download(spec.url, spec.sha256, spec.archive)
  const root = join(staging, 'bash')
  await mkdir(root, { recursive: true })
  const result = spawnSync(archive, ['-y', `-o${root}`], {
    windowsHide: true, encoding: 'utf8', timeout: 180_000, maxBuffer: 4 * 1024 * 1024
  })
  if (result.status !== 0) throw new Error(`PortableGit 解包失败：${result.error ?? result.stderr ?? result.stdout}`)
  for (const name of PORTABLE_GIT_REQUIRED_FILES) {
    if (!existsSync(join(root, name))) throw new Error(`PortableGit 发行物缺少 ${name}`)
  }
  // 自解压器不执行安装后的 profile 修改；直接 usr/bin/bash 非登录启动由 Host 统一配置 PATH。
  const actualPackages = packageVersions(await readFile(join(root, 'etc/package-versions.txt'), 'utf8'))
  const index = JSON.parse(await readFile(join(repo, 'scripts/toolchain/portable-git-sources.lock.json'), 'utf8'))
  if (index.release !== spec.release) throw new Error('PortableGit 二进制与源码索引版本不符')
  const sourcesRoot = join(root, 'sources')
  await mkdir(sourcesRoot, { recursive: true })
  const copied = new Set()
  for (const item of index.packages.flatMap(item => [item, ...(item.extraSources ?? [])])) {
    if (!item.archive || !item.sha256 || copied.has(item.archive)) continue
    if (!/^[A-Za-z0-9._+~-]+$/.test(item.archive)) throw new Error(`PortableGit 源码归档名非法：${item.archive}`)
    const source = await download(item.url, item.sha256, item.archive)
    await cp(source, join(sourcesRoot, item.archive))
    copied.add(item.archive)
  }
  const problems = sourceClosureProblems(index, actualPackages, name => existsSync(join(sourcesRoot, name)))
  await writeFile(join(sourcesRoot, 'index.json'), JSON.stringify({ ...index, complete: problems.length === 0, problems }, null, 2) + '\n')
  await cp(join(repo, 'licenses/portable-git/NOTICE.txt'), join(root, 'COGENT-NOTICE.txt'))
  return { name: 'PortableGit', version: spec.version, release: spec.release, sha256: spec.sha256, sourceComplete: problems.length === 0 }
}
