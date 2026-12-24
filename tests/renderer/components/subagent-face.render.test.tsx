/**
 * 子智能体脸谱（素材库 agent-faces，子会话座）：实底档是身份色机身 + 五枚状态叠加层之一（原创 SVG，
 * 随包离线加载），三个指定类型的运行态使用像素角色。浅底档是浅色机身 + 同色眼睛，供设置页头像。
 */
import { render } from '@testing-library/react'
import { expect, it } from 'vitest'
import { SubagentFace } from '@/components/agent/subagent/subagent-face'
import { SUBAGENT_FACE_TILE } from '@/lib/subagents'

const face = (state: string) => document.querySelector<HTMLElement>(`[data-agent-face="${state}"]`)

it('实底档：机身取身份色（声明色优先，否则按类型名求缺省），叠加层是素材库里对应状态的那一枚', () => {
  const view = render(<>
    <SubagentFace state="completed" name="reviewer" color="purple" />
    <SubagentFace state="waiting" name="explore" />
    <SubagentFace state="failed" name="general" />
  </>)
  expect(face('completed')?.className).toContain(SUBAGENT_FACE_TILE.purple)
  expect(face('waiting')?.className).toContain(SUBAGENT_FACE_TILE.cyan)
  expect(face('failed')?.className).toContain(SUBAGENT_FACE_TILE.blue)
  for (const state of ['completed', 'waiting', 'failed']) {
    const source = face(state)?.querySelector('img')?.getAttribute('src') ?? ''
    expect(source, state).toMatch(new RegExp(`agent-faces/${state}\\.svg`))
  }
  view.unmount()
})

it('五种状态各有叠加层；完成态是带绿勾的那一枚', () => {
  const view = render(<>
    {(['waiting', 'running', 'completed', 'failed', 'stopped'] as const).map((state) => (
      <SubagentFace key={state} state={state} name="local:spreadsheets:sheet-agent" />
    ))}
  </>)
  for (const state of ['waiting', 'running', 'completed', 'failed', 'stopped']) {
    expect(face(state)?.querySelector('img')?.getAttribute('src') ?? '', state).toMatch(new RegExp(`agent-faces/${state}\\.svg`))
  }
  view.unmount()
})

it.each([
  ['bundled:spreadsheets:sheet-agent', 'paper'],
  ['general', 'buckle'],
  ['explore', 'whale']
])('%s 运行时使用对应角色，并提供减少动态效果所用静帧', (name, mascot) => {
  const { rerender } = render(<SubagentFace state="running" name={name} className="size-4" />)
  const picture = face('running')
  expect(picture?.tagName).toBe('PICTURE')
  expect(picture?.className).toContain('size-4')
  expect(picture?.querySelector('img')?.getAttribute('src')).toContain(`/mascots/${mascot}-loading.png`)
  const still = picture?.querySelector('source[media="(prefers-reduced-motion: reduce)"]')
  expect(still?.getAttribute('srcset')).toContain(`/mascots/${mascot}-still.png`)

  for (const state of ['waiting', 'completed', 'failed', 'stopped'] as const) {
    rerender(<SubagentFace state={state} name={name} />)
    expect(face(state)?.querySelector('img')?.getAttribute('src')).toContain(`agent-faces/${state}.svg`)
    expect(face('running')).toBeNull()
  }
})

it('浅底档（设置页头像）：浅色机身、没有叠加层图片，眼睛以 waiting.svg 作 mask、色取身份', () => {
  const view = render(<SubagentFace state="waiting" name="general" color="green" tinted className="size-10" />)
  const element = face('waiting')!
  expect(element.className).toContain('bg-accent-foreground/5')
  expect(element.className).toContain('size-10')
  expect(element.querySelector('img')).toBeNull()
  const eyes = element.firstElementChild as HTMLElement
  expect(eyes.style.maskImage).toMatch(/agent-faces\/waiting\.svg/)
  expect(eyes.className).toContain('bg-emerald-600')
  view.unmount()
})
