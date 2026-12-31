/**
 * Agent 服务代理 —— main 进程接入引擎的唯一入口。
 *
 * main 在这里的角色是"壳 + 代理"：只做进程生命周期管理与字节搬运，
 * 不理解任何业务语义（业务在 host）。将来换传输方式（如本地 socket）
 * 只动这个文件。
 *
 * 决策：
 * - 引擎跑在哪个 Node 上由 runtime.ts 三级链在 spawn 前定死（COGENT_NODE_BIN 覆盖 >
 *   resources/runtime 自带官方 node22 > Electron 自带兜底），本类经 options.nodeBin
 *   消费结果 —— 不读环境、不摸文件，保持零 electron import 的可测试性；
 * - ELECTRON_RUN_AS_NODE=1 只在兜底到 execPath 时补设（那其实是 electron.exe），
 *   官方 node 二进制不认识这个变量，设了也无害，但不设保持语义干净；
 * - Node 版本守卫借握手完成：服务在 initialize 响应里上报 process.version，
 *   无需额外 spawn 一次 `node -v`；
 * - 引擎崩溃不拖垮壳：状态置 failed、在途请求全部拒绝，UI 呈现，重启策略后续加。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { listLocalInternalEndpoints, onInternalEndpointsChanged, type InternalEndpointDeltaOp } from '../../../node/endpoint-policy'
import { STDERR_MAX_LINE_BYTES, splitLines } from './line-splitter'
import { endProcess } from './process-lifecycle'
import {
  HTML_RENDER_LIMITS,
  PROTOCOL_VERSION,
  isRpcEvent,
  isImSessionRequest,
  isImChatSession,
  type ImChatSession,
  type ImSessionRequest,
  type ImSessionState,
  type ModelCredential,
  type CapabilityIssueResult,
  type CapabilityConstraints,
  type HtmlMeasureResult,
  type HtmlPreviewResult,
  type HtmlRenderControlEvent,
  type ProtocolEvents,
  type ProtocolMethods,
  type OfficePrintRequest,
  type OfficePrintResult,
  type RpcEvent,
  type RpcRequest,
  type TokenScope
} from '../../../protocol'
import { WORKSPACE_REFERENCE_SOURCES } from '../../../protocol'
import type { AppStatus } from '../../../shared/ipc'
import type { McpCredentialSnapshot } from '../credentials/mcp-store'

/** 引擎 Node 版本下限 = pi 的 engines 要求 */
const MIN_NODE: readonly [number, number, number] = [22, 19, 0]
/**
 * 握手覆盖进程启动、模块加载、运行时恢复与凭据同步；超时本身不能证明卡点。
 * 保留阶段日志定位慢在哪一步，不把偶发超时直接归因于杀毒扫描或自动重试掩盖。
 */
// 首次安装的冷文件访问已实测超过 40 秒；预算覆盖完整启动，成功后立即清除，
// 真正的进程错误仍由 error/exit 立即结束，不靠耗尽预算才报告。
const HANDSHAKE_TIMEOUT_MS = 60_000

interface Pending {
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
}
type OfficePrintEvent = { [M in 'office.print.request' | 'office.print.cancel']: { jsonrpc: '2.0'; method: M; params: ProtocolEvents[M] } }['office.print.request' | 'office.print.cancel']
/** 引擎送来的控制事件带 jsonrpc 字段；方法与参数的对应关系取协议层的关联联合。 */
type HtmlRenderEvent = HtmlRenderControlEvent & { jsonrpc: '2.0' }
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/

/** 引擎送来的预览/测量事件是不可信字节：形状与预算在此收窄一次，执行器只吃核过的请求。 */
function validHtmlRenderEvent(event: RpcEvent): event is HtmlRenderEvent {
  const params = event.params as Record<string, unknown> | undefined
  const requestId = params?.requestId
  if (typeof requestId !== 'string' || !UUID.test(requestId)) return false
  if (event.method === 'html.preview.cancel' || event.method === 'html.measure.cancel') return true
  if (typeof params?.html !== 'string' || Buffer.byteLength(params.html) > HTML_RENDER_LIMITS.pageBytes) return false
  const theme = params.theme
  if (typeof theme !== 'object' || theme === null) return false
  const { appearance, variables } = theme as { appearance?: unknown; variables?: unknown }
  if (appearance !== 'light' && appearance !== 'dark') return false
  if (typeof variables !== 'object' || variables === null || Object.values(variables).some(value => typeof value !== 'string')) return false
  const width = (value: unknown): boolean => typeof value === 'number' && Number.isInteger(value) && value >= HTML_RENDER_LIMITS.minWidth && value <= HTML_RENDER_LIMITS.maxWidth
  if (event.method === 'html.preview.request') return width(params.width) && typeof params.offsetY === 'number' && Number.isInteger(params.offsetY) && params.offsetY >= 0
  const widths = params.widths
  return Array.isArray(widths) && widths.length > 0 && widths.length <= 24 && widths.every(width)
}

