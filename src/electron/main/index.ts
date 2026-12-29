import { createApplicationRuntime } from './application/runtime'
import { StandaloneImSession } from './application/im-session'
import { registerTrustedContents } from './ipc/trusted'
import { resolveExistingIconPath } from './app-paths'
import { registerApplicationSchemes } from './application/schemes'
/** 桌面主入口：应用持有 Host 与存储锁，窗口可恢复/重建，真正退出统一等待资源收尾。 */
import { acquireStorageLease, closeStorageLease } from '../../node/storage-lease'
import { runShutdownSteps } from '../../node/shutdown'
import type { Server } from 'node:net'
import { storageRoot, migrateFromUserData } from './storage-root'
import { release } from 'node:os'
import { join } from 'node:path'
import { app, BrowserWindow, dialog, shell } from 'electron'
import { getAppDisplayName } from '../../shared/brand'
import { readSettingsFile } from './ipc/settings'
import { ensureTray, installCloseBehavior, registerCloseBehavior, restoreMainWindow, showWindowInFront } from './window-close'
import { GPU_COMPOSITING_TIMING, appGpuCompositingSource, awaitGpuCompositing, isAcrylicCandidate, supportsAcrylicBackdrop } from './window-backdrop'
import { IPC } from '../../shared/ipc'
import { matchesShortcut } from '../../shared/shortcuts'
import { installApplicationPermissionHandlers } from './app-permissions'

// app.commandLine.appendSwitch('disable-lcd-text')

// Chromium 后台组件更新默认访问 Google 域，国内/信创内网下握手被重置，
// 启动日志刷屏 ssl handshake failed（net_error -101）。本应用不走 Chrome
// Web Store 分发，组件更新无功能意义 —— 关掉静音（2026-11-13 dev 实测；
// 若残余 CT 日志等其他 Google 域请求再逐项补）。
app.commandLine.appendSwitch('disable-component-update')

// Windows 实测 GPU 栅格化使 SVG path 在 16–128px 下出现明显阶梯；
// 仅将栅格绘制交给 CPU，保留 GPU 合成。须在 ready 前应用，原理与证据见
// docs/技术笔记/呈现与调研/SVG图标栅格化.md；硬件加速总开关关闭时仍由下方完整禁用。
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

/** 仅 Windows 11 22H2+（build ≥ 22621）且开启硬件加速时具备垫系统 Acrylic 材质的前置条件；
    Win10、macOS、Linux/国产信创及关闭硬件加速的环境自动降级为不透明实色渐变，避免底板透灰或合成异常。
    是否真的垫材质还看 GPU 合成是否启用：无显卡的虚拟机上开关虽开、Chromium 仍是软件合成，
    该状态 ready 后才可信，建主窗前才定（见 window-backdrop.ts）。 */
const acrylicEnvironment = { platform: process.platform, osRelease: release(), hardwareAcceleration }
const acrylicCandidate = isAcrylicCandidate(acrylicEnvironment)
let backdropSupported = false

registerApplicationSchemes()

let mainWindow: BrowserWindow | null = null
let applicationRuntime: ReturnType<typeof createApplicationRuntime> | undefined
let appQuitting = false

