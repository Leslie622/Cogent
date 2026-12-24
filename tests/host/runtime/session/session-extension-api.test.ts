/** 换根重建 pi 后，页面工具与办公工具必须重新注册到新实例，而不是沿用旧实例的幂等键。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { InspectStore, JsonStorageDriver } from '../../../../src/host/storage'
import { ApprovalRegistry } from '../../../../src/host/runtime/approvals'
import { CredentialRegistry } from '../../../../src/host/runtime/credentials'
import { McpConfigStore } from '../../../../src/host/runtime/mcp/config'
import type { McpAppsOwner } from '../../../../src/host/runtime/mcp/apps-owner'
import { ProjectRegistry } from '../../../../src/host/runtime/project'
import { SessionManager } from '../../../../src/host/runtime/session/manager'
import { SkillStore } from '../../../../src/host/runtime/skills/store'

vi.mock('../../../../src/host/kernel/pi-session-factory', () => ({ createPiSession: vi.fn(), PI_AGENT_DIR_NAME: 'pi', readPiTranscript: vi.fn() }))

let root: string
let manager: SessionManager
let projects: ProjectRegistry
const pageTools = new Map<string, string[]>()
const apps = {
  mcpApps: {
    pageToolsOf: (sessionId: string) => (pageTools.get(sessionId) ?? []).map(name => ({ qualifiedName: `app__inst__${name}`, sessionId, instanceId: 'inst', generation: 1, serverName: 'server', originalToolName: name })),
    live: () => undefined, dispose: () => {}, closeSession: () => {}
  }
} as unknown as { mcpApps: McpAppsOwner; office: never; leaseBridge: never }

beforeEach(async () => {
  vi.stubEnv('COGENT_OFFICE_STATIC_TOOLS', '0')
  root = mkdtempSync(join(tmpdir(), 'cogent-extension-api-'))
  pageTools.clear()
  const storage = new JsonStorageDriver(root)
  projects = new ProjectRegistry(storage)
  const runtime = await ModelRuntime.create({ credentials: {
    read: () => Promise.resolve(undefined), list: () => Promise.resolve([]),
    modify: () => Promise.resolve(undefined), delete: () => Promise.resolve(undefined)
  } })
  manager = new SessionManager(new CredentialRegistry(), storage, () => {}, projects, new ApprovalRegistry(root), new McpConfigStore(root),
    new SkillStore(root, join(root, 'agents')), new InspectStore(root), runtime, root, undefined, undefined, apps)
})
afterEach(() => { manager.disposeAll(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }) })

function fakePi(): { pi: ExtensionAPI; registerTool: Mock<(tool: { name: string }) => void> } {
  const registerTool = vi.fn<(tool: { name: string }) => void>()
  return { pi: { registerTool } as unknown as ExtensionAPI, registerTool }
}

it('换根后旧 ExtensionAPI 与幂等键随旧实例释放，新实例挂接时重新注册页面工具', async () => {
  const project = projects.create('项目', [root])
  const id = manager.create({ projectId: project.id }).id
  pageTools.set(id, ['capture_view'])
  const first = fakePi()
  manager.attachExtensionApi(id, first.pi)
  expect(first.registerTool).toHaveBeenCalledTimes(1)
  expect(first.registerTool.mock.calls[0]?.[0].name).toBe('app__inst__capture_view')

  await manager.updateProject(project.id, '项目', [join(root, 'next')])

  const second = fakePi()
  manager.attachExtensionApi(id, second.pi)
  expect(second.registerTool).toHaveBeenCalledTimes(1)
  expect(second.registerTool.mock.calls[0]?.[0].name).toBe('app__inst__capture_view')
  const { extensions: internal } = manager as unknown as { extensions: { extensionApis: Map<string, unknown>; pageToolsRegistered: Map<string, Set<string>>; officeToolsRegistered: Set<string> } }
  expect(internal.extensionApis.get(id)).toBe(second.pi)
  expect([...internal.pageToolsRegistered.get(id) ?? []]).toEqual(['app__inst__capture_view'])
  internal.officeToolsRegistered.add(id)
  pageTools.set(id, [])
  manager.syncPageTools(id)
  expect(second.registerTool).toHaveBeenCalledTimes(2)
  expect(second.registerTool.mock.calls[1]?.[0].name).toBe('app__inst__capture_view')
})

it('C1 独立开关在新 pi 静态声明工具，未实读生产技能仍拒绝执行', async () => {
  vi.stubEnv('COGENT_OFFICE_STATIC_TOOLS', '1')
  const id = manager.create().id, api = fakePi()
  manager.attachExtensionApi(id, api.pi)
  expect(api.registerTool.mock.calls.map(([tool]) => tool.name)).toEqual(expect.arrayContaining(['office_convert', 'office_render', 'office_prepare', 'office_review']))
  const tool = api.registerTool.mock.calls.map(([value]) => value).find(value => value.name === 'office_prepare') as unknown as { execute: (id: string, args: object, signal?: AbortSignal) => Promise<unknown> }
  await expect(tool.execute('unread', { inputs: [join(root, 'file.docx')] })).rejects.toThrow('未加载')
})

it('引擎退出时关闭办公面板不会重新注册已释放的页面工具', async () => {
  const id = manager.create().id
  pageTools.set(id, ['capture_view'])
  const { pi, registerTool } = fakePi()
  manager.attachExtensionApi(id, pi)
  const dispose = vi.spyOn(apps.mcpApps, 'dispose').mockImplementation(() => {
    pageTools.delete(id)
    manager.syncPageTools(id)
  })
  try {
    await manager.shutdown()
    expect(dispose).toHaveBeenCalledOnce()
    expect(registerTool).toHaveBeenCalledOnce()
    expect(registerTool.mock.calls[0]?.[0].name).toBe('app__inst__capture_view')
  } finally { dispose.mockRestore() }
})
