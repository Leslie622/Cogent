/** 实际 main 入口与窗口恢复链回归：隔离外部依赖，在 GPU 等待边界触发第二实例和退出。 */
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import * as path from 'node:path'
import { runInNewContext } from 'node:vm'
import type { BrowserWindowConstructorOptions } from 'electron'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { expect, it, vi } from 'vitest'
import { StandaloneImSession } from '../../../src/electron/main/application/im-session'
import type { createApplicationRuntime } from '../../../src/electron/main/application/runtime'
import { runShutdownSteps } from '../../../src/node/shutdown'
import { IPC } from '../../../src/shared/ipc'
import { matchesShortcut } from '../../../src/shared/shortcuts'

function startup() {
  const noop = () => {}
  const registerSchemesAsPrivileged = vi.fn()
  const app = Object.assign(new EventEmitter(), {
    commandLine: { appendSwitch: noop },
    requestSingleInstanceLock: () => true,
    whenReady: vi.fn(() => Promise.resolve()),
    getPath: () => '/isolated-profile',
    quit: vi.fn(), exit: vi.fn()
  })
  const windows: TestWindow[] = []
  class TestWindow extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), {
      session: {}, setWindowOpenHandler: noop, setWebRTCIPHandlingPolicy: noop, isCrashed: () => false, send: noop, reload: noop
    })
    constructor(readonly options: BrowserWindowConstructorOptions) {
      super()
      windows.push(this)
    }
    static getAllWindows() { return windows }
    isDestroyed() { return false }
    isMinimized() { return false }
    isFocused() { return true }
    show = vi.fn()
    moveTop = noop
    loadFile = noop
    loadURL = noop
  }
  const host = {
    start: vi.fn(() => Promise.resolve()), stop: vi.fn(() => Promise.resolve()),
    setOfficePrintSink: noop, getStatus: () => ({ nodeVersion: 'test' })
  }
  const revoke = vi.fn()
  const runtime = { host, start: host.start, revoke, dispose: host.stop }
  const createRuntime = vi.fn<(options: Parameters<typeof createApplicationRuntime>[0]) => typeof runtime>(() => runtime)
  class Credentials {
    assertAvailable = noop
  }
  let releaseGpu!: (status: string) => void
  const gpu = new Promise<string>(resolve => { releaseGpu = resolve })
  const closeLease = vi.fn()
  const consoleError = vi.fn()
  const modules: Record<string, unknown> = {
    'electron': { app, BrowserWindow: TestWindow, dialog: { showMessageBox: vi.fn(() => Promise.resolve({ response: 1 })) }, shell: {}, protocol: { registerSchemesAsPrivileged } },
    'node:os': { release: () => '10.0.22631' },
    'node:path': path,
    '../../node/storage-lease': { acquireStorageLease: () => Promise.resolve({}), closeStorageLease: closeLease },
    '../../node/shutdown': { runShutdownSteps },
    '../../shared/brand': { getAppDisplayName: () => 'Cogent' },
    '../../shared/ipc': { IPC },
    '../../shared/shortcuts': { matchesShortcut },
    './storage-root': { storageRoot: () => '/isolated-home', migrateFromUserData: noop },
    './application/runtime': { createApplicationRuntime: createRuntime },
    './application/im-session': { StandaloneImSession },
    './ipc/trusted': { registerTrustedContents: noop, checkCurrentCaller: noop, handleTrusted: noop },
    './app-paths': {
      resolveExistingBundledSkillsDir: () => null, resolveExistingBundledPluginsDir: () => null,
      resolveExistingRuntimeResourcesDir: () => null, resolveExistingIconPath: () => null,
      resolveUnpackedMainEntry: (entry: string) => entry
    },
    '../../../protocol': { HTML_RENDER_SCHEME: 'cogent-html', MCP_APPS_SANDBOX_SCHEME: 'cogent-sandbox' },
    '../browser/local-preview': { BROWSER_PREVIEW_SCHEME: 'cogent-preview' },
    '../document-protocol': { DOCUMENT_SCHEME: 'cogent-document' },
    '../notifications': { SOUND_SCHEME: 'cogent-sound' },
    '../office/static-print': { STATIC_PRINT_SCHEME: 'cogent-print' },
    './toolchain-manager': { RuntimeToolchainManager: class {}, resolveHostToolchainEnv: () => ({}) },
    './host/manager': { HostManager: class { constructor() { return host } } },
    './host/mcp-access': { clearMcpAccessFile: noop, refreshMcpAccessFile: noop, watchMcpAccessSettings: noop },
    './host/runtime': { resolveEngineNode: () => process.execPath },
    './credentials/store': { CredentialStore: Credentials },
    './credentials/mcp-store': { McpCredentialStore: Credentials },
    './ipc/mcp': { registerMcpIpc: noop },
    './ipc': { registerIpc: noop },
    './ipc/settings': { readSettingsFile: () => ({ hardwareAcceleration: true }) },
    './notifications': { registerNotifyIpc: noop },
    './webview-policy': { hardenWebviewAttachment: noop },
    './app-permissions': { installApplicationPermissionHandlers: noop },
    './document-protocol': { installDocumentProtocol: noop },
    './office/static-print': { StaticHtmlPrinter: class { dispose = noop } }
  }
  // 独立 VM 固定 Win11 与隔离环境，不改测试进程的 process.platform，也不启动真实 Host/窗口。
  // 只转译入口语法；启动顺序、材质判定和 restoreMainWindow 都执行产品源码。
  function load<T>(name: string): T {
    const filename = path.resolve('src/electron/main', `${name}.ts`)
    const source = readFileSync(filename, 'utf8').replaceAll('import.meta.dirname', '__mainDir')
    const compiled = transpileModule(source, {
      compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 }
    }).outputText
    const module = { exports: {} }
    runInNewContext(compiled, {
      module, exports: module.exports, __mainDir: path.dirname(filename),
      require: (specifier: string) => {
        if (!(specifier in modules)) throw new Error(`未隔离的启动依赖：${specifier}`)
        return modules[specifier]
      },
      process: { platform: 'win32', env: {}, execPath: process.execPath, on: noop },
      console: { log: noop, error: consoleError }, setTimeout, clearTimeout
    }, { filename })
    return module.exports as T
  }
  modules['./window-backdrop'] = {
    ...load<typeof import('../../../src/electron/main/window-backdrop')>('window-backdrop'),
    appGpuCompositingSource: noop, awaitGpuCompositing: () => gpu
  }
  modules['./window-close'] = {
    ...load<typeof import('../../../src/electron/main/window-close')>('window-close'),
    ensureTray: noop
  }
  modules['./application/schemes'] = load('application/schemes')
  load('index')
  return { app, windows, host, releaseGpu, closeLease, consoleError, createRuntime, revoke, registerSchemesAsPrivileged }
}

