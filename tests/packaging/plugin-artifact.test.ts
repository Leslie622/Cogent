/** 标准插件制品完整性：字节、文件集合及链接都不可被包内自报身份绕过。 */
import { cp, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { hashFile, pluginManifest, stagePluginResources, verifyArtifactIndex, writeArtifactIndex } from '../../scripts/plugin/artifact.mjs'
import { loadHtmlRenderLibraryCatalog } from '../../src/host/runtime/html-render/libraries'
import { getMenuContributions, normalizeManifest } from '@im3/plugin-sdk'
import { fileURLToPath } from 'node:url'

const roots: string[] = []
async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'cogent-plugin-artifact-'))
  roots.push(root)
  await mkdir(join(root, 'out'))
  await writeFile(join(root, 'out', 'main.js'), 'export const value = 1')
  await writeFile(join(root, 'manifest.json'), JSON.stringify(pluginManifest('0.1.0', 'win-x64')))
  await mkdir(join(root, 'resources/icons'), { recursive: true })
  await writeFile(join(root, 'resources/icons/icon.png'), await readFile(new URL('../../packaging/icons/cogent/icon.png', import.meta.url)))
  return root
}
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })
test('真实文件清单可复核，增文件和同长替换均拒绝', async () => {
  const root = await fixture()
  const manifest = pluginManifest('0.1.0', 'win-x64')
  expect(manifest.engines.im3HostApi).toBe('^1.5.0')
  expect(manifest.native?.entry).toBe('out/main/plugin-entry.js')
  expect(manifest).not.toHaveProperty('optional')
  expect(manifest.contributes?.services).toBeUndefined()
  expect(manifest.activation).toEqual(['onAuthenticated', 'onView:workspace'])
  const normalized = normalizeManifest(manifest)
  expect(getMenuContributions(normalized)).toEqual([{ id: 'open', slot: 'sidebar', title: 'Cogent', icon: 'resources/icons/icon.png', action: { type: 'openView', id: 'workspace' } }])
  expect(normalized.contributes.views[0].placement).toBeUndefined()
  await writeArtifactIndex(root, { id: 'cogent', version: '0.1.0', target: 'win-x64' })
  const hash = await hashFile(join(root, 'artifact-index.json'))
  expect((await verifyArtifactIndex(root, hash)).files['out/main.js'].bytes).toBe(22)
  await writeFile(join(root, 'extra.txt'), 'untrusted')
  await expect(verifyArtifactIndex(root, hash)).rejects.toThrow('集合')
  await rm(join(root, 'extra.txt'))
  await writeFile(join(root, 'out/main.js'), 'export const value = 2')
  await expect(verifyArtifactIndex(root, hash)).rejects.toThrow('摘要')
})
test('品牌PNG与源文件同字节，索引同时约束清单和图标', async () => {
  const root = await fixture()
  const index = await writeArtifactIndex(root, { id: 'cogent', version: '0.1.0', target: 'win-x64' })
  expect(index.files['manifest.json']).toBeDefined()
  const icon = join(root, 'resources/icons/icon.png')
  expect(index.files['resources/icons/icon.png'].sha256).toBe(await hashFile(fileURLToPath(new URL('../../packaging/icons/cogent/icon.png', import.meta.url))))
  const trusted = await hashFile(join(root, 'artifact-index.json'))
  const bytes = await readFile(icon)
  bytes[bytes.length - 1] ^= 1
  await writeFile(icon, bytes)
  await expect(verifyArtifactIndex(root, trusted)).rejects.toThrow('摘要')
  await rm(icon)
  await expect(verifyArtifactIndex(root, trusted)).rejects.toThrow('集合')
})
test('插件制品携带 Host 可核验的图表库与主题桥，缺随包目录时拒绝生成', async () => {
  const root = await fixture()
  const source = await mkdtemp(join(tmpdir(), 'cogent-plugin-source-')); roots.push(source)
  expect(() => stagePluginResources(source, root)).toThrow()
  await cp(new URL('../../resources/html-render', import.meta.url), join(source, 'resources', 'html-render'), { recursive: true })
  stagePluginResources(source, root)

  const catalog = await loadHtmlRenderLibraryCatalog(join(root, 'resources', 'html-render'))
  expect(catalog.problems).toEqual([])
  expect(catalog.libraries.map(library => ({ name: library.name, bridges: library.bridges.length })))
    .toEqual([{ name: 'echarts', bridges: 1 }])
  const index = await writeArtifactIndex(root, { id: 'cogent', version: '0.1.0', target: 'win-x64' })
  expect(Object.keys(index.files)).toEqual(expect.arrayContaining([
    'resources/html-render/manifest.json', 'resources/html-render/echarts-6.1.0.min.js', 'resources/html-render/echarts-theme.js'
  ]))
})
test('插件制品完整携带外部浏览器扩展（含图标与中文清单）并通过索引校验', async () => {
  const root = await fixture()
  const source = await mkdtemp(join(tmpdir(), 'cogent-plugin-ext-')); roots.push(source)
  await cp(new URL('../../resources/html-render', import.meta.url), join(source, 'resources', 'html-render'), { recursive: true })
  await cp(new URL('../../resources/browser-extension', import.meta.url), join(source, 'resources', 'browser-extension'), { recursive: true })
  stagePluginResources(source, root)
  const manifest = JSON.parse(await readFile(join(root, 'resources/browser-extension/manifest.json'), 'utf8')) as { name: string; version: string }
  expect(manifest.name).toBe('Cogent 浏览器连接器')
  expect(manifest.version).toBe('0.1.3')
  const index = await writeArtifactIndex(root, { id: 'cogent', version: '0.1.0', target: 'win-x64' })
  expect(Object.keys(index.files)).toEqual(expect.arrayContaining([
    'resources/browser-extension/manifest.json',
    'resources/browser-extension/service-worker.js',
    'resources/browser-extension/popup.html',
    'resources/browser-extension/popup.js',
    'resources/browser-extension/icons/icon-16.png',
    'resources/browser-extension/icons/icon-32.png',
    'resources/browser-extension/icons/icon-48.png',
    'resources/browser-extension/icons/icon-128.png'
  ]))
  const trusted = await hashFile(join(root, 'artifact-index.json'))
  expect((await verifyArtifactIndex(root, trusted)).files['resources/browser-extension/manifest.json']).toBeDefined()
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
