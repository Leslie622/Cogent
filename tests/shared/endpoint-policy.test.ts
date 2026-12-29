/** 真实HTTP连接验证DNS绑定；元数据及内部端口在传输前拒绝，本机模型网关仍可发现。 */
import { createServer } from 'node:http'
import { afterEach, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({ lookup: vi.fn() }))
vi.mock('node:dns/promises', async original => ({ ...await original<typeof import('node:dns/promises')>(), lookup: mocks.lookup }))
import { assertEndpointAddress, assertEndpointUrl, fetchModelEndpoint, reserveInternalEndpoint } from '../../src/node/endpoint-policy'
import { discoverEndpointModels } from '../../src/host/runtime/models/discovery'
afterEach(() => vi.resetAllMocks())
it.each(['http://169.254.169.254', 'http://2852039166', 'http://0xa9fea9fe', 'http://[::ffff:169.254.169.254]', 'http://100.100.100.200', 'http://[fd00:ec2::254]', 'http://[fe80::1]', 'http://0.0.0.0', 'http://224.0.0.1', 'http://metadata.google.internal.'])('特殊/元数据地址%s不能借URL编码访问', url => {
  expect(() => assertEndpointUrl(new URL(url))).toThrow('模型端点')
})
it('内部端口含127别名/映射IPv6拒绝，释放后本机模型服务仍可使用', async () => {
  const release = reserveInternalEndpoint(23123)
  for (const host of ['127.0.0.1', '127.1', '2130706433', '[::1]', '[::ffff:127.0.0.1]']) expect(() => assertEndpointUrl(new URL(`http://${host}:23123`))).toThrow('内部服务')
  mocks.lookup.mockResolvedValue([{ address: '127.0.0.1', family: 4 }])
  await expect(fetchModelEndpoint('http://alias.example:23123')).rejects.toThrow('内部服务')
  release(); release()
  expect(() => assertEndpointUrl(new URL('http://127.1:23123'))).not.toThrow()
})
it('真实模型GET只用一次核验DNS，拒绝混合安全/元数据答案与重定向', async () => {
  let hits = 0
  const server = createServer((request, response) => {
    hits++
    if (request.url === '/redirect/models') { response.writeHead(302, { location: 'http://169.254.169.254' }); response.end(); return }
    response.end(JSON.stringify({ data: [{ id: 'local-model' }] }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address(); if (address === null || typeof address === 'string') throw new Error('未监听')
  const origin = `http://local-gateway.example:${address.port}`
  try {
    mocks.lookup.mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }]).mockResolvedValue([{ address: '169.254.169.254', family: 4 }])
    expect((await discoverEndpointModels({ baseUrl: origin }, () => undefined)).models).toEqual([{ id: 'local-model' }])
    expect(mocks.lookup).toHaveBeenCalledOnce(); expect(hits).toBe(1)
    mocks.lookup.mockResolvedValue([{ address: '127.0.0.1', family: 4 }, { address: '169.254.169.254', family: 4 }])
    await expect(fetchModelEndpoint(origin)).rejects.toThrow('元数据'); expect(hits).toBe(1)
    mocks.lookup.mockResolvedValue([{ address: '127.0.0.1', family: 4 }])
    await expect(fetchModelEndpoint(origin + '/redirect/models')).rejects.toThrow('重定向')
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
})

it('NAT64 与 IPv4-mapped 归一：元数据映射写法被拒，映射的公网地址按 IPv4 正常放行', () => {
  for (const address of ['64:ff9b::a9fe:a9fe', '64:ff9b::169.254.169.254', '64:ff9b:1::a9fe:a9fe', '64:ff9b:1::1']) expect(() => assertEndpointAddress(address, 443)).toThrow('特殊网络地址')
  for (const address of ['::ffff:169.254.169.254', '::ffff:a9fe:a9fe', '::ffff:0:a9fe:a9fe', '::ffff:0:169.254.169.254']) expect(() => assertEndpointAddress(address, 443)).toThrow('特殊网络地址')
  expect(() => assertEndpointAddress('::ffff:8.8.8.8', 443)).not.toThrow()
  expect(() => assertEndpointAddress('::ffff:0:8.8.8.8', 443)).not.toThrow()
  // 未压缩的 mapped/translated 写法不能绕过内嵌 IPv4 判定；公网映射仍按 IPv4 放行。
  for (const address of ['0:0:0:0:0:ffff:a9fe:a9fe', '0:0:0:0:ffff:0:a9fe:a9fe', '0:0:0:ffff:0:0:a9fe:a9fe']) expect(() => assertEndpointAddress(address, 443)).toThrow('特殊网络地址')
  for (const address of ['0:0:0:0:0:ffff:0808:0808', '0:0:0:0:ffff:0:0808:0808', '0:0:0:ffff:0:0:0808:0808']) expect(() => assertEndpointAddress(address, 443)).not.toThrow()
  // 6to4 与弃用的 IPv4-compatible IPv6 同样按特殊/内嵌地址拦截，::1 回环保持可用。
  for (const address of ['2002:a9fe:a9fe::1', '::169.254.169.254', '::a9fe:a9fe']) expect(() => assertEndpointAddress(address, 443)).toThrow('特殊网络地址')
  expect(() => assertEndpointAddress('::1', 443)).not.toThrow()
  const releaseLoopback = reserveInternalEndpoint(23124)
  try {
    expect(() => assertEndpointAddress('::127.0.0.1', 23124)).toThrow('内部服务')
    expect(() => assertEndpointAddress('::1', 23124)).toThrow('内部服务')
  } finally {
    releaseLoopback()
  }
})
