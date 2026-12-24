/** 四包由同一份源码裁剪构建；产物零 CDN/零 reference/ 运行时依赖。 */
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile, cp, readdir, rm } from 'node:fs/promises'
import { resolve, join, dirname } from 'node:path'
import { Script } from 'node:vm'

const repo = resolve(import.meta.dirname, '../..')
const MAX_SKILL_BYTES = 100_000
const MAX_DESCRIPTION_LENGTH = 1024

// 单条描述上限（跟随 Agent Skills 规范 1024）与 when_to_use 合并规则取自运行时 formatter
// （src/host/runtime/skills/prompt.ts，运行时零依赖）：经 esbuild 打包后求值，门禁与 <available_skills>
// 的截断口径恒为同一份实现，不在脚本里另抄常量。
const promptModule = await build({ entryPoints: [join(repo, 'src/host/runtime/skills/prompt.ts')], bundle: true, write: false, format: 'esm', platform: 'neutral' })
const { combineDescription, MAX_DESCRIPTION_CHARS } = await import(`data:text/javascript;base64,${Buffer.from(promptModule.outputFiles[0].text).toString('base64')}`)

const formats = [
  { name: 'pdf', skill: 'pdf', extension: 'pdf', title: 'PDF' },
  { name: 'documents', skill: 'docx', extension: 'docx', title: 'Word 文档' },
  { name: 'presentations', skill: 'pptx', extension: 'pptx', title: '演示文稿' },
  { name: 'spreadsheets', skill: 'xlsx', extension: 'xlsx', title: '电子表格' }
]