const flush = () => new Promise<void>(resolve => setImmediate(resolve))

it('在 Electron ready 前一次注册桌面协议及各自权限', async () => {
  const context = startup()
  const fetchable = { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true }
  expect(context.registerSchemesAsPrivileged).toHaveBeenCalledExactlyOnceWith([
    { scheme: 'cogent-sound', privileges: { stream: true, supportFetchAPI: true } },
    { scheme: 'cogent-preview', privileges: fetchable },
    { scheme: 'cogent-sandbox', privileges: fetchable },
    { scheme: 'cogent-html', privileges: fetchable },
    { scheme: 'cogent-document', privileges: fetchable },
    { scheme: 'cogent-print', privileges: { standard: true, secure: true } }
  ])
  expect(context.registerSchemesAsPrivileged).toHaveBeenCalledBefore(context.app.whenReady)
  context.releaseGpu('enabled')
  await flush()
})

it.each(['enabled', 'disabled_software'])('GPU=%s 等待期间收到第二实例，始终只建一扇使用最终材质的主窗', async status => {
  const context = startup()
  await flush()
  expect(context.host.start).toHaveBeenCalledOnce()
  expect(context.createRuntime).toHaveBeenCalledOnce()
  expect(context.createRuntime.mock.calls[0][0].imSession?.state()).toEqual({ revision: 0, available: false })
  context.app.emit('second-instance')
  context.app.emit('second-instance')
  expect(context.windows).toHaveLength(0)

  context.releaseGpu(status)
  await flush()
  expect(context.windows).toHaveLength(1)
  const win = context.windows[0]
  expect(win.options.backgroundMaterial).toBe(status === 'enabled' ? 'acrylic' : undefined)
  expect(win.options.webPreferences?.additionalArguments).toEqual([
    '--cogent-main-document', ...(status === 'enabled' ? ['--cogent-backdrop=1'] : [])
  ])
  context.app.emit('second-instance')
  expect(context.windows).toHaveLength(1)
  expect(win.show).toHaveBeenCalledOnce()
  expect(context.consoleError).not.toHaveBeenCalled()
})

it('GPU 等待期间退出，迟到状态和第二实例不能复活窗口，Host 与存储锁照常收尾', async () => {
  const context = startup()
  await flush()
  const source = context.createRuntime.mock.calls[0][0].imSession
  if (!(source instanceof StandaloneImSession)) throw new Error('独立入口未装配会话来源')
  source.replace({ baseUrl: 'https://example.test/deployment', accessToken: 'synthetic-token' })

  context.app.emit('before-quit', { preventDefault: vi.fn() })
  expect(source.state()).toEqual({ revision: 2, available: false })
  expect(source.read(1)).toBeNull()
  expect(context.revoke).toHaveBeenCalledOnce()
  context.app.emit('second-instance')
  context.releaseGpu('enabled')
  await flush()
  expect(context.windows).toHaveLength(0)
  expect(context.host.stop).toHaveBeenCalledOnce()
  expect(context.closeLease).toHaveBeenCalledOnce()
  expect(context.app.quit).toHaveBeenCalledOnce()
  expect(context.consoleError).not.toHaveBeenCalled()
})
