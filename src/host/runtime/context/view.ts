/**
 * 上下文窗口的拆分与原文分段（Host 只读投影，零副作用）。
 *
 * 输入 = 模型实际收到的消息（pi 投影或活会话 agent.state.messages）+ 系统提示词 + 工具声明；
 * 输出 = 7 类条目（估算 token，调用方按实报总量对账）、条目原文段（分区页按需取）与按轮分组的回复。
 *
 * 拆分按 Cogent 提示词结构确定性归类：系统提示词的具名段、skills、工具声明、read 类工具结果、
 * 只读 shell 命令读的文件、其余工具结果、按轮归并的对话。轮以用户消息计，续写前缀与纯 reminder
 * 消息不开新轮（同 prompts/reminders.ts 的约定）。
 */
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import { estimateTextTokens } from '@earendil-works/pi-ai/utils/estimate'
import { readInlineHostOrigin, type ContextPart, type ContextPartKind, type ContextPiece, type ContextPieceRole, type ContextItem, type InlineHostOrigin } from '../../../protocol'

interface ToolDeclLike {
  name: string
  description?: string
  parameters?: unknown
}

/** 内部段：text 保留全文（RPC 层按 20,000 字符分页），图片只留元数据与数据引用；ref = 该段在条目里的位置，供续取 */
export interface RawPiece {
  role: ContextPieceRole
  name: string
  text?: string
  image?: { mimeType: string; data: string }
  tokens: number
  ref?: { kind: ContextPartKind; name: string; piece: number }
}

interface Accum {
  kind: ContextPartKind
  name: string
  dir?: string
  tag?: string
  /** 轮序号；只有会话内容里的轮条目带 */
  turn?: number
  n: number
  tokens: number
  pieces: RawPiece[]
}

/** 一轮的回复：该轮全部助手消息的 text / thinking 段，按原顺序 */
export interface ReplyGroup {
  /** 轮序号；用户消息之前就出现的助手回复不属于任何一轮，为 null */
  turn: number | null
  name: string
  /** 该轮用户消息的首行预览 */
  prompt?: string
  tokens: number
  pieces: RawPiece[]
}

export interface ContextView {
  parts: ContextPart[]
  /** `${kind}:${name}` → 该条目的全部段 */
  pieces: Map<string, RawPiece[]>
  /** 全部回复：按轮分组，没有正文的轮也保留空组；不属于任何一轮的在最前 */
  replies: ReplyGroup[]
  /** 所选请求自己的回复（回放用）；当前上下文为 null */
  requestReply: ReplyGroup | null
  turns: number
}

const READ_TOOLS = new Set(['read', 'read_attachment', 'Read', 'read_file', 'ReadFile', 'view', 'View', 'NotebookRead', 'readFile', 'open_file', 'cat'])
const READ_CMDS = new Set(['cat', 'head', 'tail', 'nl', 'bat', 'less', 'more'])

const SECTION_LABELS: Array<{ tag: string; label: string; kind: ContextPartKind }> = [
  { tag: 'cogent_outputs', label: '成品交付', kind: 'system' },
  { tag: 'cogent_runtime', label: '运行环境', kind: 'system' },
  { tag: 'cogent_permission', label: '权限通告', kind: 'system' },
  { tag: 'cogent_plan_active', label: '计划模式', kind: 'system' },
  { tag: 'cogent_session_assets', label: '会话资产', kind: 'system' },
  { tag: 'cogent_todos', label: '待办清单', kind: 'system' },
  { tag: 'cwd', label: '工作目录', kind: 'system' }
]

const textOf = (content: string | Array<{ type: string }>): string => {
  if (typeof content === 'string') return content
  return content
    .filter((block) => block.type === 'text')
    .map((block) => (block as unknown as { text: string }).text)
    .join('\n')
}

