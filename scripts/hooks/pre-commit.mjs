/**
 * 提交前检查入口：只跑能覆盖本次改动的快速检查，完整四关留给 CI 与手动验收。
 * 规则见[测试](../../docs/模块/测试.md#提交前检查)，范围依据[约定 §1.4](../../docs/约定.md#14-验证范围)。
 *
 * 决策：
 * - 只看暂存内容（`git diff --cached`）。提交出去的是索引，工作区未暂存的改动这里看不见，
 *   也不该被这次提交的检查结论覆盖。
 * - 检查按改动类型挑选，不按改动行数：代码文件交给 ESLint，渲染层文件追加字号检查，
 *   Markdown 变更跑整仓文档检查（约 0.5 秒），TypeScript 变更只跑覆盖它的那个工程。
 * - 类型检查按路径选工程：`src/renderer`、`tests/renderer`、`tests/setup-web.ts` 走 web；
 *   `src/shared` 同时被两个工程消费，改了它两个工程都跑；其余 Node 侧路径走 node。
 * - 冲突标记用 `git diff --cached --check` 拦截；它为行尾空白报的错只提示不拦截 ——
 *   文档靠行尾两个空格换行，拦下来只逼人改工作流，不是缺陷。
 * - 只读，不自动改写文件。提交前自动修复会留下未暂存改动，容易把半成品当成已过检的版本提交。
 * - 文件大小默认 2 MB（`COGENT_MAX_FILE_MB` 覆盖）。仓库里的 3 个 HarmonyOS 字体已经超限，
 *   它们（以及任何 HEAD 里就已经超限的文件）不再被拦，否则每次碰字体都得绕过钩子；
 *   新增或从小长大的文件一律按阈值拦，防止又一次靠提交字体把仓库撑大。
 * - 直接调用 `node_modules` 里的 eslint/tsc 入口，不走 `npx`：Windows 上 `npx.cmd`
 *   需要 shell 且可能联网，而这里要的是确定性和离线可用。
 * - 依赖缺失时给出明确提示而不是崩在解析错误上（依赖归 `npm ci` 管，不归这里）。
 *
 * 绕过：`git commit --no-verify`；跳过单项用 `COGENT_HOOK_SKIP=typecheck,docs`
 * （可选 eslint、typography、docs、typecheck、whitespace、size）。
 * 用法：由 [.githooks/pre-commit](../../.githooks/pre-commit) 调用，也可手动 `node scripts/hooks/pre-commit.mjs`。
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'

const root = join(import.meta.dirname, '..', '..')
const skip = new Set((process.env.COGENT_HOOK_SKIP ?? '').split(',').map(item => item.trim()).filter(Boolean))

/** ESLint 平面配置里被忽略的路径：交给它等于白跑一次启动。判断与 eslint.config.mjs 的 ignores 保持一致。 */
const eslintIgnoredPrefixes = ['out/', 'coverage/', 'dist/', 'docs/架构地图/dist/', 'evals/', 'tmp/', 'reference/', 'resources/', 'node_modules/', 'packaging/']
const eslintIgnoredExact = new Set(['eslint.config.mjs', 'tests/run-tests.mjs'])
const codeExtension = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/

function git(args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (result.status !== 0) {
    process.stderr.write(result.stderr || `git ${args.join(' ')} 失败\n`)
    process.exit(1)
  }
  return result.stdout
}

function stagedFiles() {
  return git(['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z', '--'])
    .split('\0')
    .filter(Boolean)
}

/** 跑一个检查并记录结果；返回是否通过。缺可执行文件时算失败，避免静默放过。 */
function check(label, args) {
  const started = Date.now()
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' })
  const seconds = ((Date.now() - started) / 1000).toFixed(1)
  if (result.status === 0) {
    process.stdout.write(`  ✔ ${label}（${seconds}s）\n`)
    return true
  }
  process.stderr.write(`  ✘ ${label}（${seconds}s）\n`)
  return false
}

/** 像 check，但成功时只回放最后一行摘要：文档检查会为历史钉板逐条打提示，每次提交刷屏没必要。 */
function checkQuiet(label, args) {
  const started = Date.now()
  const result = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' })
  const seconds = ((Date.now() - started) / 1000).toFixed(1)
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  if (result.status === 0) {
    const summary = output.trimEnd().split('\n').filter(Boolean).at(-1) ?? ''
    process.stdout.write(`  ✔ ${label}（${seconds}s）${summary ? ` ${summary}` : ''}\n`)
    return true
  }
  process.stderr.write(output.endsWith('\n') || output === '' ? output : `${output}\n`)
  process.stderr.write(`  ✘ ${label}（${seconds}s）\n`)
  return false
}

