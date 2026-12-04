/** 非 Windows 平台的应用图标：用 Electron 的系统图标能力取图，成功结果按路径缓存。 */
import { app } from 'electron'
import { validIconDataUrl } from '../../../node/file-open-with/contract'

const cache = new Map<string, Promise<string | null>>()

/**
 * `app.getFileIcon` 在 macOS 对 .app bundle、Linux 对图标文件都能取到图片；
 * 失败或非 PNG 一律回退通用图标。成功结果按应用生命周期复用，失败下次重试。
 */
export function readFileIconDataUrl(path: string): Promise<string | null> {
  const cached = cache.get(path)
  if (cached !== undefined) return cached
  const pending = app.getFileIcon(path, { size: 'normal' })
    .then(image => validIconDataUrl(image.isEmpty() ? null : image.toDataURL()))
    .catch(() => null)
  cache.set(path, pending)
  void pending.then((value) => { if (value === null) cache.delete(path) })
  return pending
}
