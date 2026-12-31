/** 原生联网运行时注册表：M0 只装配本机匿名抓取，M1a 起并列挂入搜索提供方。 */
import { HttpFetchProvider } from './fetch-http'
import {
  type WebCallContext,
  type WebFetchProvider,
  type WebFetchRequest,
  type WebFetchResponse,
  type WebReadinessContext
} from './types'

export class WebRuntime {
  private readonly fetchProviders: WebFetchProvider[] = []

  constructor(providers: readonly WebFetchProvider[] = [new HttpFetchProvider()]) {
    for (const provider of providers) this.registerFetch(provider)
  }

  registerFetch(provider: WebFetchProvider): void {
    this.fetchProviders.push(provider)
  }

  /** 按注册序选出首个就绪的抓取提供方；只读同步状态，不发网络探测请求。 */
  selectFetch(ctx: WebReadinessContext): WebFetchProvider | undefined {
    return this.fetchProviders.find((provider) => provider.ready(ctx))
  }

  canFetch(ctx: WebReadinessContext): boolean {
    return this.selectFetch(ctx) !== undefined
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
}
