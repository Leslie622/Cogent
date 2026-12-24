/** Cogent 插件的制品身份、校验清单与只读发布目录；不依赖 IM3 源仓。 */
import { createHash } from 'node:crypto'
import { cpSync, createReadStream, existsSync } from 'node:fs'
import { mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { normalizeManifest } from '@im3/plugin-sdk'

export const PLUGIN_SCHEMES = ['cogent-sandbox', 'cogent-document', 'cogent-sound', 'cogent-preview', 'cogent-print']
export function pluginManifest(version, target) {
  const value = {
    schemaVersion: 1, id: 'cogent', name: 'Cogent', version,
    engines: { im3HostApi: '^1.5.0', electron: '40.9.3' }, targets: [target],
    contributes: {
      views: [{ id: 'workspace', title: 'Cogent', page: 'out/renderer/index.html', detachable: true, preload: 'ui' }],
      menus: [{ id: 'open', slot: 'sidebar', title: 'Cogent', icon: 'resources/icons/icon.png', action: { type: 'openView', id: 'workspace' } }],
      windows: [
        { id: 'console', role: 'console', page: 'out/renderer/index.html', hash: 'console', preload: 'ui', singleton: true },
        { id: 'embedded-demo', role: 'embedded', page: 'out/renderer/index.html', hash: 'embedded', preload: 'ui', singleton: true }
      ]
    },
    native: { entry: 'out/main/plugin-entry.js', preloads: { ui: 'out/preload/index.cjs', guest: 'out/preload/guest.cjs', browser: 'out/preload/browser-dialog.cjs' }, schemes: PLUGIN_SCHEMES },
    activation: ['onAuthenticated', 'onView:workspace']
  }
  normalizeManifest(value)
  return value
}

/** 将 Cogent 资源放进制品自己的资源根，供 IM3 实例和子进程读取。 */
export function stagePluginResources(projectRoot, artifactRoot) {
  const sourceRoot = join(projectRoot, 'resources')
  const targetRoot = join(artifactRoot, 'resources')
  const options = { recursive: true, dereference: true }
  for (const directory of ['plugins', 'skills', 'browser-extension']) {
    const source = join(sourceRoot, directory)
    if (existsSync(source)) cpSync(source, join(targetRoot, directory), options)
  }
  cpSync(join(sourceRoot, 'html-render'), join(targetRoot, 'html-render'), options)
}

export async function hashFile(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}
export async function listArtifactFiles(root, directory = root) {
  const result = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name)
    if (entry.isSymbolicLink()) throw new Error(`插件发布目录不允许链接：${relative(root, file)}`)
    if (entry.isDirectory()) result.push(...await listArtifactFiles(root, file))
    else if (entry.isFile()) result.push(relative(root, file).split('\\').join('/'))
    else throw new Error(`插件发布目录包含特殊文件：${relative(root, file)}`)
  }
  return result.sort()
}
export async function writeArtifactIndex(root, metadata) {
  const files = {}
  for (const file of await listArtifactFiles(root)) {
    if (file === 'artifact-index.json') continue
    files[file] = { sha256: await hashFile(join(root, file)), bytes: (await stat(join(root, file))).size }
  }
  const index = { formatVersion: 1, ...metadata, files }
  await writeFile(join(root, 'artifact-index.json'), JSON.stringify(index, null, 2) + '\n')
  return index
}
export async function verifyArtifactIndex(root, expectedIndexHash) {
  const actualRoot = await realpath(root)
  const indexFile = join(actualRoot, 'artifact-index.json')
  if (expectedIndexHash && await hashFile(indexFile) !== expectedIndexHash) throw new Error('制品索引外部摘要不符')
  const index = JSON.parse(await readFile(indexFile, 'utf8'))
  if (index.formatVersion !== 1 || !index.files || typeof index.files !== 'object') throw new Error('制品索引格式错误')
  const actual = await listArtifactFiles(actualRoot)
  const expected = Object.keys(index.files).sort()
  if (JSON.stringify(actual.filter(file => file !== 'artifact-index.json')) !== JSON.stringify(expected)) throw new Error('制品文件集合不符')
  for (const file of expected) {
    if (isAbsolute(file) || file.includes('\\') || file.split('/').some(part => part === '..' || !part)) throw new Error('制品索引路径非法')
    const full = resolve(actualRoot, file)
    if (!full.startsWith(actualRoot + sep)) throw new Error('制品索引越界')
    const record = index.files[file]
    if ((await stat(full)).size !== record.bytes || await hashFile(full) !== record.sha256) throw new Error(`制品文件摘要不符：${file}`)
  }
  return index
}
export async function writeJsonAtomic(file, value) {
  await mkdir(dirname(file), { recursive: true })
  const temporary = file + '.' + process.pid + '.tmp'
  await writeFile(temporary, JSON.stringify(value, null, 2) + '\n')
  const { rename } = await import('node:fs/promises')
  await rename(temporary, file)
}
