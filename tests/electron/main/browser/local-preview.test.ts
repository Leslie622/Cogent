import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync, unlinkSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Session } from 'electron'
const mock = vi.hoisted(() => ({ profile: '' }))
vi.mock('electron', () => ({ app: { getPath: () => mock.profile }, protocol: { registerSchemesAsPrivileged: vi.fn() } }))
import { BrowserLocalPreview } from '../../../../src/electron/main/browser/local-preview'
import { createPreviewPolicy, checkPreviewResource } from '../../../../src/electron/main/file-views/preview-policy'

let root = '', oldRoot: string | undefined
beforeEach(() => {
  // 根取真实路径：Windows 临时目录可能是 8.3 短名（CI 上就是），而预览授权靠真实路径比对根是否变化。
  // 同步版必须用 native：纯 JS 的 realpathSync 在 Windows 上不展开短名，取回来的仍是短名。
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cogent-preview-test-'))); oldRoot = process.env.COGENT_HOME
  process.env.COGENT_HOME = join(root, 'home'); mock.profile = join(root, 'profile')
  mkdirSync(process.env.COGENT_HOME); mkdirSync(mock.profile)
})
afterEach(() => { if (oldRoot === undefined) delete process.env.COGENT_HOME; else process.env.COGENT_HOME = oldRoot; rmSync(root, { recursive: true, force: true }) })
describe('网页预览的文件授权', () => {
  it('delivery原件删除后仍只读frozen provider，拒绝隐藏凭据请求', async () => {
    const handlers = new Map<string, (request: Request) => Promise<Response>>()
    const preview = new BrowserLocalPreview()
    preview.install({ protocol: { handle: (scheme: string, handler: (request: Request) => Promise<Response>) => handlers.set(scheme, handler) } } as unknown as Session)
    const read = vi.fn().mockResolvedValue({ bytes: new TextEncoder().encode('<p>frozen</p>'), mime: 'text/html' })
    const release = vi.fn().mockResolvedValue(undefined)
    const url = await preview.authorizeSource('owner', { kind: 'delivery', path: join(root, 'deleted-original', 'report.html'), readResource: read, release })
    const response = await handlers.get('cogent-preview')!(new Request(url))
    expect(await response.text()).toBe('<p>frozen</p>')
    expect(read).toHaveBeenCalledWith('')
    for (const name of ['.env', '.gitignore', '.hidden']) expect((await handlers.get('cogent-preview')!(new Request(new URL(name, url)))).status).toBe(403)
    preview.revoke('owner'); await Promise.resolve()
    expect(release).toHaveBeenCalledOnce()
  })
  it('预览授权绑定签发 Profile：另一个 Profile 的协议处理器读不到，HTML 响应禁一切外联', async () => {
    const path = join(root, 'site.html'); writeFileSync(path, '<p>ok</p>')
    const handlers = new Map<string, (request: Request) => Promise<Response>>()
    const install = (partition: string): void => { const session = { protocol: { handle: (scheme: string, handler: (request: Request) => Promise<Response>) => handlers.set(partition + scheme, handler) } } as unknown as Session; preview.install(session, partition) }
    const preview = new BrowserLocalPreview()
    install('persist:cogent-workspace-browser-v1'); install('cogent-browser-private')
    const url = await preview.authorizeSource('owner', { kind: 'current', path, entryPath: 'site.html', readResource: vi.fn().mockResolvedValue({ bytes: new TextEncoder().encode('<p>ok</p>'), mime: 'text/plain' }), release: vi.fn().mockResolvedValue(undefined) }, 'persist:cogent-workspace-browser-v1')
    expect((await handlers.get('cogent-browser-private' + 'cogent-preview')!(new Request(url))).status).toBe(403)
    const response = await handlers.get('persist:cogent-workspace-browser-v1' + 'cogent-preview')!(new Request(url))
    expect(response.status).toBe(200)
    const policy = response.headers.get('Content-Security-Policy') ?? ''
    expect(policy).toContain("default-src 'self'")
    expect(policy).toContain("connect-src 'self'")
    expect(policy).not.toMatch(/https?:|ws:/)
    preview.revoke('owner'); await Promise.resolve()
  })
  it('current HTML不能把应用设置/凭据目录授权成网页静态目录', async () => {
    const path = join(process.env.COGENT_HOME!, 'report.html'); writeFileSync(path, '<p>html</p>')
    const preview = new BrowserLocalPreview()
    await expect(preview.authorizeSource('owner', { kind: 'current', path, readResource: vi.fn(), release: vi.fn() })).rejects.toThrow('应用数据')
  })
  it('HTML在保护目录之外，其后代userData/COGENT_HOME及指向保护目录的junction仍不可读取', async () => {
    const path = join(root, 'report.html'); writeFileSync(path, '<p>outside</p>')
    writeFileSync(join(mock.profile, 'Preferences'), 'private-profile'); writeFileSync(join(process.env.COGENT_HOME!, 'normal.txt'), 'private-home')
    symlinkSync(mock.profile, join(root, 'assets'), 'junction')
    const handlers = new Map<string, (request: Request) => Promise<Response>>(), preview = new BrowserLocalPreview()
    preview.install({ protocol: { handle: (scheme: string, handler: (request: Request) => Promise<Response>) => handlers.set(scheme, handler) } } as unknown as Session)
    const read = vi.fn().mockResolvedValue({ bytes: new Uint8Array(), mime: 'text/plain' })
    const url = await preview.authorizeSource('owner', { kind: 'current', path, readResource: read, release: vi.fn() })
    for (const resource of ['profile/Preferences', 'home/normal.txt', 'assets/Preferences', 'id_rsa', 'id_ed25519']) expect((await handlers.get('cogent-preview')!(new Request(new URL(resource, url)))).status).toBeGreaterThanOrEqual(400)
    expect(read).not.toHaveBeenCalled()
  })
  it('显式较大根保留HTML相对入口，../assets正确落到已选根而不是HTML目录', async () => {
    const site = join(root, 'site'); mkdirSync(join(site, 'pages'), { recursive: true }); mkdirSync(join(site, 'assets'))
    const path = join(site, 'pages', 'index.html'); writeFileSync(path, '<script src="../assets/app.js"></script>'); writeFileSync(join(site, 'assets', 'app.js'), 'public-script')
    const current = await createPreviewPolicy(path, site)
    const read = vi.fn().mockResolvedValue({ bytes: new TextEncoder().encode('public-script'), mime: 'text/javascript' })
    const handlers = new Map<string, (request: Request) => Promise<Response>>(), preview = new BrowserLocalPreview()
    preview.install({ protocol: { handle: (scheme: string, handler: (request: Request) => Promise<Response>) => handlers.set(scheme, handler) } } as unknown as Session)
    const url = await preview.authorizeSource('owner', { kind: 'current', ...current, readResource: read, release: vi.fn() })
    expect(new URL(url).pathname).toBe('/pages/index.html')
    expect(await (await handlers.get('cogent-preview')!(new Request(new URL('../assets/app.js', url)))).text()).toBe('public-script')
    expect(read).toHaveBeenCalledWith('assets/app.js')
  })
  it('所选根junction换目标、无关目录和文件系统根均不获得授权', async () => {
    const first = join(root, 'first'), second = join(root, 'second'), link = join(root, 'link')
    mkdirSync(first); mkdirSync(second); const path = join(first, 'index.html'); writeFileSync(path, 'html')
    symlinkSync(first, link, 'junction'); const current = await createPreviewPolicy(path, link)
    unlinkSync(link); symlinkSync(second, link, 'junction')
    await expect(checkPreviewResource(current.policy, 'index.html')).rejects.toThrow('根已变化')
    await expect(createPreviewPolicy(path, second)).rejects.toThrow('包含')
    await expect(createPreviewPolicy(path, parse(path).root)).rejects.toThrow('根目录')
  })
  it('默认根和显式根都不能借相对路径剥掉.ssh等敏感祖先目录', async () => {
    const hidden = join(root, '.ssh'), nested = join(hidden, 'nested'); mkdirSync(nested, { recursive: true })
    const path = join(nested, 'index.html'); writeFileSync(path, 'private-html')
    await expect(createPreviewPolicy(path)).rejects.toThrow('敏感目录')
    await expect(createPreviewPolicy(path, hidden)).rejects.toThrow('敏感目录')
    await expect(checkPreviewResource({ root: { path: nested, realPath: nested }, blockedRoots: [] }, 'index.html')).rejects.toThrow('敏感')
  })

  it('隐藏.cogent祖先下仅Host签入的受管根可预览，根内隐藏/敏感段、其他私有根和草稿均拒绝', async () => {
    process.env.COGENT_HOME = join(root, '.cogent'); mkdirSync(process.env.COGENT_HOME)
    const draft = join(process.env.COGENT_HOME, 'workspace', 'draft-a'), other = join(process.env.COGENT_HOME, 'workspace', 'draft-b')
    mkdirSync(join(draft, 'assets'), { recursive: true }); mkdirSync(other)
    mock.profile = join(draft, 'profile-private'); mkdirSync(mock.profile)
    writeFileSync(join(draft, 'index.html'), '<script src="assets/app.js"></script>')
    writeFileSync(join(draft, 'assets/app.js'), 'public-script')
    writeFileSync(join(draft, '.env'), 'secret'); mkdirSync(join(draft, '.ssh')); writeFileSync(join(draft, '.ssh', 'public.txt'), 'secret')
    writeFileSync(join(mock.profile, 'public.txt'), 'private-profile'); writeFileSync(join(other, 'public.txt'), 'private-draft')
    symlinkSync(other, join(draft, 'other-draft'), 'junction')
    const managedRoot = { path: draft, realPath: realpathSync.native(draft) }
    const current = await createPreviewPolicy(join(draft, 'index.html'), undefined, managedRoot)
    expect(await checkPreviewResource(current.policy, 'assets/app.js')).toBe(realpathSync.native(join(draft, 'assets/app.js')))
    for (const path of ['.env', '.ssh/public.txt', 'profile-private/public.txt', 'other-draft/public.txt', '../draft-b/public.txt']) {
      await expect(checkPreviewResource(current.policy, path)).rejects.toThrow()
    }
    await expect(createPreviewPolicy(join(draft, 'index.html'))).rejects.toThrow('应用数据')
    await expect(createPreviewPolicy(join(draft, 'index.html'), join(draft, '..'), managedRoot)).rejects.toThrow('越界')
    await expect(createPreviewPolicy(join(other, 'public.txt'), undefined, managedRoot)).rejects.toThrow('越界')
    // 数据根本身可用本地别名；Host签回的path与realPath都指向同一精确根，不误拒.cogent真实祖先。
    const alias = join(root, 'home-alias'); symlinkSync(process.env.COGENT_HOME, alias, 'junction')
    process.env.COGENT_HOME = alias
    const aliasedRoot = { path: join(alias, 'workspace', 'draft-a'), realPath: managedRoot.realPath }
    expect((await createPreviewPolicy(join(aliasedRoot.path, 'index.html'), undefined, aliasedRoot)).policy.managedRoot).toEqual(aliasedRoot)
  })
})

it('临时预览释放失败后可重试，已撤销的授权和已成功释放的来源不复活', async () => {
  const preview = new BrowserLocalPreview()
  const fail = vi.fn().mockRejectedValueOnce(new Error('busy')).mockResolvedValue(undefined)
  const success = vi.fn().mockResolvedValue(undefined)
  const source = { kind: 'delivery' as const, path: 'index.html', readResource: vi.fn(), release: fail }
  await preview.authorizeSource('one', source)
  await preview.authorizeSource('two', { ...source, release: success })
  await expect(preview.dispose()).rejects.toThrow('网页资源授权释放失败')
  expect(preview.hosts.size).toBe(0)
  await expect(preview.authorizeSource('late', source)).rejects.toThrow('已关闭')
  await preview.dispose()
  expect(fail).toHaveBeenCalledTimes(2)
  expect(success).toHaveBeenCalledOnce()
})
