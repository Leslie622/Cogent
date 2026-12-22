/**
 * 自定义 provider 的品牌推断（ProviderLogo 展示层）：
 * 自定义 / 中转网关的 providerId 是 custom/<slug>，没有内置品牌槽位；按
 * Base URL 官方域名 → 已启用模型家族（所有已识别模型同属一家）→ 名称关键词
 * 的顺序推断应展示的品牌标 id（ProviderLogo 的 BRAND_ICONS 键）。混合多家模型
 * （通用聚合网关）或推断不出返回 undefined，由 ProviderLogo 回落名称首字方标。
 * 仅影响图标；不改 provider id、目录、路由与持久化。
 */

interface BrandRule {
  /** 对应 ProviderLogo BRAND_ICONS 的键（与内置 providerId 同口径） */
  brand: string
  /** 官方端点主机名（含子域匹配） */
  hosts: readonly string[]
  /** 模型 ID 家族（已转小写、已去掉聚合前缀） */
  models: readonly RegExp[]
  /** 显示名关键词（中转站常以厂商名命名） */
  names: readonly RegExp[]
}

/** 规则顺序即同优先级下的匹配顺序；zai 放首位（主力中转场景）。 */
const BRAND_RULES: readonly BrandRule[] = [
  {
    brand: 'zai',
    hosts: ['bigmodel.cn', 'z.ai', 'zhipuai.cn'],
    models: [/^(?:chat)?glm(?:[-.\d]|$)/],
    names: [/智谱|zhipu|bigmodel|chatglm|z\.ai|(?:^|[^a-z])glm(?:$|[^a-z])/i]
  },
  {
    brand: 'anthropic',
    hosts: ['anthropic.com'],
    models: [/^claude(?:[-.\d]|$)/],
    names: [/anthropic|claude/i]
  },
  {
    brand: 'openai',
    hosts: ['openai.com'],
    models: [/^(?:gpt(?:[-.\d]|$)|chatgpt|codex|o[134](?:-|$))/],
    names: [/openai|chatgpt|(?:^|[^a-z])(?:gpt|codex|o[134])(?:$|[^a-z])/i]
  },
  {
    brand: 'google',
    hosts: ['generativelanguage.googleapis.com', 'aiplatform.googleapis.com'],
    models: [/^(?:gemini|gemma|palm)(?:[-.\d]|$)/],
    names: [/google|gemini|gemma|谷歌/i]
  },
  {
    brand: 'deepseek',
    hosts: ['deepseek.com'],
    models: [/^deepseek/],
    names: [/deepseek|深度求索/i]
  },
  {
    brand: 'qwen-token-plan',
    hosts: ['dashscope.aliyuncs.com'],
    models: [/^(?:qwen|qwq|qvq)/],
    names: [/qwen|通义|阿里/i]
  },
  {
    brand: 'kimi-coding',
    hosts: [],
    models: [/^kimi(?:[-.\d]|$)/],
    names: [/kimi/i]
  },
  {
    brand: 'moonshotai',
    hosts: ['moonshot.cn', 'moonshot.ai'],
    models: [/^moonshot/],
    names: [/moonshot|月之暗面/i]
  },
  {
    brand: 'minimax',
    hosts: ['minimax.io', 'minimax.chat', 'minimaxi.com'],
    models: [/^(?:minimax|abab)(?:[-.\d]|$)/],
    names: [/minimax|海螺/i]
  },
  {
    brand: 'xai',
    hosts: ['x.ai'],
    models: [/^grok(?:[-.\d]|$)/],
    names: [/xai|x\.ai|grok/i]
  },
  {
    brand: 'mistral',
    hosts: ['mistral.ai'],
    models: [/^(?:mistral|mixtral|codestral|magistral|devstral|pixtral|ministral)(?:[-.\d]|$)/],
    names: [/mistral/i]
  },
  {
    brand: 'meta',
    hosts: [],
    models: [/^(?:llama|meta-llama)(?:[-.\d]|$)/],
    names: [/llama|(?:^|[^a-z])meta(?:$|[^a-z])/i]
  },
  {
    brand: 'xiaomi',
    hosts: ['xiaomimimo.com'],
    models: [/^(?:mimo|xiaomi)/],
    names: [/xiaomi|小米|mimo/i]
  },
  {
    brand: 'ant-ling',
    hosts: [],
    models: [/^ling(?:[-.\d]|$)/],
    names: [/ant[\s-]?ling|百灵/i]
  },
  {
    brand: 'openrouter',
    hosts: ['openrouter.ai'],
    models: [],
    names: [/openrouter/i]
  },
  {
    brand: 'groq',
    hosts: ['groq.com'],
    models: [],
    names: [/groq/i]
  },
  {
    brand: 'together',
    hosts: ['together.ai', 'together.xyz'],
    models: [],
    names: [/together/i]
  },
  {
    brand: 'fireworks',
    hosts: ['fireworks.ai'],
    models: [],
    names: [/fireworks/i]
  },
  {
    brand: 'cerebras',
    hosts: ['cerebras.ai'],
    models: [],
    names: [/cerebras/i]
  },
  {
    brand: 'nvidia',
    hosts: ['nvidia.com'],
    models: [],
    names: [/nvidia/i]
  },
  {
    brand: 'baseten',
    hosts: ['baseten.co'],
    models: [],
    names: [/baseten/i]
  },
  {
    brand: 'huggingface',
    hosts: ['huggingface.co'],
    models: [],
    names: [/hugging\s*face/i]
  },
  {
    brand: 'azure',
    hosts: ['openai.azure.com'],
    models: [],
    names: [/azure/i]
  },
  {
    brand: 'github-copilot',
    hosts: ['githubcopilot.com'],
    models: [],
    names: [/github\s*copilot|copilot/i]
  },
  {
    brand: 'vercel-ai-gateway',
    hosts: ['ai-gateway.vercel.sh'],
    models: [],
    names: [/vercel/i]
  }
]

