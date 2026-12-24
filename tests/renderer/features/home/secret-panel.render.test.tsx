/** 私密凭据卡（SecretPanel）：掩码输入/显隐切换、保存/拒绝载荷、提交即清空与错误保留、多字段与交付提示。 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { emptyBucket, useChatStore, type PendingSecret } from '@/stores/chat'
import { SecretPanel } from '@/features/home/panels/SecretPanel'

const SID = 's-secret-panel'
const initialState = { ...useChatStore.getState() }
beforeEach(() => {
  useChatStore.setState(initialState, true)
})

const SINGLE: PendingSecret = {
  requestId: 'sec-1',
  label: 'GitHub 登录凭据',
  reason: '登录测试账号',
  placeholder: '输入密码',
  delivery: 'ref'
}

function mount(pending: PendingSecret = SINGLE, respondSecret = vi.fn().mockResolvedValue(undefined)): ReturnType<typeof vi.fn> {
  useChatStore.setState({
    activeSessionId: SID,
    bySession: { [SID]: { ...emptyBucket(), pendingSecrets: [pending] } },
    respondSecret
  })
  render(<SecretPanel />)
  return respondSecret
}

const card = (): HTMLElement => document.querySelector('[data-slot="interaction-panel"]') as HTMLElement

describe('SecretPanel', () => {
  it('默认掩码输入、显隐切换，空值禁用保存；提交传 secret 并立即清空输入', async () => {
    const respond = mount()
    expect(screen.getByText('GitHub 登录凭据')).toBeInTheDocument()
    expect(screen.getByText('登录测试账号')).toBeInTheDocument()
    expect(screen.getByText(/仅在目标操作执行时一次性使用/)).toBeInTheDocument()
    const input = card().querySelector<HTMLInputElement>('input')!
    expect(input.type).toBe('password')
    expect(input.placeholder).toBe('输入密码')
    const save = screen.getByRole<HTMLButtonElement>('button', { name: '安全保存' })
    expect(save.disabled).toBe(true)
    fireEvent.change(input, { target: { value: 'hunter2' } })
    expect(save.disabled).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: '显示凭据' }))
    expect(input.type).toBe('text')
    fireEvent.click(screen.getByRole('button', { name: '隐藏凭据' }))
    expect(input.type).toBe('password')
    fireEvent.click(save)
    await waitFor(() => expect(respond).toHaveBeenCalledWith('sec-1', { action: 'save', secret: 'hunter2' }))
    expect(input.value).toBe('')
  })

  it('拒绝调用 decline 并清空已输入值；保存失败显示错误且不泄露值', async () => {
    const respond = mount()
    const input = card().querySelector<HTMLInputElement>('input')!
    fireEvent.change(input, { target: { value: 'hunter2' } })
    fireEvent.click(screen.getByRole('button', { name: '拒绝' }))
    await waitFor(() => expect(respond).toHaveBeenCalledWith('sec-1', { action: 'decline' }))
    expect(input.value).toBe('')

    const reject = vi.fn().mockRejectedValue(new Error('凭据无法安全保存，请重试'))
    respond.mockImplementation(reject)
    fireEvent.change(input, { target: { value: 'again' } })
    fireEvent.click(screen.getByRole('button', { name: '安全保存' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('凭据无法安全保存，请重试')
    expect(alert.textContent).not.toContain('again')
    expect(input.value).toBe('')
  })

  it('多字段：secret:false 为可见输入，secret 缺省掩码；可选空字段不提交，必填缺失禁用保存', async () => {
    const respond = mount({
      requestId: 'sec-2',
      label: '账号登录',
      reason: '多字段凭据',
      delivery: 'file',
      fields: [
        { name: 'username', label: '账号', secret: false },
        { name: 'password', label: '密码' },
        { name: 'otp', label: '验证码', optional: true }
      ]
    })
    expect(screen.getByText(/本机私密临时文件/)).toBeInTheDocument()
    const user = screen.getByLabelText<HTMLInputElement>('账号')
    const password = screen.getByLabelText<HTMLInputElement>('密码')
    const otp = screen.getByLabelText<HTMLInputElement>(/验证码/)
    expect(user.type).toBe('text')
    expect(password.type).toBe('password')
    expect(otp.type).toBe('password')
    const save = screen.getByRole<HTMLButtonElement>('button', { name: '安全保存' })
    expect(save.disabled).toBe(true)
    fireEvent.change(user, { target: { value: 'alice' } })
    expect(save.disabled).toBe(true)
    fireEvent.change(password, { target: { value: 'pw-123' } })
    expect(save.disabled).toBe(false)
    fireEvent.click(save)
    await waitFor(() => expect(respond).toHaveBeenCalledWith('sec-2', { action: 'save', values: { username: 'alice', password: 'pw-123' } }))
    for (const input of [user, password, otp]) expect(input.value).toBe('')
  })

  it('仅 http(s) 无账密的核对链接可点击；带来源请求显示子智能体来源行', () => {
    const { unmount } = render(<SecretPanel />)
    unmount()
    useChatStore.setState({
      activeSessionId: SID,
      bySession: {
        [SID]: {
          ...emptyBucket(),
          pendingSecrets: [{
            ...SINGLE,
            url: 'https://github.com/login',
            source: { kind: 'subagent', name: 'reviewer', type: 'general', childSessionId: 'c1', parentSessionId: SID, parentCallId: 'call-1', activationSeq: 1 }
          }]
        }
      },
      respondSecret: vi.fn().mockResolvedValue(undefined)
    })
    render(<SecretPanel />)
    const link = screen.getByRole('link')
    expect(link).toHaveAttribute('href', 'https://github.com/login')
    expect(screen.getByText(/来自子智能体 reviewer/)).toBeInTheDocument()
  })

  it('非法 url 不渲染可点击链接', () => {
    mount({ ...SINGLE, requestId: 'sec-bad', url: 'https://user:pw@evil.test/login' })
    expect(screen.queryByRole('link')).toBeNull()
  })
})
