/** P6.2 独立隔离浏览器启动器：零下载、按品牌发现本机 Chrome/Edge、port=0 专属目录并负责整树回收。 */
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { reserveInternalEndpoint } from '../../../../node/endpoint-policy'
import { DirectCdpClient, validateLoopbackCdpEndpoint } from './direct-cdp'
import type { ExternalBrowserBrand } from './extension-bridge'

const execFileAsync = promisify(execFile)

function queryWindowsAppPath(exeName: string): string | undefined {
  for (const hive of ['HKCU', 'HKLM']) {
    try {
      const output = execFileSync(
        'reg.exe',
        ['query', `${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exeName}`, '/ve'],
        { encoding: 'utf8', windowsHide: true, timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'] }
      )
      const match = /REG_(?:EXPAND_)?SZ\s+(.+)$/im.exec(output)
      const candidate = match?.[1]?.trim().replace(/^"|"$/g, '')
      if (candidate && existsSync(candidate)) return candidate
    } catch {
      // 未登记则继续回退标准目录
    }
  }
  return undefined
}

function findExecutableOnPath(names: readonly string[]): string | undefined {
  const pathVar = process.env.PATH ?? ''
  const sep = process.platform === 'win32' ? ';' : ':'
  for (const dir of pathVar.split(sep)) {
    if (!dir) continue
    for (const name of names) {
      const full = join(dir, name)
      if (existsSync(full)) return full
    }
  }
  return undefined
}

/** 按品牌查找本机 Chrome / Edge，点名 Chrome 时绝不静默替换成 Edge。 */
export function discoverBrowserExecutable(brand: ExternalBrowserBrand, customPath?: string): string | null {
  if (customPath && existsSync(customPath)) return customPath
  if (process.platform === 'win32') {
    const exeName = brand === 'chrome' ? 'chrome.exe' : 'msedge.exe'
    const fromReg = queryWindowsAppPath(exeName)
    if (fromReg) return fromReg
    const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LocalAppData].filter((v): v is string => Boolean(v))
    const rel = brand === 'chrome'
      ? join('Google', 'Chrome', 'Application', 'chrome.exe')
      : join('Microsoft', 'Edge', 'Application', 'msedge.exe')
    for (const root of roots) {
      const candidate = join(root, rel)
      if (existsSync(candidate)) return candidate
    }
    return null
  }
  const names = brand === 'chrome'
    ? ['google-chrome', 'google-chrome-stable']
    : ['microsoft-edge', 'microsoft-edge-stable']
  return findExecutableOnPath(names) ?? null
}

function assertSafeUserDataDir(dir: string): void {
  if (existsSync(dir)) {
    const info = lstatSync(dir)
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error('隔离浏览器数据目录必须是普通目录，不能是符号链接')
    }
  } else {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
}

async function killProcessTree(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.pid === undefined) return
  if (process.platform === 'win32') {
    await execFileAsync('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, timeout: 4000 }).catch(() => {})
    return
  }
  try {
    process.kill(-proc.pid, 'SIGKILL')
  } catch {
    try { proc.kill('SIGKILL') } catch { /* 已退出 */ }
  }
}

function waitProcessExit(proc: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (proc.exitCode !== null) return Promise.resolve(true)
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      proc.removeListener('exit', onExit)
      resolve(false)
    }, timeoutMs)
    const onExit = () => {
      clearTimeout(timer)
      resolve(true)
    }
    proc.once('exit', onExit)
  })
}

export interface LaunchedIsolatedBrowser {
  readonly brand: ExternalBrowserBrand
  readonly client: DirectCdpClient
  readonly userDataDir: string
  readonly ephemeral: boolean
  close(): Promise<void>
}

export interface LaunchOptions {
  brand: ExternalBrowserBrand
  customPath?: string
  /** 指定持久资料目录（如 <storageRoot>/browser-profiles/<id>）；省略则创建独占临时目录。 */
  userDataDir?: string
  initialUrl?: string
  protectedPorts?: readonly number[]
}

