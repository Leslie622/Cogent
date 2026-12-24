/**
 * Electron 40 真壳：对话内 HTML 可视化（`cogent-html:`）的沙箱、CSP、导航、权限、协议响应与注入点反例，
 * 以及隐藏预览执行器（离屏渲染截图、多宽测量、网络层拒绝、取消/超时/dispose 无残留）；
 * 不启动开发服务器。夹具在 html-render-electron.app.mjs，产物与报告落 tmp/html-render-electron/。
 */
import { build } from 'esbuild'
import { mkdir } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { spawn } from 'node:child_process'
import electron from 'electron'
const pluginSession = process.argv.includes('--plugin-session')
const root = resolve(pluginSession ? 'tmp/html-render-plugin-electron' : 'tmp/html-render-electron')
await mkdir(root, { recursive: true })
await build({ entryPoints: [resolve('scripts/probes/electron/html-render-electron.app.mjs')], outfile: join(root, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', external: ['electron'], target: 'node22' })
// 同生产：CJS preload 在 sandbox 渲染进程里运行，只暴露窄接口
await build({ entryPoints: [resolve('src/electron/preload/index.ts')], outfile: join(root, 'preload.cjs'), bundle: true, platform: 'node', format: 'cjs', external: ['electron'], target: 'node22' })
const electronEnv = { ...process.env }
delete electronEnv.ELECTRON_RUN_AS_NODE
if (pluginSession) electronEnv.COGENT_HTML_RENDER_PROBE_PLUGIN = '1'
const child = spawn(electron, [join(root, 'main.mjs')], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: electronEnv })
let succeeded = false
// 子进程输出原样转出，同时认下成功标记：退出码为 0 但没有标记不算通过
for (const stream of [child.stdout, child.stderr]) {
  stream.on('data', (chunk) => {
    const text = String(chunk)
    if (text.includes('HTML_RENDER_ELECTRON_OK')) succeeded = true
    process.stderr.write(text)
  })
}
const timer = setTimeout(() => { console.error('HTML_RENDER_ELECTRON_TIMEOUT'); child.kill(); process.exitCode = 1 }, 90_000)
child.on('exit', code => { clearTimeout(timer); if (!succeeded) { console.error('HTML_RENDER_ELECTRON_FAILED'); process.exitCode = 1 } else process.exitCode = code ?? 1 })
