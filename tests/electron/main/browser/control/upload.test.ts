/** B3 上传暂存单测：多文件隔离、同名文件不同目录、accept 校验、单选限制、授权拒绝与清理。 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { stageDirectUpload, stageUploadFiles } from '../../../../../src/electron/main/browser/control/upload'

const dirs: string[] = []
const makeDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'cogent-upload-test-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('B3 upload 暂存与直传授权', () => {
  it('支持多文件与不同目录同名文件隔离，并可在 cleanup 后彻底删除临时副本', async () => {
    const root = makeDir()
    const d1 = join(root, 'a'), d2 = join(root, 'b')
    mkdirSync(d1); mkdirSync(d2)
    const f1 = join(d1, 'same.txt'), f2 = join(d2, 'same.txt')
    writeFileSync(f1, 'FIRST-CONTENT')
    writeFileSync(f2, 'SECOND-CONTENT-LONGER')

    const batch = await stageUploadFiles([f1, f2], '.txt', true, new AbortController().signal)
    expect(batch.files).toHaveLength(2)
    expect(batch.files.map(f => f.name)).toEqual(['same.txt', 'same.txt'])
    expect(batch.totalBytes).toBe(Buffer.byteLength('FIRST-CONTENT') + Buffer.byteLength('SECOND-CONTENT-LONGER'))
    expect(readFileSync(batch.files[0].path, 'utf8')).toBe('FIRST-CONTENT')
    expect(readFileSync(batch.files[1].path, 'utf8')).toBe('SECOND-CONTENT-LONGER')

    await batch.cleanup()
    expect(existsSync(batch.files[0].path)).toBe(false)
    expect(existsSync(batch.files[1].path)).toBe(false)
  })

  it('非 multiple 拒绝多文件，类型不符拒绝暂存，直传先验授权', async () => {
    const root = makeDir()
    const f1 = join(root, 'a.txt'), f2 = join(root, 'b.exe')
    writeFileSync(f1, 'ok')
    writeFileSync(f2, 'no')
    const signal = new AbortController().signal

    await expect(stageUploadFiles([f1, f1], '', false, signal)).rejects.toThrow('单个文件')
    await expect(stageUploadFiles([f2], 'text/plain', true, signal)).rejects.toThrow('类型与网页要求不一致')

    const deny = vi.fn(() => Promise.reject(new Error('未在已授权目录')))
    await expect(stageDirectUpload([f1], '.txt', false, deny, signal)).rejects.toThrow('未在已授权目录')
    expect(deny).toHaveBeenCalledWith([f1])

    const allow = vi.fn(() => Promise.resolve())
    const ok = await stageDirectUpload([f1], 'text/plain', false, allow, signal)
    expect(ok.files[0].size).toBe(2)
    await ok.cleanup()
  })
})
