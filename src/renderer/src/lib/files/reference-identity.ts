/** 从查看器已取得的内容计算本机定位依据，路径和租约不进快照。 */
import type { FileDescriptor } from '@shared/files'

export interface ReferenceContentSource {
  text: string | null
  url: string | null
  encoding: string | null
}

export async function fileReferenceDigest(value: string | ArrayBuffer): Promise<string> {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

export function fileReferenceOrigin(file: FileDescriptor): Promise<string> {
  const output = file.delivery?.target
  const identity = output === undefined
    ? ['file', file.canonicalKey ?? file.path]
    : ['output', output.turnId, output.revision, output.outputId, output.version]
  return fileReferenceDigest(JSON.stringify(identity))
}

const contentDigests = new WeakMap<ReferenceContentSource, Promise<string>>()

export function fileReferenceContent(preview: ReferenceContentSource): Promise<string> {
  const existing = contentDigests.get(preview)
  if (existing !== undefined) return existing
  const { text, url } = preview
  const pending = text !== null
    ? fileReferenceDigest(JSON.stringify([preview.encoding, text]))
    : url !== null ? fetch(url).then(async response => {
      if (!response.ok) throw new Error('无法读取已显示的文件版本')
      return fileReferenceDigest(await response.arrayBuffer())
    }) : Promise.reject(new Error('文件内容尚未就绪'))
  contentDigests.set(preview, pending)
  void pending.catch(() => contentDigests.delete(preview))
  return pending
}

export function referenceFileLabel(name: string): string {
  return name.split(/[\\/]/).at(-1)?.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 400) || '文件'
}
