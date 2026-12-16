/** 真 Host 的无头技能目录夹具经私有 stdio 按页读取当前 IM 登录。 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'
import { HostManager } from '../../src/electron/main/host/manager'
import { closeLoopback, listenLoopback, makeTempDir, removeDir, testEngineNode } from './_support/harness'

it('不打开页面即可请求分页目录，换授权后中止旧请求，重启后重新读取', async () => {
  const temp = makeTempDir('cogent-im-session-')
  const requests: Array<{ path: string; authorization?: string }> = []
  let markInterrupted!: () => void
  const interrupted = new Promise<void>(resolve => { markInterrupted = resolve })
  const server = createServer((request, response) => {
    const path = request.url ?? ''
    requests.push({ path, authorization: request.headers.authorization })
    if (path.startsWith('/stale/')) {
      response.on('close', markInterrupted)
      return
    }
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify(path.endsWith('?page=2') ? { names: ['second'] } : { names: ['first'], next: '2' }))
  })
  const port = await listenLoopback(server)
  const wrapper = join(temp, 'background.mjs')
  const output = join(temp, 'results')
  await mkdir(output)
  await writeFile(wrapper, `
    import { startHost } from ${JSON.stringify(pathToFileURL(resolve('out/main/host.js')).href)}
    import { writeFile } from 'node:fs/promises'
    import { join } from 'node:path'
    const im = await startHost()
    const output = ${JSON.stringify(output)}
    function decode(page) {
      if (!page || !Array.isArray(page.names) || page.names.some(name => typeof name !== 'string')) throw new Error('invalid catalog');
      return { names: page.names, next: typeof page.next === 'string' ? page.next : null };
    }
    im.subscribe(({revision, available}) => {
      if (!available) return
      void im.run(async (getJson, signal) => {
        const path = revision >= 3 ? ['api', 'catalog'] : ['api', 'skills'];
        const one = await getJson(path, decode);
        const two = one.next ? await getJson(path, decode, new URLSearchParams({ page: one.next })) : { names: [] };
        signal.throwIfAborted();
        return [...one.names, ...two.names];
      }).then(
        items => writeFile(join(output, String(revision)), JSON.stringify({items})),
        error => writeFile(join(output, String(revision)), JSON.stringify({code: error.code}))
      );
    });
  `)
  let state = { revision: 1, available: true }
  let deployment = 'deployment'
  let token = 'synthetic-one'
  const read = vi.fn((revision: number) => state.revision === revision && state.available
    ? { baseUrl: `http://127.0.0.1:${port}/${deployment}`, accessToken: token } : null)
  const host = new HostManager({
    entryPath: wrapper, nodeBin: testEngineNode(), env: { COGENT_HOME: join(temp, 'home') },
    enableHttpRpc: true, imSession: { state: () => state, read }
  })
  const publish = (revision: number, nextDeployment: string, nextToken: string): void => {
    deployment = nextDeployment
    token = nextToken
    state = { revision, available: !!token }
    host.updateImSession(state)
  }
  const result = (revision: number) => vi.waitFor(async () => JSON.parse(await readFile(join(output, String(revision)), 'utf8')) as unknown, { timeout: 15_000 })
  const events: string[] = []
  host.subscribeEvents(event => events.push(event.method))
  try {
    await host.start()
    expect(await result(1)).toEqual({ items: ['first', 'second'] })
    expect(read.mock.calls).toEqual([[1], [1]])
    expect(requests.slice(0, 2)).toEqual([
      { path: '/deployment/api/skills', authorization: 'Bearer synthetic-one' },
      { path: '/deployment/api/skills?page=2', authorization: 'Bearer synthetic-one' }
    ])
    publish(2, 'stale', 'synthetic-old')
    await vi.waitFor(() => expect(requests.at(-1)?.path).toBe('/stale/api/skills'))
    publish(3, 'new-deployment', 'synthetic-new')
    await interrupted
    expect(await result(2)).toEqual({ code: 'CANCELED' })
    expect(await result(3)).toEqual({ items: ['first', 'second'] })
    expect(requests.at(-1)).toEqual({ path: '/new-deployment/api/catalog?page=2', authorization: 'Bearer synthetic-new' })
    publish(4, 'new-deployment', '')
    await expect(host.request('session.list', {})).resolves.toEqual([])
    expect(events.some(method => method.startsWith('im.session.'))).toBe(false)
    const generation = host.getGeneration()
    await host.stop()
    publish(5, 'restart', 'synthetic-restart')
    await host.start()
    expect(host.getGeneration()).toBeGreaterThan(generation)
    expect(await result(5)).toEqual({ items: ['first', 'second'] })
    expect(requests.at(-1)).toEqual({ path: '/restart/api/catalog?page=2', authorization: 'Bearer synthetic-restart' })
  } finally {
    await host.stop()
    await closeLoopback(server)
    removeDir(temp)
  }
})
