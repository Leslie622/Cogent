/** 只声明开发预转换实际消费的 Vite 端口，供 TypeScript 测试验证。 */
import type { DevEnvironment, TransformResult } from 'vite'

export declare function preparePluginRenderer(server: {
  environments: {
    client: Pick<DevEnvironment, 'waitForRequestsIdle'> & {
      transformRequest(url: string): Promise<Pick<TransformResult, 'code'> | null>
      moduleGraph: {
        idToModuleMap: { readonly size: number }
        getModuleByUrl(url: string): Promise<{ type: 'js' | 'css' | 'asset'; importedModules: Iterable<{ url: string }> } | undefined>
      }
    }
  }
}, options?: {
  onProgress?: (stage: 'entry-start' | 'entry-ready' | 'imports-start' | 'imports-ready') => void
}): Promise<{ elapsedMs: number; modules: number }>
