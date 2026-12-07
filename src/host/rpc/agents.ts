/** agents 域 RPC：集中参数校验与服务调用，传输鉴权留在 Host 入口。 */
import {
  AGENT_COLORS,
  AGENT_LIMIT_BOUNDS,
  AGENT_MAX_TURNS_CAP,
  ProtocolError,
  RpcErrorCode,
  type AgentConfig,
  type AgentConfigSetParams,
  type AgentListResult,
  type AgentLimits,
  type AgentReadResult,
  type AgentSaveParams,
  type AgentSetModelOverrideParams,
  type SubagentMessagesResult,
  type SubagentState
} from '../../protocol'
import { isAgentLimit, isAgentLimitKey } from '../runtime/subagents/registry'
import { isAgentThoughtLevel } from '../runtime/subagents/model-overrides'
import type { RuntimeRpcContext } from './context'

export function createAgentsRpc(context: Pick<RuntimeRpcContext, 'agentRegistry' | 'sessions'>) {
  const { agentRegistry, sessions } = context

  function optionalCwd(params: unknown, method: string): string | undefined {
    const { cwd } = params as Partial<{ cwd: unknown }>
    if (cwd !== undefined && (typeof cwd !== 'string' || cwd.trim() === '')) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, `${method} 的 cwd 必须是非空 string`)
    }
    return cwd
  }

  function handleAgentsList(params: unknown): AgentListResult {
    return agentRegistry.list(optionalCwd(params, 'agents.list'))
  }

  /** 定义名只收非空字符串；合法性（小写字母、数字、连字符）由注册表按同一规则判定并给出具体原因 */
  function definitionName(params: unknown, method: string): string {
    const name = (params as Partial<{ name: unknown }>).name
    if (typeof name !== 'string' || name.length === 0) throw new ProtocolError(RpcErrorCode.InvalidParams, `${method} 需要 name: string`)
    return name
  }

  function handleAgentsSetEnabled(params: unknown): { ok: true } {
    const p = params as Partial<{ name: unknown; enabled: unknown }>
    if (typeof p.enabled !== 'boolean') throw new ProtocolError(RpcErrorCode.InvalidParams, 'agents.setEnabled 需要 enabled: boolean')
    agentRegistry.setEnabled(definitionName(p, 'agents.setEnabled'), p.enabled, optionalCwd(params, 'agents.setEnabled'))
    return { ok: true as const }
  }

  function handleAgentsSetModelOverride(params: unknown): { ok: true } {
    const p = params as Partial<AgentSetModelOverrideParams>
    if (p.model !== undefined && (typeof p.model !== 'string' || p.model.trim() === '')) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'agents.setModelOverride 的 model 必须是非空 string，继承父会话请用 inherit')
    }
    if (p.thoughtLevel !== undefined && !isAgentThoughtLevel(p.thoughtLevel)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'agents.setModelOverride 的 thoughtLevel 不是有效思考档位')
    }
    agentRegistry.setModelOverride({ name: definitionName(params, 'agents.setModelOverride'), cwd: optionalCwd(params, 'agents.setModelOverride'), model: p.model, thoughtLevel: p.thoughtLevel })
    return { ok: true as const }
  }

  /** save 的存放位置：scope 缺省 = 用户目录；project 须带 cwd（形状在这里收窄，「project 需要 cwd」由注册表给出） */
  function saveScope(params: unknown, method: string): { scope: 'user' | 'project'; cwd: string | undefined } {
    const p = params as Partial<{ scope: unknown }>
    if (p.scope !== undefined && p.scope !== 'user' && p.scope !== 'project') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, `${method} 的 scope 必须是 user / project`)
    }
    return { scope: p.scope ?? 'user', cwd: optionalCwd(params, method) }
  }

  /** agents.save：这里只收窄形状；名字规则、描述与正文的语义校验在注册表（同一份规则也管着手放的文件） */
  function handleAgentsSave(params: unknown): { ok: true; path: string } {
    const p = params as Partial<AgentSaveParams>
    const stringList = (value: unknown, field: 'tools' | 'disallowedTools'): string[] | undefined => {
      if (value === undefined) return undefined
      if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
        throw new ProtocolError(RpcErrorCode.InvalidParams, `agents.save 的 ${field} 必须是 string[]`)
      }
      return value as string[]
    }
    if (typeof p.description !== 'string' || p.description.length === 0) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'agents.save 需要 description: string')
    }
    if (typeof p.body !== 'string') throw new ProtocolError(RpcErrorCode.InvalidParams, 'agents.save 需要 body: string')
    if (p.model !== undefined && typeof p.model !== 'string') throw new ProtocolError(RpcErrorCode.InvalidParams, 'agents.save 的 model 必须是 string')
    if (p.thoughtLevel !== undefined && p.thoughtLevel !== '' && !isAgentThoughtLevel(p.thoughtLevel)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'agents.save 的 thoughtLevel 不是有效思考档位')
    }
    if (p.color !== undefined && p.color !== '' && !(AGENT_COLORS as readonly unknown[]).includes(p.color)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'agents.save 的 color 不是有效颜色标记')
    }
    if (p.injectAgentsMd !== undefined && typeof p.injectAgentsMd !== 'boolean') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'agents.save 的 injectAgentsMd 必须是 boolean')
    }
    if (p.toolsMode !== undefined && !['inherit', 'custom', 'none'].includes(p.toolsMode)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'agents.save 的 toolsMode 必须是 inherit / custom / none')
    }
    if (p.background !== undefined && p.background !== null && typeof p.background !== 'boolean') {
      throw new ProtocolError(RpcErrorCode.InvalidParams, 'agents.save 的 background 必须是 boolean')
    }
    const maxTurns = p.maxTurns
    if (maxTurns !== undefined && maxTurns !== null && (typeof maxTurns !== 'number' || !Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > AGENT_MAX_TURNS_CAP)) {
      throw new ProtocolError(RpcErrorCode.InvalidParams, `agents.save 的 maxTurns 必须是 1–${AGENT_MAX_TURNS_CAP} 的整数`)
    }
    const { scope, cwd } = saveScope(params, 'agents.save')
    const path = agentRegistry.save({
      name: definitionName(params, 'agents.save'),
      description: p.description,
      body: p.body,
      scope,
      cwd,
      tools: stringList(p.tools, 'tools'),
      toolsMode: p.toolsMode,
      disallowedTools: stringList(p.disallowedTools, 'disallowedTools'),
      model: p.model,
      thoughtLevel: p.thoughtLevel,
      color: p.color,
      injectAgentsMd: p.injectAgentsMd,
      maxTurns,
      background: p.background
    })
    return { ok: true as const, path }
  }

  function handleAgentsDelete(params: unknown): { ok: true } {
    agentRegistry.delete(definitionName(params, 'agents.delete'), optionalCwd(params, 'agents.delete'))
    return { ok: true as const }
  }

  /** agents.read：自有目录里的定义原文（设置页编辑器）；带 cwd = 在该项目的合并视图里找。不可写来源由注册表以 InvalidParams 拒绝 */
  function handleAgentsRead(params: unknown): AgentReadResult {
    return agentRegistry.read(definitionName(params, 'agents.read'), optionalCwd(params, 'agents.read'))
  }

  /** agents.revealTarget（仅壳内）：核验定义目录的真实路径供主进程 shell.openPath；带 cwd = 该项目的 .cogent/agents */
  function handleAgentsRevealTarget(params: unknown): { dir: string } {
    return { dir: agentRegistry.revealDir(optionalCwd(params, 'agents.revealTarget')) }
  }

  function handleAgentsConfigGet(): AgentConfig {
    return agentRegistry.getConfig()
  }

  /** agents.config.set：只认三个已知字段；上限逐项按协议范围校验，越界或未知键整体拒绝，不部分生效 */
  function handleAgentsConfigSet(params: unknown): AgentConfig {
    const p = params as Partial<Record<keyof AgentConfigSetParams, unknown>>
    const patch: AgentConfigSetParams = {}
    if (p.disabled !== undefined) {
      if (!Array.isArray(p.disabled) || p.disabled.some((item) => typeof item !== 'string' || item.length === 0)) {
        throw new ProtocolError(RpcErrorCode.InvalidParams, 'agents.config.set 的 disabled 必须是非空字符串数组')
      }
      patch.disabled = p.disabled as string[]
    }
    if (p.defaultBackground !== undefined) {
      if (typeof p.defaultBackground !== 'boolean') throw new ProtocolError(RpcErrorCode.InvalidParams, 'agents.config.set 的 defaultBackground 必须是 boolean')
      patch.defaultBackground = p.defaultBackground
    }
    if (p.limits !== undefined) {
      if (typeof p.limits !== 'object' || p.limits === null || Array.isArray(p.limits)) {
        throw new ProtocolError(RpcErrorCode.InvalidParams, 'agents.config.set 的 limits 必须是对象')
      }
      const limits: Partial<AgentLimits> = {}
      for (const [key, value] of Object.entries(p.limits)) {
        if (!isAgentLimitKey(key) || !isAgentLimit(key, value)) {
          const expected = isAgentLimitKey(key) ? `必须是 ${AGENT_LIMIT_BOUNDS[key].min}–${AGENT_LIMIT_BOUNDS[key].max} 的整数` : '不是已知上限'
          throw new ProtocolError(RpcErrorCode.InvalidParams, `agents.config.set 的 limits.${key} ${expected}`)
        }
        limits[key] = value
      }
      patch.limits = limits
    }
    return agentRegistry.updateConfig(patch)
  }

  // ———— 子会话的回看与控制（过程页、会话状态浮窗）。归属校验在会话管理器：子会话必须在该父会话的目录里 ————

  function sessionIdOf(params: unknown, method: string): string {
    const sessionId = (params as Partial<{ sessionId: unknown }>).sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new ProtocolError(RpcErrorCode.InvalidParams, `${method} 需要 sessionId: string`)
    return sessionId
  }

  function subagentTarget(params: unknown, method: string): { sessionId: string; subagentId: string } {
    const subagentId = (params as Partial<{ subagentId: unknown }>).subagentId
    if (typeof subagentId !== 'string' || subagentId.length === 0) throw new ProtocolError(RpcErrorCode.InvalidParams, `${method} 需要 subagentId: string`)
    return { sessionId: sessionIdOf(params, method), subagentId }
  }

  function handleSessionSubagents(params: unknown): { subagents: SubagentState[] } {
    return { subagents: sessions.subagentStates(sessionIdOf(params, 'session.subagents')) }
  }

  function handleSessionSubagentMessages(params: unknown): SubagentMessagesResult {
    const target = subagentTarget(params, 'session.subagentMessages')
    const messages = sessions.subagentMessages(target.sessionId, target.subagentId)
    const subagent = sessions.subagentStates(target.sessionId).find((state) => state.id === target.subagentId)
    if (subagent === undefined) throw new ProtocolError(RpcErrorCode.InvalidParams, '子会话不属于该父会话')
    return { subagent, messages }
  }

  /** 没有在跑的激活也是 ok：停止钮对空闲行是幂等的空操作 */
  function handleSessionSubagentInterrupt(params: unknown): { ok: true } {
    const target = subagentTarget(params, 'session.subagentInterrupt')
    sessions.subagentInterrupt(target.sessionId, target.subagentId)
    return { ok: true as const }
  }

  return {
    handlers: new Map<string, (params: unknown) => unknown>([
      ['agents.list', handleAgentsList],
      ['agents.setEnabled', handleAgentsSetEnabled],
      ['agents.setModelOverride', handleAgentsSetModelOverride],
      ['agents.save', handleAgentsSave],
      ['agents.read', handleAgentsRead],
      ['agents.delete', handleAgentsDelete],
      ['agents.revealTarget', handleAgentsRevealTarget],
      ['agents.config.get', handleAgentsConfigGet],
      ['agents.config.set', handleAgentsConfigSet],
      ['session.subagents', handleSessionSubagents],
      ['session.subagentMessages', handleSessionSubagentMessages],
      ['session.subagentInterrupt', handleSessionSubagentInterrupt]
    ])
  }
}
