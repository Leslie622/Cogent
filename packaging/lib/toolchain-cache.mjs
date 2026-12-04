/**
 * MSYS2 锁表里少数包指向 `raw.githubusercontent.com/.../refs/heads/x86_64/`（可变分支）。
 * 上游更新后旧文件会从分支 HEAD 消失，`prepare-toolchain` 直接 404，打包在干净机器上失败。
 * 这里只做缓存预置：文件已存在且摘要匹配就跳过；分支 URL 404 时用 GitHub API 找最后一个包含该路径的
 * commit，按 commit 的 raw URL 下载并核 sha256/字节数，写入 prepare-toolchain 的缓存目录。
 * 不修改锁表或工具链身份文件，因此不改变 lockId；下次工具链升级应把锁表 URL 直接改成不可变 commit。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const MUTABLE_RAW = /^https:\/\/raw\.githubusercontent\.com\/([^/]+\/[^/]+)\/refs\/heads\/([^/]+)\/(.+)$/

/** 路径历史的最新提交可能是“删除该文件”的提交；按新到旧逐个试 raw，直到摘要与锁表一致。 */
async function pinnedRawUrls(url) {
  const match = MUTABLE_RAW.exec(url)
  if (match === null) return []
  const [, repo, branch, file] = match
  const api = `https://api.github.com/repos/${repo}/commits?path=${encodeURIComponent(file)}&sha=${encodeURIComponent(branch)}&per_page=20`
  const token = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim()
  const response = await fetch(api, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'cogent-packaging', ...(token === undefined || token === '' ? {} : { authorization: `Bearer ${token}` }) }, signal: AbortSignal.timeout(30_000) })
  if (!response.ok) throw new Error(`查询 ${file} 的历史提交失败：HTTP ${response.status}`)
  const commits = await response.json()
  if (!Array.isArray(commits) || commits.length === 0) throw new Error(`找不到包含 ${file} 的历史提交`)
  return commits.map(commit => `https://raw.githubusercontent.com/${repo}/${commit.sha}/${file}`)
}

async function seedOne(pkg, cacheDir) {
  const target = join(cacheDir, pkg.filename)
  if (existsSync(target)) {
    const bytes = readFileSync(target)
    if (bytes.length === pkg.bytes && sha256(bytes) === pkg.sha256) return false
    rmSync(target, { force: true })
  }
  const head = await fetch(pkg.url, { method: 'HEAD', signal: AbortSignal.timeout(30_000) })
  if (head.ok) return false // prepare-toolchain 会自行下载并核摘要
  if (head.status !== 404) throw new Error(`检查 ${pkg.filename} 失败：HTTP ${head.status}`)
  for (const pinned of await pinnedRawUrls(pkg.url)) {
    const response = await fetch(pinned, { signal: AbortSignal.timeout(300_000) })
    if (!response.ok) continue
    const bytes = Buffer.from(await response.arrayBuffer())
    if (bytes.length !== pkg.bytes || sha256(bytes) !== pkg.sha256) continue
    mkdirSync(cacheDir, { recursive: true })
    const temporary = `${target}.${process.pid}.tmp`
    try { writeFileSync(temporary, bytes); renameSync(temporary, target) } catch (error) { rmSync(temporary, { force: true }); throw error }
    return true
  }
  throw new Error(`回退下载 ${pkg.filename} 失败：历史提交中找不到与锁表摘要/大小一致的文件`)
}

/** 返回本次从历史 commit 回填的文件数；已有缓存/仍可访问的包不触碰。 */
export async function seedMutableRawPackages(repoRoot) {
  const lock = JSON.parse(readFileSync(join(repoRoot, 'scripts/toolchain.lock.json'), 'utf8'))
  const packages = lock?.shell?.targets?.['win-x64']?.packages
  if (!Array.isArray(packages)) return 0
  const cacheDir = join(repoRoot, 'tmp/toolchain-downloads')
  let seeded = 0
  for (const pkg of packages) {
    if (typeof pkg?.url !== 'string' || !MUTABLE_RAW.test(pkg.url) || typeof pkg.filename !== 'string' || typeof pkg.sha256 !== 'string' || typeof pkg.bytes !== 'number') continue
    if (await seedOne(pkg, cacheDir)) seeded += 1
  }
  return seeded
}
