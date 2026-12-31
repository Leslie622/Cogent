/** 主动网络探测与网页抓取共用的地址边界：拒元数据/特殊地址及内部私有服务端口，支持 DNS 结果绑定连接与主进程→Host 端口同步。 */
import type { LookupOptions } from 'node:dns'
import { lookup } from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'

export type InternalEndpointDeltaOp = 'add' | 'remove'

export interface InternalEndpointSnapshot {
  generationId: string
  seq: number
  ports: readonly number[]
}

export interface InternalEndpointDelta {
  generationId: string
  seq: number
  op: InternalEndpointDeltaOp
  port: number
}

const localInternalPorts = new Map<number, number>()
const remoteInternalPorts = new Set<number>()
const endpointListeners = new Set<(event: { op: InternalEndpointDeltaOp; port: number }) => void>()
let remoteSync: { generationId?: string; lastSeq: number; ready: boolean } = { lastSeq: -1, ready: false }

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535
}

function emitEndpointChange(op: InternalEndpointDeltaOp, port: number): void {
  for (const listener of [...endpointListeners]) {
    try {
      listener({ op, port })
    } catch {
      // 隔离单个同步监听器的异常，不影响服务登记/释放与其它监听器。
    }
  }
}

export function reserveInternalEndpoint(port: number): () => void {
  if (!isValidPort(port)) throw new Error(`内部服务端口非法: ${String(port)}`)
  const prev = localInternalPorts.get(port) ?? 0
  localInternalPorts.set(port, prev + 1)
  if (prev === 0) emitEndpointChange('add', port)
  let active = true
  return () => {
    if (!active) return
    active = false
    const current = localInternalPorts.get(port)
    if (current === undefined) return
    const count = current - 1
    if (count === 0) {
      localInternalPorts.delete(port)
      emitEndpointChange('remove', port)
    } else {
      localInternalPorts.set(port, count)
    }
  }
}

export function listLocalInternalEndpoints(): number[] {
  return [...localInternalPorts.keys()].sort((a, b) => a - b)
}

export function listAllInternalEndpoints(): number[] {
  return [...new Set([...localInternalPorts.keys(), ...remoteInternalPorts])].sort((a, b) => a - b)
}

export function isInternalEndpointPort(port: number): boolean {
  return localInternalPorts.has(port) || remoteInternalPorts.has(port)
}

export function onInternalEndpointsChanged(listener: (event: { op: InternalEndpointDeltaOp; port: number }) => void): () => void {
  endpointListeners.add(listener)
  return () => { endpointListeners.delete(listener) }
}

/** 用同代 Main 的初始快照重建远端内部端口集合（重启/重连时覆盖旧状态）。 */
export function syncRemoteInternalEndpoints(snapshot: InternalEndpointSnapshot): void {
  remoteInternalPorts.clear()
  for (const port of snapshot.ports) {
    if (isValidPort(port)) remoteInternalPorts.add(port)
  }
  remoteSync = { generationId: snapshot.generationId, lastSeq: snapshot.seq, ready: true }
}

/** 应用同代 Main 的增量端口更新；旧代或乱序/重复序号会被忽略并返回 false。 */
export function applyRemoteInternalEndpointDelta(delta: InternalEndpointDelta): boolean {
  if (!remoteSync.ready || delta.generationId !== remoteSync.generationId) return false
  if (!Number.isSafeInteger(delta.seq) || delta.seq <= remoteSync.lastSeq) return false
  if (!isValidPort(delta.port)) return false
  remoteSync.lastSeq = delta.seq
  if (delta.op === 'add') remoteInternalPorts.add(delta.port)
  else remoteInternalPorts.delete(delta.port)
  return true
}

export function hasRemoteInternalEndpointSnapshot(): boolean {
  return remoteSync.ready
}

export function resetRemoteInternalEndpoints(): void {
  remoteInternalPorts.clear()
  remoteSync = { lastSeq: -1, ready: false }
}

const forbidden = new BlockList()
for (const [address, bits] of [['0.0.0.0', 8], ['169.254.0.0', 16], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) forbidden.addSubnet(address, bits, 'ipv4')
for (const [address, bits] of [['::', 128], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['2002::', 16]] as const) forbidden.addSubnet(address, bits, 'ipv6')
forbidden.addAddress('100.100.100.200', 'ipv4')
forbidden.addAddress('fd00:ec2::254', 'ipv6')

const loopback = new BlockList()
loopback.addSubnet('127.0.0.0', 8, 'ipv4')
loopback.addAddress('::1', 'ipv6')

const privateNetwork = new BlockList()
for (const [address, bits] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['100.64.0.0', 10]] as const) privateNetwork.addSubnet(address, bits, 'ipv4')
privateNetwork.addSubnet('fc00::', 7, 'ipv6')

