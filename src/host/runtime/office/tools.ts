/**
 * 办公转换/渲染/重算及候选准备/审阅工具，候选合同见 docs/计划/办公套件重构方案.md §3.3。
 * - 工具schema默认静态注册，执行仍复核当前实际读入的生产技能；COGENT_OFFICE_STATIC_TOOLS=0可回退懒注册；
 * - 只读已授权输入：工作区路径或当前 FileLeaseBridge grantHandle；prepare 仅支持授权本地路径；
 *   输出只写 Host 私有临时目录（<hostRoot>/tmp/office/<job>/），不改写工作区文件；
 * - office_render 返回 PNG 受像素/字节上限与决定 38 原生识图模态校验（纯文本模型拒绝返回图片）。
 */
import { existsSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { Type } from 'typebox'
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { OfficeRuntimeOwner } from './runtime-owner'
import { OFFICE_LIMITS, type OfficeInput } from './input'
import type { FileLeaseBridge } from '../file-views/lease-bridge'
import { MCP_APP_IMAGE_MAX_BYTES, MCP_APP_IMAGE_MAX_PIXELS } from '../../../protocol'
import { imageDimensions } from '../mcp/apps-owner'
import { createCandidateTools } from './candidates/tools'
import type { CandidateRun, OfficeCandidates } from './candidates/service'
import type { OfficeHtmlPrintBridge } from './print/host-bridge'

export interface OfficeToolContext {
  sessionId: string
  /** 会话工作区根快照求值（只读根内输入） */
  roots: () => readonly string[]
  /** 会话 cwd：相对路径输入按此解析成绝对路径后再走根内校验（缺省时相对路径视为非法） */
  cwd?: () => string
  owner: OfficeRuntimeOwner
  /** 把当前会话活实例持有的 grantHandle 解析为受控读取参数（McpAppsOwner 权威） */
  resolveGrant: (handle: string) => { instanceId: string; handle: string; size: number; name: string } | undefined
  leaseBridge: FileLeaseBridge
  /** 当前模型是否原生支持图片输入（决定 38） */
  modelSupportsImage: () => boolean
  /** 当前模型明确声明的图片额度；不为未声明模型制造额外张数限制。 */
  modelImageLimits?: () => { maxPerMessage?: number; maxPerRequest?: number } | undefined
  /** 执行前复核：当前会话已激活办公生产技能（否则拒绝执行） */
  officeSkillsActive: () => boolean
  candidates?: OfficeCandidates
  candidateRun?: () => CandidateRun
  canPrepareCandidate?: () => boolean
  resolveDelegationInput?: (handle: string) => OfficeInput | undefined
  htmlPrinter?: OfficeHtmlPrintBridge
}

const OFFICE_SKILL_PREREQUISITE = '调用前须先通过 skill 工具或 /skill: 加载 docx / pdf / pptx / xlsx 生产技能。'
const OFFICE_SKILL_REQUIRED = `办公生产技能未加载：${OFFICE_SKILL_PREREQUISITE}`
const OFFICE_INPUT_DESCRIPTION = '输入文档：工作区内路径（绝对路径，或相对会话 cwd 的相对路径）、当前会话先前 office_* 调用返回的产物路径，或当前协同面板签发的 grantHandle。用户消息中的附件 path 通常在工作区外，须先将该附件复制到当前会话工作区后传副本路径；其他工作区外文件或历史快照在协同面板打开后使用 grantHandle'
const inputSchema = Type.Union([Type.String({ description: OFFICE_INPUT_DESCRIPTION }), Type.Object({ grantHandle: Type.String() }), Type.Object({ delegationHandle: Type.String() })])

/** 把连续页码压成区间（1,2,3,7 → "1-3, 7"），回执里列未渲染页用。 */
function compressPages(pages: number[]): string {
  const sorted = [...pages].sort((a, b) => a - b)
  const parts: string[] = []
  let start = sorted[0], previous = sorted[0]
  for (const page of sorted.slice(1).concat([Number.NaN])) {
    if (page === previous + 1) { previous = page; continue }
    parts.push(start === previous ? String(start) : `${start}-${previous}`)
    start = previous = page
  }
  return parts.join(', ')
}

export interface RenderReceiptInput {
  /** 实际返回的图及其页码（按返回顺序） */
  images: Array<{ page?: number; width?: number; height?: number }>
  /** 文档按最终 PDF 分页的总页数；引擎未给时缺省 */
  total?: number
  backend: string
  warnings: string[]
  outputDir: string
  /** 来源格式与分页方式（如 xlsx / pdf），只做客观陈述 */
  sourceFormat?: string
  pageLayout?: string
}

/**
 * 渲染回执：把「文档共几页 / 本次看了哪几页 / 还有几页没看」完整告诉模型。
 * 只陈述客观事实，不替模型决定该看哪些页——模型自己会据「3 张表导出 8 页、只看了 2 页」判断要不要继续看。
 */
export function renderReceipt(input: RenderReceiptInput): { labels: string[]; summary: string; rendered: number[]; unrendered: number[] } {
  const rendered = input.images.map(image => image.page).filter((page): page is number => typeof page === 'number')
  const total = input.total !== undefined && Number.isInteger(input.total) && input.total > 0 ? input.total : undefined
  const unrendered = total === undefined ? [] : Array.from({ length: total }, (_v, i) => i + 1).filter(page => !rendered.includes(page))
  const labels = input.images.map((image, index) => {
    const page = typeof image.page === 'number' ? `第 ${image.page} 页` : `第 ${index + 1} 张（页码未知）`
    return typeof image.width === 'number' && typeof image.height === 'number' ? `${page}（${image.width}×${image.height} px）` : page
  })
  const lines: string[] = []
  if (input.sourceFormat !== undefined && input.pageLayout !== undefined) lines.push(`${input.sourceFormat} 按${input.pageLayout === 'pdf' ? '最终 PDF ' : input.pageLayout}分页`)
  lines.push(total !== undefined ? `文档共 ${total} 页` : '文档总页数未知')
  lines.push(rendered.length > 0 ? `本次渲染第 [${rendered.join(', ')}] 页（${input.images.length} 张图）` : `本次渲染 ${input.images.length} 张图`)
  if (rendered.length < input.images.length) lines.push(`${input.images.length - rendered.length} 张图页码未知`)
  if (total !== undefined) lines.push(unrendered.length === 0 ? '全部页面已渲染' : `${rendered.length < input.images.length ? '尚未确认渲染' : '未渲染'} ${unrendered.length} 页：${compressPages(unrendered)}`)
  lines.push(`后端 ${input.backend}${input.warnings.length > 0 ? `；${input.warnings.join('；')}` : ''}`)
  lines.push(`产物：${input.outputDir}`)
  return { labels, summary: lines.join('。'), rendered, unrendered }
}

function describe(result: { outputDir: string; files: Array<{ relPath: string; mime: string; bytes: number }>; backend: string; warnings: string[]; details?: Record<string, unknown> }): string {
  const lines = [`后端：${result.backend}`, `输出目录：${result.outputDir}`, ...result.files.map((f) => `- ${result.outputDir}${sep}${f.relPath}（${f.mime}，${f.bytes} 字节）`)]
  if (result.details !== undefined) lines.push(`详情：${JSON.stringify(result.details)}`)
  if (result.warnings.length > 0) lines.push(`已知限制：${result.warnings.join('；')}`)
  lines.push('把产物写入工作区目标路径请使用 write 工具（走正常写入审批）。')
  return lines.join('\n')
}

/** 创建会话级办公工具实例（每会话各一份闭包；注册幂等由 SessionManager 保证） */
export function officeInputResolver(ctx: OfficeToolContext): (input: string | { grantHandle: string } | { delegationHandle: string }) => OfficeInput {
  return (input) => {
    if (!ctx.officeSkillsActive()) throw new Error(OFFICE_SKILL_REQUIRED)
    if (typeof input === 'object') {
      if ('delegationHandle' in input) {
        const transferred = ctx.resolveDelegationInput?.(input.delegationHandle)
        if (transferred === undefined) throw new Error('父会话转授句柄已撤销、换版或不属于本次激活')
        return transferred
      }
      const grant = ctx.resolveGrant(input.grantHandle)
      const url = ctx.leaseBridge.endpointUrl
      if (grant === undefined || url === undefined) throw new Error('grantHandle 已失效或不属于当前会话的协同面板')
      return { grant: { url, instanceId: grant.instanceId, handle: grant.handle, size: grant.size, name: grant.name } }
    }
    if (!isAbsolute(input)) {
      if (ctx.cwd === undefined) throw new Error('输入必须是工作区内绝对路径或 grantHandle')
      input = resolve(ctx.cwd(), input)
    }
    const real = existsSync(input) ? realpathSync.native(input) : input
    const candidate = ctx.candidateRun === undefined ? undefined : ctx.candidates?.input(ctx.sessionId, ctx.candidateRun(), real)
    if (candidate !== undefined) return candidate
    if (ctx.candidates?.isPrivatePath(input)) throw new Error('输入不是当前回合的办公候选，不能通过宽工作区根访问候选私有目录')
    if (ctx.owner.isPrivateOutputPath(input)) {
      const output = ctx.owner.resolveSessionOutput(ctx.sessionId, real)
      if (output !== undefined) return output
      throw new Error('输入不是当前会话的办公产物，不能通过工作区根访问 Host 私有办公目录')
    }
    const root = ctx.roots().find(candidate => {
      const base = existsSync(candidate) ? realpathSync.native(candidate) : candidate
      const delta = relative(base, real)
      return delta.length > 0 && delta !== '..' && !delta.startsWith(`..${sep}`) && !isAbsolute(delta)
    })
    if (root === undefined) {
      const output = ctx.owner.resolveSessionOutput(ctx.sessionId, real)
      if (output !== undefined) return output
      // 两种原因分开说清，模型不必再拿相对路径首试：历史无根会话（roots 为空，cwd 回落主目录）什么磁盘路径都过不了根校验；
      // 有根会话则是路径越界。新会话即使没选项目也有受管默认目录作根（docs/模块/工作区与项目.md），不会落到前一种。
      if (ctx.roots().length === 0) {
        throw new Error('当前会话未绑定工作区目录（历史无工作区会话），办公工具无法直接访问磁盘路径；请新建会话、绑定项目目录，或在协同面板打开文件后用 grantHandle')
      }
      throw new Error('输入不在会话工作区根内，也不是当前会话的办公产物。用户已提供的附件须先复制到当前会话工作区，再传副本路径；其他工作区外文件请在协同面板打开后用 grantHandle')
    }
    return { path: real }
  }
}
export function createOfficeTools(ctx: OfficeToolContext): ToolDefinition[] {
  const resolveInput = officeInputResolver(ctx)
  const guard = async <T>(run: () => Promise<T>): Promise<T> => {
    if (!ctx.officeSkillsActive()) throw new Error(OFFICE_SKILL_REQUIRED)
    return run()
  }
  return [
    defineTool({
      name: 'office_print_html', label: '静态HTML打印PDF',
      description: `${OFFICE_SKILL_PREREQUISITE}把授权的静态HTML快照交Electron Chromium打印为PDF；脚本、网络、导航及外部文件均禁用，仅支持内联CSS/data图片与字体。输出为本会话受管PDF，不改原件。仅桌面壳可用。`,
      parameters: Type.Object({ input: inputSchema, landscape: Type.Optional(Type.Boolean()) }),
      async execute(_id, params, signal) {
        return guard(async () => {
          if (ctx.htmlPrinter === undefined) throw new Error('当前Host没有Electron静态打印通道')
          const result = await ctx.htmlPrinter.print(ctx.sessionId, resolveInput(params.input), params.landscape, signal)
          return { content: [{ type: 'text', text: describe(result) }], details: { outputDir: result.outputDir, backend: result.backend, files: result.files.map(file => file.path) } }
        })
      }
    }),
    defineTool({
      name: 'office_convert',
      label: '办公格式转换',
      description: `${OFFICE_SKILL_PREREQUISITE}经 Host 托管的办公运行时转换文档（DOCX/PPTX/XLSX→PDF、XLSX→CSV/JSON、PDF→文本等）。产物写入 Host 私有临时目录，不改写工作区文件。`,
      parameters: Type.Object({ input: inputSchema, targetFormat: Type.String({ description: '目标格式：pdf | csv | json | txt | html | docx | pptx | xlsx | odt | ods | odp' }) }),
      async execute(_id, params, signal) {
        return guard(async () => {
          const result = await ctx.owner.convert(resolveInput(params.input), params.targetFormat, signal ?? undefined, undefined, ctx.sessionId)
          return { content: [{ type: 'text', text: describe(result) }], details: { outputDir: result.outputDir, files: result.files.map((f) => f.relPath), backend: result.backend, warnings: result.warnings, ...result.details } }
        })
      }
    }),
    defineTool({
      name: 'office_render',
      label: '办公页面渲染',
      description: `${OFFICE_SKILL_PREREQUISITE}把文档页面渲染为 PNG 供视觉核对；DOCX/PPTX/XLSX 先经同一原生引擎导出 PDF，再按最终 PDF 页码渲染（XLSX 遵循打印区域）。返回图片给支持识图的模型；纯文本模型会收到说明文本。`,
      parameters: Type.Object({
        input: inputSchema,
        pages: Type.Optional(Type.Array(Type.Number(), { description: '1-based 页码列表（缺省渲染全部，最多 50 页）' })),
        scale: Type.Optional(Type.Number({ description: `缩放 0.25–2，缺省 ${OFFICE_LIMITS.defaultRenderScale}` }))
      }),
      async execute(callId, params, signal) {
        return guard(async () => {
          const input = resolveInput(params.input)
          const result = await ctx.owner.render(input, { pages: params.pages, scale: params.scale }, signal ?? undefined, ctx.sessionId)
          const images = result.files.filter((f) => f.mime === 'image/png')
          const pageInfos = (result.details?.pages ?? []) as Array<{ relPath?: string; page?: number; width?: number; height?: number }>
          const totalPages = result.details?.totalPages
          // 同一文件身份才可认领元数据；缺失或冲突时诚实报未知，不拿请求页冒充实际结果。
          const aligned = images.map(file => {
            const matches = pageInfos.filter(entry => entry.relPath === file.relPath)
            const info = matches.length === 1 ? matches[0] : undefined
            const page = typeof info?.page === 'number' && Number.isInteger(info.page) && info.page >= 1 && (typeof totalPages !== 'number' || info.page <= totalPages) ? info.page : undefined
            return { page, width: info?.width, height: info?.height }
          })
          const receipt = renderReceipt({ images: aligned, total: typeof totalPages === 'number' ? totalPages : undefined, backend: result.backend, warnings: result.warnings, outputDir: result.outputDir, sourceFormat: typeof result.details?.sourceFormat === 'string' ? result.details.sourceFormat : undefined, pageLayout: typeof result.details?.pageLayout === 'string' ? result.details.pageLayout : undefined })
          const details = { outputDir: result.outputDir, pages: receipt.rendered, totalPages: typeof totalPages === 'number' ? totalPages : null, unrenderedPages: receipt.unrendered, backend: result.backend }
          if (!ctx.modelSupportsImage() || images.length === 0) {
            return { content: [{ type: 'text', text: `${receipt.summary}${images.length === 0 ? '' : '\n（当前模型不支持图片输入，已省略图像内容；请改用支持识图的模型或读取文本）'}` }], details: { ...details, imagesOmitted: images.length > 0 } }
          }
          const limits = ctx.modelImageLimits?.(), cap = Math.min(limits?.maxPerMessage ?? Infinity, limits?.maxPerRequest ?? Infinity)
          if (images.length > cap) {
            return { content: [{ type: 'text', text: `${receipt.summary}\n本次渲染 ${images.length} 页，超过当前模型静态图片上限 ${cap} 张，尚未发送任何页图或创建候选审阅凭据。静态上限不等于本次剩余额度；实际还须扣除最新用户硬保护图片及其他占用，并满足宿主媒体字节预算。仅在剩余额度可容纳时，按每批不超过 ${cap} 页调用 office_render(pages: [...])；余量未知时不能保证该批可发送，余量为零时请调整本轮输入或选择可容纳模型，勿重复同一超限渲染。` }], details: { ...details, imagesOmitted: true } }
          }
          const { readFileSync } = await import('node:fs')
          const content: Array<{ type: 'image'; data: string; mimeType: string } | { type: 'text'; text: string }> = []
          for (const [index, file] of images.entries()) {
            const bytes = readFileSync(file.path)
            if (bytes.byteLength > MCP_APP_IMAGE_MAX_BYTES) throw new Error(`渲染图 ${file.relPath} 超过图片字节上限`)
            const dims = imageDimensions(bytes)
            if (dims === undefined || dims.width * dims.height > MCP_APP_IMAGE_MAX_PIXELS) throw new Error(`渲染图 ${file.relPath} 像素超限`)
            content.push({ type: 'text', text: receipt.labels[index] })
            content.push({ type: 'image', data: bytes.toString('base64'), mimeType: 'image/png' })
          }
          content.push({ type: 'text', text: receipt.summary })
          const candidateReceipt = input.path === undefined || ctx.candidateRun === undefined ? undefined : await ctx.candidates?.renderReceipt(ctx.sessionId, ctx.candidateRun(), callId, input.path, result, images.map(image => image.path), signal)
          if (candidateReceipt !== undefined) content.push({ type: 'text', text: `候选审阅凭据：${JSON.stringify(candidateReceipt)}；确认图片内容后，用 office_review 提交本凭据与审阅结论。` })
          return { content, details: { ...details, imagesOmitted: false, ...candidateReceipt } }
        })
      }
    }),
    defineTool({
      name: 'office_update_fields',
      label: '办公字段更新',
      description: `${OFFICE_SKILL_PREREQUISITE}通过完整 LibreOffice/PyUNO 更新 DOCX/XLSX/PPTX 的目录、页码等字段及公式，输出同格式新副本和字段收敛证据，不改原件。无需开启通用完整办公转换开关。`,
      parameters: Type.Object({ input: inputSchema }),
      async execute(_id, params, signal) {
        return guard(async () => {
          const result = await ctx.owner.updateFields(resolveInput(params.input), signal, ctx.sessionId)
          return { content: [{ type: 'text', text: describe(result) }], details: { outputDir: result.outputDir, backend: result.backend, files: result.files.map(file => file.path), warnings: result.warnings, ...result.details } }
        })
      }
    }),
    defineTool({
      name: 'office_recalculate',
      label: '表格公式重算',
      description: `${OFFICE_SKILL_PREREQUISITE}对 XLSX 执行跨表公式重算并输出新文件。使用随包无头 LibreOffice/Calc 引擎刷新全部公式缓存并输出新文件，保留原件。`,
      parameters: Type.Object({ input: inputSchema }),
      async execute(_id, params, signal) {
        return guard(async () => {
          const result = await ctx.owner.recalculate(resolveInput(params.input), signal ?? undefined, ctx.sessionId)
          return { content: [{ type: 'text', text: describe(result) }], details: { outputDir: result.outputDir, backend: result.backend, warnings: result.warnings } }
        })
      }
    }),
    ...(ctx.candidates === undefined || ctx.candidateRun === undefined ? [] : createCandidateTools({
      sessionId: ctx.sessionId, candidates: ctx.candidates, run: ctx.candidateRun,
      canPrepare: ctx.canPrepareCandidate ?? (() => false), resolveInput,
      guard: () => { if (!ctx.officeSkillsActive()) throw new Error(OFFICE_SKILL_REQUIRED) }
    }))
  ]
}
