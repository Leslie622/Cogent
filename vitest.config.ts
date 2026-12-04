// 测试统一收在 tests/，按执行环境分三个 project（docs/模块/测试.md）：
// - node  ：host / shared / electron 的源码级测试，node 环境；
// - web   ：渲染层单元 + 组件，jsdom（组件渲染需要 DOM；纯逻辑测试顺带同环境，
//           免再拆一份配置）；setup-web 挂 jest-dom 匹配器；
// - integration：mock SSE + 真构建产物 out/main/host.js，
//           各文件自带子进程与动态回环端口；当前保留串行运行，避免共享 SDK 缓存争用，
//           timeout 放宽；global-setup 守卫构建产物新鲜度，缺失或过期先 build。
// alias 与 tsconfig paths 对齐（@ → renderer，@shared → shared）—— 运行时
// Vitest 不读 tsconfig paths，需在此声明同款。
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src/renderer/src', import.meta.url)),
      '@shared': fileURLToPath(new URL('./src/shared', import.meta.url))
    }
  },
  test: {
    projects: [
      {
        test: {
          name: 'node',
          environment: 'node',
          include: ['tests/host/**/*.test.ts', 'tests/shared/**/*.test.ts', 'tests/electron/**/*.test.ts', 'tests/packaging/**/*.test.ts'],
          // 默认 5s 在慢 runner 上会把 spawn 子进程、PDF 解析这类本机 2–3s 的用例随机推过线；放宽不逐用例打补丁
          testTimeout: 20_000,
          hookTimeout: 20_000
        }
      },
      {
        test: {
          name: 'web',
          environment: 'jsdom',
          include: ['tests/renderer/**/*.test.{ts,tsx}'],
          setupFiles: ['tests/setup-web.ts']
        }
      },
      {
        test: {
          name: 'integration',
          environment: 'node',
          include: ['tests/integration/**/*.test.ts'],
          fileParallelism: false,
          testTimeout: 300_000,
          hookTimeout: 120_000,
          globalSetup: ['tests/integration/_support/global-setup.ts']
        }
      }
    ]
  }
})
