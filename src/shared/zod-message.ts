/** zod 校验失败 → 给人读的中文文案。协议边界用 zod 收窄外部载荷（见 mcp-handlers 的 parse），
 *  `error.message` 是 issues 的 JSON 串（`[{"origin":"string","code":"too_small","path":["def","name"],…}]`），
 *  直出到界面就是裸报文（2026-11-30 MCP「测试连接」截图实录）。这里按 issue.code 翻译常见类别、
 *  按 path 给字段配中文名，合成一条「名称不能为空；URL 格式不正确」。Host 边界与渲染侧（lib/ipc 的
 *  humanizeError 兜底）共用：Host 未重启仍吐旧 JSON 串时，界面同样是中文。字段名由调用方给，
 *  未登记的字段原样用路径末段。 */
import type { ZodError, ZodIssue } from 'zod'

/** 常用字段的通用中文名（协议参数名）；各域可在此之上覆盖 */
export const COMMON_FIELD_NAMES: Record<string, string> = {
  name: '名称', type: '类型', command: '启动命令', args: '参数', env: '环境变量', url: 'URL', headers: '请求头',
  oauth: 'OAuth 配置', timeout: '超时', description: '描述', enabled: '启停'
}

/** 剥掉容器段（def / servers / scope / 序号）后查词表；未登记的原样用末段 */
export const commonFieldLabel: FieldLabel = path => {
  const segments = path.filter(segment => typeof segment !== 'number' && segment !== 'def' && segment !== 'servers' && segment !== 'scope')
  const last = String(segments[segments.length - 1] ?? '')
  return COMMON_FIELD_NAMES[last] ?? last
}

/** ZodIssue 各变体里与文案有关的字段的并集 */
type IssueFacts = Pick<ZodIssue, 'code' | 'message'> & { minimum?: unknown; maximum?: unknown; inclusive?: boolean; options?: unknown[]; values?: unknown[]; expected?: string; received?: string; origin?: string; input?: unknown }

/** 中文类别：常见 code 的说法；不在表内的 code 退回 zod 原文 */
function issueText(issue: IssueFacts): string {
  switch (issue.code) {
    case 'invalid_type':
      // 默认v4不报告input，按expected说明类型；调用方显式提供input时才区分缺项。
      if (('input' in issue && (issue.input === undefined || issue.input === null)) || issue.received === 'undefined' || issue.received === 'null') return '缺少必填项'
      return `需要${expectedText(issue.expected)}`
    case 'too_small':
      if (issue.minimum === 1 && issue.origin === 'string') return '不能为空'
      if (typeof issue.minimum === 'number') return issue.inclusive === false ? `需要大于 ${issue.minimum}` : `不能小于 ${issue.minimum}`
      return '太短'
    case 'too_big':
      return typeof issue.maximum === 'number' ? `不能大于 ${issue.maximum}` : '太长'
    case 'invalid_value': {
      const options = ((issue.values ?? issue.options) ?? []).map(String).filter(o => o.length > 0)
      return options.length > 0 ? `取值无效（可选：${options.join('、')}）` : '取值无效'
    }
    case 'invalid_format':
      return '格式不正确'
    case 'invalid_union':
      return '类型或字段不匹配'
    case 'invalid_key':
      return '含无效的字段名'
    case 'invalid_element':
      return '含无效的条目'
    case 'not_multiple_of':
      return '取值无效'
    case 'unrecognized_keys':
      return '含未知字段'
    case 'custom':
    default:
      return issue.message
  }
}

function expectedText(expected: string | undefined): string {
  switch (expected) {
    case 'string': return '字符串'
    case 'number': return '数字'
    case 'boolean': return '布尔值'
    case 'array': return '数组'
    case 'object': return '对象'
    default: return expected ?? '其他类型'
  }
}

/** 路径 → 字段中文名。调用方可包一层：先剥掉固定容器段（def / servers / 序号），再查词表。 */
export type FieldLabel = (path: Array<string | number | symbol>) => string

/** 末段原样作字段名 */
export const lastSegmentLabel: FieldLabel = path => String(path[path.length - 1] ?? '')

export function formatZodError(error: ZodError, label: FieldLabel = lastSegmentLabel): string {
  const seen = new Set<string>()
  const parts: string[] = []
  for (const issue of error.issues) {
    const field = label(issue.path)
    const text = issueText(issue)
    const part = field === '' ? text : `${field}${text}`
    if (seen.has(part)) continue
    seen.add(part)
    parts.push(part)
  }
  return parts.join('；')
}