export interface HostOptions {
  /** 实例永久撤销信号。普通 stop/restart 不撤销；切号、停用和应用退出后不能再 spawn。 */
  signal?: AbortSignal
  /** 服务入口（构建产物 out/main/host.js） */
  entryPath: string
  /** 引擎宿主 Node 二进制（runtime.ts resolveEngineNode 的结果；见文件头「决策」） */
  nodeBin: string
  /**
   * 握手时注入引擎的凭据（宿主持久化存储 → 引擎内存表）。
   * optional：冒烟脚本/老宿主可不带。
   */
  handshakeCredentials?: Record<string, ModelCredential>
  readCredentials?: () => Record<string, ModelCredential>
  /** MCP 凭据由壳侧加密存储，重启时现读，明文仅经同代 stdio 交接。 */
  readMcpCredentials?: () => McpCredentialSnapshot
  imSession?: Pick<ImSessionSource, 'state' | 'read'>
  im3BrowserAvailable?: boolean
  readIm3BrowserEnabled?: () => boolean
  /**
   * 开引擎 HTTP 门（阶段 3a 起默认开：webview 页面消费者需要；loopback +
   * 恒鉴权，见 模块/HTTP通道.md）。注入 COGENT_HTTP_RPC=1，随机端口经
   * initialize 响应 httpPort 上报。
   */
  beforeSend?: () => void
  enableHttpRpc?: boolean
  /** 随包内置技能目录（注入 COGENT_BUNDLED_SKILLS_DIR 供 Host 发现 bundled 层） */
  bundledSkillsDir?: string
  /** 壳侧追加的 Host 进程环境（工具链定位等；覆盖 process.env 同名键） */
  env?: Record<string, string>
  /** 随包内置插件目录（插件座：注入 COGENT_BUNDLED_PLUGINS_DIR） */
  bundledPluginsDir?: string
  /** 随包运行时资源根（注入 COGENT_RUNTIME_RESOURCES_DIR：Node 22 / node-tools / python overlay） */
  runtimeResourcesDir?: string
  /** 办公引擎子进程入口（注入 COGENT_OFFICE_WORKER） */
  officeWorkerPath?: string
  /** 随包图表库目录（对话内 HTML 可视化；注入 COGENT_HTML_RENDER_DIR，Host 按清单核验后内联） */
  htmlRenderDir?: string
  /** stdout 单帧字节上限（缺省 64 MiB）；测试用小值触发超限处置。 */
  maxFrameBytes?: number
  /** 完整工具链首启需要哈希大量离线资产；main显式给更长预算，裸Host保持60秒。 */
  handshakeTimeoutMs?: number
}

export interface ImSessionSource {
  state(): ImSessionState
  read(revision: number): ImChatSession | null
  subscribe(listener: (snapshot: ImSessionState) => void): () => void
}

export class HostManager {
  private opts: HostOptions
  private child: ChildProcess | null = null
  private pending = new Map<number, Pending>()
  private nextId = 1
  private status: AppStatus = { state: 'stopped', nodeVersion: null, error: null }
  private initialized: Promise<unknown> = Promise.resolve()
  private generation = 0
  private starting: Promise<void> | null = null
  private replacingEntry: Promise<void> | null = null
  private credentialsTail: Promise<void> = Promise.resolve()
  private portsTail: Promise<void> = Promise.resolve()
  private portsInFlight = 0
  private endpointSyncId: string | null = null
  private endpointSeq = 0
  private detachEndpointSync: (() => void) | null = null
  private shutdownPromise: Promise<void> | null = null
  private termination: Promise<void> | null = null
  private manualStop = false
  private closed = true
  /** HTTP 门端口（initialize 响应带回；引擎停了端口随之失效，close 时清） */
  private httpPort: number | undefined
  /** 引擎事件出口：registerIpc 时注入（main 收到事件即转发给 renderer） */
  private eventSink: ((event: RpcEvent) => void) | null = null
  private readonly eventSubscribers = new Set<(event: RpcEvent) => void>()
  private mcpEventSink: ((event: RpcEvent, generation: number) => void) | null = null
  private officePrintSink: ((event: OfficePrintEvent, generation: number) => void) | null = null
  private readonly officePrintJobs = new Set<string>()
  private htmlRenderSink: ((event: HtmlRenderEvent, generation: number) => void) | null = null
  private workspaceStatusSink: ((event: RpcEvent, generation: number) => void) | null = null
  /** 在途的预览/测量请求：Host 断开时逐个撤销，执行器不留窗口 */
  private readonly htmlRenderJobs = new Map<string, 'preview' | 'measure'>()

  constructor(options: HostOptions) {
    this.opts = options
  }

  /** 注册引擎事件出口（ipc/engine.ts 在 IPC 挂载阶段调用） */
  setEventSink(sink: (event: RpcEvent) => void): void {
    this.eventSink = sink
  }
  subscribeEvents(listener: (event: RpcEvent) => void): () => void {
    this.eventSubscribers.add(listener)
    return () => { this.eventSubscribers.delete(listener) }
  }