export async function launchIsolatedBrowser(options: LaunchOptions): Promise<LaunchedIsolatedBrowser> {
  const exe = discoverBrowserExecutable(options.brand, options.customPath)
  if (!exe) {
    throw new Error(`未在本机找到 ${options.brand === 'chrome' ? 'Google Chrome' : 'Microsoft Edge'}，请先安装或在高级设置中指定可执行文件路径`)
  }
  const ephemeral = options.userDataDir === undefined
  const userDataDir = ephemeral ? mkdtempSync(join(tmpdir(), 'cogent-browser-')) : options.userDataDir!
  assertSafeUserDataDir(userDataDir)

  const args = [
    '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    options.initialUrl ?? 'about:blank'
  ]
  const proc = spawn(exe, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: false
  })

  try {
    // 仅接受本次新子进程 stderr 输出的 DevToolsActivePort WS 地址，彻底规避旧端口文件混淆。
    const wsUrl = await new Promise<string>((resolve, reject) => {
      let buffer = ''
      const timer = setTimeout(() => {
        cleanup()
        reject(new Error('启动隔离浏览器超时，未收到调试端口就绪信号'))
      }, 12000)
      const onData = (chunk: Buffer) => {
        buffer += chunk.toString('utf8')
        const match = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/i.exec(buffer)
        if (match?.[1]) {
          cleanup()
          resolve(match[1])
        }
      }
      const onExit = (code: number | null) => {
        cleanup()
        reject(new Error(`隔离浏览器提前退出（code=${String(code)}）`))
      }
      const onError = (err: Error) => {
        cleanup()
        reject(err)
      }
      const cleanup = () => {
        clearTimeout(timer)
        proc.stderr.removeListener('data', onData)
        // 排空 stderr，防止子进程写满管道缓冲后阻塞死锁。
        proc.stderr.resume()
        proc.removeListener('exit', onExit)
        proc.removeListener('error', onError)
      }
      proc.stderr.on('data', onData)
      proc.once('exit', onExit)
      proc.once('error', onError)
    })

    const validated = await validateLoopbackCdpEndpoint(wsUrl, options.protectedPorts)
    // 立即登记隔离浏览器的本机 CDP 端口，进程退出即释放，避免网页抓取读取 DevTools 接口。
    const releaseEndpoint = reserveInternalEndpoint(validated.port)
    let endpointReleased = false
    const releaseOnce = (): void => {
      if (endpointReleased) return
      endpointReleased = true
      releaseEndpoint()
    }
    proc.once('exit', releaseOnce)
    if (proc.exitCode !== null) releaseOnce()
    try {
      const client = await DirectCdpClient.connect(validated, {
        ownsInstance: true,
        browserLabel: options.brand === 'chrome' ? 'Chrome · 隔离环境' : 'Edge · 隔离环境'
      })

      let closed = false
      const close = async () => {
        if (closed) return
        closed = true
        await client.close()
        const exitedGracefully = await waitProcessExit(proc, 3000)
        if (!exitedGracefully) {
          await killProcessTree(proc)
          await waitProcessExit(proc, 3000)
        }
        if (proc.exitCode !== null) releaseOnce()
        if (ephemeral && proc.exitCode !== null) {
          try { rmSync(userDataDir, { recursive: true, force: true }) } catch { /* 残留目录交由系统清理 */ }
        }
      }

      return { brand: options.brand, client, userDataDir, ephemeral, close }
    } catch (connectError) {
      await killProcessTree(proc)
      await waitProcessExit(proc, 2000)
      if (proc.exitCode !== null) releaseOnce()
      throw connectError
    }
  } catch (error) {
    await killProcessTree(proc)
    await waitProcessExit(proc, 2000)
    if (ephemeral && proc.exitCode !== null) {
      try { rmSync(userDataDir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
    throw error
  }
}
