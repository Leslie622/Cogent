/**
 * 引擎资源状态：模型目录、provider key 配置、自定义 provider 定义与新会话默认选择。
 * 挂载时拉取一次 + 把落盘的自定义 provider 定义推给引擎（覆盖引擎重启后定义丢失的窗口）；
 * key/定义保存后经 refresh 同步（模型下拉随之解锁）。
 */
import type { SessionSelection } from '@shared/models/selection'
import { THINKING_ORDER } from '@shared/model-presets'
import { create } from 'zustand'
import { NOTIFY_SOUND_FILE_FIELDS, type ApiKeyStatus, type NotifyKind, type SoundFileField } from '@shared/ipc'
import type {
  CustomProviderDef,
  CustomProvidersPayload,
  EngineMethodParams,
  EngineMethodResult,
  ModelSummary,
  ProviderOverrideDef
} from '@/env.d'

// 失焦保存先于测试点击发生，但 IPC 回包可能更晚。保留最近保存的 Promise，
// 测试等待定义与本供应商 Key 生效；失败也保留到重存，不能悄悄改测旧配置。
let providersSaved: Promise<void> = Promise.resolve()
const keysSaved = new Map<string, Promise<void>>()

/** 防止较慢的初始化回包覆盖已确认的新默认选择。 */
let defaultSelectionRevision = 0

/** 发送组合键三档（与 settings.json 的 SettingsFile.sendShortcut 同域，定义与键帽取自共享快捷键表） */
import type { ShortcutCombo, ShortcutId, ShortcutOverrides, SendShortcut } from '@shared/shortcuts'
export type { SendShortcut } from '@shared/shortcuts'

/** 关闭最后一个窗口的行为（main 侧 close 拦截消费；ask 的弹窗在 renderer） */
export type CloseBehavior = 'minimize' | 'quit' | 'ask'

export type { NotifyKind } from '@shared/ipc'

/**
 * 通知与提示音设置的内存形状（触发条件 × 呈现方式正交，见 docs/模块/通知与提醒.md）。
 * 声音文件 null = 用内置提示音；主进程的专用声音 IPC 提交声音来源。
 */
export interface NotifySettings {
  /** 轮次完成的提醒条件（缺省 unfocused：聚焦时不打扰） */
  turnDoneNotify: 'always' | 'never' | 'unfocused'
  approvalNotify: boolean
  questionNotify: boolean
  /** 呈现方式：系统 toast（main 弹，点击聚焦窗口；缺省关——声音为主） */
  toastEnabled: boolean
  /** 呈现方式：应用内提示音（缺省开） */
  soundEnabled: boolean
  soundVolume: number
  soundPitch: number
  turnDoneSoundFile: string | null
  approvalSoundFile: string | null
  questionSoundFile: string | null
}

export type NotifyPatch = Partial<Omit<NotifySettings, SoundFileField>>

/** 初始化、滑杆重置与播放器的原音基准共用，避免默认值各自漂移。 */
export const NOTIFY_SOUND_DEFAULTS = { soundVolume: 0.5, soundPitch: 660 } as const

/**
 * 常用内置 provider 的显示名册（模型下拉分组/设置页卡片共用）。
 * pi 目录有 40+ 家，全量名册维护不过来 —— 没收录的兜底显示原始 id。
 */
