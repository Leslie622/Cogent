/** 浏览器验收面的独立 vite 配置（@/ 别名同应用）。
    与 electron-vite 互不相干：只服务 *.browser.html 真渲染自查页。
    root 必须是项目根：tailwind v4 的源扫描以 vite root 为基准，root 指到
    tests/ 时 src/ 组件里的工具类（w-40/h-1/size-3…）全部不生成 —— 页面
    "看着正常"只是 harness 文件恰好共用基础类的巧合，滑杆类没人共用即
    隐形（2026-11-18 通知页"看不见音量/音调"实况）。访问路径带全目录：
    /tests/browser/<域>/<名>.browser.html */
import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'
import { pdfAssets } from '../scripts/build/pdf-assets'

export default defineConfig({
  root: resolve('.'),
  // 缓存必须独立：默认 cacheDir 与 electron-vite 渲染进程 dev 同为 node_modules/.vite，
  // 而本配置的插件与扫描入口不同、配置哈希不同，两者交替启动时后启动的一方会把
  // 同一份预构建目录整体重写。运行中的 dev 仍按内存里的旧 chunk 名取文件而得到
  // 404，Streamdown 代码块/Mermaid 的 React.lazy 把这次失败永久缓存，应用内重试
  // 无法恢复（2026-12-05 预览"正文暂时无法显示"实况）。取绝对路径，root 被探针
  // 覆盖时不随 root 偏移。
  cacheDir: resolve('node_modules/.vite/browser-harness'),
  resolve: {
    alias: { '@': resolve('src/renderer/src'), '@shared': resolve('src/shared') }
  },
  plugins: [react(), tailwindcss(), pdfAssets()],
  optimizeDeps: { entries: ['tests/browser/**/*.browser.html'] },
  // 办公插件生成页不是本验收面的源码；生产构建不能把正在采样的页面整页重载。
  server: { watch: { ignored: ['**/reference/**', '**/out/**', '**/resources/plugins/**'] } }
})
