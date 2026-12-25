/** 完全自包含的静态文档构建；不依赖主应用的 src/ 或外部字体资源。 */
import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { LikeC4 } from 'likec4'
import { LikeC4VitePlugin } from 'likec4/vite-plugin'
import { defineConfig } from 'vite'
import { viteSingleFile } from 'vite-plugin-singlefile'

const workspace = fileURLToPath(new URL('./模型', import.meta.url))
const viewsModule = 'virtual:architecture-views'

export default defineConfig(({ command }) => ({
  base: './',
  server: {
    fs: { allow: [fileURLToPath(new URL('./', import.meta.url))] },
  },
  plugins: [
    command === 'serve' && LikeC4VitePlugin({ workspace, throwIfInvalid: true }),
    {
      name: 'architecture-views',
      resolveId(id) {
        if (id === viewsModule) return '\0' + id
      },
      async load(id) {
        if (id !== '\0' + viewsModule) return
        // 开发时保留 LikeC4 热更新。离线画布只消费布局视图，无需再内联元素关系表及模型运行时。
        if (command === 'serve') return `
          import { useLikeC4Model } from 'likec4:single-project'
          export const useLayoutedView = id => useLikeC4Model().view(id).$layouted
        `
        const instance = await LikeC4.fromWorkspace(workspace, { throwIfInvalid: true })
        try {
          const model = await instance.layoutedModel()
          const views = Object.fromEntries([...model.views()].map(view => [view.id, view.$layouted]))
          return `const views = ${JSON.stringify(views)}; export const useLayoutedView = id => views[id]`
        } finally {
          await instance.dispose()
        }
      },
    },
    react(),
    tailwindcss(),
    viteSingleFile(),
  ],
  build: { target: 'es2022', reportCompressedSize: false },
}))
