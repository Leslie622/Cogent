/** Shell 候选许可随锁表提交：试装失败不写仓库，切锁失败回滚新文本，删除只回收旧锁独占且未修改的许可。 */
import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

interface Asset { file: string; path: string; sha256: string }
interface Shell {
  targets: { 'win-x64': { packages: Array<{ licenseFiles: string[]; licenseAssets?: Asset[] }> } }
}
interface Lock { version: number; shell: Shell }
interface AssemblyArgs { licenseTexts: Map<string, Buffer> }
interface CliApi {
  commitShellChange: (repo: string, previous: Lock, shell: Shell, options: { licenseTexts: Map<string, Buffer>; assemble: (args: AssemblyArgs) => Promise<void> }) => Promise<void>
}
const repo = resolve(import.meta.dirname, '../..')
const { commitShellChange } = await import(pathToFileURL(join(repo, 'scripts/toolchain.mjs')).href) as CliApi
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function asset(text: string): Asset {
  const sha256 = createHash('sha256').update(text).digest('hex')
  return { file: `licenses/msys2/${sha256}.txt`, path: `usr/share/licenses/cogent/test/${sha256}.txt`, sha256 }
}

function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cogent-shell-commit-'))); roots.push(root)
  const previous = JSON.parse(readFileSync(join(repo, 'scripts/toolchain.lock.json'), 'utf8')) as Lock
  for (const pkg of previous.shell.targets['win-x64'].packages) delete pkg.licenseAssets
  const shared = asset('shared license'); const retired = asset('retired license'); const modified = asset('original license'); const fresh = asset('new license')
  const packages = previous.shell.targets['win-x64'].packages
  packages[0].licenseAssets = [shared, retired, modified]
  packages[0].licenseFiles = [shared.path, retired.path, modified.path]
  packages[1].licenseAssets = [shared]
  packages[1].licenseFiles = [shared.path]
  const next = structuredClone(previous.shell)
  next.targets['win-x64'].packages[0].licenseAssets = [shared, fresh]
  next.targets['win-x64'].packages[0].licenseFiles = [shared.path, fresh.path]
  for (const [a, text] of [[shared, 'shared license'], [retired, 'retired license'], [modified, 'user edited license']] as const) {
    mkdirSync(dirname(join(root, a.file)), { recursive: true }); writeFileSync(join(root, a.file), text)
  }
  writeFileSync(join(root, 'licenses/msys2/manual.txt'), 'user file')
  mkdirSync(join(root, 'scripts'))
  const before = JSON.stringify(previous, null, 2) + '\n'
  writeFileSync(join(root, 'scripts/toolchain.lock.json'), before)
  cpSync(join(repo, 'package-lock.json'), join(root, 'package-lock.json'))
  return { root, previous, next, shared, retired, modified, fresh, before, licenseTexts: new Map([[fresh.file, Buffer.from('new license')]]) }
}

describe('Shell 许可与锁表事务', () => {
  it('试装配失败保留原锁与全部原文，候选许可不写仓库', async () => {
    const f = fixture()
    const beforeFiles = readdirSync(join(f.root, 'licenses/msys2'))
    await expect(commitShellChange(f.root, f.previous, f.next, {
      licenseTexts: f.licenseTexts,
      assemble: ({ licenseTexts }) => {
        expect(licenseTexts.get(f.fresh.file)).toEqual(Buffer.from('new license'))
        expect(existsSync(join(f.root, f.fresh.file))).toBe(false)
        return Promise.reject(new Error('candidate PE validation failed'))
      }
    })).rejects.toThrow('candidate PE validation failed')
    expect(readFileSync(join(f.root, 'scripts/toolchain.lock.json'), 'utf8')).toBe(f.before)
    expect(readdirSync(join(f.root, 'licenses/msys2'))).toEqual(beforeFiles)
  })

  it('切锁写入失败回收本次发布的新文本，保留旧锁与待回收许可', async () => {
    const f = fixture()
    // 阻塞原子写入的临时文件路径，真实触发文件系统失败。
    mkdirSync(join(f.root, `scripts/toolchain.lock.json.tmp-${process.pid}`))
    await expect(commitShellChange(f.root, f.previous, f.next, { licenseTexts: f.licenseTexts, assemble: async () => {} })).rejects.toThrow()
    expect(readFileSync(join(f.root, 'scripts/toolchain.lock.json'), 'utf8')).toBe(f.before)
    expect(existsSync(join(f.root, f.fresh.file))).toBe(false)
    expect(readFileSync(join(f.root, f.retired.file), 'utf8')).toBe('retired license')
    expect(existsSync(join(f.root, f.shared.file))).toBe(true)
  })

  it('成功切锁后回收独占旧许可，保留共享、人工修改与未登记文件', async () => {
    const f = fixture()
    await commitShellChange(f.root, f.previous, f.next, { licenseTexts: f.licenseTexts, assemble: async () => {} })
    const saved = JSON.parse(readFileSync(join(f.root, 'scripts/toolchain.lock.json'), 'utf8')) as Lock
    expect(saved.shell).toEqual(f.next)
    expect(readFileSync(join(f.root, f.fresh.file), 'utf8')).toBe('new license')
    expect(existsSync(join(f.root, f.retired.file))).toBe(false)
    expect(readFileSync(join(f.root, f.shared.file), 'utf8')).toBe('shared license')
    expect(readFileSync(join(f.root, f.modified.file), 'utf8')).toBe('user edited license')
    expect(readFileSync(join(f.root, 'licenses/msys2/manual.txt'), 'utf8')).toBe('user file')
  })

  it('候选正文缺失、摘要错误或目标文件被改写时拒绝切锁与覆盖', async () => {
    for (const mode of ['missing', 'wrong-hash', 'existing-modified']) {
      const f = fixture()
      const texts = new Map(f.licenseTexts)
      if (mode === 'missing') texts.clear()
      if (mode === 'wrong-hash') texts.set(f.fresh.file, Buffer.from('wrong bytes'))
      if (mode === 'existing-modified') writeFileSync(join(f.root, f.fresh.file), 'user modified')
      await expect(commitShellChange(f.root, f.previous, f.next, { licenseTexts: texts, assemble: async () => {} })).rejects.toThrow(/许可正文/)
      expect(readFileSync(join(f.root, 'scripts/toolchain.lock.json'), 'utf8')).toBe(f.before)
      expect(existsSync(join(f.root, f.retired.file))).toBe(true)
      if (mode === 'existing-modified') expect(readFileSync(join(f.root, f.fresh.file), 'utf8')).toBe('user modified')
    }
  })
})
