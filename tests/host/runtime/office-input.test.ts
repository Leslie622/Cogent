/** 真实HTTP读取的令牌只在header中；流式快照和取消不留下半份输入。 */
import { afterEach, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { snapshotInput } from '../../../src/host/runtime/office/input'
const roots: string[] = [], servers: Server[] = []
afterEach(async () => { for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }; for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
it('受控输入不把grant写入URL，完整快照与摘要匹配原字节', async () => {
  const bytes = Buffer.from('授权文档'.repeat(20_000)), root = mkdtempSync(join(tmpdir(), 'cogent-office-input-')); roots.push(root)
  const server = createServer((request, response) => {
    expect(request.url).not.toContain('private-grant')
    expect(request.headers['x-cogent-grant']).toBe('private-grant')
    expect(request.headers['x-cogent-instance']).toBe('owner')
    response.setHeader('x-chunk-done', '1'); response.end(bytes)
  }); servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  const result = await snapshotInput({ grant: { url: `http://127.0.0.1:${address.port}`, handle: 'private-grant', instanceId: 'owner', size: bytes.length, name: 'document.txt' } }, join(root, 'snapshot'))
  expect(readFileSync(result.path)).toEqual(bytes)
  expect(result.sha256).toBe(createHash('sha256').update(bytes).digest('hex'))
})
it('预先取消不创建快照，错误长度不发布半份文件', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cogent-office-cancel-')); roots.push(root)
  const controller = new AbortController(); controller.abort()
  await expect(snapshotInput({ path: 'unused' }, join(root, 'none'), controller.signal)).rejects.toThrow()
  expect(existsSync(join(root, 'none'))).toBe(false)
  const server = createServer((_request, response) => { response.setHeader('x-chunk-done', '1'); response.end('short') }); servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  await expect(snapshotInput({ grant: { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, handle: 'grant', instanceId: 'owner', size: 100, name: 'broken.txt' } }, join(root, 'partial'))).rejects.toThrow('不完整')
  expect(existsSync(join(root, 'partial/broken.txt'))).toBe(false)
})
