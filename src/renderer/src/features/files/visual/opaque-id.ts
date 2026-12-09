/** opaque sandbox iframe（isSecureContext=false）不暴露 crypto.randomUUID，需用 getRandomValues 生成随机令牌。 */
export function randomVisualId(): string {
  if (typeof (globalThis.crypto as { randomUUID?: unknown }).randomUUID === 'function') return globalThis.crypto.randomUUID()
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}
