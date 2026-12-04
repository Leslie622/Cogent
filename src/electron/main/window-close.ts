/**
 * 「关闭窗口时」行为分流（设置页 closeBehavior 的 main 侧消费）。
 *
 * 拦截窗口 close 事件（所有关闭入口 —— 自绘 header 的 X、Alt+F4、任务栏
 * 右键关闭 —— 都汇到 win.close()，此处一处分流全覆盖）：
 *   quit      app.quit → before-quit 等 Host 清理 → 所有窗口销毁
 *   minimize  preventDefault + hide()；窗口不销毁故 host 继续跑（后台语义），
 *             托盘常驻（点击恢复 / 右键退出）
 *   ask       preventDefault + 推 window:ask-close 给 renderer 弹自绘询问弹窗，
 *             裁决（含取消）经 window:confirm-close 回来；remember 时 renderer
 *             自行落盘，main 只执行动作 —— 设置写入单一通道 settings:save
 *
 * 主窗口访问与全局 IPC 只在启动时登记；窗口重建只挂本窗事件。
 * 标志位（模块级单例，本应用只有一扇主窗口）：
 *   quitting  真退出流程已启动（托盘退出 / ask 选退出 / before-quit）——
 *             拦截器见标志直接放行，否则退出流程会被自己拦住
 *   asking    正在询问的主窗口；导航、崩溃、关闭均撤销，旁窗不能代答
 */
import { handleTrusted } from './ipc/trusted'
import { app, BrowserWindow, Menu, nativeImage, Tray, type NativeImage } from 'electron'
import { getAppDisplayName } from '../../shared/brand'
import { IPC, type WindowCloseAnswer } from '../../shared/ipc'
import { resolveExistingIconPath } from './app-paths'
import { readSettingsFile } from './ipc/settings'

let quitting = false
let asking: BrowserWindow | null = null
let tray: Tray | null = null
let windows: { getWindow: () => BrowserWindow | null; createWindow: () => void } | undefined

/** 真退出：后续 close 放行，Host 收口统一由 main 的 before-quit 等待。 */
function quitApp(): void {
  quitting = true
  asking = null
  app.quit()
}

/**
 * 显示并提到前台（启动就绪 / 托盘恢复 / 第二实例呼起共用）。
 *
 * `show()` 只是向系统请求激活：Windows 前台锁生效时（本进程不是当前前台
 * 进程 —— 从终端、安装器或另一个应用启动）`SetForegroundWindow` 会被降级成
 * 任务栏闪烁，窗口显示在原有窗口下面，用户不动一下任务栏就看不到界面上来了。
 * 因此在 show 之后补 `moveTop()`：它只改 z 序、不抢键盘焦点，激活被拒时仍把
 * 窗口浮到非置顶窗口之上；随后焦点仍不在本窗才 `focus()`（正常情况下 show
 * 已激活，不会走到这里，也就不额外抢焦点）。
 */
export function showWindowInFront(win: BrowserWindow): void {
  if (win.isDestroyed()) return
  win.show()
  if (win.isDestroyed()) return
  win.moveTop()
  if (!win.isFocused()) win.focus()
}

/** 恢复主窗口（托盘点击 / 菜单「打开」/ 单例第二实例呼起共用） */
export function restoreMainWindow(): void {
  if (quitting || windows === undefined) return
  let win = windows.getWindow()
  if (win !== null && !win.isDestroyed() && win.webContents.isCrashed()) {
    const crashed = win
    // 先建立替代窗，避免 Windows/Linux 短暂无窗触发 app.quit；不在失效渲染进程上 reload。
    windows.createWindow()
    win = windows.getWindow()
    crashed.destroy()
  }
  if (win === null || win.isDestroyed()) {
    windows.createWindow()
    win = windows.getWindow()
  }
  if (win === null || win.isDestroyed()) return
  if (win.isMinimized()) win.restore()
  showWindowInFront(win)
}

/**
 * 托盘常驻（幂等）：minimize 档的后手 —— hide 后任务栏图标消失，没有托盘
 * 用户就再也找不到窗口。优先读取随包图标资源（Linux ELF 无内嵌图标，必须走此路），
 * 缺失时回退可执行文件自身（app.getFileIcon）。
 */
