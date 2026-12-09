/**
 * 工具链身份（lockId）计算：绑定锁表 v3、全部入口与装配源码（含 Python 裁剪规则与 MSYS2 装配），
 * 以及 package-lock.json 中从 node-tools 根包出发可达的完整依赖闭包锁记录（含间接依赖、嵌套路径、version/resolved/integrity）。
 * 前端 UI 依赖变更不会误触发工具链身份变化。
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { collectPackageLockClosure, readToolchainLock } from './lock.mjs'

export const IDENTITY_SOURCE_FILES = [
  'scripts/toolchain.lock.json',
  'scripts/prepare-toolchain.mjs',
  'scripts/toolchain/lock.mjs',
  'scripts/toolchain/msys2.mjs',
  'scripts/toolchain/source-manifest.mjs',
  'scripts/toolchain/prune.mjs',
  'licenses/portable-git/NOTICE.txt',
  'scripts/toolchain/identity.mjs',
  'scripts/toolchain/entry.cs',
  'scripts/toolchain/python-entry.py',
  'scripts/toolchain/office-entry.mjs',
  'scripts/toolchain/office-engines.mjs',
  'scripts/toolchain/office-compliance.mjs',
  'scripts/toolchain/esm-register.mjs',
  'scripts/toolchain/esm-loader.mjs'
]

export async function toolchainIdentity(repo) {
  const lock = readToolchainLock(repo)
  const packageLock = JSON.parse(await readFile(join(repo, 'package-lock.json'), 'utf8'))
  const nodeClosure = collectPackageLockClosure(packageLock, lock.node.packages.map(p => p.name))

  const hash = createHash('sha256')
  for (const name of IDENTITY_SOURCE_FILES) {
    hash.update(`file:${name}\n`)
    hash.update(await readFile(join(repo, name)))
    hash.update('\n')
  }
  for (const name of [...new Set((lock.shell.targets['win-x64'].packages ?? []).flatMap(pkg => (pkg.licenseAssets ?? []).map(asset => asset.file)))].sort()) {
    hash.update(`file:${name}\n`)
    hash.update(await readFile(join(repo, name)))
    hash.update('\n')
  }
  for (const name of [...new Set(Object.values(lock.python.packages).flatMap(pkg => (pkg.licenseAssets ?? []).map(asset => asset.file)))].sort()) {
    hash.update(`file:${name}\n`); hash.update(await readFile(join(repo, name))); hash.update('\n')
  }
  hash.update('node-tools-closure:\n')
  hash.update(JSON.stringify(nodeClosure))
  return hash.digest('hex')
}
