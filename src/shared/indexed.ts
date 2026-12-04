/** 稀疏键/不可信位置读取明确返回缺项；逐步迁移 noUncheckedIndexedAccess 时保留真实边界类型。 */
export function indexed<T>(values: ArrayLike<T>, key: number): T | undefined
export function indexed<T>(values: Readonly<Record<string, T>>, key: string): T | undefined
export function indexed<T>(values: ArrayLike<T> | Readonly<Record<string, T>>, key: string | number): T | undefined {
  return Object.hasOwn(values, key) ? (values as Readonly<Record<string | number, T | undefined>>)[key] : undefined
}
