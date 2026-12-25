/** 零 LLM 确定性 JSON 提取器（蓝图 §4.3 / F3）：严格匹配唯一合法 JSON 对象或唯一 json 代码块。 */

export interface ExtractedAgentResponse {
  task_type: string
  status: string
  retrieved_data: unknown
  error_details: string | null
  [key: string]: unknown
}

export type JsonExtractResult =
  | { ok: true; value: ExtractedAgentResponse; source: 'raw_object' | 'fenced_json' }
  | { ok: false; error: string }

const REQUIRED_KEYS = ['task_type', 'status', 'retrieved_data', 'error_details'] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validateShape(parsed: unknown): { ok: true; value: ExtractedAgentResponse } | { ok: false; error: string } {
  if (!isPlainObject(parsed)) {
    return { ok: false, error: '提取的 JSON 不是对象' }
  }
  for (const key of REQUIRED_KEYS) {
    if (!Object.hasOwn(parsed, key)) {
      return { ok: false, error: `缺少必填字段: ${key}` }
    }
  }
  if (typeof parsed.task_type !== 'string' || typeof parsed.status !== 'string') {
    return { ok: false, error: 'task_type 与 status 必须为字符串' }
  }
  if (parsed.error_details !== null && typeof parsed.error_details !== 'string') {
    return { ok: false, error: 'error_details 必须为字符串或 null' }
  }
  return { ok: true, value: parsed as ExtractedAgentResponse }
}

/**
 * 确定性提取结构化 JSON 回答：
 * 1. 若全文去掉空白后是一个合法 JSON 对象，直接校验字段；
 * 2. 否则仅接受**恰好一个** ` ```json ... ``` ` 围栏代码块，多块或存在冲突均判格式错误；
 * 3. 不做启发式正则拼补或 LLM 猜测。
 */
export function extractStructuredJson(rawText: string): JsonExtractResult {
  const trimmed = rawText.trim()
  if (trimmed.length === 0) {
    return { ok: false, error: '回答为空' }
  }

  const fenceRegex = /```json\s*([\s\S]*?)```/gi
  const fences = [...trimmed.matchAll(fenceRegex)]

  if (fences.length > 1) {
    return { ok: false, error: `发现多个 json 代码块 (${fences.length})，存在冲突` }
  }

  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    if (fences.length > 0) {
      return { ok: false, error: '同时存在裸 JSON 对象与 json 代码块，拒绝猜测' }
    }
    try {
      const parsed: unknown = JSON.parse(trimmed)
      const checked = validateShape(parsed)
      return checked.ok ? { ok: true, value: checked.value, source: 'raw_object' } : checked
    } catch (error) {
      return { ok: false, error: `裸 JSON 解析失败: ${error instanceof Error ? error.message : String(error)}` }
    }
  }

  if (fences.length === 1) {
    const body = (fences[0]?.[1] ?? '').trim()
    try {
      const parsed: unknown = JSON.parse(body)
      const checked = validateShape(parsed)
      return checked.ok ? { ok: true, value: checked.value, source: 'fenced_json' } : checked
    } catch (error) {
      return { ok: false, error: `json 代码块解析失败: ${error instanceof Error ? error.message : String(error)}` }
    }
  }

  return { ok: false, error: '未找到唯一合法 JSON 对象或 json 代码块' }
}
