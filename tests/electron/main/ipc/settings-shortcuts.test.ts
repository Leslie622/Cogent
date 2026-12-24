/** settings.json 快捷键覆盖的读写归一与写入校验。 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { IPC } from '../../../../src/shared/ipc'

const handlers = vi.hoisted(() => new Map<string, (event: unknown, raw: unknown) => unknown>())
vi.mock('../../../../src/electron/main/ipc/trusted', () => ({
  handleTrusted: (channel: string, listener: (event: unknown, raw: unknown) => unknown) => {
    handlers.set(channel, listener)
  },
}))

import { readSettingsFile, registerSettingsIpc, writeSettingsFile } from '../../../../src/electron/main/ipc/settings'

let root = ''
let oldRoot: string | undefined

beforeEach(() => {
  handlers.clear()
  oldRoot = process.env.COGENT_HOME
  root = mkdtempSync(join(tmpdir(), 'cogent-settings-shortcuts-'))
  process.env.COGENT_HOME = root
})

afterEach(() => {
  if (oldRoot === undefined) delete process.env.COGENT_HOME
  else process.env.COGENT_HOME = oldRoot
  rmSync(root, { recursive: true, force: true })
})

it('写入覆盖并合并保留其余字段；读取丢弃非法、固定项与冲突项', () => {
  writeSettingsFile({ sendShortcut: 'shift+enter', shortcuts: { 'search.open': ['primary', 'j'] } })
  expect(readSettingsFile()).toMatchObject({
    sendShortcut: 'shift+enter',
    shortcuts: { 'search.open': ['primary', 'j'] },
  })

  writeFileSync(join(root, 'settings.json'), JSON.stringify({
    version: 1,
    shortcuts: {
      'search.open': ['primary', 'k'],
      'workspace.newTab': ['primary', 'w'],
      'workspace.switchTabRange': ['primary', 'j'],
      bad: ['primary', 'x'],
    },
  }))
  expect(readSettingsFile().shortcuts).toEqual({ 'search.open': ['primary', 'k'] })
})

it('settings:save 拒绝非法/冲突覆盖并接受合法覆盖', () => {
  registerSettingsIpc()
  const save = handlers.get(IPC.settingsSave)!
  expect(() => save(null, { shortcuts: { 'workspace.newTab': ['primary', 'w'] } })).toThrow()
  expect(() => save(null, { shortcuts: { 'workspace.switchTabRange': ['primary', 'j'] } })).toThrow()
  expect(save(null, { shortcuts: { 'search.open': ['primary', 'j'] } })).toEqual({ ok: true })
  expect(readSettingsFile().shortcuts).toEqual({ 'search.open': ['primary', 'j'] })
})
