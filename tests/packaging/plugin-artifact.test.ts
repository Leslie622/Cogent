/** 标准插件制品完整性：字节、文件集合及链接都不可被包内自报身份绕过。 */
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { hashFile, pluginManifest, verifyArtifactIndex, writeArtifactIndex } from '../../scripts/plugin/artifact.mjs'

const roots: string[] = []
async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'cogent-plugin-artifact-'))
  roots.push(root)
  await mkdir(join(root, 'out'))
  await writeFile(join(root, 'out', 'main.js'), 'export const value = 1')
  await writeFile(join(root, 'manifest.json'), JSON.stringify(pluginManifest('0.1.0', 'win-x64')))
  return root
}
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })
test('真实文件清单可复核，增文件和同长替换均拒绝', async () => {
  const root = await fixture()
  const manifest = pluginManifest('0.1.0', 'win-x64')
  expect(manifest.engines.im3HostApi).toBe('^1.2.0')
  expect(manifest.contributes?.services).toBeUndefined()
  expect(manifest.activation).toEqual(['onView:workspace'])
  await writeArtifactIndex(root, { id: 'cogent', version: '0.1.0', target: 'win-x64' })
  const hash = await hashFile(join(root, 'artifact-index.json'))
  expect((await verifyArtifactIndex(root, hash)).files['out/main.js'].bytes).toBe(22)
  await writeFile(join(root, 'extra.txt'), 'untrusted')
  await expect(verifyArtifactIndex(root, hash)).rejects.toThrow('集合')
  await rm(join(root, 'extra.txt'))
  await writeFile(join(root, 'out/main.js'), 'export const value = 2')
  await expect(verifyArtifactIndex(root, hash)).rejects.toThrow('摘要')
})
test('篡改包内索引不能替代受信外部摘要', async () => {
  const root = await fixture()
  await writeArtifactIndex(root, { id: 'cogent', version: '0.1.0', target: 'win-x64' })
  const hash = await hashFile(join(root, 'artifact-index.json'))
  const original = await readFile(join(root, 'artifact-index.json'), 'utf8')
  await writeFile(join(root, 'artifact-index.json'), original.replace('0.1.0', '0.2.0'))
  await expect(verifyArtifactIndex(root, hash)).rejects.toThrow('外部摘要')
})
test('发布根不接受链接目录借用源仓或宿主文件', async () => {
  const root = await fixture()
  const outside = await mkdtemp(join(tmpdir(), 'cogent-plugin-outside-')); roots.push(outside)
  await symlink(outside, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  await expect(writeArtifactIndex(root, { id: 'cogent', version: '0.1.0', target: 'win-x64' })).rejects.toThrow('链接')
})
