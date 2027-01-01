/** pi 转录只读适配：旧版本只在内存迁移，搜索与历史回查绝不重写真源。 */
import { join, resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { SessionManager as PiSessionManager, type SessionEntry, type FileEntry } from '@earendil-works/pi-coding-agent'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { Usage } from '@earendil-works/pi-ai'
import { isAttachmentRef, isDirectoryRef, type AttachmentRef, type DirectoryRef } from '../../shared/attachments'
import type { FileContext, FileReference } from '../../shared/files'
import { isSubagentUsage, isWorkspaceId, parseReferenceInput, readInlineHostOrigin, REFERENCE_ENTRY, REFERENCE_MEDIA_ENTRY, type InlineHostOrigin, type ReferenceInput } from '../../protocol'
import { referenceTurn, withoutReferenceMarker } from './reference-encoding'

/** 只校验呈现消费的磁盘字段；其他内核消息仍由 pi 按原格式保留。 */
function validateSearchMessage(value: unknown): void {
  if (typeof value !== 'object' || value === null || !('role' in value) || typeof value.role !== 'string') throw new Error('转录消息缺少角色')
  if (value.role !== 'user' && value.role !== 'assistant') return
  if (!('timestamp' in value) || typeof value.timestamp !== 'number' || !('content' in value)) throw new Error('转录消息正文或时间损坏')
  if (value.role === 'user' && typeof value.content === 'string') return
  if (!Array.isArray(value.content)) throw new Error('转录消息内容块损坏')
  for (const block of value.content as unknown[]) {
    if (typeof block !== 'object' || block === null || !('type' in block) || typeof block.type !== 'string') throw new Error('转录内容块缺少类型')
    if (block.type === 'text' && (!('text' in block) || typeof block.text !== 'string')) throw new Error('转录文本块损坏')
    if (block.type === 'thinking' && (!('thinking' in block) || typeof block.thinking !== 'string')) throw new Error('转录思考块损坏')
  }
}

/** 完整行损坏直接报错；只有 Host 启动对账可以隔离一次未完成的末尾写入。 */
export function readTranscriptEntries(file: string, expectedId?: string, recoverTail = false): { text: string; entries: FileEntry[]; tail?: string } {
  const text = readFileSync(file, 'utf8')
  const lines = text.split('\n')
  let tail: string | undefined
  const entries = lines.flatMap((line, index): unknown[] => {
    if (!line.trim()) return []
    try { return [JSON.parse(line) as unknown] }
    catch (error) {
      if (!recoverTail || index === 0 || index !== lines.length - 1) throw error
      tail = line
      return []
    }
  })
  const header = entries[0] as Partial<Record<keyof FileEntry | 'version', unknown>> | null | undefined
  if (header?.type !== 'session' || (header.version !== undefined && header.version !== 1 && header.version !== 2 && header.version !== 3))
    throw new Error('会话转录头或版本损坏')
  if (typeof header.id !== 'string' || (expectedId !== undefined && header.id !== expectedId)) throw new Error('转录会话身份损坏')
  const legacy = header.version === undefined || header.version < 2
  const ids = new Set<string>()
  for (const entry of entries.slice(1)) {
    if (typeof entry !== 'object' || entry === null || !('type' in entry) || entry.type === 'session' || typeof entry.type !== 'string')
      throw new Error('转录条目形状损坏')
    if (!legacy) {
      if (!('id' in entry) || typeof entry.id !== 'string' || ids.has(entry.id)) throw new Error('转录条目身份损坏')
      ids.add(entry.id)
    }
    if (entry.type === 'message') validateSearchMessage('message' in entry ? entry.message : undefined)
  }
  return { text, entries: entries as FileEntry[], tail }
}

export function readSessionBranch(file: string, cwd: string, expectedId?: string): SessionEntry[] {
  const { text, entries } = readTranscriptEntries(file, expectedId)
  const originals = new Map(entries.map((entry, index) => [entry, index]))
  const header = entries[0]
  const legacy = header.type === 'session' && (header.version === undefined || header.version < 2)
  const branch = PiSessionManager.inMemory(cwd, undefined, entries).getBranch()
  if (legacy) {
    const revision = createHash('sha256').update(text).digest('hex')
    return branch.map((entry) => ({ ...entry, id: `legacy-pi:${revision}:${originals.get(entry)!}` }))
  }
  return branch
}

/** 未导入的 Cogent v1 也用内容修订约束锚点，导入后旧结果明确失效。 */
export function legacyMessages(messages: AgentMessage[]): AttachmentMessage[] {
  for (const message of messages) validateSearchMessage(message)
  const revision = createHash('sha256').update(JSON.stringify(messages)).digest('hex')
  return messages.map((message, index) => ({ ...message, sourceId: `legacy:${revision}:${index}` }))
}

/** 呈现元数据跟随用户条目；不把上传/预览信息塞进模型内容块。 */
export interface AttachmentInput {
  version: 1
  userEntryId: string
  inputId: string
  text: string
  attachments: AttachmentRef[]
  directories?: DirectoryRef[]
}
export interface ReferenceTranscriptInput {
  version: 1
  userEntryId: string
  inputId: string
  text: string
  references: ReferenceInput
}
/** 结构化技能/命令实体的呈现元数据；用户气泡仅显示实体与原始正文，不泄露展开后的 SKILL.md 全文。 */
export interface SkillInput {
  version: 1
  userEntryId: string
  text: string
  skills?: Array<{ name: string }>
  command?: { name: 'init' }
}
export type AttachmentMessage = AgentMessage & {
  sourceId?: string
  attachmentInput?: AttachmentInput
  referenceInput?: ReferenceTranscriptInput
  referenceError?: boolean
  referencePicturesOmitted?: true
  skillInput?: SkillInput
  mcpInput?: McpInput
  agentInput?: AgentInput
  subagentOrigin?: SubagentOriginInput
  shellOrigin?: ShellOriginInput
  hostOrigin?: InlineHostOrigin
  fileContext?: FileContext
  toolFileRefs?: Record<string, FileReference[]>
}
/** 展开后的 MCP 内容留在模型转录，界面回显用户实际选择的引用及原始正文。 */
export interface McpInput {
  version: 1
  userEntryId: string
  text: string
  resources?: import('../../protocol').McpResourceRef[]
  prompts?: import('../../protocol').McpPromptRef[]
}
/**
 * 键入式点名的呈现元数据（子会话座）：模型转录里是改写后的回合指令（引导调 subagent），
 * 用户气泡只显示原文 `/agent:<类型> <任务>`。type 是受理时归一后的类型名（限定名）。
 */
export interface AgentInput {
  version: 1
  userEntryId: string
  text: string
  type: string
}

/**
 * 宿主消息的来源标注（子会话座）：跟随它在父转录里的那条用户条目。
 * - turn：合成回合自己的首条宿主消息——其后的首条 assistant 据此标 origin，并挂上这次结算带来的子会话用量；
 * - 没有 turn：合流进回合的结算通知（steer 合流、前缀代送）——只把用量记到其后的首条 assistant，不改回合来源。
 * 两条都与事件路径（run.started.origin 与段上的 usage.subagents）同形，重启前后不漂移。
 */
export interface SubagentOriginInput {
  version: 1
  userEntryId: string
  /** 触发这条消息的子会话名字 */
  names: string[]
  usage?: import('../../protocol').SubagentUsageSummary
  /** 有值 = 这条宿主消息开启了一个合成回合 */
  turn?: true
  status?: import('../../protocol').SubagentStatus
  summary?: string
}

/** 后台 Shell 合成回合的转录来源标注：仅凭此结构化条目隐藏并还原来源，不按文本前缀猜测。 */
export interface ShellOriginInput {
  version: 1
  userEntryId: string
  jobIds: string[]
  /** 有值 = 开启独立的后台 Shell 合成回合；缺省 = 伴随用户回合前置带入的提醒（隐藏但不标回合来源） */
  turn?: true
  status?: import('../../protocol').ShellTerminalStatus
  summary?: string
}

/**
 * 投影源里的压缩条：pi 的 CompactionSummaryMessage 不带 usage
 * （createCompactionSummaryMessage 落树时丢弃），而 CompactionEntry 本身有
 * —— readPiTranscript 构造投影源时补挂（仅呈现口径，不回写 pi 树），
 * 历史折叠条的 summaryUsage 小字账由此而来。
 */
export type CompactionBarSource = Extract<AgentMessage, { role: 'compactionSummary' }> & { usage?: Usage }

/**
 * 会话目录编码（pi session-manager.ts:590 getDefaultSessionDirPath 同款，
 * 该函数未从包导出，此处照抄规则保持文件名/目录可互认）：
 * <agentDir>/sessions/--<cwd 盘符路径分隔符全换 - >--
 */
export function piSessionDir(cwd: string, agentDir: string): string {
  const safePath = `--${resolve(cwd).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`
  return join(resolve(agentDir), 'sessions', safePath)
}

/**
 * 子会话转录的根目录（子会话座，docs/模块/子会话座.md）：<agentDir>/subagents/<父会话 id>/。
 * 与 sessions/ 分开：按会话 id 找转录的 findPiTranscriptFile 只查 sessions/，
 * 子会话因此不进会话列表、搜索与标题生成。
 */
export function piSubagentsDir(agentDir: string): string {
  return join(resolve(agentDir), 'subagents')
}

/**
 * 按子会话 id 找它的转录文件：只在父会话的子目录里找，锚点是记录里的 transcriptCwd
 * （首次激活时父会话的工作目录，之后不变——父会话换工作区后仍找得到）。找不到返回 undefined。
 */
export function findChildTranscriptFile(
  hostRoot: string,
  parentSessionId: string,
  childId: string,
  transcriptCwd: string
): string | undefined {
  return PiSessionManager.findById(transcriptCwd, childId, join(piSubagentsDir(join(hostRoot, PI_AGENT_DIR_NAME)), parentSessionId))
}

/** Cogent Host 根（COGENT_HOME ?? ~/.cogent）下的 pi 域目录（即 pi 的 agentDir） */
export const PI_AGENT_DIR_NAME = 'pi'

/** 历史读取与删除用同一目录锚点定位，避免为查找文件装配 AgentSession。 */
export function findPiTranscriptFile(cwd: string, hostRoot: string, sessionId: string): string | undefined {
  const sessionDir = piSessionDir(cwd, join(hostRoot, PI_AGENT_DIR_NAME))
  return PiSessionManager.findById(cwd, sessionId, sessionDir)
}

/**
 * 只读回查 pi JSONL（惰性会话的历史投影源，保留式呈现的 pi 版）。
 * pi 的 buildSessionProjection 是**上下文口径**（影子区被摘要吸收后丢弃），
 * 而 Cogent 的历史回查是**呈现口径**（保留式：被摘要区原文照旧可滚，
 * 验收定稿）—— 故此处不走它，改遍历 getBranch() 全量条目自投影：message
 * 条目原样收，compaction 条目转 compactionSummary（pi 投影同款形状，
 * session-manager sessionEntryToContextMessages 对照，另补挂 usage 见
 * CompactionBarSource），影子区/多代压缩条全部保留。找不到会话文件返回
 * undefined（新会话未跑过、或已删除）。
 */
export function readPiTranscript(cwd: string, hostRoot: string, sessionId: string): AttachmentMessage[] | undefined {
  const file = findPiTranscriptFile(cwd, hostRoot, sessionId)
  return file === undefined ? undefined : readTranscriptFile(file, cwd, sessionId)
}

/** 子会话转录的只读回查（过程页与再次激活前的回看）：同一个投影器，文件在父会话的子目录里 */
export function readChildTranscript(hostRoot: string, parentSessionId: string, childId: string, transcriptCwd: string): AttachmentMessage[] | undefined {
  const file = findChildTranscriptFile(hostRoot, parentSessionId, childId, transcriptCwd)
  return file === undefined ? undefined : readTranscriptFile(file, transcriptCwd, childId)
}

function readTranscriptFile(file: string, cwd: string, sessionId: string): AttachmentMessage[] {
  const messages: AttachmentMessage[] = []
  const branch = readSessionBranch(file, cwd, sessionId)
  const inputs = new Map<string, AttachmentInput>()
  const referenceInputs = new Map<string, ReferenceTranscriptInput | null>()
  const omittedReferencePictures = new Set<string>()
  const skillInputs = new Map<string, SkillInput>()
  const mcpInputs = new Map<string, McpInput>()
  const agentInputs = new Map<string, AgentInput>()
  const origins = new Map<string, SubagentOriginInput>()
  const shellOrigins = new Map<string, ShellOriginInput>()
  const contexts = new Map<string, FileContext>()
  for (const entry of branch) {
    if (entry.type === 'custom' && entry.customType === REFERENCE_MEDIA_ENTRY) {
      const data = entry.data as { version?: unknown; userEntryId?: unknown } | null
      if (data?.version === 1 && isWorkspaceId(data.userEntryId)) omittedReferencePictures.add(data.userEntryId)
    }
    if (entry.type === 'custom' && entry.customType === REFERENCE_ENTRY) {
      const data = entry.data as Partial<ReferenceTranscriptInput> | null
      if (typeof data?.userEntryId === 'string') {
        const refs = typeof data.text === 'string' ? parseReferenceInput(data.references, data.text) : undefined
        referenceInputs.set(data.userEntryId, data.version === 1 && typeof data.inputId === 'string' && typeof data.text === 'string' && refs
          ? { version: 1, userEntryId: data.userEntryId, inputId: data.inputId, text: data.text, references: refs } : null)
      }
    }
    if (entry.type === 'custom' && entry.customType === 'cogent.subagent-origin.v1') {
      const data = entry.data as Partial<SubagentOriginInput>
      const usage = data.usage as { calls?: unknown } | undefined
      // turn 在类型上是字面量 true，但这是在读盘：按 unknown 核对
      const turn: unknown = data.turn
      if (data.version !== 1 || typeof data.userEntryId !== 'string' || !Array.isArray(data.names) || !data.names.every((name) => typeof name === 'string') ||
        (turn !== undefined && turn !== true) ||
        (data.status !== undefined && typeof data.status !== 'string') ||
        (data.summary !== undefined && typeof data.summary !== 'string') ||
        (usage !== undefined && (!isSubagentUsage(usage) || typeof usage.calls !== 'number'))) throw new Error('子会话来源元数据损坏')
      origins.set(data.userEntryId, data as SubagentOriginInput)
    }
    if (entry.type === 'custom' && entry.customType === 'cogent.shell-origin.v1') {
      const data = entry.data as Partial<ShellOriginInput>
      const turn: unknown = data.turn
      if (data.version !== 1 || typeof data.userEntryId !== 'string' || (turn !== undefined && turn !== true) ||
        !Array.isArray(data.jobIds) || !data.jobIds.every((id) => typeof id === 'string') ||
        (data.status !== undefined && typeof data.status !== 'string') ||
        (data.summary !== undefined && typeof data.summary !== 'string')) throw new Error('后台 Shell 来源元数据损坏')
      shellOrigins.set(data.userEntryId, data as ShellOriginInput)
    }
    if (entry.type === 'custom' && entry.customType === 'cogent.file-context.v1') {
      const data = entry.data as Partial<FileContext>
      if (data.version !== 1 || typeof data.turnId !== 'string' || typeof data.userEntryId !== 'string' || typeof data.cwd !== 'string' ||
        typeof data.platform !== 'string' || !Array.isArray(data.roots) || !data.roots.every((root) => typeof root === 'string')) throw new Error('文件来源元数据损坏')
      contexts.set(data.userEntryId, data as FileContext)
    }
    if (entry.type === 'custom' && entry.customType === 'cogent.file-refs.v1') {
      const data = entry.data as { callId?: unknown; refs?: unknown }
      if (typeof data.callId !== 'string' || !Array.isArray(data.refs) || !data.refs.every((ref: unknown): ref is FileReference =>
        typeof ref === 'object' && ref !== null && 'path' in ref && typeof ref.path === 'string' &&
        (!('turnId' in ref) || typeof ref.turnId === 'string'))) throw new Error('工具文件引用元数据损坏')
    }
    if (entry.type === 'custom' && entry.customType === 'cogent.attachment-input.v1') {
      const data = entry.data as Partial<AttachmentInput>
      if (data.version !== 1 || typeof data.userEntryId !== 'string' || typeof data.text !== 'string' ||
        typeof data.inputId !== 'string' || !Array.isArray(data.attachments) || !data.attachments.every(isAttachmentRef) ||
        (data.directories !== undefined && (!Array.isArray(data.directories) || !data.directories.every(isDirectoryRef)))) throw new Error('附件消息元数据损坏')
      inputs.set(data.userEntryId, data as AttachmentInput)
    }
    if (entry.type === 'custom' && entry.customType === 'cogent.mcp-input.v1') {
      const data = entry.data as Partial<McpInput>
      if (data.version !== 1 || typeof data.userEntryId !== 'string' || typeof data.text !== 'string' ||
        (data.resources !== undefined && (!Array.isArray(data.resources) || !data.resources.every((ref: unknown) => typeof ref === 'object' && ref !== null && 'server' in ref && typeof ref.server === 'string' && 'uri' in ref && typeof ref.uri === 'string'))) ||
        (data.prompts !== undefined && (!Array.isArray(data.prompts) || !data.prompts.every((ref: unknown) => typeof ref === 'object' && ref !== null && 'server' in ref && typeof ref.server === 'string' && 'name' in ref && typeof ref.name === 'string')))) throw new Error('MCP 引用消息元数据损坏')
      mcpInputs.set(data.userEntryId, data as McpInput)
    }
    if (entry.type === 'custom' && entry.customType === 'cogent.agent-input.v1') {
      const data = entry.data as Partial<AgentInput>
      if (data.version !== 1 || typeof data.userEntryId !== 'string' || typeof data.text !== 'string' || typeof data.type !== 'string') throw new Error('子智能体点名消息元数据损坏')
      agentInputs.set(data.userEntryId, data as AgentInput)
    }
    if (entry.type === 'custom' && entry.customType === 'cogent.skill-input.v1') {
      const data = entry.data as Partial<Record<keyof SkillInput, unknown>>
      if (
        data.version !== 1 ||
        typeof data.userEntryId !== 'string' ||
        typeof data.text !== 'string' ||
        (data.skills !== undefined && (!Array.isArray(data.skills) || !data.skills.every((item: unknown) => typeof item === 'object' && item !== null && 'name' in item && typeof item.name === 'string'))) ||
        (data.command !== undefined && (typeof data.command !== 'object' || data.command === null || !('name' in data.command) || data.command.name !== 'init'))
      ) {
        throw new Error('技能与命令消息元数据损坏')
      }
      skillInputs.set(data.userEntryId, data as unknown as SkillInput)
    }
  }
  let context: FileContext | undefined
  // 文件引用按所属 assistant 局部收集，防止跨轮次复用 toolCallId 时后轮引用覆盖前轮。
  let currentRefs: Record<string, FileReference[]> | undefined
  for (const entry of branch) {
    if (entry.type === 'custom' && entry.customType === 'cogent.file-refs.v1') {
      if (currentRefs !== undefined) {
        const data = entry.data as { callId: string; refs: FileReference[] }
        currentRefs[data.callId] = data.refs
      }
      continue
    }
    if (entry.type === 'message') {
      if (entry.message.role === 'assistant') {
        currentRefs = {}
      } else if (entry.message.role === 'user') {
        currentRefs = undefined
      }
      const input = inputs.get(entry.id)
      const skillInput = skillInputs.get(entry.id)
      const referenceInput = referenceInputs.get(entry.id)
      const rawText = entry.message.role === 'user'
        ? typeof entry.message.content === 'string' ? entry.message.content : entry.message.content.find(block => block.type === 'text')?.text ?? ''
        : ''
      const referenceError = referenceInput === null || (referenceInput === undefined && referenceTurn(rawText) !== undefined)
      const inlineHostOrigin = entry.message.role === 'user' ? readInlineHostOrigin(entry.message) : undefined
      const customSubagentOrigin = origins.get(entry.id)
      const customShellOrigin = shellOrigins.get(entry.id)
      const shellOrigin = customShellOrigin ?? (inlineHostOrigin?.kind === 'shell' ? {
        version: 1 as const,
        userEntryId: entry.id,
        jobIds: inlineHostOrigin.jobIds,
        ...(inlineHostOrigin.turn === true && { turn: true as const }),
        ...(inlineHostOrigin.status !== undefined && { status: inlineHostOrigin.status }),
        ...(inlineHostOrigin.summary !== undefined && { summary: inlineHostOrigin.summary })
      } : undefined)
      const subagentOrigin = customSubagentOrigin ?? (inlineHostOrigin?.kind === 'subagent' && (inlineHostOrigin.turn === true || inlineHostOrigin.names.length > 0 || inlineHostOrigin.usage !== undefined) ? {
        version: 1 as const,
        userEntryId: entry.id,
        names: inlineHostOrigin.names,
        ...(inlineHostOrigin.turn === true && { turn: true as const }),
        ...(inlineHostOrigin.status !== undefined && { status: inlineHostOrigin.status }),
        ...(inlineHostOrigin.summary !== undefined && { summary: inlineHostOrigin.summary }),
        ...(inlineHostOrigin.usage !== undefined && { usage: inlineHostOrigin.usage })
      } : undefined)
      const hostOrigin: InlineHostOrigin | undefined = inlineHostOrigin
        ?? (customShellOrigin !== undefined ? {
          version: 1 as const,
          kind: 'shell' as const,
          jobIds: customShellOrigin.jobIds,
          ...(customShellOrigin.turn === true && { turn: true as const }),
          ...(customShellOrigin.status !== undefined && { status: customShellOrigin.status }),
          ...(customShellOrigin.summary !== undefined && { summary: customShellOrigin.summary })
        } : customSubagentOrigin !== undefined ? {
          version: 1 as const,
          kind: 'subagent' as const,
          names: customSubagentOrigin.names,
          ...(customSubagentOrigin.turn === true && { turn: true as const }),
          ...(customSubagentOrigin.status !== undefined && { status: customSubagentOrigin.status }),
          ...(customSubagentOrigin.summary !== undefined && { summary: customSubagentOrigin.summary }),
          ...(customSubagentOrigin.usage !== undefined && { usage: customSubagentOrigin.usage })
        } : undefined)
      if (entry.message.role === 'user') context = contexts.get(entry.id) ?? (hostOrigin?.kind === 'continue' ? context : undefined)
      const message = referenceError && entry.message.role === 'user'
        ? { ...entry.message, content: withoutReferenceMarker(rawText).split('\n\n<user-references>')[0] }
        : entry.message
      messages.push({
        ...message,
        sourceId: entry.id,
        ...(input !== undefined && { attachmentInput: input }),
        ...(referenceInput && { referenceInput }),
        ...(referenceError && { referenceError: true }),
        ...(omittedReferencePictures.has(entry.id) && { referencePicturesOmitted: true as const }),
        ...(skillInput !== undefined && { skillInput }),
        ...(mcpInputs.has(entry.id) && { mcpInput: mcpInputs.get(entry.id) }),
        ...(agentInputs.has(entry.id) && { agentInput: agentInputs.get(entry.id) }),
        ...(subagentOrigin !== undefined && { subagentOrigin }),
        ...(shellOrigin !== undefined && { shellOrigin }),
        ...(hostOrigin !== undefined && { hostOrigin }),
        ...(context !== undefined && { fileContext: context }),
        ...(entry.message.role === 'assistant' && currentRefs !== undefined && { toolFileRefs: currentRefs })
      })
    } else if (entry.type === 'compaction') {
      currentRefs = undefined
      const bar: CompactionBarSource = {
        role: 'compactionSummary',
        summary: entry.summary,
        tokensBefore: entry.tokensBefore,
        timestamp: new Date(entry.timestamp).getTime(),
        ...(entry.usage !== undefined && { usage: entry.usage })
      }
      messages.push(bar)
    }
  }
  return messages
}
