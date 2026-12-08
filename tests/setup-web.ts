// web project 统一 setup：
// - jest-dom 匹配器（toBeInTheDocument / toHaveTextContent 等）挂到 vitest expect；
// - RTL 自动清理：官方 auto-cleanup 依赖全局 afterEach（vitest globals 模式），
//   本工程测试一律显式 import（无 globals）→ 在此集中挂一次，组件测试间 DOM 不串场。
// 不 mock window.cogent：桥接 stub 各测试文件自带（不同用例要不同的可编程 fake，
// 全局单例反而碍事）。
// jsdom 不实现 Web Animations；默认没有运行中过渡，具体收尾回归另注入可控 Animation。
import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/react'
import { afterEach } from 'vitest'

Object.defineProperty(Element.prototype, 'getAnimations', {
  configurable: true,
  writable: true,
  value: () => []
})

// jsdom 没有音频设备；通知场景在媒体输出边界空转，精确时序由 notify.test.ts
// 的可控桩断言，真实解码与输出时钟另在 Electron 验证。
class AudioContextStub {
  state: AudioContextState = 'running'
  currentTime = 0
  destination = {}
  resume(): Promise<void> {
    this.state = 'running'
    return Promise.resolve()
  }
  decodeAudioData(): Promise<AudioBuffer> {
    return Promise.resolve({ duration: 0.3 } as AudioBuffer)
  }
  createBufferSource() {
    return {
      buffer: null,
      playbackRate: { value: 1 },
      connect: (): void => {},
      disconnect: (): void => {},
      start: (): void => {},
      stop: (): void => {},
      onended: null
    }
  }
  createGain() {
    return { gain: { value: 1 }, connect: (): void => {}, disconnect: (): void => {} }
  }
}
globalThis.AudioContext = AudioContextStub as unknown as typeof AudioContext

// Shiki 4 的内嵌 WASM 经 Blob.stream() 交给 compileStreaming；jsdom 的 Blob 缺这项浏览器 API。
// 只补流读取，保留 jsdom Blob/File 身份供 FileReader 与附件用例使用。
Object.defineProperty(Blob.prototype, 'stream', {
  configurable: true,
  writable: true,
  value: function (this: Blob) {
    return new ReadableStream({
      start: controller => {
        const reader = new FileReader()
        reader.onload = () => { controller.enqueue(new Uint8Array(reader.result as ArrayBuffer)); controller.close() }
        reader.onerror = () => controller.error(reader.error)
        reader.readAsArrayBuffer(this)
      }
    })
  }
})

// jsdom 不实现 matchMedia；外观 store 的系统明暗订阅与动效偏好都要它。
// 各测试文件仍可 vi.stubGlobal 覆盖自己的返回值。
if (typeof window.matchMedia !== 'function') {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false
    })
  })
}

afterEach(cleanup)
