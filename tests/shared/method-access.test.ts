/** 方法访问控制单源表测试：确保网络 scope 与 renderer 白名单派生一致且特权方法不越界。 */
import { describe, expect, it } from 'vitest'
import { httpMethodMinScope, METHOD_ACCESS, rendererAllowedMethods } from '../../src/protocol'

describe('protocol/method-access', () => {
  it('宿主专属与敏感写方法不进入 renderer 通用代理白名单', () => {
    const allowed = rendererAllowedMethods()
    for (const restricted of [
      'host.shutdown',
      'initialize',
      'im.session.state',
      'im.session.result',
      'session.prepareDraft',
      'capability.issue',
      'capability.revoke',
      'approval.respond',
      'question.respond',
      'plan.respond',
      'secret.respond',
      'credentials.set',
      'credentials.remove',
      'providers.custom.sync',
      'mcp.probe',
      'mcp.probeConfirmed',
      'files.actionTarget',
      'attachments.describe',
      'attachments.importPath',
      'attachments.registerDirectory',
      'attachments.directoryTarget',
      'attachments.resolve',
      'fileViews.acquire',
      'skills.import',
      'skills.export',
      'skills.revealTarget',
      'plugins.install',
      'plugins.revealTarget',
      'agents.revealTarget'
    ]) {
      expect(allowed.has(restricted)).toBe(false)
    }
  })

  it('未声明 httpScope 的本地方法拒绝 HTTP/WS 访问，签发接口需要 admin', () => {
    expect(httpMethodMinScope('host.shutdown')).toBeUndefined()
    expect(httpMethodMinScope('files.resolve')).toBeUndefined()
    expect(httpMethodMinScope('changes.get')).toBeUndefined()
    expect(httpMethodMinScope('changes.diff')).toBeUndefined()
    expect(httpMethodMinScope('attachments.draft')).toBeUndefined()
    expect(rendererAllowedMethods().has('changes.get')).toBe(true)
    expect(rendererAllowedMethods().has('changes.diff')).toBe(true)
    expect(rendererAllowedMethods().has('attachments.exists')).toBe(true)
    expect(httpMethodMinScope('nonexistent.method')).toBeUndefined()
    expect(httpMethodMinScope('capability.issue')).toBe('admin')
    expect(httpMethodMinScope('capability.revoke')).toBeUndefined()
    expect(httpMethodMinScope('session.list')).toBe('readonly')
    expect(httpMethodMinScope('session.drafts')).toBeUndefined()
    expect(rendererAllowedMethods().has('session.drafts')).toBe(true)
    expect(httpMethodMinScope('session.prepareDraft')).toBe('write')
    expect(httpMethodMinScope('agent.abort')).toBe('write')
    expect(httpMethodMinScope('plugins.install')).toBeUndefined()
    expect(httpMethodMinScope('secret.respond')).toBeUndefined()
    expect(httpMethodMinScope('plugins.list')).toBe('readonly')
    expect(httpMethodMinScope('plugins.trust.decide')).toBeUndefined()
    expect(rendererAllowedMethods().has('plugins.setEnabled')).toBe(true)
    expect(Object.keys(METHOD_ACCESS).length).toBeGreaterThan(60)
  })

  it('配置、凭据、信任和端点探测仅由壳内发起，不因网络 admin 放宽', () => {
    for (const method of [
      'credentials.set', 'credentials.remove', 'providers.custom.sync', 'models.discover',
      'mcp.sync', 'mcp.override', 'mcp.probe', 'mcp.probeConfirmed', 'mcp.reconnect', 'mcp.trust.decide',
      'mcp.oauth.login', 'mcp.oauth.completeManual', 'mcp.oauth.cancel', 'mcp.oauth.logout',
      'skills.save', 'skills.delete', 'skills.setEnabled',
      'plugins.setEnabled', 'plugins.uninstall', 'plugins.refreshDevDir', 'plugins.trust.decide',
      'agents.setEnabled', 'agents.setModelOverride', 'agents.save', 'agents.delete', 'agents.config.set'
    ]) expect(httpMethodMinScope(method), method).toBeUndefined()
    // 桌面设置仍使用原有受信 IPC/通用代理，网络拒绝不能破坏本地配置。
    expect(rendererAllowedMethods().has('mcp.probe')).toBe(false)
    expect(rendererAllowedMethods().has('skills.save')).toBe(true)
  })

  it('子会话座：定义与状态的读为网络只读，停止同 agent.abort 的写档，过程页只读没有发消息方法，裁决通道不因本座外泄', () => {
    for (const method of ['agents.list', 'agents.config.get', 'agents.read', 'session.subagents', 'session.subagentMessages']) {
      expect(httpMethodMinScope(method), method).toBe('readonly')
      expect(rendererAllowedMethods().has(method), method).toBe(true)
    }
    for (const method of ['session.subagentInterrupt']) {
      expect(httpMethodMinScope(method), method).toBe('write')
      expect(rendererAllowedMethods().has(method), method).toBe(true)
    }
    // 过程页只读：发消息的方法已随输入框一起撤下，协议里不再有它
    expect(httpMethodMinScope('session.subagentSend')).toBeUndefined()
    expect(rendererAllowedMethods().has('session.subagentSend')).toBe(false)
    // 子会话的审批与提问上浮父会话面板，裁决仍只走主窗专属通道，不经 renderer 通用代理
    for (const method of ['approval.respond', 'question.respond']) expect(rendererAllowedMethods().has(method), method).toBe(false)
  })
})