const METADATA_HOSTNAMES = new Set(['metadata.google.internal', 'metadata.goog', 'instance-data.ec2.internal'])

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

/** 剥离方括号与 IPv6 作用域后缀（%eth0 / %25eth0），再将内嵌 IPv4 写法归一。 */
export function canonicalEndpointAddress(address: string): { ip: string; family: 'ipv4' | 'ipv6' } {
  const unbracketed = address.replace(/^\[|\]$/g, '')
  const zoneIndex = unbracketed.indexOf('%')
  const value = zoneIndex >= 0 ? unbracketed.slice(0, zoneIndex) : unbracketed
  const mapped = mappedIPv4(value)
  if (mapped !== undefined) return { ip: mapped, family: 'ipv4' }
  return { ip: value, family: isIP(value) === 6 ? 'ipv6' : 'ipv4' }
}

function buildLocalInterfaceBlockList(): BlockList {
  const local = new BlockList()
  for (const item of Object.values(networkInterfaces()).flat()) {
    if (item === undefined) continue
    const mapped = canonicalEndpointAddress(item.address)
    if (isIP(mapped.ip) !== 0) local.addAddress(mapped.ip, mapped.family)
  }
  return local
}

export function isMetadataHostname(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  return METADATA_HOSTNAMES.has(normalized)
}

export function isForbiddenEndpointAddress(address: string): boolean {
  const { ip, family } = canonicalEndpointAddress(address)
  if (isIP(ip) === 0) return true
  return forbidden.check(ip, family)
}

export function isLoopbackAddress(address: string): boolean {
  const { ip, family } = canonicalEndpointAddress(address)
  if (isIP(ip) === 0) return false
  return loopback.check(ip, family)
}

export function isLocalInterfaceAddress(address: string): boolean {
  const { ip, family } = canonicalEndpointAddress(address)
  if (isIP(ip) === 0) return false
  return buildLocalInterfaceBlockList().check(ip, family)
}

export function isLoopbackOrLocalAddress(address: string): boolean {
  const { ip, family } = canonicalEndpointAddress(address)
  if (isIP(ip) === 0) return false
  return loopback.check(ip, family) || buildLocalInterfaceBlockList().check(ip, family)
}

export function isPrivateOrLoopbackAddress(address: string): boolean {
  const { ip, family } = canonicalEndpointAddress(address)
  if (isIP(ip) === 0) return false
  return loopback.check(ip, family) || privateNetwork.check(ip, family) || buildLocalInterfaceBlockList().check(ip, family)
}

export function classifyEndpointAddress(address: string): 'loopback' | 'private' | 'public' {
  const { ip, family } = canonicalEndpointAddress(address)
  if (isIP(ip) === 0) return 'public'
  if (loopback.check(ip, family)) return 'loopback'
  if (privateNetwork.check(ip, family) || buildLocalInterfaceBlockList().check(ip, family)) return 'private'
  return 'public'
}

export function isLoopbackOrLocalHostname(hostname: string): boolean {
  const unbracketed = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  const zoneIndex = unbracketed.indexOf('%')
  const stripped = zoneIndex >= 0 ? unbracketed.slice(0, zoneIndex) : unbracketed
  if (stripped === 'localhost' || stripped.endsWith('.localhost')) return true
  if (isIP(stripped) !== 0) return isLoopbackOrLocalAddress(stripped)
  return false
}

export function effectiveUrlPort(url: URL): number {
  return Number(url.port || (url.protocol === 'https:' ? 443 : 80))
}

export function assertEndpointAddress(address: string, port: number, label = '模型端点'): void {
  const { ip, family } = canonicalEndpointAddress(address)
  if (isIP(ip) === 0) throw new Error(`${label}地址无效`)
  if (forbidden.check(ip, family)) throw new Error(`${label}不允许云元数据、链路本地或特殊网络地址`)
  // 网卡地址可能是 IPv4-mapped 或带作用域写法；统一用 net 的地址归一后再比较，不能按字符串字面相等。
  if (isInternalEndpointPort(port) && (loopback.check(ip, family) || buildLocalInterfaceBlockList().check(ip, family))) {
    throw new Error(`${label}不能连接 Cogent 内部服务端口`)
  }
}

