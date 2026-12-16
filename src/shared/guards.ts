/** 跨端共享的基础运行时类型守卫（供 Host、main 与 renderer 复用，避免各模块自留私有副本）。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
