// 先保留项目解析，只有裸包缺失才回落到只读工具箱。
export async function resolve(specifier, context, nextResolve) {
  try { return await nextResolve(specifier, context) }
  catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || specifier.startsWith('.') || specifier.startsWith('/') || /^[a-z]+:/i.test(specifier)) throw error
    return nextResolve(specifier, { ...context, parentURL: new URL('./package.json', import.meta.url).href })
  }
}
