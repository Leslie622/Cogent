/** 技能 frontmatter 校验、无损序列化与扩展元数据解析。 */
import {
  parseFrontmatter,
  type ResourceDiagnostic
} from '@earendil-works/pi-coding-agent'
import {
  readFileSync
} from 'node:fs'
import { basename, dirname } from 'node:path'
import type {
  SkillDiagnosticItem,
  SkillOrigin,
  SkillScope
} from '../../../protocol'
import { ProtocolError, RpcErrorCode } from '../../../protocol'
import type { InvalidSkillRecord } from './types'



/** Agent Skills 规范上限（镜像 pi skills.ts:11-14） */
export const MAX_NAME_LENGTH = 64

export const MAX_DESCRIPTION_LENGTH = 1024


/** 名字规则镜像 pi validateName（skills.ts:92-112；返回空 = 合法） */
export function validateSkillName(name: string): string[] {
  const errors: string[] = []
  if (name.length === 0) errors.push('name 不能为空')
  if (name.length > MAX_NAME_LENGTH) errors.push(`name 超过 ${MAX_NAME_LENGTH} 字符（${name.length}）`)
  if (!/^[a-z0-9-]+$/.test(name)) errors.push('name 只能是小写字母、数字、连字符')
  if (name.startsWith('-') || name.endsWith('-')) errors.push('name 不能以连字符开头或结尾')
  if (name.includes('--')) errors.push('name 不能含连续连字符')
  return errors
}


/** 描述规则镜像 pi validateDescription（skills.ts:117-127） */
export function validateDescription(description: string): string | undefined {
  if (description.trim() === '') return 'description 不能为空'
  if (description.length > MAX_DESCRIPTION_LENGTH) {
    return `description 超过 ${MAX_DESCRIPTION_LENGTH} 字符（${description.length}）`
  }
  return undefined
}


export function diagnosticsToErrors(diagnostics: ResourceDiagnostic[]): string[] {
  return diagnostics.map((d) => `${d.path !== undefined ? `${d.path}: ` : ''}${d.message}`)
}


/** 将 pi 资源诊断消息本地化为面向用户的中文说明 */
export function translateSkillDiagnostic(message: string): string {
  if (message === 'description is required') {
    return '缺少必填的 description，无法加载（请补充后刷新）'
  }
  const descTooLong = /^description exceeds (\d+) characters \((\d+)\)$/.exec(message)
  if (descTooLong !== null) {
    return `description 超过 ${descTooLong[1]} 字符上限（当前 ${descTooLong[2]} 字符），建议精简`
  }
  if (message.startsWith('name contains invalid characters')) {
    return '名称含不支持的字符（规范要求仅小写字母 a-z、数字 0-9 和连字符 -）'
  }
  const nameTooLong = /^name exceeds (\d+) characters \((\d+)\)$/.exec(message)
  if (nameTooLong !== null) {
    return `名称超过 ${nameTooLong[1]} 字符上限（当前 ${nameTooLong[2]} 字符）`
  }
  if (message === 'name must not start or end with a hyphen') {
    return '名称不能以连字符开头或结尾'
  }
  if (message === 'name must not contain consecutive hyphens') {
    return '名称不能包含连续连字符'
  }
  if (message.startsWith('failed to read skill file')) {
    return '技能文件读取失败'
  }
  if (message.startsWith('failed to parse skill file')) {
    return 'YAML frontmatter 解析失败'
  }
  return `YAML frontmatter 解析失败（${message}）`
}


export function formatSkillSourceLabel(scope: SkillScope, origin: SkillOrigin): string {
  if (origin === 'bundled' || scope === 'bundled') return '内置'
  if (origin === 'plugin') return '插件'
  if (origin === 'claude') return `${scope === 'project' ? '项目' : '用户'} .claude`
  if (origin === 'agents') return `${scope === 'project' ? '项目' : '用户'} .agents`
  if (origin === 'custom') return '自定义目录'
  return scope === 'project' ? '项目级' : '用户级'
}


/** 从未能加载的 SKILL.md / 裸 .md 文件提取名称、描述与可编辑性供列表展示 */
export function inspectInvalidSkillFile(
  filePath: string,
  rootDir: string,
  scope: SkillScope,
  origin: SkillOrigin,
  diagnostics: SkillDiagnosticItem[]
): InvalidSkillRecord {
  const isDeclared = basename(filePath) === 'SKILL.md'
  const baseDir = isDeclared ? dirname(filePath) : rootDir
  const fallbackName = isDeclared ? basename(baseDir) : basename(filePath, '.md')
  let name = fallbackName
  let description = ''
  let parseOk = false
  try {
    const raw = readFileSync(filePath, 'utf8')
    const { frontmatter } = parseFrontmatter<Record<string, unknown>>(raw)
    parseOk = true
    if (typeof frontmatter.name === 'string' && frontmatter.name.trim().length > 0) {
      name = frontmatter.name.trim()
    }
    if (typeof frontmatter.description === 'string') {
      description = frontmatter.description.trim()
    }
  } catch {
    parseOk = false
  }
  const readonly = origin !== 'cogent'
  const eco = origin === 'agents' || origin === 'claude'
  // 仅当源文件是受管目录的 SKILL.md、YAML 可解析且名称符合规范时，才允许弹窗直接补齐保存
  const editable = parseOk && isDeclared && !readonly && !eco && scope !== 'bundled' && validateSkillName(name).length === 0
  return {
    name,
    description,
    filePath,
    baseDir,
    scope,
    origin,
    readonly,
    eco,
    editable,
    diagnostics: diagnostics.map((d) => ({ severity: 'error', message: d.message }))
  }
}