const imagesOf = (content: string | Array<{ type: string }>): Array<{ mimeType: string; data: string }> => {
  if (typeof content === 'string') return []
  return content
    .filter((block) => block.type === 'image')
    .map((block) => {
      const image = block as unknown as { mimeType: string; data: string }
      return { mimeType: image.mimeType, data: image.data }
    })
}

const tokensOfText = (text: string): number => (text.trim().length === 0 ? 0 : estimateTextTokens(text))

const baseName = (value: string): string => {
  const normalized = value.replace(/\\/g, '/')
  return normalized.slice(normalized.lastIndexOf('/') + 1)
}

const dirName = (value: string): string => {
  const normalized = value.replace(/\\/g, '/')
  const at = normalized.lastIndexOf('/')
  return at > 0 ? normalized.slice(0, at) : ''
}

/** magpie filesOfCommand 的移植：命令只由读文件类命令组成时返回它读的文件（不含管道/重定向/命令替换）。 */
export function filesOfCommand(command: string): string[] {
  let cmd = command.trim()
  for (const prefix of ['bash -lc ', 'bash -c ', 'sh -c ', 'zsh -lc ']) {
    if (cmd.startsWith(prefix)) cmd = cmd.slice(prefix.length).trim().replace(/^["']|["']$/g, '')
  }
  if (/[|;&><`$]/.test(cmd)) {
    const at = cmd.indexOf('&&')
    if (at >= 0 && cmd.startsWith('cd ') && !/[|;&><`$]/.test(cmd.slice(at + 2))) {
      cmd = cmd.slice(at + 2).trim()
    } else {
      return []
    }
  }
  const fields = cmd.split(/\s+/).filter(Boolean)
  if (fields.length < 2) return []
  const sed = fields[0] === 'sed' && fields.includes('-n')
  if (!READ_CMDS.has(fields[0]) && !sed) return []
  const files: string[] = []
  for (let i = 1; i < fields.length; i += 1) {
    const arg = fields[i].replace(/^["']|["']$/g, '')
    if (arg.startsWith('-')) {
      if ((arg === '-n' || arg === '-c') && !sed && i + 1 < fields.length) i += 1
      continue
    }
    if (sed && arg.endsWith('p') && /^[\d,]+p?$/.test(arg)) continue
    if (/^\d+$/.test(arg)) continue
    files.push(arg)
  }
  return files
}

/** 工具入参里的文件路径（read 类工具与 shell 命令共用）。 */
function readPaths(tool: string, args: Record<string, unknown>): string[] {
  if (tool === 'bash' || tool === 'shell' || tool === 'exec') {
    const command = args.command ?? args.cmd
    return typeof command === 'string' ? filesOfCommand(command) : []
  }
  for (const key of ['file_path', 'path', 'filePath', 'target_file', 'notebook_path', 'file', 'filename', 'uri']) {
    const value = args[key]
    if (typeof value === 'string' && value.length > 0) return [value]
  }
  return []
}

interface BuildInput {
  messages: readonly AgentMessage[]
  systemPrompt?: string
  tools?: readonly ToolDeclLike[]
  /** 对账目标：实报已用（counted）或引擎预算同源估算 */
  targetTokens: number
  /** 所选请求的助手消息（回放时的「回复」）；缺省不取，此时「回复」是全部回复 */
  replyMessage?: AgentMessage
  /** 结构化标识的宿主内部消息来源映射（下标 -> InlineHostOrigin），不凭文本前缀或标签猜测 */
  hostOrigins?: ReadonlyMap<number, InlineHostOrigin>
  /** 结构化标识的前置/同轮后台 Shell 内部提醒消息下标（不新增用户对话轮） */
  shellReminderIndices?: ReadonlySet<number>
}

const PROMPT_PREVIEW = 80

/** 轮的首行预览：仅对宿主注入消息剥离内部包装，真实用户原文按原样折叠空白。 */
function previewOf(text: string, stripHostWrapper = false): string | undefined {
  const base = stripHostWrapper
    ? text
        .replace(/^\s*<system-reminder>[\s\S]*?<\/system-reminder>\s*/, '')
        .replace(/^\[cogent:continue\]\s*/, '')
    : text
  const flat = base.replace(/\s+/g, ' ').trim()
  if (flat.length === 0) return undefined
  return flat.length > PROMPT_PREVIEW ? `${flat.slice(0, PROMPT_PREVIEW)}…` : flat
}

const tokensOfPieces = (pieces: readonly RawPiece[]): number => pieces.reduce((sum, piece) => sum + piece.tokens, 0)

export function buildContextView(input: BuildInput): ContextView {
  const accs: Accum[] = []
  const index = new Map<string, Accum>()
  let turn = 0
  let currentTurn: Accum | undefined
  const turnReplies = new Map<number, RawPiece[]>()
  const turnPrompts = new Map<number, string>()
  let orphanReply: RawPiece[] = []
  let requestReply: ReplyGroup | null = null

  const add = (kind: ContextPartKind, name: string, meta: { dir?: string; tag?: string }, piece: RawPiece): void => {
    const key = `${kind}:${name}`
    let acc = index.get(key)
    if (acc === undefined) {
      acc = { kind, name, n: 1, tokens: 0, pieces: [], ...(meta.dir ? { dir: meta.dir } : {}), ...(meta.tag ? { tag: meta.tag } : {}) }
      index.set(key, acc)
      accs.push(acc)
    } else {
      acc.n += 1
    }
    acc.pieces.push(piece)
    acc.tokens += piece.tokens
  }

  /** 回复段入条目并记下位置：同一段对象既留在轮（或「回答」）里，也进回复分组，续取按 ref 寻址。 */
  const putReply = (piece: RawPiece): void => {
    const target = currentTurn ?? index.get('chat:回答')
    piece.ref = { kind: 'chat', name: target?.name ?? '回答', piece: target?.pieces.length ?? 0 }
    if (currentTurn !== undefined) {
      currentTurn.pieces.push(piece)
      currentTurn.tokens += piece.tokens
    } else {
      add('chat', '回答', {}, piece)
    }
  }

  // ———— 系统提示词：具名段 + 基础提示词 + 指令文件 / 计划 ————
  let systemText = input.systemPrompt
  if (systemText === undefined) {
    systemText = input.messages
      .filter((message) => message.role === 'system')
      .map((message) => textOf((message as { content: string }).content))
      .join('\n\n')
  }
  let core = systemText
  for (const section of SECTION_LABELS) {
    const pattern = new RegExp(`<${section.tag}>\\n?([\\s\\S]*?)\\n?</${section.tag}>`, 'g')
    core = core.replace(pattern, (_all, body: string) => {
      add(section.kind, section.label, {}, { role: 'system', name: section.label, text: body.trim(), tokens: tokensOfText(body) })
      return '\n'
    })
  }
  const skillsMatch = core.match(/<skills>([\s\S]*?)<\/skills>/)
  if (skillsMatch !== null) {
    core = core.replace(skillsMatch[0], '\n')
    const body = skillsMatch[1]
    let rest = body
    for (const match of body.matchAll(/<skill>([\s\S]*?)<\/skill>/g)) {
      const block = match[1]
      const name = block.match(/<name>([\s\S]*?)<\/name>/)?.[1]?.trim() ?? '技能'
      add('skills', name, { tag: 'skills' }, { role: 'system', name, text: match[0], tokens: tokensOfText(match[0]) })
      rest = rest.replace(match[0], '')
    }
    const overhead = rest.trim()
    if (tokensOfText(overhead) > 20) {
      add('skills', '技能清单', { tag: 'skills' }, { role: 'system', name: '技能清单', text: overhead, tokens: tokensOfText(overhead) })
    }
  }
  for (const match of core.matchAll(/<workspace_instructions path="([^"]*)">\n?([\s\S]*?)\n?<\/workspace_instructions>/g)) {
    const path = match[1]
    add('memory', baseName(path), { dir: dirName(path), tag: 'project' }, { role: 'system', name: baseName(path), text: match[2].trim(), tokens: tokensOfText(match[2]) })
    core = core.replace(match[0], '\n')
  }
  for (const match of core.matchAll(/<cogent_plan>\n?([\s\S]*?)\n?<\/cogent_plan>/g)) {
    add('memory', '计划正文', {}, { role: 'system', name: '计划正文', text: match[1].trim(), tokens: tokensOfText(match[1]) })
    core = core.replace(match[0], '\n')
  }
  core = core.replace(/<cwd>[\s\S]*?<\/cwd>/g, '').trim()
  if (core.length > 0) {
    add('system', '核心提示词', {}, { role: 'system', name: '核心提示词', text: core, tokens: tokensOfText(core) })
  }

  // ———— 工具声明：内置按名称、MCP 按服务器聚合 ————
  const seenTools = new Set<string>()
  for (const message of input.messages) {
    if (message.role !== 'system') continue
    const added = (message as { toolsAdded?: ToolDeclLike[] }).toolsAdded
    for (const tool of added ?? input.tools ?? []) {
      if (seenTools.has(tool.name)) continue
      seenTools.add(tool.name)
      const json = JSON.stringify(tool)
      const isMcp = tool.name.startsWith('mcp__')
      const server = isMcp ? tool.name.split('__')[1] ?? 'mcp' : undefined
      add('tools', isMcp ? `mcp:${server}` : tool.name, { tag: isMcp ? 'mcp' : undefined }, {
        role: 'system',
        name: tool.name,
        text: json,
        tokens: tokensOfText(json)
      })
    }
  }
  if (seenTools.size === 0) {
    for (const tool of input.tools ?? []) {
      if (seenTools.has(tool.name)) continue
      seenTools.add(tool.name)
      const json = JSON.stringify(tool)
      const isMcp = tool.name.startsWith('mcp__')
      const server = isMcp ? tool.name.split('__')[1] ?? 'mcp' : undefined
      add('tools', isMcp ? `mcp:${server}` : tool.name, { tag: isMcp ? 'mcp' : undefined }, { role: 'system', name: tool.name, text: json, tokens: tokensOfText(json) })
    }
  }

  // ———— 消息流：对话轮、工具结果、提醒状态 ————
  const callArgs = new Map<string, Record<string, unknown>>()
  for (let messageIndex = 0; messageIndex < input.messages.length; messageIndex += 1) {
    const message = input.messages[messageIndex]
    if (message.role === 'system') {
      const text = textOf((message as { content: string }).content).trim()
      if (text.length > 0 && systemText !== text) {
        add('memory', '运行状态', {}, { role: 'system', name: '运行状态', text, tokens: tokensOfText(text) })
      }
      continue
    }
    if (message.role === 'user') {
      const text = textOf(message.content)
      const images = imagesOf(message.content)
      const hostOrigin = input.hostOrigins?.get(messageIndex) ?? readInlineHostOrigin(message)
      const continuation = hostOrigin?.kind === 'continue'
      const hostReminder = (hostOrigin !== undefined && hostOrigin.kind !== 'continue' && hostOrigin.turn !== true) ||
        input.shellReminderIndices?.has(messageIndex) === true
      if (hostReminder) {
        add('memory', '系统提醒', { tag: 'reminder' }, { role: 'system', name: '系统提醒', text, tokens: tokensOfText(text) })
        continue
      }
      if (continuation && currentTurn !== undefined) {
        const piece: RawPiece = { role: 'user', name: '续写指令', text, tokens: tokensOfText(text) }
        currentTurn.pieces.push(piece)
        currentTurn.tokens += piece.tokens
        continue
      }
      turn += 1
      // 条目名直接用「第 N 轮」：地图瓦片、浮卡、列表与回复分组共用一个名字，界面不再另贴 turn 标签。
      currentTurn = { kind: 'chat', name: `第 ${turn} 轮`, turn, n: 1, tokens: 0, pieces: [] }
      index.set(`chat:${turn}`, currentTurn)
      accs.push(currentTurn)
      const preview = previewOf(text, hostOrigin !== undefined)
      if (preview !== undefined) turnPrompts.set(turn, preview)
      if (!continuation) {
        currentTurn.pieces.push({ role: 'user', name: `第 ${turn} 轮`, text, tokens: tokensOfText(text) })
      } else {
        currentTurn.pieces.push({ role: 'user', name: '续写指令', text, tokens: tokensOfText(text) })
      }
      for (const image of images) {
        const piece: RawPiece = { role: 'image', name: '图片', image, tokens: 1200 }
        currentTurn.pieces.push(piece)
        currentTurn.tokens += piece.tokens
        add('files', '图片', { tag: 'image' }, piece)
      }
      continue
    }
    if (message.role === 'assistant') {
      const pieceTokens = (text: string) => tokensOfText(text)
      const own: RawPiece[] = []
      for (const block of message.content) {
        // 只含空白的思考 / 正文不成段：估算本就是 0 token，留着只会渲染出一个空块。
        if (block.type === 'text') {
          const text = block.text
          if (text.trim().length === 0) continue
          const piece: RawPiece = { role: 'assistant', name: '', text, tokens: pieceTokens(text) }
          putReply(piece)
          own.push(piece)
        } else if (block.type === 'thinking') {
          const text = block.thinking
          if (text.trim().length === 0 || currentTurn === undefined) continue
          const piece: RawPiece = { role: 'thinking', name: '', text, tokens: pieceTokens(text) }
          putReply(piece)
          own.push(piece)
        } else {
          callArgs.set(block.id, block.arguments)
          const json = JSON.stringify(block.arguments)
          const piece: RawPiece = { role: 'call', name: block.name, text: json, tokens: pieceTokens(json) }
          if (currentTurn !== undefined) {
            currentTurn.pieces.push(piece)
            currentTurn.tokens += piece.tokens
          }
        }
      }
      if (own.length > 0) {
        if (currentTurn !== undefined) turnReplies.set(turn, [...(turnReplies.get(turn) ?? []), ...own])
        else orphanReply = [...orphanReply, ...own]
      }
      if (message === input.replyMessage) {
        requestReply = {
          turn: currentTurn !== undefined ? turn : null,
          name: currentTurn !== undefined ? `第 ${turn} 轮` : '回答',
          tokens: tokensOfPieces(own),
          pieces: own
        }
      }
      continue
    }
    if (message.role === 'toolResult') {
      const tool = message.toolName
      const resultText = textOf(message.content)
      const piece: RawPiece = { role: 'result', name: tool, text: resultText, tokens: tokensOfText(resultText) }
      const args = callArgs.get(message.toolCallId) ?? {}
      const files = READ_TOOLS.has(tool) || tool === 'bash' || tool === 'shell' || tool === 'exec' ? readPaths(tool, args) : []
      if (files.length > 0) {
        for (const file of files) {
          piece.name = tool
          add('files', file.replace(/\\/g, '/'), { dir: dirName(file), tag: tool === 'bash' ? 'shell' : 'read' }, { ...piece, name: tool })
        }
      } else {
        add('results', tool, { tag: 'result' }, piece)
      }
      continue
    }
    if (message.role === 'compactionSummary') {
      const summary = (message as { summary?: string }).summary ?? ''
      add('chat', '压缩摘要', { tag: 'compacted' }, { role: 'system', name: '压缩摘要', text: summary, tokens: tokensOfText(summary) })
    }
  }

  // ———— 对账：Σ 条目 = 目标总量（实报或引擎同源估算） ————
  const raw = accs.map((acc) => acc.tokens)
  const aligned = alignToTotal(raw, input.targetTokens)
  const parts: ContextPart[] = []
  const pieces = new Map<string, RawPiece[]>()
  for (const kind of ['system', 'tools', 'skills', 'memory', 'files', 'results', 'chat'] as const) {
    const members = accs
      .map((acc, i) => ({ acc, tokens: aligned[i] ?? 0 }))
      .filter((_entry, i) => accs[i].kind === kind)
      .filter((entry) => entry.tokens > 0)
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, 500)
    if (members.length === 0) continue
    const items: ContextItem[] = members.map(({ acc, tokens }) => ({
      name: acc.name,
      tokens,
      ...(acc.dir ? { dir: acc.dir } : {}),
      ...(acc.n > 1 ? { n: acc.n } : {}),
      ...(acc.tag ? { tag: acc.tag } : {}),
      ...(acc.turn !== undefined ? { turn: acc.turn } : {})
    }))
    parts.push({ kind, tokens: items.reduce((sum, item) => sum + item.tokens, 0), items })
    for (const { acc } of members) pieces.set(`${acc.kind}:${acc.name}`, acc.pieces)
  }

  const replies: ReplyGroup[] = []
  if (orphanReply.length > 0) replies.push({ turn: null, name: '回答', tokens: tokensOfPieces(orphanReply), pieces: orphanReply })
  for (let t = 1; t <= turn; t += 1) {
    const pieces = turnReplies.get(t) ?? []
    const prompt = turnPrompts.get(t)
    replies.push({ turn: t, name: `第 ${t} 轮`, ...(prompt !== undefined ? { prompt } : {}), tokens: tokensOfPieces(pieces), pieces })
  }
  return { parts, pieces, replies, requestReply, turns: turn }
}

/** 本地对账（与 shared/context/math.ts 的 alignTokens 同式；避免 Host 侧 import 渲染层别名）。 */
function alignToTotal(values: readonly number[], total: number): number[] {
  const target = Math.max(0, Math.round(total))
  if (values.length === 0) return []
  const sum = values.reduce((acc, value) => acc + Math.max(0, value), 0)
  if (target === 0) return values.map(() => 0)
  if (sum <= 0) {
    const out = values.map(() => 0)
    for (let i = 0; i < Math.min(target, values.length); i += 1) out[i] = 1
    return out
  }
  const scaled = values.map((value) => (Math.max(0, value) / sum) * target)
  const out = scaled.map((value) => Math.floor(value))
  let left = target - out.reduce((acc, value) => acc + value, 0)
  const order = scaled
    .map((value, index) => ({ index, fraction: value - Math.floor(value), value: values[index] ?? 0 }))
    .sort((a, b) => b.fraction - a.fraction || b.value - a.value)
  for (let i = 0; left > 0 && order.length > 0; i = (i + 1) % order.length) {
    out[order[i].index] += 1
    left -= 1
  }
  return out
}

/** RPC 出口：内部段 → wire 段（正文首屏 20,000 字符，图片只带元数据）。 */
export const CONTEXT_TEXT_STEP = 20_000

export function toWirePiece(piece: RawPiece): ContextPiece {
  if (piece.image !== undefined) {
    return {
      role: piece.role,
      name: piece.name,
      tokens: piece.tokens,
      chars: piece.image.data.length,
      image: { mimeType: piece.image.mimeType, bytes: Math.floor((piece.image.data.length * 3) / 4) }
    }
  }
  const text = piece.text ?? ''
  return {
    role: piece.role,
    name: piece.name,
    tokens: piece.tokens,
    chars: text.length,
    ...(text.length > CONTEXT_TEXT_STEP ? { text: text.slice(0, CONTEXT_TEXT_STEP), hasMoreText: true } : { text }),
    ...(piece.ref !== undefined ? { ref: piece.ref } : {})
  }
}
