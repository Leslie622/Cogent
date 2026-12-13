import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { ConsoleApp } from './features/console/ConsoleApp'
import { EmbeddedDemo } from './features/embedded/EmbeddedDemo'
import { bindAppearanceDom } from './lib/appearance-dom'
import { startScrollFadeEdges } from './lib/scroll-fade'
import { RootErrorBoundary } from './components/RenderErrorBoundary'
import { scheduleStartupMount } from './lib/startup-mount'
import './globals.css'

// 窗口分流：控制台/内嵌 demo 是独立 BrowserWindow（ipc/console.ts、ipc/embedded.ts），
// 加载同一 bundle 但带 hash —— 在此分流到对应根组件，聊天 App 与引擎接线一概不挂
const hash = window.location.hash

const unbindAppearance = bindAppearanceDom()
if (import.meta.hot) import.meta.hot.dispose(unbindAppearance)

// 挂了 scroll-fade-edges 的滚动容器（含 Portal 弹层）按滚动位置渐隐边缘，全局挂一次
const stopScrollFade = startScrollFadeEdges()
if (import.meta.hot) import.meta.hot.dispose(stopScrollFade)

const mount = () => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      {hash === '#console' || hash === '#embedded'
        ? <RootErrorBoundary>{hash === '#console' ? <ConsoleApp /> : <EmbeddedDemo />}</RootErrorBoundary>
        : <App />}
    </StrictMode>
  )
}

// 主窗口先让出首帧合成提交，避免 React 初次挂载与 #startup-shell 的 GPU 动画抢同一帧。
if (hash === '' && document.getElementById('startup-shell') !== null) {
  const cancelMount = scheduleStartupMount(mount, {
    hidden: document.hidden,
    requestFrame: callback => window.requestAnimationFrame(callback),
    cancelFrame: id => window.cancelAnimationFrame(id),
    setTimer: (callback, delay) => window.setTimeout(callback, delay),
    clearTimer: id => window.clearTimeout(id)
  })
  if (import.meta.hot) import.meta.hot.dispose(cancelMount)
} else {
  mount()
}