export interface ProviderBrandInput {
  name?: string
  baseUrl?: string
  /** 已启用模型 id（禁用模型不参与判断，避免停用的别家模型干扰） */
  modelIds?: readonly string[]
}

/** 推断自定义 provider 的展示品牌标 id；推断不出返回 undefined 走首字方标 */
export function inferProviderBrand(input: ProviderBrandInput): string | undefined {
  const host = hostOf(input.baseUrl)
  if (host !== undefined) {
    const byHost = BRAND_RULES.find((rule) =>
      rule.hosts.some((domain) => host === domain || host.endsWith(`.${domain}`))
    )
    if (byHost !== undefined) return byHost.brand
  }
  const byModel = brandOfModels(input.modelIds)
  if (byModel !== undefined) return byModel
  const name = input.name?.trim() ?? ''
  if (name !== '') {
    const byName = BRAND_RULES.find((rule) => rule.names.some((pattern) => pattern.test(name)))
    if (byName !== undefined) return byName.brand
  }
  return undefined
}

/** 自定义 provider 定义里的已启用模型 id（models 与 modelDefs 合并、剔除禁用项） */
export function enabledProviderModelIds(def: {
  models: readonly string[]
  modelDefs?: readonly { id: string }[]
  disabledModels?: readonly string[]
}): string[] {
  const ids = new Set(def.models)
  for (const modelDef of def.modelDefs ?? []) ids.add(modelDef.id)
  for (const id of def.disabledModels ?? []) ids.delete(id)
  return [...ids]
}

function hostOf(baseUrl: string | undefined): string | undefined {
  if (baseUrl === undefined) return undefined
  try {
    return new URL(baseUrl.trim()).hostname.toLowerCase()
  } catch {
    return undefined
  }
}

function brandOfModels(modelIds: readonly string[] | undefined): string | undefined {
  if (modelIds === undefined || modelIds.length === 0) return undefined
  let brand: string | undefined
  for (const id of modelIds) {
    const key = normalizeModelId(id)
    if (key === '') continue
    const hit = BRAND_RULES.find((rule) => rule.models.some((pattern) => pattern.test(key)))
    if (hit === undefined) continue
    if (brand === undefined) brand = hit.brand
    else if (brand !== hit.brand) return undefined
  }
  return brand
}

/** 聚合网关模型 id 常带厂商/命名空间前缀（如 zai/glm-5），取最后一段家族名 */
function normalizeModelId(rawId: string): string {
  const trimmed = rawId.trim().toLowerCase()
  const slash = trimmed.lastIndexOf('/')
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed
}