/** 序列化单个 YAML 标量/复合值（保证 JSON 双引号标量与缩进结构 100% 合法往返） */
export function serializeYamlValue(value: unknown, indent: number): string {
  if (value === null) return 'null'
  if (typeof value === 'boolean' || typeof value === 'number') return String(value)
  if (typeof value === 'string') return JSON.stringify(value)
  const pad = ' '.repeat(indent)
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]'
    return value
      .map((item) => {
        if (typeof item === 'object' && item !== null) {
          const nested = serializeYamlValue(item, indent + 2)
          return `\n${pad}- ${nested.trimStart()}`
        }
        return `\n${pad}- ${serializeYamlValue(item, indent + 2)}`
      })
      .join('')
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined)
    if (entries.length === 0) return '{}'
    return entries
      .map(([k, v]) => {
        const keyStr = /^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k)
        const valStr = serializeYamlValue(v, indent + 2)
        return valStr.startsWith('\n') ? `\n${pad}${keyStr}:${valStr}` : `\n${pad}${keyStr}: ${valStr}`
      })
      .join('')
  }
  if (typeof value === 'bigint') return String(value)
  return 'null'
}


/** 将 frontmatter 记录按确定性键序序列化为合法 YAML 头（name/description 在前，其余保留原顺序） */
export function serializeFrontmatter(record: Record<string, unknown>): string {
  const orderedKeys = [
    ...['name', 'description', 'when_to_use', 'disable-model-invocation', 'user-invocable', 'argument-hint'].filter(
      (k) => record[k] !== undefined
    ),
    ...Object.keys(record).filter(
      (k) =>
        record[k] !== undefined &&
        !['name', 'description', 'when_to_use', 'disable-model-invocation', 'user-invocable', 'argument-hint'].includes(k)
    )
  ]
  const lines = orderedKeys.map((k) => {
    const keyStr = /^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k)
    const valStr = serializeYamlValue(record[k], 2)
    return valStr.startsWith('\n') ? `${keyStr}:${valStr}` : `${keyStr}: ${valStr}`
  })
  return `---\n${lines.join('\n')}\n---`
}


export function invalid(errors: string[]): never {
  throw new ProtocolError(RpcErrorCode.InvalidParams, errors.join('；'))
}


/** 归一化 allowed-tools（支持空格/逗号分隔字符串或字符串数组，对齐 agentskills.io & Claude Code） */
export function parseAllowedTools(raw: unknown): string[] | undefined {
  if (Array.isArray(raw)) {
    const items = raw.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean)
    return items.length > 0 ? items : undefined
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.length === 0) return undefined
    // 允许逗号或空白分隔，同时保留括号内的空格（如 Bash(git diff *)）
    const items: string[] = []
    let current = ''
    let depth = 0
    for (let i = 0;i < trimmed.length;i++) {
      const ch = trimmed[i]
      if (ch === '(') depth++
      else if (ch === ')' && depth > 0) depth--
      if (depth === 0 && (ch === ',' || /\s/.test(ch))) {
        if (current.trim().length > 0) items.push(current.trim())
        current = ''
        continue
      }
      current += ch
    }
    if (current.trim().length > 0) items.push(current.trim())
    return items.length > 0 ? items : undefined
  }
  return undefined
}


export function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}


/** 从 SKILL.md 文件解析扩展 frontmatter 字段（解析失败静默回落，不阻断发现） */
export function extractExtendedMeta(filePath: string): {
  userInvocable: boolean
  whenToUse?: string
  argumentHint?: string
  license?: string
  compatibility?: string
  allowedTools?: string[]
  /** frontmatter `context: fork`：加载时在独立的前台子会话里执行（执行入口由会话上下文注入，技能座不依赖子会话座） */
  fork: boolean
  /** frontmatter `agent`：fork 沿用的子智能体类型（工具面、模型与权限约束取它，正文仍作 system prompt）；缺省 = 不限工具面 */
  forkAgent?: string
} {
  try {
    const { frontmatter } = parseFrontmatter<Record<string, unknown>>(readFileSync(filePath, 'utf8'))
    const userInvocable = frontmatter['user-invocable'] !== false
    const whenToUse = asNonEmptyString(frontmatter['when_to_use']) ?? asNonEmptyString(frontmatter.whenToUse)
    const argumentHint = asNonEmptyString(frontmatter['argument-hint']) ?? asNonEmptyString(frontmatter.argumentHint)
    const license = asNonEmptyString(frontmatter.license)
    const compatibility = asNonEmptyString(frontmatter.compatibility)
    const allowedTools = parseAllowedTools(frontmatter['allowed-tools'] ?? frontmatter.allowedTools)
    const forkAgent = asNonEmptyString(frontmatter.agent)
    return {
      userInvocable,
      ...(whenToUse !== undefined && { whenToUse }),
      ...(argumentHint !== undefined && { argumentHint }),
      ...(license !== undefined && { license }),
      ...(compatibility !== undefined && { compatibility }),
      ...(allowedTools !== undefined && { allowedTools }),
      fork: asNonEmptyString(frontmatter.context) === 'fork',
      ...(forkAgent !== undefined && { forkAgent })
    }
  } catch {
    return { userInvocable: true, fork: false }
  }
}