export const BUILTIN_PROVIDER_NAMES: Record<string, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  google: 'Google',
  deepseek: 'DeepSeek',
  openrouter: 'OpenRouter',
  xai: 'xAI',
  zai: 'Z.AI',
  'zai-coding-cn': 'Z.AI Coding (CN)',
  'amazon-bedrock': 'Amazon Bedrock',
  'ant-ling': 'Ant Ling',
  azure: 'Azure OpenAI',
  baseten: 'Baseten',
  cerebras: 'Cerebras',
  'cloudflare-ai-gateway': 'Cloudflare AI Gateway',
  'cloudflare-workers-ai': 'Cloudflare Workers AI',
  fireworks: 'Fireworks AI',
  'github-copilot': 'GitHub Copilot',
  'google-vertex': 'Google Vertex AI',
  groq: 'Groq',
  huggingface: 'Hugging Face',
  'kimi-coding': 'Kimi Coding',
  meta: 'Meta',
  minimax: 'MiniMax',
  'minimax-cn': 'MiniMax (CN)',
  mistral: 'Mistral',
  moonshotai: 'Moonshot AI',
  'moonshotai-cn': 'Moonshot AI (CN)',
  nvidia: 'NVIDIA NIM',
  'openai-codex': 'OpenAI Codex',
  opencode: 'OpenCode',
  'opencode-go': 'OpenCode Go',
  'qwen-token-plan': 'Qwen Token Plan',
  'qwen-token-plan-cn': 'Qwen Token Plan (CN)',
  'qwen-token-plan-individual': 'Qwen Token Plan (Individual)',
  'qwen-token-plan-individual-cn': 'Qwen Token Plan (Individual CN)',
  radius: 'Radius',
  together: 'Together AI',
  typesafe: 'TypeSafe',
  'vercel-ai-gateway': 'Vercel AI Gateway',
  xiaomi: 'Xiaomi MiMo',
  'xiaomi-token-plan-ams': 'Xiaomi MiMo (AMS)',
  'xiaomi-token-plan-cn': 'Xiaomi MiMo (CN)',
  'xiaomi-token-plan-sgp': 'Xiaomi MiMo (SGP)',
}

/** provider 显示名：自定义走 def.name；内置查名册，未收录兜底原 id */
export function providerDisplayName(providerId: string, providers: CustomProviderDef[]): string {
  if (providerId.startsWith('custom/')) {
    return providers.find((p) => p.id === providerId)?.name ?? providerId
  }
  return BUILTIN_PROVIDER_NAMES[providerId] ?? providerId
}

