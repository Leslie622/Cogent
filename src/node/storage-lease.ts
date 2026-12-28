/**
 * 进程存活期的存储独占（语义与验收见 docs/模块/工作区与项目.md#存储根-cogent）：
 * Windows 命名管道 / Linux 抽象 Unix socket / macOS 固定路径 Unix socket。
 * 前两者没有文件系统痕迹，由内核在进程退出（含崩溃）时回收。
 * macOS 没有抽象命名空间，只能落文件 socket：持有者崩溃会留下 stale 文件，由下一次
 * 取得时按「listen 报 EADDRINUSE 且 connect 被拒 ⇒ 对端已死」判定后 unlink 重试一次。
 * 不引入 flock（Node 无原生 API，避免原生 addon 分发），也不用心跳/PID 猜死亡。
 * 边界：同 owner 两个进程恰好在 stale 文件存在时同时启动，可能双双通过清理并发绑定，
 * 这是文件 socket 的固有竞态；壳侧单例锁与「Host 只由壳拉起」的拓扑把它压到开发态可接受。
 * macOS 只保证 `npm run dev` 可起，不是产品平台（无打包、无 CI）。
 */
import { createConnection, createServer, type Server } from 'node:net'
import { createHash } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, realpathSync, unlinkSync, type BigIntStats } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'

type Owner = 'host' | 'shell'

/** Unix `sun_path` 字节上限（macOS 104 含 NUL，Linux 108 含 NUL）；取更严的 103 防止 libuv 截断。 */
const UNIX_SUN_PATH_LIMIT = 103

function attachRuntimeErrorHandler(server: Server): void {
  // 监听成功后再发生的运行时错误不可变成未捕获异常打崩进程。
  server.on('error', error => {
    process.stderr.write(`[storage-lease] 运行期端点异常：${String(error)}\n`)
  })
}

function currentUserTag(): string {
  try {
    const info = userInfo()
    return process.platform === 'win32' ? info.username.toLowerCase() : String(info.uid)
  } catch {
    return (process.env.USERNAME ?? process.env.USER ?? String(process.getuid?.() ?? 'unknown')).toLowerCase()
  }
}

const occupied = (owner: Owner, real: string, detail: string): Error =>
  new Error(`数据目录已被其他 ${owner} 占用，或无法取得独占权（${real}）: ${detail}`)

function listen(server: Server, endpoint: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = (): void => { server.off('error', fail); server.off('listening', ready) }
    const fail = (error: Error): void => { cleanup(); reject(error) }
    const ready = (): void => { cleanup(); resolve() }
    server.once('error', fail)
    server.once('listening', ready)
    try { server.listen(endpoint) } catch (error) { cleanup(); reject(error instanceof Error ? error : new Error(String(error))) }
  })
}

/** 探测占用端点是否仍有人监听：connect 成功即活；ECONNREFUSED 是文件在但无人听（崩溃残留）；ENOENT 是已被并发启动者清理。 */
function probeDarwin(endpoint: string): Promise<'live' | 'stale' | 'gone'> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(endpoint)
    let settled = false
    const finish = (result: 'live' | 'stale' | 'gone' | Error): void => {
      if (settled) return
      settled = true; clearTimeout(timer); socket.destroy()
      if (result instanceof Error) reject(result)
      else resolve(result)
    }
    const connected = (): void => finish('live')
    const failed = (error: Error): void => {
      const code = (error as NodeJS.ErrnoException).code
      finish(code === 'ECONNREFUSED' ? 'stale' : code === 'ENOENT' ? 'gone' : error)
    }
    const timer = setTimeout(() => finish(new Error('存储独占端点探测超时')), 1_000)
    socket.once('connect', connected)
    socket.once('error', failed)
    socket.once('close', () => {
      if (!settled) finish(new Error('存储独占端点探测连接提前关闭'))
      clearTimeout(timer); socket.off('connect', connected); socket.off('error', failed)
    })
  })
}

