/** 桌面主入口：应用持有 Host 与存储锁，窗口可恢复/重建，真正退出统一等待资源收尾。 */
import { acquireStorageLease, closeStorageLease } from '../../node/storage-lease'
import { runShutdownSteps } from '../../node/shutdown'
import type { Server } from 'node:net'
import { storageRoot, migrateFromUserData } from './storage-root'
import { registerTrustedContents, checkCurrentCaller, guardSubframeNavigation } from './ipc/trusted'
import { release } from 'node:os'
import { join } from 'node:path'
import { app, BrowserWindow, shell } from 'electron'
import { getAppDisplayName } from '../../shared/brand'
import { rendererFontDirs, resolveExistingBundledSkillsDir, resolveExistingBundledPluginsDir, resolveExistingHtmlRenderDir, resolveExistingRuntimeResourcesDir, resolveExistingIconPath, resolveUnpackedMainEntry } from './app-paths'
import { McpAppsSandbox } from './sandbox-protocol'
import { HtmlRenderDisplay } from './html-render/display-protocol'
import { HtmlRenderExecutor } from './html-render/executor'
import { HtmlRenderFonts } from './html-render/fonts'
import { createHtmlRenderDisplay } from './ipc/html-render'
import { RuntimeToolchainManager, resolveHostToolchainEnv } from './toolchain-manager'
import { HostManager } from './host/manager'
import { clearMcpAccessFile, refreshMcpAccessFile, watchMcpAccessSettings } from './host/mcp-access'
import { resolveEngineNode } from './host/runtime'
import { CredentialStore } from './credentials/store'
import { McpCredentialStore } from './credentials/mcp-store'
import { registerMcpIpc } from './ipc/mcp'
import { registerIpc } from './ipc'
import { readSettingsFile } from './ipc/settings'
import { registerNotifyIpc, registerSoundScheme } from './notifications'
import { ensureTray, installCloseBehavior, registerCloseBehavior, restoreMainWindow, showWindowInFront } from './window-close'
import { hardenWebviewAttachment } from './webview-policy'
import { IPC } from '../../shared/ipc'
import { HTML_RENDER_SCHEME } from '../../protocol'
import { registerBrowserScheme } from './browser/local-preview'
import { installApplicationPermissionHandlers } from './app-permissions'
import { installDocumentProtocol, registerDocumentScheme } from './document-protocol'
import { registerStaticPrintScheme, StaticHtmlPrinter } from './office/static-print'

// app.commandLine.appendSwitch('disable-lcd-text')

// Chromium 后台组件更新默认访问 Google 域，国内/信创内网下握手被重置，
// 启动日志刷屏 ssl handshake failed（net_error -101）。本应用不走 Chrome
// Web Store 分发，组件更新无功能意义 —— 关掉静音（2026-11-13 dev 实测；
// 若残余 CT 日志等其他 Google 域请求再逐项补）。
app.commandLine.appendSwitch('disable-component-update')

// Windows 实测 GPU 栅格化使 SVG path 在 16–128px 下出现明显阶梯；
// 仅将栅格绘制交给 CPU，保留 GPU 合成。须在 ready 前应用，原理与证据见
// docs/技术笔记/SVG图标栅格化.md；硬件加速总开关关闭时仍由下方完整禁用。
if (process.platform === 'win32') {
  app.commandLine.appendSwitch('disable-gpu-rasterization')
}

// Chrome 硬件加速（设置页开关）：关掉可规避部分显卡/驱动导致的白屏、闪退、
// 渲染异常。disableHardwareAcceleration 只准在 app ready 前调 —— 启动期读档
// 消费，设置页改的是盘上值，重启后在此生效（「修改后需重启」即此）
const hardwareAcceleration = readSettingsFile().hardwareAcceleration !== false
if (!hardwareAcceleration) {
  app.disableHardwareAcceleration()
}

/** 仅 Windows 11 22H2+（build ≥ 22621）且开启硬件加速时启用系统 Acrylic 材质；
    Win10、macOS、Linux/国产信创及关闭硬件加速的环境自动降级为不透明实色渐变，避免底板透灰或合成异常。 */
function supportsAcrylicBackdrop(platform: NodeJS.Platform, osRelease: string, hwAccel: boolean): boolean {
  if (!hwAccel || platform !== 'win32') return false
  const [major = 0, , build = 0] = osRelease.split('.').map((part) => Number.parseInt(part, 10))
  return major > 10 || (major === 10 && build >= 22621)
}

const backdropSupported = supportsAcrylicBackdrop(process.platform, release(), hardwareAcceleration)