interface EngineState {
  /** pi 目录 + 自定义 provider 的全部模型（models.list） */
  models: ModelSummary[]
  /** providerId → 是否已配 key（credentials.list + listApiKeys 合并） */
  keyConfigured: Record<string, boolean>
  /** 桌面凭据状态，授权修改绑定用户看到的那一版 Key。 */
  credentialStatus: Partial<Record<string, ApiKeyStatus>>
  setHostedSearch: (providerId: string, revision: string, enabled: boolean) => Promise<void>
  /** 自定义 provider 定义（设置页编辑的数据源） */
  customProviders: CustomProviderDef[]
  /** 内置 provider 的本地调整（baseUrl 覆盖 + 模型增删），providerId → 完整定义 */
  overrides: Record<string, ProviderOverrideDef>
  /** 新会话默认模型 id；已有会话使用自己的摘要选择。 */
  defaultModelId: string
  /** 选中模型的 provider（同名模型跨 provider 收录时 id 单键有歧义，双键才能
      区分"zai 的 glm-5.3"与"自定义网关的 glm-5.3"；null = 旧偏好回填无此字段，
      仅唯一匹配时补全，多家同名要求重选） */
  defaultProviderId: string | null
  /** 新会话默认力度；与 provider/id 整组保存。 */
  defaultThinkingLevel: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  /** 新会话默认权限（设置页「默认权限」开关两态，开 = auto /
   *  关/缺省 = ask；chat store createSession 在显式选择缺席时消费） */
  defaultPermissionMode: 'ask' | 'auto'
  /** 原生联网总开关（默认开启，托管搜索另需授权） */
  nativeWebEnabled: boolean
  /** 聊天输入框发送组合键（设置页「发送快捷键」；HomeChat keydown 消费，
   *  选中组合发送、其余 Enter 组合换行；缺省 = enter 即首发行为） */
  sendShortcut: SendShortcut
  /** 键盘快捷键用户覆盖（设置页「键盘快捷键」写入；renderer / main 共用 settings.json） */
  shortcutOverrides: ShortcutOverrides
  /** 关闭最后一个窗口的行为（设置页「关闭窗口时」；真正消费在 main 的
   *  close 拦截器 —— 这里只撑 UI 显示与落盘，ask 的「不再询问」固化也走本 setter） */
  closeBehavior: CloseBehavior
  /** Chrome 硬件加速（设置页开关；真正消费在 main 启动期 —— 这里只撑 UI
   *  显示与落盘，改后重启生效） */
  hardwareAcceleration: boolean
  /** 通知与提示音（设置页「通知」分区；条件判定在 chat 事件流的提醒分发） */
  notify: NotifySettings
  loaded: boolean
  /** 引擎链路失败的原因（load 失败时；App 横幅呈现 + 重试入口）。null = 正常 */
  engineError: string | null
  load: () => Promise<void>
  refreshKeys: () => Promise<void>
  refreshModels: () => Promise<void>
  /** 全量保存自定义 provider 定义：落盘 → 引擎 sync → 重拉目录 */
  /** 传函数时在串行队列内基于最新状态计算，避免连点编辑用旧闭包覆盖前一次修改。 */
  saveProviders: (
    providers: CustomProviderDef[] | ((current: CustomProviderDef[]) => CustomProviderDef[]),
    overrides: ProviderOverrideDef[] | ((current: Record<string, ProviderOverrideDef>) => ProviderOverrideDef[])
  ) => Promise<void>
  saveApiKey: (providerId: string, apiKey: string | null) => Promise<void>
  testModel: (providerId: string, modelId: string) => Promise<EngineMethodResult['models.test']>
  discoverModels: (params: EngineMethodParams['models.discover']) => Promise<EngineMethodResult['models.discover']>
  saveDefaultSelection: (selection: SessionSelection, owns?: () => boolean) => Promise<void>
  /** 设置页「默认权限」开关：落盘 + 内存态（新会话物化缺省随动） */
  setDefaultPermissionMode: (mode: 'ask' | 'auto') => Promise<void>
  /** 设置页「允许原生联网」开关，同时控制 web_fetch 与 web_search */
  setNativeWebEnabled: (enabled: boolean) => Promise<void>
  /** 设置页「发送快捷键」下拉：落盘 + 内存态（输入框 keydown 即时随动） */
  setSendShortcut: (shortcut: EngineState['sendShortcut']) => void
  /** 键盘快捷键：写入单个动作覆盖（null = 恢复默认）并落 settings.json */
  setShortcutOverride: (id: ShortcutId, combo: ShortcutCombo | null) => void
  /** 键盘快捷键：清空全部覆盖并落 settings.json */
  resetShortcutOverrides: () => void
  /** 设置页「关闭窗口时」下拉 / 询问弹窗「不再询问」固化：落盘 + 内存态 */
  setCloseBehavior: (behavior: CloseBehavior) => void
  /** 设置页「Chrome 硬件加速」开关：落盘 + 内存态（main 重启后才生效） */
  setHardwareAcceleration: (enabled: boolean) => void
  /** 通知偏好走普通设置；音源由专用 IPC 确认后更新内存。 */
  setNotifySetting: (patch: NotifyPatch) => void
  setNotifySoundFile: (kind: NotifyKind, file: string | null) => void
}

function toKeyMap(status: Array<{ providerId: string; keyConfigured: boolean }>): Record<string, boolean> {
  const map: Record<string, boolean> = {}
  for (const { providerId, keyConfigured } of status) {
    map[providerId] = keyConfigured
  }
  return map
}

function toOverrideMap(payload: CustomProvidersPayload): Record<string, ProviderOverrideDef> {
  const map: Record<string, ProviderOverrideDef> = {}
  for (const override of payload.overrides) {
    map[override.providerId] = override
  }
  return map
}

/**
 * 新会话默认选择的宿主侧持久化：落 ~/.cogent/settings.json
 * （main 写，单写者分工——壳配置归 main）。引擎重启/应用重启都从这里
 * 回填；无文件/损坏由 main 归一为默认值返回，这里不再包 catch —— 真实故障
 * （IPC 未注册等）应炸给 load → engineError 横幅（约定.md 1.2-1 吞错反模式）。
 */
interface AppSettings {
  defaultModelId?: string
  defaultProviderId?: string
  defaultThinkingLevel?: string
  defaultPermissionMode?: 'ask' | 'auto'
  sendShortcut?: 'enter' | 'shift+enter' | 'ctrl+enter'
  shortcuts?: ShortcutOverrides
  closeBehavior?: 'minimize' | 'quit' | 'ask'
  hardwareAcceleration?: boolean
  turnDoneNotify?: 'always' | 'never' | 'unfocused'
  approvalNotify?: boolean
  questionNotify?: boolean
  toastEnabled?: boolean
  soundEnabled?: boolean
  soundVolume?: number
  soundPitch?: number
  turnDoneSoundFile?: string
  approvalSoundFile?: string
  questionSoundFile?: string
}

