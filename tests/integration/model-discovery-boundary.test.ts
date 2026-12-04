/** 真实Host模型发现边界：内部HTTP/云元数据不探测，本机模型服务按显式端点正常读取。 */
import { createServer } from 'node:http'
import { expect, it } from 'vitest'
import { closeLoopback, initEngine, listenLoopback, makeTempDir, removeDir, startEngine } from './_support/harness'
it('拒绝Host内部端口和元数据，保留本机模型目录与显式临时Key', async () => {
  const home = makeTempDir('cogent-discovery-boundary-'), engine = startEngine(home, { COGENT_HTTP_RPC: '1' })
  const seen: string[] = []
  const gateway = createServer((request, response) => { seen.push(request.headers.authorization ?? ''); response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ data: [{ id: 'local-compatible' }] })) })
  try {
    const port = await listenLoopback(gateway)
    await initEngine(engine, { client: 'discovery-boundary', providers: [] })
    const info = await engine.send<{ httpPort: number }>('initialize', { client: 'boundary', protocolVersion: 4 })
    for (const baseUrl of [`http://127.1:${info.result!.httpPort}`, `http://[::ffff:127.0.0.1]:${info.result!.httpPort}`, 'http://169.254.169.254/latest', 'http://metadata.google.internal']) {
      const result = await engine.send('models.discover', { baseUrl, apiKey: 'must-not-leave-host' })
      expect(result.error?.message).toMatch(/内部服务|元数据/)
    }
    const models = await engine.send<{ models: Array<{ id: string }> }>('models.discover', { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'explicit-local-key' })
    expect(models.error).toBeUndefined(); expect(models.result!.models).toEqual([{ id: 'local-compatible' }])
    expect(seen).toEqual(['Bearer explicit-local-key'])
  } finally { await engine.stop(); await closeLoopback(gateway); removeDir(home) }
})