// cogent-sound:// 特权协议声明（registerSchemesAsPrivileged 只准 ready 前调）
registerSoundScheme()
registerBrowserScheme()
// MCP Apps 沙箱协议源（插件座 §5.3）：必须在 app ready 前声明特权
McpAppsSandbox.registerScheme()
// 对话内 HTML 可视化的展示协议源（cogent-html:）：同为 app ready 前声明特权
HtmlRenderDisplay.registerScheme()
registerDocumentScheme()
registerStaticPrintScheme()

let mainWindow: BrowserWindow | null = null
let host: HostManager | null = null
let stopMcpSettingsWatch: (() => void) | undefined

function createWindow(): void {
  const windowIcon = resolveExistingIconPath('window')
  const win = new BrowserWindow({
    width: 1120,
    height: 730,
    minWidth: 400,
    minHeight: 600,
    show: false,
    autoHideMenuBar: true,
    title: getAppDisplayName(),
    ...(windowIcon !== null ? { icon: windowIcon } : {}),
    // 无边框：系统标题栏去掉，由 renderer 自绘头部（拖拽区 + 窗口控制按钮，
    // 窗口控制走 ipc/window.ts；头部视觉按 UI 设计方针逐件重写）。
    frame: false,
    // 仅在支持系统材质的环境中垫 acrylic 材质，外壳底色带透明度时透出模糊桌面（renderer 侧见 globals.css 的 data-backdrop）。
    // 不设 transparent：Electron 对透明窗口强制关闭 thickFrame，系统圆角和阴影会消失；设了材质本身窗口就按半透明合成。
    ...(backdropSupported ? { backgroundMaterial: 'acrylic' as const } : {}),
    webPreferences: {
      // CJS preload 可在 sandbox 中运行；contextIsolation 始终保持开启，
      // renderer 只能通过 preload 暴露的窄接口访问主进程。
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
      // 关 Chromium 后台节流（2026-11-11）：默认开时窗口失焦/被遮挡（用户正盯
      // 控制台窗口看时间线）setInterval 被节流到分钟级 —— 「工作中」计时器冻在
      // 挂载值不动，而 spinner 是合成器动画照转，观感即"计时器卡死"。VS Code
      // 同款做法；桌面 Agent 客户端的流式 UI（计时/自动吸底）必须常活。
      backgroundThrottling: false,
      additionalArguments: backdropSupported ? ['--cogent-backdrop=1'] : [],
      preload: join(import.meta.dirname, '../preload/index.cjs')
    }
  })
  mainWindow = win

  registerTrustedContents(win.webContents, 'main')

  // 首帧就绪才显示（避免白屏），同时把窗口提到前台 —— show 被 Windows 前台锁
  // 降级时窗口会藏在其他窗口下面，细节见 window-close.ts 的 showWindowInFront
  win.on('ready-to-show', () => showWindowInFront(win))

  // 最大化状态变化推给 renderer：自绘 header 的最大化/还原图标需要跟随切换
  const sendWindowState = (): void => {
    if (!win.isDestroyed()) {
      win.webContents.send(IPC.windowState, win.isMaximized())
    }
  }
  win.on('maximize', sendWindowState)
  win.on('unmaximize', sendWindowState)

  // 外部链接交给系统浏览器打开
  win.webContents.setWindowOpenHandler(({ url }) => {
    let target: URL
    try { target = new URL(url) } catch { return { action: 'deny' } }
    if (target.protocol === 'http:' || target.protocol === 'https:') {
      void shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  // DevTools：F12 切换（Electron 不内建此键；Ctrl+Shift+I 是 Chromium 内建键）。
  // 显式 openDevTools({ mode: 'detach' }) 而非 toggleDevTools()：后者无参数，
  // 会沿用 Chromium 默认的右停靠（吃掉应用窗口宽度）——这里始终开成独立窗口
  win.webContents.on('before-input-event', (_event, input) => {
    if (input.type !== 'keyDown' || input.key !== 'F12') return
    if (win.isDestroyed()) return
    const wc = win.webContents
    if (wc.isDevToolsOpened()) {
      wc.closeDevTools()
    } else {
      wc.openDevTools({ mode: 'detach' })
    }
  })

  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
  })

  // 「关闭窗口时」分流（quit 放行 / minimize 藏到托盘 / ask 推 renderer 弹窗）
  installCloseBehavior(win)

  const rendererFile = join(import.meta.dirname, '../renderer/index.html')
  const devRendererUrl = process.env.ELECTRON_RENDERER_URL
  installApplicationPermissionHandlers(win.webContents.session, () => mainWindow?.webContents ?? null)

  if (devRendererUrl) {
    void win.loadURL(devRendererUrl)
  } else {
    void win.loadFile(rendererFile)
  }
}

// 单例锁：第二实例不启壳，只把已有窗口呼到前台（minimize 档窗口藏在托盘
// 也能恢复）—— 双实例会争 ~/.cogent 的设置/会话文件与引擎子进程。拿不到锁
// 就尽快退出，主启动链全部收进 else 分支不跑
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  let shellLease: Server | undefined
  let quitting = false
  const isQuitting = (): boolean => quitting
  let quitReady = false
  let quitTask: Promise<void> | undefined
  app.on('second-instance', restoreMainWindow)

  // 入口 fire-and-forget（void 标记）：whenReady 之后的失败都在各自边界内处理
  void app.whenReady().then(async () => {
    if (quitting) return
    shellLease = await acquireStorageLease(storageRoot(), 'shell')
    if (isQuitting()) { await closeStorageLease(shellLease); return }
    // 凭据存取（safeStorage）：可用性探测失败不再只落 console —— 记入 store 的
    // startupError，经 credentials:status 暴露给设置页呈现（同损坏降级一条通道）。
    // 降级链路细节见 credentials/store.ts 文件头：损坏/DPAPI 不匹配都不炸启动。
    const credentialStore = new CredentialStore()
    const mcpCredentialStore = new McpCredentialStore()
    try {
      credentialStore.assertAvailable()
    } catch (error) {
      credentialStore.noteStartupError((error as Error).message)
      console.error('[main] credential store unavailable:', error)
    }
    migrateFromUserData('custom-providers.json', app.getPath('userData'))
    migrateFromUserData('settings.json', app.getPath('userData'))

    // 引擎代理：握手时把宿主持久化的 key 灌进引擎内存表（凭据降级时这里是空表，
    // 引擎按"无 key"启动 —— 用户重输 key 后经 credentials:set 即时推送）
    const engineNodeBin = resolveEngineNode()
    const bundledSkillsDir = resolveExistingBundledSkillsDir() ?? undefined
    const bundledPluginsDir = resolveExistingBundledPluginsDir() ?? undefined
    // 随包图表库（对话内 HTML 可视化）：目录交给 Host，按清单核验后内联进页面
    const htmlRenderDir = resolveExistingHtmlRenderDir() ?? undefined
    // 托管工具链（插件座 §6.3）：随包资源根交给 Host 投影；清单损坏只记诊断不阻塞启动
    const runtimeResourcesDir = resolveExistingRuntimeResourcesDir()
    const runtimeToolchain = new RuntimeToolchainManager(storageRoot(), runtimeResourcesDir)
    // Host完成真实字节校验后才回收旧区；仅manifest可读不能证明新工具链可用。
    const officeWorkerPath = resolveUnpackedMainEntry('office-worker.js')
    const toolchainEnv = resolveHostToolchainEnv(runtimeResourcesDir, officeWorkerPath, runtimeToolchain.activeRoot)
    host = new HostManager({
      entryPath: resolveUnpackedMainEntry('host.js'),
      handshakeTimeoutMs: 60_000,
      nodeBin: engineNodeBin,
      // 壳侧进程环境追加工具链定位（HostManager 的 env 展开在 process.env 之上）
      env: { ...toolchainEnv, COGENT_DESKTOP_USER_DATA: app.getPath('userData') },
      beforeSend: checkCurrentCaller,
      readCredentials: () => credentialStore.readAll(),
      readMcpCredentials: () => mcpCredentialStore.readAll(),
      ...(bundledSkillsDir !== undefined && { bundledSkillsDir }),
      ...(bundledPluginsDir !== undefined && { bundledPluginsDir }),
      ...(htmlRenderDir !== undefined && { htmlRenderDir }),
      // HTTP 门默认开（阶段 3a 起：webview 页面消费者需要；loopback + 恒鉴权）
      enableHttpRpc: true
    })
    // MCP Apps 沙箱：实例登记 + 协议源；资源只经 Main 向 Host 读取
    const engineHost: HostManager = host
    const staticPrinter = new StaticHtmlPrinter()
    engineHost.setOfficePrintSink((event, generation) => {
      if (event.method === 'office.print.cancel') { staticPrinter.cancel(event.params.requestId); return }
      void staticPrinter.print(event.params).then(
        pdfBase64 => engineHost.confirmOfficePrint({ requestId: event.params.requestId, pdfBase64 }, generation),
        error => engineHost.confirmOfficePrint({ requestId: event.params.requestId, error: String(error).slice(0, 2000) }, generation)
      ).catch(error => console.error('[office] 打印确认失败:', error instanceof Error ? error.message : String(error)))
    })
    app.once('before-quit', () => staticPrinter.dispose())
    const mcpAppsSandbox = new McpAppsSandbox((params) => engineHost.request('mcpApps.readResource', params))
    mcpAppsSandbox.install()
    // 对话内 HTML 可视化：受控字体与渲染端同源，展示与隐藏预览执行器共用这一份字节
    const htmlRenderFonts = new HtmlRenderFonts(rendererFontDirs())
    // 展示授权 + cogent-html: 协议源；子 frame 只能装载仍然有效的授权页面
    const htmlRenderDisplay = createHtmlRenderDisplay(engineHost, htmlRenderFonts)
    htmlRenderDisplay.install()
    guardSubframeNavigation(HTML_RENDER_SCHEME, (navigation) => htmlRenderDisplay.allows(navigation.url) && htmlRenderDisplay.navigationAllowed(navigation))
    // 隐藏预览执行器：Host 的预览与多宽测量请求都交它；Host 断开时 HostManager 逐个撤销，退出时整体收回
    const htmlRenderExecutor = new HtmlRenderExecutor(engineHost, htmlRenderFonts)
    engineHost.setHtmlRenderSink((event, generation) => htmlRenderExecutor.handle(event, generation))
    app.once('before-quit', () => { htmlRenderExecutor.dispose(); htmlRenderDisplay.dispose() })
    installDocumentProtocol()
    registerIpc({ host, getWindow: () => mainWindow, mcpApps: mcpAppsSandbox, htmlRender: htmlRenderDisplay }, credentialStore)
    registerCloseBehavior({ getWindow: () => mainWindow, createWindow })
    registerMcpIpc(host, mcpCredentialStore)
  // 通知域（toast 展示 / 声音文件管理 / cogent-sound 协议 handle）
  registerNotifyIpc({ getWindow: () => mainWindow })

    // webview 附加硬化（决定 30）：在任何窗口创建前挂上（will-attach-webview 按事件
    // 拦截，createWindow 之后才挂就有绕过窗口期）
    hardenWebviewAttachment()

    // 壳与引擎解耦：引擎起不来（缺 Node / 版本不符）不阻塞窗口，状态经 app:status
    // 暴露给 UI 呈现（preload.getStatus）。fire-and-forget 是刻意为之（void 标记）。
    const startedHost = host
    const hostStartPromise = startedHost.start().then(
      // bin 来源一并打出：三级链是否吃到自带 node，dev 一眼可判（不再靠版本号倒推）
      () => {
        console.log(
          `[main] host ready (node ${startedHost.getStatus().nodeVersion}, bin ${engineNodeBin})`
        )
        // 对外 MCP 凭据刷新（阶段 5a）：Host 起来才知道端口；内部再判
        // settings.externalMcp.enabled，未启用时只做遗留文件清除
        stopMcpSettingsWatch?.()
        stopMcpSettingsWatch = watchMcpAccessSettings(startedHost)
        void refreshMcpAccessFile(startedHost)
      },
      (error: unknown) => console.error('[main] host start failed:', error)
    )

    createWindow()

    // 打包产物隔离冒烟钩子：验证 Host 就绪、renderer 挂载且 preload IPC 可通后触发标准关窗退出
    if (process.env.COGENT_SMOKE_EXIT_ON_READY === '1' && mainWindow !== null) {
      const smokeWin = mainWindow
      void Promise.all([
        hostStartPromise,
        new Promise<void>((resolveLoad) => {
          if (!smokeWin.webContents.isLoadingMainFrame()) resolveLoad()
          else smokeWin.webContents.once('did-finish-load', () => resolveLoad())
        })
      ])
        .then(async () => {
          const sessions: unknown = await smokeWin.webContents.executeJavaScript(
            'window.cogent.engineRequest("session.list", {})'
          )
          if (!Array.isArray(sessions)) throw new Error('preload session.list 未返回数组')
          console.log(`[smoke] preload ok (sessions=${sessions.length})`)
          smokeWin.close()
        })
        .catch((error: unknown) => {
          console.error('[smoke] failed:', error)
          app.exit(1)
        })
    }

    // 托盘常驻（不限 minimize 档）：应用开着就可见可退出 —— minimize 档更是
    // 窗口藏起来的唯一找回入口；幂等，重复调用无害
    ensureTray()

    app.on('activate', restoreMainWindow)
  }).catch((error: unknown) => { console.error('[main] 启动失败:', error); app.exit(1) })

  app.on('before-quit', event => {
    if (quitReady) return
    event.preventDefault()
    if (quitTask !== undefined) return
    quitting = true
    quitTask = (async () => {
      try {
        await runShutdownSteps([
          { name: 'Host', close: async () => { await host?.stop() } },
          { name: '对外 MCP 凭据', close: () => { stopMcpSettingsWatch?.(); clearMcpAccessFile() } }
        ])
        if (shellLease !== undefined) await closeStorageLease(shellLease)
      } catch (error) { console.error('[main] 退出清理失败:', error) }
      finally { quitReady = true; app.quit() }
    })()
  })
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
    // macOS 开发态允许暂时没有窗口；Host 与应用同寿命，activate 重建后仍可用。
    // 真正退出（含 closeBehavior=quit）统一由 before-quit 关闭 Host。
  })
}