/** 载入落盘偏好；defaultThinkingLevel 做值域归一（未来版本的档位/手改文件按缺省处理，偏好可再生） */
async function loadSettings(): Promise<AppSettings> {
  const file = await window.cogent.getSettings()
  return {
    defaultModelId: file.activeModelId,
    defaultProviderId: file.activeProviderId,
    defaultThinkingLevel: file.thinkingLevel,
    defaultPermissionMode: file.defaultPermissionMode,
    sendShortcut: file.sendShortcut,
    shortcuts: file.shortcuts,
    closeBehavior: file.closeBehavior,
    hardwareAcceleration: file.hardwareAcceleration,
    turnDoneNotify: file.turnDoneNotify,
    approvalNotify: file.approvalNotify,
    questionNotify: file.questionNotify,
    toastEnabled: file.toastEnabled,
    soundEnabled: file.soundEnabled,
    soundVolume: file.soundVolume,
    soundPitch: file.soundPitch,
    turnDoneSoundFile: file.turnDoneSoundFile,
    approvalSoundFile: file.approvalSoundFile,
    questionSoundFile: file.questionSoundFile
  }
}

/** 通知域缺省（盘上无值时的回填；见 docs/模块/通知与提醒.md） */
function defaultNotify(): NotifySettings {
  return {
    turnDoneNotify: 'unfocused',
    approvalNotify: true,
    questionNotify: true,
    toastEnabled: false,
    soundEnabled: true,
    ...NOTIFY_SOUND_DEFAULTS,
    turnDoneSoundFile: null,
    approvalSoundFile: null,
    questionSoundFile: null
  }
}

/** 盘上通知域 → 内存形状（越界/缺省逐字段回默认；main 已归一层，这里只补缺省） */
function normalizeNotify(file: AppSettings): NotifySettings {
  const d = defaultNotify()
  return {
    turnDoneNotify: file.turnDoneNotify ?? d.turnDoneNotify,
    approvalNotify: file.approvalNotify ?? d.approvalNotify,
    questionNotify: file.questionNotify ?? d.questionNotify,
    toastEnabled: file.toastEnabled ?? d.toastEnabled,
    soundEnabled: file.soundEnabled ?? d.soundEnabled,
    soundVolume: file.soundVolume ?? d.soundVolume,
    soundPitch: file.soundPitch ?? d.soundPitch,
    turnDoneSoundFile: file.turnDoneSoundFile ?? null,
    approvalSoundFile: file.approvalSoundFile ?? null,
    questionSoundFile: file.questionSoundFile ?? null
  }
}

function normalizeThinkingLevel(value: string | undefined): EngineState['defaultThinkingLevel'] {
  if (value === undefined) return 'off'
  return (THINKING_ORDER as readonly string[]).includes(value)
    ? (value as EngineState['defaultThinkingLevel'])
    : 'off'
}

