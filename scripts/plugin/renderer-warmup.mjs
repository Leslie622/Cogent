/** 插件联调只预转换 renderer 静态依赖，不执行页面、业务初始化或 Host。 */
import { isCSSRequest } from 'vite'

export async function preparePluginRenderer(server, { onProgress = () => {} } = {}) {
  const started = performance.now()
  const client = server.environments.client
  let timer
  let canceled = false
  const timeout = new Promise((_, reject) => {
    // 这是开发准备的故障上限，不是页面性能达标线；超时保留旧链接并明确报错。
    timer = setTimeout(() => reject(new Error('插件 renderer 预转换超时（120 秒），开发链接未更新')), 120_000)
  })
  try {
    await Promise.race([timeout, (async () => {
      onProgress('entry-start')
      const entry = await client.transformRequest('/src/main.tsx')
      if (!entry) throw new Error('插件 renderer 入口无法预转换：/src/main.tsx')
      onProgress('entry-ready')
      // 先让首次 crawl 结束，允许依赖优化器发布输出；该一次性信号不能证明本次图已完成。
      await client.waitForRequestsIdle()
      onProgress('imports-start')
      const pending = ['/src/main.tsx']
      const visited = new Set(pending)
      while (pending.length && !canceled) {
        // 显式等待实际转换结果，错误不能被 Vite 的后台 warmup 吞掉。
        // 包含已发现的动态导入，但只编译，不执行页面或业务初始化。
        const imports = await Promise.all(pending.splice(0, 16).map(async url => {
          const result = await client.transformRequest(url)
          if (!result) throw new Error(`插件 renderer 依赖无法预转换：${url}`)
          const module = await client.moduleGraph.getModuleByUrl(url)
          if (!module) throw new Error(`插件 renderer 转换后缺少模块：${url}`)
          // CSS 的 @import 在入口内合并；图里的样式依赖用于失效追踪，不能脱离主题单独转换。
          if (module.type === 'css' || isCSSRequest(url)) return []
          return [...module.importedModules].map(dependency => dependency.url)
        }))
        for (const url of imports.flat()) if (!visited.has(url)) { visited.add(url); pending.push(url) }
      }
      if (!canceled) onProgress('imports-ready')
    })()])
    return { elapsedMs: Math.round(performance.now() - started), modules: client.moduleGraph.idToModuleMap.size }
  } finally {
    canceled = true
    clearTimeout(timer)
  }
}
