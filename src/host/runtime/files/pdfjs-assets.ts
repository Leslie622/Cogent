/** Node PDF.js 的离线资源；其读取工厂直接调用 fs，必须传磁盘路径而非 file:// 字符串。 */
import { accessSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

export function nodePdfjsAssets(): { cMapUrl: string; cMapPacked: true; standardFontDataUrl: string; wasmUrl: string; useWorkerFetch: false } {
  const root = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'))
  const resource = (directory: string): string => {
    const path = join(root, directory)
    accessSync(path)
    return path.replace(/\\/g, '/') + '/'
  }
  return { cMapUrl: resource('cmaps'), cMapPacked: true, standardFontDataUrl: resource('standard_fonts'), wasmUrl: resource('wasm'), useWorkerFetch: false }
}