  setMcpEventSink(sink: (event: RpcEvent, generation: number) => void): void { this.mcpEventSink = sink }
  setOfficePrintSink(sink: (event: OfficePrintEvent, generation: number) => void): void { this.officePrintSink = sink }
  setHtmlRenderSink(sink: (event: HtmlRenderEvent, generation: number) => void): void { this.htmlRenderSink = sink }
  setWorkspaceStatusSink(sink: ((event: RpcEvent, generation: number) => void) | null): void { this.workspaceStatusSink = sink }

  /** 事件出口的触发点（onLine 帧路由调用）；未注册出口时事件丢弃并记日志 */
  private emitEvent(event: RpcEvent): void {
    if (event.method.startsWith('workspace.status.') || event.method.startsWith('browser.control.')) {
      this.workspaceStatusSink?.(event, this.generation)
      return
    }
    if (event.method === 'im.session.request') {
      if (isImSessionRequest(event.params)) {
        this.deliverImSession(event.params, this.generation)
      }
      return
    }
    // 可视化页面的预览与测量带着整页字节：只交隐藏执行器，不进引擎事件出口（不转发、不打印）
    if (event.method === 'html.preview.request' || event.method === 'html.preview.cancel' || event.method === 'html.measure.request' || event.method === 'html.measure.cancel') {
      if (!validHtmlRenderEvent(event)) {
        console.error('[main] host sent invalid html render event')
        return
      }
      const kind = event.method.startsWith('html.preview.') ? 'preview' : 'measure'
      if (event.method === 'html.preview.cancel' || event.method === 'html.measure.cancel') this.htmlRenderJobs.delete(event.params.requestId)
      else this.htmlRenderJobs.set(event.params.requestId, kind)
      this.htmlRenderSink?.(event, this.generation)
      return
    }
    if (event.method === 'office.print.request' || event.method === 'office.print.cancel') {
      const params = event.params as Partial<OfficePrintRequest> | undefined
      if (typeof params?.requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(params.requestId) || (event.method === 'office.print.request' && (typeof params.html !== 'string' || Buffer.byteLength(params.html) > 4 * 1024 ** 2 || (params.landscape !== undefined && typeof params.landscape !== 'boolean')))) {
        console.error('[main] host sent invalid office print event')
        return
      }
      const print = event as OfficePrintEvent
      if (print.method === 'office.print.request') this.officePrintJobs.add(print.params.requestId)
      else this.officePrintJobs.delete(print.params.requestId)
      this.officePrintSink?.(print, this.generation); return
    }
    // OAuth 凭据与授权 URL 仅交给壳；即使处理器尚未挂载也绝不广播或打印载荷。
    if (event.method === 'mcp.oauth.persistState' || event.method === 'mcp.oauth.openUrl') {
      this.mcpEventSink?.(event, this.generation)
      return
    }
    for (const listener of this.eventSubscribers) {
      try { listener(event) } catch (error) { console.error('[main] 引擎事件订阅失败:', error instanceof Error ? error.message : String(error)) }
    }
    if (!this.eventSink) {
      console.error('[main] engine event arrived before sink registered:', event.method)
      return
    }
    this.eventSink(event)
  }

  getStatus(): AppStatus {
    return this.status
  }

  /** HTTP 门端口（未开门/引擎停止时 undefined；消费者侧由阶段 3 webview 接） */
  getGeneration(): number { return this.generation }
  private isReplacingEntry(): boolean { return this.replacingEntry !== null }

  /** 仅供显式联调更新：先收完旧进程，再切换不可变产物；失败恢复旧入口。 */
  replaceDevelopmentEntry(entryPath: string, officeWorkerPath: string, signal?: AbortSignal): Promise<void> {
    if (this.replacingEntry) return this.replacingEntry
    const previous = this.opts
    const replacement = (async () => {
      // 让字段先发布，异步请求在退出与换代间不能穿入新任务。
      await Promise.resolve()
      await this.starting?.catch(() => {})
      await this.stop()
      if (signal?.aborted) throw new Error('插件已停止，取消联调更新')
      this.opts = { ...previous, entryPath, officeWorkerPath,
        env: { ...previous.env, COGENT_OFFICE_WORKER: officeWorkerPath } }
      try {
        await this.start()
        if (signal?.aborted) { await this.stop(); throw new Error('插件已停止，取消联调更新') }
      }
      catch (error) {
        await this.stop()
        this.opts = previous
        if (signal?.aborted) throw error
        await this.start()
        throw error
      }
    })()
    this.replacingEntry = replacement
    void replacement.finally(() => { if (this.replacingEntry === replacement) this.replacingEntry = null }).catch(() => {})
    return replacement
  }

  getHttpPort(): number | undefined {
    return this.httpPort
  }