const FORBIDDEN_PYTHON_IMPORT_RE = /(?:^\s*(?:import|from)\s+(?:fitz|pymupdf|pdf2image|adjustText)\b|importlib\.import_module\(\s*['"](?:fitz|pymupdf|pdf2image|adjustText)['"])/m
const FORBIDDEN_PY_PIP_INSTALL_RE = /['"](?:pip3?|uv)['"]\s*,\s*['"]install['"]|['"]-m['"]\s*,\s*['"]pip['"]\s*,\s*['"]install['"]/
const ONLINE_INSTALL_CMD_RE = /\b(?:pip3?\s+install|uv\s+pip\s+install|npm\s+(?:install|i)\s+-g|brew\s+install|apt(?:-get)?\s+install|winget\s+install|choco\s+install|dnf\s+install|yum\s+install)\b/i
const BARE_CLI_CMD_RE = /(?:^|(?:&&|\|\||;|\|)\s*)(?:[$>]\s*)?(?:python3?|pip3?|node|soffice|libreoffice|pdftoppm|pdftotext|pdfimages|qpdf|pandoc|tectonic|playwright)(?=\s|$)/

function parseFrontmatterSimple(text) {
  const normalized = text.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) return null
  const end = normalized.indexOf('\n---', 4)
  if (end === -1) return null
  const block = normalized.slice(4, end)
  const fields = {}
  let currentKey = null
  for (const rawLine of block.split('\n')) {
    const keyMatch = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(rawLine)
    if (keyMatch) {
      currentKey = keyMatch[1]
      const val = keyMatch[2].trim()
      if (val === '>' || val === '|' || val === '>-' || val === '|-') {
        fields[currentKey] = ''
      } else {
        fields[currentKey] = val.replace(/^["']|["']$/g, '')
      }
    } else if (currentKey && /^\s+/.test(rawLine)) {
      const part = rawLine.trim()
      fields[currentKey] = fields[currentKey] ? `${fields[currentKey]} ${part}` : part
    }
  }
  return fields
}

function validateMarkdownCodeBlocks(file, text) {
  const normalized = text.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0
  let fenceLang = ''
  let blockLines = []

  const checkBlock = (lang, content) => {
    const lower = lang.toLowerCase()
    if (lower === 'python' || lower === 'py') {
      if (FORBIDDEN_PYTHON_IMPORT_RE.test(content)) {
        throw new Error(`${file} 的 Python 代码块包含禁用依赖导入（fitz/pymupdf/pdf2image/adjustText）`)
      }
      if (FORBIDDEN_PY_PIP_INSTALL_RE.test(content)) {
        throw new Error(`${file} 的 Python 代码块包含运行期 pip install 调用`)
      }
      return
    }
    const isShell = lower === '' || ['sh', 'bash', 'zsh', 'shell', 'powershell', 'pwsh', 'ps1', 'cmd', 'bat', 'console'].includes(lower)
    if (!isShell) return
    if (ONLINE_INSTALL_CMD_RE.test(content)) {
      throw new Error(`${file} 的命令行代码块包含联网装包指令（请改用随包离线工具链）`)
    }
    for (const rawLine of content.split('\n')) {
      const line = rawLine.trim()
      if (!line || line.startsWith('#') || line.startsWith('//') || line.startsWith('REM ')) continue
      if (BARE_CLI_CMD_RE.test(line)) {
        throw new Error(`${file} 的命令行代码块包含未适配的系统命令：${line}`)
      }
    }
  }

  for (const line of lines) {
    if (!inFence) {
      const open = /^\s*(`{3,}|~{3,})\s*([A-Za-z0-9_-]*)/.exec(line)
      if (open) {
        inFence = true
        fenceChar = open[1][0]
        fenceLen = open[1].length
        fenceLang = open[2] ?? ''
        blockLines = []
      }
    } else {
      const close = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`)
      if (close.test(line)) {
        checkBlock(fenceLang, blockLines.join('\n'))
        inFence = false
        fenceLang = ''
        blockLines = []
      } else {
        blockLines.push(line)
      }
    }
  }
}

/** 随包发布的内置技能：清单展示口径的描述（含 when_to_use 合并）必须落在规范上限 1024 内，尾部的触发词与工具分流提示不得被截断。 */
function validateListingDescription(file, text) {
  const fm = parseFrontmatterSimple(text)
  if (!fm?.description) return
  const when = fm.when_to_use ?? fm.whenToUse ?? ''
  const combined = combineDescription({
    name: fm.name ?? '',
    description: fm.description,
    disableModelInvocation: /^true$/i.test(fm['disable-model-invocation'] ?? ''),
    ...(when.trim() !== '' && { whenToUse: when })
  })
  if (combined.length > MAX_DESCRIPTION_CHARS) {
    throw new Error(`${file} 的 description（含 when_to_use）共 ${combined.length} 字符，超出技能清单单条上限 ${MAX_DESCRIPTION_CHARS}：清单展示会截断尾部，请精简描述`)
  }
}

function validateSkillFile(file, text, isSkillRoot) {
  if (/\bzcode-(?:python|node|soffice)\b|\bzcode_libreoffice\b|\bZCODE_PREINSTALLED_TOOLS_AVAILABLE\b/.test(text)) {
    throw new Error(`${file} 存在未适配的上游运行时入口或环境变量（zcode-* / zcode_libreoffice）`)
  }
  if (/\$\{skillDir\}/.test(text)) {
    throw new Error(`${file} 存在未替换的 \${skillDir} 占位符（请改用 \${COGENT_SKILL_DIR} 或相对路径）`)
  }
  if (file.endsWith('.py')) {
    if (FORBIDDEN_PYTHON_IMPORT_RE.test(text)) {
      throw new Error(`${file} 包含禁用 Python 依赖导入（fitz/pymupdf/pdf2image/adjustText）`)
    }
    if (FORBIDDEN_PY_PIP_INSTALL_RE.test(text)) {
      throw new Error(`${file} 包含运行期 pip install 调用`)
    }
  }
  if (file.endsWith('.md')) {
    validateMarkdownCodeBlocks(file, text)
    if (isSkillRoot) {
      const bytes = Buffer.byteLength(text, 'utf8')
      if (bytes > MAX_SKILL_BYTES) {
        throw new Error(`${file} 体积 ${bytes} 字节超出技能正文上限 ${MAX_SKILL_BYTES} 字节`)
      }
      const fm = parseFrontmatterSimple(text)
      if (!fm || !fm.name || !fm.description) {
        throw new Error(`${file} 缺少有效 frontmatter（name / description）`)
      }
      if (fm.description.length > MAX_DESCRIPTION_LENGTH) {
        throw new Error(`${file} description 长度 ${fm.description.length} 超出上限 ${MAX_DESCRIPTION_LENGTH}`)
      }
      validateListingDescription(file, text)
      if (/^proprietary\b/i.test(fm.license ?? '')) {
        throw new Error(`${file} frontmatter 仍残留 Proprietary 许可声明`)
      }
    }
  }
}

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
  const sections = [
    'Cogent Office plugin runtime, UI, viewer skills, and Cogent-authored adaptations: MIT License (Copyright (c) Cogent).',
    'No third-party binaries or proprietary fonts are copied into skill directories; fonts are bundled separately with their OFL licenses in the runtime toolchain.'
  ]
  const audit = JSON.parse(await readFile(join(repo, 'licenses/office-skills/sources.json'), 'utf8'))
  const matched = audit.records.filter(record =>
    typeof record.destination === 'string' &&
    record.destination.includes(`/skills/${skill}/`) &&
    record.disposition !== 'excluded'
  )
  if (matched.length > 0) {
    const fileLines = matched.map(record => {
      const mode = record.disposition ?? 'adapted'
      return [
        `- Destination: ${record.destination} (${mode})`,
        `  Source: ${record.source}`,
        `  Commit: ${record.commit}`,
        `  Source SHA-256: ${record.sourceSha256}`,
        `  License: ${record.license}`,
        ...(record.changes ? [`  Changes: ${record.changes}`] : [])
      ].join('\n')
    })
    const noticePath = join(repo, 'licenses/office-skills/ZCode-NOTICE.txt')
    if (!existsSync(noticePath)) {
      throw new Error('缺少 ZCode Apache-2.0 §4(d) 根声明文件：licenses/office-skills/ZCode-NOTICE.txt')
    }
    const zcodeNotice = `\n\n--- Upstream Root NOTICE (ZCode) ---\n${(await readFile(noticePath, 'utf8')).trim()}`
    const apacheText = (await readFile(join(repo, 'licenses/office-skills/ZCode-Apache-2.0.txt'), 'utf8')).trim()
    sections.push(
      `=== Reused / Adapted Skill Assets (Apache-2.0, ZCode) ===\nCopyright (c) 2026 Z.ai\n\nFiles included in this plugin:\n${fileLines.join('\n')}${zcodeNotice}\n\n--- Apache License 2.0 ---\n${apacheText}`
    )
  }
  for (const [identity, { directory, pkg }] of [...packages].sort(([a], [b]) => a.localeCompare(b))) {
    const files = (await readdir(directory)).filter(name => /^(?:LICEN[CS]E|COPYING|NOTICE)(?:[.-]|$)/i.test(name))
    if (!files.length) throw new Error(`内联依赖缺少许可正文：${identity}`)
    sections.push(`${identity}\nDeclared license: ${JSON.stringify(pkg.license ?? 'See license text')}\n${(await Promise.all(files.map(name => readFile(join(directory, name), 'utf8')))).join('\n')}`)
  }
  return sections.join('\n\n') + '\n'
}

// 随包内置技能层（resources/skills，经 COGENT_BUNDLED_SKILLS_DIR 发现）走与四包办公技能同一条清单门禁
for (const entry of await readdir(join(repo, 'resources', 'skills'), { withFileTypes: true })) {
  if (!entry.isDirectory()) continue
  const file = join(repo, 'resources', 'skills', entry.name, 'SKILL.md')
  if (!existsSync(file)) continue
  validateSkillFile(file, await readFile(file, 'utf8'), true)
}

const copyClean = (src, dst) => cp(src, dst, {
  recursive: true,
  filter: source => !/(?:^|[\\/])__pycache__(?:$|[\\/])|\.pyc$/i.test(source)
})

for (const format of formats) {
  for (const skill of [format.skill, `${format.skill}-viewer`]) {
    const dir = join(repo, 'src/plugins/office/skills', skill)
    for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.(?:md|py|m?js|sh|ps1)$/i.test(entry.name)) continue
      const file = join(entry.parentPath, entry.name)
      const skillText = await readFile(file, 'utf8')
      const isSkillRoot = entry.name === 'SKILL.md' && resolve(entry.parentPath) === resolve(dir)
      validateSkillFile(file, skillText, isSkillRoot)
    }
  }
  const root = join(repo, 'resources/plugins', format.name)
  const dist = join(root, 'dist'); await mkdir(join(dist, 'ui'), { recursive: true })
  const manifest = { $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: format.name, version: '1.0.0', description: `${format.title} 生产与协同审阅`, license: 'MIT AND Apache-2.0', author: 'Cogent', extensions: { 'com.cogent': { surfaces: [{ id: format.name, title: format.title, server: 'office', resourceUri: `ui://cogent-${format.extension}/panel.html`, extensions: [format.extension] }], mcpPolicy: { office: { isolation: 'workspace' } } } } }
  const mcp = { $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json', mcpServers: { office: { type: 'stdio', command: 'cogent-node', args: ['${PLUGIN_ROOT}/dist/server.mjs'], env: { COGENT_OFFICE_FORMAT: format.extension }, timeout: 180, exposure: 'deferred' } } }
  await writeFile(join(root, 'plugin.json'), JSON.stringify(manifest, null, 2) + '\n')
  await writeFile(join(root, 'mcp.json'), JSON.stringify(mcp, null, 2) + '\n')
  const server = await build({ entryPoints: [join(repo, 'src/plugins/office/server.ts')], outfile: join(dist, 'server.mjs'), bundle: true, metafile: true, platform: 'node', format: 'esm', target: 'node22', minify: true, banner: { js: "import { createRequire as __cogentCreateRequire } from 'node:module';const require=__cogentCreateRequire(import.meta.url);" } })
  await writeFile(join(dist, 'ui/panel.html'), html)
  await writeFile(join(dist, 'ui/assets.json'), JSON.stringify({ version: 1, assets: [{ path: 'panel.html', sha256: sha(html), bytes: Buffer.byteLength(html) }], external: [] }, null, 2) + '\n')
  await rm(join(root, 'skills'), { recursive: true, force: true })
  await copyClean(join(repo, 'src/plugins/office/skills', format.skill), join(root, 'skills', format.skill))
  await copyClean(join(repo, 'src/plugins/office/skills', `${format.skill}-viewer`), join(root, 'skills', `${format.skill}-viewer`))
  const kit = join(repo, 'src/plugins/office/kit', format.skill)
  if (existsSync(kit)) {
    for (const entry of await readdir(kit, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.(?:md|py|m?js|sh|ps1)$/i.test(entry.name)) continue
      const file = join(entry.parentPath, entry.name)
      validateSkillFile(file, await readFile(file, 'utf8'), false)
    }
    const lib = join(root, 'skills', format.skill, 'lib')
    await copyClean(kit, lib)
    const shared = join(repo, 'src/plugins/office/kit/shared')
    if (existsSync(shared)) {
      for (const entry of await readdir(shared, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile() || !/\.(?:md|py|m?js|sh|ps1)$/i.test(entry.name)) continue
        const file = join(entry.parentPath, entry.name)
        validateSkillFile(file, await readFile(file, 'utf8'), false)
      }
      await copyClean(shared, join(root, 'skills', format.skill, 'shared'))
      // 构建插件独立包时由唯一真源 src/shared/office-font-roles.json 注入 shared/font-roles.json，仓库内不重复存两份。
      await cp(join(repo, 'src/shared/office-font-roles.json'), join(root, 'skills', format.skill, 'shared/font-roles.json'))
    }
    if (['docx', 'xlsx'].includes(format.skill)) await cp(join(repo, 'src/plugins/office/python/cogent_archive.py'), join(lib, 'cogent_archive.py'))
  }
  if (format.skill === 'xlsx') {
    const routing = join(repo, 'src/plugins/office/skills/office-routing')
    validateSkillFile(join(routing, 'SKILL.md'), await readFile(join(routing, 'SKILL.md'), 'utf8'), true)
    await copyClean(routing, join(root, 'skills/office-routing'))
    await mkdir(join(root, 'agents'), { recursive: true })
    await cp(join(repo, 'src/plugins/office/agents/sheet-agent.md'), join(root, 'agents/sheet-agent.md'))
  }
  // 独立技能导出只带自身目录；安全ZIP助手随实际使用它的技能分发，不依赖仓库父路径。
  if (['docx', 'pdf', 'pptx'].includes(format.skill)) {
    const helpers = join(root, 'skills', format.skill, 'scripts')
    await mkdir(helpers, { recursive: true })
    await cp(join(repo, 'src/plugins/office/python/cogent_archive.py'), join(helpers, 'cogent_archive.py'))
  }
  await writeFile(join(root, 'THIRD_PARTY_NOTICES.txt'), await thirdPartyNotices([ui.metafile, server.metafile], format.skill))
}
console.log('[office-plugins] 已构建 PDF / DOCX / PPTX / XLSX 四包（离线 UI、标准 MCP Apps）')
