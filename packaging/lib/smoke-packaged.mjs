#!/usr/bin/env node
/**
 * 打包产物隔离冷启动冒烟：
 * - 在独立临时 COGENT_HOME + --user-data-dir 中拉起实际打包后的应用可执行文件；
 * - 校验主进程日志出现 Host ready，且使用随包自带的 resources/runtime Node（而非兜底 execPath）；
 * - 校验 preload IPC 可通，启动和退出没有运行时错误；
 * - 触发窗口优雅关闭并校验进程正常退出（code 0）且无残留。
 *
 * 用法：node packaging/lib/smoke-packaged.mjs <可执行文件路径>
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline'

const exePath = process.argv[2] ? resolve(process.argv[2]) : ''
if (!exePath || !existsSync(exePath)) {
  console.error(`[smoke] 可执行文件不存在: ${exePath || '(未传参数)'}`)
  process.exit(1)
}

const tempRoot = mkdtempSync(join(tmpdir(), 'cogent-packaged-smoke-'))
const homeDir = join(tempRoot, 'home')
const userDataDir = join(tempRoot, 'userdata')
mkdirSync(homeDir, { recursive: true })
mkdirSync(userDataDir, { recursive: true })
writeFileSync(
  join(homeDir, 'settings.json'),
  JSON.stringify({ version: 1, closeBehavior: 'quit', soundEnabled: false, toastEnabled: false })
)

const logs = []
let hostReadyLine = null
let preloadOkLine = null
let child = null

function forceKillTree(pid) {
  if (!pid) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
  } else {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // ignore
    }
  }
}

try {
  const env = {
    ...process.env,
    COGENT_HOME: homeDir,
    USERPROFILE: homeDir,
    HOME: homeDir,
    COGENT_SMOKE_EXIT_ON_READY: '1'
  }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  delete env.COGENT_NODE_BIN

  const args = [
    `--user-data-dir=${userDataDir}`,
    ...(process.platform === 'linux' ? ['--no-sandbox'] : [])
  ]
  child = spawn(exePath, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })

  for (const output of [child.stdout, child.stderr]) {
    createInterface({ input: output, crlfDelay: Infinity }).on('line', line => {
      if (!line.trim()) return
      logs.push(line)
      if (line.startsWith('[main] host ready ')) hostReadyLine = line
      if (line.startsWith('[smoke] preload ok ')) preloadOkLine = line
    })
  }

  const exitCode = await new Promise((resolveExit, rejectExit) => {
    const timer = setTimeout(
      () => rejectExit(new Error(`打包产物冒烟超时 (30s)\n日志:\n${logs.join('\n')}`)),
      30_000
    )
    child.once('error', (err) => {
      clearTimeout(timer)
      rejectExit(err)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      resolveExit(code)
    })
  })

  const fullLog = logs.join('\n')
  if (!hostReadyLine) {
    throw new Error(`未检测到 [main] host ready\n日志:\n${fullLog}`)
  }
  const nodeBin = /, bin (.+)\)$/.exec(hostReadyLine)?.[1]
  const runtimePath = nodeBin && relative(join(dirname(exePath), 'resources', 'runtime'), nodeBin)
  if (!runtimePath || !/^[\w-]+[\\/]bin[\\/]node(?:\.exe)?$/i.test(runtimePath)) {
    throw new Error(`Host 未使用随包自带 Node 运行时: ${hostReadyLine}`)
  }
  if (!preloadOkLine) {
    throw new Error(`未检测到 [smoke] preload ok\n日志:\n${fullLog}`)
  }
  if (/ERR_MODULE_NOT_FOUND|host start failed|Cannot find module|\[smoke\] failed|应用实例已停止|退出清理失败/i.test(fullLog)) {
    throw new Error(`日志中出现运行时错误:\n${fullLog}`)
  }
  if (exitCode !== 0) {
    throw new Error(`应用退出码非 0: ${exitCode}\n日志:\n${fullLog}`)
  }

  console.log(JSON.stringify({ ok: true, exePath, hostReadyLine, preloadOkLine, exitCode }, null, 2))
} finally {
  if (child?.pid && child.exitCode === null) forceKillTree(child.pid)
  rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
