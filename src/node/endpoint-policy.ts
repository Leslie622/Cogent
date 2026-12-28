/** 主动网络探测边界：保留本机模型网关，拒元数据/特殊地址及本进程私有服务；DNS结果绑定实际连接。 */
import { lookup } from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'

const internalPorts = new Map<number, number>()
export function reserveInternalEndpoint(port: number): () => void {
  internalPorts.set(port, (internalPorts.get(port) ?? 0) + 1)
  let active = true
  return () => { if (!active) return; active = false; const count = internalPorts.get(port)! - 1; if (count === 0) internalPorts.delete(port); else internalPorts.set(port, count) }
}
const forbidden = new BlockList()
for (const [address, bits] of [['0.0.0.0', 8], ['169.254.0.0', 16], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) forbidden.addSubnet(address, bits, 'ipv4')
for (const [address, bits] of [['::', 128], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['2002::', 16]] as const) forbidden.addSubnet(address, bits, 'ipv6')
forbidden.addAddress('100.100.100.200', 'ipv4')
forbidden.addAddress('fd00:ec2::254', 'ipv6')
const loopback = new BlockList(); loopback.addSubnet('127.0.0.0', 8, 'ipv4'); loopback.addAddress('::1', 'ipv6')
/** IPv6 文本展开为 8 个 16-bit 组；同时接受末尾点分 IPv4，避免压缩/未压缩写法各写一套正则。 */
const ipv6Groups = (value: string): number[] | undefined => {
  let text = value.replace(/^\[|\]$/g, '').toLowerCase()
  const dotted = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text)
  if (dotted !== null) {
    if (isIP(dotted[1]) !== 4) return undefined
    const [a, b, c, d] = dotted[1].split('.').map(Number)
    text = text.slice(0, dotted.index) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  if (!text.includes(':')) return undefined
  const halves = text.split('::')
  if (halves.length > 2) return undefined
  const parse = (part: string): number[] => part === '' ? [] : part.split(':').map(group => /^[0-9a-f]{1,4}$/.test(group) ? Number.parseInt(group, 16) : Number.NaN)
  const left = parse(halves[0]), right = halves.length === 2 ? parse(halves[1]) : []
  if ([...left, ...right].some(Number.isNaN)) return undefined
  if (halves.length === 2) {
    const fill = 8 - left.length - right.length
    return fill < 1 ? undefined : [...left, ...Array<number>(fill).fill(0), ...right]
  }
  return left.length === 8 ? left : undefined
}
/** IPv4-mapped / translated / deprecated IPv4-compatible（::a.b.c.d，排除 :: 与 ::1）按内嵌 IPv4 判定。 */
const mappedIPv4 = (value: string): string | undefined => {
  const groups = ipv6Groups(value)
  if (groups === undefined) return undefined
  const isV4Compatible = groups.slice(0, 6).every(part => part === 0) && !(groups[6] === 0 && groups[7] <= 1)
  const prefixes = [[0, 0, 0, 0, 0, 0xffff], [0, 0, 0, 0, 0xffff, 0], [0, 0, 0, 0xffff, 0, 0]]
  if (!isV4Compatible && !prefixes.some(prefix => prefix.every((part, index) => groups[index] === part))) return undefined
  const high = groups[6], low = groups[7]
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`
}
export function canonicalEndpointAddress(address: string): { ip: string; family: 'ipv4' | 'ipv6' } {
  const value = address.replace(/^\[|\]$/g, '')
  const mapped = mappedIPv4(value)
  if (mapped !== undefined) return { ip: mapped, family: 'ipv4' }
  return { ip: value, family: isIP(value) === 6 ? 'ipv6' : 'ipv4' }
}
export function assertEndpointAddress(address: string, port: number): void {
  const { ip, family } = canonicalEndpointAddress(address)
  if (forbidden.check(ip, family)) throw new Error('模型端点不允许云元数据、链路本地或特殊网络地址')
  // 网卡地址可能是 IPv4-mapped 写法；统一用 net 的地址归一后再比较，不能按字符串字面相等。
  const local = new BlockList()
  for (const item of Object.values(networkInterfaces()).flat()) if (item !== undefined) { const mapped = canonicalEndpointAddress(item.address); local.addAddress(mapped.ip, mapped.family) }
  if (internalPorts.has(port) && (loopback.check(ip, family) || local.check(ip, family))) {
    throw new Error('模型端点不能连接 Cogent 内部服务端口')
  }
}
export function assertEndpointUrl(url: URL): void {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('模型端点仅支持 HTTP(S)')
  if (url.username || url.password) throw new Error('模型端点不能包含URL凭据')
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (['metadata.google.internal', 'metadata.goog', 'instance-data.ec2.internal'].includes(hostname.replace(/\.$/, ''))) throw new Error('模型端点不允许云元数据地址')
  if (isIP(hostname)) assertEndpointAddress(hostname, Number(url.port || (url.protocol === 'https:' ? 443 : 80)))
}
/** 仅供模型目录GET；不用全局fetch二次DNS，保持原hostname用于TLS证书与Host，禁止跳转及超大响应。 */
export const fetchModelEndpoint: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  assertEndpointUrl(url)
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
  const resolving = isIP(hostname) ? Promise.resolve([{ address: hostname, family: isIP(hostname) }]) : lookup(hostname, { all: true })
  const answers = await new Promise<Awaited<typeof resolving>>((resolve, reject) => {
    const signal = init?.signal
    const abort = (): void => { signal?.removeEventListener('abort', abort); reject(new Error('模型端点解析已取消')) }
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    resolving.then(value => { signal?.removeEventListener('abort', abort); resolve(value) }, error => { signal?.removeEventListener('abort', abort); reject(error instanceof Error ? error : new Error('模型端点解析失败')) })
  })
  if (answers.length === 0) throw new Error('模型端点没有可用地址')
  for (const answer of answers) assertEndpointAddress(answer.address, port)
  init?.signal?.throwIfAborted()
  const headers = Object.fromEntries(new Headers(init?.headers).entries())
  headers['accept-encoding'] = 'identity'
  return await new Promise<Response>((resolve, reject) => {
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
      method: 'GET', headers, signal: init?.signal ?? undefined,
      lookup: (_name, options, callback) => {
        try { for (const answer of answers) assertEndpointAddress(answer.address, port) }
        catch (error) { callback(error instanceof Error ? error : new Error('模型端点已失效'), '', 0); return }
        const addresses = options.family ? answers.filter(answer => answer.family === options.family) : answers
        if (addresses.length === 0) { callback(new Error('模型端点地址族不匹配'), '', 0); return }
        if (options.all) callback(null, addresses)
        else callback(null, addresses[0].address, addresses[0].family)
      }
    }, response => {
      if ((response.statusCode ?? 0) >= 300 && (response.statusCode ?? 0) < 400) { response.destroy(); reject(new Error('模型目录不允许重定向')); return }
      let size = 0
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > 2 * 1024 * 1024) response.destroy(new Error('模型目录响应超过2MiB'))
        else chunks.push(chunk)
      })
      response.once('error', reject)
      response.once('end', () => {
        const status = response.statusCode ?? 502
        try { resolve(new Response(status === 204 || status === 205 ? null : Buffer.concat(chunks), { status, headers: { 'content-type': 'application/json' } })) }
        catch (error) { reject(error instanceof Error ? error : new Error('模型端点响应无效')) }
      })
    })
    request.once('error', reject); request.end()
  })
}