export const useEngineStore = create<EngineState>((set, get) => ({
  models: [],
  keyConfigured: {},
  credentialStatus: {},
  customProviders: [],
  overrides: {},
  defaultModelId: '',
  defaultProviderId: null,
  defaultThinkingLevel: 'off',
  defaultPermissionMode: 'ask',
  nativeWebEnabled: true,
  sendShortcut: 'enter',
  shortcutOverrides: {},
  closeBehavior: 'ask',
  hardwareAcceleration: true,
  notify: defaultNotify(),
  loaded: false,
  engineError: null,

  // 失败落 engineError（App 横幅 + 重试），不再裸抛成 unhandled rejection
  load: async () => {
    const selectionRevision = defaultSelectionRevision
    try {
      const [modelsResult, keyStatus, customPayload, settings, defaults] = await Promise.all([
        window.cogent.engineRequest('models.list', {}),
        window.cogent.listApiKeys(),
        window.cogent.getCustomProviders(),
        loadSettings(),
        window.cogent.engineRequest('session.defaults.get', {})
      ])
      const keys = toKeyMap(keyStatus)
      // 默认模型随 models.list 回带（协议 additive）：不再 renderer 侧复制
      // DEFAULT_MODEL 常量 —— 无机制保证一致，漂移后回填偏好指向不可用模型
      const defaultModel = modelsResult.defaultModel ?? {
        provider: null as string | null,
        id: ''
      }
      const resolvedModelId = settings.defaultModelId ?? defaultModel.id
      const resolvedProviderId = settings.defaultProviderId ?? (settings.defaultModelId === undefined ? defaultModel.provider
        : findActiveModel(modelsResult.models, keys, resolvedModelId, null)?.provider ?? null)
      const rawThinkingLevel = normalizeThinkingLevel(settings.defaultThinkingLevel)
      const resolvedThinkingLevel = rawThinkingLevel
      set({
        models: modelsResult.models,
        keyConfigured: keys,
        credentialStatus: Object.fromEntries(keyStatus.map((entry) => [entry.providerId, entry])),
        customProviders: customPayload.providers,
        overrides: toOverrideMap(customPayload),
        // 原样回填身份；模型改名、删除或失去凭据时留给菜单解释并重选。
        ...(selectionRevision === defaultSelectionRevision && { defaultModelId: resolvedModelId,
          defaultProviderId: resolvedProviderId, defaultThinkingLevel: resolvedThinkingLevel }),
        defaultPermissionMode: defaults.defaultPermissionMode,
        nativeWebEnabled: defaults.nativeWebEnabled !== false,
        sendShortcut: settings.sendShortcut ?? 'enter',
        shortcutOverrides: settings.shortcuts ?? {},
        closeBehavior: settings.closeBehavior ?? 'ask',
        hardwareAcceleration: settings.hardwareAcceleration ?? true,
        notify: normalizeNotify(settings),
        loaded: true,
        engineError: null
      })

    } catch (error) {
      set({ engineError: error instanceof Error ? error.message : String(error), loaded: false })
    }
  },

  refreshKeys: async () => {
    const status = await window.cogent.listApiKeys()
    set({
      keyConfigured: toKeyMap(status),
      credentialStatus: Object.fromEntries(status.map((entry) => [entry.providerId, entry]))
    })
  },

  refreshModels: async () => {
    const { models } = await window.cogent.engineRequest('models.list', {})
    set({ models })
  },

  saveProviders: (providers, overrides) => {
    providersSaved = providersSaved.catch(() => {}).then(async () => {
      const current = get()
      const candidate = structuredClone({
        providers: typeof providers === 'function' ? providers(current.customProviders) : providers,
        overrides: typeof overrides === 'function' ? overrides(current.overrides) : overrides
      })
      await window.cogent.setCustomProviders(candidate.providers, candidate.overrides)
      set({ customProviders: candidate.providers, overrides: toOverrideMap(candidate) })
      await get().refreshModels()
    })
    return providersSaved
  },
  saveApiKey: (providerId, apiKey) => {
    const saved = (keysSaved.get(providerId) ?? Promise.resolve()).catch(() => {}).then(() => apiKey === null
      ? window.cogent.removeApiKey(providerId)
      : window.cogent.setApiKey(providerId, apiKey)).then(() => get().refreshKeys())
    keysSaved.set(providerId, saved)
    return saved
  },
  setHostedSearch: (providerId, revision, enabled) => {
    const saved = (keysSaved.get(providerId) ?? Promise.resolve()).catch(() => {}).then(async () => {
      try {
        await window.cogent.setHostedSearch(providerId, revision, enabled)
      } finally {
        // 落盘成功但引擎同步失败时也要刷新当前版本，避免界面继续显示旧授权。
        await get().refreshKeys()
      }
    })
    keysSaved.set(providerId, saved)
    return saved
  },
  testModel: async (providerId, modelId) => {
    await Promise.all([providersSaved, keysSaved.get(providerId)])
    return window.cogent.engineRequest('models.test', { providerId, modelId })
  },
  discoverModels: async (params) => {
    if (params.providerId) await keysSaved.get(params.providerId)
    return window.cogent.engineRequest('models.discover', params)
  },

  // 只保存新会话默认；完整元组成功落盘后才发布，不影响已有会话。
  saveDefaultSelection: async (selection, owns = () => true) => {
    defaultSelectionRevision++
    await window.cogent.saveSettings({ activeModelId: selection.model.id,
      activeProviderId: selection.model.provider, thinkingLevel: selection.thinkingLevel })
    if (owns()) set({ defaultModelId: selection.model.id, defaultProviderId: selection.model.provider,
      defaultThinkingLevel: selection.thinkingLevel })
  },
  setDefaultPermissionMode: async (defaultPermissionMode) => {
    try {
      const result = await window.cogent.engineRequest('session.defaults.set', { defaultPermissionMode })
      set({ defaultPermissionMode: result.defaultPermissionMode })
    } catch (error) {
      set({ engineError: error instanceof Error ? error.message : String(error) })
      throw error
    }
  },
  setNativeWebEnabled: async (nativeWebEnabled) => {
    try {
      const result = await window.cogent.engineRequest('session.defaults.set', { nativeWebEnabled })
      set({ nativeWebEnabled: result.nativeWebEnabled !== false })
    } catch (error) {
      set({ engineError: error instanceof Error ? error.message : String(error) })
      throw error
    }
  },
  setSendShortcut: (sendShortcut) => {
    set({ sendShortcut })
    void window.cogent.saveSettings({ sendShortcut }).catch((error: unknown) => console.error('保存发送快捷键失败', error))
  },
  setShortcutOverride: (id, combo) => {
    const next: Partial<Record<ShortcutId, ShortcutCombo>> = { ...get().shortcutOverrides }
    if (combo === null) delete next[id]
    else next[id] = combo
    set({ shortcutOverrides: next })
    void window.cogent.saveSettings({ shortcuts: next }).catch((error: unknown) => console.error('保存快捷键覆盖失败', error))
  },
  resetShortcutOverrides: () => {
    set({ shortcutOverrides: {} })
    void window.cogent.saveSettings({ shortcuts: {} }).catch((error: unknown) => console.error('重置快捷键失败', error))
  },
  setCloseBehavior: (closeBehavior) => {
    set({ closeBehavior })
    void window.cogent.saveSettings({ closeBehavior }).catch((error: unknown) => console.error('保存关闭行为失败', error))
  },
  setHardwareAcceleration: (hardwareAcceleration) => {
    set({ hardwareAcceleration })
    void window.cogent.saveSettings({ hardwareAcceleration }).catch((error: unknown) => console.error('保存硬件加速设置失败', error))
  },
  setNotifySetting: (patch) => {
    set((state) => ({ notify: { ...state.notify, ...patch } }))
    void window.cogent.saveSettings(patch).catch((error: unknown) => console.error('保存通知设置失败', error))
  },
  setNotifySoundFile: (kind, file) => {
    set((state) => ({ notify: { ...state.notify, [NOTIFY_SOUND_FILE_FIELDS[kind]]: file } }))
  }
}))