export function assertEndpointUrl(url: URL, label = '模型端点'): void {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`${label}仅支持 HTTP(S)`)
  if (url.username || url.password) throw new Error(`${label}不能包含URL凭据`)
  const unbracketed = url.hostname.replace(/^\[|\]$/g, '')
  const zoneIndex = unbracketed.indexOf('%')
  const stripped = zoneIndex >= 0 ? unbracketed.slice(0, zoneIndex) : unbracketed
  if (isMetadataHostname(stripped)) throw new Error(`${label}不允许云元数据地址`)
  const port = effectiveUrlPort(url)
  if (!isValidPort(port)) throw new Error(`${label}端口非法`)
  if (isIP(stripped)) assertEndpointAddress(unbracketed, port, label)
  else if (isInternalEndpointPort(port) && isLoopbackOrLocalHostname(stripped)) {
    throw new Error(`${label}不能连接 Cogent 内部服务端口`)
  }
}

export interface ResolvedEndpointAnswer {
  address: string
  family: number
}

/** 构造绑定已核验 DNS 答案的 lookup 钩子，建立连接前二次复核，消除校验与连接之间的重绑定窗口。 */
export function createPinnedLookup(answers: readonly ResolvedEndpointAnswer[], port: number, label = '模型端点') {
  return (
    _name: string,
    options: LookupOptions,
    callback: (err: NodeJS.ErrnoException | null, address: string | Array<{ address: string; family: number }>, family?: number) => void
  ): void => {
    try {
      for (const answer of answers) assertEndpointAddress(answer.address, port, label)
    } catch (error) {
      callback(error instanceof Error ? error : new Error(`${label}已失效`), '', 0)
      return
    }
    const requestedFamily = options.family === 4 || options.family === 'IPv4'
      ? 4
      : options.family === 6 || options.family === 'IPv6'
        ? 6
        : undefined
    const addresses = requestedFamily !== undefined
      ? answers.filter(answer => answer.family === requestedFamily)
      : [...answers]
    if (addresses.length === 0) {
      callback(new Error(`${label}地址族不匹配`), '', 0)
      return
    }
    if (options.all) callback(null, addresses.map(answer => ({ address: answer.address, family: answer.family })))
    else callback(null, addresses[0].address, addresses[0].family)
  }
}

/** 解析目标地址（字面 IP 不触发 DNS，域名走系统解析器，支持 AbortSignal）。 */
export async function resolveEndpointAddresses(
  hostname: string,
  port: number,
  signal?: AbortSignal | null,
  label = '模型端点'
): Promise<ResolvedEndpointAnswer[]> {
  const unbracketed = hostname.replace(/^\[|\]$/g, '')
  const zoneIndex = unbracketed.indexOf('%')
  const stripped = zoneIndex >= 0 ? unbracketed.slice(0, zoneIndex) : unbracketed
  const literalFamily = isIP(stripped)
  const resolving = literalFamily !== 0
    ? Promise.resolve([{ address: unbracketed, family: literalFamily }])
    : lookup(stripped, { all: true })
  const answers = await new Promise<ResolvedEndpointAnswer[]>((resolve, reject) => {
    const abort = (): void => {
      signal?.removeEventListener('abort', abort)
      reject(new Error(`${label}解析已取消`))
    }
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) {
      abort()
      return
    }
    resolving.then(
      value => { signal?.removeEventListener('abort', abort); resolve(value) },
      error => { signal?.removeEventListener('abort', abort); reject(error instanceof Error ? error : new Error(`${label}解析失败`)) }
    )
  })
  if (answers.length === 0) throw new Error(`${label}没有可用地址`)
  for (const answer of answers) assertEndpointAddress(answer.address, port, label)
  signal?.throwIfAborted()
  return answers
}

/** 仅供模型目录GET；不用全局fetch二次DNS，保持原hostname用于TLS证书与Host，禁止跳转及超大响应。 */
export const fetchModelEndpoint: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  assertEndpointUrl(url)
  const port = effectiveUrlPort(url)
  const answers = await resolveEndpointAddresses(url.hostname, port, init?.signal)
  const headers = Object.fromEntries(new Headers(init?.headers).entries())
  headers['accept-encoding'] = 'identity'
  return await new Promise<Response>((resolve, reject) => {
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
      method: 'GET',
      headers,
      signal: init?.signal ?? undefined,
      lookup: createPinnedLookup(answers, port)
    }, response => {
      if ((response.statusCode ?? 0) >= 300 && (response.statusCode ?? 0) < 400) {
        response.destroy()
        reject(new Error('模型目录不允许重定向'))
        return
      }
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
        try {
          resolve(new Response(status === 204 || status === 205 ? null : Buffer.concat(chunks), { status, headers: { 'content-type': 'application/json' } }))
        } catch (error) {
          reject(error instanceof Error ? error : new Error('模型端点响应无效'))
        }
      })
    })
    request.once('error', reject)
    request.end()
  })
}
