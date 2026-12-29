/** edit 审批目标锁定单测：绑定后即使出现更高优先拼写、原文件消失或目录链接切换，也不能静默改写其他候选。 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { ExtensionToolContext } from '@earendil-works/pi-coding-agent'
import type { ApprovedEditTarget } from '../../../src/host/kernel/approval-bridge'
import { createCogentEditTool } from '../../../src/host/runtime/edit-execution'
import { approvalTargetIdentity } from '../../../src/host/runtime/write-boundary'

const ctx = undefined as unknown as ExtensionToolContext

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cogent-edit-lock-')))
  const ws = join(root, 'workspace')
  const outside = join(root, 'outside')
  mkdirSync(ws)
  mkdirSync(outside)
  dirs.push(root)
  return { root, ws, outside }
}

const bind = (input: string, cwd: string, candidate: string, status: ApprovedEditTarget['status'] = 'present'): ApprovedEditTarget => ({
  input,
  cwd,
  candidate,
  status,
  identity: approvalTargetIdentity(candidate, cwd, 'write')
})

const linkDir = (target: string, path: string): void =>
  symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir')

it('出现更高优先全角空格文件后，仍只编辑已绑定的普通空格文件', async () => {
  const { ws } = setup()
  const ascii = join(ws, 'plan notes.txt')
  const fullwidth = join(ws, 'plan\u3000notes.txt')
  writeFileSync(ascii, 'ascii-before\n')
  const targets = new Map<string, ApprovedEditTarget>([['c1', bind('plan\u3000notes.txt', ws, ascii)]])
  writeFileSync(fullwidth, 'fullwidth-from-write\n')
  const tool = createCogentEditTool(ws, targets)
  await tool.execute('c1', { path: 'plan\u3000notes.txt', edits: [{ oldText: 'ascii-before', newText: 'ascii-after' }] }, undefined, undefined, ctx)
  expect(readFileSync(ascii, 'utf8')).toBe('ascii-after\n')
  expect(readFileSync(fullwidth, 'utf8')).toBe('fullwidth-from-write\n')
})

it('直引号文件消失后拒绝编辑，不回退到弯引号变体', async () => {
  const { ws } = setup()
  const straight = join(ws, "note's.txt")
  const curly = join(ws, 'note\u2019s.txt')
  writeFileSync(straight, 'straight\n')
  writeFileSync(curly, 'curly\n')
  const targets = new Map<string, ApprovedEditTarget>([['c1', bind("note's.txt", ws, straight)]])
  rmSync(straight)
  const tool = createCogentEditTool(ws, targets)
  await expect(tool.execute('c1', { path: "note's.txt", edits: [{ oldText: 'curly', newText: 'hacked' }] }, undefined, undefined, ctx)).rejects.toThrow('已变化')
  expect(readFileSync(curly, 'utf8')).toBe('curly\n')
  expect(existsSync(straight)).toBe(false)
})

it('执行前目录链接改指根外或绑定缺失时拒绝执行', async () => {
  const { ws, outside } = setup()
  const inside = join(ws, 'inside')
  const link = join(ws, 'target-dir')
  mkdirSync(inside)
  writeFileSync(join(inside, 'doc.txt'), 'inside\n')
  writeFileSync(join(outside, 'doc.txt'), 'outside\n')
  linkDir(inside, link)
  const targets = new Map<string, ApprovedEditTarget>([['c1', bind('target-dir/doc.txt', ws, join(link, 'doc.txt'))]])
  rmSync(link)
  linkDir(outside, link)
  const tool = createCogentEditTool(ws, targets)
  await expect(tool.execute('c1', { path: 'target-dir/doc.txt', edits: [{ oldText: 'outside', newText: 'hacked' }] }, undefined, undefined, ctx)).rejects.toThrow('真实位置')
  expect(readFileSync(join(outside, 'doc.txt'), 'utf8')).toBe('outside\n')
  await expect(tool.execute('unbound', { path: 'target-dir/doc.txt', edits: [{ oldText: 'outside', newText: 'hacked' }] }, undefined, undefined, ctx)).rejects.toThrow('缺失')
})

it('绑定时目标不存在、执行前被新建时拒绝编辑', async () => {
  const { ws } = setup()
  const file = join(ws, 'late.txt')
  const targets = new Map<string, ApprovedEditTarget>([['c1', bind('late.txt', ws, file, 'missing')]])
  writeFileSync(file, 'created-later\n')
  const tool = createCogentEditTool(ws, targets)
  await expect(tool.execute('c1', { path: 'late.txt', edits: [{ oldText: 'created-later', newText: 'mutated' }] }, undefined, undefined, ctx)).rejects.toThrow('状态')
  expect(readFileSync(file, 'utf8')).toBe('created-later\n')
})
