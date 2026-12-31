/** 原生联网运行时注册表：独立管理抓取提供方与搜索提供方，互不阻塞。 */
import { HttpFetchProvider } from './fetch-http'
import { DeepSeekSearchProvider } from './search-deepseek'
import {
  type WebCallContext,
  type WebFetchProvider,
  type WebFetchRequest,
  type WebFetchResponse,
  type WebReadinessContext,
  type WebSearchProvider,
  type WebSearchRequest,
  type WebSearchResponse
} from './types'

export class WebRuntime {
  private readonly fetchProviders: WebFetchProvider[] = []
  private readonly searchProviders: WebSearchProvider[] = []

  constructor(
    fetchProviders: readonly WebFetchProvider[] = [new HttpFetchProvider()],
    searchProviders: readonly WebSearchProvider[] = [new DeepSeekSearchProvider()]
  ) {
    for (const provider of fetchProviders) this.registerFetch(provider)
    for (const provider of searchProviders) this.registerSearch(provider)
  }

  registerFetch(provider: WebFetchProvider): void {
    this.fetchProviders.push(provider)
  }

  registerSearch(provider: WebSearchProvider): void {
    this.searchProviders.push(provider)
  }

  /** 按注册序选出首个就绪的抓取提供方；只读同步状态，不发网络探测请求。 */
  selectFetch(ctx: WebReadinessContext): WebFetchProvider | undefined {
    return this.fetchProviders.find((provider) => provider.ready(ctx))
  }

  canFetch(ctx: WebReadinessContext): boolean {
    return this.selectFetch(ctx) !== undefined
  }

  /** 按注册序选出首个就绪的搜索提供方；未就绪不影响独立抓取。 */
  selectSearch(ctx: WebReadinessContext): WebSearchProvider | undefined {
    return this.searchProviders.find((provider) => provider.ready(ctx))
  }

  canSearch(ctx: WebReadinessContext): boolean {
    return this.selectSearch(ctx) !== undefined
  }

  async fetch(input: WebFetchRequest, readiness: WebReadinessContext, call: WebCallContext, signal: AbortSignal): Promise<WebFetchResponse> {
    const provider = this.selectFetch(readiness)
    if (provider === undefined || !call.isAuthorized()) {
      return {
        ok: false,
        provider: 'none',
        finalUrl: input.url.slice(0, 2_048),
        status: 'blocked',
        reason: readiness.envDisabled
          ? '原生联网已被启动环境强制关闭'
          : !readiness.nativeWebEnabled
            ? '原生联网总开关已关闭'
            : readiness.callerKind === 'restricted'
              ? '当前调用来源无权使用原生网页读取'
              : readiness.desktopMode && !readiness.portSnapshotReady
                ? '正在等待主进程内部端口保护快照，暂不可抓取网页'
                : '当前没有可用的网页抓取提供方'
      }
    }
    return await provider.fetch(input, call, signal)
  }

  async search(input: WebSearchRequest, readiness: WebReadinessContext, call: WebCallContext, signal: AbortSignal): Promise<WebSearchResponse> {
    const provider = this.selectSearch(readiness)
    if (provider === undefined || !call.isAuthorized()) {
      return {
        ok: false,
        provider: 'none',
        status: 'blocked',
        sources: [],
        truncated: false,
        reason: readiness.envDisabled
          ? '原生联网已被启动环境强制关闭'
          : !readiness.nativeWebEnabled
            ? '原生联网总开关已关闭'
            : readiness.callerKind === 'restricted'
              ? '当前调用来源无权使用原生联网搜索'
              : readiness.desktopMode && !readiness.portSnapshotReady
                ? '正在等待主进程内部端口保护快照，暂不可联网搜索'
                : '当前模型通道未启用可用的托管搜索'
      }
    }
    return await provider.search(input, readiness, call, signal)
  }
}