// 主进程兜底诊断：记录未捕获异常、未处理拒绝与子进程异常退出，避免静默死亡。
process.on('uncaughtException', error => {
  console.error('[main] uncaughtException:', error)
})
process.on('unhandledRejection', reason => {
  console.error('[main] unhandledRejection:', reason)
})
app.on('child-process-gone', (_event, details) => {
  console.error('[main] child-process-gone:', details.type, details.reason, details.exitCode)
})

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
      additionalArguments: ['--cogent-main-document', ...(backdropSupported ? ['--cogent-backdrop=1'] : [])],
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
    if (input.type !== 'keyDown') return
    const shortcutCandidate = input.control || input.meta || input.alt || /^f(?:[1-9]|1[0-9]|2[0-4])$/i.test(input.key)
    const overrides = shortcutCandidate ? readSettingsFile().shortcuts : undefined
    if (!matchesShortcut('devtools.toggle', { key: input.key, ctrlKey: input.control, metaKey: input.meta, shiftKey: input.shift, altKey: input.alt }, overrides)) return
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

  // 独立版主窗自身不含 WebRTC 业务，收紧非代理 UDP 策略降低内联可视化 iframe 的 ICE 暴露面。
  win.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')

  // 渲染进程异常退出时给出恢复选项，避免窗口长期停在白屏。
  win.webContents.on('render-process-gone', (_event, details) => {
    if (appQuitting || win.isDestroyed() || details.reason === 'clean-exit') return
    console.error('[main] mainWindow render-process-gone:', details.reason, details.exitCode)
    void dialog.showMessageBox(win, {
      type: 'error',
      title: getAppDisplayName(),
      message: `界面进程意外退出（${details.reason}）`,
      buttons: ['重新加载', '关闭窗口'],
      defaultId: 0,
      cancelId: 1
    }).then(result => {
      if (win.isDestroyed()) return
      if (result.response === 0) win.webContents.reload()
      else win.close()
    }).catch(() => {})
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
  const imSession = new StandaloneImSession()
  let shellLease: Server | undefined
  let quitting = false
  const isQuitting = (): boolean => quitting
  let quitReady = false
  let smokeFailed = false
  let quitTask: Promise<void> | undefined
  app.on('second-instance', restoreMainWindow)

  // 入口 fire-and-forget（void 标记）：whenReady 之后的失败都在各自边界内处理
  void app.whenReady().then(async () => {
    if (quitting) return
    // GPU 合成状态要等 GPU 进程就绪才可信：ready 后立刻开始等，与存储锁、凭据和 Host 启动并行，
    // 到建主窗前才取结果；前置条件已不满足的环境不发起等待
    const gpuCompositing = acrylicCandidate ? awaitGpuCompositing(appGpuCompositingSource(app), GPU_COMPOSITING_TIMING) : undefined
    shellLease = await acquireStorageLease(storageRoot(), 'shell')
    if (isQuitting()) { await closeStorageLease(shellLease); return }
    // 凭据存取（safeStorage）：可用性探测失败不再只落 console —— 记入 store 的
    // startupError，经 credentials:status 暴露给设置页呈现（同损坏降级一条通道）。
    // 降级链路细节见 credentials/store.ts 文件头：损坏/DPAPI 不匹配都不炸启动。
    migrateFromUserData('custom-providers.json', app.getPath('userData'))
    migrateFromUserData('settings.json', app.getPath('userData'))
    applicationRuntime = createApplicationRuntime({ getWindow: () => mainWindow, imSession })
    const hostStartPromise = applicationRuntime.start()
    void hostStartPromise.catch((error: unknown) => console.error('[main] host start failed:', error))

    // 系统材质在窗口创建时定死，等可信的 GPU 合成状态后再建主窗（Host 已在启动，不被此等待阻塞）；
    // 等待期间已开始退出则不再建窗，Host 与存储锁由 before-quit 收尾
    backdropSupported = supportsAcrylicBackdrop({ ...acrylicEnvironment, gpuCompositing: await gpuCompositing })
    if (isQuitting()) return
    // 材质判定结束后才开放恢复建窗，且登记与首窗创建之间不再 await；
    // 否则 GPU 等待期间的 second-instance 会提前建窗，启动链随后又创建第二扇主窗。
    registerCloseBehavior({ getWindow: () => mainWindow, createWindow })
    createWindow()

    // 隔离冒烟等待 renderer 完成首轮加载，避免关窗撤销 Host 时仍有初始化请求发出。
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
          const sessions: unknown = await smokeWin.webContents.executeJavaScript(`(async () => {
            await new Promise(resolve => {
              const check = () => {
                const home = document.querySelector('[data-home-split]')
                if (!home || home.closest('[inert]')) return
                observer.disconnect()
                resolve()
              }
              const observer = new MutationObserver(check)
              observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['inert'] })
              check()
            })
            return window.cogent.engineRequest('session.list', {})
          })()`)
          if (!Array.isArray(sessions)) throw new Error('preload session.list 未返回数组')
          console.log(`[smoke] preload ok (sessions=${sessions.length})`)
          smokeWin.close()
        })
        .catch((error: unknown) => {
          console.error('[smoke] failed:', error)
          smokeFailed = true
          app.quit()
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
    appQuitting = true
    applicationRuntime?.revoke()
    quitTask = (async () => {
      try {
        await runShutdownSteps([
          { name: '独立 IM 会话', close: () => imSession.dispose() },
          { name: '桌面业务', close: async () => { await applicationRuntime?.dispose() } }
        ])
        if (shellLease !== undefined) await closeStorageLease(shellLease)
      } catch (error) { console.error('[main] 退出清理失败:', error) }
      finally {
        quitReady = true
        if (smokeFailed) app.exit(1)
        else app.quit()
      }
    })()
  })
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
    // macOS 开发态允许暂时没有窗口；Host 与应用同寿命，activate 重建后仍可用。
    // 真正退出（含 closeBehavior=quit）统一由 before-quit 关闭 Host。
  })
}
