/** 双入口的会话来源经共享装配交给真实 Host，分页请求由测试显式触发。 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createImFixture } from '@im3/plugin-sdk/fixtures'
import { expect, it, vi } from 'vitest'
import { StandaloneImSession } from '../../src/electron/main/application/im-session'
import { createApplicationRuntime } from '../../src/electron/main/application/runtime'
import { createImAdapter } from '../../src/electron/main/plugin/im-adapter'
import type { ImChatSession } from '../../src/protocol'
import { closeLoopback, listenLoopback, makeTempDir, removeDir, testEngineNode } from './_support/harness'

const paths = vi.hoisted(() => ({ entry: '', profile: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => paths.profile, getAppPath: () => resolve('.'), isPackaged: false, on: vi.fn() },
  ipcMain: { handle: vi.fn() },
  protocol: { handle: vi.fn() },
  session: { defaultSession: { protocol: { handle: vi.fn(), unhandle: vi.fn() } } },
  safeStorage: { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret' }
}))
vi.mock('../../src/electron/main/ipc/index', () => ({ registerIpc: vi.fn() }))
vi.mock('../../src/electron/main/app-paths', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/electron/main/app-paths')>(),
  resolveUnpackedMainEntry: (entry: string) => entry === 'host.js' ? paths.entry : resolve('out/main', entry)
}))

function standaloneSession() {
  const source = new StandaloneImSession()
  return { source, replace: (value: ImChatSession | null) => source.replace(value), dispose: () => source.dispose() }
}

function pluginSession() {
  const fixture = createImFixture()
  const lifetime = new AbortController()
  const { session: source } = createImAdapter(fixture.im, lifetime.signal)
  return {
    source,
    replace: (value: ImChatSession | null): void => {
      fixture.update({
        config: value && { chatServer: value.baseUrl, server: null, staticServer: null, aiServer: null, fileServer: null },
        accessToken: value?.accessToken ?? null
      })
    },
    dispose: () => lifetime.abort()
  }
}

it.each([
  { name: '独立入口', create: standaloneSession },
  { name: 'IM3 适配器', create: pluginSession }
])('$name 可无窗按需请求、换会话、撤销并在 Host 重启后现读', async ({ create }) => {
  const temp = makeTempDir('cogent-im-session-')
  const { source, replace, dispose } = create()
  const read = vi.spyOn(source, 'read')
  let runtime: ReturnType<typeof createApplicationRuntime> | undefined
  const requests: Array<{ path: string; authorization?: string }> = []
  let interrupted = false
  const server = createServer((request, response) => {
    const path = request.url ?? ''
    requests.push({ path, authorization: request.headers.authorization })
    if (path.startsWith('/stale/')) {
      response.on('close', () => { interrupted = true })
      return
    }
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify(path.endsWith('?page=2') ? { names: ['second'] } : { names: ['first'], next: '2' }))
  })
  try {
    const port = await listenLoopback(server)
    paths.entry = join(temp, 'background.mjs')
    paths.profile = join(temp, 'profile')
    const triggers = join(temp, 'triggers')
    const output = join(temp, 'results')
    await Promise.all([mkdir(triggers), mkdir(output)])
    await writeFile(paths.entry, `
    import { startHost } from ${JSON.stringify(pathToFileURL(resolve('out/main/host.js')).href)}
    import { readdirSync, unlinkSync } from 'node:fs'
    import { writeFile } from 'node:fs/promises'
    import { join } from 'node:path'
    const im = await startHost()
    const output = ${JSON.stringify(output)}
    const triggers = ${JSON.stringify(triggers)}
    function decode(page) {
      if (!page || !Array.isArray(page.names) || page.names.some(name => typeof name !== 'string')) throw new Error('invalid catalog');
      return { names: page.names, next: typeof page.next === 'string' ? page.next : null };
    }
    setInterval(() => {
      const [id] = readdirSync(triggers)
      if (!id) return
      unlinkSync(join(triggers, id))
      void im.run(async (getJson, signal) => {
        const path = ['api', 'skills'];
        const one = await getJson(path, decode);
        const two = one.next ? await getJson(path, decode, new URLSearchParams({ page: one.next })) : { names: [] };
        signal.throwIfAborted();
        return [...one.names, ...two.names];
      }).then(
        items => writeFile(join(output, id), JSON.stringify({items})),
        error => writeFile(join(output, id), JSON.stringify({code: error.code}))
      );
    }, 10).unref()
  `)
    vi.stubEnv('COGENT_HOME', join(temp, 'home'))
    vi.stubEnv('COGENT_NODE_BIN', testEngineNode())
    runtime = createApplicationRuntime({ getWindow: () => null, imSession: source })
    const { host } = runtime
    const publish = (deployment: string, accessToken: string): void => {
      replace({ baseUrl: `http://127.0.0.1:${port}/${deployment}`, accessToken })
    }
    const result = (id: string) => vi.waitFor(async () => JSON.parse(await readFile(join(output, id), 'utf8')) as unknown, { timeout: 15_000 })
    const requestPage = async (id: string) => {
      await host.request('session.list', {})
      await writeFile(join(triggers, id), '')
    }
    const events: string[] = []
    host.subscribeEvents(event => events.push(event.method))

    await runtime.start()
    const generation = host.getGeneration()
    await expect(host.request('session.list', {})).resolves.toEqual([])
    await requestPage('no-session')
    expect(await result('no-session')).toEqual({ code: 'UNAVAILABLE' })
    expect(read).not.toHaveBeenCalled()

    publish('deployment', 'synthetic-one')
    await expect(host.request('session.list', {})).resolves.toEqual([])
    expect(requests).toEqual([])
    expect(read).not.toHaveBeenCalled()
    await requestPage('first')
    expect(await result('first')).toEqual({ items: ['first', 'second'] })
    const { revision } = source.state()
    expect(read.mock.calls).toEqual([[revision], [revision]])
    expect(requests.slice(0, 2)).toEqual([
      { path: '/deployment/api/skills', authorization: 'Bearer synthetic-one' },
      { path: '/deployment/api/skills?page=2', authorization: 'Bearer synthetic-one' }
    ])
    publish('stale', 'synthetic-old')
    await requestPage('old')
    await vi.waitFor(() => expect(requests.at(-1)?.path).toBe('/stale/api/skills'))
    publish('new-deployment', 'synthetic-new')
    expect(await result('old')).toEqual({ code: 'CANCELED' })
    await vi.waitFor(() => expect(interrupted).toBe(true))
    await requestPage('new')
    expect(await result('new')).toEqual({ items: ['first', 'second'] })
    expect(requests.at(-1)).toEqual({ path: '/new-deployment/api/skills?page=2', authorization: 'Bearer synthetic-new' })

    const callsBeforeRevoke = requests.length
    replace(null)
    await requestPage('revoked')
    expect(await result('revoked')).toEqual({ code: 'UNAVAILABLE' })
    expect(requests).toHaveLength(callsBeforeRevoke)

    publish('restored', 'synthetic-restored')
    await requestPage('restored')
    expect(await result('restored')).toEqual({ items: ['first', 'second'] })
    expect(host.getGeneration()).toBe(generation)
    expect(requests.at(-1)).toEqual({ path: '/restored/api/skills?page=2', authorization: 'Bearer synthetic-restored' })

    await runtime.restart()
    expect(host.getGeneration()).toBeGreaterThan(generation)
    await requestPage('restarted')
    expect(await result('restarted')).toEqual({ items: ['first', 'second'] })
    expect(requests.at(-1)).toEqual({ path: '/restored/api/skills?page=2', authorization: 'Bearer synthetic-restored' })
    expect(events.some(method => method.startsWith('im.session.'))).toBe(false)
  } finally {
    try {
      dispose()
      await runtime?.dispose()
    } finally {
      vi.unstubAllEnvs()
      await closeLoopback(server)
      removeDir(temp)
    }
  }
})
