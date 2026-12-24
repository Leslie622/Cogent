/**
 * Electron 40 真壳：对话内 HTML 可视化的阅读检查（docs/计划/对话内HTML可视化实现.md §10「真 Electron 阅读」）。
 * 起一份 vite 夹具服务（tests/browser-harness.config.ts）供真实渲染层页面，再用离屏 Electron 跑 html-render-reading.app.mjs；
 * 展示协议、专属 IPC 与 preload 都是真的，Host 换成按 renderId 发放冻结页面的替身。不写真实会话。
 * 独立端口：不与开发服务器和其他浏览器验收面互占。产物、截图与报告落 tmp/html-render-reading/。
 * `--window`（npm run test:html-render-perf）：真窗口模式，窗口放到屏幕外、不抢焦点、不上任务栏，
 * 只跑滚动帧间隔的性能对照——离屏窗口的帧时钟会被后台降速，掉帧数字不代表产品。
 */
import { build } from 'esbuild'
import { mkdir } from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { spawn } from 'node:child_process'
import { deflateSync } from 'node:zlib'
import { createServer } from 'vite'
import electron from 'electron'

const PORT = 5192
const root = resolve('tmp/html-render-reading')
await mkdir(root, { recursive: true })
await build({ entryPoints: [resolve('scripts/probes/electron/html-render-reading.app.mjs')], outfile: join(root, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', external: ['electron'], target: 'node22' })
// 同生产：CJS preload 在 sandbox 渲染进程里运行，只暴露窄接口
await build({ entryPoints: [resolve('src/electron/preload/index.ts')], outfile: join(root, 'preload.cjs'), bundle: true, platform: 'node', format: 'cjs', external: ['electron'], target: 'node22' })

/** 页面里登记的示例图片：360×240 的色块图。放大查看显示的是原字节，所以要有比页面里 180px 更大的自然尺寸。 */
const crcTable = Array.from({ length: 256 }, (_, value) => {
  let current = value
  for (let bit = 0; bit < 8; bit++) current = current & 1 ? 0xedb88320 ^ (current >>> 1) : current >>> 1
  return current >>> 0
})
const crc32 = (bytes) => {
  let crc = 0xffffffff
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}
const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.byteLength)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, crc])
}
const width = 360, height = 240
const raw = Buffer.alloc((width * 3 + 1) * height)
for (let y = 0; y < height; y++) {
  const row = y * (width * 3 + 1)
  raw[row] = 0
  for (let x = 0; x < width; x++) {
    const column = Math.floor(x / 60)
    raw[row + 1 + x * 3] = column % 2 === 0 ? 127 : 250
    raw[row + 2 + x * 3] = Math.round((y / height) * 255)
    raw[row + 3 + x * 3] = column % 2 === 0 ? 254 : 60
  }
}
const header = Buffer.alloc(13)
header.writeUInt32BE(width, 0)
header.writeUInt32BE(height, 4)
header[8] = 8
header[9] = 2
writeFileSync(join(root, 'probe.png'), Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk('IHDR', header),
  chunk('IDAT', deflateSync(raw)),
  chunk('IEND', Buffer.alloc(0))
]))

// 采样期间不能让工作区的编辑热替换页面；本检查自己往 tmp/ 落截图与报告，也不该惊动文件监听
const vite = await createServer({ configFile: 'tests/browser-harness.config.ts', server: { host: '127.0.0.1', port: PORT, strictPort: true, hmr: false, watch: { ignored: ['**/reference/**', '**/out/**', '**/resources/plugins/**', '**/tmp/**'] } } })
let child
let succeeded = false
try {
  await vite.listen()
  // --window：真窗口模式（只跑性能对照，滚动帧间隔要在产品的合成路径上量）
  const electronEnv = { ...process.env, ...(process.argv.includes('--window') ? { HTML_RENDER_READING_SURFACE: 'window' } : {}) }
  delete electronEnv.ELECTRON_RUN_AS_NODE
  child = spawn(electron, [join(root, 'main.mjs'), String(PORT)], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: electronEnv })
  // 子进程输出原样转出，同时认下成功标记：退出码为 0 但没有标记不算通过
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => {
      const text = String(chunk)
      if (text.includes('HTML_RENDER_READING_OK')) succeeded = true
      // 入口脚本在装载阶段抛错时 Electron 不会自己退出：认下这行就收摊
      if (text.includes('App threw an error during load')) child.kill()
      process.stderr.write(text)
    })
  }
  const timer = setTimeout(() => { console.error('HTML_RENDER_READING_TIMEOUT'); child.kill(); process.exitCode = 1 }, 450_000)
  const exitCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => resolve(code ?? 1)) })
  clearTimeout(timer)
  if (!succeeded) { console.error('HTML_RENDER_READING_FAILED'); process.exitCode = 1 } else process.exitCode = exitCode
} finally {
  if (child && child.exitCode === null) child.kill()
  await vite.close()
}
