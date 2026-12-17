/**
 * MCP Apps 沙箱（docs/模块/MCPApps.md；docs/计划/插件座实现.md §5.3）：`cogent-sandbox://shell-<sandboxId>/`
 * 独立 origin + 官方双 iframe 沙箱。与 webview-policy.ts 的 demo.html / `window.cogentHost` 彻底隔离（决定 30）。
 *
 * 拓扑：
 *   [Renderer McpAppTab] ──postMessage──▶ [外层 iframe：代理壳 cogent-sandbox://shell-<id>/index.html（allow-scripts allow-same-origin，自有可信内容）]
 *                                           └─ <iframe sandbox="allow-scripts" srcdoc=APP_HTML>（不可信，opaque origin）
 *   页面 JSON-RPC（ui/initialize、tools/call、resources/read、ui/update-model-context…）经代理壳原样中继到 renderer，
 *   renderer 经专属 IPC（handleTrusted）转 Main → Host McpAppsOwner；Main 持有 token / generation，renderer 与沙箱拿不到。
 *
 * 宿主策略（显式与规范解耦）：严格 CSP、单资源 8 MiB / HTML 16 MiB、MIME 白名单、无 preload/Node。
 * 协议挂在 defaultSession；app-permissions.ts 仅放行可信主窗口主文档的最小权限，iframe 无额外 allow 委托且原生权限默认拒绝。
 * `ui://` 资源只经 Main 向 Host `mcpApps.readResource` 读取（Renderer 不直拿源配置）。
 * 相对资源引用：代理壳注入 `<base href=".../ui/">`，`/ui/<path>` 按实例资源 host 映射回 `ui://<host>/<path>`。
 */
import { protocol, session } from 'electron'
import { desktopInstance, instanceDisposer } from './application/context'
import { MCP_APPS_SANDBOX_SCHEME, MCP_APP_HTML_MAX_BYTES, MCP_APP_RESOURCE_MAX_BYTES, isAllowedMcpAppMimeType } from '../../protocol'
import type { McpAppsPrepareResult, McpAppResourceCsp } from '../../protocol'

export const SANDBOX_SCHEME = MCP_APPS_SANDBOX_SCHEME

export interface SandboxInstance {
  resourceCsp?: McpAppResourceCsp
  instanceId: string
  windowId: number
  docGen: number
  generation: number
  sandboxId: string
  token: string
  serverName: string
  resourceUri: string
  /** 资源 host（ui://<host>/…），相对资源引用按它映射 */
  resourceHost: string
  sessionId: string
  initialHtml: string
  resources: Map<string, { body: Buffer; mime: string }>
}

/** 严格 CSP：禁止任意外联；app HTML 单文件自包含（允许内联脚本/样式与 blob: worker）；wasm-unsafe-eval 仅资源显式声明时放行 */
export function sandboxCsp(allowWasm: boolean, policy?: McpAppResourceCsp): string {
  const resources = (policy?.resourceDomains ?? []).join(' ')
  const connections = (policy?.connectDomains ?? []).join(' ')
  return [
    "default-src 'none'",
    `script-src 'self' 'unsafe-inline' ${allowWasm ? "'wasm-unsafe-eval' " : ''}${resources}`,
    `style-src 'self' 'unsafe-inline' ${resources}`,
    `img-src 'self' data: blob: ${resources}`,
    `font-src 'self' data: ${resources}`,
    `connect-src 'self' ${connections}`,
    "worker-src 'self' blob:",
    "frame-src 'none'",
    "child-src 'none'",
    "form-action 'none'",
    "base-uri 'self'",
    "object-src 'none'"
  ].join('; ')
}

/** 代理壳自己的固定 CSP：只允许壳的内联脚本/样式、同源取 app.html 与同源 srcdoc iframe，
 *  并为继承它的 srcdoc 保留本地 data:/blob: 媒体与图片能力，不继承 App 声明的外部资源域。 */
export function shellCsp(): string {
  return [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' data: blob:",
    "worker-src 'self' blob:",
    "connect-src 'self'",
    "frame-src 'self' about:",
    "child-src 'self' about:",
    "form-action 'none'",
    // 壳需要注入同源 <base> 指向本实例 /ui/；禁止 base 会让 srcdoc 里的相对资源全部退回 about:srcdoc。
    "base-uri 'self'",
    "object-src 'none'"
  ].join('; ')
}

