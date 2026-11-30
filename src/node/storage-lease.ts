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
import { mkdirSync, realpathSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

type Owner = 'host' | 'shell'

/** macOS `sun_path` 104 字节含结尾 NUL。超出时 libuv 会静默截断成另一个路径（不同根会误判同锁），必须在 listen 前拒绝。 */
const DARWIN_SUN_PATH_LIMIT = 103

const occupied = (owner: Owner, real: string, detail: string): Error =>
  new Error(`数据目录已被其他 ${owner} 占用，或无法取得独占权（${real}）: ${detail}`)

function listen(server: Server, endpoint: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(endpoint, () => resolve())
  })
}

/** 探测占用端点是否仍有人监听：connect 成功即活；ECONNREFUSED 是文件在但无人听（崩溃残留）；ENOENT 是已被并发启动者清理。 */
function probeDarwin(endpoint: string): Promise<'live' | 'stale' | 'gone'> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(endpoint)
    socket.once('connect', () => { socket.destroy(); resolve('live') })
    socket.once('error', error => {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ECONNREFUSED') resolve('stale')
      else if (code === 'ENOENT') resolve('gone')
      else reject(error)
    })
  })
}

async function listenDarwin(endpoint: string, owner: Owner, real: string): Promise<Server> {
  if (Buffer.byteLength(endpoint) > DARWIN_SUN_PATH_LIMIT)
    throw new Error(`macOS 独占 socket 路径超过 ${DARWIN_SUN_PATH_LIMIT} 字节：${endpoint}；请把 COGENT_HOME 指到更短的目录`)
  let server = createServer(socket => socket.destroy())
  try {
    await listen(server, endpoint)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw occupied(owner, real, (error as Error).message)
    let probe: 'live' | 'stale' | 'gone'
    try {
      probe = await probeDarwin(endpoint)
    } catch (probeError) {
      throw occupied(owner, real, `探测 ${endpoint} 失败: ${(probeError as Error).message}`)
    }
    if (probe === 'live') throw occupied(owner, real, (error as Error).message)
    if (probe === 'stale') unlinkSync(endpoint)
    server = createServer(socket => socket.destroy())
    try {
      await listen(server, endpoint)
    } catch (retryError) {
      throw occupied(owner, real, (retryError as Error).message)
    }
  }
  // 正常退出/关闭时删掉自己的 socket 文件，崩溃残留交给下一次取得的 stale 判定。
  // 只删 inode 仍属于自己的：并发启动中路径被后继者接管时不能误删对方的端点。
  const { ino } = statSync(endpoint)
  const cleanup = (): void => {
    try { if (statSync(endpoint).ino === ino) unlinkSync(endpoint) } catch { /* 已被清理 */ }
  }
  server.on('close', cleanup)
  process.once('exit', cleanup)
  return server
}

export async function acquireStorageLease(root: string, owner: Owner): Promise<Server> {
  mkdirSync(root, { recursive: true })
  const real = realpathSync.native(root)
  const canonical = process.platform === 'win32' ? real.toLowerCase() : real
  const digest = createHash('sha256').update(`${owner}:${canonical}`).digest('hex')
  const platform = process.platform
  if (platform !== 'win32' && platform !== 'linux' && platform !== 'darwin')
    throw new Error(`存储独占不支持 ${platform}：当前支持 Windows、Linux，macOS 仅开发态`)
  // Windows/Linux 的端点名由 owner + 规范化真实根的摘要派生，路径别名自然同锁；
  // macOS 直接落在已规范化的根下，别名经 realpath 收敛到同一文件。
  const endpoint = platform === 'win32' ? `\\\\.\\pipe\\cogent-${digest}`
    : platform === 'linux' ? `\0cogent-${digest}`
    : join(real, `.cogent-${owner}.sock`)
  if (platform === 'darwin') return listenDarwin(endpoint, owner, real)
  const server = createServer(socket => socket.destroy())
  try {
    await listen(server, endpoint)
  } catch (error) {
    throw occupied(owner, real, (error as Error).message)
  }
  // 不用心跳猜死亡，不允许活进程被抢锁；保持引用直到调用方完成清理。
  return server
}
