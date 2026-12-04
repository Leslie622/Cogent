/** 构建后真实 Host：宽工作区和文件上下文仍不能读私有数据，普通文件保留。 */
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { PROTOCOL_VERSION } from '../../src/protocol'
import type { FileDescriptor } from '../../src/shared/files'
import type { FileViewContext } from '../../src/shared/file-views'
import { makeTempDir, removeDir, startEngine } from './_support/harness'

it('真实 files/fileViews 拒绝应用私有目录、profile、敏感路径及链接，宽根普通文件仍读到真实内容', async () => {
  const root = makeTempDir('cogent-private-host-'), home = join(root, 'app-data'), profile = join(root, 'profile')
  mkdirSync(home); mkdirSync(profile); mkdirSync(join(root, '.ssh'))
  writeFileSync(join(home, 'private-note.txt'), 'SYNTHETIC-PRIVATE-BYTES')
  writeFileSync(join(profile, 'Cookies'), 'SYNTHETIC-PROFILE-BYTES')
  writeFileSync(join(root, '.ssh', 'id_ed25519'), 'SYNTHETIC-KEY-BYTES')
  writeFileSync(join(root, '普通.txt'), 'NORMAL-LOCAL-CONTENT')
  const alias = join(root, 'public-looking'); symlinkSync(home, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const engine = startEngine(home, { COGENT_DESKTOP_USER_DATA: profile })
  try {
    expect((await engine.send('initialize', { client: 'file-private-boundary-test', protocolVersion: PROTOCOL_VERSION })).error).toBeUndefined()
    const sessionId = (await engine.send('session.create', { cwd: root })).result!.id!
    const ordinary = await engine.send<FileDescriptor>('files.resolve', { sessionId, rawTarget: join(root, '普通.txt') })
    expect(ordinary.error).toBeUndefined()
    const read = await engine.send<{ text: string }>('files.readText', { sessionId, fileId: ordinary.result!.fileId, version: ordinary.result!.version, operationId: crypto.randomUUID() })
    expect(read.result?.text).toBe('NORMAL-LOCAL-CONTENT')
    const paths = [join(home, 'private-note.txt'), join(profile, 'Cookies'), join(root, '.ssh/id_ed25519'), join(alias, 'private-note.txt')]
    for (const path of paths) {
      const blocked = await engine.send('files.resolve', { sessionId, rawTarget: path })
      expect(blocked.error?.message).toContain('私有目录或敏感')
    }
    const context = await engine.send<FileViewContext>('fileViews.registerContext', { windowId: 1, scopeId: 'draft:private-test', roots: [{ id: 'root', name: 'root', path: root, kind: 'directory' }] })
    expect(context.error).toBeUndefined()
    const lease = await engine.send('fileViews.acquire', { windowId: 1, source: { kind: 'context', contextId: context.result!.contextId, path: paths[0] }, operationId: crypto.randomUUID() })
    expect(lease.error?.message).toContain('私有目录或敏感')
  } finally { await engine.stop(); removeDir(root) }
})
