/** 原生适配器停止失败保留资料锁；明确重试只执行失败 owner，生命周期不能重新启用。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { NativeDelayedWorkspaceContext } from '@im3/plugin-sdk'
import { createImFixture } from '@im3/plugin-sdk/fixtures'
import type { BrowserWindow, Session, WebContents } from 'electron'
import { expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  disposed: vi.fn(() => Promise.resolve()), revoke: vi.fn(), start: vi.fn(() => Promise.resolve()),
  releaseContents: vi.fn(), releasePresentation: vi.fn()
}))
vi.mock('electron', () => ({
  BrowserWindow: class {},
  app: { on: vi.fn(), removeListener: vi.fn() },
  webContents: { getAllWebContents: () => [] }
}))
vi.mock('../../../../src/electron/main/application/runtime', () => ({
  createApplicationRuntime: () => ({ host: {}, start: mocks.start, dispose: mocks.disposed, revoke: mocks.revoke })
}))
vi.mock('../../../../src/electron/main/ipc/trusted', () => ({ handleTrusted: vi.fn(), registerTrustedContents: vi.fn() }))
vi.mock('../../../../src/electron/main/app-permissions', () => ({ installApplicationPermissionHandlers: vi.fn() }))
import { activate } from '../../../../src/electron/main/plugin/plugin-entry'
import { acquireStorageLease, closeStorageLease } from '../../../../src/node/storage-lease'

it('失败销毁可重试并交还实际 shell 锁，成功订阅释放器不会被重新执行', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cogent-dispose-retry-'))
  const primary = { isDestroyed: () => false } as WebContents
  const controller = new AbortController()
  const ctx = {
    im: createImFixture().im,
    identity: { id: 'cogent', version: '1.0.0', generation: 1, accountScope: 'A' },
    paths: { install: root, data: root, cache: join(root, 'cache'), temp: join(root, 'temp') },
    desktopUserData: root, lifecycle: { signal: controller.signal, onDispose: vi.fn() }, getContainer: () => null,
    views: {
      primaryContents: primary, setWindowChrome: vi.fn(),
      subscribeContents: () => mocks.releaseContents,
      subscribePresentation: () => mocks.releasePresentation,
      getPresentation: () => ({ mode: 'embedded' }),
    },
    sessions: { ui: () => ({}) },
  } as unknown as NativeDelayedWorkspaceContext<WebContents, BrowserWindow, Session>
  mocks.disposed.mockRejectedValueOnce(new Error('host still alive'))
  try {
    const stop = await activate(ctx)
    await expect(stop()).rejects.toThrow('host still alive')
    expect(mocks.revoke).toHaveBeenCalledOnce()
    await expect(acquireStorageLease(root, 'shell')).rejects.toThrow('占用')
    await stop()
    const handedBack = await acquireStorageLease(root, 'shell')
    await closeStorageLease(handedBack)
    expect(mocks.disposed).toHaveBeenCalledTimes(2)
    expect(mocks.releaseContents).toHaveBeenCalledOnce()
    expect(mocks.releasePresentation).toHaveBeenCalledOnce()
    expect(mocks.start).toHaveBeenCalledOnce()
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('装配抛错且首次清理失败时，宿主仍能重试并交还真实 shell 锁', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cogent-failed-activation-'))
  const onDispose = vi.fn<(close: () => Promise<void>) => void>()
  const ctx = {
    im: createImFixture().im,
    identity: { id: 'cogent', accountScope: 'A' }, paths: { install: root, data: root },
    desktopUserData: root, lifecycle: { signal: new AbortController().signal, onDispose },
    views: { primaryContents: { isDestroyed: () => false }, setWindowChrome: vi.fn(),
      subscribeContents: () => vi.fn(), subscribePresentation: () => { throw new Error('view revoked') } },
    sessions: { ui: () => ({}) }
  } as unknown as NativeDelayedWorkspaceContext<WebContents, BrowserWindow, Session>
  mocks.disposed.mockRejectedValueOnce(new Error('one-time dispose error'))
  try {
    await expect(activate(ctx)).rejects.toThrow('装配与回收失败')
    await expect(acquireStorageLease(root, 'shell')).rejects.toThrow('占用')
    await onDispose.mock.calls[0][0]()
    const lease = await acquireStorageLease(root, 'shell')
    await closeStorageLease(lease)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
