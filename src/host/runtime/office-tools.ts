/**
 * 办公生产三工具（docs/计划/插件座实现.md §6.2 路径 A）：office_convert / office_render / office_recalculate。
 * - 创建会话时只把三工具名并入 tools allowlist（pi-session-factory），**不预注册**；技能加载（模型调 skill 工具或
 *   用户显式携带）后由 SessionManager 调 pi.registerTool 幂等注册 → pi refreshTools() 因 allowlist 已放行立即激活；
 * - 三工具均只读已授权输入：工作区内路径（会话根内 realpath 校验）或当前活实例的 FileLeaseBridge grantHandle；
 *   输出只写 Host 私有临时目录（<hostRoot>/tmp/office/<job>/），不改写工作区文件；
 * - office_render 返回 PNG 受像素/字节上限与决定 38 原生识图模态校验（纯文本模型拒绝返回图片）。
 */
import { existsSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import { Type } from 'typebox'
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { OfficeRuntimeOwner } from './office-runtime-owner'
import type { FileLeaseBridge } from './file-views/lease-bridge'
import { MCP_APP_IMAGE_MAX_BYTES, MCP_APP_IMAGE_MAX_PIXELS } from '../../protocol'
import { imageDimensions } from './mcp-apps-owner'

export interface OfficeToolContext {
  sessionId: string
  /** 会话工作区根快照求值（只读根内输入） */
  roots: () => readonly string[]
  owner: OfficeRuntimeOwner
  /** 把当前会话活实例持有的 grantHandle 解析为受控读取参数（McpAppsOwner 权威） */
  resolveGrant: (handle: string) => { instanceId: string; handle: string; size: number; name: string } | undefined
  leaseBridge: FileLeaseBridge
  /** 当前模型是否原生支持图片输入（决定 38） */
  modelSupportsImage: () => boolean
  /** 执行前复核：当前会话已激活办公生产技能（否则拒绝执行） */
  officeSkillsActive: () => boolean
}

const OFFICE_INPUT_DESCRIPTION = '输入文档：工作区内绝对路径（须位于会话工作区根内），或当前协同面板签发的 grantHandle（工作区外 / 历史快照只读句柄）'
const inputSchema = Type.Union([Type.String({ description: OFFICE_INPUT_DESCRIPTION }), Type.Object({ grantHandle: Type.String() })])

function describe(result: { outputDir: string; files: Array<{ relPath: string; mime: string; bytes: number }>; backend: string; warnings: string[]; details?: Record<string, unknown> }): string {
  const lines = [`后端：${result.backend}`, `输出目录：${result.outputDir}`, ...result.files.map((f) => `- ${result.outputDir}${sep}${f.relPath}（${f.mime}，${f.bytes} 字节）`)]
  if (result.details !== undefined) lines.push(`详情：${JSON.stringify(result.details)}`)
  if (result.warnings.length > 0) lines.push(`已知限制：${result.warnings.join('；')}`)
  lines.push('把产物写入工作区目标路径请使用 write 工具（走正常写入审批）。')
  return lines.join('\n')
}

/** 创建会话级三工具实例（每个会话各一份闭包；注册幂等由 SessionManager 保证） */
export function createOfficeTools(ctx: OfficeToolContext): ToolDefinition[] {
  const resolveInput = (input: string | { grantHandle: string }): { path?: string; grant?: { url: string; instanceId: string; handle: string; size: number; name: string } } => {
    if (!ctx.officeSkillsActive()) throw new Error('办公生产技能未加载：请先通过 skill 工具或 /skill: 加载 xlsx / docx / pptx / pdf 生产技能')
    if (typeof input === 'object') {
      const grant = ctx.resolveGrant(input.grantHandle)
      const url = ctx.leaseBridge.endpointUrl
      if (grant === undefined || url === undefined) throw new Error('grantHandle 已失效或不属于当前会话的协同面板')
      return { grant: { url, instanceId: grant.instanceId, handle: grant.handle, size: grant.size, name: grant.name } }
    }
    if (!isAbsolute(input)) throw new Error('输入必须是工作区内绝对路径或 grantHandle')
    const real = existsSync(input) ? realpathSync.native(input) : input
    const root = ctx.roots().find(candidate => {
      const base = existsSync(candidate) ? realpathSync.native(candidate) : candidate
      const delta = relative(base, real)
      return delta.length > 0 && delta !== '..' && !delta.startsWith(`..${sep}`) && !isAbsolute(delta)
    })
    if (root === undefined) throw new Error('输入不在会话工作区根内（工作区外文件请在协同面板打开后用 grantHandle）')
    return { path: real }
  }
  const guard = async <T>(run: () => Promise<T>): Promise<T> => {
    if (!ctx.officeSkillsActive()) throw new Error('办公生产技能未加载')
    return run()
  }
  return [
    defineTool({
      name: 'office_convert',
      label: '办公格式转换',
      description: '经 Host 托管的办公运行时转换文档（DOCX/PPTX/XLSX→PDF、XLSX→CSV/JSON、PDF→文本等）。产物写入 Host 私有临时目录，不改写工作区文件。',
      parameters: Type.Object({ input: inputSchema, targetFormat: Type.String({ description: '目标格式：pdf | csv | json | txt | html | docx | pptx | xlsx | odt | ods | odp' }) }),
      async execute(_id, params, signal) {
        return guard(async () => {
          const result = await ctx.owner.convert(resolveInput(params.input), params.targetFormat, signal ?? undefined)
          return { content: [{ type: 'text', text: describe(result) }], details: { outputDir: result.outputDir, files: result.files.map((f) => f.relPath), backend: result.backend, warnings: result.warnings, ...result.details } }
        })
      }
    }),
    defineTool({
      name: 'office_render',
      label: '办公页面渲染',
      description: '把文档页面渲染为 PNG 供视觉核对（PDF、DOCX、PPTX、XLSX 使用原生引擎）。返回图片给支持识图的模型；纯文本模型会收到说明文本。',
      parameters: Type.Object({
        input: inputSchema,
        pages: Type.Optional(Type.Array(Type.Number(), { description: '1-based 页码列表（缺省渲染全部，最多 50 页）' })),
        scale: Type.Optional(Type.Number({ description: '缩放 0.25–2，缺省 1.5' }))
      }),
      async execute(_id, params, signal) {
        return guard(async () => {
          const result = await ctx.owner.render(resolveInput(params.input), { pages: params.pages, scale: params.scale }, signal ?? undefined)
          const images = result.files.filter((f) => f.mime === 'image/png')
          if (!ctx.modelSupportsImage() || images.length === 0) {
            return { content: [{ type: 'text', text: `${describe(result)}\n${images.length === 0 ? '' : '（当前模型不支持图片输入，已省略图像内容；请改用支持识图的模型或读取文本）'}` }], details: { outputDir: result.outputDir, pages: (result.details?.pages ?? []) as number[], backend: result.backend, imagesOmitted: images.length > 0 } }
          }
          const { readFileSync } = await import('node:fs')
          const content: Array<{ type: 'image'; data: string; mimeType: string } | { type: 'text'; text: string }> = []
          for (const file of images) {
            const bytes = readFileSync(file.path)
            if (bytes.byteLength > MCP_APP_IMAGE_MAX_BYTES) throw new Error(`渲染图 ${file.relPath} 超过图片字节上限`)
            const dims = imageDimensions(bytes)
            if (dims === undefined || dims.width * dims.height > MCP_APP_IMAGE_MAX_PIXELS) throw new Error(`渲染图 ${file.relPath} 像素超限`)
            content.push({ type: 'image', data: bytes.toString('base64'), mimeType: 'image/png' })
          }
          content.push({ type: 'text', text: `已渲染 ${images.length} 页（后端 ${result.backend}${result.warnings.length > 0 ? `；${result.warnings.join('；')}` : ''}）。产物：${result.outputDir}` })
          return { content, details: { outputDir: result.outputDir, pages: (result.details?.pages ?? []) as number[], backend: result.backend, imagesOmitted: false } }
        })
      }
    }),
    defineTool({
      name: 'office_recalculate',
      label: '表格公式重算',
      description: '对 XLSX 执行跨表公式重算并输出新文件。使用受管 LibreOffice Kit 刷新全部公式缓存并输出新文件，保留原件。',
      parameters: Type.Object({ input: inputSchema }),
      async execute(_id, params, signal) {
        return guard(async () => {
          const result = await ctx.owner.recalculate(resolveInput(params.input), signal ?? undefined)
          return { content: [{ type: 'text', text: describe(result) }], details: { outputDir: result.outputDir, backend: result.backend, warnings: result.warnings } }
        })
      }
    })
  ]
}
