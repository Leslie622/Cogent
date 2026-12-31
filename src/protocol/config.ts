/** config领域的wire契约；只依赖协议内类型，运行时实现留在负责进程。 */


/**
 * 引擎协议的领域契约类型：配置、搜索、标题、附件、文件、产物与文件视图的纯 wire 形状。
 *
 * 边界纪律：
 * - 零运行时依赖，不 import shared / host / electron / renderer；
 * - shared/ 单向从 protocol/ 复导出这些 wire 类型，保证依赖方向严格为
 *   renderer → shared → protocol ← host。
 */

// ———— 业务配置 ————

export interface SessionDefaults {
  defaultPermissionMode: 'ask' | 'auto'
  /** 原生联网总开关（缺省按启用处理，保持旧盘兼容；启动环境变量可强制关闭）。 */
  nativeWebEnabled?: boolean
}

export interface DefaultsMethods {
  'session.defaults.get': { params: Record<string, never>; result: SessionDefaults }
  'session.defaults.set': { params: Partial<SessionDefaults>; result: SessionDefaults }
}