/**
 * 可用模型过滤：只保留 provider 已配 key 的（用户拍板：下拉不展示无 key 的，
 * 而非置灰）。顺序保持目录原序（内置在前、自定义在后）。
 */
export function usableModels(models: ModelSummary[], keyConfigured: Record<string, boolean>): ModelSummary[] {
  return models.filter((m) => keyConfigured[m.provider] === true)
}

/**
 * 活动模型查找（双键）：provider 在场时限定同 provider —— 同名模型跨 provider
 * 收录且两家都配了 key 时（zai 目录与自定义网关都有 glm-5.3），id 单键永远命中
 * 目录在前那份，自定义厂商"选不上"即此（2026-11-10）。provider 为 null（旧
 * 偏好回填）退化为 id 单键，用户下一次点选即补全双键。
 */
export function findActiveModel(
  models: ModelSummary[],
  keyConfigured: Record<string, boolean>,
  defaultModelId: string,
  defaultProviderId: string | null
): ModelSummary | undefined {
  const usable = usableModels(models, keyConfigured)
  if (defaultProviderId !== null) {
    return usable.find((m) => m.id === defaultModelId && m.provider === defaultProviderId)
  }
  const matches = usable.filter((m) => m.id === defaultModelId)
  return matches.length === 1 ? matches[0] : undefined
}