async function listenFileSocket(endpoint: string, owner: Owner, real: string): Promise<Server> {
  if (Buffer.byteLength(endpoint) > UNIX_SUN_PATH_LIMIT)
    throw new Error(`独占 socket 路径超过 ${UNIX_SUN_PATH_LIMIT} 字节：${endpoint}；请把 COGENT_HOME 指到更短的目录`)
  let server = createServer(socket => socket.destroy())
  try {
    await listen(server, endpoint)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw occupied(owner, real, (error as Error).message)
    let identity: BigIntStats | undefined
    try { identity = lstatSync(endpoint, { bigint: true }) }
    catch (statError) { if ((statError as NodeJS.ErrnoException).code !== 'ENOENT') throw statError }
    if (identity !== undefined && !identity.isSocket()) throw occupied(owner, real, '端点路径不是 socket，拒绝清理')
    let probe: 'live' | 'stale' | 'gone'
    if (identity === undefined) {
      probe = 'gone'
    } else {
      try {
        probe = await probeDarwin(endpoint)
      } catch (probeError) {
        throw occupied(owner, real, `探测 ${endpoint} 失败: ${(probeError as Error).message}`)
      }
    }
    if (probe === 'live') throw occupied(owner, real, (error as Error).message)
    if (probe === 'stale') {
      let current: BigIntStats | undefined
      try { current = lstatSync(endpoint, { bigint: true }) }
      catch (statError) { if ((statError as NodeJS.ErrnoException).code !== 'ENOENT') throw statError }
      if (current !== undefined) {
        if (identity === undefined || current.dev !== identity.dev || current.ino !== identity.ino || !current.isSocket()) {
          throw occupied(owner, real, '探测期间端点身份已变化，拒绝清理')
        }
        try { unlinkSync(endpoint) }
        catch (unlinkError) { if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') throw unlinkError }
      }
    }
    server = createServer(socket => socket.destroy())
    try {
      await listen(server, endpoint)
    } catch (retryError) {
      throw occupied(owner, real, (retryError as Error).message)
    }
  }
  attachRuntimeErrorHandler(server)
  if (process.platform !== 'win32') { try { chmodSync(endpoint, 0o600) } catch { /* 不支持 chmod 的挂载 */ } }
  // 正常退出/关闭时删掉自己的 socket 文件，崩溃残留交给下一次取得的 stale 判定。
  // 只删 inode 仍属于自己的：并发启动中路径被后继者接管时不能误删对方的端点。
  const { dev, ino } = lstatSync(endpoint, { bigint: true })
  const cleanup = (): void => {
    try { const current = lstatSync(endpoint, { bigint: true }); if (current.dev === dev && current.ino === ino && current.isSocket()) unlinkSync(endpoint) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') process.stderr.write(`[storage-lease] 清理端点失败：${String(error)}\n`) }
  }
  server.once('close', () => { process.off('exit', cleanup); cleanup() })
  process.once('exit', cleanup)
  return server
}

const closing = new WeakMap<Server, Promise<void>>()
/** 调用方持有 Server 到所有业务清理结束，最后显式释放；重复退出共用同一次 close。 */
export function closeStorageLease(lease: Server): Promise<void> {
  let pending = closing.get(lease)
  if (pending === undefined) {
    pending = new Promise<void>((resolve, reject) => {
      lease.close(error => {
        if (error !== undefined && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(error)
        else resolve()
      })
    })
    closing.set(lease, pending)
    void pending.catch(() => { if (closing.get(lease) === pending) closing.delete(lease) })
  }
  return pending
}

export async function acquireStorageLease(root: string, owner: Owner): Promise<Server> {
  // 存储根含凭据与会话原文：首启创建即只给当前用户。
  mkdirSync(root, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') { try { chmodSync(root, 0o700) } catch { /* 不支持 chmod 的挂载 */ } }
  const real = realpathSync.native(root)
  const canonical = process.platform === 'win32' ? real.toLowerCase() : real
  const userTag = currentUserTag()
  const digest = createHash('sha256').update(`${owner}:${userTag}:${canonical}`).digest('hex')
  const platform = process.platform
  if (platform !== 'win32' && platform !== 'linux' && platform !== 'darwin')
    throw new Error(`存储独占不支持 ${platform}：当前支持 Windows、Linux，macOS 仅开发态`)
  // Windows 命名管道带当前用户标识避免多用户抢占；POSIX 优先落在 0700 的规范化根下，
  // 仅 Linux 路径超过 sun_path 上限时回退到带 uid 摘要的抽象命名空间。
  const fileSocket = join(real, `.cogent-${owner}.sock`)
  if (platform === 'darwin' || (platform === 'linux' && Buffer.byteLength(fileSocket) <= UNIX_SUN_PATH_LIMIT)) {
    return listenFileSocket(fileSocket, owner, real)
  }
  const endpoint = platform === 'win32' ? `\\\\.\\pipe\\cogent-${digest}` : `\0cogent-${digest}`
  const server = createServer(socket => socket.destroy())
  try {
    await listen(server, endpoint)
  } catch (error) {
    throw occupied(owner, real, (error as Error).message)
  }
  attachRuntimeErrorHandler(server)
  // 不用心跳猜死亡，不允许活进程被抢锁；保持引用直到调用方完成清理。
  return server
}