  /**
   * HTTP 门票据签发（决定 23）：main 是血缘全权的签发起点（消费者正当性由 main
   * 判定），票据交给消费者去 /auth/exchange 兑换 scoped token —— token 不经
   * main 中转，main 也不持有 rootSecret（Host 进程内闭环）。
   */
  issueCapability(scope: TokenScope, constraints?: CapabilityConstraints): Promise<CapabilityIssueResult> {
    return this.request('capability.issue', { scope, ...(constraints !== undefined && { constraints }) })
  }

  /** 文档失效后的主壳清理不复用旧 IPC 调用身份；绑定原 Host 代次，不能撤销新进程的主体。 */
  async revokeCapability(subjectId: string, generation: number): Promise<{ revoked: boolean }> {
    if (generation !== this.generation || this.closed || this.shutdownPromise) return { revoked: false }
    return await this.send('capability.revoke', { subjectId })
  }

  /**
   * 启动引擎并完成握手。所有启动期失败（node 不在 PATH / 版本不足 / 进程秒退 /
   * 握手超时）都收敛为这一个 Promise 的 rejection，由调用方决定如何呈现。
   */
  start(): Promise<void> {
    if (this.opts.signal?.aborted) return Promise.reject(new Error('应用实例已停止'))
    if (this.starting) return this.starting
    if (!this.closed && !this.shutdownPromise) return Promise.resolve()
    const promise = this.startGeneration()
    this.starting = promise
    void promise.finally(() => { if (this.starting === promise) this.starting = null }).catch(() => {})
    return promise
  }

