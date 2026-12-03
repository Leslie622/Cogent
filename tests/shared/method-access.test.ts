/** 方法访问控制单源表测试：确保网络 scope 与 renderer 白名单派生一致且特权方法不越界。 */
import { describe, expect, it } from 'vitest'
import { httpMethodMinScope, METHOD_ACCESS, rendererAllowedMethods } from '../../src/protocol'

describe('protocol/method-access', () => {
  it('宿主专属与敏感写方法不进入 renderer 通用代理白名单', () => {
    const allowed = rendererAllowedMethods()
    for (const restricted of [
      'host.shutdown',
      'initialize',
      'capability.issue',
      'capability.revoke',
      'approval.respond',
      'question.respond',
      'plan.respond',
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
      'fileViews.acquire',
      'skills.import',
      'skills.export',
      'skills.revealTarget',
      'plugins.install',
      'plugins.revealTarget'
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
    expect(httpMethodMinScope('nonexistent.method')).toBeUndefined()
    expect(httpMethodMinScope('capability.issue')).toBe('admin')
    expect(httpMethodMinScope('capability.revoke')).toBeUndefined()
    expect(httpMethodMinScope('session.list')).toBe('readonly')
    expect(httpMethodMinScope('agent.abort')).toBe('write')
    expect(httpMethodMinScope('plugins.install')).toBeUndefined()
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
      'plugins.setEnabled', 'plugins.uninstall', 'plugins.refreshDevDir', 'plugins.trust.decide'
    ]) expect(httpMethodMinScope(method), method).toBeUndefined()
    // 桌面设置仍使用原有受信 IPC/通用代理，网络拒绝不能破坏本地配置。
    expect(rendererAllowedMethods().has('mcp.probe')).toBe(false)
    expect(rendererAllowedMethods().has('skills.save')).toBe(true)
  })
})
