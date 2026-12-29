/** 图码保真校验：确保架构地图引用的文件路径、剥离注释后的代码符号、关键实现不变量与模型/说明双向映射真实有效。 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LikeC4 } from 'likec4'
import ts from 'typescript'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { edgeDetails, moduleDetails, viewDetails, type SourceRef } from '../src/模块说明'
import { viewRoutePlans } from '../src/路线配置'
import { viewIds } from '../src/视图'
import { viewLayouts } from '../src/视图布局'

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const mapRoot = fileURLToPath(new URL('..', import.meta.url))
let instance: LikeC4

function collectCodeTokens(raw: string, fileName: string): Set<string> {
  const scriptKind = fileName.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : fileName.endsWith('.ts')
      ? ts.ScriptKind.TS
      : ts.ScriptKind.JS
  const sourceFile = ts.createSourceFile(fileName, raw, ts.ScriptTarget.Latest, false, scriptKind)
  const out = new Set<string>()
  const addMatch = (text: string): void => {
    for (const match of text.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) out.add(match[0])
  }
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
      out.add(node.text)
    } else if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
      addMatch(node.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return out
}

function walkFiles(dir: string, predicate: (name: string) => boolean): string[] {
  const result: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) result.push(...walkFiles(full, predicate))
    else if (predicate(entry.name)) result.push(full)
  }
  return result
}

beforeAll(async () => {
  instance = await LikeC4.fromWorkspace(fileURLToPath(new URL('../模型/', import.meta.url)), {
    logger: false,
    throwIfInvalid: true,
  })
})

afterAll(async () => {
  await instance.dispose()
})

function collectSources(): { owner: string; ref: SourceRef }[] {
  const list: { owner: string; ref: SourceRef }[] = []
  for (const [id, detail] of Object.entries(moduleDetails)) {
    for (const ref of detail.sources) list.push({ owner: `module:${id}`, ref })
  }
  for (const [id, detail] of Object.entries(edgeDetails)) {
    for (const ref of detail.sources) list.push({ owner: `edge:${id}`, ref })
  }
  for (const [id, detail] of Object.entries(viewDetails)) {
    for (const ref of detail.sources) list.push({ owner: `view:${id}`, ref })
  }
  return list
}

describe('图码保真校验', () => {
  it('所有模块、连线与视图引用的仓库路径真实存在，且剥离注释后代码符号逐一命中', () => {
    const cache = new Map<string, Set<string>>()
    // reference/ 是本地 sparse clone（.gitignore），CI 不拉取；缺失时只跳过这些证据路径，
    // 仓库内路径仍逐条强制存在。本地已 sync 的仓库照常核对，避免把“没同步”当成“路径正确”。
    const referenceRoot = resolve(repoRoot, 'reference')
    for (const { owner, ref } of collectSources()) {
      if (ref.path.startsWith('reference/')) {
        const repo = ref.path.split('/')[1]
        if (!existsSync(referenceRoot) || !existsSync(resolve(referenceRoot, repo))) continue
      }
      const abs = resolve(repoRoot, ref.path)
      expect(existsSync(abs), `${owner} 引用了不存在的文件: ${ref.path}`).toBe(true)

      // 对代码文件剥离注释后逐一核对非中文代码标识符与 Class.method 分量（防止被注释里的退役说明兜底）。
      if (ref.path.startsWith('src/') || ref.path.startsWith('scripts/') || /^evals\/scripts\/.+\.mjs$/.test(ref.path)) {
        let codeTokens = cache.get(abs)
        if (codeTokens === undefined) {
          codeTokens = collectCodeTokens(readFileSync(abs, 'utf8'), abs)
          cache.set(abs, codeTokens)
        }
        const tokens = ref.symbol
          .split(/[·\s,()]+/)
          .map((t) => t.trim())
          .filter((t) => /^[A-Za-z_][A-Za-z0-9_.]*$/.test(t))
          .flatMap((t) => t.split('.').filter((part) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(part)))
        for (const token of tokens) {
          expect(
            codeTokens.has(token),
            `${owner} 在 ${ref.path} 有效代码中未找到符号令牌 "${token}"（完整声明: ${ref.symbol}）`,
          ).toBe(true)
        }
      }
    }
  })

  it('C4 视图节点、视图布局表与模块说明保持 1:1 双向齐备', async () => {
    const model = await instance.layoutedModel()
    const seenNodes = new Set<string>()

    for (const id of viewIds) {
      expect(viewDetails[id], `viewDetails 缺少 ${id}`).toBeDefined()
      expect(viewLayouts[id], `viewLayouts 缺少 ${id}`).toBeDefined()
      const view = model.view(id).$layouted
      const spec = viewLayouts[id]

      const rowChildren = new Set(Object.values(spec.rowContainers ?? {}).flat())
      for (const node of view.nodes) {
        seenNodes.add(node.id)
        expect(moduleDetails[node.id], `视图 ${id} 节点 ${node.id} 缺少 moduleDetails 说明`).toBeDefined()
        const isBoundary = node.children.length > 0 && spec.rowContainers?.[node.id] === undefined
        if (!isBoundary && !rowChildren.has(node.id)) {
          expect(spec.slots[node.id], `视图 ${id} 叶子节点 ${node.id} 缺少网格槽位`).toBeDefined()
        }
      }

      // 布局声明中不能留有模型已删掉的悬空节点 ID
      const viewNodeIds = new Set<string>(view.nodes.map((n) => n.id))
      for (const slotId of Object.keys(spec.slots)) {
        expect(viewNodeIds.has(slotId), `viewLayouts.${id}.slots 存在悬空节点: ${slotId}`).toBe(true)
      }
    }

    // moduleDetails 不保留未在任何视图中出现过的废弃孤立条目
    for (const id of Object.keys(moduleDetails)) {
      expect(seenNodes.has(id), `moduleDetails 存在未出现在任何视图的孤立条目: ${id}`).toBe(true)
    }

    // 全部注册视图中的每一条渲染边都必须在 edgeDetails 中具备明确契约说明，不允许退化为通用兜底废话
    const seenEdges = new Set<string>()
    for (const viewId of viewIds) {
      for (const edge of model.view(viewId).$layouted.edges) {
        const key = `${edge.source}>${edge.target}`
        seenEdges.add(key)
        expect(edgeDetails[key], `${viewId} 连线 ${key} 缺少 edgeDetails 契约说明`).toBeDefined()
      }
    }
    for (const key of Object.keys(edgeDetails)) {
      expect(seenEdges.has(key), `edgeDetails 存在未在任何视图中出现的孤立连线: ${key}`).toBe(true)
    }
  })

  it('所有登记的路线高亮配置引用的视图、叶子节点与连线真实存在且单条路线内不重复', async () => {
    const model = await instance.layoutedModel()
    for (const [viewId, plan] of Object.entries(viewRoutePlans)) {
      expect((viewIds as readonly string[]).includes(viewId), `viewRoutePlans 存在未注册视图: ${viewId}`).toBe(true)
      const view = model.view(viewId).$layouted
      const leafIds = new Set<string>(view.nodes.filter((n) => n.children.length === 0).map((n) => n.id))
      const edgeKeys = new Set(view.edges.map((e) => `${e.source}>${e.target}`))
      const seenRouteIds = new Set<string>()

      for (const route of plan.routes) {
        expect(seenRouteIds.has(route.id), `${viewId} 存在重复路线 ID: ${route.id}`).toBe(false)
        seenRouteIds.add(route.id)
        const routeNodes = new Set<string>()
        for (const nodeId of route.nodes) {
          expect(leafIds.has(nodeId), `${viewId} 路线 ${route.id} 引用了非叶子或不存在节点: ${nodeId}`).toBe(true)
          expect(routeNodes.has(nodeId), `${viewId} 路线 ${route.id} 内节点重复: ${nodeId}`).toBe(false)
          routeNodes.add(nodeId)
        }
        if (route.detailNode !== undefined) {
          expect(routeNodes.has(route.detailNode), `${viewId} 详情节点不在路线 ${route.id} 中`).toBe(true)
        }
        const routeEdges = new Set<string>()
        for (const edgeKey of route.edges) {
          expect(edgeKeys.has(edgeKey), `${viewId} 路线 ${route.id} 引用了不存在连线: ${edgeKey}`).toBe(true)
          expect(routeEdges.has(edgeKey), `${viewId} 路线 ${route.id} 内连线重复: ${edgeKey}`).toBe(false)
          routeEdges.add(edgeKey)
        }
      }
    }
  })

  it('已彻底剥离对主应用 src/renderer 的跨目录引用且不跳转 GitHub 外链', () => {
    const viteConfig = readFileSync(fileURLToPath(new URL('../vite.config.ts', import.meta.url)), 'utf8')
    const tsConfig = readFileSync(fileURLToPath(new URL('../tsconfig.json', import.meta.url)), 'utf8')
    const css = readFileSync(fileURLToPath(new URL('../src/页面.css', import.meta.url)), 'utf8')
    const panel = readFileSync(fileURLToPath(new URL('../src/components/模块面板.tsx', import.meta.url)), 'utf8')
    const app = readFileSync(fileURLToPath(new URL('../src/App.tsx', import.meta.url)), 'utf8')
    expect(viteConfig).not.toContain('../../src')
    expect(tsConfig).not.toContain('../../src')
    expect(tsConfig).not.toContain('../../node_modules')
    expect(css).not.toContain('../../../src')
    expect(panel).not.toContain('github.com')
    expect(app).not.toContain('此连线表达两模块间的稳定调用或数据流方向')
  })

  it('关键协议版本、提示词不变量与跨仓 SDK/IM3 模型未发生数值漂移', () => {
    const modelFiles = walkFiles(resolve(mapRoot, '模型'), (name) => name.endsWith('.c4'))
    const srcFiles = walkFiles(resolve(mapRoot, 'src'), (name) => name.endsWith('.ts') || name.endsWith('.tsx'))
    const allTexts = [...modelFiles, ...srcFiles].map((file) => ({
      file,
      text: readFileSync(file, 'utf8'),
    }))

    // 1. PROTOCOL_VERSION 单源对齐
    const coreTs = readFileSync(resolve(repoRoot, 'src/protocol/core.ts'), 'utf8')
    const protoMatch = /export const PROTOCOL_VERSION = (\d+)/.exec(coreTs)
    expect(protoMatch).not.toBeNull()
    const protocolVersion = protoMatch![1]
    const flowModel = readFileSync(resolve(mapRoot, '模型/流程.c4'), 'utf8')
    const authNotes = readFileSync(resolve(mapRoot, 'src/流程说明/认证与审批.ts'), 'utf8')
    expect(flowModel).toContain(`PROTOCOL_VERSION ${protocolVersion}`)
    expect(authNotes).toContain(`PROTOCOL_VERSION ${protocolVersion}`)
    for (const { file, text } of allTexts) {
      for (const m of text.matchAll(/PROTOCOL_VERSION\s+(\d+)/g)) {
        expect(m[1], `${file} 仍保留过期 PROTOCOL_VERSION ${m[1]}`).toBe(protocolVersion)
      }
    }

    // 2. 动态提示词段数与 skills 排位（DYNAMIC_SECTION_ORDER 单源对齐）
    const sectionsTs = readFileSync(resolve(repoRoot, 'src/host/runtime/prompts/sections.ts'), 'utf8')
    const orderMatch = /export const DYNAMIC_SECTION_ORDER = \[([\s\S]*?)\] as const/.exec(sectionsTs)
    expect(orderMatch).not.toBeNull()
    const dynamicSections = [...orderMatch![1].matchAll(/'([^']+)'/g)].map((m) => m[1])
    const skillsPos = dynamicSections.indexOf('skills') + 1
    expect(skillsPos).toBeGreaterThan(0)
    const promptNotes = readFileSync(resolve(mapRoot, 'src/流程说明/提示词工程.ts'), 'utf8')
    const capNotes = readFileSync(resolve(mapRoot, 'src/流程说明/能力与扩展.ts'), 'utf8')
    expect(promptNotes).toContain(`${dynamicSections.length} 段`)
    expect(capNotes).toContain(`第 ${skillsPos} 位`)
    expect(flowModel).toContain(`${dynamicSections.length} 段`)
    expect(flowModel).toContain(`第 ${skillsPos} 位`)

    // 3. 系统提醒源数量（SYSTEM_REMINDER_SOURCES 单源对齐）
    const remindersTs = readFileSync(resolve(repoRoot, 'src/host/runtime/prompts/reminders.ts'), 'utf8')
    const remMatch = /export const SYSTEM_REMINDER_SOURCES = \[([\s\S]*?)\] as const/.exec(remindersTs)
    expect(remMatch).not.toBeNull()
    const reminderCount = [...remMatch![1].matchAll(/'([^']+)'/g)].length
    expect(promptNotes).toContain(`${reminderCount} 类提醒源`)
    expect(promptNotes).not.toContain('4 类提醒源')

    // 4. 已退役上下文与浏览器旧符号不回流
    for (const { file, text } of allTexts) {
      expect(text, `${file} 不应再使用已退役的 estimateContext`).not.toContain('estimateContext')
      expect(text, `${file} 不应再引用已删除的 BrowserControlShield`).not.toContain('BrowserControlShield')
    }
    const workspaceNotes = readFileSync(resolve(mapRoot, 'src/流程说明/工作区协同.ts'), 'utf8')
    const mainNotes = readFileSync(resolve(mapRoot, 'src/模块说明.ts'), 'utf8')
    expect(mainNotes).not.toContain('不开放 CDP')
    const extManifest = JSON.parse(
      readFileSync(resolve(repoRoot, 'resources/browser-extension/manifest.json'), 'utf8'),
    ) as { version?: string }
    expect(extManifest.version).toBeDefined()
    expect(workspaceNotes).toContain(extManifest.version!)
    const flowModelText = readFileSync(resolve(mapRoot, '模型/流程.c4'), 'utf8')
    expect(flowModelText).toContain(`MV3 扩展 ${extManifest.version!}`)

    // 5. @im3/plugin-sdk 版本与 package.json 对齐，并在相邻 im3-plugin 可用时核对跨仓真实符号
    const rootPkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8')) as {
      devDependencies?: Record<string, string>
    }
    const sdkSpec = rootPkg.devDependencies?.['@im3/plugin-sdk'] ?? ''
    const sdkVer = /im3-plugin-sdk-(\d+\.\d+\.\d+)\.tgz/.exec(sdkSpec)?.[1]
    expect(sdkVer).toBeDefined()
    const pluginModel = readFileSync(resolve(mapRoot, '模型/插件.c4'), 'utf8')
    expect(pluginModel).toContain(sdkVer!)

    const im3Root = resolve(repoRoot, '../im3-plugin')
    if (existsSync(im3Root)) {
      const approvalTokens = collectCodeTokens(
        readFileSync(resolve(im3Root, 'electron/main/core/plugins/installation-approval.js'), 'utf8'),
        'installation-approval.js',
      )
      const capTokens = collectCodeTokens(
        readFileSync(resolve(im3Root, 'electron/main/features/plugins/host-capabilities.js'), 'utf8'),
        'host-capabilities.js',
      )
      expect(approvalTokens.has('installationApproval')).toBe(true)
      expect(capTokens.has('callAction')).toBe(true)
      expect(pluginModel).not.toContain('pluginGrants')
      expect(pluginModel).not.toContain('pluginNativeApprovals')
      expect(pluginModel).not.toContain('host-capabilities.js · dispatch')
      expect(pluginModel).not.toContain('host-capabilities.dispatch')
    }
  })
})
