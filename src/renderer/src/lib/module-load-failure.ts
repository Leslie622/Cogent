/** 呈现失败分类：动态 import（chunk）加载失败。
    chunk 取不到时，依赖内的 React.lazy 不会再发请求，同一个 rejection 被每次渲染重抛，
    重挂显示树必然复现，错误边界据此改给整页重载出口。
    报文取自 Chromium「Failed to fetch dynamically imported module」、
    Firefox「error loading dynamically imported module」、Safari「Importing a module script failed」。
    纯谓词单独成模块：错误边界文件只导出组件，才能保持 Fast Refresh 自接受。 */
export function isModuleLoadFailure(error: unknown): boolean {
  const message = (error as { message?: unknown } | null)?.message
  return typeof message === 'string' && /dynamically imported module|module script failed/i.test(message)
}
