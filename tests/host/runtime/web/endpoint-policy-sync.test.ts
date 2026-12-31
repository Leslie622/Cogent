/** M0 端点边界与主进程→Host 内部端口同步回归：覆盖 IPv6 作用域、五类端口快照/增量、旧代重放与释放复用。 */
import { afterEach, describe, expect, it } from 'vitest'
import {
  applyRemoteInternalEndpointDelta,
  assertEndpointAddress,
  assertEndpointUrl,
  hasRemoteInternalEndpointSnapshot,
  isInternalEndpointPort,
  listAllInternalEndpoints,
  listLocalInternalEndpoints,
  onInternalEndpointsChanged,
  reserveInternalEndpoint,
  resetRemoteInternalEndpoints,
  syncRemoteInternalEndpoints
} from '../../../../src/node/endpoint-policy'
import { HttpFetchProvider, WebRuntime } from '../../../../src/host/runtime/web'

afterEach(() => {
  resetRemoteInternalEndpoints()
})

describe('IPv6 作用域与内部端口保护', () => {
  it('剥离 %zone 后缀后仍识别链路本地、元数据映射与回环内部端口', () => {
    expect(() => assertEndpointAddress('fe80::1%eth0', 80, '目标地址')).toThrow('特殊网络地址')
    expect(() => assertEndpointAddress('fe80::1%25eth0', 443, '目标地址')).toThrow('特殊网络地址')
    expect(() => assertEndpointAddress('::ffff:169.254.169.254%eth0', 80, '目标地址')).toThrow('特殊网络地址')

    const release = reserveInternalEndpoint(24567)
    try {
      expect(() => assertEndpointAddress('::1%lo0', 24567, '目标地址')).toThrow('目标地址不能连接 Cogent 内部服务端口')
      expect(() => assertEndpointAddress('::ffff:127.0.0.1%lo0', 24567, '目标地址')).toThrow('内部服务')
      expect(() => assertEndpointUrl(new URL('http://localhost:24567/json/list'), '目标地址')).toThrow('内部服务')
      // 其他公网地址的同号端口允许读取
      expect(() => assertEndpointAddress('93.184.216.34', 24567, '目标地址')).not.toThrow()
    } finally {
      release()
    }
    expect(() => assertEndpointAddress('::1%lo0', 24567, '目标地址')).not.toThrow()
  })

  it('本地登记引用计数仅在 0->1 和 1->0 触发变更通知', () => {
    const events: Array<{ op: string; port: number }> = []
    const detach = onInternalEndpointsChanged((ev) => events.push(ev))
    const r1 = reserveInternalEndpoint(34561)
    const r2 = reserveInternalEndpoint(34561)
    try {
      expect(listLocalInternalEndpoints()).toContain(34561)
      expect(events).toEqual([{ op: 'add', port: 34561 }])
      r1()
      r1()
      expect(isInternalEndpointPort(34561)).toBe(true)
      expect(events).toEqual([{ op: 'add', port: 34561 }])
      r2()
      expect(isInternalEndpointPort(34561)).toBe(false)
      expect(events).toEqual([{ op: 'add', port: 34561 }, { op: 'remove', port: 34561 }])
    } finally {
      r1()
      r2()
      detach()
    }
  })

  it('合并五类端口快照与增量同步，忽略旧代/乱序消息并支持重启重建', () => {
    // 模拟：Host 本地 3 类（HTTP / FileLeaseBridge / OAuth）+ Main 2 类（ExtensionBridge / P6.2 隔离浏览器 CDP）
    const releases = [
      reserveInternalEndpoint(41001),
      reserveInternalEndpoint(41002),
      reserveInternalEndpoint(41003)
    ]
    try {
      expect(hasRemoteInternalEndpointSnapshot()).toBe(false)
      syncRemoteInternalEndpoints({ generationId: 'gen-1', seq: 0, ports: [41004, 41005] })
      expect(hasRemoteInternalEndpointSnapshot()).toBe(true)
      expect(listAllInternalEndpoints()).toEqual(expect.arrayContaining([41001, 41002, 41003, 41004, 41005]))

      // 隔离浏览器 CDP 端口在途变更（新增 + 释放）
      expect(applyRemoteInternalEndpointDelta({ generationId: 'gen-1', seq: 1, op: 'add', port: 41006 })).toBe(true)
      expect(isInternalEndpointPort(41006)).toBe(true)
      // 重复序号与旧代消息必须忽略
      expect(applyRemoteInternalEndpointDelta({ generationId: 'gen-1', seq: 1, op: 'remove', port: 41006 })).toBe(false)
      expect(applyRemoteInternalEndpointDelta({ generationId: 'gen-0', seq: 99, op: 'remove', port: 41006 })).toBe(false)
      expect(isInternalEndpointPort(41006)).toBe(true)

      expect(applyRemoteInternalEndpointDelta({ generationId: 'gen-1', seq: 2, op: 'remove', port: 41006 })).toBe(true)
      expect(isInternalEndpointPort(41006)).toBe(false)

      // 进程重启重建快照，丢弃上一代端口
      syncRemoteInternalEndpoints({ generationId: 'gen-2', seq: 0, ports: [42004] })
      expect(isInternalEndpointPort(41004)).toBe(false)
      expect(isInternalEndpointPort(41005)).toBe(false)
      expect(isInternalEndpointPort(42004)).toBe(true)
      expect(applyRemoteInternalEndpointDelta({ generationId: 'gen-1', seq: 10, op: 'add', port: 41004 })).toBe(false)
    } finally {
      for (const rel of releases) rel()
    }
  })

  it('桌面模式未收到端口快照前禁止抓取，显式启用的无头独立 stdio 不被阻塞', () => {
    const runtime = new WebRuntime([new HttpFetchProvider()])
    expect(runtime.canFetch({
      callerKind: 'desktop',
      nativeWebEnabled: true,
      envDisabled: false,
      desktopMode: true,
      portSnapshotReady: false
    })).toBe(false)
    expect(runtime.canFetch({
      callerKind: 'desktop',
      nativeWebEnabled: true,
      envDisabled: false,
      desktopMode: true,
      portSnapshotReady: true
    })).toBe(true)
    expect(runtime.canFetch({
      callerKind: 'headless-stdio',
      nativeWebEnabled: true,
      envDisabled: false,
      desktopMode: false,
      portSnapshotReady: false
    })).toBe(true)
    expect(runtime.canFetch({
      callerKind: 'restricted',
      nativeWebEnabled: true,
      envDisabled: false,
      desktopMode: false,
      portSnapshotReady: true
    })).toBe(false)
    expect(runtime.canFetch({
      callerKind: 'desktop',
      nativeWebEnabled: true,
      envDisabled: true,
      desktopMode: true,
      portSnapshotReady: true
    })).toBe(false)
  })
})
