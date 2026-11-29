/** Main 只定位资源与管理归档，不在壳进程加载解释器或办公引擎。 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
export { RuntimeToolchainManager } from '../../node/runtime-toolchain'
export function resolveHostToolchainEnv(runtimeDir: string | null, officeWorkerPath: string | undefined, toolchainDir?: string): Record<string, string> {
  return {
    ...(runtimeDir !== null && { COGENT_RUNTIME_RESOURCES_DIR: runtimeDir }),
    ...(officeWorkerPath !== undefined && { COGENT_OFFICE_WORKER: officeWorkerPath }),
    ...(toolchainDir !== undefined && { COGENT_TOOLCHAIN_DIR: toolchainDir }),
    ...(runtimeDir !== null && existsSync(join(runtimeDir, 'libreoffice-kit/package.json')) && { COGENT_LIBREOFFICE_KIT_ROOT: join(runtimeDir, 'libreoffice-kit') })
  }
}