function missingDependency(bin) {
  if (existsSync(join(root, bin))) return false
  process.stderr.write(`缺少 node_modules（未找到 ${bin}）。先执行 \`npm ci\`；本次提交只跑不依赖它安装的检查。\n`)
  return true
}

/** 暂存内容的字节数：先取索引里的 blob SHA，再批量问大小，避免每个文件起一个进程。 */
function stagedBlobSizes(paths) {
  const listing = spawnSync('git', ['ls-files', '-s', '-z', '--', ...paths], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const entries = (listing.stdout ?? '')
    .split('\0')
    .filter(Boolean)
    .map(record => {
      const [meta, file] = record.split('\t')
      return { oid: meta.split(' ')[1], file }
    })
  if (entries.length === 0) return new Map()
  const batch = spawnSync('git', ['cat-file', '--batch-check=%(objectsize)'], {
    cwd: root,
    encoding: 'utf8',
    input: entries.map(entry => entry.oid).join('\n') + '\n'
  })
  const sizes = (batch.stdout ?? '').trimEnd().split('\n')
  return new Map(entries.map((entry, index) => [entry.file, Number(sizes[index])]))
}

/** HEAD 里同名文件的大小；不存在（新文件）时为 null。 */
function headBlobSize(file) {
  const result = spawnSync('git', ['cat-file', '-s', `HEAD:${file}`], { cwd: root, encoding: 'utf8' })
  return result.status === 0 ? Number(result.stdout.trim()) : null
}

function formatMb(bytes) {
  return `${(bytes / 1048576).toFixed(2)} MB`
}

const files = stagedFiles()
if (files.length === 0) process.exit(0)

const codeFiles = files.filter(file => codeExtension.test(file))
const docFiles = files.filter(file => file.endsWith('.md'))
const rendererFiles = codeFiles.filter(file => file.startsWith('src/renderer/'))
const eslintFiles = codeFiles.filter(file =>
  !eslintIgnoredPrefixes.some(prefix => file.startsWith(prefix)) &&
  !/^out-plugin[^/]*\//.test(file) &&
  !eslintIgnoredExact.has(file) &&
  !(file.startsWith('scripts/') && file.endsWith('.mjs')) &&
  !(file.startsWith('tests/integration/') && file.endsWith('.mjs'))
)

const tasks = []

// 文件大小：仓库体积只靠人自觉就会再次被大文件撑大，成本又只有几毫秒，放在最前面。
if (!skip.has('size')) {
  const configured = Number(process.env.COGENT_MAX_FILE_MB)
  const maxFileMb = Number.isFinite(configured) && configured > 0 ? configured : 2
  const maxFileBytes = Math.round(maxFileMb * 1048576)
  tasks.push(() => {
    const overLimit = []
    const grandfathered = []
    for (const [file, size] of stagedBlobSizes(files)) {
      if (!Number.isFinite(size) || size <= maxFileBytes) continue
      const base = headBlobSize(file)
      if (base !== null && base > maxFileBytes) grandfathered.push([file, size])
      else overLimit.push([file, size])
    }
    for (const [file, size] of grandfathered) process.stdout.write(`  · 已超限但 HEAD 本来就超限，放行：${file}（${formatMb(size)}）\n`)
    if (overLimit.length === 0) {
      process.stdout.write(`  ✔ 文件大小（≤ ${maxFileMb} MB）\n`)
      return true
    }
    process.stderr.write(overLimit.map(([file, size]) => `  ${formatMb(size)} 超过 ${maxFileMb} MB：${file}\n`).join(''))
    process.stderr.write('大文件不进 git：放打包资源或首次下载，字体走 woff2 或子集化。确实要提交用 `COGENT_MAX_FILE_MB=<大小>` 放宽。\n')
    process.stderr.write(`  ✘ 文件大小（≤ ${maxFileMb} MB）\n`)
    return false
  })
}

// 冲突标记：一定会让构建和测试白跑，成本几乎为零。
if (!skip.has('whitespace')) {
  tasks.push(() => {
    const diff = spawnSync('git', ['diff', '--cached', '--check', '--'], { cwd: root, encoding: 'utf8' })
    const lines = (diff.stdout ?? '').split('\n').filter(Boolean)
    const conflicts = lines.filter(line => line.includes('leftover conflict marker'))
    const whitespace = lines.filter(line => !line.includes('leftover conflict marker'))
    if (whitespace.length > 0) process.stderr.write(`提示（不拦截）：${whitespace.length} 处行尾空白，见 \`git diff --cached --check\`\n`)
    if (conflicts.length === 0) return true
    process.stderr.write(conflicts.map(line => `  ${line}\n`).join(''))
    return false
  })
}

if (!skip.has('eslint') && eslintFiles.length > 0) {
  const architectureMap = eslintFiles.filter(file => file.startsWith('docs/架构地图/'))
  if (architectureMap.length > 0 && !existsSync(join(root, 'docs', '架构地图', 'node_modules'))) {
    process.stderr.write('跳过架构地图源码 lint：缺少 docs/架构地图/node_modules（`npm --prefix docs/架构地图 ci`）\n')
  }
  const targets = eslintFiles.filter(file => !architectureMap.includes(file) || existsSync(join(root, 'docs', '架构地图', 'node_modules')))
  if (targets.length > 0 && !missingDependency('node_modules/eslint/bin/eslint.js')) {
    tasks.push(() => check(`ESLint（${targets.length} 个文件）`, ['node_modules/eslint/bin/eslint.js', ...targets]))
  }
}

// 字号治理只覆盖渲染层源码，直接传暂存文件即可，不必整仓扫。
if (!skip.has('typography') && rendererFiles.length > 0) {
  tasks.push(() => check(`字号检查（${rendererFiles.length} 个文件）`, ['scripts/check/check-typography.mjs', ...rendererFiles]))
}

// 文档检查要读全仓链接，文件级无法断章取义，整仓扫描约 0.5 秒。
if (!skip.has('docs') && docFiles.length > 0) {
  tasks.push(() => checkQuiet('文档检查（整仓链接与锚点）', ['scripts/check/check-docs.mjs']))
}

if (!skip.has('typecheck')) {
  // 只认 TypeScript 文件：改字体、图片、css 不需要重跑 tsc。
  const typeScriptFiles = files.filter(file => /\.(?:ts|tsx|mts|cts)$/.test(file))
  const needsWeb = typeScriptFiles.some(file =>
    file.startsWith('src/renderer/') || file.startsWith('src/shared/') || file.startsWith('tests/renderer/') || file.startsWith('tests/browser/') || /^src\/plugins\/office\/ui(?:-view)?\.ts$/.test(file) || file === 'tests/setup-web.ts'
  )
  const needsNode = typeScriptFiles.some(file =>
    !file.startsWith('docs/架构地图/') && (
      file.startsWith('src/shared/') ||
      file === 'src/plugins/office/server.ts' || file.startsWith('src/types/') ||
      /^src\/(?:electron|host|node|protocol)\//.test(file) ||
      /^tests\/(?:electron|host|integration|shared|packaging)\//.test(file) ||
      [
        /^scripts\/plugin\/[^/]+\.d\.mts$/,
        'vitest.config.ts', 'electron.vite.config.ts', 'tests/browser-harness.config.ts', 'scripts/build/pdf-assets.ts', 'scripts/build/playwright-injected.ts', 'scripts/build/preview-licenses.ts', 'scripts/build/renderer-csp.ts'
      ].some(rule => typeof rule === 'string' ? rule === file : rule.test(file))
    )
  )
  const needsProtocol = files.some(file => file.startsWith('src/protocol/') || file === 'tsconfig.protocol.json')
  if ((needsWeb || needsNode || needsProtocol) && !missingDependency('node_modules/typescript/bin/tsc')) {
    if (needsNode) tasks.push(() => check('类型（tsconfig.node.json）', ['node_modules/typescript/bin/tsc', '--noEmit', '--composite', 'false', '-p', 'tsconfig.node.json']))
    if (needsWeb) tasks.push(() => check('类型（tsconfig.web.json）', ['node_modules/typescript/bin/tsc', '--noEmit', '--composite', 'false', '-p', 'tsconfig.web.json']))
    if (needsProtocol) tasks.push(() => check('类型（tsconfig.protocol.json）', ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.protocol.json']))
  }
}

if (tasks.length === 0) {
  process.stdout.write(`提交前检查：${files.length} 个文件无适用项，已跳过。\n`)
  process.exit(0)
}

process.stdout.write(`提交前检查：${files.length} 个暂存文件\n`)
const results = tasks.map(task => task())
if (results.every(Boolean)) process.stdout.write('提交前检查通过。\n')
else {
  process.stderr.write('提交前检查未通过。修复后重新暂存；确认要跳过用 `git commit --no-verify`。\n')
  process.exit(1)
}
