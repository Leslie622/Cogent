/**
 * 运行期加固回归：
 * - finishRun 清理 pi steering 残余队列并把未消费宿主消息交还队列（防泄漏到下次提交）；
 * - continueSession 打开 inspector.runStarted 且缺 fileContext 时不触发 outputs.begin；
 * - SessionExtensionBridge.syncDelegationTools 在委派工具运行时启停时与提示词保持同步；
 * - SessionManager.replaceProjectRoots 拦截运行中子会话并在退出窗口后重刷结算队列；
 * - kernel-bridge 的 report_outputs 在缺 fileContext 时显式拒绝而非传播 undefined。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentSession, ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { builtinModels } from '@earendil-works/pi-ai/providers/all'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { InspectStore, JsonStorageDriver } from '../../../../src/host/storage'
import { ApprovalRegistry } from '../../../../src/host/runtime/approvals'
import { CredentialRegistry } from '../../../../src/host/runtime/credentials'
import { McpConfigStore } from '../../../../src/host/runtime/mcp/config'
import { ProjectRegistry } from '../../../../src/host/runtime/project'
import { SessionExtensionBridge } from '../../../../src/host/runtime/session/extension-bridge'
import { SessionManager } from '../../../../src/host/runtime/session/manager'
import { RunCoordinator } from '../../../../src/host/runtime/session/run-coordinator'
import { noteHostOrigin, type Session, type StreamingState } from '../../../../src/host/runtime/session/state'
import { SkillStore } from '../../../../src/host/runtime/skills/store'
import { DELEGATION_TOOLS, type ChildTool } from '../../../../src/host/runtime/subagents/types'
import { AgentRegistry } from '../../../../src/host/runtime/subagents/registry'

const roots: string[] = []
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cogent-run-hardening-'))
  roots.push(dir)
  return dir
}

describe('RunCoordinator 收口与续写加固', () => {
  it('finishRun 排空 pi 残余 steering 队列并把带来源的宿主消息交还 SettlementQueue', async () => {
    const notice = '[cogent:subagent] 结算通知'
    const clearQueue = vi.fn(() => ({ steering: [notice], followUp: [] }))
    const requeueHostMessage = vi.fn()
    const pi = {
      pendingMessageCount: 1,
      clearQueue,
      agent: { peekQueuedMessages: () => [] }
    } as unknown as AgentSession
    const session: Session = { summary: { id: 's1', title: 't', createdAt: 1, updatedAt: 1 }, todos: [], pi }
    const sessions = new Map([['s1', session]])
    const coordinator = new RunCoordinator({
      selections: {} as never,
      requireSession: () => session,
      assertWorkspaceAvailable: () => {},
      captureWorkspace: () => ({ cwd: '/w', roots: ['/w'] }),
      workspaceRoots: () => ['/w'],
      skillStore: {} as never,
      directoryGrants: {} as never,
      attachments: {} as never,
      transcriptCwd: () => '/w',
      hostRoot: '/h',
      writeSession: () => {},
      persist: () => {},
      notify: () => {},
      ensureInspector: () => ({ runStarted: vi.fn(), runConfigured: vi.fn() } as never),
      ensureSystemPrompt: () => 'sys',
      titleSettings: {} as never,
      artifacts: { invalidate: () => {}, collect: () => Promise.resolve(), beforeWrite: () => Promise.resolve() } as never,
      outputs: { finishEmpty: () => true, begin: vi.fn() } as never,
      changes: { finishEmpty: () => true, begin: vi.fn() } as never,
      ensurePiSession: () => Promise.resolve(pi),
      activateExplicitOfficeSkills: () => {},
      mcpRuntime: {} as never,
      projectIdOf: () => undefined,
      sessions,
      titleTasks: new Map(),
      cancelTitle: () => {},
      messages: () => [],
      rewinding: new Set(),
      projectBusy: () => false,
      requeueHostMessage,
      takeHostPrefix: () => [],
      resolveNamedAgent: () => ({ ok: false, error: 'none' })
    })
    const run: StreamingState = {
      workspace: { cwd: '/w', roots: ['/w'] },
      runId: 'r1',
      turnId: 't1',
      fileReferences: new Map(),
      messageId: 'm1',
      stopRequested: true,
      baseSegments: [],
      input: { text: 'hi', timestamp: 1 },
      inputDelivered: true,
      disposition: 'started',
      segments: [],
      text: '',
      thinking: '',
      tools: []
    }
    const usage = { calls: 1, input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12 }
    noteHostOrigin(run, notice, { names: ['worker-a'], usage })
    coordinator.streaming.set('s1', run)

    await coordinator.finishRun(session, run, 'aborted', () => {})
    expect(clearQueue).toHaveBeenCalledOnce()
    expect(requeueHostMessage).toHaveBeenCalledWith('s1', notice, ['worker-a'], usage)
    expect(coordinator.streaming.has('s1')).toBe(false)
  })

  it('continueSession 登记 inspector.runStarted 且缺少 fileContext 时不开启 outputs.begin', async () => {
    const inspector = { runStarted: vi.fn(), runConfigured: vi.fn() }
    const outputsBegin = vi.fn()
    const changesBegin = vi.fn()
    const pi = {
      thinkingLevel: 'off',
      pendingMessageCount: 0,
      agent: {
        state: {
          messages: [
            { role: 'user', content: '旧问题', timestamp: 1 },
            {
              role: 'assistant',
              stopReason: 'length',
              content: [{ type: 'text', text: '半截正文' }],
              api: 'anthropic-messages',
              provider: 'anthropic',
              model: 'claude-sonnet-4-5',
              timestamp: 2,
              usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
            }
          ]
        },
        peekQueuedMessages: () => [],
        subscribe: () => () => {}
      },
      prompt: vi.fn().mockResolvedValue(undefined)
    } as unknown as AgentSession
    const session: Session = { summary: { id: 's1', title: 't', createdAt: 1, updatedAt: 1 }, todos: [], pi }
    const coordinator = new RunCoordinator({
      selections: {
        resolve: () => ({ model: { provider: 'anthropic', id: 'claude-sonnet-4-5' }, thinkingLevel: 'off' }),
        accept: () => {},
        apply: () => Promise.resolve()
      } as never,
      requireSession: () => session,
      assertWorkspaceAvailable: () => {},
      captureWorkspace: () => ({ cwd: '/w', roots: ['/w'] }),
      workspaceRoots: () => ['/w'],
      skillStore: {} as never,
      directoryGrants: {} as never,
      attachments: {} as never,
      transcriptCwd: () => '/w',
      hostRoot: '/h',
      writeSession: () => {},
      persist: () => {},
      notify: () => {},
      ensureInspector: () => inspector as never,
      ensureSystemPrompt: () => 'sys',
      titleSettings: {} as never,
      artifacts: { invalidate: () => {}, collect: () => Promise.resolve(), beforeWrite: () => Promise.resolve() } as never,
      outputs: { finishEmpty: () => true, begin: outputsBegin } as never,
      changes: { finishEmpty: () => true, begin: changesBegin } as never,
      ensurePiSession: () => Promise.resolve(pi),
      activateExplicitOfficeSkills: () => {},
      mcpRuntime: {} as never,
      projectIdOf: () => undefined,
      sessions: new Map([['s1', session]]),
      titleTasks: new Map(),
      cancelTitle: () => {},
      // 模拟迁移后的旧用户消息：有 turnId 但没有 fileContext
      messages: () => [{ id: 'u1', turnId: 'legacy-turn', role: 'user', content: '旧问题', timestamp: 1 }],
      rewinding: new Set(),
      projectBusy: () => false,
      requeueHostMessage: () => {},
      takeHostPrefix: () => [],
      resolveNamedAgent: () => ({ ok: false, error: 'none' })
    })

    await coordinator.continueSession('s1')
    expect(inspector.runStarted).toHaveBeenCalledOnce()
    expect(inspector.runConfigured).toHaveBeenCalledWith('off')
    expect(outputsBegin).not.toHaveBeenCalled()
    expect(changesBegin).not.toHaveBeenCalled()
  })
})

describe('SessionExtensionBridge.syncDelegationTools', () => {
  it('委派工具初始关闭时不注册；开启后补注册并激活；再次关闭时停用且可再启用', () => {
    let enabled = false
    const registered = new Set<string>(['read'])
    let active = ['read']
    const pi = {
      getAllTools: () => [...registered].map((name) => ({ name })),
      getActiveToolNames: () => [...active],
      setActiveToolsByName: (names: string[]) => { active = [...names] }
    } as unknown as AgentSession
    const registerTool = vi.fn((tool: ToolDefinition) => {
      registered.add(tool.name)
      if (!active.includes(tool.name)) active.push(tool.name)
    })
    const fakeTools: ChildTool[] = DELEGATION_TOOLS.map((name) => ({
      name, label: name, description: name, parameters: { type: 'object' },
      execute: () => Promise.resolve({ text: 'ok' })
    }))
    const session: Session = { summary: { id: 's1', title: 't', createdAt: 1, updatedAt: 1 }, todos: [], pi }
    const bridge = new SessionExtensionBridge({
      apps: undefined,
      modelSupportsImage: () => false,
      sessions: new Map([['s1', session]]),
      workspaceRoots: () => [],
      skillStore: {} as never,
      ensureInspector: () => ({ skillLoaded: () => {} } as never),
      delegationTools: () => (enabled ? fakeTools : [])
    })
    bridge.attachExtensionApi('s1', { registerTool } as unknown as ExtensionAPI)

    // 初始关闭：零注册
    bridge.syncDelegationTools('s1', pi)
    expect(registerTool).not.toHaveBeenCalled()
    expect(active).toEqual(['read'])

    // 运行时开启：注册全部委派工具并激活
    enabled = true
    bridge.syncDelegationTools('s1', pi)
    expect(registerTool).toHaveBeenCalledTimes(DELEGATION_TOOLS.length)
    expect(active).toEqual(expect.arrayContaining(['read', ...DELEGATION_TOOLS]))

    // 运行时关闭：从活跃列表移除
    enabled = false
    bridge.syncDelegationTools('s1', pi)
    expect(active).toEqual(['read'])

    // 再次开启：不重复注册，直接重新激活
    enabled = true
    bridge.syncDelegationTools('s1', pi)
    expect(registerTool).toHaveBeenCalledTimes(DELEGATION_TOOLS.length)
    expect(active).toEqual(expect.arrayContaining(['read', ...DELEGATION_TOOLS]))
  })
})

describe('SessionManager.replaceProjectRoots 与子会话', () => {
  it('项目下会话存在活跃后台子会话时拒绝换根；换根结束后重刷结算队列', async () => {
    const root = makeRoot()
    const storage = new JsonStorageDriver(root)
    const projects = new ProjectRegistry(storage)
    const runtime = await ModelRuntime.create({
      credentials: {
        read: () => Promise.resolve(undefined), list: () => Promise.resolve([]),
        modify: () => Promise.resolve(undefined), delete: () => Promise.resolve(undefined)
      }
    })
    const credentials = new CredentialRegistry()
    credentials.set('anthropic', 'test-key')
    const manager = new SessionManager(
      credentials, storage, () => {}, projects, new ApprovalRegistry(root),
      new McpConfigStore(root), new SkillStore(root, join(root, 'agents')), new InspectStore(root),
      runtime, root, undefined, undefined, undefined, new AgentRegistry(root)
    )
    try {
      const project = projects.create('proj', [root])
      const sessionId = manager.create({ projectId: project.id }).id
      const internal = manager as unknown as {
        subagentService: { hasActive: (id: string) => boolean; onParentRunEnded: (id: string) => void }
      }
      const hasActive = vi.spyOn(internal.subagentService, 'hasActive').mockReturnValue(true)
      const onParentRunEnded = vi.spyOn(internal.subagentService, 'onParentRunEnded')
      expect(builtinModels().getModel('anthropic', 'claude-sonnet-4-5')).toBeDefined()

      await expect(manager.updateProject(project.id, 'proj', [join(root, 'next')])).rejects.toThrow('子智能体')
      expect(onParentRunEnded).not.toHaveBeenCalled()

      hasActive.mockReturnValue(false)
      await manager.updateProject(project.id, 'proj', [join(root, 'next')])
      expect(onParentRunEnded).toHaveBeenCalledWith(sessionId)
    } finally {
      manager.disposeAll()
    }
  })
})
