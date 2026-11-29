/** 四包由同一份源码裁剪构建；产物零 CDN/零 reference/ 运行时依赖。 */
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile, cp, readdir } from 'node:fs/promises'
import { resolve, join, dirname } from 'node:path'
import { Script } from 'node:vm'
const repo = resolve(import.meta.dirname, '..')
const formats = [
  { name: 'pdf', skill: 'pdf', extension: 'pdf', title: 'PDF' },
  { name: 'documents', skill: 'docx', extension: 'docx', title: 'Word 文档' },
  { name: 'presentations', skill: 'pptx', extension: 'pptx', title: '演示文稿' },
  { name: 'spreadsheets', skill: 'xlsx', extension: 'xlsx', title: '电子表格' }
]
const ui = await build({ entryPoints: [join(repo, 'src/plugins/office/ui.ts')], bundle: true, write: false, metafile: true, format: 'iife', platform: 'browser', target: 'chrome144', minify: true })
const script = ui.outputFiles[0].text.replaceAll('</script', '<\/script')
const css = await readFile(join(repo, 'src/plugins/office/ui.css'), 'utf8')
// replacement 字符串会解释 bundle 中的 $&/$`，必须使用回调逐字插入。
const html = (await readFile(join(repo, 'src/plugins/office/panel.html'), 'utf8')).replace('/*COGENT_CSS*/', () => css).replace('/*COGENT_SCRIPT*/', () => script)
new Script(html.slice(html.lastIndexOf('<script>') + '<script>'.length, html.lastIndexOf('</script>')), { filename: 'office-panel.js' })
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
async function thirdPartyNotices(metafiles, skill) {
  const packages = new Map()
  for (const input of metafiles.flatMap(meta => Object.keys(meta.inputs))) {
    if (!input.includes('node_modules/')) continue
    let directory = dirname(resolve(repo, input))
    while (directory.startsWith(repo) && directory !== repo) {
      let pkg
      try { pkg = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')) } catch (error) { if (error.code !== 'ENOENT') throw error }
      if (pkg?.name && pkg.version) { packages.set(`${pkg.name}@${pkg.version}`, { directory, pkg }); break }
      directory = dirname(directory)
    }
  }
  const sections = ['Cogent Office source and rewritten workflow guides: MIT. No fonts or third-party binaries copied into skills.']
  const audit = JSON.parse(await readFile(join(repo, 'licenses/office-skills/sources.json'), 'utf8'))
  for (const record of audit.records.filter(record => record.destination.includes(`/skills/${skill}/`))) {
    sections.push(`Adapted script: ${record.destination}\nSource: ${record.source}\nCommit: ${record.commit}\nSHA-256: ${record.sourceSha256}\nCopyright (c) 2026 Z.ai\nChanges: ${record.changes}\n${await readFile(join(repo, 'licenses/office-skills/ZCode-Apache-2.0.txt'), 'utf8')}`)
  }
  for (const [identity, { directory, pkg }] of [...packages].sort(([a], [b]) => a.localeCompare(b))) {
    const files = (await readdir(directory)).filter(name => /^(?:LICEN[CS]E|COPYING|NOTICE)(?:[.-]|$)/i.test(name))
    if (!files.length) throw new Error(`内联依赖缺少许可正文：${identity}`)
    sections.push(`${identity}\nDeclared license: ${JSON.stringify(pkg.license ?? 'See license text')}\n${(await Promise.all(files.map(name => readFile(join(directory, name), 'utf8')))).join('\n')}`)
  }
  return sections.join('\n\n') + '\n'
}
for (const format of formats) {
  for (const skill of [format.skill, `${format.skill}-viewer`]) {
    const dir = join(repo, 'src/plugins/office/skills', skill)
    for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.(?:md|py|m?js|sh|ps1)$/i.test(entry.name)) continue
      const file = join(entry.parentPath, entry.name), skillText = await readFile(file, 'utf8')
      if (/\bzcode-(?:python|node)\b/.test(skillText)) throw new Error(`${file} 存在未适配的上游运行时入口`)
      if (/(?:^|[`\n;]|&&|\|\|)\s*(?:python3?|pip3?|node)(?=[\s`]|$)/m.test(skillText)) throw new Error(`${file} 必须使用 cogent-python/cogent-node 专用入口`)
    }
  }
  const root = join(repo, 'resources/plugins', format.name)
  const dist = join(root, 'dist'); await mkdir(join(dist, 'ui'), { recursive: true })
  const manifest = { $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: format.name, version: '1.0.0', description: `${format.title} 生产与协同审阅`, license: 'MIT', author: 'Cogent', extensions: { 'com.cogent': { surfaces: [{ id: format.name, title: format.title, server: 'office', resourceUri: `ui://cogent-${format.extension}/panel.html`, extensions: [format.extension] }], mcpPolicy: { office: { isolation: 'workspace' } } } } }
  const mcp = { $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json', mcpServers: { office: { type: 'stdio', command: 'cogent-node', args: ['${PLUGIN_ROOT}/dist/server.mjs'], env: { COGENT_OFFICE_FORMAT: format.extension }, timeout: 180, exposure: 'deferred' } } }
  await writeFile(join(root, 'plugin.json'), JSON.stringify(manifest, null, 2) + '\n')
  await writeFile(join(root, 'mcp.json'), JSON.stringify(mcp, null, 2) + '\n')
  const server = await build({ entryPoints: [join(repo, 'src/plugins/office/server.ts')], outfile: join(dist, 'server.mjs'), bundle: true, metafile: true, platform: 'node', format: 'esm', target: 'node22', minify: true, banner: { js: "import { createRequire as __cogentCreateRequire } from 'node:module';const require=__cogentCreateRequire(import.meta.url);" } })
  await writeFile(join(dist, 'ui/panel.html'), html)
  await writeFile(join(dist, 'ui/assets.json'), JSON.stringify({ version: 1, assets: [{ path: 'panel.html', sha256: sha(html), bytes: Buffer.byteLength(html) }], external: [] }, null, 2) + '\n')
  await cp(join(repo, 'src/plugins/office/skills', format.skill), join(root, 'skills', format.skill), { recursive: true })
  await cp(join(repo, 'src/plugins/office/skills', `${format.skill}-viewer`), join(root, 'skills', `${format.skill}-viewer`), { recursive: true })
  await writeFile(join(root, 'THIRD_PARTY_NOTICES.txt'), await thirdPartyNotices([ui.metafile, server.metafile], format.skill))
}
console.log('[office-plugins] 已构建 PDF / DOCX / PPTX / XLSX 四包（离线 UI、标准 MCP Apps）')