/** 代理壳：自取初始 HTML、注入 CSP/base 后以 srcdoc 装载内层沙箱；中继 parent ↔ app 的 JSON-RPC */
export function proxyShellHtml(csp: string): string {
  const metaCsp = csp.replaceAll('"', '&quot;')
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${shellCsp()}"><title>MCP App</title>
<style>html,body{margin:0;height:100%;background:transparent}iframe{border:0;width:100%;height:100%;display:block}</style></head>
<body><iframe id="app" sandbox="allow-scripts" allow="" referrerpolicy="no-referrer"></iframe>
<script>
(function(){
  var csp = ${JSON.stringify(metaCsp)};
  var base = location.href.replace(/index\\.html$/, 'ui/');
  var app = document.getElementById('app');
  var hostOrigin = null;
  var started = false;
  var loadApp;
  window.addEventListener('message', function(event){
    var data = event.data;
    if (!data || typeof data !== 'object') return;
    if (event.source === window.parent && data.type === 'cogent-mcp-start') {
      hostOrigin = event.origin;
      if (!started) { started = true; loadApp(); }
      return;
    }
    if (data.jsonrpc !== '2.0') return;
    if (event.source === window.parent) { if (hostOrigin === null) hostOrigin = event.origin; if (event.origin !== hostOrigin) return; app.contentWindow.postMessage(data, '*'); return; }
    if (event.source === app.contentWindow && hostOrigin !== null) window.parent.postMessage(data, '*');
  });
  loadApp = function(){ fetch(location.href.replace(/index\\.html$/, 'app.html')).then(function(r){ return r.text(); }).then(function(html){
    var meta = '<meta http-equiv="Content-Security-Policy" content="' + csp + '"><base href="' + base + '">';
    // 先构造可信 head；不在不可信 HTML 中用正则寻找插入点（注释/脚本里也可有 head）。
    var injected = '<!doctype html><html><head>' + meta + '</head><body>' + html + '</body></html>';
    app.srcdoc = injected;
  }).catch(function(){ app.srcdoc = '<!doctype html><html><body><p style="font:13px sans-serif;color:#b91c1c">MCP App 资源加载失败</p></body></html>'; }); }; 
})();
</script></body></html>`
}

/** 向 Host 读取 ui:// 资源的唯一通道（Main → stdio → Host；沙箱与 renderer 都不直连 Host） */
export type ResourceReader = (params: { instanceId: string; token: string; generation: number; uri: string }) => Promise<{ contents: Array<{ uri: string; mimeType?: string; text?: string; blob?: string }> }>

export class McpAppsSandbox {
  private readonly instances = new Map<string, SandboxInstance>()
  private installed = false

  constructor(private readonly readResource: ResourceReader) {}

  /** 必须在 app ready 前调用（registerSchemesAsPrivileged 只准 ready 前调） */
  static registerScheme(): void {
    protocol.registerSchemesAsPrivileged([{ scheme: SANDBOX_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }])
  }

  install(extraRoute?: (request: Request) => Promise<Response> | undefined): void {
    if (this.installed) return
    this.installed = true
    const partition = desktopInstance()?.uiSession ?? session.defaultSession
    partition.protocol.handle(SANDBOX_SCHEME, (request) => extraRoute?.(request) ?? this.respond(request))
    instanceDisposer(() => { partition.protocol.unhandle(SANDBOX_SCHEME); this.instances.clear() })
  }

  /** 登记实例（IPC mcpApps:prepare 成功后）：Main 独占 token；renderer 只拿 sandboxUrl */
  register(result: McpAppsPrepareResult & { windowId: number; docGen: number; sessionId: string; resourceUri: string; serverName: string }): string {
    const host = new URL(result.resourceUri).hostname
    this.instances.set(result.sandboxId, {
      instanceId: result.instanceId, windowId: result.windowId, docGen: result.docGen, generation: result.generation,
      sandboxId: result.sandboxId, token: result.token, serverName: result.serverName, resourceUri: result.resourceUri,
      resourceHost: host, sessionId: result.sessionId, initialHtml: result.html, resources: new Map(),
      ...(result.resourceCsp !== undefined && { resourceCsp: result.resourceCsp })
    })
    return `${SANDBOX_SCHEME}://shell-${result.sandboxId}/index.html`
  }

  get(sandboxIdOrInstanceId: string): SandboxInstance | undefined {
    return this.instances.get(sandboxIdOrInstanceId) ?? [...this.instances.values()].find((instance) => instance.instanceId === sandboxIdOrInstanceId)
  }

  update(instanceId: string, patch: Partial<Pick<SandboxInstance, 'generation' | 'sessionId' | 'docGen'>>): void {
    const instance = this.get(instanceId)
    if (instance !== undefined) Object.assign(instance, patch)
  }

  revoke(instanceId: string): void {
    for (const [key, instance] of this.instances) if (instance.instanceId === instanceId) this.instances.delete(key)
  }

  /** 窗口重载 / 关闭：撤销该窗口全部实例（Host 侧由 renderer 的 close 或 Host 的 closed 事件收口） */
  revokeWindow(windowId: number): string[] {
    const revoked: string[] = []
    for (const [key, instance] of this.instances) if (instance.windowId === windowId) { this.instances.delete(key); revoked.push(instance.instanceId) }
    return revoked
  }

  private async loadResource(instance: SandboxInstance, uri: string): Promise<{ body: Buffer; mime: string } | Response> {
    const cached = instance.resources.get(uri)
    if (cached !== undefined) return cached
    try {
      const result = await this.readResource({ instanceId: instance.instanceId, token: instance.token, generation: instance.generation, uri })
      const item = result.contents.find((c) => c.uri === uri) ?? result.contents.at(0)
      if (item === undefined) return new Response(null, { status: 404 })
      const body = item.text !== undefined ? Buffer.from(item.text, 'utf8') : Buffer.from(item.blob ?? '', 'base64')
      const isEntry = uri === instance.resourceUri
      const mime = item.mimeType ?? (item.text !== undefined ? 'text/plain' : undefined)
      if (mime === undefined || !isAllowedMcpAppMimeType(mime)) return new Response(null, { status: 415 })
      if (body.byteLength > (isEntry ? MCP_APP_HTML_MAX_BYTES : MCP_APP_RESOURCE_MAX_BYTES)) return new Response(null, { status: 413 })
      const entry = { body, mime }
      while ([...instance.resources.values()].reduce((total, resource) => total + resource.body.byteLength, 0) + body.byteLength > 32 * 1024 * 1024 && instance.resources.size > 0) instance.resources.delete(instance.resources.keys().next().value!)
      instance.resources.set(uri, entry)
      return entry
    } catch { return new Response(null, { status: 502 }) }
  }

  private async respond(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 })
    const match = /^shell-([a-z0-9]+)$/.exec(url.hostname)
    const instance = match === null ? undefined : this.instances.get(match[1])
    const headers: Record<string, string> = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' }
    if (instance === undefined) return new Response(null, { status: 403, headers })
    const csp = sandboxCsp(instance.resourceCsp?.allowWasm === true, instance.resourceCsp)
    if (url.pathname === '/index.html') return new Response(request.method === 'HEAD' ? null : proxyShellHtml(csp), { headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': shellCsp() } })
    // 初始 HTML 只给代理壳 fetch().text() 后注入 CSP 再以 srcdoc 装载；直接导航到这里只能得到纯文本，不能当 HTML 解析。
    if (url.pathname === '/app.html') return new Response(request.method === 'HEAD' ? null : instance.initialHtml, { headers: { ...headers, 'Content-Type': 'text/plain; profile=mcp-app', 'Content-Security-Policy': "default-src 'none'" } })
    // 两种资源入口都必须落回本实例的 ui://<resourceHost>/…：协议相对写法（/ui///other/x）与 file:/http: 目标不得借本实例读取。
    const resourceHost = new URL(instance.resourceUri).hostname
    const owned = (candidate: string): boolean => { try { const parsed = new URL(candidate); return parsed.protocol === 'ui:' && parsed.hostname === resourceHost } catch { return false } }
    let uri: string | undefined
    if (url.pathname === '/resource') {
      const raw = url.searchParams.get('uri')
      if (raw === null || !owned(raw)) return new Response(null, { status: 400, headers })
      uri = raw
    } else if (url.pathname.startsWith('/ui/')) {
      // 相对资源引用：/ui/<path> → ui://<host>/<path>
      const resolved = new URL(url.pathname.slice(4), new URL('.', instance.resourceUri))
      if (resolved.protocol !== 'ui:' || resolved.hostname !== resourceHost) return new Response(null, { status: 400, headers })
      uri = resolved.href
    }
    if (uri === undefined) return new Response(null, { status: 404, headers })
    const loaded = await this.loadResource(instance, uri)
    if (loaded instanceof Response) return loaded
    const isHtml = loaded.mime.toLowerCase().includes('html')
    // HTML 资源与初始 HTML 同等对待：只作数据交付，直接导航不能在本实例 origin 下解析执行。
    if (isHtml) return new Response(request.method === 'HEAD' ? null : new Uint8Array(loaded.body), { headers: { ...headers, 'Content-Type': 'text/plain; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; form-action 'none'; base-uri 'none'" } })
    const extra: Record<string, string> = { 'Content-Type': loaded.mime, 'Content-Security-Policy': "default-src 'none'" }
    // 仅内层 opaque srcdoc 的资源请求需要 CORS；代理入口和 HTML 保持同源读取。
    if (request.headers.get('origin') === 'null') { extra['Access-Control-Allow-Origin'] = 'null'; extra.Vary = 'Origin' }
    return new Response(request.method === 'HEAD' ? null : new Uint8Array(loaded.body), { headers: { ...headers, ...extra } })
  }

  dispose(): void {
    this.instances.clear()
  }
}
