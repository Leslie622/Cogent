/**
 * 子智能体脸谱（素材库 agent-faces，子会话座）：实底档是身份色机身 + 五枚状态叠加层之一（原创 SVG，
 * 随包离线加载）；浅底档是浅色机身 + 同色眼睛（waiting.svg 作 mask），供设置页头像。缺省色按类型名求值。
 */
import { render } from '@testing-library/react'
import { expect, it } from 'vitest'
import { SubagentFace } from '@/components/agent/subagent/subagent-face'
import { SUBAGENT_FACE_TILE } from '@/lib/subagents'

const face = (state: string) => document.querySelector<HTMLElement>(`[data-agent-face="${state}"]`)

it('实底档：机身取身份色（声明色优先，否则按类型名求缺省），叠加层是素材库里对应状态的那一枚', () => {
  const view = render(<>
    <SubagentFace state="completed" name="reviewer" color="purple" />
    <SubagentFace state="running" name="explore" />
    <SubagentFace state="failed" name="general" />
  </>)
  expect(face('completed')?.className).toContain(SUBAGENT_FACE_TILE.purple)
  expect(face('running')?.className).toContain(SUBAGENT_FACE_TILE.cyan)
  expect(face('failed')?.className).toContain(SUBAGENT_FACE_TILE.blue)
  for (const state of ['completed', 'running', 'failed']) {
    const source = face(state)?.querySelector('img')?.getAttribute('src') ?? ''
    expect(source, state).toMatch(new RegExp(`agent-faces/${state}\\.svg`))
  }
  view.unmount()
})

it('五种状态各有叠加层；完成态是带绿勾的那一枚', () => {
  const view = render(<>
    {( ['waiting', 'running', 'completed', 'failed', 'stopped'] as const).map((state) => <SubagentFace key={state} state={state} name="general" />)}
  </>)
  for (const state of ['waiting', 'running', 'completed', 'failed', 'stopped']) {
    expect(face(state)?.querySelector('img')?.getAttribute('src') ?? '', state).toMatch(new RegExp(`agent-faces/${state}\\.svg`))
  }
  view.unmount()
})

it('浅底档（设置页头像）：浅色机身、没有叠加层图片，眼睛以 waiting.svg 作 mask、色取身份', () => {
  const view = render(<SubagentFace state="waiting" name="reviewer" color="green" tinted className="size-10" />)
  const element = face('waiting')!
  expect(element.className).toContain('bg-accent-foreground/5')
  expect(element.className).toContain('size-10')
  expect(element.querySelector('img')).toBeNull()
  const eyes = element.firstElementChild as HTMLElement
  expect(eyes.style.maskImage).toMatch(/agent-faces\/waiting\.svg/)
  expect(eyes.className).toContain('bg-emerald-600')
  view.unmount()
})
