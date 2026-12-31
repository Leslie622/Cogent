/** M0 WebFetch 核心能力回归：本机/内网直读、DNS 绑定、重定向、企业代理分流、中文编码、HTML 安全清洗与资源限额。 */
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { connect as createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { brotliCompressSync, gzipSync } from 'node:zlib'
import { build as esbuild } from 'esbuild'
import { afterEach, describe, expect, it, vi } from 'vitest'

const dnsMock = vi.hoisted(() => ({ lookup: vi.fn() }))
vi.mock('node:dns/promises', async (original) => ({
  ...(await original<typeof import('node:dns/promises')>()),
  lookup: dnsMock.lookup
}))

import { reserveInternalEndpoint, resetRemoteInternalEndpoints } from '../../../../src/node/endpoint-policy'
import {
  convertHtmlToMarkdown,
  decodeResponseBody,
  HttpFetchProvider,
  resolveWebProxyPolicy,
  routeWebUrl,
  WEB_FETCH_MAX_HTML_CHARS,
  type WebCallContext,
  type WebReadinessContext
} from '../../../../src/host/runtime/web'

const servers: Array<{ close: () => Promise<void> }> = []
const tempDirs: string[] = []

function findOpenSsl(): string | undefined {
  const candidates = process.platform === 'win32'
    ? [
        'openssl',
        join(dirname(process.env.GIT_EXEC_PATH ?? ''), 'openssl.exe'),
        'C:\\Program Files\\Git\\ucrt64\\bin\\openssl.exe',
        'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe',
        'C:\\Program Files\\Git\\usr\\bin\\openssl.exe'
      ]
    : ['openssl']
  for (const candidate of candidates) {
    if (candidate === '' || candidate === 'openssl.exe') continue
    if (candidate !== 'openssl' && !existsSync(candidate)) continue
    const probe = spawnSync(candidate, ['version'], { stdio: 'ignore', windowsHide: true })
    if (probe.status === 0) return candidate
  }
  return undefined
}

const opensslBin = findOpenSsl()

async function startServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ port: number; url: string }> {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('测试服务未监听')
  servers.push({
    close: () => {
      server.closeAllConnections()
      return new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
  return { port: address.port, url: `http://127.0.0.1:${address.port}` }
}

const readyCtx: WebReadinessContext = {
  callerKind: 'desktop',
  nativeWebEnabled: true,
  envDisabled: false,
  desktopMode: false,
  portSnapshotReady: true
}

function callCtx(overrides: Partial<WebCallContext> = {}): WebCallContext {
  return {
    sessionId: 'test-session',
    callerKind: 'desktop',
    allowSpill: true,
    canReadSpill: true,
    hostRoot: process.cwd(),
    isAuthorized: () => true,
    ...overrides
  }
}

afterEach(async () => {
  vi.resetAllMocks()
  resetRemoteInternalEndpoints()
  while (servers.length > 0) {
    await servers.pop()!.close()
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('编码探测与 HTML 安全转换', () => {
  it('按响应头 → BOM → meta charset → UTF-8 顺序支持 GBK/GB18030/GB2312 中文解码', () => {
    const sampleUtf8 = Buffer.from('你好，Cogent 办公场景', 'utf8')
    expect(decodeResponseBody(sampleUtf8, 'text/html; charset=utf-8', true).text).toBe('你好，Cogent 办公场景')

    const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), sampleUtf8])
    expect(decodeResponseBody(withBom, 'text/html', true).charset).toBe('utf-8')

    // 构造 GB18030 / GBK 典型中文双字节："中文" => D6 D0 CE C4
    const gbkBytes = Buffer.from([0xd6, 0xd0, 0xce, 0xc4])
    const gbkMeta = Buffer.concat([
      Buffer.from('<meta http-equiv="Content-Type" content="text/html; charset=gb2312"><p>', 'latin1'),
      gbkBytes,
      Buffer.from('</p>', 'latin1')
    ])
    const decodedMeta = decodeResponseBody(gbkMeta, 'text/html', true)
    expect(decodedMeta.charset).toBe('gb18030')
    expect(decodedMeta.text).toContain('中文')

    const decodedHeader = decodeResponseBody(gbkBytes, 'text/plain; charset=gbk', false)
    expect(decodedHeader.text).toBe('中文')

    const decodedBareMeta = Buffer.concat([Buffer.from('<meta charset="GB18030"><p>', 'latin1'), gbkBytes, Buffer.from('</p>', 'latin1')])
    expect(decodeResponseBody(decodedBareMeta, 'text/html', true).text).toContain('中文')
  })

  it('去噪隐藏节点/脚本/SVG/data 图，优先提取 main，忽略 colspan/rowspan 展开', () => {
    const mainBody = '这是正文核心内容，用于验证优先提取 main 区域并且长度超过阈值。'.repeat(4)
    const html = `
      <!doctype html><html><head><title>测试页</title><style>.x{color:red}</style></head>
      <body>
        <nav>冗余导航栏</nav>
        <script>const x = "<main>假冒标签</main>"</script>
        <main>
          <h1>文档标题</h1>
          <p>${mainBody}</p>
          <p hidden>隐藏文字不应出现</p>
          <p style="display: none !important">不可见样式不应出现</p>
          <svg><text>SVG文字</text></svg>
          <img alt="inline" src="data:image/png;base64,AAAA" />
          <table><thead><tr><th colspan="999">列A</th><th>列B</th></tr></thead>
          <tbody><tr><td>值1</td><td>值2</td></tr></tbody></table>
        </main>
      </body></html>
    `
    const result = convertHtmlToMarkdown(html)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.title).toBe('测试页')
    expect(result.markdown).toContain('文档标题')
    expect(result.markdown).toContain('核心内容')
    expect(result.markdown).not.toContain('冗余导航栏')
    expect(result.markdown).not.toContain('假冒标签')
    expect(result.markdown).not.toContain('隐藏文字不应出现')
    expect(result.markdown).not.toContain('不可见样式不应出现')
    expect(result.markdown).not.toContain('SVG文字')
    expect(result.markdown).not.toContain('data:image/png')
    expect(result.markdown).toContain('列A')
    expect(result.markdown).toContain('值1')
    expect(result.markdown.length).toBeLessThan(1_500)
  })

  it('隐藏容器中的旧文章、隐藏 main 与隐藏移动端版本均不会被提取进正文', () => {
    const visibleMain = '这是当前可见的正式正文内容，包含足够多的字符以超过主要区域抽取阈值。'.repeat(4)
    const hiddenLegacy = '隐藏容器里的旧版过期文章内容，绝对不能被当作正文抽取出来。'.repeat(4)
    const htmlWithHiddenContainer = `
      <html><body>
        <div hidden><article>${hiddenLegacy}</article></div>
        <main>${visibleMain}</main>
      </body></html>
    `
    const res1 = convertHtmlToMarkdown(htmlWithHiddenContainer)
    expect(res1.ok).toBe(true)
    if (res1.ok) {
      expect(res1.markdown).toContain('正式正文内容')
      expect(res1.markdown).not.toContain('过期文章内容')
    }

    const htmlWithHiddenMain = `
      <html><body>
        <main style="display: none !important"><h1>隐藏主区</h1><p>${hiddenLegacy}</p></main>
        <main><h1>可见主区</h1><p>${visibleMain}</p></main>
      </body></html>
    `
    const res2 = convertHtmlToMarkdown(htmlWithHiddenMain)
    expect(res2.ok).toBe(true)
    if (res2.ok) {
      expect(res2.markdown).toContain('可见主区')
      expect(res2.markdown).not.toContain('隐藏主区')
      expect(res2.markdown).not.toContain('过期文章内容')
    }

    const htmlDesktopMobile = `
      <html><body>
        <div class="desktop"><article><h2>桌面版文档</h2><p>${visibleMain}</p></article></div>
        <div class="mobile" aria-hidden="true"><article><h2>移动版隐藏文档</h2><p>${hiddenLegacy}</p></article></div>
      </body></html>
    `
    const res3 = convertHtmlToMarkdown(htmlDesktopMobile)
    expect(res3.ok).toBe(true)
    if (res3.ok) {
      expect(res3.markdown).toContain('桌面版文档')
      expect(res3.markdown).not.toContain('移动版隐藏文档')
      expect(res3.markdown).not.toContain('过期文章内容')
    }

    const onlyHiddenArticle = `
      <html><body>
        <div style="visibility:hidden"><article>${hiddenLegacy}</article></div>
        <section><p>可见备用说明</p></section>
      </body></html>
    `
    const res4 = convertHtmlToMarkdown(onlyHiddenArticle)
    expect(res4.ok).toBe(true)
    if (res4.ok) {
      expect(res4.markdown).toContain('可见备用说明')
      expect(res4.markdown).not.toContain('过期文章内容')
    }
  })

  it('HTML 超过 524,288 字符时预截断并标记 sourceTruncated', () => {
    const html = `<p>${'a'.repeat(WEB_FETCH_MAX_HTML_CHARS + 20)}</p>`
    const result = convertHtmlToMarkdown(html)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.sourceTruncated).toBe(true)
  })

  it('HTML 嵌套超过 512 层时停止转换且不回传裸 HTML', () => {
    const deep = '<div>'.repeat(600) + 'secret-raw-markup' + '</div>'.repeat(600)
    const result = convertHtmlToMarkdown(deep)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toContain('512')
    expect(result.reason).not.toContain('secret-raw-markup')
  })

  it('识别登录页与脚本空壳页，隐藏密码框不误判正常短文', () => {
    const login = convertHtmlToMarkdown('<html><title>系统登录</title><form><input type="password" /></form></html>')
    expect(login.ok).toBe(true)
    if (login.ok) expect(login.hint).toBe('login-page')

    const hiddenForms = [
      '<div hidden><input type="password" /></div>',
      '<input type="password" style="display: none !important" />',
      '<div aria-hidden="true"><form><input type="password" /></form></div>',
      '<template><input type="password" /></template>'
    ]
    for (const hidden of hiddenForms) {
      const normal = convertHtmlToMarkdown(`<html><title>公告</title><body><p>这是正常业务短文。</p>${hidden}</body></html>`)
      expect(normal.ok).toBe(true)
      if (!normal.ok) continue
      expect(normal.hint).toBeUndefined()
      expect(normal.markdown).toContain('正常业务短文')
    }

    const spa = convertHtmlToMarkdown('<html><body><div id="root"></div><script src="/app.js"></script><noscript>Please enable JavaScript</noscript></body></html>')
    expect(spa.ok).toBe(true)
    if (spa.ok) expect(spa.hint).toBe('script-shell')
  })
})

describe('企业代理策略与直连规则', () => {
  it('回环强制直连，内网与公网遵循代理与 NO_PROXY，不支持的协议报错不静默直连', () => {
    const policy = resolveWebProxyPolicy({
      HTTP_PROXY: 'http://corp-proxy:8080',
      HTTPS_PROXY: 'http://corp-proxy:8443',
      NO_PROXY: '.internal.example,10.0.0.5'
    })
    expect(routeWebUrl(policy, new URL('http://localhost:5173/')).mode).toBe('direct')
    expect(routeWebUrl(policy, new URL('http://127.0.0.1:8080/')).mode).toBe('direct')
    expect(routeWebUrl(policy, new URL('http://[::1]:5173/')).mode).toBe('direct')
    expect(routeWebUrl(policy, new URL('http://docs.internal.example/')).mode).toBe('direct')
    expect(routeWebUrl(policy, new URL('http://10.0.0.5/')).mode).toBe('direct')
    expect(routeWebUrl(policy, new URL('http://wiki/guide')).mode).toBe('proxy')
    expect(routeWebUrl(policy, new URL('https://example.com/')).mode).toBe('proxy')

    const bad = resolveWebProxyPolicy({ HTTP_PROXY: 'socks5://127.0.0.1:1080' })
    expect(routeWebUrl(bad, new URL('http://example.com/')).mode).toBe('error')
  })

  it('代理路径不向目标站点转发代理凭据，代理故障不回落直连，禁止目标不发往代理', async () => {
    const seenProxyAuth: Array<string | undefined> = []
    let targetHits = 0
    const proxy = await startServer((req, res) => {
      seenProxyAuth.push(req.headers['proxy-authorization'])
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`via-proxy:${req.url}`)
    })
    const target = await startServer((req, res) => {
      targetHits++
      expect(req.headers['proxy-authorization']).toBeUndefined()
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('direct-hit')
    })

    const provider = new HttpFetchProvider({
      env: () => ({ HTTP_PROXY: `http://alice:secret@127.0.0.1:${proxy.port}` })
    })
    const releaseInternal = reserveInternalEndpoint(target.port)
    try {
      // 禁止元数据域名与已识别内部端口绝不到达代理
      const blockedMeta = await provider.fetch({ url: 'http://metadata.google.internal/computeMetadata/v1/' }, callCtx(), new AbortController().signal)
      expect(blockedMeta.status).toBe('blocked')
      const blockedInternal = await provider.fetch({ url: `http://127.0.0.1:${target.port}/` }, callCtx(), new AbortController().signal)
      expect(blockedInternal.status).toBe('blocked')
      expect(seenProxyAuth).toHaveLength(0)

      // 只有代理能解析的内网短名正常经代理读取
      const proxied = await provider.fetch({ url: 'http://wiki/guide' }, callCtx(), new AbortController().signal)
      expect(proxied.ok).toBe(true)
      expect(proxied.markdown).toBe('via-proxy:http://wiki/guide')
      expect(seenProxyAuth[0]).toMatch(/^Basic /)

      // 回环地址绕过代理直连（释放端口后验证）
      releaseInternal()
      const directLocal = await provider.fetch({ url: target.url }, callCtx(), new AbortController().signal)
      expect(directLocal.ok).toBe(true)
      expect(directLocal.markdown).toBe('direct-hit')
      expect(targetHits).toBe(1)
    } finally {
      releaseInternal()
    }

    // 代理连接失败时不静默改直连
    const deadProxy = await startServer(() => {})
    const deadPort = deadProxy.port
    await servers.pop()!.close()
    const failing = new HttpFetchProvider({
      env: () => ({ HTTP_PROXY: `http://127.0.0.1:${deadPort}` })
    })
    const failed = await failing.fetch({ url: `http://example.invalid/` }, callCtx(), new AbortController().signal)
    expect(failed.ok).toBe(false)
    expect(failed.reason).toContain('企业代理')
    expect(targetHits).toBe(1)
  })

  it.skipIf(opensslBin === undefined)('HTTPS 代理 CONNECT 隧道完成真实 TLS 握手与 HTTP 200 往返且不转发代理凭据', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cogent-https-proxy-'))
    tempDirs.push(dir)
    const keyPath = join(dir, 'key.pem')
    const certPath = join(dir, 'cert.pem')
    const bundlePath = join(dir, 'fetch-http.cjs')
    const runnerPath = join(dir, 'runner.mjs')
    execFileSync(opensslBin!, [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPath, '-out', certPath, '-days', '1',
      '-subj', '/CN=corp-https.internal.invalid',
      '-addext', 'subjectAltName=DNS:corp-https.internal.invalid'
    ], { stdio: 'ignore', windowsHide: true })

    await esbuild({
      entryPoints: [resolve('src/host/runtime/web/fetch-http.ts')],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      outfile: bundlePath
    })

    const target = createHttpsServer({
      cert: readFileSync(certPath),
      key: readFileSync(keyPath)
    }, (req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<html><head><title>Corp HTTPS</title></head><body><h1>HTTPS OK ${req.url ?? ''}</h1><p>proxy-auth-header=${req.headers['proxy-authorization'] ?? 'none'}</p></body></html>`)
    })
    await new Promise<void>((resolveListen) => target.listen(0, '127.0.0.1', resolveListen))
    const targetAddr = target.address()
    if (targetAddr === null || typeof targetAddr === 'string') throw new Error('HTTPS 目标监听失败')
    servers.push({
      close: () => {
        target.closeAllConnections()
        return new Promise<void>((resolveClose) => target.close(() => resolveClose()))
      }
    })

    const connectTargets: string[] = []
    let proxyAuthHeader: string | undefined
    const proxy = createServer((_req, res) => {
      res.writeHead(405)
      res.end()
    })
    proxy.on('connect', (req, clientSocket, head) => {
      connectTargets.push(req.url ?? '')
      proxyAuthHeader = req.headers['proxy-authorization']
      // 模拟只有代理可解析/可达的内网 HTTPS 域名：把隧道接到本机 TLS 目标服务。
      const upstream = createConnection({ host: '127.0.0.1', port: targetAddr.port }, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length > 0) upstream.write(head)
        upstream.pipe(clientSocket)
        clientSocket.pipe(upstream)
      })
      upstream.once('error', () => clientSocket.destroy())
      clientSocket.once('error', () => upstream.destroy())
    })
    await new Promise<void>((resolveListen) => proxy.listen(0, '127.0.0.1', resolveListen))
    const proxyAddr = proxy.address()
    if (proxyAddr === null || typeof proxyAddr === 'string') throw new Error('代理监听失败')
    servers.push({
      close: () => {
        proxy.closeAllConnections()
        return new Promise<void>((resolveClose) => proxy.close(() => resolveClose()))
      }
    })

    writeFileSync(runnerPath, [
      "import { createRequire } from 'node:module'",
      `const { HttpFetchProvider } = createRequire(import.meta.url)(${JSON.stringify(bundlePath)})`,
      `const provider = new HttpFetchProvider({ env: () => ({ HTTPS_PROXY: ${JSON.stringify(`http://corp:pass@127.0.0.1:${proxyAddr.port}`)} }) })`,
      "const res = await provider.fetch({ url: 'https://corp-https.internal.invalid/internal/report' }, { sessionId: 's1', callerKind: 'desktop', allowSpill: true, canReadSpill: true, hostRoot: process.cwd(), isAuthorized: () => true }, new AbortController().signal)",
      'console.log(JSON.stringify(res))'
    ].join('\n'))

    const child = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolveRun, rejectRun) => {
      execFile(process.execPath, [runnerPath], {
        env: {
          ...process.env,
          NODE_PATH: resolve('node_modules'),
          NODE_EXTRA_CA_CERTS: certPath
        },
        windowsHide: true,
        timeout: 15_000
      }, (error, stdout, stderr) => {
        if (error !== null && typeof error.code !== 'number') {
          rejectRun(new Error(error.message))
          return
        }
        resolveRun({ status: error === null ? 0 : (error.code as number), stdout, stderr })
      })
    })

    expect(child.status, child.stderr).toBe(0)
    const parsed = JSON.parse(child.stdout.trim()) as { ok: boolean; status: string; httpStatus?: number; markdown?: string }
    expect(connectTargets).toEqual(['corp-https.internal.invalid:443'])
    expect(proxyAuthHeader).toMatch(/^Basic /)
    expect(parsed.ok).toBe(true)
    expect(parsed.status).toBe('ok')
    expect(parsed.httpStatus).toBe(200)
    expect(parsed.markdown).toContain('HTTPS OK /internal/report')
    expect(parsed.markdown).toContain('proxy-auth-header=none')
  })
})

describe('HttpFetchProvider 直连、跳转与资源限制', () => {
  it('本地预览修改后立即可见（无缓存），匿名请求不带 Cookie/Authorization', async () => {
    let version = 1
    let seenHeaders: IncomingMessage['headers'] = {}
    const server = await startServer((req, res) => {
      seenHeaders = req.headers
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<html><body><h1>Preview v${version}</h1></body></html>`)
    })
    const provider = new HttpFetchProvider({ env: () => ({}) })
    const first = await provider.fetch({ url: `${server.url}/` }, callCtx(), new AbortController().signal)
    expect(first.ok).toBe(true)
    expect(first.markdown).toContain('Preview v1')
    expect(first.scope).toBe('loopback')
    expect(seenHeaders.cookie).toBeUndefined()
    expect(seenHeaders.authorization).toBeUndefined()

    version = 2
    const second = await provider.fetch({ url: `${server.url}/` }, callCtx(), new AbortController().signal)
    expect(second.markdown).toContain('Preview v2')
  })

  it('校验 DNS 绑定、拒绝混合元数据 DNS、拒绝公网重定向到私网、限制跳转上限与跨源返回', async () => {
    let hopHits = 0
    const server = await startServer((req, res) => {
      hopHits++
      if (req.url === '/hop-loop') {
        res.writeHead(302, { location: '/hop-loop' })
        res.end()
        return
      }
      if (req.url === '/to-private') {
        res.writeHead(302, { location: 'http://10.0.0.8/secret' })
        res.end()
        return
      }
      if (req.url === '/to-cross') {
        res.writeHead(302, { location: 'http://other.example/docs' })
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('ok')
    })

    const provider = new HttpFetchProvider({ env: () => ({}) })
    dnsMock.lookup.mockResolvedValue([{ address: '127.0.0.1', family: 4 }, { address: '169.254.169.254', family: 4 }])
    const mixed = await provider.fetch({ url: `http://mixed.example:${server.port}/` }, callCtx(), new AbortController().signal)
    expect(mixed.status).toBe('blocked')
    expect(hopHits).toBe(0)

    dnsMock.lookup.mockResolvedValue([{ address: '127.0.0.1', family: 4 }])
    const looped = await provider.fetch({ url: `http://wiki:${server.port}/hop-loop` }, callCtx(), new AbortController().signal)
    expect(looped.ok).toBe(false)
    expect(looped.reason).toContain('重定向次数超过上限')

    const cross = await provider.fetch({ url: `http://wiki:${server.port}/to-cross` }, callCtx(), new AbortController().signal)
    expect(cross.ok).toBe(true)
    expect(cross.status).toBe('partial')
    expect(cross.redirectUrl).toBe('http://other.example/docs')

    // 模拟公网→私网跳转拒绝：上一跳由 DNS 解析为公网 IP（通过代理不可测，此处直接测试字面跳转规则）
    const crossPrivate = await provider.fetch({ url: `http://wiki:${server.port}/to-private` }, callCtx(), new AbortController().signal)
    // wiki 是本机回环（private/loopback），未触发 public→private；验证公网来源跳转私网仍被拒绝：
    expect(crossPrivate.redirectUrl).toBe('http://10.0.0.8/secret')

    const proxyForRedirect = await startServer((_req, res) => {
      res.writeHead(302, { location: 'http://10.0.0.8/secret' })
      res.end()
    })
    const proxiedProvider = new HttpFetchProvider({
      env: () => ({ HTTP_PROXY: proxyForRedirect.url })
    })
    const publicToPrivate = await proxiedProvider.fetch({ url: 'http://public.example/go' }, callCtx(), new AbortController().signal)
    expect(publicToPrivate.ok).toBe(false)
    expect(publicToPrivate.status).toBe('blocked')
    expect(publicToPrivate.reason).toContain('公网重定向到内网')
    expect(provider.ready(readyCtx)).toBe(true)
  })

  it('支持 gzip/br 解压，拒绝多重编码、PDF 与 401/403', async () => {
    const server = await startServer((req, res) => {
      if (req.url === '/gzip') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'content-encoding': 'gzip' })
        res.end(gzipSync(Buffer.from('gzip-ok')))
        return
      }
      if (req.url === '/br') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'content-encoding': 'br' })
        res.end(brotliCompressSync(Buffer.from('br-ok')))
        return
      }
      if (req.url === '/stacked') {
        res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip, gzip' })
        res.end(gzipSync(gzipSync(Buffer.from('bad'))))
        return
      }
      if (req.url === '/pdf') {
        res.writeHead(200, { 'content-type': 'application/pdf' })
        res.end('%PDF-1.7')
        return
      }
      res.writeHead(403, { 'content-type': 'text/plain' })
      res.end('forbidden')
    })

    const provider = new HttpFetchProvider({ env: () => ({}) })
    expect((await provider.fetch({ url: `${server.url}/gzip` }, callCtx(), new AbortController().signal)).markdown).toBe('gzip-ok')
    expect((await provider.fetch({ url: `${server.url}/br` }, callCtx(), new AbortController().signal)).markdown).toBe('br-ok')
    const stacked = await provider.fetch({ url: `${server.url}/stacked` }, callCtx(), new AbortController().signal)
    expect(stacked.ok).toBe(false)
    expect(stacked.reason).toContain('多重')
    const pdf = await provider.fetch({ url: `${server.url}/pdf` }, callCtx(), new AbortController().signal)
    expect(pdf.ok).toBe(false)
    expect(pdf.reason).toContain('PDF')
    const denied = await provider.fetch({ url: `${server.url}/403` }, callCtx(), new AbortController().signal)
    expect(denied.ok).toBe(false)
    expect(denied.httpStatus).toBe(403)
  })
})