  private async startGeneration(): Promise<void> {
    this.assertActive()
    if (this.shutdownPromise) await this.shutdownPromise.catch(() => {})
    this.assertActive()
    if (this.termination) await this.termination.catch(() => {})
    this.assertActive()
    // 终止未确认退出时仍保留句柄；重试必须先结束旧进程，不能生成第二个 Host。
    if (this.closed && this.child !== null) await this.terminate(this.status.error)
    this.assertActive()
    if (!this.closed) return // start 是一次性语义，进行中/已启动时静默幂等
    const generation = ++this.generation
    this.credentialsTail = Promise.resolve()
    this.portsTail = Promise.resolve()
    this.portsInFlight = 0
    this.detachEndpointSync?.()
    this.detachEndpointSync = null
    this.endpointSyncId = null
    this.endpointSeq = 0
    this.shutdownPromise = null
    this.manualStop = false
    this.closed = false
    this.status = { state: 'starting', nodeVersion: null, error: null }

    // 信任边界：引擎是外部进程。spawn 失败、秒退、挂起都是常态错误。
    // nodeBin 来自 runtime.ts 三级链；仅当兜底到 execPath（= electron.exe）时
    // 补设 ELECTRON_RUN_AS_NODE=1，行为才与纯 Node 一致（无 Chromium、无窗口 API）。
    const asElectronNode = this.opts.nodeBin === process.execPath
    const child = spawn(this.opts.nodeBin, [this.opts.entryPath], {
      env: {
        ...process.env,
        ...this.opts.env,
        ...(asElectronNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
        ...(this.opts.enableHttpRpc ? { COGENT_HTTP_RPC: '1' } : {}),
        ...(this.opts.bundledSkillsDir !== undefined ? { COGENT_BUNDLED_SKILLS_DIR: this.opts.bundledSkillsDir } : {}),
        ...(this.opts.bundledPluginsDir !== undefined ? { COGENT_BUNDLED_PLUGINS_DIR: this.opts.bundledPluginsDir } : {}),
        ...(this.opts.runtimeResourcesDir !== undefined ? { COGENT_RUNTIME_RESOURCES_DIR: this.opts.runtimeResourcesDir } : {}),
        ...(this.opts.officeWorkerPath !== undefined ? { COGENT_OFFICE_WORKER: this.opts.officeWorkerPath } : {}),
        ...(this.opts.htmlRenderDir !== undefined ? { COGENT_HTML_RENDER_DIR: this.opts.htmlRenderDir } : {})
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true
    })
    this.child = child
    let startupStage = '尚未收到 Host 启动阶段日志'
    console.info(`[main] host starting (bin ${this.opts.nodeBin}, entry ${this.opts.entryPath})`)

    child.on('error', (error) => {
      if (this.child === child && this.generation === generation) void this.terminate(error.message)
    })
    child.once('exit', (code) => {
      if (this.child !== child || this.generation !== generation) return
      this.child = null
      this.close(this.manualStop ? null : `引擎进程意外退出（code ${code ?? 'unknown'}）`)
    })
    // stdio 配置为 pipe，Node 类型重载已把流标记为非空，无需断言
    const detachOut = splitLines(child.stdout, (line) => { if (this.ownsProcess(child, generation)) this.onLine(line) }, (bytes) => {
      if (this.ownsProcess(child, generation)) void this.terminate(`引擎输出帧超过上限（${bytes} 字节）`)
    }, this.opts.maxFrameBytes)
    const detachErr = splitLines(child.stderr, (line) => {
      if (!this.ownsProcess(child, generation)) return
      if (line.startsWith('[startup] ')) startupStage = line
      console.error('[host]', line)
    }, (bytes) => {
      if (this.ownsProcess(child, generation)) void this.terminate(`引擎诊断行超过上限（${bytes} 字节）`)
    }, STDERR_MAX_LINE_BYTES)
    child.once('exit', () => { detachOut(); detachErr() })
    // Host 先死再 write 会得到 EPIPE：write 回调只拒绝当次请求，流上的 error 事件没有监听就会炸主进程。
    child.stdin.on('error', (error) => {
      console.error('[main] host stdin error:', error.message)
      if (this.child === child && this.generation === generation) void this.terminate(`引擎标准输入不可写: ${error.message}`)
    })

    let snapshot
    let mcpSnapshot: McpCredentialSnapshot | undefined
    try {
      snapshot = this.opts.readCredentials?.() ?? this.opts.handshakeCredentials
      mcpSnapshot = this.opts.readMcpCredentials?.()
    }
    catch (error) { void this.terminate((error as Error).message); throw error }
    // 先挂监听再拍初始快照：启动期间新增/释放的端口会按 seq 排在 initialize 之后重放，不会丢失。
    const endpointSyncId = randomUUID()
    this.endpointSyncId = endpointSyncId
    this.endpointSeq = 0
    this.detachEndpointSync = onInternalEndpointsChanged((event) => {
      this.enqueueEndpointDelta(event.op, event.port, generation, child, endpointSyncId)
    })
    const initialPorts = listLocalInternalEndpoints()
    const handshake = withTimeout(
      this.send('initialize', {
        client: 'cogent-main',
        protocolVersion: PROTOCOL_VERSION,
        ...(snapshot ? { credentials: snapshot } : {}),
        ...(mcpSnapshot !== undefined && { mcpOAuthStates: mcpSnapshot.oauthStates }),
        ...(this.opts.imSession && { imSession: this.opts.imSession.state() }),
        ...(this.opts.im3BrowserAvailable && {
          im3BrowserAvailable: true,
          im3BrowserEnabled: this.opts.readIm3BrowserEnabled?.() === true
        }),
        internalEndpoints: { generationId: endpointSyncId, seq: 0, ports: initialPorts }
      }),
      this.opts.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS,
      () => `引擎握手超时（${this.opts.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS}ms）；最后阶段：${startupStage}`
    )
    this.initialized = handshake
    // 握手失败（超时/进程秒退/发回错误帧）必须收尾：杀子进程 + 拒绝在途请求 +
    // 落 failed 态。不清理的话超时路径会留下孤儿进程且 status 永卡 'starting'
    // （另一条对照路径：版本守卫失败在下方 catch 里已做同样收尾）
    let info
    try {
      info = await handshake
    } catch (error) {
      // stop() 默认落 'stopped'（正常关停语义），这里是失败路径：显式改写 failed
      // + 错误信息（与下方版本守卫失败路径的收尾姿势一致）
      if (this.generation !== generation || this.child !== child) throw error
      void this.terminate((error as Error).message)
      this.status = { state: 'failed', nodeVersion: null, error: (error as Error).message }
      throw error
    }

    try {
      ensureNodeVersion(info.node, MIN_NODE)
    } catch (error) {
      if (this.generation !== generation || this.child !== child) throw error
      void this.terminate((error as Error).message)
      this.status = { state: 'failed', nodeVersion: info.node, error: (error as Error).message }
      throw error
    }

    if (!this.ownsProcess(child, generation)) throw new Error('Host 启动已取消')
    // 初始化只负责快照；启动期间变更按登记顺序排在握手之后。
    try {
      let tail: Promise<void>
      do { tail = this.credentialsTail; await tail } while (tail !== this.credentialsTail)
      while (this.portsInFlight > 0) {
        const pTail = this.portsTail
        await pTail
      }
    } catch (error) {
      if (this.generation === generation && this.child === child) void this.terminate((error as Error).message)
      throw error
    }
    if (!this.ownsProcess(child, generation)) throw new Error('Host 启动已取消')
    this.status = { state: 'running', nodeVersion: info.node, error: null,
      ...(info.workspaceContextVersion === 1 && {
        workspaceContextVersion: 1,
        ...(info.browserControlVersion === 1 && { browserControlVersion: 1 as const, browserActions: info.browserActions, browserFeatures: info.browserFeatures }),
        workspaceReferenceSources: Array.isArray(info.workspaceReferenceSources)
          ? info.workspaceReferenceSources.filter(source => WORKSPACE_REFERENCE_SOURCES.includes(source)) : undefined
      }) }
    this.httpPort = info.httpPort
    console.info(`[main] host ready (node ${info.node}, bin ${this.opts.nodeBin})`)
  }

  private assertActive(): void {
    if (this.opts.signal?.aborted) throw new Error('应用实例已停止')
  }

  /** await 之后重新读取进程与关闭状态，不能沿用 await 之前的局部收窄。 */
  private ownsProcess(child: ChildProcess, generation: number): boolean {
    return this.child === child && this.generation === generation && !this.closed
  }

  /**
   * 类型化请求：method 名与载荷由 ProtocolMethods 约束，编译期即校验。
   * 仅握手场景需要超时（引擎可能起不来）；业务请求一律不设超时 —— LLM 循环
   * 以分钟计，超时会把慢变快错。
   */
  async request<M extends keyof ProtocolMethods>(method: M, params: ProtocolMethods[M]['params']): Promise<ProtocolMethods[M]['result']> {
    this.assertActive()
    if (this.replacingEntry) throw new Error('Host 正在应用联调更新，请完成后重试')
    const generation = this.generation
    const startup = this.starting
    const changes = this.credentialsTail
    const waitPorts = this.portsInFlight > 0 ? this.portsTail : null
    if (startup) await startup
    await changes
    if (waitPorts !== null) await waitPorts
    this.assertActive()
    if (generation !== this.generation || this.closed || this.shutdownPromise || this.isReplacingEntry()) throw new Error('host closed')
    this.opts.beforeSend?.()
    return this.send(method, params)
  }

  /** 原生确认绑定发起时的 Host，确认期间重启不能把旧授权交给新进程。 */
  async requestAtGeneration<M extends keyof ProtocolMethods>(method: M, params: ProtocolMethods[M]['params'], generation: number): Promise<ProtocolMethods[M]['result']> {
    if (generation !== this.generation) throw new Error('host generation changed')
    return await this.request(method, params)
  }

  /** 旧文档撤销导入的内部清理；不复用过期 IPC 身份，也不碰新一代 Host。 */
  async cleanupAttachmentImport(generation: number, value: { operationId?: string; attachmentId?: string; directory?: { id: string; draftId: string } }): Promise<void> {
    const current = (): boolean => generation === this.generation && !this.closed && !this.shutdownPromise
    if (!current()) return
    if (value.operationId !== undefined) await this.send('attachments.cancel', { id: value.operationId })
    if (!current()) return
    if (value.attachmentId !== undefined) await this.send('attachments.release', { id: value.attachmentId })
    if (!current()) return
    if (value.directory !== undefined) await this.send('attachments.releaseDirectory', value.directory)
  }

  /** 安全存储已提交后登记；离线只保存，下次启动现读，不让旧代队列越过进程身份。 */
  applyCredential(providerId: string, apiKey?: string, hostedSearch?: ModelCredential['hostedSearch']): Promise<void> {
    if (this.closed) return Promise.resolve()
    const generation = this.generation, child = this.child, initialized = this.initialized
    const operation = this.credentialsTail.catch(() => {}).then(async () => {
      await initialized
      if (this.child !== child || this.generation !== generation || this.closed) throw new Error('host closed')
      if (apiKey === undefined) await this.send('credentials.remove', { providerId })
      else await this.send('credentials.set', { providerId, apiKey, ...(hostedSearch && { hostedSearch }) })
    })
    this.credentialsTail = operation.catch(() => {})
    return operation.catch(cause => { throw new Error(`凭据已保存，应用到引擎失败: ${(cause as Error).message}`, { cause }) })
  }

  /** 与模型凭据共用启动交接队列，防止旧快照覆盖刚提交的 OAuth 状态。 */
  applyMcpCredentials(snapshot: McpCredentialSnapshot): Promise<void> {
    if (this.closed) return Promise.resolve()
    const generation = this.generation, child = this.child, initialized = this.initialized
    const operation = this.credentialsTail.catch(() => {}).then(async () => {
      await initialized
      if (this.child !== child || this.generation !== generation || this.closed) throw new Error('host closed')
      // 并发 OAuth 保存可能刚提交新状态；发送时现读单写者，仍保留登出的删除语义。
      const current = this.opts.readMcpCredentials?.() ?? snapshot
      await this.send('mcp.secrets.sync', { oauthStates: current.oauthStates })
    })
    this.credentialsTail = operation.catch(() => {})
    return operation.catch(cause => { throw new Error(`MCP 凭据已保存，应用到引擎失败: ${(cause as Error).message}`, { cause }) })
  }

  /** OAuth 保存确认可发生于握手期间，不等待握手本身，避免双向交接死锁。 */
  async confirmMcpPersistence(params: { requestId: string; error?: string }, generation: number): Promise<void> {
    if (generation !== this.generation || this.closed) throw new Error('host closed')
    await this.send('mcp.oauth.persistResult', params)
  }
  async confirmOfficePrint(params: OfficePrintResult, generation: number): Promise<void> {
    if (generation !== this.generation || this.closed) throw new Error('host closed')
    this.officePrintJobs.delete(params.requestId)
    await this.send('office.print.result', params)
  }
  /** 预览/测量回执绑定发起时的 Host：执行期间重启不能把旧结果交给新进程。 */
  async confirmHtmlPreview(params: HtmlPreviewResult, generation: number): Promise<void> {
    if (generation !== this.generation || this.closed) throw new Error('host closed')
    this.htmlRenderJobs.delete(params.requestId)
    await this.send('html.preview.result', params)
  }
  async confirmHtmlMeasure(params: HtmlMeasureResult, generation: number): Promise<void> {
    if (generation !== this.generation || this.closed) throw new Error('host closed')
    this.htmlRenderJobs.delete(params.requestId)
    await this.send('html.measure.result', params)
  }

  /** 归还签发失败的查看租约。原 IPC 文档可能已撤销，清理仍归签发它的 Host。 */
  async cleanupHtmlRenderLease(leaseId: string, generation: number): Promise<void> {
    if (generation !== this.generation || this.closed || this.shutdownPromise) return
    await this.send('htmlRenders.release', { leaseId })
  }

  updateImSession(snapshot: ImSessionState): void {
    if (!this.child || this.closed || this.shutdownPromise) return
    void this.send('im.session.state', snapshot).catch(() => console.error('[main] IM 会话状态交接失败'))
  }

  private enqueueEndpointDelta(
    op: InternalEndpointDeltaOp,
    port: number,
    generation: number,
    child: ChildProcess,
    syncId: string
  ): void {
    if (this.closed || this.child !== child || this.generation !== generation || this.endpointSyncId !== syncId) return
    const seq = ++this.endpointSeq
    const initialized = this.initialized
    this.portsInFlight++
    const operation = this.portsTail.catch(() => {}).then(async () => {
      await initialized
      if (!this.ownsProcess(child, generation) || this.endpointSyncId !== syncId) return
      await this.send('internal.endpoints.update', { generationId: syncId, seq, op, port })
    })
    this.portsTail = operation.catch((cause) => {
      if (this.ownsProcess(child, generation) && this.endpointSyncId === syncId) {
        console.error(`[main] 内部端口同步失败（${op} ${port}）:`, cause instanceof Error ? cause.message : String(cause))
      }
    }).finally(() => {
      if (this.endpointSyncId === syncId && this.portsInFlight > 0) this.portsInFlight--
    })
  }

  updateIm3BrowserEnabled(enabled: boolean): void {
    if (!this.child || this.closed || this.shutdownPromise) return
    void this.send('im3.browser.state', { enabled }).catch(() => console.error('[main] IM3 开关状态交接失败'))
  }

  private deliverImSession({ requestId, revision }: ImSessionRequest, generation: number): void {
    const child = this.child
    if (!child) return
    const canReply = (): boolean => this.ownsProcess(child, generation) && !this.shutdownPromise && !this.opts.signal?.aborted
    if (!canReply()) return
    let session: ImChatSession | null = null
    try {
      const value = this.opts.imSession?.read(revision)
      if (isImChatSession(value)) session = { baseUrl: value.baseUrl, accessToken: value.accessToken }
    } catch { console.error('[main] IM 会话读取失败') }
    if (!canReply()) return
    void this.send('im.session.result', { requestId, revision, session }).catch(() => console.error('[main] IM 会话交接失败'))
  }

  private send<M extends keyof ProtocolMethods>(
    method: M,
    params: ProtocolMethods[M]['params']
  ): Promise<ProtocolMethods[M]['result']> {
    const stdin = this.child?.stdin
    if (!stdin) {
      // 内部不变量：未启动就发请求是编程错误，fail-fast（docs/约定.md 防御边界政策）
      throw new Error(`host not running (state=${this.status.state})`)
    }
    const id = this.nextId++
    const frame: RpcRequest = { jsonrpc: '2.0', id, method, params }
    // 先序列化再登记 pending，避免同步序列化失败泄漏挂起记录。
    const serialized = JSON.stringify(frame) + '\n'
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject })
      try {
        stdin.write(serialized, error => {
          if (!error) return
          this.pending.delete(id)
          reject(error)
        })
      } catch (error) {
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  /** 停止引擎（窗口关闭/版本守卫失败时调用）；幂等。等到进程真正退出（含进程树兜底）才 resolve，退出前不丢孤儿。 */
  stop(): Promise<void> {
    if (this.termination) return this.termination
    if (this.shutdownPromise) return this.shutdownPromise
    if (this.closed) return this.child === null ? Promise.resolve() : this.terminate(this.status.error)
    const child = this.child, generation = this.generation
    this.shutdownPromise = (async () => {
      this.manualStop = true
      let shutdownError: unknown
      try { await withTimeout(this.send('host.shutdown', {}), 8_000, () => '引擎退出超时') }
      catch (error) {
        // 正常进程退出会拒绝尚未返回的 RPC；仍存活时的清理错误/超时必须交给退出与更新 owner。
        if (this.child === child && this.generation === generation) shutdownError = error
      }
      const failures: unknown[] = []
      if (shutdownError !== undefined) failures.push(shutdownError)
      try { if (this.child === child && this.generation === generation) await this.terminate(null) }
      catch (error) { failures.push(error) }
      if (failures.length === 1) throw failures[0]
      if (failures.length > 1) throw new AggregateError(failures, 'Host 业务清理和进程终止失败')
    })().catch(error => { this.shutdownPromise = null; throw error })
    return this.shutdownPromise
  }

  /** 启动失败时保留原始原因，让并发 IPC 请求的拒绝信息能指回握手故障；结束进程并等其退出。 */
  private terminate(error: string | null): Promise<void> {
    if (this.termination) return this.termination
    this.manualStop = error === null
    const child = this.child
    this.close(error)
    if (error !== null) this.status = { ...this.status, state: 'failed', error }
    if (child === null) return Promise.resolve()
    const ending = endProcess(child).finally(() => { if (this.termination === ending) this.termination = null })
    this.termination = ending
    void ending.catch(cause => {
      console.error('[main] host termination failed:', (cause as Error).message)
      this.status = { ...this.status, state: 'failed', error: error ?? (cause as Error).message }
    })
    return ending
  }

  /** 关停收尾：拒绝全部在途请求、落状态。幂等。 */
  private close(error: string | null): void {
    if (this.closed) return
    this.closed = true
    for (const requestId of this.officePrintJobs) this.officePrintSink?.({ jsonrpc: '2.0', method: 'office.print.cancel', params: { requestId } }, this.generation)
    this.officePrintJobs.clear()
    for (const [requestId, kind] of this.htmlRenderJobs) {
      this.htmlRenderSink?.(kind === 'preview'
        ? { jsonrpc: '2.0', method: 'html.preview.cancel', params: { requestId } }
        : { jsonrpc: '2.0', method: 'html.measure.cancel', params: { requestId } }, this.generation)
    }
    this.htmlRenderJobs.clear()
    this.detachEndpointSync?.()
    this.detachEndpointSync = null
    this.endpointSyncId = null
    this.httpPort = undefined
    for (const pending of this.pending.values()) {
      pending.reject(new Error(error ? `host closed: ${error}` : 'host closed'))
    }
    this.pending.clear()
    // 旧 fileId 与预览字节属于被关闭的 Host；主窗口应立即回收，正文仍可在新服务重新解析。
    if (this.eventSink !== null) {
      this.emitEvent({ jsonrpc: '2.0', method: 'files.invalidated', params: {} })
      this.emitEvent({ jsonrpc: '2.0', method: 'host.disconnected', params: { message: error ?? '引擎已断开，运行结果待确认' } })
    }
    this.status = {
      state: this.manualStop ? 'stopped' : 'failed',
      nodeVersion: this.status.nodeVersion,
      error
    }
  }

  /** 帧路由：引擎 → main 的一行 JSON。响应配对 pending，事件交 onEvent。 */
  private onLine(line: string): void {
    let frame: unknown
    try {
      frame = JSON.parse(line)
    } catch {
      // 信任边界：跨进程的另一端可能是旧构建/其他实现，畸形帧记日志即可，不中断
      console.error('[main] host sent invalid JSON line')
      return
    }

    if (isRpcEvent(frame)) {
      this.emitEvent(frame)
      return
    }

    if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) {
      console.error('[main] host sent invalid response frame')
      return
    }
    const id = (frame as { id?: unknown }).id
    if (typeof id === 'number' && this.pending.has(id)) {
      const pending = this.pending.get(id)!
      this.pending.delete(id)
      const response = frame as { error?: { message: string }; result?: unknown }
      if (response.error) pending.reject(new Error(response.error.message))
      else pending.resolve(response.result)
      return
    }
    console.error('[main] host sent response with unknown id, dropped')
  }
}

/** Node 版本守卫：解析 vX.Y.Z 并与下限逐段比较（>= 语义，恰好等于下限也放行）。 */
function ensureNodeVersion(actual: string, min: readonly [number, number, number]): void {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(actual)
  if (!match) throw new Error(`无法解析引擎 Node 版本: ${actual}`)
  const actualTuple = [Number(match[1]), Number(match[2]), Number(match[3])]
  const satisfied = isAtLeast(actualTuple, min)
  if (!satisfied) {
    throw new Error(
      `引擎 Node 版本过低：${actual}，要求 >= ${min.join('.')}（pi 的 engines 要求）。` +
        `可通过环境变量 COGENT_NODE_BIN 指定其他 Node。`
    )
  }
}

/** 逐段版本比较：找到第一处不同即分胜负；逐段相等 = 恰好等于下限，满足 >=。 */
function isAtLeast(actual: number[], min: readonly [number, number, number]): boolean {
  for (let i = 0; i < min.length; i++) {
    if (actual[i] !== min[i]) return actual[i] > min[i]
  }
  return true
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: () => string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message())), ms)
    })
  ]).finally(() => clearTimeout(timer))
}