export function ensureTray(): void {
  if (tray) return
  const appName = getAppDisplayName()
  const mountTray = (icon: NativeImage): void => {
    // async 窗口期内 ensureTray 可能被再次调到 —— 成功回调里二次判空挡住重入
    if (tray || quitting) return
    tray = new Tray(icon)
    tray.setToolTip(appName)
    // Windows 惯例：左键点击恢复窗口，右键出菜单
    tray.on('click', restoreMainWindow)
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: `打开 ${appName}`, click: restoreMainWindow },
        { label: '退出', click: quitApp }
      ])
    )
  }

  const localIconPath = resolveExistingIconPath('tray')
  if (localIconPath !== null) {
    const icon = nativeImage.createFromPath(localIconPath)
    if (!icon.isEmpty()) {
      mountTray(icon)
      return
    }
  }

  void app.getFileIcon(process.execPath).then(
    mountTray,
    // 外部边界（OS 取图标）失败留痕：托盘缺位时 minimize 档窗口藏起来找不回，
    // 日志是排障唯一线索
    (error: unknown) => console.error('[main] tray icon unavailable:', error)
  )
}

/** 启动时登记一次；主窗口重建不能重复注册全局 channel 或退出监听。 */
export function registerCloseBehavior(access: NonNullable<typeof windows>): void {
  windows = access
  handleTrusted(IPC.windowConfirmClose, (event, raw: unknown) => {
    if (raw === null || typeof raw !== 'object') throw new Error('window:confirm-close 载荷必须是对象')
    const answer = raw as Partial<WindowCloseAnswer>
    if (
      (answer.action !== 'minimize' && answer.action !== 'quit' && answer.action !== 'cancel') ||
      typeof answer.remember !== 'boolean'
    ) {
      throw new Error('window:confirm-close 载荷必须是 { action: minimize|quit|cancel, remember: boolean }')
    }
    const win = access.getWindow()
    if (win === null || asking !== win || event.sender !== win.webContents) {
      throw new Error('window:confirm-close 只能由正在被询问的主窗口应答')
    }
    asking = null
    if (answer.action === 'minimize') {
      ensureTray()
      win.hide()
    } else if (answer.action === 'quit') {
      quitApp()
    }
    return { ok: true as const }
  })
  app.on('before-quit', () => { quitting = true; asking = null })
  app.once('will-quit', () => { tray?.destroy(); tray = null })
}

/** 每个主窗口只挂本窗事件，询问与辅助窗口都不能活过该窗口。 */
export function installCloseBehavior(win: BrowserWindow): void {
  const resetAsk = (): void => { if (asking === win) asking = null }
  win.webContents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
    if (mainFrame && !inPlace) resetAsk()
  })
  win.webContents.on('render-process-gone', resetAsk)
  win.once('closed', () => {
    resetAsk()
    // 崩溃恢复已先建立替代主窗，旧主窗结束不能回收新窗及仍正常的副窗。
    const current = windows?.getWindow()
    if (current && current !== win) return
    // 控制台、内嵌演示及独立 DevTools 都依附主壳；实际关主窗不能留下孤儿副窗。
    for (const auxiliary of BrowserWindow.getAllWindows()) {
      if (auxiliary !== win && !auxiliary.isDestroyed()) auxiliary.destroy()
    }
  })
  // 每次读盘 —— 运行中改设置即时生效（低频事件，同步小文件读可忽略）
  win.on('close', (event) => {
    // 退出流程中的 close 一律放行（托盘退出 / ask 选退出 / 系统关机）
    if (quitting) return
    const behavior = readSettingsFile().closeBehavior ?? 'ask'
    event.preventDefault()
    if (behavior === 'quit') { quitApp(); return }
    if (behavior === 'minimize') {
      ensureTray()
      win.hide()
      return
    }
    // ask：弹窗开着时不重发（连点关闭钮防重入）；窗口已被 preventDefault 留在原地
    if (asking) return
    asking = win
    win.webContents.send(IPC.windowAskClose)
  })
}
